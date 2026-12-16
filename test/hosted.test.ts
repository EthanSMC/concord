import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../scripts/connect.mjs';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';

async function setup(t: import('node:test').TestContext, hosted = true) {
  const store = new ChannelStore(':memory:', undefined, hosted);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const dir = mkdtempSync(join(tmpdir(), 'concord-test-'));
  t.after(async () => {
    await server.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const create = (name: string) => fetch(url + '/api/rooms', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
  });
  return { store, url, dir, create };
}

test('hosted room signup is opt-in and rate limited', async t => {
  const local = await setup(t, false);
  assert.equal((await local.create('test')).status, 401);
  const { create, url } = await setup(t);
  const html = await (await fetch(url)).text();
  assert.match(html, /data-hosted="true"/);
  new Function(html.split('<script>')[1].split('</script>')[0]);
  for (let i = 0; i < 5; i++) assert.equal((await create('sample')).status, 201);
  assert.equal((await create('sample')).status, 429);
});

test('same-name projects keep separate admin views and session keys', async t => {
  const { create, url } = await setup(t);
  const { room: a } = await (await create('alpha')).json();
  const { room: b } = await (await create('alpha')).json();
  assert.notEqual(a.id, b.id);
  const headers = { Authorization: 'Bearer ' + a.adminToken };
  const { rooms } = await (await fetch(url + '/api/rooms', { headers })).json();
  assert.deepEqual(rooms.map((r: { id: string }) => r.id), [a.id]);
  assert.ok(!rooms[0].adminToken);
  const registration = await fetch(url + '/api/register', {
    method: 'POST', headers: { Authorization: 'Bearer ' + a.joinToken },
    body: JSON.stringify({ owner: 'alex', agentTool: 'codex' }),
  });
  const { member } = await registration.json();
  const board = await fetch(url + '/api/board', { headers });
  assert.equal(board.headers.get('cache-control'), 'no-store');
  assert.ok(!(await board.text()).includes(member.token));
  const stream = await fetch(url + '/api/events', { headers: { Authorization: 'Bearer ' + member.token } });
  const reader = stream.body!.getReader();
  await reader.read();
  assert.equal((await fetch(url + '/api/members/' + member.id, { method: 'DELETE', headers })).status, 200);
  assert.ok((await reader.read()).done);
});

test('standalone connector reuses the local room, joins by invite and finishes a handoff', async t => {
  const { store, url, dir } = await setup(t);
  const a = await run(['connect', 'codex'], {}, dir, url);
  const b = await run(['connect', 'dsh'], {}, dir, url);
  const room = store.getRoom(a.roomId)!;
  assert.equal(a.roomId, b.roomId);
  assert.notEqual(a.session, b.session);
  assert.doesNotMatch(JSON.stringify(a), /(?:cadm|cjoin|cc)_[\w-]{15,}/);
  if (process.platform !== 'win32') assert.equal(statSync(a.sessionFile).mode & 0o777, 0o600);
  const peer = join(dir, 'other');
  const c = await run(['connect', 'cloud'], { CONCORD_INVITE: url + '/invite/' + room.joinToken }, peer, url);
  assert.equal(c.roomId, a.roomId);
  await run(['claim', a.session, 'Implement', 'lib/**'], {}, dir, url);
  await assert.rejects(run(['claim', c.session, 'Review', 'lib/a.ts'], {}, peer, url), /409/);
  const { accessKey } = JSON.parse(readFileSync(c.sessionFile, 'utf8'));
  assert.equal(store.claimScopes(store.getMemberByToken(accessKey)!, {
    intent: 'Review', scopes: ['lib/a.ts'], force: true,
  }).ok, false);
  await run(['finish', a.session, 'Ready for review'], {}, dir, url);
  const board = await run(['board', c.session], {}, peer, url);
  assert.equal(board.activeClaims.length, 0);
  assert.equal(board.messages.at(-1).body, 'Ready for review');
  store.rotateJoinToken(a.roomId);
  assert.equal((await run(['connect', 'codex'], {}, dir, url)).roomId, a.roomId);
  await assert.rejects(run(['connect', 'cloud'], {}, peer, url), /401/);
  await run(['connect', 'cloud'], { CONCORD_JOIN_KEY: store.getRoom(a.roomId)!.joinToken }, peer, url);
  assert.equal((await run(['connect', 'cloud'], {}, peer, url)).roomId, a.roomId);
});
