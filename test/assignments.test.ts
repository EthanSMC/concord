import { controller } from './task-policy-fixture.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { assignTask, assignedTask, updateTask, taskReceipt } from '../src/assignments.js';
import { createChannelServer } from '../src/server.js';
import { ChannelStore } from '../src/store.js';

function fixture(t: TestContext) {
  const store = new ChannelStore(':memory:', undefined, true);
  const room = store.createRoom('Project', 'https://github.com/example/project');
  const sender = store.createMember(room.id, { owner: 'Alex', agentTool: 'codex' });
  const receiver = store.createMember(room.id, { owner: 'Li', agentTool: 'codex' });
  controller(store,receiver).mode('full_access',[sender]);
  const human = store.createMember(room.id, { owner: 'Sam', agentTool: 'human' });
  const other = store.createMember(store.createRoom('Other').id, { owner: 'Li', agentTool: 'codex' });
  const spec = { to: receiver.handle, task: 'Test the input field', files: ['ui/chat.ts'] };
  t.after(() => store.close());
  return { store, room, sender, receiver, human, other, spec };
}

test('only a typed assignment to one other agent can enter the work queue', async t => {
  const { store, room, sender, receiver, human, other, spec } = fixture(t);
  assert.throws(() => assignTask(store, { ...human, revokedAt: new Date().toISOString() }, spec), /active room/);
  for (const to of [sender.handle, 'all', '@all', human.handle, 'no-such-person']) {
    assert.throws(() => assignTask(store, sender, { ...spec, to }), /one other agent/);
  }
  for (const files of [['../file'], ['/home/file'], ['a/../test'], ['.git/config'], ['.env.local'],
    ['.codex/hooks'], ['a/.npmrc'], ['-a'], ['pkg/'], ['src/**'], ['a\\b'], ['a\nb'], [1], Array(33).fill('x')]) {
    assert.throws(() => assignTask(store, sender, { ...spec, files }), /filenames/);
  }
  store.updateRoom(room.id, { repoUrl: null });
  const noRepo = assignTask(store, sender, { to: receiver.handle, task: 'Check deployment status' });
  assert.equal(assignedTask(store, receiver, noRepo.seq)?.valid, true);
  store.updateRoom(room.id, { repoUrl: 'https://github.com/example/project' });
  const before = store.getLatestEventSeq(room.id);
  const { seq } = assignTask(store, sender, { ...spec, task: '@all do this', files: [...spec.files, ...spec.files] });
  const task = assignedTask(store, receiver, seq)!;
  assert.deepEqual(task.message.relatedScopes, spec.files);
  assert.equal(task.valid, true);
  assert.equal(task.status, 'pending');
  for (const member of [human, sender, other]) assert.equal(assignedTask(store, member, seq), null);
  for (const member of [sender, receiver, human]) assert.equal(store.getMention(member, seq), null);
  const opts = { sinceSeq: before, mentionsOnly: true, timeoutSeconds: 0.5 };
  const batch = await store.waitForEvents(receiver, { ...opts, includeAssignments: true, includeReceipts: true });
  assert.deepEqual(batch.events.map(e => e.seq), [seq]);
  const signal = new AbortController();
  const legacy = store.waitForEvents(receiver, { ...opts, includeAssignments:true, includeTextAssignments:true, signal: signal.signal });
  signal.abort();
  assert.deepEqual((await legacy).events, []);
  store.revokeMember(room.id, sender.id);
  assert.equal(assignedTask(store, receiver, seq)!.valid, false);
  assert.throws(() => updateTask(store, receiver, seq, { action: 'start' }), /no longer valid/);
  assert.deepEqual(store.listActiveClaims(room.id), []);
});

