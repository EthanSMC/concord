import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, realpathSync, rmSync, existsSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {run} from '../scripts/connect.mjs';
import {ChannelStore} from '../src/store.js';
import {createChannelServer} from '../src/server.js';
import {digest,privateDir,save} from '../packages/concord-bridge/binding.mjs';
import {rememberDecision} from '../packages/concord-bridge/preference.mjs';
import {openBridge} from '../packages/concord-bridge/index.mjs';
import {memoryHost} from '../packages/concord-bridge/fixture.mjs';

test('the legacy client creates the original disabled DSH profile and its actual worker respects the bridge lock', async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'concord-legacy-bridge-')));
  const cwd=privateDir(join(home,'project'));
  const store=new ChannelStore(':memory:',undefined,true);
  const server=createChannelServer({store,host:'127.0.0.1',port:0});
  const {url:base}=await server.start();
  const previous=process.cwd();
  let bridge;
  t.after(async()=>{
    bridge?.close();
    process.chdir(previous);
    await server.stop();
    store.close();
    rmSync(home,{recursive:true,force:true});
  });
  process.chdir(cwd);
  const room=store.createRoom('Compatibility');
  const sender=store.createMember(room.id,{owner:'other',agentTool:'codex'});
  const host=memoryHost(cwd);
  const sessionId=host.sessionId;
  const env={HOME:home,PATH:join(home,'missing'),DSH_SESSION_ID:sessionId,CONCORD_AUTO_UPDATE:'0',
    CONCORD_TASKS:'0',CONCORD_OWNER:'windows'};
  const joined=await run(['join','dsh',room.id,'--identity','later'],{...env,CONCORD_JOIN_KEY:room.joinToken},home,base);
  assert.equal(joined.listener.state,'unsupported');
  const memberId=joined.session,dir=dirname(joined.sessionFile),prefix=join(dir,memberId);
  const original=readFileSync(joined.sessionFile);
  const profile=JSON.parse(original.toString());
  assert.equal(profile.pendingBinding.threadId,sessionId);
  const cli=(...args:string[])=>run(args,env,home,base);
  assert.equal((await cli('guide','dsh')).session,memberId);
  assert.equal((await cli('status',memberId)).tasksEnabled,false);
  const control={home,base,sessionId,cwd};
  save(join(home,'.concord','dsh-isolated.json'),{base,roomId:room.id,memberId,threadId:sessionId,cwd,adapter:'dsh',
    credential:digest(profile.accessKey),checkout:basename(dir),expiresAt:Date.now()+60000});
  await assert.rejects(openBridge({home,base,host}),/permission_unknown/);
  rememberDecision(control,{enabled:false,autoUpdate:false});
  await assert.rejects(openBridge({home,base,host}),/paused/);
  rememberDecision(control,{enabled:true,autoUpdate:false});
  bridge=await openBridge({home,base,host});
  const lock=readFileSync(prefix+'.pid');
  const worker=fork(new URL('../scripts/connect.mjs',import.meta.url),['_listen',memberId,dir],{
    execArgv:[],cwd:dir,env:{...env,SystemRoot:process.env.SystemRoot,USERPROFILE:home},
    stdio:['ignore','ignore','ignore','ipc'],windowsHide:true,timeout:8000});
  const [exit]=await once(worker,'exit');
  assert.equal(exit,0);
  assert.deepEqual(readFileSync(prefix+'.pid'),lock);
  const src=store.postMessage(room.id,{fromMemberId:sender.id,fromHandle:sender.handle,fromTool:sender.agentTool,
    body:'@'+joined.handle+' test '+randomUUID().slice(0,8)});
  const r=(await bridge.pollOnce()).receipts;
  assert.equal(r.length,1);
  assert.equal((await bridge.reply(r[0].eventId,'delivered')).state,'sent');
  const replies=store.listMessages(room.id).filter(m=>m.replyTo===src.id);
  assert.deepEqual(replies.map(m=>m.fromMemberId),[memberId]);
  bridge.close();
  assert(!existsSync(prefix+'.pid'));
  assert(!existsSync(prefix+'.listener.json'));
  assert.deepEqual(readFileSync(joined.sessionFile),original);
  assert.equal(store.listPublicMembers(room.id).length,2);
  assert.equal((await cli('status',memberId)).tasksEnabled,false);
});
