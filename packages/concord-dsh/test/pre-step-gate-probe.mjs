// Isolated Windows manual fixture: real Cordis/AgentLoop, in-memory session data and a
// deterministic non-provider adapter. NOT a working host, real profile/model, Concord
// connection, durable admission, permission boundary, or exact cancellation proof.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {realpathSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const manifest=process.env.DSH_RUNTIME_PACKAGE_JSON;
if(!manifest)throw Error('Existing installed DSH_RUNTIME_PACKAGE_JSON required');
const req=createRequire(resolve(manifest));
const load=n=>import(pathToFileURL(req.resolve(n)).href);
const {Context}=await load('@deepseek-ai/cordis');
if(!manifest.replaceAll('\\','/').includes('app.asar/dsh/package.json'))throw Error('pass installed embedded dsh/package.json; run with Electron as Node');
const {SessionDataService,ArraySessionData}=await load('@deepseek-ai/dsh-session-data');
const {checkSessionLog}=await load('@deepseek-ai/dsh-session');
const {LlmRuntime,LlmAdapter}=await load('@deepseek-ai/dsh-llm');
const plugins=[];
for(const n of ['dsh-session-store','dsh-session-projection','dsh-system-prompt','dsh-tools','dsh-agent','dsh-agent-loop']){
  plugins.push((await load('@deepseek-ai/'+n)).default);
}
const registry=await load('@deepseek-ai/dsh-tool-registry-native');
class Memory extends SessionDataService{async createData(header){return new ArraySessionData(checkSessionLog(header.id,header,[],0,'adopt'),this)}async open(){throw Error('memory-only fixture')}}
const root=new Context(),stack=[],disposers=[],handles=[],trace=[];
const mount=async p=>{const f=root.plugin(p,{});stack.push(f);await f;if(f.state!==2)throw Error('fixture mount failed '+String(p.name))};
const wait=async(p,ms=2500)=>{let timer;try{return await Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('fixture timeout')),ms)})])}finally{clearTimeout(timer)}};
const provider='concord-isolated-gate-fixture',cwd=realpathSync(process.cwd()),calls=[],pre=[];
let requestPhase=null,phases=[],releaseGate;
class Adapter extends LlmAdapter{
  async *stream(request){
    const text=request.messages.filter(m=>m.role==='user').map(m=>m.content[0].text);
    assert.equal(text.includes('held-fixture'),false,'held input reached adapter');
    const phase=requestPhase;assert.ok(phase,'each fixture request must have an explicit test label');phases.push(phase);calls.push({phase,after:text});
    yield {type:'text-delta',index:0,text:'fixture only'};yield {type:'finish',reason:{kind:'stop'}};
  }
}
const msg=(id,text)=>({id,role:'user',content:[{type:'text',text}],source:{kind:'user'}});
const ordinary=msg('11111111-1111-4111-8111-111111111111','ordinary-fixture'),held=msg('22222222-2222-4222-8222-222222222222','held-fixture'),control=msg('33333333-3333-4333-8333-333333333333','control-fixture'),fresh=msg('44444444-4444-4444-8444-444444444444','fresh-fixture');
try{
  await mount(Memory);await mount(LlmRuntime);disposers.push(root.llm.registerAdapter([provider],new Adapter()));
  for(const p of plugins)await mount(p);const reg=root.plugin(registry,{});stack.push(reg);await reg;if(reg.state!==2)throw Error('native tool registry unavailable');
  disposers.push(root.on('session/event',(s,e)=>trace.push({s:s===a?.session?'a':s===b?.session?'b':'other',type:e.type,reason:e.data.reason?.kind??null})));
  const make=async key=>{const h=await wait(root.agents.create({sessionId:'session-'+key.repeat(8)+'-1111-4111-8111-'+key.repeat(12),meta:{cwd},agentOptions:{provider,model:'synthetic-test-only'}}));handles.push(h);return h.agent};
  const a=await make('1'),b=await make('2');
  assert.deepEqual(root.tools.getAll(a),[],'fixture offers no tools to its model');
  const counted=(s,t)=>trace.filter(e=>e.s===s&&e.type===t).length;
  const entered=Promise.withResolvers();releaseGate=Promise.withResolvers();
  disposers.push(a.ctx.on('agent/pre-step',async function(p,next){const ids=p.messages.filter(m=>m.source.kind==='user').map(m=>m.id);pre.push({after:ids});if(ids.includes(held.id)){entered.resolve(p);await releaseGate.promise;assert.equal(p.signal.aborted,false);return {kind:'reject'}}return next()}));
  requestPhase='ordinary';a.followup(ordinary);await wait(a.whenIdle());assert.equal(counted('a','assistant/message'),1);assert.equal(a.status,'idle');requestPhase=null;
  a.followup(held);const heldFrame=await wait(entered.promise);assert.equal(a.status,'running');assert.equal(counted('a','assistant/message'),1);
  const beforeRejectCalls=calls.length;requestPhase='control';
  b.followup(control);await wait(b.whenIdle());assert.equal(counted('b','assistant/message'),1);assert.equal(counted('a','assistant/message'),1);
  assert.deepEqual(calls.slice(beforeRejectCalls),[{phase:'control',after:['control-fixture']}]);
  const blockedBefore=trace.filter(e=>e.s==='a'&&e.type==='turn/end'&&e.reason==='blocked').length;assert.equal(blockedBefore,0);
  releaseGate.resolve();await wait(a.whenIdle());assert.equal(a.status,'idle');assert.equal(counted('a','assistant/message'),1);
  assert.equal(trace.filter(e=>e.s==='a'&&e.type==='turn/end'&&e.reason==='blocked').length,1);assert.equal(a.inbox.nextTurn.length+a.inbox.nextStep.length,0);
  assert.equal(calls.length,beforeRejectCalls+1);assert.equal(heldFrame.signal.aborted,false);
  requestPhase='fresh';a.followup(fresh);await wait(a.whenIdle());assert.equal(counted('a','assistant/message'),2);assert.equal(counted('b','assistant/message'),1);
  assert.deepEqual(phases,['ordinary','control','fresh']);assert.deepEqual(calls.map(x=>x.after),[['ordinary-fixture'],['control-fixture'],['ordinary-fixture','fresh-fixture']]);
  assert.deepEqual(pre.map(x=>x.after),[['11111111-1111-4111-8111-111111111111'],['22222222-2222-4222-8222-222222222222'],['44444444-4444-4444-8444-444444444444']]);
  console.log('NATIVE_PRE_STEP_FIXTURE',JSON.stringify({runtime:process.version,phasesInAdapter:phases,requests:calls,preStepCount:pre.length,blockedTurns:1,heldSignalAborted:heldFrame.signal.aborted,controlCompletions:counted('b','assistant/message'),originalStatus:a.status},null,2));
}catch(e){console.error(e.stack);process.exitCode=1}finally{releaseGate?.resolve();for(const h of handles.reverse())try{await wait(h.dispose())}catch(e){console.error('agent cleanup',e.message);process.exitCode=1}for(const f of disposers.reverse())try{f()}catch(e){console.error('listener cleanup',e.message);process.exitCode=1}for(const f of stack.reverse())try{await wait(f.dispose())}catch(e){console.error('root cleanup',e.message);process.exitCode=1}}