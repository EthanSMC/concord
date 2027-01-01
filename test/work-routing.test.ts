import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ChannelStore } from '../src/store.js';
import type { Member } from '../src/types.js';
import { submitTask, updateTask, taskReceipt } from '../src/assignments.js';
import { createChannelServer } from '../src/server.js';
import { controller } from './task-policy-fixture.js';
import { run } from '../scripts/connect.mjs';

const review = { profile: 'review' };
const offer = { profiles:['review','test'], platform:'macos', arch:'arm64', nodeMajor:22, availableSlots:1 };
function fixture(t: TestContext, db = ':memory:') {
  const store = new ChannelStore(db,undefined,true);
  t.after(()=>store.close());
  const room=store.createRoom('Testing','https://github.com/example/release');
  const add=(owner:string, where=room.id)=>store.createMember(where,{owner,agentTool:'codex'});
  const from=add('source'), a=add('one'), b=add('two');
  const first=controller(store,a),second=controller(store,b);
  const publish=(m:Member, override:object={})=>store.checkin(m,{task:'Ready',status:'idle',availability:{...offer,...override}});
  const send=(id:string, requirements:object=review, agent=from)=>submitTask(store,agent,{task:'Review this',requirements,requestId:id});
  const finish=(m:Member,seq:number)=>{
    updateTask(store,m,seq,{action:'accept'});
    updateTask(store,m,seq,{action:'finish',result:'Verified'});
  };
  return {store,room,from,a,b,first,second,publish,send,finish,add};
}
function selected(result:ReturnType<typeof submitTask>) {
  assert(!('sent' in result));
  return result;
}
function unassigned(result:ReturnType<typeof submitTask>) {
  assert('sent' in result && !result.sent);
  assert.equal(result.state,'unassigned');
  assert(!('seq' in result));
}

test('auto dispatch requires a specific opt-in, a matching profile and task permission',t=>{
  const {store,a,b,from,room,first,second,publish,send,add}=fixture(t);
  store.capabilities.update(a,{action:'publish',offer});
  assert.throws(()=>publish(a),/permission/);
  unassigned(send('no-receiver'));
  first.except([from]);second.except();
  publish(a);publish(b,{profiles:['build']});
  const outsider=add('three',store.createRoom('Elsewhere').id);
  controller(store,outsider).except();
  publish(outsider);
  unassigned(send('cannot-route'));
  assert.deepEqual(store.workRouting.find(from,review).matches,[]);
  assert.equal(store.taskPage(room.id).tasks.length,0);
  assert.throws(()=>submitTask(store,from,{to:'missing',requirements:review,task:'x'}),/target/);
  assert.throws(()=>submitTask(store,from,{to:'missing',task:'x'}),/other agent/);
  assert.throws(()=>submitTask(store,from,{task:'No requirements'}),/other agent/);
  assert.throws(()=>send('invalid',{profile:'*'}));
  assert.throws(()=>send('invalid',{...review,path:'private'}));
  assert.throws(()=>publish(b,{profiles:['review','review']}));
  assert.throws(()=>publish(b,{availableSlots:0}));
  publish(b);
  unassigned(send('platform',{...review, platform:'windows'}));
  unassigned(send('architecture',{...review,arch:'x64'}));
  unassigned(send('version',{...review,nodeMajor:24}));
  assert.deepEqual(store.workRouting.find(from,review).matches,[{handle:b.handle,available:true}]);
  const x=selected(send('valid',{...review,platform:'macos',arch:'arm64',nodeMajor:22}));
  assert.equal(x.message.toHandle,b.handle);
  assert.equal(x.receipt?.status,'pending');
  assert.equal(x.receipt?.permission,'allowed');
  assert.equal(x.selection?.profile,'review');
  assert(!JSON.stringify(store.joinSnapshot(room.id)).includes('availableSlots'));
  assert(!JSON.stringify(store.listEventsSince(room.id,0,99)).includes('profiles'));
  assert(!JSON.stringify(store.taskPage(room.id)).includes('arm64'));
  assert.equal(taskReceipt(store,outsider,x.seq),null);
});

