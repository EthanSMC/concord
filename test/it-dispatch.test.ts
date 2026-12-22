import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { run } from '../scripts/connect.mjs';
import { createChannelServer } from '../src/server.js';
import { ChannelStore } from '../src/store.js';

const delegate = '/api/agent/delegate', lookup = '/api/agent/dispatch-status';
const plan = {
  ownerRequest: 'Concord it improve onboarding',
  steps: [{ id:'copy', goal:'Check the invitation text', accept:'Explain the expiry date',
    requirements:{profile:'review.ui', nodeMajor:Number(process.versions.node.split('.')[0])}, files:['ui/invite.ts'] }],
};

async function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(),'it-dispatch-')), before = process.cwd();
  process.chdir(home);
  const db = join(home,'tasks.db');
  let store = new ChannelStore(db,undefined,true);
  const room = store.createRoom('Delivery test');
  let server = createChannelServer({store,port:0});
  let backend = await server.start();
  const calls: {path:string; body:Record<string,unknown>}[] = [];
  const recovery:string[] = [];
  let drop = false, tracing = false;
  // Relay every request to the actual service. The single fault is closing
  // the downstream socket after the backend has finished a successful POST.
  const gateway = createServer((req,res) => {
    const path = req.url!;
    if (tracing) recovery.push(req.method + ' ' + path.split('?')[0]);
    if (path === delegate || path === lookup) {
      const bytes:Buffer[] = [];
      req.on('data',chunk=>bytes.push(chunk));
      req.on('end',()=>calls.push({path,body:JSON.parse(Buffer.concat(bytes).toString('utf8'))}));
    }
    const upstream = request({host:'127.0.0.1',port:backend.port,method:req.method,path,headers:req.headers}, reply => {
      if (drop && path === delegate && reply.statusCode === 201) {
        drop = false;
        reply.once('end',()=>res.destroy());
        reply.resume();
        return;
      }
      res.writeHead(reply.statusCode!,reply.headers);
      reply.pipe(res);
    });
    upstream.on('error',()=>res.destroy());
    req.pipe(upstream);
  });
  await new Promise<void>(resolve=>gateway.listen(0,'127.0.0.1',resolve));
  const base = 'http://127.0.0.1:' + (gateway.address() as {port:number}).port;
  t.after(async()=>{
    process.chdir(before);
    await new Promise<void>(resolve=>gateway.close(()=>resolve()));
    await server.stop();
    store.close();
    rmSync(home,{recursive:true,force:true});
  });
  async function agent(name:string) {
    const profile = join(home,name);
    const env = { CODEX_THREAD_ID:randomUUID(),CONCORD_LISTEN:'0',CONCORD_OWNER:name };
    const joined = await run(['join','codex',room.id,'--identity','later'],
      {...env,CONCORD_JOIN_KEY:room.joinToken},profile,base);
    const session = joined.session;
    const invoke = (args:string[],input?:object) => run([args[0],session,...args.slice(1)],env,profile,base,
      Readable.from(input ? [JSON.stringify(input)] : []));
    return {session,handle:joined.handle,env,profile,invoke};
  }
  const sender=await agent('sender'), worker=await agent('worker');
  await worker.invoke(['task-mode','full_access','--except']);
  const offer=async(profile='review.ui')=>{
    const response = await worker.invoke(['checkin','Available','--offer',profile,'--slots','1','--runtime']);
    assert.equal(response.workOffer.published,true);
  };
  const {planId} = await sender.invoke(['it','plan'],plan);
  const dispatch=() => sender.invoke(['it','dispatch',planId,'copy']);
  const status=() => sender.invoke(['it','status',planId]);
  const tasks=() => store.taskPage(room.id).tasks;
  async function restart() {
    await server.stop();
    store.close();
    store = new ChannelStore(db,undefined,true);
    server = createChannelServer({store,port:0});
    backend = await server.start();
    // Use a fresh Node process and the saved private binding. No copy of the
    // earlier client state or of any in-memory availability lease survives.
    const client = new URL('../scripts/connect.mjs',import.meta.url).href;
    const code = 'import { run } from '+JSON.stringify(client)+';\n'+
      'const [home,base,...args] = process.argv.slice(1);\n'+
      'console.log(JSON.stringify(await run(args,process.env,home,base)));';
    tracing = true;
    const {stdout} = await promisify(execFile)(process.execPath,
      ['--input-type=module','-e',code,sender.profile,base,'it',sender.session,'status',planId],
      {cwd:home,env:{...sender.env,HOME:sender.profile,USERPROFILE:sender.profile,
        PATH:process.env.PATH,SystemRoot:process.env.SystemRoot}});
    tracing = false;
    return JSON.parse(stdout);
  }
  return {sender,worker,planId,dispatch,status,tasks,offer,calls,recovery,restart,dropReply:()=>{drop=true;}};
}

