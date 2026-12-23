import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../scripts/connect.mjs';
import { fixture, machine, origin } from './access-fixture.js';

async function setup(t: TestContext) {
  const cwd = process.cwd();
  // Node runs after hooks in registration order. Windows cannot remove a
  // project while it is still the current directory of the test process.
  t.after(() => process.chdir(cwd));
  const f = await fixture(t);
  const ops: string[] = [];
  const fetcher = globalThis.fetch;
  let offline = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const target = new URL(url);
    assert.equal(target.origin, f.base);
    const op = target.pathname.startsWith('/api/invite/') ? 'invite' : target.pathname;
    ops.push(op);
    if (offline) throw Error('temporary outage');
    if (op === '/api/agent-access/lookup') {
      assert.deepEqual(init.headers, { 'Content-Type': 'application/json' });
      const payload = JSON.parse(String(init.body));
      assert.deepEqual(Object.keys(payload), ['project']);
      assert.match(payload.project, /^[a-f0-9]{64}$/);
    }
    return fetcher(url, init);
  });
  const check = (who = f.fresh, args: string[] = [], env: object = who.env) => {
    process.chdir(who.cwd);
    return run(['check-room','codex',...args], env, who.home, f.base);
  };
  const bind = () => f.command(f.old, ['bind-project', f.a.id, '--repo', 'example/project']);
  return { ...f, ops, bind, check, outage: (value: boolean) => { offline = value; } };
}

const cloud = ['--cloud','example/project'];
const retry = ['--fallback'];
const freshThread = () => ({CODEX_THREAD_ID:randomUUID()});

test('first user request previews a saved room once without registration, posting, listening or permission changes', async t => {
  const f = await setup(t);
  const { old, room, store, base, check, ops } = f;
  const user = await run(['human','new'], { CONCORD_DISPLAY_NAME:'Alex' }, old.home, base);
  const thread = freshThread();
  const seq = store.getLatestEventSeq(room.id);
  ops.length = 0;
  const prompt = await check(old, [], thread);
  assert.equal(prompt.state,'identity_required');
  assert.equal(prompt.roomName,room.name);
  assert.equal(prompt.localAccount,'Alex');
  assert.equal(prompt.connected,false);
  assert.deepEqual(prompt.command.slice(2), ['connect','codex','--existing']);
  assert.ok(!JSON.stringify(prompt).includes(user.humanKey));
  assert.doesNotMatch(JSON.stringify(prompt), /(?:cadm|cjoin|cc|chuman)_[\w-]{12,}/);
  assert.equal((await run([...prompt.command.slice(2),...prompt.actions.cancel],thread,old.home,base)).state, 'cancelled');
  assert.equal((await check(old, retry, thread)).state,'already_checked');
  assert.equal((await check(old, [], thread)).state,'already_checked');
  assert.deepEqual(ops, ['/api/board','invite','/api/human/login']);
  assert.equal(store.getLatestEventSeq(room.id),seq);
  assert.equal(store.listPublicMembers(room.id).length,1);
  const records = join(old.home,'.concord','room-checks-v1');
  const names = readdirSync(records);
  assert.equal(names.length,1);
  const saved = join(records,names[0]);
  assert.deepEqual(f.load(saved), {state:'identity_required',fallback:false});
  if(process.platform !== 'win32') assert.equal(statSync(saved).mode & 0o077,0);
  assert.equal((await check(old,[],freshThread())).state,'identity_required');
});

test('an active or paused conversation stays bound and does not query the cloud or consume any messages',async t=>{
  const f=await setup(t);
  const listener=join(f.dir, f.a.id+'.listener.json');
  f.save(listener,{...f.load(listener),enabled:false,cursor:37});
  const original=readFileSync(listener,'utf8');
  const got=await f.check(f.old,cloud);
  assert.deepEqual(got,{state:'bound',listenerEnabled:false,taskMode:'chat_only'});
  assert.equal((await f.check(f.old,retry)).state,'already_checked');
  assert.equal(readFileSync(listener,'utf8'),original);
  assert.deepEqual(f.ops,[]);
});

