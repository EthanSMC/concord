import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { assignTask, assignedTask, publicTaskSummary, updateTask } from '../src/assignments.js';
import { publicTaskSummary as clientSummary } from '../scripts/connect.mjs';
import { createChannelServer } from '../src/server.js';
import { ChannelStore } from '../src/store.js';

function fixture(t: TestContext) {
  const store = new ChannelStore(':memory:', undefined, true);
  const room = store.createRoom('Project', 'https://github.com/example/project');
  const sender = store.createMember(room.id, { owner: 'Alex', agentTool: 'codex' });
  const receiver = store.createMember(room.id, { owner: 'Li', agentTool: 'codex' });
  const human = store.createMember(room.id, { owner: 'Sam', agentTool: 'human' });
  const other = store.createMember(store.createRoom('Other').id, { owner: 'Li', agentTool: 'codex' });
  const spec = { to: receiver.handle, task: 'Test the input field', files: ['ui/chat.ts'] };
  t.after(() => store.close());
  return { store, room, sender, receiver, human, other, spec };
}

test('only short public prose goes into a completion reply, with identical client and server checks', () => {
  for (const check of [clientSummary, publicTaskSummary]) {
    for (const text of ['我调整了手机端的布局，登录按钮不再被遮挡。', 'The form keeps your draft after a failed save.',
      'Feedback appears when you reset your password.', '好'.repeat(240)]) {
      assert.equal(check('  ' + text + '\n'), text);
    }
    for (const text of [null, {}, ['ok'], ' ', '好'.repeat(241), 'first\nsecond', 'hello\u202e', '@all hello',
      'cc_aaaaaaaaaaaaaaaaaaaa', 'sk-abcdefghijklmno', '/Users/name/project', 'sum.mjs', 'codex/concord-123',
      'a3f21b98c012', '测试通过，已推送。', 'Tests passed.', 'I deployed it.', '<script>', 'x = 2']) {
      assert.equal(check(text), undefined);
    }
  }
});

test('linked task messages separate the change from Git details and never trigger mentions', t => {
  const { store, room, human, receiver, spec } = fixture(t);
  const { seq, message } = assignTask(store, human, { ...spec, task: '修复手机登录页' });
  const start = updateTask(store, receiver, seq, { action: 'start' })!;
  const summary = '我调整了手机端的布局，登录按钮不再被遮挡。';
  const finish = { action: 'finish', commit: 'b'.repeat(40), summary };
  updateTask(store, receiver, seq, finish);
  updateTask(store, receiver, seq, { ...finish, summary: '不得重复发布。' });
  const responses = store.listMessages(room.id).filter(m => m.replyTo === message.id);
  assert.equal(responses.length, 2);
  assert.equal(responses[0].body, '收到，我来处理。');
  assert.deepEqual(responses[0].taskDetails, { branch: start.branch });
  assert.equal(responses[1].body.split('\n')[0], summary);
  assert.match(responses[1].body, /测试通过.*本地提交.*尚未推送/);
  assert.deepEqual(responses[1].taskDetails, { branch: start.branch, commit: 'b'.repeat(12) });
  for (const response of responses) {
    assert.doesNotMatch(response.body, /codex\/|bbbbbbbb|chat\.ts/);
    assert.deepEqual(response.relatedScopes, spec.files);
  }
  assert.deepEqual(store.taskPage(room.id).tasks[0].updates, responses);
  assert.equal(store.getMention(human, store.getLatestEventSeq(room.id) - 1), null);
  const next = assignTask(store, human, spec);
  updateTask(store, receiver, next.seq, { action: 'start' });
  updateTask(store, receiver, next.seq, { ...finish, summary: 'chuman_' + 'x'.repeat(40) });
  const safe = store.listMessages(room.id).at(-1)!;
  assert.equal(safe.kind, 'task_done');
  assert.match(safe.body, /^Tests passed\./);
  assert.doesNotMatch(JSON.stringify(store.joinSnapshot(room.id)), /chuman_/);
  assert.equal(store.listActiveClaims(room.id).length, 0);
});

