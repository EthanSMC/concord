import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
function section(a: string, b: string) {
  const start = html.indexOf(a);
  const end = html.indexOf(b, start);
  assert.ok(start >= 0 && end > start, 'Missing room code ' + a);
  return html.slice(start, end);
}

test('a busy event stream cannot postpone board refresh, and a delayed board skips read or answered messages', () => {
  const timers: Array<() => void> = [];
  let refreshes = 0;
  const api = new Function('setTimeout', 'loadBoard', [
    'const state = {refreshTimer:null}, mine = m => m.fromMemberId === "me";',
    section('function scheduleRefresh()', 'async function connectSse()'),
    section('function pendingMessages(', 'function updateUnread()'),
    'return {scheduleRefresh, pendingMessages};',
  ].join('\n'))((fn: () => void) => timers.push(fn), async () => { refreshes++; });
  for (let i = 0; i < 100; i++) api.scheduleRefresh();
  assert.equal(timers.length, 1);
  timers.shift()!();
  assert.equal(refreshes, 1);
  api.scheduleRefresh();
  assert.equal(timers.length, 1);
  const board = { messages: [
    { id: 'read', seq: 1 }, { id: 'answered', seq: 2 }, { id: 'pending', seq: 3 },
    { id: 'other', seq: 4, fromMemberId: 'peer', replyTo: 'pending' },
    { id: 'mine', seq: 5, fromMemberId: 'me', replyTo: 'answered' },
  ] };
  assert.deepEqual(api.pendingMessages(board, 1).map((m: any) => m.id), ['pending', 'other']);
});

test('rooms open on tasks and keep one-click read-only chat, progress and administration', () => {
  new Function(html.split('<script>')[1].split('</script>')[0]);
  const top = section('<header class="topbar">','</header>');
  assert.match(top,/id="roomChat"[^>]+data-pane="chatView"/);
  assert.match(top,/id="roomChat"[^>]*>[\s\S]*?id="unreadCount"/);
  assert.doesNotMatch(top,/data-pane="tasksView"/);
  assert.match(html,/id="roomTasks" data-pane="tasksView"[^>]*hidden>/);
  assert.match(html,/let activePane = 'tasksView'/);
  assert.match(html,/<section id="tasksView" data-view aria-labelledby="goalName">/);
  assert.match(html,/<div id="chatView" data-view hidden>/);
  assert.match(section('function renderBoard()', 'updateUnread();'),/switchView\('tasksView', true\)/);
  assert.match(section("$('railList').onclick", 'setInterval(refreshRail'),/switchView\('tasksView'\)/);
  assert.match(section("$('roomBadgeBtn').addEventListener", "$('inviteBtn').addEventListener"),/switchView\('tasksView'\)/);
  assert.doesNotMatch(html,/last-room:/);
  assert.match(section('async function afterSignIn()', 'async function openHumanGate'), /else humanHome\(\)/);
  for (const id of ['workSearch','workFilters','workRows','messageFeed','searchInput','tasksView','decisionsView',
    'activityView','manageMembers','inviteBtn','peopleBtn','taskInChat']) assert.ok(html.includes('id="' + id + '"'),id);
  assert.doesNotMatch(html,/messageForm|taskForm|decisionForm|data-mention=|mentionMenu|msgBodyInput|pairCode|\/local\/|newTaskModal/);
  assert.doesNotMatch(html,/api\('\/api\/(?:messages|tasks|decisions)',/);
  const uses = [...html.matchAll(/\$\('([^']+)'\)/g)].map(m=>m[1]);
  const declared = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]));
  assert.deepEqual([...new Set(uses.filter(id=>!declared.has(id)))], []);
});

