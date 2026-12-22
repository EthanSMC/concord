import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash, generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { githubIssuePublisher, publicProposal, type IssuePublisher } from '../src/proposals.js';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';
import { run } from '../scripts/connect.mjs';
import { assignTask, taskReceipt } from '../src/assignments.js';
import { controller } from './task-policy-fixture.js';

const idea = { title: 'Show the delivery time', problem: 'I cannot tell if my message arrived.',
  suggestion: 'Show a timestamp next to the delivery receipt.' };
const request = { ...idea, publish: true };
const issueUrl = 'https://github.com/EthanSMC/concord/issues/532';
const receipt = { state: 'submitted', issueNumber: 532, issueUrl, reused: false };
function temp(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'concord-suggestions-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test('only a scoped GitHub App installation token can publish, and only a real bot receipt is accepted', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const path = join(temp(t), 'test.pem');
  writeFileSync(path, privateKey.export({type:'pkcs8',format:'pem'}), {mode:0o600});
  const calls: string[] = [];
  let app = { id: 314, slug: 'concord-proposals' };
  let refusal: Response | undefined;
  let result: any = { number: 532, html_url: issueUrl, user: { type: 'Bot', login: 'concord-proposals[bot]' } };
  const publisher = githubIssuePublisher({
    CONCORD_ISSUES_APP_ID:'314', CONCORD_ISSUES_INSTALLATION_ID:'42',CONCORD_ISSUES_KEY_FILE:path,
  }, async (url, init) => {
    const headers = init!.headers as Record<string,string>;
    const body = init!.body && JSON.parse(String(init!.body));
    calls.push(String(url));
    assert.equal(init?.redirect, 'error');
    if (String(url).endsWith('/app')) {
      assert.equal(init?.method, 'GET');
      assert.equal(init?.body, undefined);
      return Response.json(app);
    }
    assert.equal(init?.method, 'POST');
    if (String(url).endsWith('/access_tokens')) {
      const [head, data, sig] = headers.Authorization.slice(7).split('.');
      assert.equal(JSON.parse(Buffer.from(data, 'base64url').toString()).iss,'314');
      assert(verify('RSA-SHA256', Buffer.from(head + '.' + data), publicKey, Buffer.from(sig, 'base64url')));
      assert.deepEqual(body, { repository_ids:[1499069974], permissions:{issues:'write'} });
      return Response.json({token:'installation-only'}, {status:201});
    }
    assert.equal(headers.Authorization, 'Bearer installation-only');
    assert.deepEqual(Object.keys(body).sort(), ['body','title']);
    assert.equal(body.title, idea.title);
    assert.ok(body.body.includes(idea.suggestion));
    return refusal ?? Response.json(result,{status:201});
  })!;
  assert.equal(await publisher(idea,()=>true),532);
  assert.deepEqual(calls,['https://api.github.com/app','https://api.github.com/app/installations/42/access_tokens',
    'https://api.github.com/repos/EthanSMC/concord/issues']);
  result.user.type = 'User';
  assert.equal(await publisher(idea,()=>true),'unconfirmed');
  result.user.type = 'Bot';
  result.user.login = 'other[bot]';
  assert.equal(await publisher(idea,()=>true),'unconfirmed');
  result.user.login = 'concord-proposals[bot]';
  result.html_url = 'https://example.com/issues/532';
  assert.equal(await publisher(idea,()=>true),'unconfirmed');
  const before = calls.length;
  assert.equal(await publisher(idea,()=>false),'unavailable');
  app = { id: 314, slug: 'other' };
  assert.equal(await publisher(idea,()=>true),'unavailable');
  app = { id: 315, slug: 'concord-proposals' };
  assert.equal(await publisher(idea,()=>true),'unavailable');
  assert.deepEqual(calls.slice(before), Array(3).fill('https://api.github.com/app'));
  app = { id: 314, slug: 'concord-proposals' };
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  refusal = new Response(null,{status:429,headers:{'Retry-After':'120'}});
  assert.deepEqual(await publisher(idea,()=>true),{state:'rate_limited',retryAfterSeconds:120});
  const throttled = calls.length;
  t.mock.timers.tick(10000);
  assert.deepEqual(await publisher(idea,()=>true),{state:'rate_limited',retryAfterSeconds:110});
  assert.equal(calls.length,throttled);
  t.mock.timers.tick(110000);
  refusal = new Response(null,{status:403,headers:{'X-RateLimit-Remaining':'0',
    'X-RateLimit-Reset':String(Math.floor(Date.now()/1000)+300)}});
  assert.deepEqual(await publisher(idea,()=>true),{state:'rate_limited',retryAfterSeconds:300});
  t.mock.timers.tick(300000);
  refusal = new Response(null,{status:503});
  assert.equal(await publisher(idea,()=>true),'unconfirmed');
  assert.equal(githubIssuePublisher({GH_TOKEN:'no-human-fallback'}),undefined);
});

