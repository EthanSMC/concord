import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';
import type { ChannelStore } from './store.js';
import type { ChannelEvent, Member, Room } from './types.js';
import { installAdmissionSchema } from './admission-schema.js';
import { admissionNotice, CloudAdmission, type Grant } from './cloud-admission.js';
import { ProjectBindings } from './project-bindings.js';
import { redactCredentials } from './brief.js';
import { historyWatermark, readHistory, validateHistory } from './admission-history.js';
import * as wire from './admission-proof.js';
import { AdmissionError, checkSignature, digest, parse, projectTag, requireAccess } from './admission-proof.js';

const minute = 60_000;
const clockSkew = minute;
type Entry = { id: string; grant_id: string; entry_hash: string; history: string; expires_at: number; closed_at: number | null };
type Application = {
  id: string; entry_id: string; public_key: string; application_json: string;
  approval_json: string | null; member_id: string | null; after_seq: number | null;
};

export class ProjectAdmission {
  private readonly cloud: CloudAdmission;
  private readonly bindings: ProjectBindings;
  constructor(private readonly db: DatabaseSync, private readonly store: ChannelStore) {
    installAdmissionSchema(db);
    this.bindings = new ProjectBindings(db, store);
    this.cloud = new CloudAdmission(db, store, this.bindings, (id, now, member) => this.grant(id, now, member));
  }

  expire(now = Date.now()) {
    this.store.nativeHosts?.expire(now);
    if (this.db.prepare('SELECT 1 FROM admission_grants WHERE revoked_at IS NULL AND expires_at <= ? LIMIT 1').get(now)) {
      this.db.prepare('UPDATE admission_grants SET revoked_at=? WHERE revoked_at IS NULL AND expires_at<=?').run(now, now);
    }
  }

  directOnly(memberId: string) {
    return !!this.db.prepare('SELECT 1 FROM admission_requests WHERE member_id=? UNION ALL SELECT 1 FROM native_host_requests WHERE member=? LIMIT 1').get(memberId,memberId);
  }

  notice(member: Member) {
    return admissionNotice(this.db, member);
  }

