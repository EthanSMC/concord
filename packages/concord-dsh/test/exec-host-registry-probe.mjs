// Manual contract experiment: packaged ExecHostRegistry registration and read-only SandboxPolicyService.
// Injected-memory fixture; synthetic adapter refuses all requests. No real daemon, connection,
// profile, Concord hostContract, or filesystem write/mount. Only checkedTarget is exercised.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {realpathSync} from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
const file=process.env.DSH_RUNTIME_PACKAGE_JSON;
if(!file?.replaceAll(String.fromCharCode(92),'/').includes('app.asar/dsh/package.json'))throw Error('installed embedded runtime required; run Electron as Node');
const req=createRequire(resolve(file)),load=n=>import(pathToFileURL(req.resolve(n)).href);
const {Context,Service}=await load('@deepseek-ai/cordis');
const {SessionDataService,ArraySessionData}=await load('@deepseek-ai/dsh-session-data');
const {checkSessionLog}=await load('@deepseek-ai/dsh-session');
const {LlmRuntime,LlmAdapter}=await load('@deepseek-ai/dsh-llm');
const Policies=(await load('@deepseek-ai/dsh-sandbox-policy')).default;
const Projections=(await load('@deepseek-ai/dsh-session-projection')).default;
const {ExecHostRegistry}=await load('@deepseek-ai/dsh-exec-host');
const SandboxedFileSystem=(await load('@deepseek-ai/dsh-fs-sandbox')).default;
const plugins=[];const registryPlugin=await load('@deepseek-ai/dsh-tool-registry-native');
for(const n of ['dsh-session-store','dsh-system-prompt','dsh-tools','dsh-agent','dsh-agent-loop'])plugins.push((await load('@deepseek-ai/'+n)).default);
const cwd=realpathSync(fileURLToPath(new URL('../../..',import.meta.url))),provider='concord-r272-test-only';
const wait=async(p,ms,label)=>{let timer;try{return await Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('fixture cap: '+label)),ms)})])}finally{clearTimeout(timer)}};
class Adapter extends LlmAdapter{async *stream(){adapterCalls++;throw Error('unexpected synthetic adapter stream')}}
const root=new Context(),mounted=[],handles=[],disposers=[];let adapterCalls=0;
class Memory extends SessionDataService{async createData(h){return new ArraySessionData(checkSessionLog(h.id,h,[],0,'adopt'),this)}async open(){throw Error('memory fixture only')}}
const mount=async(p,cfg={})=>{const f=root.plugin(p,cfg);mounted.push(f);await f;if(f.state!==2)throw Error('inactive fixture plugin '+String(p.name)+' state='+f.state)};
try{
  const ServedMemory=new Function('Base','return class sessionData extends Base {}')(Memory);class Marker extends Service{constructor(ctx){super(ctx,'sessionPersistence')}}
  await mount(ServedMemory);await mount(Marker);await mount(Projections);await mount(Policies,{mode:'read-only',workspaceRoot:cwd});await mount(LlmRuntime);await mount(SandboxedFileSystem,{});
  const removeAdapter=root.llm.registerAdapter([provider],new Adapter());assert.equal(typeof removeAdapter,'function');disposers.push(removeAdapter);
  for(const plugin of plugins)await mount(plugin);await mount(registryPlugin);await mount(ExecHostRegistry);
  for(const id of ['session-27200000-1111-4111-8111-111111111111','session-27200000-2222-4111-8111-111111111111']){const h=await root.agents.create({sessionId:id,meta:{cwd},agentOptions:{provider,model:'synthetic-test-only'}});handles.push(h);await wait(h.agent.status==='idle',1500,'idle '+id);assert.equal(h.agent.status,'idle');const policy=root.sandboxPolicy.resolve({session:h.agent.session});assert.equal(policy.mode,'read-only');assert.equal(policy.additionalWritableRoots,undefined);console.log('READ_ONLY_POLICY',JSON.stringify(policy))}
  assert.equal(root.sandboxPolicy.resolve({session:handles[0].agent.session}).mode,'read-only');
  assert.equal(root.fs instanceof SandboxedFileSystem,true);
  const virtualTarget=await root.fs.resolve(cwd);const fence=await root.fs.checkedTarget(virtualTarget).then(()=>false,e=>{assert.equal(e.code,'FS_SANDBOX_DENIED');return true});assert.equal(fence,true);console.log('FS_PREFLIGHT_FENCE',JSON.stringify({code:'FS_SANDBOX_DENIED',fsWrites:0}));
  assert.equal(root.execHosts instanceof ExecHostRegistry,true);const handle=root.execHosts.handle('concord-r272-unconnected'),endpoints=[];
  const removeHost=root.execHosts.register({handle,displayName:'unconnected-only fixture'},{open(opts){endpoints.push(opts);throw Error('unexpected transport open')}});assert.equal(typeof removeHost,'function');assert.equal(endpoints.length,0);
  assert.equal(adapterCalls,0);console.log('REGISTRY_ONLY',JSON.stringify({listed:root.execHosts.list(),transportOpens:endpoints.length,called:0}));
  // finally below releases the fixture, including after an assertion failure.
}catch(e){console.error(e.stack);process.exitCode=1}finally{
  for(const f of disposers.splice(0).reverse()){try{await f()}catch(e){console.error('cleanup',e.message);process.exitCode=1}}
  for(const h of handles.splice(0).reverse()){try{await wait(h.dispose(),1300,'agent dispose')}catch(e){console.error('dispose',e.message);process.exitCode=1}}
  for(const f of mounted.splice(0).reverse()){try{await wait(f.dispose(),1000,'mount dispose')}catch(e){console.error('mount',e.message);process.exitCode=1}}
}