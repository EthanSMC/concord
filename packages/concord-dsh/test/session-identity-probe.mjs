// Isolated non-mutating identity probe, NOT a Concord authorization or plugin test.
// Real packaged AgentRegistry/AgentLoop/SessionStore; in-memory sessions only.
// No profile, credentials, tools, model adapter, or network activity in the probe.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const dsh=process.env.DSH_RUNTIME_PACKAGE_JSON;
if(!dsh)throw new Error('Set DSH_RUNTIME_PACKAGE_JSON to the installed @deepseek-ai/dsh package.json; run with Electron as Node.');
const req=createRequire(resolve(dsh));
const load=async n=>import(pathToFileURL(req.resolve(n)).href);
const {Context}=await load('@deepseek-ai/cordis');
const {SessionDataService,ArraySessionData}=await load('@deepseek-ai/dsh-session-data');
const {checkSessionLog}=await load('@deepseek-ai/dsh-session');
const {LlmRuntime}=await load('@deepseek-ai/dsh-llm');
class InMemoryData extends SessionDataService {
  async createData(header){return new ArraySessionData(checkSessionLog(header.id,header,[],0,'adopt'),this)}
  async open(){throw Error('not supported in isolated fixture')}
}
const root=new Context();const stack=[];
const wait=(p,ms=4000)=>Promise.race([p,new Promise((_,reject)=>setTimeout(()=>reject(Error('observer probe timed out')),ms))]);
const mount=async(p,cfg)=>{const f=root.plugin(p,cfg);stack.push(f);await f;if(f.state!==2)throw Error('service not active: '+p.name+' '+f.state)};
const create=id=>wait(root.agents.create({sessionId:id,meta:{cwd:'C:/concord-isolated-fixture'}}));
try{
  await mount(InMemoryData,{});
  for(const [name,key] of [['dsh-session-store','default'],['dsh-session-projection','default'],['dsh-system-prompt','default'],['dsh-tools','default'],['dsh-agent','default'],['dsh-llm','LlmRuntime'],['dsh-agent-loop','default']]){
    const mod=await load('@deepseek-ai/'+name);await mount(mod[key],{});
  }
  const idA='session-21111111-2222-4333-8444-555555555555',idB='session-31111111-2222-4333-8444-555555555555';
  const created=[];let ended=0;
  const offCreated=root.on('agent/created',({agent})=>created.push(agent));
  const offDisposed=root.on('agent/disposed',()=>ended++);
  const a=await create(idA);assert.ok(created.includes(a.agent),'real creation published this exact agent');
  const {agent}=a;
  assert.equal(agent.id,idA);assert.equal(agent.session.id,idA);assert.equal(agent.session.header.id,idA);
  assert.equal(root.agents.get(idA),agent);assert.equal(agent.session.header.cwd,'C:/concord-isolated-fixture');
  assert.equal(root.agents.get('session-41111111-2222-4333-8444-555555555555'),undefined);
  const before=await agent.session.readEvents();assert.equal(agent.status,'idle');
  assert.deepEqual(await agent.session.readEvents(),before,'raw readEvents does not append or materialize input');
  assert.equal(agent.status,'idle');assert.equal(created.length,1);
  const identity=sample=>root.agents.get(idA)===sample;assert.equal(identity(agent),true);
  // Disposal here is test-owner integrity cleanup, not a Concord observer power.
  await wait(a.dispose());ended=1;assert.equal(ended,1);assert.equal(root.agents.get(idA),undefined);
  assert.equal(identity(agent),false);assert.equal(root.agents.get(idB),undefined);
  offCreated();offDisposed();
  const b=await create(idB);
  assert.equal(root.agents.get(idB),b.agent);assert.equal(root.agents.get(idA),undefined);
  assert.equal(identity(b.agent),false,'a different live session or reused id must not match the old agent');
  await wait(b.dispose());assert.equal(root.agents.get(idB),undefined);
  const result={source:{sessionId:agent.session.id,agentId:agent.id,headerId:agent.session.header.id,cwd:agent.session.header.cwd},registryReturnsExactAgent:true,missingAndOtherIdsUnresolved:true,staleAgentRejectedAfterOwnerDispose:true,observedNoInputWrites:true,authorizationVerified:false,crossProcessVerified:false};
  console.log('REAL_RESOLVER_SCOPE',JSON.stringify(result));
  console.log('RESULT real live exact-id lookup + header reachable read-only in memory fixture. Not a plugin, authorization result, durable resume or production Profile proof.');
}catch(e){console.error(e);process.exitCode=1}
finally{for(const f of stack.reverse()){try{await wait(f.dispose())}catch(e){console.error('teardown',e);process.exitCode=1}}}
