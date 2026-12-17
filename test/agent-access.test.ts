import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createChannelServer } from '../src/server.js';
import { ChannelStore } from '../src/store.js';
import { assignTask } from '../src/assignments.js';
import { runAccess as run, run as client } from '../scripts/connect.mjs';

const origin = 'https://github.com/example/project';
const drop = '.concord-agent-inbox-v1';

test('the standalone client starts from a linked directory and reports missing enrollment without credentials', t => {
  const root = mkdtempSync(join(tmpdir(), 'concord-linked-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const machineB = machine(root, origin);
  const link = join(root, 'installed');
  symlinkSync(fileURLToPath(new URL('../scripts/', import.meta.url)), link,
    process.platform === 'win32' ? 'junction' : 'dir');
  const reply = execFileSync(process.execPath, [join(link, 'connect.mjs'), 'discover', 'codex', '--wait', '0'], {
    cwd: machineB.cwd, encoding: 'utf8',
    env: { ...process.env, ...machineB.env, HOME: machineB.home, USERPROFILE: machineB.home },
  });
  assert.equal(JSON.parse(reply).state, 'proof_required');
});

function machine(root: string, remote: string) {
  const home = mkdtempSync(join(root, 'computer-'));
  const cwd = join(home, 'project');
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('remote', 'add', 'origin', remote);
  const checkout = createHash('sha256').update(realpathSync(join(cwd, '.git'))).digest('hex').slice(0,24);
  const env = { CODEX_THREAD_ID: randomUUID() };
  return { home, cwd, env, git, checkout };
}

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'concord-pair-'));
  const old = machine(root, origin);
  const fresh = machine(root, 'git@github.com:Example/Project.git');
  const store = new ChannelStore(join(root, 'project.db'), undefined, true);
  const server = createChannelServer({ store, port: 0 });
  t.after(async () => {
    await server.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { url: base } = await server.start();
  const save = (file: string, data: object) => writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  const load = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
  const sponsor = (name: string, source = old) => {
    const room = store.createRoom(name, origin);
    const a = store.createMember(room.id, { owner: 'host', agentTool: 'codex' });
    const dir = join(source.home, '.concord', 'hosted', source.checkout);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    save(join(dir, 'room.json'), { roomId: room.id, adminToken: room.adminToken });
    save(join(dir, a.id + '.json'), { roomId: room.id, accessKey: a.token });
    save(join(dir, a.id + '.listener.json'), { roomId: room.id, base, adapter: 'codex',
      threadId: source.env.CODEX_THREAD_ID, enabled: true });
    const post = (body: string, toHandle?: string) => store.postMessage(room.id,
      { fromMemberId: a.id, fromHandle: a.handle, fromTool: 'codex', body, toHandle });
    return { room, a, dir, post };
  };
  const { room, a, dir, post } = sponsor('Example');
  // The real OpenSSH adapter is exercised separately. This transport has
  // access to public records only, never the session or signer directories.
  function transfer(peer: string, verb: string, id: string, packet?: object) {
    assert.equal(peer, 'test-host');
    const path = join(fresh.home, drop);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (verb === 'put') return save(join(path, id + '.json'), packet!);
    return load(join(path, id + '.json'));
  }
  const command = (who: typeof old, args: string[], opts: object = {}) =>
    run(args, { ...who, base, transfer, ...opts });
  const host = (opts: string[] = [], overrides?: object) =>
    command(old, ['sponsor', a.id, '--peer', 'test-host', '--dedicated', '--wait', '0', ...opts], overrides);
  const discover = (opts: string[] = [], overrides?: object) =>
    command(fresh, ['discover', 'codex', '--wait', '0', ...opts], overrides);
  const api = (path: string, token?: string, data?: object) =>
    fetch(base + path, { method: data ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json',
      ...(token && { Authorization: 'Bearer ' + token }) }, body: data && JSON.stringify(data) });
  async function joinPeer(history = 'none') {
    const flags = ['--history', history];
    const entry = await host(['--grant-hours', '2', '--history-max', 'all', ...flags]);
    assert.equal(entry.state, 'waiting_for_request', JSON.stringify(entry));
    const sent = await discover();
    assert.equal(sent.state, 'pending', JSON.stringify(sent));
    const decision = await host(flags);
    assert.equal(decision.state, 'approved', JSON.stringify(decision));
    const connected = await discover();
    assert.equal(connected.state, 'connected', JSON.stringify(connected));
    return { entry, sent, decision, connected };
  }
  return { root, old, fresh, store, base, room, a, dir, post, command, sponsor, host, discover, joinPeer,
    api, transfer, save, load };
}

