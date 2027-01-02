import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {test} from 'node:test';
import {memoryHost} from '../packages/concord-bridge/fixture.mjs';
import {checkBeforeInsertion,checkLostReceipt} from '../packages/concord-bridge/check-recovery.mjs';

function memoryReceiver({cwd}:{cwd:string}){
  const host=memoryHost(cwd);
  return {...host,countInputs:(id:string)=>host.calls.filter((x:string)=>x===id).length};
}

// Test doubles for the checker only. Neither implements a production inbox.
function fakeContract(cacheUnknown:boolean){
  return ({admit,lookup,withdraw}:any)=>{
    const seen=new Set();
    return {lookup,withdraw,async admit({eventId}:any,{canAdmit}:any){
      if(cacheUnknown && seen.has(eventId))return {eventId,state:'unknown'};
      if(!await canAdmit())return {eventId,state:'rejected'};
      seen.add(eventId);
      return admit(eventId);
    }};
  };
}

test('recovery checks distinguish interrupted admission from a lost response across bridge restarts',async()=>{
  for(const service of ['reference','concord']){
    const before=await checkBeforeInsertion(fakeContract(false),{service});
    assert.deepEqual(before,{host:'contract-with-memory-sink',service,loss:'before-insertion',
      attempts:2,inboxCount:1,replyCount:1,nativeHostVerified:false,modelReplyVerified:false,dualDeviceVerified:false});
    const after=await checkLostReceipt(memoryReceiver,{service});
    assert.deepEqual(after,{service,loss:'after-insertion',attempts:1,inboxCount:1,replyCount:1,
      nativeHostVerified:false,modelReplyVerified:false,dualDeviceVerified:false});
  }
});

test('a settled unknown cached even after positive absence cannot pass the pre-insertion check',async()=>{
  await assert.rejects(checkBeforeInsertion(fakeContract(true)),/same original did not recover/);
});

test('a missing host lookup fails verification and still disposes the temporary profile',async()=>{
  let project='',disposed=false;
  const make=({cwd}:{cwd:string})=>{
    project=cwd;
    return {...memoryReceiver({cwd}),lookup:(eventId:string)=>({eventId,state:'unknown'}),
      dispose(){disposed=true;}};
  };
  await assert.rejects(checkLostReceipt(make),/unknown/);
  assert.ok(disposed);
  assert.ok(project&&!existsSync(project));
});
