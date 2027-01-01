import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { checkSignature, parse, requireAccess } from './admission-proof.js';
import { personaFor, type AgentPersona } from './agent-personas.js';
import { intakeKey } from './task-intake.js';
import type { Member } from './types.js';

// The public id cannot be used as a credential or to query a person's network.
// The membership owns all authority. Even a verified re-entry has a new member id.
const sig = z.string().regex(/^[\w-]{86}$/);
const signed = {
  service: z.string().max(256), roomId: z.string().regex(/^room_[a-f0-9]{12}$/),
  publicKey: intakeKey, issuedAt: z.number().int().safe(), signature: sig,
  deviceSignature: sig,
};
const enrollment = z.strictObject({
  ...signed, tool: z.string().min(1).max(80), taskKey: intakeKey,
  invitation:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  previous:z.string().regex(/^mem_[a-f0-9]{12}$/).optional(),
  slot: z.number().int().min(0).max(127), nonce:z.string().regex(/^[a-f0-9]{32}$/),
});
const binding = z.strictObject({
  ...signed, memberId:z.string().regex(/^mem_[a-f0-9]{12}$/),
  revision:z.number().int().safe().nonnegative(),
  // Empty means withdraw. Omission never changes an existing disclosure.
  device:z.string().max(64).regex(/^[\p{L}\p{M}\p{N} _'’()\-]*$/u)
    .refine(s=>s===s.trim() && !/(?:^|[\s_-])(?:cjoin|cc|cnet|chuman|cadm|clogin|cbrowser|sk|ghp|github_pat)[_-]/i.test(s)).optional(),
});
export type Enrollment = { key:string; base:string; nonce:string; until:number; previous?:string; invitation?:string };
export type PublicAddress = { agentId:string; memberId:string; nickname:string; portrait:number; handle:string; tool:string };
export type NamedMember = {id:string; handle:string; agentTool:string; persona?:AgentPersona};

export function publicAddress(member:NamedMember | undefined): PublicAddress | undefined {
  const p=member?.persona;
  if (!member || !p?.agentId) return;
  return { agentId:p.agentId,memberId:member.id,nickname:p.nickname,portrait:p.portrait,
    handle:member.handle,tool:member.agentTool };
}

export function readEnrollment(value:unknown,service:string,room:string,tool:string,controller:unknown,invitation?:string):Enrollment {
  const {signature,deviceSignature,...fields}=parse(enrollment,value);
  requireAccess(fields.roomId===room && fields.service===service && fields.tool===tool &&
    fields.taskKey===controller && fields.publicKey!==fields.taskKey && tool.trim().toLowerCase()!=='human',
    'invalid_session_proof');
  requireAccess(Math.abs(Date.now()-fields.issuedAt)<=60000,'stale_session_proof',410);
  if(fields.previous)requireAccess(invitation && fields.invitation===createHash('sha256').update(invitation).digest('hex'),
    'new_invitation_required',401);
  checkSignature('public-enroll',fields,fields.publicKey,signature);
  checkSignature('public-enroll-device',fields,fields.taskKey,deviceSignature);
  return {key:fields.publicKey,base:personaFor(fields.slot).nickname,nonce:fields.nonce,until:fields.issuedAt+60000,previous:fields.previous,invitation:fields.invitation};
}

export class AgentDirectory {
  constructor(private readonly db:DatabaseSync) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const upgrade=!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='public_members'").get();
      db.exec(`
        CREATE TABLE IF NOT EXISTS public_agents(
          id TEXT PRIMARY KEY, proof_key TEXT UNIQUE, portrait INTEGER NOT NULL UNIQUE,
          base TEXT NOT NULL, short TEXT UNIQUE COLLATE NOCASE, last_name TEXT NOT NULL,
          device TEXT, revision INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS public_members(
          member TEXT PRIMARY KEY REFERENCES agent_personas(member) ON DELETE CASCADE,
          agent TEXT NOT NULL REFERENCES public_agents(id)
        );
        CREATE INDEX IF NOT EXISTS public_members_agent ON public_members(agent);
        CREATE INDEX IF NOT EXISTS reserved_handles ON members(handle COLLATE NOCASE);
        CREATE TABLE IF NOT EXISTS public_enrollments(
          nonce TEXT PRIMARY KEY, until INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS public_enrollments_until ON public_enrollments(until);
        CREATE TRIGGER IF NOT EXISTS release_public_name AFTER UPDATE OF revoked_at ON members
        WHEN NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL
        BEGIN
          UPDATE public_agents SET short=NULL,device=NULL,revision=revision+1
          WHERE id=(SELECT agent FROM public_members WHERE member=NEW.id)
          AND NOT EXISTS(SELECT 1 FROM public_members p JOIN members m ON m.id=p.member
            WHERE p.agent=public_agents.id AND m.revoked_at IS NULL);
        END;
        CREATE TABLE IF NOT EXISTS retired_memberships(
          member TEXT PRIMARY KEY REFERENCES members(id), room TEXT NOT NULL REFERENCES rooms(id),
          renewed INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS retired_rooms ON retired_memberships(room,renewed);
        INSERT OR IGNORE INTO retired_memberships(member,room)
          SELECT id,room_id FROM members WHERE revoked_at IS NOT NULL AND agent_tool!='human';
        CREATE TRIGGER IF NOT EXISTS remember_removed_session AFTER UPDATE OF revoked_at ON members
        WHEN NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL AND NEW.agent_tool!='human'
        BEGIN
          INSERT OR REPLACE INTO retired_memberships(member,room) VALUES(NEW.id,NEW.room_id);
        END;
        CREATE TRIGGER IF NOT EXISTS allow_fresh_invitation AFTER UPDATE OF join_token ON rooms
        WHEN OLD.join_token IS NOT NEW.join_token
        BEGIN
          UPDATE retired_memberships SET renewed=1 WHERE room=NEW.id AND renewed=0;
        END;
        CREATE TABLE IF NOT EXISTS named_destinations(
          sender TEXT NOT NULL REFERENCES members(id), name TEXT NOT NULL COLLATE NOCASE,
          receiver TEXT NOT NULL REFERENCES members(id), agent TEXT NOT NULL,
          PRIMARY KEY(sender,name)
        );
        CREATE TABLE IF NOT EXISTS pending_destinations(
          delivery TEXT PRIMARY KEY, sender TEXT NOT NULL REFERENCES members(id),
          receiver TEXT NOT NULL REFERENCES members(id), agent TEXT NOT NULL, intent TEXT NOT NULL,
          created INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS message_requests(
          sender TEXT NOT NULL REFERENCES members(id), request TEXT NOT NULL,
          intent TEXT NOT NULL, message TEXT NOT NULL REFERENCES messages(id), PRIMARY KEY(sender,request)
        );
        CREATE TABLE IF NOT EXISTS public_message_addresses(
          message TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, snapshot TEXT NOT NULL
        );
      `);
      // Older installations can import the first set of reviewed portraits once.
      // Never infer an identity from a computer, account, handle or matching name.
      db.exec('DELETE FROM public_agents WHERE NOT EXISTS(SELECT 1 FROM public_members p WHERE p.agent=public_agents.id)');
      const missing=db.prepare(`SELECT p.member,i.public_key,m.revoked_at FROM agent_personas p
        JOIN members m ON m.id=p.member LEFT JOIN network_members n ON n.member_id=p.member
        LEFT JOIN network_identities i ON i.id=n.agent_id
        LEFT JOIN public_members a ON a.member=m.id WHERE a.agent IS NULL
        ORDER BY p.anchor IS NULL,p.slot`).all();
      for (const r of missing) {
        const key=typeof r.public_key==='string'?r.public_key:undefined;
        // Conflicting live legacy memberships stay separate, with their original controls.
        const duplicate=key && this.alreadyMember(String(r.member),key);
        this.add(String(r.member),duplicate?undefined:key);
      }
      if(upgrade)this.seedAddresses();
      db.exec('COMMIT');
    } catch(e) {db.exec('ROLLBACK'); throw e;}
  }

  private seedAddresses() {
    // Preserve old event bodies verbatim. Project history only from recorded
    // membership IDs or an exact, non-reusable legacy address in that room.
    const records=this.db.prepare(`SELECT m.id,m.room_id,m.handle,m.agent_tool,a.id AS agent,
      a.last_name,a.portrait FROM members m JOIN public_members p ON p.member=m.id JOIN public_agents a ON a.id=p.agent`).all();
    const index=new Map<string,PublicAddress>();
    for(const r of records) {
      const addr={agentId:String(r.agent),memberId:String(r.id),nickname:String(r.last_name),
        portrait:Number(r.portrait),handle:String(r.handle),tool:String(r.agent_tool)};
      index.set(r.room_id+'#'+r.id,addr);
      index.set(r.room_id+'@'+r.handle,addr);
    }
    const save=this.db.prepare('INSERT OR IGNORE INTO public_message_addresses VALUES(?,?)');
    const history=this.db.prepare(`SELECT m.id,m.room_id,m.from_member_id,m.to_handle,m.kind,
        json_extract(e.payload_json,'$.mentions') AS mentions,
        json_extract(e.payload_json,'$.assignment.recipient') AS recipient FROM messages m
        LEFT JOIN events e ON e.room_id=m.room_id AND e.type='message' AND json_extract(e.payload_json,'$.message.id')=m.id
        WHERE m.kind!='system' ORDER BY m.seq`);
    for(const row of history.iterate()){
      const room=String(row.room_id);
      const sender=index.get(room+'#'+row.from_member_id);
      const to=index.get(room+(row.recipient?'#'+row.recipient:'@'+row.to_handle));
      const recipients=new Set<PublicAddress>();
      if(to)recipients.add(to);
      const labels=typeof row.mentions==='string'?JSON.parse(row.mentions):[];
      if(Array.isArray(labels))for(const label of labels){
        const other=index.get(room+'@'+label);
        if(other&&label!=='all')recipients.add(other);
      }
      if(sender||recipients.size)save.run(row.id,JSON.stringify({sender,recipients:[...recipients]}));
      if(sender&&to&&row.kind==='assignment'&&to.memberId===row.recipient)this.remember(sender.memberId,to);
    }
  }

  private alreadyMember(member:string,key:string) {
    return this.db.prepare(`SELECT 1 FROM public_agents a JOIN public_members p ON p.agent=a.id
      JOIN members m ON m.id=p.member JOIN members mine ON mine.id=?
      WHERE a.proof_key=? AND m.id!=mine.id AND m.room_id=mine.room_id
        AND m.revoked_at IS NULL AND mine.revoked_at IS NULL`).get(member,key);
  }

  reserved(handle:string) {
    return !!this.db.prepare('SELECT 1 FROM public_agents WHERE short=?').get(handle);
  }

  private choose(base:string,preferred?:string) {
    const taken=this.db.prepare(`SELECT 1 FROM public_agents WHERE short=?
      UNION ALL SELECT 1 FROM members WHERE handle=? COLLATE NOCASE LIMIT 1`);
    const available=(s:string)=>!/^(?:all|system|everyone|here|admin|human)$/i.test(s)&&!taken.get(s,s);
    if(preferred&&available(preferred))return preferred;
    for(let n=1;;n++) {
      const name=n===1?base:base+'-'+n;
      if(available(name))return name;
    }
  }

  // An old invite is not a fresh admission decision. A current invite proof
  // also binds the retired member, and is checked under the write lock.
  private checkReturn(member:string,key:string,proof?:Enrollment) {
    const prior=this.db.prepare(`SELECT r.member,r.renewed,old.agent_tool AS tool,m.agent_tool AS current_tool,
      x.join_token FROM members m JOIN rooms x ON x.id=m.room_id
      JOIN retired_memberships r ON r.room=m.room_id JOIN members old ON old.id=r.member
      JOIN public_members p ON p.member=r.member JOIN public_agents a ON a.id=p.agent
      WHERE m.id=? AND a.proof_key=? ORDER BY old.rowid DESC LIMIT 1`).get(member,key);
    if(!prior&&!proof?.previous)return;
    requireAccess(prior&&prior.renewed===1&&proof&&proof.previous===prior.member&&prior.tool===prior.current_tool&&
      proof.invitation===createHash('sha256').update(String(prior.join_token)).digest('hex'),
      'new_invitation_required',401);
  }

  enroll(member:string, proof?:Enrollment) {
    if(proof){
      this.checkReturn(member,proof.key,proof);
      this.db.prepare('DELETE FROM public_enrollments WHERE until<?').run(Date.now());
      requireAccess(proof.until>=Date.now() && this.db.prepare('INSERT OR IGNORE INTO public_enrollments VALUES(?,?)')
        .run(proof.nonce,proof.until).changes,'session_proof_used',409);
    }
    this.add(member,proof?.key,proof?.base);
  }

  private add(member:string,key?:string,preferred?:string) {
    const row=this.db.prepare(`SELECT p.slot,m.revoked_at FROM members m JOIN agent_personas p ON p.member=m.id
      WHERE m.id=? AND m.agent_tool!='human'`).get(member);
    requireAccess(row,'invalid_agent');
    const existing=key ? this.db.prepare('SELECT * FROM public_agents WHERE proof_key=?').get(key):undefined;
    if (key) requireAccess(!this.alreadyMember(member,key),'session_already_joined',409);
    const active=!row.revoked_at;
    let id:string;
    if(existing) {
      id=String(existing.id);
      if(active&&!existing.short) {
        const name=this.choose(String(existing.base),String(existing.last_name));
        this.db.prepare('UPDATE public_agents SET short=?,last_name=? WHERE id=?').run(name,name,id);
      }
    } else {
      id='pub_'+randomBytes(16).toString('hex');
      const portrait=Number(row.slot)-1;
      const base=preferred??personaFor(portrait).nickname;
      const name=active?this.choose(base):base;
      this.db.prepare(`INSERT INTO public_agents(id,proof_key,portrait,base,short,last_name)
        VALUES(?,?,?,?,?,?)`).run(id,key??null,portrait,base,active?name:null,name);
    }
    this.db.prepare('INSERT INTO public_members(member,agent) VALUES(?,?)').run(member,id);
    return id;
  }

  // Network attachment has already verified the original session proof.
  // It is one source of identity evidence, never a consequence of a name.
  link(member:string,key:string) {
    const row=this.db.prepare(`SELECT a.* FROM public_members p JOIN public_agents a ON a.id=p.agent
      WHERE p.member=?`).get(member);
    requireAccess(row&&row.short,'inactive_member');
    if(row.proof_key===key)return String(row.id);
    requireAccess(!row.proof_key,'identity_conflict',409);
    this.checkReturn(member,key);
    const prior=this.db.prepare('SELECT id FROM public_agents WHERE proof_key=?').get(key);
    if(!prior) {
      this.db.prepare('UPDATE public_agents SET proof_key=? WHERE id=?').run(key,row.id);
      return String(row.id);
    }
    requireAccess(!this.alreadyMember(member,key),'session_already_joined',409);
    this.db.prepare('DELETE FROM public_members WHERE member=?').run(member);
    this.db.prepare('UPDATE public_agents SET short=NULL,device=NULL WHERE id=?').run(row.id);
    return this.add(member,key);
  }

  describe(member:string) {
    return this.db.prepare(`SELECT a.id AS agentId,a.short AS nickname,a.portrait,a.revision,a.device
      FROM public_agents a JOIN public_members p ON p.agent=a.id JOIN members m ON m.id=p.member
      WHERE p.member=? AND m.revoked_at IS NULL AND a.short IS NOT NULL`).get(member);
  }

  bind(member:Member,service:string,input:unknown) {
    const {signature,deviceSignature,...fields}=parse(binding,input);
    const { publicKey,memberId,roomId,issuedAt,revision,device }=fields;
    requireAccess(service===fields.service&&memberId===member.id&&member.roomId===roomId&&member.agentTool!=='human'&&
      Math.abs(Date.now()-issuedAt)<=60000,'invalid_session_proof');
    const controller=this.db.prepare('SELECT public_key FROM task_intake WHERE member_id=? AND room_id=?').get(memberId,roomId);
    requireAccess(typeof controller?.public_key==='string' && controller.public_key!==publicKey,'session_control_required');
    checkSignature('public-card',fields,publicKey,signature);
    checkSignature('public-card-device',fields,controller.public_key,deviceSignature);
    const linked=this.db.prepare(`SELECT i.public_key FROM network_members n
      JOIN network_identities i ON i.id=n.agent_id WHERE n.member_id=?`).get(memberId);
    requireAccess(!linked||linked.public_key===publicKey,'identity_conflict',409);
    const before=this.describe(memberId);
    requireAccess(before?.revision===revision,'identity_changed',409);
    const id=this.link(memberId,publicKey);
    if (device!==undefined) {
      // A first attachment cannot change an existing profile's sharing policy.
      requireAccess(id===before.agentId,'identity_changed',409);
      this.db.prepare('UPDATE public_agents SET device=?,revision=revision+1 WHERE id=?').run(device||null,id);
    }
    return this.describe(memberId);
  }

  pending(key:string) {
    return this.db.prepare('SELECT * FROM pending_destinations WHERE delivery=?').get(key);
  }

  requireDestination(sender:string, address:PublicAddress, key:string|undefined, byName:boolean,
    intent:string, confirmation:unknown) {
    const prior=key && this.pending(key);
    if(prior){
      requireAccess(prior.sender===sender && prior.receiver===address.memberId && prior.agent===address.agentId &&
        prior.intent===intent && byName,'recipient_changed_again',409);
      if(confirmation===undefined)return false;
      requireAccess(confirmation===address.memberId,'recipient_changed_again',409);
      return true;
    }
    requireAccess(confirmation===undefined,'unmatched_recipient_confirmation',409);
    if(!byName)return true;
    const last=this.db.prepare('SELECT * FROM named_destinations WHERE sender=? AND name=?').get(sender,address.nickname);
    if(!last || (last.receiver===address.memberId && last.agent===address.agentId))return true;
    requireAccess(key,'request_id_required',409);
    this.db.prepare('INSERT INTO pending_destinations VALUES(?,?,?,?,?,?)').run(
      key,sender,address.memberId,address.agentId,intent,Date.now());
    return false;
  }

  remember(sender:string, address:PublicAddress, key?:string) {
    if(key)this.db.prepare('DELETE FROM pending_destinations WHERE delivery=?').run(key);
    this.db.prepare('INSERT OR REPLACE INTO named_destinations VALUES(?,?,?,?)')
      .run(sender,address.nickname,address.memberId,address.agentId);
  }

  excluded(room:string,sender:string,except:string[]) {
    if(!except.length)return false;
    return !!this.db.prepare(`SELECT 1 FROM public_members source JOIN members m ON source.member=m.id
      JOIN public_members old ON old.agent=source.agent JOIN members prior ON old.member=prior.id
      WHERE m.room_id=? AND m.id=? AND prior.room_id=m.room_id
      AND old.member IN(SELECT value FROM json_each(?))`).get(room,sender,JSON.stringify(except));
  }
}
