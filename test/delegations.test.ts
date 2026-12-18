import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { currentRelease } from '../src/release.js';
import { ChannelStore } from '../src/store.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { checkRelease, maxLifetime, type Delivery, type Inbox } from '../src/signing/protocol.js';
import { signingFixture, example, intercept } from './signing-fixture.js';

test('a new service connection recovers the same grant, queue, signed receipt and stop record', async t => {
  const f = await signingFixture(t);
  const grant = await f.grant();
  const first = await f.submit(grant.id);
  const db = join(f.root, 'room.db');
  const second = new ChannelStore(db, undefined, true);
  try {
    const rebooted = f.device(f.receiver, async <T>(input:Record<string, unknown>) =>
      second.delegations.handle(f.receiver,f.url,input) as T);
    assert.deepEqual(await rebooted.receive(f.signer), [{seq:first.seq,state:'signed'}]);
    assert((await f.mbp.result(first.seq)).verified);
    assert((await f.mbp.submit(first.nonce)).reused);
    assert.equal(second.delegations.revoke(f.room.id,f.owner.id,grant.id).state,'revoking');
  } finally { second.close(); }
  assert.deepEqual(await f.mini.receive(f.signer),[{state:'revoked'}]);
  const last = new ChannelStore(db, undefined, true);
  try {
    const listed = last.delegations.forController(f.room.id,f.owner.id).delegations;
    assert.equal(listed[0].state,'revoked');
    assert.ok(listed[0].acknowledgedAt && listed[0].stoppedAt);
    assert.equal(f.metrics.signatures,1);
  } finally { last.close(); }
});

test('one receiver approval survives restart, two signed Tasks verify, retries reuse, controller stops and mini acknowledges', async t => {
  const f = await signingFixture(t);
  const { mbp, mini, receiver, sender, owner, metrics, signer, web, grant, submit, revoke, store, room } = f;
  const r = await grant();
  const again = await mbp.retryRequest(r.id);
  assert.equal(again.fingerprint, r.fingerprint);
  assert.equal((await mini.list()).delegations[0].state, 'active');
  const one = await submit(r.id);
  const first = await mini.receive(signer);
  assert.deepEqual(first, [{ seq: one.seq, state: 'signed' }]);
  const result = await mbp.result(one.seq);
  assert.equal(result.verified, true);
  checkRelease(f.key, example(1), result.manifest!.signature);
  assert.equal((await mbp.submit(one.nonce)).reused, true);
  assert.deepEqual(await mini.receive(signer), []);
  const receiverRestart = f.device(receiver);
  const two = await submit(r.id, example(2));
  assert.equal((await receiverRestart.receive(signer))[0].state, 'signed');
  assert.equal((await f.device(sender).result(two.seq)).verified, true);
  assert.deepEqual(metrics, { reviews: 2, signatures: 2, approvals: 1 });
  const queued = await submit(r.id, example(3));
  const spare = await mbp.prepare(r.id, example(4));
  const panel = await (await web('delegations')).json();
  assert.equal(panel.controller, owner.id);
  assert.equal(panel.delegations.length, 1);
  assert.equal(panel.delegations[0].state, 'active');
  assert.equal((await (await revoke(r.id)).json()).state, 'revoking');
  assert.equal((await (await revoke(r.id)).json()).state, 'revoking');
  await assert.rejects(mbp.submit(spare.data.nonce), /delegation_inactive/);
  await assert.rejects(mbp.prepare(r.id, example(5)), /delegation_inactive/);
  assert.deepEqual(await receiverRestart.receive(signer), [{ state: 'revoked' }]);
  assert.equal((await mbp.result(queued.seq)).reason, 'revoked');
  assert.equal((await (await web('delegations')).json()).delegations[0].state, 'revoked');
  assert.equal((await (await revoke(r.id)).json()).state, 'revoked');
  assert.deepEqual(await mbp.result(one.seq), result);
  assert.equal(metrics.signatures, 2);
  assert.deepEqual(store.taskPage(room.id).tasks.map(t => t.status), ['task_blocked','task_done','task_done']);
  const publicData = JSON.stringify([store.joinSnapshot(room.id), store.taskPage(room.id),
    store.listEventsSince(room.id, 0, 100), store.agentBrief(sender)]);
  for (const value of [r.id, r.requestKey, r.fingerprint, result.manifest!.signature,
    example(1).clientSha256, one.nonce, f.key, owner.id]) assert(!publicData.includes(value));
});

