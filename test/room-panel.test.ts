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

test('the room opens on agent progress and keeps observation and administration without a composer', () => {
  new Function(html.split('<script>')[1].split('</script>')[0]);
  assert.match(html,/data-pane="agentsView" class="nav-btn active"/);
  assert.match(html,/let activePane = 'agentsView'/);
  for (const id of ['workSearch','workFilters','workRows','messageFeed','searchInput','tasksView','decisionsView',
    'activityView','manageMembers','inviteBtn','peopleBtn','taskInChat']) assert.ok(html.includes('id="' + id + '"'),id);
  assert.doesNotMatch(html,/messageForm|taskForm|decisionForm|data-mention=|mentionMenu|msgBodyInput|pairCode|\/local\/|newTaskModal/);
  assert.doesNotMatch(html,/api\('\/api\/(?:messages|tasks|decisions)',/);
  const uses = [...html.matchAll(/\$\('([^']+)'\)/g)].map(m=>m[1]);
  const declared = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]));
  assert.deepEqual([...new Set(uses.filter(id=>!declared.has(id)))], []);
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
