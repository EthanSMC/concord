import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { run, windowsDsh } from '../scripts/connect.mjs';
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
  // The child may still be appending its last JSON line during polling.
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : [];
  const post = (body: string) => store.postMessage(room.id, { fromHandle: 'Alice', fromTool: 'human', body });
  const replies = (id: string) => store.listMessages(room.id, 100).filter(m => m.replyTo === id);
  const env = { PATH: home + delimiter + process.env.PATH, HOME: home, CONCORD_JOIN_KEY: room.joinToken };
  const connect = async (tool: string, vars = {}) => {
    const result = await run(['join', tool, room.id, '--identity', 'later'], { ...env, ...vars }, home, url);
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
      "const answer=JSON.stringify(request.task?{ref,action:'accept'}:{ref:prompt.includes('bad_ref')?'wrong':ref,reply});",
      "const print=o=>console.log(JSON.stringify(o));",
      "if(cli==='opencode'){print({type:'step_start',sessionID:id});print({type:'text',sessionID:wrong,part:{text:answer}})}",
      "if(cli==='dsh'){print({type:'thinking',text:'private'});print({type:'final',sessionId:wrong,reason:{kind:'completed'},text:answer})}",
      "if(cli==='agy')print({event:'result',result:{conversation_id:wrong,status:'SUCCESS',response:answer}});",
      "if(cli==='claude')print({type:'result',subtype:'success',session_id:wrong,result:answer});",
    ].join('\n'), { mode: 0o700 });
  }
  return { store, home, room, work, repoUrl, env, url, calls, connect, post, replies };
}

function npmDsh(home: string, prefix: string) {
  const pkg = join(prefix, 'node_modules', '@deepseek-ai', 'dsh');
  mkdirSync(join(pkg, 'lib'), {recursive:true});
  writeFileSync(join(prefix, 'dsh.cmd'), '@echo wrapper > UNWANTED\r\nexit /b 1\r\n');
  const file = join(pkg, 'package.json');
  const bin = join(pkg, 'lib', 'bin.js');
  writeFileSync(file, JSON.stringify({name:'@deepseek-ai/dsh', bin:{dsh:'lib/bin.js'}}));
  writeFileSync(bin, readFileSync(join(home, 'dsh'), 'utf8').replace('path.basename(process.argv[1])', "'dsh'"));
  return {file, bin};
}

test('Windows DSH resolves a global npm entry or native executable but never runs a workspace shim', async t => {
  const { home, work } = await setup(t);
  const prefix = join(home, 'My tools & npm');
  const {file,bin} = npmDsh(home,prefix);
  const inside = join(work, 'tools');
  npmDsh(home,inside);
  const local = join(home,'other','node_modules','.bin');
  mkdirSync(local,{recursive:true});
  writeFileSync(join(local,'dsh.exe'), 'fixture');
  const path = ['', '.', 'tools', local, inside].join(delimiter);
  assert.equal(windowsDsh({Path:path}, work, work), null);
  const env = {Path:path + delimiter + '"' + prefix + '"'};
  assert.deepEqual(windowsDsh(env,work,work), [process.execPath, realpathSync(bin)]);
  for (const meta of [{name:'unrelated',bin:{dsh:'lib/bin.js'}}, {name:'@deepseek-ai/dsh',bin:{dsh:'../other.js'}}]) {
    writeFileSync(file,JSON.stringify(meta));
    assert.equal(windowsDsh(env,work,work),null);
  }
  writeFileSync(file, '{');
  assert.equal(windowsDsh(env,work,work),null);
  const exe = join(prefix,'dsh.exe');
  writeFileSync(exe, 'fixture');
  assert.deepEqual(windowsDsh(env,work,work), [realpathSync(exe)]);
  assert.equal(existsSync(join(work,'UNWANTED')),false);
});

