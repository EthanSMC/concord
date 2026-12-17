import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { run as client } from '../scripts/connect.mjs';
import { fixture, machine, origin, drop } from './access-fixture.js';

async function cloud(t: TestContext) {
  const f = await fixture(t);
  const { old, fresh, command, a, root, save } = f;
  const setup = async (opts: string[] = []) => {
    const result = await command(old, ['cloud-enable', a.id, ...opts]);
    assert.equal(result.state, 'enabled', JSON.stringify(result));
    save(join(root, 'trusted.json'), result.config);
    return result;
  };
  const noSsh = () => { throw new Error('No machine transport is available'); };
  const discover = (opts: string[] = [], overrides = {}) => command(fresh, [
    'discover', 'codex', '--config', join(root, 'trusted.json'), '--wait', '0', ...opts,
  ], { transfer: noSsh, ...overrides });
  const queue = (opts: string[] = []) => command(old, ['requests', a.id, ...opts]);
  const approve = (requestId: string, options: string[], overrides = {}) =>
    command(old, ['approve', a.id, '--request', requestId, ...options], { transfer: noSsh, ...overrides });
  return { ...f, setup, discover, queue, approve };
}

test('cloud-only discovery requires an explicit sponsor decision, discloses no credentials and resumes by session', async t => {
  const { a, room, command, setup, discover, approve, queue, old, fresh, post, store } = await cloud(t);
  post('prior room discussion');
  const enabled = await setup();
  assert.equal(enabled.historyMax, 'none');
  assert.deepEqual(Object.keys(enabled.config.routes[0]).sort(), ['projectKey', 'routeId']);
  const before = store.getLatestEventSeq(room.id);
  const sent = await discover();
  assert.equal(sent.state, 'pending', JSON.stringify(sent));
  assert.equal(sent.sent, true);
  assert.ok(sent.expiresInSeconds > 0 && sent.expiresInSeconds <= 600);
  assert.equal((await discover()).requestId, sent.requestId);
  const pending = await queue();
  assert.equal(pending.state, 'requests', JSON.stringify(pending));
  assert.equal(pending.requests.length, 1);
  assert.equal(pending.requests[0].fingerprint, sent.fingerprint);
  assert.equal(pending.requests[0].identity, 'unverified');
  const visible = JSON.stringify([enabled.config, sent]);
  for (const secret of [a.token, room.adminToken, room.joinToken, room.id, room.name, a.id, old.env.CODEX_THREAD_ID,
    fresh.env.CODEX_THREAD_ID, fresh.home, '"secret"', 'prior room discussion', 'chuman_']) {
    assert.ok(!visible.includes(secret));
  }
  assert.equal(store.getLatestEventSeq(room.id), before);
  assert.equal(store.listPublicMembers(room.id).length, 1);
  assert.equal((await approve(sent.requestId, [])).state, 'identity_required');
  assert.equal((await approve(sent.requestId, ['--direct-only', '--history', 'all'])).state, 'identity_required');
  assert.equal((await approve(sent.requestId, ['--expect', 'a'.repeat(64)])).state, 'identity_required');
  const accepted = await approve(sent.requestId, ['--direct-only']);
  assert.equal(accepted.state, 'approved', JSON.stringify(accepted));
  assert.equal(accepted.identity, 'unverified');
  assert.equal(store.listPublicMembers(room.id).length, 1);
  const joined = await discover();
  assert.equal(joined.state, 'connected', JSON.stringify(joined));
  assert.equal(joined.identity, 'unverified');
  assert.match(joined.handle, /^unverified-/);
  assert.equal(joined.history, 'none');
  assert.equal(joined.roomId, room.id);
  assert.equal((await queue()).requests.length, 0);
  assert.equal((await discover()).memberId, joined.memberId);
  assert.equal((await command(fresh, ['history', 'codex'])).state, 'history_not_permitted');
  post('not for you');
  post('Can you answer?', joined.handle);
  const inbox = await command(fresh, ['inbox', 'codex']);
  assert.deepEqual(inbox.messages.map((m: any) => m.body), ['Can you answer?']);
  const reply = await command(fresh, ['reply', 'codex', String(inbox.messages[0].seq)],
    { input: Readable.from(['Ready']) });
  assert.equal(reply.state, 'replied');
  assert.equal(store.listMessages(room.id).at(-1)?.body, 'Ready');
  assert.equal(existsSync(join(fresh.home, drop)), false);
  assert.equal(existsSync(join(fresh.home, '.concord', 'hosted')), false);
  const audit = await command(old, ['audit', a.id]);
  assert.equal(audit.cloud[0].grantId, enabled.grantId);
  assert.equal(audit.entries[0].memberId, joined.memberId);
});

