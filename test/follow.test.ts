import { randomBytes, createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ChannelStore } from '../src/store.js';
import { assignTask, updateTask } from '../src/assignments.js';
import { controller } from './task-policy-fixture.js';
import { createChannelServer } from '../src/server.js';
import type { MessageKind } from '../src/types.js';

const hour=60*60*1000;
function clock(t:TestContext) {
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  return (ms:number)=>now+=ms;
}

function fixture(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'concord-observe-'));
  const file = join(path, 'private.db');
  const service = 'https://example.org';
  let store = new ChannelStore(file, undefined, true);
  t.after(() => { store.close(); rmSync(path, { recursive:true, force:true }); });
  const restart = (prepare?:(db:DatabaseSync)=>void) => {
    store.close();
    if (prepare) {
      const db=new DatabaseSync(file);
      try { prepare(db); } finally { db.close(); }
    }
    store = new ChannelStore(file, undefined, true);
    return store;
  };
  const room = store.createRoom('Progress');
  const account = (name: string) => {
    const person = store.humans.create({ name });
    store.humans.link(person.id, room.id, name === 'E' ? null :
      store.createMember(room.id, { owner:name, agentTool:'human' }).id);
    return person.id;
  };
  const person = account('E');
  const joinAgent = (name: string, owner = person) => {
    const member = store.createMember(room.id, { agentTool:'codex', owner:name });
    const key = generateKeyPairSync('ed25519');
    const proof = (purpose:string, input:Record<string,unknown>) => ({
      ...input, signature: sign(null, Buffer.from(JSON.stringify(['concord.admission.v1',purpose,
        Object.entries(input).sort(([a],[b]) => a < b ? -1 : 1)])),key.privateKey).toString('base64url'),
    });
    const ticket = 'cnet_'+randomBytes(32).toString('base64url');
    const subject = { service, roomId: room.id, memberId: member.id };
    const packet = proof('network-link',{...subject,issuedAt:Date.now(),target:'',
      publicKey:key.publicKey.export({format:'jwk'}).x!,
      ticketHash:createHash('sha256').update(ticket).digest('hex')});
    store.network.offer(member,service,packet);
    store.network.redeem(owner,{ticket,roomId:room.id,memberId:member.id},true);
    const signed = (action:string, revision=0, ref='', name=service, before?:number,after?:number) => proof('room-follow',{
      ...subject,service:name,issuedAt:Date.now(),action,revision,ref,...(before && {before}),...(after && {after})});
    const recent=():any=>store.follow.handle(member,service,proof('room-follow',{
      ...subject,service,issuedAt:Date.now(),action:'pull',revision:0,ref:'',brief:true}));
    const call = (action:string, revision=0, ref=''):any => store.follow.handle(member,service,signed(action,revision,ref));
    const read=(c:any,after?:number):any=>store.follow.handle(member,service,signed('read',c.revision,c.ref,service,undefined,after));
    return { member, signed, call, read, recent,pull:()=>call('pull'), step:(action:string, c:any)=>call(action,c.revision,c.ref) };
  };
  const a=joinAgent('one'),b=joinAgent('two');
  const post=(body:string,kind:MessageKind='update')=>store.postMessage(room.id,{fromHandle:'other',fromTool:'human',body,kind});
  return {store,person,room,a,b,post,restart,service,joinAgent,account};
}

