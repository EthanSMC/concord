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
  const observed=[];const disposed=[];const retrieve=id=>root.agents.get(id);
  const offCreated=root.on('agent/created',payload=>observed.push(payload));
  const offDisposed=root.on('agent/disposed',payload=>disposed.push(payload));
  let a;
  try{
    a=await create(idA);
    const {agent}=a;
    const exact=retrieve(idA);
    const pre=await agent.session.readEvents();
    const raw=await agent.session.readEvents();
    const now=retrieve(idA);
    const header=Object.fromEntries(['id','cwd'].map(k=>[k,agent.session.header[k]]));
    assert.equal(observed.length,1);assert.equal(observed[0].agent,agent);assert.equal(observed[0].source,'startup');
    assert.equal(exact,agent);assert.equal(now,agent,'readEvents must not replace the exact registry instance');
    assert.equal(agent.id,idA);assert.equal(agent.session.id,idA);assert.equal(header.id,idA);
    assert.equal(agent.session.header.cwd,'C:/concord-isolated-fixture');assert.equal(retrieve('session-41111111-2222-4333-8444-555555555555'),undefined);
    assert.deepEqual(raw,pre,'raw reads must not append or materialize input');assert.equal(agent.status,'idle');assert.equal(disposed.length,0);
    console.log('REAL_RESOLVER_SCOPE',JSON.stringify({source:{...header,memberId:agent.session.header.memberId,adapter:agent.session.header.adapter},createdObserved:observed.length,sourceEqualsReturned:observed[0].agent===agent,exactBeforeRead:exact===agent,exactAfterRead:now===agent,eventsBefore:pre.length,eventsAfter:raw.length,statusBefore:agent.status,disposedObserved:disposed.length}));
    await wait(a.dispose());
    assert.equal(disposed.length,1);assert.equal(disposed[0].agent,agent);
    assert.equal(retrieve(idA),undefined);assert.equal(retrieve(idA)===agent,false);
    const result={source:{sessionId:agent.session.id,agentId:agent.id,headerId:agent.session.header.id,cwd:agent.session.header.cwd},registryBeforeRead:exact===agent,registryAfterRead:now===agent,eventsBefore:pre.length,eventsAfter:raw.length,disposedPayloadAgentMatches:disposed[0].agent===agent,missingAgentAfterDispose:retrieve(idA)===undefined,authorizationVerified:false,sharedTransportVerified:false,independentReplyReceiverVerified:false};
    console.log('REAL_RESOLVER_SCOPE',JSON.stringify(result));
    offCreated();offDisposed();
    const b=await create(idB);
    try{assert.equal(retrieve(idB),b.agent);assert.equal(retrieve(idA),undefined);assert.equal(retrieve(idB)===agent,false);assert.equal(retrieve(idA)===agent,false)}
    finally{await wait(b.dispose())}
    console.log('RESULT real live exact-id lookup + header reachable read-only in memory fixture. Not a plugin, authorization result, durable resume or production Profile proof.');
  }finally{if(a){try{await wait(a.dispose())}finally{offCreated();offDisposed()}}else{offCreated();offDisposed()}}
}catch(e){console.error(e);process.exitCode=1}
finally{for(const f of stack.reverse()){try{await wait(f.dispose())}catch(e){console.error('teardown',e);process.exitCode=1}}}
