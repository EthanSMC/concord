import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { createMailbox } from './qa250/mailbox.mjs';
import { bind, packetCipher, address } from './qa250/packet.mjs';
import { openForwarder } from './qa250/forwarder.mjs';
import { coalesceDelivery } from './qa250/wire.mjs';

type Role = 'host' | 'mini';
const hex = (size = 32) => randomBytes(size).toString('hex');
const run = hex(6);
const packet = (name: string, data: object = { seq: 6 }) => JSON.stringify({ id: run, name, data });
type Intercept = (req: IncomingMessage, res: ServerResponse, send: () => Promise<void>) => unknown;
async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'qa-ack-'));
  chmodSync(root, 0o700);
  for (const dir of ['mini', 'host']) mkdirSync(join(root, dir), { mode: 0o700 });
  const tokens = { host: hex(), mini: hex() };
  const binding = {
    host: hex(),
    mini: hex(),
    run,
    commit: hex(20),
    manifestSha256: hex(),
    expiresAt: Date.now() + 120000,
  };
  const ready = { ready: true, run, commit: binding.commit, manifestSha256: binding.manifestSha256 };
  const key = randomBytes(32),
    events: any[] = [],
    calls: string[] = [];
  const endpoint = { binding, tokens, file: join(root, 'relay.db') };
  let mailbox = createMailbox(endpoint);
  let route: Intercept = (_q, _r, send) => send();
  const server = createServer((req, res) => {
    calls.push(req.method + ' ' + req.url!.split('/').slice(2).join('/'));
    route(req, res, () => mailbox.handle(req, res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port + '/';
  const handles: ReturnType<typeof openForwarder>[] = [];
  const options = (role: Role) => ({
    role,
    binding,
    ready,
    key,
    token: tokens[role],
    base,
    timeoutMs: 2000,
    exchange: join(root, role),
    journal: join(root, role + '.db'),
    report: (e: object) => events.push(e),
  });
  const connect = (role: Role, extra: object = {}) => {
    const io = openForwarder({ ...options(role), ...extra });
    handles.push(io);
    return io;
  };
  const file = (role: Role, name: string) => join(root, role, run + '-' + name + '.json');
  const add = (role: Role, name: string, data?: object) =>
    writeFileSync(file(role, name), packet(name, data), { mode: 0o600, flag: 'wx' });
  const request = (role: Role, path: string, body?: Buffer) =>
    fetch(base + bind(binding).session + '/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + tokens[role] },
      redirect: 'error',
      body,
    });
  const count = (pattern: string) => calls.filter((c) => c === pattern).length;
  t.after(async () => {
    for (const io of handles) io.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    mailbox.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  return {
    connect,
    add,
    options,
    events,
    calls,
    request,
    count,
    endpoint,
    key,
    tokens,
    root,
    file,
    restart: () => {
      mailbox.close();
      mailbox = createMailbox({ ...endpoint, resume: true });
    },
    intercept: (f: Intercept) => {
      route = f;
    },
  };
}

// Store and dispatch the packet, then drop only its transport acknowledgement.
// Even if a business response arrived first, the original sender must query.
test('req-10 is committed, res-10 arrives, missing POST acknowledgement is reconciled before req-11', async (t) => {
  const f = await fixture(t);
  const mini = f.connect('mini'),
    host = f.connect('host');
  let drop!: () => void, committed!: () => void;
  const ackLost = new Promise<void>((ok) => {
    drop = ok;
  });
  const stored = new Promise<void>((ok) => {
    committed = ok;
  });
  let executed = 0;
  f.intercept(async (req, res, send) => {
    if (req.method === 'POST' && req.url!.endsWith('/packets/req-10')) {
      res.end = (() => {
        committed();
        return res;
      }) as typeof res.end;
      await send();
      await ackLost;
      res.destroy();
    } else await send();
  });
  f.add('mini', 'req-10');
  const sending = mini.push();
  await stored;
  await host.pull();
  assert.equal(readFileSync(f.file('host', 'req-10'), 'utf8'), packet('req-10'));
  executed++;
  f.add('host', 'res-10', { status: 200 });
  await host.push();
  await mini.pull();
  assert.equal(JSON.parse(readFileSync(f.file('mini', 'res-10'), 'utf8')).data.status, 200);
  f.add('mini', 'req-11', { action: 'delivery' });
  assert.equal(f.count('POST packets/req-11'), 0);
  drop();
  await sending;
  assert.equal(f.count('GET receipts/req-10'), 1);
  await mini.push();
  await host.pull();
  assert.equal(f.count('POST packets/req-11'), 1);
  assert(f.calls.indexOf('GET receipts/req-10') < f.calls.indexOf('POST packets/req-11'));
  // Consume the original file, restart both sides and poll the relay again.
  unlinkSync(f.file('host', 'req-10'));
  host.close();
  mini.close();
  f.restart();
  const nextMini = f.connect('mini', { resume: true }),
    nextHost = f.connect('host', { resume: true });
  assert.equal(await nextMini.lookup('req-10'), 'confirmed');
  await nextMini.push();
  await nextHost.pull();
  if (existsSync(f.file('host', 'req-10'))) executed++;
  assert.equal(executed, 1);
  assert.equal(f.count('GET packets/req-10'), 1);
  assert.equal(f.count('POST packets/req-10'), 1);
  assert.equal(f.count('POST packets/req-11'), 1);
  assert.deepEqual(
    f.events.filter((e) => e.name === 'req-10').map((e) => e.code),
    ['unconfirmed', 'confirmed', 'confirmed'],
  );
  assert(!readFileSync(f.endpoint.file).includes(Buffer.from(packet('req-10'))));
  for (const needle of [run, f.root, 'http', f.tokens.mini, f.tokens.host, 'delivery', 'seq'])
    assert(!JSON.stringify(f.events).includes(needle));
});

test('missing, mismatched, denied, slow and unverifiable receipts cannot advance the sender', async (t) => {
  for (const fault of [
    'absent',
    'wrong-run',
    'wrong-role',
    'wrong-session',
    'wrong-name',
    'wrong-size',
    'wrong-digest',
    'no-receipt',
    'redirect',
    'timeout',
    'damaged',
    'revoked',
  ]) {
    const f = await fixture(t);
    let authorized = true;
    const mini = f.connect('mini', {
      timeoutMs: fault === 'timeout' ? 250 : 1500,
      authorized: () => authorized,
    });
    f.add('mini', 'req-10');
    f.add('mini', 'req-11');
    f.add('mini', 'res-10', { status: 200 });
    f.intercept(async (req, res, send) => {
      if (req.method === 'POST' && req.url!.endsWith('/packets/req-10')) {
        if (fault === 'absent') {
          res.destroy();
          return;
        }
        res.end = (() => {
          res.destroy();
          return res;
        }) as typeof res.end;
        return send();
      }
      if (req.url!.endsWith('/receipts/req-10')) {
        if (fault === 'no-receipt') return res.writeHead(403).end();
        if (fault === 'redirect') return res.writeHead(302, { Location: '/bad' }).end();
        if (fault === 'timeout') return;
        if (fault === 'revoked') authorized = false;
        if (fault === 'damaged') return res.writeHead(200).end('bad json');
        if (fault.startsWith('wrong')) {
          const end = res.end.bind(res);
          res.end = ((body: string) => {
            const obj = JSON.parse(body);
            Object.assign(
              obj,
              {
                'wrong-run': { run: '000000000000' },
                'wrong-role': { to: 'mini' },
                'wrong-name': { name: 'req-11' },
                'wrong-size': { length: obj.length + 1 },
                'wrong-digest': { sha256: hex() },
                'wrong-session': { session: hex() },
              }[fault],
            );
            return end(JSON.stringify(obj));
          }) as typeof res.end;
        }
      }
      return send();
    });
    await assert.rejects(mini.push(), /stopped/);
    await assert.rejects(mini.push(), /inactive/);
    assert.equal(f.count('POST packets/req-10'), 1, fault);
    assert.equal(f.count('GET receipts/req-10'), 1, fault);
    assert.equal(f.count('POST packets/req-11'), 0, fault);
    assert.equal(f.calls.length, 2, fault);
    assert(!f.events.some((e) => e.code === 'confirmed'));
  }
});

test('crash after commit and before local confirmation resumes from GET only, including reverse direction', async (t) => {
  const f = await fixture(t);
  const host = f.connect('host', { timeoutMs: 220 });
  f.add('host', 'res-10');
  f.add('host', 'res-11');
  f.intercept(async (req, res, send) => {
    if (req.method === 'POST') res.end = (() => res) as typeof res.end;
    if (req.url!.includes('/receipts/')) return res.destroy();
    await send();
  });
  await assert.rejects(host.push(), /unknown/);
  host.close();
  assert.equal(f.count('POST packets/res-11'), 0);
  f.intercept((_req, _res, send) => send());
  const resumed = f.connect('host', { resume: true });
  await Promise.all([resumed.push(), resumed.push(), resumed.push()]);
  assert.equal(f.count('POST packets/res-10'), 1);
  assert.equal(f.count('POST packets/res-11'), 1);
  assert.equal(f.count('GET receipts/res-10'), 2);
  assert.equal(f.events.filter((e) => e.phase === 'lookup' && e.code === 'confirmed').length, 1);
});

test('two senders and two consumers cannot replace a committed packet or enqueue it twice', async (t) => {
  const f = await fixture(t);
  const a = f.connect('mini'),
    b = f.connect('mini', { resume: true });
  const host = f.connect('host'),
    another = f.connect('host', { resume: true });
  f.add('mini', 'req-10');
  const settled = await Promise.allSettled([a.push(), b.push(), a.push()]);
  assert(settled.some((x) => x.status === 'fulfilled'));
  assert.equal(f.count('POST packets/req-10'), 1);
  const original = await f.request('mini', 'receipts/req-10');
  const proof = await original.json();
  assert.equal(original.status, 200);
  assert.equal((await f.request('host', 'receipts/req-10')).status, 403);
  assert.equal((await f.request('mini', 'packets/req-10')).status, 403);
  assert.equal((await f.request('mini', 'packets/req-10', randomBytes(65))).status, 409);
  assert.deepEqual(await (await f.request('mini', 'receipts/req-10')).json(), proof);
  const results = await Promise.allSettled([host.pull(), another.pull()]);
  assert(results.some((x) => x.status === 'fulfilled'));
  const path = f.file('host', 'req-10');
  const originalStat = statSync(path);
  host.close();
  another.close();
  const c = f.connect('host', { resume: true });
  await c.pull();
  assert.equal(statSync(path).ino, originalStat.ino);
  assert.equal(readFileSync(path, 'utf8'), packet('req-10'));
  const db = new DatabaseSync(f.options('host').journal, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM incoming WHERE done=1').get()?.n, 1);
  } finally {
    db.close();
  }
});

test('process exit immediately after a committed POST leaves only a read-only reconciliation on restart', async (t) => {
  const f = await fixture(t);
  const options = f.options('mini');
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      [
        "import {writeFileSync} from 'node:fs';",
        "let input='';for await(const chunk of process.stdin)input+=chunk;",
        'const {source,options,file,packet}=JSON.parse(input);',
        'const {openForwarder}=await import(source);',
        'const io=openForwarder({...options,key:Buffer.from(options.key.data)});',
        "writeFileSync(file,packet,{mode:0o600,flag:'wx'});await io.push();io.close();",
      ].join('\n'),
    ],
    { stdio: ['pipe', 'ignore', 'ignore'], env: { PATH: process.env.PATH }, timeout: 12000 },
  );
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve([code, signal])));
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  let committed = false;
  f.intercept(async (req, res, send) => {
    if (!committed && req.method === 'POST') {
      // Crash only the disposable sender. There is no catch/finally to flush
      // its journal or to record the success after the POST.
      res.end = (() => {
        committed = true;
        child.kill('SIGKILL');
        return res;
      }) as typeof res.end;
    }
    await send();
  });
  child.stdin.end(
    JSON.stringify({
      source: new URL('./qa250/forwarder.mjs', import.meta.url).href,
      options,
      file: f.file('mini', 'req-10'),
      packet: packet('req-10'),
    }),
  );
  await exited;
  assert(committed);
  assert.equal(f.count('POST packets/req-10'), 1);
  assert.equal(f.count('GET receipts/req-10'), 0);
  const host = f.connect('host');
  await host.pull();
  assert.equal(readFileSync(f.file('host', 'req-10'), 'utf8'), packet('req-10'));
  f.add('mini', 'req-11');
  const recovered = f.connect('mini', { resume: true });
  await recovered.push();
  assert.equal(f.count('GET receipts/req-10'), 1);
  assert.equal(f.count('POST packets/req-10'), 1);
  assert.equal(f.count('POST packets/req-11'), 1);
  assert(f.calls.indexOf('GET receipts/req-10') < f.calls.indexOf('POST packets/req-11'));
});