test('room entry hides the drawer and chat has a direct return to tasks',()=>{
  const ids:Record<string,any>={};
  const $=(id:string)=>ids[id]??={id,hidden:true,textContent:'',value:'',dataset:{},classList:{toggle(){}},
    setAttribute(name:string,v:string){this[name]=v}};
  const panes=['chatView','tasksView','agentsView','recordsView'].map($);
  for(const pane of panes) $(pane.id+'Button').dataset.pane=pane.id;
  const document={querySelectorAll:(s:string)=>s==='[data-view]'?panes:panes.map(p=>$(p.id+'Button')),
    querySelector:()=>({textContent:'Chat'})};
  const testView=new Function('$','document',[
    "let activePane='tasksView',currentRoom='r',taskRequest=0,pendingLatest=false;const state={};",
    "let loads=0,reads=0;const narrow={matches:false},roomWorkspace={renderLog(){}},showPeople=v=>$('people').hidden=!v;",
    "const stopTaskMotion=()=>{},markRead=()=>reads++,loadTasks=()=>loads++,renderMessages=()=>{},renderWork=()=>{};",
    section('function updateViewHeading()', 'function searchMessages('),
    "return {switchView,counts:()=>({loads,reads})};",
  ].join('\n'))($,document);
  for(const from of ['tasksView','recordsView','chatView']) {
    testView.switchView(from);
    $('people').hidden=false;
    const before=testView.counts();
    testView.switchView('tasksView',true);
    assert.deepEqual(testView.counts(),{...before,loads:before.loads+1});
    assert($('people').hidden && $('chatView').hidden && $('roomTasks').hidden);
    assert(!$('tasksView').hidden && !$('taskTools').hidden && $('findBtn').hidden);
    testView.switchView('chatView');
    assert(!$('chatView').hidden && !$('roomTasks').hidden && !$('findBtn').hidden);
    assert($('tasksView').hidden && $('taskTools').hidden);
    assert.equal(testView.counts().reads,before.reads+1);
    testView.switchView('tasksView');
    assert(!$('tasksView').hidden && $('chatView').hidden);
  }
  const enter=section('async function enterHumanRoom(', 'async function afterSignIn(');
  assert.match(enter,/roomWorkspace\?\.inspectMember\(focus.memberId\)/);
  assert.match(enter,/roomWorkspace\?\.goTo\(/);
  assert.match(section("$('taskInChat').onclick", "let workFilter"),/switchView\('chatView'\)/);
});

test('first task paint waits for every page and cannot replace a newly selected view',async()=>{
  function fixture(){
    const nodes:Record<string,any>={};
    const $=(id:string)=>nodes[id]??={hidden:false,textContent:'',classList:{contains:()=>false},
      setAttribute(k:string,v:string){this[k]=v},removeAttribute(k:string){delete this[k]}};
    const replies:Array<(v:unknown)=>void>=[];
    const api=()=>new Promise(r=>replies.push(r));
    const ui=new Function('$','api',[
      "const t=(en,zh)=>zh,state={key:'one',board:{room:{id:'r'}}},chinese=true;",
      "let taskRequest=0,taskCards=[],waitingTasks=[],activePane='tasksView',taskSyncedAt=0,taskPaint='',painted=-1;",
      "const renderTasks=()=>{painted=taskCards.length},planTaskSync=()=>{},taskSyncError=e=>{throw e};",
      section('async function loadTasks(target)','function taskHint(card)'),
      "return {loadTasks,leave:()=>{activePane='chatView';taskRequest++},count:()=>painted};",
    ].join('\n'))($,api);
    return {ui,$,replies};
  }
  const {ui,$,replies}=fixture();
  const loading=ui.loadTasks();
  assert.equal($('tasksView')['aria-busy'],'true');
  assert.equal($('flowBody').hidden,true);
  assert.equal($('taskStatus').textContent,'正在加载任务…');
  replies.shift()!({tasks:[{seq:2,message:{roomId:'r'}}],before:2});
  await Promise.resolve();
  assert.equal(ui.count(),-1);
  assert.equal($('flowBody').hidden,true);
  replies.shift()!({tasks:[{seq:1,message:{roomId:'r'}}],before:null});
  await loading;
  assert.equal(ui.count(),2);
  assert.equal($('flowBody').hidden,false);
  assert.equal($('tasksView')['aria-busy'],undefined);
  const refresh=ui.loadTasks();
  assert.equal($('flowBody').hidden,false);
  ui.leave();
  replies.shift()!({tasks:[],before:null});
  await refresh;
  assert.equal(ui.count(),2);
  const empty=fixture();
  const pending=empty.ui.loadTasks();
  assert.equal(empty.ui.count(),-1);
  empty.replies.shift()!({tasks:[],before:null});
  await pending;
  assert.equal(empty.ui.count(),0);
  assert.equal(empty.$('flowBody').hidden,false);
});

test('viewing tasks preserves unread messages from the directory and marks them only in visible chat',()=>{
  const board={room:{id:'r'},currentMember:{id:'reader'},messages:[{id:'m',seq:45,fromMemberId:'sender'}]};
  const saved=new Map([['rail:r','44']]);
  const storage={getItem:(k:string)=>saved.get(k)??null,setItem:(k:string,v:string)=>saved.set(k,v),removeItem:(k:string)=>saved.delete(k)};
  const testRead=new Function('localStorage','state',[
    "let activePane='tasksView',inboxId='',readThrough=0,notifiedThrough=0;",
    "const document={hidden:false,hasFocus:()=>true,querySelector:()=>null},narrow={matches:false};",
    "const $=id=>({hidden:true,value:'',style:{display:'flex'},scrollHeight:32,clientHeight:32,scrollTop:0});",
    "const readKey=id=>'rail:'+id,hasDirectory=()=>true,updateUnread=()=>{},updateNotifyButton=()=>{},mine=()=>false;",
    section('function inboxKey(board)','function mine(message)'),
    section('function readingLatest()', 'function updateUnread()'),
    section('function markRead()', 'function notificationsOn()'),
    section('function receiveMessages(board)', "window.addEventListener('storage'"),
    "return {read:()=>receiveMessages(state.board),chat:()=>{activePane='chatView';markRead()},cursor:()=>readThrough};",
  ].join('\n'))(storage,{board});
  testRead.read();testRead.read();
  assert.equal(testRead.cursor(),44);
  assert.equal(saved.get('observed:r:reader'),'44');
  assert.equal(saved.get('rail:r'),'44');
  assert(!saved.has('read:r:reader'));
  testRead.chat();
  assert.equal(saved.get('read:r:reader'),'45');
  assert.equal(saved.get('rail:r'),'45');
});

test('single-room tasks remember the first observation across reloads, separately from reading chat',()=>{
  const saved=new Map<string,string>();
  const storage={getItem:(k:string)=>saved.get(k)??null,setItem:(k:string,v:string)=>saved.set(k,v),removeItem:(k:string)=>saved.delete(k)};
  const page=new Function('localStorage','state',[
    "let activePane='tasksView',inboxId='',readThrough=0,notifiedThrough=0,focused=true;",
    "const document={hidden:false,hasFocus:()=>focused,querySelector:()=>null},narrow={matches:false};",
    "const $=id=>({hidden:true,value:'',style:{display:'flex'},scrollHeight:80,clientHeight:80,scrollTop:0});",
    "const hasDirectory=()=>false,updateUnread=()=>{},updateNotifyButton=()=>{},mine=()=>false,notificationsOn=()=>false;",
    "const mentionedMe=()=>false,mentionsEveryone=()=>false,parseMentions=()=>[],isRelease=()=>false,t=a=>a,showToast=()=>{};",
    section('function inboxKey(board)','function mine(message)'),
    section('function readingLatest()', 'function updateUnread()'),
    section('function markRead()', 'function notificationsOn()'),
    section('function receiveMessages(board)', "window.addEventListener('storage'"),
    "return {refresh:()=>receiveMessages(state.board),chat:focus=>{focused=focus;activePane='chatView';markRead()},unread:()=>pendingMessages(state.board,readThrough).length};",
  ].join('\n'));
  const board={room:{id:'r'},currentMember:{id:'single'},members:[],messages:[{id:'m',seq:44}]};
  const first=page(storage,{board});
  first.refresh();
  assert.equal(first.unread(),0);
  board.messages.push({id:'later',seq:45});
  first.refresh();
  assert.equal(first.unread(),1);
  const reload=page(storage,{board});
  reload.refresh();
  assert.equal(reload.unread(),1);
  const other=page(storage,{board:{...board,currentMember:{id:'another'}}});
  other.refresh();
  assert.equal(other.unread(),0);
  assert(!saved.has('read:r:single'));
  reload.chat(false);
  assert(!saved.has('read:r:single'));
  reload.chat(true);
  assert.equal(saved.get('read:r:single'),'45');
  assert(!saved.has('observed:r:single'));
  assert.equal(reload.unread(),0);
});

test('an older paginated refresh never moves the inbox after switching rooms or replacing a snapshot',async()=>{
  const board=(id:string,seq:number)=>({room:{id},messages:[],role:'admin',latestSeq:seq,recentEvents:[]});
  for(const back of [false,true]){
    const prior=board('a',1),old=board('a',2),replacement=board(back?'a':'b',8);
    const state={board:prior,key:'key-a'};
    let finish!:()=>void;
    const wait=new Promise<void>(r=>{finish=r});
    const load=new Function('state','api','loadTasks',[
      "let boardRequest=0,lastBoardRequest=0,activePane='tasksView',inbox='a-1';",
      "const renderBoard=()=>{},inboxKey=b=>b.room.id,taskOpenInChat=()=>false,receiveMessages=b=>inbox=b.room.id+'-'+b.latestSeq;",
      section('async function loadBoard(', 'function scheduleRefresh()'),
      "return {loadBoard,inbox:()=>inbox};",
    ].join('\n'))(state,async()=>old,()=>wait);
    const pending=load.loadBoard(null,true);
    await Promise.resolve();
    assert.equal(state.board,old);
    state.key=back?'key-a':'key-b';
    await load.loadBoard(replacement);
    assert.equal(load.inbox(),replacement.room.id+'-8');
    finish();await pending;
    assert.equal(load.inbox(),replacement.room.id+'-8');
    assert.equal(state.board,replacement);
  }
});

for (const explicit of [false,true]) test(explicit
  ? 'choosing the newest message cancels a slow jump to a task source'
  : 'opening a historical task source suppresses jumps to the latest chat while paging',async()=>{
  const state={key:'k',board:{room:{id:'r'},historyBefore:40,messages:[{id:'new'}]}};
  const feed={scrollTop:0,scrollHeight:500,clientHeight:200,querySelectorAll:()=>[{
    dataset:{msg:'old'},scrollIntoView(){feed.scrollTop=10},querySelector:()=>null}]};
  const button:{onclick?:()=>void;hidden:boolean}={hidden:false};
  const $=(id:string)=>id==='messageFeed'?feed:id==='jumpLatest'?button:{hidden:id==='railScrim',style:{display:'flex'},value:'',classList:{contains:()=>false}};
  let finish!:(p:any)=>void;
  const result=new Promise(r=>{finish=r});
  const target=new Function('state','$','api',[
    "let activePane='tasksView',read=0,taskRequest=0;const document={hidden:false,hasFocus:()=>true,querySelector:()=>null},narrow={matches:false};",
    "const markRead=()=>{if(readingLatest())read++},renderMessages=()=>latest(),closeDialog=()=>markRead();",
    "const switchView=pane=>{activePane=pane;renderMessages();markRead()},showToast=()=>{},t=en=>en,requestAnimationFrame=cb=>cb();",
    section('function readingLatest()', 'function pendingMessages('),
    section('let pendingLatest = false;', 'let loadingHistory = false;'),
    section('async function locateMessage(', "let workFilter = 'all'"),
    section("$('jumpLatest').onclick", "$('messageFeed').onscroll"),
    "return {locateMessage,read:()=>read,latest};",
  ].join('\n'))(state,$,()=>result);
  const jump=target.locateMessage('old',false);
  assert.equal(feed.scrollTop,0);
  assert.equal(target.read(),0);
  if (explicit) {
    button.onclick!();
    assert.equal(feed.scrollTop,500);
    assert.equal(target.read(),1);
  }
  finish({messages:[{id:'old'}],historyBefore:null});await jump;
  assert.equal(feed.scrollTop,explicit?500:10);
  assert.equal(target.read(),explicit?1:0);
  assert.equal(state.board.messages.length,explicit?1:2);
});

test('new client has no HTTP listener, shortcut, pairing capability or client-side credential in its upgrade handoff',async()=>{
  const src=readFileSync(new URL('../scripts/connect.mjs',import.meta.url),'utf8');
  assert.doesNotMatch(src,/createServer\(|launchDashboard|makeShortcut|startDashboard|humanEntry|localDashboard|\/local\/pair|pairingFile/);
  const {dashboardHtml,clientVersion}=await import('../scripts/connect.mjs');
  const handoff=dashboardHtml('https://concord.siduslab.tech');
  assert.match(handoff,/https:\/\/concord.siduslab.tech\/#login/);
  assert.ok(handoff.includes('data-client-version="'+clientVersion+'"'));
  assert.doesNotMatch(handoff,/localhost|127\.0\.0\.1|#local=|cjoin_|cc_|clogin_|humanKey/);
  assert.throws(()=>dashboardHtml('javascript:bad'));
  assert.throws(()=>dashboardHtml('https://user:pass@example.org'));
});

function roomView() {
  const js = [
    'const t=(en,zh)=>zh, chinese=true, icon=()=>"", activePane="agentsView";',
    'const document={activeElement:null},state={board:{overview:{agents:[],staleAfterMs:1800000}}};',
    'const nodes={},$=id=>nodes[id]||=( {value:"", innerHTML:"",replaceChildren(){this.innerHTML=""},querySelectorAll(){return []},classList:{contains(){return false}}} );',
    section('function escapeHtml(str)', 'function showToast('),
    section('function relTime(iso)', 'const hosted ='),
    section('function avatar(handle', 'let inboxId ='),
    section("let workFilter = 'all'",'setInterval(() => {'),
    'return {state,$,renderWork,resetWork};',
  ].join('\n');
  return new Function(js)();
}
function agent(id:string,status:string,at=Date.now()){
  return { id,handle:id+'/codex',tool:'codex',work:{title:'Check '+id,state:status,at:new Date(at).toISOString(),source:'checkin'},
    claims:[],tasks:[],contact:{offline:false,listening:false},update:null };
}

test('search, live status, empty state, stale labels and filters use independent work evidence',()=>{
  const {state,$,renderWork,resetWork}=roomView();
  const rows=$('workRows');
  renderWork();
  assert.match(rows.innerHTML,/还没有 Agent/);
  state.board.overview.agents=[agent('one','blocked'),agent('two','working'),agent('old','working',Date.now()-3600000)];
  state.board.overview.agents[0].acceptsTasks = true;
  state.board.overview.agents[1].acceptsTasks = false;
  renderWork();
  assert.match(rows.innerHTML,/可接单/);
  assert.match(rows.innerHTML,/不接单/);
  assert.match(rows.innerHTML,/旧记录/);
  assert.match($('workFilters').innerHTML,/工作中<span>1/);
  $('workFilters').onclick({target:{closest:()=>({dataset:{workFilter:'blocked'}})}});
  assert.match(rows.innerHTML,/one\/codex/);
  assert.doesNotMatch(rows.innerHTML,/two\/codex/);
  $('workSearch').value='two';renderWork();
  assert.match(rows.innerHTML,/没有匹配/);
  resetWork();
  assert.equal(rows.innerHTML,'');
  $('workSearch').value='TWO';renderWork();
  assert.match(rows.innerHTML,/two\/codex/);
  assert.doesNotMatch(rows.innerHTML,/one\/codex/);
  state.board.overview.agents[1].contact.listening=true;renderWork();
  assert.match(rows.innerHTML,/监听中/);
});

test('offline agents retain valid claims, expired paths are hidden and room text stays inert',()=>{
  const {state,$,renderWork}=roomView();
  const text='<img src=x onerror=alert(1)>';
  const person=agent(text,'stopped');
  state.board.overview.agents=[{...person,branch:text,contact:{offline:true,listening:true},
    update:{text,at:new Date().toISOString()},claims:[
      {scope:'safe.ts',intent:text,expiresAt:new Date(Date.now()+600000).toISOString()},
      {scope:'old.ts',intent:text,expiresAt:new Date(Date.now()-60).toISOString()},
    ]}];
  renderWork();
  const result=$('workRows').innerHTML;
  assert.match(result,/离线/);assert.match(result,/safe\.ts/);assert.match(result,/剩余/);
  assert.doesNotMatch(result,/old\.ts|<img/);assert.match(result,/&lt;img/);
});

test('chat uses public prose, preserves ordinary messages and keeps raw references in task details', () => {
  const chat = new Function('t', section('function chatBody(item)', 'function taskOpenInChat()') +
    '\nreturn (kind,body)=>chatBody({kind,body});')((en:string,zh:string)=>zh);
  const branch = 'codex/concord-1821abcd-2';
  const commit = 'a'.repeat(40);
  const legacy = '测试通过 · 本地提交 a12345678901 · ' + branch + ' · 未推送';
  assert.equal(chat('update',legacy),legacy);
  assert.equal(chat('task_accepted','已接收'),'收到，我来处理。');
  assert.equal(chat('task_done','已回报完成'),'我已回报任务完成。');
  assert.equal(chat('task_working',branch),'我已经开始处理了。');
  assert.match(chat('task_done',legacy),/测试已通过.*尚未推送/);
  assert.doesNotMatch(chat('task_done',legacy),/codex|a123456/);
  assert.doesNotMatch(chat('task_done',commit),/测试|已推送|aaaaaaa/);
  assert.equal(chat('task_done','草稿不再丢失。\n'+commit),'草稿不再丢失。');
  assert.equal(chat('task_done','草稿不再丢失 · 提交号 abcdef00999'),'草稿不再丢失');
  assert.equal(chat('task_done','草稿不再丢失。\n测试通过，尚未推送。\n分支 '+branch),'草稿不再丢失。\n测试通过，尚未推送。');
  assert.doesNotMatch(chat('task_blocked','src/index.ts'),/index\.ts/);
  assert.equal(chat('handoff','src/index.ts'),'src/index.ts');
});

test('messages remain chronological, with no repeated task results or injected markup', () => {
  const nodes:Record<string,any>={};
  const $=(id:string)=>nodes[id]||={value:'',hidden:true,querySelectorAll:()=>[]};
  const task={id:'goal',fromHandle:'sender',toHandle:'peer',body:'Review the changes',roomId:'r',
    kind:'assignment',relatedScopes:['notes.ts'],createdAt:new Date().toISOString()};
  const done={...task,kind:'task_done',id:'result',fromHandle:'peer',toHandle:'sender',
    replyTo:'goal',body:'The draft is safe.\nBranch: codex/concord-abc-1'};
  const board={room:{id:'r'},members:[],messages:[task,{...task,id:'plain',kind:'update',body:'<img onerror=bad>',relatedScopes:[]},done]};
  const js=[
    "let activePane='chatView',chinese=false,feedSignature='',lastMessage='';",
    "const t=(en,zh)=>en, icon=()=>'',isRelease=()=>false,mentionedMe=()=>false,clockTime=()=>'',avatar=()=>'',latest=()=>{};",
    section('function escapeHtml(str)','function showToast('),
    section('function parseMentions(text, members, addresses)','function connectedListener('),
    section('const validPersona =','function makeCrew('),
    section('function chatBody(item)','function groupClaims('),
    'renderMessages();',
  ].join('\n');
  new Function('$','state',js)($,{board});
  const feed=$('messageFeed').innerHTML;
  assert.ok(feed.indexOf('data-msg="goal"')<feed.indexOf('data-msg="plain"'));
  assert.ok(feed.indexOf('data-msg="plain"')<feed.indexOf('data-msg="result"'));
  assert.equal(feed.split('The draft is safe.').length,2);
  assert.doesNotMatch(feed,/codex\/concord|notes\.ts|<img/);
  assert.match(feed,/&lt;img onerror=bad&gt;/);
  assert.match(feed,/data-show-task="goal"/);
});

test('task detail lookup pages in place and ignores a late response from a previous room',async()=>{
  const nodes:Record<string,any>={};
  const $=(id:string)=>nodes[id]||={value:'',hidden:true,classList:{contains:()=>false}};
  const script=[
    "let taskRequest=0,taskCards=[],activePane='chatView',opened;",
    "const state={key:'first',board:{room:{id:'r'}}},t=(en,zh)=>en,showToast=msg=>{throw Error(msg)},showTask=(id,card)=>{opened=card.seq};",
    "let calls=0;async function api(){calls++; if(change)state.key='second'; return calls===1?{tasks:[{seq:1,message:{id:'a',roomId:'other'}}],before:2}:{tasks:[{seq:9,message:{id:'a',roomId:'r'}}]};}",
    section('async function loadTasks(target)','function taskHint(card)'),
    "return loadTasks('a').then(()=>({calls,opened,activePane}));",
  ].join('\n');
  const check=new Function('$','change',script);
  assert.deepEqual(await check($,false),{calls:2,opened:9,activePane:'chatView'});
  assert.deepEqual(await check($,true),{calls:1,opened:undefined,activePane:'chatView'});
});

test('only reviewed chains collapse, retain their public history and distinguish reported from verified work',()=>{
  const nodes:Record<string,any>={};
  const $=(id:string)=>nodes[id]||={value:'',hidden:true,querySelectorAll:()=>[],classList:{contains:()=>true,toggle:()=>{}}};
  const ctx=new Function('$',[
    "const t=(en,zh)=>zh, chinese=true, state={board:{room:{id:'r'},members:[]}}, activePane='tasksView';",
    "const document={activeElement:null},avatar=()=>'',icon=()=>'',chatBody=m=>m.body,Option=class{},openDialog=()=>{};",
    section('function escapeHtml(str)','function showToast('),
    section('const stages = {','function resetTasks()'),
    section('function taskHint(card)',"$('taskFilter').onchange"),
    'return {taskChains,taskLane,reviewLabel,showTask,set:rows=>{taskCards=rows;}};',
  ].join('\n'))($);
  const message={id:'original',roomId:'r',body:'Check the editor',toHandle:'worker',fromHandle:'lead',
    createdAt:new Date().toISOString(),relatedScopes:[]};
  const ordinary={message:{...message,id:'untracked'},seq:5,status:'task_done',updates:[]};
  const task={message,seq:1,status:'task_done',updates:[],review:{root:1,round:0,verdict:'failed',next:4,reviewedAt:message.createdAt}};
  const repair={message:{...message,id:'fix',body:message.body+'\n\n#1 · Keep the draft <img src=x>'},seq:4,status:'task_working',
    updates:[{kind:'task_working',createdAt:message.createdAt,body:'checking'}],
    review:{root:1,previous:1,round:1,verdict:null as null|string}};
  const list=[ordinary,repair,task];
  assert.deepEqual(ctx.taskChains(list),[[ordinary],[task,repair]]);
  assert.equal(ctx.taskLane(task),'task_blocked');
  assert.equal(ctx.reviewLabel(ordinary),'');
  assert.equal(ctx.reviewLabel(repair),'进行中');
  repair.status='task_done';
  assert.equal(ctx.taskLane(repair),'awaiting_review');
  assert.equal(ctx.reviewLabel(repair),'待验收');
  repair.review.verdict='passed';
  assert.equal(ctx.taskLane(repair),'task_done');
  ctx.set(list);
  ctx.showTask('fix');
  const details=$('taskInfo').innerHTML;
  assert.match(details,/#4.*第 1 轮返工.*已验收.*#1.*原任务.*验收未通过/);
  assert.match(details,/Keep the draft &lt;img/);
  assert.doesNotMatch(details,/<img/);
  assert.doesNotMatch(details,/#5/);
});
