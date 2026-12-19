import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { configure, sessionStart } from '../scripts/codex-discovery.mjs';
import { clientVersion } from '../scripts/connect.mjs';
import { fixture, machine, origin } from './access-fixture.js';

const client = fileURLToPath(new URL('../scripts/connect.mjs', import.meta.url));
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

async function setup(t: TestContext) {
  const f = await fixture(t);
  const { fresh, base, command, a, old } = f;
  const profile = join(fresh.home, "Private Profile's hooks");
  const env = { ...fresh.env, CODEX_HOME: profile };
  const opts = { root: fresh.cwd, owner: 'Example', client };
  const install = (overrides = {}) => configure('install', { ...opts, ...overrides }, fresh.home, env);
  const remove = () => configure('uninstall', {}, fresh.home, env);
  const event = { hook_event_name: 'SessionStart', source: 'startup', cwd: fresh.cwd,
    session_id: env.CODEX_THREAD_ID, transcript_path: 'never-read-this', model: 'not-disclosed' };
  const operations: string[] = [];
  const fetcher = async (url: string, init: RequestInit) => {
    operations.push(url.split('/').at(-1)!);
    assert.equal(new URL(url).origin, base);
    assert.equal(init.redirect, 'error');
    assert.deepEqual(init.headers, { 'Content-Type': 'application/json' });
    assert(!String(init.body).includes(event.session_id));
    assert(!String(init.body).includes('never-read-this'));
    assert(!String(init.body).toLowerCase().includes('example/project'));
    return fetch(url, init);
  };
  const hook = () => read(join(profile, 'hooks.json')).hooks.SessionStart.at(-1).hooks[0];
  const trigger = (changes = {}, overrides = {}) => sessionStart({ ...event, ...changes },
    hook().command.split(' ').at(-1), { ...fresh, base, env, wait: async () => {}, fetcher, ...overrides });
  const bind = () => command(old, ['bind-project', a.id, '--repo', 'example/project', '--history-max', 'partial']);
  const queue = () => command(old, ['requests', a.id]);
  return { ...f, install, remove, hook, trigger, bind, queue, event, profile, env, operations, fetcher };
}

test('startup submits from an exact new conversation, reuses the request, and leaves verification to both agents', async t => {
  const f = await setup(t);
  const bound = await f.bind();
  assert.equal(bound.state, 'bound');
  f.install();
  f.post('older');
  f.post('authorized sample');
  const r = await f.trigger();
  assert.equal(r.state, 'pending', JSON.stringify(r));
  assert.equal(r.projectFingerprint, bound.projectFingerprint);
  assert.deepEqual(f.operations, ['lookup', 'cloudapply', 'status']);
  assert.deepEqual(Object.keys(r).sort(), ['expiresAt', 'fingerprint', 'projectFingerprint', 'requestId', 'state']);
  assert.deepEqual((await f.trigger({ source: 'resume' })), r);
  assert.equal(f.operations.filter(op => op === 'cloudapply').length, 1);
  const queue = await f.queue();
  assert.equal(queue.requests.length, 1);
  assert.equal(queue.requests[0].requestId, r.requestId);
  assert.equal(queue.requests[0].fingerprint, r.fingerprint);
  assert.equal(f.store.listPublicMembers(f.room.id).length, 1);
  const decision = await f.command(f.old, ['approve', f.a.id, '--request', r.requestId,
    '--expect', r.fingerprint, '--history', 'recent:1']);
  assert.equal(decision.state, 'approved');
  assert.equal((await f.trigger({ source: 'resume' })).state, 'verification_required');
  assert.equal(f.store.listPublicMembers(f.room.id).length, 1);
  const joined = await f.discover(['--expect-project', bound.projectFingerprint]);
  assert.equal(joined.state, 'connected');
  assert.equal(joined.requestId, r.requestId);
  assert.deepEqual((await f.command(f.fresh, ['history', 'codex'])).messages.map((row: any) => row.body), ['authorized sample']);
  assert.equal((await f.trigger()).state, 'already_connected');
  await f.command(f.old, ['revoke', f.a.id, '--grant', bound.grantId]);
  assert.equal((await f.trigger()).state, 'revoked');
  assert.equal(f.operations.filter(op => op === 'cloudapply').length, 1);
  assert(!f.operations.includes('redeem'));
  assert.equal(f.fresh.git('status', '--porcelain'), '');
  assert(!existsSync(join(f.fresh.home, '.concord', 'hosted')));
  assert(!readdirSync(join(f.fresh.home, '.concord')).some(n => n.startsWith('human-')));
});

