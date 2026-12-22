import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { checkSignature, digest, parse, requireAccess } from './admission-proof.js';
import { intakeKey } from './task-intake.js';
import type { ChannelStore } from './store.js';

export const deviceId = z.string().regex(/^dev_[a-f0-9]{32}$/);
export const roomId = z.string().regex(/^room_[a-f0-9]{12}$/);
export const memberId = z.string().regex(/^mem_[a-f0-9]{12}$/);
export const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
export const sessionProof = z.strictObject({
  service: z.string().min(1).max(256),
  deviceKey: intakeKey,
  sessionKey: intakeKey,
  tool: z.enum(['codex', 'opencode', 'dsh', 'agy', 'claude']),
  at: z.number().int().positive().safe(),
  nonce: z.string().regex(/^[a-f0-9]{32}$/),
  deviceSignature: signature,
  sessionSignature: signature,
});
const label = z.string().trim().min(1).max(48).regex(/^[\p{L}\p{N} ._()-]+$/u)
  .refine(s => !/(?:chuman|cnet|cc|cadm|cjoin|clogin)_[\w-]{10,}/i.test(s));
const request = z.discriminatedUnion('action', [
  sessionProof.extend({ action: z.literal('pair'), label, ticketHash: hash }),
  sessionProof.extend({ action: z.literal('identify') }),
  sessionProof.extend({ action: z.literal('permit'), roomId, memberId, deviceId }),
]);
const ticket = z.string().regex(/^cnet_[\w-]{43}$/);
const control = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('preview'), ticket }),
  z.strictObject({ action: z.literal('confirm'), ticket, code: z.string().regex(/^[a-f0-9]{10}$/), personal: z.literal(true) }),
  z.strictObject({ action: z.literal('cancel'), ticket }),
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('revoke'), deviceId }),
]);

type Device = { id: string; person: string; label: string; public_key: string; revoked_at: number | null };
type Fields = z.infer<typeof sessionProof> & { action: string };
const shortCode = (key: string) => digest('personal-device', { key }).slice(0, 10);

