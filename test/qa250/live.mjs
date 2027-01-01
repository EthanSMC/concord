// Disposable Codex fixture. Real App Server, thread, queue and skill; offline responses only.
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
export const hash = (v) => createHash('sha256').update(v).digest('hex');
export async function until(fn, ms = 25000, label = 'expected event') {
  const start = Date.now();
  while (Date.now() - start < ms) {
    let v = await fn();
    if (v) return v;
    await sleep(140);
  }
  throw Error('Timeout: ' + label);
}
export async function boot(source, url, room, joinToken, role, cli, duration = 55000) {
  const bytes = fs.readFileSync(source);
  assert.equal(hash(bytes), process.env.QA_CLIENT_SHA256);
  const { run, clientVersion } = await import(source.href);
  assert.equal(clientVersion, '2.5.2');
  const original = process.cwd(),
    home = fs.mkdtempSync('/tmp/qa25-'),
    work = join(home, 'sample'),
    control = join(home, '.codex');
  fs.mkdirSync(work, { mode: 0o700 });
  fs.mkdirSync(control, { mode: 0o700 });
  const env = {
    HOME: home,
    CODEX_HOME: control,
    USER: process.env.USER,
    LANG: 'en_US.UTF-8',
    PATH: process.env.PATH,
    CODEX_APP_RUNTIME_CLI_PATH: cli,
    CONCORD_OWNER: role,
    CONCORD_AUTO_UPDATE: '0',
    CONCORD_NETWORK_AUTO: '0',
  };
  const log = (k, data = {}) =>
    console.log(JSON.stringify({ at: new Date().toISOString(), role, k, ...data }));
  const hits = [],
    queue = new Map();
  let p,
    rpcId = 0,
    mid,
    thread,
    dir,
    closed = false,
    errors = 0;
  const mock = createServer(async (req, res) => {
    if (!req.url?.endsWith('/responses') || req.method !== 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"data":[],"models":[]}');
      return;
    }
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let buf = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'zstd') buf = zlib.zstdDecompressSync(buf);
      if (req.headers['content-encoding'] === 'gzip') buf = zlib.gunzipSync(buf);
      const data = JSON.parse(buf.toString());
      const users = data.input
        .filter((x) => x.type === 'message' && x.role === 'user')
        .flatMap((x) => x.content.map((y) => y.text || ''));
      const msg = users.filter((x) => x.startsWith('Concord · ') || x.startsWith('QA-INIT')).at(-1) || '';
      const isInit = msg.startsWith('QA-INIT');
      const signal = /^Concord · (计划进度 |任务通知 · |主人已批准，请核对原单 · |到时核实卡点 · |等你复核关闭申请 · |已由其他方式解决，停止续做 · )#([0-9a-f-]+)(?:\n|$)/.exec(msg);
      const kind = isInit ? 'init' : signal?.[1].startsWith('计划') ? 'progress' :
        signal?.[1].startsWith('主人已')?'approved':signal?.[1].startsWith('到时')?'recheck':
        signal?.[1].startsWith('等你')?'closure':signal?.[1].startsWith('已由')?'resolved':signal?'task':'other';
      const ref = signal?.[2];
      const skill = kind === 'progress' ? 'concord-it-progress' : 'concord-task';
      // Check the newest turn only. Previous skills in history or the model's
      // catalog cannot satisfy this receipt. A local note is counted separately.
      let native = false,
        verifiedNote = false;
      if (signal) {
        const body = fs
          .readFileSync(join(control, 'skills', skill, 'SKILL.md'), 'utf8')
          .split('---\n')
          .at(-1)
          .trim();
        const current = users.slice(users.lastIndexOf(msg));
        native = current.some((x) => x.includes('<name>' + skill + '</name>') && x.includes(body));
        verifiedNote = current.some(
          (x) => x.includes('Local verification only · ' + skill) && x.includes(body),
        );
      }
      if (kind !== 'other') hits.push({ kind, ref, native, verifiedNote });
      log('provider_received', { kind, native, verifiedNote });
      const id = 'resp_' + randomUUID().replaceAll('-', ''),
        out = 'msg_' + randomUUID().replaceAll('-', '');
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      const emit = (type, entry) =>
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...entry }) + '\n\n');
      const text = 'QA acknowledgement.';
      const item = {
        type: 'message',
        id: out,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }],
      };
      emit('response.created', { response: { id, object: 'response', status: 'in_progress', output: [] } });
      emit('response.output_item.added', {
        output_index: 0,
        item: { ...item, status: 'in_progress', content: [] },
      });
      emit('response.output_text.delta', { output_index: 0, item_id: out, content_index: 0, delta: text });
      emit('response.output_item.done', { output_index: 0, item });
      emit('response.completed', {
        response: {
          id,
          object: 'response',
          status: 'completed',
          output: [item],
          usage: { input_tokens: 20, output_tokens: 3, total_tokens: 23 },
        },
      });
      res.end();
    } catch {
      errors++;
      log('local_provider_error');
      res.writeHead(400);
      res.end();
    }
  });
  const call = (args, data, extra) =>
    run(args, { ...env, ...extra }, home, url, Readable.from(data ? [JSON.stringify(data)] : []));
  const close = async () => {
    if (closed) return;
    closed = true;
    if (mid) await call(['pause', mid]).catch(() => {});
    if (dir && mid)
      await until(() => !fs.existsSync(join(dir, mid + '.pid')), 5500, 'listener stop').catch(() => {});
    if (p?.pid) {
      p.stdin.end();
      p.kill();
      await until(() => p.exitCode !== null || p.signalCode !== null, 8000, 'App Server exit');
    }
    mock.closeAllConnections();
    mock.close();
    process.chdir(original);
    await sleep(600);
    if (dir && mid && fs.existsSync(join(dir, mid + '.pid'))) throw Error('listener pending cleanup');
    fs.rmSync(home, { recursive: true, force: true });
    log('closed', { errors });
    assert.equal(errors, 0);
  };
  try {
    await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
    const config =
      'model = "gpt-5.4"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname="Offline QA"\nbase_url="http://127.0.0.1:' +
      mock.address().port +
      '/v1"\nwire_api="responses"\nrequires_openai_auth=false\n[analytics]\nenabled=false\n[features]\nplugins=false\n';
    // Keep external plugin discovery out of the disposable offline profile.
    // Native local skills, actual task input and real queue assertions remain required.
    fs.writeFileSync(join(control, 'config.toml'), config, { mode: 0o600 });
    process.chdir(work);
    const version = execFileSync(cli, ['--version'], { env, encoding: 'utf8' }).trim();
    assert(/^codex-cli [0-9.]+$/.test(version));
    log('begin', { version, node: process.version });
    p = spawn(cli, ['app-server', '--stdio'], { cwd: work, env, stdio: ['pipe', 'pipe', 'ignore'] });
    p.on('error', () => {
      errors++;
    });
    p.stdin.on('error', () => {});
    const rpc = async (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++rpcId;
        const t = setTimeout(() => {
          queue.delete(id);
          reject(Error(method + ' timeout'));
        }, 13000);
        queue.set(id, (r) => {
          clearTimeout(t);
          if (r.error) return reject(Error(method + ' failed ' + r.error.code));
          resolve(r.result);
        });
        p.stdin.write(JSON.stringify({ method, params, id }) + '\n');
      });
    createInterface({ input: p.stdout }).on('line', (s) => {
      let r;
      try {
        r = JSON.parse(s);
      } catch {
        return;
      }
      if (queue.has(r.id)) {
        queue.get(r.id)(r);
        queue.delete(r.id);
      }
      if (r.method === 'turn/completed') log('completed', { status: r.params?.turn?.status });
    });
    await rpc('initialize', {
      clientInfo: { name: 'concord_qa', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    });
    p.stdin.write('{"method":"initialized"}\n');
    thread = (
      await rpc('thread/start', {
        modelProvider: 'fixture',
        model: 'gpt-5.4',
        cwd: work,
        ephemeral: false,
        approvalPolicy: 'never',
        sandbox: 'read-only',
      })
    ).thread.id;
    env.CODEX_THREAD_ID = thread;
    const initial = await rpc('turn/start', {
      threadId: thread,
      input: [{ type: 'text', text: 'QA-INIT isolated test', text_elements: [] }],
    });
    const turns = async () =>
      (await rpc('thread/turns/list', { threadId: thread, limit: 20, itemsView: 'full' })).data;
    await until(
      async () => (await turns()).some((t) => t.id === initial.turn.id && t.status === 'completed'),
      18000,
      'first real turn',
    );
    assert(hits.some((x) => x.kind === 'init'));
    const joined = await call(['join', 'codex', room, '--identity', 'later'], null, {
      CONCORD_JOIN_KEY: joinToken, CONCORD_NETWORK_AUTO:'1',
    });
    assert(joined.connected, 'join failed');
    mid = joined.session;
    dir = dirname(joined.sessionFile);
    assert(joined.listener.enabled, 'listener not enabled');
    log('bound', { threadTag: hash(thread).slice(0, 12), listener: joined.listener.state });
    const consumed = new Set();
    async function receive(kind, max = duration, stopped = () => false) {
      const seen = () => {
        if (stopped()) throw Error('Peer stopped');
        return hits.find((e) => e.kind === kind && !consumed.has(e.ref));
      };
      let item;
      try {
        item = await until(seen, max, 'waiting for ' + kind);
      } catch (e) {
        const rows = (await rpc('thread/queue/list', { threadId: thread, limit: 20 })).data;
        const state = (await turns()).map((t) => t.status);
        log('no_target_input', {
          queued: rows.length,
          state,
          types: hits.map((h) => h.kind),
          listener: (await call(['status', mid])).state,
        });
        throw e;
      }
      const ref = item.ref;
      const f = join(home, '.concord', 'mentions', thread, (kind === 'progress' ? 'it-' : '') + ref + '.json');
      const rec = await until(
        () => {
          if (!fs.existsSync(f)) return;
          const row = JSON.parse(fs.readFileSync(f));
          if (row.transport?.method === 'queued') return row;
        },
        6000,
        'listener queue receipt',
      );
      const actual = await until(
        async () => {
          const recent = await turns();
          return recent.find((t) =>
            t.items.some((x) => x.type === 'userMessage' && x.clientId === rec.submission),
          );
        },
        6000,
        'original thread consumed matching submission',
      );
      const user = actual.items.find((x) => x.type === 'userMessage' && x.clientId === rec.submission);
      assert(user.content[0].text.includes('#' + ref));
      assert.equal(user.content[1].name, kind === 'progress' ? 'concord-it-progress' : 'concord-task');
      assert(item.native || item.verifiedNote, 'missing handler body in this turn');
      if (item.verifiedNote)
        assert(
          user.content.some(
            (x) => x.type === 'text' && x.text.includes('Local verification only · ' + user.content[1].name),
          ),
        );
      assert(!consumed.has(ref));
      consumed.add(ref);
      assert.equal(hits.filter((h) => h.ref === ref).length, 1);
      log('consumed', {
        kind,
        ref: hash(ref).slice(0, 10),
        turn: hash(actual.id).slice(0, 10),
        threadTag: hash(thread).slice(0, 12),
        queueMatched: true,
        native: item.native,
        verifiedNote: item.verifiedNote,
      });
      return ref;
    }
    return {
      home,
      work,
      env,
      id: mid,
      handle: joined.handle,
      card: joined.card,
      dir,
      thread,
      rpc,
      turns,
      hits,
      log,
      call,
      close,
      receive,
    };
  } catch (e) {
    await close();
    throw e;
  }
}
