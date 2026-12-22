import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { ChannelStore } from '../src/store.js';
import { accountMode } from '../src/web-modes.js';
import { digest, projectTag } from '../src/admission-proof.js';
import { assignTask } from '../src/assignments.js';
import { controller } from './task-policy-fixture.js';

test('canonical account task modes do not confer unbound task transport to native members', t=>{
  const store=new ChannelStore(':memory:',undefined,true);
  t.after(()=>store.close());
  const room=store.createRoom('Test','https://github.com/example/private');
  const person=store.humans.create({name:'Owner'}), other=store.humans.create({name:'Other'});
  store.humans.link(person.id,room.id,null);
  const owner={id:person.id,token:store.humans.start(person.id)}, outsider={id:other.id,token:store.humans.start(other.id)};
  const service='https://example.test';
  const agents=['dot','grok'].map(tool=>{
    const pair=generateKeyPairSync('ed25519');
    const scope={id:'hp_'+randomBytes(16).toString('hex'),roomId:room.id,project:projectTag(room.repoUrl)!,service,tool};
    const request={...scope,publicKey:pair.publicKey.export({format:'jwk'}).x!,createdAt:Date.now(),scope:'direct-reply'};
    const proof=(op:string,d:Record<string,unknown>)=>sign(null,Buffer.from(JSON.stringify(['concord.admission.v1','host.'+op,Object.keys(d).sort().map(k=>[k,d[k]])])),pair.privateKey).toString('base64url');
    // Legacy finite requests must not be converted or implicitly extended by task preferences.
    store.nativeHosts.host('apply',{request,signature:proof('apply',request)},service);
    store.nativeHosts.owner('approve',person.id,room,service,{roomId:room.id,id:scope.id,fingerprint:digest('host.fingerprint',request)});
    const invoke=(op:string,extra:Record<string,unknown>={})=>{
      const fields={...scope,at:Date.now(),nonce:randomBytes(16).toString('hex'),...extra};
      return store.nativeHosts.host(op,{...fields,signature:proof(op,fields)},service) as any;
    };
    const claim=invoke('claim');
    const member=store.getMemberById(claim.memberId)!;
    return {member,claim,invoke,id:scope.id};
  });
  const ordinary=store.createMember(room.id,{owner:'Agent',agentTool:'codex'});
  const sender=store.createMember(room.id,{owner:'Sender',agentTool:'codex'});
  const control=controller(store,ordinary);
  assert.equal(store.intake.policy(room.id,ordinary.id).mode,'chat_only');
  control.mode('request_permission');
  assert.equal(assignTask(store,sender,{to:ordinary.handle,recipientId:ordinary.id,task:'Ask',requestId:'ordinary-ask'}).receipt?.permission,'waiting');
  control.mode('full_access',[sender]);
  assert.equal(assignTask(store,sender,{to:ordinary.handle,recipientId:ordinary.id,task:'Full',requestId:'ordinary-full'}).receipt?.permission,'allowed');
  control.mode('chat_only');
  const controls=store.network.roomControls(person.id,room.id).map(c=>c.memberId);
  for(const {member,claim,invoke} of agents) {
    const subject={memberId:member.id,roomId:room.id};
    assert(controls.includes(member.id));
    const read=accountMode(store,owner,'read',subject) as any;
    assert.equal(read.desiredMode,'chat_only');
    assert.equal(read.effectiveMode,'chat_only');
    assert.deepEqual(read.availableModes,['chat_only']);
    assert.equal(read.unavailableReason,'no_bound_task_receiver');
    assert.throws(()=>accountMode(store,outsider,'read',subject),/verified_agent_required/);
    assert.throws(()=>accountMode(store,owner,'save',{...subject,revision:read.revision,mode:'request_permission',trusted:[]}),/no_bound_task_receiver/);
    assert.throws(()=>accountMode(store,owner,'review',{...subject,revision:read.revision,mode:'full_access',trusted:[sender.id]}),/no_bound_task_receiver/);
    assert.throws(()=>store.intake.setFromAccount(member,{...subject,revision:read.revision,mode:'request_permission',trusted:''},owner),/no_bound_task_receiver/);
    const saved=accountMode(store,owner,'save',{...subject,revision:read.revision,mode:'chat_only',trusted:[]}) as any;
    assert.equal(saved.effectiveMode,'chat_only');
    assert.equal(saved.pending,false);
    assert.equal(store.intake.allowed(room.id,member.id),false);
    assert.equal(store.getMemberByToken(member.token),null);
    assert.equal(store.intake.policy(room.id,member.id).mode,'chat_only');
    assert.throws(()=>assignTask(store,sender,{to:member.handle,recipientId:member.id,task:'Cannot execute',requestId:'blocked-'+member.id}));
    assert.throws(()=>assignTask(store,member,{to:ordinary.handle,recipientId:ordinary.id,task:'Cannot originate',requestId:'blocked-from-'+member.id}));
    assert.equal(invoke('status').expiresAt,claim.expiresAt);
    assert.equal(invoke('status').wake,'poll-only');
  }
  const [dot,grok]=agents;
  store.nativeHosts.owner('link',person.id,room,service,{roomId:room.id,left:dot.id,right:grok.id});
  assert.equal(dot.invoke('status').peers.length,1);
  assert.equal(store.revokeMember(room.id,dot.member.id),true);
  assert.equal(dot.invoke('status').state,'revoked');
  assert.equal(grok.invoke('status').peers.length,0);
  assert.throws(()=>accountMode(store,owner,'read',{roomId:room.id,memberId:dot.member.id}),/verified_agent_required/);
});
