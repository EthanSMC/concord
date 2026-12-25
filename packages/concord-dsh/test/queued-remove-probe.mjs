// Manual isolated memory-loop fixture: native Cordis/AgentLoop, synthetic adapter, inert test tool only.
// Shows a policy-held synthetic call; cancellation drained that started call. Not host-level withdrawal/host enforcement, real-model/tool safety, or recovery.
// Test-only SessionData naming/capability marker; internal scope/policy wiring and cancellation behavior vary by runtime and are not a public plugin contract.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {realpathSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const manifest=process.env.DSH_RUNTIME_PACKAGE_JSON;
if(!manifest?.replaceAll(String.fromCharCode(92),'/').includes('app.asar/dsh/package.json'))throw Error('installed embedded DSH runtime required; run Electron as Node');
const req=createRequire(resolve(manifest)),load=n=>import(pathToFileURL(req.resolve(n)).href);
const {Context,Service}=await load('@deepseek-ai/cordis');
const {SessionDataService,ArraySessionData}=await load('@deepseek-ai/dsh-session-data');
const {checkSessionLog}=await load('@deepseek-ai/dsh-session');
const {LlmRuntime,LlmAdapter}=await load('@deepseek-ai/dsh-llm');
const plugins=[];for(const n of ['dsh-session-store','dsh-session-projection','dsh-system-prompt','dsh-tools','dsh-agent','dsh-agent-loop'])plugins.push((await load('@deepseek-ai/'+n)).default);
const registryPlugin=await load('@deepseek-ai/dsh-tool-registry-native');
class Memory extends SessionDataService{async createData(h){return new ArraySessionData(checkSessionLog(h.id,h,[],0,'adopt'),this)}async open(){throw Error('memory fixture only')}}
const root=new Context(),mounted=[],handles=[],listeners=[],calls=[],errors=[],statuses=[];let toolBodyCalls=0,disposed=0;
// Test subscribes to the root dispatcher and intentionally suspends only this fixture's first tool call in pre-execute policy.
// The later queued message is removed before it reaches the adapter; the in-flight first call is stopped by explicit agent.cancel. The fixture does not claim a single call receives both outcomes.
const timeout=async(p,ms=3500)=>{let t;try{return await Promise.race([p,new Promise((_,j)=>{t=setTimeout(()=>j(Error('fixture timeout')),ms)})])}finally{clearTimeout(t)}};
const mount=async p=>{const f=root.plugin(p,{});mounted.push(f);await f;if(f.state!==2)throw Error('mount '+String(p.name))};
const cwd=realpathSync(process.cwd()),provider='concord-r267-test-only',toolName='concord_r267_fixture';
let toolEntered=Promise.withResolvers(),release;
const observedPre=[];
class Adapter extends LlmAdapter{async *stream(request){calls.push(calls.length===0?'first':'fresh');assert.equal(request.messages.some(m=>JSON.stringify(m).includes('other-fixture')),false,'removed pending input reached adapter');if(calls.length>1){assert.deepEqual(request.messages.filter(m=>m.role==='user').map(m=>m.content[0].text),['withdraw-fixture','withdraw-fixture']);assert.equal(request.messages.filter(m=>m.role==='tool'&&m.isError&&JSON.stringify(m.content).includes('aborted before dispatch')).length,1);yield{type:'text-delta',index:0,text:'fresh synthetic-only reply'};yield{type:'finish',reason:{kind:'stop'}};return}yield{type:'tool-call-delta',index:0,id:'r267-call',name:toolName,argumentsDelta:'{}'};yield{type:'finish',reason:{kind:'tool-calls'}}}}
const held={id:'11111111-1111-4111-8111-111111111111',role:'user',content:[{type:'text',text:'withdraw-fixture'}],source:{kind:'user'}};
const other={id:'22222222-2222-4222-8222-222222222222',role:'user',content:[{type:'text',text:'other-fixture'}],source:{kind:'user'}};
const sessionId='session-26700000-1111-4111-8111-111111111111';
try{
  // Test-only service naming: registered under sessionData; the marker is an inert capability for this fixture, not persistence.
  const ServedMemory=new Function('Base','return class sessionData extends Base {}')(Memory);class Marker extends Service{constructor(ctx){super(ctx,'sessionPersistence')}}
  await mount(ServedMemory);await mount(Marker);await mount(LlmRuntime);listeners.push(root.llm.registerAdapter([provider],new Adapter()));for(const p of plugins)await mount(p);await mount(registryPlugin);
  const gate=new Promise(r=>{release=r});
  listeners.push(root.on('tools/pre-execute',async(exec,next)=>{if(exec.name===toolName&&calls.length===1){observedPre.push({agentId:exec.agent.id,toolName:exec.name});toolEntered.resolve();await gate}return next()}));
  const removeTool=root.tools.register({name:toolName,description:'inert synthetic fixture only',parameters:{type:'object',properties:{},required:[]},output:{schema:{type:'string'},render:(_a,v)=>[{type:'text',text:String(v)}]},execute:async()=>{toolBodyCalls++;return 'synthetic-only'}});listeners.push(()=>{removeTool?.()});
  listeners.push(root.on('agent/error',({agent,error})=>{assert.equal(agent.id,sessionId);errors.push(error)}));listeners.push(root.on('agent/status',({agent,status})=>{if(agent.id===sessionId)statuses.push(status)}));listeners.push(root.on('session/disposed',session=>{assert.equal(session.id,sessionId);disposed++}));
  const h=await root.agents.create({sessionId,meta:{cwd},agentOptions:{provider,model:'synthetic-test-only'}});handles.push(h);const a=h.agent;
  assert.equal(a.status,'idle');assert.equal(a.inbox.nextTurn.length,a.inbox.nextStep.length);
  a.followup(held);await timeout(toolEntered.promise);
  assert.equal(a.status,'running');assert.equal(calls.length,1);assert.equal(toolBodyCalls,0);assert.equal(a.inbox.nextTurn.length+a.inbox.nextStep.length,0);assert.deepEqual(observedPre,[{agentId:sessionId,toolName}]);console.log('FIRST_TOOL_HELD',JSON.stringify({calls:calls.length,toolBodyCalls,preExecuteHits:observedPre.length}));
  a.followup(other);assert.equal(a.inbox.nextTurn.length,1);assert.equal(a.inbox.nextTurn[0].id,other.id);
  const removed=a.inbox.remove(other.id);assert.equal(removed,true);assert.equal(a.inbox.nextTurn.length,0);assert.equal(calls.length,1);assert.equal(toolBodyCalls,0);console.log('OTHER_REMOVE',JSON.stringify({removed,calls:calls.length,toolBodyCalls}));
  a.cancel({kind:'user'});release();await timeout(a.whenIdle());assert.equal(a.status,'idle');assert.equal(a.inbox.nextTurn.length+a.inbox.nextStep.length,0);assert.equal(toolBodyCalls,0);assert.equal(calls.length,1);
  const log=a.session.readonlyView().snapshotEvents();const ended=log.filter(e=>e.type==='turn/end');assert.equal(ended.length,1);assert.deepEqual(ended[0].data.reason,{kind:'aborted',reason:{kind:'user'}});const call=log.find(e=>e.type==='tool/call');assert.ok(call);assert.equal(call.data.name,toolName);assert.equal(call.data.callId,'r267-call');const result=log.find(e=>e.type==='tool/result');assert.ok(result);assert.equal(result.data.message.toolCallId,call.data.callId);assert.equal(result.data.message.isError,true);assert.equal(result.data.error.code,'ABORTED_BEFORE_DISPATCH');assert.deepEqual(result.data.message.content,[{type:'text',text:'Error: tool call aborted before dispatch'}]);assert.equal(log.filter(e=>e.type==='assistant/message').length,1);assert.equal(log.filter(e=>e.type==='user/message').length,1);console.log('CANCELLED_AFTER_RELEASE',JSON.stringify({status:a.status,toolBodyCalls,firstTurn:ended[0].data.reason,toolResult:result.data.error.code}));
  a.followup(held);await timeout(a.whenIdle());assert.equal(a.status,'idle');assert.equal(a.inbox.nextTurn.length+a.inbox.nextStep.length,0);assert.equal(toolBodyCalls,0);assert.deepEqual(calls,['first','fresh']);assert.deepEqual(statuses,['running','idle','running','idle']);
  const final=a.session.readonlyView().snapshotEvents(),ends=final.filter(e=>e.type==='turn/end').map(e=>e.data.reason);assert.equal(ends.length,2);assert.deepEqual(ends[1],{kind:'completed'});assert.equal(errors.length,0);assert.equal(final.filter(e=>e.type==='tool/call').length,1);assert.equal(final.filter(e=>e.type==='tool/result').length,1);assert.equal(final.filter(e=>e.type==='user/message').length,2);assert.equal(final.filter(e=>e.type==='assistant/message').length,2);
  console.log('FINAL_FIXTURE',JSON.stringify({runtime:process.version,calls,adapterRequests:calls.length,toolPreExecuteHits:observedPre.length,toolBodyCalls,errors:errors.length,firstPendingId:other.id,removed,firstTurnEnd:ends[0],freshTurnEnd:ends[1],statuses,toolCallRecords:1,toolResultRecords:1,userMessageRecords:2,assistantMessageRecords:2}));
  await timeout(h.dispose());handles.length=0;assert.equal(disposed,1);
}catch(e){console.error(e.stack);process.exitCode=1}finally{release?.();for(const h of handles.reverse()){try{await timeout(h.dispose())}catch(e){console.error('dispose',e.message);process.exitCode=1}}for(const f of listeners.reverse()){try{f()}catch(e){console.error('listener',e.message);process.exitCode=1}}for(const f of mounted.reverse()){try{await timeout(f.dispose())}catch(e){console.error('root',e.message);process.exitCode=1}}}