test('receiver restart never republishes an unconfirmed file after an interrupted local delivery', async (t) => {
  for (const fault of ['present', 'deleted', 'edited']) {
    const f = await fixture(t),
      host = f.connect('host'),
      mini = f.connect('mini');
    f.add('mini', 'req-10');
    await mini.push();
    await host.pull();
    host.close();
    const file = f.file('host', 'req-10');
    const db = new DatabaseSync(f.options('host').journal);
    db.exec('UPDATE incoming SET done=0');
    db.close();
    if (fault === 'deleted') unlinkSync(file);
    if (fault === 'edited') writeFileSync(file, '{}');
    const resumed = f.connect('host', { resume: true });
    if (fault === 'present') await resumed.pull();
    else await assert.rejects(resumed.pull(), /stopped/);
    assert.equal(f.count('GET packets/req-10'), 1);
    if (fault === 'deleted') assert(!existsSync(file));
    else assert.equal(readFileSync(file, 'utf8'), fault === 'edited' ? '{}' : packet('req-10'));
  }
});

test('expired, unpaired, damaged or changed sessions cannot release a second write', async (t) => {
  const f = await fixture(t);
  const opt = f.options('mini');
  assert.throws(() => f.connect('mini', { ready: { ...opt.ready, ready: false } }));
  assert.throws(() => f.connect('mini', { binding: { ...opt.binding, expiresAt: Date.now() - 1 } }));
  assert.throws(() => f.connect('mini', { base: 'http://example.invalid/' }));
  const mini = f.connect('mini');
  f.add('mini', 'req-10');
  await mini.push();
  mini.close();
  assert.throws(() => f.connect('mini'));
  for (const extra of [
    { binding: { ...opt.binding, host: hex() } },
    { key: randomBytes(32) },
    { base: opt.base + 'other/' },
    { token: hex() },
    { binding: { ...opt.binding, expiresAt: opt.binding.expiresAt + 1 } },
    { journal: join(f.root, 'missing') },
  ])
    assert.throws(() => f.connect('mini', { ...extra, resume: true }));
  writeFileSync(f.file('mini', 'req-10'), packet('req-10', { changed: true }));
  f.add('mini', 'req-11');
  const changed = f.connect('mini', { resume: true });
  await assert.rejects(changed.push(), /conflict/);
  changed.close();
  writeFileSync(opt.journal, 'broken');
  assert.throws(() => f.connect('mini', { resume: true }), /state/);
  assert.equal(f.count('POST packets/req-10'), 1);
  assert.equal(f.count('POST packets/req-11'), 0);
});

