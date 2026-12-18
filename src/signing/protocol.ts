// The host and both devices validate the same fixed messages. Nothing here
// accepts arbitrary bytes for the maintainer's release key to sign.
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';

export const repository = 'https://github.com/ethansmc/concord';
export const purpose = 'concord-client-v1';
export const maxLifetime = 90 * 86400_000;
export const requestLifetime = 10 * 60_000;
export const claimLifetime = 15_000;
export const clockSkew = 30_000;
export const grantPattern = /^dlg_[a-f0-9]{32}$/;
export const memberPattern = /^mem_[a-f0-9]{12}$/;
export const personPattern = /^person_[a-f0-9]{24}$/;
export const shaPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const noncePattern = /^[a-f0-9]{32}$/;
const versionPattern = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/;

export class DelegationError extends Error {
  constructor(readonly code: string, readonly status = 400) { super(code); }
}

export function requireValid(condition: unknown, code = 'invalid_delegation', status = 400): asserts condition {
  if (!condition) throw new DelegationError(code, status);
}

export type Signed<T> = { data: T; signature: string };
export type Request = {
  id: string; service: string; room: string; sender: string; receiver: string;
  repo: string; purpose: string; requestKey: string; createdAt: number; expiresAt: number;
};
export type Approval = {
  id: string; requestHash: string; authorityKey: string; releaseKey: string; ownerHash: string;
};
export type Grant = { request: Signed<Request>; approval: Signed<Approval> };
export type Candidate = { commit: string; version: string; clientSha256: string; panelSha256: string };
export type Job = Candidate & {
  id: string; approvalHash: string; nonce: string; createdAt: number; expiresAt: number;
};
export type Decision = {
  id: string; approvalHash: string; action: 'claim' | 'finish' | 'block' | 'ack';
  seq: number; jobHash: string; nonce: string; at: number; result: string;
};
export type GrantState = 'pending' | 'active' | 'revoking' | 'revoked' | 'expired' | 'declined';
export type GrantView = {
  id: string; sender: string; receiver: string; senderId: string; receiverId: string;
  repo: string; purpose: string; state: GrantState; expiresAt: number; stoppedAt: number | null;
  acknowledgedAt: number | null;
};
export type TaskState = 'queued' | 'claimed' | 'blocked' | 'signed';
export type Delivery = { grant: Grant; seq: number; job: Signed<Job>; state: TaskState;
  receipt?: Signed<Decision>; reason?: string };
export type Inbox = { revocations: Grant[]; tasks: Delivery[]; pending?: Signed<Request>[]; ready?: string[] };
export const blockReasons = ['not_approved', 'invalid_request', 'verification_failed', 'expired',
  'revoked', 'key_unavailable', 'uncertain', 'version_conflict'] as const;

export const sha256 = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
type Message = Request | Approval | Job | Decision;
export type Kind = 'request' | 'approval' | 'job' | 'decision';

// Flat scalars, exact field sets, stable ordering and separate purposes.
export function encoded(kind: Kind, message: Message) {
  return Buffer.from(JSON.stringify(['concord.delegation.v1', kind, Object.entries(message)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]));
}
export const fingerprint = (kind: Kind, message: Message) => sha256(encoded(kind, message));
export const ownerHash = (id: string, owner: string) => sha256(JSON.stringify(['controller-v1', id, owner]));

export function exact(data: unknown, fields: string): asserts data is Record<string, unknown> {
  requireValid(data && typeof data === 'object' && !Array.isArray(data) &&
    JSON.stringify(Object.keys(data).sort()) === JSON.stringify(fields.split(' ').sort()));
}
export function matches(v: unknown, p: RegExp): v is string {
  return typeof v === 'string' && p.test(v);
}
export function positive(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}
export function validOrigin(s: unknown): s is string {
  if (typeof s !== 'string' || s.length > 255) return false;
  try {
    const u = new URL(s);
    return u.origin === s && (u.protocol === 'https:' ||
      (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)));
  } catch { return false; }
}
function raw(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.length === Math.ceil(length * 4 / 3) &&
    Buffer.from(value, 'base64url').toString('base64url') === value;
}
export function publicKey(rawKey: string): KeyObject {
  requireValid(raw(rawKey, 32));
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: rawKey }, format: 'jwk' });
}
function validateSignature(kind: Kind, data: Message, signature: unknown, key: string) {
  requireValid(raw(signature, 64) && verify(null, encoded(kind, data), publicKey(key),
    Buffer.from(signature, 'base64url')), 'invalid_signature', 403);
}

