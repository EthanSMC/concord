import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AccessEnded,previewSource,previewText,titleKey} from '../scripts/room-preview-data.mjs';
import {roomPage} from '../scripts/room-preview-page.mjs';
import {servePreview} from '../scripts/room-preview-server.mjs';
import {taskViewParts} from '../scripts/task-view-parts.mjs';
import {readFileSync} from 'node:fs';

const at='2026-01-15T00:00:00.000Z';
const members=['left','right','third'].map((id,i)=>({id,handle:id+'/codex',roomId:'private-room',
  agentTool:'codex',token:'never-return-this',task:'private-checkin',listeningForMentions:i===0}));
const b={version:'2.4.1',room:{id:'private-room',name:'Room',adminToken:'no-admin'},currentMember:{id:'left'},latestSeq:8,
  role:'member',members:[...members,{id:'h',agentTool:'human',handle:'Pat'}],messages:[{body:'not-a-task'}]};
function task(seq:number,status='task_done') {
  const m={roomId:b.room.id,id:'secret-msg-'+seq,fromMemberId:'left',fromHandle:'left/codex',toHandle:'right/codex',
    body:'Check system '+seq,relatedScopes:['private-file'],createdAt:at,kind:'assignment'};
  return {message:m,seq,recipientId:'right',status,receipt:'private-receipt',result:'private-result',updates:status==='pending'?[]:[
    {replyTo:m.id,roomId:m.roomId,fromMemberId:'right',fromHandle:'right/codex',kind:status,createdAt:at,
      body:'Public response',result:'private-technical-logs',evidence:'private-proof'}
  ]};
}
const check=(val:any)=>val.room.id===b.room.id && val.currentMember.id==='left';
const readPage=(board:any,list:any[])=>async(path:string)=>path==='/api/board'?board:{tasks:list,before:null};

test('only reads the selected room and follows the exact task cursor; unknown, stale and private fields stay out',async()=>{
  const calls:string[]=[];
  let people=b.members;
  const source=previewSource({check,read:async(path:string)=>{
    calls.push(path);
    if(path==='/api/board') return {...b,members:people};
    if(path==='/api/tasks') return {tasks:[task(7),task(4,'task_blocked')],before:4};
    assert.equal(path,'/api/tasks?before=4');
    return {tasks:[task(3,'pending')],before:null};
  },labels:new Map([['left/codex',{portrait:2,label:'My local session'}]])});
  const first=await source();
  assert.deepEqual(calls,['/api/board','/api/tasks','/api/tasks?before=4','/api/board']);
  assert.deepEqual(first.tasks.map((c:any)=>c.seq),[7,4,3]);
  assert.equal(first.board.members.length,3);
  assert.deepEqual(first.tasks.map((c:any)=>c.status),['task_done','task_blocked','pending']);
  assert.equal(first.board.members[0].previewLabel,'My local session');
  assert.ok(first.tasks.every((c:any)=>!c.review&&!c.group));
  assert.equal(first.tasks[1].updates[0].body,'Public response');
  assert.equal(first.tasks[1].recipientId,first.board.members[1].id);
  assert.equal(first.tasks[1].message.fromMemberId,first.board.members[0].id);
  assert.doesNotMatch(JSON.stringify(first),/private-|never-return|secret-msg|private-room|no-admin|not-a-task|Pat|accessKey/);
  people=[...b.members].reverse();
  const second=await source();
  assert.deepEqual(second.board.members.reverse(),first.board.members);
  assert.equal(new Set(first.board.members.map((m:any)=>m.persona.nickname)).size,3);
});

test('fails closed on revoked identity, a different room, mismatched reports, truncated pages, or changed watermarks',async()=>{
  const a=task(7),u=a.updates[0];
  const source=(page:any,board:any=b)=>previewSource({check,read:readPage(board,[page])})();
  await assert.rejects(source(a,{...b,role:'admin'}),AccessEnded);
  await assert.rejects(source(a,{...b,currentMember:{id:'other'}}),AccessEnded);
  await assert.rejects(source(a,{...b,members:b.members.slice(1)}),AccessEnded);
  await assert.rejects(source({...a,message:{...a.message,roomId:'elsewhere'}}),AccessEnded);
  await assert.rejects(source({...a,updates:[{...u,fromMemberId:'third'}]}),AccessEnded);
  await assert.rejects(source({...a,updates:[{...u,replyTo:'different'}]}),AccessEnded);
  await assert.rejects(source({...a,status:'task_working'}),/state/);
  await assert.rejects(source({...a,review:{verdict:'passed'}}),/unsupported/);
  await assert.rejects(previewSource({check,read:async(path:string)=>path==='/api/board'?b:{tasks:[a],before:5}})(),/cursor/);
  await assert.rejects(previewSource({check,read:async(path:string)=>path==='/api/board'?b:{tasks:[a],before:7}})(),/sequence/);
  let seq=8;
  await assert.rejects(previewSource({check,read:async(path:string)=>path==='/api/board'?{...b,latestSeq:seq++}:{tasks:[a],before:null}})(),/changed/);
  let count=0;
  const retry=await previewSource({check,read:async(path:string)=>path==='/api/board'?
    {...b,latestSeq:count++===0?8:9}:{tasks:[task(count===1?7:9)],before:null}})();
  assert.deepEqual(retry.tasks.map((c:any)=>c.seq),[9]);
});

