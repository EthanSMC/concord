// Independent, single-machine checks. The test runner supplies the reviewed
// factory directly. No plugin path, user profile or host permission from a room.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {createFixture} from './fixture.mjs';

async function runCase(makeHost, {service, before}) {
  const f=await createFixture({service});
  let host, bridge, completed=false;
  try {
    host=await makeHost({cwd:f.cwd});
    const live=host.current();
    assert.equal(live.isolated,true);
    assert.ok(realpathSync(live.cwd)===f.cwd,'wrong test directory');
    f.setup(live.sessionId);
    f.decide(true,false);
    let attempts=0,checks=0,lookups=0,accepted=0;
    const endpoint={
      current:()=>host.current(),
      withdraw:id=>host.withdraw(id),
      lookup(id){lookups++;return host.lookup(id);},
      async admit(event,control){
        attempts++;
        const response=await host.admit(event,{
          signal:control.signal,
          async canAdmit(){
            const allowed=await control.canAdmit();
            if(allowed)checks++;
            return allowed;
          }
        });
        if(response?.eventId===event.eventId && response.state==='accepted'){
          accepted++;
          if(!before && attempts===1)throw Error('synthetic lost acknowledgement');
        }
        return response;
      }
    };
    bridge=await f.connect(endpoint);
    const marker=randomUUID().slice(0,12);
    const original=await f.send('receipt check '+marker);
    const {receipts}=await bridge.pollOnce();
    assert.equal(receipts.length,1);
    const {eventId,state,seq}=receipts[0];
    assert.equal(seq,original.seq);
    assert.equal(state,'unknown');
    // Make sure the interruption actually occurred on the intended side.
    assert.equal(accepted,before?0:1);
    assert.equal(await host.countInputs(eventId),before?0:1);
    assert.equal((await f.answers(original)).length,0);
    bridge.close();
    bridge=await f.connect(endpoint);
    const observed=await bridge.check(eventId);
    assert.equal(observed.state,before?'absent':'accepted');
    assert.equal(lookups,1);
    assert.equal(attempts,1);
    const [first,second]=await Promise.all([bridge.retry(eventId),bridge.retry(eventId)]);
    assert.equal(first.state,'accepted','same original did not recover');
    assert.deepEqual(first,second);
    assert.equal(first.eventId,eventId);
    assert.equal(attempts,before?2:1);
    assert.equal(accepted,1);
    assert.ok(checks>=attempts,'each handoff requires a fresh admission check');
    const inboxCount=await host.countInputs(eventId);
    assert.equal(inboxCount,1);
    const answer='checked '+marker;
    assert.equal((await bridge.reply(eventId,answer)).state,'sent');
    assert.equal((await bridge.reply(eventId,'duplicate')).state,'sent');
    const replies=await f.answers(original);
    assert.ok(replies.length===1&&replies[0]===answer,'expected one matching public test reply');
    assert.deepEqual(f.inspect(),{memberCount:2,tasks:false,updates:false});
    completed=true;
    return {service,loss:before?'before-insertion':'after-insertion',attempts,inboxCount,replyCount:replies.length,
      nativeHostVerified:false,modelReplyVerified:false,dualDeviceVerified:false};
  } finally {
    try {
      bridge?.close();
      await host?.dispose?.();
      if(completed)f.inspect();
    } finally {await f.close();}
  }
}

// Uses the same factory as checkHost. This checks the host's actual lookup
// after the client disconnects, not a simulated answer to lookup.
export function checkLostReceipt(makeHost,{service='concord'}={}){
  return runCase(makeHost,{service,before:false});
}

// #87 is deliberately a contract test with a memory sink. Only a completed,
// synchronous first failure is proof that no late write can arrive here.
export async function checkBeforeInsertion(hostContract,{service='concord'}={}){
  let calls=0;
  const results=await runCase(({cwd})=>{
    const sessionId='session-'+randomUUID();
    const inputs=new Map();
    const host=hostContract({
      admit(eventId){
        if(++calls===1)throw Error('synthetic interruption before insertion');
        inputs.set(eventId,1+(inputs.get(eventId)??0));
        return {eventId,state:'accepted'};
      },
      lookup:eventId=>({eventId,state:inputs.has(eventId)?'present':'absent'}),
      withdraw:eventId=>({eventId,state:inputs.delete(eventId)?'removed':'unknown'})
    });
    return {
      current:()=>({sessionId,cwd,isolated:true}),
      admit:(event,ctl)=>host.admit(event,ctl),
      lookup:id=>host.lookup(id),
      withdraw:id=>host.withdraw(id),
      dispose:()=>host.dispose?.(),
      countInputs:id=>inputs.get(id)??0,
    };
  },{service,before:true});
  assert.equal(calls,2);
  return {...results,host:'contract-with-memory-sink'};
}
