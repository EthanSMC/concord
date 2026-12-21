import { controller } from './task-policy-fixture.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { assignTask, updateTask } from '../src/assignments.js';
import { createChannelServer } from '../src/server.js';
import { ChannelStore } from '../src/store.js';
import { briefSections, type BriefQuery } from '../src/brief.js';

function fixture(t: TestContext) {
  const store = new ChannelStore(':memory:', undefined, true);
  t.after(() => store.close());
  const room = store.createRoom('Example', 'https://github.com/test/project');
  const agent = (owner: string, roomId = room.id) => store.createMember(roomId, { owner, agentTool: 'codex' });
  const a = agent('sender'), b = agent('receiver'), outside = agent('receiver', store.createRoom('Elsewhere').id);
  controller(store,b).mode('full_access',[a]);
  controller(store,a).mode('full_access',[b]);
  const human = store.createMember(room.id, { owner: 'Person', agentTool: 'human' });
  const assign = (task: string, files?: string[]) => assignTask(store, a, { task, files, to: b.handle });
  const decide = (title: string, decision: string, supersedesId?: string) => store.recordDecision(room.id, {
    title, decision, supersedesId, authorHandle: a.handle, authorMemberId: a.id,
  });
  const read = (query: BriefQuery = {}) => {
    const result = store.agentBrief(b, query);
    assert.ok(result && 'items' in result);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 2048);
    return result;
  };
  return { store, room, a, b, outside, human, assign, decide, read };
}

test('a brief is a read-only projection of my assignments and current shared constraints, independent of chat pages', t => {
  const { store, room, a, b, assign, decide, read } = fixture(t);
  const pending = assign('Pending');
  const running = assign('Working', ['live.md']);
  const blocked = assign('Blocked');
  const finished = assign('Closed', ['done.md']);
  store.claimScopes(b, {scopes:['live.md'],intent:'Independent claim'});
  updateTask(store, b, running.seq, { action: 'start' });
  updateTask(store, b, blocked.seq, { action: 'block', reason: 'tests' });
  updateTask(store, b, finished.seq, { action: 'start' });
  updateTask(store, b, finished.seq, { action: 'finish', commit: 'b'.repeat(40) });
  assignTask(store, b, { task: 'Someone else owns this', to: a.handle });
  // An ordinary reply with the same text must not complete an assignment.
  for (let i = 0; i < 75; i++) store.postMessage(room.id, {
    fromMemberId: b.id, fromHandle: b.handle, fromTool: b.agentTool, body: 'unrelated chat', replyTo: pending.message.id,
  });
  const old = decide('Outdated', 'Superseded');
  const decision = decide('Current', 'Use Node 22', old.id);
  const latest = store.getLatestEventSeq(room.id);
  const summary = read();
  assert.equal(summary.latestSeq, latest);
  assert.equal(summary.roomId, room.id);
  assert.deepEqual(summary.self, { id: b.id, handle: b.handle, status: b.status });
  assert.equal(summary.omittedChatThrough, store.listMessages(room.id).at(-1)?.seq);
  assert.ok(summary.untrusted);
  assert.deepEqual(summary.items.tasks.map(r => [r.goal, r.status]), [['Working', 'task_working'], ['Pending', 'pending']]);
  assert.equal(summary.items.blockers.length, 1);
  assert.deepEqual(summary.items.tasks[0].scopes, ['live.md']);
  assert.equal(summary.items.tasks[0].truncated, undefined);
  assert.equal(summary.items.blockers[0].ref, String(blocked.seq));
  for (const row of [...summary.items.tasks, ...summary.items.blockers]) {
    assert.equal(row.assignedBy, a.handle);
    assert.equal(row.assignedTo, summary.self.id);
    assert.equal(row.handle, undefined);
  }
  assert.match(String(summary.items.blockers[0].reason), /could not verify the tests/);
  assert.deepEqual(summary.items.claims.map(c => c.scope), ['live.md']);
  assert.equal(summary.items.claims[0].heldBy, b.handle);
  assert.equal(summary.items.claims[0].memberId, b.id);
  assert.deepEqual(summary.items.decisions.map(d => d.ref), [decision.id]);
  assert.deepEqual(summary.more, {});
  assert.doesNotMatch(JSON.stringify(summary), /unrelated chat|Someone else|Outdated|Closed|done\.md/);
  const detail = store.agentBrief(b, { section: 'tasks', ref: String(running.seq) });
  assert.deepEqual(detail?.item?.scopes, ['live.md']);
  assert.equal(store.agentBrief(b, { section: 'tasks', ref: String(finished.seq) }), null);
  assert.equal(store.getLatestEventSeq(room.id), latest);
  store.releaseScopes(b, { all: true });
  assert.deepEqual(read().items.claims, []);
});