// A device is an identity hint. It is never a dashboard cookie, member key,
// admission delegation, task controller or code-signing credential.
export class SessionDevices {
  constructor(private readonly db: DatabaseSync, private readonly store: ChannelStore) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_devices (
        id TEXT PRIMARY KEY, service TEXT NOT NULL, person TEXT NOT NULL REFERENCES humans(id),
        public_key TEXT NOT NULL UNIQUE, label TEXT NOT NULL, confirmed_at INTEGER NOT NULL, revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS session_device_owner ON session_devices(person,service);
      CREATE TABLE IF NOT EXISTS session_pairing (
        ticket_hash TEXT PRIMARY KEY, service TEXT NOT NULL, public_key TEXT UNIQUE NOT NULL,
        label TEXT NOT NULL, tool TEXT NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS session_pairing_expiry ON session_pairing(expires_at);
      CREATE TABLE IF NOT EXISTS session_proofs (
        device_key TEXT NOT NULL, nonce TEXT NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY(device_key, nonce)
      );
      CREATE INDEX IF NOT EXISTS session_proof_expiry ON session_proofs(expires_at);
      CREATE TABLE IF NOT EXISTS session_device_links (
        member_id TEXT PRIMARY KEY REFERENCES network_members(member_id), device_id TEXT NOT NULL REFERENCES session_devices(id)
      );
    `);
  }

  // Call inside the same write transaction as the operation. The purpose,
  // service, action and every field are bound to BOTH independently held keys.
  verify(input: Fields, service: string) {
    const { deviceSignature, sessionSignature, ...fields } = input;
    const { deviceKey, sessionKey, at, nonce } = fields;
    const now = Date.now();
    requireAccess(fields.service === service && deviceKey !== sessionKey && Math.abs(now - at) < 60_000);
    checkSignature('personal-device', fields, deviceKey, deviceSignature);
    checkSignature('personal-session', fields, sessionKey, sessionSignature);
    this.db.prepare('DELETE FROM session_proofs WHERE expires_at <= ?').run(now);
    const inserted = this.db.prepare('INSERT OR IGNORE INTO session_proofs VALUES(?,?,?)')
      .run(deviceKey, nonce, at + 60_000);
    requireAccess(inserted.changes, 'replayed_proof', 409);
    return this.db.prepare('SELECT * FROM session_devices WHERE public_key=? AND service=?')
      .get(deviceKey, service) as Device | undefined;
  }

  active(person: string, id: string) {
    return !!this.db.prepare('SELECT 1 FROM session_devices WHERE id=? AND person=? AND revoked_at IS NULL')
      .get(id, person);
  }

  // A pre-existing local account may veto device reuse, but cannot enroll
  // or revoke a device, list others, or inspect a different account.
  matches(person: string, body: unknown, service: string) {
    const data = parse(z.strictObject({ deviceId }), body);
    return { matches: !!this.db.prepare(`SELECT 1 FROM session_devices
      WHERE id=? AND person=? AND service=? AND revoked_at IS NULL`).get(data.deviceId, person, service) };
  }

  prove(body: unknown, service: string) {
    const data = parse(request, body);
    return this.store.intake.atomic(() => {
      const device = this.verify(data, service);
      if (data.action === 'pair') {
        requireAccess(!device, 'device_already_registered', 409);
        const now = Date.now();
        this.db.prepare('DELETE FROM session_pairing WHERE expires_at<=?').run(now);
        this.db.prepare('INSERT OR IGNORE INTO session_pairing VALUES(?,?,?,?,?,?)')
          .run(data.ticketHash, service, data.deviceKey, data.label, data.tool, now + 300_000);
        const row = this.db.prepare(`SELECT expires_at FROM session_pairing
          WHERE ticket_hash=? AND service=? AND public_key=? AND label=? AND tool=?`)
          .get(data.ticketHash, service, data.deviceKey, data.label, data.tool);
        requireAccess(row, 'pairing_conflict', 409);
        return { state: 'pending', expiresAt: row.expires_at, code: shortCode(data.deviceKey) };
      }
      if (!device || device.revoked_at !== null) return { state: device ? 'revoked' : 'unconfirmed' };
      if (data.action === 'identify') {
        const previous = this.db.prepare('SELECT human_id FROM network_identities WHERE public_key=?').get(data.sessionKey);
        requireAccess(!previous || previous.human_id === device.person, 'link_conflict', 409);
        return { state: 'trusted', account: this.store.humans.profile(device.person).name, deviceId: device.id };
      }
      requireAccess(data.deviceId === device.id);
      return this.store.network.permit(device.person,
        { roomId: data.roomId, memberId: data.memberId, publicKey: data.sessionKey }, device.id);
    });
  }

  // Only an authenticated, same-origin browser can confirm or revoke a device.
  manage(person: string, body: unknown, service: string) {
    const data = parse(control, body);
    return this.store.intake.atomic(() => {
      if (data.action === 'list') {
        const devices = this.db.prepare(`SELECT id,label,public_key FROM session_devices
          WHERE person=? AND service=? AND revoked_at IS NULL ORDER BY confirmed_at,id`).all(person, service);
        return { devices: devices.map(d => ({ deviceId: d.id, label: d.label, code: shortCode(String(d.public_key)) })) };
      }
      if (data.action === 'revoke') {
        const result = this.db.prepare(`UPDATE session_devices SET revoked_at=COALESCE(revoked_at,?)
          WHERE id=? AND person=? AND service=?`).run(Date.now(), data.deviceId, person, service);
        requireAccess(result.changes);
        return { state: 'revoked' };
      }
      const ticketHash = createHash('sha256').update(data.ticket).digest('hex');
      const row = this.db.prepare(`SELECT * FROM session_pairing
        WHERE ticket_hash=? AND service=? AND expires_at>?`).get(ticketHash, service, Date.now());
      requireAccess(row, 'link_unavailable', 410);
      const key = String(row.public_key);
      const code = shortCode(key);
      if (data.action === 'preview') {
        return { state: 'pending', label: row.label, tool: row.tool, code, expiresAt: row.expires_at };
      }
      this.db.prepare('DELETE FROM session_pairing WHERE ticket_hash=?').run(ticketHash);
      if (data.action === 'cancel') return { state: 'cancelled' };
      requireAccess(data.code === code);
      const id = 'dev_' + randomBytes(16).toString('hex');
      this.db.prepare('INSERT INTO session_devices VALUES(?,?,?,?,?,?,NULL)')
        .run(id, service, person, key, row.label, Date.now());
      return { state: 'trusted', deviceId: id };
    });
  }
}
