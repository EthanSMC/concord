import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { AdmissionError, checkSignature, requireAccess } from './admission-proof.js';
import { intakeKey } from './task-intake.js';
import type { ChannelStore } from './store.js';
import type { Member } from './types.js';
import { directedWork, networkSnapshot } from './network-snapshot.js';

const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const proof = z.strictObject({
  roomId: z.string().regex(/^room_[a-f0-9]{12}$/),
  memberId: z.string().regex(/^mem_[a-f0-9]{12}$/),
  service: z.string().max(256),
  publicKey: intakeKey,
  target: z.union([z.literal(''), z.string().regex(/^person_[a-f0-9]{24}$/)]),
  ticketHash: z.string().regex(/^[a-f0-9]{64}$/),
  issuedAt: z.number().int().safe().positive(),
  signature,
  deviceSignature: signature.optional(),
});
const preview = z.strictObject({ ticket: z.string().regex(/^cnet_[a-zA-Z0-9_-]{43}$/) });
const confirm = preview.extend({ roomId: proof.shape.roomId, memberId: proof.shape.memberId });
const subject = proof.pick({ roomId: true, memberId: true, publicKey: true });
const resume = proof.omit({ target: true, ticketHash: true }).extend({
  permit: z.union([z.literal(''), preview.shape.ticket]),
});
const recover = resume.extend({ ticketHash: proof.shape.ticketHash });
const selection = preview.extend({
  members: z
    .array(confirm.omit({ ticket: true }))
    .min(1)
    .max(200),
});
type Permit = z.infer<typeof subject> & { person: string; expires: number; deviceId?: string };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const lifetime = 5 * 60_000;

