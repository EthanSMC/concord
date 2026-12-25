import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync, readFileSync, readdirSync, writeFileSync, unlinkSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {createFixture, memoryHost} from '../packages/concord-bridge/fixture.mjs';
import {checkHost} from '../packages/concord-bridge/check.mjs';
import {checkLostReceipt} from '../packages/concord-bridge/check-recovery.mjs';

test('explicit reference mode is labelled and has the same small acceptance checks as the server',async()=>{
  const factory=({cwd}:{cwd:string})=>{
    const h=memoryHost(cwd);
    return {...h,countInputs:(id:string)=>h.calls.filter((s:string)=>s===id).length};
  };
  for (const service of ['reference','concord']) {
    const result=await checkHost(factory,{service});
    assert.deepEqual(result,{service,transport:'loopback',inboxCount:1,replyCount:1,withdrawal:'cancelled',
      modelReplyVerified:false,dualDeviceVerified:false});
  }
  await assert.rejects(checkHost(factory,{service:'fallback'}), /unknown_service/);
});

async function setup(t: TestContext) {
  const f=await createFixture();
  t.after(async()=>{await f.close();assert.equal(existsSync(f.home),false);});
  const h=memoryHost(f.cwd);
  const member=f.setup(h.sessionId);
  const root=join(f.home,'.concord','hosted');
  const prefix=join(root,readdirSync(root)[0],member.memberId);
  const config=JSON.parse(readFileSync(prefix+'.json','utf8'));
  return {f,h,member,prefix,config};
}

test('failed DSH listener cannot imply consent or update preferences, and pause survives reopening',async t=>{
  const {f,h,prefix}=await setup(t);
  const before=readFileSync(prefix+'.json');
  await assert.rejects(f.connect(h),/permission_unknown/);
  const allowed=f.decide(true,false);
  assert.equal(allowed.authorized,true);
  assert.equal(allowed.autoUpdate,false);
  const first=await f.connect(h);
  assert.equal(first.status().running,true);
  assert.deepEqual(f.inspect(),{memberCount:2,tasks:false,updates:false});
  const msg=await f.send('pause');
  const receipt=(await first.pollOnce()).receipts[0];
  assert.equal(receipt.state,'accepted');
  assert.equal(f.decide(false).paused,true);
  await assert.rejects(first.reply(receipt.eventId,'must stay private'),/permission_changed|stopped/);
  assert.equal(first.status().running,false);
  await assert.rejects(f.connect(h),/paused/);
  assert.deepEqual(await f.answers(msg),[]);
  assert.ok(readFileSync(prefix+'.json').equals(before));
});

test('legacy PID, concurrent bridge, replacement and ambiguous binding all stop delivery',async t=>{
  const {f,h,prefix,config}=await setup(t);
  f.decide(true);
  const pid=prefix+'.pid';
  const active=JSON.stringify({pid:process.pid,version:'2.3.1'});
  writeFileSync(pid,active,{mode:0o600});
  await assert.rejects(f.connect(h),/listener_busy/);
  assert.equal(readFileSync(pid,'utf8'),active);
  unlinkSync(pid);
  for(let i=0;i<3;i++){
    const b=await f.connect(h);
    await assert.rejects(f.connect(h),/listener_busy/);
    b.close();
    assert.equal(existsSync(pid),false);
  }
  const b=await f.connect(h);
  writeFileSync(pid,active);
  await assert.rejects(b.pollOnce(),/stopped/);
  b.close();
  assert.equal(readFileSync(pid,'utf8'),active);
  unlinkSync(pid);
  writeFileSync(join(prefix,'..','mem_aaaaaaaaaaaa.json'),JSON.stringify(config),{mode:0o600});
  await assert.rejects(f.connect(h),/ambiguous_or_missing/);
  assert.equal(h.calls.length,0);
});

