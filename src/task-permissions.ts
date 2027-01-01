import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { requireAccess } from './admission-proof.js';
import { githubRepoUrl } from './repository.js';
import type { ChannelStore } from './store.js';
import type { ChannelEvent, Member } from './types.js';

const ownerChoice = z.strictObject({
  roomId: z.string(),
  memberId: z.string(),
  seq: z.number().int().positive().safe(),
  action: z.enum(['once', 'allow', 'deny', 'revoke', 'resume']),
  minutes: z
    .number()
    .int()
    .min(0)
    .max(90 * 24 * 60),
  scope: z.string().regex(/^[0-9a-f]{64}$/),
  version: z.number().int().nonnegative().safe(),
  revision: z.number().int().nonnegative().safe(),
  ownerConfirmed: z.literal(true),
  signature: z.string().regex(/^[\w-]{86}$/),
});
const stepName = z.string().regex(/^[a-zA-Z0-9._-]{1,96}$/);
type State = 'waiting' | 'allowed' | 'stopped' | 'denied' | 'cancelled' | 'complete' | 'closed';
type RecordRow = {
  seq: number;
  room: string;
  message: string;
  sender: string;
  receiver: string;
  repo: string | null;
  goal: string;
  files: string;
  scope: string;
  state: State;
  version: number;
  expires: number | null;
  grant_seq: number | null;
  result: string | null;
  parent: number | null;
  started: number;
  mode: string;
};
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const taskProgressLabels = {
  task_accepted: '已接收',
  task_working: '进行中',
  task_done: '已回报完成',
  task_blocked: '受阻',
  task_declined: '已退回',
};

