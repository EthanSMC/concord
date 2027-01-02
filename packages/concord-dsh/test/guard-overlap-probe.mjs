// Isolated scoped-deny/root-guard direct-batch fixture. Not a working native host, model loop, or authorization gate.
// Explicit direct-batch check; the deterministic adapter does not itself generate a tool call.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {realpathSync} from 'node:fs';
const pkg=process.env.DSH_RUNTIME_PACKAGE_JSON;
if(!pkg?.includes('app.asar/dsh/package.json'))throw Error('installed DSH runtime package required');
const req=createRequire(pkg);
const load=n=>import(pathToFileURL(req.resolve(n)).href);
const {Context}=await load('@deepseek-ai/cordis');
const {SessionDataService,ArraySessionData}=await load('@deepseek-ai/dsh-session-data');
const {checkSessionLog}=await load('@deepseek-ai/dsh-session');
const {LlmRuntime,LlmAdapter}=await load('@deepseek-ai/dsh-llm');
const plugins=[];
for(const n of ['dsh-session-store','dsh-session-projection','dsh-system-prompt','dsh-tools','dsh-agent','dsh-agent-loop'])plugins.push((await load('@deepseek-ai/'+n)).default);
const registry=await load('@deepseek-ai/dsh-tool-registry-native');
class Memory extends SessionDataService{async createData(header){return new ArraySessionData(checkSessionLog(header.id,header,[],0,'adopt'),this)}async open(){throw Error('memory only')}}
const root=new Context(),stack=[],disposers=[],handles=[];
const wait=async(p,ms=3500)=>{let timer;try{return await Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('fixture timeout')),ms)})])}finally{clearTimeout(timer)}};
const mount=async p=>{const f=root.plugin(p,{});stack.push(f);await f;if(f.state!==2)throw Error('fixture mount '+String(p.name))};
let hits=0;
const probeTool={name:'concord_r265_marker',description:'inert test only',parameters:{type:'object',properties:{},required:[]},output:{schema:{type:'string'},render:(_args,v)=>[{type:'text',text:String(v)}]},execute:async()=>{hits++;return 'inert counter only'}};
class Fake extends LlmAdapter{async *stream(){throw Error('no model call allowed in this tool-only fixture')}}
try{
  await mount(Memory);await mount(LlmRuntime);disposers.push(root.llm.registerAdapter(['r265-test-only'],new Fake()));
  for(const p of plugins)await mount(p);const r=root.plugin(registry,{});stack.push(r);await r;if(r.state!==2)throw Error('registry not ready');
  const removeTool=root.tools.register(probeTool);disposers.push(()=>{if(typeof removeTool==='function')removeTool()});
  const cwd=realpathSync(process.cwd()), opts={meta:{cwd},agentOptions:{provider:'r265-test-only',model:'synthetic'}};
  const a=await wait(root.agents.create({sessionId:'session-11111111-1111-4111-8111-111111111111',...opts}));handles.push(a);
  const b=await wait(root.agents.create({sessionId:'session-22222222-2222-4222-8222-222222222222',...opts}));handles.push(b);
  assert.equal(a.agent.ctx.tools.getAll(a.agent).some(x=>x.name===probeTool.name),true);
  const called=async(agent,id)=>wait(agent.ctx.tools.execute({agent,calls:[{type:'tool-call',id,name:probeTool.name,arguments:'{}'}],signal:new AbortController().signal}));
  const before=await called(b.agent,'r265-b-before');
  assert.equal(before.results[0].result.isError,false);assert.equal(before.results[0].result.value,'inert counter only');
  assert.equal(hits,1);console.log('B_BEFORE',JSON.stringify({hits,visibleB:b.agent.ctx.tools.getAll(b.agent).map(x=>x.name),visibleA:a.agent.ctx.tools.getAll(a.agent).map(x=>x.name)}));
  const denyA=a.agent.ctx.tools.restrict({allow:[],deny:[probeTool.name]});
  const disposeGuard=root.tools.guard(e=>e.name===probeTool.name?'PROBE_DENY_R265':undefined);
  console.log('A_AFTER_SCOPED_DENY_AND_B_GUARD',JSON.stringify({visibleA:a.agent.ctx.tools.getAll(a.agent).map(x=>x.name),visibleB:b.agent.ctx.tools.getAll(b.agent).map(x=>x.name),hits}));
  const restricted=await called(a.agent,'r265-a-scoped');
  console.log('A_RESTRICTED_DIRECT',JSON.stringify({hits,result:restricted}));
  assert.equal(hits,1,'either configured restriction must not execute body');assert.equal(restricted.results[0].result.isError,true);assert.equal(JSON.stringify(restricted).includes('PROBE_DENY_R265'),true,'combined case reported the same guard reason; this does not isolate which layer rejected first');
  const denied=await called(b.agent,'r265-b-guard');
  console.log('B_GUARDED_DIRECT',JSON.stringify({hits,result:denied}));
  assert.equal(hits,1,'guard without scoped deny must not execute B body');assert.equal(denied.results[0].result.isError,true);assert.equal(JSON.stringify(denied).includes('PROBE_DENY_R265'),true);
  const bSeen=await called(b.agent,'r265-b-repeat');
  assert.equal(hits,1);assert.equal(JSON.stringify(bSeen).includes('PROBE_DENY_R265'),true);
  denyA();
  const stillDeniedByGlobal=await called(a.agent,'r265-a-after-scoped-release-while-guard');
  console.log('A_AFTER_SCOPED_RELEASE_GUARD_ACTIVE',JSON.stringify({hits,visibleA:a.agent.ctx.tools.getAll(a.agent).map(x=>x.name),result:stillDeniedByGlobal}));
  assert.equal(hits,1);assert.equal(stillDeniedByGlobal.results[0].result.isError,true);assert.equal(JSON.stringify(stillDeniedByGlobal).includes('PROBE_DENY_R265'),true);
  disposeGuard();
  const allowed=await called(a.agent,'r265-a-after-both-released');
  assert.equal(allowed.results[0].result.isError,false);assert.equal(allowed.results[0].result.value,'inert counter only');
  assert.equal(hits,2);console.log('A_AFTER_BOTH_RELEASED',JSON.stringify({hits,allowed}));
  for(const h of handles.reverse())await wait(h.dispose());handles.length=0;
  console.log('GUARD_OVERLAP_FIXTURE',JSON.stringify({runtime:process.version,hits,modelCalls:0},null,2));
  process.exitCode=0;
}catch(e){console.error(e.stack);process.exitCode=1}finally{for(const h of handles.reverse()){try{await wait(h.dispose())}catch(e){console.error('dispose',e.message);process.exitCode=1}}for(const x of [...disposers].reverse()){try{x()}catch(e){console.error('listener cleanup',e.message);process.exitCode=1}}for(const f of [...stack].reverse()){try{await wait(f.dispose())}catch(e){console.error('root teardown',e.message);process.exitCode=1}}}
