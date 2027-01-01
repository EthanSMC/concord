import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { Readable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';
import { assignTask, assignedTask, submitTask, taskReceipt, updateTask } from '../src/assignments.js';
import { controller } from './task-policy-fixture.js';
import { run } from '../scripts/connect.mjs';

function setup(t: TestContext) {
  const store = new ChannelStore(':memory:', undefined, true);
  t.after(() => store.close());
  const room = store.createRoom('Test', 'https://github.com/example/room');
  const create = (owner: string) => store.createMember(room.id, { owner, agentTool: 'codex' });
  const mbp = create('mbp'),
    mini = create('mini'),
    watcher = create('qa');
  const device = controller(store, mini);
  const send = (id: string, goal = 'Verify ownership', who = mbp, files: string[] = []) =>
    assignTask(store, who, { to: mini.handle, recipientId: mini.id, task: goal, requestId: id, files });
  return { store, room, mbp, mini, watcher, device, send, create };
}

test('chat only, single approval, timed exact-scope grant, expiration and independent owner revocation', t => {
  const { store, room, mbp, mini, device, send, watcher } = setup(t);
  assert.equal(store.intake.status(mini).mode, 'chat_only');
  assert.throws(() => send('off'), /not_accepting_tasks/);
  const message = store.postMessage(room.id, {
    fromMemberId: mbp.id,
    fromHandle: mbp.handle,
    fromTool: mbp.agentTool,
    body: '@' + mini.handle + ' Full Access',
    toHandle: mini.handle,
  });
  assert(message.id && !store.intake.status(mini).enabled);
  assert.throws(() =>
    store.intake.set(mini, {
      roomId: room.id,
      memberId: mini.id,
      enabled: true,
      mode: 'full_access',
      trusted: mbp.id,
      ownerConfirmed: true,
      revision: 0,
    })
  );
  device.mode('request_permission');
  const a = send('one');
  assert.equal(a.receipt?.permission, 'waiting');
  assert.throws(() => updateTask(store, mini, a.seq, { action: 'accept' }), /owner_permission_required/);
  assert.throws(() => store.permissions.decide(watcher, device.choose(a.seq, 'once')));
  const permit = device.choose(a.seq, 'once');
  assert.throws(() => store.permissions.decide(mini, { ...permit, action: 'allow', minutes: 20 }));
  store.permissions.decide(mini, permit);
  assert.throws(() => store.permissions.decide(mini, permit), /stale_task_decision/);
  assert.equal(send('one').receipt?.permission, 'allowed');
  updateTask(store, mini, a.seq, { action: 'start' });
  updateTask(store, mini, a.seq, { action: 'finish', result: 'Verified' });
  const b = send('two');
  assert.equal(b.receipt?.permission, 'waiting');
  const end = device.decide(b.seq, 'allow', 1).expiresAt!;
  const c = send('three');
  assert.equal(c.receipt?.permission, 'allowed');
  assert.equal(send('four', 'Verify exact owner').receipt?.permission, 'waiting');
  assert.equal(send('five', 'Verify ownership', watcher).receipt?.permission, 'waiting');
  assert.equal(send('six', 'Verify ownership', mbp, ['README.md']).receipt?.permission, 'waiting');
  updateTask(store, mini, c.seq, { action: 'accept' });
  device.decide(b.seq, 'revoke');
  assert.equal(taskReceipt(store, mbp, c.seq)?.permission, 'stopped');
  assert.throws(() => store.permissions.check(mini, c.seq, 'check'));
  assert.equal(send('seven').receipt?.permission, 'waiting');
  const d = send('eight', 'Run checks');
  const expiry = device.decide(d.seq, 'allow', 1).expiresAt!;
  assert(expiry >= end);
  t.mock.method(Date, 'now', () => expiry);
  assert.equal(taskReceipt(store, mbp, d.seq)?.permission, 'stopped');
  assert.throws(() => updateTask(store, mini, d.seq, { action: 'start' }));
  assert.equal(send('nine', 'Run checks').receipt?.permission, 'waiting');
});

test('full access honors verified senders only, no operation allowlist, cancellation wins over late approval and replay', t => {
  const { store, room, mini, mbp, watcher, send, device, create } = setup(t);
  device.mode('request_permission');
  const draft = send('draft');
  const stale = device.choose(draft.seq, 'once');
  assert.throws(() => store.permissions.cancel(watcher, draft.seq));
  assert.equal(store.permissions.cancel(mbp, draft.seq).state, 'cancelled');
  assert.throws(() => store.permissions.decide(mini, stale));
  assert.equal(send('draft').receipt?.permission, 'cancelled');
  device.mode('full_access', [mbp]);
  const a = send('release', 'Sign and release a test artifact');
  assert.equal(a.receipt?.permission, 'allowed');
  assert.equal(send('release', 'Sign and release a test artifact').seq, a.seq);
  assert.throws(() => send('release', 'Changed goal'), /different task/);
  assert.throws(() => send('release', 'Sign and release a test artifact', mbp, ['other']), /different task/);
  assert.throws(() => send('untrusted', 'Sign', watcher), /sender_not_trusted/);
  const later = create('later');
  assert.throws(() => send('later', 'Sign', later), /sender_not_trusted/);
  assert.equal(updateTask(store, mini, a.seq, { action: 'start' })?.status, 'task_working');
  assert.throws(() => store.permissions.cancel(mbp, a.seq), /already_started/);
  assert.equal(store.permissions.check(mini, a.seq, 'begin', 'upload').execute, true);
  assert.equal(store.permissions.check(mini, a.seq, 'begin', 'upload').state, 'unknown');
  assert.equal(store.permissions.check(mini, a.seq, 'begin', 'upload').execute, false);
  assert.throws(() => store.permissions.check(mini, a.seq, 'begin', 'publish'), /reconcile_required/);
  assert.throws(() => updateTask(store, mini, a.seq, { action: 'finish', result: 'premature' }), /reconcile_required/);
  store.permissions.check(mini, a.seq, 'resolve', 'upload', 'unknown');
  device.mode('chat_only');
  assert.throws(() => store.permissions.check(mini, a.seq, 'resolve', 'upload', 'done'));
  device.mode('full_access', [mbp]);
  assert.equal(taskReceipt(store, mbp, a.seq)?.permission, 'stopped');
  assert.throws(() => store.permissions.check(mini, a.seq, 'begin', 'publish'));
  device.decide(a.seq, 'resume');
  assert.equal(store.permissions.check(mini, a.seq, 'begin', 'upload').execute, false);
  store.permissions.check(mini, a.seq, 'resolve', 'upload', 'done');
  assert.equal(store.permissions.check(mini, a.seq, 'begin', 'upload').state, 'done');
  assert.throws(() => store.permissions.check(mini, a.seq, 'begin', 'publish'), /resume_task_first/);
  updateTask(store, mini, a.seq, { action: 'start' });
  assert.equal(store.permissions.check(mini, a.seq, 'begin', 'publish').execute, true);
  store.permissions.check(mini, a.seq, 'resolve', 'publish', 'done');
  updateTask(store, mini, a.seq, { action: 'start' });
  updateTask(store, mini, a.seq, { action: 'finish', result: 'Dry run' });
  assert.equal(send('release', 'Sign and release a test artifact').receipt?.result, 'Dry run');
  assert.equal(store.taskPage(room.id).tasks.length, 2);
  assert.equal(store.observe(watcher, 0, a.seq).items.filter(x => x.kind === 'task_done').length, 1);
});

test('forwarding cannot launder an untrusted origin; revoking an ancestor blocks effects', t => {
  const { store, mini, mbp, watcher, send, device } = setup(t);
  const middle = controller(store, mbp);
  middle.mode('full_access', [watcher]);
  device.mode('full_access', [mbp]);
  const first = assignTask(store, watcher, { to: mbp.handle, task: 'Check release' });
  const forward = () => assignTask(store, mbp, { to: mini.handle, task: 'Check release', forwardOf: first.seq });
  assert.throws(forward, /invalid_origin/);
  updateTask(store, mbp, first.seq, { action: 'accept' });
  assert.throws(forward, /sender_not_trusted/);
  device.mode('full_access', [mbp, watcher]);
  const second = forward();
  assert.deepEqual(assignedTask(store, mini, second.seq)?.permission?.origin, [mbp.id, watcher.id]);
  updateTask(store, mini, second.seq, { action: 'start' });
  middle.mode('chat_only');
  assert.throws(() => store.permissions.check(mini, second.seq, 'begin', 'send'));
  assert.equal(taskReceipt(store, mbp, second.seq)?.permission, 'stopped');
  assert.throws(
    () => assignTask(store, mbp, { to: mini.handle, task: 'Test', forwardOf: 987654321 }),
    /invalid_origin/
  );
  assert.equal(send('direct').receipt?.permission, 'allowed');
});

test('room observer reads messages, goals, progress and public results through independent REST, CLI and MCP cursors', async t => {
  const { store, mini, mbp, room, watcher, send, device } = setup(t);
  device.mode('full_access', [mbp]);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const client = new Client({ name: 'reader', version: '1' });
  const home = mkdtempSync(join(tmpdir(), 'concord-read-'));
  try {
    const call = (token: string, route: string, body?: object) =>
      fetch(url + '/api/' + route, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      });
    const joined = await run(
      ['join', 'codex', room.id, '--identity', 'later'],
      { CONCORD_LISTEN: '0', CONCORD_JOIN_KEY: room.joinToken },
      home,
      url
    );
    const cursor = store.getLatestEventSeq(room.id);
    const note = store.postMessage(room.id, {
      fromMemberId: mbp.id,
      fromHandle: mbp.handle,
      fromTool: mbp.agentTool,
      body: '@' + mini.handle + ' Focus on API',
      toHandle: mini.handle,
    });
    const task = send('visible', 'Review API', mbp, ['internal-plan.md']);
    assert(!store.getMention(watcher, cursor + 1));
    assert.equal(store.getMention(mini, cursor + 1)?.message.id, note.id);
    assert.equal(updateTask(store, watcher, task.seq, { action: 'start' }), null);
    assert.throws(() => store.permissions.check(watcher, task.seq, 'check'));
    assert.throws(() => store.permissions.cancel(watcher, task.seq));
    updateTask(store, mini, task.seq, { action: 'accept' });
    updateTask(store, mini, task.seq, { action: 'start' });
    assert.throws(() => updateTask(store, mini, task.seq, { action: 'finish', result: mbp.token }));
    updateTask(store, mini, task.seq, { action: 'finish', result: 'Test build 14 passed', summary: 'Public report' });
    const page = await (await call(watcher.token, 'agent/observe?after=' + cursor)).json();
    assert(page.readOnly && page.untrusted);
    assert.deepEqual(
      page.items.map((i: any) => i.body),
      [note.body, 'Review API', '已接收', '进行中', 'Public report']
    );
    assert(page.items.slice(1).every((item: any) => item.task === task.seq));
    assert(!JSON.stringify(page).includes('internal-plan.md'));
    assert(!JSON.stringify(page).includes('Test build 14'));
    for (const value of ['deliveryKey', 'public_key', 'ownerConfirmed', mini.token, room.adminToken])
      assert(!JSON.stringify(page).includes(value));
    assert.deepEqual(store.observe(watcher, page.next).items, []);
    assert.equal(store.getMention(mini, cursor + 1)?.message.id, note.id);
    const cli = await run(['observe', joined.session, String(cursor), '--task', String(task.seq)], {}, home, url);
    assert.deepEqual(cli.items, page.items.slice(1));
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + watcher.token } },
      })
    );
    const reply = await client.callTool({ name: 'channel_observe', arguments: { after: cursor } });
    assert.deepEqual(JSON.parse(reply.content[0].text), page);
    assert.equal((await call(watcher.token, 'agent/tasks/' + task.seq)).status, 404);
    assert.equal((await call(room.adminToken, 'agent/observe')).status, 403);
    for (let i = 0; i < 103; i++)
      store.postMessage(room.id, { fromHandle: 'reader', fromTool: 'human', body: 'note ' + i });
    const more = store.observe(watcher, page.next);
    assert(more.hasMore && more.items.length === 100);
    assert.equal(store.observe(watcher, more.next).items.length, 3);
    store.revokeMember(room.id, watcher.id);
    assert.equal((await call(watcher.token, 'agent/observe')).status, 401);
    assert.throws(() => store.observe(watcher, 0));
  } finally {
    await client.close();
    await server.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test('private CLI controls support all modes; neither another chat nor a text mention can approve work', async t => {
  const root = mkdtempSync(join(tmpdir(), 'intake-private-'));
  const store = new ChannelStore(':memory:', undefined, true);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const room = store.createRoom('MBP + mini');
  const env = { CODEX_THREAD_ID: randomUUID(), CONCORD_LISTEN: '0', CONCORD_JOIN_KEY: room.joinToken };
  const peerEnv = { ...env, CODEX_THREAD_ID: randomUUID() };
  const cli = (args: string[], e = env, text = '') => run(args, e, root, url, Readable.from([text]));
  try {
    const first = await cli(['join', 'codex', room.id, '--identity', 'later']);
    const second = await cli(['join', 'codex', room.id, '--identity', 'later'], peerEnv);
    const id = first.session,
      from = second.session;
    const post = (task: string, key?: string) =>
      cli(['assign', from, first.handle, task, ...(key ? ['--request-id', key] : [])], peerEnv);
    const act = (seq: number, action: string, ...args: string[]) => cli(['task', id, String(seq), action, ...args]);
    const decide = (seq: number, ...args: string[]) => cli(['task-decision', id, String(seq), ...args]);
    assert.equal((await cli(['task-mode', id])).mode, 'chat_only');
    assert.equal((await post('Run a test')).state, 'not_accepting_tasks');
    await assert.rejects(cli(['task-mode', id, 'full_access', from], peerEnv));
    await assert.rejects(cli(['task-mode', id, 'full_access', 'all']));
    assert.equal((await cli(['task-mode', id, 'request_permission'])).mode, 'request_permission');
    const ask = await post('Verify test credentials');
    assert.equal(ask.receipt.permission, 'waiting');
    const retry = await post('Verify test credentials');
    assert(retry.reused && ask.seq === retry.seq && ask.requestId === retry.requestId);
    assert.equal((await act(ask.seq, 'accept')).status, 'waiting');
    const review = await decide(ask.seq);
    assert.equal(review.sender, from);
    assert.deepEqual((await act(ask.seq, 'read')).ownerPrompt.choices, ['仅本次', '限时允许', '拒绝']);
    await assert.rejects(cli(['task-decision', id, String(ask.seq), 'once'], peerEnv));
    assert.equal((await decide(ask.seq, 'allow', '10')).state, 'allowed');
    // A server that predates separated summaries would echo result into the room.
    const original = globalThis.fetch;
    const legacy = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(init.method, 'GET', 'No structured receipt may be posted after a legacy read');
      const response = await original(url, init);
      const task = await response.json();
      delete task.receiptFormat;
      return Response.json(task);
    });
    try {
      await assert.rejects(cli(['task', id, String(ask.seq), 'start', '--json'], env,
        JSON.stringify({ result: 'Participant note', summary: 'Review started' })), /server upgrade/);
      assert.equal(legacy.mock.callCount(), 1);
    } finally {
      legacy.mock.restore();
    }
    assert.equal((await act(ask.seq, 'start')).status, 'task_working');
    assert.equal((await act(ask.seq, 'begin', 'step1')).execute, true);
    assert.equal((await act(ask.seq, 'begin', 'step1')).execute, false);
    await act(ask.seq, 'resolve', 'step1', 'done');
    const done = await cli(['task', id, String(ask.seq), 'finish','--json'], env,
      JSON.stringify({result:'Synthetic identity matched fixture 19',summary:'Verified test identity'}));
    assert.equal(done.result, 'Synthetic identity matched fixture 19');
    assert.equal(done.status, 'task_done');
    const another = await post('Verify test credentials', 'second-run');
    assert.equal(another.receipt.permission, 'allowed');
    assert.equal((await decide(ask.seq, 'revoke')).state, 'revoked');
    assert.equal((await act(another.seq, 'check')).status, 'stopped');
    assert.equal((await cli(['task-mode', id, 'full_access', from])).mode, 'full_access');
    const job = await post('Sign a temporary file');
    assert.equal(job.receipt.permission, 'allowed');
    const x = await cli(['task', from, String(job.seq), 'cancel'], peerEnv);
    assert.equal(x.state, 'cancelled');
    const all = await cli(['observe', from, '0', '--task', String(ask.seq)], peerEnv);
    assert(all.items.some((item: any) => item.body === 'Verified test identity'));
    assert(!JSON.stringify(all.items).includes('fixture 19'));
    const secret = JSON.parse(readFileSync(first.sessionFile, 'utf8')).taskControl.secret;
    assert(!JSON.stringify(all).includes(secret));
    const open = await cli(['task-mode', id, 'full_access', '--except']);
    assert.deepEqual(open.excluded, []);
    const anotherRequest = await post('Room-wide test', 'room-open');
    assert.equal(anotherRequest.receipt.permission, 'allowed');
    assert.equal((await act(anotherRequest.seq, 'accept')).status, 'task_accepted');
    const deny = await cli(['task-mode', id, 'full_access', '--except', from]);
    assert.deepEqual(deny.excluded, [from]);
    await assert.rejects(post('Blocked test', 'blocked-after-mode'));
    assert.equal(taskReceipt(store, store.getMemberById(from)!, anotherRequest.seq)?.permission, 'stopped');
    assert.equal((await cli(['task-mode', id, 'chat_only'])).tasksEnabled, false);
  } finally {
    await server.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('MCP checks and cancels respect the exact task actor, including a lost submit acknowledgement', async t => {
  const { store, mini, mbp, watcher, device } = setup(t);
  device.mode('full_access', [mbp]);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const clients: Client[] = [];
  async function endpoint(token: string) {
    const client = new Client({ name: 'test', version: '1' });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      })
    );
    return async (name: string, args: object) => client.callTool({ name, arguments: args });
  }
  try {
    const sender = await endpoint(mbp.token),
      target = await endpoint(mini.token),
      peer = await endpoint(watcher.token);
    const spec = { to: mini.handle, task: 'Check the status' };
    const a = await sender('channel_assign', spec);
    const seq = Number(a.content[0].text.match(/#(\d+)/)[1]);
    const copy = await sender('channel_assign', spec);
    assert(copy.content[0].text.includes('Existing request'));
    assert((await peer('channel_task', { seq, action: 'cancel' })).isError);
    assert(!(await target('channel_task', { seq, action: 'accept' })).isError);
    assert((await sender('channel_task', { seq, action: 'cancel' })).isError);
    const call = async (action: string) =>
      JSON.parse((await target('channel_task', { seq, action, step: 'demo' })).content[0].text);
    assert((await call('check')).allowed);
    assert((await call('begin')).execute);
    assert(!(await call('begin')).execute);
    device.mode('chat_only');
    assert((await target('channel_task', { seq, action: 'check' })).isError);
  } finally {
    for (const c of clients) await c.close();
    await server.stop();
  }
});

test('room-wide Full Access lets new full members assign, blocks listed identities and never widens an old policy', t => {
  const { store, mini, mbp, watcher, device, room, send, create } = setup(t);
  const visitor = store.createMember(room.id, { owner: 'person', agentTool: 'human' });
  const outside = store.createMember(store.createRoom('Other').id, { owner: 'peer', agentTool: 'codex' });
  device.mode('full_access', [mbp]);
  const later = create('later');
  assert.throws(() => send('new', 'Review', later), /sender_not_trusted/);
  assert.equal(store.intake.status(mini).excluded, undefined);
  assert.throws(() => device.except([outside]), /invalid_trusted_senders/);
  assert.throws(() => device.except([visitor]), /invalid_trusted_senders/);
  assert.throws(() => device.except([mini]), /invalid_trusted_senders/);
  assert.throws(() => device.except([mbp, mbp]), /invalid_trusted_senders/);
  const open = device.except([watcher]);
  assert.deepEqual(open.excluded, [watcher.id]);
  assert.deepEqual(open.trusted, []);
  assert.throws(() => send('blocked', 'Review', watcher), /sender_not_trusted/);
  const current = send('new', 'Review', later);
  assert.equal(current.receipt?.permission, 'allowed');
  const future = create('future');
  const task = send('future', 'New request', future);
  assert.equal(task.receipt?.permission, 'allowed');
  updateTask(store, mini, task.seq, { action: 'accept' });
  device.except([future]);
  assert.throws(() => store.permissions.check(mini, task.seq, 'begin', 'test'));
  assert.throws(() => send('blocked-future', 'New request', future), /sender_not_trusted/);
  const status = store.intake.policy(room.id, mini.id);
  assert(!store.intake.permits(room.id, mini.id, visitor.id, status));
  assert(!store.intake.permits(room.id, mini.id, outside.id, status));
  assert(!store.intake.permits(room.id, mini.id, mini.id, status));
  device.except();
  assert.equal(taskReceipt(store, future, task.seq)?.permission, 'stopped');
  assert.equal(send('newer', 'New request', future).receipt?.permission, 'allowed');
  device.mode('chat_only');
  assert.equal(store.intake.status(mini).excluded, undefined);
  assert.throws(() => send('closed'), /not_accepting_tasks/);
});

test('a blocked sender cannot route work through an eligible peer', t => {
  const { store, room, mbp, mini, watcher, device } = setup(t);
  const middle = controller(store, mbp);
  middle.except();
  device.except([watcher]);
  const original = assignTask(store, watcher, { to: mbp.handle, task: 'Run tests', requestId: 'first' });
  updateTask(store, mbp, original.seq, { action: 'start' });
  const forward = () =>
    assignTask(store, mbp, { to: mini.handle, task: 'Run tests', requestId: 'second', forwardOf: original.seq });
  assert.throws(forward, /sender_not_trusted/);
  device.except();
  const child = forward();
  assert.equal(child.receipt?.permission, 'allowed');
  assert(store.intake.allowed(room.id, mini.id, child.seq));
  device.except([watcher]);
  assert.throws(() => store.permissions.check(mini, child.seq, 'check'));
});

test('MCP and REST agree on a specific pause, replacement evidence, sender identity, authority and closure',async t=>{
  const { store, mini, mbp, room, watcher, send, device } = setup(t);
  device.mode('full_access',[mbp]);
  const server = createChannelServer({store,port:0});
  const {url}=await server.start();
  const peer=async(token:string)=>{
    const client=new Client({name:'handoff',version:'1'});
    await client.connect(new StreamableHTTPClientTransport(new URL(url+'/mcp'),{
      requestInit:{headers:{Authorization:'Bearer '+token}}}));
    return client;
  };
  const worker=await peer(mini.token), lead=await peer(mbp.token);
  try{
    const {seq}=send('review-cross-protocol');
    const action=async(c:typeof worker,action:string,input={})=>{
      const data=await c.callTool({name:'channel_task',arguments:{action,seq,...input}});
      assert(!data.isError,data.content[0].text);
      return JSON.parse(data.content[0].text);
    };
    const read=(token:string,view:string)=>fetch(url+'/api/agent/tasks/'+seq+'?view='+view,{
      headers:{Authorization:'Bearer '+token}});
    const pause=await action(worker,'block',{summary:'Waiting for the matching run',recheckMinutes:2});
    assert(pause.recheck.dueAt>Date.now());
    assert.equal((await read(watcher.token,'context')).status,404);
    store.postMessage(room.id,{fromHandle:watcher.handle,fromMemberId:watcher.id,fromTool:watcher.agentTool,
      body:'A parallel attempt passed.'});
    const view=await action(worker,'context');
    assert.equal(view.block,pause.block);
    const evidence=view.recent.at(-1).event;
    const closure=await action(worker,'request_close',{summary:'Verified the separate result',evidence,block:view.block});
    const request=closure.closure.event;
    assert.equal(closure.closure.state,'requested');
    assert.equal((await (await read(mbp.token,'context')).json()).evidence.event,evidence);
    assert.equal((await action(lead,'close',{request,summary:'Independently checked the result'})).permission,'closed');
    assert.equal((await (await read(mini.token,'receipt')).json()).closure.state,'resolved');
  }finally{await worker.close();await lead.close();await server.stop();}
});
