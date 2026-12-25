// Bounded Windows loopback prototype test on the installed runtime. The mail
// service, identities, room, session, and reply adapter are synthetic fixtures.
// Not a production client, authenticated Concord service or permission boundary.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {mkdtemp,rm,writeFile,readdir,readFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {bindMention} from '../../src/native.mjs';
const manifest=process.env.DSH_RUNTIME_PACKAGE_JSON;
if(typeof manifest!=='string'||!manifest.includes('app.asar/dsh/package.json'))throw Error('pass installed embedded dsh/package.json; run with Electron as Node');
const req=createRequire(resolve(manifest));const importRuntime=n=>import(pathToFileURL(req.resolve(n)).href);
const {Context}=await importRuntime('@deepseek-ai/cordis');
const NativeTools=await importRuntime('@deepseek-ai/dsh-tool-registry-native');
const SessionStore=(await importRuntime('@deepseek-ai/dsh-session-store')).default;
const SystemPrompt=(await importRuntime('@deepseek-ai/dsh-system-prompt')).default;
const Tools=(await importRuntime('@deepseek-ai/dsh-tools')).default;
const Projections=(await importRuntime('@deepseek-ai/dsh-session-projection')).default;
const Agents=(await importRuntime('@deepseek-ai/dsh-agent')).default;
const AgentLoop=(await importRuntime('@deepseek-ai/dsh-agent-loop')).default;
const {LlmRuntime,LlmAdapter,createAssistantMessage}=await importRuntime('@deepseek-ai/dsh-llm');
const Persistence=await importRuntime('@deepseek-ai/dsh-session-persistence-jsonl');
const Persisted=await importRuntime('@deepseek-ai/dsh-session-data-persisted');
const base=resolve(process.argv[2]);const exchange=join(base,'exchange.json');
const sessionId='session-11111111-2222-4333-8444-555555555555';const roomId='room_synthetic';
const sender='mem_synthetic01',receiver='mem_synthetic02';
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const until=async (fn,label)=>{for(let i=0;i<140;i++){const v=await fn();if(v)return v;await delay(15)}throw Error('local wait exceeded: '+label)};
const service=spawn(process.execPath,[new URL('./loopback-exchange.mjs',import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/,''),base],{stdio:['ignore','pipe','pipe','ipc'],windowsHide:true});
let credentials,err='',baseurl='';let readyText='';
service.stderr.on('data',d=>err+=d);service.stdout.on('data',d=>readyText+=d);
const notes=[];let ctx,stack=[],handle,release=null,modelAbort=false,requested=[];
const observed=[];const notee=(name,value)=>{observed.push({name,value});};
const history=()=>handle.agent.session.snapshotEvents();
const finishModel=()=>{assert.ok(release,'model must be waiting');release();release=null};
const stopServer=async()=>{try{if(service.connected)service.send('stop');await Promise.race([new Promise(r=>service.once('exit',r)),delay(800)])}catch{}if(service.exitCode===null)service.kill();};
// Fixed ephemeral bearer roles and an explicit loopback-only marker; no real keys.
const api=async(role,path,payload)=>{assert.ok(['sender','receiver'].includes(role));assert.ok(['send','read','claim','reply','receipts','control'].includes(path));const response=await fetch(baseurl+'/'+path,{method:'POST',headers:{'x-loopback-only':'1',authorization:'Bearer '+(role==='sender'?credentials.tokens.sender:credentials.tokens.receiver),'content-type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(1400)});return {status:response.status,body:await response.json()};};
class LocalReply extends LlmAdapter{async *stream(request){requested.push(request);await new Promise((resolveModel,reject)=>{release=()=>{release=null;resolveModel()};request.signal?.addEventListener('abort',()=>{modelAbort=true;reject(Error('test-double aborted'))},{once:true})});if(request.signal?.aborted)throw Error('test-double aborted');const text='synthetic test-double response '+requested.length;yield {type:'block-start',index:0,blockType:'text'};yield {type:'text-delta',index:0,text};yield {type:'block-end',index:0,block:{type:'text',text}};yield {type:'finish',reason:{kind:'stop'},replayState:{blocks:[{type:'text',text}],response:createAssistantMessage({content:[{type:'text',text}],source:{provider:request.provider,model:request.model}})}};}}
try{
 const deadline=Date.now()+5500;while(!credentials&&Date.now()<deadline){await delay(40);for(const line of readyText.trim().split(String.fromCharCode(10))){try{const j=JSON.parse(line);if(j.ready)credentials=j}catch{}}}
 assert.ok(credentials,'ephemeral handshake failed '+(err?'service error':''));assert.equal(typeof credentials.port,'number');assert.ok(credentials.route.startsWith('/synthetic/'));assert.notEqual(credentials.tokens.sender,credentials.tokens.receiver);baseurl=`http://127.0.0.1:${credentials.port}${credentials.route}`;console.log('LOOPBACK',JSON.stringify({address:'127.0.0.1',port:credentials.port,members:[sender,receiver],roomId}));
 // Check the live isolated service is not accidentally a different port.
 assert.equal((await api('sender','read',{sourceEventId:null,ping:true})).status,200);
 const root=await mkdtemp(join(tmpdir(),'concord-round5-local-'));
 ctx=new Context();ctx.on('internal/error',e=>console.error('INTERNAL_ERR',e?.stack||e));ctx.on('agent/error',e=>console.error('AGENT_ERR',e?.error?.stack||e));const mount=async(p,config)=>{const f=ctx.plugin(p,config);stack.push(f);await f;assert.equal(f.state,2,'isolated service '+p.name+' did not become active');return f};
 await mount(Persistence,{root:join(root,'sessions'),compression:'none'});
 await mount(Persisted.default,{});await mount(SessionStore,{});await mount(LlmRuntime,{});
 ctx.llm.registerAdapter(['synthetic-fixture'],new LocalReply());await mount(Projections,{});await mount(SystemPrompt,{});await mount(Tools,{});await mount(NativeTools,{allow:[]});await mount(Agents,{});await mount(AgentLoop,{});
 handle=await ctx.agents.create({sessionId,agentOptions:{provider:'synthetic-fixture',model:'test-double'},meta:{cwd:join(root,'session-cwd')}});
 assert.equal(ctx.tools.getAll(handle.agent).length,0,'test fixture must provide no tools to its model');
 const lease={state:'held',holder:'concord-local-test',identity:sender};// No monkey patch here: the adapter's actual followup threw or reported uncertainty.
 const binding=bindMention(handle.agent,{sessionId,roomId,memberId:sender,heldEvent:()=>lease,observeClaim:message=>{const ready=requested.flatMap(r=>r.messages).filter(m=>m.id===message.id).length>0;const pending=handle.agent.inbox.nextTurn.length+handle.agent.inbox.nextStep.length;return ready&&pending===0}});
 const {queue,receipts,withdraw}=binding;assert.equal(queue.log,receipts);
 let lastSeq=0;const receive=async(transport=1)=>{const r=await api('receiver','read',{afterSeq:lastSeq});assert.equal(r.status,200);assert.equal(r.body.authenticated,true);assert.ok(lastSeq<=r.body.cursor);lastSeq=Math.max(lastSeq,r.body.cursor);return r.body.messages.map(m=>({eventId:m.id,key:m.id+'/transport-'+transport,seq:m.seq,roomId:m.roomId,threadId:m.threadId,text:m.text}))};
 const send=async(id,seq,text,afterSeq=seq-1)=>{const e=await api('sender','send',{sourceEventId:id,roomId,threadId:sessionId,text,afterSeq});assert.equal(e.status,201);return e.body.event};
 const emitter=()=>history().filter(e=>e.type==='assistant/message').map(e=>e.data.message.id);
 let documentedClaimIds=[];
 ctx.on('agent/pre-step',({messages,agent})=>{assert.equal(agent.id,sessionId);documentedClaimIds=messages.map(m=>m.id);console.log('PRE_STEP_OBSERVED',JSON.stringify({messageIds:messages.map(m=>m.id),kinds:messages.map(m=>m.source?.kind)}));return {kind:'enter',messages};});
 const sentinel='synthetic directed notice; local only';const real=await send('msg_fixture_exchange_1',1,sentinel);
 const arrival=await api('receiver','read',{afterSeq:0});assert.equal(arrival.status,200);assert.equal(arrival.body.cursor,1);assert.deepEqual(arrival.body.messages.map(m=>m.id),[real.id]);
 const preflight=handle.agent;const originalFollowup=preflight.followup.bind(preflight);let first,input,firstId,messageId;try{input=(await receive())[0];first=queue.receive(input);const initial=await first;firstId=initial.id;assert.equal(initial.kind,'uncertain',JSON.stringify({initial,receipts}));assert.equal(queue.entries.get(firstId).status,'retry_required');const original=documentedClaimIds.length===1?{id:documentedClaimIds[0]}:null;assert.ok(original,'pre-step must retain the claimed original input');await until(()=>requested.some(r=>r.messages.some(m=>m.id===original.id)),'exact pre-step message reaches model');await until(()=>requested.length===1,'host claims mentioning turn');assert.equal(requested.length,1);assert.equal(handle.agent.inbox.nextTurn.some(m=>m.id===original.id),false);assert.equal(requested[0].messages.filter(m=>m.role==='user').length,1);assert.equal(requested[0].messages.find(m=>m.role==='user').id,original.id);assert.equal(history().filter(e=>e.type==='user/message').length,1);messageId=original.id;assert.equal(requested[0].tools?.length||0,0);assert.equal(queue.entries.get(firstId).status,'retry_required');notee('native_admission_observation',{callerReceipt:initial.kind,entryStatus:queue.entries.get(firstId).status,requestedId:messageId,noPending:true});}finally{preflight.followup=originalFollowup}
 assert.equal(queue.withdraw(firstId),false);const reconciling=queue.retry(firstId),alias=queue.receive({...input,key:'redelivery-alias'});const [unknownRetry,firstEvent]=await Promise.all([reconciling,alias]);assert.equal(unknownRetry.kind,'uncertain');notee('observed_uncertain_original_alias_race',{unknownRetry:unknownRetry.kind,aliasKind:firstEvent.kind,aliasNewReceiptId:firstEvent.id,firstId,sameCall:firstEvent.id===firstId,modelCalls:requested.length,pendingAfter:handle.agent.inbox.nextTurn.length,status:handle.agent.status,aliasReportedDuplicate:firstEvent.kind==='duplicate',limitation:'alias admitted before host claim; replay does not prove the original was not already consumed'});if(firstEvent.kind==='queued'){assert.equal(withdraw(firstEvent.id),true);assert.equal(handle.agent.inbox.nextTurn.length,0);assert.equal(withdraw(firstId),false)}else{assert.equal(withdraw(firstId),false)}
 assert.equal(handle.agent.inbox.remove(messageId),false,'a claimed input cannot be removed from pending');assert.equal(withdraw(firstId),false);assert.equal(queue.entries.get(firstId).status,'retry_required');assert.equal(requested[0].messages.filter(m=>m.content.some?.(c=>c.text?.includes(sentinel))).length,1);
 notee('real_loopback_received_and_claimed',{sender,receiver,eventId:real.id,callId:firstId,arrivedOverHttp:arrival.body.messages.length,firstTransportDuplicated:true,secondTransportDuplicate:firstEvent.kind,nativePending:handle.agent.inbox.nextTurn.length,modelCalls:requested.length,promptCopies:requested[0].messages.filter(m=>m.content.some?.(c=>c.text?.includes(sentinel))).length,pendingRemove:false,withdrawResult:false,withdrawalLog:'withdrawal_unconfirmed',aborted:modelAbort});
notee('actual_runtime_claim_without_positive_host_receipt',{modelRequestMessages:requested[0].messages.length,userInputs:requested[0].messages.filter(m=>m.role==='user').length,firstUserMessageId:messageId,toolsCount:requested[0].tools?.length||0,reportedReceipt:first.kind,installedRuntime:'0.3.0-rc.4',positiveReceiptAvailable:false,noHostReceiptApi:true});
 // No sender agent is configured; the intended deterministic model fixture stalls
 // at its release gate. Capture absence of assistant completion instead of
 // treating a test-double stream as successful execution or public delivery.
  const realEnd=history().filter(e=>e.type==='turn/end');
 // A custom adapter emitted no assistant message in this installed runtime. Do
 // not treat playback-without-tool-call as successful model completion. No
 // public reply endpoint is invoked by this fixture.
 notee('real_fixture_mock_completion',{modelCalls:requested.length,assistantEvents:history().filter(e=>e.type==='assistant/message').length,status:handle.agent.status,turnEndReasons:realEnd.map(e=>e.data?.reason),aborted:modelAbort,publicReplies:0,firstReceipt:queue.entries.get(firstId).status});
 assert.equal(requested.length,1);assert.equal(withdraw(firstId),false);
 if(modelAbort||realEnd.length)console.log('MOCK_COMPLETION_DIAG',JSON.stringify({realEnd:realEnd.at(-1)?.data,modelAbort,state:handle.agent.status}));
 // Model completion is not authoritative admission or delivery. The synthetic
 // reply adapter has no publishing authority; no public Concord reply was sent.
 const keepText='synthetic control notice; keep';const dropText='synthetic directed notice; cancel';const keep=await send('msg_fixture_keep_2',2,keepText);const drop=await send('msg_fixture_drop_3',3,dropText);
 const fetchNew=async(names)=>{const now=await api('receiver','read',{afterSeq:0});return now.body.messages.filter(m=>names.includes(m.id)).map(m=>({eventId:m.id,key:m.id+'/transport-1',seq:m.seq,roomId:m.roomId,threadId:m.threadId,text:m.text}))};const fresh=await fetchNew([keep.id,drop.id]);assert.equal(fresh.length,2);const k1=await queue.receive(fresh[0]);const k2=await queue.receive(fresh[1]);assert.equal(k1.kind,'queued');assert.equal(k2.kind,'queued');assert.equal(requested.length,1);
 if(!handle.agent.inbox.nextTurn.some(m=>m.content[0].text.includes(dropText)))console.log('INBOX_DIAG',JSON.stringify({state:handle.agent.status,entries:handle.agent.inbox.nextTurn.map(m=>m.content[0].text.slice(-40)),log:receipts,history:history().slice(-7).map(e=>({type:e.type,keys:Object.keys(e.data||{}),tail:JSON.stringify(e.data).slice(-180)}))}));
 const queuedIds=handle.agent.inbox.nextTurn.filter(m=>m.content[0].text.includes(keepText)||m.content[0].text.includes(dropText)).map(m=>m.id);assert.equal(queuedIds.length,2);assert.equal(withdraw(k1.id),true);assert.equal(withdraw(k2.id),true);assert.equal(withdraw(k2.id),false);assert.equal(queue.withdraw(k2.id),false);assert.equal(queue.entries.get(k2.id).status,'withdrawn');
 const afterWithdraw=handle.agent.inbox.nextTurn.filter(m=>queuedIds.includes(m.id));if(afterWithdraw.length)console.log('WITHDRAW_DIAG',JSON.stringify({remainingIds:afterWithdraw.map(m=>m.id),queuedIds,state:handle.agent.status,tail:history().slice(-5).map(e=>({type:e.type,keys:Object.keys(e.data||{}),tail:JSON.stringify(e.data).slice(-160)}))}));assert.equal(afterWithdraw.length,0);const splice=(id)=>history().filter(e=>e.type==='agent/inbox/spliced'&&e.data.removedCount===1&&!e.data.inserted?.length);
 assert.equal(requested.length,1,'no extra model request while playing queued fixture inputs');assert.equal(splice(queuedIds[0]).length,4);assert.equal(splice(queuedIds[1]).length,4);assert.equal(requested.length,1,'no extra model call after withdrawal');assert.equal(modelAbort,false);
 notee('real_loopback_remove_calls_not_proof_of_preclaim_cancellation',{retained:keep.id,cancelled:drop.id,queuedIds,removedCount1SpliceEventsPerInput:queuedIds.map(id=>splice(id).length),splicesIncludeModelPlayback:true,modelCalls:requested.length,state:handle.agent.status,preclaimCancellationProven:false,effectiveSingleMentionWithdrawalProven:false});
 // Receipt loss after host admission not reinserted: query the original ID
 const lostText='synthetic query-and-ack notice';const lost=await send('msg_fixture_lost_ack_4',4,lostText);const item=(await fetchNew([lost.id]))[0];assert.ok(item);await api('sender','control',{sink:true});
 const original=handle.agent.followup.bind(handle.agent);handle.agent.followup=message=>{original(message);throw Error('injected post-commit receipt loss')};let lostResult;try{lostResult=await queue.receive(item)}finally{handle.agent.followup=original}
 assert.equal(lostResult.kind,'uncertain');assert.equal(withdraw(lostResult.id),false);notee('real_loopback_unknown_outcome',{id:lost.id,receipt:lostResult.kind,withdraw:false,modelCalls:requested.length,status:handle.agent.status,explicitRetry:(await queue.retry(lostResult.id)).kind,afterExplicitRetryModelCalls:requested.length});await api('sender','control',{sink:false});const checked=await api('sender','read',{sourceEventId:lost.id,afterSeq:0});assert.equal(checked.body.present,true);assert.equal(checked.body.event.id,lost.id);notee('real_loopback_sender_original_event',{present:checked.body.present,eventId:lost.id,noAutomaticSecondAdmission:requested.length===1,noPositiveHostBindingLedger:true});
 await handle.agent.session.flush?.();const persistedRoot=join(root,'sessions');await handle.dispose();handle=null;
 for(const f of stack.reverse()){await Promise.race([f.dispose(),delay(1200)])}stack=[];
 const files=await readdir(persistedRoot,{recursive:true,withFileTypes:true});const logFiles=files.filter(x=>x.isFile()&&x.name.endsWith('.jsonl'));assert.ok(logFiles.length>=1,'temporary fixture retains session log');const log=(await Promise.all(logFiles.map(x=>readFile(join(x.parentPath,x.name),'utf8')))).join('');
 assert.ok(log.includes(messageId),'native input appears in fixture log');assert.ok(log.includes('agent/inbox/spliced'));notee('temporary_jsonl_readback_after_dispose',{sessionFiles:logFiles.length,containsObservedNativeInput:log.includes(messageId),nativeMessageId:messageId,notAHostRestartOrDurableQueue:true});
 await delay(160);const exchangeLog=JSON.parse(await readFile(exchange,'utf8'));assert.equal(exchangeLog.replies.length,0);assert.equal(exchangeLog.events.length,4);assert.ok(exchangeLog.requests.some(x=>x.kind==='read'));assert.ok(exchangeLog.requests.some(x=>x.kind==='send'));
 const rev=await api('sender','control',{revokeAll:true});assert.equal(rev.status,200);assert.equal(rev.body.revoked,true);assert.equal((await api('sender','control',{revokeAll:true})).status,401);await delay(100);const revokedLog=JSON.parse(await readFile(exchange,'utf8'));assert.deepEqual(revokedLog.revokedRoles.sort(),['receiver','sender']);assert.equal(JSON.stringify(revokedLog).includes('ephemeral-'),false);notee('temporary_credentials_revoked_and_no_secret_on_disk',{roles:revokedLog.revokedRoles,httpAfterRevoke:401});
 console.log('LOCAL_RESULTS',JSON.stringify(observed));
 await rm(root,{recursive:true,force:true});assert.equal((await readdir(root).catch(e=>e.code)),'ENOENT');console.log('TEMP_SESSION_CLEANED',true);
}catch(e){console.error('FAIL',e.stack||e,err);process.exitCode=1}finally{try{await stopServer()}catch{}for(const f of stack.reverse()){try{await Promise.race([f.dispose(),delay(1500)])}catch{process.exitCode=1}}try{await writeFile(join(base,'observed.json'),JSON.stringify(observed,null,2))}catch{}try{await rm(exchange,{force:true})}catch{}}
