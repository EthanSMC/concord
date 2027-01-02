import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Readable } from 'node:stream';
import { privateController } from '../scripts/webhook-owner.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';
import { currentRelease } from '../src/release.js';

const posix = { skip: process.platform === 'win32' && 'Test agent uses a POSIX shebang' };
const original = readFileSync(new URL('../scripts/connect.mjs', import.meta.url), 'utf8');
const guardSource = readFileSync(new URL('../scripts/listener-guard.mjs', import.meta.url), 'utf8');
const panelHtml = readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
const oldVersion = '0.9.9';
const latest = currentRelease.id;
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
// A paused listener unlinks its own PID file. It can disappear between a
// separate existence check and the read, even after a successful update.
function clearStaleTestPid(path: string) {
  let record;
  try { record = read(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const { pid } = record;
  if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid) {
    try { process.kill(pid, 0); return; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  rmSync(path, { force: true });
}

test('update cleanup accepts an already removed PID file but surfaces invalid JSON', t => {
  const dir = mkdtempSync(join(tmpdir(), 'concord-test-pid-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'worker.pid');
  writeFileSync(file, JSON.stringify({ pid: -1 }));
  clearStaleTestPid(file);
  assert.equal(existsSync(file), false);
  clearStaleTestPid(file);
  writeFileSync(file, '{');
  assert.throws(() => clearStaleTestPid(file), SyntaxError);
});

async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 350; i++) {
    if (check()) return;
    await delay(30);
  }
  assert.fail('Timed out awaiting ' + what);
}

// The test keys, pinned clients, panel and credentials live only in a
// temporary home. Neither the real signing key nor a GitHub download is used.
async function fixture(t: TestContext, opts: { native?: boolean; auto?: boolean; webhook?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'concord-updates-'));
  const root = join(home, '.concord');
  mkdirSync(root);
  const key = generateKeyPairSync('ed25519');
  const pub = key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const next = original.replace(/const updatePublicKey = '[^']+';/, "const updatePublicKey = '" + pub + "';");
  const old = next.replace("export const clientVersion = '" + latest + "';", "export const clientVersion = '" + oldVersion + "';");
  assert.notEqual(old, next);
  const pinned = join(root, 'connect-1111111');
  writeFileSync(pinned + '.mjs', old);
  writeFileSync(pinned + '.html', panelHtml);
  const client = await import(pathToFileURL(pinned + '.mjs').href);
  const signed = (version = latest, source = next, panel = panelHtml) => {
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    const commit = sha(source + panel).slice(0, 40);
    const clientSha256 = sha(source), panelSha256 = sha(panel);
    const bytes = Buffer.from(JSON.stringify(['concord-client-v1', version, commit, clientSha256, panelSha256]));
    const signature = sign(null, bytes, key.privateKey).toString('base64');
    return { manifest: { version, commit, clientSha256, panelSha256, signature }, client: source, panel };
  };
  const store = new ChannelStore(':memory:', undefined, true);
  const room = store.createRoom('Update test');
  const server = createChannelServer({ store, port: 0 });
  const upstream = (await server.start()).url;
  const feed = { bundle: signed(), downloads: 0, fault: '', announced: false, delay: 0, requiredAuth: true };
  const gateway = createServer(async (req, res) => {
    const dest = new URL(req.url!, upstream);
    if (dest.pathname === '/api/client-update') {
      feed.downloads++;
      feed.requiredAuth &&= !!req.headers.authorization?.startsWith('Bearer ');
      if (feed.delay) await delay(feed.delay);
      if (feed.fault === 'offline') return res.destroy();
      if (feed.fault === 'redirect') { res.writeHead(302, { Location: '/elsewhere' }); return res.end(); }
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify(feed.bundle));
    }
    if (!feed.announced && dest.pathname === '/api/agent/wait') dest.searchParams.delete('check_update');
    // The offline test gateway represents the public origin. Membership
    // proofs are signed for that origin, including its random port.
    const proxy = request(dest, { method: req.method, headers: req.headers }, reply => {
      res.writeHead(reply.statusCode!, reply.headers);
      reply.pipe(res);
    });
    proxy.on('error', () => res.destroy());
    res.on('close', () => proxy.destroy());
    req.pipe(proxy);
  });
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (gateway.address() as { port: number }).port;
  const previous = process.cwd();
  process.chdir(home);
  const conversation = 'ses_' + randomUUID().replaceAll('-', '');
  const env = { PATH: home + delimiter + process.env.PATH, HOME: home,
    OPENCODE_SESSION_ID: opts.webhook ? undefined : conversation, CONCORD_JOIN_KEY: room.joinToken,
    CONCORD_TASKS: opts.webhook ? undefined : '0',
    CONCORD_AUTO_UPDATE: opts.auto === false ? '0' : undefined };
  const calls = join(home, 'calls');
  if (opts.native) writeFileSync(join(home, 'opencode'), [
    '#!/usr/bin/env node',
    "if(process.argv.includes('--help')) { console.log('--session --format --pure'); process.exit(0); }",
    "const fs=require('node:fs'), id=process.argv[process.argv.indexOf('--session')+1];",
    "const input=fs.readFileSync(0,'utf8'), ref=input.match(/\"ref\":\"([a-f0-9-]+)\"/)[1];",
    "fs.appendFileSync(process.env.HOME+'/calls',id+'\\n');",
    "const text=JSON.stringify({ref,reply:'OK'});",
    "setTimeout(()=>console.log(JSON.stringify({type:'text',sessionID:id,part:{text}})),input.includes('slow')?350:0);",
  ].join('\n'), { mode: 0o700 });
  const result = await client.run(['join', opts.webhook ? 'grokbot' : opts.native ? 'opencode' : 'other', room.id, '--identity', 'later'], env, home, url);
  const id = result.session;
  const dir = dirname(result.sessionFile), prefix = join(dir, id);
  const run = (action: string) => client.run([action, id], env, home, url);
  const announce = () => { feed.announced = true; store.publishRelease(currentRelease); };
  const post = (body: string) => store.postMessage(room.id, { fromHandle: 'Alice', fromTool: 'human', body: '@' + result.handle + ' ' + body });
  const replies = (message: string) => store.listMessages(room.id).filter(m => m.replyTo === message);
  const listening = () => store.listPublicMembers(room.id).some(m => m.id === id && m.listeningForMentions);
  t.after(async () => {
    try {
      if (opts.webhook && existsSync(prefix+'.listener.json')) {
        const file=prefix+'.listener.json';
        writeFileSync(file,JSON.stringify({...read(file),enabled:false}));
      } else await run('pause');
      clearStaleTestPid(prefix + '.pid');
      await until(() => !existsSync(prefix + '.pid'), 'listener stopped');
    } finally {
      gateway.close();
      gateway.closeAllConnections();
      await server.stop();
      store.close();
      process.chdir(previous);
      rmSync(home, { recursive: true, force: true });
    }
  });
  return { home, prefix, url, room, store, env, root, id, result, run, announce, feed, signed, next, client,
    calls, conversation, post, replies, listening };
}

test('signed update preserves the private webhook target, cursor and opt-in while paused, then resumes the same member', async (t) => {
  const f = await fixture(t, { webhook: true, auto: false });
  const { home, id, room, store, client, env, url, prefix, post } = f;
  const received: any[] = [];
  const target = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push(JSON.parse(body));
    res.writeHead(204).end();
  });
  await new Promise<void>((done) => target.listen(0, '127.0.0.1', done));
  t.after(() => {
    target.closeAllConnections();
    target.close();
  });
  const addr = target.address();
  assert(addr && typeof addr === 'object');
  const owner = privateController({
    privateKey: generateKeyPairSync('ed25519').privateKey,
    ownerId: 'person',
    conversationId: 'paired',
    confirmInPrivate: async ({ challenge, stage }: any) => ({
      kind: 'private',
      authorId: 'person',
      chatId: 'paired',
      stage,
      interactionId: randomUUID(),
      nonce: challenge.nonce,
      approved: true,
    }),
  });
  const folder = join(home, '.concord', 'webhooks');
  mkdirSync(folder, { mode: 0o700 });
  const targetFile = join(folder, id + '.json');
  writeFileSync(
    targetFile,
    JSON.stringify({
      service: url,
      roomId: room.id,
      memberId: id,
      ownerKey: owner.ownerKey,
      channel: owner.channel,
      senderKey: randomUUID(),
      url: 'http://127.0.0.1:' + addr.port + '/hook',
    }),
    { mode: 0o600 },
  );
  const before = readFileSync(targetFile, 'utf8');
  const cmd = async (action: string, ...args: string[]) => {
    const request = await client.run([action, id, ...args], env, home, url);
    assert.equal(request.state, 'private_confirmation_required');
    const proof = await owner.approve(request);
    return client.run(['webhook-confirm', id], env, home, url, Readable.from([JSON.stringify(proof)]));
  };
  await cmd('webhook-bind');
  await until(f.listening, 'private listener');
  const old = read(prefix + '.listener.json');
  const enabled = await cmd('task-mode', 'request_permission');
  assert.equal(enabled.mode, 'request_permission', JSON.stringify(enabled));
  const current = await client.run(['task-mode', id], env, home, url);
  assert.equal(current.mode, 'request_permission', JSON.stringify(current));
  const first = post('before update');
  await until(
    () => received.length === 1 && read(prefix + '.cursor.json').lastSubmitted === received[0].seq,
    'first delivery',
  );
  await cmd('pause');
  await until(() => !existsSync(prefix + '.pid'), 'paused listener');
  const cursor = read(prefix + '.cursor.json').cursor;
  const second = post('during pause');
  const upd = await cmd('upd');
  assert.equal(upd.version, latest);
  assert.equal(upd.state, 'paused');
  assert.equal(read(prefix + '.cursor.json').cursor, cursor);
  assert.equal(read(prefix + '.listener.json').threadId, old.threadId);
  assert.equal(read(prefix + '.listener.json').autoUpdate, false);
  assert.equal(read(prefix + '.intake.json').mode, 'request_permission');
  assert.equal(readFileSync(targetFile, 'utf8'), before);
  assert.equal(f.feed.downloads, 1);
  assert.equal(store.listPublicMembers(room.id).length, 1);
  await cmd('listen');
  await until(() => received.length === 2 && f.listening(), 'signed handoff resumes');
  assert.equal(read(prefix + '.pid').version, latest);
  const intake = await client.run(['task-mode', id], env, home, url);
  assert.equal(intake.mode, 'request_permission');
  for (const [i, item] of [first, second].entries()) {
    const result = await client.run(['webhook-read', id, received[i].deliveryId], env, home, url);
    assert.equal(result.messageId, item.id);
  }
  assert.equal(received.length, 2);
  await cmd('pause');
});

