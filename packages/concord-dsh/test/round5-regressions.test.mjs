import test from 'node:test';
import assert from 'node:assert/strict';
import {MentionQueue} from '../src/mention.mjs';
const id='session-11111111-2222-4333-8444-555555555555';
const delay=()=>new Promise(resolve=>setImmediate(resolve));
const allowed=e=>typeof e.text==='string'&&e.roomId==='room_a'&&e.threadId===id;
const ev={eventId:'authenticated:event_1',key:'rpc:event_1',seq:7,text:'hello',roomId:'room_a',threadId:id};
test('775① original ledger presence reconciled only by key; presence of another key never confirms retry',async()=>{
  let calls=0,queries=0;
  const q=new MentionQueue({scopeOf:allowed,deliver:async()=>{calls++;throw Error('host received but receipt lost')},reconcileHost:async key=>{queries++;assert.equal(key.key,ev.eventId);return {present:true,key:'authenticated:other'}}});
  const first=await q.receive(ev);assert.equal(first.kind,'uncertain');assert.equal(calls,1);
  const checked=await q.retry(first.id);assert.equal(checked.kind,'rejected');assert.equal(checked.id,first.id);assert.equal(calls,1);assert.equal(queries,1);assert.equal(q.seen.has(ev.eventId),false);
  const q2=new MentionQueue({scopeOf:allowed,deliver:async()=>{calls++;throw Error('host received but receipt lost')},reconcileHost:async key=>{queries++;return {present:true,key:'authenticated:other'}}});
  const original=await q2.receive(ev);assert.equal(original.kind,'uncertain');assert.equal((await q2.retry(original.id)).kind,'rejected');assert.equal((await q2.retry(original.id)).kind,'rejected');assert.equal(calls,2);
  const newAttempt=await q2.receive({...ev,key:'different-transport-alias'});assert.notEqual(newAttempt.id,original.id);assert.equal(newAttempt.kind,'uncertain');assert.equal(calls,3);
  const checked2=await q.retry(first.id);assert.equal(checked2.kind,'rejected');
  assert.equal(q.log.filter(x=>x.type==='reconciled').length,0);
  const later=await q.receive({...ev,key:'different-transport-alias'});
  assert.equal(later.kind,'uncertain');assert.notEqual(later.id,first.id,'refused ledger lookup is not a positive absence; arrival retains unknown original');assert.equal(q.seen.has(ev.eventId),false);
  assert.equal(calls,4,'only the original attempt and the new entry attempt were delivered; reconciliation did not redeliver');
});
test('775① explicit present marker with the original key reconciles the uncertain receipt without redelivery',async()=>{
  let calls=0,queries=0;const q=new MentionQueue({scopeOf:allowed,deliver:async()=>{calls++;throw Error('host received but receipt lost')},reconcileHost:async key=>{queries++;assert.equal(key.key,ev.eventId);return {present:true,key:key.key}}});
  const first=await q.receive(ev);assert.equal(first.kind,'uncertain');
  const checked=await q.retry(first.id);assert.equal(checked.kind,'queued');assert.equal(checked.id,first.id);assert.equal(calls,1);assert.equal(queries,1);assert.equal(q.seen.get(ev.eventId),first.id);
  const replay=await q.retry(first.id);assert.equal(replay.kind,'duplicate');assert.equal(replay.id,first.id);
  assert.equal((await q.receive({...ev,key:'different-transport-alias'})).kind,'duplicate');assert.equal(calls,1);
});
test('775① query says event not present, allowing one explicit retry; query failure does not retry',async()=>{
  let calls=0,queries=0,seen=false,knownAbsent=false;
  const q=new MentionQueue({scopeOf:allowed,deliver:async()=>{calls++;if(!knownAbsent)throw Error('ambiguous');seen=true;return {admitted:true}},reconcileHost:async key=>{queries++;if(queries===1)throw Error('query unavailable');return {present:knownAbsent?false:seen,key:key.key}}});
  const first=await q.receive(ev);assert.equal(first.kind,'uncertain');
  assert.equal((await q.retry(first.id)).kind,'uncertain');assert.equal(calls,1);
  knownAbsent=true;const retry=await q.retry(first.id);assert.equal(retry.kind,'queued');assert.equal(calls,2);assert.equal(retry.id,first.id);
  assert.equal((await q.receive({...ev,key:'alias'})).kind,'duplicate');assert.equal(calls,2);
});
test('775② synchronous host reentry during delivery is reserved once before host call',async()=>{
  let calls=0;let q;const refs=[];
  q=new MentionQueue({scopeOf:allowed,deliver:()=>{calls++;if(refs.length===0){refs.push(q.receive(ev));refs.push(q.receive({...ev,key:'another-alias'}))}return {admitted:true}}});
  const top=q.receive(ev);await delay();const nestedResults=await Promise.all([...refs,...[top]]);
  assert.equal(calls,1);assert.equal(q.entries.size,1);assert.equal(new Set(nestedResults.map(r=>r.id)).size,1);
  assert.ok(nestedResults.every(r=>r.kind==='queued'));
  assert.equal((await q.receive(ev)).kind,'duplicate');assert.equal(calls,1);
});
test('775③ same key for wrong and right target authorizes the scope before merging',async()=>{
  const calls=[];let release;const gate=new Promise(resolve=>{release=resolve});
  const q=new MentionQueue({scopeOf:allowed,deliver:async e=>{calls.push(e);await gate;return e.roomId==='room_a'&&e.threadId===id?{admitted:true}:{admitted:false}}});
  const wrong=q.receive({...ev,key:'alias-wrong',eventId:'authenticated:event_1',roomId:'room_b'});assert.equal((await wrong).kind,'rejected');assert.equal(calls.length,0);assert.equal(q.entries.size,0);
  const correct=q.receive(ev);assert.equal(calls.length,1);release();assert.equal((await correct).kind,'queued');assert.equal(q.entries.size,1);
});
