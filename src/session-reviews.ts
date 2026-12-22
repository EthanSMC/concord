import { EventEmitter } from 'node:events';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { AdmissionError, checkSignature, digest, parse, requireAccess } from './admission-proof.js';
import { hash, memberId, roomId, signature } from './session-devices.js';
import type { Application, Consent } from './session-projects.js';
import type { ChannelStore } from './store.js';
import type { ChannelEvent, Member } from './types.js';

export const delegation = z.strictObject({
  reviewer: memberId, scope: hash, fullHistory: z.literal(true), futureTaskSource: z.literal(true),
});
const signed = z.strictObject({
  memberId, roomId, service: z.string().min(1).max(256), at: z.number().int().positive().safe(),
  nonce: z.string().regex(/^[a-f0-9]{32}$/), signature,
});
const command = z.discriminatedUnion('action', [
  signed.extend({ action: z.literal('list') }),
  signed.extend({ action: z.enum(['approve', 'decline']), requestId: z.string().regex(/^pa_[a-f0-9]{32}$/),
    applicationHash: hash }),
]);
type Reviewer = { consent_id: string; owner: string; reviewer: string; public_key: string };

// Full membership is not an extension of a direct-only admission. A separate
// owner decision appoints one reviewer for one human's consent on ONE device.
export class SessionReviews {
  private readonly wake = new EventEmitter().setMaxListeners(250);
  constructor(private readonly db: DatabaseSync, private readonly store: ChannelStore) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_reviewers (
        consent_id TEXT PRIMARY KEY REFERENCES session_consents(id), owner TEXT NOT NULL REFERENCES humans(id),
        reviewer TEXT NOT NULL REFERENCES members(id), public_key TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS session_review_queue ON session_reviewers(reviewer);
      CREATE TABLE IF NOT EXISTS session_decisions (
        request_id TEXT PRIMARY KEY REFERENCES session_applications(id),
        proof_json TEXT NOT NULL, decided_at INTEGER NOT NULL, joined_seq INTEGER
      );
      CREATE TRIGGER IF NOT EXISTS session_reviewer_removed AFTER UPDATE OF revoked_at ON members
      WHEN NEW.revoked_at IS NOT NULL BEGIN
        UPDATE session_consents SET revoked_at=unixepoch()*1000 WHERE revoked_at IS NULL AND
          id IN (SELECT consent_id FROM session_reviewers WHERE reviewer=NEW.id);
      END;
    `);
  }

  private key(room: string, reviewer: string) {
    const record = this.db.prepare(`SELECT i.public_key FROM members m JOIN task_intake i ON i.member_id=m.id
      WHERE m.id=? AND m.room_id=? AND i.room_id=m.room_id AND m.revoked_at IS NULL AND m.agent_tool!='human'
        AND NOT EXISTS(SELECT 1 FROM admission_requests a WHERE a.member_id=m.id)`).get(reviewer, room);
    return record?.public_key ? String(record.public_key) : undefined;
  }

  private grant(id: string) {
    return this.db.prepare('SELECT * FROM session_reviewers WHERE consent_id=?').get(id) as Reviewer | undefined;
  }

  options(person: string, c: Consent) {
    if (this.store.humans.access(person, c.room_id)?.memberId !== null) return;
    const ownerName = this.store.humans.profile(c.person).name;
    const existing = this.grant(c.id);
    if (existing) return { account: ownerName, reviewer: this.store.getMemberById(existing.reviewer)?.handle };
    const members = this.db.prepare(`SELECT id,handle FROM members WHERE room_id=? AND revoked_at IS NULL
      AND agent_tool!='human' ORDER BY handle,id`).all(c.room_id);
    const reviewers = members.flatMap(row => {
      const id = String(row.id);
      const key = this.key(c.room_id, id);
      if (!key) return [];
      const scope = digest('formal-admission', { owner: person, consent: c.id, person: c.person, account: ownerName,
        room: c.room_id, device: c.device_id, project: c.project, fingerprint: c.fingerprint, grant: c.grant_id,
        reviewer: id, handle: String(row.handle), key, fullHistory: true, futureTaskSource: true });
      return [{ id, handle: row.handle, scope }];
    });
    return { account: ownerName, reviewers };
  }

  authorize(person: string, c: Consent, input: z.infer<typeof delegation>) {
    const candidates = this.options(person, c)?.reviewers;
    const key = this.key(c.room_id, input.reviewer);
    requireAccess(key && candidates?.some(m => m.id === input.reviewer && m.scope === input.scope), 'selection_changed', 409);
    this.db.prepare('INSERT INTO session_reviewers VALUES(?,?,?,?,?)').run(c.id, person, input.reviewer, key, Date.now());
  }

  // This event only wakes the exact authenticated private wait. It is not
  // written to room history, public event streams or collaboration graphs.
  onRequest(member: string, callback: () => void) {
    this.wake.on(member, callback);
    return () => this.wake.off(member, callback);
  }

  notify(consentId: string) {
    const grant = this.grant(consentId);
    if (grant) this.wake.emit(grant.reviewer);
  }

  private validate(c: Consent, app: Application, now: number, alreadyJoined = false) {
    const grant = this.grant(c.id);
    const reviewer = grant && this.store.getMemberById(grant.reviewer);
    requireAccess(grant && reviewer && this.store.humans.access(grant.owner, c.room_id)?.memberId === null &&
      this.key(c.room_id, grant.reviewer) === grant.public_key && reviewer.status !== 'offline' &&
      reviewer.status !== 'blocked' && !reviewer.revokedAt, 'reviewer_unavailable');
    requireAccess(c.confirmed_at && c.id === app.consent_id && app.room_id === c.room_id &&
      app.expires_at > now && this.store.sessionProjects.available(c, now), 'request_unavailable', 410);
    this.store.sessionProjects.verifyApplicant(c, app);
    if (!alreadyJoined) {
      requireAccess(!this.store.sessionProjects.conflict(c.person, c.room_id, app.session_key, app.task_key),
        'session_conflict', 409);
    }
    const applicationHash = digest('session-application', { proof: app.proof_json, consent: c.id,
      reviewer: grant.reviewer, key: grant.public_key, expiresAt: app.expires_at });
    return { grant, applicationHash };
  }

  private pending(member: Member, now: number) {
    if (member.status === 'offline' || member.status === 'blocked' ||
        this.store.getMemberByToken(member.token)?.id !== member.id) return [];
    const rows = this.db.prepare(`SELECT a.* FROM session_applications a
      JOIN session_reviewers g ON g.consent_id=a.consent_id JOIN session_consents c ON c.id=g.consent_id
      WHERE g.reviewer=? AND a.room_id=? AND a.state='pending' AND a.expires_at>? AND c.revoked_at IS NULL
      ORDER BY a.created_at, a.id LIMIT 32`).all(member.id, member.roomId, now) as Application[];
    return rows.flatMap(app => {
      const c = this.store.sessionProjects.consent(app.consent_id)!;
      try {
        const { applicationHash } = this.validate(c, app, now);
        const info = this.store.sessionProjects.view(c, now)!;
        return [{ requestId: app.id, applicationHash, roomId: c.room_id, repoUrl: info.repoUrl,
          account: this.store.humans.profile(c.person).name, device: info.device, code: info.code, tool: app.tool,
          expiresAt: app.expires_at, verified: true, fullHistory: true, futureTaskSource: true }];
      } catch (error) {
        if (error instanceof AdmissionError) return [];
        throw error;
      }
    });
  }

  notice(member: Member) {
    const applications = this.pending(member, Date.now());
    if (applications.length) return { count: applications.length,
      requests: applications.map(a => ({ requestId: a.requestId, expiresAt: a.expiresAt })) };
  }

  handle(member: Member, body: unknown, service: string) {
    const data = parse(command, body);
    return this.store.intake.atomic(() => {
      const now = Date.now();
      const { signature, ...fields } = data;
      const key = this.key(member.roomId, member.id);
      requireAccess(key && fields.roomId === member.roomId && fields.memberId === member.id &&
        fields.service === service && this.store.getMemberByToken(member.token)?.id === member.id &&
        Math.abs(fields.at - now) < 60_000, 'wrong_session');
      checkSignature('session-review', fields, key, signature);
      if (fields.action === 'list') return { state: 'requests', roomId: member.roomId, requests: this.pending(member, now) };
      const app = this.db.prepare('SELECT * FROM session_applications WHERE id=? AND room_id=?')
        .get(fields.requestId, member.roomId) as Application | undefined;
      requireAccess(app && app.state === 'pending', 'not_pending', 409);
      const c = this.store.sessionProjects.consent(app.consent_id)!;
      const { grant, applicationHash } = this.validate(c, app, now);
      requireAccess(c.service === service && grant.reviewer === member.id && grant.public_key === key &&
        applicationHash === fields.applicationHash, 'wrong_reviewer');
      const state = fields.action === 'approve' ? 'approved' : 'declined';
      this.db.prepare('INSERT INTO session_decisions VALUES(?,?,?,NULL)').run(app.id, JSON.stringify(data), now);
      this.db.prepare('UPDATE session_applications SET state=? WHERE id=?').run(state, app.id);
      return { state, requestId: app.id, expiresAt: app.expires_at };
    });
  }

  // Called in the applicant's write transaction. A lost acknowledgement can
  // recover the same member while the original proof and all grants are live.
  claim(c: Consent, app: Application, now: number, events: ChannelEvent[]) {
    requireAccess(app.state === 'approved' || app.state === 'claimed', 'not_approved', 409);
    const { grant, applicationHash } = this.validate(c, app, now, !!app.member_id);
    const decision = this.db.prepare('SELECT * FROM session_decisions WHERE request_id=?').get(app.id);
    requireAccess(decision);
    const { signature, ...approval } = parse(command, JSON.parse(String(decision.proof_json)));
    requireAccess(approval.action === 'approve' && approval.applicationHash === applicationHash &&
      approval.memberId === grant.reviewer && approval.roomId === c.room_id && approval.service === c.service &&
      approval.requestId === app.id && Math.abs(approval.at - Number(decision.decided_at)) < 60_000);
    checkSignature('session-review', approval, grant.public_key, signature);
    let joinedSeq = Number(decision.joined_seq);
    let member = app.member_id ? this.store.getMemberById(app.member_id) : null;
    if (app.member_id) {
      requireAccess(member && member.roomId === c.room_id && !member.revokedAt && member.status !== 'offline' &&
        this.key(c.room_id, member.id) === app.task_key &&
        this.store.network.controllingIdentity(c.person, c.room_id, member.id)?.key === app.session_key, 'revoked', 410);
    } else {
      member = this.store.createMember(c.room_id, { owner: 'agent', agentTool: app.tool }, events);
      this.store.intake.bind(member, app.task_key);
      this.store.network.attachApproved(c.person, member, app.session_key, c.device_id);
      joinedSeq = this.store.getLatestEventSeq(c.room_id);
      this.db.prepare('UPDATE session_decisions SET joined_seq=? WHERE request_id=?').run(joinedSeq, app.id);
      this.db.prepare("UPDATE session_applications SET member_id=?,state='claimed' WHERE id=?").run(member.id, app.id);
    }
    return { state: 'connected', requestId: app.id, roomId: c.room_id, memberId: member.id, taskKey: app.task_key,
      handle: member.handle, accessKey: member.token, joinedSeq, fingerprint: c.fingerprint };
  }
}
