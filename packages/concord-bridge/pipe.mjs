// Local acceptance only. Each call owns one fresh child and its private pipes.
// No socket, executable lookup, room-supplied path, general RPC or model output.
import {ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {current,requireState,validMember,validRoom} from './binding.mjs';

const limit=16384, capacity=32, lifetime=30*60*1000;
const validId=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const positive=n=>Number.isSafeInteger(n)&&n>0;
const invalid=()=>Error('isolated_pipe_unavailable');
function requirePipe(ok){requireState(ok,'invalid_test_pipe');}
function fields(x,keys){
  requirePipe(x&&typeof x==='object'&&!Array.isArray(x)&&
    Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k)));
}
const outcomes={
  admit:['accepted','rejected','unknown'],lookup:['absent','present','unknown'],
  withdraw:['removed','claimed','unknown']
};
function proof(kind,id,receipt){
  return {eventId:id,state:receipt?.eventId===id&&outcomes[kind].includes(receipt.state)?receipt.state:'unknown'};
}

// Both directions may issue requests concurrently. An admission can trigger a
// permit check, which in turn checks that the host is still the original one.
function channel(input,output,handle,timeoutMs){
  requirePipe(input?.readable&&output?.writable&&!input.isTTY&&!output.isTTY);
  requirePipe(positive(timeoutMs)&&timeoutMs<=60000);
  const pending=new Map();
  let next=0,last=0,running=0,closed=false,buffer=Buffer.alloc(0),finish;
  const done=new Promise(resolve=>{finish=resolve;});
  const expiry=setTimeout(close,lifetime);
  function close(){
    if(closed)return;
    closed=true;
    clearTimeout(expiry);
    input.off('data',data);
    input.pause();
    for(const p of pending.values()){clearTimeout(p.timer);p.reject(invalid());}
    pending.clear();
    output.end();
    finish();
  }
  function send(value){
    if(closed)return;
    const bytes=Buffer.from(JSON.stringify(value)+'\n');
    if(bytes.length>limit||output.writableLength>4*limit)return close();
    output.write(bytes);
  }
  function ask(op,payload){
    if(closed||pending.size>=capacity){close();return Promise.reject(invalid());}
    return new Promise((resolve,reject)=>{
      const n=++next;
      pending.set(n,{resolve,reject,timer:setTimeout(close,timeoutMs)});
      send([n,op,payload]);
    });
  }
  function frame(bytes){
    const message=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    requirePipe(Array.isArray(message)&&message.length===3);
    const [n,op,payload]=message;
    requirePipe(positive(n)&&typeof op==='string');
    if(op==='return'){
      const p=pending.get(n);
      requirePipe(p);
      clearTimeout(p.timer);
      pending.delete(n);
      p.resolve(payload);
      return;
    }
    requirePipe(n===last+1&&running<capacity);
    last=n;
    running++;
    Promise.resolve().then(()=>{if(!closed)return handle(op,payload);})
      .then(result=>{running--;send([n,'return',result]);}).catch(close);
  }
  function data(chunk){
    try{
      requirePipe(Buffer.isBuffer(chunk));
      let start=0;
      while(!closed&&start<chunk.length){
        const end=chunk.indexOf(10,start);
        const part=chunk.subarray(start,end<0?chunk.length:end);
        requirePipe(buffer.length+part.length<limit);
        buffer=Buffer.concat([buffer,part]);
        if(end<0)break;
        frame(buffer);
        buffer=Buffer.alloc(0);
        start=end+1;
      }
    }catch{close();}
  }
  for(const event of ['end','error','close'])input.once(event,close);
  for(const event of ['error','close'])output.once(event,close);
  input.on('data',data);
  return {ask,close,done,get closed(){return closed;}};
}

function testEvent(event,sessionId){
  const {eventId,seq,roomId,memberId,threadId,from,text}=event;
  requirePipe(validId(eventId)&&positive(seq)&&validRoom.test(roomId)&&validMember.test(memberId)&&
    threadId===sessionId&&from==='observer/codex'&&typeof text==='string'&&
    /^@desk\/dsh (?:(?:probe|receipt check) [a-f0-9]{8}-[a-f0-9]{3}|pending cancellation)$/.test(text));
  return Object.freeze({eventId,seq,roomId,memberId,threadId,from,text});
}

