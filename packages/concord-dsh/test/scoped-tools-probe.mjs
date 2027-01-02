// Isolated Windows runtime probe with real Cordis AgentLoop + Tools.
// NOT the user's DSH, a provider, or a host-side authorization chokepoint.
// Ordinary native turns plus a direct batch for the restricted agent. No model-
// driven denied tool-call: an earlier ephemeral run showed retries, no verified stop.
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {realpathSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
const pkg=process.env.DSH_RUNTIME_PACKAGE_JSON;
if(!pkg)throw Error('Existing DSH_RUNTIME_PACKAGE_JSON required');
const req=createRequire(resolve(pkg));
const load=n=>import(pathToFileURL(req.resolve(n)).href);
const {Context}=await load('@deepseek-ai/cordis');
const {SessionDataService,ArraySessionData}=await load('@deepseek-ai/dsh-session-data');
const {checkSessionLog}=await load('@deepseek-ai/dsh-session');
const SessionStore=(await load('@deepseek-ai/dsh-session-store')).default;
const SystemPrompt=(await load('@deepseek-ai/dsh-system-prompt')).default;
const Tools=(await load('@deepseek-ai/dsh-tools')).default;
const Projections=(await load('@deepseek-ai/dsh-session-projection')).default;
const Agents=(await load('@deepseek-ai/dsh-agent')).default;
const AgentLoop=(await load('@deepseek-ai/dsh-agent-loop')).default;
const {LlmRuntime,LlmAdapter}=await load('@deepseek-ai/dsh-llm');
const NativeRegistry=await load('@deepseek-ai/dsh-tool-registry-native');
const mountNativeRegistry={name:NativeRegistry.name,inject:NativeRegistry.inject,apply:NativeRegistry.apply};
class InMemoryData extends SessionDataService {
  async createData(header){const r=checkSessionLog(header.id,header,[],0,'adopt');return new ArraySessionData(r,this)}
  async open(){throw Error('No persistent data in this temporary probe')}
}
const root=new Context(),stack=[],probe='concord-isolated-tools-probe',disposers=[];
const mount=async(p,cfg)=>{const f=root.plugin(p,cfg);stack.push(f);await f;if(f.state!==2)throw Error('runtime service not ready '+p.name+' '+f.state);return f};
const quiet=(p,ms=3500)=>Promise.race([p,new Promise((_,j)=>setTimeout(()=>j(Error('probe timed out')),ms))]);
const cwd=realpathSync(process.cwd());
let hits=0,ordinaryVisible=false,restrictedVisible=false,proofCalls=[];
const probeTool={name:'concord_probe_marker',description:'inert temporary probe',parameters:{type:'object',properties:{},required:[]},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:String(value)}]},execute:async()=>{hits++;return 'registered diagnostic tool reached'}};
const evidence={runtime:process.version};
try {
  await mount(InMemoryData,{});
  for(const p of [SessionStore,LlmRuntime,Projections,SystemPrompt,Tools,Agents,AgentLoop])await mount(p,{});
  const registryHandle=root.plugin(mountNativeRegistry,{});stack.push(registryHandle);await registryHandle;
  disposers.push(root.tools.register(probeTool));
  class Adapter extends LlmAdapter {
    async *stream(options){
      if(JSON.stringify(options.messages).includes('restricted-probe-call'))restrictedVisible=!!options.tools?.some(t=>t.name===probeTool.name);
      else ordinaryVisible=!!options.tools?.some(t=>t.name===probeTool.name);
      yield {type:'text-delta',index:0,text:'synthetic stop'};
      yield {type:'finish',reason:{kind:'stop'}};
    }
  }
  disposers.push(root.llm.registerAdapter([probe],new Adapter()));
  const options={meta:{cwd},agentOptions:{provider:probe,model:'synthetic-test-only'}};
  const originalHandle=await quiet(root.agents.create({sessionId:'session-11111111-2222-4333-8444-555555555555',...options}));
  let scopedHandle,otherHandle;try {
    const original=originalHandle.agent;
    original.followup({id:'11111111-1111-4111-8111-111111111111',role:'user',content:[{type:'text',text:'ordinary-native-call'}],source:{kind:'user'}});
    await quiet(original.whenIdle());
    assert.equal(original.status,'idle');
    const originalTools=original.ctx.tools.getAll(original).map(t=>t.name);
    assert.ok(originalTools.includes(probeTool.name));
    assert.equal(ordinaryVisible,true,'ordinary native request included diagnostic tool');
    scopedHandle=await quiet(root.agents.create({sessionId:'session-22222222-2222-4333-8444-555555555555',...options,setup:(ctx,a)=>{
      assert.equal(ctx.tools.getAll(a).some(t=>t.name===probeTool.name),true);
      disposers.push(ctx.tools.restrict({allow:[],deny:[probeTool.name]}));
    }}));
    const restricted=scopedHandle.agent,scopedTools=restricted.ctx.tools;
    assert.deepEqual(scopedTools.getAll(restricted).map(t=>t.name),[]);
    restricted.followup({id:'22222222-2222-4222-8222-222222222222',role:'user',content:[{type:'text',text:'restricted-probe-call'}],source:{kind:'user'}});
    await quiet(restricted.whenIdle());
    assert.equal(restricted.status,'idle');
    assert.equal(restrictedVisible,false,'restricted request did not declare denied tool');
    assert.equal(hits,0,'normal restricted turn did not execute denied body');
    proofCalls.push({role:'restricted',result:await quiet(scopedTools.execute({agent:restricted,calls:[{type:'tool-call',id:'probe-denied-1',name:probeTool.name,arguments:'{}'}],signal:new AbortController().signal}))});
    assert.equal(hits,0,'direct restricted batch did not execute denied body');
    assert.equal(JSON.stringify(proofCalls[0].result).includes('UNKNOWN_TOOL'),true,'no definition in restricted scope');
    otherHandle=await quiet(root.agents.create({sessionId:'session-33333333-2222-4333-8444-555555555555',...options}));
    const other=otherHandle.agent;
    assert.equal(other.ctx.tools.getAll(other).some(t=>t.name===probeTool.name),true);
    proofCalls.push({role:'unrestricted',result:await quiet(other.ctx.tools.execute({agent:other,calls:[{type:'tool-call',id:'probe-allowed-1',name:probeTool.name,arguments:'{}'}],signal:new AbortController().signal}))});
    assert.equal(hits,1,'control scope executed diagnostic body exactly once');
    assert.deepEqual(original.ctx.tools.getAll(original).map(t=>t.name),originalTools);
    await quiet(otherHandle.dispose());otherHandle=undefined;
    await quiet(scopedHandle.dispose());scopedHandle=undefined;
    assert.equal(original.ctx.tools.getAll(original).some(t=>t.name===probeTool.name),true);
    assert.equal(original.status,'idle');
    evidence.hits=hits;evidence.proofCalls=proofCalls;
    console.log('NATIVE_SCOPED_TOOLS',JSON.stringify(evidence,null,2));
  } finally {if(otherHandle)await quiet(otherHandle.dispose());if(scopedHandle)await quiet(scopedHandle.dispose());await quiet(originalHandle.dispose())}
} catch(e){console.error(e.stack);process.exitCode=1}
finally {for(const f of [...disposers].reverse())try{f()}catch(e){console.error('disposer',e);process.exitCode=1}for(const f of [...stack].reverse())try{await quiet(f.dispose())}catch(e){console.error('teardown',e);process.exitCode=1}}