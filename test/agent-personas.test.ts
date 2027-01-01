import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {personaFor} from '../src/agent-personas.js';
import {ChannelStore} from '../src/store.js';
import {submitTask} from '../src/assignments.js';
import {controller} from './task-policy-fixture.js';
import {withNativeHosts} from '../src/ui/native-hosts.js';
import {createChannelServer} from '../src/server.js';
import {makePreviewRoom} from '../scripts/preview-tasks.mjs';

const html=readFileSync(new URL('../src/ui/index.html',import.meta.url),'utf8');
const workspace=readFileSync(new URL('../src/ui/room-workspace.js',import.meta.url),'utf8');
const network=readFileSync(new URL('../src/ui/network-home.js',import.meta.url),'utf8');
function fragment(source:string,start:string,end:string) {
  const a=source.indexOf(start),b=source.indexOf(end,a+start.length);
  assert(a>=0 && b>a,start);
  return source.slice(a,b);
}
const renderer=[
  'const icon=()=>"", t=(a,b)=>b;',
  fragment(html,'function escapeHtml(str)','function showToast('),
  fragment(html,'const faceColors =','const flowClock ='),
  fragment(html,'function avatar(handle','let inboxId ='),
].join('\n');
const {crewMark,makeCrew,agentCaption,avatar,networkModel,roomProgress}=new Function([
  renderer,network,workspace,
  'return {crewMark,makeCrew,agentCaption,avatar,networkModel,roomProgress};'
].join('\n'))();

test('20,000 name and rendered-art combinations are independently unique, including after the first catalog',()=>{
  const names=new Set(), artwork=new Set();
  for(let i=0;i<20000;i++) {
    const persona=personaFor(i);
    const name=persona.nickname.toLowerCase();
    // Compare only visible paint and geometry. Attributes containing an ID
    // or CSS wrapper alone must never be enough to pass this test.
    const svg=crewMark({persona}).match(/<svg[^>]*>([\s\S]*)<\/svg>/)[1];
    assert.doesNotMatch(svg,/\bid=|\bdata-|\bhref=|<image|<script/);
    const fingerprint=createHash('sha256').update(svg).digest('hex');
    assert.ok(!names.has(name),'duplicate name '+name+' at '+i);
    assert.ok(!artwork.has(fingerprint),'duplicate graphic at '+i);
    names.add(name);
    artwork.add(fingerprint);
  }
  assert.equal(names.size,20000);
  assert.equal(artwork.size,names.size);
  assert.throws(()=>personaFor(-1));
});

test('200 same-tool sessions have stable independent names and art when reordered, filtered, or reloaded',t=>{
  const root=mkdtempSync(join(tmpdir(),'concord-personas-')),db=join(root,'room.db');
  let store=new ChannelStore(db,undefined,true);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  const room=store.createRoom('Studio');
  const add=()=>store.createMember(room.id,{owner:'same',agentTool:'codex'});
  const agents=Array.from({length:200},add);
  const board=store.joinSnapshot(room.id);
  const roster=makeCrew(board);
  assert.equal(new Set([...roster.values()].map(a=>a.name)).size,200);
  assert.equal(new Set([...roster.values()].map(a=>crewMark(a))).size,200);
  const shuffled=makeCrew({...board,members:[...board.members].reverse()});
  for(const [id,a] of roster) assert.equal(crewMark(shuffled.get(id)),crewMark(a));
  const selected=makeCrew({...board,members:board.members.slice(155,160)});
  for(const [id,a] of selected) assert.deepEqual(a,roster.get(id));
  store.revokeMember(room.id,agents[1].id);
  const fresh=add();
  store.checkin(agents[2],{task:'Working',status:'working'});
  const cursor=store.getLatestEventSeq(room.id);
  store.close();store=new ChannelStore(db,undefined,true);
  const updated=makeCrew(store.joinSnapshot(room.id));
  assert.equal(store.getLatestEventSeq(room.id),cursor);
  assert.equal(updated.size,200);
  assert.equal(updated.has(agents[1].id),false);
  assert.ok(![...roster.values()].some(a=>a.name===updated.get(fresh.id).name));
  for (const [id,a] of roster) if (updated.has(id)) {
    assert.equal(updated.get(id).name,a.name);
    assert.equal(crewMark(updated.get(id)),crewMark(a));
  }
});

