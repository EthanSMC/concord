import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { test, type TestContext } from 'node:test';
import { machine, origin } from './access-fixture.js';
import { setupSessions } from './session-device-fixture.js';
import { controller } from './task-policy-fixture.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

async function until(check: () => boolean, message: string) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await delay(40);
  }
  assert.fail(message);
}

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
  const preview = async () => {
    const confirm = await prepare();
    const data = await (await control({ action: 'preview', ticket: confirm.ticket })).json();
    const choice = data.reviewers.find((r: any) => r.id === a.id);
    assert.ok(choice);
    const delegation = { reviewer: choice.id, scope: choice.scope, fullHistory: true, futureTaskSource: true };
    return { ...confirm, delegation };
  };
  const delegate = async () => {
    const approval = await preview();
    assert.equal((await control(approval)).status, 200);
    return approval;
  };
  const requests = () => invoke(old, ['member-requests', a.id]);
  const decide = (id: string, action = 'approve') => invoke(old, ['member-review', a.id, id, action]);
  const members = () => store.listPublicMembers(room.id);
  return { ...f, deviceId, binding, control, prepare, enable, check, status, inspect, preview, delegate, requests, decide, members };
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

test('only a separately authorized, signed private reviewer sees applications and admits a fresh chat-only member', async t => {
  const f = await setupProject(t);
  const { room, a, store, preview, control, members, check, inspect, api, old, fresh, invoke, status, requests, decide } = f;
  const approval = await preview();
  for (const change of [{ fullHistory: false }, { futureTaskSource: false }, { reviewer: 'mem_000000000000' },
      { scope: '0'.repeat(64) }]) {
    assert.notEqual((await control({ ...approval, delegation: { ...approval.delegation, ...change } })).status, 200);
  }
  assert.equal((await control(approval)).status, 200);
  const first = store.getLatestEventSeq(room.id);
  const waiting = api('/api/agent/wait?mentions_only=true&member_requests=true&timeout_seconds=5&since_seq=' + first, a.token);
  await until(() => store.isListening(a.id), 'private review wait');
  const pending = await check();
  assert.equal(pending.state, 'pending');
  const notice = await (await waiting).json();
  assert.deepEqual(notice.events, []);
  assert.equal(notice.pendingMemberRequests.requests[0].requestId, pending.requestId);
  assert(!JSON.stringify(notice).includes('Alex'));
  assert.equal((await api('/api/agent/session-review', a.token, { action: 'list' })).status, 400);
  assert.equal((await api('/api/agent/session-review', room.adminToken, { action: 'list' })).status, 403);
  const list = await requests();
  assert.equal(list.requests.length, 1);
  assert.equal(list.requests[0].account, 'Alex');
  assert.equal(list.requests[0].verified, true);
  assert.equal(list.requests[0].repoUrl, origin);
  assert(!JSON.stringify(list).includes(fresh.env.CODEX_THREAD_ID));
  await assert.rejects(() => invoke(f.fork(old), ['member-review', a.id, pending.requestId, 'approve']), /wrong_session/);
  assert.equal((await decide(pending.requestId)).state, 'approved');
  await assert.rejects(() => decide(pending.requestId), /not_pending/);
  assert.equal(members().length, 1);
  assert.equal(store.getLatestEventSeq(room.id), first);
  assert.equal((await requests()).requests.length, 0);
  assert(!JSON.stringify(store.joinSnapshot(room.id)).includes(pending.requestId));
  const joined = await status();
  assert.equal(joined.state, 'connected', JSON.stringify(joined));
  assert.equal(joined.listener, 'unsupported');
  assert.equal(joined.taskMode, 'chat_only');
  assert.equal(joined.roomId, room.id);
  assert.equal(members().length, 2);
  assert.equal(store.admission.directOnly(joined.session), false);
  assert.equal(store.intake.status(store.getMemberById(joined.session)!).enabled, false);
  assert.equal(inspect().agents[0].sessions[0].memberId, joined.session);
  assert.equal((await status()).session, joined.session);
  assert.equal((await invoke(fresh, ['connect', 'codex'])).session, joined.session);
  assert.equal(members().length, 2);
  assert.doesNotMatch(JSON.stringify(joined), /(?:cc|chuman|cadm|cjoin)_|taskControl|publicKey/);
  assert(!JSON.stringify(store.joinSnapshot(room.id)).includes(f.deviceId));
  const local = f.load(join(fresh.home, '.concord', 'hosted', fresh.checkout, joined.session + '.json'));
  assert.equal(local.taskBinding.threadId, fresh.env.CODEX_THREAD_ID);
  assert.notEqual(local.taskControl.publicKey, f.load(join(f.dir, a.id + '.json')).taskControl.publicKey);
});

