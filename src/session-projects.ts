import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { checkSignature, digest, parse, projectTag, requireAccess } from './admission-proof.js';
import { SessionReviews, delegation } from './session-reviews.js';
import { ProjectBindings } from './project-bindings.js';
import { deviceId, hash, roomId, sessionProof, signature } from './session-devices.js';
import { intakeKey } from './task-intake.js';
import type { ChannelStore } from './store.js';

const consentId = z.string().regex(/^pc_[a-f0-9]{32}$/);
const requestId = z.string().regex(/^pa_[a-f0-9]{32}$/);
const ticket = z.string().regex(/^cnet_[\w-]{43}$/);
const workspace = sessionProof.extend({ project: hash, deviceId, workspaceKey: intakeKey, workspaceSignature: signature });
const target = { consentId, fingerprint: hash, roomId };
const request = z.discriminatedUnion('action', [
  workspace.extend({ action: z.literal('prepare'), ticketHash: hash }),
  workspace.extend({ action: z.literal('check'), ...target }),
  workspace.extend({ action: z.enum(['apply', 'status', 'withdraw', 'claim']), ...target,
    requestId, taskKey: intakeKey, taskSignature: signature }),
]);
const settings = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('preview'), ticket }),
  z.strictObject({ action: z.literal('confirm'), ticket, ...target, deviceId, project: hash, automatic: z.literal(true),
    delegation: delegation.optional() }),
  z.strictObject({ action: z.literal('delegate'), consentId, delegation }),
  z.strictObject({ action: z.literal('stop'), consentId }),
  z.strictObject({ action: z.literal('cancel'), ticket }),
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('revoke'), consentId }),
]);
export type Consent = {
  id: string; device_id: string; person: string; workspace_key: string; service: string; project: string;
  room_id: string; route_id: string; grant_id: string; fingerprint: string;
  created_at: number; expires_at: number; confirmed_at: number | null; revoked_at: number | null;
};
export type Application = {
  id: string; room_id: string; consent_id: string; session_key: string; task_key: string; tool: string;
  created_at: number; expires_at: number; state: string; proof_json: string; member_id: string | null;
};
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

