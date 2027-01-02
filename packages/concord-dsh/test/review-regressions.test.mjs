import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {authorize} from '../src/authorization.mjs';
import {Lease} from '../src/lease.mjs';
import {MentionQueue} from '../src/mention.mjs';
const id='session-11111111-2222-4333-8444-555555555555';
const saved={base:'https://example.invalid',roomId:'room_a',threadId:id,adapter:'dsh',enabled:true,memberId:'mem_111111'};
const intent={valid:true,enabled:true,autoUpdate:false,recordId:'record-1',base:saved.base,roomId:saved.roomId,threadId:id,memberId:saved.memberId,holder:'agent/dsh'};
const lease={state:'held',holder:'agent/dsh',identity:'mem_111111'};
const live={adapter:'dsh',sessionId:id,memberId:'mem_111111'};
const input={saved,intent,lease,live,room:'room_a',base:saved.base};
const allowed=args=>authorize(args).state==='allowed';
test('same verified member, live session and lease holder are all required; conflicts stay denied',()=>{
  assert.equal(allowed(input),true,'positive control for same exact identities');
  for(const [label,override] of [
    ['foreign member',{intent:{...intent,memberId:'mem_222222'},live:{...live,memberId:'mem_222222'}}],
    ['foreign lease identity',{lease:{...lease,identity:'mem_222222'}}],
    ['foreign lease owner',{lease:{...lease,holder:'agent/codex'}}],
    ['foreign live session',{live:{...live,sessionId:'session-99999999-2222-4333-8444-555555555555'}}],
    ['missing lease holder',{lease:{state:'held'}}],
    ['missing lease identity',{lease:{state:'held',holder:'agent/dsh'}}],
    ['missing live member',{live:{adapter:'dsh',sessionId:id}}],
    ['conflicting session record',{saved:{...saved,sessionId:'session-99999999-2222-4333-8444-555555555555'}}],
  ])assert.equal(allowed({...input,...override}),false,label);
});
test('explicit pause, opt-out of update and conflicts take precedence over enabled',()=>{
  assert.notEqual(authorize({...input,intent:{...intent,enabled:false}}).state,'allowed');
  assert.notEqual(authorize({...input,intent:{...intent,enabled:false},saved:{...saved,autoUpdate:true}}).state,'allowed');
  assert.notEqual(authorize({...input,intent:{...intent,enabled:false,autoUpdate:true},saved:{...saved,autoUpdate:true}}).state,'allowed');
  for(const [local,remote] of [['true',false],['false',true],['undefined',false],['false',undefined]]){
    const localState=local==='undefined'?{...saved}:{...saved,autoUpdate:JSON.parse(local)};
    const remoteState=remote===undefined?{...intent}:{...intent,autoUpdate:remote};
    const result=authorize({...input,saved:localState,intent:remoteState});
    assert.equal(result.state,'allowed',`listener remains enabled for ${local}/${remote}`);
    assert.equal(result.autoUpdate,false,`${local}/${remote} must not opt in`);
    assert.equal(result.tasks,false);
  }
});
test('reacquire/release three consecutive times in one directory without namespace links',()=>{
  const dir=mkdtempSync(join(tmpdir(),'concord-lease-cycle-'));
  const file=join(dir,'listener.lock');
  const links=()=>readdirSync(dir).filter(f=>f.startsWith('.fixprobe-'));
  try{for(let i=0;i<3;i++){const one=new Lease(file);
    try{assert.equal(one.acquire(),true,'acquire '+i);assert.equal(new Lease(file).acquire(),false,'competitor '+i);assert.equal(one.release(),true,'release '+i);assert.equal(one.release(),false,'second release '+i);assert.deepEqual(readdirSync(dir),[],'directory and owned temp link after '+i)}
    finally{one.release();}
  }}finally{rmSync(dir,{recursive:true,force:true})}
});
test('wrong room does not consume an event key, with scope explicitly limited to one key and one memory instance',async()=>{
  const event={eventId:'scope:durable-id',key:'room-event:durable-id',seq:3,roomId:'room_a',threadId:'session-11111111-2222-4333-8444-555555555555',text:'hello'};
  const calls=[];const q=new MentionQueue({scopeOf:e=>e.roomId==='room_a'&&e.threadId===event.threadId&&e.text.length>=0,deliver:async e=>{calls.push(e);return e.roomId==='room_a'?{admitted:true}:{admitted:false}}});
  const first=await q.receive({...event,roomId:'room_b'});assert.equal(first.kind,'rejected');assert.equal(q.seen.has(event.eventId),false);assert.equal(calls.length,0);assert.equal(q.entries.size,0);
  const firstGood=await q.receive(event);assert.equal(firstGood.kind,'queued');assert.equal(calls.length,1);
  const repeat=await q.receive({...event,key:'alias'});assert.equal(repeat.kind,'duplicate');assert.equal(repeat.id,firstGood.id);assert.equal(calls.length,1);
  // Without a different trusted canonical identity, a transport alias must not deliver twice.
  assert.equal((await q.receive({...event,eventId:'different-unverified-transport-id'})).kind,'queued');assert.equal(calls.length,2);
});
test('concurrent consumers of one normalized key share the in-flight admission',async()=>{
  let release;const gate=new Promise(r=>{release=r});
  const event={eventId:'authenticated:same',key:'transport:one',seq:3,roomId:'room_a',threadId:'session-11111111-2222-4333-8444-555555555555',text:'hello'};
  const calls=[];const q=new MentionQueue({scopeOf:e=>e.roomId==='room_a'||(e.roomId==='wrong'&&e.text==='hello'),deliver:async e=>{calls.push(e);await gate;return {admitted:true}}});
  const one=q.receive(event);const two=q.receive(event);
  await new Promise(setImmediate);assert.equal(calls.length,1,'one host call');
  release();const results=await Promise.all([one,two]);
  assert.equal(calls.length,1);assert.equal(results[0].kind,'queued');assert.equal(results[1].kind,'queued');assert.equal(results[0].id,results[1].id);
  assert.equal(q.entries.size,1);assert.equal(q.entries.get(results[0].id).status,'accepted');
  assert.equal((await q.receive({...event,key:'alias'})).kind,'duplicate');assert.equal(calls.length,1);
});
test('unknown concurrent outcome is one shared admission, not a retry; an explicit verified lookup may retry',async()=>{
  let release;const gate=new Promise(r=>{release=r});
  let calls=0;let outcome=true;const event={eventId:'authenticated:unknown',key:'transport:one',seq:3,roomId:'room_a',threadId:'session-11111111-2222-4333-8444-555555555555',text:'hello'};
  const q=new MentionQueue({scopeOf:e=>e.roomId==='room_a'&&typeof e.text==='string',deliver:async()=>{calls++;if(calls===1)await gate;if(outcome)throw Error('ambiguous host outcome');return {admitted:true}},reconcileHost:async()=>{if(outcome)throw Error('ambiguous test lookup');if(calls!==1)throw Error('host must still hold one delivery');return {present:false,key:event.eventId}}});
  const one=q.receive(event);const two=q.receive(event);await new Promise(setImmediate);assert.equal(calls,1);release();
  const initial=await Promise.all([one,two]);assert.equal(initial[0].kind,'uncertain');assert.equal(initial[1].kind,'uncertain');assert.equal(initial[1].id,initial[0].id);assert.equal(calls,1);
  assert.equal(q.entries.size,1);assert.equal(q.withdraw(initial[0].id),false);
  outcome=false;const retry=await q.retry(initial[0].id);assert.equal(calls,2,'only a positive absence lookup enables retry');assert.equal(retry.kind,'queued');assert.equal(retry.id,initial[0].id);
  assert.equal((await q.receive({...event,key:'alias'})).kind,'duplicate');assert.equal(calls,2);
});
test('withdrawal during a host response cannot return queued; temporary rejection retains correct key',async()=>{
  let release;const gate=new Promise(r=>{release=r});const event={eventId:'authenticated:withdraw',key:'transport:one',seq:3,roomId:'room_a',threadId:'session-11111111-2222-4333-8444-555555555555',text:'hello'};
  let calls=0;const q=new MentionQueue({scopeOf:e=>e.roomId==='room_a'&&typeof e.text==='string',deliver:async()=>{calls++;if(calls===1){await gate;return {admitted:false}}return {admitted:true}}});
  const old=q.receive(event);await new Promise(setImmediate);assert.equal(calls,1);assert.equal(q.withdraw([...q.entries.values()][0].id),true);release();assert.equal((await old).kind,'uncertain');assert.equal(q.seen.has(event.eventId),false);
  const next=await q.receive({...event,key:'transport:two'});assert.equal(next.kind,'queued');assert.equal(calls,2);
});
// Same canonical ID, same memory instance only. A fresh instance or an unauthenticated
// new ID has no shared reservation and is outside this guarantee.
const event={eventId:'authenticated:alias-race',key:'transport:one',seq:3,roomId:'room_a',threadId:'session-11111111-2222-4333-8444-555555555555',text:'hello'};
test('ambiguous receipt cannot hand an untrusted alias a fresh delivery slot',async()=>{
  let calls=0;let query=0;const receiveArgs=[];
  const q=new MentionQueue({scopeOf:e=>e.roomId==='room_a'&&e.threadId===id,deliver:async e=>{receiveArgs.push(e);calls++;throw Error('receipt lost')},reconcileHost:async()=>{query++;throw Error('lookup unavailable')}});
  const first=await q.receive(event);assert.deepEqual(first,{kind:'uncertain',id:first.id});assert.ok(Object.isFrozen(first));assert.equal(calls,1);
  const same=await q.receive(event);assert.notEqual(same,first);assert.deepEqual(same,first);assert.equal(calls,1);assert.ok(query<=1,'same-ID lookup can query on reentry, but never deliver again');
  const alias=await q.receive({...event,key:'transport:alias'});assert.notEqual(alias,first);assert.equal(alias.kind,'uncertain');assert.equal(alias.id,first.id,'no new host or receipt');assert.equal(calls,1);assert.equal(query,2,'both the original-ID replay and its new alias checked the ledger');
  assert.equal((await q.retry(first.id)).kind,'uncertain');assert.equal(calls,1);assert.equal(query,3);
  assert.deepEqual(first,{kind:'uncertain',id:first.id});assert.equal(q.entries.size,1);assert.equal(q.log.filter(e=>e.type==='receive').length,1);assert.deepEqual(receiveArgs.map(e=>e.id),[first.id]);
  assert.equal(q.withdraw(first.id),false);
});
test('reconciling or refusing another key never certifies this ID as delivered or rejected',async()=>{
  let calls=0,queries=0;let q;
  q=new MentionQueue({scopeOf:e=>e.roomId==='room_a'&&e.threadId===id,deliver:async()=>{calls++;throw Error('unknown')},reconcileHost:async()=>{queries++;throw Error('lookup failure')}});q.retry=q.retry.bind(q);
  const receipt=await q.receive(event);const attempts=await Promise.all([q.retry(receipt.id),q.receive({...event,key:'alias'}),q.receive({...event,key:'third-alias'})]);
  assert.deepEqual(attempts.map(r=>r.id),[receipt.id,receipt.id,receipt.id]);assert.deepEqual(attempts.map(r=>r.kind),['uncertain','uncertain','uncertain']);assert.equal(calls,1);assert.equal(queries,1);assert.equal(q.seen.size,0);
  const refusal=await q.retry(receipt.id);assert.equal(refusal.kind,'uncertain');assert.equal(calls,1);assert.equal(q.seen.size,0);assert.equal(q.log.some(e=>e.type==='accepted'||e.type==='reconciled'),false);
  // A refused query is not a terminal verdict on the original delivery.
  const later=await q.receive({...event,key:'another-alias'});assert.equal(later.id,receipt.id);assert.equal(later.kind,'uncertain');assert.equal(calls,1);assert.equal(q.seen.size,0);assert.equal(q.log.some(e=>e.type==='accepted'||e.type==='reconciled'),false);
  assert.equal(q.withdraw(receipt.id),false);
});