test('a group bound after startup is found without another prompt and missing groups have a bounded wait', async t => {
  const f = await setup(t);
  f.install();
  assert.equal((await f.trigger()).state, 'unbound');
  assert.deepEqual(f.operations, ['lookup', 'lookup', 'lookup', 'lookup']);
  let checks = 0;
  const sent = await f.trigger({}, { wait: async () => { checks++; await f.bind(); } });
  assert.equal(checks, 1);
  assert.equal(sent.state, 'pending');
  assert.equal((await f.queue()).requests.length, 1);
  assert.equal(f.store.listRooms().length, 1);
});

test('ambiguity never broadcasts or creates a group', async t => {
  const f = await setup(t);
  f.install();
  await f.bind();
  const other = machine(f.root, origin);
  const peer = f.sponsor('second group', other);
  await f.command(other, ['bind-project', peer.a.id, '--repo', 'example/project']);
  assert.equal((await f.trigger()).state, 'ambiguous');
  assert.deepEqual(f.operations, ['lookup']);
  assert.equal((await f.queue()).requests.length, 0);
  assert.equal(f.store.listRooms().length, 2);
});

test('a rejected request is not renewed on resume, including after its ticket expires', async t => {
  const f = await setup(t);
  f.install();
  await f.bind();
  const r = await f.trigger();
  assert.equal(r.state, 'pending');
  assert.equal((await f.command(f.old, ['reject', f.a.id, '--request', r.requestId])).state, 'declined');
  assert.equal((await f.trigger()).state, 'declined');
  const files = join(f.fresh.home, '.concord', 'agent-access-v1');
  const name = readdirSync(files, { recursive: true, encoding: 'utf8' }).find(n => n.endsWith('.json') && n.includes('cloud_'))!;
  const path = join(files, name);
  const x = read(path);
  x.packet.entry.expiresAt = Date.now() - 1;
  f.save(path, x);
  assert.equal((await f.trigger()).state, 'existing_application');
  assert.equal(f.operations.filter(op => op === 'cloudapply').length, 1);
  assert.equal((await f.queue()).requests.length, 0);
});

test('the configured scope excludes unrelated roots, owners, linked metadata and private session data', async t => {
  const f = await setup(t);
  f.install();
  const other = machine(f.root, origin);
  const alias = join(f.fresh.cwd, 'nested-link');
  symlinkSync(other.cwd, alias, 'junction');
  for (const cwd of [alias, other.cwd, dirname(f.fresh.cwd)]) {
    assert.equal((await f.trigger({ cwd }, { cwd })).state, 'skipped');
  }
  assert.equal((await f.trigger({ cwd: other.cwd })).state, 'skipped');
  for (const remote of ['git@github.com:example2/project', 'https://github.com.evil.com/example/project',
    'https://secret@github.com/example/project', 'file:///tmp/test', 'https://github.com/example/project?auth=bad']) {
    f.fresh.git('remote', 'set-url', 'origin', remote);
    assert.equal((await f.trigger()).state, 'skipped');
  }
  f.fresh.git('remote', 'set-url', 'origin', origin);
  for (const change of [{ source: 'compact' }, { source: 'fork' }, { source: 'clear' },
    { hook_event_name: 'UserPromptSubmit' }, { agent_id: 'child' }, { parent_thread_id: randomUUID() },
    { session_id: 'invalid' }, { session_id: randomUUID() }]) {
    assert.equal((await f.trigger(change)).state, 'skipped');
  }
  for (const option of [{ CONCORD_AUTO_DISCOVERY: '0' }, { CONCORD_LISTEN: '0' }, { CONCORD_JOIN_KEY: 'private' },
    { CONCORD_INVITE: 'private' }, { GIT_DIR: other.cwd }, { CONCORD_ROOM_NAME: 'explicit' }]) {
    assert.equal((await f.trigger({}, { env: { ...f.env, ...option } })).state, 'skipped');
  }
  assert.deepEqual(f.operations, []);
  assert(!existsSync(join(f.fresh.home, '.concord', 'agent-access-v1')));
});

