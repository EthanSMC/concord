// Manual synthetic memory fixture for the request-watermark cancellation boundary only.
// It uses the installed Cordis runtime, a synthetic adapter, and an inert test tool.
// No real profile, provider/network, tool bodies, host, or durable recovery are exercised.
// The test class name/capability marker and internal scope wiring are runtime-specific.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {realpathSync} from 'node:fs';
import {pathToFileURL,fileURLToPath} from 'node:url';
const manifest=process.env.DSH_RUNTIME_PACKAGE_JSON;
if(!manifest?.replaceAll(String.fromCharCode(92),'/').includes('app.asar/dsh/package.json'))throw Error('installed embedded DSH runtime required; run Electron as Node');
const req=createRequire(resolve(manifest)),load=n=>import(pathToFileURL(req.resolve(n)).href);
const {Context,Service}=await load('@deepseek-ai/cordis');
const {SessionDataService,ArraySessionData}=await load('@deepseek-ai/dsh-session-data');
const {checkSessionLog}=await load('@deepseek-ai/dsh-session');
const {LlmRuntime,LlmAdapter}=await load('@deepseek-ai/dsh-llm');
const plugins=[];for(const name of ['dsh-session-store','dsh-session-projection','dsh-system-prompt','dsh-tools','dsh-agent','dsh-agent-loop'])plugins.push((await load('@deepseek-ai/'+name)).default);
const registryPlugin=await load('@deepseek-ai/dsh-tool-registry-native');
const cwd=realpathSync(fileURLToPath(new URL('../../..',import.meta.url)));
const sessionId='session-27100000-1111-4111-8111-111111111111',provider='concord-r271-test-only',toolName='concord_r271_fixture';
const root=new Context(),mounted=[],handles=[],cleanups=[],calls=[],errors=[],statuses=[],marks=[];
let observing=false,agentHandle,toolBodies=0,disposed=0;
const wait=async(p,ms,label)=>{let timer;try{return await Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('fixture cap: '+label)),ms)})])}finally{clearTimeout(timer)}};
const mount=async p=>{const f=root.plugin(p,{});mounted.push(f);await f;if(f.state!==2)throw Error('mount '+String(p.name))};
const log=agent=>agent.session.readonlyView().snapshotEvents();
const summary=agent=>{const l=log(agent);return {status:agent.status,queues:[agent.inbox.nextStep.length,agent.inbox.nextTurn.length],log:l.map(e=>[e.seq,e.type]),removed:l.filter(e=>e.type==='agent/inbox/spliced'&&!e.data.inserted.length).map(e=>({seq:e.seq,target:e.data.target,outcome:e.data.outcome})),ends:l.filter(e=>e.type==='turn/end').map(e=>e.data),userIds:l.filter(e=>e.type==='user/message').map(e=>e.data.id),tools:l.filter(e=>e.type==='tool/call').length}};
class Memory extends SessionDataService{async createData(h){return new ArraySessionData(checkSessionLog(h.id,h,[],0,'adopt'),this)}async open(){throw Error('memory fixture only')}}
const held=text=>structuredClone({id:'11111111-1111-4111-8111-111111111111',role:'user',content:Object.freeze([Object.freeze({type:'text',text})]),source:{kind:'user'}});
class Adapter extends LlmAdapter{async *stream(request){calls.push(request);yield{type:'tool-call-delta',index:0,id:'r271-call',name:toolName,argumentsDelta:'{}'};yield{type:'finish',reason:{kind:'tool-calls'}}}}
const original=held('first-fixture').id;
const heldGate=Promise.withResolvers();
try{
  const ServedMemory=new Function('Base','return class sessionData extends Base {}')(Memory);class Marker extends Service{constructor(ctx){super(ctx,'sessionPersistence')}}
  await mount(ServedMemory);await mount(Marker);await mount(LlmRuntime);
  cleanups.push(root.llm.registerAdapter([provider],new Adapter()));
  for(const p of plugins)await mount(p);const registeredRegistry=root.plugin(registryPlugin,{});mounted.push(registeredRegistry);await registeredRegistry;if(registeredRegistry.state!==2)throw Error('registry not ready');
  const removeTool=root.tools.register({name:toolName,description:'inert fixture only',parameters:{type:'object',properties:{},required:[]},output:{schema:{type:'string'},render:(_a,v)=>[{type:'text',text:String(v)}]},execute:async()=>{toolBodies++;return 'synthetic-only'}});
  cleanups.push(()=>{if(typeof removeTool==='function')removeTool()});
  cleanups.push(root.on('agent/status',({agent,status})=>{statuses.push(status)}));
  cleanups.push(root.on('agent/error',({agent,error})=>{assert.ok([sessionId,'session-27100000-2222-4111-8111-111111111111'].includes(agent.id));errors.push(error)}));
  cleanups.push(root.on('session/disposed',session=>{if(session.id===sessionId||session.id==='session-27100000-2222-4111-8111-111111111111')disposed++}));
  cleanups.push(root.on('agent/created',({agent,source})=>{if(agent.id!==sessionId||source!=='startup'||agentHandle)return;let stop;stop=agent.ctx.effect(()=>{observing=true;agentHandle=agent;return ()=>{observing=false;return stop()}});cleanups.push(()=>{if(stop)stop()})}));
  // Test-only hold; it cannot promise effect-free downstream middleware if the runtime decides to continue.
  cleanups.push(root.on('agent/request',async(payload,next)=>{const where=payload.turn+'/'+payload.step;marks.push({name:'request',where,agent:payload.agent.id});if(where!=='1/1')return next();assert.equal(payload.agent.id,sessionId);assert.equal(observing,true);await new Promise(resolve=>heldGate.promise.then(resolve));marks.push({name:'hookResumes',where,aborted:payload.signal.aborted});return next()}));
  const h=await root.agents.create({sessionId,meta:{cwd},agentOptions:{provider,model:'synthetic-test-only'}});
  handles.push(h);const a=h.agent;await wait(a.whenIdle(),1000,'initial idle');assert.equal(observing,true);assert.equal(a.status,'idle');
  a.followup(held('first-fixture'));
  // Test-only bounded cooperative yields until the first hook is observed.
  // Exhausting the turn budget must not be treated as hook arrival or proof of another execution.
  for(let i=0;i<1200&&!marks.some(m=>m.name==='request');i++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(a.status,'running');assert.equal(marks.filter(m=>m.name==='request').length,1);assert.equal(calls.length,0);assert.equal(toolBodies,0);
  // cancel() receives the official user abort kind; no native signal is passed by the test.
  a.cancel({kind:'user'});heldGate.resolve();
  await wait(a.whenIdle(),2500,'cancelled turn settled');assert.equal(a.status,'idle');
  const cancelled=summary(a);assert.equal(cancelled.ends.length,1);assert.equal(cancelled.ends[0].reason.kind,'aborted');assert.equal(cancelled.userIds.length,0);assert.equal(cancelled.tools,0);assert.equal(cancelled.removed.length,1);
  assert.equal(calls.length,0);assert.equal(toolBodies,0);assert.equal(errors.length,0);assert.equal(statuses.join(','),'running,idle');
  const first=log(a).find(e=>e.type==='agent/inbox/spliced'&&e.data.inserted.length);assert.ok(first);assert.deepEqual(first.data.inserted.map(m=>m.id),[original]);assert.equal(first.data.target,'next-turn');assert.equal(first.data.outcome,undefined);const history=l=>l.filter(e=>e.type==='agent/inbox/spliced').map(e=>({target:e.data.target,removedCount:e.data.removedCount,outcome:e.data.outcome}));console.log('FIRST_RECORD',JSON.stringify({id:first.data.inserted[0].id,insertion:history(log(a))}));assert.equal(cancelled.removed[0].seq>first.seq,true);assert.equal(cancelled.removed[0].target,first.data.target);assert.equal(cancelled.removed[0].outcome,undefined);assert.equal(marks.some(m=>m.name==='hookResumes'&&m.aborted),true);
  await wait(h.dispose(),2300,'cancel-boundary handle disposal');handles.length=0;assert.equal(disposed,1);
  console.log('CANCELLATION',JSON.stringify({runtime:process.version,status:a.status,marks,spends:{adapterStream:calls.length,toolBodies},errors:errors.length,state:cancelled}));
  // A separate fresh native Agent is a negative control, not recovery of this cancelled Agent.
  const fresh=await root.agents.create({sessionId:'session-27100000-2222-4111-8111-111111111111',meta:{cwd},agentOptions:{provider,model:'synthetic-test-only'}});handles.push(fresh);
  await fresh.agent.whenIdle();const empty=fresh.agent.session.readonlyView().snapshotEvents();assert.equal(empty.some(e=>e.type==='turn/start'||e.type==='user/message'||e.type==='turn/end'),false);assert.equal(calls.length,0);assert.equal(fresh.agent.inbox.nextStep.length+fresh.agent.inbox.nextTurn.length,0);
  await wait(fresh.dispose(),2500,'control dispose');handles.length=0;assert.equal(disposed,2);
  console.log('FRESH_CONTROL',JSON.stringify({status:fresh.agent.status,spends:{adapterStream:calls.length,toolBodies},errors:errors.length}));
  console.log('FIXTURE_CLEANED',JSON.stringify({disposed,status:a.status}));
}catch(e){console.error(e.stack);process.exitCode=1}finally{
  cleanups.reverse().forEach(fn=>{try{fn()}catch(e){console.error('cleanup',e.message);process.exitCode=1}});observing=false;agentHandle=undefined;
  for(const h of handles.reverse()){try{await wait(h.dispose(),1500,'cleanup dispose')}catch(e){console.error('handle',e.message);process.exitCode=1}}
  for(const f of mounted.reverse()){try{await wait(f.dispose(),1000,'cleanup mount')}catch(e){console.error('mount',e.message);process.exitCode=1}}
}