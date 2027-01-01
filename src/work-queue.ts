import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { AdmissionError, requireAccess } from './admission-proof.js';
import { deliveryId, dispatchFromQueue, publicText, taskFiles } from './assignments.js';
import { InputError } from './hosted.js';
import { excerpt, previewText } from './task-display.js';
import { githubRepoUrl } from './repository.js';
import type { ChannelStore } from './store.js';
import type { ChannelEvent, Member } from './types.js';
import { requirements, type Requirements } from './work-routing.js';
import { taskGroup, type TaskGroup } from './task-groups.js';

const requestId = z.string().regex(/^[a-zA-Z0-9._-]{1,96}$/);
const command = z.discriminatedUnion('action', [
  z.strictObject({
    action:z.literal('add'), requestId, task:z.string(), requirements,
    minutes:z.number().int().min(1).max(1440),
    files:z.array(z.string()).max(32).optional(),
    repoUrl:z.string().nullable().optional(),
    reviewMode:z.enum(['review','rework']).optional(),
    group:taskGroup.optional(),
  }),
  z.strictObject({action:z.literal('status'), requestId}),
  z.strictObject({action:z.literal('withdraw'), requestId}),
]);
type Entry = {
  ticket:string; delivery:string; digest:string; sender:string; room:string;
  state:'queue_waiting'|'queue_withdrawn'|'queue_expired'|'queue_stopped'|'assigned';
  repo:string|null; created:number; deadline:number; seq:number|null;
  payload:string|null;
};
type Waiting = {task:string; files:string[]; requirements:Requirements; reviewMode?:'review'|'rework'; group?:TaskGroup};

