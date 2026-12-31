// Shared presentation only. Neither the playback fixture nor a room session
// is part of this module.
import {readFileSync} from 'node:fs';

export function taskViewParts(){
  const source=readFileSync(new URL('../src/ui/index.html',import.meta.url),'utf8');
  function take(a,b) {
    const i=source.indexOf(a),j=source.indexOf(b,i+a.length);
    if(i<0||j<0)throw Error('Missing UI section '+a);
    return source.slice(i,j);
  }
  const part=take('<section id="tasksView"','<section id="decisionsView"').replace('data-view hidden','data-view');
  const tools=take('<div id="taskTools"','<div id="conflictBanner"').replace('id="taskTools" hidden','id="taskTools"')
    .replace('placeholder="Task #, keyword or Agent"', 'placeholder="搜索任务号、关键词或 Agent" aria-label="搜索任务"');
  const modal=take('<div id="taskDetailModal"','<div id="repoModal"');
  const js=[
    take('function escapeHtml(str)','function showToast('),
    take('function relTime(iso)','const hosted ='),
    take('function chatBody(item)','function renderMessages('),
    take('const stages = {','function taskSyncError(error)'),
    take('function taskHint(card)',"$('taskInChat').onclick"),
    take('function openDialog(id)','async function copyInvite()')
  ].join('\n');
  return {part,tools,modal,js,style:take('<style>','</head>'),symbols:take('<body>','<section id="humanGate"')};
}
