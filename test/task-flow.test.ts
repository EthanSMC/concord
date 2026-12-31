import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {ChannelStore} from '../src/store.js';
import {makePreviewRoom,previewHtml} from '../scripts/preview-tasks.mjs';

const source = readFileSync(new URL('../src/ui/index.html',import.meta.url),'utf8');
function fragment(start:string,end:string) {
  const a=source.indexOf(start), b=source.indexOf(end,a+start.length);
  assert(a>=0 && b>a,'UI section missing: '+start);
  return source.slice(a,b);
}
function boardView(board:object) {
  const nodes:Record<string,any>={};
  const $=(key:string)=>nodes[key]||=( {innerHTML:'',hidden:false,replaceChildren(){this.innerHTML='';}} );
  return new Function('$','state',[
    'const t=(en,zh)=>zh, chinese=true, icon=()=>"";',
    fragment('function escapeHtml(str)','function showToast('),
    fragment('function relTime(iso)','const hosted ='),
    fragment('function chatBody(item)','function taskOpenInChat()'),
    fragment('const stages = {','function resetTasks()'),
    fragment('function taskHint(card)','const motionAllowed='),
    'return {flowModel,flowCard,renderCrew,liveWork,renderFlowChart,$};'
  ].join('\n'))($,{board});
}

test('card keeps its identity from the queue to verification; room updates never publish private receipt data',t=>{
  const store = new ChannelStore(':memory:',undefined,true);
  t.after(()=>store.close());
  const {room,events,crew,snapshot,startAt}=makePreviewRoom(store);
  const board={room:{id:room.id},members:store.listPublicMembers(room.id),myTaskModes:[{memberId:crew[0].id}]};
  const view=boardView(board);
  const read=()=>{
    const {tasks,waiting}=snapshot();
    return view.flowModel(tasks,waiting,board,startAt);
  };
  const initial=read();
  assert.equal(initial.jobs.length,26);
  assert.equal(initial.groups.size,3);
  assert.equal(initial.crew.size,12);
  const entry=initial.jobs.find((item:any)=>item.queue);
  assert.equal(entry.lane,'pending');
  assert.equal(entry.owner,crew[0].id);
  const history=[];
  for(const [,act] of events) {
    act();
    const {jobs,crew:members}=read();
    const matches=jobs.filter((job:any)=>job.key===entry.key);
    assert.equal(matches.length,1);
    const [job]=matches;
    history.push(job.lane);
    assert.equal(job.group.id,entry.group.id);
    assert.equal(job.owner,crew[0].id);
    if(!job.queue) assert.equal(job.toId,crew[2].id);
    assert.ok(!view.flowCard(job,members).includes('only-for-the-initiating-session'));
  }
  assert.deepEqual(history,['pending','pending','pending','task_working','task_working',
    'task_working','task_working','awaiting_review','task_done','task_done']);
  const repaired=initial.jobs.filter((j:any)=>j.title==='修复失效邀请页');
  assert.equal(repaired.length,1);
  assert.equal(repaired[0].chain.length,2);
  assert.equal(repaired[0].lane,'task_working');
  const own=initial.jobs.filter((j:any)=>j.group?.id===entry.group.id);
  view.renderCrew(initial.crew,own,entry.group);
  assert.equal(view.$('taskCrew').innerHTML.split('data-agent-key="'+entry.owner+'"').length-1,1);
  view.liveWork(own);
  assert.doesNotMatch(view.$('taskLive').innerHTML,/only-for-the-initiating-session|等待接收端重新上线|刷新后的按钮/);
});

test('membership, stale states, expired entries and untrusted text are scoped to the current room',()=>{
  const board={room:{id:'a'},members:[
    {id:'id1',handle:'dev/codex',agentTool:'codex'},
    {id:'id2',handle:'dev/agy',agentTool:'agy'},
    {id:'id3',handle:'friend',agentTool:'human'},
  ],overview:{staleAfterMs:5000}};
  const now=Date.now(), at=new Date(now-6000).toISOString();
  const message={roomId:'a',toHandle:'dev/agy',fromHandle:'dev/codex',fromMemberId:'id1',
    body:'<img src=x onerror=bad()>',id:'m1',createdAt:at};
  const job={seq:1,message,recipientId:'id2',status:'task_working',permission:'allowed',
    updates:[{kind:'task_working',createdAt:at,body:'<script>alert(1)</script>'}]};
  const waiting={roomId:'a',created:now-1000,deadline:now,ticket:'gone',goal:'expired work'};
  const v=boardView(board);
  const {jobs,crew}=v.flowModel([job,{...job,seq:2,message:{...message,roomId:'b'}}],
    [waiting,{...waiting,roomId:'b',deadline:now+6000}],board,now);
  assert.equal(crew.size,2);
  assert.notEqual(crew.get('id1').name,crew.get('id2').name);
  assert.equal(jobs.length,1);assert.equal(jobs[0].stale,true);
  assert.match(jobs[0].next,/状态未知/);
  assert.doesNotMatch(v.flowCard(jobs[0],crew),/<img|<script|fc-steps/);
  assert.match(v.flowCard(jobs[0],crew),/&lt;img/);
  v.liveWork(jobs);
  assert.doesNotMatch(v.$('taskLive').innerHTML,/<script>/);
  assert.match(v.$('taskLive').innerHTML,/&lt;script/);
  const state=(patch:object)=>v.flowModel([{...job,...patch}],[],board,now).jobs[0];
  assert.equal(state({permission:'waiting'}).lane,'task_blocked');
  assert.equal(state({permission:'cancelled'}).closed,true);
  assert.equal(state({unresolved:true,status:'task_done'}).lane,'task_blocked');
  assert.equal(state({status:'task_done',review:{root:1,verdict:null}}).lane,'awaiting_review');
  assert.equal(state({status:'task_done',review:{root:1,verdict:'failed'}}).lane,'task_blocked');
  assert.equal(state({status:'task_done',review:{root:1,verdict:'passed'}}).lane,'task_done');
});

test('offline preview embeds the application renderer and no credentials, external requests or private results',()=>{
  const html=previewHtml();
  assert.ok(html.includes(fragment('function taskHint(card)','function renderTasks(')));
  assert.match(html,/default-src 'none'/);
  assert.doesNotMatch(html,/only-for-the-initiating-session|fixture-request|(?:cc|cadm|cjoin|chuman|cbrowser)_[\w-]{12,}/);
  const js=html.split('<script>')[1].split('</script>')[0];
  assert.doesNotMatch(js,/\b(fetch|XMLHttpRequest|WebSocket|EventSource)\s*\(/);
  assert.doesNotThrow(()=>new Function(js));
  const suite=fragment('function taskHint(card)',"$('taskInChat').onclick");
  assert.doesNotMatch(suite,/\.(?:accessKey|token|untrustedResult|privateResult|evidence|ownerRequest)\b/);
});