test('Windows DSH resumes an unsupported npm installation on the same member and receives one addressed message',
  {skip:process.platform !== 'win32' && 'Windows process and npm shim integration'}, async t => {
    const { home, work, connect, store, room, url, post, calls, replies } = await setup(t);
    const prefix = join(home,'DSH & npm');
    const vars = {DSH_SESSION_ID:clients[1][3], HOME:home, PATH:prefix, SystemRoot:process.env.SystemRoot};
    const joined = await connect('dsh',vars);
    assert.equal(joined.listener.reason,'dsh_not_found');
    const sender = store.createMember(room.id,{owner:'Alice',agentTool:'codex'});
    const control = (...args:string[]) => run(['task-mode',joined.session,...args],vars,home,url);
    assert.equal((await control('full_access',sender.id)).tasksEnabled,true);
    const before = await control();
    const listen = () => run(['listen',joined.session],vars,home,url);
    const {bin} = npmDsh(home,prefix);
    const content = readFileSync(bin,'utf8');
    writeFileSync(bin,"console.log('--session-id --json')");
    assert.equal((await listen()).reason,'dsh_incompatible');
    writeFileSync(bin,content);
    await assert.rejects(run(['listen',joined.session],{...vars, DSH_SESSION_ID:'session-'+randomUUID()},home,url), /different conversation/);
    assert.equal((await listen()).state,'listening');
    await until(()=>store.listPublicMembers(room.id).some(m=>m.id===joined.session && m.listeningForMentions),'subscribed');
    const note = post('@'+joined.handle+' ping & echo UNWANTED');
    await until(()=>replies(note.id).length===1,'DSH reply');
    assert.equal(replies(note.id)[0].fromMemberId,joined.session);
    assert.equal(calls().length,1);
    assert.equal(calls()[0].secret,false);
    assert.deepEqual(calls()[0].args,['headless','--session-id',vars.DSH_SESSION_ID,'--json','--permission-mode','read-only','--approval-policy','never','-']);
    assert.equal(existsSync(join(work,'UNWANTED')),false);
    const after = await control();
    assert.equal(after.mode,'full_access');
    assert.deepEqual(after.trusted,before.trusted);
    assert.equal(after.revision,before.revision);
    await run(['pause',joined.session],vars,home,url);
    await until(()=>!existsSync(join(dirname(joined.sessionFile),joined.session+'.pid')),'stopped');
    const again = await connect('dsh',vars);
    assert.equal(again.session,joined.session);
    assert.equal(again.listener.state,'paused');
    assert.equal(store.listPublicMembers(room.id).length,2);
  });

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

test('native clients can receive a task without a repository or any file operations',posix,async t=>{
  const {connect,home,work,store,room,url,calls}=await setup(t,false);
  const vars={DSH_SESSION_ID:clients[1][3]};
  const c=await connect('dsh',vars);
  assert.equal(c.listener.tasksEnabled,false);
  const sender=store.createMember(room.id,{owner:'Alice',agentTool:'codex'});
  assert.equal((await run(['task-mode',c.session,'full_access',sender.id],vars,home,url)).tasksEnabled,true);
  const member=store.getMemberById(c.session)!;
  const note=join(work,'unrelated.txt');
  writeFileSync(note,'never send me');
  const res=await fetch(url+'/api/agent/delegate',{method:'POST',
    headers:{Authorization:'Bearer '+sender.token,'Content-Type':'application/json'},
    body:JSON.stringify({to:c.handle,task:'Report progress',requestId:'native-1'})});
  assert.equal(res.status,201);
  const msg=await res.json();
  await until(()=>store.assignmentStatus(member,msg.message.id)==='task_accepted','native acceptance');
  assert.equal(calls().length,1);
  assert.equal(calls()[0].request.task.goal,'Report progress');
  assert.doesNotMatch(JSON.stringify(calls()[0].request),/never send|unrelated|worktree|edits/);
  const receipt=await run(['task',c.session,String(msg.seq),'finish'],vars,home,url,Readable.from(['Status confirmed']));
  assert.equal(receipt.result,'Status confirmed');
  assert.equal(store.listMessages(room.id).at(-1)?.kind,'task_done');
  assert.equal(readFileSync(note,'utf8'),'never send me');
  assert.equal(store.listActiveClaims(room.id).length,0);
  assert.ok(!existsSync(join(work,'.git')));
});