test('local CLI verifies, authenticates and replaces a signed release without starting a web server', async t => {
  const { prefix, result, run, feed } = await fixture(t);
  assert.equal(result.humanEntry, undefined);
  const before = await run('check-update');
  assert.equal(before.available, true);
  assert.equal(before.version, oldVersion);
  assert.equal(before.latest, latest);
  assert.equal(feed.downloads, 0);
  feed.delay = 100;
  const [a,b] = await Promise.all([run('upd'),run('upd')]);
  assert.equal(a.version,latest);
  assert.equal(b.version, latest);
  assert.equal(feed.downloads, 1);
  assert.ok(feed.requiredAuth);
  assert.equal((await run('check-update')).available,false);
  assert.equal(read(prefix+'.release.json').commit,feed.bundle.manifest.commit);
  assert.equal(existsSync(prefix + '.pid'), false);
  assert.equal(existsSync(prefix + '.listener.json'), false);
  assert.equal((await run('upd')).version,latest);
  assert.equal(feed.downloads, 1);
});

test('a real release resumes the original agent with no replay, including a mention during download', posix, async t => {
  const { prefix, run, feed, announce, listening, post, replies, conversation, calls, store, id } = await fixture(t, { native: true });
  await until(listening, 'listener startup');
  const pid = read(prefix + '.pid').pid;
  const binding = read(prefix + '.listener.json');
  feed.delay = 350;
  announce();
  await until(() => feed.downloads === 1, 'automatic download');
  const first = post('slow');
  await until(() => read(prefix + '.pid').version === latest && listening(), 'upgraded listener');
  const second = post('hello again');
  await until(() => replies(second.id).length === 1, 'post-upgrade delivery');
  assert.equal(replies(first.id).length, 1);
  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), [conversation, conversation]);
  assert.equal(read(prefix + '.pid').pid, pid);
  assert.deepEqual(read(prefix + '.listener.json'), binding);
  assert.equal((await run('status')).tasksEnabled, false);
  assert.equal(store.listenerNotice(store.getMemberById(id)!), undefined);
  assert.equal(feed.downloads, 1);
});

