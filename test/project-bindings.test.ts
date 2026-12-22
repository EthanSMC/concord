import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdtempSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createChannelServer } from '../src/server.js';
import { ChannelStore } from '../src/store.js';
import { run, runAccess } from '../scripts/connect.mjs';
import { fixture, machine, origin, drop } from './access-fixture.js';

const repo = 'example/project';
const create = ['create-project', 'codex', '--repo', repo];
const noFiles = () => { throw new Error('Unexpected repository configuration or SSH access.'); };
const session = () => ({ CODEX_THREAD_ID: randomUUID(), CONCORD_LISTEN: '0', CONCORD_BROWSER: 'none' });

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'concord-no-config-'));
  const store = new ChannelStore(join(root, 'store.db'), undefined, true);
  const server = createChannelServer({ store, port: 0 });
  t.after(async () => {
    await server.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { url: base } = await server.start();
  const host = { ...machine(root, origin), env: { ...session(), CONCORD_ROOM_NAME: 'Private room 75603' } };
  const other = { ...machine(root, 'https://github.com/Example/PROJECT.git'), env: session() };
  const command = (who: ReturnType<typeof machine>, args: string[], options: object = {}) =>
    runAccess(args, { ...who, base, transfer: noFiles, loadProject: noFiles, ...options });
  const owner = (args: string[] = create, opts?: object) => command(host, args, opts);
  const account = () => run(['human', 'new'], host.env, host.home, base);
  const apply = (opts: string[] = [], overrides?: object) =>
    command(other, ['discover', 'codex', '--wait', '0', ...opts], overrides);
  const api = (op: string, data: object, token?: string) => fetch(base + '/api/agent-access/' + op, {
    method: 'POST', body: JSON.stringify(data), headers: {
      'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }),
    },
  });
  const start = async (options: string[] = []) => {
    await account();
    const first = await owner([...create, ...options]);
    assert.equal(first.state, 'connected', first.reason || first.state);
    assert.equal(first.binding.state, 'bound');
    return first;
  };
  return { root, store, base, account, owner, apply, start, host, other, command, api };
}

test('a fresh DSH checkout uses its own session, never a room name or owner key, to request admission', async t => {
  const { old, fresh, store, a, base, room, command } = await fixture(t);
  const cwd = process.cwd();
  const env = { DSH_SESSION_ID: 'session-' + randomUUID(), CONCORD_ROOM_NAME: room.name,
    CONCORD_REPO_URL: 'origin', CONCORD_LISTEN: '0' };
  const calls: string[] = [];
  const fetcher = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path.endsWith('/lookup') || path.endsWith('/cloudapply')) {
      assert.equal(new Headers(init.headers).has('authorization'), false);
      for (const secret of [env.DSH_SESSION_ID, room.name, fresh.cwd, 'github.com', 'chuman_']) {
        assert.ok(!String(init.body).includes(secret));
      }
    }
    return fetcher(url, init);
  });
  process.chdir(fresh.cwd);
  try {
    const client = (args: string[], config: object = env) => run(args, config, fresh.home, base);
    const connect = () => client(['connect', 'dsh']);
    const choice = await connect();
    assert.equal(choice.state, 'project_choice');
    assert.equal(choice.sent, false);
    assert.equal(choice.needsHumanCredential, undefined);
    const guide = await client(['guide', 'dsh']);
    assert.deepEqual(guide.actions.discover.slice(2), ['discover', 'dsh', '--repo', repo, '--wait', '0']);
    const args = guide.actions.discover.slice(2);
    assert.deepEqual(choice.choices.joinExisting, args);
    const apply = () => client(args);
    const missing = await client(args, {});
    assert.equal(missing.state, 'exact_session_required');
    assert.equal(missing.sent, false);
    assert.match(missing.next, /DSH_SESSION_ID/);
    const wrong = await client(['discover', 'dsh', '--repo', 'example/different', '--wait', '0']);
    assert.equal(wrong.state, 'project_mismatch');
    assert.equal(wrong.sent, false);
    assert.deepEqual(calls, []);
    // A repo in the file center alone is not an open application route.
    const closed = await apply();
    assert.equal(closed.state, 'proof_required');
    assert.equal(closed.sent, false);
    assert.match(closed.next, /bind-project/);
    assert.deepEqual(calls, ['/api/agent-access/lookup']);
    const binding = await command(old, ['bind-project', a.id, '--repo', repo]);
    const pending = await apply();
    assert.equal(pending.state, 'pending');
    assert.equal(pending.sent, true);
    const saved = await client(['guide', 'dsh']);
    assert.deepEqual(saved.actions.resume.slice(2), args);
    fresh.git('remote', 'set-url', 'origin', 'https://github.com/example/different');
    assert.equal((await client(saved.actions.resume.slice(2))).state, 'project_mismatch');
    fresh.git('remote', 'set-url', 'origin', origin);
    assert.equal((await apply()).requestId, pending.requestId);
    assert.equal(calls.filter(x => x.endsWith('/cloudapply')).length, 1);
    assert.equal((await command(old, ['requests', a.id])).requests.length, 1);
    assert.equal(store.listPublicMembers(room.id).length, 1);
    await command(old, ['approve', a.id, '--request', pending.requestId, '--expect', pending.fingerprint]);
    assert.equal((await apply()).state, 'verification_required');
    const joined = await client([...args, '--expect-project', binding.projectFingerprint]);
    assert.equal(joined.state, 'connected');
    assert.equal(joined.access, 'direct-reply');
    assert.equal(joined.tasks, false);
    assert.equal(joined.history, 'none');
    assert.equal(store.getMemberById(joined.memberId)?.agentTool, 'dsh');
    assert.equal((await apply()).memberId, joined.memberId);
    assert.equal(store.listPublicMembers(room.id).length, 2);
    assert.equal(store.listRooms().length, 1);
    assert.ok(calls.every(path => path.startsWith('/api/agent-access/')));
    assert.equal(calls.filter(x => x.endsWith('/lookup')).length, 2);
    assert.ok(!readdirSync(join(fresh.home, '.concord')).some(name => name.startsWith('human-')));
  } finally { process.chdir(cwd); }
});