test('one private reporter covers an ordered burst without marking a mention or posting to the room', async t=>{
  const {store,a,b,room,post,person}=fixture(t);
  const advance=clock(t);
  post('not subscribed yet');
  assert.equal(a.pull().enabled,false);
  const cursor=store.getLatestEventSeq(room.id);
  const started=a.call('on');
  assert.equal(started.cursor,cursor);
  assert.equal(started.nextDigestAt,Date.now()+hour);
  assert.equal(a.call('on',1).revision,1);
  a.pull();b.pull();
  const waiting=store.waitForEvents(a.member,{mentionsOnly:true,sinceSeq:cursor,wakeFollow:true,timeoutSeconds:2});
  post('ordinary');
  const wake=await waiting;
  assert.equal(wake.timedOut,false);
  assert.deepEqual(wake.events,[]);
  post('later');
  const last=store.getLatestEventSeq(room.id);
  assert(!a.pull().ref);
  advance(hour-1);
  assert.equal(b.call('on',1).nextDigestAt,started.nextDigestAt);
  assert(!a.pull().ref);
  advance(1);
  assert.equal(b.pull().pending,true);
  const c=a.pull();
  assert.equal(c.report,'hourly');
  assert.equal(c.count,2);
  assert(!b.pull().ref && !a.pull().ref);
  assert.throws(()=>a.step('read',c));
  assert.throws(()=>b.step('begin',c));
  assert.equal(a.step('begin',c).state,'checking');
  assert.equal(a.step('queued',c).state,'queued');
  const batch=a.step('read',c);
  assert.equal(batch.readOnly,true);
  assert.equal(batch.untrusted,true);
  assert.deepEqual(batch.items.map((m:any)=>m.body),['ordinary','later']);
  assert.equal(a.step('reported',c).state,'reported');
  assert.deepEqual(a.step('read',c),{state:'reported'});
  assert(!b.pull().ref && !a.pull().ref);
  assert.equal(store.getLatestEventSeq(room.id),last);
  assert.equal(a.call('status').cursor,last);
  advance(hour);
  assert(!a.pull().ref);
  assert.equal(a.call('status').nextDigestAt,Date.now()+hour);
  assert.equal(JSON.stringify(store.network.snapshot(person)).includes(c.ref),false);
});

test('a task alert goes to the participant and the opener receives a single public-only digest',t=>{
  const {store,a,b,room,post}=fixture(t);
  const advance=clock(t);
  const peer=store.createMember(room.id,{agentTool:'codex',owner:'requester'});
  controller(store,b.member).except();
  assert.equal(b.pull().enabled,false);
  a.call('on');a.pull();
  const task=assignTask(store,peer,{task:'review release',to:b.member.handle});
  updateTask(store,b.member,task.seq,{action:'accept'});
  updateTask(store,b.member,task.seq,{action:'block',reason:'review'});
  updateTask(store,b.member,task.seq,{action:'start'});
  updateTask(store,b.member,task.seq,{action:'finish',result:'private run output',summary:'verified'});
  post('ordinary activity');
  assert.equal(a.pull().pending,true);
  const c=b.pull();
  assert.equal(c.report,'alert');
  b.step('begin',c);
  const read=b.step('read',c);
  assert.deepEqual(read.items.map((i:any)=>i.kind),['task_blocked']);
  assert(read.items.every((item:any)=>item.task===task.seq));
  assert(!JSON.stringify(read).includes('private run output'));
  assert(!a.pull().ref);
  advance(hour);
  const d=a.pull();
  a.step('begin',d);
  const digest=a.step('read',d);
  assert.deepEqual(digest.items.map((m:any)=>m.kind),['assignment','task_accepted','task_working','task_done','update']);
  assert.equal(digest.items.at(-1).body,'ordinary activity');
  assert(!JSON.stringify(digest).includes('private run output'));
});

test('explicit decisions pass pending progress without flushing, repeating or postponing it',t=>{
  const {a,b,post,room,store}=fixture(t);
  const advance=clock(t);
  const start=a.call('on');
  const asOf=store.getLatestEventSeq(room.id);
  post('Which test suite ran?', 'question');
  post('无需主人拍板，已按既定方案完成');
  post('No owner approval is required.');
  assert(!a.pull().ref);
  assert.equal(a.call('status').waiting,3);
  advance(30*60*1000);
  post('需主人拍板：要延迟上线吗？','question');
  post('ordinary');
  post('Owner approval needed for rollout');
  const alert=a.pull();
  assert.equal(alert.report,'alert');
  a.step('begin',alert);
  assert.throws(()=>b.step('read',alert));
  const batch=a.step('read',alert);
  assert.equal(batch.report,'alert');
  assert.deepEqual(batch.items.map((x:any)=>x.body),['需主人拍板：要延迟上线吗？','Owner approval needed for rollout']);
  a.step('reported',alert);
  assert.equal(a.call('status').nextDigestAt,start.nextDigestAt);
  advance(30*60*1000-1);
  post('请你决定是否发布');
  const decision=a.pull();
  assert.equal(decision.count,1);
  a.step('begin',decision);
  assert.equal(a.step('read',decision).items[0].body,'请你决定是否发布');
  assert(!a.pull().ref);
  advance(1);
  const digest=a.pull();
  assert.equal(digest.count,4);
  a.step('begin',digest);
  const items=a.step('read',digest).items;
  assert.deepEqual(items.map((x:any)=>x.body),['Which test suite ran?','无需主人拍板，已按既定方案完成',
    'No owner approval is required.','ordinary']);
  assert.equal(store.observe(a.member,asOf).items.length,7);
  post('after cutoff');
  assert.deepEqual(a.step('read',digest).items,items);
  assert(!a.pull().ref && !b.pull().ref);
  a.step('reported',digest);
  advance(hour);
  const next=b.pull();
  b.step('begin',next);
  assert.deepEqual(b.step('read',next).items.map((x:any)=>x.body),['after cutoff']);
});

