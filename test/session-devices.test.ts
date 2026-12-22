import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setupSessions } from './session-device-fixture.js';

test('a private pairing requires an active same-origin login, the exact check code and personal-device consent', async t => {
  const { invoke, store, person, web, fresh, room, base, guest, profile } = await setupSessions(t);
  const before = store.getLatestEventSeq(room.id);
  const status = () => invoke(fresh, ['device-status', 'codex']);
  assert.equal((await status()).state, 'unconfirmed');
  await assert.rejects(() => invoke(fresh, ['device-link', 'codex'], { CODEX_THREAD_ID: '' }), /exact_session/);
  const pending = await invoke(fresh, ['device-link', 'codex', 'Mini']);
  const url = new URL(pending.privateUrl);
  assert.equal(url.origin, base);
  assert.match(url.hash, /^#network-device=cnet_[\w-]{43}$/);
  assert(!JSON.stringify(pending).includes(fresh.env.CODEX_THREAD_ID));
  const ticket = url.hash.split('=')[1];
  const preview = { action: 'preview', ticket };
  const confirm = { action: 'confirm', ticket, code: pending.code, personal: true };
  assert.equal((await web(preview, { Cookie: '' })).status, 401);
  assert.equal((await web(confirm, { Origin: '' })).status, 403);
  assert.equal((await web(confirm, { Authorization: 'Bearer ' + person.key })).status, 403);
  assert.equal((await web({ ...confirm, personal: false })).status, 400);
  assert.equal((await web({ ...confirm, code: pending.code === '0000000000' ? '1111111111' : '0000000000' })).status, 403);
  const info = await (await web(preview)).json();
  assert.equal(info.label, 'Mini');
  assert.equal(info.code, pending.code);
  assert.equal((await status()).state, 'unconfirmed');
  const accepted = await (await web(confirm)).json();
  assert.equal(accepted.state, 'trusted');
  assert.equal((await web(confirm)).status, 410);
  const deviceId = accepted.deviceId;
  assert.deepEqual(await status(), { state: 'trusted', account: 'Alex', deviceId });
  assert.deepEqual(await (await web({ action: 'list' })).json(),
    { devices: [{ deviceId, code: pending.code, label: 'Mini' }] });
  const revoke = { action: 'revoke', deviceId };
  assert.equal((await profile(guest.id)(revoke)).status, 403);
  assert.deepEqual(await (await web(revoke)).json(), { state: 'revoked' });
  assert.deepEqual(await status(), { state: 'revoked' });
  assert.equal(store.getLatestEventSeq(room.id), before);
  assert.equal(store.network.snapshot(person.id).agents.length, 0);
  const dir = join(fresh.home, '.concord');
  const files = readdirSync(dir);
  assert(!files.some(s => s.startsWith('human-')));
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(dir, files.find(s => s.startsWith('personal-'))!)).mode & 0o077, 0);
  }
});

test('an explicit invite remains necessary, restart reuses the Agent and a fork keeps separate control', async t => {
  const { invoke, store, person, fresh, room, pair, fork, guest } = await setupSessions(t);
  const device = await pair();
  const other = store.createRoom('Second');
  store.humans.link(person.id, other.id, null);
  const enter = (client = fresh, target = room, args: string[] = [], text = '') =>
    invoke(client, ['join', 'codex', target.id, ...args], { CONCORD_LISTEN: '0', CONCORD_JOIN_KEY: target.joinToken }, text);
  const joinLocal = async (client = fresh, target = room) => {
    const choice = await enter(client, target);
    assert.equal(choice.localAccount, 'Alex');
    assert.deepEqual(choice.choices, ['local', 'once', 'later', 'cancel']);
    const joined = await enter(client, target, choice.actions.local);
    assert.equal(joined.network.state, 'linked');
    assert.equal(store.intake.allowed(target.id, joined.session), false);
    return joined;
  };
  const first = await joinLocal();
  assert.equal((await enter()).session, first.session);
  const otherRoom = await joinLocal(fresh, other);
  const child = await joinLocal(fork());
  const network = () => store.network.snapshot(person.id);
  assert.deepEqual(network().agents.map(a => a.sessions.length).sort(), [1, 2]);
  for (const secret of [person.id, device, fresh.env.CODEX_THREAD_ID, otherRoom.session]) {
    assert(!JSON.stringify(store.joinSnapshot(room.id)).includes(secret));
  }
  assert.notEqual(child.session, first.session);
  const later = fork(), alternate = fork();
  const unbound = await enter(later, room, ['--identity', 'later']);
  assert.equal(unbound.identity, 'later');
  const visitor = store.createMember(room.id, { owner: 'Guest', agentTool: 'human' });
  store.humans.link(guest.id, room.id, visitor.id);
  const once = await enter(alternate, room, ['--identity', 'once'], guest.key);
  assert.equal(once.identity, 'once');
  assert.equal(store.network.snapshot(guest.id).agents[0].sessions[0].memberId, once.session);
  assert.equal(network().agents.length, 2);
});