test('decline, approval followed by withdrawal, grant loss and device revocation prevent a claim', async t => {
  const f = await setupProject(t);
  const { delegate, decide, check, status, fork, invoke, requests, control, web, deviceId, members } = f;
  const approval = await delegate();
  const refused = await check();
  assert.equal((await decide(refused.requestId, 'decline')).state, 'declined');
  assert.equal((await status()).state, 'declined');
  const user = fork();
  const pending = await check(user);
  await decide(pending.requestId);
  assert.equal((await invoke(user, ['project-cancel', 'codex'])).state, 'withdrawn');
  assert.equal((await status(user)).state, 'cancelled');
  const next = fork();
  await decide((await check(next)).requestId);
  assert.equal((await control({ action: 'stop', consentId: approval.consentId })).status, 200);
  assert.equal((await status(next)).state, 'choice_required');
  await delegate();
  const removed = fork();
  const item = await check(removed);
  await decide(item.requestId);
  await check(fork());
  assert.equal((await web({ action: 'revoke', deviceId })).status, 200);
  assert.equal((await requests()).requests.length, 0);
  assert.equal((await status(removed)).state, 'choice_required');
  assert.equal(members().length, 1);
});

test('an unacknowledged successful claim is recovered exactly once and a revoked member cannot return', async t => {
  const f = await setupProject(t);
  await f.delegate();
  const item = await f.check();
  await f.decide(item.requestId);
  const fetcher = globalThis.fetch;
  let failed = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const response = await fetcher(url, init);
    if (!failed && url === f.base + '/api/session/project' && JSON.parse(String(init.body)).action === 'claim') {
      assert.equal((await response.json()).state, 'connected');
      failed = true;
      throw Error('response lost');
    }
    return response;
  });
  assert.equal((await f.status()).state, 'unavailable');
  assert(failed);
  const joined = await f.status();
  assert.equal(joined.session, f.inspect().agents[0].sessions[0].memberId);
  assert.equal(f.members().length, 2);
  f.store.revokeMember(f.room.id, joined.session);
  assert.equal((await f.status()).state, 'choice_required');
  assert.equal(f.members().length, 1);
});

test('a room owner cannot consent as another person and an ordinary account cannot appoint a reviewer', async t => {
  const f = await setupProject(t);
  const { store, room, guest, profile, pair, invoke, root, control, a, check, decide, status } = f;
  const visitor = store.createMember(room.id, { owner: 'Teammate', agentTool: 'human' });
  store.humans.link(guest.id, room.id, visitor.id);
  const who = machine(root, origin);
  const other = profile(guest.id);
  await pair(who, 'Guest laptop', other);
  const proposal = await invoke(who, ['project-link', 'codex']);
  const ticket = new URL(proposal.privateUrl).hash.split('=')[1];
  const request = { action: 'preview', ticket };
  assert.equal((await control(request)).status, 410);
  const data = await (await other(request, {}, 'project')).json();
  assert.equal(data.reviewers, undefined);
  const { consentId, roomId, deviceId, project, fingerprint } = data;
  const confirm = { action: 'confirm', ticket, consentId, roomId, deviceId, project, fingerprint, automatic: true };
  const delegation = { reviewer: a.id, scope: '0'.repeat(64), fullHistory: true, futureTaskSource: true };
  assert.equal((await other({ ...confirm, delegation }, {}, 'project')).status, 409);
  assert.equal((await control({ action: 'delegate', consentId, delegation })).status, 403);
  assert.equal((await other(confirm, {}, 'project')).status, 200);
  const pending = await check(who);
  assert.deepEqual((await f.requests()).requests, []);
  const options = await (await control({ action: 'list' })).json();
  assert.equal(options.approvals.length, 1);
  assert.equal(options.approvals[0].account, 'Teammate');
  assert.equal(options.approvals[0].deviceId, undefined);
  delegation.scope = options.approvals[0].reviewers[0].scope;
  const grant = { action: 'delegate', consentId, delegation };
  assert.equal((await other(grant, {}, 'project')).status, 403);
  assert.equal((await control(grant)).status, 200);
  await decide(pending.requestId);
  store.revokeMember(room.id, visitor.id);
  assert.equal((await status(who)).state, 'choice_required');
  assert.equal(f.members().length, 1);
});

