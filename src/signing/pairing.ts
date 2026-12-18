// An optional continuity proof for a new request. This verifies who sent
// the request, never grants permission and never calls a release signer.
import { verify } from 'node:crypto';
import {
  checkWindow, clockSkew, exact, fingerprint, matches, positive, publicKey, releasePayload,
  requireValid, validateRequest, type Candidate, type Request, type Signed,
} from './protocol.js';

export interface PairChallenge { nonce: string; issuedAt: number; expiresAt: number }
export interface PairProof { identitySignature: string; requestSignature: string }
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
  requireValid(Array.isArray(targets) && targets.length > 0 && targets.length <= 8, 'invalid_targets');
  // The two fingerprints cover every field, including origin, room, both
  // endpoints, purpose and expiry. Neither fingerprint is a secret.
  return Buffer.from(JSON.stringify([
    'concord.delegation.click.v1', c.nonce, c.issuedAt, c.expiresAt, destinationKey,
    fingerprint('request', prior), fingerprint('request', next),
    targets.map(t => JSON.parse(releasePayload(t).toString('utf8'))),
  ]));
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