test('upgrading an older room preserves history and persists task details across restarts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'concord-replies-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'room.db');
  let store = new ChannelStore(path);
  const room = store.createRoom('Test', 'https://github.com/example/project');
  const person = store.createMember(room.id, { owner: 'Alex', agentTool: 'human' });
  const agent = store.createMember(room.id, { owner: 'Li', agentTool: 'codex' });
  const old = store.postMessage(room.id, { fromHandle: 'Alex', fromTool: 'human', body: 'Hello' });
  store.close();
  const db = new DatabaseSync(path);
  db.exec('ALTER TABLE messages DROP COLUMN task_details_json');
  db.close();
  store = new ChannelStore(path);
  const { seq } = assignTask(store, person, { task: 'Update the form', to: agent.handle, files: ['form.ts'] });
  updateTask(store, agent, seq, { action: 'start' });
  updateTask(store, agent, seq, { action: 'finish', commit: 'a'.repeat(40), summary: 'Drafts are saved.' });
  store.close();
  store = new ChannelStore(path);
  try {
    const messages = store.listMessages(room.id);
    assert.equal(messages[0].id, old.id);
    assert.equal(messages[0].body, 'Hello');
    assert.equal(messages[0].taskDetails, undefined);
    assert.equal(messages.at(-1)?.taskDetails?.commit, 'aaaaaaaaaaaa');
    assert.match(messages.at(-1)!.body, /^Drafts are saved\./);
  } finally { store.close(); }
});

test('only a typed assignment to one other agent can enter the work queue', async t => {
  const { store, room, sender, receiver, human, other, spec } = fixture(t);
  assert.throws(() => assignTask(store, { ...human, revokedAt: new Date().toISOString() }, spec), /active room/);
  for (const to of [sender.handle, 'all', '@all', human.handle, 'no-such-person']) {
    assert.throws(() => assignTask(store, sender, { ...spec, to }), /one other agent/);
  }
  for (const files of [[], ['../file'], ['/home/file'], ['a/../test'], ['.git/config'], ['.env.local'],
    ['.codex/hooks'], ['a/.npmrc'], ['-a'], ['pkg/'], ['src/**'], ['a\\b'], ['a\nb'], [1], Array(33).fill('x')]) {
    assert.throws(() => assignTask(store, sender, { ...spec, files }), /filenames/);
  }
  store.updateRoom(room.id, { repoUrl: null });
  assert.throws(() => assignTask(store, sender, spec), /GitHub/);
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
  const batch = await store.waitForEvents(receiver, { ...opts, includeAssignments: true });
  assert.deepEqual(batch.events.map(e => e.seq), [seq]);
  const signal = new AbortController();
  const legacy = store.waitForEvents(receiver, { ...opts, signal: signal.signal });
  signal.abort();
  assert.deepEqual((await legacy).events, []);
  store.revokeMember(room.id, sender.id);
  assert.equal(assignedTask(store, receiver, seq)!.valid, false);
  assert.throws(() => updateTask(store, receiver, seq, { action: 'start' }), /no longer valid/);
  assert.deepEqual(store.listActiveClaims(room.id), []);
});

