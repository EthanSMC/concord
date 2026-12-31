import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {dispatchStatus,submitTask,taskReceipt,updateTask} from '../src/assignments.js';
import {ChannelStore} from '../src/store.js';
import {createChannelServer} from '../src/server.js';
import type {Member} from '../src/types.js';
import {controller} from './task-policy-fixture.js';

const capacity = {profiles:['qa.private'],platform:'windows',arch:'x64',nodeMajor:22,availableSlots:1};
function setup(t:TestContext, db=':memory:') {
  const store=new ChannelStore(db,undefined,true);
  t.after(()=>store.close());
  const room=store.createRoom('Lab','https://github.com/example/lab');
  const member=(owner:string,where=room.id)=>store.createMember(where,{owner,agentTool:'codex'});
  const sender=member('sender'), one=member('worker'), two=member('other');
  const peer=controller(store,one);
  const add=(requestId:string,extra:object={})=>store.workQueue.request(sender,job(requestId,extra));
  const status=(requestId:string,action='status')=>store.workQueue.request(sender,{requestId,action});
  const offer=(worker=one,extra:object={})=>store.checkin(worker,{task:'Ready',status:'idle',availability:{...capacity,...extra}});
  const page=()=>store.taskPage(room.id);
  return {room,member,sender,one,two,peer,store,add,status,offer,page};
}
function job(requestId:string,extra:object={}) {
  return {action:'add',requestId,task:'Verify the Windows build',minutes:30,reviewMode:'review',
    files:['test/private.spec'],requirements:{profile:'qa.private',platform:'windows',nodeMajor:22},...extra};
}

test('offline sender, oldest eligible job, immediate refill, no duplicate on replay, public projection', t=>{
  const {store,room,one,sender,peer,offer,add,status,page}=setup(t);
  peer.except();
  const wrong = add('older',{requirements:{profile:'build'}});
  const queued=add('private-request-1'), next=add('second');
  assert.equal(queued.state,'queue_waiting');
  assert.deepEqual(add('private-request-1'),queued);
  assert.equal(page().tasks.length,0);
  assert.equal(page().waiting?.[1].goal,job('a').task);
  store.checkin(sender,{task:'Gone',status:'offline'});
  const lastSeen=store.getMemberById(sender.id)!.lastSeenAt;
  offer(one,{platform:'macos'}); assert.equal(page().tasks.length,0);
  offer();
  const first=status('private-request-1');
  assert.equal(first.state,'assigned');
  assert.equal(first.ticket,queued.ticket);
  assert.equal(store.getMemberById(sender.id)?.lastSeenAt,lastSeen);
  assert.equal(dispatchStatus(store,sender,'private-request-1')!.seq,first.seq);
  assert.deepEqual(status('second'),next);
  assert.deepEqual(status('older'),wrong);
  assert.deepEqual(status('private-request-1','withdraw'),first);
  const seq=first.seq!;
  updateTask(store,one,seq,{action:'start'});
  assert.equal(store.permissions.check(one,seq,'begin','write').execute,true);
  updateTask(store,one,seq,{action:'block',summary:'Waiting for input'});
  assert.equal(page().tasks.length,1);
  assert.throws(()=>updateTask(store,one,seq,{action:'finish',result:'premature'}));
  store.permissions.check(one,seq,'resolve','write','unknown');
  assert.equal(status('second').state,'queue_waiting');
  assert.equal(store.permissions.check(one,seq,'begin','write').execute,false);
  assert.throws(()=>store.permissions.check(one,seq,'begin','more'),/resume_task_first/);
  store.permissions.check(one,seq,'resolve','write','done');
  const assigned=status('second');
  assert.equal(assigned.state,'assigned'); assert.notEqual(assigned.seq,seq);
  assert.throws(()=>updateTask(store,one,seq,{action:'start'}),/task_capacity_busy/);
  assert.throws(()=>updateTask(store,one,seq,{action:'accept'}),/task_capacity_busy/);
  assert.equal(taskReceipt(store,sender,seq)?.status,'task_blocked');
  updateTask(store,one,assigned.seq!,{action:'decline',result:'No longer needed'});
  updateTask(store,one,seq,{action:'start'});
  assert.equal(store.permissions.check(one,seq,'begin','write').execute,false);
  updateTask(store,one,seq,{action:'finish',result:'private result not for board'});
  assert.equal(page().tasks.length,2);
  assert.equal(page().waiting?.length,1);
  assert.equal(taskReceipt(store,sender,seq)?.review?.verdict,null);
  assert.equal(add('private-request-1').seq,seq);
  assert.doesNotMatch(JSON.stringify([page(),store.listEventsSince(room.id,0,128),store.joinSnapshot(room.id)]),
    /qa\.private|private-request-1|private\.spec|private result not for board/);
});

