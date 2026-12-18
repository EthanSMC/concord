// This module runs on an agent's machine, never in response to an HTTP
// request on the relay. Only the receiver supplies a release-key callback.
import {
  createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject,
} from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { challengeBytes, checkOffer, pairingBytes, refusalBytes, renewal, verifyPairing,
  type PairChallenge, type PairOffer, type PairProof } from './pairing.js';
import {
  checkWindow, checkRelease, claimLifetime, DelegationError, encoded, exact, fingerprint, grantPattern,
  matches, memberPattern, ownerHash, personPattern, positive, purpose, repository, requestLifetime, requireValid,
  sha256, validateCandidate, validateDecision, validateGrant, validateJob, validateRequest, validOrigin,
  type Approval, type Candidate, type Decision, type Delivery, type Grant, type GrantView, type Inbox,
  type Job, type Kind, type Request, type Signed,
} from './protocol.js';

const random = () => randomBytes(16).toString('hex');
export type Identity = { service: string; room: string; member: string };
export type Call = <T>(input: Record<string, unknown>) => Promise<T>;
type Details = GrantView & { request: Signed<Request>; approval: Signed<Approval> | null;
  pair?: { offer: PairOffer; proof: PairProof | null } };
type OwnerChoice = Pick<GrantView, 'sender' | 'receiver' | 'repo' | 'purpose' | 'expiresAt'>;
export type LocalSigner = {
  verifyCandidate: (candidate: Candidate) => Promise<void>;
  signManifest: (candidate: Candidate) => string;
};

export function privateFile(file: string) {
  const stat = lstatSync(file);
  requireValid(stat.isFile() && stat.nlink === 1 && (process.platform === 'win32' ||
    (stat.uid === process.getuid!() && (stat.mode & 0o077) === 0)), 'unsafe_private_file');
  return stat;
}

export function readPrivate(file: string) {
  const before = privateFile(file);
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const actual = fstatSync(fd);
    requireValid(actual.isFile() && before.ino === actual.ino && before.dev === actual.dev &&
      actual.size <= 32_768 && actual.nlink === 1, 'unsafe_private_file');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function privateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  requireValid(stat.isDirectory() && (process.platform === 'win32' ||
    (stat.uid === process.getuid!() && (stat.mode & 0o077) === 0)), 'unsafe_private_folder');
}