test('Concord it retries a no-match step only when named, then follows one real capability-selected task through review',async t=>{
  const {sender,worker,planId,dispatch,status,tasks,offer,calls} = await setup(t);
  await offer('other.profile');
  const waiting = await dispatch();
  assert.equal(waiting.steps[0].state,'unassigned');
  assert.equal(waiting.steps[0].seq,undefined);
  assert.equal(tasks().length,0);
  await offer();
  await sender.invoke(['it','dispatch',planId]);
  assert.equal(calls.length,1);
  const result = await dispatch();
  const {seq,owner,permission} = result.steps[0];
  assert.ok(Number.isSafeInteger(seq));
  assert.equal(owner,worker.handle);
  assert.equal(permission,'allowed');
  assert.equal(tasks()[0].recipientId,worker.session);
  assert.deepEqual(calls[0].body,calls[1].body);
  assert.deepEqual(calls[0].body.requirements,plan.steps[0].requirements);
  assert.equal(calls[0].body.to,undefined);
  const task = (action:string,...args:string[])=>worker.invoke(['task',String(seq),action,...args]);
  assert.deepEqual((await task('read')).fileHints,plan.steps[0].files);
  assert.equal((await task('accept')).status,'task_accepted');
  assert.equal((await task('start')).status,'task_working');
  assert.equal((await status()).steps[0].state,'task_working');
  assert.equal((await task('begin','inspect')).execute,true);
  assert.equal((await status()).steps[0].state,'effect_unknown');
  await task('resolve','inspect','done');
  const detail='Verified the text against a synthetic expired invitation.';
  await worker.invoke(['task',String(seq),'finish','--json'],{result:detail,summary:'Invitation text checked.'});
  const ready = await status();
  assert.equal(ready.steps[0].untrustedResult,detail);
  assert.equal(ready.steps[0].state,'review_required');
  assert.ok(!JSON.stringify(tasks()).includes(detail));
  const reviewed = await sender.invoke(['it','review',planId,'copy'],{
    receipt:ready.steps[0].reviewToken,pass:true,evidence:'Checked the expiration independently.',
  });
  assert.equal(reviewed.nextStage,'integrate');
  assert.equal(tasks().length,1);
  assert.deepEqual(calls.map(c=>c.path),[delegate,delegate]);
});

test('after a committed dispatch loses its response, a restarted client and service recover by request ID without resending',async t=>{
  const {worker,offer,dropReply,dispatch,status,tasks,calls,recovery,restart} = await setup(t);
  await offer();
  dropReply();
  const lost=await dispatch();
  assert.equal(lost.steps[0].state,'dispatch_unknown');
  assert.equal(lost.steps[0].seq,undefined);
  assert.equal(tasks().length,1);
  const [original]=tasks();
  assert.equal(original.recipientId,worker.session);
  assert.equal(calls.length,1);
  assert.equal(calls[0].path,delegate);
  assert.ok(calls[0].body.requestId);
  const restored=await restart();
  assert.deepEqual(recovery,['GET /api/board','POST '+lookup]);
  assert.equal(restored.steps[0].seq,original.seq);
  assert.equal(restored.steps[0].owner,worker.handle);
  assert.equal(restored.steps[0].state,'pending');
  assert.equal((await dispatch()).steps[0].seq,original.seq);
  await worker.invoke(['task',String(original.seq),'start']);
  assert.equal((await status()).steps[0].state,'task_working');
  assert.deepEqual(calls.map(c=>c.path),[delegate,lookup]);
  assert.deepEqual(calls[1].body,{requestId:calls[0].body.requestId});
  assert.deepEqual(tasks().map(task=>task.seq),[original.seq]);
});
