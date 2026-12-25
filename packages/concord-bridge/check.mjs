// Single-machine acceptance entry. The host can import this from a separate
// checkout. No remote module loading, credential or real profile is needed.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createFixture,memoryHost} from './fixture.mjs';

export async function checkHost(makeHost,{service='concord'}={}) {
  const test=await createFixture({service});
  let host,bridge,completed=false;
  try {
    // Only a disposable project directory crosses this boundary.
    host=await makeHost({cwd:test.cwd});
    const live=host.current();
    assert.equal(live.isolated,true);
    assert.ok(realpathSync(live.cwd)===test.cwd,'wrong test directory');
    test.setup(live.sessionId);
    await assert.rejects(test.connect(host),/permission_unknown/);
    test.decide(true,false);
    bridge=await test.connect(host);
    await assert.rejects(test.connect(host),/listener_busy/);
    const marker=randomUUID().slice(0,12);
    const broadcast=await test.send('not for delivery',{broadcast:true});
    const original=await test.send('probe '+marker);
    const [a,b]=await Promise.all([bridge.pollOnce(),bridge.pollOnce()]);
    assert.deepEqual(a,b);
    assert.equal(a.receipts.length,1);
    const receipt=a.receipts[0];
    assert.equal(receipt.seq,original.seq);
    assert.equal(receipt.state,'accepted');
    assert.equal(await host.countInputs(receipt.eventId),1);
    assert.deepEqual(await test.answers(original),[]);
    // An explicit test response is not evidence that a model has replied.
    const ack=await bridge.reply(receipt.eventId,'verified '+marker);
    assert.equal(ack.state,'sent');
    bridge.close();
    bridge=await test.connect(host);
    assert.equal((await bridge.reply(receipt.eventId,'do not duplicate')).state,'sent');
    assert.deepEqual(await test.answers(original),['verified '+marker]);
    assert.deepEqual(await test.answers(broadcast),[]);
    assert.equal(await host.countInputs(receipt.eventId),1);
    const canceled=await test.send('pending cancellation');
    const next=(await bridge.pollOnce()).receipts[0];
    assert.equal(next.state,'accepted');
    const withdrawal=await bridge.cancel(next.eventId);
    assert(['cancelled','suppressed'].includes(withdrawal.state));
    const late=await bridge.reply(next.eventId,'late');
    assert.equal(late.state,withdrawal.state);
    assert.deepEqual(await test.answers(canceled),[]);
    assert.deepEqual(test.inspect(),{memberCount:2,tasks:false,updates:false});
    test.decide(false);
    await assert.rejects(bridge.pollOnce(),/stopped|permission_changed/);
    await assert.rejects(test.connect(host),/paused/);
    completed=true;
    return {service,transport:'loopback',inboxCount:1,replyCount:1,withdrawal:withdrawal.state,
      modelReplyVerified:false,dualDeviceVerified:false};
  } finally {
    try {
      bridge?.close();
      await host?.dispose?.();
      if(completed)test.inspect();
    } finally {await test.close();}
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href) {
  const report=await checkHost(({cwd})=>{
    const host=memoryHost(cwd);
    return {...host,countInputs:id=>host.calls.filter(k=>k===id).length};
  },{service:process.argv[2]==='--reference'?'reference':'concord'});
  console.log(JSON.stringify({host:'double',...report}));
}
