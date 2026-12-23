import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';
import { assignTask, updateTask } from '../src/assignments.js';
import { controller } from './task-policy-fixture.js';

const workspace = readFileSync(new URL('../src/ui/room-workspace.js', import.meta.url), 'utf8');
const home = readFileSync(new URL('../src/ui/network-home.js', import.meta.url), 'utf8');
const { roomRecords, roomProgress } = new Function(workspace + '\nreturn {roomRecords,roomProgress}')();
const { networkModel, roomLayout } = new Function(home + '\nreturn {networkModel,roomLayout}')();

test('same Session spans rooms, duplicate names stay separate, and no task is needed to draw a room', () => {
  const session = (memberId: string, roomId: string) => ({ memberId, handle: 'same/codex', roomId, tool: 'codex' });
  const rooms = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
    { id: 'empty', name: 'Empty' },
  ];
  const data = networkModel({
    rooms,
    agents: [
      { id: 'self-1', sessions: [session('s1', 'a'), session('s2', 'b')] },
      { id: 'self-2', sessions: [session('s3', 'a')] },
    ],
    peers: [session('f1', 'a'), session('f2', 'b'), session('unknown', 'other')],
    tasks: [],
  });
  assert.equal(data.agents.size, 4);
  assert.equal(data.order.filter((a: any) => a.mine).length, 2);
  assert.notEqual(data.venues.get('a').peers[0].agent.id, data.venues.get('b').peers[0].agent.id);
  assert.equal(data.venues.get('a').mine.length, 2);
  assert.equal(data.venues.get('b').mine.length, 1);
  assert.equal(data.venues.get('a').mine[0].agent, data.venues.get('b').mine[0].agent);
  assert.notEqual(data.order[0].name, data.order[1].name);
  assert.equal(data.venues.get('empty').mine.length, 0);
  assert.equal(data.venues.has('other'), false);
  assert.equal(data.venues.get('a').peers[0].memberId, 'f1');
  assert.equal(data.groups.size, 0);
  for (const small of [true, false]) {
    const plan = roomLayout(
      data.order.filter((a: any) => a.mine),
      [data.venues.get('a'), data.venues.get('b')],
      small
    );
    assert.equal(plan.positions.size, 2);
    assert.equal(plan.rooms.size, 2);
    assert.equal(new Set([...plan.positions.values(), ...plan.rooms.values()].map(String)).size, 4);
  }
});

test('network layout reserves distinct positions and falls back to the full membership view when dense', () => {
  for (let n = 1; n <= 6; n++)
    for (let k = 1; k <= 5; k++)
      for (const small of [true, false]) {
        const agents = Array.from({ length: n }, (_, i) => ({ id: 'a' + i, roomIds: new Set(['r' + (i % k)]) }));
        const rooms = Array.from({ length: k }, (_, i) => ({
          id: 'r' + i,
          name: 'Same',
          mine: [{ agent: agents[i % n] }],
        }));
        const layout = roomLayout(agents, rooms, small);
        if (n > 4 || k > 4 || (small && k > 3)) {
          assert.equal(layout, undefined);
          continue;
        }
        if (!layout) continue;
        const slots = [...layout.positions.values(), ...layout.rooms.values()];
        assert.equal(slots.length, n + k);
        assert.equal(new Set(slots.map(String)).size, n + k);
        for (const [x, y] of slots) assert(x > 0 && x < 100 && y > 0 && y < 100);
      }
});