test('one directed reply survives reboot and cannot be confused with a broadcast or unrelated message',async t=>{
  const {f,h,prefix}=await setup(t);
  f.decide(true);
  const a=await f.connect(h);
  const broadcast=await f.send('ignore',{broadcast:true});
  const target=await f.send('single marker');
  const [x,y]=await Promise.all([a.pollOnce(),a.pollOnce()]);
  assert.deepEqual(x,y);assert.equal(x.receipts.length,1);
  const r=x.receipts[0];
  assert.equal(r.state,'accepted');assert.equal(r.seq,target.seq);
  assert.equal(h.calls.length,1);
  const journal=readFileSync(join(prefix+'.bridge',r.eventId+'.json'),'utf8');
  assert.doesNotMatch(journal,/single marker|session-|cc_[a-zA-Z0-9_-]+/);
  a.close();
  // Emulate losing the cursor write after a successful host handoff.
  unlinkSync(join(prefix+'.bridge','cursor.json'));
  const b=await f.connect(h);
  const replay=await b.pollOnce();
  assert.equal(replay.receipts[0].eventId,r.eventId);assert.equal(h.calls.length,1);
  await assert.rejects(b.reply(r.eventId,h.sessionId),/invalid_public_reply/);
  const attempts=await Promise.all([b.reply(r.eventId,'ok'),b.reply(r.eventId,'ok')]);
  assert.ok(attempts.some(q=>q.state==='sent'));
  assert.deepEqual(await f.answers(target),['ok']);
  assert.deepEqual(await f.answers(broadcast),[]);
  b.close();
  const c=await f.connect(h);
  assert.equal((await c.reply(r.eventId,'again')).state,'sent');
  assert.deepEqual(await f.answers(target),['ok']);
  assert.equal(c.pending().length,0);
});

test('host took delivery but lost its acknowledgement, restart reconciles without another insertion',async t=>{
  const {f,h}=await setup(t);f.decide(true);
  const real=h.admit;
  h.admit=async (...args:any[])=>{await real(...args);throw Error('lost after admission');};
  const a=await f.connect(h);
  const msg=await f.send('lost ack');
  const r=(await a.pollOnce()).receipts[0];
  assert.equal(r.state,'unknown');assert.equal(h.calls.length,1);a.close();
  const b=await f.connect(h);
  h.lookup=async()=>({eventId:'a-different-event',state:'absent'});
  assert.equal((await b.retry(r.eventId)).state,'unknown');
  assert.equal((await b.reply(r.eventId,'not yet')).state,'unknown');
  h.lookup=async (eventId:string)=>({eventId,state:'present'});
  assert.equal((await b.check(r.eventId)).state,'accepted');
  assert.equal(h.calls.length,1);
  assert.equal((await b.reply(r.eventId,'verified')).state,'sent');
  assert.deepEqual(await f.answers(msg),['verified']);
});

test('retry needs positive original absence, never retries refused or unverifiable events',async t=>{
  const {f,h}=await setup(t);f.decide(true);
  const admit=h.admit,lookup=h.lookup;let attempts=0;
  h.admit=async()=>{attempts++;throw Error('before submit');};
  h.lookup=async()=>{throw Error('unknown')};
  const b=await f.connect(h); await f.send('only once');
  const r=(await b.pollOnce()).receipts[0];
  assert.equal((await b.retry(r.eventId)).state,'unknown');assert.equal(attempts,1);
  h.lookup=lookup;h.admit=admit;
  const receipts=await Promise.all([b.retry(r.eventId),b.retry(r.eventId)]);
  assert.deepEqual(receipts[0],receipts[1]);assert.equal(h.calls.length,1);
});

test('pending removal and claimed reply suppression affect only the selected event',async t=>{
  const {f,h}=await setup(t);f.decide(true);
  const b=await f.connect(h);
  const one=await f.send('one'),two=await f.send('two'),three=await f.send('three');
  const [a,c,d]=(await b.pollOnce()).receipts;
  assert.equal((await b.cancel(a.eventId)).state,'cancelled');
  assert.ok(!h.queue.has(a.eventId)&&h.queue.has(c.eventId)&&h.queue.has(d.eventId));
  h.withdraw=async (eventId:string)=>({eventId,state:'claimed'});
  assert.equal((await b.cancel(c.eventId)).state,'suppressed');
  assert.equal((await b.reply(a.eventId,'late')).state,'cancelled');
  assert.equal((await b.reply(c.eventId,'late')).state,'suppressed');
  assert.equal((await b.reply(d.eventId,'selected')).state,'sent');
  assert.equal((await b.cancel(d.eventId)).state,'sent');
  assert.deepEqual(await f.answers(one),[]);assert.deepEqual(await f.answers(two),[]);
  assert.deepEqual(await f.answers(three),['selected']);
});

test('synchronous reentry and lost server reply receipt do not duplicate either side',async t=>{
  const {f,h}=await setup(t);f.decide(true);
  const real=h.admit;
  let again:Promise<unknown>|undefined;
  const b=await f.connect(h);
  h.admit=async (...args:any[])=>{again=b.pollOnce();return real(...args);};
  const source=await f.send('reentry');
  const batch=await b.pollOnce();assert.deepEqual(await again,batch);
  assert.equal(h.calls.length,1);
  const original=globalThis.fetch;let sends=0;
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    const res=await original(url,init);
    if(url.endsWith('/reply')){sends++;await res.text();throw Error('response lost');}
    return res;
  });
  const id=batch.receipts[0].eventId;
  assert.equal((await b.reply(id,'one')).state,'sending');
  assert.equal((await b.reply(id,'ignored')).state,'sent');
  assert.equal(sends,1);assert.deepEqual(await f.answers(source),['one']);
});