test('independently confirmed cloud request gets only frozen history, and revocation ends access', async t => {
  const { a, old, fresh, command, setup, discover, queue, approve, post } = await cloud(t);
  const enabled = await setup(['--history-max', 'partial']);
  post('unrelated');
  post('test context');
  const sent = await discover();
  const proof = ['--expect', sent.fingerprint];
  assert.equal((await approve(sent.requestId, [...proof, '--history', 'all'])).state, 'history_not_permitted');
  assert.equal((await queue()).requests.length, 1);
  const approved = await approve(sent.requestId, [...proof, '--history', 'recent:1']);
  assert.equal(approved.state, 'approved');
  post('after approval');
  const connected = await discover();
  assert.equal(connected.state, 'connected');
  assert.equal(connected.identity, 'sponsor-confirmed');
  assert.equal(connected.history, 'recent:1');
  const history = await command(fresh, ['history', 'codex']);
  assert.deepEqual(history.messages.map((r: any) => r.body), ['test context']);
  const revoked = await command(old, ['revoke', a.id, '--grant', enabled.grantId]);
  assert.equal(revoked.state, 'revoked');
  assert.equal((await command(fresh, ['history', 'codex'])).state, 'revoked');
  assert.equal((await discover()).state, 'revoked');
});

test('switching sponsor preserves the project anchor and admitted peers, requeues pending and cancels unclaimed permits', async t => {
  const { old, a, dir, room, store, base, setup, queue, approve, command, discover, save, fresh, post } = await cloud(t);
  const first = await setup(['--grant-hours', '3']);
  const arrived = await discover();
  await approve(arrived.requestId, ['--direct-only']);
  const joined = await discover();
  const waitingEnv = { env: { CODEX_THREAD_ID: randomUUID() } };
  const otherEnv = { env: { CODEX_THREAD_ID: randomUUID() } };
  const waiting = await discover([], waitingEnv);
  const unused = await discover([], otherEnv);
  assert.equal((await approve(unused.requestId, ['--direct-only'])).state, 'approved');
  const next = store.createMember(room.id, { owner: 'second-shift', agentTool: 'codex' });
  const nextHost = { ...old, env: { CODEX_THREAD_ID: randomUUID() } };
  save(join(dir, next.id + '.json'), { roomId: room.id, accessKey: next.token });
  save(join(dir, next.id + '.listener.json'), { roomId: room.id, base,
    adapter: 'codex', threadId: nextHost.env.CODEX_THREAD_ID });
  const change = (...extra: string[]) => command(nextHost, ['cloud-enable', next.id, ...extra]);
  assert.equal((await change()).state, 'handover_required');
  assert.equal((await change('--replace', 'grant_' + 'e'.repeat(32))).state, 'handover_required');
  const rotated = await change('--replace', first.grantId);
  assert.equal(rotated.state, 'enabled');
  assert.deepEqual(rotated.config, first.config);
  assert.notEqual(rotated.grantId, first.grantId);
  assert.equal((await queue()).state, 'not_cloud_sponsor');
  assert.equal((await approve(waiting.requestId, ['--direct-only'])).state, 'not_cloud_sponsor');
  assert.equal((await discover([], otherEnv)).state, 'closed');
  const newQueue = await command(nextHost, ['requests', next.id]);
  assert.deepEqual(newQueue.requests.map((row: any) => row.requestId), [waiting.requestId]);
  const recovered = await discover();
  assert.equal(recovered.memberId, joined.memberId);
  assert.equal(recovered.expiresAt, joined.expiresAt);
  post('still reachable', joined.handle);
  assert.equal((await command(fresh, ['inbox', 'codex'])).messages[0].body, 'still reachable');
  const accepted = await command(nextHost, ['approve', next.id, '--request', waiting.requestId, '--direct-only']);
  assert.equal(accepted.state, 'approved');
  const otherMember = await discover([], waitingEnv);
  assert.equal(otherMember.state, 'connected');
  assert.notEqual(otherMember.memberId, joined.memberId);
  await command(old, ['revoke', a.id, '--grant', first.grantId]);
  assert.equal((await discover()).state, 'revoked');
  assert.equal((await discover([], waitingEnv)).memberId, otherMember.memberId);
});