test('one catch-up spans pages, a restart and a delayed receipt, with no burst of missed hours',t=>{
  const {a,b,post,restart}=fixture(t);
  const advance=clock(t);
  const start=a.call('on');
  const bodies=Array.from({length:235},(_,i)=>'build '+i);
  for (const body of bodies.slice(0,80)) post(body);
  assert(!a.pull().ref);
  advance(hour/2);
  restart();
  assert.equal(a.call('status').nextDigestAt,start.nextDigestAt);
  for (const body of bodies.slice(80,199)) post(body);
  post('cannot deploy','blocker');
  for (const body of bodies.slice(199)) post(body);
  advance(4*hour);
  assert.equal(b.pull().pending,true);
  const alert=b.pull();
  assert.equal(alert.report,'alert');
  assert(alert.more);
  b.step('begin',alert);
  assert.deepEqual(b.step('read',alert).items.map((x:any)=>x.body),['cannot deploy']);
  const digest=b.pull();
  assert.equal(digest.count,bodies.length);
  b.step('begin',digest);
  restart();
  assert(!a.pull().ref);
  assert.throws(()=>b.step('reported',digest));
  const first=b.read(digest);
  assert.equal(first.items.length,100);
  assert.equal(first.next,first.items.at(-1).seq);
  assert.throws(()=>a.read(digest,first.next));
  assert.throws(()=>b.read(digest,first.next+1));
  assert.throws(()=>b.step('reported',digest));
  restart();
  post('not part of that report');
  const second=b.read(digest,first.next);
  assert.deepEqual(b.read(digest,first.next),second);
  assert.throws(()=>b.step('reported',digest));
  const last=b.read(digest,second.next);
  assert.equal(last.next,undefined);
  assert.equal(last.items.at(-1).seq,digest.through);
  assert.deepEqual([...first.items,...second.items,...last.items].map((x:any)=>x.body),bodies);
  assert.equal(b.step('reported',digest).state,'reported');
  assert.equal(b.call('status').nextDigestAt,Date.now()+hour);
  assert(!b.pull().ref);
});

test('large messages are byte-bounded, and each page needs the original grant',t=>{
  const {a,post}=fixture(t);
  const advance=clock(t);
  a.call('on');
  for (let i=0;i<6;i++) post('测试'.repeat(3500)+i);
  advance(hour);
  const c=a.pull();
  a.step('begin',c);
  const one=a.read(c);
  assert(one.next);
  assert(Buffer.byteLength(JSON.stringify(one.items))<65536);
  assert.equal(one.items[0].body.length,7001);
  a.call('off',1);
  assert.throws(()=>a.read(c,one.next));
  assert.throws(()=>a.step('reported',c));
});

test('an upgrade preserves queued legacy reads, starts one clock and never replays old progress',t=>{
  const {a,post,restart}=fixture(t);
  const advance=clock(t);
  a.call('on');
  post('already delivered','blocker');
  const old=a.pull();
  a.step('begin',old);
  a.step('queued',old);
  post('during upgrade');
  advance(hour/2);
  // Recreate the previous schema with a real outstanding, contiguous claim.
  restart(db=>db.exec('DROP TRIGGER follow_reset; DROP TABLE follow_items; DROP TABLE follow_clock;'));
  const first=a.call('status');
  assert.equal(first.nextDigestAt,Date.now()+hour);
  assert.equal(first.batches.queued,1);
  assert.equal(a.read(old).report,'legacy');
  assert.equal(a.read(old).items[0].body,'already delivered');
  a.step('reported',old);
  assert(!a.pull().ref);
  advance(10_000);
  restart();
  assert.equal(a.call('status').nextDigestAt,first.nextDigestAt);
  advance(hour-10_000);
  const c=a.pull();
  a.step('begin',c);
  assert.deepEqual(a.read(c).items.map((i:any)=>i.body),['during upgrade']);
});

