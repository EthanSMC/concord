// Isolated synthetic restore fixture: native Cordis/AgentLoop and in-memory SessionData only.
// Not a host, real persistence, a general chat replay, or RPC recovery. No profile, network, or real model used.
// Reverse-engineered test class naming selects the fixture provider; no public subclassing API is claimed.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {realpathSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
const manifest=process.env.DSH_RUNTIME_PACKAGE_JSON;
if(!manifest||!manifest.replaceAll(String.fromCharCode(92),'/').includes('app.asar/dsh/package.json'))throw Error('installed embedded DSH runtime manifest required; run Electron as Node');
const req=createRequire(resolve(manifest));
const load=n=>import(pathToFileURL(req.resolve(n)).href);
const {Context,Service}=await load('@deepseek-ai/cordis');
const {checkSessionLog}=await load('@deepseek-ai/dsh-session');
const {ArraySessionData,SessionDataService}=await load('@deepseek-ai/dsh-session-data');
const {LlmRuntime,LlmAdapter}=await load('@deepseek-ai/dsh-llm');
const registryPlugin=await load('@deepseek-ai/dsh-tool-registry-native');
const plugins=[];for(const name of ['dsh-session-store','dsh-session-projection','dsh-system-prompt','dsh-tools','dsh-agent','dsh-agent-loop'])plugins.push((await load('@deepseek-ai/'+name)).default);
const cwd=realpathSync(process.cwd()),provider='concord-r266-test-only',id='session-26600001-1111-4111-8111-111111111111';
const snapshots=new Map();let restoredOpens=0,factoryCreates=0,created=0,disposed=0,openedId=null;
const events=[];
class Memory extends SessionDataService{
  async createData(header){factoryCreates++;const log=checkSessionLog(header.id,header,[],0,'adopt');snapshots.set(header.id,{header:log.header,inheritedEventCount:log.inheritedEventCount,events:structuredClone(log.events)});return new ArraySessionData(log,this)}
  async open(sessionId,options={}){assert.equal(this.expired,false);assert.equal(options.mode,'write');assert.equal(options.signal.aborted,false);const shell=snapshots.get(sessionId);if(!shell)throw Error('test-only absent session');openedId=sessionId;restoredOpens++;const data=new ArraySessionData(checkSessionLog(sessionId,structuredClone(shell.header),structuredClone(shell.events),shell.inheritedEventCount,'adopt'),this);const priorAppend=data.append.bind(data);data.append=events=>{priorAppend(events);snapshots.set(sessionId,{header:structuredClone(data.header),inheritedEventCount:data.inheritedEventCount,events:structuredClone(data.events)});assert.equal(data.events.at(-1).seq,data.seq-1)};return data}
}
const transcripts=[];class Adapter extends LlmAdapter{async *stream(request){transcripts.push(request.messages.filter(m=>m.role==='user').map(m=>m.content[0].text));yield{type:'text-delta',index:0,text:'synthetic fixture reply'};yield{type:'finish',reason:{kind:'stop'}}}}
const root=new Context(),mounted=[],handles=[],listeners=[];
const wait=async(p,ms=3500)=>{let timer;try{return await Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('fixture timeout')),ms)})])}finally{clearTimeout(timer)}};
const mount=async p=>{const f=root.plugin(p,{});mounted.push(f);await f;if(f.state!==2)throw Error('fixture plugin not active')};
const msg=text=>({id:randomUUID(),role:'user',content:[{type:'text',text}],source:{kind:'user'}});
try{
  // Cordis derives the service name from the class name. This test subclass only selects the test-only provider.
  const ServedMemory=new Function('Base','return class sessionData extends Base {}')(Memory);
  class FakePersistence extends Service{constructor(ctx){super(ctx,'sessionPersistence')}}
  await mount(ServedMemory);await mount(FakePersistence);await mount(LlmRuntime);
  // test-only service names and a no-op persistence capability marker
  listeners.push(root.llm.registerAdapter([provider],new Adapter()));
  for(const p of plugins)await mount(p);await mount(registryPlugin);
  const spent=[];const tool={name:'concord_r266_inert',description:'inert fixture only',parameters:{type:'object',properties:{},required:[]},output:{schema:{type:'string'},render:(_args,v)=>[{type:'text',text:String(v)}]},execute:async()=>{spent.push('inert-body');return 'synthetic-only'}};
  const removeTool=root.tools.register(tool);listeners.push(()=>{if(typeof removeTool==='function')removeTool()});
  listeners.push(root.on('agent/created',({agent,source})=>{assert.equal(agent?.id,id);created++;events.push({type:'agent/created',source})}));
  listeners.push(root.on('session/disposed',session=>{assert.equal(session?.id,id);disposed++;events.push({type:'session/disposed'})}));
  const agents=root.agents;
  const one=await wait(agents.create({sessionId:id,meta:{cwd},agentOptions:{provider,model:'synthetic-test-only'}}));handles.push(one);const a=one.agent;
  const firstMessage=msg('first synthetic input');const pending=()=>a.inbox.nextTurn.map(x=>x.id).concat(a.inbox.nextStep.map(x=>x.id));
  a.followup(firstMessage);await wait(a.whenIdle());assert.equal(a.status,'idle');assert.equal(a.session.readonlyView().snapshotEvents().filter(e=>e.type==='turn/end'&&e.data.reason?.kind==='error').length,0);
  const before=a.session.readonlyView().snapshotEvents();assert.equal(a.session.id,id);assert.deepEqual(transcripts,[['first synthetic input']]);assert.deepEqual(pending(),[]);
  // Synthetic DSH records only (no chat export, authorization state, or durable ledger).
  // Reopen reads a structured-cloned snapshot; reopening a second time is outside this fixture.
  snapshots.set(id,{header:structuredClone(a.session.readonlyView().header),inheritedEventCount:a.session.readonlyView().inheritedEventCount,events:structuredClone(before)});
  const firstInput=before.find(e=>e.type==='user/message'&&e.data.content[0].text==='first synthetic input');assert.ok(firstInput);const nativeId=firstInput.data.id;assert.equal(firstInput.data.role,'user');
  handles.length=0;await wait(one.dispose());assert.equal(disposed,1);assert.equal(agents.get(id),undefined);
  const atReopen=structuredClone(snapshots.get(id).events);assert.ok(atReopen.some(e=>e.seq===firstInput.seq&&e.data.id===nativeId));
  const two=await wait(agents.resume({resumeSessionId:id,meta:{cwd},agentOptions:{provider,model:'synthetic-test-only'}}));handles.push(two);const b=two.agent;
  assert.equal(agents.get(id),b);assert.equal(b.id,id);assert.notEqual(b,a);assert.equal(openedId,id);
  const beforeSecond=b.session.readonlyView().snapshotEvents();assert.equal(b.inbox.nextTurn.length+b.inbox.nextStep.length,0);console.log('REOPEN_EVENTS',JSON.stringify({beforeSeq:before.at(-1).seq,beforeSecond:beforeSecond.map(e=>[e.seq,e.type])}));assert.equal(beforeSecond.some(e=>e.type==='user/message'&&e.data.id===nativeId),true);
  const sinceReopen=b.session.readonlyView().snapshotEvents();assert.equal(sinceReopen.filter(e=>e.type==='user/message').length,1);assert.equal(sinceReopen.some(e=>(e.type==='assistant/message'||e.type==='tool/call')&&e.seq>before.at(-1).seq),false);
  b.followup(msg('second synthetic input'));await wait(b.whenIdle());
  assert.deepEqual(transcripts,[['first synthetic input'],['first synthetic input','second synthetic input']]);assert.equal(b.inbox.nextTurn.length+b.inbox.nextStep.length,0);assert.equal(b.status,'idle');
  const after=b.session.readonlyView().snapshotEvents();const runs=after.filter(e=>e.type==='user/message');const matching=runs.filter(e=>e.data.content[0].text==='first synthetic input');assert.equal(matching.length,1);assert.equal(matching[0].data.id,nativeId);assert.equal(runs.filter(e=>e.data.content[0].text==='second synthetic input').length,1);
  const secondId=runs.find(e=>e.data.content[0].text==='second synthetic input').data.id;
  assert.equal(events.filter(e=>e.type==='agent/created'&&e.source==='startup').length,1);assert.equal(events.filter(e=>e.type==='agent/created'&&e.source==='resume').length,1);
  for(const h of handles.reverse())await wait(h.dispose());handles.length=0;
  console.log('MEMORY_RESTORE_FIXTURE',JSON.stringify({runtime:process.version,factoryCreates,restoredOpens,created,disposed,providerCalls:transcripts.length,transcriptTexts:transcripts,oldNativeIdPresentBeforeAndAfter: beforeSecond.some(e=>e.seq===firstInput.seq&&e.data.id===nativeId),firstInputId:nativeId,secondInputId:secondId,secondInboxPending:b.inbox.nextTurn.length+b.inbox.nextStep.length,inertToolCalls:spent.length,savedInputCount:snapshots.get(id).events.filter(e=>e.type==='user/message').length,newEndSeed:after.filter(e=>e.seq>before.at(-1).seq).map(e=>e.type)},null,2));
  process.exitCode=0;
}catch(e){console.error(e.stack);process.exitCode=1}finally{for(const h of handles.reverse()){try{await wait(h.dispose())}catch(e){console.error('dispose',e.message);process.exitCode=1}}for(const f of listeners.reverse()){try{f()}catch(e){console.error('listener cleanup',e.message);process.exitCode=1}}for(const f of mounted.reverse()){try{await wait(f.dispose())}catch(e){console.error('root cleanup',e.message);process.exitCode=1}}}