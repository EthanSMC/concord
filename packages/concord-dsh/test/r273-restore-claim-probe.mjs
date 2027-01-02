// Manual fixture: native Cordis/AgentLoop with test-only in-memory snapshots and a deterministic no-tool adapter.
// Not real persistence, restart, host admission, a model/tool/process kill, or isolation. No profile, network, or real model.
// Providers, scopes, snapshot hooks and session subclass naming are installation-specific test seams, not public APIs.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {realpathSync} from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
const manifest=process.env.DSH_RUNTIME_PACKAGE_JSON;
if(!manifest||!manifest.replaceAll(String.fromCharCode(92),'/').includes('app.asar/dsh/package.json'))throw Error('installed embedded DSH runtime manifest required; run Electron as Node');
const req=createRequire(resolve(manifest));
const load=n=>import(pathToFileURL(req.resolve(n)).href);
const {Context,Service}=await load('@deepseek-ai/cordis');
const {checkSessionLog}=await load('@deepseek-ai/dsh-session');
const {ArraySessionData,SessionDataService}=await load('@deepseek-ai/dsh-session-data');
const {LlmRuntime,LlmAdapter}=await load('@deepseek-ai/dsh-llm');
const Projections=(await load('@deepseek-ai/dsh-session-projection')).default;
const Policies=(await load('@deepseek-ai/dsh-sandbox-policy')).default;
const SandboxedFileSystem=(await load('@deepseek-ai/dsh-fs-sandbox')).default;
const registryPlugin=await load('@deepseek-ai/dsh-tool-registry-native');
const cwd=realpathSync(fileURLToPath(new URL('../../..',import.meta.url)));
const provider='concord-r273-test-only',id='session-27300001-1111-4111-8111-111111111111';
const root=new Context(),mounted=[],handles=[],listeners=[],snapshots=new Map();
let opened=0,liveHandles=0,created=0,disposed=0,current=null,gate=null;
const {pre,release}=(()=>{const a=Promise.withResolvers(),b=Promise.withResolvers();return {pre:a,release:b}})();
const wait=(p,ms=2500,label='fixture')=>{let timer;return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('fixture timeout: '+label)),ms)})]).finally(()=>clearTimeout(timer))};
const mount=async(p,config={})=>{const f=root.plugin(p,config);mounted.push(f);await f;assert.equal(f.state,2)};
const on=(event,fn)=>{const dispose=root.on(event,fn);assert.equal(typeof dispose,'function');listeners.push({event,dispose})};
const cloneEvents=a=>a.session.readonlyView().snapshotEvents();
const inbox=a=>{const value=a.session.readonlyView().getState('inbox')?.value;assert.ok(value);return value};
const endKinds=a=>cloneEvents(a).filter(e=>e.type==='turn/end').map(e=>e.data.reason.kind);
const synthetic=text=>({id:randomUUID(),role:'user',content:Object.freeze([Object.freeze({type:'text',text})]),source:{kind:'user'}});
const userTexts=r=>r.messages.filter(m=>m.role==='user').map(m=>m.content.map(c=>c.text??'').join(''));
const requests=[],statuses=[],toolBodies=[],splices=[],eventErrors=[];
class Memory extends SessionDataService{
  async createData(header){const log=checkSessionLog(header.id,header,[],0,'adopt');snapshots.set(header.id,{header:log.header,inheritedEventCount:log.inheritedEventCount,events:structuredClone(log.events)});return new ArraySessionData(log,this)}
  async open(sessionId,options={}){assert.equal(sessionId,id);assert.equal(this.expired,false);assert.equal(options.mode,'write');assert.equal(options.signal.aborted,false);opened++;const shell=snapshots.get(id);if(!shell)throw Error('test-only absent snapshot');const data=new ArraySessionData(checkSessionLog(id,structuredClone(shell.header),structuredClone(shell.events),shell.inheritedEventCount,'adopt'),this);const append=data.append.bind(data);data.append=events=>{append(events);snapshots.set(id,{header:structuredClone(data.header),inheritedEventCount:data.inheritedEventCount,events:structuredClone(data.events)});assert.equal(data.events.at(-1).seq,data.seq-1)};return data}
}
class Adapter extends LlmAdapter{async *stream(request){requests.push(userTexts(request));yield {type:'text-delta',index:0,text:'synthetic only'};yield {type:'finish',reason:{kind:'stop'}}}}
try{
  const ServedMemory=new Function('Base','return class sessionData extends Base {}')(Memory);
  class Marker extends Service{constructor(ctx){super(ctx,'sessionPersistence')}}
  await mount(ServedMemory);await mount(Marker);await mount(Projections);await mount(Policies,{mode:'read-only',workspaceRoot:cwd});await mount(LlmRuntime);
  const removeAdapter=root.llm.registerAdapter([provider],new Adapter());assert.equal(typeof removeAdapter,'function');listeners.push({event:'adapter',dispose:()=>removeAdapter()});
  for(const name of ['dsh-session-store','dsh-system-prompt','dsh-tools','dsh-agent','dsh-agent-loop'])await mount((await load('@deepseek-ai/'+name)).default);
  await mount(registryPlugin);await mount(SandboxedFileSystem);
  const removeTool=root.tools.register({name:'concord_r273_inert',description:'inert fixture',parameters:{type:'object',properties:{},required:[]},output:{schema:{type:'string'},render:(_a,v)=>[{type:'text',text:String(v)}]},execute:async()=>{toolBodies.push('entered');return 'synthetic only'}});assert.equal(typeof removeTool,'function');listeners.push({event:'tool',dispose:removeTool});
  on('agent/error',({error})=>{eventErrors.push(String(error.message))});
  on('agent/created',({agent,source})=>{assert.equal(agent.id,id);created++;assert.ok(source==='startup'||source==='resume')});
  on('agent/disposed',({agent})=>{assert.equal(agent.id,id);disposed++;});
  on('session/disposed',session=>{assert.equal(session.id,id)});
  on('agent/status',({agent,status})=>{assert.equal(agent.id,id);statuses.push(status)});
  on('session/event',(session,event)=>{if(event.type==='agent/inbox/spliced'&&session.id===id)splices.push(event.seq)});
  on('agent/pre-step',async(payload,next)=>{if(!gate&&current===payload.agent){assert.equal(handles.length,1);gate={agent:payload.agent,signal:payload.signal,messages:payload.messages.map(m=>m.id)};pre.resolve();await release.promise;gate.abortedOnReturn=payload.signal.aborted;return {kind:'messages',messages:[synthetic('test-only late refill, inert text')]}}return next()});
  const options={meta:{cwd},agentOptions:{provider,model:'synthetic-test-only'}};
  const one=await wait(root.agents.create({sessionId:id,...options}),2500,'native create');handles.push(one);liveHandles++;const a=one.agent;current=a;assert.equal(a.status,'idle');assert.equal(root.agents.get(id),a);assert.equal(created,1);
  assert.deepEqual(inbox(a),{queues:{'next-turn':[],'next-step':[]},claim:{pending:[],interrupted:[]}});
  const original=synthetic('synthetic input before cancel');a.followup(original);await wait(pre.promise,1200,'pre-step arrival');
  assert.equal(a.status,'running');assert.equal(gate.agent,a);assert.equal(gate.signal.aborted,false);assert.deepEqual(gate.messages,[original.id]);assert.deepEqual(requests,[]);
  assert.deepEqual(inbox(a),{queues:{'next-turn':[],'next-step':[]},claim:{pending:[original],interrupted:[]}});assert.deepEqual(a.inbox.nextTurn.concat(a.inbox.nextStep),[]);
  a.cancel({kind:'user'});assert.deepEqual(inbox(a).claim.pending.map(m=>m.id),[original.id]);assert.deepEqual(a.inbox.nextTurn.concat(a.inbox.nextStep),[]);
  const waiting=inbox(a);release.resolve();await wait(a.whenIdle(),1800,'cancel settle');await wait(pre.promise,1000,'pre-step return');
  assert.equal(a.status,'idle');assert.equal(gate.abortedOnReturn,true);assert.deepEqual(inbox(a),{queues:{'next-turn':[],'next-step':[]},claim:{pending:[],interrupted:[]}});assert.deepEqual(a.inbox.nextTurn.concat(a.inbox.nextStep),[]);assert.notDeepEqual(waiting.claim.pending,[]);
  const ended=cloneEvents(a);assert.deepEqual(endKinds(a),['aborted']);assert.equal(ended.find(e=>e.type==='turn/end').data.reason.reason.kind,'user');assert.equal(ended.some(e=>['user/message','assistant/message','tool/call','tool/result'].includes(e.type)),false);
  assert.deepEqual(requests,[]);assert.deepEqual(toolBodies,[]);assert.deepEqual(eventErrors,[]);assert.deepEqual(splices,[0,2]);assert.deepEqual(statuses,['running','idle']);
  console.log('CANCEL_BOUNDARY',JSON.stringify({pendingBeforeCancel:waiting.claim.pending.map(m=>m.id),splices,statuses,ends:endKinds(a),adapterCalls:requests.length,toolBodies:toolBodies.length,eventErrors:eventErrors.length}));
  snapshots.set(id,{header:structuredClone(a.session.readonlyView().header),inheritedEventCount:0,events:structuredClone(ended)});
  handles.shift();await wait(one.dispose(),1800,'dispose original');assert.equal(root.agents.get(id),undefined);assert.equal(disposed,1);
  const two=await wait(root.agents.resume({resumeSessionId:id,...options}),2500,'snapshot reattach');handles.push(two);liveHandles++;const b=two.agent;assert.notEqual(a,b);assert.equal(b.id,id);assert.equal(root.agents.get(id),b);assert.equal(b.status,'idle');assert.equal(opened,1);assert.deepEqual(requests,[]);
  assert.deepEqual(inbox(b),{queues:{'next-turn':[],'next-step':[]},claim:{pending:[],interrupted:[]}});const atReopen=cloneEvents(b);assert.deepEqual(atReopen.slice(0,ended.length),ended);assert.deepEqual(atReopen.slice(ended.length).map(e=>e.type),['session/end-seed']);assert.equal(atReopen.some(e=>e.type==='user/message'),false);
  console.log('REENATTACHED',JSON.stringify({idle:b.status,requestCount:requests.length,ends:endKinds(b),trailing:atReopen.slice(ended.length).map(e=>e.type),opened}));
  const fresh=synthetic('fresh synthetic after reattach');b.followup(fresh);await wait(b.whenIdle(),1800,'second settle');
  assert.equal(requests.length,1);assert.equal(requests[0][0],fresh.content[0].text);const extra=requests[0].slice(1);assert.equal(requests[0].length,1+extra.length);assert.equal(extra.every(t=>t.startsWith('<system-reminder>\n')&&t.includes('Current DSH file policy: read-only.')),true);assert.equal(extra.some(t=>t.includes('synthetic input before cancel')||t.includes('late refill')),false);
  assert.deepEqual(endKinds(b),['aborted','completed']);assert.equal(inbox(b).claim.pending.length,0);const second=cloneEvents(b).slice(atReopen.length);const users=second.filter(e=>e.type==='user/message');const own=users.filter(e=>e.data.source?.kind==='user');assert.equal(own.length,1);assert.equal(own[0].data.id,fresh.id);assert.equal(own[0].data.content[0].text,fresh.content[0].text);assert.equal(users.some(e=>/synthetic input before cancel|late refill/.test(e.data.content[0].text)),false);assert.equal(second.some(e=>e.type==='tool/call'||e.type==='tool/result'),false);assert.deepEqual(toolBodies,[]);assert.deepEqual(eventErrors,[]);
  console.log('NEW_INPUT',JSON.stringify({ends:endKinds(b),requests:requests.length,nativeReminders:extra.length,sourceKinds:users.map(e=>e.data.source?.kind),nativeUserIds:users.map(e=>e.data.id),freshId:fresh.id,adapterCalls:requests.length,toolBodies:toolBodies.length,statuses}));
  assert.equal(created,2);assert.equal(disposed,1);assert.equal(root.agents.get(id),b);assert.equal(inbox(b).claim.pending.length,0);const rejection=await root.agents.resume({resumeSessionId:id,...options}).then(()=>null,e=>e);assert.equal(rejection?.message,'session "'+id+'" already exists');assert.equal(opened,2);assert.equal(handles.length,1);assert.equal(root.agents.get(id),b);assert.deepEqual(requests,[[fresh.content[0].text,...extra]]);assert.equal(b.status,'idle');assert.equal(created,2);assert.equal(disposed,1);
  console.log('LIVE_ID_COLLISION',JSON.stringify({rejected:rejection.message,opened,adapterCalls:requests.length,ended:endKinds(b),disposedEvents:disposed}));
  for(const h of handles.splice(0))await wait(h.dispose(),1800,'dispose resumed');assert.equal(handles.length,0);assert.equal(root.agents.get(id),undefined);assert.equal(inbox(b).claim.pending.length,0);
}catch(e){console.error(e.stack);process.exitCode=1}
finally{release.resolve();for(const {event,dispose} of listeners.splice(0).reverse()){try{const result=dispose();assert.equal(result,undefined)}catch(e){console.error('unregister '+event,e.message);process.exitCode=1}}for(const h of handles.splice(0).reverse()){try{await wait(h.dispose(),1800,'dispose')}catch(e){console.error('dispose',e.message);process.exitCode=1}}for(const f of mounted.reverse()){try{await wait(f.dispose(),1800,'unmount')}catch(e){console.error('unmount',e.message);process.exitCode=1}}assert.equal(listeners.length,0);assert.equal(handles.length,0);assert.equal(mounted.every(f=>f.state===4),true);console.log('CLEANUP',JSON.stringify({nativeCreateEvents:created,nativeDisposeEvents:disposed,mounted:mounted.map(f=>f.state)}));}
if(!process.exitCode)console.log('R273_PROBE_OK',JSON.stringify({created,disposed,createdEqualDisposed:created===disposed,opened,handles}));