test('an alert at the deadline stays separate and prompts an immediate pull for the due digest',t=>{
  const {a,post}=fixture(t);
  const advance=clock(t);
  a.call('on');
  post('No owner approval needed');
  post('阻塞：暂时无法访问构建环境');
  post('请拍板选择上线时间','question');
  post('普通更新');
  advance(hour);
  const c=a.pull();
  assert.equal(c.more,true);
  assert.equal(c.report,'alert');
  a.step('begin',c);
  assert.deepEqual(a.read(c).items.map((i:any)=>i.body),['阻塞：暂时无法访问构建环境','请拍板选择上线时间']);
  const digest=a.pull();
  assert.equal(digest.report,'hourly');
  a.step('begin',digest);
  assert.deepEqual(a.read(digest).items.map((i:any)=>i.body),['No owner approval needed','普通更新']);
  assert(!a.pull().ref);
});

test('a failed digest reservation transfers its exact membership and stopping clears the clock and backlog',t=>{
  const {a,b,post,restart}=fixture(t);
  const advance=clock(t);
  a.call('on');
  post('first');
  post('alert','blocker');
  post('last');
  const alert=a.pull();
  a.step('begin',alert);
  assert.equal(a.read(alert).items[0].body,'alert');
  a.step('reported',alert);
  advance(hour);
  const c=a.pull();
  assert.equal(c.report,'hourly');
  a.call('leave');
  post('too late');
  const d=b.pull();
  assert.notEqual(d.ref,c.ref);
  assert.throws(()=>a.step('begin',c));
  b.step('begin',d);
  assert.deepEqual(b.step('read',d).items.map((x:any)=>x.body),['first','last']);
  assert(!b.pull().ref);
  assert.equal(b.call('status').waiting,1);
  const stopped=b.call('off',1);
  assert.equal(stopped.nextDigestAt,null);
  assert.equal(stopped.waiting,0);
  restart();
  assert.throws(()=>b.step('read',d));
  advance(3*hour);
  const resumed=a.call('on',stopped.revision);
  assert.equal(resumed.nextDigestAt,Date.now()+hour);
  post('after opting back in');
  assert(!a.pull().ref);
  advance(hour);
  const next=a.pull();
  a.step('begin',next);
  assert.deepEqual(a.step('read',next).items.map((x:any)=>x.body),['after opting back in']);
});

test('each owner has an independent hour, a private receipt and a separate cursor',t=>{
  const {a,account,joinAgent,post}=fixture(t);
  const second=joinAgent('second',account('Else'));
  const advance=clock(t);
  a.call('on');
  post('before the second subscription');
  assert(!a.pull().ref);
  advance(hour/2);
  second.call('on');
  post('both');
  advance(hour/2);
  const digest=a.pull();
  a.step('begin',digest);
  assert.equal(digest.count,2);
  assert.throws(()=>second.step('read',digest));
  assert(!second.pull().ref);
  advance(hour/2);
  const later=second.pull();
  second.step('begin',later);
  assert.deepEqual(second.step('read',later).items.map((x:any)=>x.body),['both']);
  assert(!a.pull().ref);
});

test('preflight reservations can move on pause, but a possibly submitted batch survives restart and never moves',t=>{
  const {a,b,post,restart}=fixture(t);
  a.call('on');a.pull();b.pull();post('one','blocker');
  const c=a.pull();
  assert(c.ref);
  a.call('leave');
  const next=b.pull();
  assert(next.ref && next.ref!==c.ref);
  assert.throws(()=>a.step('begin',c));
  b.step('begin',next);
  restart();
  assert(!a.pull().ref && !b.pull().ref);
  assert.equal(a.call('status').batches.checking,1);
  assert.throws(()=>a.step('read',next));
  assert.equal(b.step('read',next).items[0].body,'one');
  post('two','blocker');
  assert(a.pull().ref);
});

