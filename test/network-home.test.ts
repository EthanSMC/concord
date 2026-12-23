import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';

const source = readFileSync(new URL('../src/ui/network-home.js', import.meta.url), 'utf8');
const { networkModel, networkColumns, focusedHandoff } = new Function(
  source + '\nreturn {networkModel,networkColumns,focusedHandoff};'
)();

function graph(size: number, dense = false, isolated = false) {
  const agents = Array.from({ length: size }, (_, i) => ({
    id: 'agent_' + i.toString().padStart(6, '0'),
    sessions: [{ memberId: 'm' + i, handle: 'same/codex', tool: 'codex', roomId: 'r', report: null, update: null }],
  }));
  const tasks = [];
  for (let i = 0; i < size && !isolated; i++) {
    for (let j = 0; j < size; j++) {
      if (i === j || (!dense && i !== size - 1)) continue;
      tasks.push({
        ref: tasks.length + 1,
        from: { agentId: agents[i].id },
        to: { agentId: agents[j].id },
        roomId: 'r',
        state: 'working',
        at: '2026-01-01T00:00:00.000Z',
        history: [{ kind: 'assigned', text: 'Task ' + i }],
      });
    }
  }
  return { agents, tasks, rooms: [{ id: 'r', name: 'Test' }] };
}

test('the hosted view is an authenticated observer and is absent from the standalone client', async t => {
  for (const hosted of [true, false]) {
    const store = new ChannelStore(':memory:', undefined, hosted);
    const server = createChannelServer({ store, port: 0 });
    const { url } = await server.start();
    t.after(async () => {
      await server.stop();
      store.close();
    });
    const html = await (await fetch(url + '/')).text();
    for (const [, js] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(js);
    assert.equal(html.includes('function createNetworkHome()'), hosted);
    assert.equal(html.includes('human/network/preview'), hosted);
    if (!hosted) continue;
    const ids = [...html.matchAll(/\bid="(cn-[\w-]+)"/g)].map(m => m[1]);
    for (const [, id] of source.matchAll(/\bel\('([\w-]+)'\)/g)) {
      assert.equal(ids.filter(key => key === 'cn-' + id).length, 1, id);
    }
    assert.match(html, /我的 Agent 协作网络/);
    assert.doesNotMatch(
      source,
      /\/api\/agent|humanRequest\(['"](?:messages|tasks|decisions)|localStorage\.setItem|sessionStorage|window\.openai|示例数据|localhost/
    );
  }
});

test('a central position is based on distinct partners, never name, duplicate traffic, outside work or permission', () => {
  const data = graph(5);
  const repeated = { ...data.tasks[0], from: data.tasks[1].to };
  for (let i = 0; i < 30; i++) data.tasks.push({ ...repeated, ref: 100 + i });
  const outside = { ...data.tasks[1], ref: 300, from: { agentId: null, handle: 'Other' }, state: 'blocked' };
  const stale = { ...data.tasks[2], ref: 301, stale: true, state: 'blocked' };
  const result = networkModel({ ...data, tasks: [outside, stale, ...data.tasks] });
  assert.equal(result.center.id, data.agents[4].id);
  assert.equal(result.center.peers.size, 4);
  assert.equal(result.groups.size, 5);
  assert.equal(result.blocked.length, 1);
  assert.equal(result.order.length, 5);
  assert.equal(new Set(result.order.map((x: any) => x.name)).size, 5);
  assert.equal(result.tasks.size, data.tasks.length + 2);
  assert.equal(networkModel(graph(4, false, true)).center, null);
  assert.equal(networkModel(graph(2)).center, null);
});

test('the combined view keeps every session and each public handoff reachable for dense and isolated rooms', () => {
  for (const n of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 25]) {
    for (const kind of ['star', 'dense', 'isolated']) {
      const example = graph(n, kind === 'dense', kind === 'isolated');
      const view = networkModel(example);
      const { left, right, rooms } = networkColumns(view);
      assert.equal(rooms.length, 1);
      const ids = [...left, ...right].map(a => a.id);
      assert.equal(ids.length, n);
      assert.equal(new Set(ids).size, n);
      for (const a of view.order) {
        const focus = focusedHandoff(view, a.id);
        if (a.tasks.length) assert([focus.from.agentId, focus.to.agentId].includes(a.id));
        else assert.equal(focus, null);
      }
      for (const job of example.tasks) {
        const found = view.tasks.get(job.ref);
        assert(ids.includes(found.from.agentId) && ids.includes(found.to.agentId));
        assert(view.agents.get(found.from.agentId).tasks.includes(found));
        assert(view.agents.get(found.to.agentId).tasks.includes(found));
      }
    }
  }
});

test('only my sessions have owner controls, and member IDs and live routes must match the same authorized room', () => {
  const own = graph(1);
  const peers = [
    { memberId: 'b', handle: 'peer/codex', roomId: 'r', tool: 'codex' },
    { memberId: 'c', handle: 'peer/codex', roomId: 'r2', tool: 'codex' },
  ];
  const model = networkModel({
    ...own,
    rooms: [...own.rooms, { id: 'r2', name: 'Test' }],
    peers,
    traffic: {
      items: [
        { seq: 5, from: 'm0', to: ['b', 'c'], roomId: 'r', kind: 'message' },
        { seq: 4, from: 'b', to: ['c'], roomId: 'r2' },
      ],
    },
  });
  assert.equal(model.traffic.length, 1);
  assert.equal(model.traffic[0].to.length, 1);
  assert.equal(model.agents.get(model.traffic[0].from).mine, true);
  assert.equal(model.agents.get(model.traffic[0].to[0]).mine, false);
  const { left, right } = networkColumns(model);
  assert.equal(left.length, 1);
  assert.equal(right.length, 2);
  assert.notEqual(right[0].id, right[1].id);
  assert.equal(model.watermark, 5);
});