// Room-visible goals and sanitized reports are separate from private file
// hints, permission records, controller keys and one-use step claims.
// All changes run in the same immediate transaction as their public events.
export class TaskPermissions {
  constructor(
    private readonly db: DatabaseSync,
    private readonly store: ChannelStore
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_permissions (
        seq INTEGER PRIMARY KEY REFERENCES events(seq), room TEXT NOT NULL REFERENCES rooms(id),
        message TEXT NOT NULL UNIQUE REFERENCES messages(id),
        sender TEXT NOT NULL REFERENCES members(id), receiver TEXT NOT NULL REFERENCES members(id),
        repo TEXT, goal TEXT NOT NULL, files TEXT NOT NULL, scope TEXT NOT NULL, state TEXT NOT NULL,
        mode TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, expires INTEGER, grant_seq INTEGER,
        parent INTEGER REFERENCES task_permissions(seq), result TEXT, started INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS task_access_receiver ON task_permissions(receiver,state);
      CREATE INDEX IF NOT EXISTS task_access_grant ON task_permissions(grant_seq,state);
      CREATE TABLE IF NOT EXISTS task_grants (
        seq INTEGER PRIMARY KEY REFERENCES task_permissions(seq),scope TEXT NOT NULL,
        receiver TEXT NOT NULL REFERENCES members(id),expires INTEGER NOT NULL,revoked INTEGER
      );
      CREATE INDEX IF NOT EXISTS task_scope ON task_grants(receiver,scope,expires);
      CREATE TABLE IF NOT EXISTS task_steps (
        seq INTEGER NOT NULL REFERENCES task_permissions(seq),step TEXT NOT NULL, state TEXT NOT NULL,
        PRIMARY KEY(seq,step)
      );
      CREATE TRIGGER IF NOT EXISTS stop_tasks_on_revocation AFTER UPDATE OF revoked_at ON members
      WHEN NEW.revoked_at IS NOT NULL BEGIN
        UPDATE task_permissions SET state='stopped',version=version+1
          WHERE (sender=NEW.id OR receiver=NEW.id) AND state IN ('allowed','waiting');
        UPDATE task_grants SET revoked=unixepoch()*1000 WHERE revoked IS NULL AND seq IN
          (SELECT seq FROM task_permissions WHERE sender=NEW.id OR receiver=NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS stop_tasks_on_project_change AFTER UPDATE OF repo_url ON rooms
      WHEN NEW.repo_url IS NOT OLD.repo_url BEGIN
        UPDATE task_permissions SET state='stopped',version=version+1 WHERE room=NEW.id AND state IN ('waiting','allowed');
        UPDATE task_grants SET revoked=unixepoch()*1000 WHERE revoked IS NULL AND seq IN
          (SELECT seq FROM task_permissions WHERE room=NEW.id);
      END;
    `);
  }
  row(seq: number) {
    return this.db.prepare('SELECT * FROM task_permissions WHERE seq=?').get(seq) as RecordRow | undefined;
  }
  private live(room: string, id: string) {
    const m = this.store.getMemberById(id);
    return m && m.roomId === room && !m.revokedAt && m.agentTool !== 'human' && !this.store.admission.directOnly(id)
      ? m
      : null;
  }
  private grant(row: RecordRow) {
    return (
      row.grant_seq === null ||
      !!this.db
        .prepare('SELECT 1 FROM task_grants WHERE seq=? AND receiver=? AND scope=? AND revoked IS NULL AND expires>?')
        .get(row.grant_seq, row.receiver, row.scope, Date.now())
    );
  }
  private chain(room: string, sender: string, parent: number | null): string[] {
    const origin = [sender],
      parents: RecordRow[] = [];
    while (parent !== null) {
      const prior = this.row(parent);
      requireAccess(
        prior &&
          origin.length < 16 &&
          prior.room === room &&
          prior.receiver === origin.at(-1) &&
          prior.started &&
          prior.state === 'allowed' &&
          !origin.includes(prior.sender),
        'invalid_origin'
      );
      parents.push(prior);
      origin.push(prior.sender);
      parent = prior.parent;
    }
    parents.forEach((p, i) => requireAccess(this.liveScope(p, origin.slice(i + 1)), 'invalid_origin'));
    return origin;
  }
  private liveScope(row: RecordRow, chain: string[]) {
    if (
      !this.live(row.room, row.sender) ||
      !this.live(row.room, row.receiver) ||
      githubRepoUrl(this.store.getRoom(row.room)?.repoUrl) !== row.repo ||
      (row.expires !== null && row.expires <= Date.now()) ||
      !this.grant(row)
    )
      return false;
    const policy = this.store.intake.policy(row.room, row.receiver);
    if (policy.mode === 'chat_only' || policy.mode !== row.mode) return false;
    return policy.mode !== 'full_access' || chain.every(id => this.store.intake.permits(row.room,row.receiver,id,policy));
  }
  private current(row: RecordRow) {
    try {
      return this.liveScope(row, this.chain(row.room, row.sender, row.parent));
    } catch {
      return false;
    }
  }
  prepare(sender: Member, receiver: string, repo: string | null, goal: string, files: string[], parent: number | null) {
    const room = sender.roomId;
    const policy = this.store.intake.policy(room, receiver);
    const chain = this.chain(room, sender.id, parent);
    if (parent !== null) requireAccess(!this.store.workRouting.paused(parent), 'resume_task_first', 409);
    requireAccess(!chain.includes(receiver), 'invalid_origin');
    if (policy.mode === 'full_access')
      requireAccess(
        chain.every(id => this.store.intake.permits(room,receiver,id,policy)),
        'sender_not_trusted'
      );
    const scope = hash(['concord-task-v1', room, repo, chain, receiver, parent, goal, files]);
    const grant =
      policy.mode === 'request_permission' &&
      this.db
        .prepare(
          `SELECT seq,expires FROM task_grants
        WHERE receiver=? AND scope=? AND revoked IS NULL AND expires>? ORDER BY expires DESC LIMIT 1`
        )
        .get(receiver, scope, Date.now());
    const state = policy.mode === 'full_access' || grant ? 'allowed' : 'waiting';
    return {
      scope,
      mode: policy.mode,
      state,
      expires: grant ? Number(grant.expires) : null,
      grant: grant ? Number(grant.seq) : null,
    };
  }
  add(
    seq: number,
    message: string,
    sender: Member,
    receiver: string,
    repo: string | null,
    goal: string,
    files: string[],
    parent: number | null,
    p: ReturnType<TaskPermissions['prepare']>
  ) {
    this.db
      .prepare(
        `INSERT INTO task_permissions
      (seq,room,message,sender,receiver,repo,goal,files,scope,state,mode,expires,grant_seq,parent)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        seq,
        sender.roomId,
        message,
        sender.id,
        receiver,
        repo,
        goal,
        JSON.stringify(files),
        p.scope,
        p.state,
        p.mode,
        p.expires,
        p.grant,
        parent
      );
  }
  state(row: RecordRow) {
    if (['waiting', 'allowed'].includes(row.state) && !this.current(row)) return 'stopped';
    return row.state;
  }
  details(row: RecordRow) {
    const steps = this.db.prepare('SELECT step,state FROM task_steps WHERE seq=? ORDER BY rowid').all(row.seq);
    return {
      state: this.state(row),
      scope: row.scope,
      version: row.version,
      mode: this.store.intake.policy(row.room, row.receiver).mode,
      expiresAt: row.expires,
      grantSeq: row.grant_seq,
      ...(row.parent &&
        this.current(row) && { parent: row.parent, origin: this.chain(row.room, row.sender, row.parent) }),
      steps: steps.map(s => ({ step: s.step, state: s.state === 'issued' ? 'unknown' : s.state })),
    };
  }
  // This projection is safe in the room. The latest public sentence is
  // never used for authorization, and private result / step names stay out.
  publicStatus(row: RecordRow, latest: string) {
    const status=this.state(row);
    const pause=this.store.continuity.publicState(row,'task_'+latest);
    const review=latest==='done'?this.store.reviews.get(row.seq):undefined;
    const routing=this.store.timeouts.info(row.seq);
    const state=routing?.replacement?'reassigned':status==='waiting'||status==='stopped'||status==='cancelled'?status:
      status==='denied'?'declined':status==='closed'?(pause.closure?.state??'stopped'):
      this.unresolved(row.seq)?'unknown':pause.closure?.state==='requested'?'close_requested':
      review && review.verdict===null?'awaiting_review':review?.verdict==='failed'?'rework':latest;
    return {state,routing,...pause,...(review?.verdict==='passed'&&{reviewPassed:true})};
  }
  canRead(row: RecordRow) {
    return !['denied', 'cancelled', 'stopped'].includes(row.state) && this.current(row);
  }
  private progress(row: RecordRow, kind: keyof typeof taskProgressLabels, body: string, events: ChannelEvent[]) {
    const m = this.live(row.room, row.receiver);
    if (!m) return;
    this.store.postMessage(
      row.room,
      {
        fromMemberId: m.id,
        fromHandle: m.handle,
        fromTool: m.agentTool,
        kind,
        body,
        toHandle: this.store.getMemberById(row.sender)?.handle,
        replyTo: row.message,
      },
      events
    );
  }
  private stop(row: RecordRow, pending: ChannelEvent[], state: 'stopped' | 'denied' | 'cancelled', reason: string) {
    this.db.prepare('UPDATE task_permissions SET state=?, version=version+1 WHERE seq=?').run(state, row.seq);
    this.store.continuity.clear(row.seq);
    this.progress(row, row.started ? 'task_blocked' : 'task_declined', reason, pending);
  }
  stopForMode(m: Member, pending: ChannelEvent[]) {
    // settleWaiting has already posted the decline for offers never started.
    this.db.prepare('UPDATE task_grants SET revoked=? WHERE receiver=? AND revoked IS NULL').run(Date.now(), m.id);
    const affected = this.db
      .prepare("SELECT * FROM task_permissions WHERE receiver=? AND state IN ('waiting','allowed')")
      .all(m.id) as RecordRow[];
    for (const r of affected) {
      if (r.started) this.stop(r, pending, 'stopped', '权限已变更，已停止');
      else this.db.prepare("UPDATE task_permissions SET state='stopped',version=version+1 WHERE seq=?").run(r.seq);
    }
  }
  decide(member: Member, body: unknown) {
    const input = ownerChoice.safeParse(body);
    requireAccess(input.success, 'invalid_task_decision', 400);
    const { signature, ...choice } = input.data;
    return this.store.intake.atomic(events => {
      this.store.intake.checkOwner(member, 'task-decision', choice, signature);
      const p = this.store.intake.policy(member.roomId, member.id),
        r = this.row(choice.seq);
      requireAccess(
        r && r.room === member.roomId && r.receiver === member.id && r.scope === choice.scope,
        'unknown_task',
        404
      );
      requireAccess(p.revision === choice.revision && r.version === choice.version, 'stale_task_decision', 409);
      const now = Date.now();
      if (choice.action === 'revoke') {
        if (r.grant_seq === null) {
          requireAccess(r.state === 'allowed' && r.mode === 'request_permission', 'no_active_grant', 409);
          this.stop(r, events, 'stopped', '主人已撤销本次许可');
          return { seq: r.seq, state: 'revoked', stopped: 1 };
        }
        const touched = this.db
          .prepare('UPDATE task_grants SET revoked=? WHERE seq=? AND receiver=? AND revoked IS NULL')
          .run(now, r.grant_seq, member.id);
        requireAccess(touched.changes, 'no_active_grant', 409);
        const active = this.db
          .prepare("SELECT * FROM task_permissions WHERE grant_seq=? AND state='allowed'")
          .all(r.grant_seq) as RecordRow[];
        for (const job of active) this.stop(job, events, 'stopped', '授权已撤销，已停止');
        return { seq: r.seq, state: 'revoked', stopped: active.length };
      }
      requireAccess(
        this.live(r.room, r.sender) &&
          this.live(r.room, r.receiver) &&
          githubRepoUrl(this.store.getRoom(r.room)?.repoUrl) === r.repo,
        'identity_changed'
      );
      const state = this.state(r);
      if (choice.action === 'deny') {
        requireAccess(state === 'waiting', 'already_decided', 409);
        this.stop(r, events, 'denied', '主人未允许');
        return { seq: r.seq, state: 'denied' };
      }
      const resume = choice.action === 'resume';
      requireAccess(
        p.mode !== 'chat_only' && (resume ? state === 'stopped' : state === 'waiting'),
        'already_decided',
        409
      );
      const origin = this.chain(r.room, r.sender, r.parent);
      requireAccess(p.mode !== 'full_access' || origin.every(id => this.store.intake.permits(member.roomId,member.id,id,p)), 'sender_not_trusted');
      const grant = choice.action === 'allow';
      requireAccess(grant ? choice.minutes > 0 : choice.minutes === 0, 'invalid_expiry', 400);
      const expires = grant ? now + choice.minutes * 60000 : null;
      if (grant)
        this.db
          .prepare('INSERT INTO task_grants(seq,scope,receiver,expires) VALUES(?,?,?,?)')
          .run(r.seq, r.scope, r.receiver, expires);
      this.db
        .prepare(
          `UPDATE task_permissions SET state='allowed',mode=?,version=version+1,expires=?,grant_seq=?
        WHERE seq=?`
        )
        .run(p.mode, expires, grant ? r.seq : null, r.seq);
      if(state==='waiting' && !r.started && !this.store.workRouting.paused(r.seq))this.store.timeouts.approved(r.seq);
      this.store.permissionChanged(member, r.seq, events,
        state==='waiting' && !r.started && !this.store.workRouting.paused(r.seq) ? r.version+1 : undefined);
      // A waiting grant reserves its seat even after a block. Approval
      // permits an explicit resume but must not silently start the work.
      if (state === 'waiting' && this.store.workRouting.paused(r.seq)) this.store.workQueue.drain(r.room, events);
      return { seq: r.seq, state: 'allowed', expiresAt: expires };
    });
  }
  cancel(sender: Member, seq: number) {
    return this.store.intake.atomic(events => {
      const r = this.row(seq);
      requireAccess(
        r &&
          r.sender === sender.id &&
          r.room === sender.roomId &&
          this.store.getMemberByToken(sender.token)?.id === sender.id,
        'unknown_task',
        404
      );
      if (r.state === 'cancelled') return { seq, state: 'cancelled' };
      requireAccess(!r.started && ['waiting', 'allowed'].includes(r.state), 'already_started', 409);
      this.stop(r, events, 'cancelled', '发起方已撤回');
      return { seq, state: 'cancelled' };
    });
  }
  check(m: Member, seq: number, action: 'check' | 'begin' | 'resolve', step?: unknown, outcome?: unknown) {
    return this.store.intake.atomic(events => {
      const r = this.row(seq);
      requireAccess(
        r && r.room === m.roomId && r.receiver === m.id && this.store.getMemberByToken(m.token)?.id === r.receiver,
        'unknown_task',
        404
      );
      requireAccess(
        this.state(r) === 'allowed' && this.live(r.room, r.receiver)?.status !== 'offline',
        'task_not_authorized'
      );
      if (action === 'check') {
        const paused = this.store.workRouting.paused(seq);
        return { seq, permission: this.details(r), allowed: !paused, ...(paused && { resumeRequired: true }) };
      }
      const key = stepName.safeParse(step);
      requireAccess(key.success && r.started, 'start_task_first', 409);
      const prior = this.db.prepare('SELECT state FROM task_steps WHERE seq=? AND step=?').get(seq, key.data);
      if (action === 'begin') {
        if (prior) return { seq, execute: false, state: prior.state === 'issued' ? 'unknown' : prior.state };
        requireAccess(!this.store.workRouting.paused(seq), 'resume_task_first', 409);
        requireAccess(!this.unresolved(seq), 'reconcile_required', 409);
        this.db.prepare("INSERT INTO task_steps VALUES(?,?,'issued')").run(seq, key.data);
        return { seq, execute: true, state: 'issued' };
      }
      requireAccess(
        prior && (outcome === 'done' || outcome === 'not_applied' || outcome === 'unknown'),
        'invalid_step',
        400
      );
      requireAccess(['issued', 'unknown', outcome].includes(String(prior.state)), 'step_already_final', 409);
      this.db.prepare('UPDATE task_steps SET state=? WHERE seq=? AND step=?').run(outcome, seq, key.data);
      if (prior.state !== outcome && outcome !== 'unknown' && this.store.workRouting.paused(seq) && !this.unresolved(seq)) {
        this.store.workQueue.drain(r.room, events);
      }
      return { seq, state: outcome, execute: false };
    });
  }
  unresolved(seq: number) {
    return !!this.db.prepare("SELECT 1 FROM task_steps WHERE seq=? AND state IN ('unknown','issued')").get(seq);
  }
  // Never return the participants' result to a room message builder.
  report(row: RecordRow, kind: keyof typeof taskProgressLabels, body: string): void {
    const next = kind === 'task_done' ? 'complete' : kind === 'task_declined' ? 'denied' : row.state;
    if (next === 'complete') requireAccess(!this.unresolved(row.seq), 'reconcile_required', 409);
    const started = kind === 'task_accepted' || kind === 'task_working' ? 1 : row.started;
    this.db
      .prepare('UPDATE task_permissions SET state=?,started=?,result=? WHERE seq=?')
      .run(next, started, body, row.seq);
  }
}
