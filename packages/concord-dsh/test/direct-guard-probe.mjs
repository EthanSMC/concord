// Isolated Windows direct-batch probe. Not a model-driven tool loop, real profile, working host, or security gate.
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
const probeTool={name:'concord_r264_marker',description:'inert test only',parameters:{type:'object',properties:{},required:[]},output:{schema:{type:'string'},render:(_args,v)=>[{type:'text',text:String(v)}]},execute:async()=>{hits++;return 'inert counter only'}};
class Fake extends LlmAdapter{async *stream(){throw Error('no model call allowed in this tool-only fixture')}}
try{
  await mount(Memory);await mount(LlmRuntime);disposers.push(root.llm.registerAdapter(['r264-test-only'],new Fake()));
  for(const p of plugins)await mount(p);const r=root.plugin(registry,{});stack.push(r);await r;if(r.state!==2)throw Error('registry not ready');
  const removeTool=root.tools.register(probeTool);disposers.push(()=>{if(typeof removeTool==='function')removeTool()});
  const cwd=realpathSync(process.cwd()), opts={meta:{cwd},agentOptions:{provider:'r264-test-only',model:'synthetic'}};
  const a=await wait(root.agents.create({sessionId:'session-11111111-1111-4111-8111-111111111111',...opts}));handles.push(a);
  const b=await wait(root.agents.create({sessionId:'session-22222222-2222-4222-8222-222222222222',...opts}));handles.push(b);
  assert.equal(a.agent.ctx.tools.getAll(a.agent).some(x=>x.name===probeTool.name),true);
  const guard=()=>root.tools.guard(e=>e.name===probeTool.name?'PROBE_DENY_R264':undefined);
  const before=await wait(a.agent.ctx.tools.execute({agent:a.agent,calls:[{type:'tool-call',id:'r264-control-before',name:probeTool.name,arguments:'{}'}],signal:new AbortController().signal}));
  assert.equal(JSON.stringify(before).includes('inert counter only'),true);
  console.log('UNGUARDED_CONTROL',JSON.stringify(before).slice(0,1000));
  console.log('PRE_GUARD_COUNTER',hits);
  assert.equal(hits,1,'control before guard runs once');
  const disposeGuard=guard();disposers.push(()=>disposeGuard());
  const denied=await wait(a.agent.ctx.tools.execute({agent:a.agent,calls:[{type:'tool-call',id:'r264-deny',name:probeTool.name,arguments:'{}'}],signal:new AbortController().signal}));
  console.log('DENIED_DIRECT_RESULT',JSON.stringify(denied).slice(0,1000));
  assert.equal(denied.results[0].result.isError,true);
  assert.equal(hits,1,'vetoed test body must not add another execution');
  console.log('POST_GUARD_COUNTER',hits);
  assert.equal(JSON.stringify(denied).includes('PROBE_DENY_R264'),true);
  const seen=await wait(a.agent.ctx.tools.execute({agent:a.agent,calls:[{type:'tool-call',id:'r264-still-denied',name:probeTool.name,arguments:'{}'}],signal:new AbortController().signal}));
  assert.equal(hits,1,'repeat batch still blocked while guard is installed');assert.equal(JSON.stringify(seen).includes('PROBE_DENY_R264'),true);
  disposeGuard();
  console.log('GUARD_REPEAT_DENIED',JSON.stringify(seen));
  const allowed=await wait(b.agent.ctx.tools.execute({agent:b.agent,calls:[{type:'tool-call',id:'r264-allow',name:probeTool.name,arguments:'{}'}],signal:new AbortController().signal}));
  assert.equal(JSON.stringify(allowed).includes('inert counter only'),true);
  console.log('ALLOWED_DIRECT_RESULT',JSON.stringify(allowed).slice(0,1000));
  console.log('POST_ALLOW_COUNTER',hits);
  assert.equal(hits,2,'only unrestricted control call adds an execution');assert.equal(JSON.stringify(allowed).includes('UNKNOWN_TOOL'),false);
  for(const h of handles.reverse())await wait(h.dispose());handles.length=0;
  console.log('DIRECT_TOOL_FIXTURE',JSON.stringify({runtime:process.version,hits,controlBefore:before.results[0].result.isError===false,controlAllowedAfter:allowed.results[0].result.isError===false,modelCalls:0},null,2));
  process.exitCode=0;
}catch(e){console.error(e.stack);process.exitCode=1}finally{for(const h of handles.reverse()){try{await wait(h.dispose())}catch(e){console.error('dispose',e.message);process.exitCode=1}}for(const x of [...disposers].reverse()){try{x()}catch(e){console.error('listener cleanup',e.message);process.exitCode=1}}for(const f of [...stack].reverse()){try{await wait(f.dispose())}catch(e){console.error('root teardown',e.message);process.exitCode=1}}}

