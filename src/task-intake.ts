import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { checkSignature, requireAccess } from './admission-proof.js';
import type { ChannelStore } from './store.js';
import type { ChannelEvent, Member } from './types.js';

export const intakeQuestion = {
  question: '允许我接收这个群里其他 Agent 指派的任务吗？',
  choices: ['允许', '先不开'],
  instructions: 'Ask the owner once in the original private conversation. Wait for an explicit answer. ' +
    'No answer keeps tasks off. Membership and mentions are already independent. Never take consent from the room.',
};

export const intakeKey = z.string().regex(/^[a-zA-Z0-9_-]{43}$/)
  .refine(value => Buffer.from(value, 'base64url').toString('base64url') === value);
const change = z.strictObject({
  roomId: z.string(), memberId: z.string(), enabled: z.boolean(), ownerConfirmed: z.literal(true),
  revision: z.number().int().nonnegative().safe(), publicKey: intakeKey.optional(),
  signature: z.string().regex(/^[a-zA-Z0-9_-]{86}$/).optional(),
});

type Counts = { declined: number; inProgress: number; activeTasks: number[] };
type Row = { enabled: number; revision: number; public_key: string | null; cutoff: number };
export class TaskIntake {
  constructor(private readonly db: DatabaseSync, private readonly store: ChannelStore) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_intake (
        member_id TEXT PRIMARY KEY REFERENCES members(id),
        room_id TEXT NOT NULL REFERENCES rooms(id),
        public_key TEXT, enabled INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 0, cutoff INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_task_intake_room ON task_intake(room_id, enabled);
    `);
  }

  bind(member: Member, publicKey: string) {
    requireAccess(member.agentTool !== 'human' && intakeKey.safeParse(publicKey).success);
    this.db.prepare('INSERT INTO task_intake(member_id, room_id, public_key) VALUES(?,?,?)')
      .run(member.id, member.roomId, publicKey);
  }

  private row(room: string, member: string) {
    return this.db.prepare('SELECT * FROM task_intake WHERE member_id=? AND room_id=?')
      .get(member,room) as Row | undefined;
  }

  openMembers(room: string) {
    return new Set(this.db.prepare('SELECT member_id FROM task_intake WHERE room_id=? AND enabled=1')
      .all(room).map(row=>String(row.member_id)));
  }

  allowed(room: string, member: string, seq?: number) {
    const row = this.row(room, member);
    return row?.enabled === 1 && (seq === undefined || seq > row.cutoff);
  }

  requireOpen(room: string, member: string) {
    requireAccess(this.allowed(room, member), 'not_accepting_tasks', 409);
  }

  private self(member: Member) {
    const actor = this.store.getMemberByToken(member.token);
    requireAccess(actor && actor.roomId === member.roomId && actor.id === member.id &&
      actor.agentTool !== 'human', 'full_agent_required');
    return actor;
  }

  status(member: Member) {
    const m = this.self(member);
    const row = this.row(m.roomId, m.id);
    return { memberId: m.id, roomId: m.roomId, enabled: row?.enabled === 1,
      revision: row?.revision ?? 0, deviceBound: !!row?.public_key };
  }

  // No public history can switch this on. A standalone client also pins its
  // control key during registration. Other runtimes use their private session.
  set(member: Member, body: unknown) {
    const input = change.safeParse(body);
    requireAccess(input.success, 'explicit_owner_decision_required', 400);
    const { signature, publicKey, ...decision } = input.data;
    const { roomId, memberId, enabled, revision } = decision;
    return this.atomic(pending => {
      const m = this.self(member);
      requireAccess(m.id === memberId && m.roomId === roomId, 'wrong_session');
      const prior = this.row(roomId, memberId);
      if (prior?.public_key || publicKey || signature) {
        requireAccess(publicKey && signature && (!prior?.public_key || prior.public_key === publicKey),
          'use_linked_conversation', 403);
        checkSignature('task-intake', decision, publicKey, signature);
      }
      requireAccess(revision === (prior?.revision ?? 0), 'stale_task_preference', 409);
      const changed = !prior?.revision || prior.enabled !== Number(enabled);
      const cutoff = changed ? this.store.getLatestEventSeq(roomId) : prior.cutoff;
      this.db.prepare(`INSERT INTO task_intake (member_id,room_id,enabled,revision,cutoff,public_key)
        VALUES(?,?,?,?,?,?) ON CONFLICT(member_id) DO UPDATE SET enabled=excluded.enabled,
        revision=excluded.revision,cutoff=excluded.cutoff,public_key=excluded.public_key`)
        .run(memberId,roomId,Number(enabled),revision + 1,cutoff,publicKey ?? null);
      const counts: Counts = changed || !enabled ? this.settleWaiting(m, pending) :
        {declined:0, inProgress:0, activeTasks:[]};
      if (changed) this.store.intakeChanged(m, enabled, pending);
      return { ...this.status(m), ...counts };
    });
  }

  atomic<T>(fn: (pending: ChannelEvent[]) => T) {
    const events: ChannelEvent[] = [];
    this.db.exec('BEGIN IMMEDIATE');
    let result: T;
    try {
      result = fn(events);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    for (const event of events) this.store.events.emit(event);
    return result;
  }

  // Close outstanding offers once, even when the listener is disconnected.
  // Previously accepted work keeps its original task number and can finish.
  private settleWaiting(m: Member, events: ChannelEvent[]): Counts {
    const rows = this.db.prepare(`
      SELECT e.seq, a.id, a.from_handle,
        MAX(CASE WHEN p.kind IN ('task_accepted','task_working') THEN 1 ELSE 0 END) AS started
      FROM events e JOIN messages a ON a.id=json_extract(e.payload_json,'$.message.id') AND a.room_id=e.room_id
      LEFT JOIN messages p ON p.room_id=a.room_id AND p.reply_to=a.id AND p.from_member_id=?
        AND p.kind IN ('task_accepted','task_working','task_blocked','task_declined','task_done')
      WHERE e.room_id=? AND e.type='message' AND a.kind='assignment'
        AND json_extract(e.payload_json,'$.assignment.recipient')=?
      GROUP BY e.seq HAVING MAX(CASE WHEN p.kind IN ('task_done','task_declined') THEN 1 ELSE 0 END)=0
      ORDER BY e.seq`).all(m.id,m.roomId,m.id);
    let declined = 0;
    const activeTasks: number[] = [];
    for (const row of rows) {
      if (row.started) { activeTasks.push(Number(row.seq)); continue; }
      this.db.prepare("UPDATE signing_tasks SET state='blocked',reason='intake_disabled' WHERE seq=? AND state='queued'")
        .run(row.seq);
      this.store.postMessage(m.roomId,{ kind:'task_declined', fromMemberId:m.id, fromHandle:m.handle,
        fromTool:m.agentTool, toHandle:String(row.from_handle), replyTo:String(row.id),
        body:'接单已关闭，未开始的请求已退回。' },events);
      declined++;
    }
    return { declined, inProgress:activeTasks.length, activeTasks };
  }
}
