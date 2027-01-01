import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {submitTask,taskReceipt,updateTask} from '../src/assignments.js';
import {ChannelStore} from '../src/store.js';
import {createChannelServer} from '../src/server.js';
import {dashboardTitle,excerpt,previewText,titleKey} from '../src/task-display.js';
import {displayDigest,importRoomDisplay} from '../src/room-display-import.js';
import {controller} from './task-policy-fixture.js';
import {roomPage} from '../scripts/room-preview-page.mjs';

test('one-time room display import is scoped, atomic and leaves tasks, grants and original names intact',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'import-room-'));
  const path=join(dir,'prior.db');
  // Node runs after hooks in registration order and a failing hook can
  // skip later hooks. On Windows a live SQLite handle prevents removal.
  let open:ChannelStore|DatabaseSync|undefined;
  let server:ReturnType<typeof createChannelServer>|undefined;
  t.after(async()=>{
    try { await server?.stop(); }
    finally {
      try { open?.close(); }
      finally { rmSync(dir,{recursive:true,force:true,maxRetries:3}); }
    }
  });
  const old=open=new ChannelStore(path,undefined,true);
  const room=old.createRoom('Example','https://github.com/example/room');
  const other=old.createRoom('Second');
  const lead=old.createMember(room.id,{owner:'lead',agentTool:'codex'});
  const exec=old.createMember(room.id,{owner:'agent',agentTool:'codex'});
  const shadow=old.createMember(other.id,{owner:'agent',agentTool:'codex'});
  const observer=old.humans.create({name:'Observer'});
  old.humans.link(observer.id,room.id,null);
  controller(old,exec).except();
  const task='Review the public behavior of this integration for the current release. https://example.invalid/download';
  const input={to:exec.handle,task,requestId:'example',files:['private-note.ts']};
  const item=submitTask(old,lead,input);
  assert('seq' in item);
  const {seq}=item;
  updateTask(old,exec,seq,{action:'start'});
  updateTask(old,exec,seq,{action:'block',summary:'Waiting for device',result:'private details'});
  const receipt=taskReceipt(old,lead,seq);
  const policy=old.intake.status(exec);
  const events=old.listEventsSince(room.id,0,100);
  old.close();
  open=undefined;
  const db=open=new DatabaseSync(path);
  db.exec('DROP TRIGGER anchor_agent_persona; DROP TRIGGER create_agent_persona; DROP TABLE agent_personas; DROP TABLE task_display_titles; DROP TABLE agent_display_labels;');
  const row={member:exec.id,handle:exec.handle};
  const caption='Confirm integration behavior';
  const approved={
    room:displayDigest(room.id,room.name,room.repoUrl!),
    agents:[{fingerprint:displayDigest(room.id,row.member,row.handle),portrait:1,label:'Desktop'}],
    titles:[{seq,preview:titleKey(room.id,seq,previewText(task)),fingerprint:titleKey(room.id,seq,task),title:caption}],
  };
  const mismatch=(data:unknown)=>{
    assert.throws(()=>importRoomDisplay(db,data));
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='agent_personas'").get(),undefined);
  };
  mismatch({...approved,room:displayDigest(other.id,other.name,'')});
  mismatch({...approved,agents:[{...approved.agents[0],fingerprint:displayDigest(room.id,shadow.id,shadow.handle)}]});
  mismatch({...approved,titles:[{...approved.titles[0],title:'https://invalid.invalid'}]});
  mismatch({...approved,titles:[{...approved.titles[0],fingerprint:titleKey(room.id,seq,task+'-new')}]});
  mismatch({...approved,titles:[{...approved.titles[0],seq:seq+1}]});
  mismatch({...approved,agents:[...approved.agents,...approved.agents]});
  assert.deepEqual(importRoomDisplay(db,approved),{members:1,titles:1});
  assert.throws(()=>importRoomDisplay(db,approved),/already been assigned/);
  assert.equal(dashboardTitle(db,room.id,seq,task),caption);
  assert.notEqual(dashboardTitle(db,room.id,seq,task+'-new'),caption);
  assert.notEqual(dashboardTitle(db,other.id,seq,task),caption);
  db.close();
  open=undefined;
  const store=open=new ChannelStore(path,undefined,true);
  server=createChannelServer({store,port:0});
  const {url}=await server.start();
  const get=async(token:string,route:string)=>{
    const r=await fetch(url+route,{headers:{Authorization:'Bearer '+token}});
    assert.equal(r.status,200);
    return r.json();
  };
  assert.deepEqual(store.intake.status(exec),policy);
  assert.deepEqual(taskReceipt(store,lead,seq),receipt);
  assert.deepEqual(store.listEventsSince(room.id,0,100),events);
  const board=await get(lead.token,'/api/board?view=dashboard');
  const worker=board.members.find((m:any)=>m.id===exec.id);
  assert.equal(worker.handle,exec.handle);
  assert.match(worker.persona.agentId,/^pub_[a-f0-9]{32}$/);
  assert.deepEqual(worker.persona,{agentId:worker.persona.agentId,label:'Desktop',nickname:'Pico',portrait:1});
  assert.notDeepEqual(store.joinSnapshot(other.id).members[0].persona,worker.persona);
  assert.equal(store.joinSnapshot(other.id).members[0].persona?.label,undefined);
  assert.match(JSON.stringify(store.network.snapshot(observer.id,true)),/"label":"Desktop"/);
  const panel=await get(lead.token,'/api/tasks?view=dashboard');
  assert.equal(panel.tasks[0].shortTitle,caption);
  assert.equal(panel.tasks[0].status,'task_blocked');
  assert.equal(panel.tasks[0].updates.at(-1).body,'Waiting for device');
  assert.match(panel.tasks[0].message.body,/已隐藏/);
  assert.doesNotMatch(JSON.stringify(panel),/private-note|private details|example\.invalid|fingerprint|accessKey/);
  assert.equal((await get(lead.token,'/api/tasks')).tasks[0].message.body,task);
  assert.equal((await get(shadow.token,'/api/tasks?view=dashboard')).tasks.length,0);
  assert.equal((await fetch(url+'/api/tasks?view=dashboard')).status,401);
  const next=store.createMember(room.id,{owner:'new',agentTool:'codex'});
  assert.equal(new Set(store.joinSnapshot(room.id).members.map(m=>m.persona?.portrait)).size,3);
  assert.equal(store.getMemberByToken(next.token)?.handle,next.handle);
  const queue=store.workQueue.request(lead,{action:'add',requestId:'pending',task,requirements:{profile:'web'},minutes:10});
  assert.equal(queue.state,'queue_waiting');
  const waiting=(await get(lead.token,'/api/tasks?view=dashboard')).waiting[0];
  assert.equal(waiting.shortTitle,excerpt(previewText(task)));
  assert.doesNotMatch(JSON.stringify(waiting),/example\.invalid/);
  assert.equal((await get(lead.token,'/api/tasks')).waiting[0].goal,task);
});

test('task search, filters and refresh are hosted controls, with one shared search input in the private preview',()=>{
  const html=readFileSync(new URL('../src/ui/index.html',import.meta.url),'utf8');
  for (const page of [html,roomPage()]) {
    assert.equal(page.split('id="roomQuery"').length,2);
    assert.equal(page.split("$('roomQuery').oninput").length,2);
    assert.match(page,/摘要 · 查看脱敏任务原文/);
    assert.match(page,/近 30 天/);
  }
  assert.match(html,/\/api\/tasks\?view=dashboard/);
  assert.match(html,/\$\('reloadTasks'\).onclick=refreshTasksNow/);
  assert.match(html,/state.taskSearch=\$\('roomQuery'\).value=''/);
  assert.doesNotMatch(html,/room-preview|fixture-request|\/preview\//);
  assert.equal(excerpt('短任务'),undefined);
  assert.equal(excerpt('🏠'.repeat(60)),'🏠'.repeat(40)+'…');
  assert.equal(excerpt('Release the index. '+'x'.repeat(60)),'Release the index');
});
