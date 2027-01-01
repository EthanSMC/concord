import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { packCandidate } from './qa250/pack.mjs';
import { hash, receiveCandidate, verifyDirectory } from './qa250/intake.mjs';
import { runReceiver } from './qa250/receiver.mjs';

const posix = { skip: process.platform === 'win32' && 'private POSIX fixture directory' };
const run = '123456789abc',
  commit = 'a'.repeat(40);
const read = (path: string) =>
  path === 'package.json'
    ? '{"version":"2.5.1"}'
    : path === 'scripts/connect.mjs'
      ? "export const clientVersion = '2.5.1';"
      : 'synthetic source ' + path;
const { pins, payload } = packCandidate(commit, read);
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'qa-intake-'));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const events: any[] = [];
  const id = { run, commit, manifestSha256: pins.manifestSha256 };
  const channel = {
    pair: async () => ({ ...id, paired: true }),
    receive: async () => new Response(payload),
    open: async (bytes: Buffer) => ({ run, bytes }),
    ready: async () => ({ ...id, ready: true }),
  };
  const options = {
    root,
    run,
    pins: { ...pins },
    channel,
    pollMs: 5,
    timeoutMs: 4000,
    approve: async (_dir: string) => true,
    report: (e: object) => events.push(e),
  };
  return { root, channel, events, options };
}

