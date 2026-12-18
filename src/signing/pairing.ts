// An optional continuity proof for a new request. This verifies who sent
// the request, never grants permission and never calls a release signer.
import { verify } from 'node:crypto';
import {
  checkWindow, clockSkew, exact, fingerprint, matches, positive, publicKey, releasePayload,
  requireValid, validateRequest, validateGrant, type Candidate, type Grant, type Request, type Signed,
} from './protocol.js';

export interface PairChallenge { nonce: string; issuedAt: number; expiresAt: number }
export interface PairProof { identitySignature: string; requestSignature: string }
export interface PairOffer { previousId: string; challenge: PairChallenge; signature: string }
export interface PairContext {
  previous: Signed<Request>; current: Signed<Request>; challenge: PairChallenge;
  destinationKey: string; targets: Candidate[];
}

export function pairingBytes(context: PairContext, now = Date.now()) {
  const { previous, current, challenge: c, destinationKey, targets } = context;
  const prior = validateRequest(previous), next = validateRequest(current);
  exact(c, 'nonce issuedAt expiresAt');
  requireValid(matches(c.nonce, /^[a-f0-9]{32}$/) && positive(c.issuedAt) && positive(c.expiresAt) &&
    c.expiresAt > c.issuedAt && c.expiresAt - c.issuedAt <= 900_000 &&
    c.issuedAt <= now + clockSkew && now < c.expiresAt, 'invalid_challenge');
  checkWindow(next, now);
  requireValid(prior.id !== next.id && prior.requestKey !== next.requestKey &&
    prior.requestKey !== destinationKey && next.requestKey !== destinationKey &&
    prior.repo === next.repo && prior.purpose === next.purpose &&
    publicKey(destinationKey).asymmetricKeyType === 'ed25519', 'invalid_identity');
  // An empty list binds the fixed manifest purpose for the requested term.
  // The two-machine trial further restricted this to two exact inputs.
  requireValid(Array.isArray(targets) && targets.length <= 8, 'invalid_targets');
  // The two fingerprints cover every field, including origin, room, both
  // endpoints, purpose and expiry. Neither fingerprint is a secret.
  return Buffer.from(JSON.stringify([
    'concord.delegation.click.v1', c.nonce, c.issuedAt, c.expiresAt, destinationKey,
    fingerprint('request', prior), fingerprint('request', next),
    targets.map(t => JSON.parse(releasePayload(t).toString('utf8'))),
  ]));
}

// The hosted path does not transfer trust across rooms, accounts or services.
// The receiver proves that it still controls its locally pinned authority key.
export function renewal(previous: Grant, current: Signed<Request>, challenge: PairChallenge): PairContext {
  const a = validateGrant(previous);
  const old = previous.request.data;
  const next = validateRequest(current);
  checkWindow(old);
  requireValid(old.service === next.service && old.room === next.room &&
    old.sender === next.sender && old.receiver === next.receiver &&
    challenge.issuedAt >= next.createdAt - clockSkew, 'wrong_pair');
  return { previous:previous.request, current, challenge, destinationKey:a.releaseKey, targets:[] };
}

export function challengeBytes(context: PairContext) {
  return Buffer.concat([Buffer.from('concord.pair.offer.v1\0'), pairingBytes(context)]);
}

export function refusalBytes(context: PairContext) {
  return Buffer.concat([Buffer.from('concord.pair.decline.v1\0'), pairingBytes(context)]);
}

export function checkRefusal(context: PairContext, identity: string, signature: unknown) {
  requireValid(matches(signature, /^[A-Za-z0-9_-]{86}$/) &&
    verify(null, refusalBytes(context), publicKey(identity), Buffer.from(signature,'base64url')),
    'invalid_refusal',403);
}

export function checkOffer(previous: Grant, current: Signed<Request>, offer: PairOffer) {
  exact(offer, 'previousId challenge signature');
  const context = renewal(previous,current,offer.challenge);
  requireValid(offer.previousId === previous.request.data.id && matches(offer.signature, /^[A-Za-z0-9_-]{86}$/) &&
    verify(null, challengeBytes(context), publicKey(previous.approval.data.authorityKey),
      Buffer.from(offer.signature,'base64url')), 'untrusted_challenge');
  return context;
}

// Use a locally pinned identity, the locally retained fresh challenge and the
// actual pending request. The consumer must atomically consume the challenge.
// The caller can now present the request for explicit approval or rejection.
export function verifyPairing(context: PairContext, proof: PairProof, pinnedRequest: string,
  consumeOnce: (nonce: string) => boolean) {
  const bytes = pairingBytes(context);
  exact(proof, 'identitySignature requestSignature');
  const first = context.previous.data;
  const second = context.current.data;
  requireValid(fingerprint('request', first) === pinnedRequest, 'untrusted_identity');
  for (const [key, sig] of [[first.requestKey, proof.identitySignature], [second.requestKey, proof.requestSignature]]) {
    requireValid(matches(sig, /^[a-zA-Z0-9_-]{86}$/) && Buffer.from(sig, 'base64url').toString('base64url') === sig &&
      verify(null, bytes, publicKey(key), Buffer.from(sig, 'base64url')), 'bad_pairing_proof');
  }
  requireValid(consumeOnce(context.challenge.nonce), 'challenge_used');
  return { state: 'owner_confirmation_required' as const, id: second.id, sender: second.sender,
    receiver: second.receiver, service: second.service, repo: second.repo, purpose: second.purpose,
    expiresAt: second.expiresAt, targets: context.targets };
}
