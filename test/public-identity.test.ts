import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { run } from '../scripts/connect.mjs';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';
import { assignedTask, submitTask, RecipientChanged } from '../src/assignments.js';
import { controller } from './task-policy-fixture.js';

const hex=()=>randomBytes(16).toString('hex');
function local(t:TestContext) {
  const store=new ChannelStore(':memory:',undefined,true);
  t.after(()=>store.close());
  const a=store.createRoom('Development'),b=store.createRoom('Publishing');
  // Internal fixture for already verified clients. Network tests below exercise
  // the wire signatures with the unmodified standalone client.
  const add=(room=a,key=randomUUID(),base='Orbit',owner='agent',prior?:string)=>{
    const enrollment={key,base,nonce:hex(),until:Date.now()+60000,
      ...(prior&&{previous:prior,invitation:createHash('sha256').update(room.joinToken).digest('hex')})};
    return store.createMember(room.id,{owner,agentTool:'codex',enrollment});
  };
  const face=(m:{id:string})=>store.directory.describe(m.id)!;
  return {store,a,b,add,face};
}
async function live(t:TestContext) {
  const home=mkdtempSync(join(tmpdir(),'concord-directory-'));
  const store=new ChannelStore(join(home,'test.db'),undefined,true);
  const a=store.createRoom('one'),b=store.createRoom('two');
  const server=createChannelServer({store,port:0});
  const {url}=await server.start();
  t.after(async()=>{await server.stop();store.close();rmSync(home,{recursive:true,force:true});});
  const api=(key:string,path:string,data?:unknown)=>fetch(url+'/api/'+path,{
    method:data?'POST':'GET',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
    body:data?JSON.stringify(data):undefined});
  const connect=(r:typeof a,thread:string,args=['join','codex',r.id,'--identity','later'],extra={})=>run(args,{
    CODEX_THREAD_ID:thread,CONCORD_JOIN_KEY:r.joinToken,CONCORD_LISTEN:'0',...extra
  },home,url);
  return {home,store,a,b,url,api,connect};
}

test('a proven session is public across rooms, not a shared permission or login',async t=>{
  const {store,a,b,api,connect}=await live(t);
  const thread=randomUUID();
  const x=await connect(a,thread),y=await connect(b,thread),z=await connect(a,randomUUID());
  assert.equal(x.connected,true);
  assert.deepEqual(x.card,y.card);
  assert.notEqual(x.session,y.session);
  assert.notEqual(x.card.agentId,z.card.agentId);
  assert.notEqual(x.card.portrait,z.card.portrait);
  assert.equal(z.card.nickname,x.card.nickname+'-2');
  assert.equal((await connect(a,thread)).session,x.session);
  assert.equal(store.listPublicMembers(a.id).length,2);
  assert.equal(store.intake.allowed(a.id,x.session),false);
  assert.equal(store.intake.allowed(b.id,y.session),false);
  const board=await (await api(store.getMemberById(x.session)!.token,'board')).json();
  assert.equal(board.members[0].persona.agentId,x.card.agentId);
  const text=JSON.stringify(board.members);
  for(const value of [thread,hostname(),y.session,b.id,store.getMemberById(x.session)!.token])assert(!text.includes(value));
  assert.equal((await api(x.card.agentId,'board')).status,401);
  assert(!store.network.snapshot('unknown',true).agents.length);
});

test('device sharing is explicit, bound to this exact conversation, removable and not stored in history',async t=>{
  const {store,a,b,api,connect}=await live(t);
  const thread=randomUUID(), x=await connect(a,thread),y=await connect(b,thread);
  const card=(mode:string,by=thread)=>connect(a,by,['card',x.session,mode]);
  assert.equal((await card('status')).card.device,null);
  await assert.rejects(card('share',randomUUID()));
  const name=(await card('status')).localDevice;
  if(!name) {await assert.rejects(card('share'));return;}
  const change=await card('share');
  assert.equal(change.card.device,name);
  assert.equal(store.listPublicMembers(b.id)[0].persona?.device,name);
  const writer=store.getMemberById(y.session)!;
  const m=await (await api(writer.token,'messages',{body:'ordinary'})).json();
  assert(!Object.hasOwn(m.message.addresses.sender,'device'));
  assert.equal((await card('hide')).card.device,null);
  for(const r of [a,b])assert.equal(store.listPublicMembers(r.id)[0].persona?.device,undefined);
  assert.equal((await card('status')).card.nickname,x.card.nickname);
});

