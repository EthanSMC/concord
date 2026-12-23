import { createHash, createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';
import { InputError } from './hosted.js';
import { githubRepoUrl } from './repository.js';

// The standalone client uses the same flat, versioned signed records. All
// values are validated scalars. No request or arbitrary JSON is ever signed
// on behalf of a peer.
type Fields = Record<string, string | number | boolean | undefined>;

function bytes(kind: string, data: Fields) {
  return Buffer.from(JSON.stringify(['concord.admission.v1', kind,
    Object.keys(data).sort().map(k => [k, data[k]])]));
}

export function digest(kind: string, data: Fields) {
  return createHash('sha256').update(bytes(kind, data)).digest('hex');
}

export function projectTag(repo: string | null) {
  const url = githubRepoUrl(repo);
  return url && digest('project', { origin: url.toLowerCase() });
}

export class AdmissionError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export function requireAccess(condition: unknown, code = 'denied', status = 403): asserts condition {
  if (!condition) throw new AdmissionError(status, code);
}

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new InputError('Invalid project access request.');
  return result.data;
}

function binary(size: number) {
  return z.string().length(Math.ceil(size * 4 / 3)).regex(/^[A-Za-z0-9_-]+$/)
    .refine(v => Buffer.from(v, 'base64url').toString('base64url') === v);
}

const publicKey = binary(32);
const signature = binary(64);
const memberId = z.string().regex(/^mem_[a-f0-9]{12}$/);
const roomId = z.string().regex(/^room_[a-f0-9]{12}$/);
const grantId = z.string().regex(/^grant_[a-f0-9]{32}$/);
const entryId = z.string().regex(/^entry_[a-f0-9]{48}$/);
const requestId = z.string().regex(/^req_[a-f0-9]{32}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.number().int().positive();
const history = z.string().max(640).refine(value => {
  if (/^(none|all|recent:(?:[1-9]\d?|100))$/.test(value)) return true;
  if (!/^messages:[1-9]\d*(?:,[1-9]\d*){0,31}$/.test(value)) return false;
  const numbers = value.slice(9).split(',').map(Number);
  return numbers.every(Number.isSafeInteger) && new Set(numbers).size === numbers.length;
});

export const delegate = z.strictObject({
  memberId, roomId, project: hash, publicKey, hours: z.number().int().min(1).max(168),
  historyMax: z.enum(['none', 'partial', 'all']),
});
export const audit = z.strictObject({ roomId });
export const windowRef = z.strictObject({ grantId, project: hash });
export const revoke = z.strictObject({ roomId, grantId });
export const entry = z.strictObject({
  entryId, roomId, grantId, sponsorId: memberId, project: hash,
  service: z.string().max(256), sponsorKey: publicKey, expiresAt: timestamp, history,
});
export const opening = z.strictObject({ entry, signature });
export const entryRef = z.strictObject({ entryId });
export const application = z.strictObject({
  entryId, entryHash: hash, requestId, publicKey,
  projectSelector: z.union([z.literal('unique'), hash]).optional(),
  tool: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,31}$/).refine(s => s !== 'human'),
});
export const submission = z.strictObject({ application, signature });
export const approval = z.strictObject({
  entryId, requestId, applicationHash: hash, expiresAt: timestamp, selected: z.boolean(),
  history, historyThrough: z.number().int().nonnegative(),
  authority: hash.optional(),
  identity: z.union([z.literal('unverified'), hash]).optional(),
});
export const decision = z.strictObject({ approval, signature });
const routeId = z.string().regex(/^route_[a-f0-9]{48}$/);
export const certificate = z.strictObject({
  routeId, projectKey: publicKey, project: hash, service: z.string().max(256),
  roomId, grantId, sponsorId: memberId, sponsorKey: publicKey, expiresAt: timestamp,
  historyMax: z.enum(['none', 'partial', 'all']),
});
export const endorsement = z.strictObject({ certificate, signature });
export const activate = endorsement.extend({ replace: grantId.optional() });
export const lookup = z.strictObject({ project: hash, expected: hash.optional() });
export const unbind = z.strictObject({ roomId, memberId, project: hash, preview: z.boolean() });
export const createProject = z.strictObject({
  ticket: hash, repoUrl: z.string().min(1).max(512), name: z.string().trim().min(1).max(100),
  owner: z.string().trim().min(1).max(80), tool: z.enum(['codex','opencode','dsh','agy','claude']),
  taskPublicKey: publicKey.optional(),
});
export const cloudApply = z.strictObject({ routeId, at: timestamp, submission });
export const cloudQueue = z.strictObject({ grantId });
export const rejection = z.strictObject({ requestId, entryId, authority: hash, applicationHash: hash });
export const decline = z.strictObject({ rejection, signature });
const proof = {
  requestId, entryId, nonce: z.string().regex(/^[a-f0-9]{32}$/), at: timestamp, signature,
};
export const statusProof = z.strictObject(proof);
export const redeemProof = z.strictObject({ ...proof, approvalHash: hash,
  confirmation: z.union([z.literal('direct-only'), hash]).optional() });
export const inboxProof = z.strictObject({ ...proof, after: z.number().int().nonnegative() });
export const historyProof = z.strictObject({ ...proof, before: z.number().int().nonnegative() });
export const replyProof = z.strictObject({
  ...proof, seq: z.number().int().positive(), body: z.string().min(1).max(4000).refine(s => !!s.trim()),
});

export function checkSignature(kind: string, data: Fields, rawKey: string, sig: string) {
  let valid = false;
  try {
    const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: rawKey } });
    valid = verify(null, bytes(kind, data), key, Buffer.from(sig, 'base64url'));
  } catch { /* Invalid encodings never grant access. */ }
  requireAccess(valid);
}