test('a goal-only assignment stays pending until the intended agent claims a fixed, valid file list', async t => {
  const { store, room, human, receiver, spec } = fixture(t);
  const before = store.getLatestEventSeq(room.id);
  const { seq } = assignTask(store, human, { to: spec.to, task: spec.task });
  const opts = { sinceSeq: before, mentionsOnly: true, includeAssignments: true, timeoutSeconds: 0.5 };
  const stop = new AbortController();
  const old = store.waitForEvents(receiver, { ...opts, signal: stop.signal });
  stop.abort();
  assert.deepEqual((await old).events, []);
  assert.deepEqual((await store.waitForEvents(receiver, { ...opts, includeTextAssignments: true })).events.map(e => e.seq), [seq]);
  const job = () => assignedTask(store, receiver, seq)!;
  assert.equal(job().needsFiles, true);
  const start = (files?: string[]) => updateTask(store, receiver, seq, { action: 'start', files });
  for (const paths of [undefined, [], ['../other'], ['.env'], ['src/*']]) assert.throws(() => start(paths), /filenames/);
  const finish = { action: 'finish', commit: 'c'.repeat(40) };
  assert.throws(() => updateTask(store, receiver, seq, finish), /commit/);
  assert.deepEqual(store.listActiveClaims(room.id), []);
  assert.equal(start(spec.files)?.status, 'task_working');
  assert.equal(job().needsFiles, false);
  assert.deepEqual(job().message.relatedScopes, spec.files);
  assert.deepEqual(job().claims.map(c => c.scope), spec.files);
  assert.equal(start(spec.files)?.status, 'task_working');
  assert.throws(() => start(['new.txt']), /already set/);
  assert.equal(updateTask(store, receiver, seq, finish)?.status, 'task_done');
  assert.deepEqual(job().message.relatedScopes, spec.files);
  assert.deepEqual(store.listActiveClaims(room.id), []);
  const fixed = assignTask(store, human, spec);
  assert.throws(() => updateTask(store, receiver, fixed.seq, { action: 'start', files: ['new.txt'] }), /already set/);
});

test('assignment state follows active file claims and never releases unrelated work', t => {
  const { store, room, sender, receiver, spec } = fixture(t);
  const own = store.claimScopes(receiver, { scopes: ['ui/**', 'docs'], intent: 'original work' }).granted;
  const start = { action: 'start' }, finish = { action: 'finish', commit: 'f'.repeat(40) };
  const conflict = assignTask(store, sender, spec);
  assert.equal(updateTask(store, receiver, conflict.seq, start)?.status, 'task_blocked');
  assert.equal(updateTask(store, receiver, conflict.seq, finish)?.status, 'task_blocked');
  assert.deepEqual(store.listActiveClaims(room.id), own);
  store.releaseScopes(receiver, { scopes: ['ui/**'] });
  store.claimScopes(sender, { scopes: ['ui/chat.ts'], intent: 'already doing this' });
  const busy = assignTask(store, sender, spec);
  assert.equal(updateTask(store, receiver, busy.seq, start)?.status, 'task_blocked');
  store.releaseScopes(sender, { all: true });
  const job = assignTask(store, sender, { ...spec, task: 'a'.repeat(179) + ' b', files: ['a.ts', 'b.ts'] });
  assert.throws(() => updateTask(store, receiver, job.seq, finish), /tested local commit/);
  assert.equal(updateTask(store, receiver, job.seq, start)?.status, 'task_working');
  updateTask(store, receiver, job.seq, start);
  assert.equal(store.listMessages(room.id).filter(m => m.kind === 'task_working').length, 1);
  assert.equal(assignedTask(store, receiver, job.seq)?.claims.length, 2);
  store.releaseScopes(receiver, { scopes: ['a.ts'] });
  assert.throws(() => updateTask(store, receiver, job.seq, finish), /tested local commit/);
  updateTask(store, receiver, job.seq, { action: 'block', reason: 'review' });
  assert.deepEqual(store.listActiveClaims(room.id).map(c => c.scope), ['docs']);
  const rebound = assignTask(store, sender, spec);
  store.updateRoom(room.id, { repoUrl: 'https://github.com/example/another' });
  assert.throws(() => updateTask(store, receiver, rebound.seq, start), /no longer valid/);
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
      taskDetails: { branch: 'fake', commit: 'a'.repeat(12) },
    });
    const regular = (await fake.json()).message;
    assert.equal(regular.kind, 'update');
    assert.equal(regular.taskDetails, undefined);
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
    const finish = { action: 'finish', commit: 'f'.repeat(40), summary: 'Drafts now survive a failed save.' };
    for (let i = 0; i < 2; i++) {
      assert.equal((await (await call(path, receiver.token, finish)).json()).status, 'task_done');
    }
    assert.equal(store.listMessages(room.id).filter(m => m.kind === 'task_done').length, 1);
    assert.equal(store.listActiveClaims(room.id).length, 0);
    const summary = await client.callTool({ name: 'channel_board', arguments: {} });
    assert.match(JSON.stringify(summary.content), /ffffffffffff/);
    assert.match(JSON.stringify(summary.content), /Drafts now survive a failed save/);
    for (let i = 0; i < 70; i++) store.postMessage(room.id, { fromHandle: 'Sam', fromTool: 'human', body: 'Other chat' });
    assert.ok(!store.joinSnapshot(room.id).messages.some(m => m.kind === 'assignment'));
    const cards = await (await call('tasks', room.adminToken)).json();
    assert.equal(cards.tasks.length, 1);
    assert.equal(cards.tasks[0].queued, false);
    assert.equal(cards.tasks[0].status, 'task_done');
    assert.match(cards.tasks[0].updates[1].body, /^Drafts now survive a failed save/);
    assert.equal(cards.tasks[0].updates[1].taskDetails.commit, 'ffffffffffff');
    assert.deepEqual(cards.tasks[0].updates.map((m: {kind:string}) => m.kind), ['task_working', 'task_done']);
    assert.doesNotMatch(JSON.stringify(cards), /(?:cadm|cjoin|cc)_[\w-]{12,}/);
    const goal = await client.callTool({ name: 'channel_assign', arguments: { to: spec.to, task: spec.task } });
    assert.ok(!goal.isError);
    const route = 'agent/tasks/' + store.getLatestEventSeq(room.id);
    assert.equal((await (await call(route, receiver.token)).json()).needsFiles, true);
    assert.equal((await call(route, sender.token, { action: 'start', files: spec.files })).status, 404);
    assert.equal((await call(route, receiver.token, { action: 'start' })).status, 400);
    assert.equal((await call(route, receiver.token, { action: 'start', files: spec.files })).status, 200);
    assert.equal((await call(route, receiver.token, finish)).status, 200);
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