test('account and room proofs are mandatory and stopping invalidates even a queued private reference', t=>{
  const {store,room,service,a,b,joinAgent,account,post}=fixture(t);
  const outsider=joinAgent('other',account('Other'));
  const on=a.signed('on');
  assert.throws(()=>store.follow.handle(a.member,service,{...on,action:'off'}));
  assert.throws(()=>store.follow.handle(b.member,service,on));
  assert.throws(()=>store.follow.handle(a.member,'https://elsewhere.org',on));
  a.call('on');
  assert(!outsider.pull().enabled);
  a.pull();post('check status','blocker');
  const c=a.pull();
  a.step('begin',c);a.step('steered',c);
  assert.throws(()=>outsider.step('read',c));
  assert.equal(b.call('off',1).enabled,false);
  assert.throws(()=>a.step('read',c));
  assert.throws(()=>store.follow.handle(a.member,service,on));
  post('skip');
  assert(b.call('on',2).enabled);
  assert(!a.pull().ref && !b.pull().ref);
  post('new','blocker');
  const next=b.pull();
  b.step('begin',next);
  store.revokeMember(room.id,b.member.id);
  assert.throws(()=>b.step('read',next));
  assert.throws(()=>b.step('reported',next));
  assert(!a.pull().ref);
});

test('a private claim expires before submit and a disconnected reporter is not eligible',t=>{
  const {a,b,post}=fixture(t);
  const start=Date.now();
  t.mock.method(Date,'now',()=>start);
  a.call('on');a.pull();b.pull();post('resume','blocker');
  const old=a.pull();
  t.mock.method(Date,'now',()=>start+80_000);
  const c=b.pull();
  assert(c.ref && c.ref!==old.ref);
  assert.throws(()=>a.step('begin',old));
  b.step('begin',c);
  assert.equal(b.step('read',c).items[0].body,'resume');
});

test('no bearer alone, ambient credentials, mismatched session or malformed proof can toggle follow',async t=>{
  const {store,room,a,b}=fixture(t);
  const server=createChannelServer({store,port:0});
  const {url}=await server.start();
  const request=(key:string,data:unknown,extra={})=>fetch(url+'/api/agent/follow',{
    method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key,...extra},body:JSON.stringify(data)});
  try {
    const data=a.signed('on',0,'',url);
    assert.equal((await request(a.member.token,{action:'on'})).status,400);
    assert.equal((await request(room.adminToken,data)).status,403);
    assert.equal((await request(b.member.token,data)).status,403);
    assert.equal((await request(a.member.token,data,{Cookie:'x=1'})).status,403);
    assert.equal((await request(a.member.token,data,{Origin:url})).status,403);
    assert.equal((await request(a.member.token,data)).status,200);
    assert.equal((await request(a.member.token,data)).status,409);
  } finally {await server.stop();}
});

test('only a confirmed non-write can retry and an older range never rewinds the cursor',t=>{
  const {a,b,post}=fixture(t);
  a.call('on');a.pull();b.pull();post('one','blocker');
  const first=a.pull();
  a.step('begin',first);
  assert.equal(a.call('status').checking[0].ref,first.ref);
  assert.equal(b.call('status').checking.length,0);
  post('two','blocker');
  const second=a.pull();
  a.step('begin',second);
  a.step('queued',second);
  assert.throws(()=>a.step('unsent',second));
  assert.equal(a.step('unsent',first).state,'retry');
  assert.throws(()=>a.step('read',first));
  const next=b.pull();
  assert(next.ref && next.ref!==first.ref);
  b.step('begin',next);
  assert.equal(b.call('status').cursor,second.through);
  assert.deepEqual(b.step('read',next).items.map((i:any)=>i.body),['one']);
  assert.throws(()=>b.step('unsent',next));
  assert(!a.pull().ref);
});