test('pre-approval, wrong device, spoofed key and unrelated credentials cannot grant or use signing', async t => {
  const f = await signingFixture(t);
  const { mbp, mini, sender, receiver, owner, room, web, rpc, stranger } = f;
  await assert.rejects(mbp.request(receiver.id, maxLifetime + 1));
  const r = await mbp.request(receiver.id, 600_000);
  await assert.rejects(mbp.prepare(r.id, example(1)),/delegation_inactive/);
  await assert.rejects(mini.approve(r.id, '0'.repeat(64), owner.id), /fingerprint_mismatch/);
  await assert.rejects(mbp.approve(r.id, r.fingerprint, owner.id), /wrong_identity/);
  await assert.rejects(rpc(stranger)({action:'inspect',id:r.id}), /not_found/);
  for (const token of [room.adminToken, f.linked.token, room.joinToken, owner.key]) {
    const res = await web('agent/delegations', {Authorization:'Bearer '+token}, {action:'list'});
    assert.ok([401,403].includes(res.status));
  }
  await mini.approve(r.id, r.fingerprint, owner.id);
  assert.deepEqual((await (await web('delegations', f.adminAuth)).json()).delegations, []);
  assert.equal((await f.revoke(r.id, f.adminAuth)).status, 404);
  assert.equal((await web('delegations/'+r.id+'/revoke', {...f.ownerAuth,Origin:'https://evil.invalid'}, {confirm:r.id})).status,403);
  assert.equal((await web('delegations/'+r.id+'/revoke', f.ownerAuth, {confirm:'other'})).status,403);
  assert.equal((await web('delegations',{Authorization:'Bearer '+room.adminToken})).status,403);
  const p=await mbp.prepare(r.id,example(1));
  for(const data of [{...p.data, version:'1.9.9'},{...p.data,commit:'0'.repeat(40)},
    {...p.data, command:'run'},{...p.data,repo:'another'},{...p.data,nonce:'1'.repeat(32)}]) {
    await assert.rejects(rpc(sender)({action:'submit',packet:{...p,data}}),/invalid_/);
  }
  await assert.rejects(rpc(stranger)({action:'submit',packet:p}), /not_found/);
  const {seq}=await mbp.submit(p.data.nonce);
  await assert.rejects(rpc(stranger)({action:'result',seq}), /not_found/);
  const impostor=f.device(receiver, rpc(receiver), 'no-consent-here');
  assert.deepEqual(await impostor.receive(f.signer), [{seq,state:'not_approved'}]);
  const path='agent/tasks/'+seq;
  for (const action of ['accept','finish','block']) {
    const reply = await web(path,{Authorization:'Bearer '+receiver.token},{action,result:'pretend'});
    assert.equal(reply.status,404);
  }
  assert.equal(f.metrics.signatures,0);
});

test('revocation during slow verification wins before the final online permit', async t => {
  const f=await signingFixture(t);
  const r=await f.grant();
  const {seq}=await f.submit(r.id);
  const outcome = await f.mini.receive({...f.signer,verifyCandidate:async()=>{
    assert.equal((await f.revoke(r.id)).status,200);
  }});
  assert.deepEqual(outcome,[{seq,state:'delegation_inactive'}]);
  assert.equal(f.metrics.signatures,0);
  assert.deepEqual(await f.mini.receive(f.signer), [{state:'revoked'}]);
  assert.equal((await f.mbp.result(seq)).state,'blocked');
});