test('a goal and result are independent of repositories, file claims, tests and commits', t => {
  const { store, room, sender, receiver, human, other } = fixture(t);
  store.updateRoom(room.id, {repoUrl:null});
  const goal = { to: receiver.handle, task: 'Review the public changelog', requestId: 'review-7' };
  const { seq } = assignTask(store,sender,goal);
  assert.equal(assignTask(store,sender,goal).seq,seq);
  assert.throws(() => assignTask(store,sender,{...goal,task:'other'}),/different task/);
  assert.throws(() => assignTask(store,human,goal),/agent/);
  assert.equal(taskReceipt(store,other,seq),null);
  assert.equal(updateTask(store,sender,seq,{action:'accept'}),null);
  const apply = (action:string,result?:string) => updateTask(store,receiver,seq,{action,result})!;
  assert.equal(apply('queued').queued,true);
  assert.equal(taskReceipt(store,sender,seq)?.status,'pending');
  assert.throws(()=>apply('finish','premature'), /Accept/);
  assert.equal(apply('accept').status,'task_accepted');
  assert.equal(apply('accept').status,'task_accepted');
  assert.equal(apply('block','Missing permission').status,'task_blocked');
  assert.equal(apply('accept').status,'task_accepted');
  assert.throws(()=>apply('finish',sender.token),/credentials/);
  assert.equal(apply('finish','Reviewed, no changes needed').status,'task_done');
  assert.equal(apply('finish','duplicate').result,'Reviewed, no changes needed');
  assert.equal(store.listActiveClaims(room.id).length,0);
  const receipt=taskReceipt(store,sender,seq)!;
  assert.equal(receipt.reportedByRecipient,true);
  assert.equal(receipt.result,'Reviewed, no changes needed');
  assert.doesNotMatch(JSON.stringify(receipt),/worktree|branch|tests passed|测试通过|cc_/i);
  assert.deepEqual(store.taskPage(room.id).tasks[0].updates.map(m=>m.kind),
    ['task_accepted','task_blocked','task_accepted','task_done']);
});

test('each typed progress reply appears once, with technical detail confined to authorized participants', t => {
  const { store, room, sender, receiver, human, spec } = fixture(t);
  const observer = store.createMember(room.id, { owner: 'Observe', agentTool: 'codex' });
  const { seq, message } = assignTask(store, sender, spec);
  assert.equal(assignedTask(store, receiver, seq)?.receiptFormat, 'summary-v1');
  const steps = [
    ['accept', 'I can review this', 'task_accepted'],
    ['start', 'Reviewing the input', 'task_working'],
    ['block', 'Waiting for a sample', 'task_blocked'],
    ['start', 'Resumed the review', 'task_working'],
    ['finish', 'Reviewed the original input', 'task_done'],
  ];
  for (const [index, [action, summary, kind]] of steps.entries()) {
    const result = 'Participant detail ' + index;
    const input = { action, result, summary };
    assert.equal(updateTask(store, observer, seq, input), null);
    const reply = updateTask(store, receiver, seq, input)!;
    assert.equal(reply.status, kind);
    assert.equal(reply.publicSummary, summary);
    assert.equal(reply.result, result);
    assert.equal(taskReceipt(store, sender, seq)?.result, result);
    assert.equal(assignedTask(store, receiver, seq)?.result, result);
    assert.equal(taskReceipt(store, observer, seq), null);
    assert.equal(taskReceipt(store, human, seq), null);
    const cursor = store.getLatestEventSeq(room.id);
    assert.deepEqual(updateTask(store, receiver, seq, input), reply);
    assert.equal(store.getLatestEventSeq(room.id), cursor);
    const publicUpdates = store.taskPage(room.id).tasks[0].updates;
    assert.equal(publicUpdates.length, index + 1);
    assert.equal(publicUpdates.at(-1)?.body, summary);
    assert.equal(publicUpdates.at(-1)?.replyTo, message.id);
  }
  const events = store.listEventsSince(room.id, seq, 50);
  assert.equal(events.filter(event => event.type === 'message').length, steps.length);
  for (const page of [events, store.observe(observer, 0), store.taskPage(room.id),
    store.joinSnapshot(room.id), store.agentOverview(room.id, observer.id)]) {
    assert.doesNotMatch(JSON.stringify(page), /Participant detail|ui\/chat\.ts/);
  }
  store.revokeMember(room.id, receiver.id);
  assert.equal(taskReceipt(store, sender, seq), null);
});