test('signed listener handoff restores the network without another connect or a user turn',posix,async t=>{
  const {home,store,url,client,room,prefix,id,result,feed,announce,listening,calls}=await fixture(t,{native:true});
  await until(listening,'old listener');
  const pid=read(prefix+'.pid').pid;
  // Simulate the pre-confirmation member record used by the old listener.
  const legacy = read(result.sessionFile);
  delete legacy.ownerChoice;
  // A live listener treats a truncated session file as a stopped binding.
  const staged = result.sessionFile + '.next';
  writeFileSync(staged, JSON.stringify(legacy), { mode: 0o600 });
  renameSync(staged, result.sessionFile);
  const before=readFileSync(result.sessionFile,'utf8');
  const {humanKey}=await client.run(['human','new'],{},home,url);
  const person=store.humans.resolve(humanKey)!;
  store.humans.link(person,room.id,null);
  assert.equal(store.network.snapshot(person).agents.length,0);
  announce();
  await until(()=>read(prefix+'.pid').version===latest && listening() &&
    store.network.snapshot(person).agents.length===1,'network restoration');
  const [restored]=store.network.snapshot(person).agents;
  assert.equal(restored.sessions[0].memberId,id);
  assert.equal(restored.sessions[0].acceptsTasks,false);
  assert.equal(store.listPublicMembers(room.id).length,1);
  assert.equal(read(prefix+'.pid').pid,pid);
  assert.equal(readFileSync(result.sessionFile,'utf8'),before);
  assert.equal(feed.downloads,1);
  assert(!existsSync(calls));
});