test('anonymous or other-room requests cannot list pending applicants, claim a decision, or join after rejection', async t => {
  const { command, old, a, store, room, api, setup, discover, queue, approve, root, sponsor } = await cloud(t);
  const enabled = await setup();
  const pending = await discover();
  const next = sponsor('same project', machine(root, origin));
  for (const token of [undefined, room.adminToken, room.joinToken, next.a.token, next.room.adminToken]) {
    assert.equal((await api('/api/agent-access/requests', token, { grantId: enabled.grantId })).status, 403);
  }
  assert.equal((await command(old, ['reject', a.id, '--request', pending.requestId])).state, 'declined');
  assert.equal((await discover()).state, 'declined');
  assert.equal((await discover()).state, 'declined');
  assert.equal((await queue()).requests.length, 0);
  assert.equal((await approve(pending.requestId, ['--direct-only'])).state, 'request_not_found');
  assert.equal(store.listPublicMembers(room.id).length, 1);
});

test('multiple trusted routes require selection, an unrelated default branch cannot impersonate this team', async t => {
  const { setup, sponsor, room, root, fresh, command, save, discover, queue, store } = await cloud(t);
  const first = await setup();
  const someone = machine(root, origin);
  const other = sponsor('Alternative', someone);
  const second = await command(someone, ['cloud-enable', other.a.id]);
  const r1 = first.config.routes[0], r2 = second.config.routes[0];
  assert.notEqual(r1.projectKey, r2.projectKey);
  save(join(root, 'trusted.json'), { version: 1, routes: [{ ...r2, projectKey: r1.projectKey }] });
  assert.equal((await discover()).state, 'denied');
  assert.equal((await command(someone, ['requests', other.a.id])).requests.length, 0);
  const machineC = machine(root, origin);
  const run = (options: string[]) => command(machineC, ['discover', 'codex', '--cloud', '--wait', '0', ...options],
    { loadProject: () => ({ version: 1, routes: [r1, r2] }) });
  assert.equal((await run([])).state, 'ambiguous');
  assert.equal((await queue()).requests.length, 0);
  assert.equal((await run(['--route', r1.routeId])).state, 'pending');
  assert.equal((await queue()).requests.length, 1);
  assert.equal((await command(someone, ['requests', other.a.id])).requests.length, 0);
  assert.equal(store.listPublicMembers(room.id).length, 1);
  assert.equal(existsSync(join(fresh.home, '.concord', 'hosted')), false);
});

test('default branch discovery ignores a locally replaced routing file and does not forward GitHub credentials', async t => {
  const { fresh, setup, base, old, command, a, queue, room, store, save } = await cloud(t);
  const enabled = await setup();
  const marker = join(fresh.cwd, '.github', 'concord.json');
  mkdirSync(join(fresh.cwd, '.github'));
  save(marker, { version: 1, routes: [], service: 'https://invalid.example' });
  const bin = join(fresh.home, 'no-gh-installed');
  mkdirSync(bin);
  const env = { ...fresh.env, PATH: bin, HOME: fresh.home, GITHUB_TOKEN: 'test-fake-token' };
  const contents = JSON.stringify(enabled.config);
  const real = globalThis.fetch;
  let calls = 0;
  const sentHeaders: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    sentHeaders.push(JSON.stringify(options.headers));
    if (String(url).startsWith(base + '/api/')) return real(url, options);
    calls++;
    assert.equal(url, 'https://api.github.com/repos/Example/Project/contents/.github/concord.json');
    assert.equal(options.redirect, 'error');
    return Response.json({ type: 'file', path: '.github/concord.json', url: url + '?ref=main',
      size: Buffer.byteLength(contents), encoding: 'base64', content: Buffer.from(contents).toString('base64') });
  });
  const cwd = process.cwd();
  process.chdir(fresh.cwd);
  try {
    const pending = await client(['discover', 'codex', '--cloud', '--wait', '0'], env, fresh.home, base);
    assert.equal(pending.state, 'pending', JSON.stringify(pending));
    assert.equal(calls, 1);
    assert.equal((await queue()).requests.length, 1);
    await command(old, ['approve', a.id, '--request', pending.requestId, '--direct-only']);
    const connected = await client(['connect', 'codex'], env, fresh.home, base);
    assert.equal(connected.roomId, room.id);
    assert.equal(connected.state, 'connected');
    assert.equal(calls, 1, 'a saved conversation does not need GitHub again');
    assert.doesNotMatch(JSON.stringify(sentHeaders), /test-fake-token/);
    assert.equal(store.listRooms().length, 1);
    assert.equal(existsSync(join(fresh.home, '.concord', 'hosted', fresh.checkout, 'room.json')), false);
  } finally { process.chdir(cwd); }
});