test('unusable public summaries never fall back to raw results, hashes, local paths or instructions', t => {
  const { store, room, sender, receiver, spec } = fixture(t);
  for (const summary of [undefined, '', ' '.repeat(3), 'X'.repeat(161), 'two\nlines', '@all hi', 'abc\u202Etxt',
    'file ' + '/tmp/private', 'Authorization: Bearer value', sender.token, 'b'.repeat(40),
    'private link https://example.invalid/abc', { task: 'override' }]) {
    const { seq, message } = assignTask(store, sender, spec);
    const result = 'Do not publish this diagnostic';
    updateTask(store, receiver, seq, { action: 'start', summary, result });
    assert.equal(store.assignmentProgress(receiver, message.id).result, '进行中');
    updateTask(store, receiver, seq, { action: 'finish', summary, result });
    assert.equal(taskReceipt(store, sender, seq)?.result, result);
    assert.equal(store.assignmentProgress(receiver, message.id).result, '已回报完成');
  }
  assert.doesNotMatch(JSON.stringify(store.taskPage(room.id)), /publish this|override|private|@all|Bearer/);
  const { seq } = assignTask(store, sender, spec);
  const decline = updateTask(store, receiver, seq, { action: 'decline', summary: 'Please reassign', result: 'Unavailable' });
  assert.equal(decline?.publicSummary, 'Please reassign');
  assert.equal(decline?.result, null);
  assert.equal(taskReceipt(store, sender, seq)?.result, null);
});

test('file hints do not enforce a workspace or release claims, and a refusal is final',t=>{
  const {store,room,sender,receiver,spec}=fixture(t);
  store.claimScopes(sender,{scopes:spec.files,intent:'Independent owner'});
  store.claimScopes(receiver,{scopes:['elsewhere.ts'],intent:'My own work'});
  const before=store.listActiveClaims(room.id);
  const {seq}=assignTask(store,sender,spec);
  assert.equal(updateTask(store,receiver,seq,{action:'accept'})?.status,'task_accepted');
  assert.deepEqual(store.listActiveClaims(room.id),before);
  const decline = updateTask(store,receiver,seq,{action:'decline',result:'Another agent owns this work'});
  assert.equal(decline?.status,'task_declined');
  assert.deepEqual(store.listActiveClaims(room.id),before);
  assert.equal(updateTask(store,receiver,seq,{action:'start'})?.status,'task_declined');
  assert.equal(store.agentOverview(room.id,receiver.id).agents[0].work.state,'declined');
  const another=assignTask(store,sender,spec);
  store.updateRoom(room.id,{repoUrl:'https://github.com/example/changed'});
  assert.equal(assignedTask(store,receiver,another.seq)?.valid,false);
  assert.throws(()=>updateTask(store,receiver,another.seq,{action:'accept'}),/no longer valid/);
});

