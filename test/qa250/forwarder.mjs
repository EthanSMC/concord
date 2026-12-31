// The transport may restart, the QA applications must not. The caller owns
// the paired scope, short-lived role token, key and two private directories.
import {
  constants,
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import {
  address,
  bind,
  check,
  database,
  digest,
  maxEnvelope,
  nameAllowed,
  other,
  packetCipher,
  privateDirectory,
  receipt,
} from './packet.mjs';

function readPrivate(path, limit = 42000) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    check(
      st.isFile() &&
        st.nlink === 1 &&
        st.size > 0 &&
        st.size <= limit &&
        (process.platform === 'win32' || (st.uid === process.getuid() && !(st.mode & 0o077))),
    );
    const bytes = readFileSync(fd);
    check(bytes.length === st.size);
    return bytes;
  } finally {
    closeSync(fd);
  }
}
function validatePacket(bytes, run, name) {
  check(bytes.length > 0 && bytes.length <= 42000);
  const obj = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  check(obj.id === run && obj.name === name && Object.hasOwn(obj, 'data'), 'conflict');
}
function publish(path, bytes) {
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600, flush: true });
  try {
    linkSync(tmp, path);
  } finally {
    unlinkSync(tmp);
  }
}
async function limited(response, max) {
  check(response.body);
  const data = [];
  let size = 0;
  for await (const block of response.body) {
    size += block.length;
    check(size <= max);
    data.push(block);
  }
  check(size > 0);
  return Buffer.concat(data, size);
}

