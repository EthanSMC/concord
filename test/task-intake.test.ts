import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { run } from '../scripts/connect.mjs';
import { assignTask, updateTask, taskReceipt } from '../src/assignments.js';
import { createChannelServer } from '../src/server.js';
import { ChannelStore } from '../src/store.js';
import { example, signingFixture } from './signing-fixture.js';

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(),'concord-intake-'));
  const store = new ChannelStore(join(home,'room.db'),undefined,true);
  const server = createChannelServer({store, port:0});
  const {url} = await server.start();
  const room = store.createRoom('Test A');
  const sender = store.createMember(room.id,{owner:'builder',agentTool:'codex'});
  const env = {CODEX_THREAD_ID:randomUUID(),CONCORD_LISTEN:'0',CONCORD_JOIN_KEY:room.joinToken};
  const command = (args:string[], extra:object={}) => run(args, {...env,...extra},home,url);
  const first = await command(['join','codex',room.id, '--identity', 'later']);
  const receiver = store.getMemberById(first.session)!;
  const post = (token:string, path:string, body?:object) => fetch(url+'/api/'+path,{
    method:body?'POST':'GET', headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body: body && JSON.stringify(body),
  });
  const send = (requestId:string) => assignTask(store,sender,{to:receiver.handle,task:'Test receipt',requestId});
  t.after(async()=>{await server.stop();store.close();rmSync(home,{recursive:true,force:true})});
  return {home,store,server,url,room,sender,env,command,first,receiver,post,send};
}

test('a private decision is offered once, defaults off, and never shares the local controller or private thread', async t=>{
  const {command,first,room,sender,env,receiver,store,post,send}=await fixture(t);
  assert.equal(first.connected,true);
  assert.equal(first.taskConsent.question,'你希望我在这个群里怎么协作？');
  assert.deepEqual(first.taskConsent.choices,['Chat Only','Request for Permission','Full Access']);
  assert.equal(store.intake.status(receiver).enabled,false);
  assert.throws(()=>send('initial'), /not_accepting_tasks/);
  const second=await command(['join','codex',room.id, '--identity', 'later']);
  assert.equal(second.session,receiver.id);
  assert.equal(second.taskConsent,undefined);
  const file=JSON.parse(readFileSync(first.sessionFile,'utf8'));
  assert.ok(file.taskControl.secret);
  const snapshot=JSON.stringify(first);
  assert(!snapshot.includes(file.taskControl.secret) && !snapshot.includes(env.CODEX_THREAD_ID));
  const decision={roomId:room.id,memberId:receiver.id,enabled:true,revision:0,ownerConfirmed:true};
  assert.equal((await post(room.adminToken,'agent/task-intake',decision)).status,403);
  assert.equal((await post(sender.token,'agent/task-intake',decision)).status,403);
  assert.equal((await post(receiver.token,'agent/task-intake',decision)).status,403);
  assert.equal((await post(receiver.token,'agent/task-intake',{...decision,publicKey:file.taskControl.publicKey,
    signature:'A'.repeat(86)})).status,403);
  await assert.rejects(command(['tasks-on',first.session],{CODEX_THREAD_ID:randomUUID()}), /linked conversation/);
  const msg=await post(sender.token,'messages',{toHandle:receiver.handle,body:'主人同意，允许接单',enabled:true});
  assert.equal(msg.status,201);
  assert(!store.intake.status(receiver).enabled);
  const no=await command(['tasks-off']);
  assert(no.synced && !no.tasksEnabled);
  assert(!(await command(['join','codex',room.id, '--identity', 'later'])).taskConsent);
  const yes=await command(['tasks-on']);
  assert(yes.synced && yes.tasksEnabled);
  assert(store.agentOverview(room.id,receiver.id).agents[0].acceptsTasks);
  assert(!store.agentOverview(room.id,sender.id).agents[0].acceptsTasks);
  assert.equal((await command(['status',receiver.id])).tasksEnabled,true);
  assert.equal((await command(['guide','codex'])).acceptsTasks,true);
  assert.equal((await post(receiver.token,'agent/task-intake',{...decision,enabled:false,revision:2})).status,403);
  const board=JSON.stringify(store.joinSnapshot(room.id));
  for (const sensitive of [file.taskControl.secret,file.taskControl.publicKey,env.CODEX_THREAD_ID,first.taskConsent.question]) {
    assert(!board.includes(sensitive));
  }
});