test('two project checkouts enroll once, without an invite, account, room creation or credential transfer', async t => {
  const { fresh, store, room, a, host, post, command, old, discover, joinPeer, load } = await fixture(t);
  post('Before joining');
  const missing = await discover();
  assert.equal(missing.state, 'proof_required');
  assert.equal(missing.sent, false);
  const { entry, sent, decision, connected } = await joinPeer();
  assert.equal(connected.resumed, false);
  assert.equal(connected.requestId, decision.requestId);
  assert.equal(sent.requestId, decision.requestId);
  assert.equal(connected.access, 'direct-reply');
  assert.equal(connected.roomId, room.id);
  assert.equal(connected.history, 'none');
  assert.equal(connected.tasks, false);
  assert.equal(connected.listening, false);
  const recovery = await discover();
  assert.equal(recovery.resumed, true);
  assert.equal(recovery.memberId, connected.memberId);
  assert.equal((await host()).memberId, connected.memberId);
  assert.equal(store.listRooms().length, 1);
  assert.equal(store.listPublicMembers(room.id).length, 2);
  assert.equal(store.getLatestEventSeq(room.id), connected.after);
  const peer = store.getMemberById(connected.memberId)!;
  assert.equal(store.getMemberByToken(peer.token), null);
  assert.equal(existsSync(join(fresh.home, '.concord', 'hosted')), false);
  const records = readdirSync(join(fresh.home, drop)).map(f => load(join(fresh.home, drop, f)));
  const audit = await command(old, ['audit', a.id]);
  assert.equal(audit.grants.length, 1);
  assert.equal(audit.entries[0].memberId, connected.memberId);
  assert.equal(audit.entries[0].requestId, sent.requestId);
  const publicData = JSON.stringify([entry, sent, decision, connected, recovery, records, audit]);
  for (const secret of [room.adminToken, room.joinToken, a.token, peer.token, old.env.CODEX_THREAD_ID,
    fresh.env.CODEX_THREAD_ID, fresh.home, old.home, 'test-host', '"secret"', 'PRIVATE KEY', 'chuman_']) {
    assert.ok(!publicData.includes(secret));
  }
  const local = join(fresh.home, '.concord', 'agent-access-v1');
  if (process.platform !== 'win32') {
    assert.equal(statSync(local).mode & 0o077, 0);
    for (const file of readdirSync(local, { recursive: true })) {
      assert.equal(statSync(join(local, String(file))).mode & 0o077, 0);
    }
  }
  assert.equal((await discover([], { env: {} })).state, 'exact_session_required');
  const differentSession = await discover([], { env: { CODEX_THREAD_ID: randomUUID() } });
  assert.notEqual(differentSession.state, 'connected');
  assert.equal((await host([], { env: { CODEX_THREAD_ID: randomUUID() } })).state, 'sponsor_session_required');
});

