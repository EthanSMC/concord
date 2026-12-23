// A human room owner can admit the first poll-only host without an invite or agent sponsor.
// All applicant operations require the original host key. No room-wide bearer is returned.
import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import type { ChannelStore } from './store.js';
import type { ChannelEvent, Room } from './types.js';
import { checkSignature, digest, parse, projectTag, requireAccess } from './admission-proof.js';

const id = z.string().regex(/^hp_[a-f0-9]{32}$/);
const roomId = z.string().regex(/^room_[a-f0-9]{12}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const binary = (n: number) => z.string().regex(/^[A-Za-z0-9_-]+$/).length(Math.ceil(n*4/3))
  .refine(s => Buffer.from(s, 'base64url').toString('base64url') === s);
const context = { id, roomId, project: hash, service: z.string().max(256), tool: z.enum(['dot','grok']) };
const fields = z.strictObject({...context, publicKey: binary(32), createdAt: z.number().int().positive(), scope: z.literal('direct-reply'), identityKey: binary(32).optional()});
const submission = z.strictObject({ request: fields, signature: binary(64) });
const operation = z.strictObject({...context, at: z.number().int().positive(), nonce: z.string().regex(/^[a-f0-9]{32}$/),
  signature: binary(64), seq: z.number().int().positive().optional(), body: z.string().trim().min(1).max(4000).optional(),
  op:z.string().uuid().optional(),target:z.string().regex(/^mem_[a-f0-9]{12}$/).optional(), after: z.number().int().nonnegative().optional() });
const review = z.strictObject({ roomId, id, fingerprint: hash.optional(), duration:z.enum(['24h','ongoing']).optional() });
type Row = { id: string; room: string; project: string; service: string; tool: string; pub: string; fp: string;
  identity_pub: string|null; identity_fp: string|null; duration: '24h'|'ongoing'; state: string; owner: string|null; deadline: number; until: number|null; member: string|null; start: number|null; polled: number|null };
const minute = 60000;
// Content is visible to the room; reject recognizable Concord secrets and private keys, not arbitrary business text.
const messageSafe=(s:string)=>!/(?:cadm|cjoin|cc|chuman|clogin|cbrowser|cnet)_[\w-]{12,}|#local=|-----BEGIN .*PRIVATE KEY-----/i.test(s);

export class NativeHosts {
  constructor(private db: DatabaseSync, private store: ChannelStore) {
    db.exec(`CREATE TABLE IF NOT EXISTS native_host_requests (
      id TEXT PRIMARY KEY, room TEXT NOT NULL REFERENCES rooms(id), project TEXT NOT NULL, service TEXT NOT NULL,
      tool TEXT NOT NULL, pub TEXT NOT NULL UNIQUE, fp TEXT NOT NULL UNIQUE, state TEXT NOT NULL, owner TEXT,
      deadline INTEGER NOT NULL, until INTEGER, member TEXT UNIQUE REFERENCES members(id), start INTEGER, polled INTEGER);
      CREATE INDEX IF NOT EXISTS native_host_room ON native_host_requests(room, deadline);
      CREATE TABLE IF NOT EXISTS native_host_proofs (id TEXT NOT NULL REFERENCES native_host_requests(id) ON DELETE CASCADE,
        nonce TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(id,nonce));
      CREATE INDEX IF NOT EXISTS native_host_nonce_expiry ON native_host_proofs(expires);
      CREATE TABLE IF NOT EXISTS native_host_peers (
        a TEXT NOT NULL REFERENCES native_host_requests(id), b TEXT NOT NULL REFERENCES native_host_requests(id),
        owner TEXT NOT NULL, enabled INTEGER NOT NULL, epoch INTEGER NOT NULL, PRIMARY KEY(a,b));
      CREATE TABLE IF NOT EXISTS native_peer_questions (
        sender TEXT NOT NULL REFERENCES native_host_requests(id), operation TEXT NOT NULL,
        recipient TEXT NOT NULL REFERENCES native_host_requests(id), epoch INTEGER NOT NULL, content_hash TEXT NOT NULL,
        message TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, PRIMARY KEY(sender,operation));
      CREATE INDEX IF NOT EXISTS native_peer_rate ON native_peer_questions(sender,created_at);
      CREATE TABLE IF NOT EXISTS native_host_questions (
        request TEXT NOT NULL REFERENCES native_host_requests(id), operation TEXT NOT NULL,
        owner TEXT NOT NULL, content_hash TEXT NOT NULL, message TEXT NOT NULL,
        PRIMARY KEY(request,operation));
      CREATE TRIGGER IF NOT EXISTS native_host_room_paused AFTER UPDATE OF allow_self_register ON rooms
        WHEN NEW.allow_self_register=0 AND OLD.allow_self_register=1 BEGIN
        UPDATE native_host_requests SET state='declined' WHERE room=NEW.id AND state IN ('pending','approved'); END;
      CREATE TRIGGER IF NOT EXISTS native_host_project_changed AFTER UPDATE OF repo_url ON rooms
        WHEN NEW.repo_url IS NOT OLD.repo_url BEGIN
        UPDATE native_host_requests SET state='revoked' WHERE room=NEW.id AND state IN ('pending','approved','connected');
        UPDATE members SET status='offline',revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE revoked_at IS NULL
          AND id IN (SELECT member FROM native_host_requests WHERE room=NEW.id); END;`);
    // Additive migration: legacy rows retain their original request key/fingerprint and finite grants.
    // The unique pub/fp columns identify an individual request, while identity_pub identifies the durable host.
    const columns=new Set(db.prepare('PRAGMA table_info(native_host_requests)').all().map(r=>r.name));
    db.exec('BEGIN IMMEDIATE');
    try {
      if(!columns.has('identity_pub')) db.exec('ALTER TABLE native_host_requests ADD COLUMN identity_pub TEXT');
      if(!columns.has('identity_fp')) db.exec('ALTER TABLE native_host_requests ADD COLUMN identity_fp TEXT');
      if(!columns.has('duration')) db.exec("ALTER TABLE native_host_requests ADD COLUMN duration TEXT NOT NULL DEFAULT '24h' CHECK(duration IN ('24h','ongoing'))");
      db.exec('CREATE INDEX IF NOT EXISTS native_host_identity ON native_host_requests(identity_pub,room,project,service,tool)');
      db.exec('COMMIT');
    } catch(e) { db.exec('ROLLBACK'); throw e; }

  }
  expire(now:number) {
    // Persist time-based terminal states before returning a terminal result. No old grant can revive.
    if (!this.db.prepare('SELECT 1 FROM native_host_requests LIMIT 1').get()) return;
    this.db.prepare(`UPDATE native_host_requests SET state='expired' WHERE
      (state IN ('pending','approved') AND deadline<=?) OR
      (state IN ('approved','connected') AND duration='24h' AND (until IS NULL OR until<=?))`).run(now,now);
    this.db.prepare(`UPDATE native_host_requests SET state='revoked' WHERE state IN ('approved','connected') AND
      (NOT EXISTS(SELECT 1 FROM human_rooms r WHERE r.human_id=native_host_requests.owner AND r.room_id=native_host_requests.room AND r.member_id IS NULL)
      OR EXISTS(SELECT 1 FROM members m WHERE m.id=native_host_requests.member AND m.revoked_at IS NOT NULL))`).run();
    this.db.prepare(`UPDATE members SET revoked_at=?,status='offline' WHERE revoked_at IS NULL AND id IN (
      SELECT h.member FROM native_host_requests h WHERE h.member IS NOT NULL AND h.state IN ('expired','revoked','declined'))`)
      .run(new Date(now).toISOString());
  }
  private get(id: string) { return this.db.prepare('SELECT * FROM native_host_requests WHERE id=?').get(id) as Row|undefined; }
  private atomic<T>(fn:(events: ChannelEvent[])=>T) {
    const events:ChannelEvent[]=[]; this.db.exec('BEGIN IMMEDIATE');
    let result:T;
    try { result=fn(events); this.db.exec('COMMIT'); } catch(e) { this.db.exec('ROLLBACK'); throw e; }
    for (const event of events) this.store.events.emit(event);
    return result;
  }
  private live(r:Row, now:number) {
    if (['declined','revoked','expired'].includes(r.state)) return r.state;
    if (r.state!=='connected' && r.deadline<=now) return 'expired';
    if (['approved','connected'].includes(r.state) && r.duration!=='ongoing' && (r.until===null || r.until<=now)) return 'expired';
    if (r.member && this.store.getMemberById(r.member)?.revokedAt !== null) return 'revoked';
    if (r.owner && this.store.humans.access(r.owner,r.room)?.memberId !== null) return 'revoked';
    return r.state;
  }
  private peer(r:Row, targetMember:string, now:number) {
    const other=this.db.prepare('SELECT * FROM native_host_requests WHERE member=? AND room=? AND project=? AND service=?')
      .get(targetMember,r.room,r.project,r.service) as Row|undefined;
    requireAccess(other && other.id!==r.id && other.owner===r.owner && this.live(other,now)==='connected','peer_not_allowed');
    const [a,b]=[r.id,other.id].sort();
    const link=this.db.prepare('SELECT epoch FROM native_host_peers WHERE a=? AND b=? AND enabled=1 AND owner=?').get(a,b,r.owner);
    requireAccess(link,'peer_not_allowed'); return {other,epoch:Number(link.epoch)};
  }
  private peers(r:Row, now:number) {
    const others=this.db.prepare('SELECT CASE WHEN a=? THEN b ELSE a END id FROM native_host_peers WHERE (a=? OR b=?) AND enabled=1 AND owner=?')
      .all(r.id,r.id,r.id,r.owner);
    return others.flatMap(item=>{
      const other=this.get(String(item.id)); const m=other?.member && this.store.getMemberById(other.member);
      return other && m && other.room===r.room && other.owner===r.owner && other.service===r.service && other.project===r.project && this.live(other,now)==='connected'
        ? [{memberId:m.id,handle:m.handle,tool:other.tool}]:[];
    });
  }
  private receivable(r:Row, seq:number, now:number) {
    const member=r.member && this.store.getMemberById(r.member);
    const mention=member && this.store.getMention(member,seq);
    if (!mention) return false; const original=mention.message;
    if(original.kind!=='question'||!member||original.toHandle!==member.handle) return false;
    if(!original.fromMemberId) return !!this.db.prepare('SELECT 1 FROM native_host_questions WHERE request=? AND owner=? AND message=?')
      .get(r.id,r.owner,original.id);
    const peerQ=this.db.prepare('SELECT epoch FROM native_peer_questions WHERE recipient=? AND message=?')
      .get(r.id,original.id);
    if(!peerQ)return false;
    return this.peers(r,now).some(p=>p.memberId===original.fromMemberId) &&
      this.peer(r,original.fromMemberId,now).epoch===peerQ.epoch;
  }
  owner(action:string, owner:string, room:Room, service:string, input:unknown) {
    this.expire(Date.now());
    return this.atomic(events => {
      requireAccess(this.store.humans.access(owner,room.id)?.memberId===null,'owner_required');
      const now=Date.now();
      if(action==='list') {
        requireAccess(parse(z.strictObject({roomId}),input).roomId===room.id);
        const rows=this.db.prepare(`SELECT * FROM native_host_requests
          WHERE room=? AND project=? AND service=? AND (owner IS NULL OR owner=?) ORDER BY CASE WHEN state IN ('pending','approved','connected') THEN 0 ELSE 1 END, deadline DESC LIMIT 240`)
          .all(room.id,projectTag(room.repoUrl)??'',service,owner) as Row[];
        const questions=this.db.prepare(`SELECT q.message AS messageId,s.member AS sender,t.member AS recipient,
          CASE WHEN EXISTS(SELECT 1 FROM messages reply WHERE reply.room_id=s.room AND reply.reply_to=q.message AND reply.from_member_id=t.member)
          THEN 'answered' ELSE 'posted' END AS state FROM native_peer_questions q
          JOIN native_host_requests s ON s.id=q.sender JOIN native_host_requests t ON t.id=q.recipient
          WHERE s.room=? AND s.project=? AND s.service=? AND s.owner=? AND t.owner=s.owner ORDER BY q.created_at DESC LIMIT 12`)
          .all(room.id,projectTag(room.repoUrl)??'',service,owner);
        return {roomId:room.id,project:projectTag(room.repoUrl),questions,requests:rows.map(r=>({
          id:r.id,tool:r.tool,state:this.live(r,now),memberId:r.member,scope:'direct-reply',peers:this.live(r,now)==='connected'?this.peers(r,now):[],
          lastPollAt:r.polled,expiresAt:r.owner ? r.until : r.deadline,requestExpiresAt:r.deadline,
          duration:r.owner?r.duration:null,taskMode:r.member?this.store.intake.policy(r.room,r.member).mode:'chat_only',tasks:false,wake:'poll-only'
        }))}; // No fingerprint in the queue. Owner obtains it independently from the requester.
      }
      if(action==='link'||action==='unlink') {
        const d=parse(z.strictObject({roomId,left:id,right:id}),input);
        requireAccess(d.roomId===room.id && d.left!==d.right);
        const [a,b]=[d.left,d.right].sort();
        const pair=[this.get(a),this.get(b)];
        requireAccess(pair.every(r=>r && r.room===room.id && r.owner===owner && r.service===service && r.project===projectTag(room.repoUrl)),'peer_not_allowed');
        requireAccess(pair[0]!.tool!==pair[1]!.tool,'distinct_hosts_required');
        if(action==='link') {
          requireAccess(pair.every(r=>this.live(r!,now)==='connected'),'not_connected',409);
          this.db.prepare(`INSERT INTO native_host_peers VALUES(?,?,?,1,1) ON CONFLICT(a,b)
            DO UPDATE SET enabled=1,epoch=epoch+1,owner=excluded.owner WHERE enabled=0`).run(a,b,owner);
        } else this.db.prepare('UPDATE native_host_peers SET enabled=0 WHERE a=? AND b=? AND owner=?').run(a,b,owner);
        return {state:action==='link'?'enabled':'disabled'};
      }
      if (action==='ask') {
        const d=parse(z.strictObject({id,roomId,op:z.string().uuid(),body:z.string().trim().min(1).max(4000)}),input);
        const r=this.get(d.id); requireAccess(r && r.room===room.id && d.roomId===room.id && r.service===service &&
          r.project===projectTag(room.repoUrl) && r.owner===owner && this.live(r,now)==='connected' && r.member,'not_connected',409);
        const member=this.store.getMemberById(r.member); requireAccess(member && !member.revokedAt);
        const textHash=digest('host.question',{body:d.body});
        const old=this.db.prepare('SELECT * FROM native_host_questions WHERE request=? AND operation=?').get(r.id,d.op);
        if(old) { requireAccess(old.owner===owner && old.content_hash===textHash,'conflict',409);
          return {state:'posted',messageId:old.message,duplicate:true,processed:false}; }
        requireAccess(messageSafe(d.body),'private_text',400);
        const msg=this.store.postMessage(room.id,{fromMemberId:null,fromHandle:'room-owner',fromTool:'human',
          toHandle:member.handle,kind:'question',body:d.body,exactTargetOnly:true},events);
        this.db.prepare('INSERT INTO native_host_questions VALUES(?,?,?,?,?)').run(r.id,d.op,owner,textHash,msg.id);
        return {state:'posted',messageId:msg.id,duplicate:false,processed:false};
      }
      const data=parse(review,input); const r=this.get(data.id);
      requireAccess(r && data.roomId===room.id && r.room===room.id && r.service===service && r.project===projectTag(room.repoUrl));
      requireAccess(!r.owner || r.owner===owner,'owner_required');
      const state=this.live(r,now);
      if(action==='approve') {
        requireAccess(room.allowSelfRegister && data.fingerprint===(r.identity_fp??r.fp),'fingerprint_required');
        if(state==='approved'||state==='connected') { requireAccess(r.owner===owner); requireAccess((data.duration??'24h')===r.duration,'conflict',409); return {state,duration:r.duration,expiresAt:r.until}; }
        requireAccess(state==='pending','not_pending',409);
        const duration=data.duration??'24h';
        this.db.prepare("UPDATE native_host_requests SET state='approved',owner=?,deadline=?,until=?,duration=? WHERE id=?")
          .run(owner,Math.min(r.deadline,now+2*minute),duration==='ongoing'?null:now+24*60*minute,duration,r.id);
        return {state:'approved',duration,expiresAt:duration==='ongoing'?null:now+24*60*minute};
      }
      if(action==='extend-grant') {
        requireAccess(data.duration==='ongoing' && data.fingerprint===(r.identity_fp??r.fp),'fingerprint_required');
        requireAccess(r.owner===owner && state==='connected','not_connected',409);
        this.db.prepare("UPDATE native_host_requests SET duration='ongoing',until=NULL WHERE id=?").run(r.id);
        return {state,duration:'ongoing',expiresAt:null};
      }
      requireAccess(action==='decline'||action==='revoke','unknown_operation',404);
      const next=action==='decline'?'declined':'revoked';
      if(state===next) return {state};
      requireAccess(action==='decline'?state==='pending':['connected','approved'].includes(state),'wrong_state',409);
      this.db.prepare('UPDATE native_host_requests SET state=? WHERE id=?').run(next,r.id);
      if(r.member) this.store.revokeMember(r.room,r.member,events);
      return {state:next};
    });
  }

  host(action:string,input:unknown,service:string) {
    this.expire(Date.now());
    return this.atomic(events=>{
      const now=Date.now();
      if(action==='apply') {
        const {request,signature}=parse(submission,input); const room=this.store.getRoom(request.roomId);
        requireAccess(room && room.allowSelfRegister && projectTag(room.repoUrl)===request.project && request.service===service);
        checkSignature('host.apply',request,request.identityKey??request.publicKey,signature);
        requireAccess(!request.identityKey || request.identityKey!==request.publicKey,'distinct_request_key_required');
        const fp=digest('host.fingerprint',request);
        const prior=this.get(request.id);
        if(prior) { requireAccess(prior.fp===fp,'conflict',409); return {state:this.live(prior,now),id:prior.id}; }
        requireAccess(Math.abs(now-request.createdAt)<minute,'clock_skew');
        // Bound retention of never-approved ingress. Explicitly reviewed grants and revocation tombstones remain.
        this.db.prepare("DELETE FROM native_host_requests WHERE owner IS NULL AND member IS NULL AND state IN ('expired','declined') AND deadline<?").run(now-10*minute);
        // The durable identity may explicitly make a new request only after expiry.
        // Legacy request keys remain recognizable as identities, preventing a legacy-to-new-format bypass.
        const identity=request.identityKey??request.publicKey;
        const previous=this.db.prepare(`SELECT * FROM native_host_requests WHERE room=? AND project=? AND service=? AND tool=?
          AND (identity_pub=? OR (identity_pub IS NULL AND pub=?))`).all(room.id,request.project,service,request.tool,identity,identity) as Row[];
        requireAccess(previous.every(r=>this.live(r,now)==='expired'),'conflict',409);
        const identityFp=request.identityKey ? digest('host.identity',{roomId:room.id,project:request.project,service,tool:request.tool,publicKey:identity}) : null;
        const count=this.db.prepare("SELECT count(*) n FROM native_host_requests WHERE room=? AND state IN ('pending','approved') AND deadline>?").get(request.roomId,now);
        requireAccess(Number(count?.n)<32,'capacity',429);
        requireAccess(this.db.prepare(`INSERT OR IGNORE INTO native_host_requests
          (id,room,project,service,tool,pub,fp,state,deadline,identity_pub,identity_fp) VALUES(?,?,?,?,?,?,?,'pending',?,?,?)`)
          .run(request.id,room.id,request.project,service,request.tool,request.publicKey,fp,now+10*minute,request.identityKey??null,identityFp).changes,'conflict',409);
        return {state:'pending',id:request.id};
      }
      requireAccess(['claim','status','inbox','reply','ask','receipt'].includes(action),'unknown_operation',404);
      const {signature,...proof}=parse(operation,input);
      requireAccess((proof.body!==undefined)===['ask','reply'].includes(action) && (proof.op!==undefined)===['ask','receipt'].includes(action) && (proof.target!==undefined)===(action==='ask') && (proof.seq!==undefined)===(action==='reply') &&
        (proof.after!==undefined)===(action==='inbox'),'invalid_operation',400);
      const r=this.get(proof.id);
      if(action==='status'&&!r) requireAccess(false,'unknown_request',404);
      requireAccess(r && r.service===service && proof.service===service && r.room===proof.roomId &&
        r.project===proof.project && r.tool===proof.tool);
      // Fresh nonce + timestamp authenticates this individual operation under the request-bound key,
      // independently of the grant duration and terminal state checks below.
      checkSignature('host.'+action,proof,r.pub,signature);
      requireAccess(Math.abs(now-proof.at)<minute,'clock_skew');
      this.db.prepare('DELETE FROM native_host_proofs WHERE expires<=?').run(now);
      requireAccess(this.db.prepare('INSERT OR IGNORE INTO native_host_proofs VALUES (?,?,?)').run(r.id,proof.nonce,proof.at+minute).changes,'replayed',409);
      const state=this.live(r,now);
      const room=this.store.getRoom(r.room);
      requireAccess(room && projectTag(room.repoUrl)===r.project,'revoked',410);
      if(action==='status' && state!=='connected') return {state,scope:'direct-reply',duration:r.owner?r.duration:null,expiresAt:r.owner?r.until:r.deadline,taskMode:'chat_only',tasks:false,wake:'poll-only'};
      requireAccess(!['expired','revoked','declined'].includes(state),state,410);
      if(action==='claim' && state==='approved') {
        requireAccess(room.allowSelfRegister,'closed',410);
        // Membership and first cursor commit once; lost HTTP responses do not issue a second identity.
        const member=this.store.createMember(r.room,{owner:'peer-'+r.fp.slice(0,10),agentTool:r.tool},events);
        r.member=member.id; r.start=this.store.getLatestEventSeq(r.room);
        this.db.prepare("UPDATE native_host_requests SET state='connected',member=?,start=? WHERE id=? AND state='approved'")
          .run(r.member,r.start,r.id);
      } else requireAccess(state==='connected','not_connected',409);
      const member=r.member && this.store.getMemberById(r.member);
      requireAccess(member && member.roomId===r.room && !member.revokedAt);
      if(action==='claim'||action==='status') return {
        state:'connected',roomId:r.room,tool:r.tool,memberId:member.id,handle:member.handle,after:r.start,
        access:'direct-reply',history:'none',duration:r.duration,taskMode:this.store.intake.policy(r.room,member.id).mode,tasks:false,wake:'poll-only',peers:this.peers(r,now),lastPollAt:r.polled,expiresAt:r.until
      };
      if(action==='ask') {
        const {other,epoch}=this.peer(r,proof.target!,now);
        requireAccess(messageSafe(proof.body!),'private_text',400);
        const textHash=digest('peer.question',{body:proof.body!});
        const prior=this.db.prepare('SELECT * FROM native_peer_questions WHERE sender=? AND operation=?').get(r.id,proof.op!);
        if(prior) {
          requireAccess(prior.recipient===other.id && prior.content_hash===textHash && prior.epoch===epoch,'conflict',409);
          return {state:'posted',messageId:prior.message,duplicate:true};
        }
        const recent=this.db.prepare('SELECT COUNT(*) n FROM native_peer_questions WHERE sender=? AND created_at>?').get(r.id,now-minute);
        requireAccess(Number(recent?.n)<6,'rate_limited',429);
        const unanswered=this.db.prepare(`SELECT COUNT(*) n FROM native_peer_questions q WHERE sender=? AND recipient=? AND epoch=?
          AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.reply_to=q.message AND m.from_member_id=?)`).get(r.id,other.id,epoch,other.member);
        requireAccess(Number(unanswered?.n)<12,'outbox_full',429);
        requireAccess(this.store.getMemberById(other.member!)?.revokedAt===null);
        const msg=this.store.postMessage(r.room,{fromMemberId:member.id,fromHandle:member.handle,fromTool:r.tool,
          toHandle:this.store.getMemberById(other.member!)!.handle,kind:'question',body:proof.body!,exactTargetOnly:true},events);
        this.db.prepare('INSERT INTO native_peer_questions VALUES(?,?,?,?,?,?,?)').run(r.id,proof.op!,other.id,epoch,textHash,msg.id,now);
        return {state:'posted',messageId:msg.id,duplicate:false};
      }
      if(action==='receipt') {
        const q=this.db.prepare('SELECT recipient,epoch,message FROM native_peer_questions WHERE sender=? AND operation=?').get(r.id,proof.op!);
        const peer=q && this.get(String(q.recipient)); requireAccess(q && peer?.member,'unknown_question',404);
        requireAccess(this.peer(r,peer.member,now).epoch===q.epoch,'peer_not_allowed');
        const answer=this.db.prepare("SELECT id,body FROM messages WHERE room_id=? AND from_member_id=? AND reply_to=? ORDER BY seq ASC LIMIT 1")
          .get(r.room,peer.member,q.message);
        return answer ? {state:'answered',untrusted:true,messageId:q.message,replyId:answer.id,fromMemberId:peer.member,body:answer.body} :
          {state:'posted',messageId:q.message,processingConfirmed:false};
      }
      if(action==='inbox') {
        this.db.prepare('UPDATE native_host_requests SET polled=? WHERE id=?').run(now,r.id);
        const page=this.store.admission.inbox(member,Math.max(r.start!,proof.after!),r.until??Number.MAX_SAFE_INTEGER);
        return {...page,expiresAt:r.until,duration:r.duration,messages:page.messages.filter(m=>this.receivable(r,m.seq,now))};
      }
      requireAccess(this.receivable(r,proof.seq!,now),'denied');
      return this.store.admission.reply(member,r.start!,proof.seq!,proof.body!,events,true);
    });
  }
}