test('missing checkout and inherited room settings never start creation, even with an owner on disk', async t => {
  const { other, store, base } = await setup(t);
  const cwd = process.cwd();
  process.chdir(other.home);
  try {
    const env = { DSH_SESSION_ID: 'session-' + randomUUID(), CONCORD_ROOM_NAME: 'Existing', CONCORD_LISTEN: '0' };
    const client = (args: string[]) => run(args, env, other.home, base);
    const connect = () => client(['connect', 'dsh']);
    const empty = await connect();
    assert.equal(empty.state, 'project_required');
    assert.equal(empty.sent, false);
    assert.equal(empty.needsHumanCredential, undefined);
    assert.equal((await client(['connect', 'dsh', '--private'])).needsHumanCredential, true);
    await client(['human', 'new']);
    assert.equal((await connect()).state, 'project_required');
    assert.equal(store.listRooms().length, 0);
  } finally { process.chdir(cwd); }
});

test('one explicit create-project creates an identity, a binding and a bounded sponsor without publishing any files', async t => {
  const { store, owner, account, apply, host, other, command, base } = await setup(t);
  const wrong = await owner(['create-project', 'codex', '--repo', 'example/fork']);
  assert.equal(wrong.state, 'project_mismatch');
  assert.equal((await owner(['create-project', 'codex'])).state, 'repo_required');
  const prompt = await owner();
  assert.equal(prompt.needsHumanCredential, true);
  assert.equal(prompt.approvalHours, 24);
  assert.equal(prompt.repoUrl, origin);
  assert.equal(store.listRooms().length, 0);
  const { humanKey } = await account();
  const first = await owner();
  assert.equal(first.state, 'connected', first.reason || first.state);
  assert.deepEqual(first.taskConsent.choices, ['Chat Only','Request for Permission','Full Access']);
  assert.equal(first.binding.delegation, 'created');
  assert.equal(first.binding.historyMax, 'none');
  assert.ok(first.binding.expiresInSeconds <= 86400 && first.binding.expiresInSeconds > 86300);
  assert.match(first.binding.projectFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(first.listener.reason, 'opted-out');
  const retry = await owner();
  assert.equal(retry.session, first.session);
  assert.equal(retry.taskConsent, undefined);
  assert.equal(retry.binding.delegation, 'reused');
  assert.equal(retry.binding.expiresAt, first.binding.expiresAt);
  const room = store.getRoom(first.roomId)!;
  assert.equal(store.listRooms().length, 1);
  assert.equal(store.listPublicMembers(room.id).length, 1);
  assert.equal(store.humans.access(store.humans.resolve(humanKey)!, room.id)?.memberId, null);
  const localInfo = readFileSync(join(host.home, '.concord', 'hosted', host.checkout, 'project-setup.json'), 'utf8');
  assert.doesNotMatch(localInfo, /ticket|cadm_|cc_|chuman_/);
  assert.doesNotMatch(JSON.stringify(first), /cadm_|cjoin_|cc_[a-zA-Z0-9_-]{20,}|chuman_|"secret"/);
  const sent = await apply(['--direct-only']);
  assert.equal(sent.state, 'pending', JSON.stringify(sent));
  assert.equal(sent.projectTrust, 'unverified');
  assert.ok(!JSON.stringify(sent).includes(room.id));
  assert.ok(!JSON.stringify(sent).includes(room.name));
  assert.equal(store.listPublicMembers(room.id).length, 1);
  const queue = await owner(['requests', first.session]);
  assert.equal(queue.requests.length, 1);
  assert.equal(queue.requests[0].requestId, sent.requestId);
  const result = await owner(['approve', first.session, '--request', sent.requestId, '--direct-only']);
  assert.equal(result.state, 'approved');
  const joined = await apply();
  assert.equal(joined.state, 'connected', joined.state);
  assert.equal(joined.roomId, first.roomId);
  assert.equal(joined.projectTrust, 'unverified');
  assert.equal(joined.history, 'none');
  assert.equal(joined.replies, 'visible to the room');
  assert.equal((await command(other, ['history', 'codex'])).state, 'history_not_permitted');
  assert.equal((await apply()).memberId, joined.memberId);
  for (const box of [host, other]) {
    assert.equal(existsSync(join(box.home, drop)), false);
    assert.equal(existsSync(join(box.cwd, '.github')), false);
    assert.equal(box.git('status', '--porcelain'), '');
  }
  assert.ok(!readdirSync(join(other.home, '.concord')).some(name => name.startsWith('human-')));
  assert.equal((await run(['--version'], {}, host.home, base)).length > 0, true);
});

test('approval alone never joins an unverified project or starts work', async t => {
  const { store, owner, apply, start, api } = await setup(t);
  const { session, roomId, binding } = await start();
  const sent = await apply();
  assert.equal(sent.state, 'pending');
  await owner(['approve', session, '--request', sent.requestId, '--direct-only']);
  const review = await apply();
  assert.equal(review.state, 'verification_required');
  assert.equal(review.projectFingerprint, binding.projectFingerprint);
  assert.equal(review.connected, false);
  assert.ok(!JSON.stringify(review).includes(roomId));
  assert.equal(store.listPublicMembers(roomId).length, 1);
  let body: any;
  const send = async (op: string, data: any) => {
    if (op === 'redeem') body = data;
    return (await api(op, data)).json();
  };
  const joined = await apply(['--direct-only'], { send });
  assert.equal(body.confirmation, 'direct-only');
  assert.equal(joined.state, 'connected');
  assert.equal(joined.listening, false);
  assert.equal(joined.tasks, false);
  assert.equal(store.listPublicMembers(roomId).length, 2);
});

test('history requires both an independently pinned project and the approved applicant fingerprint', async t => {
  const { owner, start, store, command, apply, other } = await setup(t);
  const { session, roomId, binding } = await start(['--history-max', 'all']);
  store.postMessage(roomId, { fromHandle: 'Alice', fromTool: 'human', body: 'existing decision' });
  const pending = await apply(['--direct-only']);
  const granted = await owner(['approve', session, '--request', pending.requestId, '--expect', pending.fingerprint,
    '--history', 'all']);
  assert.equal(granted.state, 'approved');
  assert.equal((await apply()).state, 'verification_required');
  assert.equal((await apply(['--expect-project', 'a'.repeat(64)])).state, 'project_mismatch');
  assert.equal(store.listPublicMembers(roomId).length, 1);
  const verified = await apply(['--expect-project', binding.projectFingerprint]);
  assert.equal(verified.state, 'connected');
  assert.equal(verified.projectTrust, 'independently-confirmed');
  assert.equal(verified.identity, 'sponsor-confirmed');
  assert.deepEqual((await command(other, ['history', 'codex'])).messages.map((m: any) => m.body), ['existing decision']);
});

test('old rooms opt in without replacing an existing invitation, sponsor, member or project key', async t => {
  const f = await fixture(t);
  const { room, old, fresh, a, store, command, post, api, base, save, dir } = f;
  const before = post('earlier discussion');
  const discover = () => command(fresh, ['discover','codex','--wait','0'], { loadProject: noFiles });
  const enabled = await command(old, ['cloud-enable', a.id, '--grant-hours', '2', '--history-max', 'partial']);
  assert.equal((await discover()).sent, false, 'older configured rooms are not searchable');
  const bind = ['bind-project', a.id, '--repo', repo];
  assert.equal((await command(old, [...bind.slice(0,3), 'different/repo'])).state, 'project_mismatch');
  const bound = await command(old, bind);
  assert.equal(bound.state, 'bound', bound.state);
  assert.equal(bound.delegation, 'reused');
  assert.equal(bound.expiresAt, enabled.expiresAt);
  assert.equal(bound.grantId, enabled.grantId);
  assert.equal(bound.historyMax, 'partial');
  assert.equal((await command(old, bind)).projectFingerprint, bound.projectFingerprint);
  assert.equal(store.getRoom(room.id)!.joinToken, room.joinToken);
  assert.equal(store.listMessages(room.id)[0].id, before.id);
  assert.equal(store.listRooms().length, 1);
  assert.equal((await discover()).state, 'pending');
  const other = store.createMember(room.id, { owner: 'another', agentTool: 'codex' });
  const thread = randomUUID();
  save(join(dir, other.id + '.json'), { roomId: room.id, accessKey: other.token });
  save(join(dir, other.id + '.listener.json'), { adapter: 'codex', threadId: thread, base, roomId: room.id });
  const refusal = await command({ ...old, env: { CODEX_THREAD_ID: thread } }, ['bind-project', other.id, '--repo', repo]);
  assert.equal(refusal.state, 'handover_required');
  assert.equal((await command(old, ['audit',a.id])).grants.length, 1);
  for (const key of [room.joinToken, other.token, a.token]) {
    assert.equal((await api('/api/agent-access/bindproject', key, {})).status, 403);
    assert.equal((await api('/api/agent-access/unbindproject', key, {})).status, 403);
  }
});

test('two teams sharing a repository never receive a broadcast and a verified fingerprint selects exactly one', async t => {
  const { old, a, fresh, command, root, sponsor, room, store, api } = await fixture(t);
  const second = machine(root, origin);
  const target = sponsor('Same repository different group', second);
  const bind = (who: typeof old, id: string) => command(who, ['bind-project', id, '--repo', repo]);
  const one = await bind(old, a.id), two = await bind(second, target.a.id);
  assert.equal(one.state, 'bound');
  assert.equal(two.state, 'bound');
  assert.notEqual(one.projectFingerprint, two.projectFingerprint);
  const discover = (...params: string[]) => command(fresh, ['discover', 'codex', '--wait', '0', ...params]);
  const noMatch = await discover('--expect-project', 'f'.repeat(64));
  assert.equal(noMatch.sent, false);
  const ambiguous = await discover('--direct-only');
  assert.equal(ambiguous.state, 'ambiguous');
  assert.equal(ambiguous.sent, false);
  assert.equal(ambiguous.candidates, undefined);
  for (const value of [room.id, target.room.id, one.projectFingerprint, two.projectFingerprint]) {
    assert.ok(!JSON.stringify(ambiguous).includes(value));
  }
  for (const [host, id] of [[old, a.id], [second, target.a.id]] as const) {
    assert.deepEqual((await command(host, ['requests', id])).requests, []);
  }
  const selected = await discover('--expect-project', two.projectFingerprint);
  assert.equal(selected.state, 'pending');
  assert.equal((await command(old, ['requests', a.id])).requests.length, 0);
  assert.equal((await command(second, ['requests', target.a.id])).requests.length, 1);
  const approved = await command(second, ['approve', target.a.id, '--request', selected.requestId, '--direct-only']);
  assert.equal(approved.state, 'approved');
  assert.equal((await discover()).roomId, target.room.id);
  assert.equal(store.listPublicMembers(room.id).length, 1);
  assert.equal((await api('/api/agent-access/lookup', undefined, { repoUrl: origin })).status, 400);
});

test('late ambiguity sends nothing and retrying with an independent pin reaches only that group', async t => {
  const { old, a, fresh, command, root, sponsor } = await fixture(t);
  const first = await command(old, ['bind-project', a.id, '--repo', repo]);
  const second = machine(root, origin);
  const other = sponsor('Also here', second);
  const original = globalThis.fetch;
  let added = false;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const response = await original(url, options);
    if (url.endsWith('/lookup') && !added) {
      added = true;
      await command(second, ['bind-project', other.a.id, '--repo', repo]);
    }
    return response;
  });
  const result = await command(fresh, ['discover','codex','--wait','0']);
  assert.equal(result.state, 'ambiguous');
  assert.equal(result.sent, false);
  assert.deepEqual((await command(old, ['requests', a.id])).requests, []);
  assert.deepEqual((await command(second, ['requests', other.a.id])).requests, []);
  const explicit = await command(fresh, ['discover','codex','--wait','0','--expect-project',first.projectFingerprint]);
  assert.equal(explicit.state, 'pending');
  assert.equal((await command(old, ['requests', a.id])).requests.length, 1);
  assert.deepEqual((await command(second, ['requests', other.a.id])).requests, []);
});