export function openForwarder({
  binding,
  ready,
  role,
  base,
  token,
  key,
  exchange,
  journal,
  resume = false,
  timeoutMs = 5000,
  signal,
  authorized = () => true,
  report = (e) => console.log(JSON.stringify(e)),
}) {
  const scope = bind(binding),
    { run } = scope;
  check(
    ready?.ready === true &&
      ready.run === run &&
      ready.commit === binding.commit &&
      ready.manifestSha256 === binding.manifestSha256,
    'not_ready',
  );
  check(
    ['host', 'mini'].includes(role) && typeof token === 'string' && /^[a-zA-Z0-9_-]{32,128}$/.test(token),
  );
  check(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 15000);
  const baseURL = new URL(base);
  check(
    (baseURL.protocol === 'https:' || (baseURL.protocol === 'http:' && baseURL.hostname === '127.0.0.1')) &&
      !baseURL.username &&
      !baseURL.password &&
      !baseURL.search &&
      !baseURL.hash &&
      /^\/(?:[a-zA-Z0-9_-]+\/)*$/.test(baseURL.pathname),
  );
  const url = baseURL.href + scope.session + '/';
  const cipher = packetCipher(key),
    remote = other(role);
  const stop = new AbortController();
  const active = () => {
    check(
      !stop.signal.aborted && !signal?.aborted && Date.now() < scope.expiresAt && authorized() === true,
      'inactive',
    );
  };
  active();
  privateDirectory(exchange);
  exchange = realpathSync(exchange);
  const path = (name) => join(exchange, run + '-' + name + '.json');
  const marker = join(exchange, '.bound-' + run);
  if (!resume) {
    check(!readdirSync(exchange).length, 'not_empty');
    writeFileSync(marker, randomUUID(), { flag: 'wx', mode: 0o600, flush: true });
  }
  const nonce = readPrivate(marker, 64).toString();
  const identity = digest(
    JSON.stringify([scope.session, role, exchange, nonce, url, digest(token), digest(key)]),
  );
  // No plaintext, sealed bodies, keys or credentials in the journal.
  const db = database(
    journal,
    identity,
    resume,
    `
    CREATE TABLE outgoing(name TEXT PRIMARY KEY,plain TEXT NOT NULL,encrypted TEXT NOT NULL,
       bytes INTEGER NOT NULL,done INTEGER NOT NULL CHECK(done IN (0,1))) WITHOUT ROWID;
    CREATE UNIQUE INDEX single_pending ON outgoing(done) WHERE done=0;
    CREATE TABLE incoming(name TEXT PRIMARY KEY,plain TEXT NOT NULL,done INTEGER NOT NULL
       CHECK(done IN (0,1))) WITHOUT ROWID;`,
  );
  const sent = db.prepare('SELECT * FROM outgoing WHERE name=?');
  const pending = db.prepare('SELECT * FROM outgoing WHERE done=0');
  const received = db.prepare('SELECT * FROM incoming WHERE name=?');
  const original = lstatSync(journal);
  const state = () => {
    active();
    const current = lstatSync(journal);
    check(
      current.isFile() &&
        current.nlink === 1 &&
        original.dev === current.dev &&
        original.ino === current.ino &&
        readPrivate(marker, 64).toString() === nonce,
      'state',
    );
  };
  const event = (phase, name, code, start, detail) =>
    report({ phase, name, code, ms: Math.round(performance.now() - start), ...(detail && { detail }) });
  const reason = (e) =>
    e?.name === 'TimeoutError'
      ? 'timeout'
      : ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(
            e?.cause?.code,
          )
        ? e.cause.code
        : 'failed';
  async function request(route, body) {
    state();
    const abort = AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, scope.expiresAt - Date.now())));
    const signals = [abort, stop.signal];
    if (signal) signals.push(signal);
    const res = await fetch(url + route, {
      method: body ? 'POST' : 'GET',
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.any(signals),
      headers: { authorization: 'Bearer ' + token, 'cache-control': 'no-store' },
      body,
    });
    const status = res.status;
    if (status !== 200 && status !== 201) {
      void res.body?.cancel().catch(() => {});
      return { status };
    }
    const bytes = await limited(res, route.startsWith('receipts/') || body ? 1024 : maxEnvelope);
    state();
    return { status, bytes };
  }
  const expected = (row) => ({ ...address(scope, role, row.name), length: row.bytes, sha256: row.encrypted });
  function same(res, row) {
    try {
      return isDeepStrictEqual(JSON.parse(res.bytes.toString('utf8')), expected(row));
    } catch {
      return false;
    }
  }
  // Deliberately GET only, including when there is already a matching res-N.
  // A receipt proves storage of one envelope, not processing by the peer.
  async function lookup(name) {
    state();
    check(nameAllowed(role, name));
    const row = sent.get(name);
    check(row, 'unrecorded');
    const start = performance.now();
    let result = 'unknown',
      detail;
    try {
      const res = await request('receipts/' + name);
      if (res.status === 200) result = same(res, row) ? 'confirmed' : 'conflict';
      if (res.status === 409) result = 'conflict';
      if (res.status !== 200) detail = 'http_' + res.status;
    } catch (error) {
      detail = reason(error);
    }
    state();
    event('lookup', name, result, start, detail);
    return result;
  }
  function confirm(row) {
    state();
    check(digest(readPrivate(path(row.name))) === row.plain, 'conflict');
    const done = db
      .prepare('UPDATE outgoing SET done=1 WHERE name=? AND encrypted=? AND plain=? AND bytes=?')
      .run(row.name, row.encrypted, row.plain, row.bytes);
    check(done.changes === 1, 'state');
  }
  async function reconcile(row) {
    const status = await lookup(row.name);
    check(status === 'confirmed', status);
    confirm(row);
  }
  async function sendFile(name) {
    const plain = readPrivate(path(name)),
      checksum = digest(plain);
    const prior = sent.get(name);
    if (prior) {
      check(prior.plain === checksum, 'conflict');
      if (!prior.done) await reconcile(prior);
      return;
    }
    validatePacket(plain, run, name);
    const sealed = cipher.seal(address(scope, role, name), plain);
    const proof = receipt(scope, role, name, sealed);
    state();
    // One short SQLite transaction reserves the single in-flight slot before
    // any network activity. A competing process cannot issue the same POST.
    db.prepare('INSERT INTO outgoing VALUES (?,?,?,?,0)').run(name, checksum, proof.sha256, proof.length);
    const row = sent.get(name);
    const start = performance.now();
    let res, detail;
    try {
      res = await request('packets/' + name, sealed);
    } catch (error) {
      detail = reason(error);
    }
    state();
    if (res?.status === 201) {
      check(same(res, row), 'conflict');
      confirm(row);
      event('write', name, 'confirmed', start);
      return;
    }
    if (res && res.status !== 408 && res.status < 500) throw Error('QA channel: rejected');
    event('write', name, 'unconfirmed', start, detail ?? 'http_' + res?.status);
    await reconcile(row);
  }
  async function push() {
    state();
    if (received.get('stop')) return;
    const previous = pending.get();
    if (previous) await reconcile(previous);
    const files = readdirSync(exchange)
      .filter((f) => f.startsWith(run + '-') && f.endsWith('.json'))
      .map((f) => f.slice(run.length + 1, -5))
      .filter((n) => nameAllowed(role, n));
    const order = (n) =>
      n === 'start' ? 0 : n === 'stop' ? -1 : n === 'exit' || n === 'peer' ? 999 : Number(n.split('-')[1]);
    for (const name of files.sort((a, b) => order(a) - order(b))) {
      state();
      if (received.get('stop') || (name !== 'stop' && existsSync(path('stop')))) return;
      await sendFile(name);
      if (name === 'stop') break;
    }
  }
  async function pull() {
    const res = await request('packets');
    check(res.status === 200, 'receive');
    const names = JSON.parse(res.bytes.toString('utf8'));
    check(Array.isArray(names) && names.length <= 133 && new Set(names).size === names.length);
    for (const name of names.sort((a, b) => Number(b === 'stop') - Number(a === 'stop'))) {
      state();
      check(nameAllowed(remote, name));
      const prior = received.get(name);
      if (prior?.done) {
        if (name === 'stop') return;
        continue;
      }
      if (prior) {
        // A crash between publication and commit is recoverable only when
        // the original, complete file is still there. Never publish it twice.
        check(digest(readPrivate(path(name))) === prior.plain, 'state');
      } else {
        const packet = await request('packets/' + name);
        check(packet.status === 200, 'receive');
        const bytes = cipher.open(address(scope, remote, name), packet.bytes);
        validatePacket(bytes, run, name);
        state();
        db.prepare('INSERT INTO incoming VALUES (?,?,0)').run(name, digest(bytes));
        publish(path(name), bytes);
      }
      db.prepare('UPDATE incoming SET done=1 WHERE name=?').run(name);
      if (name === 'stop') return;
    }
  }
  let closed = false;
  function single(fn) {
    let running;
    return () =>
      (running ??= (async () => {
        try {
          await fn();
        } catch (e) {
          stop.abort();
          const reason = ['conflict', 'unknown', 'rejected', 'inactive', 'state', 'receive'].find(
            (k) => e?.message === 'QA channel: ' + k,
          );
          throw Error('QA channel stopped: ' + (reason ?? 'invalid'));
        } finally {
          running = undefined;
        }
      })());
  }
  return {
    push: single(push),
    pull: single(pull),
    lookup,
    close() {
      if (!closed) {
        closed = true;
        stop.abort();
        db.close();
      }
    },
  };
}