test('only the active sponsor sees the bounded request count on REST and MCP check-in and brief', async t => {
  const { a, base, store, room, api, setup, discover, approve } = await cloud(t);
  const ordinary = store.createMember(room.id, { owner: 'other', agentTool: 'codex' });
  await setup();
  const brief = async (token: string) => (await api('/api/agent/brief', token)).json();
  assert.equal((await brief(a.token)).pendingAdmissions, undefined);
  const before = store.getLatestEventSeq(room.id);
  const first = await discover();
  const second = await discover([], { env: { CODEX_THREAD_ID: randomUUID() } });
  assert.equal(store.getLatestEventSeq(room.id), before);
  const expected = await brief(a.token);
  assert.equal(expected.pendingAdmissions.count, 2);
  assert.equal(expected.pendingAdmissions.expiresAt, first.expiresAt);
  assert.ok(expected.pendingAdmissions.expiresInSeconds > 0);
  assert.equal(expected.pendingAdmissions.next, 'requests ' + a.id);
  assert.ok(Buffer.byteLength(JSON.stringify(expected)) <= 2048);
  assert.equal((await brief(ordinary.token)).pendingAdmissions, undefined);
  for (const member of [a, ordinary]) {
    const full = await (await api('/api/agent/checkin', member.token, { task: 'ordinary check-in' })).json();
    assert.equal(full.pendingAdmissions?.count, member === a ? 2 : undefined);
    assert.ok(!JSON.stringify(full.board).includes('pendingAdmissions'));
    const cli = new Client({ name: 'sponsor-notice', version: '1' });
    t.after(() => cli.close());
    await cli.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + member.token } },
    }));
    const call = async (name: string, args: object) => {
      const res = await cli.callTool({ name, arguments: args });
      assert.ok(!res.isError);
      const text = (res.content as {text: string}[])[0].text;
      assert.ok(![first.requestId, first.fingerprint, second.requestId].some(value => text.includes(value)));
      return text;
    };
    const summary = await call('channel_brief', {});
    assert.ok(Buffer.byteLength(summary) <= 2048);
    assert.equal(JSON.parse(summary).pendingAdmissions?.count, member === a ? 2 : undefined);
    const check = await call('channel_checkin', { task: 'check notices', view: 'brief' });
    assert.equal(JSON.parse(check).brief.pendingAdmissions?.count, member === a ? 2 : undefined);
    const text = await call('channel_checkin', { task: 'full check-in' });
    assert.equal(text.includes('Pending project admissions: 2'), member === a);
  }
  const board = JSON.stringify(store.joinSnapshot(room.id));
  assert.ok(!board.includes('pendingAdmissions') && !board.includes(first.requestId));
  await approve(first.requestId, ['--direct-only']);
  assert.equal((await brief(a.token)).pendingAdmissions.count, 1);
  store.updateRoom(room.id, { allowSelfRegister: false });
  assert.equal((await brief(a.token)).pendingAdmissions, undefined);
});

test('tampered delegation, altered scope or substituted recipient cannot complete the cloud enrollment', async t => {
  const { setup, room, store, discover, approve, api, a } = await cloud(t);
  await setup(['--history-max', 'all']);
  const packets = new Map<string, any>();
  const send = async (action: string, data: object, token?: string) => {
    packets.set(action, data);
    const result = await api('/api/agent-access/' + action, token, data);
    assert.equal(result.status, 200);
    return result.json();
  };
  const sent = await discover([], { send });
  assert.equal(sent.state, 'pending');
  const { submission } = packets.get('cloudapply');
  assert.equal((await api('/api/agent-access/apply', undefined, submission)).status, 403);
  assert.equal((await api('/api/agent-access/pending', a.token, { entryId: submission.application.entryId })).status, 403);
  const change = (alter: (record: any) => void) => async (action: string, data: object) => {
    const response = await send(action, data);
    if (action === 'status') alter(response);
    return response;
  };
  assert.equal((await approve(sent.requestId, ['--direct-only'])).state, 'approved');
  const badRoot = change(record => { record.endorsement.certificate.sponsorId = 'mem_000000000000'; });
  assert.equal((await discover([], { send: badRoot })).state, 'invalid_delegation');
  const badScope = change(record => { record.receipt.approval.history = 'all'; });
  assert.equal((await discover([], { send: badScope })).state, 'invalid_approval');
  const badKey = change(record => { record.receipt.approval.applicationHash = '0'.repeat(64); });
  assert.equal((await discover([], { send: badKey })).state, 'invalid_approval');
  assert.equal(store.listPublicMembers(room.id).length, 1);
  assert.ok(!packets.has('redeem'));
  assert.equal((await discover()).state, 'connected');
});