test('a bad release or unavailable service cannot replace the session or stop delivery', posix, async t => {
  const { prefix, result, feed, signed, next, announce, run, listening, post, replies, root } =
    await fixture(t, { native: true });
  await until(listening, 'start');
  const before = readFileSync(result.sessionFile, 'utf8');
  const genuine = feed.bundle;
  feed.bundle = { ...genuine, client: genuine.client + '\nthrow Error("unexpected execution");' };
  announce();
  await until(() => read(prefix + '.cursor.json').failedVersion === latest, 'signature failure reported');
  assert.equal((await run('status')).version, oldVersion);
  const msg = post('the old listener still works');
  await until(() => replies(msg.id).length === 1, 'old delivery');
  for (const bad of [
    { ...genuine, panel: '<script>oops</script>' },
    { ...genuine, manifest: { ...genuine.manifest, signature: 'A'.repeat(86) + '==' } },
    { ...genuine, manifest: { ...genuine.manifest, commit: '../outside' } },
    signed('0.9.8'), signed('999.999.999'), signed(latest, 'throw Error("cannot load");'),
    signed(latest, next, '<html>missing template</html>'),
  ]) {
    feed.bundle = bad;
    await assert.rejects(run('upd'));
  }
  feed.bundle = genuine;
  for (const fault of ['offline', 'redirect']) {
    feed.fault = fault;
    await assert.rejects(run('upd'));
  }
  assert.equal(existsSync(prefix + '.release.json'), false);
  assert.equal(existsSync(prefix + '.release.json.pid'), false);
  assert.equal(readFileSync(result.sessionFile, 'utf8'), before);
  assert.equal((await run('check-update')).version,oldVersion);
  feed.fault = '';
  const file = join(root, 'connect-' + genuine.manifest.commit.slice(0, 12) + '.html');
  writeFileSync(file, 'user edited this file');
  await assert.rejects(run('upd'));
  assert.equal(readFileSync(file, 'utf8'), 'user edited this file');
  rmSync(file);
  assert.equal((await run('upd')).version,latest);
  await until(() => read(prefix + '.pid').version === latest && listening(), 'manual retry succeeded');
  assert.equal((await run('status')).failedVersion, undefined);
  assert.equal(replies(msg.id).length, 1);
});

