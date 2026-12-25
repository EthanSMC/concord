import { test, type TestContext } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { fixture } from './access-fixture.js';
import { run } from '../scripts/connect.mjs';

const original = readFileSync(new URL('../scripts/connect.mjs',import.meta.url),'utf8');
const names = ['concord','concord-mention','concord-task','concord-observe'];
function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(),'guide-'));
  const path=(name:string,file='SKILL.md')=>join(home,'.codex','skills',name,file);
  const env = { HOME: home, CODEX_HOME:join(home,'.codex'), CODEX_THREAD_ID:randomUUID() };
  const install = () => run(['install-skills','codex'],env,home);
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  return {home,path,env,install};
}
test('skills stay short and command-free, preserve user files and never accept a modified guide',async t=>{
  const {path,env,install}=setup(t);
  assert.equal((await install()).state,'installed');
  for(const name of names){
    const skill=readFileSync(path(name),'utf8');
    const checkedIn=readFileSync(new URL('../skills/'+name+'/SKILL.md',import.meta.url),'utf8').replace(/\r\n/g,'\n');
    assert.equal(skill,checkedIn);
    assert.match(skill,/GUIDE.md/);
    assert.ok(skill.length<560);
    assert.doesNotMatch(skill,/\.mjs|--public|inbox REF|task-start|[0-9]+\.[0-9]+\.[0-9]+/);
    const guide=readFileSync(path(name,'GUIDE.md'),'utf8');
    assert.ok(!guide.includes(env.CODEX_THREAD_ID));
    if (name === 'concord') {
      assert.match(guide, /actions\.handled/);
      assert.match(skill, /Concord it/);
      assert.match(skill, /direct private owner request/);
      assert.match(guide, /actions\.it/);
      assert.match(guide, /autoFollow:true/);
      assert.match(guide, /rework:true/);
      assert.match(guide, /pause PLAN, resume PLAN or cancel PLAN/);
      assert.match(guide, /Independently inspect/);
      assert.match(guide, /explicit owner permission/);
    } else {
      assert.doesNotMatch(skill + guide, /Concord it|actions\.it\b/);
    }
    if (!['concord-mention','concord-observe'].includes(name)) {
      assert.match(guide, /every new problem or blocker/);
      assert.match(guide, /one-off delays/);
      assert.match(guide, /Do not wait for a reproduction/);
      assert.match(guide, /report privately/);
      assert.match(guide, /issueNumber and issueUrl/);
      assert.match(guide, /Do not backfill history/);
    } else assert.doesNotMatch(guide, /actions\.propose/);
    if (name === 'concord-mention') assert.match(guide, /handled REF/);
    assert.doesNotMatch(guide,/cadm_|cc_[\w-]{15,}|cjoin_|chuman_/);
    if (name === 'concord-observe') {
      assert.match(guide,/follow-read REF/);
      assert.match(guide,/follow-reported REF/);
      assert.match(skill,/Never reply to the room/);
      assert.doesNotMatch(guide,/task-start|task-accept|actions\.post|member-review/);
    } else assert.match(guide,name==='concord'?/guide codex/:name==='concord-mention'?/inbox REF/:/task-read REF/);
  }
  const f=path('concord-mention','GUIDE.md');
  writeFileSync(f,readFileSync(f,'utf8')+'unreviewed');
  writeFileSync(path('concord'),'custom skill');
  const conflict=await install();
  assert.equal(conflict.state,'skill-conflict');
  assert.deepEqual(Object.fromEntries(conflict.skills.map((v:any)=>[v.name,v.installed])),
    {concord:false,'concord-mention':false,'concord-task':true,'concord-observe':true});
  assert.equal(readFileSync(path('concord'),'utf8'),'custom skill');
  assert.match(readFileSync(f,'utf8'),/unreviewed$/);
});
test('skill installation refuses a symbolic link without writing its destination', {skip:process.platform==='win32'},async t=>{
  const {home,path,install}=setup(t);
  const external=join(home,'other.md');
  writeFileSync(external,'unchanged');
  mkdirSync(join(home,'.codex','skills','concord'),{recursive:true});
  symlinkSync(external,path('concord'));
  assert.equal((await install()).state,'skill-conflict');
  assert.equal(readFileSync(external,'utf8'),'unchanged');
});
test('a newer guide survives a subsequent invocation by an older client',async t=>{
  const {home,path,install,env}=setup(t);
  await install();
  const file=join(home,'connect-123456789012.mjs');
  writeFileSync(file,original.replace(/export const clientVersion = '[^']+';/,"export const clientVersion = '20.3.0';")
    .replace(" + ' guide codex',"," + ' local-help codex',").replace("action === 'guide'","action === 'local-help'"));
  const next=await import(pathToFileURL(file).href);
  const stable=readFileSync(path('concord'),'utf8');
  await next.run(['install-skills','codex'],env,home);
  await install();
  assert.equal(readFileSync(path('concord'),'utf8'),stable);
  assert.match(readFileSync(path('concord','GUIDE.md'),'utf8'),/ local-help codex/);
  for(const n of names)assert.match(readFileSync(path(n,'GUIDE.md'),'utf8'),/concord-guide 20\.3\.0/);
});
test('guidance is local only and cannot borrow a full identity, including in another session',async t=>{
  const {old,base,a,root,store,room}=await fixture(t);
  const before=process.cwd();process.chdir(old.cwd);
  try{
    const guide=(env:object)=>run(['guide','codex'],env,old.home,base);
    const seq=store.getLatestEventSeq(room.id);
    const data=await guide(old.env);
    assert.equal(data.state,'bound');
    assert.equal(data.session,a.id);
    assert.ok(data.actions.propose.includes('--public'));
    assert.deepEqual(data.actions.respond.slice(2,4),['respond',a.id]);
    assert.match(data.issueGuidance,/every new problem or blocker/);
    assert.ok(data.actions.progress.includes('--agents'));
    assert.doesNotMatch(JSON.stringify(data),/cadm_|chuman_|cc_|cjoin_/);
    assert.ok(!JSON.stringify(data).includes(old.env.CODEX_THREAD_ID));
    assert.equal((await guide({})).state,'exact_session_required');
    const another=await guide({CODEX_THREAD_ID:randomUUID()});
    assert.equal(another.state,'other_session');
    assert.equal(another.privateRecovery.at(-1),'network-recover');
    assert(!JSON.stringify(another.privateRecovery).includes(a.id));
    assert.equal((await guide({...old.env,CONCORD_NETWORK_AUTO:'0'})).privateRecovery,undefined);
    assert.equal(store.getLatestEventSeq(room.id),seq);
    assert(!existsSync(join(root,'node_modules')));
  }finally{process.chdir(before)}
});
test('a project applicant never gets full-member commands, even after scoped approval',async t=>{
  const {old,base,a,command,fresh,discover}=await fixture(t);
  const prev=process.cwd();process.chdir(fresh.cwd);
  try{
    const guide=()=>run(['guide','codex'],fresh.env,fresh.home,base);
    const unbound = await guide();
    assert.equal(unbound.state,'unbound');
    assert.deepEqual(unbound.actions.propose.slice(2), ['propose','--public']);
    assert(!existsSync(join(fresh.home,'.concord')));
    const bind=await command(old,['bind-project',a.id,'--repo','example/project']);
    const r=await discover();
    const pending = await guide();
    assert.equal(pending.state,'application_saved');
    assert.deepEqual(pending.actions.propose, unbound.actions.propose);
    await command(old,['approve',a.id,'--request',r.requestId,'--expect',r.fingerprint]);
    await discover(['--expect-project',bind.projectFingerprint]);
    const info=await guide();
    assert.equal(info.state,'restricted');
    assert.equal(info.privateRecovery,undefined);
    assert.deepEqual(Object.keys(info.actions),['propose','inbox']);
    assert.deepEqual(info.actions.propose.slice(2), ['propose','--public']);
    assert.match(info.issueGuidance,/no member ID/);
    assert.ok(!JSON.stringify(info.actions).includes(a.id));
    assert(!readdirSync(join(fresh.home,'.concord')).some(n=>n.startsWith('human-')));
  }finally{process.chdir(prev)}
});

test('the pre-delivery general skill upgrades without replacing a customized trigger',async t=>{
  const {path,install}=setup(t);
  await install();
  const file=path('concord');
  const current=readFileSync(file,'utf8');
  const previous=current.replace(/^description: .*$/m,'description: In a Concord project, proactively check for a room on the first ordinary user turn of a new primary conversation. Also use for collaboration, progress and proactive Issue reporting for every new problem or blocker. Never invoke on a room notification.');
  assert.notEqual(previous,current);
  writeFileSync(file,previous);
  assert.equal((await install()).state,'installed');
  assert.equal(readFileSync(file,'utf8'),current);
  const custom=previous+'Use a different private workflow here.\n';
  writeFileSync(file,custom);
  assert.equal((await install()).state,'skill-conflict');
  assert.equal(readFileSync(file,'utf8'),custom);
});