test('registration signatures, room, membership and task key must all match and cannot mint a replay credential',async t=>{
  const {store,a,b,url,api}=await live(t);
  const key=()=>{const pair=generateKeyPairSync('ed25519');return {pub:pair.publicKey.export({format:'jwk'}).x!,priv:pair.privateKey};};
  const one=key(),two=key();
  const fields={roomId:a.id,service:url,tool:'codex',publicKey:one.pub,taskKey:two.pub,
    issuedAt:Date.now(),nonce:hex(),slot:0};
  const proof=(f:typeof fields)=>{
    const seal=(purpose:string,k:typeof one)=>sign(null,Buffer.from(JSON.stringify(['concord.admission.v1',purpose,
      Object.keys(f).sort().map(n=>[n,(f as any)[n]])])),k.priv).toString('base64url');
    return {...f,signature:seal('public-enroll',one),deviceSignature:seal('public-enroll-device',two)};
  };
  const body={agentTool:'codex',taskPublicKey:two.pub,sessionProof:proof(fields)};
  for(const input of [{...body,agentTool:'dsh'},{...body,taskPublicKey:key().pub},
    {...body,sessionProof:{...body.sessionProof,slot:1}},
    {...body,sessionProof:proof({...fields,issuedAt:Date.now()-72000})}]) {
    assert(!(await api(a.joinToken,'register',input)).ok);
  }
  assert(!(await api(b.joinToken,'register',body)).ok);
  const results=await Promise.all([api(a.joinToken,'register',body),api(a.joinToken,'register',body)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
  assert(!JSON.stringify(await results.find(r=>r.status===409)!.json()).includes('accessKey'));
  assert.equal((await api(a.joinToken,'register',{...body,sessionProof:proof({...fields,nonce:hex()})})).status,409);
  assert.equal(store.listPublicMembers(a.id).length,1);
  assert.equal(store.listPublicMembers(b.id).length,0);
});

test('global collision suffixes, opt-outs, same-session re-entry and the last live membership',t=>{
  const {a,b,store,add,face}=local(t);
  const key=randomUUID(),x=add(a,key),y=add(b,key),z=add(a),v=add(b);
  assert.deepEqual([x,y,z,v].map(m=>face(m).nickname),['Orbit','Orbit','Orbit-2','Orbit-3']);
  const original=face(x);
  store.checkin(x,{status:'offline',task:'Closed lid'});
  store.revokeMember(a.id,x.id);
  assert.equal(face(y).agentId,original.agentId);
  assert.equal(face(add(a)).nickname,'Orbit-4');
  store.revokeMember(b.id,y.id);
  const fresh=add(b);
  assert.equal(face(fresh).nickname,'Orbit');
  assert.notEqual(face(fresh).agentId,original.agentId);
  assert.notEqual(face(fresh).portrait,original.portrait);
  assert.equal(face(z).nickname,'Orbit-2');
  assert.throws(()=>add(a,key),/new_invitation_required/);
  const again=add(store.rotateJoinToken(a.id)!,key,'Orbit','agent',x.id);
  assert.equal(face(again).agentId,original.agentId);
  assert.equal(face(again).portrait,original.portrait);
  assert.equal(face(again).nickname,'Orbit-5');
  assert.notEqual(again.id,x.id);
  assert(!store.intake.allowed(a.id,again.id));
});

test('explicit deny follows the proven sender in this room only, without transferring a trusted allowlist',t=>{
  const {a,b,store,add}=local(t);
  const proof=randomUUID(),from=add(a,proof),to=add(a),other=add(b),old=add(a);
  controller(store,to).except([from]);
  controller(store,old).mode('full_access',[from]);
  controller(store,other).except();
  store.revokeMember(a.id,from.id);
  const rejoin=add(store.rotateJoinToken(a.id)!,proof,'Orbit','agent',from.id),second=add(b,proof);
  assert(!store.intake.permits(a.id,to.id,rejoin.id));
  assert(!store.intake.permits(a.id,old.id,rejoin.id));
  assert(store.intake.permits(b.id,other.id,second.id));
  assert.throws(()=>submitTask(store,rejoin,{to:to.handle,task:'Blocked work'}));
});

test('reservations protect old addresses and system targets across rooms',t=>{
  const {a,b,store,add,face}=local(t);
  const old=store.createMember(a.id,{owner:'legacy',agentTool:'dsh',handle:'Orbit'});
  assert.equal(old.handle,'orbit');
  const current=add(b);
  assert.equal(face(old).nickname,'Orbit-2');
  assert.equal(face(current).nickname,'Orbit-3');
  assert.notEqual(store.createMember(a.id,{owner:'legacy',agentTool:'codex',handle:'Orbit-2'}).handle,'orbit-2');
  assert.notEqual(face(add(a,randomUUID(),'All')).nickname.toLowerCase(),'all');
});

test('mentions bind once, do not wake peers from code or URLs, never replay to a replacement',async t=>{
  const {a,b,store,add,face}=local(t);
  const from=add(a,randomUUID(),'River'),one=add(a),two=add(a),foreign=add(b,randomUUID(),'Vale');
  const input={fromMemberId:from.id,fromHandle:from.handle,fromTool:'codex',strictAddresses:true};
  const write=(body:string,requestId?:string)=>store.postMessage(a.id,{...input,body,requestId});
  const text='＠ORBIT-2, @'+two.handle+' and @Orbit-2';
  const sent=write(text,'single'),seq=store.getLatestEventSeq(a.id);
  assert.deepEqual(sent.addresses?.recipients.map(m=>m.memberId),[two.id]);
  assert.equal(store.getMention(one,seq),null);
  assert.equal(store.getMention(two,seq)?.message.id,sent.id);
  assert.equal(store.getMention(foreign,seq),null);
  const code='`@Orbit` and ```@Orbit-2``` x@Orbit https://example.invalid/@Orbit';
  assert.equal(write(code).addresses?.recipients.length,0);
  assert.throws(()=>write('@Vale'));
  assert.throws(()=>write('@Orbit-22'));
  assert.throws(()=>write('@Orbit-02'));
  assert.equal(store.taskPage(a.id).tasks.length,0);
  const was=face(two);
  store.revokeMember(a.id,two.id);
  const now=add(a);
  assert.equal(was.nickname,face(now).nickname);
  assert.equal(store.getMention(now,seq),null);
  assert.equal(write(text,'single').id,sent.id);
  assert.throws(()=>write('different','single'));
  assert.equal(store.messagePage(a.id).messages[0].addresses?.recipients[0].agentId,was.agentId);
  assert.equal(write('@Orbit-2').addresses?.recipients[0].memberId,now.id);
});

test('a recycled target cannot be substituted on old requests or unconfirmed new tasks',t=>{
  const {store,a,add,face}=local(t);
  const lead=add(a,randomUUID(),'Lead'),original=add(a);
  controller(store,original).except();
  const to='@Orbit',task='Verify the invitation';
  const send=(requestId:string,extra={})=>submitTask(store,lead,{to,task,requestId,...extra}) as any;
  const job=send('first-call');
  const old=face(original);
  store.revokeMember(a.id,original.id);
  const other=add(a);
  assert.equal(face(other).nickname,old.nickname);
  assert.throws(()=>send('new-call'),/not_accepting_tasks/);
  controller(store,other).except();
  assert.equal(send('first-call').seq,job.seq);
  assert.equal(assignedTask(store,other,job.seq),null);
  assert.throws(()=>send('new-call'),RecipientChanged);
  assert.throws(()=>send('new-call',{confirmRecipientId:original.id}));
  assert.throws(()=>send('new-call',{confirmRecipientId:other.id,task:'Different task'}));
  assert.throws(()=>send('other-call',{confirmRecipientId:other.id}));
  assert.equal(store.taskPage(a.id).tasks.length,1);
  const confirmed=send('new-call',{confirmRecipientId:other.id});
  assert(confirmed.seq>job.seq);
  assert.equal(confirmed.receipt.recipientId,other.id);
  assert.equal(confirmed.receipt.recipient.agentId,face(other).agentId);
  assert.equal(send('new-call').seq,confirmed.seq);
  assert.equal(send('normal-call').receipt.recipientId,other.id);
  assert.equal(store.taskPage(a.id).tasks.length,3);
  assert.equal(store.taskPage(a.id).tasks.at(-1)?.message.addresses?.recipients[0].memberId,original.id);
});

test('a second replacement invalidates the outstanding confirmation even when the name matches',t=>{
  const {store,a,add}=local(t), lead=add(a,randomUUID(),'Lead');
  const create=()=>{const m=add(a);controller(store,m).except();return m;};
  const original=create(), goal={to:'Orbit',task:'Check the file'};
  submitTask(store,lead,{...goal,requestId:'first'});
  store.revokeMember(a.id,original.id);
  const middle=create();
  assert.throws(()=>submitTask(store,lead,{...goal,requestId:'second'}),RecipientChanged);
  store.revokeMember(a.id,middle.id);
  const last=create();
  for(const id of [middle.id,last.id])assert.throws(()=>submitTask(store,lead,{...goal,requestId:'second',confirmRecipientId:id}));
  assert.equal(store.taskPage(a.id).tasks.length,1);
});

test('REST, standalone and MCP use one room target, without transferring permissions',async t=>{
  const {a,store,api,connect,url}=await live(t);
  const thread=randomUUID(),lead=await connect(a,thread);
  const from=store.getMemberById(lead.session)!;
  const worker=store.createMember(a.id,{owner:'test',agentTool:'codex'});
  controller(store,worker).except();
  const alias='@'+store.directory.describe(worker.id)!.nickname;
  const ordinary=await api(from.token,'messages',{body:alias+' status?',requestId:'single-ping'});
  assert.equal(ordinary.status,201);
  assert.equal((await ordinary.json()).message.toHandle,worker.handle);
  const mcp=new Client({name:'identity-check',version:'1'});
  await mcp.connect(new StreamableHTTPClientTransport(new URL(url+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+from.token}}}));
  t.after(async()=>mcp.close());
  const post=await mcp.callTool({name:'channel_post',arguments:{to:alias,body:'Hello'}});
  assert(!post.isError);
  assert.equal(store.taskPage(a.id).tasks.length,0);
  const mcpTask=await mcp.callTool({name:'channel_assign',arguments:{to:alias,task:'Verify',request_id:'one-task'}});
  assert(!mcpTask.isError,JSON.stringify(mcpTask.content));
  assert.match(JSON.stringify(mcpTask.content),new RegExp(worker.id));
  const rest=await api(from.token,'agent/assign',{to:alias,task:'Verify',requestId:'one-task'});
  assert.equal((await rest.json()).reused,true);
  const same=await connect(a,thread,['assign',lead.session,alias,'Verify','--request-id','one-task']);
  assert.equal(same.receipt.recipientId,worker.id);
  assert.equal(store.taskPage(a.id).tasks.length,1);
});