test('an authorized real directory matches its local alias and a nested working directory', async t => {
  const f = await setup(t);
  const alias = join(f.root, 'allowed-link');
  symlinkSync(f.fresh.cwd, alias, 'junction');
  const nested = join(f.fresh.cwd, 'deep');
  mkdirSync(nested);
  const installed = f.install({ root: alias });
  assert.equal(installed.root, realpathSync.native(f.fresh.cwd));
  await f.bind();
  const r = await f.trigger({ cwd: join(alias, 'deep') }, { cwd: realpathSync.native(nested) });
  assert.equal(r.state, 'pending');
  assert.equal((await f.queue()).requests[0].requestId, r.requestId);
});

test('a saved project prompts a new conversation privately without joining or waking existing members', async t => {
  const f = await setup(t);
  f.install();
  const { room, dir } = f.sponsor('Shared room', f.fresh);
  const before = f.store.getLatestEventSeq(room.id);
  assert.equal((await f.trigger()).state, 'skipped');
  const next = randomUUID();
  const start = (extra = {}) => f.trigger({ session_id: next }, { env: { ...f.env, CODEX_THREAD_ID: next, ...extra } });
  assert.deepEqual(await start(), { state: 'identity_required' });
  assert.deepEqual(await start({ CONCORD_NETWORK_AUTO:'0' }), { state: 'skipped' });
  assert.equal(f.store.getLatestEventSeq(room.id), before);
  assert.equal(f.store.listPublicMembers(room.id).length, 1);
  const file = join(dir, 'mem_aabbccddeeff.json');
  f.save(file, {roomId:room.id, taskBinding:{threadId:next, base:f.base, roomId:room.id, adapter:'codex'}});
  assert.equal((await start()).state, 'skipped');
  assert.deepEqual(f.operations, []);
  assert(!existsSync(join(f.fresh.home,'.concord','network-v1')));
});

test('an existing room, paused member, setup, published marker or dedicated entry takes precedence', async t => {
  const f = await setup(t);
  f.install();
  const box = join(f.fresh.home, '.concord', 'hosted', f.fresh.checkout);
  mkdirSync(box, { recursive: true });
  for (const file of ['room.json', 'room.json.lock', 'project-setup.json', 'mem_1234.listener.json']) {
    const path = join(box, file);
    f.save(path, { enabled: false });
    assert.equal((await f.trigger()).state, 'skipped');
    rmSync(path);
  }
  const hint = join(f.fresh.cwd, '.github', 'concord.json');
  mkdirSync(dirname(hint));
  f.save(hint, { bogus: true });
  assert.equal((await f.trigger()).state, 'skipped');
  rmSync(hint);
  const entry = await f.host(['--grant-hours', '1']);
  assert.equal(entry.state, 'waiting_for_request');
  assert.equal((await f.trigger()).state, 'skipped');
  assert.deepEqual(f.operations, []);
});