test('a busy room gets fair 2 KiB pages with explicit omissions and complete detail by reference', t => {
  const { store, a, b, assign, decide, read } = fixture(t);
  const longText = '测试🌍"\\\n'.repeat(70);
  const expected: Record<string, Set<string>> = Object.fromEntries(briefSections.map(k => [k, new Set<string>()]));
  for (let n = 0; n < 76; n++) {
    const { seq } = assign(n + longText);
    const blocked = n % 2 === 0;
    if (blocked) updateTask(store, b, seq, { action: 'block', reason: 'conflict' });
    expected[blocked ? 'blockers' : 'tasks'].add(String(seq));
    expected.decisions.add(decide(n + longText, longText).id);
    const claim = store.claimScopes(a, { scopes: ['src/' + n + '/' + '界'.repeat(50)], intent: longText });
    expected.claims.add(claim.granted[0].id);
  }
  const summary = read();
  for (const section of briefSections) {
    assert.ok(summary.items[section].length > 0, section);
    assert.ok(summary.more[section]);
    assert.ok(summary.items[section][0].truncated);
    assert.ok(!JSON.stringify(summary).includes('�'));
    const ref = String(summary.items[section][0].ref);
    const detail = store.agentBrief(b, { section, ref });
    assert.ok(detail?.item && !detail.item.truncated);
    if (section === 'claims') {
      assert.equal(summary.items.claims[0].scope, undefined, 'no partial path is presented as a valid scope');
      assert.ok(String(detail.item.scope).endsWith('界'.repeat(50)));
    } else assert.ok(JSON.stringify(detail).length > 300);
    let page = summary;
    const found = new Set<string>();
    for (;;) {
      for (const item of page.items[section]) {
        assert.ok(!found.has(item.ref), 'repeated reference');
        found.add(item.ref);
      }
      const before = page.more[section];
      if (!before) break;
      assert.equal(before, page.items[section].at(-1)?.ref);
      page = read({ section, before });
    }
    assert.deepEqual(found, expected[section], section);
  }
});

test('brief pages exclude new items above their cursor and redact known credential formats', t => {
  const { store, room, a, b, assign, decide, read } = fixture(t);
  const secret = a.token;
  const safe = decide('Secret', 'remove ' + secret);
  assert.throws(()=>assign('do not log '+secret),/credentials/);
  // Historical messages predate the stricter task submission filter.
  store.postMessage(room.id,{fromMemberId:a.id,fromHandle:a.handle,fromTool:a.agentTool,
    toHandle:b.handle,kind:'assignment',body:'do not log '+secret,assignment:{recipient:b.id,repoUrl:room.repoUrl}});
  const unsafe={seq:store.getLatestEventSeq(room.id)};
  const first = read();
  for (const item of [first, store.agentBrief(b, { section: 'tasks', ref: String(unsafe.seq) }),
    store.agentBrief(b, { section: 'decisions', ref: safe.id })]) {
    const data = JSON.stringify(item);
    assert.ok(![a.token, b.token, room.adminToken, room.joinToken].some(s => data.includes(s)));
    assert.match(data, /redacted/);
  }
  for (let i = 0; i < 60; i++) assign('x');
  const page = read({ section: 'tasks' });
  assert.ok(page.more.tasks);
  const newer = assign('new');
  const next = read({ section: 'tasks', before: page.more.tasks });
  assert.ok(next.items.tasks.length);
  assert.ok(next.items.tasks.every(item => Number(item.ref) < Number(page.more.tasks) && item.ref !== String(newer.seq)));
});