export function validateRequest(packet: Signed<Request>) {
  exact(packet, 'data signature');
  const r = packet.data;
  exact(r, 'id room sender receiver service repo purpose requestKey createdAt expiresAt');
  requireValid(matches(r.id, grantPattern) && matches(r.room, /^room_[a-f0-9]{12}$/) &&
    matches(r.sender, memberPattern) && matches(r.receiver, memberPattern) && r.sender !== r.receiver &&
    r.repo === repository && r.purpose === purpose && validOrigin(r.service) &&
    positive(r.createdAt) && positive(r.expiresAt) && r.expiresAt > r.createdAt &&
    r.expiresAt - r.createdAt <= maxLifetime);
  validateSignature('request', r, packet.signature, r.requestKey);
  return r;
}

export function validateGrant(grant: Grant) {
  exact(grant, 'request approval');
  const r = validateRequest(grant.request);
  exact(grant.approval, 'data signature');
  const a = grant.approval.data;
  exact(a, 'id requestHash authorityKey releaseKey ownerHash');
  requireValid(a.id === r.id && a.requestHash === fingerprint('request', r) &&
    raw(a.releaseKey, 32) && matches(a.ownerHash, digestPattern) && a.authorityKey !== a.releaseKey &&
    r.requestKey !== a.authorityKey && r.requestKey !== a.releaseKey);
  validateSignature('approval', a, grant.approval.signature, a.authorityKey);
  return a;
}

export function validateCandidate(c: Candidate) {
  requireValid(matches(c.commit, shaPattern) && matches(c.version, versionPattern) &&
    matches(c.clientSha256, digestPattern) && matches(c.panelSha256, digestPattern));
}

export function validateJob(packet: Signed<Job>, grant: Grant) {
  const a = validateGrant(grant);
  exact(packet, 'data signature');
  const j = packet.data;
  exact(j, 'id approvalHash nonce commit version clientSha256 panelSha256 createdAt expiresAt');
  validateCandidate(j);
  requireValid(j.id === a.id && j.approvalHash === fingerprint('approval', a) && matches(j.nonce, noncePattern) &&
    positive(j.createdAt) && positive(j.expiresAt) && j.expiresAt > j.createdAt &&
    j.expiresAt - j.createdAt <= requestLifetime && j.expiresAt <= grant.request.data.expiresAt &&
    j.createdAt >= grant.request.data.createdAt);
  validateSignature('job', j, packet.signature, grant.request.data.requestKey);
  return j;
}

export function checkWindow(data: { createdAt: number; expiresAt: number }, now = Date.now()) {
  requireValid(data.createdAt <= now + clockSkew && now < data.expiresAt, 'outside_window', 409);
}

export function releasePayload(c: Candidate) {
  validateCandidate(c);
  return Buffer.from(JSON.stringify([purpose, c.version, c.commit, c.clientSha256, c.panelSha256]));
}

export function checkRelease(key: string, c: Candidate, signature: string) {
  requireValid(matches(signature, /^[a-zA-Z0-9+/]{86}==$/) &&
    Buffer.from(signature, 'base64').toString('base64') === signature &&
    verify(null, releasePayload(c), publicKey(key), Buffer.from(signature, 'base64')), 'invalid_release', 403);
}

export function validateDecision(packet: Signed<Decision>, grant: Grant, seq: number, job?: Signed<Job>) {
  const a = validateGrant(grant);
  exact(packet, 'data signature');
  const d = packet.data;
  exact(d, 'id approvalHash action seq jobHash nonce at result');
  requireValid(d.id === a.id && d.approvalHash === fingerprint('approval', a) &&
    d.seq === seq && matches(d.nonce, noncePattern) && positive(d.at) && typeof d.result === 'string');
  validateSignature('decision', d, packet.signature, a.authorityKey);
  if (!job) {
    requireValid(seq === 0 && d.action === 'ack' && d.jobHash === '' && d.result === '');
  } else {
    const j = validateJob(job, grant);
    requireValid(positive(seq) && d.jobHash === fingerprint('job', j));
    if (d.action === 'finish') checkRelease(a.releaseKey, j, d.result);
    else if (d.action === 'block') requireValid(blockReasons.some(r => r === d.result));
    else requireValid(d.action === 'claim' && d.result === '');
  }
  return d;
}