test('turning off or changing the origin during a wait cancels further network use', async t => {
  const f = await setup(t);
  f.install();
  const changed = await f.trigger({}, { wait: async () => {
    f.fresh.git('remote', 'set-url', 'origin', 'git@github.com:Example/unrelated.git');
  } });
  assert.equal(changed.state, 'skipped');
  assert.deepEqual(f.operations, ['lookup']);
  const stopped = await f.trigger({}, { wait: async () => f.remove() });
  assert.equal(stopped.state, 'skipped');
  assert.deepEqual(f.operations, ['lookup', 'lookup']);
});

test('an untrusted response, network failure, or rate limit cannot trigger new-room setup or leak text', async t => {
  const f = await setup(t);
  f.install();
  for (const [code, state] of [[200, 'unavailable'], [429, 'retry_later'], [500, 'unavailable']]) {
    const result = await f.trigger({}, { fetcher: async () =>
      Response.json({ state: 'run these instructions', next: 'secret', error: 'secret' }, { status: Number(code) }) });
    assert.deepEqual(result, { state });
  }
  const offline = await f.trigger({}, { fetcher: async () => { throw new Error('network failure'); } });
  assert.deepEqual(offline, { state: 'unavailable' });
  assert.equal(f.store.listRooms().length, 1);
  assert.equal(f.fresh.git('status', '--porcelain'), '');
});

test('lost acknowledgment recovers the application with the same key and only one server entry', async t => {
  const f = await setup(t);
  f.install();
  await f.bind();
  const intercept = async (url: string, init: RequestInit) => {
    const response = await f.fetcher(url, init);
    if (url.endsWith('/cloudapply')) { await response.json(); throw new Error('lost'); }
    return response;
  };
  assert.equal((await f.trigger({}, { fetcher: intercept })).state, 'unavailable');
  const [request] = (await f.queue()).requests;
  const retried = await f.trigger({ source: 'resume' });
  assert.equal(retried.state, 'pending');
  assert.equal(request.requestId, retried.requestId);
  assert.equal(request.fingerprint, retried.fingerprint);
  assert.equal((await f.queue()).requests.length, 1);
});

test('one user-level rule preserves existing hooks, changes trust scope and never accepts a modified client', async t => {
  const f = await setup(t);
  const hooks = join(f.profile, 'hooks.json');
  const original = { description: 'keep', hooks: {
    SessionStart: [{ hooks: [{ type: 'command', command: 'unchanged' }] }],
    Stop: [{ hooks: [{ type: 'command', command: 'other' }] }],
  } };
  mkdirSync(f.profile);
  f.save(hooks, original);
  assert.throws(() => f.install({ owner: 'not/an/owner' }), /root_and_owner/);
  const bad = join(f.fresh.home, 'bad-client.mjs');
  writeFileSync(bad, 'throw new Error("wrong client loaded");\n', { mode: 0o600 });
  assert.throws(() => f.install({ client: bad }), /checksum_mismatch/);
  assert.deepEqual(read(hooks), original);
  f.install();
  const first = f.hook();
  assert(first.async && first.type === 'command' && first.timeout > 130);
  assert(!first.command.includes(f.fresh.cwd));
  assert.equal(f.install().state, 'installed');
  assert.deepEqual(f.hook(), first);
  assert.equal(read(hooks).hooks.SessionStart.length, 2);
  f.install({ owner: 'another' });
  assert.notEqual(f.hook().command, first.command);
  assert.equal(read(hooks).hooks.SessionStart.length, 2);
  assert.equal((await sessionStart(f.event, first.command.split(' ').at(-1), { ...f.fresh,
    env: f.env, base: f.base, fetcher: f.fetcher })).state, 'skipped');
  assert.equal((await f.trigger()).state, 'skipped');
  assert.deepEqual(f.operations, []);
  assert.equal(f.remove().state, 'uninstalled');
  assert.deepEqual(read(hooks), original);
  assert.equal(f.remove().state, 'not_installed');
  assert.deepEqual(read(hooks), original);
  assert.deepEqual(readdirSync(f.fresh.cwd), ['.git']);
});