test('auto-update opt-out, explicit pause, task preferences and reconnect survive a manual update', posix, async t => {
  const { prefix, run, announce, listening, feed, post, replies, conversation } =
    await fixture(t, { native: true, auto: false });
  await until(listening, 'start');
  assert.equal((await run('status')).autoUpdate, false);
  announce();
  const message = post('newer version while opted out');
  await until(() => replies(message.id).length === 1, 'opt-out stays live');
  assert.equal(feed.downloads, 0);
  await run('pause');
  await until(() => !existsSync(prefix + '.pid'), 'pause');
  const cursor = read(prefix + '.cursor.json').cursor;
  assert.equal((await run('auto-on')).autoUpdate,true);
  assert.equal((await run('auto-off')).autoUpdate,false);
  const info=await run('upd');
  assert.equal(info.version, latest);
  assert.equal(info.state, 'paused');
  assert.equal(existsSync(prefix + '.pid'), false);
  assert.equal(read(prefix + '.cursor.json').cursor, cursor);
  assert.equal(read(prefix + '.listener.json').threadId, conversation);
  assert.equal((await run('status')).tasksEnabled, false);
  const missed = post('while paused');
  assert.equal((await run('listen')).version, latest);
  await until(() => replies(missed.id).length === 1 && listening(), 'new worker resumes from prior cursor');
  assert.equal((await run('status')).autoUpdate, false);
  assert.equal(replies(message.id).length, 1);
  assert.equal(feed.downloads, 1);
});

test('opting out during an automatic download prevents activation', posix, async t => {
  const { feed, prefix, run, announce, listening, post, replies } = await fixture(t, { native: true });
  await until(listening, 'start');
  feed.delay = 250;
  announce();
  await until(() => feed.downloads === 1, 'download started');
  assert.equal((await run('auto-off')).autoUpdate,false);
  await until(() => !existsSync(prefix + '.release.json.pid'), 'download finished');
  assert.equal((await run('status')).version, oldVersion);
  assert.equal(existsSync(prefix + '.release.json'), false);
  const note = post('stay live');
  await until(() => replies(note.id).length === 1, 'original subscription');
  assert.equal(feed.downloads, 1);
});

test('the bootstrap command matches only the original conversation and preserves a legacy identity', posix, async t => {
  const { id, root, next, home, env, url, listening, result, prefix, store, room, client } = await fixture(t, { native: true });
  await until(listening, 'original listener');
  const pin = join(root, 'connect-abcd123');
  writeFileSync(pin + '.mjs', next);
  writeFileSync(pin + '.html', panelHtml);
  const fresh = await import(pathToFileURL(pin + '.mjs').href);
  const old = read(prefix + '.pid');
  delete old.version;
  // Replace the lock atomically. A truncated PID file looks like a stopped
  // listener, and the worker then unlinks it.
  const staged = prefix + '.pid.next';
  writeFileSync(staged, JSON.stringify(old));
  renameSync(staged, prefix + '.pid');
  await assert.rejects(fresh.run(['upd'], { ...env, OPENCODE_SESSION_ID: 'ses_wrong001' }, home, url), /existing member/);
  assert.equal(read(prefix + '.pid').pid, old.pid);
  const upgraded = await fresh.run(['upd'], env, home, url);
  assert.equal(upgraded.version, latest);
  assert.equal(upgraded.listenerVersion, latest);
  assert.equal(upgraded.state, 'listening');
  assert.equal(result.humanEntry,undefined);
  assert.equal(read(prefix + '.listener.json').threadId, env.OPENCODE_SESSION_ID);
  assert.equal((await client.run(['status', id], env, home, url)).tasksEnabled, false);
  assert.equal(store.listPublicMembers(room.id).length, 1);
  await until(listening, 'new subscription');
});