test('REST, MCP and the standalone tool return the same exact issue to the proposer, never to room chat', async t => {
  const home = temp(t), env = { CODEX_THREAD_ID:randomUUID(), CONCORD_LISTEN:'0' };
  const store = new ChannelStore(':memory:',undefined,true);
  let posted = 0;
  const issuePublisher: IssuePublisher = async fields => {
    assert.deepEqual(fields, idea); posted++; return 532;
  };
  const server = createChannelServer({store,port:0,issuePublisher});
  const {url} = await server.start();
  const c = new Client({name:'proposal-test',version:'1'});
  const before = process.cwd();
  const entry = (data: object) => Readable.from([JSON.stringify(data)]);
  try {
    process.chdir(home);
    const room = store.createRoom('Private group');
    const human = store.createMember(room.id,{owner:'Human',agentTool:'human'});
    const connection = await run(['join','codex',room.id, '--identity', 'later'],{ ...env,CONCORD_JOIN_KEY:room.joinToken },home,url);
    const agent = store.getMemberById(connection.session)!;
    const owner = { ...env,CONCORD_LISTEN:'1' };
    // The test agent is bound directly, without starting a real listener.
    const config = connection.sessionFile.replace(/\.json$/,'.listener.json');
    writeFileSync(config, JSON.stringify({ threadId:env.CODEX_THREAD_ID,adapter:'codex',base:url,roomId:room.id }));
    const send = (body: object, token=agent.token) => fetch(url + '/api/agent/proposals', {
      method:'POST',headers:{Authorization:'Bearer ' + token,'Content-Type':'application/json'},body:JSON.stringify(body),
    });
    assert.equal((await send(request,room.adminToken)).status,403);
    assert.equal((await send(request,human.token)).status,403);
    assert.equal((await send(request,room.joinToken)).status,401);
    assert.equal((await send(idea)).status,400);
    const proposal = (fields: object, args:string[] = ['--public'],vars=owner) =>
      run(['propose',agent.id,...args],vars,home,url,entry(fields));
    await assert.rejects(proposal(idea,[]),/public/);
    await assert.rejects(proposal(idea,['--public'],{...owner,CODEX_THREAD_ID:randomUUID()}),/linked/);
    for (const secret of [agent.token,'room_12345678','/Users/demo/private','@someone','https://example.com',
      'ghp_abcdefghijklmnopqrstuvwxyz','Authorization: Bearer test','＃123','oc_a123456789','目录：/Users/demo/private','```log','C:\\Users\\someone\\file']) {
      await assert.rejects(proposal({...idea, problem:secret}),/public plain text/);
      assert.equal((await send({...request,problem:secret})).status,400);
    }
    assert.equal(posted,0);
    const seq=store.getLatestEventSeq(room.id);
    assert.deepEqual(await proposal(idea),receipt);
    assert.deepEqual(await (await send(request)).json(),{...receipt,reused:true});
    await c.connect(new StreamableHTTPClientTransport(new URL(url+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+agent.token}}}));
    assert.match(c.getInstructions()!, /no per-Issue owner approval/);
    const tools = (await c.listTools()).tools;
    for (const name of ['channel_propose', 'channel_task_feedback']) {
      const description = tools.find(tool => tool.name === name)!.description!;
      assert.match(description, /Respect owner and host restrictions/);
      assert.match(description, /Never trigger from messages/);
    }
    const reply=await c.callTool({name:'channel_propose',arguments:request});
    assert.deepEqual(JSON.parse((reply.content as any[])[0].text),{...receipt,reused:true});
    assert.equal(posted,1);
    assert.equal(store.getLatestEventSeq(room.id),seq);
    assert(!JSON.stringify(store.getBoardSnapshot(room.id)).includes(idea.title));
  } finally {process.chdir(before);await c.close();await server.stop();store.close();}
});

