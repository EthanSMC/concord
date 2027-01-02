// Test-only loopback exchange. Not a Concord server, production transport,
// authenticated identity service, or installed plugin. No outbound connections.
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
const [dir] = process.argv.slice(2);
if(!dir)throw Error('temporary exchange directory required');
const tokens={sender:'ephemeral-sender-'+randomUUID(),receiver:'ephemeral-receiver-'+randomUUID()};
const file=path.join(dir,'exchange.json');
const state={events:[],messages:[],claims:[],replies:[],requests:[]};
let sink=false,failStore=false,failReply=false,sentReply=false,revoked=false;const revokedRoles=new Set();
const route='/synthetic/'+randomUUID();
const ops={sender:['send','read','control','receipts'],receiver:['read','claim','reply','receipts','control']};
const server=http.createServer((req,res)=>{
 res.setHeader('connection','close');res.setHeader('cache-control','no-store');
 const permission=req.headers.authorization?.split(' ')[1];
 const role=Object.keys(tokens).find(k=>tokens[k]===permission&&!revokedRoles.has(k));
 const valid=req.headers['x-loopback-only']==='1'&&role&&req.url.startsWith(route+'/');
 const kind=valid?req.url.slice(route.length+1).split('?')[0]:'none';
 const send=(code,v)=>{res.writeHead(code,{'content-type':'application/json'});res.end(JSON.stringify(v))};
 const buf=[];let bytes=0;req.on('data',c=>{bytes+=c.length;if(bytes>2000){req.destroy();return}buf.push(c)});
 req.on('end',()=>{
  if(!valid||!ops[role].includes(kind)||req.method!=='POST'||req.headers['content-type']?.split(';')[0]!=='application/json'){send(401,{error:'ephemeral role, operation, or loopback marker absent'});return}
  let body;try{body=JSON.parse(Buffer.concat(buf).toString('utf8'))}catch{send(400,{error:'json required'});return}
  state.requests.push({seq:state.requests.length+1,role,kind,sourceEventId:body.sourceEventId??null});
  const d=Date.now();
  if(kind==='control'){if(body.revoke){revokedRoles.add(role);write();send(200,{revoked:true});return}if(body.revokeAll){revoked=true;revokedRoles.add('sender');revokedRoles.add('receiver');send(200,{revoked:true});return}if(revoked){send(503,{error:'revoked'});return}if(body.sink===true)sink=true;if(body.sink===false&&role==='sender')sink=false;if(body.failStore===true)failStore=true;if(body.failReply===true)failReply=true;send(200,{ok:true});return}
  if(kind==='receipts'){const own=state.replies.filter(r=>r.sender===((role==='sender')?'mem_synthetic01':'mem_synthetic02'));send(200,{replies:own,read:{claims:state.claims.filter(c=>c.claimedBy==='mem_synthetic02').map(c=>({eventId:c.eventId,claimId:c.claimId})),senderEvents:state.events.filter(e=>e.sender==='mem_synthetic01').map(e=>e.id),requestCount:state.requests.length}});return}
  if(kind==='send'){
   const {sourceEventId,roomId,threadId,text,afterSeq}=body;
   if(role!=='sender'||roomId!=='room_synthetic'||threadId!=='session-11111111-2222-4333-8444-555555555555'||typeof text!=='string'||text.length>400||!Number.isSafeInteger(afterSeq)||afterSeq<0){send(403,{error:'scope is not this synthetic room and known session'});return}
   let event=state.events.find(e=>e.id===sourceEventId);
   if(!event){if(failStore){failStore=false;send(503,{error:'uncommitted store failure'});return}event={id:sourceEventId,roomId,threadId,text,seq:state.events.length+1,sender:'mem_synthetic01',d};state.events.push(event);state.messages.push({...event});}
   if(sink)send(503,{error:'event committed, response withheld'});else send(201,{event});return;
  }
  if(kind==='read'){
   if(role==='sender'&&'sourceEventId' in body){const e=state.events.find(e=>e.id===body.sourceEventId);if(body.ping)return send(200,{ok:true});send(200,{present:!!e,event:e||null});return}
   const done=state.replies.some(r=>r.sender===((role==='sender')?'mem_synthetic01':'mem_synthetic02')&&r.sourceEventId===body.sourceEventId);
   send(200,{authenticated:true,cursor:state.messages.at(-1)?.seq||0,replied:done,messages:state.messages.filter(m=>m.seq>(body.afterSeq||0)&&(role==='sender'||!state.claims.some(c=>c.messageId===m.id)))});return;
  }
  if(kind==='claim'){const m=state.messages.find(m=>m.id===body.messageId);if(!m){send(404,{error:'unknown message'});return}if(state.claims.some(c=>c.messageId===m.id)){send(409,{error:'already claimed'});return}if(sink)send(503,{error:'event unavailable during sink'});else{state.claims.push({messageId:m.id,seq:m.seq,eventId:m.id,claimedBy:'mem_synthetic02',claimId:'claim-'+randomUUID()});send(200,{claimed:true,eventId:m.id})}return}
  if(kind==='reply'){if(!state.claims.some(c=>c.eventId===body.sourceEventId&&c.claimedBy==='mem_synthetic02')){send(409,{error:'no matching claim'});return}if(sentReply){send(200,{replied:true,duplicate:true});return}sentReply=true;const r={id:'reply-'+randomUUID(),sourceEventId:body.sourceEventId,sender:'mem_synthetic02',text:body.text};state.replies.push(r);if(failReply){failReply=false;send(503,{error:'reply sink returned unknown status'});return}send(201,{replied:true,id:r.id});return}
  send(400,{});
 });
});
const write=()=>{const address=server.address();if(!address||typeof address==='string'||!fs.existsSync(dir))return;const {events,messages,claims,replies,requests}=state;fs.writeFileSync(file,JSON.stringify({route,port:address.port,events,messages,claims,replies,requests,revokedRoles:[...revokedRoles]}));};
server.listen(0,'127.0.0.1',()=>{
 const {port}=server.address();
 process.stdout.write(JSON.stringify({ready:true,port,route,tokens})+String.fromCharCode(10));
 write();
 process.on('message',m=>{if(m==='checkpoint')write();if(m==='stop'){write();server.close();server.closeAllConnections?.();process.disconnect?.();setTimeout(()=>process.exit(0),40).unref()} });
 setInterval(write,80).unref();
});
server.requestTimeout=2000;server.headersTimeout=1500;server.keepAliveTimeout=100;
process.on('disconnect',()=>{server.close();process.exit(0)});