test('rank by permission, original recipient, capacity and least recent work deterministically',t=>{
  const {store,a,b,from,first,second,publish,send,finish}=fixture(t);
  first.mode('request_permission');second.except();
  publish(a,{availableSlots:4});publish(b);
  const ready=selected(send('prefer-ready'));
  assert.equal(ready.message.toHandle,b.handle);
  assert.equal(ready.selection?.reason,'already_allowed');
  const waiting=selected(send('only-waiting'));
  assert.equal(waiting.message.toHandle,a.handle);
  assert.equal(waiting.receipt?.permission,'waiting');
  assert.throws(()=>updateTask(store,a,waiting.seq,{action:'start'}));
  first.decide(waiting.seq,'once');
  finish(a,waiting.seq);finish(b,ready.seq);
  first.except();publish(a,{availableSlots:4});
  const continuation=selected(send('continuation',{...review,relatedTo:ready.seq}));
  assert.equal(continuation.message.toHandle,b.handle);
  assert.equal(continuation.selection?.reason,'related_task');
  finish(b,continuation.seq);
  const larger=selected(send('capacity'));
  assert.equal(larger.message.toHandle,a.handle);
  assert.equal(larger.selection?.reason,'capacity');
  finish(a,larger.seq);publish(a);
  const least=selected(send('least'));
  assert.equal(least.message.toHandle,b.handle);
  finish(b,least.seq);
  assert.throws(()=>send('wrong-owner',{...review,relatedTo:ready.seq},a));
  const named=selected(submitTask(store,from,{to:b.handle,task:'Explicit owner'}));
  assert.equal(named.message.toHandle,b.handle);
  assert.equal(named.selection,undefined);
});

test('reservation survives a restart and a replay cannot move, change or duplicate a task',t=>{
  const root=mkdtempSync(join(tmpdir(),'concord-offer-'));
  const filename=join(root,'routing.db');
  const store=new ChannelStore(filename,undefined,true);
  const room=store.createRoom('Reservation');
  const add=(owner:string)=>store.createMember(room.id,{owner,agentTool:'codex'});
  const a=add('one'),b=add('two'),sender=add('sender');
  const input={task:'Review documentation',requirements:review,requestId:'same-1'};
  const announce=(s:ChannelStore,m:Member)=>s.checkin(m,{task:'Ready',availability:offer});
  controller(store,a).except();controller(store,b).except();
  announce(store,a);announce(store,b);
  const first=selected(submitTask(store,sender,input));
  assert.equal(first.selection?.reason,'stable_tie');
  const chosen=a.id<b.id?a:b,other=a.id<b.id?b:a;
  assert.equal(first.message.toHandle,chosen.handle);
  store.close();
  const live=new ChannelStore(filename,undefined,true);
  try {
    const replay=selected(submitTask(live,sender,input));
    assert.equal(replay.seq,first.seq);
    assert.deepEqual(replay.selection,first.selection);
    assert(replay.reused);
    unassigned(submitTask(live,sender,{...input,requestId:'different'}));
    announce(live,chosen);
    unassigned(submitTask(live,sender,{...input,requestId:'taken'}));
    announce(live,other);
    assert.throws(()=>submitTask(live,sender,{...input,requirements:{...review,nodeMajor:22}}),/different task/);
    assert.throws(()=>submitTask(live,sender,{...input,task:'Something else'}),/different task/);
    assert.throws(()=>submitTask(live,sender,{...input,to:chosen.handle,requirements:undefined}),/different task/);
    const second=selected(submitTask(live,sender,{...input,requestId:'second'}));
    assert.equal(second.message.toHandle,other.handle);
    live.revokeMember(room.id,chosen.id);
    const after=selected(submitTask(live,sender,input));
    assert.equal(after.seq,first.seq);assert.equal(after.receipt,null);
    assert.equal(live.taskPage(room.id).tasks.length,2);
  } finally {live.close();rmSync(root,{recursive:true,force:true})}
});