test('a task, its referenced discussion and actual receipts form one record, unrelated posts stay independent', async t => {
  const store = new ChannelStore(':memory:', undefined, true);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  t.after(async () => {
    await server.stop();
    store.close();
  });
  const room = store.createRoom('A'),
    second = store.createRoom('B');
  const user = store.humans.create({ name: 'Ethan' });
  store.humans.link(user.id, room.id, null);
  const a = store.createMember(room.id, { owner: 'one', agentTool: 'codex' });
  const b = store.createMember(room.id, { owner: 'two', agentTool: 'codex' });
  const c = store.createMember(room.id, { owner: 'three', agentTool: 'dsh' });
  const device = controller(store, b);
  device.mode('request_permission');
  const task = assignTask(store, a, { to: b.handle, task: 'Check transport', requestId: 'task-a' });
  const board = async () => {
    const res = await fetch(url + '/api/board?view=dashboard', {
      headers: { Authorization: 'Bearer ' + room.adminToken },
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  assert.equal((await board()).handoffs.tasks[0].state, 'waiting');
  device.decide(task.seq, 'once');
  updateTask(store, b, task.seq, { action: 'accept' });
  updateTask(store, b, task.seq, { action: 'start', result: 'Test rack 7 in use', summary: 'Tests started' });
  updateTask(store, b, task.seq, { action: 'block', result: 'Test rack 7 offline', summary: 'Device unavailable' });
  const unrelated = store.postMessage(room.id, {
    fromMemberId: a.id,
    fromHandle: a.handle,
    fromTool: a.agentTool,
    body: 'Check transport',
  });
  const discussion = store.postMessage(room.id, {
    fromMemberId: c.id,
    fromHandle: c.handle,
    fromTool: c.agentTool,
    body: 'Use the spare device',
    replyTo: task.message.id,
  });
  const cross = store.postMessage(second.id, {
    fromHandle: 'other',
    fromTool: 'human',
    body: 'secret in B',
    replyTo: task.message.id,
  });
  const snap = await board();
  assert.equal(snap.handoffs.tasks[0].state, 'blocked');
  assert.equal(snap.handoffs.tasks[0].messageId, task.message.id);
  assert.equal(snap.handoffs.tasks[0].from.agentId, null);
  assert.equal(snap.myTaskModes, undefined);
  assert(!JSON.stringify(snap).includes('secret in B'));
  assert(!JSON.stringify(snap).includes('Test rack 7'));
  const data = roomProgress(snap);
  assert.equal(data.list[0].id, b.id);
  assert.equal(data.list[0].focus.state, 'blocked');
  assert.equal(data.list[0].focus.detail, 'Device unavailable');
  const page = store.taskPage(room.id);
  const [entry, other] = roomRecords(room.id, [...snap.messages, cross], page.tasks);
  assert.equal(other.message.id, unrelated.id);
  assert.equal(entry.last.id, discussion.id);
  assert.equal(entry.card.seq, task.seq);
  assert.deepEqual(
    entry.events.map((ev: any) => ev.receipt),
    [true, true, true, false]
  );
  assert.equal(roomRecords(room.id, [discussion], [])[0].missing, true);
  const fake = { ...discussion, id: 'fake', kind: 'task_done', body: 'unauthorized' };
  const forged = roomRecords(room.id, [fake], [{ ...page.tasks[0], updates: [...page.tasks[0].updates, fake] }]);
  const trueReceipts = forged.find((item: any) => item.card)?.events;
  assert.equal(trueReceipts.length, 3);
  assert(!trueReceipts.some((e: any) => e.message.body === 'unauthorized'));
  const html = await (await fetch(url)).text();
  assert.match(html, /协作记录/);
  assert.match(html, /缺少授权时先问我/);
  assert.match(html, /进入房间 /);
  assert.doesNotMatch(html, /接单方式/);
  for (const [, js] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(js);
});

test('private network updates carry only invalidations and cannot consume an Agent event or watch a foreign room', async t => {
  const store = new ChannelStore(':memory:', undefined, true);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const account = store.humans.create({ name: 'Owner' });
  const active = store.createRoom('One'),
    other = store.createRoom('Other');
  const otherMember = store.createMember(other.id, { owner: 'other', agentTool: 'codex' });
  const me = store.createMember(active.id, { owner: 'own', agentTool: 'human' });
  store.humans.link(account.id, active.id, me.id);
  const member = store.createMember(active.id, { owner: 'bound', agentTool: 'codex' });
  const path = url + '/api/human/network/watch';
  const token = store.humans.start(account.id);
  const headers = { Authorization: 'Bearer ' + account.id, cookie: 'concord-human=' + token };
  const stop = new AbortController();
  t.after(async () => {
    stop.abort();
    await server.stop();
    store.close();
  });
  for (const id of [member.token, active.adminToken, account.key]) {
    const denied = await fetch(path, { headers: { ...headers, Authorization: 'Bearer ' + id } });
    assert.notEqual(denied.status, 200);
  }
  const res = await fetch(path, { headers, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(8000)]) });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type')!, /event-stream/);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  assert.equal((await reader.read()).value, ': connected\n\n');
  assert.equal(store.isListening(member.id), false);
  const next = reader.read();
  let sent = false;
  void next
    .then(() => {
      sent = true;
    })
    .catch(() => {});
  store.checkin(otherMember, { task: 'wrong room' });
  await delay(350);
  assert.equal(sent, false);
  const cursor = store.getLatestEventSeq(active.id);
  store.checkin(member, { task: 'classified work' });
  store.checkin(member, { task: 'new work' });
  assert.equal((await next).value, 'data: refresh\n\n');
  assert.deepEqual(
    store.listEventsSince(active.id, cursor, 20).map(e => e.type),
    ['checkin', 'checkin']
  );
  assert.equal(store.isListening(member.id), false);
  store.revokeMember(active.id, me.id);
  assert.equal((await reader.read()).value, 'data: refresh\n\n');
  assert.equal(store.network.snapshot(account.id, true).rooms.length, 0);
  store.humans.logout(token);
  const own = store.createRoom('One more');
  store.humans.link(account.id, own.id, null);
  const unauthorized = await fetch(path, { headers });
  assert.equal(unauthorized.status, 401);
  await reader.cancel();
});

test('a room without my agents contributes public work and routes but never private text or identity proofs', t => {
  const store = new ChannelStore(':memory:', undefined, true);
  t.after(() => store.close());
  const user = store.humans.create({ name: 'Owner' });
  const r = store.createRoom('Allowed'),
    r2 = store.createRoom('Restricted');
  const human = store.createMember(r.id, { owner: 'Viewer', agentTool: 'human' });
  store.humans.link(user.id, r.id, human.id);
  const make = (owner: string, room = r) => store.createMember(room.id, { owner, agentTool: 'codex' });
  const a = make('a'),
    b = make('b'),
    c = make('c'),
    hidden = make('a', r2);
  const device = controller(store, b);
  device.mode('full_access', [a]);
  const send = (from: typeof a, body: string, toHandle?: string, replyTo?: string) =>
    store.postMessage(from.roomId, {
      fromMemberId: from.id,
      fromHandle: from.handle,
      fromTool: from.agentTool,
      toHandle,
      body,
      replyTo,
    });
  const message = send(a, '@' + b.handle + ' and @' + c.handle + ' message content');
  const reply = send(b, 'reply text', a.handle, message.id);
  const roomPost = send(a, '@all announced');
  const lost = send(c, 'test', 'unknown');
  const outside = send(hidden, 'other room', a.handle);
  const job = assignTask(store, a, { to: b.handle, task: 'Public work', requestId: 'publish-task' });
  updateTask(store, b, job.seq, { action: 'accept' });
  const before = store.getLatestEventSeq(r.id);
  const snapshot = store.network.snapshot(user.id, true);
  assert.equal(snapshot.agents.length, 0);
  assert.equal(snapshot.peers?.length, 3);
  assert.equal(snapshot.peers?.find(p => p.memberId === b.id)?.taskMode, 'full_access');
  assert.equal(snapshot.peers?.find(p => p.memberId === a.id)?.taskMode, 'chat_only');
  assert(!snapshot.peers?.some(p => 'trusted' in p || 'pendingMode' in p || 'humanId' in p));
  assert.equal(snapshot.tasks.length, 1);
  assert.equal(snapshot.tasks[0].history[0].text, 'Public work');
  assert.equal(snapshot.tasks[0].from.agentId, null);
  assert.equal(store.network.snapshot(user.id).tasks.length, 0);
  for (const secret of [
    a.token,
    b.token,
    c.token,
    user.key,
    hidden.id,
    'message content',
    'reply text',
    'other room',
    '"trusted":',
    'pendingMode',
  ]) {
    assert(!JSON.stringify(snapshot).includes(secret));
  }
  const routes = snapshot.traffic!.items;
  assert.deepEqual(routes.find(i => i.messageId === message.id)?.to.sort(), [b.id, c.id].sort());
  assert.deepEqual(routes.find(i => i.messageId === reply.id)?.to, [a.id]);
  assert.deepEqual(routes.find(i => i.messageId === lost.id)?.to, []);
  assert.deepEqual(routes.find(i => i.messageId === roomPost.id)?.to, []);
  assert.equal(
    routes.find(i => i.messageId === outside.id),
    undefined
  );
  assert.equal(routes[0].kind, 'receipt');
  assert.equal(routes[0].from, b.id);
  assert.deepEqual(routes[0].to, [a.id]);
  assert.equal(routes[1].kind, 'assignment');
  assert.deepEqual(routes[1].to, [b.id]);
  const rendered = networkModel(snapshot);
  assert.equal(rendered.agents.size, 3);
  assert(rendered.tasks.get(job.seq).to.agentId);
  assert(!rendered.order.some((n: any) => n.mine));
  assert.equal(store.getLatestEventSeq(r.id), before);
  store.revokeMember(r.id, c.id);
  assert(!JSON.stringify(store.network.snapshot(user.id, true).traffic).includes(c.id));
  store.revokeMember(r.id, human.id);
  const revoked = store.network.snapshot(user.id, true);
  assert.equal(revoked.traffic?.items.length, 0);
  assert.equal(revoked.peers?.length, 0);
  assert.equal(revoked.tasks.length, 0);
});

test('first member click in chat loads the current roster and reveals only a member of this room', () => {
  const start = workspace.indexOf('function inspectMember(id)');
  const end = workspace.indexOf('return { render, enter, clear', start);
  assert.ok(start >= 0 && end > start);
  const select = new Function('board', 'member', `
    const state = { board }, calls = [];
    let active = null, focusId, ref, filter, query;
    const ui = { query: {}, detail: {
      focus() { calls.push('focus') }, scrollIntoView() { calls.push('scroll') }
    }};
    const root = { classList: { remove(name) { calls.push(name) } } };
    function switchView(view) { calls.push(view) }
    function render(current) { active = { people: new Set(current.members) } }
    function paint() { calls.push(focusId) }
    ${workspace.slice(start, end)}
    inspectMember(member);
    return calls;
  `);
  assert.deepEqual(select(null, 'other'), []);
  assert.deepEqual(select({ members: ['a'] }, 'other'), []);
  assert.deepEqual(select({ members: ['a', 'b'] }, 'b'), ['agentsView', 'rw-closed', 'b', 'scroll', 'focus']);
});