test('direct-only membership can read named messages and reply once, never earlier chat, tasks or the full APIs', async t => {
  const { store, fresh, room, a, post, command, joinPeer, api } = await fixture(t);
  post('@all history before join');
  const before = store.getLatestEventSeq(room.id);
  const { connected } = await joinPeer();
  const peer = store.getMemberById(connected.memberId)!;
  post('ordinary chat');
  post('@all unrelated broadcast');
  post('not for you', a.handle);
  const notForYou = store.getLatestEventSeq(room.id);
  post('test environment?', connected.handle);
  const direct = store.getLatestEventSeq(room.id);
  post('ask @' + connected.handle + ' how to reproduce');
  const mention = store.getLatestEventSeq(room.id);
  const inbox = await command(fresh, ['inbox', 'codex', '--after', '0']);
  assert.deepEqual(inbox.messages.map((m: any) => m.seq), [direct, mention]);
  assert.equal(inbox.untrusted, true);
  assert.doesNotMatch(JSON.stringify(inbox), /ordinary|broadcast|history before|not for you/);
  const reply = (seq: number, text: string) => command(fresh, ['reply', 'codex', String(seq)],
    { input: Readable.from([text]) });
  for (const seq of [before, notForYou]) assert.equal((await reply(seq, 'no')).state, 'denied');
  assert.equal((await reply(direct, room.adminToken)).state, 'private_text');
  const first = await reply(direct, 'Mac available');
  assert.equal(first.visibility, 'room');
  assert.equal(first.duplicate, false);
  const again = await reply(direct, 'another answer');
  assert.equal(again.duplicate, true);
  assert.equal(again.id, first.id);
  assert.equal(store.listMessages(room.id).filter(m => m.fromMemberId === peer.id).length, 1);
  assert.equal((await command(fresh, ['inbox', 'codex'])).messages[0].answered, true);
  assert.equal((await command(fresh, ['history', 'codex'])).state, 'history_not_permitted');
  assert.throws(() => assignTask(store, a, { to: peer.handle, task: 'No code execution' }));
  assert.throws(() => assignTask(store, peer, { to: a.handle, task: 'No delegation' }));
  assert.throws(() => store.agentBrief(peer));
  assert.throws(() => store.capabilities.find(peer, { profile: 'smoke' }));
  for (const path of ['/api/board', '/api/messages', '/api/agent/brief', '/api/tasks',
    '/api/agent/capabilities?profile=x', '/api/agent/wait', '/mcp']) {
    const res = await api(path, peer.token);
    assert.equal(res.status, 401, path);
  }
  for (const path of ['/api/agent/checkin', '/api/agent/claim', '/api/agent/assign', '/api/messages']) {
    assert.equal((await api(path, peer.token, { task: 'No' })).status, 401, path);
  }
  assert.equal((await api('/api/agent-access/audit', peer.token, { roomId: room.id })).status, 403);
  assert.equal((await api('/api/agent-access/audit', a.token, { roomId: room.id })).status, 403);
});

test('history is an explicit grant and a signed frozen range, paged by message number in the correct room', async t => {
  const { old, fresh, a, store, post, host, command, discover } = await fixture(t);
  const unrelated = store.createRoom('No access', origin);
  const hidden = store.postMessage(unrelated.id, { fromHandle: 'other', fromTool: 'codex', body: 'outside' });
  const sent = Array.from({ length: 42 }, (_, i) => post('note ' + i));
  const scope = ['--history', 'all'];
  assert.equal((await host(['--grant-hours', '2', ...scope])).state, 'history_not_permitted');
  const audit = await command(old, ['audit', a.id]);
  assert.equal(audit.entries.length, 0);
  await command(old, ['revoke', a.id, '--grant', audit.grants[0].grantId]);
  assert.equal((await host(['--grant-hours', '2', '--history-max', 'all', ...scope])).state, 'waiting_for_request');
  const receipt = await discover();
  assert.equal(receipt.history, 'all');
  const last = post('latest at approval');
  const approval = await host(scope);
  assert.equal(approval.historyThrough, last.seq);
  post('between approval and joining');
  const result = await discover();
  assert.equal(result.historyThrough, last.seq);
  post('after connecting');
  const read = (before?: number) => command(fresh, ['history', 'codex', ...(before ? ['--before', String(before)] : [])]);
  let page = await read(Number.MAX_SAFE_INTEGER);
  const all: number[] = [];
  for (let n = 0; n < 4; n++) {
    assert.equal(page.state, 'history');
    assert.equal(page.untrusted, true);
    assert.equal(page.readOnly, true);
    assert.ok(page.messages.length <= 20);
    assert.doesNotMatch(JSON.stringify(page), /outside|between approval|after connecting/);
    all.unshift(...page.messages.map((m: any) => m.messageSeq));
    if (page.before === null) break;
    page = await read(page.before);
  }
  assert.deepEqual(all, [...sent, last].map(m => m.seq));
  assert.ok(!all.includes(hidden.seq));
  const older = await command(fresh, ['reply', 'codex', String(last.seq)], { input: Readable.from(['Echo']) });
  assert.equal(older.state, 'denied');
  assert.deepEqual((await command(fresh, ['inbox', 'codex'])).messages, []);
});

