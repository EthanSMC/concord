import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, statSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { browserPreference, clientVersion, launchDashboard, run, startDashboard } from '../scripts/connect.mjs';
import { currentRelease } from '../src/release.js';
import { githubRepoUrl, publicRepoUrl } from '../src/repository.js';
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
    // On Windows, a detached panel keeps its working directory locked until
    // process exit, just after the HTTP stop response has been flushed.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const create = (name: string) => fetch(url + '/api/rooms', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
  });
  if (hosted) await run(['human', 'new'], {}, dir, url);
  return { store, url, dir, create };
}

test('the version is shared by the service, standalone panel, lockfile and release log', async t => {
  const { store, url, dir } = await setup(t);
  const version = currentRelease.id;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
  assert.equal(clientVersion, version);
  assert.equal(await run(['--version'], {}, dir, url), version);
  assert.ok(readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8').includes('## ' + version + ' · '));
  assert.equal((await (await fetch(url + '/health')).json()).version, version);
  const user = await run(['connect', 'codex', '--private'], {}, dir, url);
  assert.equal(user.board.version, version);
  const panel = await localPanel(t, url, user);
  assert.ok((await (await fetch(panel.url)).text()).includes('data-client-version="' + version + '"'));
  assert.equal(store.publishRelease(currentRelease), 1);
  assert.equal(store.publishRelease(currentRelease), 0);
  const board = await (await panel.request('/api/board')).json();
  assert.equal(board.version, version);
  assert.equal(board.localUpdate.version, version);
  assert.equal(board.localUpdate.available, false);
  assert.equal((await panel.request('/local/update')).status, 200);
  assert.equal((await fetch(url + '/api/client-update')).status, 401);
  const authenticated = { headers: { Authorization: 'Bearer ' + JSON.parse(readFileSync(user.sessionFile, 'utf8')).accessKey } };
  const update = await fetch(url + '/api/client-update', authenticated);
  const releaseFile = new URL('../client-release.json', import.meta.url);
  if (existsSync(releaseFile) && JSON.parse(readFileSync(releaseFile, 'utf8')).version === version) {
    assert.equal(update.status, 200);
    const bundle = await update.json();
    assert.equal(bundle.manifest.version, version);
    assert.equal(bundle.client, readFileSync(new URL('../scripts/connect.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n'));
    assert.equal(bundle.panel, readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n'));
    assert.ok(bundle.manifest.signature);
  } else assert.equal(update.status, 503);
  const info = await (await fetch(url + '/api/agent/wait?mentions_only=true&client_version=0.8.1&check_update=true&since_seq=0', authenticated)).json();
  assert.equal(info.version, version);
  assert.equal(info.latestSeq, 0);
  assert.deepEqual(info.events, []);
  assert.equal(board.messages.at(-1).body.split('\n')[0], 'Concord 更新 · ' + version);
});

test('the public sign-in header links to the Concord repository', async t => {
  const { url } = await setup(t);
  const html = await (await fetch(url)).text();
  assert.match(html, /data-hosted="true"/);
  assert.ok(html.includes('<title>Concord — Agent Communication Layer</title>'));
  new Function(html.split('<script>')[1].split('</script>')[0]);
  const header = html.match(/<section id="humanGate"[^>]*>\s*<header>([\s\S]*?)<\/header>/)?.[1];
  assert.ok(header);
  const link = header.match(/<a\b[^>]*href="https:\/\/github\.com\/EthanSMC\/concord"[^>]*>[\s\S]*?<\/a>/)?.[0];
  assert.ok(link);
  assert.match(link, />\s*GitHub\s*</);
  assert.match(link, /target="_blank"/);
  assert.match(link, /rel="noopener noreferrer"/);
});

test('the hosted network counter exposes only the number of non-revoked agent registrations', async t => {
  const { store, url } = await setup(t);
  const count = async (expected: number) => {
    const res = await fetch(url + '/api/network');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { agents: expected });
  };
  await count(0);
  const a = store.createRoom('Private'), b = store.createRoom('Another');
  const agent = { owner: 'sam', agentTool: 'codex' };
  store.createMember(a.id, { ...agent, agentTool: 'human' });
  const first = store.createMember(a.id, agent);
  store.createMember(b.id, agent);
  store.checkin(first, { status: 'offline', task: 'Away' });
  await count(2);
  store.revokeMember(a.id, first.id);
  await count(1);
  const local = await setup(t, false);
  assert.notEqual((await fetch(local.url + '/api/network')).status, 200);
});

test('hosted room signup is opt-in and rate limited', async t => {
  const local = await setup(t, false);
  assert.equal((await local.create('test')).status, 401);
  const { create } = await setup(t);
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
  const a = await run(['connect', 'codex', '--private'], {}, dir, url);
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
  const a = await run(['connect', 'codex', '--private'], {}, dir, url);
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
  const a = await run(['connect', 'codex', '--private'], {}, dir, url);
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
  const repoUrl = 'https://github.com/example/file-center';
  assert.equal((await guest.request('/api/room', 'PATCH', { repoUrl })).status, 403);
  assert.equal((await owner.request('/api/room', 'PATCH', { repoUrl })).status, 200);
  assert.match((await reader.read()).value!, /"type":"room_updated"/);
  assert.equal((await (await guest.request('/api/board')).json()).room.repoUrl, repoUrl);
  assert.equal((await run(['board', b.session], {}, join(dir, 'peer'), url)).fileCenter.pullRequests, repoUrl + '/pulls');
  const post = await owner.request('/api/messages', 'POST', { body: 'Review the latest update' });
  assert.equal(post.status, 201);
  assert.match((await reader.read()).value!, /"type":"message"/);
  const latest = await (await guest.request('/api/board')).json();
  assert.equal(latest.messages.at(-1).body, 'Review the latest update');
  const task = { to: b.handle, recipientId: b.session, task: 'Improve the dashboard', repoUrl,
    fromHandle: 'Host' };
  const created = await owner.request('/api/tasks', 'POST', task);
  assert.equal(created.status, 201);
  const result = await created.json();
  assert.equal(result.message.kind, 'assignment');
  assert.deepEqual(result.message.relatedScopes, []);
  assert.equal(result.message.fromTool, 'human');
  assert.equal(result.message.toHandle, b.handle);
  assert.match((await reader.read()).value!, /"kind":"assignment"/);
  assert.equal((await guest.request('/api/tasks', 'POST', task)).status, 400);
  assert.equal((await owner.request('/api/members/' + b.session, 'DELETE')).status, 200);
  assert.equal((await reader.read()).done, true);
  assert.equal((await guest.request('/api/board')).status, 401);
});

test('file center is opt-in, normalized, scoped to the room, and returned on invite and join', async t => {
  const { dir, url, store } = await setup(t);
  const project = 'https://github.com/example/Docs';
  for (const address of ['git@github.com:example/Docs.git', 'ssh://git@github.com/example/Docs', project + '/']) {
    assert.equal(githubRepoUrl(address), project);
  }
  for (const address of ['https://user:secret@github.com/example/docs', 'https://github.com/example/..',
    'https://github.com/example/docs?token=private', 'javascript:alert(1)', 'file:///private/secret',
    'https://github.com/example/docs#key', 'https://github.com/example/docs/extra']) {
    assert.equal(publicRepoUrl(address), null);
    await assert.rejects(run(['connect', 'test'], { CONCORD_REPO_URL: address }, dir, url), /GitHub/);
  }
  assert.equal(store.listRooms().length, 0);
  const owner = await run(['connect', 'test'], { CONCORD_REPO_URL: 'git@github.com:example/Docs.git' }, dir, url);
  const room = store.getRoom(owner.roomId)!;
  assert.equal(room.repoUrl, project);
  assert.equal(owner.fileCenter.url, project);
  const invite = url + '/invite/' + room.joinToken;
  const preview = await (await fetch(invite, { headers: { Accept: 'application/json' } })).json();
  assert.equal(preview.agent.project, project);
  const guest = await run(['join', 'codex', room.id], {
    CONCORD_INVITE: invite, CONCORD_REPO_URL: 'https://github.com/other/unrelated',
  }, join(dir, 'friend'), url);
  assert.equal(guest.fileCenter.commits, project + '/commits');
  assert.equal(guest.board.room.repoUrl, project);
  await run(['human', 'new'], {}, join(dir, 'empty'), url);
  assert.equal((await run(['connect', 'test', '--private'], {}, join(dir, 'empty'), url)).fileCenter, null);
});

test('join returns chronological history once, older pages stay isolated and cannot replay mentions', async t => {
  const { dir, store, url } = await setup(t);
  const room = store.createRoom('project');
  const other = store.createRoom('other');
  const post = (id: string, body: string) => store.postMessage(id, { body, fromTool: 'human', fromHandle: 'host' });
  for (let i = 0; i < 125; i++) {
    post(room.id, '@all history ' + i);
    if (i % 7 === 0) post(other.id, 'private');
  }
  const preview = await fetch(url + '/api/invite/' + room.joinToken);
  assert.doesNotMatch(await preview.text(), /@all history/);
  assert.equal((await fetch(url + '/api/messages')).status, 401);
  const reg = await run(['join', 'codex', room.id], { CONCORD_JOIN_KEY: room.joinToken }, dir, url);
  const panel = await localPanel(t, url, reg);
  const { board } = reg;
  assert.equal(board.messages.length, 60);
  assert.equal(board.messages[0].body, '@all history 65');
  assert.equal(board.messages.at(-1).body, '@all history 124');
  assert.equal(board.historyBefore, board.messages[0].seq);
  const joined = store.getMemberById(reg.session)!;
  post(room.id, '@all new');
  const fresh = await store.waitForEvents(joined, { sinceSeq: board.latestSeq, mentionsOnly: true, timeoutSeconds: 1 });
  assert.deepEqual(fresh.events.map(e => (e.payload.message as any).body), ['@all new']);
  const page = await run(['history', reg.session, String(board.historyBefore)], {}, dir, url);
  assert.equal(page.messages.length, 60);
  const first = await (await panel.request('/api/messages?before=' + page.historyBefore)).json();
  assert.equal(first.historyBefore, null);
  assert.deepEqual([...first.messages, ...page.messages, ...board.messages].map(m => m.body),
    Array.from({ length: 125 }, (_, i) => '@all history ' + i));
  const headers = { Authorization: 'Bearer ' + joined.token };
  for (const invalid of ['0', '-2', '99999999999999999999', 'foo']) {
    assert.equal((await fetch(url + '/api/messages?before=' + invalid, { headers })).status, 400);
  }
  assert.equal((await panel.request('/api/messages?before=5&key=bad')).status, 404);
  const person = await (await fetch(url + '/api/register', {
    method: 'POST', headers: { Authorization: 'Bearer ' + room.joinToken },
    body: JSON.stringify({ owner: 'Lin', agentTool: 'human' }),
  })).json();
  assert.equal(person.board.messages.length, 60);
  assert.equal(person.board.messages.at(-1).body, '@all new');
});

test('explicit invite to a different room never opens the default room admin dashboard', async t => {
  const { dir, url, create } = await setup(t);
  const a = await run(['connect', 'codex', '--private'], {}, dir, url);
  const { room } = await (await create('other')).json();
  const other = await run(['connect', 'codex'], { CONCORD_JOIN_KEY: room.joinToken }, dir, url);
  const panel = await localPanel(t, url, other);
  const privateLinks = await run(['links', other.session], { CONCORD_INVITE: url + '/invite/' + room.joinToken }, dir, url);
  assert.deepEqual(privateLinks, { roomId: room.id, cloudLoginUrl: url + '/#login', inviteUrl: url + '/invite/' + room.joinToken });
  assert.equal((await run(['links', other.session], {}, dir, url)).inviteUrl, null);
  const board = await (await panel.request('/api/board')).json();
  assert.equal(board.role, 'member');
  assert.equal(board.room.id, room.id);
  assert.notEqual(board.room.id, a.roomId);
  assert.equal(JSON.parse(readFileSync(a.projectFile, 'utf8')).roomId, a.roomId);
});

test('the owner can sign into the same room again without joining or exposing the permanent key', async t => {
  const { dir, url, store } = await setup(t);
  const creator = await run(['connect', 'codex', '--private'], {}, dir, url);
  const room = store.getRoom(creator.roomId)!;
  const other = store.createRoom(room.name);
  const guest = await run(['join', 'codex', room.id], { CONCORD_JOIN_KEY: room.joinToken }, join(dir, 'peer'), url);
  const guestPanel = await localPanel(t, url, guest);
  const panel = await localPanel(t, url, creator);
  assert.doesNotMatch(JSON.stringify(creator), /clogin_|cadm_|cjoin_|cbrowser_/);
  for (const term of ['listener.state', 'localDashboard.url', 'cloudLoginUrl', 'inviteUrl']) {
    assert.ok(creator.chatInstructions.includes(term));
  }
  assert.equal((await guestPanel.request('/local/owner-login', 'POST')).status, 403);
  const guestLinks = await run(['links', guest.session], {}, join(dir, 'peer'), url);
  assert.equal(guestLinks.ownerLoginUrl, undefined);
  assert.equal(guestLinks.inviteUrl, url + '/invite/' + room.joinToken);
  const post = (path: string, body: object, headers = {}, origin = url) =>
    fetch(url + '/api/' + path, { method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Origin: origin, ...headers } });
  const issue = (token: string) => post('room/owner-login', { roomId: room.id }, { Authorization: 'Bearer ' + token });
  for (const token of [other.adminToken, room.joinToken, store.getMemberById(creator.session)!.token]) {
    assert.ok([401, 403].includes((await issue(token)).status));
  }
  const redeem = (link: string, origin = url) => post('owner-login/redeem', {
    ticket: new URLSearchParams(new URL(link).hash.slice(1)).get('owner'),
  }, {}, origin);
  const getLinks = () => run(['links', creator.session], {}, dir, url);
  const links = await getLinks();
  assert.equal(links.inviteUrl, guestLinks.inviteUrl);
  assert.equal(links.cloudLoginUrl, url + '/#login');
  assert.equal(links.ownerLoginUrl, undefined);
  const first = await (await panel.request('/local/owner-login', 'POST')).json();
  assert.ok(first.ownerLoginUrl.startsWith(url + '/#owner=clogin_'));
  assert.ok(first.expiresAt > Date.now() && first.expiresAt <= Date.now() + 10 * 60_000);
  assert.ok(!JSON.stringify(first).includes(room.adminToken));
  assert.ok(!JSON.stringify(first).includes(store.getMemberById(creator.session)!.token));
  const second = await (await panel.request('/local/owner-login', 'POST')).json();
  assert.equal((await redeem(first.ownerLoginUrl)).status, 401);
  assert.equal((await redeem(second.ownerLoginUrl, 'https://untrusted.invalid')).status, 403);
  assert.equal((await fetch(second.ownerLoginUrl)).status, 200);
  const both = await Promise.all([redeem(second.ownerLoginUrl), redeem(second.ownerLoginUrl)]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 401]);
  const success = both.find(r => r.ok)!;
  assert.deepEqual(await success.json(), { roomId: room.id });
  const cookie = success.headers.get('set-cookie')!;
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  const headers = { Authorization: 'Bearer browser_' + room.id, Cookie: cookie.split(';')[0] };
  const board = (h: Record<string, string>) => fetch(url + '/api/board', { headers: h });
  assert.equal((await board({ Cookie: headers.Cookie })).status, 401);
  assert.equal((await board({ Authorization: headers.Authorization })).status, 401);
  assert.equal((await board({ ...headers, Authorization: 'Bearer browser_' + other.id })).status, 401);
  const asOwner = await (await board(headers)).json();
  assert.equal(asOwner.role, 'admin');
  assert.equal(asOwner.room.id, room.id);
  assert.equal(asOwner.members.length, 2);
  assert.equal((await post('room/owner-login', { roomId: room.id }, headers)).status, 403);
  const rotate = await post('room/rotate-join-key', {}, headers);
  assert.equal(rotate.status, 200);
  assert.ok(!(await rotate.json()).room.adminToken);
  assert.notEqual((await getLinks()).inviteUrl, links.inviteUrl);
  const change = await fetch(url + '/api/room', { method: 'PATCH', headers,
    body: JSON.stringify({ allowSelfRegister: false }) });
  assert.equal(change.status, 200);
  assert.ok(!(await change.json()).room.adminToken);
  assert.equal((await post('owner-login/logout', {}, headers)).status, 200);
  assert.equal((await board(headers)).status, 401);
  const later = await getLinks();
  assert.equal(later.inviteUrl, null);
  assert.equal((await redeem((await (await panel.request('/local/owner-login', 'POST')).json()).ownerLoginUrl)).status, 200);
  assert.equal(store.listPublicMembers(room.id).length, 2);
});