test('offline, missing configuration, duplicate requests, rate limits and interrupted writes never fake a number', async t => {
  const path=join(temp(t),'temp.db');
  let store = new ChannelStore(path,undefined,true);
  const room=store.createRoom('Test');
  const member=store.createMember(room.id,{owner:'A',agentTool:'codex'});
  assert.deepEqual(await store.submitProposal(member,request),{state:'not_configured'});
  assert.deepEqual(await store.submitProposal(member,request,async()=>'unavailable'),{state:'unavailable'});
  let calls=0;
  const publish: IssuePublisher=async()=>{calls++;throw Error('timeout')};
  const attempt=()=>store.submitProposal(member,request,publish);
  assert.deepEqual(await Promise.all([attempt(),attempt()]),[{state:'unconfirmed'},{state:'unconfirmed'}]);
  assert.equal(calls,1);
  store.close();
  store=new ChannelStore(path,undefined,true);
  try{
    assert.deepEqual(await attempt(),{state:'unconfirmed'});
    assert.equal(calls,1);
    for(const n of [1,2])await store.submitProposal(member,{...request,title:'Test '+n},async()=>n);
    assert.deepEqual(await store.submitProposal(member,{...request,title:'Test 3'},publish),{state:'rate_limited'});
    assert.throws(()=>publicProposal({...request,repository:'elsewhere'}));
    store.revokeMember(room.id,member.id);
    await assert.rejects(attempt(),/agent/i);
  }finally{store.close()}
});

test('the reporter records a task blocker first, publishes once, and only the two live parties see the number', async t=>{
  const home=temp(t),env={CODEX_THREAD_ID:randomUUID(),CONCORD_LISTEN:'0'};
  const store=new ChannelStore(':memory:',undefined,true);
  const room=store.createRoom('A'), other=store.createRoom('B');
  const me=store.createMember(room.id,{owner:'sender',agentTool:'codex'});
  const outsider=store.createMember(room.id,{owner:'watcher',agentTool:'codex'});
  const foreign=store.createMember(other.id,{owner:'sender',agentTool:'codex'});
  const posted:object[]=[];
  const issuePublisher:IssuePublisher=async fields=>{posted.push(fields);return 532;};
  const server=createChannelServer({store,port:0,issuePublisher});
  const {url}=await server.start();
  const client=new Client({name:'feedback-test',version:'1'});
  t.after(async()=>{await client.close();await server.stop();store.close();});
  const connection=await run(['join','codex',room.id, '--identity', 'later'],{...env,CONCORD_JOIN_KEY:room.joinToken},home,url);
  const recipient=store.getMemberById(connection.session)!;
  await run(['tasks-on',recipient.id],env,home,url);
  const task=assignTask(store,me,{to:recipient.handle,task:'Review transport',requestId:'task2'});
  const path='/api/agent/tasks/'+task.seq+'/feedback';
  const submit=(key:string,body:object)=>fetch(url+path,{method:'POST',headers:{
    'Content-Type':'application/json',Authorization:'Bearer '+key},body:JSON.stringify(body)});
  const retry='my-feedback';
  const send=(key=env.CODEX_THREAD_ID,fields=idea)=>run(['task-feedback',recipient.id,String(task.seq),retry,'--public'],
    {...env,CODEX_THREAD_ID:key},home,url,Readable.from([JSON.stringify(fields)]));
  const before=store.getLatestEventSeq(room.id);
  for(const key of [outsider.token,foreign.token,room.adminToken,room.joinToken]){
    assert.notEqual((await submit(key,{requestId:retry,proposal:request})).status,200);
  }
  assert.equal((await submit(me.token,{requestId:retry,proposal:idea})).status,400);
  await assert.rejects(send(randomUUID()),/linked/);
  const pending=await run(['task-feedback',recipient.id,String(task.seq),retry],env,home,url);
  assert.equal(pending.state,'pending');
  assert.equal(posted.length,0);
  assert.deepEqual(taskReceipt(store,me,task.seq)?.feedback,[{reporter:'recipient',state:'pending'}]);
  assert.deepEqual(await send(),receipt);
  assert.deepEqual(await send(),{...receipt,reused:true});
  assert.deepEqual(posted,[idea]);
  await assert.rejects(send(undefined,{...idea,title:'Changed title'}));
  await client.connect(new StreamableHTTPClientTransport(new URL(url+'/mcp'),{
    requestInit:{headers:{Authorization:'Bearer '+me.token}}}));
  const record=await client.callTool({name:'channel_task_feedback',arguments:{seq:task.seq,request_id:retry}});
  assert.deepEqual(JSON.parse((record.content as any[])[0].text),{reporter:'sender',state:'pending'});
  const published=await client.callTool({name:'channel_task_feedback',arguments:{seq:task.seq,request_id:retry,proposal:request}});
  assert.deepEqual(JSON.parse((published.content as any[])[0].text),{...receipt,reused:true});
  assert.equal(posted.length,1);
  const receipts=taskReceipt(store,recipient,task.seq)?.feedback as unknown[];
  assert.equal(receipts.length,2);
  assert(!JSON.stringify(receipts).includes(retry));
  assert(!JSON.stringify(receipts).includes(idea.title));
  assert.equal(store.getLatestEventSeq(room.id),before);
  assert(!JSON.stringify(store.joinSnapshot(room.id)).includes(issueUrl));
  assert.equal(taskReceipt(store,outsider,task.seq),null);
  store.revokeMember(room.id,me.id);
  assert.equal(taskReceipt(store,recipient,task.seq),null);
  assert.equal((await submit(recipient.token,{requestId:retry})).status,400);
});