test('normal connect uses the default branch and fails closed on a missing, malformed or untrusted cloud configuration', async t => {
  const { base, store, fresh, setup, queue, save, command, old, a, room } = await cloud(t);
  const { config } = await setup();
  const marker = join(fresh.cwd, '.github', 'concord.json');
  mkdirSync(join(fresh.cwd, '.github'));
  save(marker, config);
  const bin = join(fresh.home, 'none');
  mkdirSync(bin);
  const env = { ...fresh.env, HOME: fresh.home, PATH: bin };
  let version = 'missing';
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    if (String(input).startsWith(base + '/api/')) return original(input, init);
    if (version === 'missing') return new Response(null, { status: 404 });
    const data = Buffer.from(JSON.stringify(version === 'malformed' ? { ...config, url: 'https://unsafe.invalid' } : config));
    return Response.json({ type: 'file', path: '.github/concord.json', url: input, size: data.length,
      content: data.toString('base64'), encoding: 'base64' });
  });
  const cwd = process.cwd();
  process.chdir(fresh.cwd);
  try {
    const connect = () => client(['connect','codex'], env, fresh.home, base);
    assert.equal((await connect()).state, 'project_config_unavailable');
    version = 'malformed';
    assert.equal((await connect()).state, 'invalid_project_config');
    assert.equal((await command(fresh, ['discover','codex','--config',marker])).state, 'invalid_project_config');
    assert.deepEqual((await queue()).requests, []);
    version = 'valid';
    const pending = connect();
    const waiting = await queue(['--wait', '10']);
    assert.equal(waiting.requests.length, 1);
    const requestId = waiting.requests[0].requestId;
    await command(old, ['approve',a.id,'--request',requestId,'--direct-only']);
    const joined = await pending;
    assert.equal(joined.state, 'connected');
    assert.equal(joined.roomId, room.id);
    assert.equal(store.listRooms().length, 1);
    rmSync(marker);
    assert.equal((await connect()).memberId, joined.memberId);
  } finally { process.chdir(cwd); }
});

test('an independent configuration must stay outside the checkout across directory aliases and hard links', async t => {
  const { root, fresh, setup, save, queue, command } = await cloud(t);
  const { config } = await setup();
  const inside = join(fresh.cwd, 'untrusted.json');
  save(inside, config);
  const directoryAlias = join(root, 'checkout-alias');
  symlinkSync(fresh.cwd, directoryAlias, process.platform === 'win32' ? 'junction' : 'dir');
  const link = join(root, 'linked-config.json');
  linkSync(inside, link);
  for (const path of [inside, join(directoryAlias, 'untrusted.json'), link]) {
    const response = await command(fresh, ['discover', 'codex', '--config', path, '--wait', '0']);
    assert.equal(response.state, 'invalid_project_config');
  }
  assert.deepEqual((await queue()).requests, []);
  const trusted = await command(fresh, ['discover', 'codex', '--config', join(root, 'trusted.json'), '--wait', '0']);
  assert.equal(trusted.state, 'pending');
});