test('a signed listener that cannot initialize rolls back without consuming another mention', posix, async t => {
  const { prefix, result, feed, signed, next, run, announce, listening, post, replies } = await fixture(t, { native: true });
  await until(listening, 'initial listener');
  const before = readFileSync(result.sessionFile, 'utf8');
  feed.bundle = signed(latest, next.replace('export async function listenSession(dir, id, failedVersion) {',
    'export async function listenSession(dir, id, failedVersion) { throw Error("failed startup");'));
  announce();
  await until(() => read(prefix + '.cursor.json').failedVersion === latest && listening(), 'rollback');
  assert.equal(readFileSync(result.sessionFile, 'utf8'), before);
  assert.equal((await run('status')).version, oldVersion);
  const note = post('after rollback');
  await until(() => replies(note.id).length === 1, 'original listener still active');
  assert.equal(feed.downloads, 1);
  assert.equal(existsSync(prefix + '.release.json'), false);
});

test('a signed update refreshes GUIDE.md even if the command changes, without rewriting SKILL.md',async t=>{
  const {home, url, env, client, run, next, signed, feed}=await fixture(t);
  const dir=join(home,'.codex','skills','concord');
  await client.run(['install-skills','codex'],env,home,url);
  const originalSkill=readFileSync(join(dir,'SKILL.md'),'utf8');
  assert.match(readFileSync(join(dir,'GUIDE.md'),'utf8'),/guide codex/);
  feed.bundle=signed(latest,next.replace(" + ' guide codex',"," + ' local-help codex',")
    .replace("action === 'guide'","action === 'local-help'"));
  await run('upd');
  const updated=readFileSync(join(dir,'GUIDE.md'),'utf8');
  assert.equal(readFileSync(join(dir,'SKILL.md'),'utf8'),originalSkill);
  assert.match(updated,/ local-help codex/);
  assert.ok(updated.includes(feed.bundle.manifest.commit.slice(0,12)));
});

// Exercise the real worker and the same loopback server as the update tests.
// Only this disposable copy knows the fixture's origin and signing key.
async function stopped(t: TestContext) {
  const f = await fixture(t, { native: true });
  const { prefix, home, next, url, listening } = f;
  const bin = join(home, '.local', 'bin');
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(home, 'opencode'), join(bin, 'opencode'));
  const guard = join(home, 'guard.mjs');
  const pub = next.match(/const updatePublicKey = '([^']+)';/)![1];
  writeFileSync(guard, guardSource.replace('https://concord.siduslab.tech', url)
    .replace(/const publicKey = '[^']+';/, "const publicKey = '" + pub + "';") + '\nexport { scan };\n');
  const { scan } = await import(pathToFileURL(guard).href);
  const check = async (preview = false) => (await scan(home, new AbortController().signal, preview))[0];
  await until(listening, 'fixture listener');
  const pid = read(prefix + '.pid').pid;
  process.kill(pid, 'SIGKILL');
  await until(() => {
    try { process.kill(pid, 0); return false; } catch { return !listening(); }
  }, 'fixture crash');
  const config = prefix + '.listener.json';
  const binding = read(config);
  const set = (fields: object) => writeFileSync(config, JSON.stringify({ ...binding, ...fields }), { mode: 0o600 });
  return { ...f, check, set, binding, config };
}

test('an opted-in stopped listener resumes the signed worker with its cursor, identity and chat-only preference', posix, async t => {
  const { check, set, prefix, binding, run, listening, post, replies, feed, url, conversation } = await stopped(t);
  const before = read(prefix + '.cursor.json').cursor;
  set({ networkAuto: false });
  assert.equal((await check(true)).state, 'recoverable');
  assert.equal(listening(), false);
  assert.equal(existsSync(prefix + '.release.json'), false);
  const msg = post('arrived while down');
  const result = await check();
  assert.equal(result.state, 'recovered');
  assert.equal(result.association, 'disabled');
  assert.equal(result.version, latest);
  assert.ok(![conversation, url, binding.cwd, 'cc_'].some(s => JSON.stringify(result).includes(s)));
  await until(listening, 'recovered listener');
  assert.equal(read(prefix + '.listener.json').threadId, conversation);
  assert.equal(read(prefix + '.cursor.json').cursor >= before, true);
  assert.equal((await run('status')).tasksEnabled, false);
  const downloads = feed.downloads;
  assert.equal((await check()).state, 'running');
  assert.equal(feed.downloads, downloads);
  await until(() => replies(msg.id).length === 1, 'one reply after recovery');
  await run('pause');
  await until(() => !existsSync(prefix + '.pid'), 'pause after recovery');
  assert.equal((await check()).state, 'paused');
  assert.equal(replies(msg.id).length, 1);
});