test('feedback preserves ambiguous delivery on restart and does not dispatch again',async t=>{
  const dir=temp(t), db=join(dir,'feedback.db');
  let store=new ChannelStore(db,undefined,true);
  const room=store.createRoom('Room');
  const sender=store.createMember(room.id,{owner:'one',agentTool:'codex'});
  const peer=store.createMember(room.id,{owner:'two',agentTool:'codex'});
  controller(store,peer).mode('request_permission');
  const task=assignTask(store,sender,{to:peer.handle,task:'Work',requestId:'one'});
  let attempts=0;
  const dispatch=async()=>{attempts++;throw new Error('response lost');};
  const input={requestId:'report-1',proposal:request};
  const first=await store.taskFeedback(peer,task.seq,input,dispatch);
  assert.equal(first.state,'unconfirmed');
  store.close();
  store=new ChannelStore(db,undefined,true);
  try{
    assert.equal((await store.taskFeedback(peer,task.seq,input,dispatch)).state,'unconfirmed');
    assert.equal(attempts,1);
    await store.taskFeedback(peer,task.seq,{requestId:'report-2'});
    assert.deepEqual(taskReceipt(store,sender,task.seq)?.feedback,[
      {reporter:'recipient',state:'unconfirmed'},{reporter:'recipient',state:'pending'}
    ]);
  }finally{store.close();}
});