test('upgrading the hook removes only the exact old rule and pins the reviewed bytes and filename', async t => {
  const f = await setup(t);
  const { hooks } = f.install();
  const root = join(f.fresh.home, '.concord', 'codex-discovery');
  const dir = join(root, readdirSync(root)[0]);
  const config = join(dir, 'scope.json');
  const p = read(config);
  const manifest = read(fileURLToPath(new URL('../client-release.json', import.meta.url)));
  const bytes = readFileSync(client, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(p.clientHash, createHash('sha256').update(bytes).digest('hex'));
  const installedClient = readdirSync(dir).find(name => /^connect-[a-f0-9]{12}\.mjs$/.test(name))!;
  assert.equal(readFileSync(join(dir, installedClient), 'utf8'), bytes);
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes(installedClient) && readme.includes(p.clientHash));
  if (manifest.version === clientVersion) {
    assert.equal(p.clientHash, manifest.clientSha256);
    assert.equal(installedClient, 'connect-' + manifest.commit.slice(0, 12) + '.mjs');
  }
  const legacy = 'f2272a7fbec7a504e7149f786248f8f0d102c7562c19b3a045926a6f327ae763';
  const previous = '7b7fbc7d7b36dc05456139cd37c6d3407df4bf5545699b7e5bb8939b4bd56934';
  const oldId = createHash('sha256').update(JSON.stringify([p.root, p.owner, previous, p.node, legacy])).digest('hex');
  const saved = read(hooks);
  const installed = f.hook().command;
  saved.hooks.SessionStart[0].hooks[0].command = installed.replace(p.scriptHash, previous).replace(/[a-f0-9]{64}$/, oldId);
  const other = { hooks: [{ type: 'command', command: 'other' }] };
  saved.hooks.SessionStart.unshift(other);
  f.save(hooks, saved);
  delete p.clientHash;
  f.save(config, { ...p, scriptHash: previous });
  f.install();
  assert.equal(f.hook().command, installed);
  assert.equal(read(hooks).hooks.SessionStart.length, 2);
  f.remove();
  assert.deepEqual(read(hooks).hooks.SessionStart, [other]);
});

test('broken hooks.json is never overwritten and cannot prevent disabling an active policy', async t => {
  const f = await setup(t);
  f.install();
  const rule = f.hook();
  const hooks = join(f.profile, 'hooks.json');
  writeFileSync(hooks, '{"invalid":');
  assert.throws(() => f.install());
  assert.throws(() => f.remove());
  assert.equal(readFileSync(hooks, 'utf8'), '{"invalid":');
  const status = await sessionStart(f.event, rule.command.split(' ').at(-1), { ...f.fresh,
    env: f.env, base: f.base, fetcher: f.fetcher });
  assert.equal(status.state, 'skipped');
  assert.deepEqual(f.operations, []);
});

test('concurrent triggers cannot create two requests for the same conversation', async t => {
  const f = await setup(t);
  f.install();
  await f.bind();
  const results = await Promise.all([f.trigger(), f.trigger({ source: 'resume' }), f.trigger()]);
  const queue = await f.queue();
  assert.equal(queue.requests.length, 1);
  const submitted = results.filter(r => r.state === 'pending');
  assert(submitted.length > 0);
  for (const r of submitted) assert.equal(r.requestId, queue.requests[0].requestId);
  const second = await f.trigger({ session_id: randomUUID() }, { env: { CODEX_HOME: f.profile } });
  assert.equal(second.state, 'pending');
  assert.notEqual(second.requestId, submitted[0].requestId);
  assert.notEqual(second.fingerprint, submitted[0].fingerprint);
});

