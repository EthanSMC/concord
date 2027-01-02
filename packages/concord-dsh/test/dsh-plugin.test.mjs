import test from 'node:test';
import assert from 'node:assert/strict';
import {apply,name} from '../src/dsh-plugin.mjs';
function fakeContext() {
  const handlers=new Map();const cleanups=[];
  return {handlers,emits:[],on(k,fn){handlers.set(k,fn);return()=>handlers.delete(k)},effect(fn){cleanups.push(fn())},emit(k,p){this.emits.push([k,p])},unmount(){for(const x of cleanups)x()}};
}
const config={sessionId:'session-11111111-2222-4333-8444-555555555555',roomId:'r',ownerId:'owner',adapter:'dsh',memberId:'mem_111111'};
const agent={session:{id:config.sessionId,ownerId:'owner',adapter:'dsh',memberId:'mem_111111',roomId:'r'}};
test('reject unconfigured or mismatched source metadata and remove confirmed registration',()=>{
  assert.equal(name,'concord-dsh-experiment');
  const ctx0=fakeContext();assert.equal(apply(ctx0,{...config,ownerId:undefined}).watched(),null);
  const ctx=fakeContext();const plugin=apply(ctx,config);
  ctx.handlers.get('agent/created')({agent:{session:{id:config.sessionId,roomId:'other',ownerId:'owner',adapter:'dsh',memberId:'mem_111111'}},source:'startup'});assert.equal(plugin.watched(),null);
  ctx.handlers.get('agent/created')({agent,source:'startup'});assert.equal(plugin.watched(),agent);ctx.unmount();assert.equal(plugin.watched(),null);
});
test('missing or mismatched updates do not displace a confirmed binding on resume',()=>{
  const ctx=fakeContext();const plugin=apply(ctx,config);ctx.handlers.get('agent/created')({agent,source:'startup'});
  for(const [a,s] of [[{}, 'startup'],[null,'startup']]){ctx.handlers.get('agent/created')({agent:a,source:s});assert.equal(plugin.watched(),agent)}
  assert.throws(()=>ctx.handlers.get('agent/created')({get agent(){throw Error('invalid host')},source:'startup'}));assert.equal(plugin.watched(),agent);
  ctx.handlers.get('agent/created')({agent:null,source:'resume'});assert.equal(plugin.watched(),agent);
});
test('synthetic reload removes old fake listener before new binding',()=>{
  const first=fakeContext();const one=apply(first,config);first.handlers.get('agent/created')({agent,source:'startup'});first.unmount();assert.equal(first.handlers.size,0);const second=fakeContext();const two=apply(second,config);assert.equal(two.watched(),null);
});