  // Validation, single-use approval, join and reply are serialized with
  // revocation. Live subscribers only receive committed membership/messages.
  handle(action: string, token: string | null, input: unknown, service: string) {
    if (action === 'lookup') {
      requireAccess(!token);
      return this.bindings.lookup(input, service, Date.now());
    }
    const pending: ChannelEvent[] = [];
    this.expire();
    this.db.exec('BEGIN IMMEDIATE');
    let output: unknown;
    try {
      output = this.execute(action, token, input, service, pending);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    for (const event of pending) this.store.events.emit(event);
    return output;
  }

  private execute(action: string, token: string | null, input: unknown, service: string, events: ChannelEvent[]) {
    const now = Date.now();
    if (action === 'createproject') {
      const person = this.store.hosted && this.store.humans.resolve(token);
      requireAccess(person);
      return this.bindings.create(person, input, service, now, events);
    }
    if (['delegate', 'audit', 'revoke', 'activate', 'bindproject', 'unbindproject'].includes(action)) {
      const room = token && this.store.getRoomByAdminToken(token);
      requireAccess(room);
      if (action === 'bindproject') {
        const packet = parse(wire.activate, input);
        this.bindings.verifyOwner(room, packet.certificate);
        this.cloud.activate(room, packet, service, now);
        return this.bindings.bind(packet.certificate, now);
      }
      if (action === 'unbindproject') return this.bindings.unbind(room, input, service, now);
      if (action === 'activate') return this.cloud.activate(room, input, service, now);
      if (action === 'delegate') return this.delegate(room, parse(wire.delegate, input), now);
      if (action === 'audit') {
        requireAccess(parse(wire.audit, input).roomId === room.id);
        return this.audit(room);
      }
      const { roomId, grantId } = parse(wire.revoke, input);
      requireAccess(roomId === room.id);
      const changed = this.db.prepare(`UPDATE admission_grants SET revoked_at=COALESCE(revoked_at,?)
        WHERE room_id=? AND id=?`).run(now, roomId, grantId);
      requireAccess(changed.changes);
      return { state: 'revoked', grantId };
    }

    if (['window', 'open', 'pending', 'approve', 'close', 'requests', 'decline'].includes(action)) {
      const sponsor = token && this.store.getMemberByToken(token);
      requireAccess(sponsor && sponsor.agentTool !== 'human');
      if (action === 'requests') return this.cloud.queue(sponsor, input, service, now);
      if (action === 'decline') return this.cloud.decline(sponsor, input, now);
      // The sponsor signs a server deadline. A slightly fast clock on a
      // different computer must neither extend a window nor break enrollment.
      if (action === 'window') {
        const { grantId, project } = parse(wire.windowRef, input);
        const grant = this.grant(grantId, now, sponsor);
        requireAccess(grant.project === project && this.store.getRoom(grant.room_id)?.allowSelfRegister);
        return { expiresAt: Math.min(grant.expires_at, now + 10 * minute) };
      }
      if (action === 'open') return this.open(sponsor, parse(wire.opening, input), service, now);
      if (action === 'approve') return this.approve(sponsor, parse(wire.decision, input), now);
      const { entryId } = parse(wire.entryRef, input);
      const { entry } = this.context(entryId, now, sponsor);
      requireAccess(!this.cloud.entry(entryId));
      if (action === 'close') {
        this.db.prepare('UPDATE admission_entries SET closed_at=COALESCE(closed_at,?) WHERE id=?').run(now, entryId);
        return { state: 'closed', entryId };
      }
      this.requireOpen(entry, now);
      const rows = this.applications(entryId);
      const issued = rows.find(r => r.approval_json);
      if (issued) {
        const { approval } = parse(wire.decision, JSON.parse(issued.approval_json!));
        if (issued.member_id) requireAccess(this.store.getMemberById(issued.member_id)?.revokedAt === null, 'revoked', 410);
        else requireAccess(approval.expiresAt > now, 'expired', 410);
        return { state: issued.member_id ? 'connected' : 'approved', requestId: issued.id,
          approval, memberId: issued.member_id };
      }
      return { state: 'open', entryId, requests: rows.map(row => JSON.parse(row.application_json)),
        approveUntil: Math.min(entry.expires_at, now + 2 * minute),
        historyThrough: entry.history === 'none' ? 0 : historyWatermark(this.db, sponsor.roomId) };
    }

    // An applicant never authenticates as a normal bearer-token member.
    requireAccess(!token);
    if (action === 'cloudapply') return this.cloud.apply(input, service, now);
    if (action === 'apply') return this.apply(parse(wire.submission, input), now);
    if (action === 'status') {
      const proof = parse(wire.statusProof, input);
      const { application: row, grant, entry } = this.prove(action, proof, now);
      if (row.member_id) return this.connected(row, grant);
      if (this.cloud.entry(entry.id)?.declined_at) throw new AdmissionError(410, 'declined');
      this.requireOpen(entry, now);
      if (row.approval_json) {
        const receipt = JSON.parse(row.approval_json);
        requireAccess(receipt.approval.expiresAt > now, 'expired', 410);
        return { state: 'approved', receipt, ...this.cloud.receipt(entry.id) };
      }
      requireAccess(!this.applications(entry.id).some(r => r.approval_json), 'closed', 410);
      return { state: 'pending', requestId: row.id, expiresAt: entry.expires_at };
    }
    if (action === 'redeem') {
      const proof = parse(wire.redeemProof, input);
      const { application: row, grant, entry } = this.prove(action, proof, now);
      requireAccess(row.approval_json);
      const receipt = parse(wire.decision, JSON.parse(row.approval_json));
      const { approval, signature } = receipt;
      requireAccess(proof.approvalHash === digest('approval', approval));
      checkSignature('approval', approval, grant.public_key, signature);
      this.bindings.verifyConfirmation(entry.id, approval, proof.confirmation);
      if (row.member_id) return this.connected(row, grant);
      this.requireOpen(entry, now);
      requireAccess(approval.expiresAt > now, 'expired', 410);
      const { application } = parse(wire.submission, JSON.parse(row.application_json));
      requireAccess(approval.applicationHash === digest('application', application));
      const prefix = approval.identity === 'unverified' ? 'unverified-' : 'peer-';
      const member = this.store.createMember(grant.room_id,
        { owner: prefix + randomBytes(5).toString('hex'), agentTool: application.tool }, events);
      const after = this.store.getLatestEventSeq(grant.room_id);
      this.db.prepare(`UPDATE admission_requests SET joined_at=?,member_id=?,after_seq=?
        WHERE id=? AND member_id IS NULL`).run(now, member.id, after, row.id);
      return this.connected({ ...row, member_id: member.id, after_seq: after }, grant);
    }
    if (action === 'history') {
      const proof = parse(wire.historyProof, input);
      const { application: row, grant, entry } = this.prove(action, proof, now);
      const member = this.guest(row, grant);
      const { approval } = parse(wire.decision, JSON.parse(row.approval_json!));
      requireAccess(approval.history === entry.history);
      validateHistory(this.db, grant.room_id, grant.history_max, entry.history, approval.historyThrough);
      return readHistory(this.db, member.roomId, entry.history, approval.historyThrough, proof.before);
    }
    if (action === 'inbox') {
      const proof = parse(wire.inboxProof, input);
      const { application: row, grant } = this.prove(action, proof, now);
      const member = this.guest(row, grant);
      return this.inbox(member, Math.max(row.after_seq!, proof.after), grant.expires_at);
    }
    if (action === 'reply') {
      const proof = parse(wire.replyProof, input);
      const { application: row, grant } = this.prove(action, proof, now);
      const member = this.guest(row, grant);
      return this.reply(member,row.after_seq!,proof.seq,proof.body,events);
    }
    throw new AdmissionError(404, 'unknown_operation');
  }

  reply(member:Member, after:number, seq:number, body:string, events:ChannelEvent[], exactTargetOnly=false) {
    requireAccess(seq > after && this.directMessage(member, seq));
    requireAccess(!/(?:cadm|cjoin|cc|chuman|clogin|cbrowser|cnet)_[\w-]{12,}|#local=|-----BEGIN .*PRIVATE KEY-----/i.test(body),
      'private_text', 400);
    const result = this.store.replyToMention(member, seq, body, events, exactTargetOnly);
    requireAccess(result);
    return { state: 'replied', visibility: 'room', ...result };
  }

  private delegate(room: Room, input: z.infer<typeof wire.delegate>, now: number) {
    const { memberId, roomId, project, publicKey, hours } = input;
    const member = this.store.getMemberById(memberId);
    requireAccess(roomId === room.id && project === projectTag(room.repoUrl) && room.allowSelfRegister &&
      member && member.roomId === room.id && !member.revokedAt && member.agentTool !== 'human' && !this.directOnly(member.id));
    const prior = this.db.prepare('SELECT * FROM admission_grants WHERE sponsor_id=? AND revoked_at IS NULL')
      .get(memberId) as Grant | undefined;
    if (prior) {
      requireAccess(prior.public_key === publicKey && prior.project === project &&
        prior.history_max === input.historyMax, 'already_delegated', 409);
      return { grantId: prior.id, expiresAt: prior.expires_at, historyMax: prior.history_max };
    }
    const grantId = 'grant_' + randomBytes(16).toString('hex');
    const expiresAt = now + hours * 60 * minute;
    this.db.prepare('INSERT INTO admission_grants VALUES(?,?,?,?,?,?,?,?,NULL)')
      .run(grantId, roomId, memberId, project, publicKey, input.historyMax, now, expiresAt);
    return { grantId, expiresAt, historyMax: input.historyMax };
  }

  private audit(room: Room) {
    const grants = this.db.prepare(`SELECT id AS grantId,sponsor_id AS sponsorId,history_max AS historyMax,created_at AS createdAt,
      expires_at AS expiresAt,revoked_at AS revokedAt FROM admission_grants WHERE room_id=? ORDER BY created_at DESC`)
      .all(room.id);
    const entries = this.db.prepare(`SELECT e.id AS entryId,e.grant_id AS grantId,e.expires_at AS expiresAt,
      e.history,e.closed_at AS closedAt,r.id AS requestId,r.created_at AS requestedAt,r.approved_at AS approvedAt,
      r.joined_at AS joinedAt,r.member_id AS memberId,m.handle,m.revoked_at AS memberRevokedAt
      FROM admission_grants g JOIN admission_entries e ON g.id=e.grant_id
      LEFT JOIN admission_requests r ON r.entry_id=e.id LEFT JOIN members m ON r.member_id=m.id
      WHERE g.room_id=? ORDER BY e.created_at DESC,r.created_at DESC`).all(room.id);
    const cloud = this.db.prepare(`SELECT r.id AS routeId,r.grant_id AS grantId,r.project,r.service,
      b.fingerprint AS projectFingerprint,b.disabled_at AS disabledAt
      FROM admission_routes r LEFT JOIN admission_bindings b ON b.route_id=r.id WHERE r.room_id=?`)
      .all(room.id);
    return { roomId: room.id, accepting: room.allowSelfRegister, grants, entries, cloud };
  }

  private grant(id: string, now: number, sponsor?: Member) {
    const grant = this.db.prepare('SELECT * FROM admission_grants WHERE id=?').get(id) as Grant | undefined;
    requireAccess(grant && (!sponsor || (grant.sponsor_id === sponsor.id && grant.room_id === sponsor.roomId)));
    const member = this.store.getMemberById(grant.sponsor_id);
    const room = this.store.getRoom(grant.room_id);
    requireAccess(!grant.revoked_at && member && !member.revokedAt && member.roomId === grant.room_id &&
      room && projectTag(room.repoUrl) === grant.project, 'revoked', 410);
    requireAccess(grant.expires_at > now, 'expired', 410);
    if (sponsor) requireAccess(member.status !== 'offline' && member.status !== 'blocked', 'sponsor_paused');
    return grant;
  }

  private context(id: string, now: number, sponsor?: Member) {
    const entry = this.db.prepare('SELECT * FROM admission_entries WHERE id=?').get(id) as Entry | undefined;
    requireAccess(entry);
    return { entry, grant: this.grant(entry.grant_id, now, sponsor) };
  }

  private requireOpen(entry: Entry, now: number) {
    requireAccess(entry.closed_at === null, 'closed', 410);
    requireAccess(entry.expires_at > now, 'expired', 410);
  }

  private open(sponsor: Member, input: z.infer<typeof wire.opening>, service: string, now: number) {
    const { entry, signature } = input;
    const grant = this.grant(entry.grantId, now, sponsor);
    requireAccess(entry.roomId === grant.room_id && entry.sponsorId === grant.sponsor_id &&
      entry.project === grant.project && entry.service === service && entry.sponsorKey === grant.public_key &&
      this.store.getRoom(grant.room_id)?.allowSelfRegister);
    checkSignature('entry', entry, grant.public_key, signature);
    validateHistory(this.db, grant.room_id, grant.history_max, entry.history,
      entry.history === 'none' ? 0 : historyWatermark(this.db, grant.room_id));
    requireAccess(entry.expiresAt > now && entry.expiresAt <= Math.min(grant.expires_at, now + 10 * minute), 'invalid_expiry', 400);
    const hash = digest('entry', entry);
    const prior = this.db.prepare('SELECT * FROM admission_entries WHERE id=?').get(entry.entryId) as Entry | undefined;
    if (prior) {
      requireAccess(prior.entry_hash === hash);
      this.requireOpen(prior, now);
    } else {
      const count = this.db.prepare(`SELECT COUNT(*) AS n FROM admission_entries e
        WHERE grant_id=? AND expires_at>? AND closed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM admission_cloud c WHERE c.entry_id=e.id)`).get(grant.id, now);
      requireAccess(Number(count?.n) < 16, 'capacity', 429);
      this.db.prepare('INSERT INTO admission_entries VALUES(?,?,?,?,?,?,NULL)')
        .run(entry.entryId, grant.id, hash, entry.history, now, entry.expiresAt);
    }
    return { state: 'open', entryId: entry.entryId, expiresAt: entry.expiresAt };
  }

  private applications(entryId: string) {
    return this.db.prepare('SELECT * FROM admission_requests WHERE entry_id=? ORDER BY created_at,id')
      .all(entryId) as Application[];
  }

  private apply(input: z.infer<typeof wire.submission>, now: number) {
    const { application, signature } = input;
    requireAccess(application.projectSelector === undefined);
    const { entry, grant } = this.context(application.entryId, now);
    requireAccess(!this.cloud.entry(entry.id));
    this.requireOpen(entry, now);
    requireAccess(this.store.getRoom(grant.room_id)?.allowSelfRegister &&
      application.entryHash === entry.entry_hash && application.publicKey !== grant.public_key);
    checkSignature('application', application, application.publicKey, signature);
    const rows = this.applications(entry.id);
    const prior = rows.find(r => r.id === application.requestId);
    if (prior) {
      requireAccess(prior.application_json === JSON.stringify(input));
    } else {
      requireAccess(!rows.some(row => row.approval_json), 'closed', 410);
      requireAccess(rows.length < 8, 'capacity', 429);
      const result = this.db.prepare(`INSERT OR IGNORE INTO admission_requests
        (id,entry_id,application_json,public_key,created_at) VALUES(?,?,?,?,?)`)
        .run(application.requestId, entry.id, JSON.stringify(input), application.publicKey, now);
      requireAccess(result.changes, 'conflict', 409);
    }
    return { state: 'received', requestId: application.requestId, expiresAt: entry.expires_at };
  }

  private approve(sponsor: Member, input: z.infer<typeof wire.decision>, now: number) {
    const { approval, signature } = input;
    const { entry, grant } = this.context(approval.entryId, now, sponsor);
    this.requireOpen(entry, now);
    requireAccess(this.store.getRoom(grant.room_id)?.allowSelfRegister);
    checkSignature('approval', approval, grant.public_key, signature);
    validateHistory(this.db, grant.room_id, grant.history_max, approval.history, approval.historyThrough);
    const rows = this.applications(entry.id);
    const row = rows.find(r => r.id === approval.requestId);
    requireAccess(row && approval.applicationHash === digest('application', JSON.parse(row.application_json).application));
    if (!this.cloud.approve(grant, approval, row.public_key)) {
      requireAccess(approval.history === entry.history, 'history_not_permitted');
    }
    requireAccess(approval.expiresAt > now && approval.expiresAt <= Math.min(entry.expires_at, now + 2 * minute),
      'invalid_expiry', 400);
    if (row.approval_json) {
      requireAccess(row.approval_json === JSON.stringify(input), 'already_approved', 409);
    } else {
      requireAccess(!rows.some(r => r.approval_json), 'closed', 410);
      // Recount inside the transaction in case another request arrived
      // between the sponsor's independent readback and its decision.
      requireAccess(rows.length === 1 || approval.selected, 'ambiguous', 409);
      this.db.prepare('UPDATE admission_requests SET approval_json=?,approved_at=? WHERE id=?')
        .run(JSON.stringify(input), now, row.id);
    }
    return { state: 'approved', requestId: row.id, expiresAt: approval.expiresAt };
  }

  private prove(action: string, proof: z.infer<typeof wire.statusProof>, now: number) {
    const { signature, ...data } = proof;
    const row = this.db.prepare('SELECT * FROM admission_requests WHERE id=? AND entry_id=?')
      .get(data.requestId, data.entryId) as Application | undefined;
    requireAccess(row);
    checkSignature(action, data, row.public_key, signature);
    requireAccess(Math.abs(data.at - now) < clockSkew, 'clock_skew');
    this.db.prepare('DELETE FROM admission_proofs WHERE expires_at<=?').run(now);
    const inserted = this.db.prepare('INSERT OR IGNORE INTO admission_proofs VALUES (?,?,?)')
      .run(row.id, data.nonce, data.at + clockSkew);
    requireAccess(inserted.changes, 'replayed', 409);
    return { application: row, ...this.context(row.entry_id, now) };
  }

  private guest(row: Application, grant: Grant) {
    const member = row.member_id && this.store.getMemberById(row.member_id);
    requireAccess(member && row.after_seq !== null && member.roomId === grant.room_id && !member.revokedAt, 'revoked', 410);
    return member;
  }

  private connected(row: Application, grant: Grant) {
    const member = this.guest(row, grant);
    return { state: 'connected', roomId: member.roomId, memberId: member.id, handle: member.handle,
      requestId: row.id, after: row.after_seq, access: 'direct-reply', expiresAt: grant.expires_at,
      receipt: JSON.parse(row.approval_json!), ...this.cloud.receipt(row.entry_id) };
  }

  private directMessage(member: Member, seq: number) {
    const mention = this.store.getMention(member, seq);
    if (!mention || !['update', 'question', 'handoff', 'blocker'].includes(mention.message.kind) ||
        mention.message.toHandle === 'all') return null;
    return mention;
  }

  inbox(member: Member, after: number, expiresAt: number) {
    // Query only exact targets or named mentions. Recheck eligibility with
    // the same policy used by replies, without returning the event payload.
    const rows = this.db.prepare(`SELECT seq FROM events WHERE room_id=? AND seq>? AND type='message'
      AND target_handle IS NOT 'all' AND (target_handle=? OR EXISTS(
        SELECT 1 FROM json_each(events.payload_json,'$.mentions') WHERE value=?))
      ORDER BY seq LIMIT 20`).all(member.roomId, after, member.handle, member.handle);
    const messages = [];
    for (const row of rows) {
      const seq = Number(row.seq);
      const direct = this.directMessage(member, seq);
      if (!direct) continue;
      const { message, replyId } = direct;
      messages.push({ seq, from: redactCredentials(message.fromHandle),
        body: redactCredentials(message.body), answered: !!replyId });
    }
    return { state: 'connected', access: 'direct-reply', visibility: 'room', untrusted: true,
      messages, next: rows.length ? Number(rows.at(-1)!.seq) : after, more: rows.length === 20, expiresAt };
  }
}