test('closing discovery cancels only unclaimed cloud sessions and reopening cannot revive them', async t => {
  const { host, owner, command, store, start, apply, api, other } = await setup(t);
  const { session, roomId, binding } = await start();
  const room = store.getRoom(roomId)!;
  const approve = (req: string) => owner(['approve', session, '--request', req, '--direct-only']);
  const live = await apply(['--direct-only']);
  await approve(live.requestId);
  const joined = await apply();
  const waitingEnv = { env: { CODEX_THREAD_ID: randomUUID() } };
  const grantedEnv = { env: { CODEX_THREAD_ID: randomUUID() } };
  const waiting = await apply([], waitingEnv);
  const approved = await apply(['--direct-only'], grantedEnv);
  assert.equal((await approve(approved.requestId)).state, 'approved');
  const close = ['unbind-project', session, '--repo', repo];
  const preview = await owner([...close, '--preview']);
  assert.equal(preview.state, 'preview');
  assert.equal(preview.unclaimed, 1);
  assert.equal(preview.pending, 1);
  assert.equal((await owner(['requests', session])).requests[0].requestId, waiting.requestId);
  const result = await owner(close);
  assert.deepEqual([result.state, result.pending, result.unclaimed], ['unbound', 1, 1]);
  assert.equal((await owner(create)).state, 'binding_inactive');
  assert.equal((await apply()).memberId, joined.memberId);
  assert.equal((await apply([], waitingEnv)).state, 'closed');
  assert.equal((await apply([], grantedEnv)).state, 'closed');
  assert.equal((await apply([], { env: { CODEX_THREAD_ID: randomUUID() } })).sent, false);
  assert.equal(store.getRoomByJoinToken(room.joinToken)?.id, roomId);
  const restored = await command(host, ['bind-project', session, '--repo', repo]);
  assert.equal(restored.projectFingerprint, binding.projectFingerprint);
  assert.equal((await apply([], waitingEnv)).state, 'closed');
  assert.equal((await apply([], grantedEnv)).state, 'closed');
  assert.equal((await command(other, ['inbox', 'codex'])).state, 'connected');
  assert.equal((await api('unbindproject', { memberId: session, roomId, project: 'f'.repeat(64), preview: false },
    room.adminToken)).status, 403);
});