test('partial history allows only the approved IDs and cannot borrow another room’s message', async t => {
  const { old, fresh, store, room, a, host, discover, post, command } = await fixture(t);
  const first = post('symptom');
  const elsewhere = store.createRoom('Unrelated', origin);
  const foreign = store.postMessage(elsewhere.id, { fromHandle: 'elsewhere', fromTool: 'codex', body: 'outside' });
  post('unrelated');
  const last = post('conclusion ' + room.joinToken);
  assert.equal((await command(old, ['delegate', a.id, '--history-max', 'partial'])).state, 'delegated');
  assert.equal((await host(['--history', 'recent:101'])).state, 'invalid_history');
  assert.equal((await host(['--history', 'messages:' + foreign.seq])).state, 'history_not_available');
  const flags = ['--history', 'messages:' + first.seq + ',' + last.seq];
  assert.equal((await host(flags)).state, 'waiting_for_request');
  assert.equal((await discover()).state, 'pending');
  assert.equal((await host(['--history', 'all'])).state, 'close_previous_entry_first');
  assert.equal((await host(flags)).state, 'approved');
  assert.equal((await discover()).state, 'connected');
  const history = await command(fresh, ['history', 'codex']);
  assert.deepEqual(history.messages.map((m: any) => m.messageSeq), [first.seq, last.seq]);
  assert.doesNotMatch(JSON.stringify(history), /outside|unrelated|cjoin_/);
  assert.match(history.messages[1].body, /redacted/);
  const oldPage = await command(fresh, ['history', 'codex', '--before', String(last.seq)]);
  assert.deepEqual(oldPage.messages.map((m: any) => m.body), ['symptom']);
});

test('recent history cannot be expanded by changing pagination cursors', async t => {
  const { fresh, post, joinPeer, command } = await fixture(t);
  const sent = Array.from({ length: 49 }, (_, i) => post('m' + i));
  await joinPeer('recent:23');
  for (let i = 0; i < 40; i++) post('later');
  const latest = await command(fresh, ['history', 'codex']);
  const before = (n: number) => command(fresh, ['history', 'codex', '--before', String(n)]);
  assert.equal(latest.messages.length, 20);
  assert.equal(latest.messages.at(-1).body, 'm48');
  assert.deepEqual((await before(latest.before)).messages.map((m: any) => m.body), ['m26', 'm27', 'm28']);
  assert.deepEqual((await before(sent[25].seq)).messages, []);
});

test('credentials, the current project, a trusted peer and an unambiguous room are all required', async t => {
  const { store, sponsor, old, fresh, a, host, root, room, discover, command, api } = await fixture(t);
  const otherAccount = machine(root, origin);
  const other = sponsor('Different room', otherAccount);
  const take = (member: string, peer: string) => ['sponsor', member, '--peer', peer, '--grant-hours', '2', '--wait', '0'];
  assert.equal((await command(old, take(a.id, 'test-host'))).state, 'dedicated_account_required');
  for (const bad of ['invalid/nested', '-other', 'name\ncommand', 'user@host', 'a b']) {
    const result = await command(old, [...take(a.id, bad), '--dedicated']);
    assert.equal(result.state, bad.startsWith('-') ? 'usage' : 'invalid_peer');
  }
  assert.equal((await host()).state, 'delegation_required');
  const admin = '/api/agent-access/audit';
  for (const key of [a.token, room.joinToken, other.room.adminToken]) {
    assert.equal((await api(admin, key, { roomId: room.id })).status, 403);
  }
  const entry = await host(['--grant-hours', '1']);
  const otherEntry = await command(otherAccount, [...take(other.a.id, 'test-host'), '--dedicated']);
  assert.equal(otherEntry.state, 'waiting_for_request');
  const multiple = await discover();
  assert.equal(multiple.state, 'ambiguous');
  assert.deepEqual(multiple.candidates.map((r: any) => r.roomId).sort(), [room.id, other.room.id].sort());
  assert.equal((await command(old, ['audit', a.id])).entries[0].requestId, null);
  assert.equal((await discover(['--room', room.id])).state, 'pending');
  assert.equal((await host()).state, 'approved');
  assert.equal((await discover()).roomId, room.id);
  assert.equal(store.listPublicMembers(other.room.id).length, 1);
  fresh.git('remote', 'set-url', 'origin', 'https://github.com/another/project');
  assert.equal((await discover()).state, 'proof_required');
  fresh.git('remote', 'set-url', 'origin', 'https://token@github.com/example/project');
  assert.equal((await discover()).state, 'project_required');
  assert.equal((await api('/api/agent-access/pending', other.a.token, { entryId: entry.entryId })).status, 403);
});