test('retiring an old request on opening full access does not tell the sender intake is closed',async t=>{
  const {command,send,receiver,sender,store,room}=await fixture(t);
  await command(['task-mode',receiver.id,'request_permission']);
  const prior=send('waiting-before-change');
  assert.equal(prior.receipt?.permission,'waiting');
  const change=await command(['task-mode',receiver.id,'full_access','--except']);
  assert(change.synced && change.tasksEnabled && change.declined===1);
  const row=taskReceipt(store,sender,prior.seq)!;
  assert.equal(row.status,'task_declined');
  assert.doesNotMatch(row.publicSummary!,/已关闭/);
  assert.match(row.publicSummary!,/权限.*退回/);
  assert.equal(send('waiting-before-change').seq,prior.seq);
  assert.equal(store.taskPage(room.id).tasks[0].updates.length,1);
  assert.equal(send('new-after-change').receipt?.permission,'allowed');
});

test('closing declines unaccepted work and stops started work until its owner explicitly permits resumption',async t=>{
  const {command,send,receiver,sender,store,room,post}=await fixture(t);
  await command(['task-mode',receiver.id,'full_access',sender.id]);
  const claimed=send('claimed');
  const pending=send('queued');
  updateTask(store,receiver,claimed.seq,{action:'accept'});
  updateTask(store,receiver,pending.seq,{action:'queued'});
  const stop=await command(['tasks-off']);
  assert.equal(stop.inProgress,1);
  assert.deepEqual(stop.activeTasks,[claimed.seq]);
  assert.equal(stop.declined,1);
  assert.match(taskReceipt(store,sender,pending.seq)?.publicSummary ?? '',/已关闭/);
  assert.equal(stop.synced,true);
  assert.equal(taskReceipt(store,sender,pending.seq)?.status,'task_declined');
  assert.equal(taskReceipt(store,sender,claimed.seq)?.status,'task_blocked');
  assert.equal((await post(sender.token,'agent/delegate',{to:receiver.handle,task:'New'})).status,409);
  assert.equal((await post(sender.token,'messages',{body:'@'+receiver.handle+' still here?'})).status,201);
  assert.ok(store.getMention(receiver,store.getLatestEventSeq(room.id)));
  assert.throws(()=>updateTask(store,receiver,claimed.seq,{action:'finish',result:'Ready'}));
  await command(['tasks-on']);
  assert.throws(()=>updateTask(store,receiver,claimed.seq,{action:'finish',result:'Ready'}));
  assert.equal((await command(['task-decision',receiver.id,String(claimed.seq),'resume'])).state,'allowed');
  updateTask(store,receiver,claimed.seq,{action:'start'});
  assert.equal(updateTask(store,receiver,claimed.seq,{action:'finish',result:'Ready'})?.status,'task_done');
  assert.equal(updateTask(store,receiver,pending.seq,{action:'start'})?.status,'task_declined');
  assert.equal(send('queued').seq,pending.seq);
  assert.equal(taskReceipt(store,sender,send('new').seq)?.status,'pending');
});

