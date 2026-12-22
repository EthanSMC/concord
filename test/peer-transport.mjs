// qa46.4. Standalone acceptance only. No production identity or room.
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  diffieHellman,
  hkdfSync,
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';
import { connect } from 'node:http2';
import { request as probe } from 'node:https';
import {
  lstatSync,
  readFileSync,
  writeFileSync,
  existsSync,
  unlinkSync,
  rmdirSync,
  mkdtempSync,
  mkdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';

const [operation, role, id, expected, ...extra] = process.argv.slice(2);
assert(
  ['prepare', 'arm', 'run', 'discard'].includes(operation) &&
    ['host', 'mini'].includes(role) &&
    /^[a-f0-9]{12}$/.test(id) &&
    !extra.length,
);
const auto = operation === 'arm';
assert(!auto || role === 'mini');
assert(operation === 'run' || auto ? /^[a-f0-9]{64}$/.test(expected) : !expected);
const digest = (b) => createHash('sha256').update(b).digest('hex');
const uid = process.getuid();
const dir = join('/tmp', 'concord-qa-' + id + '-' + role);
const file = join(dir, 'private.json');
const lock = join(dir, 'started');
function owned(path, directory = false) {
  const st = lstatSync(path);
  assert(
    st.uid === uid &&
      !(st.mode & 0o077) &&
      (directory ? st.isDirectory() : st.isFile() && st.nlink === 1 && st.size < 4096),
  );
}
function cleanup() {
  if (!existsSync(dir)) return;
  owned(dir, true);
  for (const p of [lock, file])
    if (existsSync(p)) {
      owned(p);
      unlinkSync(p);
    }
  rmdirSync(dir);
}
if (operation === 'discard') {
  if (existsSync(dir)) cleanup();
  console.log('DISCARDED', id, role);
  process.exit(0);
}

const bytes = (name) => readFileSync(new URL(name, import.meta.url));
const runner = digest(readFileSync(new URL(import.meta.url)));
const client = bytes('../scripts/connect.mjs');
const busy = digest(Buffer.concat([client, bytes('codex-pair.mjs')]));
const receipts = digest(Buffer.concat([client, bytes('receipt-pair.mjs'), bytes('receipt-relay.mjs')]));
const suite = digest(JSON.stringify(['concord-peer-v2', id, runner, busy, receipts]));
const route = '/concord-qa-' + suite.slice(0, 32);
const peer = role === 'host' ? 'mini' : 'host';
const fingerprint = (name, spki) => digest(JSON.stringify([suite, name, spki.toString('base64')]));
const version = client.toString().match(/export const clientVersion = '(\d+\.\d+\.\d+)';/)[1];

if (operation === 'prepare' || auto) {
  // Fail if a directory already exists. Never replace a live exchange.
  mkdirSync(dir, { mode: 0o700 });
  const temp = generateKeyPairSync('x25519');
  const spki = temp.publicKey.export({ type: 'spki', format: 'der' });
  const secret = temp.privateKey.export({ type: 'pkcs8', format: 'der' });
  const bearer = randomBytes(32).toString('hex');
  const until = Date.now() + (auto ? 25 : 60) * 60000;
  writeFileSync(file, JSON.stringify({ suite, bearer, secret: secret.toString('base64'), until }), {
    flag: 'wx',
    mode: 0o600,
  });
  secret.fill(0);
  console.log(
    JSON.stringify({
      id,
      role,
      version,
      until,
      suite,
      identity: fingerprint(role, spki),
      credentialDigest: digest(bearer),
    }),
  );
  if (!auto) process.exit(0);
}

owned(dir, true);
owned(file);
const cfg = JSON.parse(readFileSync(file, 'utf8'));
assert(
  cfg.suite === suite &&
    /^[0-9a-f]{64}$/.test(cfg.bearer) &&
    Number.isSafeInteger(cfg.until) &&
    cfg.until > Date.now() &&
    cfg.until - Date.now() <= 60 * 60000,
);
writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
const deadline = Math.min(cfg.until, Date.now() + 25 * 60000);
const check = () => {
  if (failed || Date.now() >= deadline || !existsSync(file) || !existsSync(lock)) throw Error('Stopped');
};
const origin = 'https://concord.siduslab.tech';
let link,
  failed,
  phase = 'connect',
  readKey,
  writeKey,
  totalIn = 0,
  totalOut = 0;
function stop() {
  failed = true;
  readKey?.fill(0);
  writeKey?.fill(0);
  link?.destroy();
}
const expire = setTimeout(stop, Math.max(1, deadline - Date.now()));
expire.unref();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

function request(index, body) {
  check();
  if (failed || !link || link.closed || link.destroyed) throw Error('Closed');
  return new Promise((resolve, reject) => {
    const stream = link.request({
      ':method': body ? 'POST' : 'GET',
      ':path': route,
      authorization: 'Bearer ' + cfg.bearer,
      'x-transfer-index': String(index),
      'cache-control': 'no-store',
      ...(body && { 'content-type': 'application/octet-stream', 'content-length': String(body.length) }),
    });
    const chunks = [];
    let status,
      count = 0;
    const timer = setTimeout(() => stream.destroy(Error('Deadline')), 22000);
    stream.on('response', (headers) => {
      status = headers[':status'];
    });
    stream.once('error', reject);
    stream.on('data', (piece) => {
      count += piece.length;
      if (count > 33000) stream.destroy(Error('Too large'));
      else chunks.push(piece);
    });
    stream.once('end', () => resolve({ status, body: Buffer.concat(chunks) }));
    stream.once('close', () => {
      clearTimeout(timer);
      reject(Error('Interrupted'));
    });
    stream.end(body);
  });
}

// A single authorized receiver can already be waiting before its operator
// reports readiness. No credentials, application records or instructions are
// part of this check. Only an empty read may repeat before the first write.
async function awaitChannel() {
  phase = 'readiness';
  const own = createPrivateKey({ key: Buffer.from(cfg.secret, 'base64'), format: 'der', type: 'pkcs8' });
  const me = fingerprint(role, createPublicKey(own).export({ type: 'spki', format: 'der' }));
  const target = digest(JSON.stringify(['ready', suite, expected, me]));
  const until = Math.min(deadline, Date.now() + 12 * 60000);
  while (Date.now() < until) {
    check();
    const answer = await new Promise((resolve) => {
      const req = probe(
        new URL(route, origin),
        {
          method: 'HEAD',
          agent: false,
          rejectUnauthorized: true,
          headers: { 'x-concord-test': target, 'cache-control': 'no-store' },
          signal: AbortSignal.timeout(9000),
        },
        (res) => {
          res.resume();
          resolve({ code: res.statusCode, ready: res.headers['x-concord-ready'] });
        },
      );
      req.on('error', () => resolve({ code: 0 }));
      req.end();
    });
    check();
    if (answer.code === 204) {
      assert.equal(answer.ready, target);
      assert(Date.now() < until);
      return;
    }
    if (![0, 404, 502, 503, 504].includes(answer.code)) throw Error('Unexpected readiness status');
    await sleep(4000);
  }
  throw Error('Readiness expired');
}

async function open() {
  // The relay sees SPKI public values and sealed synthetic packets only.
  // The expected *peer* fingerprint came from a verified task, never this link.
  link = connect(origin, { rejectUnauthorized: true, settings: { enablePush: false } });
  link.on('error', () => {
    failed = true;
  });
  const timeout = setTimeout(() => link.destroy(Error('Deadline')), 20000);
  try {
    await once(link, 'connect');
  } finally {
    clearTimeout(timeout);
  }
  assert(link.alpnProtocol === 'h2' && link.socket.authorized);
  const own = createPrivateKey({ key: Buffer.from(cfg.secret, 'base64'), format: 'der', type: 'pkcs8' });
  cfg.secret = '';
  assert(own.asymmetricKeyType === 'x25519');
  const spki = createPublicKey(own).export({ type: 'spki', format: 'der' });
  assert((await request(0, spki)).status === 201);
  phase = 'pairing';
  const begin = Date.now();
  let value;
  do {
    check();
    const result = await request(0);
    if (result.status === 200) value = result.body;
    else {
      assert.equal(result.status, 204);
      assert(Date.now() - begin < 10 * 60000);
      await sleep(1000);
    }
  } while (!value);
  assert(value.length === 44 && fingerprint(peer, value) === expected);
  const other = createPublicKey({ key: value, format: 'der', type: 'spki' });
  assert(other.asymmetricKeyType === 'x25519' && !value.equals(spki));
  const shared = diffieHellman({ privateKey: own, publicKey: other });
  try {
    const derive = (name) =>
      Buffer.from(
        hkdfSync('sha256', shared, Buffer.from(suite, 'hex'), Buffer.from('concord-pair/2/' + name), 32),
      );
    writeKey = derive(role);
    readKey = derive(peer);
  } finally {
    shared.fill(0);
  }
}
const aad = (sender, index) => Buffer.from(JSON.stringify(['fixture', suite, sender, index]));
function safe(body) {
  assert(body.length >= 2 && body.length < 32000);
  if (
    /(?:cadm|cjoin|chuman|cc|clogin|cnet|cbrowser)_[\w-]{12,}|PRIVATE KEY|accessKey|joinToken|adminToken|privateKey|Bearer |\/Users\/|\/home\//i.test(
      body.toString(),
    )
  )
    throw Error('Unexpected data');
}
let writing = false,
  reading = false,
  pendingRead;
