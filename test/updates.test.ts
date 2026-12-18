import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';
import { currentRelease } from '../src/release.js';

const posix = { skip: process.platform === 'win32' && 'Test agent uses a POSIX shebang' };
const original = readFileSync(new URL('../scripts/connect.mjs', import.meta.url), 'utf8');
const panelHtml = readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
const oldVersion = '0.9.9';
const latest = currentRelease.id;
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 350; i++) {
    if (check()) return;
    await delay(30);
  }
  assert.fail('Timed out awaiting ' + what);
}

// The test keys, pinned clients, panel and credentials live only in a
// temporary home. Neither the real signing key nor a GitHub download is used.
async function fixture(t: TestContext, opts: { native?: boolean; auto?: boolean } = {}) {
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
    OPENCODE_SESSION_ID: conversation, CONCORD_JOIN_KEY: room.joinToken, CONCORD_TASKS: '0',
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
  const result = await client.run(['join', opts.native ? 'opencode' : 'other', room.id], env, home, url);
  const id = result.session;
  const dir = dirname(result.sessionFile), prefix = join(dir, id);
  const run = (action: string) => client.run([action, id], env, home, url);
  const announce = () => { feed.announced = true; store.publishRelease(currentRelease); };
  const post = (body: string) => store.postMessage(room.id, { fromHandle: 'Alice', fromTool: 'human', body: '@' + result.handle + ' ' + body });
  const replies = (message: string) => store.listMessages(room.id).filter(m => m.replyTo === message);
  const listening = () => store.listPublicMembers(room.id).some(m => m.id === id && m.listeningForMentions);
  t.after(async () => {
    try {
      await run('pause');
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
  writeFileSync(prefix + '.pid', JSON.stringify(old));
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
