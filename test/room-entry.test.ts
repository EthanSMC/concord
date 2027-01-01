import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';
import { makePreviewRoom } from '../scripts/preview-tasks.mjs';
import { submitTask, updateTask } from '../src/assignments.js';

async function fixture(t:TestContext){
  const store=new ChannelStore(':memory:',undefined,true);
  const {room,crew}=makePreviewRoom(store);
  const user=store.humans.create({name:'Reader'});
  const reader=store.registerAgent(room.id,{agentTool:'human',owner:'Reader'}).member;
  store.humans.link(user.id,room.id,reader.id);
  const cookie='concord-human='+store.humans.start(user.id);
  const server=createChannelServer({store,host:'127.0.0.1',port:0});
  const {url}=await server.start();
  const get=(path:string,key=user.id+':'+room.id)=>fetch(url+'/api/'+path,{headers:{cookie,Authorization:'Bearer '+key}});
  t.after(async()=>{await server.stop();store.close()});
  return {store,room,crew,reader,get,user,url};
}

test('entry excludes chat and handoff bodies, keeps unread identity and falls back to the same authorized full board',async t=>{
  const {store,room,crew,get,reader,user,url}=await fixture(t);
  const from=crew[0], say=(body:string)=>store.postMessage(room.id,{
    fromMemberId:from.id,fromHandle:from.handle,fromTool:from.agentTool,body});
  say('slow-chat-only-record');
  say('@all release schedule');
  say('@Pico @'+reader.handle+' private-inbox-check');
  const read=async(view:string)=>{
    const res=await get('board'+(view?'?view='+view:''));
    assert.equal(res.status,200);
    assert.equal(res.headers.get('cache-control'),'no-store');
    return res.json();
  };
  const entry=await read('entry'),chat=await read('chat'),full=await read('');
  assert.equal(entry.role,full.role);
  assert.equal(entry.partial,'entry');
  assert.deepEqual(entry.room,full.room);
  assert.deepEqual(entry.currentMember,full.currentMember);
  assert.deepEqual(entry.members,full.members);
  assert.equal(entry.latestSeq,full.latestSeq);
  assert.deepEqual(entry.messages,[]);
  assert.equal(entry.historyBefore,null);
  assert(!entry.overview&&!entry.handoffs);
  assert.doesNotMatch(JSON.stringify(entry),/slow-chat-only-record|private-inbox-check|only-for-the-initiating-session/);
  assert(entry.inbox.at(-2).everyone);
  assert.equal(entry.inbox.at(-1).addressed,true);
  assert.deepEqual(entry.inbox.map((x:any)=>x.seq),full.messages.map((x:any)=>x.seq));
  assert.deepEqual(entry.recentEvents.map((x:any)=>x.seq),full.recentEvents.map((x:any)=>x.seq));
  assert.equal(chat.partial,'chat');
  assert(!chat.handoffs&&!chat.inbox);
  assert.deepEqual(chat.messages,full.messages);
  assert.equal(chat.historyBefore,full.historyBefore);
  assert(full.overview.agents.length>0&&full.handoffs.tasks.length>0);
  for (const {id,work} of full.overview.agents) {
    assert.deepEqual(entry.workStates[id],{state:work.state,stale:work.stale});
    assert.deepEqual(chat.workStates[id],entry.workStates[id]);
  }
  assert(Buffer.byteLength(JSON.stringify(entry))<Buffer.byteLength(JSON.stringify(full))*.4);
  const foreign=store.createRoom('Other');
  for(const path of ['board?view=entry','board?view=chat','tasks?view=dashboard&cards=1']){
    assert.equal((await fetch(url+'/api/'+path)).status,401);
    assert([401,403].includes((await get(path,user.id+':'+foreign.id)).status));
  }
  store.revokeMember(room.id,reader.id);
  for(const path of ['board?view=entry','board?view=chat','tasks?view=dashboard&cards=1'])
    assert([401,403].includes((await get(path)).status));
});

