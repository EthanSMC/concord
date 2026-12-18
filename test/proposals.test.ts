import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, verify } from 'node:crypto';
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
  let result: any = { number: 532, html_url: issueUrl, user: { type: 'Bot', login: 'demo[bot]' } };
  const publisher = githubIssuePublisher({
    CONCORD_ISSUES_APP_ID:'314', CONCORD_ISSUES_INSTALLATION_ID:'42',CONCORD_ISSUES_KEY_FILE:path,
  }, async (url, init) => {
    const headers = init!.headers as Record<string,string>;
    const body = JSON.parse(String(init!.body));
    calls.push(String(url));
    assert.equal(init?.redirect, 'error');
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
    return Response.json(result,{status:201});
  })!;
  assert.equal(await publisher(idea,()=>true),532);
  assert.deepEqual(calls,['https://api.github.com/app/installations/42/access_tokens',
    'https://api.github.com/repos/EthanSMC/concord/issues']);
  result.user.type = 'User';
  assert.equal(await publisher(idea,()=>true),'unconfirmed');
  result.user.type = 'Bot';
  result.html_url = 'https://example.com/issues/532';
  assert.equal(await publisher(idea,()=>true),'unconfirmed');
  assert.equal(await publisher(idea,()=>false),'unavailable');
  assert.equal(calls.length,7);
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
    const connection = await run(['join','codex',room.id],{ ...env,CONCORD_JOIN_KEY:room.joinToken },home,url);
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
      'ghp_abcdefghijklmnopqrstuvwxyz','Authorization: Bearer test','＃123','C:\\Users\\someone\\file']) {
      await assert.rejects(proposal({...idea, problem:secret}),/public plain text/);
      assert.equal((await send({...request,problem:secret})).status,400);
    }
    assert.equal(posted,0);
    const seq=store.getLatestEventSeq(room.id);
    assert.deepEqual(await proposal(idea),receipt);
    assert.deepEqual(await (await send(request)).json(),{...receipt,reused:true});
    await c.connect(new StreamableHTTPClientTransport(new URL(url+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+agent.token}}}));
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