test('a lost creation or binding response is recovered only by the initiating conversation and never creates a second room', async t => {
  const { api, base, host, account, owner, store, apply } = await setup(t);
  const identity = await account();
  const failures = new Set(['createproject','bindproject']);
  let setupIntent: any;
  const real = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const op = String(url).split('/').at(-1)!;
    const response = await real(url, options);
    if (response.ok && failures.delete(op)) {
      if (op === 'createproject') setupIntent = JSON.parse(String(options.body));
      await response.arrayBuffer();
      throw new TypeError('simulated connection loss after commit');
    }
    return response;
  });
  assert.equal((await owner()).state, 'delivery_unknown');
  const room = store.listRooms()[0];
  assert.equal(store.listRooms().length, 1);
  assert.equal(store.listPublicMembers(room.id).length, 1);
  assert.equal((await apply()).sent, false);
  assert.equal((await owner(create, { env: session() })).state, 'setup_conflict');
  const cwd = process.cwd();
  process.chdir(host.cwd);
  try {
    const regular = await run(['connect', 'codex'], host.env, host.home, base);
    assert.equal(regular.state, 'setup_pending');
  } finally { process.chdir(cwd); }
  const intruder = store.humans.create({ name: 'Another' });
  const denied = await api('createproject', setupIntent, intruder.key);
  assert.equal(denied.status, 409);
  assert.doesNotMatch(await denied.text(), /cadm_|cc_|cjoin_|chuman_/);
  const changed = await api('createproject', { ...setupIntent, name: 'different' }, identity.humanKey);
  assert.equal(changed.status, 409);
  const lost = await owner();
  assert.equal(lost.state, 'binding_pending');
  assert.equal(lost.roomId, room.id);
  assert.doesNotMatch(JSON.stringify(lost), /ticket|cadm_|cc_|cjoin_|chuman_/);
  const retried = await owner();
  assert.equal(retried.state, 'connected', retried.reason || retried.state);
  assert.equal(retried.roomId, room.id);
  assert.equal(retried.session, lost.memberId);
  assert.equal(store.listRooms().length, 1);
  assert.equal(store.listPublicMembers(room.id).length, 1);
  assert.equal((await owner(['audit', retried.session])).grants.length, 1);
  assert.equal(JSON.stringify(retried).includes(setupIntent.ticket), false);
  assert.equal((await apply()).state, 'pending');
});

