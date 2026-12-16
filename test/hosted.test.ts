import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { run, startDashboard } from '../scripts/connect.mjs';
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

async function localPanel(t: import('node:test').TestContext, url: string, connection: {
  session: string; sessionFile: string; humanEntry: string;
}) {
  const shortcut = readFileSync(connection.humanEntry, 'utf8');
  assert.match(shortcut, /dashboard/);
  assert.ok(shortcut.includes(connection.session));
  const panel = await startDashboard(dirname(connection.sessionFile), connection.session, url);
  t.after(panel.close);
  assert.match(panel.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const html = readFileSync(panel.entryFile, 'utf8');
  const key = html.match(/#local=([a-f0-9-]+)/)![1];
  assert.doesNotMatch(shortcut + html + JSON.stringify(panel), /(?:cadm|cjoin|cc)_[\w-]{15,}/);
  assert.ok(!(shortcut + JSON.stringify(panel)).includes(key));
  if (process.platform !== 'win32') {
    assert.equal(statSync(panel.entryFile).mode & 0o777, 0o600);
    assert.equal(statSync(connection.humanEntry).mode & 0o777, 0o700);
  }
  const headers = { Authorization: 'Bearer ' + key, Origin: panel.url, 'Content-Type': 'application/json' };
  const request = (path: string, method = 'GET', body?: object) =>
    fetch(panel.url + path, { method, headers, body: body && JSON.stringify(body) });
  return { ...panel, request, headers };
}

test('local dashboard requires its private launcher and only forwards room actions', async t => {
  const { dir, url } = await setup(t);
  const a = await run(['connect', 'codex'], {}, dir, url);
  const panel = await localPanel(t, url, a);
  const doc = await (await fetch(panel.url)).text();
  assert.ok(doc.includes('data-local="' + url + '"'));
  assert.ok(!doc.includes(panel.headers.Authorization.slice(7)));
  assert.equal((await fetch(panel.url + '/api/board')).status, 401);
  const crossSite = await fetch(panel.url + '/api/board', { headers: { ...panel.headers, Origin: 'https://example.com' } });
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.headers.get('access-control-allow-origin'), null);
  const wrongHost = await new Promise(resolve => {
    get(panel.url, { headers: { Host: 'example.com' } }, res => { res.resume(); resolve(res.statusCode); });
  });
  assert.equal(wrongHost, 403);
  for (const path of ['/api/rooms', '/api/register', '/api/members', '/mcp', '/api/messages?key=value']) {
    assert.equal((await panel.request(path, 'POST', {})).status, 404);
  }
  assert.equal((await panel.request('/api/messages', 'POST', { body: 'x'.repeat(32769) })).status, 413);
  const updated = await panel.request('/api/room', 'PATCH', { allowSelfRegister: false });
  assert.equal(updated.status, 200);
  assert.doesNotMatch(await updated.text(), /cadm_/);
  assert.equal((await panel.request('/local/stop', 'POST')).status, 200);
  assert.ok(!existsSync(panel.entryFile));
  assert.ok(existsSync(a.humanEntry));
});

test('two local dashboards sync live without sharing admin rights or session keys', async t => {
  const { dir, url, store } = await setup(t);
  const a = await run(['connect', 'codex'], {}, dir, url);
  const room = store.getRoom(a.roomId)!;
  const b = await run(['connect', 'dsh'], { CONCORD_JOIN_KEY: room.joinToken }, join(dir, 'peer'), url);
  const owner = await localPanel(t, url, a);
  const guest = await localPanel(t, url, b);
  const adminBoard = await (await owner.request('/api/board')).json();
  const memberBoard = await (await guest.request('/api/board')).json();
  assert.equal(adminBoard.role, 'admin');
  assert.equal(memberBoard.role, 'member');
  assert.equal(memberBoard.room.id, adminBoard.room.id);
  assert.equal(memberBoard.currentMember.id, b.session);
  assert.doesNotMatch(JSON.stringify(memberBoard), /(?:cadm|cjoin|cc)_[\w-]{15,}/);
  assert.equal((await guest.request('/api/room', 'PATCH', { allowSelfRegister: false })).status, 403);
  assert.equal((await fetch(guest.url + '/api/board', { headers: { Authorization: owner.headers.Authorization } })).status, 401);
  const stream = await guest.request('/api/events');
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  await reader.read();
  const post = await owner.request('/api/messages', 'POST', { body: 'Review the latest update' });
  assert.equal(post.status, 201);
  assert.match((await reader.read()).value!, /"type":"message"/);
  const latest = await (await guest.request('/api/board')).json();
  assert.equal(latest.messages.at(-1).body, 'Review the latest update');
  assert.equal((await owner.request('/api/members/' + b.session, 'DELETE')).status, 200);
  assert.equal((await reader.read()).done, true);
  assert.equal((await guest.request('/api/board')).status, 401);
});

test('explicit invite to a different room never opens the default room admin dashboard', async t => {
  const { dir, url, create } = await setup(t);
  const a = await run(['connect', 'codex'], {}, dir, url);
  const { room } = await (await create('other')).json();
  const other = await run(['connect', 'codex'], { CONCORD_JOIN_KEY: room.joinToken }, dir, url);
  const panel = await localPanel(t, url, other);
  const board = await (await panel.request('/api/board')).json();
  assert.equal(board.role, 'member');
  assert.equal(board.room.id, room.id);
  assert.notEqual(board.room.id, a.roomId);
  assert.equal(JSON.parse(readFileSync(a.projectFile, 'utf8')).roomId, a.roomId);
});

test('a second browser can pair locally once, without receiving a hosted key', async t => {
  const { dir, url } = await setup(t);
  const a = await run(['connect', 'codex'], {}, dir, url);
  const panel = await localPanel(t, url, a);
  const issue = async () => (await (await panel.request('/local/pair', 'POST')).json()).code;
  const redeem = (code: string, origin = panel.url) => fetch(panel.url + '/local/redeem', {
    method: 'POST', headers: { Authorization: 'Pair ' + code, Origin: origin },
  });
  assert.equal((await fetch(panel.url + '/local/pair', { method: 'POST' })).status, 401);
  const first = await issue();
  assert.match(first, /^\d{6}$/);
  assert.equal((await redeem(first, 'https://example.com')).status, 403);
  for (let i = 0; i < 5; i++) assert.equal((await redeem('000000')).status, 401);
  assert.equal((await redeem(first)).status, 401);
  const code = await issue();
  const {key} = await (await redeem(code)).json();
  assert.doesNotMatch(key, /^(cadm|cjoin|cc)_/);
  assert.equal((await redeem(code)).status, 401);
  const headers = {Authorization: 'Bearer '+key};
  const board = await (await fetch(panel.url + '/api/board', {headers})).json();
  assert.equal(board.room.id, a.roomId);
  assert.equal((await fetch(url + '/api/board', {headers})).status, 401);
});

test('friends join with a nickname, get unique member handles and can post as people', async t => {
  const { create, url } = await setup(t);
  const {room} = await (await create('design')).json();
  const join = async () => (await fetch(url+'/api/register', {
    method: 'POST',
    headers: {Authorization: 'Bearer '+room.joinToken, 'Content-Type': 'application/json'},
    body: JSON.stringify({owner:'小林', agentTool:'human',handle:'小林'}),
  })).json();
  const friend = await join();
  assert.equal(friend.member.handle, '小林');
  assert.equal((await join()).member.handle, '小林-2');
  const headers = { Authorization: 'Bearer '+friend.accessKey };
  const board = await (await fetch(url+'/api/board',{headers})).json();
  assert.equal(board.role,'member');
  assert.ok(!board.room.joinToken);
  const post = await (await fetch(url+'/api/messages',{method:'POST',headers,body:JSON.stringify({body:'你好'})})).json();
  assert.equal(post.message.fromHandle,'小林');
  assert.equal(post.message.fromTool,'human');
});