test('receipt access is scoped and authenticated envelopes cannot be substituted across slots or sessions', async (t) => {
  const f = await fixture(t);
  const mini = f.options('mini');
  const id = address(bind(mini.binding), 'mini', 'req-10');
  const sealed = packetCipher(f.key).seal(id, Buffer.from(packet('req-10')));
  assert.equal((await f.request('host', 'packets/req-10', sealed)).status, 403);
  assert.equal((await f.request('mini', 'packets/req-131', sealed)).status, 403);
  assert.equal((await f.request('mini', 'packets/req-10', Buffer.alloc(64001))).status, 413);
  assert.equal((await f.request('mini', 'receipts/req-10')).status, 404);
  assert.equal((await f.request('mini', 'packets/req-11', sealed)).status, 201);
  const host = f.connect('host');
  await assert.rejects(host.pull(), /stopped/);
  assert(!existsSync(f.file('host', 'req-11')));
  const url = mini.base + bind(mini.binding).session + '/receipts/req-11';
  assert.equal((await fetch(url)).status, 403);
  assert.equal(
    (
      await fetch(url.replace(bind(mini.binding).session, hex()), {
        headers: { Authorization: 'Bearer ' + f.tokens.mini },
      })
    ).status,
    403,
  );
  const other = packetCipher(randomBytes(32));
  assert.throws(() => other.open(id, sealed));
});

