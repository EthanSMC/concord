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

async function setup(t: TestContext, spec:object=plan) {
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
    if (path === delegate || path === lookup || path === '/api/agent/queue') {
      const bytes:Buffer[] = [];
      req.on('data',chunk=>bytes.push(chunk));
      req.on('end',()=>calls.push({path,body:JSON.parse(Buffer.concat(bytes).toString('utf8'))}));
    }
    const upstream = request({host:'127.0.0.1',port:backend.port,method:req.method,path,headers:req.headers}, reply => {
      if (drop && ((path === delegate && reply.statusCode === 201) || (path==='/api/agent/queue' && reply.statusCode===200))) {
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
  const {planId} = await sender.invoke(['it','plan'],spec);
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
  return {sender,worker,planId,dispatch,status,tasks,offer,calls,recovery,restart,agent,tick:()=>store.timeouts.tick(),dropReply:()=>{drop=true;}};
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

const queuedPlan = {...plan,steps:[{...plan.steps[0],queueMinutes:15},
  {...plan.steps[0],id:'test',goal:'Exercise the new copy',needs:['copy'],queueMinutes:10}]};

test('offline plan queues only ready work and recovers a lost add after restart without repeating it',async t=>{
  const {sender,worker,planId,dispatch,status,tasks,offer,calls,restart,dropReply}=await setup(t,queuedPlan);
  dropReply();
  const lost=await dispatch();
  assert.equal(lost.steps[0].state,'dispatch_unknown');
  const restored=await restart();
  assert.equal(restored.steps[0].state,'queue_waiting');
  assert.equal(restored.steps[1].state,'waiting_for_dependencies');
  assert.equal(restored.state,'waiting_for_agent');
  assert.equal(tasks().length,0);
  await offer();
  assert.equal(tasks().length,1);
  const seq=tasks()[0].seq;
  await worker.invoke(['task',String(seq),'accept']);
  await worker.invoke(['task',String(seq),'finish','--json'],{result:'Private report for sender',summary:'Reviewed.'});
  const received=await status();
  assert.equal(received.steps[0].state,'review_required');
  assert.equal(received.steps[0].seq,seq);
  const send=()=>sender.invoke(['it','dispatch',planId]);
  await send();
  assert.equal(tasks().length,1);
  assert.equal(calls.filter(c=>c.body.action==='add').length,1);
  assert.ok(!JSON.stringify(calls).includes('Exercise the new copy'));
  const reviewed=await sender.invoke(['it','review',planId,'copy'],{
    pass:true,evidence:'Observed actual expiration.',receipt:received.steps[0].reviewToken,
  });
  assert.equal(reviewed.steps[1].state,'ready');
  assert.equal(tasks().length,1);
  const result=await send();
  assert.equal(result.steps[1].seq,tasks()[0].seq);
  assert.equal(tasks().length,2);
  assert.equal(calls.filter(c=>c.body.action==='add').length,2);
  assert.ok(!JSON.stringify(calls).includes('Observed actual expiration.'));
});

test('pause and cancellation reconcile uncertain withdrawals, resume never resends by itself',async t=>{
  const {sender,planId,dispatch,status,tasks,offer,dropReply}=await setup(t,queuedPlan);
  const invoke=(op:string)=>sender.invoke(['it',op,planId]);
  const initial=await dispatch();
  assert.equal(initial.steps[0].state,'queue_waiting');
  const paused=await invoke('pause');
  assert.equal(paused.queue[0].state,'queue_withdrawn');
  await invoke('resume');
  const held=await invoke('dispatch');
  assert.equal(held.steps[0].state,'queue_withdrawn');
  const retry=await dispatch();
  assert.equal(retry.state,'waiting_for_agent');
  assert.notEqual(retry.steps[0].ticket,initial.steps[0].ticket);
  dropReply();
  const unknown=await invoke('cancel');
  assert.equal(unknown.queue[0].state,'withdrawal_unknown');
  assert.equal((await invoke('cancel')).queue[0].state,'queue_withdrawn');
  assert.equal((await status()).steps[0].state,'queue_withdrawn');
  await assert.rejects(invoke('resume'));
  await offer();
  assert.equal(tasks().length,0);
});

test('standalone queue requires a linked session, explicit target profile, duration and durable request ID',async t=>{
  const {sender,offer,tasks}=await setup(t);
  const args=['assign','--auto','review.ui','Test the invitation','--queue-minutes','2','--request-id','check-1'];
  await assert.rejects(sender.invoke(args.slice(0,-2)));
  await assert.rejects(sender.invoke(['assign','someone/codex','test','--queue-minutes','2','--request-id','id']));
  const job=await sender.invoke(args);
  assert.equal(job.state,'queue_waiting');
  assert.deepEqual(await sender.invoke(['queue','status','check-1']),job);
  await offer();
  const sent=await sender.invoke(['queue','status','check-1']);
  assert.equal(sent.seq,tasks()[0].seq);
  assert.equal((await sender.invoke(args)).seq,sent.seq);
  assert.equal(tasks().length,1);
  await assert.rejects(sender.invoke(['it','plan'],{ownerRequest:'Concord it check',steps:[
    {id:'named',goal:'test',accept:'done',to:'worker/codex',queueMinutes:10}]}));
});

test('only an explicit public title groups released work, with no plan, machine or thread identifiers',async t=>{
  const spec={...queuedPlan,publicTitle:'Improve the first invitation'};
  const {sender,calls,dispatch,tasks,offer,status,planId,worker}=await setup(t,spec);
  await dispatch(); await offer();
  const first=tasks()[0];
  assert.equal(first.group?.title,spec.publicTitle);
  assert.equal(first.group?.ownerId,sender.session);
  await worker.invoke(['task',String(first.seq),'start']);
  await worker.invoke(['task',String(first.seq),'finish','--json'],{result:'local only'});
  const row=(await status()).steps[0];
  await sender.invoke(['it','review',planId,'copy'],{pass:true,receipt:row.reviewToken,evidence:'private report'});
  await sender.invoke(['it','dispatch',planId]);
  assert.equal(tasks().length,2);
  assert.deepEqual(tasks()[1].group,tasks()[0].group);
  const wire=JSON.stringify(calls);
  for (const secret of [planId,plan.ownerRequest,sender.env.CODEX_THREAD_ID,'private report','local only'])
    assert.ok(!wire.includes(secret));
  await assert.rejects(sender.invoke(['it','plan'],{...spec,publicTitle:sender.env.CODEX_THREAD_ID}));
});

test('an immediate public plan still needs the initiating conversation to verify each result',async t=>{
  const {dispatch,sender,worker,tasks,planId,offer,status}=await setup(t,{...plan,publicTitle:'Invitation copy QA'});
  await offer();
  const first=await dispatch();
  const seq=first.steps[0].seq;
  assert.equal(tasks()[0].group?.ownerId,sender.session);
  assert.equal(tasks()[0].review?.verdict,null);
  await worker.invoke(['task',String(seq),'accept']);
  await worker.invoke(['task',String(seq),'finish','--json'],{result:'Expected message appears.'});
  const review=(await status()).steps[0];
  assert.equal(review.state,'review_required');
  assert.equal(tasks()[0].review?.verdict,null);
  await sender.invoke(['it','review',planId,'copy'],{pass:true,evidence:'Reproduced expired invitation and checked.' ,receipt:review.reviewToken});
  assert.equal(tasks()[0].review?.verdict,'passed');
});

for(const named of [false,true])test('an unreachable '+(named?'named agent with fallback':'capability match')+' is replaced once without skipping independent review',async t=>{
  const item={...plan.steps[0],...(named?{to:'worker/codex',fallback:plan.steps[0].requirements,requirements:undefined}:{})};
  const f=await setup(t,{...plan,autoFollow:true,steps:[item]});
  const {worker,agent,offer,dispatch,tick,status,tasks,sender,planId}=f;
  const spare=await agent('spare');
  await spare.invoke(['task-mode','full_access','--except']);
  if(!named)await offer();
  const sent=await dispatch(), first=sent.steps[0].seq;
  assert(first);
  const instant=Date.now()+601000;
  const clock=t.mock.method(Date,'now',()=>instant);
  await spare.invoke(['checkin','Available','--offer','review.ui','--slots','1','--runtime']);
  tick();tick();
  clock.mock.restore();
  const latest=await status();
  assert.equal(tasks().length,2);
  const n=latest.steps[0].seq;
  assert(n>first);
  assert.equal(latest.steps[0].owner,spare.handle);
  assert.equal((await worker.invoke(['task',String(first),'start'])).status,'cancelled');
  await spare.invoke(['task',String(n),'start']);
  await spare.invoke(['task',String(n),'finish','--json'],{summary:'Verified',result:'Check for sender review'});
  const next=await status();
  assert.equal(next.steps[0].state,'review_required');
  assert.equal(next.steps[0].seq,n);
  const result=await sender.invoke(['it','review',planId,'copy'],{
    receipt:next.steps[0].reviewToken,pass:true,evidence:'Checked the target independently'});
  assert.equal(result.steps[0].state,'accepted');
  assert.equal(tasks().length,2);
});

test('closing a job never unlocks another step until the original sender verifies the independent evidence',async t=>{
  const spec={...plan,autoFollow:true,steps:[...plan.steps,{...plan.steps[0],id:'later',needs:['copy']}]};
  const {offer,dispatch,worker,sender,status,planId,tasks}=await setup(t,spec);
  await offer();
  const n=(await dispatch()).steps[0].seq;
  const paused=await worker.invoke(['task',String(n),'block','--json'],{summary:'Blocked by a missing run'});
  await sender.invoke(['post','Alternate run succeeded']);
  const view=await worker.invoke(['task',String(n),'context']);
  const request=await worker.invoke(['task',String(n),'request_close','--json'],{
    block:paused.block,evidence:view.recent.at(-1).event,summary:'Checked matching target'});
  const wait=await status();
  assert.equal(wait.steps[0].state,'closure_requested');
  assert(!wait.steps[1].seq);
  await sender.invoke(['task',String(n),'close','--json'],{request:request.closure.event,summary:'Resolved independently'});
  const current=await status();
  assert.equal(current.steps[0].state,'review_required');
  assert.equal(current.steps[0].closure.state,'resolved');
  assert.equal(current.steps[1].state,'waiting_for_dependencies');
  assert(!current.steps[1].seq);
  assert.equal(tasks()[0].status,'task_blocked');
  assert.equal(tasks()[0].review?.verdict,null);
  const verified=await sender.invoke(['it','review',planId,'copy'],{receipt:current.steps[0].reviewToken,
    pass:true,evidence:'Independent comparison of invalidated samples'});
  assert.equal(verified.steps[1].state,'ready');
  assert.equal(tasks()[0].permission,'closed');
  assert.equal(tasks()[0].review?.verdict,'passed');
  assert(!JSON.stringify(tasks()).includes('comparison of invalidated'));
});
