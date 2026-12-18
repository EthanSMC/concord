import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';

const source = readFileSync(new URL('../src/ui/network-home.js', import.meta.url), 'utf8');
const { networkModel, networkFrame, networkPositions } = new Function(
  source + '\nreturn {networkModel,networkFrame,networkPositions};'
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
  assert.equal(networkFrame(result, 0).edges.length, 5);
  assert.equal(networkModel(graph(4, false, true)).center, null);
  assert.equal(networkModel(graph(2)).center, null);
});

test('all pages preserve distinct card positions, including one leftover peer and small phones', () => {
  for (const n of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 25]) {
    for (const kind of ['star', 'dense', 'isolated']) {
      const model = networkModel(graph(n, kind === 'dense', kind === 'isolated'));
      const pages = networkFrame(model, 0).pages;
      const visited = new Set<string>();
      for (let page = 0; page < pages; page++) {
        const frame = networkFrame(model, page);
        assert(frame.nodes.length <= 5);
        assert.equal(frame.page, page);
        frame.nodes.forEach((a: any) => visited.add(a.id));
        for (const [w, h, cw, ch] of [
          [270, 468, 110, 63],
          [352, 468, 111, 63],
          [429, 468, 119, 63],
          [560, 420, 135, 74],
          [785, 500, 157, 74],
        ]) {
          const { positions } = networkPositions(frame, w, h, cw, ch);
          const boxes: number[][] = [...positions.values()];
          assert.equal(boxes.length, frame.nodes.length);
          for (const [i, [x, y]] of boxes.entries()) {
            assert(x >= cw / 2 && x <= w - cw / 2 && y >= ch / 2 && y <= h - ch / 2);
            for (const [x2, y2] of boxes.slice(i + 1)) {
              assert(
                Math.abs(x - x2) >= cw + 2 || Math.abs(y - y2) >= ch + 4,
                kind + ' ' + n + ' ' + w + ' page ' + page
              );
            }
          }
        }
      }
      assert.equal(visited.size, n);
      // All entries remain reachable from the list and the handoff log,
      // including cross-page endpoints and a diagonal of the perimeter.
      for (const a of model.order) {
        const focused = networkFrame(model, 0, null, a.id);
        assert(focused.nodes.includes(a));
      }
      for (const j of model.tasks.values()) {
        const chosen = networkFrame(model, 0, j);
        assert(
          chosen.edges.some((e: any) => e.job.ref === j.ref),
          kind + ' ' + n + ' #' + j.ref
        );
      }
    }
  }
});