test('an explicitly closed or revoked entry cannot be reactivated by a late setup retry', async t => {
  const { owner, account, api, apply } = await setup(t);
  await account();
  const send = async (op: string, data: object, token?: string) => {
    const body = await (await api(op, data, token)).json();
    if (op === 'bindproject') throw new Error('delivery_unknown');
    return body;
  };
  const lost = await owner(create, { send });
  assert.equal(lost.state, 'binding_pending');
  const close = await owner(['unbind-project', lost.memberId, '--repo', repo]);
  assert.equal(close.state, 'unbound');
  const retry = await owner();
  assert.equal(retry.state, 'binding_pending');
  assert.equal(retry.reason, 'binding_inactive');
  assert.equal((await apply()).sent, false);
});

test('a competing create command cannot replace the first session or duplicate its grant', async t => {
  const { owner, command, store, host, account } = await setup(t);
  await account();
  const both = await Promise.all([owner(), owner()]);
  assert.deepEqual(both.map(x => x.state).sort(), ['connected', 'project_busy']);
  const active = both.find(x => x.state === 'connected');
  assert.equal(store.listRooms().length, 1);
  assert.equal((await command({ ...host, env: session() }, ['requests', active.session])).state, 'sponsor_session_required');
  assert.equal((await owner(['audit', active.session])).grants.length, 1);
  const repeated = await owner();
  assert.equal(repeated.state, 'connected');
  assert.equal(repeated.session, active.session);
});