test('MCP assignments use the same authenticated state as REST and chat cannot spoof them', async t => {
  const { store, room, sender, receiver, other, human, spec } = fixture(t);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const client = new Client({ name: 'sender', version: '1' });
  const auth = (token: string) => ({ Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' });
  const call = (path: string, token: string, body?: object) => fetch(url + '/api/' + path, {
    method: body ? 'POST' : 'GET', headers: auth(token), body: body && JSON.stringify(body),
  });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
      requestInit: { headers: auth(sender.token) },
    }));
    for (const token of [human.token, room.adminToken]) {
      assert.equal((await call('agent/tasks/1', token, { action: 'start' })).status, 403);
    }
    const fake = await call('messages', sender.token, {
      body: 'Please review', kind: 'assignment', assignment: { recipient: receiver.id }, toHandle: receiver.handle,
    });
    assert.equal((await fake.json()).message.kind, 'update');
    assert.equal(assignedTask(store, receiver, store.getLatestEventSeq(room.id)), null);
    const reply = await client.callTool({ name: 'channel_assign', arguments: spec });
    const seq = store.getLatestEventSeq(room.id);
    assert.ok(!reply.isError && JSON.stringify(reply.content).includes('Assigned #' + seq));
    const path = 'agent/tasks/' + seq;
    for (const token of [sender.token, other.token]) {
      assert.equal((await call(path, token)).status, 404);
      assert.equal((await call(path, token, { action: 'start' })).status, 404);
    }
    const result = await call(path, receiver.token);
    assert.equal(result.status, 200);
    const snapshot = await result.text();
    assert.doesNotMatch(snapshot, /(?:cadm|cjoin|cc)_[\w-]{12,}/);
    assert.equal(JSON.parse(snapshot).message.body, spec.task);
    assert.equal((await call(path, other.token, { action: 'queued' })).status, 404);
    assert.equal((await call(path, receiver.token, { action: 'queued' })).status, 200);
    const queued = await client.callTool({ name: 'channel_task', arguments: { seq } });
    assert.equal(JSON.parse((queued.content as any[])[0].text).deliveryMethod, 'queued');
    const pending = await (await call('tasks', human.token)).json();
    assert.equal(pending.tasks.length, 1);
    assert.equal(pending.tasks[0].queued, true);
    assert.equal(pending.tasks[0].status, 'pending');
    assert.equal(pending.tasks[0].message.body, spec.task);
    assert.equal((await call('tasks?before=0', human.token)).status, 400);
    assert.equal((await call('tasks', room.joinToken)).status, 401);
    assert.deepEqual((await (await call('tasks', other.token)).json()).tasks, []);
    assert.equal((await call(path, receiver.token, { action: 'start' })).status, 200);
    assert.equal((await call(path, receiver.token, { action: 'finish', commit: 'bad' })).status, 400);
    const finish = { action: 'finish', commit: 'f'.repeat(40) };
    for (let i = 0; i < 2; i++) {
      assert.equal((await (await call(path, receiver.token, finish)).json()).status, 'task_done');
    }
    assert.equal(store.listMessages(room.id).filter(m => m.kind === 'task_done').length, 1);
    assert.equal(store.listActiveClaims(room.id).length, 0);
    const summary = await client.callTool({ name: 'channel_board', arguments: {} });
    assert.doesNotMatch(JSON.stringify(summary.content), /ffffffffffff/);
    const participant = await (await call(path + '?view=receipt', sender.token)).json();
    assert.equal(participant.result, finish.commit);
    assert.equal(participant.publicSummary, '已回报完成');
    for (let i = 0; i < 70; i++) store.postMessage(room.id, { fromHandle: 'Sam', fromTool: 'human', body: 'Other chat' });
    assert.ok(!store.joinSnapshot(room.id).messages.some(m => m.kind === 'assignment'));
    const cards = await (await call('tasks', room.adminToken)).json();
    assert.equal(cards.tasks.length, 1);
    assert.equal(cards.tasks[0].queued, false);
    assert.equal(cards.tasks[0].status, 'task_done');
    assert.deepEqual(cards.tasks[0].updates.map((m: {kind:string}) => m.kind), ['task_working', 'task_done']);
    assert.equal(cards.tasks[0].updates.at(-1).body, '已回报完成');
    assert(!JSON.stringify(cards).includes(finish.commit));
    assert.doesNotMatch(JSON.stringify(cards), /(?:cadm|cjoin|cc)_[\w-]{12,}/);
    const goal = await client.callTool({ name: 'channel_assign', arguments: { to: spec.to, task: spec.task } });
    assert.ok(!goal.isError);
    const route = 'agent/tasks/' + store.getLatestEventSeq(room.id);
    assert.equal((await (await call(route, receiver.token)).json()).protocol, 'receipt-v1');
    const messageId = store.listMessages(room.id).at(-1)!.id;
    const transport = { action:'delivery', messageId, method:'steered' };
    const cursor = store.getLatestEventSeq(room.id);
    for (const token of [sender.token, other.token]) assert.equal((await call(route, token, transport)).status, 404);
    for (const input of [{ ...transport, method:'other' }, { ...transport, method: ['steered'] },
      { ...transport, messageId:'msg_000000000000' }, { ...transport, result:'done' }]) {
      assert.equal((await call(route, receiver.token, input)).status, 400);
    }
    assert.equal((await call(route, receiver.token, { ...transport, method:'unconfirmed' })).status, 200);
    assert.equal((await (await call(route + '?view=receipt', sender.token)).json()).deliveryMethod, 'unconfirmed');
    assert.equal((await call(route, receiver.token, transport)).status, 200);
    assert.equal((await call(route, receiver.token, { action:'queued' })).status, 200);
    const delivered = await client.callTool({ name:'channel_task', arguments:{ seq:cursor } });
    const report = JSON.parse((delivered.content as any[])[0].text);
    assert.equal(report.deliveryMethod, 'steered');
    assert.equal(report.queued, false);
    assert.equal(report.status, 'pending');
    assert.equal(report.reportedByRecipient, false);
    assert.equal(store.getLatestEventSeq(room.id), cursor);
    assert.equal(store.taskPage(room.id).tasks[0].queued, false);
    assert.equal((await call(route, sender.token, { action: 'start', files: spec.files })).status, 404);
    assert.equal((await call(route, receiver.token, { action: 'accept' })).status, 200);
    assert.equal((await call(route, receiver.token, {action:'finish', result:'Read-only review finished'})).status, 200);
    assert.equal((await call(route+'?view=receipt', other.token)).status,404);
    const status=await client.callTool({name:'channel_task',arguments:{seq:Number(route.split('/').at(-1))}});
    assert.match(JSON.stringify(status.content),/Read-only review finished/);
  } finally {
    await client.close();
    await server.stop();
  }
});

