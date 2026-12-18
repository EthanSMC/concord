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
