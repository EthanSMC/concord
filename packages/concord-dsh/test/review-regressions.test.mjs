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