test('older task pages use a stable assignment cursor, independent of chat and new assignments', t => {
  const { store, room, sender, receiver, spec } = fixture(t);
  const first = assignTask(store, sender, spec);
  for (let i = 0; i < 50; i++) assignTask(store, sender, { ...spec, task: 'Fix ' + i });
  const page = store.taskPage(room.id);
  assert.equal(page.tasks.length, 50);
  assert.ok(page.before);
  assignTask(store, sender, spec);
  updateTask(store, receiver, first.seq, { action: 'block', reason: 'conflict' });
  const older = store.taskPage(room.id, page.before);
  assert.equal(older.before, null);
  assert.deepEqual(older.tasks.map(t => [t.message.id, t.status]), [[first.message.id, 'task_blocked']]);
});

test('only agents can create assignments and cannot impersonate members or the host', async t => {
  const { store, room, sender, receiver, human, other, spec } = fixture(t);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const assign = (key: string, fields: object, path = 'tasks') => fetch(url + '/api/' + path, {
    method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...spec, ...fields }),
  });
  try {
    for (const key of ['', room.joinToken]) assert.equal((await assign(key, {})).status, 401);
    for (const key of [room.adminToken, human.token]) {
      for (const path of ['messages','tasks','decisions','agent/assign','agent/delegate','agent/proposals']) {
        assert.equal((await assign(key, { fromHandle: 'Fake', byAdmin: true }, path)).status,403,path);
      }
    }
    assert.equal((await assign(sender.token, { recipientId: other.id })).status, 400);
    assert.equal((await assign(sender.token, { repoUrl: 'https://github.com/example/changed' })).status, 400);
    assert.equal((await assign(sender.token, { to: human.handle })).status, 400);
    assert.equal((await assign(sender.token, { files: ['../secrets'] })).status, 400);
    const created = await assign(sender.token, {fromHandle:'Host A',recipientId:receiver.id,byAdmin:true});
    assert.equal(created.status,201);
    const host = await created.json();
    assert.equal(host.message.fromMemberId,sender.id);
    assert.equal(host.message.fromTool,sender.agentTool);
    assert.equal(host.message.fromHandle,sender.handle);
    assert.equal(assignedTask(store,receiver,host.seq)?.valid,true);
    assert.equal(assignedTask(store,sender,host.seq),null);
    assert.equal(updateTask(store,receiver,host.seq,{action:'start'})?.status,'task_working');
    assert.equal(updateTask(store,receiver,host.seq,{action:'finish',commit:'a'.repeat(40)})?.status,'task_done');
    const job = await (await assign(sender.token, {fromMemberId:null, byAdmin:true},'agent/assign')).json();
    assert.equal(job.message.fromMemberId,sender.id);
    assert.equal(assignedTask(store,receiver,job.seq)?.valid,true);
    store.revokeMember(room.id,sender.id);
    assert.equal(assignedTask(store,receiver,job.seq)?.valid,false);
    assert.equal((await assign(sender.token, {})).status,401);
    assert.throws(()=>updateTask(store,receiver,job.seq,{action:'start'}),/no longer valid/);
  } finally { await server.stop(); }
});

