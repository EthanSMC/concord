import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createPrivateKey, sign, randomBytes } from 'node:crypto';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';
import { run } from '../scripts/native-host.mjs';

const repo='https://github.com/example/private';
async function setup(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'host-pair-')); const dir=(kind:string)=>mkdtempSync(join(root,kind));
  const store=new ChannelStore(join(root,'test.db'),undefined,true);
  const server=createChannelServer({store,port:0}); const {url}=await server.start();
  t.after(async()=>{await server.stop();store.close();rmSync(root,{recursive:true,force:true});});
  const req=(path:string,body:unknown,headers:Record<string,string>={})=>fetch(url+'/api/'+path,{
    method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  async function createOwner(name:string) {
    const response=await req('human/create',{name},{Origin:url});const {id}=await response.json();
    const cookie=response.headers.get('set-cookie')!.split(';')[0];return {id,cookie};
  }
  const owner=await createOwner('Owner');
  const response=await req('rooms',{name:'Design',repoUrl:repo},{Origin:url,Cookie:owner.cookie,Authorization:'Bearer '+owner.id});
  assert.equal(response.status,201);const {room}=await response.json(); const roomId=room.id;
  const headers={Origin:url,Cookie:owner.cookie,Authorization:'Bearer '+owner.id+':'+roomId};
  const review=(op:string,data:Record<string,unknown>={},other=headers)=>req('room/native-hosts/'+op,{roomId,...data},other);
  const host=(tool:string)=>{
    const home=dir(tool);
    const cmd=(action:string,args:string[]=[],body='')=>run(['host-'+action,tool,roomId,repo,...args],{},home,url,Readable.from([body]));
    const register=async()=>{
      const p=await cmd('pair');assert.equal(p.state,'pending',JSON.stringify(p));
      const approved=await review('approve',{id:p.requestId,fingerprint:p.fingerprint});assert.equal(approved.status,200);
      const result=await cmd('claim');assert.equal(result.state,'connected',JSON.stringify(result));return {p,result};
    };
    function file(){const d=join(home,'.concord-host-pairing-v1');return join(d,readdirSync(d)[0]);}
    return {cmd,register,file,home,tool};
  };
  const ask=(id:string,body:string,op=randomUUID())=>review('ask',{id,body,op});
  return {owner,createOwner,host,ask,req,review,store,url,headers,roomId,dir,dbPath:join(root,'test.db')};
}
// Exercise actual CLI dispatch, two separate home directories, hosted HTTP, browser owner session, SQLite.
test('owner-only room: two real named identities, one-time claim, direct question and one linked reply each',async t=>{
  const {roomId,host,review,store,ask}=await setup(t); assert.equal(store.listPublicMembers(roomId).length,0);
  const a=host('dot'), b=host('grok');
  assert.equal((await a.cmd('status')).state,'pair_first');
  const {p,result}=await a.register(); const {p:pb,result:rb}=await b.register();
  assert.notEqual(result.memberId,rb.memberId); assert.notEqual(p.fingerprint,pb.fingerprint);
  assert.equal((await a.cmd('pair')).requestId,p.requestId); assert.equal((await a.cmd('claim')).memberId,result.memberId);
  assert.equal(statSync(a.file()).mode&0o777,0o600); assert.equal(statSync(a.home+'/.concord-host-pairing-v1').mode&0o777,0o700);
  for (const [peer,request,member] of [[a,p,result],[b,pb,rb]]) {
    assert.equal(member.tool,peer.tool);assert.equal(member.tasks,false);assert.equal(member.wake,'poll-only');
    const op=randomUUID(); const q=await (await ask(request.requestId,'Check '+peer.tool,op)).json();
    assert.equal(q.state,'posted');assert.equal(q.processed,false);
    assert.equal((await (await ask(request.requestId,'Check '+peer.tool,op)).json()).messageId,q.messageId);
    assert.equal((await ask(request.requestId,'Different',op)).status,409);
    const inbox=await peer.cmd('inbox');assert.deepEqual(inbox.messages.map((m:any)=>m.body),['Check '+peer.tool]);
    assert.equal(inbox.untrusted,true);
    const seq=String(inbox.messages[0].seq);
    const answer=await peer.cmd('reply',[seq],'Reviewed');assert.equal(answer.duplicate,false);
    const retry=await peer.cmd('reply',[seq],'Reviewed');assert.equal(retry.duplicate,true);assert.equal(answer.id,retry.id);
    const saved=store.listMessages(roomId).find(m=>m.id===answer.id);assert.equal(saved?.replyTo,q.messageId);
    assert.equal(saved?.fromMemberId,member.memberId);
    const normal=store.getMemberById(member.memberId)!;assert.equal(store.getMemberByToken(normal.token),null);
    assert.equal(store.admission.directOnly(member.memberId),true);assert.equal(store.intake.policy(roomId,member.memberId).mode,'chat_only');
  }
  const done=await a.cmd('inbox'); assert.deepEqual(done.messages.map((m:any)=>m.answered),[true]);
  const listed=await (await review('list')).json();
  assert.equal(listed.requests.length,2);assert.ok(listed.requests.every((r:any)=>r.lastPollAt));
  assert.ok(!JSON.stringify([p,pb,result,rb,listed,done]).match(/"secret"|cc_[\w-]{12,}|chuman_|BEGIN .*PRIVATE KEY/));
  assert.equal((await review('revoke',{id:p.requestId})).status,200);
  assert.equal((await a.cmd('inbox')).state,'revoked');assert.equal((await b.cmd('status')).state,'connected');
});
test('owner checks current human room grant, separate fingerprint and decline without issuing membership',async t=>{
  const {host,req,review,roomId,owner,createOwner,headers,store,dbPath}=await setup(t); const a=host('dot');const p=await a.cmd('pair');
  const d={id:p.requestId,fingerprint:p.fingerprint};
  assert.equal((await a.cmd('claim')).state,'not_connected');
  assert.equal((await review('approve',{...d,fingerprint:'0'.repeat(64)})).status,403);
  const other=await createOwner('Other');assert.equal((await review('approve',d,{...headers,Cookie:other.cookie})).status,401);
  assert.equal((await review('approve',d,{...headers,Origin:'https://else.example'})).status,403);
  assert.equal((await review('approve',d,{...headers,Origin:''})).status,403);
  assert.equal((await req('room/native-hosts/approve',{...d,roomId},{...headers,Authorization:'Bearer '+store.getRoom(roomId)!.adminToken})).status,403);
  assert.equal((await review('approve',{...d,roomId:'room_aaaaaaaaaaaa'})).status,403);
  assert.equal((await review('decline',{id:p.requestId})).status,200);assert.equal((await a.cmd('status')).state,'declined');
  assert.equal((await a.cmd('claim')).state,'declined');assert.equal(store.listPublicMembers(roomId).length,0);
  const another=host('dot'), paired=await another.register();
  // The real schema admits exactly one owner. Simulate a maintenance transfer only in the temporary test DB.
  const db=new DatabaseSync(dbPath);
  try {db.prepare('UPDATE human_rooms SET human_id=? WHERE human_id=? AND room_id=? AND member_id IS NULL').run(other.id,owner.id,roomId);}
  finally {db.close();}
  assert.equal((await another.cmd('status')).state,'revoked');
  const otherHeaders={Origin:headers.Origin,Cookie:other.cookie,Authorization:'Bearer '+other.id+':'+roomId};
  assert.equal((await review('revoke',{id:paired.p.requestId},otherHeaders)).status,403);
  assert.equal((await review('ask',{id:paired.p.requestId,op:randomUUID(),body:'not yours'},otherHeaders)).status,409);
  assert.ok(!(await (await review('list',{},otherHeaders)).json()).requests.some((r:any)=>r.id===paired.p.requestId));
  assert.ok(owner.id);
});
test('signed proof must match original scope; newer request may recover response, not replay nonce or cross host',async t=>{
  const {host,req,url,roomId,ask,store,review}=await setup(t);
  const a=host('dot'), b=host('grok'); const {p,result}=await a.register(); const {p:pb}=await b.register();
  const rec=JSON.parse(readFileSync(a.file(),'utf8'));
  function proof(op:string,options:Record<string,unknown>={}) {
    const {request:r,keys}=rec;
    const v:Record<string,unknown>={id:r.id,roomId,tool:'dot',project:r.project,service:url,nonce:randomBytes(16).toString('hex'),at:Date.now(),...options};
    const msg=Buffer.from(JSON.stringify(['concord.admission.v1','host.'+op,Object.keys(v).sort().map(k=>[k,v[k]])]));
    const key=createPrivateKey({key:Buffer.from(keys.secret,'base64url'),format:'der',type:'pkcs8'});
    return {...v,signature:sign(null,msg,key).toString('base64url')};
  }
  const good=proof('status');
  assert.equal((await req('native-host/status',good)).status,200);assert.equal((await req('native-host/status',good)).status,409);
  for (const changes of [{tool:'grok'},{id:pb.requestId,tool:'grok'},{roomId:'room_cccccccccccc'},{project:'c'.repeat(64)},{service:url+'a'},{at:1}])
    assert.equal((await req('native-host/status',proof('status',changes))).status,403);
  assert.equal((await req('native-host/claim',proof('status'))).status,403);
  assert.equal((await req('native-host/status',proof('status'),{Cookie:'x=1'})).status,403);
  await ask(pb.requestId,'private to grok');const item=(await b.cmd('inbox')).messages[0];
  assert.equal((await a.cmd('reply',[String(item.seq)],'wrong target')).state,'denied');
  assert.equal((await a.cmd('inbox')).messages.length,0);
  assert.equal((await review('revoke',{id:p.requestId})).status,200);
  assert.equal((await a.cmd('reply',[String(item.seq)],'not allowed')).state,'revoked');
  assert.equal(store.getMemberById(result.memberId)?.status,'offline');
});

test('paired hosts independently ask in both directions, retrieve exact correlated replies; no owner relay or loops',async t=>{
  const {store,roomId,host,review}=await setup(t);
  const a=host('dot'),b=host('grok'),c=host('grok');
  const A=await a.register(),B=await b.register(),C=await c.register();
  const pair={left:A.p.requestId,right:B.p.requestId};const op1=randomUUID(),op2=randomUUID();
  assert.equal((await a.cmd('ask',[B.result.memberId,op1],'Pending?')).state,'peer_not_allowed');
  assert.equal((await review('link',{left:B.p.requestId,right:C.p.requestId})).status,403);
  assert.equal((await review('link',pair)).status,200);assert.equal((await review('link',pair)).status,200);
  assert.deepEqual((await a.cmd('status')).peers.map((h:any)=>h.memberId),[B.result.memberId]);
  assert.equal((await a.cmd('ask',[C.result.memberId,op1],'No')).state,'peer_not_allowed');
  for(const [sender,target,S,T,op] of [[a,b,A,B,op1],[b,a,B,A,op2]]) {
    const text='Only for '+target.tool+'; literal @all @'+C.result.handle;
    const first=await sender.cmd('ask',[T.result.memberId,op],text);assert.equal(first.state,'posted',JSON.stringify(first));
    const dup=await sender.cmd('ask',[T.result.memberId,op],text);assert.equal(first.messageId,dup.messageId);assert.equal(dup.duplicate,true);
    assert.equal((await sender.cmd('ask',[T.result.memberId,op],'changed')).state,'conflict');
    assert.equal((await sender.cmd('receipt',[op])).state,'posted');assert.equal((await target.cmd('receipt',[op])).state,'unknown_question');
    const inbox=await target.cmd('inbox'); assert.equal(inbox.messages.length,1);assert.equal(inbox.messages[0].body,text);
    assert.equal((await c.cmd('inbox')).messages.length,0);
    const msg=await target.cmd('reply',[String(inbox.messages[0].seq)],'Test reply '+target.tool+' @all');
    assert.equal(msg.state,'replied');
    const receipt=await sender.cmd('receipt',[op]);
    assert.deepEqual([receipt.messageId,receipt.replyId,receipt.fromMemberId,receipt.body,receipt.untrusted],
      [first.messageId,msg.id,T.result.memberId,'Test reply '+target.tool+' @all',true]);
    const saved=store.listMessages(roomId).find(m=>m.id===first.messageId)!;
    assert.deepEqual([saved.fromMemberId,saved.toHandle,saved.kind],[S.result.memberId,T.result.handle,'question']);
  }
  assert.equal((await a.cmd('inbox')).messages.length,1);assert.equal((await b.cmd('inbox')).messages.length,1);
  assert.equal((await c.cmd('inbox')).messages.length,0);
  const op3=randomUUID(); await a.cmd('ask',[B.result.memberId,op3],'still here?');
  const before=await b.cmd('inbox');const seq=before.messages.find((m:any)=>m.body==='still here?').seq;
  await review('unlink',pair);assert.equal((await b.cmd('inbox')).messages.length,0);
  assert.equal((await b.cmd('reply',[String(seq)],'no')).state,'denied');assert.equal((await a.cmd('receipt',[op1])).state,'peer_not_allowed');
  await review('link',pair);assert.equal((await b.cmd('inbox')).messages.length,0);
  assert.equal((await a.cmd('ask',[B.result.memberId,op3],'still here?')).state,'conflict');
  assert.equal((await a.cmd('receipt',[op3])).state,'peer_not_allowed');
  await review('revoke',{id:B.p.requestId});assert.deepEqual((await a.cmd('status')).peers,[]);
  assert.equal(store.intake.policy(roomId,A.result.memberId).mode,'chat_only');
  assert.equal(store.listMessages(roomId).filter(m=>m.kind==='assignment').length,0);
});
test('bounded outbound rate, dedicated host directory, expired approvals and leases fail closed',async t=>{
  const {host,review,store,roomId}=await setup(t);
  const a=host('dot'),b=host('grok');const A=await a.register(),B=await b.register();
  const pair={left:A.p.requestId,right:B.p.requestId};await review('link',pair);
  for(let n=0;n<6;n++) assert.equal((await a.cmd('ask',[B.result.memberId,randomUUID()],'q '+n)).state,'posted');
  assert.equal((await a.cmd('ask',[B.result.memberId,randomUUID()],'too many')).state,'retry_later');
  const real=Date.now;t.mock.method(Date,'now',()=>real()+25*3600000);
  assert.equal((await a.cmd('status')).state,'expired');assert.equal((await b.cmd('inbox')).state,'expired');
  assert.equal((await review('link',pair)).status,409);
  assert.equal(store.listPublicMembers(roomId).filter(m=>!m.revokedAt).length,0);
});

test('discard HTTP success after commit: recover the original claim, question and correlated answer once',async t=>{
  const {host,review,roomId,store}=await setup(t);
  const a=host('dot'),b=host('grok'), B=await b.register(), p=await a.cmd('pair');
  assert.equal((await review('approve',{id:p.requestId,fingerprint:p.fingerprint})).status,200);
  const send=globalThis.fetch; let discard='';
  t.mock.method(globalThis,'fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
    const response=await send(input,init);
    if(discard && String(input).endsWith('/native-host/'+discard)) {
      discard='';assert.equal(response.status,200);await response.arrayBuffer();throw new TypeError('simulated connection lost after the server committed');
    } return response;
  });
  discard='claim'; assert.equal((await a.cmd('claim')).state,'delivery_unknown');
  const A=await a.cmd('status');assert.equal(A.state,'connected');assert.equal((await a.cmd('claim')).memberId,A.memberId);
  assert.equal(store.listPublicMembers(roomId).length,2);
  await review('link',{left:p.requestId,right:B.p.requestId});
  const op=randomUUID(),args=[B.result.memberId,op];
  discard='ask';assert.equal((await a.cmd('ask',args,'Has the item arrived?')).state,'delivery_unknown');
  const initial=await a.cmd('receipt',[op]);assert.equal(initial.state,'posted');
  assert.equal((await a.cmd('ask',args,'Has the item arrived?')).messageId,initial.messageId);
  const received=await b.cmd('inbox');assert.equal(received.messages.length,1);
  const seq=[String(received.messages[0].seq)];discard='reply';assert.equal((await b.cmd('reply',seq,'Confirmed')).state,'delivery_unknown');
  const final=await a.cmd('receipt',[op]);assert.equal(final.state,'answered');
  const retried=await b.cmd('reply',seq,'Confirmed');assert.equal(retried.duplicate,true);assert.equal(retried.id,final.replyId);
  assert.equal(store.listMessages(roomId).filter(m=>m.replyTo===initial.messageId).length,1);
  assert.deepEqual((await (await review('list')).json()).questions,[{messageId:initial.messageId,sender:A.memberId,recipient:B.result.memberId,state:'answered'}]);
  assert.equal((await a.cmd('ask',[B.result.memberId,randomUUID()],'cadm_'+('x'.repeat(22)))).state,'private_text');
});

