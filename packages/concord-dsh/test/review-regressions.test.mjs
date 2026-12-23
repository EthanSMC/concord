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
  const event={key:'room-event:durable-id',seq:3,roomId:'room_a',threadId:'session-11111111-2222-4333-8444-555555555555',text:'hello'};
  const calls=[];const q=new MentionQueue({deliver:async e=>{calls.push(e);return e.roomId==='room_a'?{admitted:true}:{admitted:false}}});
  const first=await q.receive({...event,roomId:'room_b'});assert.equal(first.kind,'rejected');assert.equal(q.seen.has(event.key),false);assert.equal(calls.length,1);assert.equal(q.entries.get(first.id).status,'rejected');
  const firstGood=await q.receive(event);assert.equal(firstGood.kind,'queued');assert.equal(calls.length,2);
  const repeat=await q.receive(event);assert.equal(repeat.kind,'duplicate');assert.equal(repeat.id,firstGood.id);assert.equal(calls.length,2);
  const otherKey=await q.receive({...event,key:'other-transport-key'});assert.equal(otherKey.kind,'queued');assert.equal(calls.length,3);
});
test('concurrent consumers of one normalized key share the in-flight admission',async()=>{
  let release;const gate=new Promise(r=>{release=r});
  const event={key:'same-authenticated-identity',seq:3,roomId:'room_a',threadId:'session-11111111-2222-4333-8444-555555555555',text:'hello'};
  const calls=[];const q=new MentionQueue({deliver:async e=>{calls.push(e);await gate;return {admitted:true}}});
  const one=q.receive(event);const two=q.receive({...event});
  assert.equal(calls.length,1,'no second host call before the in-flight admission settles');
  release();const results=await Promise.all([one,two]);
  assert.equal(calls.length,1);assert.equal(results[0].kind,'queued');assert.equal(results[1].kind,'queued');assert.ok(results[0].id===results[1].id);assert.equal(results[0].id,results[1].id);
  assert.equal(q.entries.size,1);assert.equal(q.entries.get(results[0].id).status,'accepted');
  assert.equal((await q.receive(event)).kind,'duplicate');assert.equal(calls.length,1);
});
test('unknown concurrent outcome is one shared admission, not a retry; an explicit later receive may retry',async()=>{
  let release;const gate=new Promise(r=>{release=r});
  let calls=0;let outcome=true;const event={key:'same-authenticated-identity',seq:3,roomId:'room_a',threadId:'session-11111111-2222-4333-8444-555555555555',text:'hello'};
  const q=new MentionQueue({deliver:async()=>{calls++;if(calls===1)await gate;if(outcome)throw Error('ambiguous host outcome');return {admitted:true}}});
  const one=q.receive(event);const two=q.receive(event);assert.equal(calls,1);release();
  const initial=await Promise.all([one,two]);assert.equal(initial[0].kind,'uncertain');assert.equal(initial[1].kind,'uncertain');assert.equal(initial[1].id,initial[0].id);assert.equal(calls,1);
  assert.equal(q.entries.size,1);assert.equal(q.withdraw(initial[0].id),false);assert.equal(q.log.filter(e=>e.type==='receive').length,1);
  outcome=false;
  const retry=await q.receive(event);assert.equal(calls,2,'a new explicit receive is retry-required, not automatic duplicate suppression');assert.equal(retry.kind,'queued');
  assert.equal((await q.receive(event)).kind,'duplicate');assert.equal(calls,2);
});
test('withdrawn before host response cannot return queued; temporary rejection retains correct key',async()=>{
  let release;const gate=new Promise(r=>{release=r});const event={key:'same-authenticated-identity',seq:3,roomId:'room_a',threadId:'session-11111111-2222-4333-8444-555555555555',text:'hello'};
  let calls=0;const q=new MentionQueue({deliver:async()=>{calls++;if(calls===1){await gate;return {admitted:false}}return {admitted:true}}});
  const old=q.receive({...event,roomId:'wrong'});await Promise.resolve();assert.equal(q.withdraw(q.entries.values().next().value.id),true);release();assert.equal((await old).kind,'rejected');assert.equal(q.seen.has(event.key),false);
  const next=await q.receive(event);assert.equal(next.kind,'queued');assert.equal(calls,2);
});
test('saved paused listener conflicts block all enabled and update combinations',()=>{
  for(const local of [true,false,undefined])for(const remote of [true,false])for(const enabled of [true,false]){
    const localState={...saved,listener:{state:'paused'},enabled,...local===undefined?{}:{autoUpdate:local}};
    const result=authorize({...input,saved:localState,intent:{...intent,enabled,autoUpdate:remote}});
    assert.equal(result.state,'paused',`${enabled}/${local}/${remote}`);assert.equal(result.autoUpdate,undefined);
  }
});
