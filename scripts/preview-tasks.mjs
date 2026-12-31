// Build a portable, offline preview from genuine in-memory queue and task
// transitions. No environment, credentials, network, or production data.
// node --import tsx scripts/preview-tasks.mjs /tmp/concord-factory.html
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { ChannelStore } from '../src/store.ts';
import { submitTask, updateTask } from '../src/assignments.ts';
import { controller } from '../test/task-policy-fixture.ts';

export function makePreviewRoom(store) {
  const room=store.createRoom('Concord');
  const cast = [
    ['MBP','codex'],['mini','codex'],['DSH','dsh'],['Agy','agy'],['Iris','claude'],['Otto','opencode'],
    ['Pico','codex'],['Luna','claude'],['Kite','codex'],['Nova','dsh'],['Echo','agy'],['Milo','claude'],
  ];
  const crew=cast.map(([owner,agentTool])=>store.createMember(room.id,{owner,agentTool}));
  crew.forEach((a,i)=>{
    const p=controller(store,a);
    if (i===11) p.mode('request_permission');
    else p.except();
  });
  const groups=['Windows 监听','邀请体验','实时通信'].map(title=>({id:randomUUID(),title}));
  const source=[0,3,1];
  const age = new Map();
  const startAt = Date.now();
  const actors=crew.map(({id},i)=>[id,cast[i][0]]);
  const give = (lead,to,task,condition,minutes=0,opts={})=>{
    const from=crew[source[lead]], target=crew[to];
    const {seq}=submitTask(store,from,{task:task+'\n验收标准：'+condition,to:target.handle,requestId:randomUUID(),
      group:groups[lead],reviewMode:'rework',...opts});
    age.set(seq,minutes);
    return {seq,from,target};
  };
  const report = (job,action,summary)=>updateTask(store,job.target,job.seq,
    {action,summary,...(action==='finish' && {result:'only-for-the-initiating-session'})});
  const decide=(job,pass)=>updateTask(store,job.from,job.seq,{action:'review',pass});
  const work = (job,msg)=>{report(job,'accept','已接手');report(job,'start',msg);return job};
  const finish = (job,msg)=>{report(job,'finish',msg);return job};
  const review = (job,msg)=>finish(work(job,'执行验收用例'),msg);
  const delivered = (job,msg)=>decide(review(job,msg),true);
  const history=[
    [0,1,'保留原会话身份','重连后仍是同一成员','已核对新旧身份',1168],
    [1,7,'整理加入流程','只在首次加入时确认','加入流程已核对',1030],
    [1,5,'核对邀请码提示','错误和失效分开提示','提示已分开',788],
    [2,6,'区分送达和开工','送达不改变执行状态','回执不再混淆',672],
    [2,2,'修复重连后重复提醒','一个事件只能提醒一次','已过滤重复提醒',635],
    [2,4,'补发断线期间的消息','从原位置继续收取','断线消息已补齐',509],
    [1,7,'标出即将过期的邀请','显示剩余有效期','剩余时间显示正确',476],
    [0,8,'隔离不同项目的监听','不同项目互不干扰','多项目验证通过',400],
    [0,9,'找回旧设备的身份','不新增重复成员','已用旧身份恢复',386],
    [0,5,'保留主动暂停状态','更新后依然暂停','暂停测试通过',320],
    [2,8,'核验消息顺序','先发先收','已核对记录顺序',202],
    [1,7,'修复邀请页返回路径','返回时保留原目标','浏览器回退正常',137],
    [2,0,'回执去重','重发两次只入队一次','重复写入已拦截',61],
    [0,1,'识别 Windows 启动入口','兼容带空格的目录','已在测试环境通过',38],
    [1,6,'显示六位码校验状态','等待时给出反馈','校验反馈已补齐',23],
  ];
  for (const [g,a,title,test,note,min] of history) delivered(give(g,a,title,test,min),note);
  const retry=review(give(1,7,'修复失效邀请页','刷新不能恢复邀请',13),'邀请已过期');
  decide(retry,false);
  const fix=submitTask(store,retry.from,{to:retry.target.handle,requestId:randomUUID(),
    task:store.permissions.row(retry.seq).goal+'\n\n#'+retry.seq+' · 刷新后按钮仍可点，请复测。',reviewMode:'rework',reworkOf:retry.seq});
  work({...retry,seq:fix.seq},'复测刷新后的按钮');
  age.set(fix.seq,6);
  const blocked=work(give(2,10,'验证弱网下的重连','断线后不漏消息',8),'正在回放离线记录');
  report(blocked,'block','等待接收端重新上线');
  give(0,11,'检查安装包权限','只读检查安装包清单',5);
  review(give(2,5,'缩短消息投递延迟','20 轮中至少 19 轮小于两秒',10),'20 轮全部在两秒内');
  const existing=review(give(1,4,'适配手机端邀请卡','窄屏可以看到完整期限',3),'已核对四种屏幕宽度');
  work(give(2,9,'合并连续进度提醒','同一目标只提醒一次',3),'正在检查去重逻辑');
  const main=work(give(0,1,'恢复意外停止的监听','进程停止后自动恢复',2),'模拟进程退出');
  const ready=work(give(0,2,'验证重启后自动连接','重启后恢复原会话',1),'正在跑 Windows 回归');
  give(1,8,'补充键盘操作','按回车后只提交一次',6);
  give(2,3,'核对跨会话顺序','两台设备看到的消息一致',4);
  const wait={action:'add',requestId:'fixture-request',task:'复测 DSH 单次回复\n验收标准：相同的消息只回复一次',
    requirements:{profile:'windows.dsh'},group:groups[0],minutes:60,reviewMode:'review'};
  store.workQueue.request(crew[0],wait);
  function snapshot(){
    const page=store.taskPage(room.id);
    for (const job of page.waiting) {
      job.created=startAt-2000;
      job.deadline=job.created+60*60000;
    }
    // Compress a fictional working day for the preview only.
    for (const c of page.tasks) {
      const elapsed=age.get(c.seq)||0;
      const stamp=(n)=>new Date(startAt-elapsed*60000+n*1500).toISOString();
      c.message.createdAt=stamp(-4);
      c.updates.forEach((u,i)=>u.createdAt=stamp(-3+i));
      if(c.review?.reviewedAt)c.review.reviewedAt=stamp(0);
    }
    return JSON.parse(JSON.stringify(page));
  }
  let queued;
  const events=[
    ['DSH 交回重启验证',()=>finish(ready,'重启后已连接原会话')],
    ['MBP 验收重启验证',()=>decide(ready,true)],
    ['DSH 空出一个位置',()=>{
      store.checkin(crew[2],{task:'测试准备完成',status:'idle',availability:{profiles:['windows.dsh'],availableSlots:1}});
      queued={from:crew[0],target:crew[2],seq:store.workQueue.request(crew[0],{requestId:wait.requestId,action:'status'}).seq};
    }],
    ['DSH 开始复测',()=>work(queued,'回放重复点名')],
    ['Agy 验收邀请卡',()=>decide(existing,true)],
    ['Echo 恢复重连验证',()=>report(blocked,'start','已重连，正在核对消息顺序')],
    ['mini 交回恢复测试',()=>finish(main,'进程退出后已自动恢复')],
    ['DSH 交回单次回复测试',()=>finish(queued,'两次点名重放仅回复一次')],
    ['MBP 确认单次回复',()=>decide(queued,true)],
    ['MBP 验收监听恢复',()=>decide(main,true)],
  ];
  return {room,crew,actors,events,snapshot,startAt};
}