test('heartbeat refreshes only a valid lease and pause, expiry and mode changes invalidate it',t=>{
  const {store,a,from,first,room,publish,send}=fixture(t);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  first.except();
  const available=()=>store.workRouting.find(from,review).matches.length;
  publish(a);now+=80000;store.workRouting.heartbeat(a);now+=20000;assert.equal(available(),1);
  now+=70000;store.workRouting.heartbeat(a);assert.equal(available(),0);
  publish(a);store.checkin(a,{task:'pause',status:'blocked'});store.checkin(a,{task:'available'});
  assert.equal(available(),0);
  publish(a);store.checkin(a,{task:'withdraw',availability:null});assert.equal(available(),0);
  publish(a);first.mode('chat_only');first.except();unassigned(send('after-change'));
  publish(a);store.updateRoom(room.id,{repoUrl:null});assert.equal(available(),0);
  publish(a);store.revokeMember(room.id,a.id);unassigned(send('revoked'));
});

test('automatic routing cannot bypass an exclusion of the original requester by forwarding',t=>{
  const {store,from,a,b,first,second,publish}=fixture(t);
  first.except();second.except([from]);publish(b);
  const parent=selected(submitTask(store,from,{to:a.handle,task:'Review'}));
  updateTask(store,a,parent.seq,{action:'start'});
  unassigned(submitTask(store,a,{task:'Verify',requirements:review,forwardOf:parent.seq}));
  second.except();publish(b);
  const child=selected(submitTask(store,a,{task:'Verify',requirements:review,forwardOf:parent.seq}));
  assert.equal(child.message.toHandle,b.handle);
  second.except([from]);
  assert.equal(updateTask(store,b,child.seq,{action:'start'})?.status,'task_declined');
  assert.equal(taskReceipt(store,a,child.seq)?.permission,'stopped');
});

test('concurrent REST offers, lost responses, MCP lookup and standalone dispatch share the same slot',async t=>{
  const {store,room,from,a,b,first,second} = fixture(t);
  const srv=createChannelServer({store,port:0});
  const {url}=await srv.start();
  const client=new Client({name:'work-mcp',version:'1.0'});
  const home=mkdtempSync(join(tmpdir(),'route-cli-'));
  t.after(async()=>{await client.close();await srv.stop();rmSync(home,{recursive:true,force:true})});
  const api=async(member:Member,route:string,body?:object)=>fetch(url+'/api/agent/'+route,{
    method:body?'POST':'GET',headers:{Authorization:'Bearer '+member.token,'Content-Type':'application/json'},
    body:body&&JSON.stringify(body),
  });
  const post=async (member:Member,id:string)=> {
    const response=await api(member,'delegate',{task:'Review mobile layout',requirements:review,requestId:id});
    return {http:response.status,data:await response.json()};
  };
  first.except();second.except();
  const offerResponse=await api(a,'checkin',{task:'Ready',availability:offer});
  assert.equal((await offerResponse.json()).workOffer.published,true);
  const choices=await Promise.all(Array.from({length:14},(_,i)=>post(i%2?from:b,'r-'+i)));
  const winners=choices.filter(x=>x.http===201);
  assert.equal(winners.length,1);
  assert.equal(choices.filter(x=>x.data.state==='unassigned'&&x.http===200).length,13);
  const {seq,message}=winners[0].data;
  const owner=message.fromHandle===from.handle?from:b;
  const loser=owner===from?b:from;
  const requestId='r-'+choices.indexOf(winners[0]);
  const prior=await api(owner,'dispatch-status',{requestId});
  assert.equal((await prior.json()).seq,seq);
  assert.equal((await api(loser,'dispatch-status',{requestId})).status,404);
  assert.equal((await api(owner,'dispatch-status',{requestId,from:loser.id})).status,400);
  assert.equal((await api(owner,'dispatch-status',{requestId:'INVALID/'})).status,400);
  const repeated=await post(owner,requestId);
  assert.equal(repeated.data.seq,seq);assert(repeated.data.reused);
  assert.equal(store.taskPage(room.id).tasks.length,1);
  await client.connect(new StreamableHTTPClientTransport(new URL(url+'/mcp'),{
    requestInit:{headers:{Authorization:'Bearer '+from.token}},
  }));
  const mcp=async (name:string,args:object)=>{
    const result=await client.callTool({name,arguments:args});assert(!result.isError,JSON.stringify(result.content));
    return (result.content as {text:string}[])[0].text;
  };
  const noMatch=await mcp('channel_assign',{task:'Review another feature',requirements:review});
  assert.equal(JSON.parse(noMatch).state,'unassigned');
  const env={CODEX_THREAD_ID:randomUUID(),CONCORD_LISTEN:'0',CONCORD_JOIN_KEY:room.joinToken};
  const cli=async(args:string[])=>run(args,env,home,url);
  const joinResult=await cli(['join','codex',room.id,'--identity','later']);
  const id=joinResult.session;
  await cli(['task-mode',id,'full_access','--except']);
  assert((await cli(['checkin',id,'Ready','--offer','review,test','--slots','12','--runtime'])).workOffer.published);
  const matches=JSON.parse(await mcp('channel_find',{...review,work:true})).matches;
  assert.deepEqual(matches,[{handle:joinResult.handle,available:true}]);
  const text=await mcp('channel_assign',{task:'Review another feature',requirements:review});
  assert(text.includes('Assigned #')&&text.includes(joinResult.handle)&&text.includes('Selected by'));
  await cli(['checkin',id,'Busy','--withdraw']);
  assert.equal((await api(from,'capabilities?profile=review&work=true')).status,200);
  assert.deepEqual(JSON.parse(await mcp('channel_find',{...review,work:true})).matches,[]);
  await api(b,'checkin',{task:'Ready',availability:{...offer,availableSlots:3}});
  const args=['assign',id,'--auto','review','Review this commit','--platform','macos','--arch','arm64','--node-major','22'];
  const sent=await cli(args);
  assert.equal(sent.message.toHandle,b.handle);assert.equal(sent.receipt.permission,'allowed');
  assert.equal((await cli(args)).seq,sent.seq);
  await assert.rejects(cli([...args,'--arch','x64']),/Duplicate/);
  await assert.rejects(cli([...args,'--related-to','0']),/positive/);
  const offered=await client.callTool({name:'channel_checkin',arguments:{task:'Reviewing',availability:offer}});
  assert(offered.isError,'chat only cannot advertise task capacity');
});