// start is a locally reviewed launcher. Only this newly created ChildProcess
// may be terminated on timeout. Never pass an existing desktop/profile.
export function pipeHost(start,{timeoutMs=15000}={}){
  requirePipe(typeof start==='function'&&positive(timeoutMs)&&timeoutMs<=60000);
  return async({cwd})=>{
    cwd=realpathSync(cwd);
    const child=start({cwd});
    requirePipe(child instanceof ChildProcess&&child.stdin&&child.stdout&&!child.connected);
    const grants=new Map();
    const exited=new Promise(resolve=>child.once('close',resolve));
    const wire=channel(child.stdout,child.stdin,async(op,payload)=>{
      requirePipe(op==='permit');
      fields(payload,['ticket','eventId']);
      const grant=grants.get(payload.ticket);
      if(!grant||grant.id!==payload.eventId||grant.signal.aborted)return false;
      return await grant.canAdmit()===true&&!grant.signal.aborted&&!wire.closed;
    },timeoutMs);
    child.once('error',wire.close);
    child.once('exit',wire.close);
    let reap,disposing,sessionId;
    wire.done.then(()=>{
      grants.clear();
      if(child.exitCode===null&&child.signalCode===null){
        reap=setTimeout(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');},1500);
      }
    });
    exited.then(()=>clearTimeout(reap));
    const alive=()=>{
      requirePipe(!wire.closed&&child.exitCode===null&&child.signalCode===null);
      return {sessionId,cwd,isolated:true};
    };
    async function verifyCurrent(){
      requirePipe(await wire.ask('live',null)===sessionId);
      alive();
    }
    async function dispose(){
      if(!disposing)disposing=(async()=>{
        try{if(!wire.closed)requirePipe(await wire.ask('dispose',null)===true);}
        finally{wire.close();await exited;}
      })();
      return disposing;
    }
    try{
      sessionId=await wire.ask('open',cwd);
      current({current:alive});
      return {
        current:alive,verifyCurrent,dispose,
        async admit(event,{canAdmit,signal}){
          const safe=testEvent(event,sessionId);
          const id=safe.eventId;
          requirePipe(!signal.aborted&&typeof canAdmit==='function'&&grants.size<capacity);
          const ticket=randomUUID();
          grants.set(ticket,{id,canAdmit,signal});
          signal.addEventListener('abort',()=>{
            if(grants.delete(ticket)&&!wire.closed)
              wire.ask('abort',{ticket,eventId:id}).catch(wire.close);
          },{once:true});
          return proof('admit',id,await wire.ask('admit',{ticket,event:safe}));
        },
        async lookup(id){requirePipe(validId(id));return proof('lookup',id,await wire.ask('lookup',id));},
        async withdraw(id){requirePipe(validId(id));return proof('withdraw',id,await wire.ask('withdraw',id));},
        async countInputs(id){
          requirePipe(validId(id));
          const count=await wire.ask('count',id);
          requirePipe(Number.isSafeInteger(count)&&count>=0);
          return count;
        }
      };
    }catch{wire.close();await exited;throw invalid();}
  };
}

// Called by the reviewed host entry in its own disposable runtime. Host
// handles, process environment and local model output never leave that side.
export async function serveHost(makeHost,{timeoutMs=15000}={}){
  requirePipe(typeof makeHost==='function');
  let host,live,opening,disposePromise,timer;
  const active=new Map();
  function validate(){
    requirePipe(host&&live&&!disposePromise&&!wire.closed);
    const now=current(host);
    requirePipe(now.threadId===live.threadId&&now.cwd===live.cwd);
    return now.threadId;
  }
  function dispose(){
    if(!disposePromise)disposePromise=(async()=>{
      clearInterval(timer);
      for(const x of active.values())x.controller.abort();
      active.clear();
      try{await opening;}catch{/* factory owns cleanup on startup failure */}
      await host?.dispose?.();
    })();
    return disposePromise;
  }
  const wire=channel(process.stdin,process.stdout,async(op,payload)=>{
    if(op==='open'){
      requirePipe(!opening&&typeof payload==='string'&&realpathSync(payload)===payload);
      opening=Promise.resolve().then(()=>makeHost({cwd:payload}));
      host=await opening;
      live=current(host);
      requirePipe(live.cwd===payload&&['admit','lookup','withdraw','countInputs','dispose'].every(k=>typeof host[k]==='function'));
      const original=validate();
      timer=setInterval(()=>{try{validate();}catch{wire.close();}},100);
      return original;
    }
    if(op==='dispose'){await dispose();return true;}
    const session=validate();
    if(op==='live')return session;
    if(op==='abort'){
      fields(payload,['ticket','eventId']);
      const x=active.get(payload.ticket);
      requirePipe(x&&x.id===payload.eventId);
      active.delete(payload.ticket);
      x.controller.abort();
      return true;
    }
    if(op==='admit'){
      fields(payload,['ticket','event']);
      const {ticket}=payload;
      const event=testEvent(payload.event,session);
      requirePipe(typeof ticket==='string'&&/^[\da-f-]{36}$/.test(ticket)&&!active.has(ticket)&&active.size<capacity);
      const controller=new AbortController();
      const {signal}=controller;
      const eventId=event.eventId;
      active.set(ticket,{id:eventId,controller});
      const canAdmit=async()=>{
        try{
          validate();
          if(signal.aborted||await wire.ask('permit',{ticket,eventId})!==true)return false;
          validate();
          return !signal.aborted;
        }catch{return false;}
      };
      let receipt;
      try{receipt=await host.admit(event,{canAdmit,signal});}catch{/* unknown, never retry here */}
      validate();
      return proof(op,eventId,receipt);
    }
    requirePipe(validId(payload));
    if(op==='count'){
      const count=await host.countInputs(payload);
      validate();
      requirePipe(Number.isSafeInteger(count)&&count>=0);
      return count;
    }
    requirePipe(op==='lookup'||op==='withdraw');
    let receipt;
    try{receipt=await host[op](payload);}catch{/* report unknown */}
    validate();
    return proof(op,payload,receipt);
  },timeoutMs);
  try{await wire.done;}finally{await dispose();}
}