test('REST and MCP share a room- and member-bound brief, including join-key sessions, errors and revocation', async t => {
  const { store, room, a, b, outside, human, assign, decide } = fixture(t);
  const server = createChannelServer({store, port: 0});
  const { url } = await server.start();
  const clients: Client[] = [];
  const request = (key: string, query = '') => fetch(url + '/api/agent/brief' + query, {
    headers: { Authorization: 'Bearer ' + key },
  });
  async function open(key: string) {
    const cli = new Client({ name: 'brief-test', version: '1' });
    clients.push(cli);
    await cli.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + key } },
    }));
    return (args: Record<string, unknown> = {}) => cli.callTool({ name: 'channel_brief', arguments: args });
  }
  try {
    const { seq } = assign('Test the form');
    const decision = decide('Do not publish', 'Only local commits');
    const direct = await open(b.token), join = await open(room.joinToken);
    const response = await request(b.token);
    assert.equal(response.status, 200);
    assert.ok(Number(response.headers.get('content-length')) <= 2048);
    const rest = await response.json();
    for (const call of [direct(), join({ access_key: b.token })]) {
      const result = await call;
      assert.ok(!result.isError);
      const raw = (result.content as {text: string}[])[0].text;
      assert.ok(Buffer.byteLength(raw) <= 2048);
      const mcp = JSON.parse(raw);
      assert.deepEqual({ ...mcp, asOf: rest.asOf }, rest);
    }
    assert.ok((await join()).isError);
    assert.ok((await join({access_key: outside.token})).isError);
    assert.ok((await direct({access_key: a.token})).isError);
    assert.ok((await join({access_key: human.token})).isError);
    for (const key of [human.token, room.adminToken]) assert.equal((await request(key)).status, 403);
    assert.equal((await request(room.joinToken)).status, 401);
    for (const key of [a.token, outside.token]) {
      assert.equal((await request(key, '?section=tasks&ref=' + seq)).status, 404);
    }
    assert.equal((await request(outside.token, '?section=decisions&ref=' + decision.id)).status, 404);
    const taskDetail = await direct({section: 'tasks', ref: String(seq)});
    assert.ok(!taskDetail.isError);
    assert.equal(JSON.parse((taskDetail.content as any[])[0].text).item.goal, 'Test the form');
    for (const query of ['?section=unknown', '?before=1', '?section=tasks&ref=0', '?section=decisions&before=no',
      '?section=claims&ref=' + decision.id, '?section=tasks&before=3&ref=2', '?roomId=no', '?section=tasks&section=tasks']) {
      assert.equal((await request(b.token, query)).status, 400, query);
    }
    assert.ok((await direct({before:'1'})).isError);
    store.revokeMember(room.id, b.id);
    assert.equal((await request(b.token)).status, 401);
    assert.ok((await join({ access_key: b.token })).isError);
  } finally {
    for (const c of clients) await c.close();
    await server.stop();
  }
});

