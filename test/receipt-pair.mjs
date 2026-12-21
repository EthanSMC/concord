// Isolated two-computer acceptance test. Host runs the real candidate HTTP
// server on loopback. The peer's fetch adapter relays a fixed list of synthetic
// requests over a private directory. Bearers and private keys never cross hosts.
// Host: node --import tsx test/receipt-pair.mjs host <new-private-dir> <run-id>
// Peer: node test/receipt-pair.mjs mini <same-private-dir> <same-run-id>
// Use a new 12-hex run ID. Compare the final transcript hashes independently.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { clientVersion, run } from '../scripts/connect.mjs';

const [, , role, folder, id] = process.argv;
assert(['host', 'mini'].includes(role) && /^[0-9a-f]{12}$/.test(id) && folder);
const root = resolve(folder);
assert(lstatSync(root).isDirectory());
const digest = data => createHash('sha256').update(data).digest('hex');
const source = digest(Buffer.concat(['../scripts/connect.mjs', 'receipt-pair.mjs'].map(name => readFileSync(new URL(name, import.meta.url)))));
const trace = createHash('sha256');
const deadline = Date.now() + 35 * 60000;
const goal = 'Check release fixture ' + id;
const detail = 'Local sample ' + id + ' matched';
const summary = '检查完毕，可以复核';
const noSecrets = raw => {
  assert(raw.length < 32000 && !/(?:cadm|cjoin|chuman|cc|clogin|cnet|cbrowser)_[\w-]{12,}|PRIVATE KEY|accessKey|joinToken|adminToken|privateKey|Bearer |\/Users\/|\/home\//i.test(raw),
    'non-fixture data');
};
let index = 0;
async function packet(name, data) {
  const n = ++index;
  assert(n <= 100);
  const path = join(root, id + '-' + n + '-' + name + '.json');
  if (data !== undefined) {
    const raw = JSON.stringify({ id, n, source, name, data });
    noSecrets(raw);
    assert(!existsSync(path), 'use a fresh test run');
    const temp = path + '.' + randomUUID();
    writeFileSync(temp, raw, { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
    trace.update(raw);
    console.log('Sent', n, name);
    return;
  }
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw Error('Timed out on packet ' + n);
    await delay(250);
  }
  const stat = lstatSync(path);
  assert(stat.isFile() && stat.size < 32000);
  const raw = readFileSync(path, 'utf8');
  noSecrets(raw);
  const value = JSON.parse(raw);
  assert(value.id === id && value.source === source && value.n === n && value.name === name);
  trace.update(raw);
  console.log('Verified', n, name);
  return value.data;
}

async function peer() {
  const original = process.cwd(), savedFetch = globalThis.fetch;
  // The directory fingerprint includes the server origin. This label is
  // checked below and only used by the fixed fetch adapter.
  const { room, host, service } = await packet('ready');
  assert(/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(service));
  const home = mkdtempSync(join(tmpdir(), 'receipt-peer-'));
  const cwd = join(home, 'project');
  const env = { CODEX_THREAD_ID: randomUUID(), CONCORD_LISTEN: '0', CODEX_HOME: join(home, '.codex'), CONCORD_OWNER: 'peer' };
  // These local placeholders have no server privileges.
  const invite = 'cjoin_' + randomBytes(24).toString('hex'), session = 'cc_' + randomBytes(24).toString('hex');
  const cli = (args, data, options = env) => run(args, options, home, service,
    Readable.from([data ? JSON.stringify(data) : '']));
  try {
    mkdirSync(cwd);
    process.chdir(cwd);
    for (const args of [['init','-q','--template='], ['remote','add','origin','https://github.com/example/project']]) {
      execFileSync('git', args, { cwd, env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM:'1' } });
    }
    assert(/^room_[a-f0-9]{12}$/.test(room) && /^mem_[a-f0-9]{12}$/.test(host));
    let seq;
    globalThis.fetch = async (url, init) => {
      assert(url.startsWith(service + '/api/'));
      const path = url.slice(service.length);
      const route = path === '/api/invite/' + invite ? 'preview'
        : path === '/api/register' ? 'register'
        : path === '/api/agent-access/lookup' ? 'lookup'
        : path === '/api/agent/task-intake' ? 'intake'
        : path === '/api/agent/task-decision' ? 'decision'
        : seq && path === '/api/agent/tasks/' + seq ? 'task' : null;
      assert(route, 'unexpected peer request');
      if (route !== 'lookup' && route !== 'preview') {
        assert(init.headers.Authorization === 'Bearer ' + (route === 'register' ? invite : session));
      }
      await packet('request', { route, body: init.body ? JSON.parse(init.body) : null });
      const response = await packet('response');
      if (route === 'register') response.accessKey = session;
      return Response.json(response);
    };
    assert.equal((await cli(['check-room','codex'])).state, 'unbound');
    const lookup = await cli(['check-room','codex','--cloud','example/project']);
    assert.deepEqual(lookup, { state:'found', scope:'directory', sent:false });
    assert.equal((await cli(['check-room','codex','--fallback'])).state, 'already_checked');
    const joinFixture = (args = []) => cli(['join','codex',room,...args], null, { ...env, CONCORD_JOIN_KEY: invite });
    const prompt = await joinFixture();
    assert.equal(prompt.state, 'identity_required');
    assert.equal(prompt.localAccount, null);
    assert.equal((await joinFixture(prompt.actions.cancel)).state, 'cancelled');
    const member = await joinFixture(prompt.actions.later);
    assert(member.connected && member.identity === 'later' && member.taskConsent && !member.listener.enabled);
    const mid = member.session;
    assert(/^mem_[a-f0-9]{12}$/.test(mid));
    assert.equal((await cli(['task-mode',mid,'request_permission'])).mode, 'request_permission');
    await packet('joined', { mid });
    const offer = await packet('offer');
    seq = offer.seq;
    assert(Number.isSafeInteger(seq) && seq > 0);
    const args = ['task',mid,String(seq)];
    const pending = await cli([...args,'read']);
    assert(pending.untrustedGoal === goal && pending.permission.state === 'waiting' && pending.receiptFormat === 'summary-v1');
    assert.equal((await cli([...args,'start'])).status, 'waiting');
    assert.equal((await cli(['task-decision',mid,String(seq),'once'])).state, 'allowed');
    const report = (action, data) => cli([...args,action,...(data ? ['--json'] : [])], data);
    assert.equal((await report('accept')).status, 'task_accepted');
    assert.equal((await report('start',{ summary:'正在核对样本' })).status, 'task_working');
    assert.equal((await report('block',{ result:'Waiting for sample ' + id })).publicSummary, '受阻');
    assert.equal((await report('start')).status, 'task_working');
    const done = await report('finish',{ result:detail, summary });
    assert(done.status === 'task_done' && done.result === detail && done.publicSummary === summary);
    assert.equal((await report('finish',{ result:'Retry' })).result, detail);
    await packet('complete', { seq, done:true });
    assert.deepEqual(await packet('verified'), { received:true, publicOnly:true, updates:5 });
  } finally {
    globalThis.fetch = savedFetch;
    process.chdir(original);
    rmSync(home, { recursive:true, force:true });
  }
}