test('a room admin, general invite, or ordinary member cannot reuse the private creation request', async t => {
  const { owner, api, start, store } = await setup(t);
  const first = await start();
  const room = store.getRoom(first.roomId)!;
  const actor = store.getMemberById(first.session)!;
  const intent = { ticket: 'a'.repeat(64), repoUrl: origin, name: 'another', owner: 'actor', tool: 'codex' };
  for (const token of [undefined, actor.token, room.adminToken, room.joinToken]) {
    assert.equal((await api('createproject', intent, token)).status, 403);
  }
  assert.equal(store.listRooms().length, 1);
  assert.equal((await owner(create, { env: session() })).state, 'setup_conflict');
});

test('a signed acceptance cannot be upgraded in transit, and no discovery metadata is included in a room event', async t => {
  const { owner, apply, api, start, store } = await setup(t);
  const { session, roomId, binding } = await start(['--history-max', 'all']);
  const last = store.getLatestEventSeq(roomId);
  const sent = await apply(['--direct-only']);
  const approved = await owner(['approve', session, '--request', sent.requestId, '--direct-only']);
  assert.equal(approved.state, 'approved');
  const results: number[] = [];
  const send = async (op: string, data: any) => {
    if (op === 'redeem') {
      const { confirmation, ...withoutConfirmation } = data;
      results.push((await api(op, withoutConfirmation)).status);
      results.push((await api(op, { ...data, confirmation: binding.projectFingerprint })).status);
      throw new Error('delivery_unknown');
    }
    return (await api(op, data)).json();
  };
  const fail = await apply([], { send });
  assert.equal(fail.state, 'delivery_unknown');
  assert.deepEqual(results, [403, 403]);
  assert.equal(store.getLatestEventSeq(roomId), last);
  assert.equal(store.listPublicMembers(roomId).length, 1);
  assert.equal((await apply()).state, 'connected');
  assert.doesNotMatch(JSON.stringify(store.listEventsSince(roomId, last)), /req_|projectFingerprint|route_|grant_|confirmation/);
});