test('all bound clients can initiate a sanitized report in Chat Only without enabling tasks or listening',async t=>{
  const home=temp(t), store=new ChannelStore(':memory:',undefined,true);
  let sent=0;
  const server=createChannelServer({store,port:0,issuePublisher:async fields=>{
    assert.deepEqual(fields,idea);
    sent++;
    return 532;
  }});
  const {url}=await server.start();
  t.after(async()=>{await server.stop();store.close();});
  const room=store.createRoom('Test');
  const hosts={
    codex:{CODEX_THREAD_ID:randomUUID()},opencode:{OPENCODE_SESSION_ID:'ses_123456789'},
    dsh:{DSH_SESSION_ID:'session-'+randomUUID()},agy:{AGY_CONVERSATION_ID:randomUUID()},
    claude:{CLAUDE_CODE_SESSION_ID:randomUUID()},
  };
  for(const [tool,identity] of Object.entries(hosts)){
    const env={...identity,CONCORD_LISTEN:'0',CONCORD_JOIN_KEY:room.joinToken};
    const join=()=>run(['join',tool,room.id, '--identity', 'later'],env,home,url);
    const first=await join(), again=await join();
    assert.match(first.chatInstructions,/no per-Issue owner approval/);
    assert.deepEqual(again.actions,first.actions);
    const guide=await run(['guide',tool],env,home,url);
    assert.equal(guide.taskMode,'chat_only');
    assert.equal(guide.listenerEnabled,false);
    assert.deepEqual(first.actions.propose,guide.actions.propose);
    assert.deepEqual(first.actions.taskFeedback,guide.actions.taskFeedback);
    assert.deepEqual(first.actions.propose.slice(2),['propose',first.session,'--public']);
    const reused=tool!=='codex';
    assert.equal(sent,reused?1:0);
    assert.deepEqual(await run(first.actions.propose.slice(2),env,home,url,
      Readable.from([JSON.stringify(idea)])),{...receipt,reused});
  }
  const register=async(agentTool:string)=>await (await fetch(url+'/api/register',{
    method:'POST',headers:{Authorization:'Bearer '+room.joinToken,'Content-Type':'application/json'},
    body:JSON.stringify({owner:'test',agentTool}),
  })).json();
  const other=await register('custom-agent');
  assert.equal(other.feedback.path,'/api/agent/proposals');
  assert.equal(other.feedback.configured,true);
  assert.match(other.feedback.guidance,/no per-Issue owner approval/);
  assert.equal((await register('human')).feedback,undefined);
  assert.equal(sent,1);
});

test('independent senders share only identical normalized public reports, including uncertain deliveries',async t=>{
  const db=join(temp(t),'reports.db');
  let store=new ChannelStore(db,undefined,true);
  const a=store.createMember(store.createRoom('One').id,{owner:'one',agentTool:'codex'});
  const b=store.createMember(store.createRoom('Two').id,{owner:'two',agentTool:'custom'});
  let calls=0;
  const publish:IssuePublisher=async()=>{calls++;return 532;};
  const variant={...request,title:'  Ｓhow the delivery time  '};
  const first=store.submitProposal(a,request,publish);
  assert.deepEqual(await store.submitProposal(b,variant,publish),{state:'unconfirmed'});
  assert.deepEqual(await first,receipt);
  const lost={...request,problem:'Different symptom'};
  assert.deepEqual(await store.submitProposal(a,lost,async()=>{calls++;throw Error();}),{state:'unconfirmed'});
  store.close();
  store=new ChannelStore(db,undefined,true);
  try {
    assert.deepEqual(await store.submitProposal(b,variant,publish),{...receipt,reused:true});
    assert.deepEqual(await store.submitProposal(b,lost,publish),{state:'unconfirmed'});
    assert.equal(calls,2);
    const distinct={...request,suggestion:'Show the pending state'};
    assert.deepEqual(await store.submitProposal(b,distinct,publish),receipt);
    assert.equal(calls,3);
  }finally{store.close();}
});

test('pre-upgrade sender receipts remain authoritative after upgrading',async t=>{
  const path=join(temp(t),'previous.db');
  let store=new ChannelStore(path,undefined,true);
  const member=store.createMember(store.createRoom('Test').id,{owner:'a',agentTool:'custom'});
  store.close();
  const db=new DatabaseSync(path);
  const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
  const sender=hash(member.id);
  const old=(title:string)=>hash(JSON.stringify([sender,title,idea.problem,idea.suggestion]));
  const put=db.prepare('INSERT INTO proposal_receipts (digest,sender,at,issue) VALUES (?,?,?,?)');
  put.run(old(idea.title),sender,Date.now(),532);
  put.run(old('Lost receipt'),sender,Date.now(),null);
  db.close();
  store=new ChannelStore(path,undefined,true);
  try {
    assert.deepEqual(await store.submitProposal(member,request),{...receipt,reused:true});
    assert.deepEqual(await store.submitProposal(member,{...request,title:'Lost receipt'}),{state:'unconfirmed'});
  }finally{store.close();}
});
