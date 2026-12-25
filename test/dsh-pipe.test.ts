import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {pipeHost} from '../packages/concord-bridge/pipe.mjs';
import {checkHost} from '../packages/concord-bridge/check.mjs';
import {checkLostReceipt} from '../packages/concord-bridge/check-recovery.mjs';
import {createFixture} from '../packages/concord-bridge/fixture.mjs';

const entry=fileURLToPath(new URL('./fixtures/dsh-pipe-double.mjs',import.meta.url));
function launch(mode:string,timeoutMs=10000){
  let active:ChildProcess|undefined, project='';
  const factory=pipeHost(({cwd}:{cwd:string})=>{
    project=cwd;
    const env:NodeJS.ProcessEnv={HOME:cwd,TMPDIR:cwd,USERPROFILE:cwd,TEMP:cwd,TMP:cwd};
    if(process.platform==='win32')env.SystemRoot=process.env.SystemRoot;
    active=spawn(process.execPath,[entry,mode],{
      cwd,env,shell:false,windowsHide:true,stdio:['pipe','pipe','ignore']});
    return active;
  },{timeoutMs});
  return {factory,clean(){
    assert.ok(active&&(active.exitCode!==null||active.signalCode!==null));
    assert.ok(project&&!existsSync(project));
  }};
}

test('isolated pipe connects a separate process for one admission, public response and scoped withdrawal',async()=>{
  for(const service of ['concord','reference']){
    const check=launch('normal');
    const report=await checkHost(check.factory,{service});
    assert.deepEqual(report,{service,transport:'loopback',inboxCount:1,replyCount:1,withdrawal:'cancelled',
      modelReplyVerified:false,dualDeviceVerified:false});
    check.clean();
    const lost=launch('normal');
    const recovered=await checkLostReceipt(lost.factory,{service});
    assert.deepEqual(recovered,{service,loss:'after-insertion',attempts:1,inboxCount:1,replyCount:1,
      nativeHostVerified:false,modelReplyVerified:false,dualDeviceVerified:false});
    lost.clean();
  }
});

test('a stopped, unverified or noisy test child never opens a bridge',async()=>{
  for(const mode of ['early-exit','noise','overflow','unverified']){
    const check=launch(mode);
    await assert.rejects(checkHost(check.factory,{service:'reference'}),/isolated_pipe_unavailable/);
    check.clean();
  }
});

test('the pipe does not promote an unchecked, wrong, late or interrupted admission',async()=>{
  for(const mode of ['skip','mutate','exit','switch','hang']){
    const test=await createFixture({service:'reference'});
    const child=launch(mode,mode==='hang'?2000:10000);
    let host,bridge;
    try{
      host=await child.factory({cwd:test.cwd});
      test.setup(host.current().sessionId);
      test.decide(true);
      bridge=await test.connect(host);
      const m=await test.send('probe 00112233-abc');
      if(mode==='skip'||mode==='mutate'){
        const [r]=(await bridge.pollOnce()).receipts;
        assert.equal(r.state,'unknown');
        assert.equal((await bridge.reply(r.eventId,'no response')).state,'unknown');
      }else{
        await assert.rejects(bridge.pollOnce(),/invalid_test_pipe|stopped|host_not_ready/);
      }
      assert.deepEqual(await test.answers(m),[]);
    }finally{
      bridge?.close();
      try{await host?.dispose();}finally{await test.close();}
    }
    child.clean();
  }
});

test('the test transport sends only synthetic markers and no extra conversation data',async()=>{
  const test=await createFixture();
  const child=launch('normal');
  const host=await child.factory({cwd:test.cwd});
  try{
    test.setup(host.current().sessionId);test.decide(true);
    const b=await test.connect(host);
    const msg=await test.send('other private synthetic message');
    const r=(await b.pollOnce()).receipts[0];
    assert.equal(r.state,'unknown');
    assert.equal(await host.countInputs(r.eventId),0);
    assert.deepEqual(await test.answers(msg),[]);
    b.close();
  }finally{
    try{await host.dispose();}finally{await test.close();}
  }
  child.clean();
});