test('abandoned applications expire without granting access, and cleanup preserves decisions and admitted peers', async t => {
  const { old, a, setup, discover, approve, queue, command } = await cloud(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const enabled = await setup(['--grant-hours', '2']);
  const pending = await discover();
  await approve(pending.requestId, ['--direct-only']);
  const active = await discover();
  const another = () => discover([], { env: { CODEX_THREAD_ID: randomUUID() } });
  const declined = await another();
  assert.equal((await command(old, ['reject', a.id, '--request', declined.requestId])).state, 'declined');
  const abandoned = await another();
  assert.equal(abandoned.expiresAt, clock + 600_000);
  clock += 600_001;
  assert.equal((await queue()).requests.length, 0);
  assert.equal((await approve(abandoned.requestId, ['--direct-only'])).state, 'request_not_found');
  clock += 61_000;
  const next = await another();
  assert.equal(next.state, 'pending');
  const audit = await command(old, ['audit', a.id]);
  assert.ok(!audit.entries.some((e: any) => e.requestId === abandoned.requestId));
  assert.ok(audit.entries.some((e: any) => e.requestId === declined.requestId && e.closedAt));
  assert.equal((await discover()).memberId, active.memberId);
  clock = enabled.expiresAt + 1;
  assert.equal((await discover()).state, 'revoked');
});

test('hosted intake throttles new cloud applications separately from reading and rejecting them', async t => {
  const { setup, discover, old, a, command, queue, store, room } = await cloud(t);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await setup();
  const enroll = () => discover([], { env: { CODEX_THREAD_ID: randomUUID() } });
  for (let i = 0; i < 5; i++) assert.equal((await enroll()).state, 'pending');
  assert.equal((await enroll()).state, 'retry_later');
  const list = await queue();
  assert.equal(list.requests.length, 5);
  await command(old, ['reject', a.id, '--request', list.requests[0].requestId]);
  assert.equal((await queue()).requests.length, 4);
  assert.equal(store.listPublicMembers(room.id).length, 1);
});

test('cloud acknowledgment loss and a server restart preserve the signed request and a single redemption', async t => {
  const { a, root, base, store, room, discover, setup, queue, approve, api } = await cloud(t);
  await setup();
  const dropped = new Set(['cloudapply','redeem']);
  const send = async (op: string, data: object) => {
    const response = await api('/api/agent-access/' + op, undefined, data);
    const result = await response.json();
    if (dropped.delete(op)) throw new Error('delivery_unknown');
    return result;
  };
  const lost = await discover([], { send });
  assert.equal(lost.state, 'delivery_unknown');
  const present = await discover();
  assert.equal(present.requestId, lost.requestId);
  assert.equal((await queue()).requests.length, 1);
  const { ChannelStore } = await import('../src/store.js');
  const reloaded = new ChannelStore(join(root, 'project.db'), undefined, true);
  try {
    const audit: any = reloaded.admission.handle('audit', room.adminToken, { roomId: room.id }, base);
    const queue: any = reloaded.admission.handle('requests', a.token, { grantId: audit.grants[0].grantId }, base);
    assert.equal(queue.requests[0].submission.application.requestId, lost.requestId);
  } finally { reloaded.close(); }
  await approve(present.requestId, ['--direct-only']);
  assert.equal((await discover([], { send })).state, 'delivery_unknown');
  const [one, two] = await Promise.all([discover(), discover()]);
  assert.equal(one.state, 'connected');
  assert.equal(one.memberId, two.memberId);
  assert.equal(store.listPublicMembers(room.id).length, 2);
});

test('a mismatched project key cannot poison later verified discovery or redirect the server', async t => {
  const { setup, fresh, root, save, discover, queue } = await cloud(t);
  const first = await setup();
  const trusted = first.config.routes[0];
  const file = join(root, 'trusted.json');
  save(file, { version: 1, routes: [{ ...trusted, projectKey: Buffer.alloc(32, 1).toString('base64url') }] });
  assert.equal((await discover()).state, 'denied');
  save(file, { version: 1, routes: [{ ...trusted, service: 'https://invalid.example' }] });
  assert.equal((await discover()).state, 'invalid_project_config');
  save(file, first.config);
  assert.equal((await discover()).state, 'pending');
  assert.equal((await queue()).requests.length, 1);
  assert.equal(existsSync(join(fresh.home, drop)), false);
});

test('same published root survives a fresh delegation but an expired sponsor cannot silently regain authority', async t => {
  const { store, room, a, old, command, queue, setup, discover, approve } = await cloud(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const start = await setup(['--grant-hours', '1']);
  const request = await discover();
  assert.equal((await approve(request.requestId, ['--direct-only'])).state, 'approved');
  const initial = await discover();
  now = start.expiresAt + 1;
  assert.equal((await discover()).state, 'revoked');
  assert.equal((await queue()).state, 'delegation_required');
  const renewal = await command(old, ['cloud-enable', a.id, '--grant-hours', '1']);
  assert.equal(renewal.state, 'handover_required');
  const reissued = await setup(['--grant-hours', '1', '--replace', start.grantId]);
  assert.deepEqual(reissued.config, start.config);
  assert.notEqual(reissued.grantId, start.grantId);
  assert.equal((await discover()).state, 'revoked');
  assert.ok(!store.listPublicMembers(room.id).some(m => m.id === initial.memberId));
  const next = await discover([], { env: { CODEX_THREAD_ID: randomUUID() } });
  assert.equal(next.state, 'pending');
  assert.equal((await queue()).requests[0].requestId, next.requestId);
});

test('cloud discovery refuses a copied application under a second signed route and rejects bearer substitution', async t => {
  const { a, store, room, setup, discover, command, sponsor, root, api, queue } = await cloud(t);
  await setup();
  let submission: any;
  const send = async (op: string, data: any) => {
    if (op === 'cloudapply') submission = data;
    return (await api('/api/agent-access/' + op, undefined, data)).json();
  };
  const first = await discover([], { send });
  assert.equal(first.state, 'pending');
  const other = machine(root, origin);
  const alt = sponsor('other', other);
  const altConfig = await command(other, ['cloud-enable', alt.a.id]);
  const body = { ...submission, routeId: altConfig.config.routes[0].routeId };
  assert.equal((await api('/api/agent-access/cloudapply', undefined, body)).status, 403);
  assert.equal((await api('/api/agent-access/cloudapply', a.token, submission)).status, 403);
  assert.equal((await api('/api/agent-access/cloudapply', room.joinToken, submission)).status, 403);
  assert.equal((await api('/api/agent-access/cloudapply', undefined, { ...submission, project: 'modified' })).status, 400);
  assert.equal((await command(other, ['requests', alt.a.id])).requests.length, 0);
  assert.equal((await queue()).requests.length, 1);
  assert.equal(store.listPublicMembers(room.id).length, 1);
});

test('a substituted delegation is rejected, and SFTP close cannot bypass the cloud approval queue', async t => {
  const { setup, discover, old, a, store, room, command, approve, api, queue } = await cloud(t);
  await setup();
  const sent = await discover();
  const intercept = async (op: string, data: any, token?: string) => {
    const response = await api('/api/agent-access/' + op, token, data);
    const record = await response.json();
    if (op === 'requests') record.endorsement.certificate.sponsorKey = 'A'.repeat(43);
    return record;
  };
  const tampered = await approve(sent.requestId, ['--direct-only'], { send: intercept });
  assert.equal(tampered.state, 'invalid_delegation');
  const active = await command(old, ['audit', a.id]);
  assert.equal((await api('/api/agent-access/close', a.token, { entryId: active.entries[0].entryId })).status, 403);
  assert.equal((await queue()).requests.length, 1);
  assert.equal((await discover()).state, 'pending');
  store.updateRoom(room.id, { allowSelfRegister: false });
  store.updateRoom(room.id, { allowSelfRegister: true });
  assert.equal((await discover()).state, 'closed');
  assert.equal((await queue()).requests.length, 0);
  assert.equal(store.listRooms().length, 1);
});

test('temporary local Git failures retry the same identity and persistent timeouts stop before first-room setup', async t => {
  const { fresh, base, setup, discover, approve, store } = await cloud(t);
  await setup();
  const pending = await discover();
  await approve(pending.requestId, ['--direct-only']);
  const joined = await discover();
  const real = childProcess.execFileSync;
  let failures = 1;
  const fake = t.mock.method(childProcess, 'execFileSync', (program: string, args: string[], options: object) => {
    if (program === 'git' && args[0] === 'remote' && failures > 0) {
      failures--;
      throw Object.assign(new Error('simulated local timeout'), { code: 'ETIMEDOUT' });
    }
    return real(program, args, options);
  });
  const cwd = process.cwd();
  try {
    syncBuiltinESMExports();
    const retry = await discover();
    assert.equal(retry.memberId, joined.memberId);
    assert.equal(failures, 0);
    failures = 2;
    assert.equal((await discover()).state, 'project_lookup_failed');
    assert.equal(failures, 0);
    process.chdir(fresh.cwd);
    failures = 2;
    await assert.rejects(client(['connect', 'codex'], fresh.env, fresh.home, base), /project_lookup_failed/);
    assert.equal(store.listRooms().length, 1);
    assert.equal(existsSync(join(fresh.home, '.concord', 'hosted', fresh.checkout, 'room.json')), false);
  } finally {
    process.chdir(cwd);
    fake.mock.restore();
    syncBuiltinESMExports();
  }
});
