import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../scripts/connect.mjs';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';

// Transport prerequisites only. This test never loads a DSH plugin or a real account.
async function setup(t: TestContext) {
  const store = new ChannelStore(':memory:', undefined, true);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const home = mkdtempSync(join(tmpdir(), 'dsh-transport-'));
  t.after(async () => {
    await server.stop();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const room = store.createRoom('Isolated');
  const mac = store.createMember(room.id, {owner:'qa',agentTool:'codex'});
  const env = { HOME: home, PATH: join(home,'unavailable'), DSH_SESSION_ID:'session-'+randomUUID(),
    CONCORD_AUTO_UPDATE:'0', CONCORD_OWNER:'desk' };
  const enter = (overrides: object = {}) => run(['join','dsh',room.id,'--identity','later'],
    {...env, CONCORD_JOIN_KEY:room.joinToken, ...overrides}, home, url);
  const member = await enter();
  const dsh = store.getMemberById(member.session)!;
  const cmd = (...args:string[]) => run(args,env,home,url);
  const api = (route: string, token=dsh.token, body?:object) => fetch(url+'/api/agent/'+route, {
    method:body?'POST':'GET', headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:body&&JSON.stringify(body), redirect:'error',signal:AbortSignal.timeout(5000),
  });
  const post = (body:string) => store.postMessage(room.id, {
    fromMemberId:mac.id, fromTool:mac.agentTool, fromHandle:mac.handle, body,
  });
  const seq = () => store.getLatestEventSeq(room.id);
  const poll = async (after:number) => {
    const result=await api('wait?mentions_only=true&timeout_seconds=1&since_seq='+after);
    assert.equal(result.status,200);
    return (await result.json()).events;
  };
  return {store,room,mac,dsh,enter,env,member,api,post,poll,seq,cmd};
}

test('DSH transport distinguishes failed first listen from opt-out without creating another member', async t => {
  const {enter,member,dsh,store,room,cmd}=await setup(t);
  assert.equal(member.listener.state,'unsupported');
  const pending=JSON.parse(readFileSync(member.sessionFile,'utf8'));
  assert.equal(pending.pendingBinding.adapter,'dsh');
  assert.equal(pending.pendingBinding.roomId,room.id);
  assert.equal((await cmd('guide','dsh')).session,dsh.id);
  assert.equal((await cmd('status',dsh.id)).state,'unsupported');
  const resumed=await enter();
  assert.equal(resumed.session,dsh.id);
  assert.equal(store.listPublicMembers(room.id).length,2);
  const optedOut=await enter({DSH_SESSION_ID:'session-'+randomUUID(),CONCORD_LISTEN:'0'});
  assert.equal(optedOut.listener.reason,'opted-out');
  const opted=JSON.parse(readFileSync(optedOut.sessionFile,'utf8'));
  assert(!opted.pendingBinding);
  assert.equal(opted.taskBinding.adapter,'dsh');
  assert.notEqual(optedOut.session,dsh.id);
  assert(!existsSync(member.sessionFile.replace(/\.json$/,'.pid')));
});

test('DSH mentions-only polling excludes actual assignments, unrelated chat and a different tool session', async t => {
  const {cmd,dsh,store,room,mac,post,poll,api,seq}=await setup(t);
  const other=store.createMember(room.id,{owner:'desk',agentTool:'dsh'});
  await cmd('task-mode',dsh.id,'full_access',mac.id);
  const before=await cmd('task-mode',dsh.id);
  assert.equal(before.mode,'full_access');
  const from=seq();
  const sent=await api('delegate',mac.token,{to:dsh.handle,task:'Synthetic task',requestId:'qa-'+randomUUID()});
  assert.equal(sent.status,201);
  const task=await sent.json();
  post('Ordinary update');
  post('@'+other.handle+' other DSH');
  post('@'+dsh.handle+'-like partial name');
  const exact=post('@'+dsh.handle+' reply to this single message');
  const target=seq();
  const rows=await poll(from);
  assert.deepEqual(rows.map((r:any)=>r.payload.message.id),[exact.id]);
  assert.equal((await api('mentions/'+target,other.token)).status,404);
  assert.equal((await api('mentions/'+task.seq)).status,404);
  assert.equal(store.assignmentStatus(dsh,task.message.id),'pending');
  const after=await cmd('task-mode',dsh.id);
  assert.equal(after.revision,before.revision);
  assert.equal(after.mode,before.mode);
  assert.deepEqual(after.trusted,before.trusted);
});

test('DSH delivery is distinct from a reply and rechecking a lost reply creates no second message', async t => {
  const {dsh,store,mac,room,api,post,poll,seq}=await setup(t);
  const since=seq();
  const msg=post('@'+dsh.handle+' once');
  const target=seq(),route='mentions/'+target;
  const [a,b]=await Promise.all([poll(since),poll(since)]);
  assert.equal(a[0].payload.message.id,msg.id);
  assert.equal(b[0].payload.message.id,msg.id);
  assert.equal((await api(route+'/queued',dsh.token,{})).status,200);
  const report=()=>store.deliveryReceipt(mac,msg.id)!.recipients.find(x=>x.memberId===dsh.id)!;
  assert.equal(report().replied,false);
  assert.equal(report().method,'queued');
  const answer=await api(route+'/reply',dsh.token,{body:'once'});
  assert.equal(answer.status,201);
  await answer.arrayBuffer();
  const lookup=await (await api(route)).json();
  assert.ok(lookup.replyId);
  assert.equal(report().replied,true);
  const retry=await api(route+'/reply',dsh.token,{body:'once'});
  assert.equal(retry.status,200);
  assert.deepEqual(await retry.json(),{duplicate:true,id:lookup.replyId});
  assert.equal(store.listMessages(room.id).filter(m=>m.replyTo===msg.id).length,1);
});

test('revoking a DSH member before the reply prevents an in-flight answer', async t => {
  const {dsh,room,store,post,api,seq}=await setup(t);
  const msg=post('@'+dsh.handle+' cancel before reply');
  const route='mentions/'+seq();
  assert.equal((await api(route)).status,200);
  store.revokeMember(room.id,dsh.id);
  const res=await api(route+'/reply',dsh.token,{body:'must not arrive'});
  assert.ok([401,403].includes(res.status));
  assert.equal(store.listMessages(room.id).filter(m=>m.replyTo===msg.id).length,0);
});