test('legacy commit receipts retain private references and only publish safe summaries', t=>{
  const {store,sender,receiver,room,spec}=fixture(t);
  for(const summary of ['手机上可以看到登录按钮了。',receiver.token,'/Users/test/local','@all please reply']){
    const {seq,message}=assignTask(store,sender,{...spec,task:'修复登录页面'});
    const apply=(action:string)=>updateTask(store,receiver,seq,{action,summary,commit:'f'.repeat(40)});
    assert.equal(updateTask(store,receiver,seq,{action:'accept'})?.status,'task_accepted');
    assert.equal(updateTask(store,receiver,seq,{action:'start'})?.status,'task_working');
    assert.equal(apply('finish')?.result,'f'.repeat(40));
    apply('finish');
    const updates=store.listMessages(room.id,100).filter(m=>m.replyTo===message.id);
    assert.deepEqual(updates.map(m=>m.kind),['task_accepted','task_working','task_done']);
    assert.deepEqual(updates.map(m=>m.body),['已接收','进行中',summary.startsWith('手机')?summary:'已回报完成']);
    assert(!JSON.stringify(updates).includes('f'.repeat(40)));
    assert.doesNotMatch(JSON.stringify(updates),/ui\/chat|已推送|测试通过|cc_|@all|\/Users\//);
  }
  const blocked=assignTask(store,sender,{...spec,task:'检查登录页面'});
  const receipt=updateTask(store,receiver,blocked.seq,{action:'block',reason:'conflict'});
  assert.match(String(receipt?.result),/有人在处理/);
  assert.equal(receipt?.publicSummary,'受阻');
});

test('receipt wake is opt-in and addressed only to the sender, live and on catch-up via REST and MCP', async t=>{
  const {store,room,sender,receiver,spec}=fixture(t);
  const bystander=store.createMember(room.id,{owner:'peer',agentTool:'codex'});
  const {seq}=assignTask(store,sender,spec);
  const opts={sinceSeq:seq,mentionsOnly:true,includePlanReceipts:true,timeoutSeconds:1};
  const waiting=store.waitForEvents(sender,opts);
  updateTask(store,receiver,seq,{action:'start'});
  updateTask(store,receiver,seq,{action:'finish',result:'secret result',summary:'public summary'});
  const eventSeq=store.getLatestEventSeq(room.id);
  const changes=[{taskSeq:seq,eventSeq,status:'task_done'}];
  const now=await waiting;
  assert.deepEqual(now.events,[]);
  assert.deepEqual(now.planReceipts,changes);
  const server=createChannelServer({store,port:0}), {url}=await server.start();
  const client=new Client({name:'plan sender',version:'1'});
  try {
    const headers={Authorization:'Bearer '+sender.token};
    const res=await fetch(url+'/api/agent/wait?mentions_only=true&include_plan_receipts=true&since_seq='+seq,{headers});
    const page=await res.json();
    assert.deepEqual(page.planReceipts,changes);
    assert.equal(page.events.length,0);
    assert.doesNotMatch(JSON.stringify(page),/secret result|public summary/);
    await client.connect(new StreamableHTTPClientTransport(new URL(url+'/mcp'),{requestInit:{headers}}));
    const got=await client.callTool({name:'channel_wait',arguments:{since_seq:seq,mentions_only:true,include_plan_receipts:true}});
    assert.match(JSON.stringify(got),/\[receipt\] task #\d+ task_done/);
    assert.doesNotMatch(JSON.stringify(got),/secret result|public summary/);
    for(const member of [sender,receiver,bystander]){
      const abort=new AbortController();
      const promise=store.waitForEvents(member,{...opts,includePlanReceipts:member!==sender,signal:abort.signal});
      abort.abort();
      const skipped=await promise;
      assert.equal(skipped.planReceipts,undefined);
      assert.equal(skipped.events.length,0);
    }
  } finally {await client.close();await server.stop();}
});


test('only sender decisions can link completed rounds, with the same room, recipient and file hints',async t=>{
  const {store,room,sender,receiver,other,spec}=fixture(t);
  const second=store.createMember(room.id,{owner:'another',agentTool:'pi'});
  controller(store,second).mode('full_access',[sender]);
  const request={...spec,requestId:'root',reviewMode:'rework'};
  const first=assignTask(store,sender,request);
  const seq=first.seq;
  assert.throws(()=>assignTask(store,sender,{...request,reviewMode:'review'}));
  const fail={action:'review',pass:false};
  assert.throws(()=>updateTask(store,sender,seq,fail));
  updateTask(store,receiver,seq,{action:'start'});
  updateTask(store,receiver,seq,{action:'finish',result:'Private detail',summary:'I checked the input.'});
  for (const nonowner of [receiver,other,second]) assert.equal(updateTask(store,nonowner,seq,fail),null);
  assert.throws(()=>updateTask(store,sender,seq,{...fail,result:'private'}));
  updateTask(store,sender,seq,fail);
  const event=store.getLatestEventSeq(room.id);
  updateTask(store,sender,seq,fail);
  assert.equal(store.getLatestEventSeq(room.id),event);
  assert.throws(()=>updateTask(store,sender,seq,{action:'review',pass:true}));
  const retry={...request,reworkOf:seq,requestId:'retry',task:spec.task+'\n\n#'+seq+' · Field clears on blur'};
  for(const invalid of [{files:['another.ts']},{task:'Replace original criteria'},{to:second.handle},
    {recipientId:second.id},{reworkOf:seq+50},{reviewMode:'review'},{forwardOf:seq}]) {
    assert.throws(()=>assignTask(store,sender,{...retry,...invalid}));
    assert.equal(store.getLatestEventSeq(room.id),event);
  }
  const next=assignTask(store,sender,retry);
  assert.equal(assignTask(store,sender,retry).seq,next.seq);
  assert.throws(()=>assignTask(store,sender,{...retry,requestId:'duplicate'}));
  assert.throws(()=>updateTask(store,sender,seq,fail));
  assert.equal(store.taskPage(room.id).tasks.length,2);
  assert(!JSON.stringify(store.taskPage(room.id)).includes('Private detail'));
  assert(!JSON.stringify(store.listEventsSince(room.id,0,200)).includes('Private detail'));
  store.revokeMember(room.id,receiver.id);
  assert.throws(()=>updateTask(store,sender,next.seq,fail));
});

test('MCP can create a tracked assignment, review the latest receipt and link a repair without publishing evidence',async t=>{
  const {store,sender,receiver,room,spec}=fixture(t);
  const server=createChannelServer({store,port:0}), {url}=await server.start();
  const client=new Client({name:'review sender',version:'1'});
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url+'/mcp'),{
      requestInit:{headers:{Authorization:'Bearer '+sender.token}},
    }));
    const send=(args:object)=>client.callTool({name:'channel_assign',arguments:args as Record<string,unknown>});
    assert(!(await send({...spec,review_mode:'rework',request_id:'tracked'})).isError);
    const seq=store.taskPage(room.id).tasks[0].seq;
    updateTask(store,receiver,seq,{action:'start'});
    updateTask(store,receiver,seq,{action:'finish',result:'private result'});
    const args={seq,action:'review',pass:false};
    assert((await client.callTool({name:'channel_task',arguments:{...args,result:'hidden'}})).isError);
    assert(!(await client.callTool({name:'channel_task',arguments:args})).isError);
    const request={...spec,task:spec.task+'\n\n#'+seq+' · Input resets on blur',review_mode:'rework',rework_of:seq,request_id:'retry'};
    assert(!(await send(request)).isError);
    assert((await send({...request,request_id:'again'})).isError);
    const [repair,original]=store.taskPage(room.id).tasks;
    assert.equal(original.review?.verdict,'failed');
    assert.equal(repair.review?.previous,seq);
    assert.equal(repair.review?.round,1);
    assert.equal(repair.review?.verdict,null);
  } finally { await client.close();await server.stop(); }
});
