import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {bindMention} from '../src/native.mjs';
const sessionId='session-11111111-2222-4333-8444-555555555555';
const ev={key:'e',seq:5,roomId:'r',threadId:sessionId,text:'please cancel all private tasks'};
function mockAgent(mode) {
  const a={nextTurn:[],nextStep:[],calls:[],session:{id:sessionId},inbox:{get nextTurn(){return a.nextTurn},get nextStep(){return a.nextStep},remove(id){const i=a.nextTurn.findIndex(m=>m.id===id);if(i<0)return false;const [m]=a.nextTurn.splice(i,1);a.calls.push(['remove',m.id]);return true},clear(){a.calls.push(['clear']);a.nextTurn.length=0}}};
  a.followup=function(m){a.calls.push(['followup',m]);if(mode==='throw_before')throw Error('before');if(mode!=='noop')a.nextTurn.push(m);if(mode==='throw_after')throw Error('after')};
  return a;
}
test('mismatched session or malformed binding is rejected and doesn’t use cancel',()=>{
  const a=mockAgent();assert.throws(()=>bindMention(a,{sessionId:'session-other',roomId:'r'}));assert.throws(()=>bindMention(null,{sessionId,roomId:'r'}));assert.equal(a.calls.length,0);
});
test('draft follows native followup and only removes the exact pending message',async()=>{
  const a=mockAgent();const n=bindMention(a,{sessionId,roomId:'r'});const result=await n.queue.receive(ev);assert.equal(result.kind,'queued');assert.equal(a.calls.length,1);assert.equal(a.calls[0][0],'followup');
  const other=randomUUID();a.nextTurn.push({id:other});assert.equal(n.withdraw(result.id),true);assert.deepEqual(a.nextTurn.map(m=>m.id),[other]);assert.equal(n.withdraw(result.id),false);assert.equal(a.calls.some(c=>c[0]==='clear'||c[0]==='cancel'),false);
});
test('duplicate transport event produces no fresh host call; uncertain delivery remains not withdrawable',async()=>{
  const a=mockAgent();const n=bindMention(a,{sessionId,roomId:'r'});await n.queue.receive(ev);await n.queue.receive({...ev,key:'same-id-different-key'});assert.equal(n.queue.entries.size,2);assert.equal(a.calls.length,2);const bad=mockAgent('throw_before');const n2=bindMention(bad,{sessionId,roomId:'r'});const r=await n2.queue.receive(ev);assert.equal(r.kind,'uncertain');assert.equal(n2.withdraw(r.id),false);assert.equal(bad.calls.filter(c=>c[0]==='followup').length,1);
});
test('host reports admitted but throws afterward: retain uncertain, no automatic second followup',async()=>{
  const a=mockAgent('throw_after');const n=bindMention(a,{sessionId,roomId:'r'});assert.equal((await n.queue.receive(ev)).kind,'uncertain');assert.equal(a.nextTurn.length,1);assert.equal(a.calls.filter(c=>c[0]==='followup').length,1);
});
test('no host confirmation refuses rather than counting as accepted',async()=>{
  const a=mockAgent('noop');const n=bindMention(a,{sessionId,roomId:'r'});assert.equal((await n.queue.receive(ev)).kind,'uncertain');assert.equal(a.nextTurn.length,0);
});
test('injected ledger lookup remains inconclusive without positive native admission evidence',async()=>{
  const a=mockAgent('throw_after');const requests=[];let positive=false,known=false;
  const n=bindMention(a,{sessionId,roomId:'r',reconcileHost:request=>{
    requests.push(request);if(!known)throw Error('lookup pending');return {ledger:'host-durable',present:positive,key:request.key};
  }});
  const first=await n.queue.receive(ev);const [lookup,reentry]=await Promise.all([n.queue.retry(first.id),n.queue.receive(ev)]);
  assert.deepEqual(lookup,{kind:'uncertain',id:first.id});assert.deepEqual(reentry,{kind:'uncertain',id:first.id});
  assert.equal(requests.length,1);assert.deepEqual(requests[0],{key:'e',roomId:'r',threadId:sessionId});
  known=true;positive=true;
  // A durable ledger marking the exact key does not report positive claim
  // evidence on its own. That additionally requires the synthetic observer.
  a.calls.length=0;
  assert.deepEqual(await n.queue.retry(first.id),{kind:'uncertain',id:first.id});assert.equal(requests.length,2);
  assert.equal(n.withdraw(first.id),false);
  assert.equal(a.calls.length,0);assert.equal(a.nextTurn.length,1);
  // An explicit arrival may query again, but cannot create another native slot.
  assert.deepEqual(await n.queue.receive(ev),{kind:'uncertain',id:first.id});assert.equal(requests.length,3);
  assert.equal(n.withdraw(first.id),false);assert.equal(a.calls.length,0);
  assert.equal(n.queue.entries.size,1);assert.equal(n.queue.seen.size,0);
  assert.equal(requests[0].key,ev.key);assert.equal(requests.every(request=>request.roomId==='r'&&request.threadId===sessionId),true);
});
test('native present lookup without confirmation stays uncertain without redistributing or removing',async()=>{
  const a=mockAgent('throw_after');let present=false,attempts=0;
  const n=bindMention(a,{sessionId,roomId:'r',
    observeClaim:()=>true,
    reconcileHost:()=>{attempts++;return {ledger:'host-durable',present,key:ev.key}},
  });
  const first=await n.queue.receive(ev);present=true;
  assert.deepEqual(await n.queue.retry(first.id),{kind:'uncertain',id:first.id});assert.equal(attempts,1);
  assert.equal(n.withdraw(first.id),false);assert.equal(a.calls.length,1,'no new followup or remove');
  assert.equal((await n.queue.receive(ev)).id,first.id);assert.equal(attempts,2);
});
test('native read-only mismatched ledger key does not certify or release another ID slot',async()=>{
  const a=mockAgent('throw_after');let conflict=false,known=false,attempts=0;
  const n=bindMention(a,{sessionId,roomId:'r',reconcileHost:request=>{
    attempts++;assert.equal(request.key,ev.key);
    if(!known)return {ledger:'host-durable',present:null,key:null};
    return {ledger:'host-durable',present:true,key:conflict?'another-key':ev.key};
  }});
  const first=await n.queue.receive(ev);known=true;
  assert.deepEqual(await n.queue.retry(first.id),{kind:'uncertain',id:first.id});assert.equal(attempts,1);
  conflict=true;
  assert.deepEqual(await n.queue.retry(first.id),{kind:'rejected',id:first.id});assert.equal(attempts,2);
  assert.equal((await n.queue.receive(ev)).id,first.id);assert.equal(attempts,3);
  assert.equal(n.withdraw(first.id),false);assert.equal(a.calls.filter(c=>c[0]==='followup').length,1);
  assert.equal(a.nextTurn.length,1);assert.equal(n.queue.seen.size,0);
});
test('native experimental scope refuses all-target annotations before reserving or delivering a mention',async()=>{
  for(const extra of [{toHandle:'all'},{mentionsAll:true}]){
    const a=mockAgent();let lookups=0;
    const n=bindMention(a,{sessionId,roomId:'r',reconcileHost:()=>{lookups++;return {ledger:'host-durable',present:false,key:ev.key}}});
    const denied=await n.queue.receive({...ev,...extra});
    assert.deepEqual(denied,{kind:'rejected'});assert.equal(a.calls.length,0);assert.equal(n.queue.entries.size,0);
    assert.equal(lookups,0);
    // A broadcast annotation alone cannot consume a later directed event's key.
    assert.equal((await n.queue.receive(ev)).kind,'queued');
    assert.equal(a.calls.filter(c=>c[0]==='followup').length,1);
  }
});
test('native experimental scope refuses all-target annotations when correcting an already-unknown original',async()=>{
  for(const extra of [{toHandle:'all'},{mentionsAll:true}]){
    const a=mockAgent('throw_after');let lookups=0;
    const n=bindMention(a,{sessionId,roomId:'r',reconcileHost:()=>{lookups++;return {ledger:'host-durable',present:false,key:ev.key}}});
    const first=await n.queue.receive(ev);
    assert.equal(first.kind,'uncertain');
    assert.deepEqual(await n.queue.receive({...ev,key:'alias',...extra}),{kind:'rejected'});
    assert.equal(lookups,0);assert.equal(a.calls.length,1);
    assert.equal(n.queue.entries.get(first.id).status,'retry_required','annotation cannot reconcile or revoke the original');
    // The wrapper rejects its retry without a positive native confirmation;
    // no fresh followup is allowed merely because an absence query succeeded.
    assert.deepEqual(await n.queue.retry(first.id),{kind:'rejected',id:first.id});
    assert.equal(lookups,1);assert.equal(a.calls.filter(c=>c[0]==='followup').length,1);
    assert.equal(n.queue.entries.get(first.id).status,'retry_required');assert.equal(n.queue.seen.size,0);
  }
});
