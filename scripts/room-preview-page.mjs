import {taskViewParts} from './task-view-parts.mjs';

// The page is a data-free shell. The server supplies only a room projection.
export function roomPage(){
  const {part,tools,modal,js,style,symbols}=taskViewParts();
  const search='<label id="roomFind"><svg aria-hidden="true"><use href="#i-search"/></svg>'+
    '<input id="roomQuery" type="search" maxlength="128" placeholder="搜索任务号、关键词或 Agent" aria-label="搜索任务" autocomplete="off"></label>';
  return `<!doctype html><html lang="zh-CN" data-theme="light" data-hosted="true">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Concord · 群任务</title>${style}
    <style>
      #app .topbar {height:63px;gap:12px;padding-inline:18px}
      #app .topbar>.spacer {display:block}
      #app .brand {display:flex;flex:none}
      #statusBadge {display:inline-flex;align-items:center;gap:6px;background:color-mix(in srgb,var(--emerald) 9%,var(--bg));
        color:var(--emerald);padding:4px 10px;border-radius:16px;font-size:12px;font-weight:600;white-space:nowrap}
      #statusBadge::before {content:'';width:6px;height:6px;border-radius:50%;background:currentColor}
      #statusBadge.wait {color:var(--muted);background:var(--panel)}
      #statusBadge.warn {background:var(--panel);color:var(--rose)}
      #roomStats,#lastSync {font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}
      #roomStats b {font-weight:620;color:var(--text)}
      #reloadRoom {color:var(--accent);background:var(--wash);border:0;gap:6px;height:32px;min-height:32px;white-space:nowrap;
        padding-inline:10px;flex:none}
      #reloadRoom svg {width:15px;height:15px}
      #reloadRoom[disabled] svg {animation:refreshing 1.4s infinite linear}
      @keyframes refreshing { to { transform:rotate(360deg) } }
      #app #viewHeading {padding:10px 18px}
      #app #taskTools:before,#taskInChat,#taskTools>.spacer {display:none}
      #app #taskTools {gap:10px}
      #goalName {white-space:nowrap}
      #app #taskTools .goal-select {padding:0;flex:none}
      #roomFind {position:relative;display:flex;align-items:center;gap:7px;margin-left:auto;min-width:42px;
        width:min(34%,340px);color:var(--muted);height:34px;padding:0 9px;background:var(--panel);
        border-radius:9px;border:1px solid var(--border);font-weight:440}
      #roomFind:focus-within {outline:2px solid var(--accent);outline-offset:1px}
      #roomFind svg {width:15px;height:15px}
      #roomQuery {min-width:0;flex:1;background:none;border:none;outline:0;font-size:12px;color:var(--text);padding:0}
      #taskInfo h3 {font-size:16px;font-weight:620;line-height:1.5;white-space:pre-wrap}
      .preview-original {border:1px solid var(--border);background:var(--panel);border-radius:10px;font-size:13px}
      .preview-original summary {padding:10px 12px;color:var(--accent);font-weight:520}
      .preview-original p {padding:0 12px 13px;white-space:pre-wrap;overflow-wrap:anywhere}
      #taskInfo {padding-bottom:10px}
      #taskInfo .task-log li p {max-height:12em;overflow:auto}
      #guardNote {padding:8px 14px;background:var(--wash);color:var(--accent);font-size:12px}
      #roomNotes {color:var(--muted);font-size:11px;margin:0 16px 9px;display:flex;
        gap:10px;justify-content:space-between;align-items:center;flex-wrap:wrap}
      #app .topbar #reloadRoom {width:auto}
      #taskLanes [data-stage=task_done] .fc-status svg {display:none}
      #taskLanes [data-stage=task_done] .fc-status::before {content:'';border-radius:50%;height:5px;width:5px;background:var(--bg)}
      .fc-route span:first-child {flex:0 1 auto}
      .fc-roster .fc-person small {font-family:inherit;letter-spacing:0}
      .task-card .fc-meta time {font-variant-numeric:tabular-nums}
      .fc-desk-top b {overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .fc-cards {scrollbar-gutter:stable}
      #app #flowTheme {display:flex}
      .task-lane h2 {white-space:nowrap}
      [data-stage="permission"] {--lane:var(--amber)}
      [data-stage="returned"] {--lane:var(--muted)}
      [data-stage="uncertain"] {--lane:var(--rose)}
      [data-stage="permission"] .fc-status {border-radius:4px;background:var(--amber)}
      [data-stage="permission"] .fc-status:before {content:'';width:3px;height:6px;border-inline:1.5px solid var(--bg)}
      [data-stage="returned"] .fc-status:before {content:'';width:6px;height:1.5px;background:var(--bg)}
      .task-lane[data-stage="permission"] {background:color-mix(in srgb,var(--amber) 4%,var(--bg));
        border-color:color-mix(in srgb,var(--amber) 15%,var(--bg))}
      [data-stage="permission"] .fc-note,.task-lane[data-stage="permission"] h2 {color:var(--amber)}
      .task-lane .task-card strong { -webkit-line-clamp:3;font-weight:580 }
      .task-lane .task-card .fc-note {font-size:12px}
      [data-stage="task_done"] .fc-status {background:var(--emerald)}
      .task-lanes:has(.task-lane:only-child) .fc-cards {display:grid;grid-template-columns:repeat(auto-fill,minmax(min(220px,100%),1fr));align-content:start;gap:8px}
      .task-lanes:has(.task-lane:only-child) .task-card {margin-bottom:0}
      .fc-desk-top small {max-width:58%;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
      .fc-log time {flex:none}
      .fc-chart {gap:1px}
      @media(max-width:805px) {
        #app .topbar {gap:9px;height:57px;padding-inline:12px}
        #app #viewHeading {padding-inline:12px}
        #app #taskTools {gap:7px}
        #roomFind {width:40%}
        #roomNotes {font-size:10.5px;margin-inline:12px;gap:3px}
        #roomStats,#lastSync {font-size:11px}
        #roomFind input {font-size:12px}
        #statusBadge {font-size:11px;padding:4px 7px}
        #app .brand {font-size:16px}
        #app .brand-mark {width:28px;height:28px}
        #app .brand-mark svg {width:18px;height:18px}
        .task-lane .task-card .fc-note {font-size:11px}
        .fc-roster {gap:3px}
        .fc-roster .fc-person {width:clamp(49px,9.15vw,64px);padding-inline:1px}
        .fc-person small {font-size:10px}
        .fc-roster .fc-ring {margin-bottom:1px}
        .fc-cards {scrollbar-gutter:auto}
        .task-lane h2 {gap:4px}
        #taskLanes .fc-route>span:first-child {flex:0 1 auto}
      }
      @media(max-width:565px) {
        #app #viewHeading {padding:7px 10px}
        #app #taskTools {gap:5px}
        #app #flowTheme {min-width:26px;width:26px;padding:0}
        #roomFind {width:auto;flex:1;padding-inline:6px;gap:4px}
        #roomFind input {font-size:12px}
        #roomQuery::placeholder {font-size:11px}
        .fc-roster .fc-person {width:59px}
        #roomStats {display:none}
        #roomNotes {padding:0;margin:0 10px 5px}
        #roomNotes span:last-child {display:none}
        #app #taskTools .goal-select {font-size:13px}
        #reloadRoom span {display:none}
        #app #reloadRoom {width:32px;padding:0}
        #taskFilter {max-width:99px}
        #taskTools .goal-select>svg {display:none}
        .task-lane .task-card .fc-note {font-size:12px}
        #taskChips button {font-size:11.5px}
        #lastSync {font-size:10.5px}
      }
      @media(max-width:385px) {
        #app .topbar {gap:4px}
        #app .brand {font-size:14px}
        #app .brand-mark {width:24px;height:24px}
        #statusBadge {padding:4px 6px;font-size:10px}
        #taskFilter {width:85px}
      }
    </style>
  </head>
  ${symbols}
    <div id="app" class="app">
      <header class="topbar">
        <span class="brand"><span class="brand-mark"><svg aria-hidden="true"><use href="#i-messages-square"/></svg></span><span id="roomName">Concord</span></span>
        <span id="statusBadge" role="status" class="wait">核对中</span>
        <span id="roomStats"></span><span class="spacer"></span>
        <time id="lastSync"></time>
        <button id="reloadRoom" class="tool" type="button" title="刷新房间" aria-label="刷新房间"><svg aria-hidden="true"><use href="#i-refresh"/></svg><span>刷新</span></button>
      </header>
      <div id="guardNote" role="status">正在核对房间身份和任务…</div>
      <main class="workspace" hidden><section class="chat">
        <div class="view-heading" id="viewHeading">${tools.replace('<select id="taskFilter"',search+'<select id="taskFilter"')}
        ${part}
      </section></main>
      <footer id="roomNotes" hidden><span></span><span>昵称与短标题仅用于预览 · 点击卡片核对原文</span></footer>
    </div>
    ${modal}<button id="themeBtn" hidden></button>
    <script>
    const $=id=>document.getElementById(id), icon=name=>'<svg aria-hidden="true"><use href="#i-'+name+'"></use></svg>';
    const root=document.documentElement, main=document.querySelector('main');
    const state={board:null,taskSearch:''},chinese=true,t=(en,zh)=>zh,activePane='tasksView';
    const markRead=()=>{};
    ${js}
    for(const el of document.querySelectorAll('[data-zh]'))el.textContent=el.dataset.zh;
    for(const el of document.querySelectorAll('[data-title]')) {
      el.title=el.dataset.title.split('|')[1];el.setAttribute('aria-label',el.title);
    }
    const status=$('statusBadge'),note=$('guardNote'),foot=$('roomNotes'),sync=$('lastSync');
    let pending=false,locked=false,updatedAt=0,timer;
    function setNote(s,kind,label){
      note.hidden=!s;
      note.textContent=s;
      status.textContent=label;
      status.className=kind;
    }
    function forget() {
      if ($('taskDetailModal').classList.contains('open')) { $('taskDetailModal')._returnFocus=$('reloadRoom'); closeDialog($('taskDetailModal')); }
      stopTaskMotion();
      taskCards=[];waitingTasks=[];state.board=null;
      main.hidden=foot.hidden=true;
      state.taskSearch=$('roomQuery').value=selectedGoal=selectedAgent=taskFocus=selectedLane='';
      for(const id of ['roomStats','taskInfo','taskLanes','taskCrew','taskLive','taskChart','taskGoals','taskChips','taskFilter','goalFilter','goalName','lastSync']) $(id).replaceChildren();
      delete $('taskFilter')._options;delete $('goalFilter')._options;
      $('roomName').textContent='Concord';
    }
    async function refresh() {
      if (pending||locked||document.hidden) return;
      pending=true;clearTimeout(timer);
      $('reloadRoom').disabled=true;
      status.setAttribute('aria-busy','true');
      try{
        const response=await fetch('./data',{cache:'no-store',redirect:'error',headers:{'X-Room-Preview':'1'},signal:AbortSignal.timeout(32000)});
        if ([401,403,404,410].includes(response.status)){
          locked=true;forget();setNote('房间授权已失效或本机预览已结束。','warn','已停止');return;
        }
        if(!response.ok)throw Error();
        const data=await response.json(),b=data.board;
        const animate=!!state.board && !main.hidden;
        state.board=b;taskCards=data.tasks;
        const listening=b.members.filter(m=>m.listeningForMentions&&m.status!=='offline').length;
        $('roomName').textContent=b.room.name;
        $('roomStats').textContent=b.members.length+' 个 Agent · '+listening+' 个监听中';
        sync.textContent='同步于 '+new Date(data.asOf).toLocaleTimeString('zh-CN',{hour12:false});
        sync.title='当前窗口每 60 秒同步一次';
        foot.firstElementChild.textContent='线上 '+data.version+' · '+taskCards.length+' 项任务 · '+taskCards.reduce((sum,c)=>sum+c.updates.length,0)+' 条公开回执';
        main.hidden=foot.hidden=false;
        renderTasks(animate);
        updatedAt=Date.now();
        setNote('','','群内只读');
      }catch{
        if(Date.now()-updatedAt>150000) forget();
        setNote(state.board?'同步失败，当前显示上次成功读取的数据。':'暂时无法核实房间数据，请稍后刷新。','warn',state.board?'上次同步':'同步失败');
      }finally{
        pending=false;
        status.removeAttribute('aria-busy');
        $('reloadRoom').disabled=locked;
        if(!locked&&!document.hidden) timer=setTimeout(refresh,60000);
      }
    }
    $('reloadRoom').onclick=refresh;
    $('themeBtn').onclick=()=>{root.dataset.theme=root.dataset.theme==='light'?'dark':'light'};
    $('roomQuery').oninput=e=>{state.taskSearch=e.target.value.trim();focusTasks(selectedGoal,selectedAgent)};
    $('clearTaskFocus').onclick=()=>{state.taskSearch=$('roomQuery').value='';focusTasks('','')};
    document.addEventListener('click',e=>{
      if(e.target.closest('[data-close-modal]')||e.target===$('taskDetailModal'))closeDialog($('taskDetailModal'));
    });
    document.addEventListener('keydown',e=>{
      if(e.key==='Escape'&&$('taskDetailModal').classList.contains('open'))closeDialog($('taskDetailModal'));
    });
    document.addEventListener('visibilitychange',()=>{
      clearTimeout(timer);
      if(document.hidden) return;
      if(Date.now()-updatedAt>60000) {main.hidden=foot.hidden=true;setNote('重新核对访问权限…','wait','核对中');}
      refresh();
    });
    window.addEventListener('pagehide',()=>{clearTimeout(timer);forget()});
    window.addEventListener('pageshow',e=>{if(e.persisted)refresh()});
    refresh();
    </script>
  </body></html>`;
}