test('two simultaneous checks from the same conversation produce at most one prompt',async t=>{
  const f=await setup(t), thread=freshThread();
  const states=await Promise.all([f.check(f.old,[],thread),f.check(f.old,retry,thread)]);
  assert.deepEqual(states.map(v=>v.state).sort(),['already_checked','identity_required']);
  assert.equal(f.ops.filter(op=>op==='invite').length,1);
});

test('a read-only host can still discover a saved room without creating a new member', async t => {
  const f = await setup(t);
  const records = join(f.old.home, '.concord', 'room-checks-v1');
  mkdirSync(records, { mode: 0o700 });
  const original = fs.writeFileSync;
  const blocked = t.mock.method(fs, 'writeFileSync', (file: string, ...args: any[]) => {
    if (String(file).startsWith(records)) throw Object.assign(Error('read only'), { code: 'EPERM' });
    return Reflect.apply(original, fs, [file, ...args]);
  });
  syncBuiltinESMExports();
  try {
    const result = await f.check(f.old, [], freshThread());
    assert.equal(result.state, 'identity_required');
    assert.equal(result.retention, 'conversation');
    assert.equal(f.store.listPublicMembers(f.room.id).length, 1);
    assert.deepEqual(readdirSync(records), []);
    assert.deepEqual(f.old.git('status','--porcelain'), '');
  } finally {
    blocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a missed first check can run at the checkpoint, including from a subdirectory',async t=>{
  const f=await setup(t);
  const thread=freshThread(), sub=join(f.old.cwd,'nested');
  mkdirSync(sub);
  assert.equal((await f.check({...f.old,cwd:sub},retry,thread)).state,'identity_required');
  assert.equal((await f.check(f.old,[],thread)).state,'already_checked');
  assert.equal((await f.check(f.old,retry,thread)).state,'already_checked');
  assert.equal((await f.check(f.fresh,[],thread)).state,'unbound');
});

test('one fallback after an outage, no polling or duplicate invitation after another failure',async t=>{
  const f=await setup(t), thread=freshThread();
  f.outage(true);
  assert.deepEqual(await f.check(f.old,[],thread), {state:'unavailable',localRoom:true});
  assert.equal((await f.check(f.old,[],thread)).state,'already_checked');
  f.outage(false);
  assert.equal((await f.check(f.old,retry,thread)).state,'identity_required');
  assert.equal((await f.check(f.old,retry,thread)).state,'already_checked');
  f.outage(true);
  const next=freshThread();
  assert.equal((await f.check(f.old,[],next)).state,'unavailable');
  assert.equal((await f.check(f.old,retry,next)).state,'unavailable');
  f.outage(false);
  assert.equal((await f.check(f.old,retry,next)).state,'already_checked');
  assert.equal(f.ops.filter(op=>op==='/api/board').length,4);
});

test('a local miss stays local. Authorized directory checks never apply or create rooms',async t=>{
  const f=await setup(t);
  assert.deepEqual(await f.check(),{state:'unbound',scope:'local'});
  assert.equal((await f.check(f.fresh,retry)).state,'already_checked');
  assert.equal((await f.check(f.fresh,[...cloud,...retry])).state,'already_checked');
  assert.deepEqual(f.ops,[]);
  assert.equal((await f.check(f.fresh,cloud,freshThread())).state,'unbound');
  await f.bind();
  f.ops.length=0;
  const thread=f.fresh.env;
  assert.deepEqual(await f.check(f.fresh,cloud,thread),{state:'found',scope:'directory',sent:false});
  assert.equal((await f.check(f.fresh,cloud,thread)).state,'already_checked');
  assert.equal((await f.check(f.fresh,[...retry,...cloud],thread)).state,'already_checked');
  assert.deepEqual(f.ops,['/api/agent-access/lookup']);
  assert.equal(f.store.listRooms().length,1);
  assert.equal(f.store.listPublicMembers(f.room.id).length,1);
  assert.equal((await f.command(f.old,['requests',f.a.id])).requests.length,0);
  assert(!existsSync(join(f.fresh.home,'.concord','agent-access-v1')));
});

test('ambiguous directory results and pending applications never trigger a fresh application',async t=>{
  const f=await setup(t);
  await f.bind();
  assert.equal((await f.discover()).state,'pending');
  f.ops.length=0;
  assert.equal((await f.check(f.fresh,cloud)).state,'application_saved');
  assert.deepEqual(f.ops,[]);
  const another=machine(f.root,origin), second=f.sponsor('Other',another);
  await f.command(another,['bind-project',second.a.id,'--repo','example/project']);
  f.ops.length=0;
  assert.equal((await f.check(f.fresh,cloud,freshThread())).state,'ambiguous');
  assert.deepEqual(f.ops,['/api/agent-access/lookup']);
});

test('private entry markers take priority and an unavailable cloud check has one fallback', async t => {
  const f = await setup(t);
  await f.check();
  f.outage(true);
  assert.equal((await f.check(f.fresh, cloud)).state, 'unavailable');
  f.outage(false);
  assert.equal((await f.check(f.fresh, [...cloud,...retry])).state, 'unbound');
  assert.equal((await f.check(f.fresh, [...cloud,...retry])).state, 'already_checked');
  mkdirSync(join(f.fresh.cwd,'.github'));
  f.save(join(f.fresh.cwd,'.github','concord.json'), {version:1});
  assert.equal((await f.check(f.fresh, cloud, freshThread())).state, 'existing_entry');
  assert.deepEqual(f.ops, ['/api/agent-access/lookup', '/api/agent-access/lookup']);
});

test('missing session, explicit invites, opt-out and wrong repository never send a lookup',async t=>{
  const f=await setup(t);
  assert.equal((await f.check(f.fresh,cloud,{})).state,'exact_session_required');
  for (const flags of [{CONCORD_AUTO_DISCOVERY:'0'},{CONCORD_NETWORK_AUTO:'0'},{CONCORD_INVITE:'private'},
    {CONCORD_JOIN_KEY:'private'},{GIT_DIR:'elsewhere'}]) {
    assert.equal((await f.check(f.fresh,cloud,{...f.fresh.env,...flags})).state,'skipped');
  }
  assert.equal((await f.check(f.fresh,['--cloud','other/room'])).state,'unavailable');
  assert.deepEqual(f.ops,[]);
});

test('the skill and project rules activate on real requests and leave existing hooks untouched',async t=>{
  const f=await setup(t);
  const profile=join(f.fresh.home,'.codex');
  mkdirSync(profile);
  const hooks=join(profile,'hooks.json');
  f.save(hooks,{hooks:{SessionStart:[{hooks:[{command:'unrelated'}]}]}});
  const before=readFileSync(hooks,'utf8');
  const install=()=>run(['install-skills','codex'],{},f.fresh.home,f.base);
  assert.equal((await install()).state,'installed');
  const file=join(profile,'skills','concord','SKILL.md');
  const skill=readFileSync(file,'utf8');
  const prior=skill.replace(/^Respect permissions\. .*$/m, 'Respect existing permissions. Never publish private context. If the guide or identity is unavailable, stop.');
  assert.notEqual(prior,skill);
  const oldDescription = 'description: Use Concord for collaboration, progress and proactive Issue reporting for every new problem or blocker. Never invoke on a room notification.';
  for (const old of [prior, prior.replace(/^description: .*$/m,oldDescription), skill.replace(/^description: .*$/m,oldDescription)]) {
    writeFileSync(file,old);
    assert.equal((await install()).state,'installed');
    assert.equal(readFileSync(file,'utf8'),skill);
  }
  const guide=readFileSync(join(profile,'skills','concord','GUIDE.md'),'utf8');
  assert.match(guide,/check-room codex/);
  assert.match(guide,/--fallback once/);
  for(const name of ['AGENTS.md','AGENTS.template.md']) {
    assert.match(readFileSync(new URL('../'+name,import.meta.url),'utf8'), /first ordinary user request/);
  }
  assert.equal(readFileSync(hooks,'utf8'),before);
});