function generate(){
  const store=new ChannelStore(':memory:',undefined,true);
  try {
    const fixture=makePreviewRoom(store);
    const {room,actors,crew,events,snapshot,startAt}=fixture;
    const frames=[snapshot()];
    for (const [,op] of events){ op(); frames.push(snapshot()); }
    const people=store.listPublicMembers(room.id).map(m=>({id:m.id,handle:m.handle,agentTool:m.agentTool,
      status:'idle',listeningForMentions:![crew[10].id,crew[11].id].includes(m.id)}));
    const data={frames,actors,startAt,captions:['等待接收端',...events.map(x=>x[0])],
      board:{room:{id:room.id,name:room.name},members:people,myTaskModes:crew.slice(0,4).map(({id})=>({memberId:id}))}};
    const output=JSON.stringify(data);
    if (/only-for-the-initiating-session|fixture-request|(?:cc|cadm|cjoin|cbrowser|chuman)_[\w-]{12,}/.test(output)) throw Error('Unexpected private record.');
    return output.replaceAll('<','\\u003c');
  } finally {store.close();}
}

// Reuse the application renderer verbatim. Only playback and the chrome of
// this offline file are synthetic. No API requests or task buttons are live.
import {pathToFileURL} from 'node:url';
export function previewHtml() {
  const source=readFileSync(new URL('../src/ui/index.html',import.meta.url),'utf8');
  function take(a,b) {
    const i=source.indexOf(a),j=source.indexOf(b,i+a.length);
    if(i<0||j<0)throw Error('Missing UI section '+a);
    return source.slice(i,j);
  }
  const part=take('<section id="tasksView"','<section id="decisionsView"').replace('data-view hidden','data-view');
  const tools=take('<div id="taskTools"','<div id="conflictBanner"').replace('id="taskTools" hidden','id="taskTools"');
  const modal=take('<div id="taskDetailModal"','<div id="repoModal"');
  const js=[
    take('function escapeHtml(str)','function showToast('),
    take('function relTime(iso)','const hosted ='),
    take('function chatBody(item)','function renderMessages('),
    take('const stages = {','async function loadTasks(target)'),
    take('function taskHint(card)',"$('taskInChat').onclick"),
    take('function openDialog(id)','async function copyInvite()')
  ].join('\n');
  return `<!doctype html><html lang="zh-CN" data-hosted="true" data-theme="light"><head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <title>Concord · 任务协作预览</title>
    ${take('<style>','</head>')}
    <style>
    .preview-tag {font-size:11px;color:var(--accent);background:var(--wash);border-radius:8px;padding:4px 8px}
    .preview-title {display:flex;align-items:center;gap:12px;min-width:0}
    #stepTitle {color:var(--muted);font-size:12px;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
    #app .preview-title .brand {display:flex}
    .preview-nav {gap:6px;display:flex;align-items:center}
    .preview-nav button {display:flex;align-items:center;justify-content:center;gap:5px;border:1px solid var(--border);border-radius:9px;min-width:33px;height:33px;font-weight:540;font-size:12px}
    .preview-nav button:hover {color:var(--accent);background:var(--wash)}
    .preview-nav button svg {width:14px;height:14px}
    #play {padding:0 12px}
    #playTick {width:100%;height:2px;background:var(--panel-2);flex:none}
    #playTick i {display:block;height:100%;background:var(--accent);transition:width .25s}
    #app .topbar .spacer {display:block}
    #app #taskTools:before {display:none}
    #app #taskTools .goal-select {padding-left:0}
    #taskInChat {display:none}
    #taskInfo {padding-bottom:10px}
    #app .topbar {height:63px}
    @media(max-width:560px){#stepTitle,#counter{display:none} .preview-title{gap:7px} .preview-tag{white-space:nowrap} #play{padding:0 6px} #app #flowTheme{display:flex}}
    @media(max-width:760px){#app #flowTheme{display:flex}}
    @media(max-width:420px){#app .brand{font-size:16px}#app .brand-mark{width:27px;height:27px}.preview-tag {padding:3px 5px;font-size:10px} #play{font-size:0;gap:0} .preview-nav{gap:4px}}
    </style></head>
    ${take('<body>','<section id="humanGate"')}
    <div class="app" id="app"><header class="topbar">
    <div class="preview-title"><span class="brand"><span class="brand-mark"><svg aria-hidden="true"><use href="#i-messages-square"></use></svg></span>Concord</span>
    <span class="preview-tag">演示数据</span></div>
    <span class="spacer"></span><span id="stepTitle"></span><span class="hint" id="counter"></span>
    <div class="preview-nav">
      <button id="previous" aria-label="上一步" title="上一步"><svg viewBox="0 0 20 20"><path d="M5 4v12m10-12-8 6 8 6Z"/></svg></button>
      <button id="play"></button>
      <button id="next" aria-label="下一步" title="下一步"><svg viewBox="0 0 20 20"><path d="M15 4v12M5 4l8 6-8 6Z"/></svg></button>
    </div></header><div id="playTick"><i></i></div>
    <main class="workspace"><section class="chat"><div class="view-heading" id="viewHeading">${tools}
    ${part}</section></main></div>${modal}
    <button id="themeBtn" hidden></button><script>
    const data=${generate()};
    const $=id=>document.getElementById(id);
    const icon=name=>'<svg aria-hidden="true"><use href="#i-'+name+'"></use></svg>';
    const state={board:data.board},chinese=true,t=(en,zh)=>zh,activePane='tasksView';
    const names=new Map(data.actors),roomWorkspace={nameOf:id=>names.get(id)};
    const markRead=()=>{},root=document.documentElement;
    ${js}
    for(const el of document.querySelectorAll('[data-zh]'))el.textContent=el.dataset.zh;
    for(const el of document.querySelectorAll('[data-title]')) {
      el.title=el.dataset.title.split('|')[1];el.setAttribute('aria-label',el.title);
    }
    let index=0,playing=motionAllowed(),timer;
    const offset=Date.now()-data.startAt;
    for(const page of data.frames){
      for(const q of page.waiting){q.created+=offset;q.deadline+=offset}
      for(const c of page.tasks){
        for(const m of [c.message,...c.updates])m.createdAt=new Date(Date.parse(m.createdAt)+offset).toISOString();
        if(c.review?.reviewedAt)c.review.reviewedAt=new Date(Date.parse(c.review.reviewedAt)+offset).toISOString();
      }
    }
    function toggle(on){
      playing=on;clearInterval(timer);
      $('play').innerHTML=(on?'<svg viewBox="0 0 20 20"><path stroke-width="3.6" d="M6.5 5v10m7-10v10"/></svg>暂停':
        '<svg viewBox="0 0 20 20"><path d="M5 4l11 6-11 6Z"/></svg>播放');
      $('play').setAttribute('aria-label',playing?'暂停':'播放');
      if(playing)timer=setInterval(()=>{if(!document.hidden) step(1)},3400)
    }
    function step(by) {
      const page=data.frames[index=(index+by+data.frames.length)%data.frames.length];
      $('stepTitle').textContent=data.captions[index];
      $('counter').textContent=(index+1)+' / '+data.frames.length;
      $('playTick').firstElementChild.style.width=((index+1)*100/data.frames.length)+'%';
      taskCards=page.tasks;waitingTasks=page.waiting;
      renderTasks(by>0&&index>0);
    }
    $('themeBtn').onclick=()=>{root.dataset.theme=root.dataset.theme==='light'?'dark':'light'};
    $('previous').onclick=()=>{toggle(false);step(-1)};
    $('next').onclick=()=>{toggle(false);step(1)};
    $('play').onclick=()=>toggle(!playing);
    document.addEventListener('click',e=>{
      if(e.target.closest('[data-task-id]')) toggle(false);
      if(e.target.closest('[data-close-modal]')||e.target===$('taskDetailModal'))closeDialog($('taskDetailModal'));
    });
    document.addEventListener('keydown',e=>{
      if(e.key==='Escape'&&$('taskDetailModal').classList.contains('open'))closeDialog($('taskDetailModal'));
    });
    toggle(playing);step(0);
    </script></body></html>`;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if(!process.argv[2]) throw Error('Provide an HTML output path.');
  writeFileSync(process.argv[2],previewHtml());
}