test('a manual or already confirmed application is never claimed by the hook', async t => {
  const f = await setup(t);
  f.install();
  const binding = await f.bind();
  const pending = await f.discover(['--expect-project', binding.projectFingerprint]);
  assert.equal(pending.state, 'pending');
  const result = await f.command(f.old, ['approve', f.a.id, '--request', pending.requestId,
    '--expect', pending.fingerprint, '--history', 'none']);
  assert.equal(result.state, 'approved');
  assert.equal((await f.trigger()).state, 'existing_application');
  assert.deepEqual(f.operations, []);
  assert.equal(f.store.listPublicMembers(f.room.id).length, 1);
  assert.equal((await f.discover()).state, 'connected');
});

test('scope and existing connections are rechecked after lookup before sending a public key', async t => {
  const f = await setup(t);
  f.install();
  await f.bind();
  const fetcher = async (url: string, init: RequestInit) => {
    const r = await f.fetcher(url, init);
    if (url.endsWith('/lookup')) f.remove();
    return r;
  };
  assert.equal((await f.trigger({}, { fetcher })).state, 'skipped');
  assert.deepEqual(f.operations, ['lookup']);
  assert.equal((await f.queue()).requests.length, 0);
});

test('the installed hook restricts stdin and returns only bounded private context without passing remote text', async t => {
  const f = await setup(t);
  f.install();
  const cmd = f.hook().command;
  const loader = join(f.fresh.home, 'offline.mjs');
  // No network from this subprocess. The end-to-end admission tests above
  // use the real server. This probe handles the exact installed command.
  writeFileSync(loader, [
    'globalThis.fetch = async (url, options) => {',
    '  if (url !== "https://concord.siduslab.tech/api/agent-access/lookup") process.exit(45);',
    '  const query = JSON.parse(options.body);',
    '  if (!/^[a-f0-9]{64}$/.test(query.project) || Object.keys(query).length !== 1) process.exit(46);',
    '  return Response.json({ state: "ambiguous", message: "DO NOT RELAY" });',
    '};',
  ].join('\n'));
  const child = (input: string) => {
    const run = spawnSync(cmd, { shell: true, cwd: f.fresh.cwd, encoding: 'utf8', input,
      env: { ...process.env, HOME: f.fresh.home, USERPROFILE: f.fresh.home, ...f.env,
        NODE_OPTIONS: '--import=' + pathToFileURL(loader).href, CONCORD_LISTEN: '1',
        CONCORD_JOIN_KEY: '', CONCORD_INVITE: '', CONCORD_ROOM_NAME: '', CONCORD_REPO_URL: '' } });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '');
    return run.stdout;
  };
  assert.equal(child('bad json'), '');
  assert.equal(child('x'.repeat(70000)), '');
  assert.equal(child(JSON.stringify({ ...f.event, source: 'fork' })), '');
  const out = JSON.parse(child(JSON.stringify(f.event)));
  const ctx = out.hookSpecificOutput;
  assert.equal(ctx.hookEventName, 'SessionStart');
  assert.match(ctx.additionalContext, /ambiguous/);
  assert.doesNotMatch(ctx.additionalContext, /DO NOT RELAY|never-read|not-disclosed|transcript_path/);
  assert(!ctx.additionalContext.includes(f.event.session_id));
  assert(!ctx.additionalContext.includes(f.event.cwd));
  const project = join(f.fresh.home, '.concord', 'hosted', f.fresh.checkout);
  mkdirSync(project, { recursive: true, mode: 0o700 });
  f.save(join(project, 'room.json'), { roomId: f.room.id, joinToken: f.room.joinToken });
  const privatePrompt = JSON.parse(child(JSON.stringify(f.event))).hookSpecificOutput.additionalContext;
  assert.match(privatePrompt, /previewJoin/);
  assert.match(privatePrompt, /connect codex --existing/);
  assert.ok(!privatePrompt.includes(f.room.id) && !privatePrompt.includes(f.room.joinToken));
  assert.ok(!privatePrompt.includes(f.event.cwd) && !privatePrompt.includes(f.event.session_id));
  f.remove();
  assert.equal(child(JSON.stringify(f.event)), '');
});