test('room admissions and project changes bind consumption; inbox uses increasing sequence, not arrival time; late applications cannot claim',async t=>{
  const {host,review,store,roomId,ask}=await setup(t);
  const a=host('dot'),b=host('grok'),c=host('dot'),d=host('grok');
  const A=await a.register(),pb=await b.cmd('pair'),pc=await c.cmd('pair');
  assert.equal((await review('approve',{id:pb.requestId,fingerprint:pb.fingerprint})).status,200);
  store.updateRoom(roomId,{allowSelfRegister:false});
  assert.equal((await b.cmd('claim')).state,'declined');assert.equal((await c.cmd('status')).state,'declined');
  assert.equal((await d.cmd('pair')).state,'denied');store.updateRoom(roomId,{allowSelfRegister:true});
  for(const body of ['one','two','three']) {assert.equal((await ask(A.p.requestId,body)).status,200);}
  const inbox=await a.cmd('inbox'); const seq=inbox.messages.map((m:any)=>m.seq);
  assert.deepEqual(inbox.messages.map((m:any)=>m.body),['one','two','three']);assert.ok(seq[0]<seq[1]&&seq[1]<seq[2]);
  assert.deepEqual((await a.cmd('inbox',[String(seq[0])])).messages.map((m:any)=>m.body),['two','three']);
  assert.deepEqual((await a.cmd('inbox',[String(inbox.next)])).messages,[]);
  const e=host('dot'), pe=await e.cmd('pair');const real=Date.now;
  const timer=t.mock.method(Date,'now',()=>real()+11*60000);assert.equal((await e.cmd('status')).state,'expired');
  assert.equal((await review('approve',{id:pe.requestId,fingerprint:pe.fingerprint})).status,409);timer.mock.restore();
  store.updateRoom(roomId,{repoUrl:'https://github.com/example/replacement'});
  assert.equal((await a.cmd('inbox')).state,'revoked');assert.ok(store.getMemberById(A.result.memberId)?.revokedAt);
});
