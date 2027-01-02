// A test double in a fresh process. Its own queue, not the caller, supplies counts.
import {randomUUID} from 'node:crypto';
import {serveHost} from '../../packages/concord-bridge/pipe.mjs';

const mode=process.argv[2];
if(mode==='noise')process.stdout.write('unexpected output\n');
if(mode==='overflow')process.stdout.write('x'.repeat(16385));
if(mode==='early-exit')process.exit(2);
await serveHost(async args=>{
  if(Object.keys(args).join(',')!=='cwd'||process.env.CONCORD_OWNER||process.env.CODEX_THREAD_ID)
    throw Error('unexpected controller data');
  const {cwd}=args;
  let sessionId='session-'+randomUUID();
  const arrived=new Map(),pending=new Map();
  return {
    current:()=>({sessionId,cwd,isolated:mode!=='unverified'}),
    async admit(event,{canAdmit,signal}){
      const {eventId}=event;
      if(mode==='skip')return {eventId,state:'accepted'};
      if(mode==='exit')process.exit(3);
      if(mode==='hang')await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      if(signal.aborted||!await canAdmit())return {eventId,state:'rejected'};
      if(mode==='switch'){sessionId='session-'+randomUUID();return {eventId,state:'accepted'};}
      if(mode==='mutate')return {eventId:'wrong',state:'accepted'};
      if(!await canAdmit()||signal.aborted)return {eventId,state:'rejected'};
      arrived.set(eventId,1+(arrived.get(eventId)||0));
      pending.set(eventId,{signal});
      return {eventId,state:'accepted',ignored:'private test output'};
    },
    lookup(eventId){return {eventId,state:arrived.has(eventId)?'present':'absent'};},
    withdraw(eventId){
      if(!pending.get(eventId)?.signal.aborted)return {eventId,state:'unknown'};
      return {eventId,state:pending.delete(eventId)?'removed':'unknown'};
    },
    countInputs:id=>arrived.get(id)||0,
    dispose(){pending.clear();}
  };
});
