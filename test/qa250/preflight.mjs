// Real Codex, temporary identities, loopback-only transfer with a synthetic
// pairing receipt. This is never evidence of a second physical computer.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildKit } from './pack.mjs';
import { hash, verifyDirectory } from './intake.mjs';
import { loopback } from './loopback.mjs';
import { pump } from './forwarder.mjs';

const cli = process.env.CODEX_APP_RUNTIME_CLI_PATH;
assert(process.platform === 'darwin' && isAbsolute(cli), 'Requires a trusted local Codex CLI on macOS');
const root = mkdtempSync('/tmp/concord-qa-');
const dir = join(root, 'host'),
  remoteDir = join(root, 'mini'),
  ack = join(root, 'ready.json');
const kit = join(root, 'kit'),
  run = randomBytes(6).toString('hex');
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
let requests = 0,
  server,
  mailbox,
  sender,
  host,
  done;
try {
  const pins = buildKit(commit, kit);
  const { runReceiver } = await import(pathToFileURL(join(kit, 'test/qa250/receiver.mjs')).href);
  const bundle = readFileSync(join(kit, 'bundle.json.gz'));
  assert.equal(hash(bundle), pins.payloadSha256);
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(remoteDir, { mode: 0o700 });
  server = createServer((req, res) => {
    requests++;
    res
      .writeHead(requests === 1 ? 204 : 200, { 'Content-Type': 'application/octet-stream' })
      .end(requests === 1 ? undefined : bundle);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const id = { run, commit, manifestSha256: pins.manifestSha256 };
  const receipt = { ...id, ready: true };
  mailbox = await loopback(root, receipt, process.argv.includes('--drop-ack'));
  const channel = {
    pair: async () => ({ ...id, paired: true }),
    receive: (_id, signal) => fetch('http://127.0.0.1:' + address.port, { redirect: 'error', signal }),
    open: (bytes) => ({ run, bytes }),
    ready: async () => {
      assert(!host);
      writeFileSync(ack, JSON.stringify(receipt), { mode: 0o600, flag: 'wx' });
      sender = pump({ ...mailbox.config('host'), exchange: dir });
      host = spawn(
        process.execPath,
        [
          fileURLToPath(new URL('./wire-host.mjs', import.meta.url)),
          dir,
          run,
          join(kit, 'pins.json'),
          ack,
          'preflight',
        ],
        {
          stdio: ['ignore', 'inherit', 'inherit'],
          env: {
            HOME: root,
            PATH: process.env.PATH,
            LANG: 'en_US.UTF-8',
            USER: 'fixture',
            QA_SECONDS: '125',
            CODEX_APP_RUNTIME_CLI_PATH: cli,
          },
        },
      );
      done = new Promise((resolve) => host.once('exit', resolve));
      return receipt;
    },
  };
  const result = await runReceiver({
    root,
    exchange: remoteDir,
    transfer: mailbox.config('mini'),
    run,
    cli,
    pins,
    channel,
    seconds: 125,
    pollMs: 30,
    approve: async (stage) => {
      verifyDirectory(stage, pins);
      return !host && hash(readFileSync(join(stage, 'connect.mjs'))) === pins.clientSha256;
    },
  });
  assert.equal(await done, 0);
  await sender.close();
  mailbox.check();
  assert.equal(requests, 2);
  assert.equal(result.run, run);
  console.log('Local preflight complete. No second machine used.');
} finally {
  if (host?.pid && host.exitCode === null && host.signalCode === null) {
    host.kill();
    await done;
  }
  await sender?.close(false).catch(() => {});
  mailbox?.close();
  server?.closeAllConnections();
  server?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
