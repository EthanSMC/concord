import { randomInt, createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { ChannelStore } from './store.js';
import { requireAccess } from './admission-proof.js';

const ref = z.strictObject({ id: z.string().regex(/^oc_[a-f0-9]{32}$/) });
const roomId = z.string().regex(/^room_[a-f0-9]{12}$/);
const memberId = z.string().regex(/^mem_[a-f0-9]{12}$/);
const request = ref.extend({
  action: z.literal('request'),
  roomId,
  memberId,
  device: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .regex(/^[\p{L}\p{N} ._()-]+$/u),
  accessKey: z.string().regex(/^cc_[\w-]{24,}$/),
});
const decision = ref.extend({
  action: z.enum(['approve', 'reject']),
  roomId,
  memberId,
  account: z.string().regex(/^person_[a-f0-9]{24}$/),
  code: z.string().regex(/^\d{6}$/),
  ownerConfirmed: z.literal(true),
});
const fingerprint = (s: string) => createHash('sha256').update(s).digest('hex');
type Claim = {
  id: string;
  room: string;
  person: string;
  member: string;
  device: string;
  code: string;
  expires: number;
  created: number;
  state: string;
  decided: number | null;
  owner_hash: string;
  account_name: string;
  room_name: string;
  handle: string;
  repository: string | null;
};
const warning =
  '将给目标账号增加本房间的房主权限。原管理凭证仍有效，不能自助换绑。误绑请联系运营方核验。丢失原管理凭证无法使用此流程。';

// A request ID or a short code is never an account, room or session credential.
// Both sides authenticate to the service independently. No chat or SSE event.
export class OwnerClaims {
  constructor(
    private readonly db: DatabaseSync,
    private readonly store: ChannelStore
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS owner_claims (
      id TEXT PRIMARY KEY, room TEXT NOT NULL REFERENCES rooms(id), person TEXT NOT NULL REFERENCES humans(id),
      member TEXT NOT NULL REFERENCES members(id), device TEXT NOT NULL, code TEXT NOT NULL,
      expires INTEGER NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL, decided INTEGER,
      owner_hash TEXT NOT NULL, account_name TEXT NOT NULL, room_name TEXT NOT NULL,
      handle TEXT NOT NULL, repository TEXT
    );
    CREATE INDEX IF NOT EXISTS owner_claim_status ON owner_claims(room,state,expires);`);
  }
  private row(id: string) {
    return this.db.prepare('SELECT * FROM owner_claims WHERE id=?').get(id) as Claim | undefined;
  }
  private view(row: Claim) {
    return {
      id: row.id,
      roomId: row.room,
      room: row.room_name,
      repoUrl: row.repository,
      account: row.person,
      accountName: row.account_name,
      memberId: row.member,
      handle: row.handle,
      device: row.device,
      state: row.state,
      createdAt: row.created,
      expiresAt: row.expires,
      decidedAt: row.decided,
      ...(row.state === 'pending' && { code: row.code }),
      warning,
    };
  }
  private close(row: Claim, state: string) {
    if (row.state === 'pending')
      this.db
        .prepare("UPDATE owner_claims SET state=?,decided=? WHERE id=? AND state='pending'")
        .run(state, Date.now(), row.id);
    return this.view(this.row(row.id)!);
  }
  private valid(row: Claim) {
    if (row.state !== 'pending') return row;
    const room = this.store.getRoom(row.room),
      member = this.store.getMemberById(row.member);
    const status =
      row.expires <= Date.now()
        ? 'expired'
        : !room ||
            room.name !== row.room_name ||
            room.repoUrl !== row.repository ||
            fingerprint(room.adminToken) !== row.owner_hash ||
            !member ||
            member.roomId !== row.room ||
            member.handle !== row.handle ||
            member.revokedAt ||
            this.store.admission.directOnly(row.member) ||
            this.store.humans.profile(row.person)?.name !== row.account_name ||
            this.store.humans.access(row.person, row.room) ||
            this.store.humans.publicProfiles(row.room).owner
          ? 'conflict'
          : null;
    if (status) this.close(row, status);
    return status ? this.row(row.id)! : row;
  }
  human(person: string, body: unknown) {
    const input = z.union([request, ref.extend({ action: z.enum(['status', 'cancel']) })]).safeParse(body);
    requireAccess(input.success, 'invalid_owner_request', 400);
    const data = input.data;
    return this.store.intake.atomic(() => {
      const prior = this.row(data.id);
      if (prior) {
        requireAccess(prior.person === person, 'unknown_request', 404);
        if (data.action === 'request')
          requireAccess(
            prior.room === data.roomId &&
              prior.member === data.memberId &&
              prior.device === data.device &&
              this.store.getMemberByToken(data.accessKey)?.id === prior.member,
            'claim_conflict',
            409
          );
        const now = this.valid(prior);
        return data.action === 'cancel' ? this.close(now, 'cancelled') : this.view(now);
      }
      requireAccess(data.action === 'request', 'unknown_request', 404);
      const member = this.store.getMemberByToken(data.accessKey);
      requireAccess(
        member && member.agentTool !== 'human' && member.id === data.memberId && member.roomId === data.roomId
      );
      const room = this.store.getRoom(data.roomId);
      requireAccess(
        room && !this.store.humans.access(person, room.id) && !this.store.humans.publicProfiles(room.id).owner,
        'claim_conflict',
        409
      );
      const at = Date.now();
      const count = this.db
        .prepare("SELECT count(*) AS n FROM owner_claims WHERE room=? AND member=? AND state='pending' AND expires>?")
        .get(room.id, member.id, at);
      requireAccess(Number(count?.n) < 5, 'too_many_owner_requests', 429);
      this.db
        .prepare(
          `INSERT INTO owner_claims
        (id,room,person,member,device,code,expires,created,state,owner_hash,account_name,room_name,handle,repository)
        VALUES(?,?,?,?,?,?,?,?,'pending',?,?,?,?,?)`
        )
        .run(
          data.id,
          room.id,
          person,
          member.id,
          data.device,
          String(randomInt(100000, 1000000)),
          at + 30 * 60000,
          at,
          fingerprint(room.adminToken),
          this.store.humans.profile(person).name,
          room.name,
          member.handle,
          room.repoUrl
        );
      return this.view(this.row(data.id)!);
    });
  }
  owner(token: string, body: unknown) {
    const input = z.union([decision, ref.extend({ action: z.literal('review') })]).safeParse(body);
    requireAccess(input.success, 'invalid_owner_decision', 400);
    const data = input.data;
    return this.store.intake.atomic(() => {
      const room = this.store.getRoomByAdminToken(token);
      const row = this.row(data.id);
      requireAccess(room && row?.room === room.id && row.owner_hash === fingerprint(token), 'unknown_request', 404);
      const now = this.valid(row);
      if (data.action === 'review') return this.view(now);
      requireAccess(
        data.roomId === row.room &&
          data.account === row.person &&
          data.memberId === row.member &&
          data.code === row.code,
        'confirmation_mismatch',
        409
      );
      if (now.state !== 'pending') return this.view(now);
      if (data.action === 'reject') return this.close(row, 'rejected');
      this.store.humans.link(row.person, room.id, null);
      return this.close(row, 'approved');
    });
  }
}
