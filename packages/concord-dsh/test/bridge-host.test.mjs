import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {hostContract,connectContractHost} from '../src/bridge-host.mjs';
const signal = new AbortController().signal;
const answer = (id,state) => ({eventId:id,state});
test('contract refuses missing, aborted or failed pre-admission checks without invoking the host seam', async()=>{
  let calls=0;const h=hostContract({admit:id=>{calls++;return answer(id,'accepted');}});
  const noSeam=hostContract();
  assert.equal((await noSeam.admit({eventId:'no-seam'},{canAdmit:async()=>true,signal})).state,'unknown');
  assert.equal((await noSeam.lookup('no-seam')).state,'unknown');
  assert.equal((await noSeam.withdraw('no-seam')).state,'unknown');
  assert.equal((await noSeam.admit({eventId:'no-consent'},{canAdmit:async()=>true})).state,'rejected');
  for(const canAdmit of [undefined,async()=>false,async()=>{throw Error('unavailable')}]){
    assert.equal((await h.admit({eventId:'e'},{canAdmit,signal})).state,'rejected');
  }
  const ctl=new AbortController();ctl.abort();assert.equal((await h.admit({eventId:'e'},{canAdmit:async()=>true,signal:ctl.signal})).state,'rejected');
  assert.equal(calls,0);
});
test('same-id concurrent checks share one pre-admission await; no admission is retried after an error', async()=>{
  let allow, attempts=0, seams=0;
  const h=hostContract({admit:id=>{seams++;return answer(id,'unknown');}});
  const canAdmit=()=>{attempts++;return new Promise(r=>{allow=r;});};
  const p=h.admit({eventId:'same-original'},{canAdmit,signal});
  assert.equal(h.admit({eventId:'same-original'},{canAdmit,signal}),p);
  allow(true);assert.equal((await p).state,'unknown');
  assert.equal((await h.admit({eventId:'same-original'},{canAdmit:async()=>true,signal})).state,'unknown');
  assert.equal(attempts,1);assert.equal(seams,1);
  // Reusing a settled canAdmit callback can leave Node 22's promise chain pending.
  let nextAllow; const nextCheck=()=>new Promise(r=>{nextAllow=r;});
  const other=h.admit({eventId:'other-original'},{canAdmit:nextCheck,signal}); nextAllow(true);
  assert.equal((await other).state,'unknown');assert.equal(seams,2);
  h.dispose();assert.equal((await h.admit({eventId:'after-stop'},{canAdmit,signal})).state,'rejected');assert.equal(seams,2);
});
test('denial/unknown/error preserves uncertainty and closed host never returns claimed withdrawal or absent lookup', async()=>{
  const closed=hostContract();closed.dispose();

  assert.equal((await closed.lookup('missing')).state,'unknown');assert.equal((await closed.withdraw('missing')).state,'unknown');
  let op='admit';const id='original';
  const h=hostContract({admit:async()=>{if(op==='throw')throw Error('ambiguous');return answer('alias','accepted');},lookup:async()=>{if(op==='throw')throw Error('ambiguous');return answer(id,'absent');},withdraw:async()=>{if(op==='throw')throw Error('ambiguous');return answer('alias','removed');}});
  assert.equal((await h.admit({eventId:id},{canAdmit:async()=>true,signal})).state,'unknown');
  assert.equal((await h.lookup(id)).state,'absent');assert.equal((await h.withdraw(id)).state,'unknown');
  op='throw';assert.equal((await h.lookup(id)).state,'unknown');assert.equal((await h.withdraw(id)).state,'unknown');
  assert.equal((await h.admit({eventId:'throw',},{canAdmit:async()=>true,signal})).state,'unknown');
  assert.equal((await h.withdraw('throw')).state,'unknown');
});
test('admit does not hold a lock across async consent, so stop during consent cancels it and never reaches native seam', async()=>{
  let seams=0;const h=hostContract({admit:async()=>{seams++;return answer('e','accepted');}});
  const ctl=new AbortController();let resolve;const pending=h.admit({eventId:'e'},{canAdmit:()=>new Promise(r=>{resolve=r;}),signal:ctl.signal});
  ctl.abort();resolve(true);assert.equal((await pending).state,'rejected');assert.equal(seams,0);
  await h.admit({eventId:'e'},{canAdmit:async()=>true,signal});assert.equal(seams,0,'does not retry after uncertain/aborted outcome');
});
test('new event is independently checked after rejection of another event', async()=>{
  const written=[];const h=hostContract({admit:async id=>{written.push(id);return answer(id,'accepted');}});
  let allow=false;const canAdmit=async()=>allow;
  assert.equal((await h.admit({eventId:'a'},{canAdmit,signal})).state,'rejected');
  allow=true;assert.equal((await h.admit({eventId:'b'},{canAdmit,signal})).state,'accepted');
  await h.withdraw('b');await h.withdraw('b');assert.deepEqual(written,['b']);
});
test('non-working connector fails explicitly and cannot return a bridge or invoke a host factory',async()=>{
  let effects=0;
  await assert.rejects(connectContractHost({home:'synthetic',base:'http://127.0.0.1:1',loadBridge:async()=>{effects++;return {openBridge:async()=>{effects++;return {};}};},makeHost:()=>{effects++;},verifyIsolation:()=>{effects++;return true;}}),{message:'native_host_not_implemented'});
  assert.equal(effects,0);
});
// These tests use deterministic seams, never installed DSH or reference HTTP.