test('only the chosen application on the specified computer can redeem one signed approval', async t => {
  const { store, a, old, room, fresh, command, host, discover, transfer } = await fixture(t);
  const { entryId } = await host(['--grant-hours', '1']);
  const opt = { env: { CODEX_THREAD_ID: randomUUID() } };
  const x = await discover(), y = await discover([], opt);
  assert.equal(x.state, 'pending');
  assert.equal(y.state, 'pending');
  assert.notEqual(x.requestId, y.requestId);
  const ambiguous = await host();
  assert.equal(ambiguous.state, 'ambiguous');
  assert.deepEqual(ambiguous.requests.sort(), [x.requestId, y.requestId].sort());
  const badTransport = () => transfer('test-host', 'get', y.requestId);
  const choose = ['--request', x.requestId];
  assert.equal((await host(choose, { transfer: badTransport })).state, 'peer_proof_mismatch');
  assert.equal(store.listPublicMembers(room.id).length, 1);
  assert.equal((await host(choose)).state, 'approved');
  assert.equal((await discover([], opt)).state, 'closed');
  const [first, second] = await Promise.all([discover(), discover()]);
  assert.equal(first.state, 'connected');
  assert.equal(first.memberId, second.memberId);
  const audit = await command(old, ['audit', a.id]);
  assert.equal(audit.entries.filter((r: any) => r.joinedAt && r.entryId === entryId).length, 1);
  assert.equal(store.listPublicMembers(room.id).length, 2);
  assert.equal(existsSync(join(fresh.home, drop, entryId + '.json')), true);
});