test('rechecking the session, isolation and membership gates each public send',async t=>{
  const {f,h}=await setup(t);f.decide(true);
  const original=h.current;
  h.current=()=>({...original(),isolated:false});
  await assert.rejects(f.connect(h),/host_not_ready/);
  h.current=()=>({...original(),sessionId:'session-'+randomUUID()});
  await assert.rejects(f.connect(h),/unverified_profile/);
  h.current=original;
  const b=await f.connect(h);const m=await f.send('revoked');
  const receipt=(await b.pollOnce()).receipts[0];
  f.revoke();
  await assert.rejects(b.reply(receipt.eventId,'late'),/service_40[13]|stopped/);
  assert.deepEqual(await f.answers(m),[]);
});

test('a missing admission check cannot be replaced by a later inbox lookup',async t=>{
  const {f,h}=await setup(t);
  f.decide(true);
  let calls=0;
  h.admit=async ({eventId}:{eventId:string})=>{
    calls++;
    return {eventId,state:'accepted'};
  };
  h.lookup=async (eventId:string)=>({eventId,state:'present'});
  const first=await f.connect(h);
  const m=await f.send('no check');
  const r=(await first.pollOnce()).receipts[0];
  assert.equal(r.state,'unknown');
  first.close();
  const next=await f.connect(h);
  assert.equal((await next.check(r.eventId)).state,'unknown');
  assert.equal((await next.retry(r.eventId)).state,'unknown');
  assert.equal((await next.reply(r.eventId,'unexpected')).state,'unknown');
  assert.equal(calls,1);
  assert.deepEqual(await f.answers(m),[]);
});

test('new consent cannot revive an older accepted or uncertain input',async t=>{
  const {f,h,prefix}=await setup(t);
  f.decide(true);
  const a=await f.connect(h);
  const one=await f.send('first'),two=await f.send('second');
  const admit=h.admit;
  h.admit=async (...args:any[])=>{
    const ack=await admit(...args);
    if(args[0].seq===two.seq)throw Error('lost accepted response');
    return ack;
  };
  const {receipts}=await a.pollOnce();
  assert.deepEqual(receipts.map(r=>r.state),['accepted','unknown']);
  f.decide(false);
  a.close();
  f.decide(true);
  unlinkSync(prefix+'.bridge/cursor.json');
  const b=await f.connect(h);
  assert.deepEqual(b.pending(),[]);
  for(const r of receipts) {
    assert.equal((await b.check(r.eventId)).state,'suppressed');
    assert.equal((await b.retry(r.eventId)).state,'suppressed');
    assert.equal((await b.reply(r.eventId,'late')).state,'suppressed');
  }
  const fresh=await f.send('fresh request');
  const batch=await b.pollOnce();
  assert.deepEqual(batch.receipts.map(r=>r.state),['suppressed','suppressed','accepted']);
  assert.equal(h.calls.length,3);
  assert.deepEqual(await f.answers(one),[]);
  assert.deepEqual(await f.answers(two),[]);
  assert.equal((await b.reply(batch.receipts[2].eventId,'fresh reply')).state,'sent');
  assert.deepEqual(await f.answers(fresh),['fresh reply']);
});

test('pausing cannot erase a sent reply or trigger another send after losing its receipt',async t=>{
  const {f,h}=await setup(t);f.decide(true);
  const b=await f.connect(h);
  const m=await f.send('confirm after resume');
  const id=(await b.pollOnce()).receipts[0].eventId;
  const original=globalThis.fetch;
  let sends=0;
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    const res=await original(url,init);
    if(url.endsWith('/reply')){sends++;await res.text();throw Error('lost reply receipt');}
    return res;
  });
  assert.equal((await b.reply(id,'one')).state,'sending');
  f.decide(false);
  b.close();
  f.decide(true);
  const c=await f.connect(h);
  assert.equal((await c.check(id)).state,'sent');
  assert.equal((await c.reply(id,'two')).state,'sent');
  assert.equal(sends,1);
  assert.deepEqual(await f.answers(m),['one']);
});

