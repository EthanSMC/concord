// Independent receiver for an isolated, temporary DSH session. No global
// configuration, real owner, external listener, invite, model or task grants.
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {digest,privateDir,read,requireState,save} from './binding.mjs';
import {rememberDecision} from './preference.mjs';
import {openBridge} from './index.mjs';

async function productionModules() {
  const {ChannelStore}=await import('../../src/store.ts');
  const {createChannelServer}=await import('../../src/server.ts');
  return {ChannelStore,createChannelServer};
}

export async function createFixture({ttlMs=30*60*1000,service='concord'}={}) {
  requireState(Number.isSafeInteger(ttlMs) && ttlMs>0 && ttlMs<=1800000,'invalid_lifetime');
  requireState(['reference','concord'].includes(service),'unknown_service');
  const {ChannelStore,createChannelServer}=service==='reference'?await import('./reference.mjs'):await productionModules();
  const store=new ChannelStore(':memory:',undefined,true);
  const app=createChannelServer({store,port:0,host:'127.0.0.1'});
  const home=realpathSync(mkdtempSync(join(tmpdir(),'concord-test-dsh-')));
  let timer,base,room,dsh,peer,scope,done;
  const bridges=new Set();
  const expiresAt=Date.now()+ttlMs;
  function close() {
    if(done) return done;
    clearTimeout(timer);
    done=(async()=>{
      for(const b of bridges) b.close();
      for(const m of [dsh,peer]) if(m) store.revokeMember(room.id,m.id);
      app.httpServer.closeAllConnections();
      await app.stop();
      store.close();
      rmSync(home,{recursive:true,force:true});
    })();
    return done;
  }
  try {
    base=(await app.start()).url;
    room=store.createRoom('Temporary check');
    dsh=store.createMember(room.id,{owner:'desk',agentTool:'dsh'});
    peer=store.createMember(room.id,{owner:'observer',agentTool:'codex'});
    const cwd=privateDir(join(home,'workspace'));
    const profile=privateDir(join(home,'.concord'));
    const checkout=createHash('sha256').update(cwd).digest('hex').slice(0,24);
    const dir=privateDir(join(privateDir(join(profile,'hosted')),checkout));
    const prefix=join(dir,dsh.id);
    const joinCursor=store.getLatestEventSeq(room.id);
    const initialPolicy=digest(store.intake.status(dsh));
    const profileFile=join(profile,'dsh-isolated.json');
    const consentFile=prefix+'.bridge-consent.json';
    let memberStamp,profileStamp,preferenceStamp;
    function setup(sessionId) {
      requireState(!done&&!scope&&typeof sessionId==='string'&&
        /^session-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(sessionId),'fresh_session_required');
      const binding={base,roomId:room.id,threadId:sessionId,adapter:'dsh'};
      save(prefix+'.json',{roomId:room.id,accessKey:dsh.token,joinedSeq:joinCursor,
        taskBinding:binding,pendingBinding:binding,listener:{state:'unsupported'},tasksDisabled:true,autoUpdate:false});
      save(profileFile,{...binding,cwd,memberId:dsh.id,
        credential:digest(dsh.token),checkout,expiresAt});
      memberStamp=digest(read(prefix+'.json'));
      profileStamp=digest(read(profileFile));
      scope={home,cwd,base,sessionId};
      return {roomId:room.id,memberId:dsh.id,handle:dsh.handle};
    }
    async function observer(route,body) {
      requireState(!done&&Date.now()<expiresAt,'expired');
      const res=await fetch(base+'/api/'+route,{headers:{'Content-Type':'application/json',
        Authorization:'Bearer '+peer.token},method:body?'POST':'GET',
        body:body&&JSON.stringify(body),signal:AbortSignal.timeout(4500),redirect:'error'});
      requireState(res.ok,'observer_request_failed');
      return res.json();
    }
    async function send(text,{broadcast=false}={}) {
      const tag=broadcast?'all':dsh.handle;
      const {message}=await observer('messages',{body:'@'+tag+' '+text,kind:'question'});
      return {id:message.id,seq:store.getLatestEventSeq(room.id)};
    }
    async function answers({id}) {
      const board=await observer('board');
      requireState(board.room.id===room.id&&board.currentMember.id===peer.id,'wrong_observer');
      return board.messages.filter(m=>m.replyTo===id&&m.fromMemberId===dsh.id).map(m=>m.body);
    }
    // No raw identity, key or preference record may appear in assertion output.
    function inspect() {
      requireState(scope&&!done,'no_test_session');
      const members=store.listPublicMembers(room.id);
      requireState(members.length===2 && [dsh,peer].every(actor=>members.some(m=>
        m.id===actor.id && m.roomId===room.id && m.agentTool===actor.agentTool && !m.revokedAt)),
        'test_members_changed');
      const member=read(prefix+'.json');
      requireState(digest(member)===memberStamp && digest(read(profileFile))===profileStamp &&
        read(prefix+'.listener.json',true)===undefined,'test_member_changed');
      const decision=read(consentFile,true);
      requireState((decision===undefined?undefined:digest(decision))===preferenceStamp,
        'test_preference_changed');
      const policy=store.intake.status(dsh);
      requireState(digest(policy)===initialPolicy,'test_task_policy_changed');
      return {memberCount:members.length,tasks:policy.enabled && member.tasksDisabled!==true,
        updates:member.autoUpdate!==false && decision?.autoUpdate===true};
    }
    function decide(enabled,autoUpdate=false) {
      inspect();
      const result=rememberDecision(scope,{enabled,autoUpdate});
      const saved=read(consentFile);
      requireState(saved.enabled===enabled && saved.autoUpdate===autoUpdate,'test_preference_not_saved');
      preferenceStamp=digest(saved);
      return result;
    }
    async function connect(host) {
      requireState(scope&&!done,'no_test_session');
      const b=await openBridge({home,base,host});
      bridges.add(b);
      return b;
    }
    timer=setTimeout(()=>{void close();},ttlMs);
    return {home,cwd,base,setup,decide,connect,send,answers,close,expiresAt,
      revoke:()=>store.revokeMember(room.id,dsh.id),inspect};
  } catch(e) {await close();throw e;}
}

// An independent, deterministic host double. No test using it counts as native.
export function memoryHost(cwd) {
  const sessionId='session-'+randomUUID();
  const queue=new Map();
  const calls=[];
  return {sessionId,calls,queue,current:()=>({sessionId,cwd,isolated:true}),
    async admit(event,{canAdmit,signal}) {
      const {eventId}=event;
      if(!await canAdmit()||signal.aborted)return {eventId,state:'rejected'};
      if(!queue.has(eventId)){calls.push(eventId);queue.set(eventId,event);}
      return {eventId,state:'accepted'};
    },
    async lookup(eventId){return {eventId,state:queue.has(eventId)?'present':'absent'};},
    async withdraw(eventId){return {eventId,state:queue.delete(eventId)?'removed':'unknown'};}
  };
}
