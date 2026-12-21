// Optional native integration check on macOS or Linux. Requires a recent Codex CLI.
// Run with node --import tsx test/codex-live-steer.mjs. No real accounts,
// credentials, existing conversations or external inference provider.
// A loopback-only response fixture holds a disposable read-only turn open.
// The App Server, listener, room server and delivery path are real.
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
const home = fs.mkdtempSync('/tmp/concord-live-');
fs.chmodSync(home, 0o700);
const control = path.join(home, '.codex'),
  sockDir = path.join(control, 'app-server-control'),
  sock = path.join(sockDir, 'app-server-control.sock');
fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
const file = path.join(home, 'connect-test.mjs');
fs.writeFileSync(file, source + '\nexport {localTurnConnection, latestTurn};\n', { mode: 0o600 });
const cli = process.env.CODEX_APP_RUNTIME_CLI_PATH || path.join(os.homedir(), '.local/bin/codex');
const { localTurnConnection, latestTurn, run } = await import(pathToFileURL(file).href);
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
fs.writeFileSync(
  path.join(control, 'config.toml'),
  'model = "gpt-5.4"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "Offline fixture"\nbase_url = "' +
    base +
    '"\nwire_api = "responses"\nrequires_openai_auth = false\n[analytics]\nenabled = false\n'
);
const env = {
  HOME: home,
  CODEX_HOME: control,
  PATH: process.env.PATH,
  USER: process.env.USER,
  LANG: 'en_US.UTF-8',
  CODEX_APP_RUNTIME_CLI_PATH: cli,
};
const child = spawn(cli, ['app-server', '--listen', 'unix://' + sock], {
  cwd: home,
  env,
  stdio: ['ignore', 'ignore', 'pipe'],
});
let stage = 'start';
child.stderr.resume();
const store = new ChannelStore(':memory:', undefined, true);
const server = createChannelServer({ store, port: 0 });
const { url } = await server.start();
let rpc, member;
const until = async (fn, n = 160) => {
  for (let i = 0; i < n; i++) {
    if (await fn()) return;
    await pause(75);
  }
  throw Error('Timeout');
};
const was = process.cwd();
process.chdir(home);
try {
  await until(() => fs.existsSync(sock), 65);
  stage = 'connect';
  rpc = await localTurnConnection(control);
  if (!rpc) throw Error('No trusted socket');
  stage = 'start-thread';
  const { thread } = await rpc.call('thread/start', {
    modelProvider: 'fixture',
    model: 'gpt-5.4',
    cwd: home,
    ephemeral: false,
    approvalPolicy: 'never',
    sandbox: 'read-only',
  });
  if (!thread?.id) throw Error('unconfirmed thread');
  env.CODEX_THREAD_ID = thread.id;
  stage = 'listener';
  const room = store.createRoom('Test transport');
  const join = await run(['join', 'codex', room.id, '--identity', 'later'], { ...env, CONCORD_JOIN_KEY: room.joinToken }, home, url);
  member = store.getMemberById(join.session);
  await until(() => store.isListening(member.id));
  const sender = store.createMember(room.id, { owner: 'peer', agentTool: 'codex' });
  stage = 'start-turn';
  const { turn } = await rpc.call('turn/start', {
    threadId: thread.id,
    input: [{ type: 'text', text: 'Return the example value only.', text_elements: [] }],
  });
  stage = 'verify-turn';
  await until(async () => turn.id === (await latestTurn(rpc, thread.id)), 40);
  const started = Date.now();
  stage = 'send';
  const msg = store.postMessage(room.id, {
    fromMemberId: sender.id,
    fromHandle: sender.handle,
    fromTool: sender.agentTool,
    toHandle: member.handle,
    body: 'This is a local delivery test.',
  });
  await until(() => store.deliveryReceipt(sender, msg.id)?.recipients?.length);
  const status = store.deliveryReceipt(sender, msg.id).recipients[0],
    queue = await rpc.call('thread/queue/list', { threadId: thread.id, limit: 2 });
  console.log({
    test: 'local-real-codex',
    elapsed: Date.now() - started,
    method: status.method,
    stillOriginalTurn: turn.id === (await latestTurn(rpc, thread.id)),
    replied: status.replied,
    queueCount: queue.data?.length,
  });
  if (status.method !== 'steered' || queue.data?.length !== 0) process.exitCode = 1;
  await rpc.call('turn/interrupt', { threadId: thread.id, turnId: turn.id }).catch(() => null);
} catch (e) {
  console.log({ stage, reason: e.message.slice(0, 100), alive: child.exitCode === null });
  process.exitCode = 1;
} finally {
  if (member) {
    try {
      await run(['pause', member.id], env, home, url);
      await until(() => !store.isListening(member.id), 55);
    } catch {}
  }
  rpc?.close();
  child.kill();
  transport.closeAllConnections();
  transport.close();
  await server.stop();
  store.close();
  process.chdir(was);
  await pause(180);
  fs.rmSync(home, { recursive: true, force: true });
}