test(
  'the actual intake polls only after 204, stages the pinned five files, verifies review and ready once',
  posix,
  async (t) => {
    const { channel, root, events, options } = setup(t);
    let count = 0;
    const server = createServer((req, res) => {
      if (++count === 1) res.writeHead(204).end();
      else res.writeHead(200, { 'Content-Length': payload.length }).end(payload);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    channel.receive = () => fetch('http://127.0.0.1:' + addr.port + '/hidden-name', { redirect: 'error' });
    options.approve = async (dir) => {
      verifyDirectory(dir, pins);
      assert.equal(readFileSync(join(dir, 'connect.mjs'), 'utf8'), read('scripts/connect.mjs'));
      return true;
    };
    const verified = await receiveCandidate(options);
    assert.equal(verified.receipt.run, run);
    assert.equal(verified.receipt.ready, true);
    assert.equal(count, 2);
    assert.deepEqual(
      events.map((e) => e.phase),
      ['pair', 'receive', 'wait', 'receive', 'body', 'open', 'verify', 'ready'],
    );
    assert.doesNotMatch(JSON.stringify(events), /synthetic|hidden-name|http|123456789abc|qa-intake/);
    assert(!JSON.stringify(events).includes(root));
    await assert.rejects(receiveCandidate(options), /pair/);
    assert.equal(count, 2);
  },
);

test('a failed intake cannot reach the launcher or leak transport details', posix, async (t) => {
  for (const fault of [
    'pair',
    'nested',
    'timeout',
    'open',
    'wrong-run',
    'digest',
    'file',
    'deny',
    'modified',
    'ack',
    'lost',
  ]) {
    const { events, options, channel, root } = setup(t);
    let sent = 0;
    const ready = channel.ready;
    channel.ready = async () => {
      sent++;
      if (fault === 'lost') throw new TypeError('secret response', { cause: { code: 'EPIPE' } });
      return { ...(await ready()), run: fault === 'ack' ? 'ffffffffffff' : run };
    };
    if (fault === 'pair') channel.pair = async () => ({ ...(await ready()), paired: false });
    if (fault === 'nested')
      channel.receive = async () => {
        throw new TypeError('private-address', {
          cause: new AggregateError(
            [Object.assign(new Error('credential'), { code: 'ETIMEDOUT' })],
            'never log',
          ),
        });
      };
    if (fault === 'timeout') {
      options.timeoutMs = 100;
      options.pollMs = 1000;
      channel.receive = async () => new Response(null, { status: 204 });
    }
    if (fault === 'open')
      channel.open = async () => {
        throw new Error('secret open failure');
      };
    if (fault === 'wrong-run') channel.open = async (bytes) => ({ run: 'ffffffffffff', bytes });
    if (fault === 'digest') options.pins.payloadSha256 = '0'.repeat(64);
    if (fault === 'file') {
      const bundle = JSON.parse(gunzipSync(payload).toString());
      bundle.files['../breakout'] = 'not permitted';
      const changed = gzipSync(JSON.stringify(bundle));
      options.pins.payloadSha256 = hash(changed);
      channel.receive = async () => new Response(changed);
    }
    if (fault === 'deny') options.approve = async () => false;
    if (fault === 'modified')
      options.approve = async (dir) => {
        writeFileSync(join(dir, 'worker.mjs'), 'changed');
        return true;
      };
    const phase =
      new Map([
        ['pair', 'pair'],
        ['timeout', 'wait'],
        ['nested', 'receive'],
        ['open', 'open'],
        ['wrong-run', 'open'],
        ['lost', 'ready'],
        ['ack', 'ready'],
      ]).get(fault) ?? 'verify';
    await assert.rejects(
      runReceiver({ ...options, cli: process.execPath, exchange: root }),
      new RegExp('stopped at ' + phase),
    );
    assert.equal(events.at(-1).phase, phase);
    assert.equal(sent, phase === 'ready' ? 1 : 0);
    assert(!events.some((e) => e.phase === 'start'));
    if (fault === 'nested') assert.equal(events.at(-1).code, 'ETIMEDOUT');
    assert.doesNotMatch(
      JSON.stringify(events),
      /secret|private-address|credential|never log|breakout|http:|qa-intake/,
    );
    await assert.rejects(receiveCandidate(options), /pair/);
    assert.equal(sent, phase === 'ready' ? 1 : 0);
  }
});

test('the same deadline bounds stalled transport, body and ready without retry', posix, async (t) => {
  for (const phase of ['pair', 'receive', 'body', 'open', 'verify', 'ready']) {
    const { options, channel, events } = setup(t);
    options.timeoutMs = 75;
    let calls = 0;
    const stall = () => {
      calls++;
      return new Promise<never>(() => {});
    };
    if (phase === 'pair') channel.pair = stall;
    if (phase === 'receive') channel.receive = stall;
    if (phase === 'body')
      channel.receive = async () => {
        calls++;
        return new Response(new ReadableStream());
      };
    if (phase === 'open') channel.open = stall;
    if (phase === 'verify') options.approve = stall;
    if (phase === 'ready') channel.ready = stall;
    await assert.rejects(receiveCandidate(options), new RegExp(phase + ' .*timeout'));
    assert.equal(calls, 1);
    assert.equal(events.at(-1).phase, phase);
    assert.equal(events.at(-1).code, 'timeout');
    assert(!events.some((e) => e.phase === 'start'));
  }
});

test(
  'only a reviewed and acknowledged bundle can launch a peer, with isolated environment',
  posix,
  async (t) => {
    const { root, options, events, channel } = setup(t);
    const fixture = packCandidate(commit, (path: string) =>
      path === 'test/qa250/mini.mjs'
        ? [
            "import {writeFileSync,existsSync,realpathSync} from 'node:fs';",
            "import {join} from 'node:path';",
            "if (!existsSync(join(process.argv[2],'approved')) || !existsSync(join(process.argv[2],'ready'))) process.exit(7);",
            'if (realpathSync(process.env.HOME)!==process.cwd() || process.env.CODEX_HOME || process.env.NODE_OPTIONS) process.exit(8);',
            "writeFileSync(join(process.argv[2],'started'),process.argv[3],{flag:'wx'});",
          ].join('\n')
        : read(path),
    );
    options.pins = fixture.pins;
    const id = { run, commit, manifestSha256: fixture.pins.manifestSha256 };
    channel.pair = async () => ({ ...id, paired: true });
    channel.receive = async () => new Response(fixture.payload);
    options.approve = async () => {
      writeFileSync(join(root, 'approved'), 'ok', { flag: 'wx' });
      return true;
    };
    channel.ready = async () => {
      writeFileSync(join(root, 'ready'), 'ok', { flag: 'wx' });
      return { ...id, ready: true };
    };
    const result = await runReceiver({ ...options, exchange: root, cli: process.execPath });
    assert.equal(result.run, run);
    assert.equal(readFileSync(join(root, 'started'), 'utf8'), run);
    assert.deepEqual(
      events.map((e) => e.phase),
      ['pair', 'receive', 'body', 'open', 'verify', 'ready', 'start', 'run'],
    );
    assert(events.every((e) => e.code === 'ok'));
    await assert.rejects(runReceiver({ ...options, exchange: root, cli: process.execPath }), /pair/);
    assert.equal(events.filter((e) => e.phase === 'start').length, 1);
  },
);

test('a missing or stale ready receipt cannot start the host or expose paths', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-ready-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pinsFile = join(root, 'pins.json'),
    ackFile = join(root, 'ack.json');
  writeFileSync(pinsFile, JSON.stringify(pins));
  const ok = { run, commit, manifestSha256: pins.manifestSha256, ready: true };
  for (const ack of [
    null,
    { ...ok, ready: false },
    { ...ok, run: 'ffffffffffff' },
    { ...ok, commit: 'b'.repeat(40) },
    { ...ok, manifestSha256: '0'.repeat(64) },
  ]) {
    if (ack) writeFileSync(ackFile, JSON.stringify(ack));
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./qa250/wire-host.mjs', import.meta.url)), root, run, pinsFile, ackFile],
      { encoding: 'utf8', timeout: 8000 },
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.trim(), 'HOST_NOT_READY');
    assert(readdirSync(root).every((name) => ['ack.json', 'pins.json'].includes(name)));
  }
});
