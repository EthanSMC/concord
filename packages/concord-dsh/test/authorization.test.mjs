import test from 'node:test';
import assert from 'node:assert/strict';
import { authorize } from '../src/authorization.mjs';
const exact = { roomId:'room_test', adapter:'dsh', base:'https://example.invalid', threadId:'session-11111111-2222-4333-8444-555555555555', enabled:true, memberId:'mem_111111' };
const intent={valid:true,recordId:'r_record',base:exact.base,roomId:'room_test',memberId:exact.memberId,threadId:exact.threadId,enabled:true,autoUpdate:false,holder:'agent/dsh'};
const live={adapter:'dsh',sessionId:exact.threadId,memberId:exact.memberId};
const held={state:'held',holder:intent.holder,identity:exact.memberId};
test('current explicit binding grants authorized session', () => {
  assert.equal(authorize({ saved:exact, intent, lease:held, live, room:'room_test', base:exact.base }).state,'allowed');
});
test('pendingBinding, membership and task permission do not grant listener authority', () => {
  for(const saved of [{roomId:'room_test',pendingBinding:exact,taskControl:{publicKey:'x'}}, {...exact,enabled:false}, {...exact,threadId:'session-99999999-2222-4333-8444-555555555555'}]) {
    assert.notEqual(authorize({saved,intent,lease:held,live,room:'room_test',base:exact.base}).state,'allowed');
  }
});
test('valid first-attempt pause blocks despite stale enabled; unknown and absent opinions do not authorize', () => {
  const code=authorize({saved:{...exact,listener:{state:'unsupported'}},intent:{...intent,enabled:false},live,room:'room_test',base:exact.base}).state;
  assert.equal(code,'paused');
  for(const intent of [null,{...exact,valid:true,enabled:true,autoUpdate:false},{valid:true,roomId:'room_test',memberId:'mem_111111',threadId:exact.threadId,enabled:true,base:'https://wrong.invalid'},{...exact,valid:false}]) assert.notEqual(authorize({saved:exact,intent,lease:held,live,room:'room_test',base:exact.base}).state,'allowed');
});
test('unique live identity and exclusive shared listener lease are mandatory', () => {
  for(const [lease,liveChoice,room,base] of [[{state:'busy',owner:'legacy'},live,'room_test',exact.base],[{state:'held',owner:'legacy'},live,'room_test',exact.base],[held,{...live,adapter:'codex'},'room_test',exact.base],[held,{...live,memberId:'mem_222222'},'room_other',exact.base],[held,live,'room_other',exact.base],[held,live,'room_test','https://wrong.invalid']]) {
    assert.notEqual(authorize({saved:exact,intent,lease,live:liveChoice,room,base}).state,'allowed');
  }
});
test('authorizes no task delivery and does not infer auto update', () => {
  assert.equal(authorize({saved:exact,intent,lease:held,live,room:'room_test',base:exact.base}).autoUpdate,false);
  const optedIn={saved:{...exact,autoUpdate:true},intent:{...intent,autoUpdate:true},lease:held,live,room:'room_test',base:exact.base};
  assert.equal(authorize(optedIn).autoUpdate,true);
  assert.notEqual(authorize({...optedIn,intent:{...intent,autoUpdate:undefined}}).state,'allowed');
  assert.equal(authorize({...optedIn,intent:{...intent,enabled:false}}).autoUpdate,undefined);
});
