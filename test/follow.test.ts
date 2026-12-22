import { randomBytes, createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ChannelStore } from '../src/store.js';
import { assignTask, updateTask } from '../src/assignments.js';
import { controller } from './task-policy-fixture.js';
import { createChannelServer } from '../src/server.js';

function fixture(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'concord-observe-'));
  const file = join(path, 'private.db');
  const service = 'https://example.org';
  let store = new ChannelStore(file, undefined, true);
  t.after(() => { store.close(); rmSync(path, { recursive:true, force:true }); });
  const restart = () => {
    store.close();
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
    const signed = (action:string, revision=0, ref='', name=service, before?:number) => proof('room-follow',{
      ...subject,service:name,issuedAt:Date.now(),action,revision,ref,...(before && {before})});
    const call = (action:string, revision=0, ref=''):any => store.follow.handle(member,service,signed(action,revision,ref));
    return { member, signed, call, pull:()=>call('pull'), step:(action:string, c:any)=>call(action,c.revision,c.ref) };
  };
  const a=joinAgent('one'),b=joinAgent('two');
  const post=(body:string)=>store.postMessage(room.id,{fromHandle:'other',fromTool:'human',body});
  return {store,person,room,a,b,post,restart,service,joinAgent,account};
}

test('one private reporter covers an ordered burst without marking a mention or posting to the room', async t=>{
  const {store,a,b,room,post,person}=fixture(t);
  post('not subscribed yet');
  assert.equal(a.pull().enabled,false);
  const cursor=store.getLatestEventSeq(room.id);
  assert.equal(a.call('on').cursor,cursor);
  assert.equal(a.call('on',1).revision,1);
  a.pull();b.pull();
  const waiting=store.waitForEvents(a.member,{mentionsOnly:true,sinceSeq:cursor,wakeFollow:true,timeoutSeconds:2});
  post('ordinary');
  const wake=await waiting;
  assert.equal(wake.timedOut,false);
  assert.deepEqual(wake.events,[]);
  post('later');
  const last=store.getLatestEventSeq(room.id);
  assert.equal(b.pull().pending,true);
  const c=a.pull();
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
  assert.equal(JSON.stringify(store.network.snapshot(person)).includes(c.ref),false);
});

test('a task participant wins over the opener, public progress is retained without the private result',t=>{
  const {store,a,b,room,post}=fixture(t);
  const peer=store.createMember(room.id,{agentTool:'codex',owner:'requester'});
  controller(store,b.member).except();
  assert.equal(b.pull().enabled,false);
  a.call('on');a.pull();
  const task=assignTask(store,peer,{task:'review release',to:b.member.handle});
  updateTask(store,b.member,task.seq,{action:'accept'});
  updateTask(store,b.member,task.seq,{action:'finish',result:'private run output',summary:'verified'});
  post('ordinary activity');
  assert.equal(a.pull().pending,true);
  const c=b.pull();
  assert.equal(c.more,true);
  b.step('begin',c);
  const read=b.step('read',c);
  assert(read.items.length>=3);
  assert(read.items.every((item:any)=>item.task===task.seq));
  assert(!JSON.stringify(read).includes('private run output'));
  const d=a.pull();
  a.step('begin',d);
  assert.deepEqual(a.step('read',d).items.map((m:any)=>m.body),['ordinary activity']);
});

test('preflight reservations can move on pause, but a possibly submitted batch survives restart and never moves',t=>{
  const {a,b,post,restart}=fixture(t);
  a.call('on');a.pull();b.pull();post('one');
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
  post('two');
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
  a.pull();post('check status');
  const c=a.pull();
  a.step('begin',c);a.step('steered',c);
  assert.throws(()=>outsider.step('read',c));
  assert.equal(b.call('off',1).enabled,false);
  assert.throws(()=>a.step('read',c));
  assert.throws(()=>store.follow.handle(a.member,service,on));
  post('skip');
  assert(b.call('on',2).enabled);
  assert(!a.pull().ref && !b.pull().ref);
  post('new');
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
  a.call('on');a.pull();b.pull();post('resume');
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
  a.call('on');a.pull();b.pull();post('one');
  const first=a.pull();
  a.step('begin',first);
  assert.equal(a.call('status').checking[0].ref,first.ref);
  assert.equal(b.call('status').checking.length,0);
  post('two');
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
  post('first');const c=client.pull();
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
  post('since new consent');
  const next=client.pull();
  client.step('begin',next);
  assert.deepEqual(client.step('read',next).items.map((i:any)=>i.body),['since new consent']);
});

test('an older uncertain delivery stays addressable beyond a page of receipts without retrying',t=>{
  const {store,a,post,service}=fixture(t);
  a.call('on');a.pull();
  const refs=[];
  for(let n=0;n<15;n++){
    post('burst '+n);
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