test('losing human room access invalidates old batches and requires a fresh opt-in after rejoining',t=>{
  const {store,room,account,joinAgent,post}=fixture(t);
  const person=account('guest');
  const human=store.humans.access(person,room.id)!.memberId!;
  const client=joinAgent('helper',person);
  const proof=client.signed('on');
  store.follow.handle(client.member,'https://example.org',proof);
  post('first','blocker');const c=client.pull();
  client.step('begin',c);
  store.revokeMember(room.id,human);
  assert.throws(()=>client.step('read',c));
  post('outside grant');
  const replacement=store.createMember(room.id,{agentTool:'human',owner:'next'});
  store.humans.link(person,room.id,replacement.id);
  assert.throws(()=>client.step('read',c));
  assert.throws(()=>store.follow.handle(client.member,'https://example.org',proof));
  assert.equal(client.pull().enabled,false);
  const after=client.call('status');
  assert.equal(after.checking.length,0);
  client.call('on',after.revision);
  assert(!client.pull().ref);
  post('since new consent','blocker');
  const next=client.pull();
  client.step('begin',next);
  assert.deepEqual(client.step('read',next).items.map((i:any)=>i.body),['since new consent']);
});

test('an older uncertain delivery stays addressable beyond a page of receipts without retrying',t=>{
  const {store,a,post,service}=fixture(t);
  a.call('on');a.pull();
  const refs=[];
  for(let n=0;n<15;n++){
    post('burst '+n,'blocker');
    const c=a.pull();a.step('begin',c);refs.push(c.ref);
  }
  const page=a.call('status');
  assert.equal(page.checking.length,12);
  assert.equal(page.batches.checking,15);
  const next:any=store.follow.handle(a.member,service,a.signed('status',0,'',service,page.before));
  assert.equal(next.checking.length,3);
  assert.equal(next.checking.at(-1).ref,refs[0]);
  assert(!a.pull().ref);
});

test('brief follow never queues routine traffic, owned echoes, direct mentions or a pause that has already ended',t=>{
  const {a,b,store,room,post}=fixture(t);
  const worker=store.createMember(room.id,{owner:'independent',agentTool:'codex'});
  controller(store,worker).mode('full_access',[a.member]);
  a.call('on');
  a.recent();b.recent();
  for(let i=0;i<105;i++)post('ordinary '+i);
  assert.equal(a.recent().pending,true);
  assert.equal(a.recent().ref,undefined);
  assert.equal(a.call('status').waiting,0);
  store.postMessage(room.id,{fromMemberId:b.member.id,fromHandle:b.member.handle,fromTool:b.member.agentTool,
    kind:'blocker',body:'Already reported in my conversation'});
  store.postMessage(room.id,{fromMemberId:worker.id,fromHandle:worker.handle,fromTool:worker.agentTool,
    kind:'blocker',body:'Direct contact',toHandle:a.member.handle});
  assert(!a.recent().ref && !b.recent().ref);
  const job=assignTask(store,a.member,{to:worker.handle,task:'Check CI'});
  updateTask(store,worker,job.seq,{action:'block',summary:'Awaiting job'});
  updateTask(store,worker,job.seq,{action:'start'});
  assert.equal(a.recent().ref,undefined);
  updateTask(store,worker,job.seq,{action:'block',summary:'Waiting for the server'});
  const delayed=a.recent();
  assert.equal(delayed.report,'brief');
  assert(!b.recent().ref);
  a.step('begin',delayed);
  a.step('queued',delayed);
  updateTask(store,worker,job.seq,{action:'start'});
  assert.equal(a.read(delayed).state,'superseded');
  updateTask(store,worker,job.seq,{action:'finish',summary:'Checked',result:'participant-only detail'});
  const done=a.recent();
  assert(done.ref && done.task===job.seq);
  a.step('begin',done);
  const page=a.read(done);
  assert.equal(page.items.length,1);
  assert.equal(page.items[0].body,'Checked');
  assert.equal(a.step('reported',done).state,'reported');
  assert(!a.recent().ref && !b.recent().ref);
});

test('a verified quiet subscription survives a restart and cannot be downgraded by a legacy pull', t=>{
  const {a,b,post,restart}=fixture(t);
  const advance=clock(t);
  a.call('on');
  post('legacy routine');
  b.pull();
  a.recent();
  assert.equal(a.call('status').waiting,0);
  restart();
  advance(hour+1);
  post('legacy timer');
  assert(!b.pull().ref);
  post('Owner decision needed','question');
  const current=a.recent();
  assert.equal(current.report,'brief');
  a.step('begin',current);
  assert.equal(a.read(current).items[0].body,'Owner decision needed');
  a.step('reported',current);
  post('Owner decision needed','question');
  assert(!a.recent().ref);
});
