import test from 'node:test';
import assert from 'node:assert/strict';
import {MentionQueue} from '../src/mention.mjs';
const event={key:'room:event',seq:1,text:'@concord check',roomId:'r',threadId:'s'};
test('same delivered event receives one public reply only across transport vs model accounting',async()=>{
  const q=new MentionQueue({scopeOf:()=>true,deliver:async()=>{}});assert.equal((await q.receive(event)).kind,'queued');assert.equal((await q.receive(event)).kind,'duplicate');assert.equal(q.log.filter(x=>x.type==='receive').length,1);
});
test('withdraw queued only and retain uncertain for retry',async()=>{
  const q=new MentionQueue({scopeOf:()=>true,deliver:async()=>{throw Error('unknown')}});const r=await q.receive(event);assert.equal(r.kind,'uncertain');assert.equal(q.withdraw(r.id),false);assert.equal(q.entries.get(r.id).status,'retry_required');
});