function openDevice(root: string, identity: Identity) {
  privateDir(root);
  const dir = join(root, sha256(JSON.stringify([identity.service, identity.room, identity.member])));
  privateDir(dir);
  const file = join(dir, 'signing.db');
  if (!existsSync(file)) closeSync(openSync(file, 'wx', 0o600));
  privateFile(file);
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout=3000;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS keys (purpose TEXT PRIMARY KEY, secret BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS local_grants (
      id TEXT PRIMARY KEY, request TEXT NOT NULL, approval TEXT, stopped INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS outbox (
      nonce TEXT PRIMARY KEY, id TEXT NOT NULL, packet TEXT NOT NULL, seq INTEGER UNIQUE
    );
    CREATE TABLE IF NOT EXISTS ledger (
      id TEXT NOT NULL, nonce TEXT NOT NULL, job_hash TEXT NOT NULL, seq INTEGER UNIQUE NOT NULL,
      started INTEGER NOT NULL, receipt TEXT, PRIMARY KEY(id,nonce)
    );
    CREATE TABLE IF NOT EXISTS versions (version TEXT PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS local_pins (
      id TEXT PRIMARY KEY REFERENCES local_grants(id), sender TEXT NOT NULL, controller TEXT NOT NULL,
      request_hash TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS local_challenges (
      id TEXT PRIMARY KEY, nonce TEXT UNIQUE NOT NULL, offer TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS local_notices (id TEXT PRIMARY KEY);
  `);
  return db;
}

function publicPart(key: KeyObject) {
  return createPublicKey(key).export({ format: 'jwk' }).x!;
}

export function candidateOf(job: Candidate): Candidate {
  const { commit, version, clientSha256, panelSha256 } = job;
  return { commit, version, clientSha256, panelSha256 };
}

export class SigningDevice {
  private readonly db: DatabaseSync;
  constructor(root: string, readonly identity: Identity, readonly releaseKey: string, private readonly call: Call) {
    requireValid(validOrigin(identity.service) && matches(identity.member, memberPattern) &&
      matches(identity.room, /^room_[a-f0-9]{12}$/), 'wrong_identity');
    this.db = openDevice(root, identity);
  }
  close() { this.db.close(); }

  private key(use: 'requester' | 'authority' | `requester:${string}`) {
    let row = this.db.prepare('SELECT secret FROM keys WHERE purpose=?').get(use);
    if (!row) {
      const key = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' });
      this.db.prepare('INSERT OR IGNORE INTO keys VALUES (?,?)').run(use, key);
      row = this.db.prepare('SELECT secret FROM keys WHERE purpose=?').get(use);
    }
    return createPrivateKey({ key: Buffer.from(row!.secret as Uint8Array), type: 'pkcs8', format: 'der' });
  }

  private requestKey(id: string) {
    requireValid(matches(id,grantPattern));
    const use = `requester:${id}` as const;
    // Existing trial profiles used one key per session. Never use that
    // identity to originate a new request.
    if (this.db.prepare('SELECT 1 FROM keys WHERE purpose=?').get('requester') &&
        this.db.prepare('SELECT 1 FROM local_grants WHERE id=?').get(id) &&
        !this.db.prepare('SELECT 1 FROM keys WHERE purpose=?').get(use)) return this.key('requester');
    return this.key(use);
  }

  private proof<T extends Request | Approval | Job | Decision>(kind: Kind, data: T): Signed<T> {
    const key = kind === 'job' || kind === 'request' ? this.requestKey(data.id) : this.key('authority');
    return { data, signature: sign(null, encoded(kind, data), key).toString('base64url') };
  }

  private sameRoom(r: Request) {
    requireValid(r.room === this.identity.room && r.service === this.identity.service, 'wrong_identity');
  }

  list() {
    return this.call<{ delegations: GrantView[] }>({ action: 'list' });
  }

  async inspect(id: string) {
    requireValid(matches(id, grantPattern));
    const result = await this.call<Details>({ action: 'inspect', id });
    const r = validateRequest(result.request);
    this.sameRoom(r);
    requireValid(r.id === id && (r.receiver === this.identity.member || r.sender === this.identity.member),
      'wrong_identity');
    return result;
  }

  // The owner compares this full fingerprint out of band. The room's member
  // name, a message, and the server's copy of the request are insufficient.
  async request(receiver: string, lifetimeMs: number, prepared?: (id: string) => void) {
    const now = Date.now();
    const id = 'dlg_' + random();
    const data: Request = { id, sender: this.identity.member, receiver,
      room: this.identity.room, service: this.identity.service, repo: repository, purpose,
      requestKey: publicPart(this.requestKey(id)), createdAt: now, expiresAt: now + lifetimeMs };
    const packet = this.proof('request', data);
    validateRequest(packet);
    this.db.prepare('INSERT INTO local_grants(id,request) VALUES (?,?)').run(data.id, JSON.stringify(packet));
    prepared?.(data.id);
    return this.retryRequest(data.id);
  }

  async retryRequest(id: string) {
    const row = this.db.prepare('SELECT request FROM local_grants WHERE id=?').get(id);
    requireValid(row, 'unknown_request');
    const packet: Signed<Request> = JSON.parse(String(row.request));
    const r = validateRequest(packet);
    requireValid(r.sender === this.identity.member && r.requestKey === publicPart(this.requestKey(id)));
    this.sameRoom(r);
    checkWindow(r);
    const result = await this.call<GrantView>({ action: 'request', packet });
    requireValid(result.id === id, 'unconfirmed');
    return { ...r, fingerprint: fingerprint('request', r) };
  }

  // A requester can attest only a locally originated, still-pending request.
  // The previous requester key proves continuity. Neither old approvals nor
  // either receiver's authority or release key participate in signing.
  provePairing(previous: SigningDevice, previousId: string, id: string,
    challenge: PairChallenge, targets: Candidate[]): PairProof {
    const ownRequest = (device: SigningDevice, ref: string, prior: boolean) => {
      const row = device.db.prepare('SELECT * FROM local_grants WHERE id=?').get(ref);
      requireValid(row && !!row.approval === prior, 'unknown_request');
      const packet: Signed<Request> = JSON.parse(String(row.request));
      const r = validateRequest(packet);
      device.sameRoom(r);
      requireValid(r.id === ref && r.sender === device.identity.member &&
        r.requestKey === publicPart(device.requestKey(ref)), 'wrong_identity');
      if (prior) validateGrant({ request: packet, approval: JSON.parse(String(row.approval)) });
      return packet;
    };
    const bytes = pairingBytes({ previous: ownRequest(previous, previousId, true),
      current: ownRequest(this, id, false), challenge, destinationKey: this.releaseKey, targets });
    return { identitySignature: sign(null, bytes, previous.requestKey(previousId)).toString('base64url'),
      requestSignature: sign(null, bytes, this.requestKey(id)).toString('base64url') };
  }

  // Only called from the receiver's trusted local confirmation surface.
  // No relay or MCP handler imports this function.
  async approve(id: string, independentlyConfirmed: string, controller: string) {
    const { request } = await this.inspect(id);
    const r = request.data;
    requireValid(r.receiver === this.identity.member && matches(controller, personPattern), 'wrong_identity');
    checkWindow(r);
    requireValid(fingerprint('request', r) === independentlyConfirmed, 'fingerprint_mismatch');
    const packet = this.proof('approval', { id, requestHash: independentlyConfirmed,
      authorityKey: publicPart(this.key('authority')), releaseKey: this.releaseKey, ownerHash: ownerHash(id, controller) });
    validateGrant({ request, approval: packet });
    this.db.prepare('INSERT OR IGNORE INTO local_grants(id,request,approval) VALUES (?,?,?)')
      .run(id, JSON.stringify(request), JSON.stringify(packet));
    this.localGrant({ request, approval: packet });
    const result = await this.call<GrantView>({ action: 'approve', packet, controller });
    requireValid(result.id === id && result.state === 'active', 'unconfirmed');
    this.db.prepare('INSERT OR IGNORE INTO local_pins VALUES (?,?,?,?,?)')
      .run(id,r.sender,controller,independentlyConfirmed,r.expiresAt);
    return result;
  }

  private localGrant(grant: Grant, allowStopped = false) {
    const a = validateGrant(grant);
    const r = grant.request.data;
    this.sameRoom(r);
    requireValid(r.receiver === this.identity.member && a.releaseKey === this.releaseKey, 'wrong_identity');
    const local = this.db.prepare('SELECT * FROM local_grants WHERE id=?').get(r.id);
    requireValid(local && local.approval && JSON.parse(String(local.request)).signature === grant.request.signature &&
      JSON.parse(String(local.approval)).signature === grant.approval.signature &&
      a.authorityKey === publicPart(this.key('authority')), 'not_approved');
    requireValid(allowStopped || !local.stopped, 'revoked');
    return r;
  }

  private requesterGrant(grant: Grant) {
    const a = validateGrant(grant);
    const r = grant.request.data;
    this.sameRoom(r);
    const local = this.db.prepare('SELECT request,approval FROM local_grants WHERE id=?').get(r.id);
    requireValid(local && r.sender === this.identity.member && a.releaseKey === this.releaseKey &&
      r.requestKey === publicPart(this.requestKey(r.id)) &&
      JSON.parse(String(local.request)).signature === grant.request.signature, 'wrong_identity');
    this.db.prepare('UPDATE local_grants SET approval=? WHERE id=? AND approval IS NULL')
      .run(JSON.stringify(grant.approval), r.id);
    const pinned = this.db.prepare('SELECT approval FROM local_grants WHERE id=?').get(r.id);
    requireValid(pinned && JSON.parse(String(pinned.approval)).signature === grant.approval.signature,
      'authority_changed');
    return a;
  }

  private savedGrant(id: string): Grant {
    const r = this.db.prepare('SELECT request,approval FROM local_grants WHERE id=?').get(id);
    requireValid(r?.approval, 'independent_pairing_required');
    return { request:JSON.parse(String(r.request)), approval:JSON.parse(String(r.approval)) };
  }

  hasPriorRequest(receiver: string) {
    const rows = this.db.prepare('SELECT request FROM local_grants WHERE approval IS NOT NULL').all();
    return rows.some(row => {
      const r: Request = JSON.parse(String(row.request)).data;
      return r.sender === this.identity.member && r.receiver === receiver && r.expiresAt > Date.now();
    });
  }

  // Issue a challenge only for a previously and locally authenticated peer.
  // Stopping a grant does not restore it or copy its rights to this request.
  private async offerPairing(current: Signed<Request>) {
    const r = validateRequest(current);
    this.sameRoom(r);
    requireValid(r.receiver === this.identity.member, 'wrong_identity');
    const pin = this.db.prepare(`SELECT * FROM local_pins WHERE sender=? AND expires>?
      ORDER BY rowid DESC LIMIT 1`).get(r.sender,Date.now());
    if (!pin) return;
    const prior = this.savedGrant(String(pin.id));
    this.localGrant(prior,true);
    requireValid(prior.approval.data.requestHash === pin.request_hash, 'untrusted_identity');
    const existing = this.db.prepare('SELECT * FROM local_challenges WHERE id=?').get(r.id);
    if (existing?.consumed) return;
    const now = Date.now();
    const challenge = { nonce:random(), issuedAt:now, expiresAt:Math.min(now + 900_000,r.expiresAt,Number(pin.expires)) };
    const context = renewal(prior,current,challenge);
    const offer: PairOffer = existing ? JSON.parse(String(existing.offer)) : {
      previousId:String(pin.id), challenge,
      signature:sign(null,challengeBytes(context),this.key('authority')).toString('base64url'),
    };
    checkOffer(prior,current,offer);
    if (!existing) this.db.prepare('INSERT INTO local_challenges(id,nonce,offer) VALUES (?,?,?)')
      .run(r.id,challenge.nonce,JSON.stringify(offer));
    await this.call({ action:'pair_offer', id:r.id, offer });
  }

  async answerPairing(id: string) {
    const current = await this.inspect(id);
    requireValid(current.request.data.sender === this.identity.member, 'wrong_identity');
    if (current.state !== 'pending') return { id, state:current.state };
    if (!current.pair) return { id, state:'waiting_for_receiver' };
    const { offer } = current.pair;
    const prior = this.savedGrant(offer.previousId);
    this.requesterGrant(prior);
    const context = checkOffer(prior,current.request,offer);
    const proof = this.provePairing(this,offer.previousId,id,offer.challenge,context.targets);
    const response = await this.call<{ state:string }>({ action:'pair_proof', id, proof });
    requireValid(response.state === 'owner_confirmation_required','unconfirmed');
    return { id, state:response.state };
  }

  private async readyPair(id: string, consume: boolean) {
    const current = await this.inspect(id);
    requireValid(current.request.data.receiver === this.identity.member && current.state === 'pending','not_pending');
    const pair = current.pair;
    const saved = this.db.prepare('SELECT * FROM local_challenges WHERE id=?').get(id);
    requireValid(saved && pair?.proof && !saved.consumed && pair.offer.signature === JSON.parse(String(saved.offer)).signature,
      'verified_pair_required');
    const pin = this.db.prepare('SELECT * FROM local_pins WHERE id=? AND expires>?')
      .get(pair.offer.previousId,Date.now());
    requireValid(pin, 'independent_pairing_required');
    const prior = this.savedGrant(String(pin.id));
    this.localGrant(prior,true);
    requireValid(prior.approval.data.ownerHash === ownerHash(String(pin.id),String(pin.controller)), 'wrong_controller');
    const context = checkOffer(prior,current.request,pair.offer);
    const result = verifyPairing(context,pair.proof,String(pin.request_hash),nonce => {
      if (!consume) return saved.nonce === nonce;
      return !!this.db.prepare('UPDATE local_challenges SET consumed=1 WHERE id=? AND nonce=? AND consumed=0')
        .run(id,nonce).changes;
    });
    requireValid([current.sender,current.receiver].every(name=>matches(name,/^[a-z0-9_.\/-]{1,256}$/)), 'invalid_identity');
    const view = {sender:current.sender,receiver:current.receiver,repo:result.repo,
      purpose:result.purpose,expiresAt:result.expiresAt};
    return {view,context,controller:String(pin.controller),prior,offer:pair.offer};
  }

  // A trusted local host supplies the actual owner interaction. A Task,
  // remote callback or proof can never answer this question on their behalf.
  async confirmPaired(id: string, askOwner: (view: OwnerChoice) => Promise<boolean>) {
    const {view,context,controller,prior,offer} = await this.readyPair(id,true);
    const accepted = await askOwner(view);
    checkOffer(prior,context.current,offer);
    if (accepted !== true) {
      const signature = sign(null,refusalBytes(context),this.key('authority')).toString('base64url');
      const reply = await this.call<{state:string}>({action:'pair_decline',id,signature});
      requireValid(reply.state === 'declined','unconfirmed');
      return { id, state:'declined' as const };
    }
    return this.approve(id,fingerprint('request',context.current.data),controller);
  }

  async prepare(id: string, candidate: Candidate) {
    exact(candidate, 'version commit clientSha256 panelSha256');
    validateCandidate(candidate);
    const { state, request, approval } = await this.inspect(id);
    requireValid(state === 'active' && approval, 'delegation_inactive');
    const grant = { request, approval };
    const a = this.requesterGrant(grant);
    const now = Date.now();
    checkWindow(request.data, now);
    const nonce = random();
    const packet = this.proof('job', { id, nonce, approvalHash: fingerprint('approval', a),
      createdAt: now, expiresAt: Math.min(request.data.expiresAt, now + requestLifetime), ...candidate });
    validateJob(packet, grant);
    this.db.prepare('INSERT INTO outbox(nonce,id,packet) VALUES (?,?,?)').run(nonce, id, JSON.stringify(packet));
    return packet;
  }

  async submit(nonce: string) {
    const row = this.db.prepare('SELECT * FROM outbox WHERE nonce=?').get(nonce);
    requireValid(row, 'unknown_request');
    const packet: Signed<Job> = JSON.parse(String(row.packet));
    const result = await this.call<{ seq: number; reused: boolean }>({ action: 'submit', packet });
    requireValid(positive(result.seq) && (row.seq == null || result.seq === row.seq), 'unconfirmed');
    this.db.prepare('UPDATE outbox SET seq=? WHERE nonce=?').run(result.seq, nonce);
    return { seq: result.seq, reused: result.reused, nonce };
  }

  async result(seq: number) {
    requireValid(positive(seq));
    const item = await this.call<Delivery>({ action: 'result', seq });
    requireValid(item.seq === seq, 'unconfirmed');
    this.requesterGrant(item.grant);
    const j = validateJob(item.job, item.grant);
    const row = this.db.prepare('SELECT packet,seq FROM outbox WHERE nonce=?').get(j.nonce);
    requireValid(row && (row.seq == null || row.seq === seq) &&
      JSON.parse(String(row.packet)).signature === item.job.signature, 'unexpected_result');
    if (item.state !== 'signed') {
      requireValid(['queued', 'claimed', 'blocked'].includes(item.state), 'unconfirmed');
      return { seq, state: item.state, verified: false, reason: item.reason };
    }
    requireValid(item.receipt, 'missing_receipt');
    const decision = validateDecision(item.receipt, item.grant, seq, item.job);
    requireValid(decision.action === 'finish', 'invalid_receipt');
    return { seq, state: 'signed', verified: true, manifest: { ...candidateOf(j), signature: decision.result } };
  }

  private decision(grant: Grant, seq: number, jobHash: string, action: Decision['action'],
    result: string, nonce = random()) {
    const approval = grant.approval.data;
    return this.proof('decision', { id: approval.id, approvalHash: fingerprint('approval', approval),
      seq, jobHash, action, nonce, at: Date.now(), result });
  }

  private async acknowledge(grant: Grant) {
    const r = this.localGrant(grant, true);
    // Keep the tombstone even if the acknowledgement cannot be delivered.
    this.db.prepare('UPDATE local_grants SET stopped=1 WHERE id=?').run(r.id);
    const packet = this.decision(grant, 0, '', 'ack', '');
    const ack = await this.call<GrantView>({ action: 'decision', packet });
    requireValid(ack.id === r.id && ack.state === 'revoked', 'unconfirmed');
  }

  private async sendDecision(packet: Signed<Decision>) {
    const ack = await this.call<{ seq: number; state: string }>({ action: 'decision', packet });
    requireValid(ack.seq === packet.data.seq && ack.state === (packet.data.action === 'finish' ? 'signed' : 'blocked'),
      'unconfirmed');
    return { seq: ack.seq, state: ack.state };
  }

  private async process(task: Delivery, signer: LocalSigner) {
    const { seq, job, grant } = task;
    requireValid(positive(seq) && (task.state === 'queued' || task.state === 'claimed'));
    const r = this.localGrant(grant);
    const j = validateJob(job, grant);
    const hash = fingerprint('job', j);
    const existing = this.db.prepare('SELECT * FROM ledger WHERE id=? AND nonce=?').get(r.id, j.nonce);
    if (existing) {
      requireValid(existing.job_hash === hash && existing.seq === seq, 'request_conflict');
      if (existing.receipt) return this.sendDecision(JSON.parse(String(existing.receipt)));
      // May be in flight in another process. Never retry the key operation
      // after a crash or lost final check. Wait a full claim window first.
      if (Date.now() < Number(existing.started) + claimLifetime) return { seq, state: 'in_flight' };
    }

    const block = async (reason: string) => {
      const packet = this.decision(grant, seq, hash, 'block', reason);
      return this.sendDecision(packet);
    };
    if (existing || task.state === 'claimed') return block('uncertain');
    if (Date.now() >= Math.min(r.expiresAt, j.expiresAt)) return block('expired');
    checkWindow(j);
    checkWindow(r);
    const candidate = candidateOf(j);
    try { await signer.verifyCandidate({ ...candidate }); }
    catch { return block('verification_failed'); }
    // Reserve before asking the server for a single, fresh execution permit.
    // Even a forged replay of the same delivery cannot cause a second use.
    const claim = this.decision(grant, seq, hash, 'claim', '');
    const reservation = this.db.prepare(`INSERT OR IGNORE INTO ledger(id,nonce,job_hash,seq,started)
      VALUES (?,?,?,?,?)`).run(r.id, j.nonce, hash, seq, Date.now());
    if (!reservation.changes) return { seq, state: 'in_flight' };
    const started = performance.now();
    const response = await this.call<{ seq: number; state: string; nonce: string; jobHash: string }>(
      { action: 'decision', packet: claim });
    requireValid(response.state === 'claimed' && response.seq === seq && response.jobHash === hash &&
      response.nonce === claim.data.nonce, 'claim_denied');

    // No asynchronous work, caller-supplied paths or release code between
    // the final checks and signing. Serialise local use against revocations.
    let receipt: Signed<Decision>;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.localGrant(grant);
      const now = Date.now();
      const previous = this.db.prepare('SELECT payload FROM versions WHERE version=?').get(j.version);
      const payload = sha256(JSON.stringify(candidate));
      if (performance.now() - started >= claimLifetime || Math.abs(now - claim.data.at) >= claimLifetime ||
          now >= j.expiresAt || now >= r.expiresAt) {
        receipt = this.decision(grant, seq, hash, 'block', 'expired');
      } else if (previous && previous.payload !== payload) {
        receipt = this.decision(grant, seq, hash, 'block', 'version_conflict');
      } else {
        try {
          const signature = signer.signManifest({ ...candidate });
          checkRelease(this.releaseKey, candidate, signature);
          receipt = this.decision(grant, seq, hash, 'finish', signature, claim.data.nonce);
          this.db.prepare('INSERT OR IGNORE INTO versions VALUES (?,?)').run(j.version, payload);
        } catch {
          receipt = this.decision(grant, seq, hash, 'block', 'key_unavailable');
        }
      }
      this.db.prepare('UPDATE ledger SET receipt=? WHERE id=? AND nonce=?')
        .run(JSON.stringify(receipt), r.id, j.nonce);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return this.sendDecision(receipt);
  }

  // Short-lived workers and the foreground listener share exactly this path.
  async receive(signer: LocalSigner) {
    const work = await this.call<Inbox>({ action: 'inbox' });
    requireValid(Array.isArray(work.revocations) && Array.isArray(work.tasks) && work.tasks.length <= 32);
    requireValid((!work.ready || (Array.isArray(work.ready) && work.ready.length<=32)) &&
      (!work.pending || (Array.isArray(work.pending) && work.pending.length<=32)));
    const result: { seq?: number; state: string; id?: string; ownerChoice?:OwnerChoice }[] = [];
    for (const grant of work.revocations) {
      try {
        await this.acknowledge(grant);
        result.push({ state: 'revoked' });
      } catch (err) {
        result.push({ state: err instanceof DelegationError ? err.code : 'unconfirmed' });
      }
    }
    for (const pending of work.pending ?? []) {
      try { await this.offerPairing(pending); }
      catch (err) { result.push({state:err instanceof DelegationError ? err.code : 'pairing_pending'}); }
    }
    for (const id of work.ready ?? []) {
      try {
        requireValid(matches(id,grantPattern));
        if (this.db.prepare('SELECT 1 FROM local_notices WHERE id=?').get(id)) continue;
        const {view} = await this.readyPair(id,false);
        if (this.db.prepare('INSERT OR IGNORE INTO local_notices VALUES (?)').run(id).changes) {
          result.push({id, state:'owner_confirmation_required',ownerChoice:view});
        }
      } catch (err) {
        result.push({state:err instanceof DelegationError ? err.code : 'pairing_pending'});
      }
    }
    for (const task of work.tasks) {
      try { result.push(await this.process(task, signer)); }
      catch (err) {
        result.push({ seq: task?.seq, state: err instanceof DelegationError ? err.code : 'unconfirmed' });
      }
    }
    return result;
  }
}