// Keep at most one read open, just as an active listener does. No input
// can be sent, decoded or dispatched by this read. A lost response can
// already mean consumption, so only an explicit empty 204 permits another GET.
function listen() {
  if (pendingRead || reading || failed) return;
  const n = totalIn + 1;
  const next = async () => {
    try {
      while (true) {
        const reply = await request(n);
        if (reply.status !== 204) return reply;
      }
    } catch (error) {
      if (!failed) stop();
      return { error };
    }
  };
  pendingRead = { n, reply: next() };
}
async function send(value) {
  assert(!writing);
  writing = true;
  const body = Buffer.from(JSON.stringify(value));
  safe(body);
  const n = ++totalOut,
    nonce = randomBytes(12);
  const enc = createCipheriv('aes-256-gcm', writeKey, nonce);
  enc.setAAD(aad(role, n));
  const packet = Buffer.concat([nonce, enc.update(body), enc.final(), enc.getAuthTag()]);
  const r = await request(n, packet);
  assert(r.status === 201 && r.body.length === 0);
  writing = false;
}
async function receive() {
  check();
  assert(!reading);
  listen();
  reading = true;
  const { n, reply } = pendingRead;
  assert.equal(n, totalIn + 1);
  const result = await reply;
  if (result.error) throw result.error;
  pendingRead = undefined;
  const packet = result.body;
  assert(result.status === 200 && packet.length >= 30 && packet.length < 33000);
  const dec = createDecipheriv('aes-256-gcm', readKey, packet.subarray(0, 12));
  dec.setAAD(aad(peer, n));
  dec.setAuthTag(packet.subarray(-16));
  const body = Buffer.concat([dec.update(packet.subarray(12, -16)), dec.final()]);
  safe(body);
  check();
  const message = JSON.parse(body);
  totalIn = n;
  reading = false;
  if (phase !== 'finish') listen();
  return message;
}
async function exchange(data) {
  const [, result] = await Promise.all([send(data), receive()]);
  return result;
}
async function resolveReceipts() {
  const tmp = mkdtempSync(join(tmpdir(), 'receipt-pair-'));
  const args = role === 'host' ? ['--import', 'tsx'] : [];
  const test = 'test/receipt-pair.mjs';
  const proc = spawn(process.execPath, [...args, test, role, tmp, id], {
    cwd: process.cwd(),
    env: { PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp, LANG: 'en_US.UTF-8', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const result = once(proc, 'exit');
  let output = '';
  proc.stdout.on('data', (b) => {
    output += b.toString();
  });
  proc.stderr.resume();
  const trace = createHash('sha256');
  let finished = 0;
  try {
    for (let n = 1; n <= 49; n++) {
      check();
      const name =
        { 1: 'ready', 14: 'joined', 15: 'offer', 48: 'complete', 49: 'verified' }[n] ||
        (n % 2 ? 'response' : 'request');
      const target = join(tmp, id + '-' + n + '-' + name + '.json');
      const writer = (role === 'host') === !!(n % 2);
      let body;
      if (writer) {
        while (!existsSync(target)) {
          check();
          assert(proc.exitCode === null);
          await sleep(20);
        }
        const st = lstatSync(target);
        assert(st.isFile() && st.size > 0 && st.size < 32000);
        body = readFileSync(target);
        safe(body);
        await send({ type: 'fixture', n, body: body.toString() });
      } else {
        const p = await receive();
        if (p.type !== 'fixture' || p.n !== n) throw Error('wrong fixture order');
        body = Buffer.from(p.body);
        safe(body);
      }
      const data = JSON.parse(body);
      assert(
        body.length < 32000 && data.id === id && data.n === n && data.name === name && data.source === receipts,
      );
      trace.update(body);
      if (!writer) {
        const staging = target + '.part';
        writeFileSync(staging, body, { mode: 0o600, flag: 'wx' });
        assert(!existsSync(target));
        renameSync(staging, target);
      }
      finished = n;
      if (n === 1 || n % 12 === 0) console.log('verified fixture', n);
    }
    const [code] = await result;
    const full = trace.digest('hex');
    assert(code === 0 && output.includes('LOCAL_COMPLETE ' + version + ' ' + role + ' 49 ' + full));
    const match = await exchange({ done: 49, digest: full });
    assert(match.done === 49 && match.digest === full);
    console.log('receipt-pair', role, 49, full);
    return full;
  } catch (err) {
    console.error('Last receipt packet', finished);
    throw err;
  } finally {
    if (proc.exitCode === null) proc.kill('SIGTERM');
    rmSync(tmp, { recursive: true, force: true });
  }
}

try {
  if (auto) await awaitChannel();
  phase = 'connect';
  await open();
  phase = 'handshake';
  const mine = randomBytes(16).toString('hex');
  const proof = await exchange({ id, role, suite, nonce: mine });
  assert(proof.id === id && proof.role === peer && proof.suite === suite && /^[a-f0-9]{32}$/.test(proof.nonce));
  const seen = await exchange({ confirmed: proof.nonce });
  assert(seen.confirmed === mine);
  listen();
  console.log('PAIRED', role, id, version);
  phase = 'receipts';
  const summary = await resolveReceipts();
  phase = 'active turns';
  const { runPair } = await import('./codex-pair.mjs');
  const results = await runPair({ role, id, source: busy, send, receive });
  assert(
    results.ok &&
      results.cleaned &&
      results.peerCleaned &&
      results.executed === 0 &&
      results.queued === 0 &&
      results.duplicates === 0 &&
      results.crossed === 0 &&
      results.task.inTime >= 19 &&
      results.mention.inTime >= 19,
  );
  phase = 'finish';
  const receipt = await exchange({ accepted: results.digest, summary });
  assert(receipt.accepted === results.digest && receipt.summary === summary);
  console.log(
    JSON.stringify({
      role,
      id,
      suite,
      version,
      passed: true,
      receipts: summary,
      events: results.digest,
      task: results.task,
      mention: results.mention,
      queued: results.queued,
      executed: results.executed,
      duplicates: results.duplicates,
      crossed: results.crossed,
      cleaned: true,
      peerCleaned: results.peerCleaned,
      directHttps: results.directHttps,
    }),
  );
} catch (error) {
  // The remote input never supplies text for an error message or report.
  const note = String(error?.message || '');
  const detail = /^Pair stopped during [a-zA-Z ,()]{1,110}$|^Timing gate failed$/.test(note)
    ? note
    : 'no verified outcome';
  console.error('QA_STOPPED', role, phase, totalOut, totalIn, detail);
  process.exitCode = 1;
} finally {
  stop();
  clearTimeout(expire);
  cleanup();
}