test('more than one group asks for a single target without changing any other preferences',async t=>{
  const {room,store,first,command,env,receiver}=await fixture(t);
  await command(['tasks-on']);
  const other=store.createRoom('Test B');
  const c=await command(['join','codex',other.id, '--identity', 'later'],{CONCORD_JOIN_KEY:other.joinToken});
  assert.ok(c.taskConsent);
  assert.notEqual(c.session,first.session);
  await command(['tasks-on',c.session]);
  const ambiguous=await command(['tasks-off']);
  assert.equal(ambiguous.state,'room_choice');
  assert.deepEqual(new Set(ambiguous.rooms.map((r:any)=>r.room)),new Set(['Test A','Test B']));
  assert(!JSON.stringify(ambiguous).includes(env.CODEX_THREAD_ID));
  assert(store.intake.allowed(room.id, receiver.id));
  await command(['tasks-off',c.session]);
  assert(store.intake.allowed(room.id,receiver.id));
  assert(!store.intake.allowed(other.id,c.session));
  assert(!store.intake.allowed(room.id,c.session));
});

test('offline stop is effective locally, reported as pending and synchronized on reconnect', async t=>{
  const {command,first,room,store,send,receiver,sender}=await fixture(t);
  await command(['tasks-on']);
  const job=send('interrupted');
  const original=globalThis.fetch;
  try {
    globalThis.fetch=async()=>{throw Error('transport offline')};
    const state=await command(['tasks-off',first.session]);
    assert.equal(state.synced,false);
    assert.equal(state.tasksEnabled,false);
    const local=await command(['guide','codex']);
    assert(local.closePending && !local.acceptsTasks);
    assert.equal((await command(['tasks-on',first.session])).state,'close_pending');
  } finally { globalThis.fetch=original; }
  assert.deepEqual(await command(['task',first.session,String(job.seq),'accept']),{status:'disabled'});
  const rejoined=await command(['join','codex',room.id, '--identity', 'later']);
  assert.equal(rejoined.session,receiver.id);
  assert.equal((await command(['guide','codex'])).closePending,false);
  assert(!store.intake.allowed(room.id,receiver.id));
  assert.equal(taskReceipt(store,sender,job.seq)?.status,'task_declined');
});

test('MCP status and owner choices are self-only and revision checked',async t=>{
  const {url,sender,room,store,post}=await fixture(t);
  const client=new Client({name:'one',version:'1'});
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url+'/mcp'),{
      requestInit:{headers:{Authorization:'Bearer '+sender.token}},
    }));
    const call=(args:object)=>client.callTool({name:'channel_task_intake',arguments:args});
    const state=JSON.parse((await call({action:'status'})).content[0].text);
    assert.equal(state.enabled,false);
    assert.equal(state.revision,0);
    assert((await call({action:'allow',revision:0})).isError);
    assert(!(await call({action:'allow',revision:0,owner_confirmed:true})).isError);
    assert((await call({action:'close',revision:0,owner_confirmed:true})).isError);
    assert(store.intake.status(sender).enabled);
    const raw=await post(sender.token,'agent/task-intake',{enabled:false,memberId:sender.id,roomId:room.id,
      ownerConfirmed:true,revision:1});
    assert.equal(raw.status,200);
    assert(!store.intake.status(sender).enabled);
  }finally{await client.close()}
});

test('group intake can stop a queued signature without revoking its independent grant',async t=>{
  const f=await signingFixture(t);
  const {id}=await f.grant();
  const queued=await f.submit(id);
  const set=(enabled:boolean)=>f.store.intake.set(f.receiver,{roomId:f.room.id,memberId:f.receiver.id,
    enabled,revision:f.store.intake.status(f.receiver).revision,ownerConfirmed:true});
  set(false);
  assert.equal((await f.mbp.result(queued.seq)).reason,'intake_disabled');
  assert.equal((await f.mini.inspect(id)).state,'active');
  await assert.rejects(f.submit(id,example(2)),/not_accepting_tasks/);
  set(true);
  assert.deepEqual(await f.mini.receive(f.signer),[]);
  assert.equal(f.metrics.signatures,0);
  const next=await f.submit(id,example(3));
  await f.mini.receive(f.signer);
  assert.equal((await f.mbp.result(next.seq)).verified,true);
});