test('the CLI wait is bounded, reaps on cancellation or revocation, and claims only its original application', async t => {
  const f = await setupProject(t);
  await f.delegate();
  const script = join(f.fresh.home, 'client-loopback.mjs');
  const source = readFileSync(new URL('../scripts/connect.mjs', import.meta.url), 'utf8');
  const local = source.replace("const hosted = 'https://concord.siduslab.tech';", "const hosted = '" + f.base + "';");
  assert.notEqual(local, source);
  writeFileSync(script, local, { mode: 0o600 });
  const directory = join(f.fresh.home, '.concord', 'project-sessions-v1');
  const waits = () => readdirSync(directory).filter(path => path.endsWith('.wait'));
  const start = async () => {
    const who = f.fork();
    const { stdout } = await promisify(execFile)(process.execPath, [script, 'check-room', 'codex'], {
      cwd: who.cwd, timeout: 15000, windowsHide: true, encoding: 'utf8',
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        HOME: who.home, USERPROFILE: who.home, CODEX_HOME: join(who.home, '.codex'),
        CODEX_APP_RUNTIME_CLI_PATH: join(who.home, 'no-host-cli'), ...who.env },
    });
    const result = JSON.parse(stdout);
    assert.equal(result.state, 'pending');
    assert.equal(result.waiting, true, 'private project wait readiness: ' + (result.waitStatus ?? 'missing'));
    const waiting = waits();
    assert.equal(waiting.length, 1);
    const record = f.load(join(directory, waiting[0]));
    assert.equal(record.requestId, result.requestId);
    assert(record.until <= Date.now() + 120000 && record.until <= result.expiresAt);
    return { who, id: result.requestId };
  };
  const cancelled = await start();
  await f.invoke(cancelled.who, ['project-cancel', 'codex']);
  await until(() => waits().length === 0, 'cancelled worker should exit');
  assert.equal(f.members().length, 1);
  const localStop = await start();
  const result = await f.invoke(localStop.who, ['project-cancel', 'codex'], { CONCORD_NETWORK_AUTO: '0' });
  assert.equal(result.state, 'cancelled');
  assert.equal(result.remote, 'unconfirmed');
  await until(() => waits().length === 0, 'local opt-out should stop the original wait');
  await f.decide(localStop.id);
  assert.equal((await f.status(localStop.who)).state, 'cancelled');
  assert.equal(f.members().length, 1);
  const joined = await start();
  await f.decide(joined.id);
  await until(() => waits().length === 0 && f.members().length === 2, 'approved worker should claim and exit');
  assert.equal((await f.status(joined.who)).state, 'connected');
  const stopped = await start();
  await f.web({ action: 'revoke', deviceId: f.deviceId });
  await until(() => waits().length === 0, 'revocation should stop the worker');
  assert.equal((await f.status(stopped.who)).state, 'choice_required');
  assert.equal(f.members().length, 2);
});