test('lost acknowledgements reuse the original key, request and member without re-opening admission', async t => {
  const { old, a, command, store, room, base, host, discover } = await fixture(t);
  const failures = new Set(['apply', 'redeem']);
  const send = async (action: string, data: object) => {
    const result = await fetch(base + '/api/agent-access/' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    const response = await result.json();
    if (failures.delete(action)) throw new Error('delivery_unknown');
    return response;
  };
  await host(['--grant-hours', '1']);
  const lost = await discover([], { send });
  assert.equal(lost.state, 'delivery_unknown');
  const reconnected = await discover();
  assert.equal(reconnected.requestId, lost.requestId);
  assert.equal(reconnected.state, 'pending');
  assert.equal((await host()).state, 'approved');
  assert.equal((await discover([], { send })).state, 'delivery_unknown');
  t.mock.method(Date, 'now', () => lost.expiresAt + 10_000);
  const recovered = await discover();
  assert.equal(recovered.state, 'connected');
  assert.equal(recovered.requestId, lost.requestId);
  assert.equal(store.listPublicMembers(room.id).length, 2);
  assert.equal((await command(old, ['audit', a.id])).entries.length, 1);
});

test('pausing closes outstanding approvals across a restart, without erasing admitted sessions', async t => {
  const { old, fresh, a, store, root, room, command, host, discover, joinPeer } = await fixture(t);
  const { connected } = await joinPeer();
  await command(old, ['close', a.id, '--peer', 'test-host']);
  const next = await host();
  const options = ['--entry', next.entryId];
  const opts = { env: { CODEX_THREAD_ID: randomUUID() } };
  assert.equal((await discover(options, opts)).state, 'pending');
  assert.equal((await host()).state, 'approved');
  const second = new ChannelStore(join(root, 'project.db'), undefined, true);
  try {
    second.updateRoom(room.id, { allowSelfRegister: false });
    second.updateRoom(room.id, { allowSelfRegister: true });
  } finally { second.close(); }
  assert.equal((await discover(options, opts)).state, 'closed');
  assert.equal((await discover()).memberId, connected.memberId);
  assert.equal((await command(fresh, ['inbox', 'codex'])).state, 'connected');
  assert.equal(store.listPublicMembers(room.id).length, 2);
});

for (const action of ['revoke_grant', 'revoke_sponsor', 'revoke_member', 'relink', 'expiry'] as const) {
  test(action + ' prevents subsequent inbox, history and reply even with saved credentials', async t => {
    const { store, room, a, post, old, fresh, command, discover, joinPeer } = await fixture(t);
    post('previous');
    const { connected } = await joinPeer('all');
    post('current', connected.handle);
    const seq = store.getLatestEventSeq(room.id);
    const grantId = (await command(old, ['audit', a.id])).grants[0].grantId;
    switch (action) {
      case 'revoke_grant':
        assert.equal((await command(old, ['revoke', a.id, '--grant', grantId])).state, 'revoked');
        break;
      case 'revoke_member': store.revokeMember(room.id, connected.memberId); break;
      case 'revoke_sponsor': store.revokeMember(room.id, a.id); break;
      case 'relink':
        store.updateRoom(room.id, { repoUrl: null });
        store.updateRoom(room.id, { repoUrl: origin });
        break;
      case 'expiry': t.mock.method(Date, 'now', () => connected.expiresAt + 1); break;
    }
    assert.equal((await discover()).state, 'revoked');
    assert.equal((await command(fresh, ['history', 'codex'])).state, 'revoked');
    assert.equal((await command(fresh, ['inbox', 'codex'])).state, 'revoked');
    assert.equal((await command(fresh, ['reply', 'codex', String(seq)],
      { input: Readable.from(['denied']) })).state, 'revoked');
    assert.ok(!store.listPublicMembers(room.id).some(m => m.id === connected.memberId));
  });
}

test('normal connect discovers a signed entry, never reads a Human Key and resumes only the bound conversation', async t => {
  const { fresh, room, a, post, host, command, old, base, store, load, save } = await fixture(t);
  const cwd = process.cwd();
  process.chdir(fresh.cwd);
  try {
    const initial = await client(['connect', 'codex'], fresh.env, fresh.home, base);
    assert.equal(initial.needsHumanCredential, true);
    const delivery = await host(['--grant-hours', '1', '--history-max', 'partial', '--history', 'recent:2']);
    const path = join(fresh.home, drop, delivery.entryId + '.json');
    const entry = load(path);
    assert.equal(base, entry.entry.service);
    save(path, { ...entry, entry: { ...entry.entry, history: 'all' } });
    assert.equal((await client(['connect', 'codex'], fresh.env, fresh.home, base)).state, 'invalid_entry');
    save(path, entry);
    assert.equal((await client(['connect', 'codex'], {}, fresh.home, base)).state, 'exact_session_required');
    post('first');
    const [connection, outcome] = await Promise.all([
      client(['connect', 'codex'], fresh.env, fresh.home, base),
      command(old, ['sponsor', a.id, '--peer', 'test-host', '--dedicated', '--history', 'recent:2', '--wait', '8']),
    ]);
    assert.equal(outcome.state, 'approved');
    assert.equal(connection.connected, true);
    assert.equal(connection.roomId, room.id);
    assert.ok(connection.expiresInSeconds > 0);
    assert.equal(connection.history, 'recent:2');
    assert.equal(connection.board, undefined);
    assert.equal(connection.humanEntry, undefined);
    assert.equal(connection.sessionFile, undefined);
    assert.equal(connection.needsHumanCredential, undefined);
    assert.equal((await client(['history', 'codex'], fresh.env, fresh.home, base)).messages[0].body, 'first');
    const resumed = await client(['connect', 'codex'], { ...fresh.env, CONCORD_LISTEN: '0' }, fresh.home, base);
    assert.equal(resumed.memberId, connection.memberId);
    assert.equal(resumed.resumed, true);
    assert.equal(store.listRooms().length, 1);
    assert.equal(store.listPublicMembers(room.id).length, 2);
    const another = store.createRoom('Explicit invitation', origin);
    const explicit = await client(['join', 'codex', another.id],
      { ...fresh.env, CONCORD_JOIN_KEY: another.joinToken, CONCORD_LISTEN: '0' }, fresh.home, base);
    assert.equal(explicit.roomId, another.id);
    assert.ok(explicit.board);
    const full = await client(['connect', 'codex'], { ...fresh.env, CONCORD_LISTEN: '0' }, fresh.home, base);
    assert.equal(full.roomId, another.id);
    assert.ok(full.board);
  } finally { process.chdir(cwd); }
});

test('application, approval and redemption are bound to a single key, action and entry', async t => {
  const { discover, store, host, room, api, fresh, command } = await fixture(t);
  const record = new Map<string, any>();
  const send = async (action: string, body: object, token?: string) => {
    record.set(action, body);
    return (await api('/api/agent-access/' + action, token, body)).json();
  };
  const { entryId } = await host(['--grant-hours', '1']);
  const sent = await discover([], { send });
  assert.equal(sent.state, 'pending');
  const application = record.get('apply');
  const submit = (changed: object) => api('/api/agent-access/apply', undefined, {
    ...application, application: { ...application.application, ...changed },
  });
  assert.equal((await submit({ tool: 'dsh' })).status, 403);
  assert.equal((await submit({ entryHash: 'd'.repeat(64) })).status, 403);
  assert.equal((await submit({ tool: 'human' })).status, 400);
  assert.equal((await submit({ roomId: room.id })).status, 400);
  assert.equal((await api('/api/agent-access/status', undefined, record.get('status'))).status, 409);
  assert.equal((await api('/api/agent-access/status', undefined, {
    ...record.get('status'), nonce: '0'.repeat(32),
  })).status, 403);
  await host([], { send });
  const altered = async (action: string, data: object) => {
    const res = await send(action, data);
    if (action === 'status') res.receipt.approval.history = 'all';
    return res;
  };
  assert.equal((await discover([], { send: altered })).state, 'invalid_approval');
  assert.equal(store.listPublicMembers(room.id).length, 1);
  const connected = await discover([], { send });
  assert.equal(connected.state, 'connected');
  const duplicate = await api('/api/agent-access/redeem', undefined, record.get('redeem'));
  assert.equal(duplicate.status, 409);
  const recycled = await api('/api/agent-access/inbox', undefined, {
    ...record.get('status'), after: 0,
  });
  assert.equal(recycled.status, 403);
  await command(fresh, ['inbox', 'codex'], { send });
  const { after, ...proof } = record.get('inbox');
  assert.equal((await api('/api/agent-access/history', undefined, { ...proof, before: 0 })).status, 403);
  assert.equal((await api('/api/agent-access/approve', undefined, record.get('approve'))).status, 403);
  assert.equal((await api('/api/agent-access/pending', room.joinToken, { entryId })).status, 403);
  assert.equal(store.listPublicMembers(room.id).length, 2);
});

test('approval expires in at most two minutes and a 10-minute entry cannot grant a late session', async t => {
  const { old, command, a, host, discover, store, room } = await fixture(t);
  let current = Date.now();
  t.mock.method(Date, 'now', () => current);
  const entry = await host(['--grant-hours', '1']);
  const sent = await discover();
  assert.equal(sent.expiresInSeconds, 600);
  assert.equal(sent.expiresAt, entry.expiresAt);
  const approved = await host();
  assert.equal(approved.expiresInSeconds, 120);
  current = approved.expiresAt;
  assert.equal((await discover()).state, 'expired');
  assert.equal(store.listPublicMembers(room.id).length, 1);
  await command(old, ['close', a.id, '--peer', 'test-host']);
  const second = await host();
  await discover(['--entry', second.entryId]);
  current = second.expiresAt - 5_000;
  assert.equal((await host()).expiresInSeconds, 5);
  current = second.expiresAt;
  const expired = await discover(['--entry', second.entryId]);
  assert.ok(['expired', 'proof_required'].includes(expired.state));
  assert.equal(store.listPublicMembers(room.id).length, 1);
});

test('a paused, revoked or unauthorized sponsor cannot silently reopen the project', async t => {
  const { a, store, dir, room, old, command, host, discover } = await fixture(t);
  const grant = await command(old, ['delegate', a.id, '--grant-hours', '1']);
  assert.equal(grant.state, 'delegated');
  assert.equal(grant.historyMax, 'none');
  assert.equal((await command(old, ['delegate', a.id, '--grant-hours', '169'])).state, 'invalid_number');
  assert.equal((await command(old, ['delegate', a.id, '--history-max', 'all'])).state, 'already_delegated');
  rmSync(join(dir, 'room.json'));
  assert.equal((await command(old, ['delegate', a.id])).state, 'local_admin_required');
  assert.equal((await host()).state, 'waiting_for_request');
  assert.equal((await discover()).state, 'pending');
  store.checkin(a, { task: 'done', status: 'offline' });
  assert.equal((await host()).state, 'sponsor_paused');
  store.revokeMember(room.id, a.id);
  assert.equal((await discover()).state, 'revoked');
  assert.equal((await host()).state, 'denied');
  assert.deepEqual(store.listPublicMembers(room.id), []);
});

test('a changed host record, unrelated project or unauthenticated input cannot confer sponsorship', async t => {
  const { a, fresh, old, room, host, store, command, discover, load, save, api } = await fixture(t);
  const { entryId } = await host(['--grant-hours', '3']);
  const file = join(fresh.home, drop, entryId + '.json');
  const genuine = load(file);
  save(file, { ...genuine, entry: { ...genuine.entry, project: '0'.repeat(64) } });
  assert.equal((await discover()).state, 'proof_required');
  save(file, genuine);
  const sent = await discover();
  const alt = store.createRoom('Other room', origin);
  const publicRequest = load(join(fresh.home, drop, sent.requestId + '.json'));
  const call = (roomId: string, memberId: string) => api('/api/agent-access/delegate', room.adminToken, {
    roomId, memberId, project: genuine.entry.project, publicKey: publicRequest.application.publicKey, hours: 1, historyMax: 'none',
  });
  const human = store.createMember(room.id, { owner: 'person', agentTool: 'human' });
  assert.equal((await call(room.id, human.id)).status, 403);
  assert.equal((await call(alt.id, a.id)).status, 403);
  assert.equal((await host()).state, 'approved');
  const connected = await discover();
  assert.equal((await call(room.id, connected.memberId)).status, 403);
  const grantId = (await command(old, ['audit', a.id])).grants[0].grantId;
  assert.equal((await api('/api/agent-access/revoke', alt.adminToken, { roomId: alt.id, grantId })).status, 403);
  assert.equal((await discover()).state, 'connected');
});

test('MCP members can address a limited session without granting a dashboard, tools or code work', async t => {
  const { a, base, command, fresh, room, store, joinPeer, api } = await fixture(t);
  const { connected } = await joinPeer('all');
  const peer = store.getMemberById(connected.memberId)!;
  const mcp = new Client({ name: 'regular-agent', version: '1' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + room.joinToken } },
  }));
  t.after(() => mcp.close());
  const call = (name: string, args = {}) => mcp.callTool({ name, arguments: { access_key: a.token, ...args } });
  assert.ok((await call('channel_board', { access_key: peer.token })).isError);
  assert.ok((await call('channel_brief', { access_key: peer.token })).isError);
  assert.ok((await call('channel_assign', { to: peer.handle, task: 'one test' })).isError);
  assert.equal((await api('/api/agent/assign', a.token, { to: peer.handle, task: 'one test' })).status, 400);
  assert.ok(!(await call('channel_post', { to: peer.handle, body: 'Ready for questions?' })).isError);
  const inbox = await command(fresh, ['inbox', 'codex']);
  assert.deepEqual(inbox.messages.map((m: any) => m.body), ['Ready for questions?']);
  assert.equal(store.taskPage(room.id).tasks.length, 0);
});