test('brief REST registration and check-in are opt-in, skip chat and preserve enrollment, notices and the wait cursor', async t => {
  const { store, room, a, b, human } = fixture(t);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const post = (route: string, key: string, body: object) => fetch(url + '/api/' + route, {
    method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const old = store.postMessage(room.id, { fromMemberId: a.id, fromHandle: a.handle, fromTool: a.agentTool, body: '@all old instructions' });
  try {
    const initial = store.listPublicMembers(room.id).length;
    for (const payload of [{ agentTool: 'human', view: 'brief' }, { agentTool: 'Human!', view: 'brief' },
      { agentTool: 'codex', view: true }]) {
      assert.equal((await post('register', room.joinToken, { owner: 'fail', ...payload })).status, 400);
    }
    assert.equal(store.listPublicMembers(room.id).length, initial);
    const reg = await post('register', room.joinToken, { owner: 'new', agentTool: 'codex', view: 'brief' });
    assert.equal(reg.status, 201);
    const data = await reg.json();
    assert.equal(data.member.id, data.brief.self.id);
    assert.equal(store.getMemberByToken(data.accessKey)?.id, data.member.id);
    assert.equal(data.room.repoUrl, room.repoUrl);
    assert.equal(data.brief.omittedChatThrough, old.seq);
    assert.equal(data.brief.latestSeq, store.getLatestEventSeq(room.id));
    assert.equal(data.member.token, undefined);
    assert.equal(data.directMcpUrl, undefined);
    assert.equal(data.board, undefined);
    assert.ok(!JSON.stringify(data).includes('old instructions'));
    assert.equal(JSON.stringify(data).split(data.accessKey).length, 2);
    const since = data.brief.latestSeq;
    store.publishRelease({ id: 'v-example', notes: ['unrelated release text'], listenerNotice: 'Check for a listener update' });
    const pendingNotice = store.listenerNotice(store.getMemberById(data.member.id)!);
    assert.ok(pendingNotice && pendingNotice.seq > since);
    const next = store.postMessage(room.id, { fromMemberId: a.id, fromHandle: a.handle, fromTool: a.agentTool, body: '@all new instructions' });
    const saved = store.getLatestEventSeq(room.id);
    for (const [key, view] of [[human.token, 'brief'], [b.token, 'invalid']]) {
      assert.equal((await post('agent/checkin', key, { task: 'must not change', view })).status, 400);
    }
    assert.equal(store.getLatestEventSeq(room.id), saved);
    const check = await post('agent/checkin', data.accessKey, { task: 'restore', view: 'brief' });
    const checked = await check.json();
    assert.equal(checked.member.task, 'restore');
    assert.equal(checked.brief.omittedChatThrough, next.seq);
    assert.equal(checked.brief.latestSeq, store.getLatestEventSeq(room.id));
    assert.deepEqual(checked.listenerNotice, pendingNotice);
    assert.ok(!JSON.stringify(checked).includes(data.accessKey));
    assert.ok(!JSON.stringify(checked).includes('new instructions'));
    assert.ok(!JSON.stringify(checked).includes('unrelated release text'));
    assert.equal(checked.board, undefined);
    const resumed = await fetch(url + '/api/agent/wait?mentions_only=true&timeout_seconds=1&since_seq=' + since, {
      headers: { Authorization: 'Bearer ' + data.accessKey },
    });
    assert.equal(resumed.status, 200);
    const wait = await resumed.json();
    assert.deepEqual(wait.listenerNotice, pendingNotice);
    assert.equal(wait.events.length, 1);
    assert.equal(wait.events[0].payload.message.id, next.id);
    const full = await (await post('agent/checkin', data.accessKey, { task: 'normal' })).json();
    assert.equal(full.board.messages.at(-1).id, next.id);
    assert.equal(full.brief, undefined);
  } finally { await server.stop(); }
});

test('MCP brief view excludes chat and the credential appears only once at registration', async t => {
  const { store, room, a } = fixture(t);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const client = new Client({ name: 'onboarding', version: '1' });
  const call = (name: string, args: object) => client.callTool({name, arguments: { ...args }});
  const parse = (result: any) => {
    assert.ok(!result.isError);
    return JSON.parse(result.content[0].text);
  };
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + room.joinToken } },
    }));
    const discussion = store.postMessage(room.id, { fromHandle: a.handle, fromTool: a.agentTool, body: 'Pause until confirmed' });
    const n = store.listPublicMembers(room.id).length;
    const info = { owner: 'returning', agent_tool: 'codex', view: 'brief' };
    assert.ok((await call('channel_register', { ...info, agent_tool: 'human' })).isError);
    assert.ok((await call('channel_register', { ...info, view: 'unknown' })).isError);
    assert.equal(store.listPublicMembers(room.id).length, n);
    const reg = parse(await call('channel_register', info));
    assert.equal(reg.room.id, room.id);
    assert.equal(reg.member_id, reg.brief.self.id);
    assert.equal(reg.brief.omittedChatThrough, discussion.seq);
    assert.equal(JSON.stringify(reg).split(reg.access_key).length, 2);
    assert.ok(!JSON.stringify(reg).includes(discussion.body));
    assert.match(reg.hint, /channel_board/);
    const access_key = reg.access_key;
    store.publishRelease({ id: 'v-example', notes: ['unrelated release text'], listenerNotice: 'Check for a listener update' });
    store.postMessage(room.id, { fromMemberId: a.id, fromHandle: a.handle, fromTool: a.agentTool, body: '@all hold changes' });
    assert.ok((await call('channel_checkin', { view: 'brief', task: 'wait' })).isError);
    const check = parse(await call('channel_checkin', { access_key, view: 'brief', status: 'blocked', task: 'wait' }));
    assert.equal(check.status, 'blocked');
    assert.equal(check.brief.self.id, reg.member_id);
    assert.equal(check.brief.self.status, 'blocked');
    assert.equal(check.listenerNotice.body, 'Check for a listener update');
    assert.doesNotMatch(JSON.stringify(check), /unrelated release text|hold changes/);
    assert.ok(!JSON.stringify(check).includes(discussion.body));
    assert.ok(!JSON.stringify(check).includes(access_key));
    const wait = await call('channel_wait', { access_key, since_seq: reg.brief.latestSeq, mentions_only: true, timeout_seconds: 1 });
    assert.ok(!wait.isError);
    assert.match(JSON.stringify(wait.content), /Check for a listener update/);
    assert.match(JSON.stringify(wait.content), /hold changes/);
    assert.ok(JSON.stringify((await call('channel_board', { access_key })).content).includes(discussion.body));
  } finally {
    await client.close();
    await server.stop();
  }
});