test('compact cards keep every assignment, receipt, original member and rework chain, without returning private results',async t=>{
  const {store,room,crew,get}=await fixture(t);
  for(let i=0;i<57;i++){
    const job=submitTask(store,crew[0],{task:'Check input '+i+' before the cutoff',to:crew[1].handle,
      requestId:'activity'+i} as any) as any;
    updateTask(store,crew[1],job.seq,{action:'start'});
    updateTask(store,crew[1],job.seq,{action:'finish',summary:'✓ checked '+i,result:'only-for-the-initiating-session'});
  }
  const read=async(view:string,before:number|undefined)=>{
    const r=await get('tasks?view='+view+(before?'&before='+before:''));
    assert.equal(r.status,200);
    return r.json();
  };
  const head=await read('dashboard&cards=1&first=1',undefined);
  assert.equal(head.tasks.length,12);
  assert.equal(head.before,head.tasks.at(-1).seq);
  const older=await read('dashboard&cards=1',head.before);
  assert.equal(older.tasks.length,50);
  assert.equal(new Set([...head.tasks,...older.tasks].map(task=>task.seq)).size,62);
  let before:number|undefined=undefined,seen=0,total=0,small=0;
  do{
    const rich=await read('dashboard',before),compact=await read('dashboard&cards=1',before);
    assert.equal(rich.before,compact.before);
    assert.deepEqual(rich.waiting,compact.waiting);
    assert.equal(rich.tasks.length,compact.tasks.length);
    assert.doesNotMatch(JSON.stringify(compact),/only-for-the-initiating-session|public_key|privateKey|taskControl/);
    for(const [i,row] of compact.tasks.entries()) {
      const {author,assignee,updates,message,...card}=row;
      const {message:full,updates:progress,...raw}=rich.tasks[i];
      assert.deepEqual(card,raw);
      const {addresses,...rest}=full;
      assert.deepEqual(rest,message);
      assert.deepEqual(compact.people[author],addresses.sender);
      assert.deepEqual(compact.people[assignee],addresses.recipients[0]);
      assert.deepEqual(updates,progress.map(({id,kind,body,createdAt}:any)=>({id,kind,body,createdAt})));
      seen++;
    }
    total+=Buffer.byteLength(JSON.stringify(rich));
    small+=Buffer.byteLength(JSON.stringify(compact));
    before=compact.before;
  }while(before);
  assert(seen>=80);
  assert(small<total*.6,'repeated identities should not dominate the task view');
  assert.equal((await get('tasks?view=dashboard&cards=1&before=bad')).status,400);
});

const html=readFileSync(new URL('../src/ui/index.html',import.meta.url),'utf8');
function section(start:string,stop:string) {
  const a=html.indexOf(start),b=html.indexOf(stop,a);
  assert(a>=0&&b>a);
  return html.slice(a,b);
}
test('a deferred response can never open chat for a different room or overwrite access loss',async()=>{
  const status:any={},rendered:string[]=[], requests:any[]=[];
  const state:any={key:'one',board:{room:{id:'room'},latestSeq:3,partial:'entry'}};
  const api=(path:string,options:any)=>new Promise((ok,fail)=>requests.push({path,signal:options.signal,ok,fail}));
  const ui=new Function('state','api','rendered','status',[
    "let navigation=1;const t=en=>en,$=()=>status;const loadBoard=async b=>{rendered.push(b.room.id);state.board=b;};",
    "const taskSyncError=()=>rendered.push('access lost'),scheduleRefresh=()=>{};",
    section('function cancelRoomDetails()', 'async function enterHumanRoom('),
    "return {open:()=>withRoomDetails('chat',()=>rendered.push('chat')),leave:()=>{navigation++;cancelRoomDetails();}}"
  ].join('\n'))(state,api,rendered,status);
  const first=ui.open();
  assert.equal(requests[0].path,'/api/board?view=chat');
  assert.equal(status.hidden,false);
  ui.leave();
  assert(requests[0].signal.aborted);
  state.key='two';state.board={room:{id:'other'},partial:'entry',latestSeq:4};
  requests[0].ok({room:{id:'room'},latestSeq:3,partial:'chat'});
  await first;
  assert.deepEqual(rendered,[]);
  const denied=ui.open();
  requests[1].fail({status:403});
  await denied;
  assert.deepEqual(rendered,['access lost']);
  assert.equal(status.hidden,true);
  const old=ui.open(),next=ui.open();
  requests[3].ok({room:{id:'other'},partial:'chat',latestSeq:6});
  await next;
  requests[2].ok({room:{id:'other'},partial:'chat',latestSeq:5});
  await old;
  assert.deepEqual(rendered,['access lost','other','chat']);
});