test('a stop received while the acknowledgement is missing prevents any later request', async (t) => {
  const f = await fixture(t),
    host = f.connect('host'),
    mini = f.connect('mini');
  f.add('mini', 'req-10');
  f.add('mini', 'req-11');
  let release!: () => void, written!: () => void;
  const committed = new Promise<void>((ok) => {
    written = ok;
  });
  const lost = new Promise<void>((ok) => {
    release = ok;
  });
  f.intercept(async (req, res, send) => {
    if (req.method === 'POST' && req.url!.endsWith('/packets/req-10')) {
      res.end = (() => {
        written();
        return res;
      }) as typeof res.end;
      await send();
      await lost;
      res.destroy();
    } else await send();
  });
  const sending = mini.push();
  await committed;
  f.add('host', 'stop', { failed: true });
  await host.push();
  await mini.pull();
  release();
  await sending;
  await mini.push();
  assert.equal(f.count('POST packets/req-10'), 1);
  assert.equal(f.count('POST packets/req-11'), 0);
  assert.equal(f.count('POST packets/stop'), 1);
});

test('a relay error after commit can be reconciled but an explicit denial is terminal', async (t) => {
  for (const status of [503, 403, 409]) {
    const f = await fixture(t),
      sender = f.connect('mini');
    f.add('mini', 'req-10');
    f.add('mini', 'req-11');
    f.intercept(async (req, res, send) => {
      if (req.method === 'POST' && req.url!.endsWith('/packets/req-10')) {
        if (status !== 503) return res.writeHead(status).end();
        const head = res.writeHead.bind(res);
        res.writeHead = (() => head(503)) as typeof res.writeHead;
      }
      await send();
    });
    if (status === 503) await sender.push();
    else await assert.rejects(sender.push(), /rejected/);
    assert.equal(f.count('POST packets/req-10'), 1);
    assert.equal(f.count('GET receipts/req-10'), Number(status === 503));
    assert.equal(f.count('POST packets/req-11'), Number(status === 503));
  }
});