test('an offline reviewer gets one private host notice on reconnect, without publishing it', {
  skip: process.platform === 'win32' && 'CLI fixture uses a POSIX shebang',
}, async t => {
  const f = await setupProject(t);
  const { store, old, room, a, dir, invoke, check, delegate } = f;
  await delegate();
  const seq = store.getLatestEventSeq(room.id);
  const application = await check();
  assert.equal(application.state, 'pending');
  const log = join(old.home, 'private-queue.jsonl');
  const cli = join(old.home, 'codex-synthetic');
  writeFileSync(cli, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "if (process.argv.includes('--help')) { console.log('--thread --message --resume'); process.exit(0); }",
    "require('node:readline').createInterface({ input: process.stdin }).on('line', line => {",
    "  const { id, method, params } = JSON.parse(line); if (!id) return;",
    "  if (method === 'thread/resume') return console.log(JSON.stringify({ id, error: { message: 'active writer' } }));",
    "  if (method === 'thread/queue/add') fs.appendFileSync(" + JSON.stringify(log) + ", JSON.stringify(params) + '\\n');",
    "  console.log(JSON.stringify({ id, result: { queuedSubmission: { id: 'one' }, data: [] } }));",
    "});",
  ].join('\n'), { mode: 0o700 });
  const file = join(dir, a.id + '.listener.json');
  f.save(file, { ...f.load(file), cursor: seq, cli, handle: a.handle, codexHome: join(old.home, '.codex'), cwd: old.cwd });
  const start = () => invoke(old, ['listen', a.id], { PATH: process.env.PATH, CODEX_APP_RUNTIME_CLI_PATH: cli });
  const stop = async () => {
    await invoke(old, ['pause', a.id]);
    await until(() => !existsSync(join(dir, a.id + '.pid')), 'private reviewer stopped');
  };
  try {
    assert.equal((await start()).state, 'listening');
    await until(() => existsSync(log) && store.isListening(a.id), 'private host approval notice');
    const entry = JSON.parse(readFileSync(log, 'utf8').trim());
    assert.equal(entry.threadId, old.env.CODEX_THREAD_ID);
    assert.equal(entry.input[1].name, 'concord');
    assert(entry.input[0].text.includes(application.requestId));
    assert(!entry.input[0].text.includes(f.fresh.env.CODEX_THREAD_ID));
    assert(!entry.input[0].text.includes('Alex'));
    assert.equal(store.getLatestEventSeq(room.id), seq);
    await stop();
    await start();
    await until(() => store.isListening(a.id), 'reopened listener');
    assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1);
  } finally {
    await stop();
  }
});

test('MCP check-ins notify only the appointed reviewer and omit the private application details', async t => {
  const f = await setupProject(t);
  await f.delegate();
  const application = await f.check();
  const peer = f.store.createMember(f.room.id, { owner: 'second', agentTool: 'codex' });
  for (const member of [f.a, peer]) {
    const client = new Client({ name: 'private-review', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(f.base + '/mcp'),
      { requestInit: { headers: { Authorization: 'Bearer ' + member.token } } }));
    try {
      const result = await client.callTool({ name: 'channel_checkin', arguments: { task: 'Review docs' } });
      const body = JSON.stringify(result.content);
      assert.equal(body.includes('member-requests ' + f.a.id), member.id === f.a.id);
      for (const marker of [application.requestId, f.deviceId, f.person.id, 'Alex', 'Mini']) assert(!body.includes(marker));
    } finally { await client.close(); }
  }
});

test('full membership respects selected senders, future-member Full Access and later exclusions', async t => {
  const f = await setupProject(t);
  const { store, room, a } = f;
  const selected = store.createMember(room.id, { owner: 'Specific', agentTool: 'codex' });
  const future = store.createMember(room.id, { owner: 'Future', agentTool: 'codex' });
  controller(store, selected).mode('full_access', [a]);
  const policy = controller(store, future);
  policy.except();
  await f.delegate();
  const pending = await f.check();
  await f.decide(pending.requestId);
  const joined = await f.status();
  assert.throws(() => store.intake.requireOpen(room.id, selected.id, joined.session), /sender_not_trusted/);
  store.intake.requireOpen(room.id, future.id, joined.session);
  policy.except([store.getMemberById(joined.session)!]);
  assert.throws(() => store.intake.requireOpen(room.id, future.id, joined.session), /sender_not_trusted/);
  assert.throws(() => store.intake.requireOpen(room.id, joined.session, a.id), /not_accepting_tasks/);
});

test('expiry and reviewer revocation after approval cannot create a member', async t => {
  const f = await setupProject(t);
  await f.delegate();
  const first = await f.check();
  const next = f.fork();
  const second = await f.check(next);
  await f.decide(first.requestId);
  await f.decide(second.requestId);
  const original = Date.now;
  try {
    Date.now = () => first.expiresAt + 1;
    assert.equal((await f.status()).state, 'expired');
  } finally { Date.now = original; }
  f.store.revokeMember(f.room.id, f.a.id);
  assert.equal((await f.status(next)).state, 'choice_required');
  assert.equal(f.members().length, 0);
});
