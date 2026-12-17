import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createChannelServer } from '../src/server.js';
import { ChannelStore } from '../src/store.js';

const offer = { profiles: ['login-smoke@1', 'node-test'], platform: 'macos', arch: 'arm64', nodeMajor: 22, availableSlots: 1 };
const publish = { action: 'publish', offer };
const query = { profile: 'login-smoke@1' };

function setup(t: TestContext) {
  const store = new ChannelStore(':memory:', undefined, true);
  const room = store.createRoom('Shared', 'https://github.com/example/test');
  const otherRoom = store.createRoom('Shared', room.repoUrl);
  const agent = (owner: string, roomId = room.id) => store.createMember(roomId, { owner, agentTool: 'codex' });
  const a = agent('macbook'), b = agent('mini'), other = agent('mini', otherRoom.id);
  const person = store.createMember(room.id, { owner: 'me', agentTool: 'human' });
  t.after(() => store.close());
  return { store, dir: store.capabilities, room, agent, a, b, other, person };
}

test('test offers expire after 90 seconds, can be replaced or withdrawn and do not create room activity', t => {
  const { store, dir, room, a, b, other } = setup(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const before = store.getLatestEventSeq(room.id);
  assert.deepEqual(dir.find(a, query).matches, []);
  dir.update(a, publish);
  dir.update(other, publish);
  assert.deepEqual(dir.find(a, query).matches, [], 'neither myself nor an agent in a different room');
  const first = dir.update(b, publish);
  assert.equal(first.expiresAt, new Date(now + 90_000).toISOString());
  now += 70_100;
  assert.equal(dir.find(a, query).matches[0].expiresInSeconds, 20);
  dir.update(b, { action: 'publish', offer: { ...offer, profiles: ['node-test'] } });
  assert.equal(dir.find(a, query).matches.length, 0);
  now += 20_001;
  assert.ok(dir.find(a, { profile: 'node-test' }).matches.length, 'replaces the previous timeout');
  now += 69_999;
  assert.deepEqual(dir.find(a, { profile: 'node-test' }).matches, []);
  dir.update(b, publish);
  for (let i = 0; i < 2; i++) assert.deepEqual(dir.update(b, { action: 'withdraw' }), { published: false });
  assert.deepEqual(dir.find(a, query).matches, []);
  assert.equal(store.getLatestEventSeq(room.id), before);
  assert.equal(store.taskPage(room.id).tasks.length, 0);
  assert.ok(!JSON.stringify(store.joinSnapshot(room.id)).includes(query.profile));
});

test('pausing availability, leaving a room and changing repositories invalidate previous offers', t => {
  const { store, room, dir, a, b, person } = setup(t);
  const list = () => dir.find(a, query).matches;
  for (const status of ['offline', 'blocked'] as const) {
    dir.update(b, publish);
    assert.equal(list().length, 1);
    store.checkin(b, { status, task: 'away' });
    assert.equal(list().length, 0);
    assert.throws(() => dir.update(b, publish), /available/);
    store.checkin(b, { status: 'idle', task: 'back' });
    assert.equal(list().length, 0);
  }
  dir.update(b, publish);
  store.updateRoom(room.id, { repoUrl: 'https://github.com/other/project' });
  assert.equal(list().length, 0);
  dir.update(b, publish);
  store.revokeMember(room.id, b.id);
  assert.equal(list().length, 0);
  for (const invalid of [b, person, { ...a, token: 'wrong' }]) {
    assert.throws(() => dir.update(invalid, publish), /agent session/);
    assert.throws(() => dir.find(invalid, query), /agent session/);
  }
});

test('another database connection can invalidate an offer without reviving it on reconnect', t => {
  const temp = mkdtempSync(join(tmpdir(), 'concord-offers-'));
  const db = join(temp, 'shared.db');
  const server = new ChannelStore(db);
  const other = new ChannelStore(db);
  t.after(() => {
    other.close();
    server.close();
    rmSync(temp, { recursive: true, force: true });
  });
  const room = server.createRoom('Test', 'https://github.com/example/test');
  const elsewhere = server.createRoom('Other', room.repoUrl);
  const [a, b, c] = ['requester', 'first', 'second'].map(owner =>
    server.createMember(room.id, { owner, agentTool: 'codex' }));
  const announce = () => server.capabilities.update(b, publish);
  const list = () => server.capabilities.find(a, query).matches.map(item => item.memberId).sort();
  announce();
  server.capabilities.update(c, publish);
  other.updateRoom(elsewhere.id, { repoUrl: null });
  assert.deepEqual(list(), [b.id, c.id].sort());
  for (const status of ['blocked', 'offline'] as const) {
    other.checkin(b, { status, task: 'stopped' });
    other.checkin(b, { status: 'working', task: 'reconnected' });
    assert.deepEqual(list(), [c.id], 'returning to work must not republish an old offer');
    announce();
    assert.deepEqual(list(), [b.id, c.id].sort());
  }
  other.updateRoom(room.id, { repoUrl: null });
  other.updateRoom(room.id, { repoUrl: room.repoUrl });
  announce();
  assert.deepEqual(list(), [b.id], 'only new offers survive a repository change');
  other.revokeMember(room.id, b.id);
  assert.deepEqual(list(), []);
});

test('matching ranks free slots and caps results without returning unrelated profiles or reserving work', t => {
  const { dir, agent, a } = setup(t);
  for (let i = 1; i <= 12; i++) {
    dir.update(agent('test' + i), { action: 'publish', offer: { ...offer, availableSlots: i } });
  }
  const result = dir.find(a, { ...query, platform: 'macos', arch: 'arm64', nodeMajor: 22 });
  assert.equal(result.truncated, true);
  assert.equal(result.source, 'self-reported');
  assert.equal(result.reserved, false);
  assert.equal(result.matches.length, 10);
  assert.equal(result.matches[0].availableSlots, 12);
  assert.ok(!JSON.stringify(result).includes('node-test'));
  for (const extra of [{ platform: 'linux' }, { arch: 'x64' }, { nodeMajor: 20 }, { profile: 'another@2' }]) {
    assert.deepEqual(dir.find(a, { ...query, ...extra }).matches, []);
  }
  assert.equal(dir.find(a, query).matches[0].availableSlots, 12);
});

test('MCP agents and REST publishers share only opted-in, validated offers within the same room', async t => {
  const { store, a, b, other, person, room } = setup(t);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const clients: Client[] = [];
  const rest = (key: string, body?: object, filter = '?profile=login-smoke%401') =>
    fetch(url + '/api/agent/capabilities' + (body ? '' : filter), {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    });
  const open = async (token: string) => {
    const client = new Client({ name: 'directory-test', version: '1' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }));
    return (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  };
  try {
    const sender = await open(a.token), joined = await open(room.joinToken);
    for (const bad of [
      { profiles: ['../private'] }, { profiles: ['cc_private'] }, { profiles: ['npm test'] },
      { profiles: ['a', 'a'] }, { profiles: [] }, { availableSlots: 0 }, { nodeMajor: 22.5 },
      { arch: 'unsupported' }, { env: 'forbidden' }, { path: '/home/private' },
    ]) {
      const res = await rest(b.token, { action: 'publish', offer: { ...offer, ...bad } });
      assert.equal(res.status, 400);
      assert.doesNotMatch(await res.text(), /forbidden|private/);
    }
    assert.equal((await rest(b.token, { ...publish, roomId: other.roomId })).status, 400);
    for (const key of [person.token, room.adminToken]) {
      assert.equal((await rest(key)).status, 403);
      assert.equal((await rest(key, publish)).status, 403);
    }
    assert.equal((await rest(room.joinToken, publish)).status, 401);
    for (const filter of ['', '?profile=a&profile=b', '?profile=a&roomId=other', '?profile=a&nodeMajor=22.0']) {
      assert.equal((await rest(a.token, undefined, filter)).status, 400);
    }
    assert.ok((await joined('channel_find', query)).isError);
    assert.ok((await joined('channel_find', { ...query, access_key: other.token })).isError);
    assert.ok((await sender('channel_capabilities', { ...publish, access_key: b.token })).isError);
    assert.equal((await rest(b.token, publish)).status, 200);
    const result = await sender('channel_find', query);
    assert.ok(!result.isError);
    const json = (result.content as { text: string }[])[0].text;
    assert.equal(JSON.parse(json).matches[0].memberId, b.id);
    assert.ok(![room.adminToken, room.joinToken, b.token, a.token].some(token => json.includes(token)));
    assert.deepEqual((await (await rest(other.token)).json()).matches, []);
    assert.ok(!(await joined('channel_capabilities', { action: 'withdraw', access_key: b.token })).isError);
    assert.deepEqual((await (await rest(a.token)).json()).matches, []);
    assert.ok(!(await joined('channel_capabilities', { ...publish, access_key: b.token })).isError);
    const filtered = await rest(a.token, undefined, '?profile=login-smoke%401&nodeMajor=22&platform=macos&arch=arm64');
    assert.equal((await filtered.json()).matches[0].memberId, b.id);
    assert.equal(store.taskPage(room.id).tasks.length, 0);
  } finally {
    for (const client of clients) await client.close().catch(() => {});
    await server.stop();
  }
});