test('historical recipient blocks let one live offer take one new job, including after restart',t=>{
  const dir=mkdtempSync(join(tmpdir(),'parked-'));
  const path=join(dir,'work.db');
  let store=new ChannelStore(path,undefined,true);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
  const room=store.createRoom('Queue');
  const sender=store.createMember(room.id,{owner:'sender',agentTool:'codex'});
  const one=store.createMember(room.id,{owner:'worker',agentTool:'codex'});
  controller(store,one).except();
  const old=Array.from({length:12},(_,i)=>{
    const sent=submitTask(store,sender,{to:one.handle,task:'Original '+i,requestId:'old-'+i});
    assert('seq' in sent);
    const {seq}=sent;
    updateTask(store,one,seq,{action:'start'});
    updateTask(store,one,seq,{action:'block',result:'Only the participants see this'});
    return seq;
  });
  store.close(); store=new ChannelStore(path,undefined,true);
  const held=()=>store.workRouting.openSeats(room.id);
  assert.equal(held(),0);
  store.checkin(one,{task:'Ready',availability:capacity});
  assert.equal(held(),1);
  assert.equal(store.workRouting.find(sender,{profile:'qa.private'}).matches.length,1);
  const issued=store.workQueue.request(sender,job('new'));
  assert.equal(issued.state,'assigned');
  assert.equal(held(),0);
  assert.equal(store.workRouting.find(sender,{profile:'qa.private'}).matches.length,0);
  for(const seq of old) {
    const prior=taskReceipt(store,sender,seq)!;
    assert.equal(prior.status,'task_blocked');
    assert.equal(prior.permission,'allowed');
    assert.equal(prior.result,'Only the participants see this');
    assert.throws(()=>updateTask(store,one,seq,{action:'start'}),/task_capacity_busy/);
  }
  assert.equal(store.taskPage(room.id).tasks.length,13);
  assert.equal(store.workQueue.request(sender,job('new')).seq,issued.seq);
  store.checkin(one,{task:'Pair',availability:{...capacity,availableSlots:2}});
  updateTask(store,one,old[0],{action:'accept'});
  assert.equal(held(),0);
  assert.throws(()=>updateTask(store,one,old[1],{action:'start'}),/task_capacity_busy/);
  updateTask(store,one,old[0],{action:'start'});
  updateTask(store,one,old[0],{action:'block',summary:'Device offline'});
  assert.equal(held(),1);
  store.checkin(one,{task:'Waiting',availability:null});
  assert.throws(()=>updateTask(store,one,old[0],{action:'start'}),/task_capacity_busy/);
  updateTask(store,one,issued.seq!,{action:'decline',result:'Returned'});
  updateTask(store,one,old[0],{action:'start'});
  assert.throws(()=>updateTask(store,one,old[1],{action:'start'}),/task_capacity_busy/);
});

test('only the recipient can park, and a pause cannot authorize new actions or forwarding',t=>{
  const {store,sender,one,two,peer,offer,add,room,status}=setup(t);
  peer.except();controller(store,two).except();offer();
  const seq=add('live').seq!;
  updateTask(store,one,seq,{action:'start'});
  add('next');
  const original=store.permissions.row(seq)!;
  assert.equal(updateTask(store,two,seq,{action:'block',summary:'not mine'}),null);
  store.postMessage(room.id,{fromMemberId:one.id,fromHandle:one.handle,fromTool:one.agentTool,
    kind:'blocker',replyTo:original.message,body:'task_blocked'});
  assert.equal(store.workRouting.openSeats(room.id),0);
  updateTask(store,one,seq,{action:'block',result:'Waiting'});
  assert.equal(status('next').state,'assigned');
  assert.throws(()=>submitTask(store,one,{to:two.handle,task:'Forward',requestId:'forward',forwardOf:seq}),/resume_task_first/);
  assert.throws(()=>store.permissions.check(one,seq,'begin','work'),/resume_task_first/);
  assert.equal(store.permissions.check(one,seq,'check').resumeRequired,true);
  assert.equal(store.permissions.check(one,seq,'check').allowed,false);
  assert.equal(taskReceipt(store,sender,seq)?.status,'task_blocked');
  peer.mode('chat_only');
  assert.throws(()=>updateTask(store,one,seq,{action:'start'}));
});