test('device and current conversation signatures bind the whole request and are single use', async t => {
  const { invoke, pair, fresh, api, base } = await setupSessions(t);
  await pair();
  const fetcher = globalThis.fetch;
  let proof: any;
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    if (url === base + '/api/session/device' && !proof) proof = JSON.parse(String(init.body));
    return fetcher(url, init);
  });
  await invoke(fresh, ['device-status', 'codex']);
  assert.equal(proof.action, 'identify');
  assert.notEqual(proof.sessionKey, proof.deviceKey);
  assert(!JSON.stringify(proof).includes(fresh.env.CODEX_THREAD_ID));
  assert(!JSON.stringify(proof).includes(fresh.home));
  const send = (overrides: object) => api('/api/session/device', undefined, { ...proof, ...overrides });
  assert.equal((await send({})).status, 409);
  assert.equal((await send({ service: 'https://other.invalid' })).status, 403);
  assert.equal((await send({ tool: 'claude' })).status, 403);
  assert.equal((await send({ sessionSignature: proof.deviceSignature })).status, 403);
  assert.equal((await send({ deviceSignature: proof.sessionSignature })).status, 403);
  assert.equal((await send({ at: Date.now() - 65_000 })).status, 403);
  assert.equal((await send({ account: 'fake' })).status, 400);
});

test('removing trust between authorization and linking invalidates the outstanding permit', async t => {
  const { invoke, pair, fresh, base, web, room, store, person } = await setupSessions(t);
  const deviceId = await pair();
  const enter = (args: string[] = []) => invoke(fresh, ['join', 'codex', room.id, ...args],
    { CONCORD_LISTEN: '0', CONCORD_JOIN_KEY: room.joinToken });
  const prompt = await enter();
  let revoked = false;
  const fetcher = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === base + '/api/agent/network-resume' && !revoked) {
      revoked = true;
      assert.equal((await web({ action: 'revoke', deviceId })).status, 200);
    }
    return fetcher(url, init);
  });
  const result = await enter(prompt.actions.local);
  assert.equal(revoked, true);
  assert.equal(result.network.state, 'unconfirmed');
  assert.equal(store.network.snapshot(person.id).agents.length, 0);
  assert.equal(store.intake.status(store.getMemberById(result.session)!).mode, 'chat_only');
});

test('an existing local account conflict blocks automatic identification and never silently switches people', async t => {
  const { pair, invoke, fresh, guest, room, store, person } = await setupSessions(t);
  await pair();
  await invoke(fresh, ['human', 'use'], {}, guest.key);
  assert.equal((await invoke(fresh, ['device-status', 'codex'])).state, 'account_conflict');
  assert.equal((await invoke(fresh, ['project-link', 'codex'])).state, 'account_conflict');
  const confirm = await invoke(fresh, ['join', 'codex', room.id], { CONCORD_JOIN_KEY: room.joinToken });
  assert.deepEqual(confirm.choices, ['once', 'later', 'cancel']);
  assert.equal(store.network.snapshot(person.id).agents.length, 0);
  assert.equal(store.network.snapshot(guest.id).agents.length, 0);
});