test('checkin and work lookup through MCP respect blacklists, TTL and disclosure limits',async t=>{
  const {store,room,from,a,first}=fixture(t);
  first.except();
  const srv=createChannelServer({store,port:0});const {url}=await srv.start();
  const client=new Client({name:'worker',version:'1.0'});
  t.after(async()=>{await client.close();await srv.stop()});
  await client.connect(new StreamableHTTPClientTransport(new URL(url+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+a.token}}}));
  const call=(availability:unknown)=>client.callTool({name:'channel_checkin',arguments:{task:'Ready',availability}});
  assert(!(await call(offer)).isError);
  assert.equal(store.workRouting.find(from,review).matches.length,1);
  assert(!(await call(null)).isError);
  assert.equal(store.workRouting.find(from,review).matches.length,0);
  assert((await call({...offer,host:'secret'})).isError);
  assert(!JSON.stringify(store.joinSnapshot(room.id)).includes('availableSlots'));
});

test('ten minutes without contact transfers once and the old request never grants a second start',t=>{
  const {store,room,from,a,b,first,second,publish,send}=fixture(t);
  first.mode('full_access',[from]);
  second.mode('request_permission');
  let now=Date.now()+500;
  t.mock.method(Date,'now',()=>now);
  publish(a);
  const {seq}=selected(send('transfer-me',{profile:'review',platform:'macos'}));
  now+=599999;
  publish(b);
  store.timeouts.tick();
  assert.equal(taskReceipt(store,from,seq)?.routing?.replacement,undefined);
  now++;
  store.timeouts.tick();
  const old=taskReceipt(store,from,seq)!;
  assert.equal(old.permission,'cancelled');
  const next=old.routing!.replacement!;
  assert(next>seq);
  assert.equal(taskReceipt(store,from,next)?.permission,'waiting');
  assert.equal(taskReceipt(store,from,next)?.recipientId,b.id);
  assert.equal(taskReceipt(store,from,next)?.routing?.previous,seq);
  assert.equal(store.timeouts.replacement(a,seq),null);
  assert.equal(store.timeouts.replacement(from,seq)?.seq,next);
  assert.throws(()=>updateTask(store,a,seq,{action:'start'}));
  assert.throws(()=>updateTask(store,b,next,{action:'start'}));
  assert.equal(selected(send('transfer-me',{profile:'review',platform:'macos'})).seq,seq);
  second.decide(next,'once');
  now+=650000;
  publish(a);
  store.timeouts.tick();
  store.timeouts.tick();
  assert.equal(store.taskPage(room.id).tasks.length,2);
  assert.equal(updateTask(store,b,next,{action:'start'})?.status,'task_working');
  assert.equal(store.timeouts.info(seq)?.replacement,next);
});