test('no online permit means no signature, no stale permits after local stop', async t=>{
  const f=await signingFixture(t);
  const {id}=await f.grant();
  const {seq}=await f.submit(id);
  const api=f.rpc(f.receiver);
  const before=await api<Inbox>({action:'inbox'});
  let attempted=0;
  const broken=f.device(f.receiver,intercept(api,input=>{
    if(input.action==='decision'){ attempted++; return Promise.reject(Error('disconnected')); }
  }));
  assert.deepEqual(await broken.receive(f.signer),[{seq,state:'unconfirmed'}]);
  assert.equal(attempted,1);
  await f.revoke(id);
  await f.mini.receive(f.signer);
  const stale=f.device(f.receiver,intercept(api,input=>input.action==='inbox'?Promise.resolve(before):undefined));
  assert.deepEqual(await stale.receive(f.signer),[{seq,state:'revoked'}]);
  assert.equal(f.metrics.signatures,0);
});

test('a lost signature response is replayed from the durable receipt, never by signing again', async t=>{
  const f=await signingFixture(t);
  const r=await f.grant();
  const {seq}=await f.submit(r.id);
  const broken=f.device(f.receiver,intercept(f.rpc(f.receiver),input=>{
    if(input.packet?.data?.action==='finish')return Promise.reject(Error('outage'));
  }));
  assert.deepEqual(await broken.receive(f.signer),[{seq,state:'unconfirmed'}]);
  assert.equal(f.metrics.signatures,1);
  assert.deepEqual(await f.mini.receive(f.signer),[{seq,state:'signed'}]);
  assert.equal((await f.mbp.result(seq)).verified,true);
  assert.equal(f.metrics.signatures,1);
  const raw=await f.rpc(f.sender)<Delivery>({action:'result',seq});
  raw.receipt!.data.result=Buffer.alloc(64).toString('base64');
  const liedTo=f.device(f.sender,intercept(f.rpc(f.sender),()=>Promise.resolve(raw)));
  await assert.rejects(liedTo.result(seq), /invalid_signature/);
});

test('MCP can submit a locally signed request and read the exact result, with no private approval operation', async t=>{
  const f=await signingFixture(t);
  const c=new Client({name:'requester',version:'1'});
  try{
    await c.connect(new StreamableHTTPClientTransport(new URL(f.url+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+f.sender.token}}}));
    const use=async(args:Record<string,unknown>)=>c.callTool({name:'channel_delegation',arguments:args});
    const call=async(args:Record<string,unknown>)=>{
      const reply=await use(args);
      assert.ok(!reply.isError, JSON.stringify(reply.content));
      return JSON.parse((reply.content as any[])[0].text);
    };
    const mbp=f.device(f.sender,call);
    const r=await mbp.request(f.receiver.id,900000);
    assert.equal((await mbp.list()).delegations[0].state,'pending');
    assert.ok((await use({action:'approve',id:r.id})).isError);
    await f.mini.approve(r.id,r.fingerprint,f.owner.id);
    const p=await mbp.prepare(r.id,example(1));
    const {seq}=await mbp.submit(p.data.nonce);
    await f.mini.receive(f.signer);
    assert.equal((await mbp.result(seq)).verified,true);
  }finally{await c.close()}
});

test('the first human room picker response includes work and the hosted panel leaves the signed bundle untouched', async t => {
  const f = await signingFixture(t);
  await f.grant();
  const board = await (await f.web('board')).json();
  assert.equal(board.overview.agents.length, 3);
  assert.ok(!JSON.stringify(board).includes('dlg_'));
  const html=await (await fetch(f.url)).text();
  assert.match(html,/委托授权/);
  assert.match(html,/确认撤销/);
  const scriptBlocks=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptBlocks.length >= 2);
  for(const [,script] of scriptBlocks) new Function(script);
  const update=await f.web('client-update',{Authorization:'Bearer '+f.sender.token});
  const manifest = JSON.parse(readFileSync(new URL('../client-release.json', import.meta.url),'utf8'));
  if (manifest.version !== currentRelease.id) {
    assert.equal(update.status,503);
    assert.equal((await update.json()).error,'Signed client update unavailable.');
  } else {
    assert.equal(update.status,200);
    assert.doesNotMatch((await update.json()).panel,/确认撤销/);
  }
});