async function host() {
  const { fixture } = await import('./access-fixture.js');
  const original = process.cwd();
  let cleanup;
  const { old, room, store, a, command, base } = await fixture({after: fn => { cleanup = fn; }});
  const call = async (path, token, body, status = 200) => {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET', redirect:'error',
      headers: { 'Content-Type':'application/json', ...(token && {Authorization:'Bearer ' + token}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(response.status, status, 'unexpected HTTP response ' + response.status);
    return response.json();
  };
  try {
    assert.equal(new URL(base).hostname, '127.0.0.1');
    process.chdir(old.cwd);
    const binding = await command(old, ['bind-project',a.id,'--repo','example/project']);
    assert(binding.state === 'enabled' || binding.state === 'bound');
    // A second conversation on the first machine confirms an existing synthetic
    // account. It becomes an independent observer, with no task permission.
    const local = await run(['human','new'], {CONCORD_DISPLAY_NAME:'Reviewer'}, old.home, base);
    store.humans.link(store.humans.resolve(local.humanKey), room.id, null);
    const env = { CODEX_THREAD_ID:randomUUID(), CONCORD_LISTEN:'0', CODEX_HOME:join(old.home,'.codex') };
    const invoke = args => run(args,env,old.home,base);
    const prompt = await invoke(['check-room','codex']);
    assert(prompt.state === 'identity_required' && prompt.localAccount === 'Reviewer');
    assert.equal(store.listPublicMembers(room.id).length,1);
    const watch = await invoke([...prompt.command.slice(2), ...prompt.actions.local]);
    assert(watch.network.state === 'linked' && watch.session !== a.id);
    assert.equal((await invoke(['connect','codex'])).session,watch.session);
    const reader = store.getMemberById(watch.session);
    const start = store.getLatestEventSeq(room.id);
    await packet('ready', {room:room.id,host:a.id,service:base});
    let peer, seq;
    const task = () => '/api/agent/tasks/' + seq;
    async function respond(route, body) {
      if (route === 'lookup' && !peer) {
        assert.deepEqual(Object.keys(body),['project']);
        assert(/^[a-f0-9]{64}$/.test(body.project));
        const response = await call('/api/agent-access/lookup',null,body);
        assert.equal((await command(old,['requests',a.id])).requests.length,0);
        return response;
      }
      if (route === 'preview' && !peer && !body) {
        const { room: view } = await call('/api/invite/' + room.joinToken);
        return {room:{id:view.id,name:view.name,allowSelfRegister:view.allowSelfRegister}};
      }
      if (route === 'register' && !peer) {
        assert.equal(store.listPublicMembers(room.id).length,2);
        assert(body.agentTool === 'codex' && body.owner === 'peer' && /^[\w-]{43}$/.test(body.taskPublicKey));
        const registered = await call('/api/register',room.joinToken,
          {agentTool:'codex',owner:'peer',taskPublicKey:body.taskPublicKey,task:'Check the sample'},201);
        peer = store.getMemberById(registered.member.id);
        assert.equal(store.intake.status(peer).mode,'chat_only');
        return {room:registered.room,member:{id:peer.id,handle:peer.handle},board:{latestSeq:registered.board.latestSeq}};
      }
      assert(peer);
      if (route === 'intake') {
        if (body) assert(!seq && body.memberId === peer.id && body.mode === 'request_permission');
        return call('/api/agent/task-intake',peer.token,body);
      }
      assert(seq);
      if (route === 'decision') {
        assert(body.memberId === peer.id && body.action === 'once' && body.seq === seq);
        return call('/api/agent/task-decision',peer.token,body);
      }
      assert.equal(route,'task');
      if (body) assert(['accept','start','block','finish'].includes(body.action));
      return call(task(),peer.token,body);
    }
    async function processUntil(label) {
      while (true) {
        const n = index + 1;
        while (!existsSync(join(root,id + '-' + n + '-request.json')) && !existsSync(join(root,id + '-' + n + '-' + label + '.json'))) {
          if (Date.now() > deadline) throw Error('Timed out on packet ' + n);
          await delay(250);
        }
        if (existsSync(join(root,id + '-' + n + '-' + label + '.json'))) return packet(label);
        const { route, body } = await packet('request');
        await packet('response',await respond(route,body));
      }
    }
    const joined = await processUntil('joined');
    assert.equal(joined.mid,peer.id);
    assert.equal(store.intake.status(peer).mode,'request_permission');
    const request = {to:peer.handle,task:goal,requestId:id};
    const assigned = await call('/api/agent/delegate',a.token,request,201);
    seq = assigned.seq;
    assert.equal(assigned.receipt.permission,'waiting');
    await packet('offer',{seq});
    assert.deepEqual(await processUntil('complete'),{seq,done:true});
    const result = await call(task() + '?view=receipt',a.token);
    assert(result.status === 'task_done' && result.result === detail && result.publicSummary === summary);
    await call(task() + '?view=receipt',reader.token,null,404);
    const observed = await call('/api/agent/observe?after=' + start + '&task=' + seq,reader.token);
    const page = store.taskPage(room.id);
    assert.equal(page.tasks.length,1);
    const updates = page.tasks[0].updates;
    assert.deepEqual(updates.map(m=>m.kind),['task_accepted','task_working','task_blocked','task_working','task_done']);
    assert.deepEqual(updates.map(m=>m.body),['已接收','正在核对样本','受阻','进行中',summary]);
    assert.deepEqual(observed.items.map(m=>m.body),[goal,'已获许可，等待执行',...updates.map(m=>m.body)]);
    const visible = JSON.stringify([observed,page,store.joinSnapshot(room.id),store.listEventsSince(room.id,start,100)]);
    assert(!visible.includes(detail) && !visible.includes('Waiting for sample'));
    await packet('verified',{received:true,publicOnly:true,updates:updates.length});
  } finally {
    process.chdir(original);
    await cleanup();
  }
}

if (role === 'host') await host();
else await peer();
console.log('PASS', clientVersion, role, index, trace.digest('hex'));