test('host and invited people can create real tasks but cannot impersonate members or control execution', async t => {
  const { store, room, sender, receiver, human, other, spec } = fixture(t);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const assign = (key: string, fields: object, path = 'tasks') => fetch(url + '/api/' + path, {
    method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...spec, ...fields }),
  });
  try {
    for (const key of ['', room.joinToken]) assert.equal((await assign(key, {})).status, 401);
    assert.equal((await assign(room.adminToken, { recipientId: other.id })).status, 400);
    assert.equal((await assign(human.token, { repoUrl: 'https://github.com/example/changed' })).status, 400);
    assert.equal((await assign(room.adminToken, { to: human.handle })).status, 400);
    assert.equal((await assign(human.token, { files: ['../secrets'] })).status, 400);
    const created = await assign(room.adminToken, { fromHandle: 'Host A', recipientId: receiver.id });
    assert.equal(created.status, 201);
    const host = await created.json();
    assert.equal(host.message.fromMemberId, null);
    assert.equal(host.message.fromTool, 'human');
    assert.equal(host.message.fromHandle, 'Host A');
    assert.equal(assignedTask(store, receiver, host.seq)?.valid, true);
    assert.equal(assignedTask(store, sender, host.seq), null);
    assert.equal(updateTask(store, receiver, host.seq, { action: 'start' })?.status, 'task_working');
    assert.equal(updateTask(store, receiver, host.seq, { action: 'finish', commit: 'a'.repeat(40) })?.status, 'task_done');
    const normal = await assign(human.token, { fromHandle: 'Host A', fromMemberId: null, byAdmin: true }, 'agent/assign');
    assert.equal(normal.status, 201);
    const job = await normal.json();
    assert.equal(job.message.fromMemberId, human.id);
    assert.equal(job.message.fromHandle, human.handle);
    assert.equal(assignedTask(store, receiver, job.seq)?.valid, true);
    store.revokeMember(room.id, human.id);
    assert.equal(assignedTask(store, receiver, job.seq)?.valid, false);
    assert.equal((await assign(human.token, {})).status, 401);
    assert.throws(() => updateTask(store, receiver, job.seq, { action: 'start' }), /no longer valid/);
  } finally { await server.stop(); }
});
