import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { publicProposal, type IssuePublisher, type Proposal } from '../src/proposals.js';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';
import { run } from '../scripts/connect.mjs';

const path = '/api/public/proposals';
const fields = { title: 'Show invitation expiry', problem: 'I cannot tell whether an invite is still valid.',
  suggestion: 'Explain when to request a new invitation.' };
const request = { ...fields, publish: true };
const receipt = { state: 'submitted', issueNumber: 541, issueUrl: 'https://github.com/EthanSMC/concord/issues/541', reused: false };
const digest = (p: Proposal) => createHash('sha256').update(
  JSON.stringify(['concord-public-v2', p.title, p.problem, p.suggestion])).digest('hex');

function temp(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(),'public-feedback-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

async function fixture(t: TestContext, publish?: IssuePublisher, publicUrl?: string) {
  const home = temp(t), store = new ChannelStore(':memory:', undefined, true);
  const calls: object[] = [];
  const server = createChannelServer({ store, port: 0, publicUrl, issuePublisher: publish ?? (async (entry, authorized) => {
    if (!authorized()) return 'unavailable';
    calls.push(entry);
    return 541;
  }) });
  const { url } = await server.start();
  t.after(async () => { await server.stop(); store.close(); });
  const post = (body: object, route = path, headers: Record<string,string> = {}) => fetch(url + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const grant = async (entry = fields, headers = {}) => {
    const res = await post({ digest: digest(entry) }, path + '/proof', headers);
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.match(result.proof, /^[0-9a-f]{64}$/);
    assert.ok(result.expiresAt > Date.now() && result.expiresAt <= Date.now() + 120000);
    return result.proof as string;
  };
  const submit = (entry: object, env: object = {}, args = ['propose', '--public']) =>
    run(args, env, home, url, Readable.from([JSON.stringify(entry)]));
  return { home, store, calls, post, grant, submit, server, url };
}

test('a first-time Agent sends only a digest and its public fields, without creating local or room state', async t => {
  const { home, store, calls, submit, url } = await fixture(t);
  const room = store.createRoom('Private room');
  const agent = store.createMember(room.id, { owner: 'One', agentTool: 'codex' });
  const before = store.joinSnapshot(room.id);
  const guide = await run(['guide','codex'], {}, home, url);
  assert.equal(guide.state,'exact_session_required');
  assert.deepEqual(Object.keys(guide.actions), ['propose']);
  assert.deepEqual(guide.actions.propose.slice(2), ['propose', '--public']);
  const observed: any[] = [], original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (address: string, init: RequestInit) => {
    observed.push({ address, headers: init.headers, body: JSON.parse(String(init.body)), redirect: init.redirect });
    return original(address, init);
  });
  const env = { CODEX_THREAD_ID: randomUUID(), CONCORD_JOIN_KEY: room.joinToken, CONCORD_HUMAN_KEY: 'chuman_private',
    CONCORD_INVITE: 'https://invalid.local/private', GH_TOKEN: 'private', HOME: home };
  assert.deepEqual(await submit({ ...fields, title: '  Ｓhow invitation expiry  ' }, env, guide.actions.propose.slice(2)), receipt);
  assert.equal(observed.length,2);
  const proof = observed[1].body.proof;
  const headers = { 'Content-Type':'application/json' };
  assert.deepEqual(observed, [
    { address: url + path + '/proof', headers, body: {digest:digest(fields)}, redirect: 'error' },
    { address: url + path, headers, body: {...request,proof}, redirect: 'error' },
  ]);
  assert.deepEqual(calls,[fields]);
  assert.deepEqual(readdirSync(home),[]);
  assert.deepEqual(store.joinSnapshot(room.id),before);
  assert.deepEqual(await store.submitProposal(agent, request, async () => 999), {...receipt,reused:true});
  assert.deepEqual(await submit(fields), {...receipt,reused:true});
  assert.deepEqual(calls,[fields]);
});

test('plain text filters run before proof issuance and again at the server',async t => {
  const { submit, grant, post, calls, server } = await fixture(t);
  let requests = 0;
  server.httpServer.on('request', () => requests++);
  await assert.rejects(submit(fields,{},['propose']),/--public/);
  await assert.rejects(submit(fields,{},['propose','--public','other']),/--public/);
  await assert.rejects(submit({...fields, log: 'local'}),/Provide only/);
  for (const problem of ['@someone','room_12345678','chuman_12345678','entry_12345678','https://internal.example',
    '/Users/private/name','C:\\private\\src','Authorization: Bearer token','＃123','ghp_exampletoken',randomUUID(),
    'ses_example1234','项目保存在/Users/private/example','../private','src/private.ts','thread_id=internal',
    'Cookie: private','2026-12-20T01:12:14.231Z DEBUG input','Traceback (most recent call last)',
    'at run (connect.mjs:91:17)','hello\u2028private']) {
    await assert.rejects(submit({...fields, problem}),/public plain text/);
    assert.throws(()=>publicProposal({...request, problem}),/public, non-identifying/);
  }
  assert.equal(requests,0);
  const unsafe = { ...fields, problem: 'room_12345678' };
  const proof = await grant(unsafe);
  assert.equal((await post({...unsafe,proof,publish:true})).status,400);
  assert.equal((await post({...request,proof})).status,400);
  assert.deepEqual(calls,[]);
});

test('a proof cannot use another network, another body, browser credentials, member APIs, or MCP', async t => {
  const { post, grant, calls, store, url } = await fixture(t,undefined,'https://gateway.invalid');
  const room = store.createRoom('Private');
  const source = {'x-concord-ip':'192.0.2.5'};
  const proof = await grant(fields, source);
  const body = { ...request, proof };
  assert.equal((await post({digest:digest(fields), room:room.id},path+'/proof',source)).status,400);
  for (const extra of [{Authorization:'Bearer '+room.adminToken},{Cookie:'concord-human=private'},
    {Origin:'https://gateway.invalid'}, {'Content-Type':'text/plain'}]) {
    assert.equal((await post(body,path,{ ...source, ...extra })).status,403);
  }
  assert.equal((await post(body,path+'?key=private',source)).status,403);
  assert.equal((await post(body,path,{'x-concord-ip':'192.0.2.6'})).status,400);
  for (const input of [request,{...fields,proof},{...body,publish:false},{...body,title:'Changed'},
    {...body,session:'mem_123456'},{...body,repository:'elsewhere'}]) {
    assert.equal((await post(input,path,source)).status,400);
  }
  assert.deepEqual(await (await post({proof},path,source)).json(),{state:'unconfirmed'});
  const headers = {Authorization:'Bearer '+proof};
  for (const route of ['/api/agent/proposals','/api/messages','/api/tasks','/api/agent/tasks/1/feedback','/mcp']) {
    assert.equal((await post(request,route,headers)).status,401);
  }
  assert.equal((await fetch(url+'/api/board',{headers})).status,401);
  assert.equal(store.getMemberByToken(proof),null);
  assert.deepEqual(calls,[]);
  const accepted = await post(body,path,source);
  assert.equal(accepted.status,201);
  assert.deepEqual(await accepted.json(),receipt);
  assert.equal((await post(body,path,source)).status,400);
  assert.deepEqual(await (await post({proof},path,source)).json(),{...receipt,reused:true});
  assert.deepEqual(calls,[fields]);
});

test('a lost HTTP response triggers one receipt check without a second publish flag or text', async t => {
  const { submit, calls } = await fixture(t);
  const original = globalThis.fetch, payloads: any[] = [];
  t.mock.method(globalThis,'fetch',async (address:string,init:RequestInit) => {
    const data = JSON.parse(String(init.body));
    payloads.push(data);
    const response = await original(address,init);
    if (data.publish) { await response.json(); throw Error('response lost'); }
    return response;
  });
  assert.deepEqual(await submit(fields),{...receipt,reused:true});
  assert.deepEqual(payloads,[{digest:digest(fields)},{...request,proof:payloads[1].proof},{proof:payloads[1].proof}]);
  assert.deepEqual(calls,[fields]);
});

test('an ambiguous publisher remains unconfirmed across restarts, separate Agents and the member API', async t => {
  const dir = mkdtempSync(join(tmpdir(),'public-feedback-'));
  const file = join(dir,'service.db'), source = '192.0.2.30';
  let attempts = 0;
  const publisher:IssuePublisher = async () => { attempts++; throw Error('lost response'); };
  let store = new ChannelStore(file,undefined,true);
  // Node runs after hooks in registration order. On Windows unlinking an
  // open SQLite file fails. Close the final live instance before cleanup.
  let active: ChannelStore | DatabaseSync | undefined = store;
  t.after(() => {
    active?.close();
    rmSync(dir, {recursive:true, force:true, maxRetries:3});
  });
  const member = store.createMember(store.createRoom('One').id,{owner:'A',agentTool:'codex'});
  const proof = store.proposalProof(source,{digest:digest(fields)}).proof!;
  const first = store.submitPublicProposal(source,{...request,proof},publisher);
  assert.deepEqual(await store.submitProposal(member,request,publisher), {state:'unconfirmed'});
  await assert.rejects(store.submitPublicProposal(source,{...request,proof},publisher),/used/);
  assert.deepEqual(await first,{state:'unconfirmed'});
  store.close();
  active = undefined;
  const db = new DatabaseSync(file);
  active = db;
  const rows = db.prepare('SELECT * FROM proposal_receipts').all();
  assert.equal(rows.length,1);
  for (const value of [source,fields.title,proof,fields.problem,fields.suggestion,member.id]) {
    assert.ok(!JSON.stringify(rows).includes(value));
  }
  db.close();
  active = undefined;
  store = new ChannelStore(file,undefined,true);
  active = store;
  await assert.rejects(store.submitPublicProposal(source,{proof},publisher),/expired/);
  const next = store.proposalProof('192.0.2.31',{digest:digest(fields)}).proof;
  assert.deepEqual(await store.submitPublicProposal('192.0.2.31',{...request,proof:next},publisher),{state:'unconfirmed'});
  assert.equal(attempts,1);
});

test('expired, guessed or missing proofs cannot initiate a publication or reveal any receipt',async t=>{
  const { store } = await fixture(t);
  const source = '192.0.2.40';
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {proof} = store.proposalProof(source,{digest:digest(fields)});
  t.mock.timers.tick(120000);
  let calls = 0;
  for (const body of [{...request,proof},{proof},{...request,proof:'0'.repeat(64)},request]) {
    await assert.rejects(store.submitPublicProposal(source,body,async()=>++calls),/expired/);
  }
  assert.equal(calls,0);
});

test('rate limits include an actionable delay and reserve capacity for members',async t=>{
  const { submit, post, grant, calls, store } = await fixture(t);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  for (let i=0;i<3;i++) assert.deepEqual(await submit({...fields,title:'Problem '+i}),receipt);
  const fourth = {...fields,title:'Problem four'};
  // A directly connected client cannot rotate sources with proxy headers.
  const forged = {'x-concord-ip':'192.0.2.3','x-forwarded-for':'192.0.2.7'};
  const proof = await grant(fourth,forged);
  const limited = await post({...fourth,publish:true,proof},path,forged);
  assert.equal(limited.status,429);
  assert.equal(limited.headers.get('Retry-After'),'3600');
  assert.deepEqual(await limited.json(),{state:'rate_limited',retryAfterSeconds:3600});
  assert.deepEqual(await submit(fourth),{state:'rate_limited',retryAfterSeconds:3600});
  assert.deepEqual(await submit(fourth),{state:'rate_limited',retryAfterSeconds:60});
  assert.equal(calls.length,3);
  t.mock.timers.tick(3600000);
  assert.deepEqual(await submit(fourth),receipt);
  const publish = async () => 541;
  for (let i=1;i<=10;i++) {
    const source = '192.0.2.'+i, data = {...fields,title:'Outside '+i};
    const {proof} = store.proposalProof(source,{digest:digest(data)});
    const result = await store.submitPublicProposal(source,{...data,publish:true,proof},publish);
    assert.deepEqual(result,i===10?{state:'rate_limited',retryAfterSeconds:3600}:receipt);
  }
  const room = store.createRoom('One');
  for(let i=1;i<=11;i++) {
    const member = store.createMember(room.id,{owner:'Member '+i,agentTool:'codex'});
    const result = await store.submitProposal(member,{...request,title:'Inside '+i},publish);
    assert.deepEqual(result,i===11?{state:'rate_limited'}:receipt);
  }
});

test('invalid receipts, inaccessible checks and publisher errors never imply success or trigger a resend',async t=>{
  const {submit, calls} = await fixture(t);
  let attempts = 0, checks = 0;
  const original = globalThis.fetch;
  t.mock.method(globalThis,'fetch',async (address:string,init:RequestInit)=>{
    const data = JSON.parse(String(init.body));
    if (data.publish) {
      attempts++;
      return Response.json({...receipt,issueUrl:'https://other.invalid/issues/541'});
    }
    if(data.proof) { checks++; return Response.json({state:'rate_limited'},{status:429}); }
    return original(address,init);
  });
  assert.deepEqual(await submit(fields),{state:'unconfirmed'});
  assert.equal(attempts,1);
  assert.equal(checks,1);
  assert.equal(calls.length,0);
});

test('missing configuration and explicit upstream refusals stay retryable without a fabricated number',async t=>{
  const store = new ChannelStore(':memory:',undefined,true);
  t.after(()=>store.close());
  const source = '192.0.2.15';
  const attempt = (publish?:IssuePublisher) => {
    const {proof} = store.proposalProof(source,{digest:digest(fields)});
    return store.submitPublicProposal(source,{...request,proof},publish);
  };
  assert.deepEqual(await attempt(),{state:'not_configured'});
  assert.deepEqual(await attempt(async()=>'unavailable'),{state:'unavailable'});
  let calls = 0;
  const limited = {state:'rate_limited',retryAfterSeconds:90} as const;
  const app = async()=>++calls === 1 ? limited : 541;
  const { submit } = await fixture(t,app);
  assert.deepEqual(await submit(fields),limited);
  assert.equal(calls,1);
  assert.deepEqual(await submit(fields),receipt);
  assert.equal(calls,2);
});

test('the gateway groups IPv6 privacy addresses and recognizes IPv4-mapped spellings',async t=>{
  const {post,grant,calls} = await fixture(t,undefined,'https://gateway.invalid');
  const ip = (value:string) => ({'x-concord-ip':value});
  const proof = await grant(fields,ip('2001:db8:4::1'));
  assert.equal((await post({...request,proof},path,ip('2001:db8:5::1'))).status,400);
  assert.equal((await post({...request,proof},path,ip('2001:0DB8:4:0:1:2:3:4'))).status,201);
  const next = await grant(fields,ip('::ffff:192.0.2.90'));
  assert.equal((await post({...request,proof:next},path,ip('::ffff:192.0.2.91'))).status,400);
  assert.equal((await post({...request,proof:next},path,ip('192.0.2.90'))).status,200);
  assert.deepEqual(calls,[fields]);
});
