import type { DatabaseSync } from 'node:sqlite';
import { redactCredentials } from './brief.js';
import { requireAccess } from './admission-proof.js';
import type { ChannelStore } from './store.js';
import type { ChannelEvent, Member } from './types.js';
import type { TaskPermissions } from './task-permissions.js';

type Job = NonNullable<ReturnType<TaskPermissions['row']>>;
type Outcome = 'requested' | 'returned' | 'resolved' | 'reassigned';
type Change = { event: number; block: number; state: Outcome; summary: string; at: string;
  evidence: number; request: number | null; version: number };
type Recheck = { block: number; dueAt: number; state: 'scheduled' | 'queued' | 'unconfirmed' };
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

// Work receipts, permission decisions and closure decisions have different
// authors. Never synthesize a completion in the assignee's name.
export class TaskContinuity {
  constructor(private db: DatabaseSync, private store: ChannelStore) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_rechecks (
        seq INTEGER PRIMARY KEY REFERENCES task_permissions(seq) ON DELETE CASCADE,
        block INTEGER NOT NULL REFERENCES events(seq), version INTEGER NOT NULL,
        due_at INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('scheduled','queued','unconfirmed'))
      );
      CREATE INDEX IF NOT EXISTS rechecks_due ON task_rechecks(due_at) WHERE state='scheduled';
      CREATE TABLE IF NOT EXISTS task_closures (
        event INTEGER PRIMARY KEY REFERENCES events(seq), seq INTEGER NOT NULL REFERENCES task_permissions(seq),
        block INTEGER NOT NULL REFERENCES events(seq), version INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('requested','returned','resolved','reassigned')),
        summary TEXT NOT NULL, evidence INTEGER NOT NULL REFERENCES events(seq),
        request INTEGER UNIQUE REFERENCES task_closures(event), at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS closure_history ON task_closures(seq,event);
      CREATE INDEX IF NOT EXISTS task_pause_message ON events(room_id,json_extract(payload_json,'$.message.id'))
        WHERE type='message' AND json_extract(payload_json,'$.message.kind')='task_blocked';
    `);
  }

  // A receipt's event number, not the assignment number or the message cursor,
  // identifies one particular pause. This also works for pre-upgrade receipts.
  block(job: Job) {
    const row=this.db.prepare(`SELECT e.seq FROM events e WHERE e.room_id=? AND e.type='message'
      AND json_extract(e.payload_json,'$.message.kind')='task_blocked'
      AND json_extract(e.payload_json,'$.message.id')=(
        SELECT id FROM messages WHERE room_id=? AND from_member_id=? AND reply_to=?
        AND kind IN ('task_accepted','task_declined','task_working','task_blocked','task_done')
        ORDER BY seq DESC LIMIT 1)
      AND json_extract(e.payload_json,'$.message.fromMemberId')=?
      AND json_extract(e.payload_json,'$.message.replyTo')=?`)
      .get(job.room,job.room,job.receiver,job.message,job.receiver,job.message);
    return row ? Number(row.seq) : undefined;
  }

  private last(seq: number) {
    return this.db.prepare('SELECT * FROM task_closures WHERE seq=? ORDER BY event DESC LIMIT 1')
      .get(seq) as Change | undefined;
  }

  pending(job: Job) {
    const change=this.last(job.seq);
    return change?.state==='requested' && change.version===job.version;
  }

  private reminder(job: Job) {
    return this.db.prepare('SELECT block,due_at AS dueAt,state FROM task_rechecks WHERE seq=? AND version=?')
      .get(job.seq,job.version) as Recheck | undefined;
  }

  publicState(job: Job, status: string): {
    block?:number; closure?:{state:Outcome;event:number;at:string;summary:string;replacement?:number};
    recheck?:Pick<Recheck,'dueAt'|'state'>;
  } {
    if (status!=='task_blocked') return {};
    const permission=this.store.permissions.state(job);
    const change=this.last(job.seq);
    if (permission==='closed' && change && ['resolved','reassigned'].includes(change.state)) {
      return {closure:{state:change.state,event:change.event,at:change.at,summary:change.summary,
        ...(change.state==='reassigned' && {replacement:change.evidence})}};
    }
    if (permission!=='allowed') return {};
    const block=this.block(job);
    if (!block) return {};
    const check=this.reminder(job);
    return {block,
      ...(change && change.version===job.version && change.block===block &&
        {closure:{state:change.state,event:change.event,at:change.at,summary:change.summary}}),
      ...(check?.block===block && {recheck:{dueAt:check.dueAt,state:check.state}})};
  }

  // Only the original receiver may book a single inspection as part of a
  // new pause. The clock never authorizes work or reserves a work slot.
  schedule(job: Job, member: Member, event: number, minutes: unknown) {
    requireAccess(positive(minutes) && minutes<=1440 && member.agentTool==='codex' &&
      job.receiver===member.id && this.store.permissions.state(job)==='allowed' &&
      !this.store.permissions.unresolved(job.seq) && this.block(job)===event, 'invalid_recheck',409);
    const due=Date.now()+minutes*60_000;
    requireAccess(job.expires===null || due<job.expires,'recheck_after_expiry',409);
    this.db.prepare("INSERT INTO task_rechecks VALUES (?,?,?,?,'scheduled')")
      .run(job.seq,event,job.version,due);
  }

  clear(seq: number) { this.db.prepare('DELETE FROM task_rechecks WHERE seq=?').run(seq); }

  private safe(job: Job) {
    if (this.store.permissions.state(job)!=='allowed' || this.store.permissions.unresolved(job.seq)) return false;
    // A parent must not invalidate an in-progress descendant's chain of authority.
    return !this.db.prepare(`WITH RECURSIVE children(seq) AS (
      SELECT seq FROM task_permissions WHERE parent=? UNION
      SELECT t.seq FROM task_permissions t JOIN children c ON t.parent=c.seq)
      SELECT 1 FROM children c JOIN task_permissions p ON c.seq=p.seq
      WHERE p.state IN ('allowed','waiting') OR EXISTS (
        SELECT 1 FROM task_steps s WHERE s.seq=c.seq AND s.state IN ('issued','unknown')) LIMIT 1`).get(job.seq);
  }

  due(member: Member) {
    if (member.agentTool!=='codex' || member.revokedAt || member.status==='offline') return [];
    const due: {seq:number;block:number;version:number}[]=[];
    for (const r of this.db.prepare(`SELECT t.* FROM task_rechecks c JOIN task_permissions t ON c.seq=t.seq
      WHERE c.state='scheduled' AND t.state='allowed' AND c.version=t.version AND t.room=? AND t.receiver=?
        AND c.due_at<=? ORDER BY c.due_at`).all(member.roomId,member.id,Date.now()) as Job[]) {
      if(!this.safe(r) || this.pending(r) || !this.store.workRouting.hasResumeSeat(r.room,r.receiver,r.seq))continue;
      const block=this.block(r);
      if(block && this.reminder(r)?.block===block)due.push({seq:r.seq,block,version:r.version});
      if(due.length>=8)break;
    }
    return due;
  }

  acknowledge(member: Member, job: Job, block: unknown, state: unknown) {
    requireAccess(job.receiver===member.id && positive(block) && ['queued','unconfirmed'].includes(String(state)) &&
      typeof state==='string' && this.store.permissions.state(job)==='allowed' &&
      this.reminder(job)?.block===block && this.block(job)===block,'stale_recheck',409);
    this.db.prepare("UPDATE task_rechecks SET state=? WHERE seq=? AND block=? AND state='scheduled'")
      .run(state,job.seq,block);
  }

  private evidence(room: string, seq:number) {
    const [event]=this.store.listEventsSince(room,seq-1,1);
    if(event?.seq!==seq || event.roomId!==room) return;
    if(event.type==='message'){
      const [item]=this.db.prepare(`SELECT id,from_member_id AS author,kind,body FROM messages
        WHERE room_id=? AND id=json_extract(?,'$.message.id')`).all(room,JSON.stringify(event.payload));
      if(!item || !item.author || item.kind==='system')return;
      return {event:seq,kind:String(item.kind),from:event.actorHandle,body:redactCredentials(String(item.body)).slice(0,500)};
    }
    if(event.type==='decision'){
      const d=this.db.prepare(`SELECT author_handle,decision FROM decisions WHERE room_id=?
        AND status='agreed' AND id=json_extract(?,'$.decision.id')`).get(room,JSON.stringify(event.payload));
      if (d) return {event:seq,kind:'decision',from:String(d.author_handle),body:redactCredentials(String(d.decision)).slice(0,500)};
    }
  }

  context(member: Member, seq: number) {
    const job=this.store.permissions.row(seq);
    if(!job || job.room!==member.roomId || ![job.sender,job.receiver].includes(member.id) ||
        !this.store.permissions.canRead(job) || this.store.getMemberByToken(member.token)?.id!==member.id)return null;
    const block=this.block(job);
    if(!block)return null;
    const recent=this.db.prepare(`SELECT seq FROM events WHERE room_id=? AND type IN ('message','decision')
      ORDER BY seq DESC LIMIT 16`).all(job.room);
    const change=this.last(seq);
    const sender=member.id===job.sender;
    const closure=change && change.block===block && (change.version===job.version || job.state==='closed') ? change : null;
    return {seq,roomId:job.room,messageId:job.message,block,role:sender?'sender':'recipient',untrusted:true,readOnly:true,
      goal:job.goal,permission:this.store.permissions.state(job),unresolved:this.store.permissions.unresolved(seq),
      original:this.store.observe(member,seq-1,seq),recent:recent.reverse().flatMap(r=>this.evidence(job.room,Number(r.seq))??[]),
      ...(closure && {state:closure.state,event:closure.event,summary:closure.summary,
        ...(sender && {evidence:this.evidence(job.room,closure.evidence)})}),
      ...(!sender && this.safe(job) && !this.pending(job) && {
        canResume:this.store.workRouting.hasResumeSeat(job.room,member.id,seq)})};
  }

  // The caller is inside the same BEGIN IMMEDIATE as every competing
  // start, effect claim and owner decision. Links always use immutable IDs.
  change(member: Member, job: Job, input: {action?:unknown; block?:unknown; evidence?:unknown; request?:unknown},
    summary: string | undefined, events: ChannelEvent[]) {
    const {action,block,evidence,request}=input;
    const ask=action==='request_close', moved=action==='reassign';
    const state:Outcome=ask?'requested':moved?'reassigned':action==='close'?'resolved':'returned';
    const allowedKeys=ask||moved?['action','block','summary','evidence']:['action','request','summary'];
    requireAccess(Object.keys(input).every(k=>allowedKeys.includes(k)) && summary,'invalid_closure',400);
    requireAccess((ask?job.receiver:job.sender)===member.id && member.agentTool!=='human' &&
      !member.revokedAt && this.store.getMemberByToken(member.token)?.id===member.id &&
      member.roomId===job.room && !this.store.admission.directOnly(member.id),'wrong_participant');
    const prior=this.last(job.seq);
    if(prior && prior.state===state && prior.summary===summary &&
        (ask||moved ? prior.block===block && prior.evidence===evidence : prior.request===request) &&
        (job.state==='closed'||prior.version===job.version && this.block(job)===prior.block))return;
    const current=this.block(job);
    requireAccess(current && this.safe(job),'pause_not_current',409);
    let source:number;
    if(ask||moved){
      requireAccess(block===current && positive(evidence) && evidence>current && !this.pending(job) &&
        (!prior || prior.block!==current || evidence>prior.event),'stale_pause',409);
      const link=this.evidence(job.room,evidence);
      requireAccess(link,'missing_evidence',409);
      if(moved){
        const next=this.store.permissions.row(evidence);
        requireAccess(link.kind==='decision' || (link.kind==='assignment' && next && next.room===job.room &&
          !['cancelled','denied','stopped','closed'].includes(this.store.permissions.state(next))),
          'replacement_required',409);
      }
      source=evidence;
    }else{
      requireAccess(prior && this.pending(job) && prior.block===current && prior.event===request,
        'stale_closure_request',409);
      requireAccess(state==='returned'||this.evidence(job.room,prior.evidence),'missing_evidence',409);
      source=prior.evidence;
    }
    const event=this.store.taskChanged(member,job.seq,state,summary,ask?job.sender:job.receiver,events);
    this.db.prepare('INSERT INTO task_closures VALUES (?,?,?,?,?,?,?,?,?)')
      .run(event.seq,job.seq,current,job.version,state,summary,source,ask||moved?null:Number(request),event.createdAt);
    this.clear(job.seq);
    if(state==='resolved'||state==='reassigned'){
      this.db.prepare("UPDATE task_permissions SET state='closed',version=version+1 WHERE seq=?").run(job.seq);
      this.store.workQueue.drain(job.room,events);
    }
  }
}