test('stale, unreviewed and conflicting versions cannot use the release key',async t=>{
  const f=await signingFixture(t);
  const r=await f.grant();
  const a=await f.submit(r.id);
  await f.mini.receive({ ...f.signer, verifyCandidate:async()=>{throw Error('CI unavailable')} });
  assert.equal((await f.mbp.result(a.seq)).reason,'verification_failed');
  assert.equal(f.metrics.signatures,0);
  await f.submit(r.id,example(2));
  await f.mini.receive(f.signer);
  const conflict=await f.submit(r.id,{...example(3),version:example(2).version});
  await f.mini.receive(f.signer);
  assert.equal((await f.mbp.result(conflict.seq)).reason,'version_conflict');
  const exp=await f.submit(r.id,example(4));
  const before=Date.now;
  try{
    Date.now=()=>r.expiresAt+1;
    await f.mini.receive(f.signer);
    assert.equal((await f.mbp.result(exp.seq)).reason,'expired');
    assert.equal((await f.mbp.list()).delegations[0].state,'expired');
  }finally{Date.now=before}
  assert.equal(f.metrics.signatures,1);
});

test('relinking to another repository and back permanently stops old grants and previously queued requests',async t=>{
  const f=await signingFixture(t);
  const r=await f.grant();
  const task=await f.submit(r.id);
  f.store.updateRoom(f.room.id,{repoUrl:'https://github.com/another/repo'});
  f.store.updateRoom(f.room.id,{repoUrl:f.room.repoUrl});
  assert.equal((await f.mbp.inspect(r.id)).state,'revoking');
  await f.mini.receive(f.signer);
  assert.equal((await f.mbp.result(task.seq)).reason,'revoked');
  assert.equal(f.metrics.signatures,0);
});

test('removing a sender or the bound human stops queued tasks',async t=>{
  for(const actor of ['sender','linked'] as const){
    const f=await signingFixture(t);
    const r=await f.grant();
    await f.submit(r.id);
    f.store.revokeMember(f.room.id,f[actor].id);
    assert.equal((await f.mini.list()).delegations[0].state,'revoking');
    await f.mini.receive(f.signer);
    assert.equal((await f.mini.list()).delegations[0].state,'revoked');
    assert.equal(f.metrics.signatures,0);
  }
});

test('only the signed inbox handles delegation tasks, concurrent local workers cannot double-sign',async t=>{
  const f=await signingFixture(t);
  const r=await f.grant();
  const before=f.store.getLatestEventSeq(f.room.id);
  const job=await f.submit(r.id);
  const abort=new AbortController();
  const wait=f.store.waitForEvents(f.receiver,{
    sinceSeq:before,onlyForMe:true,mentionsOnly:true,includeAssignments:true,includeReceipts:true,
    includeTextAssignments:true,timeoutSeconds:1,signal:abort.signal,
  });
  abort.abort();
  assert.deepEqual((await wait).events,[]);
  const d=f.device(f.receiver);
  await Promise.all([f.mini.receive(f.signer),d.receive(f.signer)]);
  assert.equal(f.metrics.signatures,1);
  assert.equal((await f.mbp.result(job.seq)).verified,true);
  const list=f.store.taskPage(f.room.id);
  assert.equal(list.tasks.length,1);
  assert.deepEqual(list.tasks[0].updates.map(m=>m.kind),['task_accepted','task_done']);
});

