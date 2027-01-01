import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { dispatchFromQueue } from './assignments.js';
import { InputError } from './hosted.js';
import type { ChannelStore } from './store.js';
import type { ChannelEvent, Member } from './types.js';
import { requirements, type Requirements } from './work-routing.js';

export const contactTimeout=10*60*1000;
type Monitor = {seq:number; started:number|null; notified:number|null; next:number|null;
  policy:'pinned'|'profile'|'fallback'|'replacement'; criteria:string|null; moved:number|null};
export function fallbackRule(raw:unknown) {
  if(raw===undefined)return;
  const valid=requirements.safeParse(raw);
  if(!valid.success)throw new InputError('Specify an explicit fallback profile and any required environment constraints.');
  return valid.data;
}

// A delivery is a new assignment, never a change of recipient on an existing
// signed grant. Registration occurs only on creation; there is no backfill.
export class TaskTimeouts {
  constructor(private db:DatabaseSync,private store:ChannelStore){
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_contact (
        seq INTEGER PRIMARY KEY REFERENCES task_permissions(seq) ON DELETE CASCADE,
        policy TEXT NOT NULL CHECK(policy IN ('pinned','profile','fallback','replacement')),
        criteria TEXT, started INTEGER, notified INTEGER REFERENCES events(seq),
        next INTEGER UNIQUE REFERENCES task_permissions(seq), moved INTEGER REFERENCES events(seq)
      );
      CREATE INDEX IF NOT EXISTS contact_due ON task_contact(started) WHERE started IS NOT NULL;
      CREATE TRIGGER IF NOT EXISTS contact_stop AFTER UPDATE OF state,started ON task_permissions
        WHEN NEW.state NOT IN ('waiting','allowed') OR NEW.started=1 BEGIN
          UPDATE task_contact SET started=NULL WHERE seq=NEW.seq;
        END;
    `);
  }
  register(seq:number,automatic?:Requirements,fallback?:Requirements,replacement=false) {
    const job=this.store.permissions.row(seq)!;
    const policy=replacement?'replacement':automatic?'profile':fallback?'fallback':'pinned';
    this.db.prepare('INSERT INTO task_contact(seq,policy,criteria,started) VALUES (?,?,?,?)')
      .run(seq,policy,JSON.stringify(automatic??fallback??null),job.state==='allowed'?Date.now():null);
  }
  record(seq:number) {
    return this.db.prepare('SELECT * FROM task_contact WHERE seq=?').get(seq) as Monitor|undefined;
  }
  checkReplay(seq:number,fallback?:Requirements) {
    const row=this.record(seq);
    const prev=row?.policy==='fallback'?row.criteria:null;
    if(prev!==(fallback?JSON.stringify(fallback):null))throw new InputError('Cannot change the fallback of an existing request.');
  }
  approved(seq:number) {
    this.db.prepare('UPDATE task_contact SET started=? WHERE seq=? AND next IS NULL').run(Date.now(),seq);
  }
  stop(seq:number) {this.db.prepare('UPDATE task_contact SET started=NULL WHERE seq=?').run(seq);}
  contact(seq:number) {
    this.db.prepare('UPDATE task_contact SET started=? WHERE seq=? AND started IS NOT NULL')
      .run(Date.now(),seq);
  }
  info(seq:number) {
    const row=this.record(seq);
    if(!row)return;
    const job=row.notified?this.store.permissions.row(seq):undefined;
    const missed=job&&!row.next&&!job.started && job.state==='allowed' &&
      !this.store.workRouting.paused(seq) && !this.store.isListening(job.receiver) &&
      !(Date.parse(this.store.getMemberById(job.receiver)?.lastSeenAt||'')>Date.now()-contactTimeout);
    const previous=row.policy==='replacement'?this.db.prepare('SELECT seq FROM task_contact WHERE next=?').get(seq):null;
    return {pinned:row.policy==='pinned'||row.policy==='replacement',
      ...(previous && {previous:Number(previous.seq)}),
      ...(row.next && {replacement:row.next,event:row.moved}),
      ...(missed && row.notified && {unreachable:true,event:row.notified})};
  }
  // The sender can audit the exact relation even after the old recipient
  // disappears. Never return a secret, raw delivery key or another room.
  replacement(m:Member,seq:number) {
    const old=this.store.permissions.row(seq), next=this.record(seq)?.next;
    if(!old || old.room!==m.roomId || old.sender!==m.id || old.state!=='cancelled'||!next ||
        this.store.getMemberByToken(m.token)?.id!==m.id)return null;
    const job=this.store.permissions.row(next);
    if(!job || job.sender!==old.sender || job.room!==old.room || job.repo!==old.repo ||
        job.goal!==old.goal || job.files!==old.files || job.parent!==old.parent)return null;
    const [event]=this.store.listEventsSince(old.room,next-1,1);
    if(event?.seq!==next)return null;
    return {previous:seq,previousMessageId:old.message,seq:next,message:event.payload.message};
  }
  // Called by the server clock. A listener's long poll, an authenticated
  // check-in or a transport receipt proves contact. Calendar age alone does not.
  tick() {
    const now=Date.now();
    const candidates=this.db.prepare(`SELECT seq FROM task_contact WHERE started IS NOT NULL AND started<=?
      ORDER BY started,seq`).all(now-contactTimeout);
    for(const {seq} of candidates){
      this.store.intake.atomic(events=>this.inspect(Number(seq),events));
    }
  }
  private inspect(seq:number,events:ChannelEvent[]) {
    const row=this.record(seq),now=Date.now(),job=this.store.permissions.row(seq);
    if(!row || !job || row.started===null || now-row.started<contactTimeout || row.next)return;
    const receiver=this.store.getMemberById(job.receiver);
    const sender=this.store.getMemberById(job.sender);
    if(!receiver||!sender||job.started || this.store.permissions.state(job)!=='allowed' ||
        this.store.assignmentStatus(receiver,job.message)!=='pending' || this.store.permissions.unresolved(seq) ||
        this.store.continuity.pending(job))return this.stop(seq);
    const last=Date.parse(receiver.lastSeenAt||'');
    if(this.store.isListening(receiver.id) || (Number.isFinite(last)&&last>now-contactTimeout)) {
      this.db.prepare('UPDATE task_contact SET started=? WHERE seq=?')
        .run(this.store.isListening(receiver.id)?now:last,seq);
      return;
    }
    const replaceable=row.policy==='profile'||row.policy==='fallback';
    if(replaceable && row.criteria && !job.parent){
      const query=requirements.parse(JSON.parse(row.criteria));
      const key=createHash('sha256').update(JSON.stringify(['replacement-v1',seq,job.message])).digest('hex');
      const tracked=this.db.prepare('SELECT mode FROM task_reviews WHERE seq=? AND round=0').get(seq);
      const size=events.length;
      this.db.exec('SAVEPOINT switch_recipient');
      try{
        const replacement=dispatchFromQueue(this.store,sender,key,{task:job.goal,repo:job.repo,files:JSON.parse(job.files),
          ...(tracked&&{reviewMode:String(tracked.mode)})},query,events,seq);
        if(replacement){
          const changed=this.db.prepare(`UPDATE task_permissions SET state='cancelled',version=version+1
            WHERE seq=? AND version=? AND state='allowed' AND started=0`).run(seq,job.version);
          if(!changed.changes)throw new InputError('Assignment changed.');
          this.store.taskGroups.link(replacement,sender,undefined,job.repo,seq);
          const event=this.store.taskChanged(sender,seq,'transferred','已改派至 #'+replacement,sender.id,events);
          this.db.prepare('UPDATE task_contact SET next=?,moved=?,started=NULL WHERE seq=?')
            .run(replacement,event.seq,seq);
          this.store.workQueue.drain(job.room,events);
          this.db.exec('RELEASE switch_recipient');
          return;
        }
        this.db.exec('RELEASE switch_recipient');
      }catch(error){
        events.length=size;
        this.db.exec('ROLLBACK TO switch_recipient; RELEASE switch_recipient');
        // Invalid affinity or a lost offer may not turn a fixed assignment
        // into an unconstrained dispatch.
        if(!(error instanceof InputError))throw error;
      }
    }
    if(!row.notified){
      const event=this.store.taskChanged(sender,seq,'unreachable',replaceable?
        '十分钟未能联系接收方，暂无合适替补':'十分钟未能联系接收方，保留指定接收人',sender.id,events);
      this.db.prepare('UPDATE task_contact SET notified=? WHERE seq=?').run(event.seq,seq);
    }
    if(!replaceable)this.stop(seq);
  }
}