test('migration fills old Agent records without affecting humans, grants, messages or addresses',t=>{
  const root=mkdtempSync(join(tmpdir(),'concord-old-')),db=join(root,'old.db');
  let store=new ChannelStore(db,undefined,true);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  const room=store.createRoom('Old');
  const m=store.createMember(room.id,{owner:'mini',agentTool:'codex'});
  const a=store.createMember(room.id,{owner:'sender',agentTool:'dsh'});
  const human=store.createMember(room.id,{owner:'Pat',agentTool:'human'});
  controller(store,m).except();
  const permission=store.intake.status(m);
  store.postMessage(room.id,{fromMemberId:m.id,fromHandle:m.handle,fromTool:m.agentTool,body:'Check this'});
  const events=store.listEventsSince(room.id,0,100);
  store.close();
  const prior=new DatabaseSync(db);
  // Simulate a database from the parent revision, in the temporary directory only.
  prior.exec('DROP TRIGGER anchor_agent_persona; DROP TRIGGER create_agent_persona; DROP TABLE agent_personas');
  prior.close();
  store=new ChannelStore(db,undefined,true);
  const roster=store.joinSnapshot(room.id).members;
  const alias=roster.find(p=>p.id===m.id)!.persona!;
  assert(alias.nickname);
  assert.equal(roster.find(p=>p.id===human.id)?.persona,undefined);
  assert.equal(store.getMemberByToken(m.token)?.handle,m.handle);
  assert.deepEqual(store.intake.status(m),permission);
  assert.deepEqual(store.listEventsSince(room.id,0,100),events);
  const named=submitTask(store,a,{to:'@'+alias.nickname,task:'Resolve this verified short name'});
  assert.ok('seq' in named && store.permissions.row(named.seq)?.receiver===m.id);
  assert.match(alias.agentId!,/^pub_[a-f0-9]{32}$/);
  const sent=submitTask(store,a,{to:m.handle,task:'Directed to the original address'});
  assert.ok('seq'in sent && store.permissions.row(sent.seq)?.receiver===m.id);
});

test('network, room progress, messages, live tasks and REST share the same public face and original address',async t=>{
  const store=new ChannelStore(':memory:',undefined,true);
  const {room,crew}=makePreviewRoom(store);
  const user=store.humans.create({name:'Viewer'});
  store.humans.link(user.id,room.id,null);
  const server=createChannelServer({store,port:0});
  const {url}=await server.start();
  t.after(async()=>{await server.stop();store.close()});
  const headers={Authorization:'Bearer '+crew[0].token};
  const board=await (await fetch(url+'/api/board?view=dashboard',{headers})).json();
  const report=await (await fetch(url+'/api/board?view=agents',{headers})).json();
  const view=networkModel(store.network.snapshot(user.id,true));
  const people=roomProgress(board).people;
  const roster=makeCrew(board);
  const seen=new Set<string>();
  for(const m of board.members) {
    const session=view.order.find((a:any)=>a.sessions[0].memberId===m.id);
    const task=roster.get(m.id);
    assert.equal(task.name,m.persona.nickname);
    assert.equal(task.caption,agentCaption(m));
    assert.equal(people.get(m.id).caption,task.caption);
    assert.equal(session.caption,task.caption);
    assert.equal(crewMark(session),crewMark(task));
    assert.ok(avatar(m.handle,m.agentTool,null,null,m).includes(crewMark(task)));
    assert.equal(crewMark(people.get(m.id)),crewMark(task));
    assert.deepEqual(report.agents.find((a:any)=>a.id===m.id).persona,m.persona);
    assert.equal(Object.keys(m.persona).sort().join(','),'agentId,nickname,portrait');
    assert(!seen.has(task.name)); seen.add(task.name);
  }
  assert.equal(seen.size,12);
  assert.equal(roster.get(crew[1].id).caption,'Pico · Codex');
  assert.ok(!JSON.stringify(view.order.map((a:any)=>a.persona)).includes(crew[0].token));
});

test('actual hosted member-row renderer keeps the chat-only host controls after adding portraits',()=>{
  // The renderer is identical on LF and CRLF checkouts. Normalize its
  // source before locating a fragment that spans two lines.
  const page=withNativeHosts(html).replace(/\r\n/g,'\n');
  const render=new Function('m','admin','state',[
    renderer,'const b=state.board, labels={}, connectedListener=()=>false, availability=()=>"", roomWorkspace={}, relTime=()=>"",workLabel=()=>"";',
    fragment(page,'function isNativeHost(tool)','let nativeReadSerial='),
    'return [m]'+fragment(page,".map((m) => {\n              const card = b.profiles", "        if (owner)"),
  ].join('\n'));
  for (const agentTool of ['codex','dot','grok']) {
    const m={id:'member',handle:'mini/'+agentTool,agentTool,persona:personaFor(1)};
    const row=render(m,true,{board:{}});
    assert.match(row,/Pico/);
    assert.match(row,/fc-face/);
    assert.ok(!row.includes('@'+m.handle));
    assert.equal(row.includes('native-member-manage'),agentTool!=='codex');
    assert.doesNotMatch(render(m,false,{board:{}}),/native-member-manage/);
  }
});