test('metadata alone cannot advance read position or suppress a pending unread count',()=>{
  const state:any={board:{room:{id:'a'},partial:'entry',messages:[],inbox:[
    {id:'a1',seq:4},{id:'a2',seq:5,replyTo:'a1',own:true},{id:'a3',seq:6}]}};
  const test=new Function('state',[
    "const $=()=>({clientHeight:10}),document={hidden:false,hasFocus:()=>true},activePane='chatView',mine=m=>m.own;",
    section('function readingLatest()', 'function updateUnread()'),
    'return {readingLatest,pendingMessages};',
  ].join('\n'))(state);
  assert(!test.readingLatest());
  assert.deepEqual(test.pendingMessages(state.board,0).map((m:any)=>m.id),['a3']);
});

test('first task cards can be opened while old pages load, but a split rework chain cannot look like a new job',async()=>{
  const nodes:Record<string,any>={},pages:any[]=[],painted:number[][]=[];
  const $=(key:string)=>nodes[key]??={hidden:false,classList:{contains:()=>false},
    setAttribute(k:string,v:string){this[k]=v;},removeAttribute(k:string){delete this[k];}};
  const api=(path:string)=>new Promise(resolve=>pages.push({path,resolve}));
  const state:any={board:{room:{id:'r'},partial:'entry'},key:'user'};
  const load=new Function('state','$','api','painted',[
    "const t=(en,zh)=>zh,chinese=true;",
    "let taskRequest=0, taskCards=[],waitingTasks=[],activePane='tasksView',taskSyncedAt=0,taskPaint='';",
    "const renderTasks=()=>painted.push(taskCards.map(c=>c.seq)),planTaskSync=()=>{},taskSyncError=e=>{throw e};",
    section('async function loadTasks(target)','function taskHint(card)'),
    'return loadTasks;',
  ].join('\n'))(state,$,api,painted);
  const view=(seq:number,root?:number)=>({seq,message:{roomId:'r',fromMemberId:'a'},recipientId:'b',
    author:0,assignee:1,updates:[],...(root&&{review:{root}})});
  const people=[{memberId:'a'},{memberId:'b'}];
  const loading=load();
  assert.match(pages[0].path,/view=dashboard&cards=1&first=1/);
  pages[0].resolve({tasks:[view(7,2),view(6)],people,before:6});
  await Promise.resolve();
  assert.deepEqual(painted,[[6]]);
  assert.equal($('tasksView')['aria-busy'],'true');
  assert.equal($('taskStatus').hidden,false);
  assert.equal($('flowBody').hidden,false);
  assert.match(pages[1].path,/cards=1&before=6$/);
  pages[1].resolve({tasks:[view(2,2)],people,before:null});
  await loading;
  assert.deepEqual(painted,[[6],[7,6,2]]);
  assert.equal($('taskStatus').hidden,true);
  const again=load();
  pages[2].resolve({tasks:[view(8)],people,before:8});
  await Promise.resolve();
  state.key='different';
  state.board={room:{id:'another'}};
  pages[3].resolve({tasks:[view(2)],people,before:null});
  await again;
  assert.equal(painted.length,2);
});

test('a single handoff link reads just its room-scoped dashboard card, even behind many pages',async t=>{
  const {room,store,crew,get}=await fixture(t);
  const original=submitTask(store,crew[0],{to:crew[1].handle,task:'Check version',requestId:'first'});
  assert(!('sent' in original));
  updateTask(store,crew[1],original.seq,{action:'block',summary:'Offline',result:'private-log'});
  for(let i=0;i<53;i++)submitTask(store,crew[0],{to:crew[1].handle,task:'Unrelated work '+i,requestId:'extra-'+i});
  const path='tasks?view=dashboard&focus='+original.seq;
  const focus=await get(path);
  assert.equal(focus.status,200);
  const page=await focus.json();
  assert.equal(page.tasks.length,1);
  assert.equal(page.tasks[0].message.roomId,room.id);
  assert.equal(page.tasks[0].seq,original.seq);
  assert.equal(page.tasks[0].updates.at(-1).body,'Offline');
  assert.doesNotMatch(JSON.stringify(page),/private-log|Unrelated work/);
  assert.equal((await get(path+'&before=12')).status,400);
  assert.equal((await get('tasks?view=dashboard&focus=1.3')).status,400);
  assert.equal((await get(path+'993')).status,404);
});
