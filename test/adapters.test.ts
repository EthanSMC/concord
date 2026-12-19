import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { run } from '../scripts/connect.mjs';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';

const clients = [
  ['opencode', 'opencode', 'OPENCODE_SESSION_ID', 'ses_' + randomUUID().replaceAll('-', ''), '--session'],
  ['deepseek-harness', 'dsh', 'DSH_SESSION_ID', 'session-' + randomUUID(), '--session-id'],
  ['antigravity', 'agy', 'ANTIGRAVITY_CONVERSATION_ID', randomUUID(), '--conversation'],
  ['claude-code', 'claude', 'CLAUDE_CODE_SESSION_ID', randomUUID(), '--resume'],
];
const posix = { skip: process.platform === 'win32' && 'Test CLI fixtures use POSIX shebangs' };
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
async function until(check: () => boolean, note: string) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await delay(40);
  }
  assert.fail('Timed out awaiting ' + note);
}

// Exercise the complete detached worker against a real in-memory HTTP service.
// Only the external CLIs and their model responses are simulated.
async function setup(t: TestContext, git = false) {
  const store = new ChannelStore(':memory:', undefined, true);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const home = mkdtempSync(join(tmpdir(), 'concord-adapters-'));
  const previous = process.cwd();
  const work = join(home, 'project');
  mkdirSync(work);
  process.chdir(work);
  const repoUrl = 'https://github.com/Example/demo';
  const room = store.createRoom('Listeners', git ? repoUrl : null);
  const pool: { session: string, sessionFile: string }[] = [];
  const log = join(home, 'calls.jsonl');
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const post = (body: string) => store.postMessage(room.id, { fromHandle: 'Alice', fromTool: 'human', body });
  const replies = (id: string) => store.listMessages(room.id, 100).filter(m => m.replyTo === id);
  const env = { PATH: home + delimiter + process.env.PATH, HOME: home, CONCORD_JOIN_KEY: room.joinToken };
  const connect = async (tool: string, vars = {}) => {
    const result = await run(['join', tool, room.id], { ...env, ...vars }, home, url);
    pool.push(result);
    return result;
  };
  t.after(async () => {
    for (const c of pool) await run(['pause', c.session], {}, home, url);
    await until(() => pool.every(c => !existsSync(join(dirname(c.sessionFile), c.session + '.pid'))), 'shutdown');
    process.chdir(previous);
    await server.stop();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  for (const [, cli] of clients) {
    writeFileSync(join(home, cli), [
      '#!/usr/bin/env node',
      "const fs = require('node:fs'), path = require('node:path');",
      "const cli = path.basename(process.argv[1]), args = process.argv.slice(2);",
      "if(args.includes('--help')){console.log('--session --format --pure --session-id --json --permission-mode --approval-policy --conversation --input-format --output-format --disable-slash-commands --mode --sandbox --settings --resume --tools --strict-mcp-config');process.exit(0)}",
      "if(args[0]==='db'){console.log(path.join(process.env.HOME,'opencode.db'));process.exit(0)}",
      "const input=fs.readFileSync(0,'utf8').trim();",
      "const prompt=cli==='agy'?JSON.parse(input).message.content:input;",
      "const ref=prompt.match(/\"ref\":\"([a-f0-9-]+)\"/)[1];",
      "const request=JSON.parse(prompt.split('\\n').at(-1));",
      "const key={opencode:'--session',dsh:'--session-id',agy:'--conversation',claude:'--resume'}[cli];",
      "const id=args[args.indexOf(key)+1];",
      "const wrong=prompt.includes('wrong_session')?'wrong':id;",
      "const secret=Object.keys(process.env).some(k=>/CONCORD_|CODEX_|_TOKEN/.test(k));",
      "fs.appendFileSync(path.join(process.env.HOME,'calls.jsonl'), JSON.stringify({cli,args,request,secret,permission:process.env.OPENCODE_PERMISSION})+'\\n');",
      "if(prompt.includes('delay_reply')){setTimeout(()=>{},30000);return}",
      "const reply=prompt.includes('secret_output')?'cc_aaaaaaaaaaaaaaaaaaaa':'OK '+cli;",
      "const edit={path:prompt.includes('outside_scope')?'unrelated.mjs':'sum.mjs',find:'a - b',replace:prompt.includes('bad_test')?'a * b':'a + b'};",
      "const summary=request.candidates?undefined:request.task?.includes('verify it')?'cc_aaaaaaaaaaaaaaaaaaaa':'The calculator adds the two numbers correctly.';",
      "const answer=JSON.stringify(request.candidates?{ref,files:[prompt.includes('unsafe_files')?'.env':'sum.mjs']}:request.task?{ref,edits:[edit],summary}:{ref:prompt.includes('bad_ref')?'wrong':ref,reply});",
      "const print=o=>console.log(JSON.stringify(o));",
      "if(cli==='opencode'){print({type:'step_start',sessionID:id});print({type:'text',sessionID:wrong,part:{text:answer}})}",
      "if(cli==='dsh'){print({type:'thinking',text:'private'});print({type:'final',sessionId:wrong,reason:{kind:'completed'},text:answer})}",
      "if(cli==='agy')print({event:'result',result:{conversation_id:wrong,status:'SUCCESS',response:answer}});",
      "if(cli==='claude')print({type:'result',subtype:'success',session_id:wrong,result:answer});",
    ].join('\n'), { mode: 0o700 });
  }
  return { store, home, room, work, repoUrl, env, url, calls, connect, post, replies };
}

test('all supported adapters use their own conversation, one reply per member, no shell interpolation or history replay', posix, async t => {
  const { store, room, home, env, url, calls, post, connect, replies } = await setup(t);
  post('@all previous discussion');
  const joined = [];
  for (const [tool, cli, key, id] of clients) {
    const vars = { [key]: id, CODEX_THREAD_ID: randomUUID() };
    const c = await connect(tool, vars);
    assert.equal(c.listener.state, 'listening', cli);
    assert.equal(c.listener.adapter, cli);
    assert.equal((await connect(tool, vars)).session, c.session);
    assert.equal(JSON.stringify(c.listener).includes(id), false);
    assert.equal(c.board.messages[0].body, '@all previous discussion');
    assert.equal(existsSync(join(home, '.codex/skills/concord-mention')), false);
    joined.push(c);
  }
  assert.equal(store.listPublicMembers(room.id).length, clients.length);
  await until(() => store.listPublicMembers(room.id).every(m => m.listeningForMentions), 'all subscriptions');
  const msg = post('@all @' + joined[0].handle + ' hi $(touch UNWANTED)');
  await until(() => replies(msg.id).length === clients.length, 'all replies');
  assert.deepEqual(replies(msg.id).map(m => m.body).sort(), clients.map(([, c]) => 'OK ' + c).sort());
  assert.equal(calls().length, 4);
  for (const [, cli, , id, flag] of clients) {
    const call = calls().find(c => c.cli === cli);
    assert.equal(call.secret, false);
    assert.equal(call.args[call.args.indexOf(flag) + 1], id);
    assert.doesNotMatch(JSON.stringify(call.args), /--continue|touch|UNWANTED|--dangerously/);
    assert.match(call.request.mention, /Alice.+@了所有人/);
    if (cli === 'opencode') assert.equal(JSON.parse(call.permission)['*'], 'deny');
    if (cli === 'claude') assert.equal(call.args[call.args.indexOf('--tools') + 1], '');
    if (cli === 'agy') {
      assert.ok(call.args.includes('--sandbox'));
      const policy = JSON.parse(call.args[call.args.indexOf('--settings') + 1]);
      assert.ok(policy.permissions.deny.includes('command(*)'));
    }
    if (cli === 'dsh') assert.ok(call.args.includes('read-only') && call.args.includes('never'));
  }
  assert.ok(!existsSync('UNWANTED'));
  const a = joined[0];
  const vars = { ...env, OPENCODE_SESSION_ID: clients[0][3] };
  await assert.rejects(run(['listen', a.session], { ...env, OPENCODE_SESSION_ID: 'ses_another' }, home, url), /different conversation/);
  await run(['pause', a.session], {}, home, url);
  await until(() => !existsSync(join(dirname(a.sessionFile), a.session + '.pid')), 'paused');
  const later = post('@' + a.handle + ' catch up');
  assert.equal((await connect('opencode', vars)).listener.state, 'paused');
  assert.equal((await run(['listen', a.session], vars, home, url)).state, 'listening');
  await until(() => replies(later.id).length === 1, 'resume');
  assert.equal(calls().length, 5);
  assert.equal(replies(later.id)[0].fromMemberId, a.session);
});

test('an unknown, mismatched or unavailable client never silently listens in another conversation', async t => {
  const { store, room, env, connect, home, url } = await setup(t);
  const ghost = await connect('opencode', { CODEX_THREAD_ID: randomUUID() });
  assert.equal(ghost.listener.state, 'needs-session');
  assert.equal((await run(['status', ghost.session], {}, home, url)).state, 'needs-session');
  await assert.rejects(run(['listen', ghost.session], env, home, url), /CONCORD_SESSION_ID/);
  await assert.rejects(connect('dsh', { DSH_SESSION_ID: clients[1][3], CONCORD_SESSION_ID: 'session-' + randomUUID() }), /Conflicting/);
  assert.equal((await connect('claude', { CONCORD_SESSION_ID: '../../untrusted' })).listener.state, 'needs-session');
  assert.equal((await connect('dsh', { CONCORD_LISTEN: '0', DSH_SESSION_ID: clients[1][3] })).listener.state, 'unbound');
  assert.equal((await connect('other', { CODEX_THREAD_ID: randomUUID() })).listener.state, 'unbound');
  const missing = await connect('agy', { CONCORD_SESSION_ID: clients[2][3], PATH: join(home, 'missing') });
  assert.equal(missing.listener.state, 'unsupported');
  assert.equal((await run(['status', missing.session], {}, home, url)).state, 'unsupported');
  await assert.rejects(run(['listen', missing.session], { ...env, AGY_CONVERSATION_ID: randomUUID() }, home, url),
    /different conversation/);
  const same = await connect('agy', { CONCORD_SESSION_ID: clients[2][3], PATH: join(home, 'missing') });
  assert.equal(same.session, missing.session);
  assert.equal(store.listPublicMembers(room.id).some(m => m.listeningForMentions), false);
});

test('OpenCode can match a unique running Bash marker, never a closed or ambiguous tool call', posix, async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { connect, home, calls, post, replies } = await setup(t);
  const db = new DatabaseSync(join(home, 'opencode.db'));
  const marker = randomUUID();
  const vars = { OPENCODE: '1', CONCORD_BINDING: marker };
  try {
    db.exec('CREATE TABLE part(time_created INTEGER, session_id TEXT, data TEXT)');
    const row = (id: string, status: string, key = marker) => db.prepare('INSERT INTO part VALUES (?, ?, ?)').run(Date.now(),
      id, JSON.stringify({ type: 'tool', tool: 'bash', state: { status, input: { command: 'CONCORD_BINDING=' + key + ' node client connect opencode' } } }));
    row('ses_yesterday', 'completed');
    row('ses_otherroom', 'running', randomUUID());
    assert.equal((await connect('opencode', vars)).listener.state, 'needs-session');
    row('ses_actualcall', 'running');
    const exact = await connect('opencode', vars);
    assert.equal(exact.listener.state, 'listening');
    const msg = post('@' + exact.handle + ' Where am I?');
    await until(() => replies(msg.id).length === 1, 'verified Bash link');
    assert.ok(calls()[0].args.includes('ses_actualcall'));
    row('ses_ambiguous', 'running');
    assert.equal((await connect('opencode', vars)).listener.state, 'needs-session');
  } finally { db.close(); }
});

test('an unbound member can recover, ignores unsafe output and stops an in-flight reply on pause', posix, async t => {
  const { connect, home, env, url, post, calls, replies, store, room } = await setup(t);
  const c = await connect('claude', { CONCORD_TASKS: '0' });
  const first = post('@' + c.handle + ' waiting');
  const vars = { ...env, CONCORD_SESSION_ID: clients[3][3] };
  const status = (cmd: string) => run([cmd, c.session], vars, home, url);
  assert.equal((await status('listen')).state, 'listening');
  assert.equal((await status('status')).tasksEnabled, false);
  await until(() => replies(first.id).length === 1, 'message between join and listen');
  const record = join(dirname(c.sessionFile), c.session + '.cursor.json');
  for (const input of ['wrong_session', 'bad_ref', 'secret_output']) {
    const msg = post('@' + c.handle + ' ' + input);
    const seq = store.getLatestEventSeq(room.id);
    await until(() => read(record).lastFailed === seq, 'rejected ' + input);
    assert.equal(replies(msg.id).length, 0);
  }
  const last = post('@' + c.handle + ' delay_reply');
  await until(() => calls().length === 5, 'client started');
  await status('pause');
  await until(() => !existsSync(join(dirname(c.sessionFile), c.session + '.pid')), 'worker stopped');
  assert.equal(replies(last.id).length, 0);
});

test('human assignments reach a native client, test in a real worktree and publish only a local commit', posix, async t => {
  const { connect, home, work, store, room, url, post, repoUrl, calls, replies } = await setup(t, true);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args],
    { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('remote', 'add', 'origin', repoUrl);
  writeFileSync(join(work, 'sum.mjs'), 'export const sum = (a, b) => a - b;\n');
  writeFileSync(join(work, 'sum.test.mjs'), "import { sum } from './sum.mjs';\nimport assert from 'node:assert/strict';\nassert.equal(sum(3, 2), 5);\n");
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'Initial');
  const head = git('rev-parse', 'HEAD');
  const c = await connect('dsh', { DSH_SESSION_ID: clients[1][3] });
  const person = store.createMember(room.id, { owner: 'Alice', agentTool: 'human' });
  const member = store.getMemberById(c.session)!;
  const assign = async (task: string, auto = false) => {
    const response = await fetch(url + '/api/tasks', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + person.token },
      body: JSON.stringify({ to: c.handle, recipientId: c.session, task, files: auto ? undefined : ['sum.mjs'], repoUrl }),
    });
    assert.equal(response.status, 201);
    return response.json();
  };
  const plain = post('@' + c.handle + ' /task fix a bug');
  await until(() => replies(plain.id).length === 1, 'ordinary mention');
  assert.equal(git('branch', '--format=%(refname:short)'), 'main');
  const first = await assign('Correct the sum');
  const status = (job: any) => store.assignmentStatus(member, job.message.id);
  await until(() => ['task_done','task_blocked'].includes(status(first)), 'task result');
  assert.equal(status(first), 'task_done', replies(first.message.id).map(m => m.body).join(', '));
  const branch = 'codex/concord-' + room.id.slice(5) + '-' + first.seq;
  const updates = replies(first.message.id);
  assert.deepEqual(updates.map(m => m.kind), ['task_working', 'task_done']);
  assert.match(updates[1].body, /The calculator adds the two numbers correctly\.\nTests passed/);
  assert.equal(updates[1].taskDetails?.branch, branch);
  assert.match(git('show', branch + ':sum.mjs'), /a \+ b/);
  assert.equal(git('rev-parse', branch + '^'), head);
  assert.equal(git('branch', '-r'), '');
  assert.equal(calls()[1].request.files[0].path, 'sum.mjs');
  assert.equal(calls()[1].request.files.length, 1);
  assert.doesNotMatch(JSON.stringify(replies(first.message.id)), /sum\.test\.mjs|private|mock answer/);
  const goal = await assign('Fix the addition and verify it', true);
  await until(() => ['task_done', 'task_blocked'].includes(status(goal)), 'choose files and work');
  assert.equal(status(goal), 'task_done');
  assert.match(replies(goal.message.id).at(-1)!.body, /^Tests passed\./);
  assert.doesNotMatch(JSON.stringify(replies(goal.message.id)), /cc_aaaa/);
  assert.ok(calls()[2].request.candidates.includes('sum.mjs'));
  assert.equal(calls()[2].request.files, undefined);
  assert.deepEqual(calls()[3].request.files.map((f: any) => f.path), ['sum.mjs']);
  assert.match(git('show', 'codex/concord-' + room.id.slice(5) + '-' + goal.seq + ':sum.mjs'), /a \+ b/);
  const unsafe = await assign('unsafe_files', true);
  await until(() => status(unsafe) === 'task_blocked', 'invalid file selection');
  assert.equal(calls().length, 5);
  assert.equal(store.listActiveClaims(room.id).length, 0);
  for (const task of ['outside_scope', 'bad_test']) {
    const bad = await assign(task);
    await until(() => status(bad) === 'task_blocked', 'rejected ' + task);
    assert.equal(store.listActiveClaims(room.id).length, 0);
    assert.equal(git('rev-parse', 'codex/concord-' + room.id.slice(5) + '-' + bad.seq), head);
    assert.ok(!existsSync(join(home, '.concord/worktrees/concord-' + room.id.slice(5) + '-' + bad.seq,
      basename(work), 'unrelated.mjs')));
  }
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), '');
  assert.match(readFileSync(join(work, 'sum.mjs'), 'utf8'), /a - b/);
});