test('lookup does not reuse a gate check from a previous unsuccessful attempt',async t=>{
  const {f,h}=await setup(t);
  f.decide(true);
  let attempts=0,firstCheck;
  h.admit=async (e:any,ctl:any)=>{
    attempts++;
    if(attempts===1)firstCheck=await ctl.canAdmit();
    return {eventId:e.eventId,state:'unknown'};
  };
  const b=await f.connect(h);
  const m=await f.send('retry must recheck');
  const first=(await b.pollOnce()).receipts[0];
  assert.equal(first.state,'unknown');
  assert.equal(firstCheck,true);
  assert.equal((await b.retry(first.eventId)).state,'unknown');
  h.lookup=async (eventId:string)=>({eventId,state:'present'});
  assert.equal((await b.check(first.eventId)).state,'unknown');
  assert.equal(attempts,2);
  assert.deepEqual(await f.answers(m),[]);
});

test('a late check cannot authorize a new attempt or a withdrawn input',async t=>{
  const {f,h}=await setup(t);
  f.decide(true);
  const b=await f.connect(h);
  let stale:()=>Promise<boolean>;
  const checks:(boolean|string)[]=[];
  let calls=0;
  h.admit=async ({eventId}:any,ctl:any)=>{
    calls++;
    if(calls===1) stale=ctl.canAdmit;
    else {
      checks.push(await stale(),await ctl.canAdmit());
      checks.push((await b.cancel(eventId)).state,await ctl.canAdmit());
    }
    return {eventId,state:'accepted'};
  };
  const m=await f.send('retry in flight');
  const r=(await b.pollOnce()).receipts[0];
  assert.equal(r.state,'unknown');
  assert.equal((await b.retry(r.eventId)).state,'suppressed');
  assert.equal(calls,2);
  assert.deepEqual(checks,[false,true,'suppressed',false]);
  assert.equal((await b.reply(r.eventId,'late')).state,'suppressed');
  assert.deepEqual(await f.answers(m),[]);
});

test('receipts written before the consent check are not reply authority',async t=>{
  const {f,h,prefix}=await setup(t);
  f.decide(true);
  const first=await f.connect(h);
  const a=await f.send('no revision'), b=await f.send('no check');
  const {receipts}=await first.pollOnce();
  first.close();
  for(const [index,r] of receipts.entries()){
    const path=join(prefix+'.bridge',r.eventId+'.json');
    const current=JSON.parse(readFileSync(path,'utf8'));
    delete current.admissionChecked;
    if(index===0) delete current.revision;
    writeFileSync(path,JSON.stringify(current));
  }
  const second=await f.connect(h);
  for(const [index,r] of receipts.entries()){
    const expected=index===0?'suppressed':'unknown';
    assert.equal((await second.check(r.eventId)).state,expected);
    assert.equal((await second.reply(r.eventId,'late')).state,expected);
  }
  assert.deepEqual(await f.answers(a),[]);
  assert.deepEqual(await f.answers(b),[]);
});

test('the independent check observes actual temporary settings and membership',async t=>{
  const {f,prefix}=await setup(t);
  f.decide(true,false);
  const expected={memberCount:2,tasks:false,updates:false};
  assert.deepEqual(f.inspect(),expected);
  const verifyChange=(suffix:string, change:object, reason:RegExp)=>{
    const file=prefix+suffix;
    const contents=readFileSync(file);
    writeFileSync(file,JSON.stringify({...JSON.parse(contents.toString()),...change}));
    try {assert.throws(()=>f.inspect(),reason);}
    finally {writeFileSync(file,contents);}
    assert.deepEqual(f.inspect(),expected);
  };
  verifyChange('.json',{autoUpdate:true},/test_member_changed/);
  verifyChange('.json',{tasksDisabled:false},/test_member_changed/);
  verifyChange('.bridge-consent.json',{autoUpdate:true},/test_preference_changed/);
  verifyChange('.bridge-consent.json',{enabled:false},/test_preference_changed/);
  f.decide(false);
  assert.deepEqual(f.inspect(),expected);
  f.revoke();
  assert.throws(()=>f.inspect(),/test_members_changed/);
});

test('settings changed on host disposal fail the check without leaking the disposable profile',async()=>{
  for(const verify of [checkHost,checkLostReceipt]){
    let home='';
    await assert.rejects(verify(({cwd}:{cwd:string})=>{
      home=dirname(cwd);
      const h=memoryHost(cwd);
      return {...h,countInputs:(id:string)=>h.calls.filter((key:string)=>key===id).length,
        dispose(){
          const root=join(home,'.concord','hosted');
          const dir=join(root,readdirSync(root)[0]);
          const file=readdirSync(dir).find(x=>x.endsWith('.bridge-consent.json'))!;
          const saved=JSON.parse(readFileSync(join(dir,file),'utf8'));
          writeFileSync(join(dir,file),JSON.stringify({...saved,autoUpdate:true}));
        }
      };
    }),{message:'test_preference_changed'});
    assert.ok(home&&!existsSync(home));
  }
});