// Reading responses must remain independent of a pending POST; otherwise
// losing req-10's acknowledgement can also starve res-10.
export function pump(options, intervalMs = 150) {
  const halt = join(options.exchange, '.halt-' + options.binding.run);
  check(!existsSync(halt), 'inactive');
  const io = openForwarder(options);
  let closing = false,
    failure,
    finished;
  function fail(e) {
    if (!failure) {
      failure = e;
      // Local signal only. It is never forwarded as a packet.
      try {
        writeFileSync(halt, 'stopped', { flag: 'wx', mode: 0o600 });
      } catch {}
    }
    closing = true;
  }
  async function loop(action) {
    try {
      while (!closing) {
        await action();
        await wait(intervalMs);
      }
    } catch (e) {
      fail(e);
    }
  }
  const done = (async () => {
    if (options.resume) {
      // Audit any uncertain write before delivering additional traffic.
      try {
        await io.push();
      } catch (e) {
        fail(e);
        return;
      }
    }
    await Promise.all([loop(io.push), loop(io.pull)]);
  })();
  async function finish(flush) {
    closing = true;
    if (!flush) io.close();
    try {
      await done;
      if (failure) throw failure;
      if (flush) await io.push();
    } finally {
      io.close();
    }
  }
  return {
    close(flush = true) {
      return (finished ??= finish(flush));
    },
    get error() {
      return failure;
    },
  };
}