// A link attests to control of a room member. It grants no room access, task
// intake, signing authority or login. These tables never feed a room snapshot.
export class AgentNetwork {
  private readonly permits = new Map<string, Permit>();
  constructor(
    private readonly db: DatabaseSync,
    private readonly store: ChannelStore,
    private readonly queued: ReadonlyMap<string, Set<string>>
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS network_identities (
        id TEXT PRIMARY KEY, public_key TEXT NOT NULL UNIQUE, human_id TEXT NOT NULL REFERENCES humans(id)
      );
      CREATE INDEX IF NOT EXISTS network_owner ON network_identities(human_id);
      CREATE TABLE IF NOT EXISTS network_members (
        member_id TEXT PRIMARY KEY REFERENCES members(id), agent_id TEXT NOT NULL REFERENCES network_identities(id)
      );
      CREATE INDEX IF NOT EXISTS network_group ON network_members(agent_id);
      CREATE TABLE IF NOT EXISTS network_tickets (
        digest TEXT PRIMARY KEY, member_id TEXT UNIQUE NOT NULL REFERENCES members(id),
        public_key TEXT NOT NULL, device_key TEXT, target TEXT NOT NULL,
        issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS network_expiry ON network_tickets(expires_at);
      CREATE INDEX IF NOT EXISTS network_setup_owner ON admission_setups(person_id);
      CREATE TABLE IF NOT EXISTS network_batches (
        digest TEXT PRIMARY KEY, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS network_batch_expiry ON network_batches(expires_at);
      CREATE TABLE IF NOT EXISTS network_candidates (
        member_id TEXT PRIMARY KEY REFERENCES members(id), batch TEXT NOT NULL REFERENCES network_batches(digest) ON DELETE CASCADE,
        public_key TEXT NOT NULL, device_key TEXT, target TEXT
      );
      CREATE INDEX IF NOT EXISTS network_candidates_batch ON network_candidates(batch);
      CREATE TABLE IF NOT EXISTS network_deferred (member_id TEXT PRIMARY KEY REFERENCES members(id));
    `);
  }

  private device(member: string) {
    const row = this.db.prepare('SELECT public_key FROM task_intake WHERE member_id=?').get(member);
    return typeof row?.public_key === 'string' ? row.public_key : null;
  }

  // A matching handle, room ownership and the ability to read the board
  // are not proofs of control over any agent in it.
  controllingIdentity(person: string, room: string, member: string) {
    if (!this.store.humans.access(person, room)) return;
    const record = this.db
      .prepare(
        `
      SELECT i.public_key AS key FROM members m
      LEFT JOIN network_members n ON n.member_id=m.id
      LEFT JOIN network_identities i ON i.id=n.agent_id
      LEFT JOIN admission_setups s ON s.member_id=m.id
      WHERE m.id=? AND m.room_id=? AND m.revoked_at IS NULL AND m.agent_tool!='human'
        AND NOT EXISTS (SELECT 1 FROM admission_requests a WHERE a.member_id=m.id)
        AND ((i.human_id=? AND (s.person_id IS NULL OR s.person_id=i.human_id))
          OR (n.member_id IS NULL AND s.person_id=?))
    `
      )
      .get(member, room, person, person);
    if (record) return { key: typeof record.key === 'string' ? record.key : null };
  }

  // Private self-check only. An admission setup alone is not a network link.
  hasAccountLink(member: Member) {
    const row = this.db.prepare(`
      SELECT i.human_id FROM network_members n
      JOIN network_identities i ON i.id=n.agent_id WHERE n.member_id=?
    `).get(member.id);
    return !!row && !!this.controllingIdentity(String(row.human_id), member.roomId, member.id)?.key;
  }

  roomControls(person: string, room: string) {
    if (!this.store.humans.access(person, room)) return [];
    const ordinary = this.db
      .prepare(
        `
      SELECT m.id AS memberId, w.mode AS pendingMode
      FROM members m
      LEFT JOIN network_members n ON n.member_id=m.id
      LEFT JOIN network_identities i ON i.id=n.agent_id
      LEFT JOIN admission_setups s ON s.member_id=m.id
      LEFT JOIN pending_web_modes w ON w.member_id=m.id AND w.human_id=?
      WHERE m.room_id=? AND m.revoked_at IS NULL AND m.agent_tool!='human'
        AND NOT EXISTS (SELECT 1 FROM admission_requests a WHERE a.member_id=m.id)
        AND ((i.human_id=? AND (s.person_id IS NULL OR s.person_id=i.human_id))
          OR (n.member_id IS NULL AND s.person_id=?))
    `
      )
      .all(person, room, person, person);
    return [...ordinary, ...this.store.intake.nativeControls(person,room)];
  }

  private owner(member: string, key: string) {
    // An older create-project record was itself authenticated with the human
    // credential. No other room administrator or same-name member inherits it.
    const setup = this.db.prepare('SELECT person_id FROM admission_setups WHERE member_id=?').get(member);
    const identity = this.db.prepare('SELECT id, human_id FROM network_identities WHERE public_key=?').get(key);
    const link = this.db.prepare('SELECT agent_id FROM network_members WHERE member_id=?').get(member);
    requireAccess(
      (!link || link.agent_id === identity?.id) && (!setup || !identity || setup.person_id === identity.human_id),
      'link_conflict',
      409
    );
    return {
      person: (identity?.human_id ?? setup?.person_id) as string | undefined,
      agentId: identity?.id as string | undefined,
      linked: !!link,
      created: !!setup,
    };
  }

  private liveProof(agentId: string, person: string) {
    const sources = this.db
      .prepare(
        `SELECT DISTINCT m.room_id FROM network_members n
      JOIN members m ON m.id=n.member_id
      WHERE n.agent_id=? AND m.revoked_at IS NULL AND m.agent_tool!='human'
        AND NOT EXISTS(SELECT 1 FROM session_device_links WHERE member_id=m.id)
        AND NOT EXISTS(SELECT 1 FROM admission_requests a WHERE a.member_id=m.id)`
      )
      .all(agentId);
    return sources.some(s => this.store.humans.access(person, String(s.room_id)));
  }

  private attach(person: string, roomId: string, memberId: string, key: string) {
    const existing = this.owner(memberId, key);
    requireAccess(!existing.person || existing.person === person, 'link_conflict', 409);
    if (!existing.linked) {
      this.store.directory.link(memberId,key);
      const id = existing.agentId ?? 'agent_' + randomBytes(12).toString('hex');
      if (!existing.agentId) this.db.prepare('INSERT INTO network_identities VALUES(?,?,?)').run(id, key, person);
      this.db.prepare('INSERT INTO network_members VALUES(?,?)').run(memberId, id);
    }
    this.db.prepare('DELETE FROM network_tickets WHERE member_id=?').run(memberId);
    this.db.prepare('DELETE FROM network_deferred WHERE member_id=?').run(memberId);
    return { state: 'linked', roomId, memberId };
  }

  // Only called in the transaction that validates a formal approval and
  // creates an independent, chat-only member. Nothing is copied from peers.
  attachApproved(person: string, member: Member, key: string, deviceId: string) {
    requireAccess(this.store.sessionDevices.active(person, deviceId) && this.store.humans.access(person, member.roomId) &&
      this.store.getMemberByToken(member.token)?.id === member.id && member.agentTool !== 'human');
    this.attach(person, member.roomId, member.id, key);
    this.db.prepare('INSERT INTO session_device_links VALUES(?,?)').run(member.id, deviceId);
  }

  // The listener can prove account access for exactly one identity without
  // retrieving the profile, room directory, or a reusable browser credential.
  permit(person: string, body: unknown, deviceId?: string) {
    const input = subject.safeParse(body);
    requireAccess(input.success, 'invalid_network_proof', 400);
    const { roomId, memberId } = input.data;
    const member = this.store.getMemberById(memberId);
    requireAccess(
      this.store.humans.access(person, roomId) &&
        member &&
        !member.revokedAt &&
        member.roomId === roomId &&
        member.agentTool !== 'human' &&
        !this.store.admission.directOnly(memberId)
    );
    const now = Date.now();
    for (const [id, item] of this.permits) {
      if (item.expires > now) break;
      this.permits.delete(id);
    }
    requireAccess(this.permits.size < 6000, 'retry_later', 429);
    const permit = 'cnet_' + randomBytes(32).toString('base64url');
    this.permits.set(digest(permit), { ...input.data, person, deviceId, expires: now + 60000 });
    return { permit };
  }

  // Reusing a private conversation key is safe only with a live grant in
  // this room. A capability for signing, an admin key or another agent in
  // the same room cannot establish who controls a member.
  restore(member: Member, service: string, body: unknown, batch: boolean, review = false) {
    const parsed = (batch || review ? recover : resume).safeParse(body);
    requireAccess(parsed.success, 'invalid_network_proof', 400);
    const { signature, deviceSignature, ...fields } = parsed.data;
    const { roomId, memberId, publicKey, issuedAt, permit } = fields;
    const now = Date.now();
    requireAccess(
      fields.service === service && member.roomId === roomId && member.id === memberId && member.agentTool !== 'human'
    );
    requireAccess(Math.abs(now - issuedAt) <= 60000, 'stale_network_proof', 410);
    const purpose = review ? 'network-review' : batch ? 'network-recovery' : 'network-resume';
    checkSignature(purpose, fields, publicKey, signature);
    return this.store.intake.atomic(() => {
      const live = this.store.getMemberByToken(member.token);
      requireAccess(live?.id === memberId && live.status !== 'offline', 'inactive_member');
      const device = this.device(memberId);
      if (device) {
        requireAccess(deviceSignature, 'use_linked_conversation');
        checkSignature(purpose + '-device', fields, device, deviceSignature);
      }
      const existing = this.owner(memberId, publicKey);
      const excluded = this.db.prepare('SELECT 1 FROM network_deferred WHERE member_id=?').get(memberId);
      if (review) {
        // A review only verifies the previous result. It must never consume
        // a permit, submit a candidate or supersede an earlier selection.
        requireAccess(!permit && 'ticketHash' in fields);
        if (existing.person) requireAccess(this.store.humans.access(existing.person, roomId), 'link_unavailable');
        if (existing.linked) return { state: 'linked', memberId, roomId };
        if (excluded) return { state: 'deferred', memberId, roomId };
        const candidate = this.db.prepare(`SELECT c.*, b.expires_at FROM network_candidates c
          JOIN network_batches b ON b.digest=c.batch WHERE c.member_id=? AND b.consumed=0 AND b.expires_at>?`)
          .get(memberId, now);
        if (!candidate) return { state: 'unlinked', memberId, roomId };
        requireAccess(candidate.public_key === publicKey && candidate.batch === fields.ticketHash &&
          candidate.device_key === device, 'selection_changed', 409);
        return { state: 'pending', memberId, roomId, expiresAt: candidate.expires_at };
      }
      let person = existing.person, deviceId: string | undefined;
      if (permit) {
        const id = digest(permit);
        const auth = this.permits.get(id);
        requireAccess(
          auth &&
            auth.expires > now &&
            auth.memberId === memberId &&
            auth.roomId === roomId &&
            auth.publicKey === publicKey,
          'invalid_permit'
        );
        this.permits.delete(id);
        if (auth.deviceId) {
          requireAccess(!batch && this.store.sessionDevices.active(auth.person, auth.deviceId), 'device_revoked');
          deviceId = auth.deviceId;
        }
        requireAccess(!person || person === auth.person, 'link_conflict', 409);
        person = auth.person;
      }
      if (person) requireAccess(this.store.humans.access(person, roomId), 'link_unavailable');
      if (existing.linked) return { state: 'linked', memberId, roomId };
      this.db.prepare('DELETE FROM network_batches WHERE expires_at<=?').run(now);
      if (batch && 'ticketHash' in fields && typeof fields.ticketHash === 'string') {
        requireAccess(!excluded, 'deferred', 409);
        const hash = fields.ticketHash;
        const expiresAt = Math.min(now, issuedAt) + lifetime;
        this.db
          .prepare('INSERT OR IGNORE INTO network_batches(digest,issued_at,expires_at) VALUES(?,?,?)')
          .run(hash, issuedAt, expiresAt);
        const group = this.db.prepare('SELECT * FROM network_batches WHERE digest=?').get(hash);
        requireAccess(group && !group.consumed && group.issued_at === issuedAt, 'link_unavailable', 410);
        const prior = this.db
          .prepare(
            `SELECT b.issued_at FROM network_candidates c
          JOIN network_batches b ON c.batch=b.digest WHERE c.member_id=?`
          )
          .get(memberId);
        requireAccess(!prior || Number(prior.issued_at) < issuedAt, 'stale_network_proof', 409);
        this.db
          .prepare(
            `INSERT INTO network_candidates(member_id,batch,public_key,device_key,target)
          VALUES(?,?,?,?,?) ON CONFLICT(member_id) DO UPDATE SET batch=excluded.batch,
          public_key=excluded.public_key,device_key=excluded.device_key,target=excluded.target`
          )
          .run(memberId, hash, publicKey, device, person ?? null);
        return { state: 'pending', roomId, memberId, expiresAt: group.expires_at };
      }
      // An explicit selection takes priority over a concurrent listener.
      const pending = this.db
        .prepare(
          `SELECT 1 FROM network_candidates c JOIN network_batches b ON b.digest=c.batch
        WHERE c.member_id=? AND b.consumed=0 UNION ALL SELECT 1 FROM network_deferred WHERE member_id=?`
        )
        .get(memberId, memberId);
      // An older listener can prove its own public session without claiming a
      // human account. A read-only review or deferred recovery never does so.
      if(!pending && device && !batch && !excluded) this.store.directory.link(memberId,publicKey);
      // Retain the identity conflict guard after revocation, but do not use
      // a revoked source membership as proof for a previously unseen room.
      if (
        !person ||
        pending ||
        (!permit && !existing.created && (!existing.agentId || !this.liveProof(existing.agentId, person)))
      ) {
        return { state: 'unlinked', roomId, memberId };
      }
      const linked = this.attach(person, roomId, memberId, publicKey);
      if (deviceId) this.db.prepare('INSERT INTO session_device_links VALUES(?,?)').run(memberId, deviceId);
      return linked;
    });
  }

  offer(member: Member, service: string, body: unknown) {
    const input = proof.safeParse(body);
    requireAccess(input.success, 'invalid_network_proof', 400);
    const { signature, deviceSignature, ...fields } = input.data;
    const { memberId, roomId, publicKey, ticketHash, issuedAt, target } = fields;
    const now = Date.now(),
      expiresAt = Math.min(now, issuedAt) + lifetime;
    requireAccess(
      fields.service === service && member.roomId === roomId && member.id === memberId && member.agentTool !== 'human'
    );
    requireAccess(Math.abs(now - issuedAt) <= 60_000, 'stale_network_proof', 410);
    checkSignature('network-link', fields, publicKey, signature);
    return this.store.intake.atomic(() => {
      requireAccess(this.store.getMemberByToken(member.token)?.id === memberId);
      const device = this.device(memberId);
      if (device) {
        requireAccess(deviceSignature, 'use_linked_conversation');
        checkSignature('network-device', fields, device, deviceSignature);
      }
      const existing = this.owner(memberId, publicKey);
      requireAccess(!target || !existing.person || target === existing.person, 'link_conflict', 409);
      if (existing.linked) return { state: 'linked', roomId, memberId };
      this.db.prepare('DELETE FROM network_tickets WHERE expires_at<=?').run(now);
      const prior = this.db.prepare('SELECT issued_at FROM network_tickets WHERE member_id=?').get(memberId);
      requireAccess(
        (!prior || Number(prior.issued_at) < issuedAt) &&
          !this.db.prepare('SELECT 1 FROM network_tickets WHERE digest=?').get(ticketHash),
        'stale_network_proof',
        409
      );
      this.db
        .prepare(
          `INSERT INTO network_tickets(digest,member_id,public_key,device_key,target,issued_at,expires_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(member_id) DO UPDATE SET digest=excluded.digest,
        public_key=excluded.public_key,device_key=excluded.device_key,target=excluded.target,
        issued_at=excluded.issued_at,expires_at=excluded.expires_at`
        )
        .run(ticketHash, memberId, publicKey, device, target, issuedAt, expiresAt);
      return { state: 'pending', roomId, memberId, expiresAt };
    });
  }

  redeem(person: string, body: unknown, commit: boolean) {
    const input = (commit ? confirm : preview).safeParse(body);
    requireAccess(input.success, 'invalid_network_link', 400);
    const hash = digest(input.data.ticket);
    return this.store.intake.atomic(() => {
      const row = this.db
        .prepare(
          `SELECT t.*, m.handle, m.agent_tool, r.name, r.id AS room_id
        FROM network_tickets t JOIN members m ON m.id=t.member_id JOIN rooms r ON r.id=m.room_id
        WHERE t.digest=? AND t.expires_at>? AND m.revoked_at IS NULL AND m.agent_tool!='human'
          AND NOT EXISTS (SELECT 1 FROM admission_requests a WHERE a.member_id=m.id)`
        )
        .get(hash, Date.now());
      requireAccess(row, 'link_unavailable', 410);
      const memberId = String(row.member_id),
        roomId = String(row.room_id),
        key = String(row.public_key);
      requireAccess(
        (!row.target || row.target === person) &&
          this.store.humans.access(person, roomId) &&
          row.device_key === this.device(memberId),
        'link_unavailable'
      );
      const existing = this.owner(memberId, key);
      requireAccess(!existing.linked && (!existing.person || existing.person === person), 'link_conflict', 409);
      if (!commit)
        return {
          state: 'pending',
          memberId,
          roomId,
          room: row.name,
          handle: row.handle,
          tool: row.agent_tool,
          expiresAt: row.expires_at,
        };
      const approval = input.data as z.infer<typeof confirm>;
      requireAccess(approval.roomId === roomId && approval.memberId === memberId, 'wrong_session');
      return this.attach(person, roomId, memberId, key);
    });
  }

  // The original device can invalidate its own pending link, including
  // sessions it must now skip. Closing it supplies no evidence of ownership.
  closeReview(body: unknown) {
    const input = preview.safeParse(body);
    requireAccess(input.success, 'invalid_network_link', 400);
    this.db.prepare('UPDATE network_batches SET consumed=1 WHERE digest=?').run(digest(input.data.ticket));
    return { state: 'closed' };
  }

  // Preview and confirmation use the same access checks. Do not expose
  // counts, labels or IDs for other people's rooms, even to the link holder.
  recover(person: string, body: unknown, commit: boolean, cancel = false) {
    const input = (commit ? selection : preview).safeParse(body);
    requireAccess(input.success, 'invalid_network_link', 400);
    const hash = digest(input.data.ticket);
    const selected = new Map(
      commit ? (input.data as z.infer<typeof selection>).members.map(m => [m.memberId, m.roomId] as const) : []
    );
    return this.store.intake.atomic(() => {
      const batch = this.db
        .prepare('SELECT expires_at FROM network_batches WHERE digest=? AND consumed=0 AND expires_at>?')
        .get(hash, Date.now());
      requireAccess(batch, 'link_unavailable', 410);
      const rows = this.db
        .prepare(
          `SELECT c.member_id, c.target, c.public_key, c.device_key,
          m.room_id,m.handle,m.agent_tool,r.name FROM network_candidates c
        JOIN members m ON m.id=c.member_id JOIN rooms r ON r.id=m.room_id
        WHERE c.batch=? AND m.revoked_at IS NULL AND m.status!='offline' AND m.agent_tool!='human'
          AND NOT EXISTS(SELECT 1 FROM admission_requests a WHERE a.member_id=m.id)
        ORDER BY r.name,m.handle,m.id`
        )
        .all(hash);
      const visible = [];
      let linked = 0;
      for (const row of rows) {
        const memberId = String(row.member_id),
          roomId = String(row.room_id),
          key = String(row.public_key);
        if (
          (row.target && row.target !== person) ||
          !this.store.humans.access(person, roomId) ||
          row.device_key !== this.device(memberId)
        )
          continue;
        try {
          const owner = this.owner(memberId, key);
          if (owner.linked || (owner.person && owner.person !== person)) continue;
        } catch (error) {
          if (error instanceof AdmissionError && error.code === 'link_conflict') continue;
          throw error;
        }
        visible.push({ memberId, roomId, room: row.name, handle: row.handle, tool: row.agent_tool });
        if (!commit && !cancel) continue;
        if (!cancel && selected.get(memberId) === roomId) {
          this.attach(person, roomId, memberId, key);
          linked++;
        } else {
          // In particular, leaving a sibling room unchecked must not be
          // undone by the next automatic retry with the same conversation key.
          this.db.prepare('INSERT OR IGNORE INTO network_deferred(member_id) VALUES(?)').run(memberId);
        }
      }
      requireAccess(visible.length > 0, 'link_unavailable', 410);
      if (!commit && !cancel) return { state: 'pending', members: visible, expiresAt: batch.expires_at };
      requireAccess(cancel || linked > 0, 'link_unavailable', 410);
      this.db.prepare('UPDATE network_batches SET consumed=1 WHERE digest=?').run(hash);
      return cancel ? { state: 'cancelled' } : { state: 'linked', linked };
    });
  }

  roomWork(roomId: string, viewer?: string) {
    return directedWork(this.db, this.queued, this.store.permissions, viewer ?? '', [roomId]);
  }

  snapshot(person: string, topology = false,compact = false) {
    this.db.exec('BEGIN');
    try {
      const result = networkSnapshot(
        this.db,
        person,
        this.store.humans.rooms(person),
        this.queued,
        this.store.permissions,
        topology ? id => this.store.isListening(id) : undefined,topology && compact
      );
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