test('waiting for approval holds the slot even when blocked, concurrent HTTP resumes admit one',async t=>{
  const {store,one,sender,peer,offer,add,status,room}=setup(t);
  peer.mode('request_permission');offer();
  const seq=add('waiting').seq!;
  updateTask(store,one,seq,{action:'block',summary:'Waiting'});
  assert.equal(store.workRouting.openSeats(room.id),0);
  assert.equal(add('later').state,'queue_waiting');
  peer.decide(seq,'once');
  const second=status('later').seq!;
  peer.decide(second,'once');
  updateTask(store,one,second,{action:'block',summary:'Waiting'});
  const srv=createChannelServer({store,port:0}),{url}=await srv.start();
  t.after(()=>srv.stop());
  const start=(id:number)=>fetch(url+'/api/agent/tasks/'+id,{method:'POST',headers:{
    Authorization:'Bearer '+one.token,'Content-Type':'application/json'},body:JSON.stringify({action:'start'})});
  const results=await Promise.all([start(seq),start(second)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  assert.match(await results.find(r=>r.status===409)!.text(),/task_capacity_busy/);
  assert.equal(store.workRouting.openSeats(room.id),0);
  assert.deepEqual([seq,second].map(n=>taskReceipt(store,sender,n)?.status).sort(),['task_blocked','task_working']);
});

test('queue preserves approvals, exclusions, capacity, withdrawal and explicit targeting',t=>{
  const {store,member,one,two,sender,peer,offer,add,status,page}=setup(t);
  const outsider=member('outsider',store.createRoom('Other').id);
  controller(store,outsider).except();offer(outsider);
  peer.except([sender]);offer();
  assert.equal(add('one').state,'queue_waiting');
  assert.throws(()=>store.workQueue.request(two,{action:'withdraw',requestId:'one'}));
  assert.throws(()=>store.workQueue.request(outsider,{action:'status',requestId:'one'}));
  assert.equal(store.taskPage(outsider.roomId).waiting?.length,0);
  assert.throws(()=>add('one',{task:'Do something else'}));
  assert.throws(()=>add('one',{minutes:1}));
  assert.throws(()=>submitTask(store,sender,{to:one.handle,task:'x',requestId:'one'}));
  assert.throws(()=>submitTask(store,sender,{requirements:{profile:'qa.private'},task:'x',requestId:'one'}));
  for(const bad of [{to:one.handle},{minutes:0},{minutes:1441},{minutes:1.5},{forwardOf:1},{reworkOf:1},
    {task:'password=oops'},{files:['../private']},{requirements:{profile:'*'}},{repoUrl:null}])
    assert.throws(()=>add('bad',bad));
  peer.mode('request_permission');
  assert.equal(page().tasks.length,0);
  offer();
  const seq=status('one').seq!;
  assert.equal(taskReceipt(store,sender,seq)?.permission,'waiting');
  assert.throws(()=>updateTask(store,one,seq,{action:'start'}));
  add('two'); add('three');
  peer.decide(seq,'deny');
  const second=status('two');
  assert.equal(second.state,'assigned');
  assert.equal(status('one').seq,seq);
  assert.equal(status('three','withdraw').state,'queue_withdrawn');
  assert.equal(add('three').state,'queue_withdrawn');
  updateTask(store,sender,second.seq!,{action:'cancel'});
  assert.equal(page().tasks.length,2);
  const named=submitTask(store,sender,{to:one.handle,task:'Named only',requestId:'old'});
  assert.ok('seq' in named); assert.throws(()=>add('old'));
});

test('stale offers, unavailable senders, changed projects and expired jobs cannot authorize work',t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const {store,one,sender,peer,offer,add,status,page,room}=setup(t);
  peer.except();offer();now+=90_001;
  add('late',{minutes:1}); now+=60_000;
  assert.equal(status('late').state,'queue_expired');assert.equal(page().waiting?.length,0);
  add('changed');
  store.updateRoom(room.id,{repoUrl:'https://github.com/example/new'});
  store.updateRoom(room.id,{repoUrl:room.repoUrl});
  assert.equal(status('changed').state,'queue_stopped');
  add('revoked');store.revokeMember(room.id,sender.id);
  assert.throws(()=>status('revoked')); offer(one);
  assert.equal(page().tasks.length,0);assert.equal(page().waiting?.length,0);
});

test('after restart the cloud keeps pending jobs but requires a fresh receiver offer',t=>{
  const dir=mkdtempSync(join(tmpdir(),'factory-'));
  const path=join(dir,'work.db');
  let store=new ChannelStore(path,undefined,true);
  try {
    const r=store.createRoom('Queue');
    const sender=store.createMember(r.id,{owner:'sender',agentTool:'codex'});
    const worker=store.createMember(r.id,{owner:'worker',agentTool:'codex'});
    controller(store,worker).except();
    const first=store.workQueue.request(sender,job('restart'));
    store.close(); store=new ChannelStore(path,undefined,true);
    assert.deepEqual(store.workQueue.request(sender,job('restart')),first);
    store.checkin(worker,{task:'Working',availability:capacity});
    const task=store.workQueue.request(sender,job('restart'));
    assert.equal(task.state,'assigned');
    store.close();store=new ChannelStore(path,undefined,true);
    assert.deepEqual(store.workQueue.request(sender,job('restart')),task);
    assert.equal(store.taskPage(r.id).tasks.length,1);
    assert.equal(store.workQueue.request(sender,job('another')).state,'queue_waiting');
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

test('concurrent HTTP and MCP requests share a reservation and room-scoped lookup',async t=>{
  const {store,sender,one,two,peer,page,room}=setup(t);
  peer.except();controller(store,two).except();
  const srv=createChannelServer({store,port:0}),{url}=await srv.start();
  const client=new Client({name:'scheduler',version:'1.0'});
  t.after(async()=>{await client.close();await srv.stop()});
  const post=(token:string,body:object,path='queue')=>fetch(url+'/api/agent/'+path,{method:'POST',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const {requestId,reviewMode,...rest}=job('concurrent');
  assert.equal((await post(room.adminToken,job(requestId))).status,403);
  await client.connect(new StreamableHTTPClientTransport(new URL(url+'/mcp'),{
    requestInit:{headers:{Authorization:'Bearer '+sender.token}},
  }));
  const call=async(args:object)=>{
    const result=await client.callTool({name:'channel_queue',arguments:{request_id:requestId,...args}});
    assert(!result.isError,JSON.stringify(result.content));
    return JSON.parse((result.content as {text:string}[])[0].text);
  };
  const initial=await call({...rest,review_mode:reviewMode});
  assert.equal(initial.state,'queue_waiting');
  const jobs=await Promise.all(Array.from({length:8},async()=> (await post(sender.token,job(requestId))).json()));
  assert.ok(jobs.every(j=>j.ticket===initial.ticket));
  await Promise.all([one,two].map(m=>post(m.token,{task:'Here',availability:capacity},'checkin')));
  const result=await call({action:'status'});
  assert.equal(result.state,'assigned');
  assert.equal(result.seq,page().tasks[0].seq);
  assert.equal(page().tasks.length,1);
  assert.deepEqual(await call({action:'withdraw'}),result);
  assert.equal((await post(two.token,{requestId,action:'status'})).status,404);
});

test('MCP task receipts release and recheck the same capacity as REST',async t=>{
  const {store,one,peer,offer,add,status}=setup(t);
  peer.except();offer();
  const seq=add('mcp-first').seq!;
  add('mcp-second');
  const srv=createChannelServer({store,port:0}),{url}=await srv.start();
  const client=new Client({name:'worker',version:'1.0'});
  t.after(async()=>{await client.close();await srv.stop()});
  await client.connect(new StreamableHTTPClientTransport(new URL(url+'/mcp'),{
    requestInit:{headers:{Authorization:'Bearer '+one.token}},
  }));
  const call=(action:string,extra:object={})=>client.callTool({name:'channel_task',arguments:{seq,action,...extra}});
  assert(!(await call('start')).isError);
  assert(!(await call('block',{summary:'Paused'})).isError);
  const second=status('mcp-second').seq!;
  assert(second);
  assert.match(JSON.stringify((await call('start')).content),/task_capacity_busy/);
  assert.match(JSON.stringify((await call('begin',{step:'send'})).content),/resume_task_first/);
  assert(!(await call('decline',{seq:second,result:'No longer needed'})).isError);
  assert(!(await call('accept')).isError);
  assert.match(JSON.stringify((await call('status')).content),/task_accepted/);
});

test('capacity belongs to live sessions: 100 offers, one open job, and no repeat delivery',t=>{
  const {store,member,one,sender,room,peer,add,offer,status,page}=setup(t);
  peer.except();
  const workers=[one];
  for (let i=1;i<100;i++) {
    const worker=member('runner-'+i);
    controller(store,worker).except();
    workers.push(worker);
  }
  const initial=add('first');
  for (const worker of workers) offer(worker);
  const first=status('first');
  assert.equal(first.ticket,initial.ticket);
  assert.equal(first.state,'assigned');
  assert.equal(page().tasks.length,1);
  assert.equal(page().tasks[0].ticket,initial.ticket);
  assert.equal(page().tasks[0].enqueuedAt,Date.parse(initial.expiresAt)-30*60_000);
  const owners=new Set([page().tasks[0].recipientId]);
  for (let i=1;i<8;i++) {
    const second=add('batch-'+i);
    assert.equal(second.state,'assigned');
    const current=store.permissions.row(second.seq!)!;
    assert.equal(current.sender,sender.id);
    assert(!owners.has(current.receiver));
    owners.add(current.receiver);
  }
  assert.equal(store.taskPage(room.id).tasks.length,8);
});

test('a changed or withdrawn offer cannot take a job, including at the next listener heartbeat',t=>{
  const {store,room,one,sender,peer,offer,add,status,page}=setup(t);
  peer.except();offer();
  const first=add('first');add('waiting');
  store.checkin(one,{task:'Away',availability:null});
  updateTask(store,sender,first.seq!,{action:'cancel'});
  store.workRouting.heartbeat(one);
  assert.equal(status('waiting').state,'queue_waiting');
  peer.mode('chat_only');
  assert.throws(()=>offer());
  peer.except([sender]);offer();
  assert.equal(status('waiting').state,'queue_waiting');
  peer.except();
  store.workRouting.heartbeat(one);
  assert.equal(status('waiting').state,'queue_waiting');
  offer();
  assert.equal(status('waiting').state,'assigned');
  assert.equal(page().tasks.length,2);
  const old=page().tasks[0];
  store.revokeMember(room.id,one.id);
  assert.equal(status('waiting').seq,old.seq);
});

test('a withdrawal racing a check-in either keeps one original assignment or stops it',async t=>{
  const {store,one,sender,peer,add,offer,status,page}=setup(t);
  peer.except();
  const srv=createChannelServer({store,port:0}),{url}=await srv.start();
  t.after(()=>srv.stop());
  const post=async(m:Member,path:string,body:object)=>{
    const response=await fetch(url+'/api/agent/'+path,{method:'POST',
      headers:{Authorization:'Bearer '+m.token,'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.equal(response.status,200);
    return response.json();
  };
  for(let i=0;i<8;i++) {
    store.checkin(one,{task:'Busy',availability:null});
    const requestId='race-'+i;
    const initial=add(requestId);
    const submit=()=>post(one,'checkin',{task:'Ready',availability:capacity});
    const withdraw=()=>post(sender,'queue',{action:'withdraw',requestId});
    const actions=i%2?[withdraw,submit]:[submit,withdraw];
    const responses=await Promise.all(actions.map(fn=>fn()));
    const current=status(requestId);
    assert.deepEqual(current,responses[i%2?0:1]);
    assert.equal(initial.ticket,current.ticket);
    offer();
    const members=page().tasks.filter(task=>task.ticket===initial.ticket);
    if(current.state==='assigned') {
      assert.equal(members.length,1);
      assert.equal(members[0].seq,current.seq);
      updateTask(store,sender,current.seq!,{action:'cancel'});
    } else {
      assert.equal(current.state,'queue_withdrawn');
      assert.equal(members.length,0);
    }
  }
});

test('public work groups belong to one initiating member, survive handoff and never change authority', t=>{
  const {member,store,one,two,sender,peer,page,add,offer}=setup(t);
  peer.except();
  controller(store,two).except();
  const other=member('other-source');
  const group={id:'41437813-80bd-4b3b-81a8-d1a077bb8239',title:'Windows release checks'};
  const spec={task:'Basic checks',to:one.handle,group,requestId:'one'};
  const job=submitTask(store,sender,spec);
  assert('seq' in job);
  assert.equal(job.seq,(submitTask(store,sender,spec) as any).seq);
  assert.throws(()=>submitTask(store,sender,{...spec,group:undefined}));
  assert.throws(()=>submitTask(store,sender,{...spec,group:{...group,title:'different'}}));
  const initial=page().tasks[0].group!;
  assert.equal(initial.ownerId,sender.id);
  assert.equal(initial.ownerHandle,sender.handle);
  assert.equal(initial.title,group.title);
  assert.notEqual(initial.id,group.id);
  assert.throws(()=>submitTask(store,sender,{...spec,requestId:'conflict',group:{...group,title:'different'}}));
  assert.equal(page().tasks.length,1);
  updateTask(store,one,job.seq,{action:'start'});
  const forward={task:'Subset',to:two.handle,forwardOf:job.seq,requestId:'child'};
  assert.throws(()=>submitTask(store,one,{...forward,group}));
  const child=submitTask(store,one,forward);
  assert('seq' in child);
  assert.equal(page().tasks[0].parentSeq,job.seq);
  assert.deepEqual(page().tasks[0].group,initial);
  assert.equal(page().tasks[0].message.fromMemberId,one.id);
  assert.equal(taskReceipt(store,sender,child.seq),null);
  assert.throws(()=>updateTask(store,sender,child.seq,{action:'cancel'}));
  submitTask(store,other,spec);
  assert.notEqual(page().tasks[0].group?.id,initial.id);
  assert.equal(page().tasks[0].group?.ownerId,other.id);
  const queued=add('grouped',{group});
  assert.deepEqual(page().waiting?.[0].group,initial);
  offer(one,{availableSlots:4});
  const sent=page().tasks[0];
  assert.equal(sent.ticket,queued.ticket);
  assert.deepEqual(sent.group,initial);
  assert.ok(!JSON.stringify(page()).includes(group.id));
  assert.throws(()=>add('bad',{group:{...group,title:'Room https://example.com/private'}}));
  assert.throws(()=>add('bad',{group:{...group,ownerId:sender.id}}));
  assert.throws(()=>add('bad',{group:{...group,title:'token=private'}}));
  assert.throws(()=>add('bad',{group:{...group,title:'<img src=x>'}}));
});

test('a verified repair inherits the same public group and the initiating session keeps the review',t=>{
  const {store,one,sender,peer,page}=setup(t);
  peer.except();
  const group={id:'51437813-80bd-4b3b-81a8-d1a077bb8239',title:'First-run experience'};
  const job=submitTask(store,sender,{task:'Fix the invitation',to:one.handle,group,requestId:'r',reviewMode:'rework'});
  assert('seq' in job);
  updateTask(store,one,job.seq,{action:'accept'});
  updateTask(store,one,job.seq,{action:'finish',result:'test'});
  updateTask(store,sender,job.seq,{action:'review',pass:false});
  const next={to:one.handle,requestId:'r1',reviewMode:'rework',reworkOf:job.seq,
    task:job.message.body+'\n\n#'+job.seq+' · Verify on reload'};
  assert.throws(()=>submitTask(store,sender,{...next,group}));
  const repair=submitTask(store,sender,next);
  assert('seq' in repair);
  assert.equal(repair.receipt?.review?.root,job.seq);
  assert.deepEqual(page().tasks.map(c=>c.group?.title),[group.title,group.title]);
});
