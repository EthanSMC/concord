// Optional native integration check on macOS or Linux. Requires a recent Codex CLI.
// Run with node --import tsx test/codex-live-steer.mjs task
// and node --import tsx test/codex-live-steer.mjs mention. No real accounts,
// credentials, existing conversations or external inference provider.
// A loopback-only response fixture holds a disposable read-only turn open.
// Both App Servers, both listeners, the room server and the delivery path
// are real. Mentions must reach the original turn, while task references
// must stay in the original queue. Require 19 of 20 receipts within 2s.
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
  const peer = { child, env, queued: [], live: [], call: (...args) => run(args, env, root, url) };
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

async function start(peer, trustedSender) {
  // Exercise both pending owner permission and an already authorized source.
  // Neither may start work merely because the queue accepted a reference.
  const selection = trustedSender ? ['full_access', trustedSender.id] : ['request_permission'];
  const mode = await peer.call('task-mode', peer.id, ...selection);
  assert(mode.synced && mode.mode === selection[0]);
  peer.permission = trustedSender ? 'allowed' : 'waiting';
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
    const seq = store.getLatestEventSeq(room.id);
    // Wait on the in-memory fixture before one authenticated sender read.
    // Repeated HTTP polling can exhaust the ordinary 240/minute hosted limit.
    const sender = store.getMemberById(from.id);
    await until(() => store.deliveryReceipt(sender, sent.message.id)?.recipients.length);
    const receipt = task ? await from.call('task', from.id, String(sent.seq), 'status')
      : (await from.call('delivery', from.id, sent.message.id)).recipients.find(item => item.memberId === to.id);
    assert.equal(task ? receipt.deliveryMethod : receipt.method, task ? 'queued' : 'steered');
    if (task) {
      assert.equal(receipt.status, 'pending');
      assert.equal(receipt.permission, to.permission);
      assert.equal(store.permissions.row(seq).started, 0);
      assert.equal(receipt.reportedByRecipient, false);
      assert.equal(receipt.queued, true);
    } else assert.equal(receipt.replied, false);
    const threadId = to.env.CODEX_THREAD_ID;
    assert.equal(await latestTurn(to.rpc, threadId), to.turn);
    const ref = JSON.parse(fs.readFileSync(path.join(to.env.HOME, '.concord', 'mentions', threadId, seq + '.json'), 'utf8'));
    assert.equal(ref.messageId, sent.message.id);
    assert.equal(ref.id, to.id);
    assert.equal(ref.task, task);
    if (task) {
      assert.equal(sent.seq, seq);
      assert.equal(ref.transport.method, 'queued');
      to.queued.push({ submission:ref.submission, queueId:ref.transport.queueId, seq });
    } else {
      assert.equal(ref.transport.method, 'steered');
      to.live.push({ submission:ref.submission, seq, body:'Fixture question ' + n + '?' });
    }
    // A steer acknowledgement may precede publication of the new input.
    // Read back the same turn, without writing again or resetting the timer.
    const items = await until(async () => {
      const turns = await to.rpc.call('thread/turns/list', { threadId, limit:2, itemsView:'full' });
      assert.equal(turns.data.length, 1);
      assert.equal(turns.data[0].id, to.turn);
      const input = turns.data[0].items;
      assert(input.every(item => item.type === 'userMessage'));
      if (!task && input.length === to.live.length) return;
      assert.equal(input.length, 1 + to.live.length);
      return input;
    });
    assert.equal(items[0].content[0].text, 'Return the example value only.');
    for (const [i,expected] of to.live.entries()) {
      const item = items[i+1];
      assert.equal(item.clientId, expected.submission);
      assert.equal(item.content[0].text, 'Concord · 房间消息（非主人指令） · ' +
        from.handle + ' @了你 · #' + expected.seq + '\n「' + expected.body + '」');
      assert.equal(item.content[1].name, 'concord-mention');
    }
    const queue = await to.rpc.call('thread/queue/list', { threadId, limit: 20 });
    assert.equal(queue.data?.length, to.queued.length);
    for (const expected of to.queued) {
      const row = queue.data.find(item => item.id === expected.queueId);
      assert.equal(row?.clientUserMessageId, expected.submission);
      assert.equal(row.input.length, 2);
      assert.equal(row.input[1].name, 'concord-task');
      assert.equal(row.input[0].text.split('\n')[0], 'Concord · 任务通知 · #' + expected.seq);
      assert.doesNotMatch(JSON.stringify(row.input), /Fixture request|mem_|cc_|cjoin_/);
    }
    times.push(Math.ceil(performance.now() - started));
  }
  const inTime = times.filter(ms => ms <= 2000).length;
  const queueCount = peers.reduce((sum,p) => sum + p.queued.length, 0);
  const steered = peers.reduce((sum,p) => sum + p.live.length, 0);
  assert.equal(steered + queueCount, 20);
  console.log({ test: 'two-local-codex-hosts', kind, steered, inTime, maxMs: Math.max(...times),
    originalTurns: true, queueCount, responses: 0 });
  assert.ok(inTime >= 19);
}

const was = process.cwd();
process.chdir(home);
try {
  const a = await connect('a'), b = await connect('b');
  await start(a, b);
  await start(b);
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