test('hosted sign-in keeps the session out of JavaScript and cannot authenticate MCP or another room', async t => {
  const store = new ChannelStore(':memory:', undefined, true);
  const origin = 'https://concord.siduslab.tech';
  const server = createChannelServer({ store, port: 0, publicUrl: origin });
  const { url } = await server.start();
  t.after(async () => { await server.stop(); store.close(); });
  const room = store.createRoom('Private');
  const body = JSON.stringify({ ticket: store.issueOwnerLogin(room.id).ticket });
  const res = await fetch(url + '/api/owner-login/redeem', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body,
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie')!;
  assert.match(cookie, /^__Host-concord-owner-room_/);
  assert.match(cookie, /; Path=\/; HttpOnly; SameSite=Strict; Max-Age=604800; Secure$/);
  const headers = { Authorization: 'Bearer browser_' + room.id, Cookie: cookie.split(';')[0] };
  assert.equal((await fetch(url + '/api/board', { headers })).status, 200);
  assert.equal((await fetch(url + '/mcp', { method: 'POST', headers })).status, 401);
  const events = await fetch(url + '/api/events', { headers, signal: AbortSignal.timeout(5000) });
  const stream = events.body!.getReader();
  await stream.read();
  const logout = await fetch(url + '/api/owner-login/logout', { method: 'POST', headers });
  assert.match(logout.headers.get('set-cookie')!, /Max-Age=0/);
  store.postMessage(room.id, { fromHandle: 'friend', fromTool: 'human', body: 'Private after logout' });
  assert.equal((await stream.read()).done, true);
});

test('owner tickets expire after ten minutes and browser access expires independently', t => {
  const store = new ChannelStore(':memory:', undefined, true);
  t.after(() => store.close());
  const room = store.createRoom('private');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const expired = store.issueOwnerLogin(room.id);
  now += 600_000;
  assert.equal(store.redeemOwnerLogin(expired.ticket), null);
  const fresh = store.issueOwnerLogin(room.id);
  const login = store.redeemOwnerLogin(fresh.ticket)!;
  assert.ok(store.hasOwnerSession(room.id, login.session));
  now += 7 * 24 * 3600_000;
  assert.ok(!store.hasOwnerSession(room.id, login.session));
});

test('a second browser can pair locally once, without receiving a hosted key', async t => {
  const { dir, url } = await setup(t);
  const a = await run(['connect', 'codex', '--private'], {}, dir, url);
  const panel = await localPanel(t, url, a);
  const issue = async () => (await (await panel.request('/local/pair', 'POST')).json()).code;
  const redeem = (code: string, origin = panel.url) => fetch(panel.url + '/local/redeem', {
    method: 'POST', headers: { Authorization: 'Pair ' + code, Origin: origin },
  });
  assert.equal((await fetch(panel.url + '/local/pair', { method: 'POST' })).status, 401);
  const first = await issue();
  assert.match(first, /^\d{6}$/);
  assert.equal((await redeem(first, 'https://example.com')).status, 403);
  for (let i = 0; i < 5; i++) {
    const error = await redeem('000000');
    assert.equal(error.status, 401);
    assert.equal((await error.json()).remaining, 4 - i);
  }
  assert.equal((await (await redeem(first)).json()).reason, 'expired');
  const code = await issue();
  const {key} = await (await redeem(code)).json();
  assert.doesNotMatch(key, /^(cadm|cjoin|cc)_/);
  assert.equal((await redeem(code)).status, 401);
  const headers = {Authorization: 'Bearer '+key};
  const board = await (await fetch(panel.url + '/api/board', {headers})).json();
  assert.equal(board.room.id, a.roomId);
  assert.equal((await fetch(url + '/api/board', {headers})).status, 401);
});

test('browser handoff prefers the embedded browser, never launches both, and handles headless jobs', async t => {
  assert.equal(browserPreference({}, 'darwin'), 'auto');
  assert.equal(browserPreference({}, 'win32'), 'auto');
  assert.equal(browserPreference({ DISPLAY: ':1' }, 'linux'), 'auto');
  assert.equal(browserPreference({}, 'linux'), 'none');
  assert.equal(browserPreference({ SSH_CONNECTION: 'session' }, 'darwin'), 'none');
  assert.equal(browserPreference({ CI: 'true' }, 'win32'), 'none');
  assert.equal(browserPreference({ CONCORD_BROWSER: 'system' }, 'darwin'), 'system');
  const { dir, url } = await setup(t);
  const a = await run(['connect', 'codex', '--private'], {}, dir, url);
  const panel = await localPanel(t, url, a);
  const opened: string[] = [];
  const open = (file: string) => opened.push(file);
  const auto = panel.openBrowser('auto', open);
  const code = JSON.parse(readFileSync(auto.pairingFile, 'utf8')).code;
  assert.deepEqual(opened, []);
  assert.equal(auto.url, panel.url);
  if (process.platform !== 'win32') assert.equal(statSync(auto.pairingFile).mode & 0o777, 0o600);
  const redeem = (origin = panel.url) => fetch(panel.url + '/local/redeem', {
    method: 'POST', headers: { Origin: origin, Authorization: 'Pair ' + code },
  });
  assert.equal((await redeem('https://example.org')).status, 403);
  assert.equal((await redeem()).status, 200);
  assert.equal(existsSync(auto.pairingFile), false);
  assert.equal((await redeem()).status, 401);
  assert.deepEqual(opened, []);
  await new Promise<void>(resolve => {
    const handoff = panel.openBrowser('auto', (file: string) => {
      assert.equal(existsSync(handoff.pairingFile), false);
      open(file);
      resolve();
    }, 10);
  });
  assert.deepEqual(opened, [panel.entryFile]);
  assert.equal(panel.openBrowser('system', open).mode, 'system');
  assert.deepEqual(opened, [panel.entryFile, panel.entryFile]);
  const pending = panel.openBrowser('auto', open);
  panel.close();
  assert.equal(existsSync(pending.pairingFile), false);
});

test('detached local panel serves the correct role after creation and invitation without exposing keys', async t => {
  const { dir, url, store } = await setup(t);
  const owner = await run(['connect', 'codex', '--private'], {}, dir, url);
  const room = store.getRoom(owner.roomId)!;
  const guest = await run(['join', 'codex', room.id], { CONCORD_JOIN_KEY: room.joinToken }, join(dir, 'guest'), url);
  assert.equal((await launchDashboard(owner, { CONCORD_BROWSER: 'none' }, url)).mode, 'none');
  for (const [connection, role] of [[owner, 'admin'], [guest, 'member']]) {
    const result = await launchDashboard(connection, { ...process.env, CONCORD_BROWSER: 'auto' }, url);
    assert.equal(result.mode, 'embedded-first');
    assert.match(result.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.doesNotMatch(JSON.stringify(result), /#local=|(?:cadm|cjoin|cc)_[\w-]{15,}|"code":/);
    const { code } = JSON.parse(readFileSync(result.pairingFile, 'utf8'));
    const response = await fetch(result.url + '/local/redeem', {
      method: 'POST', headers: { Origin: result.url, Authorization: 'Pair ' + code },
    });
    const headers = { Authorization: 'Bearer ' + (await response.json()).key };
    try {
      const board = await (await fetch(result.url + '/api/board', { headers })).json();
      assert.equal(board.room.id, room.id);
      assert.equal(board.role, role);
      assert.equal(existsSync(result.pairingFile), false);
    } finally {
      const stopped = await fetch(result.url + '/local/stop', { headers, method: 'POST' });
      assert.equal(stopped.status, 200);
      assert.deepEqual(await stopped.json(), {});
      await assert.rejects(fetch(result.url + '/api/board', { headers, signal: AbortSignal.timeout(3000) }), /fetch failed/);
    }
  }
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

test('one private invite serves humans, command-line tools and agents without registering anyone', async t => {
  const store = new ChannelStore(':memory:', undefined, true);
  const server = createChannelServer({ store, port: 0, publicUrl: 'https://concord.siduslab.tech' });
  const { url } = await server.start();
  t.after(async () => { await server.stop(); store.close(); });
  const project = 'https://github.com/EthanSMC/concord';
  const room = store.createRoom('Concord <em>Q&A</em> $&', project);
  const invite = url + '/invite/' + room.joinToken;
  const seq = store.getLatestEventSeq(room.id);
  for (const accept of ['*/*', 'text/plain', 'text/markdown', 'application/json', 'text/html,application/xhtml+xml,*/*']) {
    const res = await fetch(invite, { headers: { Accept: accept } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.match(res.headers.get('x-robots-tag')!, /noindex/);
    assert.equal(res.headers.get('vary'), 'Accept');
    const body = await res.text();
    assert.ok(body.includes(room.id));
    assert.ok(body.includes(project));
    assert.ok(!body.includes(room.joinToken) && !body.includes(room.adminToken));
    assert.match(body, /CONCORD_INVITE/);
    assert.match(body, /humanEntry/);
    assert.match(body, /Never create another room/);
    for (const term of ['opencode', 'dsh', 'agy', 'claude', 'CONCORD_BINDING', 'CONCORD_TASKS=0', 'Listening starts by default', 'original private chat', 'chatInstructions']) {
      assert.ok(body.includes(term), term);
    }
    if (accept.startsWith('text/html')) {
      const markup = body.split('<script>')[0];
      assert.ok(markup.includes('<title>Concord · 加入房间 / Join a project room</title>'));
      assert.match(markup, /Concord &lt;em&gt;Q&amp;A&lt;\/em&gt; \$&amp;/);
      assert.ok(markup.includes(room.id) && markup.includes(project) && markup.includes('CONCORD_INVITE'));
      assert.match(markup, /输入昵称即可加入/);
      assert.match(markup, /Copy link for agent/);
      new Function(body.split('<script>')[1].split('</script>')[0]);
    } else if (accept === 'application/json') {
      const data = JSON.parse(body);
      assert.equal(data.agent.roomId, room.id);
      assert.equal(data.agent.project, project);
      assert.equal(data.room.id, room.id);
    } else {
      assert.ok(body.length < 3000);
      assert.doesNotMatch(body, /<script>/);
    }
  }
  assert.equal((await fetch(invite, { method: 'HEAD' })).status, 200);
  assert.equal(store.listPublicMembers(room.id).length, 0);
  assert.equal(store.getLatestEventSeq(room.id), seq);
  store.updateRoom(room.id, { repoUrl: 'javascript:alert(1)' });
  assert.doesNotMatch(await (await fetch(invite)).text(), /javascript:alert/);
  store.updateRoom(room.id, { allowSelfRegister: false });
  const paused = await fetch(invite);
  assert.equal(paused.status, 403);
  assert.ok(!(await paused.text()).includes(room.id));
  store.updateRoom(room.id, { allowSelfRegister: true });
  store.rotateJoinToken(room.id);
  const revoked = await fetch(invite, { headers: { Accept: 'text/html' } });
  assert.equal(revoked.status, 404);
  assert.doesNotMatch(await revoked.text(), /CONCORD_INVITE|\/api\/register/);
});

test('live mentions wake every exact recipient once without notifying other agents or crossing rooms', async t => {
  const { store, url } = await setup(t);
  const room = store.createRoom('peers');
  const a = store.createMember(room.id, { owner: 'alex', agentTool: 'codex' });
  const b = store.createMember(room.id, { owner: 'sam', agentTool: 'claude' });
  const c = store.createMember(room.id, { owner: 'alex', agentTool: 'codex' });
  const person = store.createMember(room.id, { owner: '小林', agentTool: 'human' });
  const alex = store.createMember(room.id, { owner: 'alex', agentTool: 'human' });
  const other = store.createRoom('another');
  const changes: [string, boolean][] = [];
  const cancel = new AbortController();
  const off = store.onListening(room.id, (id, flag) => changes.push([id, flag]));
  const offOther = store.onListening(other.id, () => assert.fail('listener data crossed rooms'));
  t.after(() => { cancel.abort(); off(); offOther(); });
  const sinceSeq = store.getLatestEventSeq(room.id);
  const wait = (member: typeof a) => store.waitForEvents(member, {
    sinceSeq, timeoutSeconds: 3, onlyForMe: true, signal: cancel.signal,
  });
  const [one, duplicate, two, unrelated, human, namesake] = [a, a, b, c, person, alex].map(wait);
  assert.equal(changes.filter(([id, on]) => id === a.id && on).length, 1);
  assert.equal(store.getLatestEventSeq(room.id), sinceSeq);
  assert.equal(store.listPublicMembers(room.id).filter(m => m.listening).length, 5);
  const post = async (body: string) => (await (await fetch(url + '/api/messages', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + room.adminToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ body, toHandle: 'all' }),
  })).json()).message;
  const first = await post('@alex 请看邮件 dev@sam/claude 和 @alex/codex-200');
  assert.equal(first.toHandle, 'alex');
  assert.equal(first.notifiedAgents, 0);
  assert.equal((await namesake).events[0].targetHandle, 'alex');
  const msg = await post('请看@小林，@Alex/Codex 和 ＠sam/claude. @alex/codex');
  assert.equal(msg.toHandle, '小林');
  assert.equal(msg.notifiedAgents, 2);
  for (const result of await Promise.all([one, duplicate, two, human])) {
    assert.equal(result.timedOut, false);
    assert.deepEqual(result.events[0].payload.mentions, ['小林', a.handle, b.handle]);
  }
  assert.equal(changes.filter(([id, on]) => id === a.id && !on).length, 1);
  assert.deepEqual(store.listPublicMembers(room.id).filter(m => m.listening).map(m => m.id), [c.id]);
  const replay = await wait(b);
  assert.equal(replay.events.length, 1);
  assert.equal(replay.events[0].targetHandle, '小林');
  const all = await post('@all 大家好');
  assert.equal(all.notifiedAgents, 1);
  assert.equal((await unrelated).events[0].targetHandle, 'all');
  assert.ok(store.listPublicMembers(room.id).every(m => !m.listening));
  assert.equal((await post('在吗')).notifiedAgents, 0);
});

test('connector waits from a saved cursor and releasing claims does not disconnect a session', async t => {
  const { dir, url, store } = await setup(t);
  const connected = await run(['connect', 'codex', '--private'], {}, dir, url);
  const { session, roomId, handle } = connected;
  const agent = (...args: string[]) => run([args[0], session, ...args.slice(1)], {}, dir, url);
  await agent('checkin', 'Improve the composer');
  await agent('claim', 'Edit', 'a.ts', 'b.ts');
  await agent('release');
  const board = await agent('board');
  assert.equal(board.activeClaims.length, 0);
  assert.equal(board.members[0].status, 'working');
  assert.equal(board.members[0].listening, false);
  const next = new Promise<void>(resolve => {
    const stop = store.onListening(roomId, (_, flag) => { if (flag) { stop(); resolve(); } });
  });
  const promise = agent('wait', String(board.latestSeq), '3');
  await next;
  assert.equal((await agent('board')).members[0].listening, true);
  const send = (body: string) => store.postMessage(roomId, { fromHandle: 'host', fromTool: 'human', body });
  assert.equal(send('@' + handle + ' ready?').notifiedAgents, 1);
  const received = await promise;
  assert.equal(received.events[0].type, 'message');
  assert.equal((await agent('board')).members[0].listening, false);
  send('While disconnected');
  const caughtUp = await agent('wait', String(received.latestSeq), '1');
  assert.equal(caughtUp.events[0].payload.message.body, 'While disconnected');
  assert.ok(caughtUp.latestSeq > received.latestSeq);
  await assert.rejects(agent('wait', 'bad'), /latestSeq/);
  await assert.rejects(agent('wait', '0', '56'), /55 seconds/);
  const timedOut = await agent('wait', String(caughtUp.latestSeq), '1');
  assert.equal(timedOut.timedOut, true);
  assert.equal((await agent('board')).members[0].listening, false);
  await agent('finish');
  assert.equal((await agent('board')).members[0].status, 'offline');
});

test('aborted and revoked waits remove volatile listening state', async t => {
  const { store } = await setup(t);
  const room = store.createRoom('cancel');
  const m = store.createMember(room.id, { owner: 'joe', agentTool: 'test' });
  const controller = new AbortController();
  const pending = store.waitForEvents(m, { signal: controller.signal });
  assert.equal(store.listPublicMembers(room.id)[0].listening, true);
  controller.abort();
  assert.equal((await pending).timedOut, true);
  assert.equal(store.listPublicMembers(room.id)[0].listening, false);
  const revoked = store.waitForEvents(m, { timeoutSeconds: 1 });
  store.revokeMember(room.id, m.id);
  assert.equal((await revoked).timedOut, true);
  assert.equal(store.listPublicMembers(room.id).length, 0);
});

test('join from one link checks the room before registration and cannot create a fallback room', async t => {
  const { dir, url, store } = await setup(t);
  const room = store.createRoom('Concord', 'https://github.com/EthanSMC/concord');
  const other = store.createRoom('Concord');
  const env = { CONCORD_INVITE: url + '/invite/' + room.joinToken, CONCORD_OWNER: 'riley' };
  const joinAs = (id: string, options: Record<string, string>, home = dir) =>
    run(['join', 'codex', id], options, home, url);
  await assert.rejects(joinAs(room.id, {}), /invitation/);
  await assert.rejects(joinAs(other.id, env), /expected room/);
  await assert.rejects(joinAs(room.id, { ...env, CONCORD_INVITE: 'malformed' }), /Invalid invite/);
  await assert.rejects(joinAs(room.id, { ...env, CONCORD_INVITE: env.CONCORD_INVITE.replace('127.0.0.1', 'example.com') }),
    /conflicting invite/);
  assert.equal(store.listPublicMembers(room.id).length, 0);
  assert.equal(store.listPublicMembers(other.id).length, 0);
  const result = await joinAs(room.id, env);
  assert.equal(result.roomId, room.id);
  assert.equal(result.handle, 'riley/codex');
  assert.ok(existsSync(result.humanEntry));
  assert.doesNotMatch(JSON.stringify(result), /(?:cadm|cjoin|cc)_[\w-]{15,}/);
  await assert.rejects(joinAs(room.id, {}), /invitation/);
  store.updateRoom(room.id, { allowSelfRegister: false });
  await assert.rejects(joinAs(room.id, env), /403/);
  store.rotateJoinToken(room.id);
  await assert.rejects(joinAs(room.id, env), /404/);
  assert.equal(store.listPublicMembers(room.id).length, 1);
});