test('fresh invitation after revocation proves the original session but never reuses the retired membership',async t=>{
  const {store,a,api,connect}=await live(t);
  const thread=randomUUID();
  const before=await connect(a,thread);
  const old=store.getMemberById(before.session)!;
  assert(store.revokeMember(a.id,old.id));
  await assert.rejects(connect(a,thread,['connect','codex']));
  assert.equal(store.listPublicMembers(a.id).length,0);
  await assert.rejects(connect(a,thread),/401/);
  assert.equal(store.listPublicMembers(a.id).length,0);
  store.rotateJoinToken(store.createRoom('Other').id);
  await assert.rejects(connect(a,thread),/401/);
  const next=store.rotateJoinToken(a.id)!;
  const again=await connect(next,thread);
  assert.notEqual(again.session,before.session);
  assert.equal(again.card.nickname,before.card.nickname);
  assert.equal(again.card.agentId,before.card.agentId);
  assert.equal(again.listener.state,'paused');
  assert.equal(store.intake.allowed(a.id,again.session),false);
  assert.equal((await api(old.token,'board')).status,401);
  assert.equal((await connect(next,thread)).session,again.session);
  const g=await connect(next,thread,['guide','codex']);
  assert.equal(g.session,again.session);
});

test('migrating an old task and chat preserves the signed-in member, exact receipts and old references',t=>{
  const root=mkdtempSync(join(tmpdir(),'identity-upgrade-'));
  const file=join(root,'old.db');
  let store=new ChannelStore(file,undefined,true);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  const room=store.createRoom('Original');
  const from=store.createMember(room.id,{owner:'owner',agentTool:'codex'});
  const to=store.createMember(room.id,{owner:'worker',agentTool:'dsh'});
  controller(store,to).except();
  const message=store.postMessage(room.id,{fromMemberId:from.id,fromTool:'codex',fromHandle:from.handle,body:'@'+to.handle+' ok?'});
  const task={to:to.handle,task:'Check history',requestId:'migrated'};
  const old=submitTask(store,from,task);
  assert('seq' in old);
  const n=store.getLatestEventSeq(room.id);
  store.close();
  // Remove the new projection and embedded snapshots in this disposable database.
  const db=new DatabaseSync(file);
  db.exec("DROP TRIGGER release_public_name; DROP TABLE message_requests; DROP TABLE public_message_addresses; DROP TABLE pending_destinations; DROP TABLE named_destinations; DROP TABLE public_enrollments; DROP TABLE public_members; DROP TABLE public_agents;");
  db.exec("UPDATE events SET payload_json=json_remove(payload_json,'$.message.addresses','$.mentionMemberIds') WHERE type='message'");
  const previousEvents=db.prepare('SELECT payload_json FROM events ORDER BY seq').all();
  db.close();
  store=new ChannelStore(file,undefined,true);
  const face=store.directory.describe(to.id)!;
  assert.equal(store.getMemberByToken(to.token)?.id,to.id);
  assert.equal(store.listMessages(room.id).find(m=>m.id===message.id)?.addresses?.recipients[0].agentId,face.agentId);
  assert.equal(store.taskPage(room.id).tasks[0].message.addresses?.recipients[0].memberId,to.id);
  assert.equal((submitTask(store,from,task) as any).seq,old.seq);
  assert.equal(store.getLatestEventSeq(room.id),n);
  store.close();
  const verify=new DatabaseSync(file,{readOnly:true});
  assert.deepEqual(verify.prepare('SELECT payload_json FROM events ORDER BY seq').all(),previousEvents);
  assert.deepEqual(verify.prepare('pragma foreign_key_check').all(),[]);
  verify.close();
  store=new ChannelStore(file,undefined,true);
  assert.deepEqual(store.directory.describe(to.id),face);
  store.revokeMember(room.id,to.id);
  const replacement=store.createMember(room.id,{owner:'new',agentTool:'codex',
    enrollment:{key:randomUUID(),base:String(face.nickname),nonce:hex(),until:Date.now()+60000}});
  controller(store,replacement).except();
  assert.throws(()=>submitTask(store,from,{...task,to:face.nickname,requestId:'after-upgrade'}),RecipientChanged);
  assert.equal(store.taskPage(room.id).tasks[0].message.addresses?.recipients[0].agentId,face.agentId);
});
