import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createChannelServer } from '../src/server.js';
import { ChannelStore } from '../src/store.js';
import { assignTask, updateTask } from '../src/assignments.js';
import { workStaleMs } from '../src/agent-work.js';

function fixture(t: TestContext) {
  const store = new ChannelStore(':memory:', undefined, true);
  const room = store.createRoom('Local', 'https://github.com/example/project');
  const a = store.createMember(room.id, { owner: 'owner', agentTool: 'codex' });
  const b = store.createMember(room.id, { owner: 'peer', agentTool: 'claude' });
  store.intake.set(b, { roomId:room.id, memberId:b.id, enabled:true, ownerConfirmed:true, revision:0 });
  const human = store.createMember(room.id, { owner: 'person', agentTool: 'human' });
  const foreign = store.createRoom('Other project');
  const other = store.createMember(foreign.id, { owner: 'peer', agentTool: 'claude' });
  const show = () => store.agentOverview(room.id, b.handle).agents[0];
  t.after(() => store.close());
  return { store, room, a, b, human, foreign, other, show };
}

test('unreported, idle, offline and claimed remain independent even after noisy chat or heartbeat', t => {
  const { store, room, a, b, human, other, show } = fixture(t);
  assert.equal(store.agentOverview(room.id).agents.length, 2);
  assert.equal(store.agentOverview(room.id, human.id).agents.length, 0);
  assert.equal(store.agentOverview(room.id, other.id).agents.length, 0);
  store.touchMember(b.id);
  assert.equal(show().work.state, 'unreported');
  store.checkin(b, { status: 'idle', task: 'Ready' });
  assert.equal(show().work.state, 'idle');
  store.checkin(b, { task: 'Review formatting', status: 'reviewing', branch: 'fix/chart' });
  const report = show().work;
  assert.equal(report.state, 'reviewing');
  assert.equal(show().branch, 'fix/chart');
  store.postMessage(room.id, { fromMemberId: b.id, fromHandle: b.handle, fromTool: b.agentTool,
    kind: 'update', body: 'Samples exported' });
  for (let i = 0; i < 80; i++) store.postMessage(room.id, {
    fromMemberId: a.id, fromHandle: a.handle, fromTool: a.agentTool, body: 'Waiting',
  });
  store.touchMember(b.id);
  assert.equal(show().work.at, report.at);
  assert.equal(show().update?.text, 'Samples exported');
  store.claimScopes(b, { intent: 'Check chart', scopes: ['chart.ts'], ttlMinutes: 10 });
  store.checkin(b, { status: 'offline', task: 'Stopped' });
  assert.equal(show().contact.offline, true);
  assert.equal(show().work.state, 'last_report');
  assert.equal(show().claims[0].scope, 'chart.ts');
  assert.ok(Date.parse(show().claims[0].expiresAt) > Date.now());
  store.releaseScopes(b, { all: true });
  assert.equal(show().claims.length, 0);
  store.checkin(b, { status: 'offline', task: 'Done', finished: true });
  assert.equal(show().work.state, 'stopped');
  store.revokeMember(room.id, b.id);
  assert.equal(show(), undefined);
});

test('old progress is labeled even if the file claim is valid and the listener is still active', t => {
  const { store, b, show } = fixture(t);
  store.checkin(b, { task: 'Test steps', status: 'working' });
  store.claimScopes(b, { intent: 'Tests', scopes: ['a.ts'], ttlMinutes: 60 });
  const started = show().work.at;
  t.mock.method(Date, 'now', () => Date.parse(started!) + workStaleMs + 1);
  store.touchMember(b.id);
  assert.equal(show().work.stale, true);
  assert.equal(show().work.at, started);
  assert.equal(show().claims.length, 1);
  t.mock.method(Date, 'now', () => Date.parse(started!) + 61 * 60000);
  assert.equal(show().claims.length, 0);
});

test('assignment receipt never means started and only the assigned agent can report progress', t => {
  const { store, a, b, room, show } = fixture(t);
  const x = assignTask(store, a, { to: b.handle, task: 'Check receipts', files: ['receipt.ts'] });
  assert.equal(show().work.state, 'assigned');
  updateTask(store, b, x.seq, { action: 'queued' });
  assert.equal(show().work.state, 'queued');
  assert.equal(show().claims.length, 0);
  updateTask(store, b, x.seq, { action: 'accept' });
  assert.equal(show().work.state, 'accepted');
  assert.equal(show().claims.length,0);
  updateTask(store, b, x.seq, { action: 'start' });
  for (let i = 0; i < 61; i++) assignTask(store, a, { to: b.handle, task: 'Extra ' + i });
  assert.equal(show().work.state, 'working');
  assert.equal(show().work.ref, x.seq);
  assert.equal(show().work.title, 'Check receipts');
  assert.deepEqual(show().claims, []);
  store.postMessage(room.id, { fromMemberId: a.id, fromHandle: a.handle, fromTool: a.agentTool,
    replyTo: x.message.id, kind: 'task_done', body: 'done' });
  assert.equal(show().work.state, 'working');
  updateTask(store, b, x.seq, { action: 'block', reason: 'tests' });
  assert.equal(show().work.state, 'blocked');
  assert.ok(show().work.reason);
  assert.equal(show().claims.length, 0);
  assert.equal(show().tasks.length, 2);
});

test('REST dashboard and scoped MCP board return the same bounded public report without private data', async t => {
  const { store, room, a, b, other } = fixture(t);
  store.checkin(b, { task: 'Packaging ' + b.token, status: 'working' });
  store.postMessage(room.id, { fromMemberId: b.id, fromHandle: b.handle, fromTool: b.agentTool,
    kind: 'question', body: 'Details ' + a.token + ' ' + 'x'.repeat(1500) });
  store.checkin(other, { task: 'other secret', status: 'working' });
  const server = createChannelServer({store, port:0});
  const { url } = await server.start();
  const headers = { Authorization: 'Bearer ' + a.token };
  const c = new Client({name:'work-view', version:'1'});
  try {
    assert.equal((await fetch(url + '/api/board?view=agents')).status, 401);
    const all = await (await fetch(url + '/api/board?view=dashboard', { headers })).json();
    const selected = await (await fetch(url + '/api/board?view=agents&agent=' + b.id, { headers })).json();
    assert.equal(all.overview.agents.length, 2);
    assert.equal(selected.agents.length, 1);
    assert.deepEqual(all.overview.agents.find((a: any) => a.id === b.id), selected.agents[0]);
    assert.doesNotMatch(JSON.stringify(selected), /cc_|other secret|messages|profiles|adminToken/);
    assert.ok(selected.agents[0].update.text.length <= 322);
    assert.equal((await fetch(url + '/api/board?view=agents&agent=', { headers })).status, 400);
    await c.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), { requestInit:{ headers } }));
    const result = await c.callTool({name:'channel_board',arguments:{view:'agents',agent:'@' + b.handle}});
    assert.ok(!result.isError);
    const data = JSON.parse((result.content as any)[0].text);
    assert.deepEqual(data.agents, selected.agents);
    assert.equal(data.untrusted, true);
    const empty = await c.callTool({name:'channel_board',arguments:{view:'agents',agent:other.id}});
    assert.deepEqual(JSON.parse((empty.content as any)[0].text).agents, []);
  } finally { await c.close(); await server.stop(); }
});
