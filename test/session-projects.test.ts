import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { machine, origin } from './access-fixture.js';
import { setupSessions } from './session-device-fixture.js';

async function setupProject(t: TestContext, history = 'all') {
  const f = await setupSessions(t);
  const { pair, command, a, old, fresh, invoke, web, store, person, room } = f;
  const deviceId = await pair();
  const binding = await command(old, ['bind-project', a.id, '--repo', 'example/project', '--history-max', history]);
  assert.equal(binding.state, 'bound');
  const control = (data: object, headers = {}) => web(data, headers, 'project');
  const prepare = async () => {
    const pending = await invoke(fresh, ['project-link', 'codex']);
    assert.equal(pending.state, 'confirmation_required', JSON.stringify(pending));
    const ticket = new URL(pending.privateUrl).hash.split('=')[1];
    const response = await control({ action: 'preview', ticket });
    assert.equal(response.status, 200);
    const info = await response.json();
    assert.equal(info.deviceId, deviceId);
    assert.equal(info.roomId, room.id);
    assert.equal(info.repoUrl, origin);
    const { roomId, consentId, project, fingerprint } = info;
    return { action: 'confirm', ticket, roomId, consentId, project, fingerprint, deviceId, automatic: true };
  };
  const enable = async () => {
    const confirmation = await prepare();
    assert.equal((await control(confirmation)).status, 200);
    return confirmation;
  };
  const check = (who = fresh, flags: string[] = [], env = {}) => invoke(who, ['check-room', 'codex', ...flags], env);
  const status = (who = fresh) => invoke(who, ['project-status', 'codex']);
  const inspect = () => store.network.snapshot(person.id);
  return { ...f, deviceId, binding, control, prepare, enable, check, status, inspect };
}

test('only the device owner can consent to automatic applications to the exact bound project', async t => {
  const f = await setupProject(t);
  const { prepare, control, guest, profile, check, status, fork, store, room, base, person, fresh } = f;
  const consent = await prepare();
  const seq = store.getLatestEventSeq(room.id);
  assert.equal((await profile(guest.id)(consent, {}, 'project')).status, 410);
  assert.equal((await control(consent, { Authorization: 'Bearer ' + person.key })).status, 403);
  assert.equal((await control({ ...consent, automatic: false })).status, 400);
  assert.equal((await control({ ...consent, fingerprint: '0'.repeat(64) })).status, 409);
  assert.equal((await check(fork())).state, 'choice_required');
  assert.equal((await control(consent)).status, 200);
  assert.equal((await control(consent)).status, 410);
  const operations: string[] = [];
  const fetcher = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    const path = new URL(url);
    assert.equal(path.origin, base);
    if (path.pathname === '/api/session/project') {
      const request = JSON.parse(String(init.body));
      for (const secret of [person.id, person.key, fresh.home, fresh.env.CODEX_THREAD_ID, origin]) {
        assert(!String(init.body).includes(secret));
      }
      operations.push(request.action);
    }
    return fetcher(url, init);
  });
  const parallel = await Promise.all([check(), check()]);
  assert.deepEqual(parallel.map(x => x.state).sort(), ['already_checked', 'pending']);
  const submitted = parallel.find(x => x.state === 'pending');
  assert.deepEqual(operations, ['check', 'apply']);
  assert(!JSON.stringify(submitted).includes(room.id));
  assert.equal((await status()).requestId, submitted.requestId);
  assert.deepEqual(operations, ['check', 'apply', 'status']);
  assert.equal((await status(fork())).state, 'not_applied');
  assert.notEqual((await check(fork())).requestId, submitted.requestId);
  assert.equal(store.listPublicMembers(room.id).length, 1);
  assert.equal(store.getLatestEventSeq(room.id), seq);
  assert.equal(f.inspect().agents.length, 0);
  assert(!JSON.stringify(store.joinSnapshot(room.id)).includes(submitted.requestId));
});

test('identical origins, a second binding, changed checkout and cancelled applications cannot trigger silent registration', async t => {
  const f = await setupProject(t);
  const { root, check, fork, fresh, enable, invoke, status, sponsor, command, store, room } = f;
  await enable();
  const other = machine(root, origin);
  assert.equal((await check(other)).state, 'unbound');
  assert.equal((await check({ ...other, home: fresh.home })).state, 'unbound');
  assert.equal((await check(fork(), [], { CONCORD_AUTO_DISCOVERY: '0' })).state, 'skipped');
  assert.equal((await check(fork(), [], { CONCORD_NETWORK_AUTO: '0' })).state, 'skipped');
  fresh.git('remote', 'set-url', 'origin', 'https://github.com/else/project');
  assert.equal((await check(fork())).state, 'choice_required');
  fresh.git('remote', 'set-url', 'origin', origin);
  const one = await check();
  assert.equal(one.state, 'pending');
  assert.equal((await invoke(fresh, ['project-cancel', 'codex'])).state, 'withdrawn');
  assert.equal((await status()).state, 'cancelled');
  const b = sponsor('Same project', other);
  await command(other, ['bind-project', b.a.id, '--repo', 'example/project', '--history-max', 'all']);
  assert.equal((await check(fork())).state, 'choice_required');
  assert.equal(store.listPublicMembers(room.id).length, 1);
});

test('partial-history and signed restricted enrollments remain on their existing protocol', async t => {
  const f = await setupProject(t, 'partial');
  assert.equal((await f.invoke(f.fresh, ['project-link', 'codex'])).state, 'choice_required');
  assert.equal((await f.check()).state, 'unbound');
  assert.equal((await f.discover()).state, 'pending');
  const next = await f.invoke(f.fresh, ['project-link', 'codex']);
  assert.equal(next.state, 'existing_entry');
  assert.equal(f.store.listPublicMembers(f.room.id).length, 1);
});

test('a lost response checks the original application, never submits a second one, and a revoked device stops retries', async t => {
  const { enable, check, base, status, web, deviceId, fork } = await setupProject(t);
  await enable();
  const fetcher = globalThis.fetch;
  const operations: string[] = [];
  let id;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const res = await fetcher(url, init);
    if (url === base + '/api/session/project') {
      const body = JSON.parse(String(init.body));
      operations.push(body.action);
      if (body.action === 'apply' && !id) {
        id = body.requestId;
        assert.equal((await res.json()).state, 'pending');
        throw Error('lost response');
      }
    }
    return res;
  });
  assert.equal((await check()).state, 'unavailable');
  const retry = await check(undefined, ['--fallback']);
  assert.equal(retry.state, 'pending');
  assert.equal(retry.requestId, id);
  assert.deepEqual(operations, ['check', 'apply', 'status']);
  assert.equal((await web({ action: 'revoke', deviceId })).status, 200);
  assert.equal((await status()).state, 'choice_required');
  assert.equal((await check(fork())).state, 'choice_required');
});

test('a revoked project or paused room never resurrects waiting applications after reopening', async t => {
  const { enable, control, check, status, store, room, fork } = await setupProject(t);
  const consent = await enable();
  assert.equal((await check()).state, 'pending');
  assert.equal((await control({ action: 'revoke', consentId: consent.consentId })).status, 200);
  assert.equal((await status()).state, 'choice_required');
  await enable();
  assert.equal((await check(fork())).state, 'pending');
  store.updateRoom(room.id, { allowSelfRegister: false });
  store.updateRoom(room.id, { allowSelfRegister: true });
  assert.equal((await check(fork())).state, 'choice_required');
  assert.equal((await control({ action: 'list' })).status, 200);
  assert.deepEqual((await (await control({ action: 'list' })).json()).projects, []);
});