test('plain connect in a fresh GitHub checkout reports a local choice with exit 2 even with a saved owner', async t => {
  const { host, other, store, base, account, command } = await setup(t);
  await account();
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/connect.mjs', import.meta.url)),
    'connect', 'codex'], { env: { ...process.env, ...host.env, HOME: host.home, USERPROFILE: host.home,
      CONCORD_ROOM_NAME: '', CONCORD_REPO_URL: '', CONCORD_INVITE: '', CONCORD_JOIN_KEY: '' },
    cwd: host.cwd, encoding: 'utf8' });
  assert.equal(result.status, 2);
  const choice = JSON.parse(result.stdout);
  assert.equal(choice.state, 'project_choice');
  assert.equal(choice.sent, false);
  assert.deepEqual(choice.choices.joinExisting, ['discover', 'codex', '--repo', repo, '--wait', '0']);
  assert.deepEqual(choice.choices.createProject, create);
  assert.deepEqual(choice.choices.privateRoom, ['connect','codex','--private']);
  assert.equal(choice.needsHumanCredential, undefined);
  const cwd = process.cwd();
  process.chdir(host.cwd);
  try {
    const same = await run(['connect', 'codex'], { ...host.env, CONCORD_ROOM_NAME: '' }, host.home, base);
    assert.deepEqual(same, choice);
    assert.equal(store.listRooms().length, 0);
    const hidden = await run(choice.choices.privateRoom, host.env, host.home, base);
    assert.equal(hidden.connected, true);
    assert.equal(store.getRoom(hidden.roomId)?.repoUrl, null);
    const check = await command(other, ['discover', 'codex', '--wait', '0']);
    assert.equal(check.sent, false);
    assert.equal(store.listRooms().length, 1);
  } finally { process.chdir(cwd); }
});

test('temporary listener opt-out still pins the project sponsor identity to the original conversation', async t => {
  const { host, base, start, owner, store } = await setup(t);
  const created = await start();
  const cwd = process.cwd();
  process.chdir(host.cwd);
  try {
    const alternate = { CODEX_THREAD_ID: randomUUID(), PATH: process.env.PATH };
    assert.equal((await owner(['requests', created.session], { env: alternate })).state, 'sponsor_session_required');
    await assert.rejects(run(['listen', created.session], alternate, host.home, base), /different conversation/);
    const original = await run(['connect', 'codex'], { ...host.env, CONCORD_LISTEN: '1' }, host.home, base);
    assert.equal(original.session, created.session);
    assert.equal(original.listener.reason, 'opted-out');
    assert.equal(store.listPublicMembers(created.roomId).length, 1);
  } finally { process.chdir(cwd); }
});