test('local short titles bind to this room, number and displayed text; sensitive fields are removed from projections',async()=>{
  const sample='Visible https://example.org/q?x=private-URL cc_fakefakefakefake /Users/example/test.env '+
    'C:\\Users\\example\\data.json Bearer private-key token=private-credential 123456 192.0.2.1 '+
    '-----BEGIN PRIVATE KEY-----never-export-----END PRIVATE KEY-----';
  assert.doesNotMatch(previewText(sample),/example|private-|test\.env|[0-9]{6}|never-export|cc_fake|192\.0\.2/);
  const a=task(4);
  const t=titleKey(b.room.id,4,a.message.body);
  const titles=new Map([[t,'Review the service']]);
  const many=previewSource({check,read:readPage(b,[a,task(2)]),titles});
  const first=await many();
  assert.equal(first.tasks[0].shortTitle,'Review the service');
  assert.equal(first.tasks[0].message.body,a.message.body);
  assert.equal(first.tasks[1].shortTitle,undefined);
  a.message.body='Replaced goal';
  assert.equal((await many()).tasks[0].shortTitle,undefined);
  assert.notEqual(titleKey('other',4,task(4).message.body),t);
});

test('search is client-side, number exact, and room preview preserves an unverified completion',async()=>{
  const html=roomPage();
  assert.doesNotMatch(html,/fixture-request|only-for-the-initiating|演示数据|#playTick|\/api\/agent\/|localStorage|sessionStorage/);
  assert.doesNotThrow(()=>new Function(html.split('<script>')[1].split('</script>')[0]));
  const src=readFileSync(new URL('../src/ui/index.html',import.meta.url),'utf8');
  const fragment=(a:string,b:string)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)+a.length));
  const goal=task(5),old=task(3,'task_blocked');
  old.updates[0].body='connection failed after #5';
  const snapshot=await previewSource({read:readPage(b,[goal,old,{...task(1,'pending'),permission:'waiting'}]),check})();
  const view=new Function('state',['const t=(a,b)=>b,chinese=true;',
    fragment('function relTime(iso)','const hosted ='),fragment('function chatBody(item)','function taskOpenInChat()'),
    fragment('const stages = {','function resetTasks()'),fragment('function taskHint(card)','const motionAllowed='),
    'return {flowModel,matchesPublicTask};'
  ].join('\n'))({board:snapshot.board});
  const {jobs,crew}=view.flowModel(snapshot.tasks,[],snapshot.board,Date.now());
  const match=(q:string)=>jobs.filter((j:any)=>view.matchesPublicTask(j,q,crew)).map((j:any)=>j.seq);
  assert.deepEqual(match('#5'),[5]);
  assert.deepEqual(match('connection failed'),[3]);
  assert.equal(match('@right/codex').length,3);
  assert.equal(match(snapshot.board.members[0].persona.nickname).length,3);
  assert.deepEqual(match('private-technical-logs'),[]);
  assert.deepEqual(jobs.map((j:any)=>j.lane),['task_done','task_blocked','permission']);
  assert.equal(jobs[0].checked,false);
  assert.match(jobs[1].next,/connection failed/);
  assert.ok(html.includes(taskViewParts().js));
});

test('the preview uses a single-use handoff and an expiring read-only session, with no room data in the page HTML',async t=>{
  let count=0,denied=false,offline=false;
  const server=await servePreview(async()=>{
    count++;
    if(denied)throw new AccessEnded();
    if(offline)throw Error('hidden details');
    return {goal:'room sample'};
  });
  t.after(server.stop);
  const get=(url:string,headers:Record<string,string>={},method='GET')=>fetch(url,{redirect:'manual',method,headers});
  const grab=await get(server.start);
  assert.equal(grab.status,303);
  const cookie=grab.headers.get('set-cookie')!.split(';')[0];
  assert.match(grab.headers.get('set-cookie')!,/HttpOnly/);
  assert.equal((await get(server.start)).status,404);
  assert.equal((await get(server.url)).status,403);
  const page=await get(server.url,{Cookie:cookie});
  assert.equal(page.status,200);
  assert.doesNotMatch(await page.text(),/room sample/);
  assert.match(page.headers.get('content-security-policy')!,/frame-ancestors 'none'/);
  const data=server.url+'data',headers={Cookie:cookie,'X-Room-Preview':'1'};
  assert.equal((await get(data,{Cookie:cookie})).status,403);
  assert.equal((await get(data,{...headers,Origin:'https://example.org'})).status,403);
  assert.equal((await get(data,headers,'POST')).status,403);
  assert.equal((await get(server.url+'api/tasks',headers)).status,404);
  assert.equal(count,0);
  const result=await get(data,headers);
  assert.match(result.headers.get('Cache-Control')!,/no-store/);
  assert.deepEqual(await result.json(),{goal:'room sample'});
  offline=true;
  const failed=await get(data,headers);
  assert.equal(failed.status,503);assert.equal(await failed.text(),'');
  offline=false;denied=true;
  assert.equal((await get(data,headers)).status,403);
  denied=false;
  assert.equal((await get(data,headers)).status,403);
  assert.equal(count,3);
});

test('expired local sessions cannot call the upstream reader',async t=>{
  let read=false;
  const s=await servePreview(async()=>{read=true;return {}},{lifetime:0});
  t.after(s.stop);
  assert.equal((await fetch(s.start)).status,410);
  assert.equal(read,false);
});
