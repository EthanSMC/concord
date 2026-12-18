import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { checkSignature, requireAccess } from './admission-proof.js';
import { intakeKey } from './task-intake.js';
import type { ChannelStore } from './store.js';
import type { Member } from './types.js';
import { networkSnapshot } from './network-snapshot.js';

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
const lifetime = 5 * 60_000;

// A link attests to control of a room member. It grants no room access, task
// intake, signing authority or login. These tables never feed a room snapshot.
export class AgentNetwork {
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
    `);
  }

  private device(member: string) {
    const row = this.db.prepare('SELECT public_key FROM task_intake WHERE member_id=?').get(member);
    return typeof row?.public_key === 'string' ? row.public_key : null;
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
    return { person: identity?.human_id ?? setup?.person_id, agentId: identity?.id, linked: !!link };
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
    const hash = createHash('sha256').update(input.data.ticket).digest('hex');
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
      const id = existing.agentId ?? 'agent_' + randomBytes(12).toString('hex');
      if (!existing.agentId) this.db.prepare('INSERT INTO network_identities VALUES(?,?,?)').run(id, key, person);
      this.db.prepare('INSERT INTO network_members VALUES(?,?)').run(memberId, id);
      this.db.prepare('DELETE FROM network_tickets WHERE digest=?').run(hash);
      return { state: 'linked', roomId, memberId };
    });
  }

  snapshot(person: string) {
    this.db.exec('BEGIN');
    try {
      const result = networkSnapshot(this.db, person, this.store.humans.rooms(person), this.queued);
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
