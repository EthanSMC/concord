// Entry point for the operator's private, run-bound channel. This file and
// intake.mjs must be reviewed and pinned BEFORE any transfer takes place.
import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { privateDir, receiveCandidate, verifyDirectory } from './intake.mjs';
import { pump } from './forwarder.mjs';

export async function runReceiver({ exchange, cli, transfer, seconds = 1200, ...options }) {
  if (
    typeof cli !== 'string' ||
    !isAbsolute(cli) ||
    !Number.isSafeInteger(seconds) ||
    seconds < 1 ||
    seconds > 2700
  )
    throw Error('Invalid local test configuration');
  const expected = Object.freeze({ ...options.pins });
  const { dir, receipt } = await receiveCandidate({
    ...options,
    pins: expected,
    async approve(dir, id, signal) {
      exchange = resolve(exchange);
      privateDir(exchange);
      accessSync(cli, constants.X_OK);
      if (!statSync(cli).isFile()) return false;
      return options.approve(dir, id, signal);
    },
  });
  const report = options.report ?? ((event) => console.log(JSON.stringify(event)));
  const started = performance.now();
  let child, bridge;
  try {
    verifyDirectory(dir, expected);
    privateDir(exchange);
    // A supplied paired relay owns this directory. Never run an independent
    // legacy uploader alongside it. Only the transport can be resumed.
    if (transfer) {
      bridge = pump({ ...transfer, role: 'mini', exchange, ready: receipt, resume: false, report });
    }
    child = spawn(process.execPath, [join(dir, 'mini.mjs'), exchange, receipt.run], {
      cwd: dir,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        HOME: dir,
        PATH: process.env.PATH,
        LANG: 'en_US.UTF-8',
        USER: 'fixture',
        QA_CLIENT_SHA256: expected.clientSha256,
        QA_SECONDS: String(seconds),
        CODEX_APP_RUNTIME_CLI_PATH: cli,
      },
    });
    const exit = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    report({ phase: 'start', code: 'ok', ms: Math.round(performance.now() - started) });
    const code = await exit;
    if (bridge) await bridge.close(code === 0);
    if (code !== 0) throw Error();
    report({ phase: 'run', code: 'ok', ms: Math.round(performance.now() - started) });
    return receipt;
  } catch {
    await bridge?.close(false).catch(() => {});
    report({
      phase: child?.pid ? 'run' : 'start',
      code: 'failed',
      ms: Math.round(performance.now() - started),
    });
    throw Error('Receiver stopped after ready. Check the original run without replaying.');
  }
}
