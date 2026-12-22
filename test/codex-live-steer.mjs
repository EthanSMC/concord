// Optional native integration check on macOS or Linux. Requires a recent Codex CLI.
// Run with node --import tsx test/codex-live-steer.mjs task
// and node --import tsx test/codex-live-steer.mjs mention. No real accounts,
// credentials, existing conversations or external inference provider.
// A loopback-only response fixture holds a disposable read-only turn open.
// Both App Servers, both listeners, the room server and the delivery path
// are real. Each kind must reach at least 19 of 20 original busy turns in 2s.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { ChannelStore } from '../src/store.ts';
import { createChannelServer } from '../src/server.ts';
const source = fs.readFileSync(new URL('../scripts/connect.mjs', import.meta.url), 'utf8');
const kind = process.argv[2] || 'mention';
assert.ok(['mention', 'task'].includes(kind));
const home = fs.mkdtempSync('/tmp/concord-live-');
fs.chmodSync(home, 0o700);
const file = path.join(home, 'connect-test.mjs');
fs.writeFileSync(file, source + '\nexport {localTurnConnection, latestTurn, codexConnection};\n', { mode: 0o600 });
const cli = process.env.CODEX_APP_RUNTIME_CLI_PATH || path.join(os.homedir(), '.local/bin/codex');
const { localTurnConnection, latestTurn, codexConnection, run } = await import(pathToFileURL(file).href);
const transport = http.createServer((req, res) => {
  if (req.url?.endsWith('/responses') && req.method === 'POST') {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    res.write(
      'event: response.created\ndata: {"type":"response.created","response":{"id":"test-response","status":"in_progress","output":[]}}\n\n'
    );
  } else {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"data":[],"models":[]}');
  }
});
await new Promise(resolve => transport.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + transport.address().port + '/v1';
const store = new ChannelStore(':memory:', undefined, true);
const server = createChannelServer({ store, port: 0 });
const { url } = await server.start(), room = store.createRoom('Test transport');
const until = async (fn, n = 500) => {
  for (let i = 0; i < n; i++) {
    const value = await fn();
    if (value) return value;
    await pause(20);
  }
  throw Error('Timeout');
};

const peers = [];
async function connect(label) {
  const root = path.join(home, label), control = path.join(root, '.codex');
  const sockDir = path.join(control, 'app-server-control'), sock = path.join(sockDir, 'app-server-control.sock');
  fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(control, 'config.toml'),
    'model = "gpt-5.4"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "Offline fixture"\nbase_url = "' +
    base + '"\nwire_api = "responses"\nrequires_openai_auth = false\n[analytics]\nenabled = false\n');
  const env = {
    HOME: root, CODEX_HOME: control, PATH: process.env.PATH, USER: process.env.USER, LANG: 'en_US.UTF-8',
    CODEX_APP_RUNTIME_CLI_PATH: cli, CONCORD_AUTO_UPDATE: '0',
  };
  const child = spawn(cli, ['app-server', '--listen', 'unix://' + sock], { cwd: root, env, stdio: 'ignore' });
  const peer = { child, env, call: (...args) => run(args, env, root, url) };
  peers.push(peer);
  await until(() => fs.existsSync(sock));
  const rpc = peer.rpc = await localTurnConnection(control);
  assert.ok(rpc, 'No trusted socket');
  const { thread } = await rpc.call('thread/start', {
    modelProvider: 'fixture', model: 'gpt-5.4', cwd: root, ephemeral: false,
    approvalPolicy: 'never', sandbox: 'read-only',
  });
  assert.ok(thread?.id);
  env.CODEX_THREAD_ID = thread.id;
  const joined = await run(['join', 'codex', room.id, '--identity', 'later'],
    { ...env, CONCORD_JOIN_KEY: room.joinToken }, root, url);
  peer.id = joined.session;
  peer.handle = joined.handle;
  await until(() => store.isListening(peer.id));
  return peer;
}

async function start(peer, sender) {
  await peer.call('task-mode', peer.id, 'full_access', sender.id);
  const { rpc, env } = peer, threadId = env.CODEX_THREAD_ID;
  const { turn } = await rpc.call('turn/start', {
    threadId, input: [{ type: 'text', text: 'Return the example value only.', text_elements: [] }],
  });
  peer.turn = turn.id;
  await until(async () => turn.id === await latestTurn(rpc, threadId));
  // Reading the same saved thread does not make a fresh stdio server its owner.
  const detached = await codexConnection(threadId, env);
  try {
    const { thread } = await detached.call('thread/read', { threadId, includeTurns: false });
    assert.equal(thread?.id, threadId);
    assert.equal(await latestTurn(detached, threadId), null);
  } finally { detached.close(); }
}

async function measure(kind) {
  const times = [];
  for (let n = 0; n < 20; n++) {
    const from = peers[n % 2], to = peers[1 - (n % 2)];
    const started = performance.now();
    const task = kind === 'task';
    const sent = task ? await from.call('assign', from.id, to.handle, 'Fixture request ' + n)
      : await from.call('post', from.id, '@' + to.handle + ' Fixture question ' + n + '?');
    // Wait on the in-memory fixture before one authenticated sender read.
    // Repeated HTTP polling can exhaust the ordinary 240/minute hosted limit.
    const sender = store.getMemberById(from.id);
    await until(() => store.deliveryReceipt(sender, sent.message.id)?.recipients.length);
    const receipt = task ? await from.call('task', from.id, String(sent.seq), 'status')
      : (await from.call('delivery', from.id, sent.message.id)).recipients.find(item => item.memberId === to.id);
    times.push(Math.ceil(performance.now() - started));
    assert.equal(task ? receipt.deliveryMethod : receipt.method, 'steered');
    if (task) {
      assert.equal(receipt.status, 'pending');
      assert.equal(receipt.reportedByRecipient, false);
      assert.equal(receipt.queued, false);
    } else assert.equal(receipt.replied, false);
    const threadId = to.env.CODEX_THREAD_ID;
    assert.equal(await latestTurn(to.rpc, threadId), to.turn);
    const queue = await to.rpc.call('thread/queue/list', { threadId, limit: 2 });
    assert.equal(queue.data?.length, 0);
  }
  const inTime = times.filter(ms => ms <= 2000).length;
  console.log({ test: 'two-local-codex-hosts', kind, steered: times.length, inTime, maxMs: Math.max(...times),
    originalTurns: true, queueCount: 0, responses: 0 });
  assert.ok(inTime >= 19);
}

const was = process.cwd();
process.chdir(home);
try {
  const a = await connect('a'), b = await connect('b');
  await start(a, b);
  await start(b, a);
  await measure(kind);
  assert.equal(store.listMessages(room.id, 60).filter(m => m.replyTo).length, 0);
} finally {
  for (const { id, call, rpc, child, env, turn } of peers) {
    if (id) {
      await call('pause', id).catch(() => {});
      await until(() => !store.isListening(id)).catch(() => {});
    }
    if (turn) await rpc.call('turn/interrupt', { threadId: env.CODEX_THREAD_ID, turnId: turn }).catch(() => {});
    rpc?.close();
    child.kill();
  }
  transport.closeAllConnections();
  transport.close();
  await server.stop();
  store.close();
  process.chdir(was);
  await pause(180);
  fs.rmSync(home, { recursive: true, force: true });
}