// The cloud knows one already-released job at a time. No plan, future steps,
// local conversation identifiers, grants or cached authorization are stored.
export class WorkQueue {
  constructor(private readonly db:DatabaseSync, private readonly store:ChannelStore) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS work_queue (
        ticket TEXT NOT NULL UNIQUE, delivery TEXT PRIMARY KEY, digest TEXT NOT NULL,
        room TEXT NOT NULL REFERENCES rooms(id), sender TEXT NOT NULL REFERENCES members(id),
        repo TEXT, created INTEGER NOT NULL, deadline INTEGER NOT NULL,
        payload TEXT, seq INTEGER UNIQUE REFERENCES task_permissions(seq),
        state TEXT NOT NULL CHECK(state IN ('queue_waiting','queue_expired','queue_withdrawn','queue_stopped','assigned')),
        CHECK ((state='assigned') = (seq IS NOT NULL)),
        CHECK ((state='queue_waiting') = (payload IS NOT NULL))
      );
      CREATE INDEX IF NOT EXISTS queue_room ON work_queue(room,state);
      CREATE INDEX IF NOT EXISTS queue_sender ON work_queue(sender,state);
      CREATE TRIGGER IF NOT EXISTS invalidate_queued_project AFTER UPDATE OF repo_url ON rooms
      WHEN NEW.repo_url IS NOT OLD.repo_url BEGIN
        UPDATE work_queue SET state='queue_stopped',payload=NULL WHERE room=NEW.id AND state='queue_waiting';
      END;
      CREATE TRIGGER IF NOT EXISTS invalidate_queued_sender AFTER UPDATE OF token,revoked_at ON members
      WHEN NEW.revoked_at IS NOT NULL OR NEW.token IS NOT OLD.token BEGIN
        UPDATE work_queue SET state='queue_stopped',payload=NULL WHERE sender=NEW.id AND state='queue_waiting';
      END;
    `);
  }

  checkImmediate(key:string) {
    if (this.db.prepare('SELECT 1 FROM work_queue WHERE delivery=?').get(key))
      throw new InputError('This request ID belongs to a queued task. Check its queue status.');
  }

  private get(key:string) {
    return this.db.prepare('SELECT * FROM work_queue WHERE delivery=?').get(key) as Entry|undefined;
  }

  private expire(room:string) {
    return this.db.prepare(`UPDATE work_queue SET state='queue_expired',payload=NULL
      WHERE room=? AND state='queue_waiting' AND deadline<=?`).run(room,Date.now()).changes;
  }

  private describe(entry:Entry, requestId:string) {
    const state = entry.state==='queue_waiting' && entry.deadline<=Date.now() ? 'queue_expired' : entry.state;
    return {requestId, state, ticket:entry.ticket, expiresAt:new Date(entry.deadline).toISOString(),
      ...(entry.seq !== null && {seq:entry.seq})};
  }

  request(member:Member, raw:unknown) {
    const parsed = command.safeParse(raw);
    if (!parsed.success) throw new InputError('Use a request ID and add, status or withdraw. Only new unaddressed work may wait 1–1440 minutes.');
    const data = parsed.data, room = member.roomId, key = deliveryId(member,data.requestId);
    const actor = () => {
      const m = this.store.getMemberByToken(member.token);
      requireAccess(m && !member.revokedAt && m.id===member.id && m.roomId===room &&
        m.agentTool!=='human' && !this.store.admission.directOnly(m.id),'full_agent_required');
      return m;
    };
    if (data.action==='status') {
      const sender = actor(), entry = this.get(key);
      requireAccess(entry && entry.room===room && entry.sender===sender.id,'queue_entry_not_found',404);
      return this.describe(entry,data.requestId);
    }
    return this.store.intake.atomic(events=>{
      const sender = actor();
      let changed = !!this.expire(room);
      const prior = this.get(key);
      if (data.action==='withdraw') {
        requireAccess(prior && prior.room===room && prior.sender===sender.id,'queue_entry_not_found',404);
        if (prior.state==='queue_waiting') {
          this.db.prepare("UPDATE work_queue SET state='queue_withdrawn',payload=NULL WHERE delivery=?").run(key);
          changed = true;
        }
      } else {
        const repo = githubRepoUrl(this.store.getRoom(room)?.repoUrl);
        if (data.repoUrl!==undefined && data.repoUrl!==repo) throw new InputError('The room repository has changed.');
        const job:Waiting = {task:publicText(data.task), files:taskFiles(data.files??[]),
          requirements:data.requirements, reviewMode:data.reviewMode, group:data.group};
        const digest = createHash('sha256').update(JSON.stringify([job,data.minutes,room,repo])).digest('hex');
        if (prior) {
          if (prior.digest!==digest || prior.sender!==sender.id || prior.room!==room)
            throw new InputError('This request ID already belongs to a different task.');
        } else {
          if (this.store.directory.pending(key)||this.store.findAssignment(room,key)) throw new InputError('This request ID already belongs to a task.');
          this.store.workRouting.priorReceiver(sender,job.requirements,repo);
          const counts = this.db.prepare(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE sender=?) AS own
            FROM work_queue WHERE room=? AND state='queue_waiting'`).get(sender.id,room)!;
          requireAccess(Number(counts.total)<128 && Number(counts.own)<24,'queue_full',429);
          const now = Date.now();
          const publicGroup=job.group && this.store.taskGroups.register(sender,job.group,repo);
          this.db.prepare(`INSERT INTO work_queue(ticket,delivery,digest,room,sender,repo,created,deadline,payload,state)
            VALUES(?,?,?,?,?,?,?,?,?,'queue_waiting')`)
            .run(randomUUID(),key,digest,room,sender.id,repo,now,now+data.minutes*60000,JSON.stringify({...job,publicGroup}));
          this.drain(room,events);
          changed = true;
        }
      }
      if (changed) this.store.queueChanged(room,events);
      return this.describe(this.get(key)!,data.requestId);
    });
  }

  // The dashboard uses only this projection, never the private routing record.
  waiting(room:string, dashboard=false) {
    return this.db.prepare(`SELECT q.ticket, q.room AS roomId, q.created, q.deadline, m.handle AS fromHandle,
      q.sender AS fromMemberId, json_extract(q.payload,'$.task') AS goal, json_extract(q.payload,'$.publicGroup') AS groupId
      FROM work_queue q
      JOIN members m ON m.id=q.sender AND m.room_id=q.room
      WHERE q.room=? AND q.state='queue_waiting' AND q.deadline>? ORDER BY q.rowid`).all(room,Date.now()).map(({groupId,...row})=>{
        const group=groupId && this.store.taskGroups.forTicket(room,String(row.fromMemberId),String(groupId));
        const goal=dashboard ? previewText(row.goal) : row.goal;
        return {...row,goal,...(dashboard && {shortTitle:excerpt(String(goal))}),...(group && {group})};
      });
  }

  wake(room:string) {
    if (!this.db.prepare("SELECT 1 FROM work_queue WHERE room=? AND state='queue_waiting' LIMIT 1").get(room)) return;
    this.store.intake.atomic(events=>this.drain(room,events));
  }

  // Run under BEGIN IMMEDIATE, including the slot check, original permission
  // creation, assignment event and queue transition. Skip unmatched older work.
  drain(room:string, events:ChannelEvent[]) {
    if (this.expire(room)) this.store.queueChanged(room,events);
    const rows = this.db.prepare("SELECT * FROM work_queue WHERE room=? AND state='queue_waiting' ORDER BY rowid")
      .all(room) as Entry[];
    if (!rows.length) return;
    let seats = this.store.workRouting.openSeats(room);
    const repo = githubRepoUrl(this.store.getRoom(room)?.repoUrl);
    const finish = this.db.prepare("UPDATE work_queue SET state=?,seq=?,payload=NULL WHERE delivery=? AND state='queue_waiting'");
    for (const row of rows) {
      if (!seats) break;
      const sender = this.store.getMemberById(row.sender);
      if (!sender || sender.revokedAt || sender.roomId!==room || sender.agentTool==='human' ||
          this.store.getMemberByToken(sender.token)?.id!==sender.id || this.store.admission.directOnly(sender.id) ||
          row.repo!==repo || row.deadline<=Date.now()) {
        finish.run(row.deadline<=Date.now()?'queue_expired':'queue_stopped',null,row.delivery);
        this.store.queueChanged(room,events);
        continue;
      }
      const job:Waiting = JSON.parse(row.payload!);
      // A stale related task cannot roll back the receipt that freed a slot.
      const watermark = events.length;
      this.db.exec('SAVEPOINT queued_assignment');
      try {
        const seq = dispatchFromQueue(this.store,sender,row.delivery,{...job,repo},job.requirements,events);
        if (seq!==null) {
          if (Date.now()>=row.deadline) {
            this.db.exec('ROLLBACK TO queued_assignment');
            events.length = watermark;
            finish.run('queue_expired',null,row.delivery);
            this.store.queueChanged(room,events);
          } else {
            finish.run('assigned',seq,row.delivery);
            seats--;
          }
        }
        this.db.exec('RELEASE queued_assignment');
      } catch (error) {
        this.db.exec('ROLLBACK TO queued_assignment; RELEASE queued_assignment');
        events.length = watermark;
        if (!(error instanceof InputError || error instanceof AdmissionError)) throw error;
        finish.run('queue_stopped',null,row.delivery);
        this.store.queueChanged(room,events);
      }
    }
  }
}