// A private workstation opt-in is independent of a room owner's delegation.
// Applications have no member key, inbox, history or task rights.
export class SessionProjects {
  private readonly bindings: ProjectBindings;
  readonly reviews: SessionReviews;
  constructor(private readonly db: DatabaseSync, private readonly store: ChannelStore) {
    this.bindings = new ProjectBindings(db, store);
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_consents (
        id TEXT PRIMARY KEY, ticket_hash TEXT NOT NULL UNIQUE, device_id TEXT NOT NULL REFERENCES session_devices(id),
        person TEXT NOT NULL REFERENCES humans(id), workspace_key TEXT NOT NULL UNIQUE,
        service TEXT NOT NULL, project TEXT NOT NULL, room_id TEXT NOT NULL REFERENCES rooms(id),
        route_id TEXT NOT NULL REFERENCES admission_routes(id), grant_id TEXT NOT NULL REFERENCES admission_grants(id),
        fingerprint TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER, revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS session_opt_ins ON session_consents(person, service, revoked_at);
      CREATE INDEX IF NOT EXISTS session_room_opt_ins ON session_consents(room_id, revoked_at);
      CREATE TABLE IF NOT EXISTS session_applications (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), consent_id TEXT NOT NULL REFERENCES session_consents(id),
        session_key TEXT NOT NULL, task_key TEXT NOT NULL UNIQUE, tool TEXT NOT NULL, proof_json TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL, member_id TEXT UNIQUE REFERENCES members(id),
        UNIQUE(room_id, session_key)
      );
      CREATE INDEX IF NOT EXISTS session_requests ON session_applications(consent_id,state,expires_at);
      -- Toggling an old grant back on never revives a pending application.
      CREATE TRIGGER IF NOT EXISTS session_closing_room AFTER UPDATE OF allow_self_register ON rooms
      WHEN NEW.allow_self_register=0 BEGIN
        UPDATE session_consents SET revoked_at=unixepoch()*1000 WHERE room_id=NEW.id AND revoked_at IS NULL;
      END;
      CREATE TRIGGER IF NOT EXISTS session_closing_route AFTER UPDATE OF disabled_at ON admission_bindings
      WHEN NEW.disabled_at IS NOT NULL BEGIN
        UPDATE session_consents SET revoked_at=NEW.disabled_at WHERE route_id=NEW.route_id AND revoked_at IS NULL;
      END;
      CREATE TRIGGER IF NOT EXISTS session_changing_grant AFTER UPDATE OF grant_id ON admission_routes
      WHEN OLD.grant_id<>NEW.grant_id BEGIN
        UPDATE session_consents SET revoked_at=unixepoch()*1000 WHERE route_id=NEW.id AND revoked_at IS NULL;
      END;
      CREATE TRIGGER IF NOT EXISTS session_losing_room AFTER DELETE ON human_rooms BEGIN
        UPDATE session_consents SET revoked_at=unixepoch()*1000 WHERE room_id=OLD.room_id AND revoked_at IS NULL
          AND (person=OLD.human_id OR OLD.member_id IS NULL);
      END;
      CREATE TRIGGER IF NOT EXISTS session_removing_device AFTER UPDATE OF revoked_at ON session_devices
      WHEN NEW.revoked_at IS NOT NULL BEGIN
        UPDATE session_consents SET revoked_at=NEW.revoked_at WHERE device_id=NEW.id AND revoked_at IS NULL;
      END;
    `);
    this.reviews = new SessionReviews(db, store);
  }

  consent(id: string) {
    return this.db.prepare('SELECT * FROM session_consents WHERE id=?').get(id) as Consent | undefined;
  }

  private resolve(project: string, service: string, now: number) {
    const binding = this.bindings.lookup({ project }, service, now);
    if (binding.state !== 'found') return;
    const route = this.db.prepare(`SELECT d.room_id, d.grant_id, g.expires_at, g.history_max
      FROM admission_routes d JOIN admission_grants g ON d.grant_id=g.id
      WHERE d.id=? AND d.service=? AND d.project=? AND d.room_id=g.room_id AND d.project=g.project`)
      .get(binding.routeId, service, project);
    if (!route || route.history_max !== 'all') return;
    const room = this.store.getRoom(String(route.room_id));
    if (!room || !room.allowSelfRegister || projectTag(room.repoUrl) !== project) return;
    return { room, routeId: binding.routeId, fingerprint: binding.fingerprint, grantId: String(route.grant_id),
      expiresAt: Number(route.expires_at) };
  }

  available(consent: Consent, now: number) {
    if (consent.revoked_at !== null || consent.expires_at <= now ||
        !this.store.sessionDevices.active(consent.person, consent.device_id) ||
        !this.store.humans.access(consent.person, consent.room_id)) return;
    const route = this.resolve(consent.project, consent.service, now);
    return route && route.room.id === consent.room_id && route.routeId === consent.route_id &&
      route.grantId === consent.grant_id && route.fingerprint === consent.fingerprint ? route : undefined;
  }

  view(consent: Consent, now: number) {
    const route = this.available(consent, now);
    if (!route) return;
    const device = this.db.prepare('SELECT label,public_key FROM session_devices WHERE id=?').get(consent.device_id)!;
    return { consentId: consent.id, roomId: consent.room_id, deviceId: consent.device_id,
      device: device.label, code: digest('personal-device', { key: String(device.public_key) }).slice(0, 10),
      room: route.room.name, repoUrl: route.room.repoUrl, project: consent.project,
      fingerprint: consent.fingerprint, expiresAt: consent.expires_at };
  }

  manage(person: string, body: unknown, service: string) {
    const settingsInput = parse(settings, body);
    const result = this.store.intake.atomic(() => {
      const now = Date.now();
      if (settingsInput.action === 'list') {
        const items = this.db.prepare(`SELECT * FROM session_consents WHERE person=? AND service=?
          AND confirmed_at IS NOT NULL AND revoked_at IS NULL AND expires_at>? ORDER BY confirmed_at,id`)
          .all(person, service, now) as Consent[];
        const permitted = this.db.prepare(`SELECT c.* FROM session_consents c JOIN human_rooms h ON c.room_id=h.room_id
          WHERE h.human_id=? AND h.member_id IS NULL AND c.service=? AND c.confirmed_at IS NOT NULL
          AND c.revoked_at IS NULL AND c.expires_at>? ORDER BY c.confirmed_at,c.id`).all(person, service, now) as Consent[];
        const approvals = permitted.flatMap(c => {
          const info = this.view(c, now);
          if (!info) return [];
          // The owner sees only this room's consent, not a global device ID.
          const { deviceId: _deviceId, ...scope } = info;
          return [{ ...scope, ...this.reviews.options(person, c) }];
        });
        return { projects: items.map(item => this.view(item, now)).filter(Boolean), approvals };
      }
      if (settingsInput.action === 'delegate' || settingsInput.action === 'stop') {
        const c = this.consent(settingsInput.consentId);
        requireAccess(c && c.confirmed_at && c.service === service &&
          this.store.humans.access(person, c.room_id)?.memberId === null);
        if (settingsInput.action === 'stop') {
          this.db.prepare('UPDATE session_consents SET revoked_at=COALESCE(revoked_at,?) WHERE id=?').run(now, c.id);
          return { state: 'revoked' };
        }
        requireAccess(this.available(c, now));
        this.reviews.authorize(person, c, settingsInput.delegation);
        return { state: 'delegated' };
      }
      if (settingsInput.action === 'revoke') {
        const removed = this.db.prepare(`UPDATE session_consents SET revoked_at=COALESCE(revoked_at,?)
          WHERE id=? AND person=? AND service=?`).run(now, settingsInput.consentId, person, service);
        requireAccess(removed.changes);
        return { state: 'revoked' };
      }
      const c = this.db.prepare(`SELECT * FROM session_consents WHERE ticket_hash=? AND person=? AND service=?
        AND confirmed_at IS NULL AND revoked_at IS NULL AND created_at>?`)
        .get(sha(settingsInput.ticket), person, service, now - 300_000) as Consent | undefined;
      requireAccess(c, 'link_unavailable', 410);
      if (settingsInput.action === 'cancel') {
        this.db.prepare('UPDATE session_consents SET revoked_at=? WHERE id=?').run(now, c.id);
        return { state: 'cancelled' };
      }
      const item = this.view(c, now);
      requireAccess(item, 'selection_changed', 409);
      if (settingsInput.action === 'preview') return { ...item, ...this.reviews.options(person, c), until: c.expires_at,
        expiresAt: Math.min(c.expires_at, c.created_at + 300_000) };
      requireAccess(settingsInput.roomId === c.room_id && settingsInput.deviceId === c.device_id &&
        settingsInput.consentId === c.id && settingsInput.project === c.project &&
        settingsInput.fingerprint === c.fingerprint, 'selection_changed', 409);
      if (settingsInput.delegation) this.reviews.authorize(person, c, settingsInput.delegation);
      this.db.prepare('UPDATE session_consents SET confirmed_at=? WHERE id=?').run(now, c.id);
      return { state: 'enabled' };
    });
    if (settingsInput.action === 'delegate') this.reviews.notify(settingsInput.consentId);
    return result;
  }

  conflict(person: string, room: string, sessionKey: string, taskKey?: string) {
    const existing = this.db.prepare(`SELECT 1 FROM network_identities n WHERE n.public_key=? AND
      (n.human_id<>? OR EXISTS(SELECT 1 FROM network_members a JOIN members m ON m.id=a.member_id
        WHERE a.agent_id=n.id AND m.room_id=?))`).get(sessionKey, person, room);
    const restricted = this.db.prepare('SELECT 1 FROM admission_requests WHERE public_key IN (?,?)')
      .get(sessionKey, taskKey ?? '');
    return !!existing || !!restricted || !!this.db.prepare('SELECT 1 FROM task_intake WHERE public_key=?').get(taskKey ?? '');
  }

  verifyApplicant(c: Consent, app: Application) {
    const data = parse(request, JSON.parse(app.proof_json));
    requireAccess(data.action === 'apply' && data.service === c.service && data.consentId === c.id &&
      data.roomId === c.room_id && data.project === c.project && data.fingerprint === c.fingerprint &&
      data.requestId === app.id && data.sessionKey === app.session_key && data.taskKey === app.task_key &&
      data.deviceId === c.device_id && data.tool === app.tool && data.workspaceKey === c.workspace_key &&
      Math.abs(app.created_at - data.at) < 60_000);
    const device = this.db.prepare('SELECT public_key FROM session_devices WHERE id=? AND person=? AND revoked_at IS NULL')
      .get(c.device_id, c.person);
    requireAccess(device?.public_key === data.deviceKey);
    const { workspaceSignature, ...proof } = data;
    checkSignature('personal-workspace', proof, data.workspaceKey, workspaceSignature);
    const { sessionSignature, deviceSignature, ...fields } = proof;
    checkSignature('personal-session', fields, data.sessionKey, sessionSignature);
    checkSignature('personal-device', fields, data.deviceKey, deviceSignature);
    checkSignature('session-task-key', { service: c.service, consentId: c.id, roomId: c.room_id, requestId: app.id,
      taskKey: app.task_key, sessionKey: app.session_key }, app.task_key, data.taskSignature);
  }

  prove(body: unknown, service: string) {
    const data = parse(request, body);
    const result = this.store.intake.atomic(events => {
      const { workspaceSignature, ...proof } = data;
      const now = Date.now();
      const device = this.store.sessionDevices.verify(proof, service);
      requireAccess(device && !device.revoked_at && device.id === data.deviceId, 'device_unavailable');
      checkSignature('personal-workspace', proof, data.workspaceKey, workspaceSignature);
      const keys = [data.workspaceKey, data.sessionKey, data.deviceKey];
      requireAccess(new Set(keys).size === keys.length);
      const choice = { state: 'choice_required', sent: false };
      if (data.action === 'prepare') {
        const route = this.resolve(data.project, service, now);
        if (!route || !this.store.humans.access(device.person, route.room.id)) return choice;
        this.db.prepare('DELETE FROM session_consents WHERE confirmed_at IS NULL AND created_at<=?')
          .run(now - 300_000);
        const id = 'pc_' + randomBytes(16).toString('hex');
        const inserted = this.db.prepare(`INSERT OR IGNORE INTO session_consents
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)`).run(id, data.ticketHash, device.id, device.person,
          data.workspaceKey, service, data.project, route.room.id, route.routeId, route.grantId,
          route.fingerprint, now, route.expiresAt);
        requireAccess(inserted.changes, 'selection_changed', 409);
        return { state: 'pending', consentId: id, fingerprint: route.fingerprint, roomId: route.room.id,
          expiresAt: Math.min(route.expiresAt, now + 300_000) };
      }
      const consent = this.consent(data.consentId);
      if (!consent || consent.person !== device.person || consent.device_id !== device.id ||
          consent.workspace_key !== data.workspaceKey || consent.service !== service || consent.room_id !== data.roomId ||
          consent.project !== data.project || consent.fingerprint !== data.fingerprint || !consent.confirmed_at ||
          !this.available(consent, now)) return choice;
      if (data.action === 'check') {
        if (this.conflict(device.person, data.roomId, data.sessionKey)) return choice;
        return { state: 'eligible', roomId: consent.room_id, fingerprint: consent.fingerprint };
      }
      requireAccess(!keys.includes(data.taskKey));
      checkSignature('session-task-key', { service, consentId: consent.id, roomId: data.roomId, requestId: data.requestId,
        taskKey: data.taskKey, sessionKey: data.sessionKey }, data.taskKey, data.taskSignature);
      const prior = this.db.prepare('SELECT * FROM session_applications WHERE id=?').get(data.requestId) as Application | undefined;
      if (prior) {
        requireAccess(prior.consent_id === consent.id && prior.session_key === data.sessionKey &&
          prior.task_key === data.taskKey && prior.tool === data.tool && prior.room_id === data.roomId, 'wrong_session');
        if (data.action === 'claim') return this.reviews.claim(consent, prior, now, events);
        if (data.action === 'withdraw' && ['pending', 'approved'].includes(prior.state)) {
          this.db.prepare("UPDATE session_applications SET state='withdrawn' WHERE id=?").run(prior.id);
          prior.state = 'withdrawn';
        }
        const state = prior.expires_at <= now ? 'expired' : prior.state;
        return { state, requestId: prior.id, expiresAt: prior.expires_at };
      }
      if (data.action !== 'apply') return { state: 'absent' };
      requireAccess(!this.conflict(device.person, data.roomId, data.sessionKey, data.taskKey), 'session_conflict', 409);
      const count = this.db.prepare(`SELECT COUNT(*) AS n FROM session_applications
        WHERE consent_id=? AND state='pending' AND expires_at>?`).get(consent.id, now);
      requireAccess(Number(count?.n) < 32, 'capacity', 429);
      const expiresAt = Math.min(consent.expires_at, now + 600_000);
      const inserted = this.db.prepare(`INSERT OR IGNORE INTO session_applications
        VALUES(?,?,?,?,?,?,?,?,?,'pending',NULL)`).run(data.requestId, data.roomId, consent.id, data.sessionKey,
          data.taskKey, data.tool, JSON.stringify(data), now, expiresAt);
      requireAccess(inserted.changes, 'session_conflict', 409);
      return { state: 'pending', requestId: data.requestId, expiresAt };
    });
    if (data.action === 'apply' && result.state === 'pending') this.reviews.notify(data.consentId);
    return result;
  }
}
