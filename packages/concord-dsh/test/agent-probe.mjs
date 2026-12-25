// Isolated feasibility probe, NOT a plugin test or host integration. Real packaged DSH
// AgentLoop/SessionStore/inbox/context run with in-memory persistence and LLM test doubles.
// No desktop Context/Profile, credential storage, production data, or model traffic.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const dsh=process.env.DSH_RUNTIME_PACKAGE_JSON;
if(!dsh)throw new Error('Set DSH_RUNTIME_PACKAGE_JSON to the installed @deepseek-ai/dsh package.json (or package.json inside its app archive); run with Electron as Node.');
const req=createRequire(resolve(dsh));
const load=async n=>import(pathToFileURL(req.resolve(n)).href);
const {Context}=await load('@deepseek-ai/cordis');
const {SessionDataService,ArraySessionData}=await load('@deepseek-ai/dsh-session-data');
const {checkSessionLog}=await load('@deepseek-ai/dsh-session');
const SessionStore=(await load('@deepseek-ai/dsh-session-store')).default;
const SystemPrompt=(await load('@deepseek-ai/dsh-system-prompt')).default;
const Tools=(await load('@deepseek-ai/dsh-tools')).default;
const Projections=(await load('@deepseek-ai/dsh-session-projection')).default;
const Agents=(await load('@deepseek-ai/dsh-agent')).default;
const AgentLoop=(await load('@deepseek-ai/dsh-agent-loop')).default;
const {LlmRuntime}=await load('@deepseek-ai/dsh-llm');
class InMemoryData extends SessionDataService {
  async createData(header){const result=checkSessionLog(header.id,header,[],0,'adopt');return new ArraySessionData(result,this)}
  async open(){throw Error('not supported in isolated memory fixture')}
}
const root=new Context();const stack=[];
const mount=async(p,cfg)=>{const f=root.plugin(p,cfg);stack.push(f);await f;if(f.state!==2)throw Error('runtime service did not become active: '+p.name+' '+f.state);return f};
const withTimeout=(p,ms=4000)=>Promise.race([p,new Promise((_,reject)=>setTimeout(()=>reject(Error('probe wait exceeded')),ms))]);
const results=[];
try {
  // Keep the real required services live; provide only non-profile backing services.
  await mount(InMemoryData,{});
  for(const p of [SessionStore,LlmRuntime,Projections,SystemPrompt,Tools,Agents,AgentLoop])await mount(p,{});
  assert.ok(root.agents&&root.sessions&&root.llm&&root.agentLoop&&root.sessionData);
  results.push('Real Cordis services active: SessionStore, LlmRuntime, ProjectionRegistry, SystemPrompt, Tools, AgentRegistry, AgentLoop; storage only is in-memory.');
  const id='session-11111111-2222-4333-8444-555555555555';
  const observed={discarded:[],errors:[],status:[]};
  const h=await withTimeout(root.agents.create({sessionId:id,meta:{cwd:'C:/concord-isolated-fixture'}}));
  const {agent}=h;const events=()=>agent.session.snapshotEvents();const types=()=>events().map(e=>e.type);
  try {
    const first={id:'11111111-1111-4111-8111-111111111111',role:'user',content:[{type:'text',text:'explicit test input'}],source:{kind:'user'}};
    const other={id:'22222222-2222-4222-8222-222222222222',role:'user',content:[{type:'text',text:'other must stay queued'}],source:{kind:'user'}};
    assert.equal(agent.session.id,id);assert.equal(agent.session.header.cwd,'C:/concord-isolated-fixture');assert.equal(agent.status,'idle');
    // No provider/model: pre-step claims one input, then fails; the driver returns
    // that unopened claim to next-turn. The durable log uses normalized splice outcomes.
    root.on('agent/inbox/discarded',payload=>observed.discarded.push(payload.message.id));
    root.on('agent/error',payload=>observed.errors.push({turn:payload.turn,step:payload.step,message:payload.error.message,phase:agent.status}));
    root.on('agent/status',payload=>observed.status.push(payload.status));
    // Record the public remove call and its original result; a probe only, not a product hook.
    const removals=[];
    const originalRemove=agent.inbox.remove.bind(agent.inbox);
    agent.inbox.remove=mid=>{const at=agent.status;const result=originalRemove(mid);removals.push({id:mid,at,result});return result};
    agent.followup(first);agent.followup(other);
    for(let i=0;i<100&&!types().includes('turn/end');i++)await new Promise(r=>setImmediate(r));
    assert.ok(types().includes('turn/end'));await withTimeout(agent.whenIdle());
    assert.deepEqual(agent.inbox.nextTurn.map(m=>m.id),[first.id,other.id]);
    const beforeRemove=await agent.session.readEvents();
    assert.equal(beforeRemove.filter(e=>e.type==='turn/end').length,1);
    const outcome=beforeRemove.find(e=>e.type==='turn/end').data.reason;
    assert.equal(outcome.kind,'error','no-model failure is not a completed model response');
    const splice=e=>e.type==='agent/inbox/spliced'?e.data:undefined;
    assert.equal(beforeRemove.filter(e=>splice(e)?.outcome==='canceled').length,0,'the failure did not discard input');
    assert.equal(beforeRemove.filter(e=>splice(e)?.removedCount===1).length,1,'only the initial claim removed anything');
    assert.equal(beforeRemove.filter(e=>splice(e)?.inserted.some(m=>m.id===first.id)&&!splice(e)?.removedCount).length,2,'inserted and explicitly returned to the pending queue');
    const removed=agent.inbox.remove(other.id);
    assert.equal(removed,true,'pending id removal returns true, even after its earlier claim was returned');
    assert.deepEqual(agent.inbox.nextTurn.map(m=>m.id),[first.id],'retryable first input remains untouched');
    assert.ok(events().some(e=>e.type==='agent/inbox/spliced'&&e.data.outcome==='canceled'&&e.data.removedCount===1));
    console.log('NATIVE_EVIDENCE',JSON.stringify({status:observed.status,discarded:observed.discarded,errors:observed.errors,removals,types:types()},null,2));
    assert.deepEqual(observed.discarded,[other.id]);
    assert.ok(observed.errors.length>0);assert.ok(observed.errors.every(e=>e.message==='agent "'+id+'" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection'));
    results.push('No provider/model configured. One input claimed, pre-step failed, unopened claim returned to pending queue. Next, while idle with that input pending, remove(other.id) returned true and emitted a durable canceled splice for other only; first stayed queued untouched. No model call or public reply exercised.');
  } finally {await withTimeout(h.dispose());assert.equal(agent.status,'idle')}
  results.push('Real handle.dispose returned and loop became idle. Probe excluded live GUI/permission and persistence/lifecycle guarantees.');
  results.push('Service-root observation only: the probe does not prove AgentRegistry scope/permission isolation, send-source authentication or plugin event routing. Real Agent, inbox.get and followup encode no Concord authorization.');
  console.log('RESULT',results);
}catch(e){console.error(e);process.exitCode=1}
finally{for(const f of stack.reverse()){try{await withTimeout(f.dispose())}catch(e){console.error('teardown',e);process.exitCode=1}}}
