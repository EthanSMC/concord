import test from 'node:test';
import assert from 'node:assert/strict';
import { authorize } from '../src/authorization.mjs';
const exact = { roomId:'room_test', adapter:'dsh', base:'https://example.invalid', threadId:'session-11111111-2222-4333-8444-555555555555', enabled:true };
const intent={valid:true,recordId:'r_record',base:exact.base,roomId:'room_test',memberId:'mem_111111',threadId:exact.threadId,enabled:true,autoUpdate:false};
test('current explicit binding grants authorized session', () => {
  assert.equal(authorize({ saved:exact, intent, lease:{ state:'held',owner:'n' }, live:'dsh', room:'room_test', base:exact.base }).state,'allowed');
});
test('pendingBinding, membership and task permission do not grant listener authority', () => {
  for(const saved of [{roomId:'room_test',pendingBinding:exact,taskControl:{publicKey:'x'}}, {...exact,enabled:false}, {...exact,threadId:'session-99999999-2222-4333-8444-555555555555'}]) {
    assert.notEqual(authorize({saved,intent,lease:{state:'held'},live:'dsh',room:'room_test',base:exact.base}).state,'allowed');
  }
});
test('valid first-attempt pause blocks despite stale enabled; unknown and absent opinions do not authorize', () => {
  const code=authorize({saved:{...exact,listener:{state:'unsupported'}},intent:{...intent,enabled:false},live:'dsh',room:'room_test',base:exact.base}).state;
  assert.equal(code,'paused');
  for(const intent of [null,{...exact,valid:true,enabled:true,autoUpdate:false},{valid:true,roomId:'room_test',memberId:'mem_111111',threadId:exact.threadId,enabled:true,base:'https://wrong.invalid'},{...exact,valid:false}]) assert.notEqual(authorize({saved:exact,intent,lease:{state:'held'},live:'dsh',room:'room_test',base:exact.base}).state,'allowed');
});
test('unique live identity and exclusive shared listener lease are mandatory', () => {
  for(const [lease,live,room,base] of [[{state:'busy',owner:'legacy'},'dsh','room_test',exact.base],[{state:'held',owner:'legacy'},'codex','room_test',exact.base],[{state:'held',owner:'n'},'codex','room_test',exact.base],[{state:'held',owner:'n'},'dsh','room_other',exact.base],[{state:'held',owner:'n'},'dsh','room_test','https://wrong.invalid']]) {
    assert.notEqual(authorize({saved:exact,intent:{...intent,valid:true,enabled:true,autoUpdate:false,base:exact.base,memberId:'mem_111111',roomId:'room_test',threadId:exact.threadId},lease,live,room,base}).state,'allowed');
  }
});
test('authorizes no task delivery and does not infer auto update', () => {
  assert.equal(authorize({saved:exact,intent,lease:{state:'held'},live:'dsh',room:'room_test',base:exact.base}).autoUpdate,false);
 assert.equal(authorize({saved:{...exact,autoUpdate:true},intent:{...intent,autoUpdate:true},lease:{state:'held'},live:'dsh',room:'room_test',base:exact.base}).autoUpdate,true);
 assert.notEqual(authorize({saved:exact,intent:{...intent,autoUpdate:undefined},lease:{state:'held'},live:'dsh',room:'room_test',base:exact.base}).state,'allowed');
 assert.equal(authorize({saved:{...exact,autoUpdate:true},intent:{...intent,enabled:false},lease:{state:'held'},live:'dsh',room:'room_test',base:exact.base}).autoUpdate,undefined);
});
