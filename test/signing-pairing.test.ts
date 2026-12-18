import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { verifyPairing } from '../src/signing/pairing.js';
import { example, signingFixture } from './signing-fixture.js';

test('the old grant stays revoked, both devices verify the new request but the owner must still decide', async t => {
  const f = await signingFixture(t);
  const prior = await f.grant();
  const firstJob = await f.submit(prior.id);
  await f.mini.receive(f.signer);
  await f.mbp.result(firstJob.seq);
  await f.revoke(prior.id);
  await f.mini.receive(f.signer);
  const fresh = f.device(f.sender, f.rpc(f.sender), 'fresh-request');
  const request = await fresh.request(f.receiver.id, 600_000);
  const challenge = { nonce: randomBytes(16).toString('hex'), issuedAt: Date.now(), expiresAt: Date.now()+60_000 };
  const targets = [example(1),example(2)];
  const proof = fresh.provePairing(f.mbp,prior.id,request.id,challenge,targets);
  const context = { previous:(await f.mini.inspect(prior.id)).request,
    current:(await f.mini.inspect(request.id)).request, challenge, targets, destinationKey:f.key };
  let consumed = false;
  const once = () => { const old = consumed; consumed = true; return !old; };
  const wrong = f.device(f.sender, f.rpc(f.sender), 'unknown');
  assert.throws(()=>fresh.provePairing(wrong,prior.id,request.id,challenge,targets),/unknown_request/);
  assert.throws(()=>fresh.provePairing(f.mbp,prior.id,prior.id,challenge,targets),/unknown_request/);
  assert.throws(()=>verifyPairing(context,proof,'0'.repeat(64),once),/untrusted_identity/);
  assert.throws(()=>verifyPairing(context,{...proof,identitySignature:proof.requestSignature},prior.fingerprint,once),/bad_pairing_proof/);
  assert.throws(()=>verifyPairing(context,{...proof,requestSignature:proof.identitySignature},prior.fingerprint,once),/bad_pairing_proof/);
  assert.throws(()=>verifyPairing({...context,targets:[example(2)]},proof,prior.fingerprint,once), /bad_pairing_proof/);
  assert.throws(()=>verifyPairing({...context,challenge:{...challenge,nonce:randomBytes(16).toString('hex')}},
    proof,prior.fingerprint,once), /bad_pairing_proof/);
  assert.throws(()=>verifyPairing({...context,challenge:{...challenge,expiresAt:Date.now()-1}},
    proof,prior.fingerprint,once), /invalid_challenge/);
  assert.equal(consumed,false);
  assert.equal(verifyPairing(context,proof,prior.fingerprint,once).state,'owner_confirmation_required');
  assert.throws(()=>verifyPairing(context,proof,prior.fingerprint,once), /challenge_used/);
  await assert.rejects(fresh.prepare(request.id,example(2)), /delegation_inactive/);
  assert.equal((await f.mini.inspect(prior.id)).state,'revoked');
  assert.equal((await f.mini.inspect(request.id)).state,'pending');
  assert.equal(f.metrics.signatures,1);
});

test('the relay carries fresh pairing proofs, but only an explicit local approval activates a new grant', async t => {
  const f = await signingFixture(t);
  const initial = await f.grant();
  const job = await f.submit(initial.id);
  await f.mini.receive(f.signer);
  assert.equal((await f.mbp.result(job.seq)).verified,true);
  await f.revoke(initial.id);
  await f.mini.receive(f.signer);
  const next = await f.mbp.request(f.receiver.id,600_000);
  assert.notEqual(initial.requestKey,next.requestKey);
  assert.equal((await f.mbp.answerPairing(next.id)).state,'waiting_for_receiver');
  await f.mini.receive(f.signer);
  assert.equal((await f.mbp.answerPairing(next.id)).state,'owner_confirmation_required');
  assert.equal((await f.mbp.answerPairing(next.id)).state,'owner_confirmation_required');
  const notice = await f.mini.receive(f.signer);
  assert.equal(notice.length,1);
  assert.equal(notice[0].ownerChoice?.sender,f.sender.handle);
  assert.doesNotMatch(JSON.stringify(notice),/fingerprint|signature|requestKey|authorityKey|controller|nonce/);
  assert.deepEqual(await f.device(f.receiver).receive(f.signer),[]);
  await assert.rejects(f.mbp.prepare(next.id,example(2)),/delegation_inactive/);
  const copy = await f.mini.inspect(next.id);
  assert(copy.pair?.proof);
  assert(!JSON.stringify(f.store.joinSnapshot(f.room.id)).includes(copy.pair.proof.identitySignature));
  assert(!JSON.stringify(await (await f.web('delegations')).json()).includes(copy.pair.offer.challenge.nonce));
  let asked=0;
  const restarted = f.device(f.receiver);
  const accepted = await restarted.confirmPaired(next.id, async view=>{
    asked++;
    assert.deepEqual(Object.keys(view).sort(),['expiresAt','purpose','receiver','repo','sender']);
    assert.equal(view.sender,f.sender.handle);
    assert.equal(view.receiver,f.receiver.handle);
    assert.equal(view.expiresAt,next.expiresAt);
    return true;
  });
  assert.equal(accepted.state,'active');
  assert.equal(asked,1);
  assert.equal((await f.mbp.inspect(initial.id)).state,'revoked');
  await assert.rejects(f.mini.confirmPaired(next.id,async()=>true),/not_pending/);
  for (const n of [2,3]) {
    const item=await f.submit(next.id,example(n));
    await restarted.receive(f.signer);
    assert.equal((await f.mbp.result(item.seq)).verified,true);
  }
  assert.equal(asked,1);
  assert.equal(f.metrics.signatures,3);
  await f.revoke(next.id);
  await f.mini.receive(f.signer);
  assert.equal((await f.mbp.inspect(next.id)).state,'revoked');
});

test('never ask on another device, on failed identity verification, or after refusal or expiry', async t=>{
  const f=await signingFixture(t);
  const r=await f.grant();
  await f.submit(r.id);
  await f.mini.receive(f.signer);
  const next=await f.mbp.request(f.receiver.id,600_000);
  await f.mini.receive(f.signer);
  await f.mbp.answerPairing(next.id);
  const ask=async():Promise<boolean>=>{ throw Error('unexpected prompt') };
  const foreign=f.device(f.receiver,f.rpc(f.receiver),'unknown-operator');
  await assert.rejects(foreign.confirmPaired(next.id,ask),/verified_pair_required/);
  const details=await f.mini.inspect(next.id);
  const rpc=f.rpc(f.receiver);
  const bad=structuredClone(details);
  bad.pair!.proof!.requestSignature=bad.pair!.proof!.identitySignature;
  const altered=f.device(f.receiver,async<T>(input:Record<string,unknown>)=>
    input.action==='inspect' ? bad as T : rpc<T>(input));
  await assert.rejects(altered.confirmPaired(next.id,ask),/bad_pairing_proof/);
  const original = Date.now;
  try{
    Date.now=()=>details.pair!.offer.challenge.expiresAt+10;
    await assert.rejects(f.mini.confirmPaired(next.id,ask),/not_pending|invalid_challenge|independent_pairing_required/);
  }finally{Date.now=original}
  assert.equal((await f.mini.confirmPaired(next.id,async()=>false)).state,'declined');
  assert.equal((await f.mbp.inspect(next.id)).state,'declined');
  await assert.rejects(f.device(f.receiver).confirmPaired(next.id,ask),/not_pending/);
  await assert.rejects(f.mbp.prepare(next.id,example(2)), /delegation_inactive/);
  assert.equal(f.metrics.signatures,1);
});