test('pinned, pending approval, accepted, unresolved and paused tasks cannot silently change receiver',t=>{
  const {store,room,a,b,from,first,second,send,publish}=fixture(t);
  let now=Date.now()+200;
  t.mock.method(Date,'now',()=>now);
  first.mode('request_permission');
  second.mode('full_access',[from]);
  const named=(requestId:string,fallback?:object)=>selected(submitTask(store,from,{
    to:a.handle,task:'Keep signer',requestId,...(fallback && {fallback})})).seq;
  const pinned=named('pinned'),waiting=named('consent',review),accepted=named('accepted',review),
    blocked=named('onhold',review),running=named('attempted',review);
  assert.throws(()=>named('pinned',review));
  for(const n of [pinned,accepted,blocked,running])first.decide(n,'once');
  updateTask(store,a,accepted,{action:'accept'});
  updateTask(store,a,blocked,{action:'block',summary:'Needs sign-off'});
  updateTask(store,a,running,{action:'start'});
  store.permissions.check(a,running,'begin','external');
  now+=600000;
  publish(b,{availableSlots:10});
  store.timeouts.tick();
  const watermark=store.getLatestEventSeq(room.id);
  store.timeouts.tick();
  assert.equal(store.getLatestEventSeq(room.id),watermark);
  for(const n of [pinned,waiting,accepted,blocked,running])assert.equal(store.timeouts.info(n)?.replacement,undefined);
  assert.equal(store.timeouts.info(pinned)?.unreachable,true);
  assert.equal(store.timeouts.info(waiting)?.unreachable,undefined);
  assert.equal(taskReceipt(store,from,waiting)?.permission,'waiting');
  first.decide(waiting,'once');
  store.timeouts.tick();
  assert.equal(store.timeouts.info(waiting)?.replacement,undefined);
  now+=600000;
  publish(b);
  store.timeouts.tick();
  assert(store.timeouts.info(waiting)?.replacement);
  assert.equal(store.timeouts.info(pinned)?.replacement,undefined);
});

test('an explicit substitute must satisfy the requested environment, contact resets the deadline and late accept wins safely',t=>{
  const {store,room,a,b,from,first,second,publish}=fixture(t);
  first.mode('full_access',[from]);second.mode('full_access',[from]);
  let now=Date.now()+100;
  t.mock.method(Date,'now',()=>now);
  const assign=(requestId:string)=>selected(submitTask(store,from,{to:a.handle,task:'Run tests',requestId,
    reviewMode:'review',group:{id:randomUUID(),title:'Cross-platform QA'},fallback:{profile:'review',platform:'windows'}})).seq;
  const one=assign('first'),two=assign('second');
  now+=599999;
  updateTask(store,a,one,{action:'queued'});
  now+=1;
  publish(b);
  store.timeouts.tick();
  assert.equal(store.timeouts.info(two)?.unreachable,true);
  assert.equal(store.timeouts.info(one)?.unreachable,undefined);
  updateTask(store,a,two,{action:'accept'});
  now+=599999;
  publish(b,{platform:'windows'});
  store.timeouts.tick();
  const next=store.timeouts.info(one)!.replacement!;
  assert(next>one);
  assert.equal(store.reviews.get(next)?.root,next);
  assert.equal(store.reviews.get(next)?.verdict,null);
  assert.equal(store.taskGroups.forTask(room.id,one)?.id,store.taskGroups.forTask(room.id,next)?.id);
  assert.equal(store.timeouts.info(two)?.replacement,undefined);
  assert.equal(taskReceipt(store,from,two)?.status,'task_accepted');
});
