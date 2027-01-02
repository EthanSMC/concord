// Manual, nonfunctional two-memory-double probe. Not an installed runtime,
// native host, real ledger, persistence, or a shipped bridge/host factory.
// All identifiers and inbox behavior are local fixtures. This manual probe
// establishes no positive reconciliation, native admission or protocol verdict.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {bindMention} from "../src/native.mjs";
const sessionId="session-11111111-2222-4333-8444-555555555555";
const roomId="r275-synthetic-room";
const eventId="r275-synthetic-original";
const originalEvent={key:eventId,seq:1,roomId,threadId:sessionId,text:"Synthetic mention; never sent."};
const tick=()=>new Promise(setImmediate);
const observed={probe:"two memory doubles; injected bindMention, no native host",native:false,persisted:false};
// Test-only injected host ledger and deterministic inbox-shaped collector.
// Every admitted event writes a private memory record and adds a message. No
// network/process/Agent loop/model/tool/reply is involved. Loss throws after
// followup writes its own record, to put the caller on its uncertainty path.
function fixture({dropReply=false}={}){
  const records=new Map();
  const log={followupCalls:0,admittedId:null,claimedId:null,observerReturnsTrue:0,pending:[]};
  let gateResolve;const gate=new Promise(r=>{gateResolve=r});
  const agent={session:{id:sessionId},inbox:{get nextTurn(){return log.pending},get nextStep(){return []},remove(msgId){const i=log.pending.findIndex(m=>m.id===msgId);if(i<0)return false;log.pending.splice(i,1);return true}},
    followup(message){log.followupCalls++;log.admittedId=message.id;records.set(eventId,{state:"queued",inputId:message.id});log.pending.push(message);if(dropReply)throw Error("simulated lost reply after admitted record")}};
  let queueBinding;
  const instance=bindMention(agent,{sessionId,roomId,memberId:"mem_synthetic",
    // Test-only positive observer. It never observes a model or real queue.
    // It verifies that THIS fixture moved its single original inbox message
    observeClaim:message=>{const r=records.get(eventId);const result=r?.state==="claimed"&&log.pending.length===0&&r.inputId===message.id&&log.claimedId===message.id;if(result)log.observerReturnsTrue++;return result},
    reconcileHost:async request=>{
      if(queueBinding.wait)await gate;
      const record=records.get(eventId);
      if(!record)return {ledger:"host-durable",present:false,key:eventId}; // explicit synthetic absent reply
      // A deliberately simple double only recognizes its original key.
      return record.inputId?{ledger:"host-durable",present:true,key:request.key}:{ledger:"host-durable",present:null,key:null};
    }});
  queueBinding={instance,agent,records,log,gateResolve,wait:false};
  return {binding:queueBinding,
    /* Explicit external test consumer: take exactly the original native-shaped pending message. */
    claim(){const m=log.pending.shift();if(!m||m.id!==log.admittedId||records.get(eventId)?.state!=="queued")return false;log.claimedId=m.id;records.set(eventId,{...records.get(eventId),state:"claimed"});return true},
    withdrawn(){return agent.inbox.remove(log.admittedId)},
    dropRecord(){records.delete(eventId)}};
}
// First case: an admitted record is present, while its only test inbox item
// is still pending. Missing confirmation deliberately keeps the receipt unknown.
const a=fixture({dropReply:true});
const receipt=await a.binding.instance.queue.receive(originalEvent);
assert.deepEqual(receipt,{kind:"uncertain",id:receipt.id});
assert.equal(a.binding.log.followupCalls,1);assert.equal(a.binding.records.get(eventId)?.state,"queued");
assert.equal(a.binding.log.pending.length,1);
assert.equal(a.binding.instance.withdraw(receipt.id),false);
const listedPending=await a.binding.instance.queue.retry(receipt.id);
assert.deepEqual(listedPending,{kind:"uncertain",id:receipt.id});
assert.equal(a.binding.log.pending.length,1,"present record is not a claim confirmation");
assert.equal(a.binding.log.followupCalls,1);
const replay=await a.binding.instance.queue.receive(originalEvent);
assert.deepEqual(replay,{kind:"uncertain",id:receipt.id});
assert.equal(a.binding.log.followupCalls,1,"same original key does not re-admit");
observed.presentButPending={receipt,presentLookup:listedPending,replay,status:a.binding.instance.queue.entries.get(receipt.id).status,admitCalls:a.binding.log.followupCalls,pending:1,withdraw:false};
// The injected observer now sees an explicitly moved original input; the host
// lookup still has its original event ID (and is only a memory double).
assert.equal(a.claim(),true);
assert.equal(a.binding.instance.queue.entries.get(receipt.id).status,"retry_required");
const positive=await a.binding.instance.queue.retry(receipt.id);
assert.deepEqual(positive,{kind:"uncertain",id:receipt.id},"this synthetic shape did not confirm the receipt");
assert.equal(a.binding.log.followupCalls,1);
observed.claimedShapeDidNotConfirm={queryResult:positive,status:a.binding.instance.queue.entries.get(receipt.id).status,admitCalls:a.binding.log.followupCalls,pending:0,observerReturnedTrue:a.binding.log.observerReturnsTrue};
const replayAfterClaim=await a.binding.instance.queue.receive(originalEvent);
assert.deepEqual(replayAfterClaim,{kind:"uncertain",id:receipt.id});
observed.repeatAfterClaim={receipt:replayAfterClaim,admitCalls:a.binding.log.followupCalls};
const b=fixture({dropReply:false});
const accepted=await b.binding.instance.queue.receive(originalEvent);
assert.equal(accepted.kind,"queued");
assert.equal(b.binding.instance.withdraw(accepted.id),true);
assert.equal(b.binding.log.pending.length,0);
assert.equal(b.binding.instance.withdraw(accepted.id),false);
observed.withdrawControl={receipt:accepted,remainsPending:b.binding.log.pending.length,removedByWithdraw:true,admitCalls:b.binding.log.followupCalls};
const c=fixture({dropReply:true});const ambiguous=await c.binding.instance.queue.receive(originalEvent);
assert.equal(ambiguous.kind,"uncertain");c.dropRecord();
const absent=await c.binding.instance.queue.retry(ambiguous.id);
assert.deepEqual(absent,{kind:"rejected",id:ambiguous.id});
observed.removedRecordInFixtureDoesNotRetry={receipt:ambiguous,lookup:absent,admitCalls:c.binding.log.followupCalls,status:c.binding.instance.queue.entries.get(ambiguous.id).status};
// Last case: a remembered accepted entry was already pending, then an explicitly
// requested retry runs. Its injectable double yields absent; a synchronous
// synthetic write happens during that held query. No actual native miss is
// modeled, and no second admission call is made.
const d=fixture({dropReply:false});const acceptedForRace=await d.binding.instance.queue.receive(originalEvent);
assert.equal(d.binding.instance.withdraw(acceptedForRace.id),true,"ordinary accepted pending removal still uses the exact inbox ID");
assert.equal(d.binding.log.pending.length,0);d.dropRecord();d.binding.wait=true;
const missingThenWrite=d.binding.instance.queue.retry(acceptedForRace.id);
await tick();
// NOT a second admission through bindMention: only hosts can supply a real write;
// this explicitly writes a synthetic queued input into the same fixture memory.
const interposed=Object.freeze({id:randomUUID()});d.binding.records.set(eventId,{state:"queued",inputId:interposed.id});d.binding.log.pending.push(interposed);
d.binding.gateResolve();const result=await missingThenWrite;
assert.equal(result.kind,"uncertain","alias must not create a second host admission");
assert.equal(d.binding.log.followupCalls,1);
assert.equal(d.binding.log.pending[0],interposed);
observed.acceptedWithFixtureWriteAtReply={initialReceipt:acceptedForRace,lookup:result,status:d.binding.instance.queue.entries.get(acceptedForRace.id).status,admitCalls:d.binding.log.followupCalls,pendingIsFixtureWrite:d.binding.log.pending[0]===interposed};
process.stdout.write(JSON.stringify(observed,null,2)+"\n");