test('recovery excludes paused, foreign, opted-out, ambiguous and changed bindings without contacting a room', posix, async t => {
  const { check, set, prefix, config, feed } = await stopped(t);
  for (const [fields, state] of [
    [{ enabled: false }, 'paused'], [{ autoUpdate: false }, 'updates_off'],
    [{ threadId: 'other' }, 'unbound'], [{ roomId: 'room_ffffffffffff' }, 'wrong_identity'],
    [{ base: 'https://other.invalid' }, 'different_service']
  ] as const) {
    set(fields);
    assert.equal((await check()).state, state);
  }
  set({});
  writeFileSync(prefix + '.pid', JSON.stringify({ pid: process.pid }));
  assert.equal((await check()).state, 'running');
  writeFileSync(prefix + '.pid', JSON.stringify({ pid: -1 }));
  assert.equal((await check()).state, 'unknown_process');
  copyFileSync(config, config + '.saved');
  rmSync(config);
  symlinkSync(config + '.saved', config);
  assert.equal((await check()).state, 'unsafe_file');
  rmSync(config);
  set({});
  assert.equal(feed.downloads, 0);
});

test('recovery refuses redirects, corrupted pairs, signature substitution, local changes and a concurrent pause', posix, async t => {
  const { check, set, prefix, feed, listening } = await stopped(t);
  const bundle = feed.bundle;
  feed.fault = 'redirect';
  assert.equal((await check()).state, 'service_unavailable');
  feed.fault = '';
  for (const field of ['client','panel'] as const) {
    feed.bundle = { ...bundle, [field]: bundle[field] + 'changed' };
    assert.equal((await check()).state, 'bad_download');
  }
  feed.bundle = { ...bundle, manifest: { ...bundle.manifest, signature: Buffer.alloc(64).toString('base64') } };
  assert.equal((await check()).state, 'bad_signature');
  feed.bundle = bundle;
  feed.delay = 150;
  const count = feed.downloads;
  const recovering = check();
  await until(() => feed.downloads > count, 'in flight');
  set({ enabled: false });
  assert.equal((await recovering).state, 'paused');
  assert.equal(existsSync(prefix + '.release.json'), false);
  assert.equal(listening(), false);
});

test('a failed worker startup restores the previous signed release and concurrent guards launch once', posix, async t => {
  const { check, prefix, feed, signed, root, next, listening } = await stopped(t);
  const old = signed(oldVersion, next.replace(latest, oldVersion));
  const stem = join(root, 'connect-' + old.manifest.commit.slice(0, 12));
  writeFileSync(stem + '.mjs', old.client);
  writeFileSync(stem + '.html', old.panel);
  writeFileSync(prefix + '.release.json', JSON.stringify(old.manifest), { mode: 0o600 });
  const fresh = feed.bundle;
  feed.bundle = signed(latest, next + '\nsyntax !');
  assert.equal((await check()).state, 'worker_not_ready');
  assert.deepEqual(read(prefix + '.release.json'), old.manifest);
  feed.bundle = fresh;
  writeFileSync(stem + '.html', 'locally edited');
  assert.equal((await check()).state, 'changed_installation');
  writeFileSync(stem + '.html', old.panel);
  const outcomes = await Promise.all([check(),check()]);
  assert.equal(outcomes.filter(r => r.state === 'recovered').length, 1);
  await until(listening, 'only one listener');
  assert.deepEqual(read(prefix + '.release.json'), fresh.manifest);
});