test('a delayed online permit cannot sign after a different receiver process acknowledged revocation', async t => {
  const f = await signingFixture(t);
  const r = await f.grant();
  const job = await f.submit(r.id);
  const real = f.rpc(f.receiver);
  const worker = f.device(f.receiver,intercept(real,input => {
    if (input.packet?.data?.action === 'claim') return (async () => {
      const permitted = await real(input);
      assert.equal((await f.revoke(r.id)).status, 200);
      assert.deepEqual(await f.mini.receive(f.signer), [{state:'revoked'}]);
      return permitted;
    })();
  }));
  assert.deepEqual(await worker.receive(f.signer), [{seq:job.seq,state:'revoked'}]);
  assert.equal(f.metrics.signatures,0);
  assert.equal((await f.mbp.result(job.seq)).state,'blocked');
});

test('a timeout at the final check, or a replay under a different task ID, cannot lead to signing',async t => {
  const f = await signingFixture(t);
  const r = await f.grant();
  const job = await f.submit(r.id);
  const real = f.rpc(f.receiver);
  const incoming = await real<Inbox>({action:'inbox'});
  const clock = Date.now;
  try {
    const slow = f.device(f.receiver,intercept(real,input => {
      if (input.packet?.data?.action==='claim') return real(input).then(permit=>{
        Date.now = () => clock()+45_000;
        return permit;
      });
    }));
    assert.equal((await slow.receive(f.signer))[0].state,'blocked');
  } finally { Date.now = clock; }
  assert.equal((await f.mbp.result(job.seq)).reason,'expired');
  incoming.tasks[0].seq++;
  const replay = f.device(f.receiver,intercept(real,input =>
    input.action==='inbox' ? Promise.resolve(incoming) : undefined));
  assert.equal((await replay.receive(f.signer))[0].state,'request_conflict');
  assert.equal(f.metrics.signatures,0);
});

test('the same authority cannot be approved for a different controller or transplanted across rooms', async t => {
  const f = await signingFixture(t);
  const r = await f.grant();
  const grant = await f.mini.inspect(r.id);
  await assert.rejects(f.mini.approve(r.id,r.fingerprint,f.admin.id), /not_approved/);
  const otherRoom = f.store.createRoom('Other', f.room.repoUrl);
  const other = f.store.createMember(otherRoom.id,{owner:'mini',agentTool:'codex'});
  assert.deepEqual((await f.rpc(other)<{delegations:unknown[]}>({action:'list'})).delegations,[]);
  await assert.rejects(f.rpc(other)({action:'inspect',id:r.id}),/not_found/);
  await assert.rejects(f.rpc(other)({action:'approve',controller:f.owner.id,packet:grant.approval}), /not_found/);
  await assert.rejects(f.rpc(f.sender)({action:'approve',controller:f.owner.id,packet:grant.approval}), /not_found/);
  await assert.rejects(f.rpc(f.receiver)({action:'approve',controller:f.admin.id,packet:grant.approval}), /wrong_controller/);
  assert.equal((await f.mini.list()).delegations[0].state,'active');
});

test('the receipt path rejects a substituted signing key and a bogus receiver decision',async t=>{
  const f = await signingFixture(t);
  const r = await f.grant();
  const {seq}=await f.submit(r.id);
  const real=f.rpc(f.receiver);
  const tampered = f.device(f.receiver,intercept(real,input=>{
    if (input.packet?.data?.action==='block'){
      const forged=structuredClone(input);
      forged.packet.data.action='finish';
      forged.packet.data.result=Buffer.alloc(64).toString('base64');
      return real(forged);
    }
  }));
  const invalidKey={...f.signer,signManifest:()=>Buffer.alloc(64).toString('base64')};
  assert.equal((await tampered.receive(invalidKey))[0].state,'invalid_signature');
  assert.equal((await f.mbp.result(seq)).verified,false);
  assert.equal((await f.mini.receive(f.signer))[0].state,'blocked');
  assert.equal((await f.mbp.result(seq)).reason,'key_unavailable');
  assert.equal(f.metrics.signatures,0);
});