test('discover can start before the sponsor and finish in the same call without asking for personal credentials', async t => {
  const { old, fresh, a, command, store, room } = await fixture(t);
  const [joined, approved] = await Promise.all([
    command(fresh, ['discover', 'codex', '--wait', '15']),
    command(old, ['sponsor', a.id, '--peer', 'test-host', '--dedicated', '--grant-hours', '1', '--wait', '12']),
  ]);
  assert.equal(approved.state, 'approved');
  assert.equal(joined.state, 'connected');
  assert.equal(joined.requestId, approved.requestId);
  assert.equal(joined.roomId, room.id);
  assert.equal(store.listRooms().length, 1);
  assert.equal(store.listPublicMembers(room.id).length, 2);
  assert.equal(joined.history, 'none');
  assert.equal(joined.needsHumanCredential, undefined);
});

test('first connection respects rejection of a changed origin and does not create a local room binding', async t => {
  const { old, fresh, a, room, store, host, discover, command } = await fixture(t);
  await host(['--grant-hours', '1']);
  const request = await discover();
  assert.equal(request.state, 'pending');
  store.updateRoom(room.id, { repoUrl: 'https://github.com/example/different' });
  assert.equal((await host()).state, 'revoked');
  assert.equal((await discover()).state, 'revoked');
  assert.equal((await command(old, ['delegate', a.id])).state, 'denied');
  assert.equal(existsSync(join(fresh.home, '.concord', 'hosted', fresh.checkout, 'room.json')), false);
  assert.equal(store.listPublicMembers(room.id).length, 1);
});