test('reconciliation remains read only if the local record changes while the query is in flight', async (t) => {
  const f = await fixture(t),
    sender = f.connect('mini');
  f.add('mini', 'req-10');
  f.add('mini', 'req-11');
  f.intercept(async (req, res, send) => {
    if (req.method === 'POST')
      res.end = (() => {
        res.destroy();
        return res;
      }) as typeof res.end;
    if (req.url!.includes('/receipts/'))
      writeFileSync(f.file('mini', 'req-10'), packet('req-10', { seq: 7 }));
    await send();
  });
  await assert.rejects(sender.push(), /conflict/);
  assert.deepEqual(f.calls, ['POST packets/req-10', 'GET receipts/req-10']);
  const db = new DatabaseSync(f.options('mini').journal, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outgoing WHERE done=0').get()?.n, 1);
  } finally {
    db.close();
  }
});

test('the same delivery retry shares an in-flight and completed reply without sharing execution grants', async () => {
  const report = {
    route: 'task',
    seq: 6,
    body: { action: 'delivery', messageId: 'msg_123456789abc', method: 'queued' },
  };
  let sends = 0,
    begins = 0,
    uses = 0;
  const send = coalesceDelivery(
    async ({ seq, body }) => {
      if (body.action === 'begin') return { status: 200, data: { execute: ++begins === 1 } };
      sends++;
      await wait(5);
      return {
        status: 200,
        data: { seq, deliveryMethod: 'queued', permission: 'allowed', result: 'private' },
      };
    },
    () => uses++,
  );
  const answers = await Promise.all([send(report), send(structuredClone(report))]);
  answers.push(await send(report));
  assert.equal(sends, 1);
  assert.equal(uses, 2);
  for (const reply of answers)
    assert.deepEqual(reply, { status: 200, data: { seq: 6, deliveryMethod: 'queued' } });
  await assert.rejects(send({ ...report, body: { ...report.body, messageId: 'msg_aa1234567890' } }));
  await assert.rejects(send({ ...report, body: { ...report.body, method: 'steered' } }));
  await assert.rejects(send({ ...report, body: { ...report.body, other: 1 } }));
  assert.equal(sends, 1);
  await send({ ...report, seq: 11, body: { ...report.body, messageId: 'msg_123456789abd' } });
  assert.equal(sends, 2);
  const begin = { ...report, body: { action: 'begin', step: 'sample0' } };
  assert((await send(begin)).data.execute);
  assert(!(await send(begin)).data.execute);
  assert.equal(begins, 2);
});

test('an unresolved, wrong-task or rejected delivery stays failed even on a fresh HTTP request', async () => {
  for (const fault of ['missing', 'wrong', 'rejected', 'revoked']) {
    let attempts = 0;
    const request = {
      route: 'task',
      seq: 6,
      body: { action: 'delivery', messageId: 'msg_123456789abc', method: 'queued' },
    };
    const send = coalesceDelivery(async () => {
      attempts++;
      if (fault === 'missing') throw Error('unconfirmed');
      return {
        status: fault === 'rejected' ? 403 : 200,
        data: {
          seq: fault === 'wrong' ? 11 : 6,
          deliveryMethod: 'queued',
          recipientRevoked: fault === 'revoked',
        },
      };
    });
    await assert.rejects(send(request));
    await assert.rejects(send(structuredClone(request)));
    assert.equal(attempts, 1);
  }
});
