import type { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';
import type { ChannelStore } from './store.js';
import type { Member, Room } from './types.js';
import type { ProjectBindings } from './project-bindings.js';
import { historyWatermark } from './admission-history.js';
import * as wire from './admission-proof.js';
import { checkSignature, digest, parse, requireAccess } from './admission-proof.js';

type Route = {
  id: string; room_id: string; project: string; project_key: string;
  service: string; grant_id: string; endorsement_json: string;
};
type CloudEntry = { route_id: string; requested_at: number; endorsement_json: string | null; declined_at: number | null };
export type Grant = {
  id: string; room_id: string; sponsor_id: string; project: string; public_key: string;
  expires_at: number; revoked_at: number | null; history_max: string;
};

const minute = 60_000;

// Only include this on a private, authenticated session response. Never
// attach it to a room snapshot, message, check-in event or action handler.
export function admissionNotice(db: DatabaseSync, member: Pick<Member, 'id' | 'roomId'>) {
  const now = Date.now();
  const row = db.prepare(`SELECT COUNT(*) AS n,MIN(MIN(e.expires_at,g.expires_at)) AS deadline
    FROM admission_grants g JOIN admission_routes d ON d.grant_id=g.id
    JOIN members m ON m.id=g.sponsor_id JOIN rooms p ON p.id=g.room_id
    JOIN admission_cloud c ON c.route_id=d.id JOIN admission_entries e ON e.id=c.entry_id
    WHERE g.sponsor_id=? AND g.room_id=? AND g.revoked_at IS NULL AND g.expires_at>?
      AND m.revoked_at IS NULL AND m.status NOT IN ('offline','blocked') AND p.allow_self_register=1
      AND e.grant_id=g.id AND e.closed_at IS NULL AND e.expires_at>? AND c.endorsement_json IS NULL`)
    .get(member.id, member.roomId, now, now);
  if (!row?.n) return;
  const expiresAt = Number(row.deadline);
  return { count: Number(row.n), expiresAt, expiresInSeconds: Math.ceil((expiresAt - now) / 1000),
    next: 'requests ' + member.id };
}

// Cloud routing is by an opaque, project-pinned identifier. Neither Git
// URLs nor their digests are searchable. ProjectAdmission holds the write
// transaction and owns the common signature, membership and reply checks.
export class CloudAdmission {
  constructor(private readonly db: DatabaseSync, private readonly store: ChannelStore, private readonly bindings: ProjectBindings,
    private readonly grant: (id: string, now: number, sponsor?: Member) => Grant) {}

  entry(entryId: string) {
    return this.db.prepare('SELECT * FROM admission_cloud WHERE entry_id=?').get(entryId) as CloudEntry | undefined;
  }

  private route(routeId: string) {
    const route = this.db.prepare('SELECT * FROM admission_routes WHERE id=?').get(routeId) as Route | undefined;
    requireAccess(route);
    return route;
  }

  // Bound anonymous storage. Clean up only expired, undecided requests on
  // subsequent intake. Decisions, memberships and the SFTP path are untouched.
  private prune(now: number) {
    const expired = this.db.prepare(`SELECT c.entry_id FROM admission_cloud c
      JOIN admission_entries e ON c.entry_id=e.id JOIN admission_requests r ON r.entry_id=e.id
      WHERE c.endorsement_json IS NULL AND c.declined_at IS NULL AND c.requested_at<?
      AND e.expires_at<? AND r.approval_json IS NULL AND r.member_id IS NULL
      ORDER BY c.requested_at LIMIT 64`).all(now - 11 * minute, now);
    if (!expired.length) return;
    const ids = JSON.stringify(expired.map(r => r.entry_id));
    this.db.prepare(`DELETE FROM admission_proofs WHERE request_id IN
      (SELECT id FROM admission_requests WHERE entry_id IN (SELECT value FROM json_each(?)))`).run(ids);
    this.db.prepare('DELETE FROM admission_cloud WHERE entry_id IN (SELECT value FROM json_each(?))').run(ids);
    this.db.prepare('DELETE FROM admission_requests WHERE entry_id IN (SELECT value FROM json_each(?))').run(ids);
    this.db.prepare('DELETE FROM admission_entries WHERE id IN (SELECT value FROM json_each(?))').run(ids);
  }

  activate(room: Room, input: unknown, service: string, now: number) {
    const { certificate: c, signature, replace } = parse(wire.activate, input);
    const grant = this.grant(c.grantId, now);
    requireAccess(room.allowSelfRegister && room.id === grant.room_id && c.roomId === room.id &&
      c.project === grant.project && c.service === service && c.sponsorId === grant.sponsor_id &&
      c.sponsorKey === grant.public_key && c.projectKey !== c.sponsorKey &&
      c.historyMax === grant.history_max && c.expiresAt === grant.expires_at);
    checkSignature('delegation', c, c.projectKey, signature);
    const endorsed = JSON.stringify({ certificate: c, signature });
    const prior = this.db.prepare('SELECT * FROM admission_routes WHERE room_id=? AND project=? AND service=?')
      .get(room.id, grant.project, service) as Route | undefined;
    if (!prior) {
      requireAccess(!replace, 'route_changed', 409);
      const result = this.db.prepare('INSERT OR IGNORE INTO admission_routes VALUES(?,?,?,?,?,?,?)')
        .run(c.routeId, room.id, grant.project, service, c.projectKey, grant.id, endorsed);
      requireAccess(result.changes, 'route_changed', 409);
    } else {
      requireAccess(prior.id === c.routeId && prior.project_key === c.projectKey, 'project_key_mismatch', 409);
      if (prior.grant_id !== grant.id) {
        requireAccess(replace === prior.grant_id, 'handover_required', 409);
        // Old pending applications still need an explicit decision from the
        // new sponsor. Cancel unclaimed approvals. Never move joined members.
        this.db.prepare(`UPDATE admission_entries SET closed_at=? WHERE grant_id=? AND closed_at IS NULL
          AND id IN (SELECT c.entry_id FROM admission_cloud c JOIN admission_requests r ON r.entry_id=c.entry_id
            WHERE c.route_id=? AND r.approval_json IS NOT NULL AND r.member_id IS NULL)`)
          .run(now, prior.grant_id, prior.id);
        this.db.prepare(`UPDATE admission_entries SET grant_id=? WHERE grant_id=? AND closed_at IS NULL
          AND expires_at>? AND id IN (SELECT c.entry_id FROM admission_cloud c JOIN admission_requests r
            ON r.entry_id=c.entry_id WHERE c.route_id=? AND r.approval_json IS NULL)`)
          .run(grant.id, prior.grant_id, now, prior.id);
        this.db.prepare('UPDATE admission_routes SET grant_id=?,endorsement_json=? WHERE id=?')
          .run(grant.id, endorsed, prior.id);
      }
    }
    return { state: 'enabled', routeId: c.routeId, grantId: grant.id, expiresAt: grant.expires_at };
  }

  apply(input: unknown, service: string, now: number) {
    const { routeId, at, submission } = parse(wire.cloudApply, input);
    const { application, signature } = submission;
    const { requestId, entryId, publicKey } = application;
    requireAccess(['codex', 'claude', 'opencode', 'dsh', 'agy'].includes(application.tool), 'unsupported_tool', 400);
    const route = this.route(routeId);
    requireAccess(route.service === service && this.store.getRoom(route.room_id)?.allowSelfRegister);
    const grant = this.grant(route.grant_id, now);
    const hash = digest('cloud-request', { routeId, projectKey: route.project_key, service, project: grant.project, at });
    requireAccess(application.entryHash === hash && publicKey !== grant.public_key && publicKey !== route.project_key);
    checkSignature('application', application, publicKey, signature);
    const prior = this.db.prepare(`SELECT e.expires_at,e.closed_at,r.application_json FROM admission_entries e
      JOIN admission_requests r ON e.id=r.entry_id JOIN admission_cloud c ON e.id=c.entry_id
      WHERE e.id=? AND c.route_id=? AND r.id=?`).get(entryId, routeId, requestId);
    if (prior) {
      requireAccess(prior.application_json === JSON.stringify(submission));
      requireAccess(prior.closed_at === null, 'closed', 410);
      requireAccess(Number(prior.expires_at) > now, 'expired', 410);
      return { state: 'received', requestId, expiresAt: Number(prior.expires_at) };
    }
    requireAccess(Math.abs(now - at) < minute, 'clock_skew');
    const confirmation = this.bindings.checkApplication(routeId, grant.project, service, application.projectSelector, now);
    this.prune(now);
    // The queue is separate from SFTP capacity. Discovery never creates a
    // member, emits a message, or returns room data to the applicant.
    const pending = this.db.prepare(`SELECT COUNT(*) AS n FROM admission_cloud c
      JOIN admission_entries e ON e.id=c.entry_id WHERE c.route_id=? AND c.endorsement_json IS NULL
      AND e.closed_at IS NULL AND e.expires_at>?`).get(routeId, now);
    requireAccess(Number(pending?.n) < 32, 'capacity', 429);
    const expiresAt = Math.min(now + 10 * minute, grant.expires_at);
    const opened = this.db.prepare("INSERT OR IGNORE INTO admission_entries VALUES(?,?,?,'none',?,?,NULL)")
      .run(entryId, grant.id, hash, now, expiresAt);
    requireAccess(opened.changes, 'conflict', 409);
    const created = this.db.prepare(`INSERT OR IGNORE INTO admission_requests
      (id,entry_id,application_json,public_key,created_at) VALUES(?,?,?,?,?)`)
      .run(requestId, entryId, JSON.stringify(submission), publicKey, now);
    requireAccess(created.changes, 'conflict', 409);
    this.db.prepare('INSERT INTO admission_cloud VALUES(?,?,?,NULL,NULL)').run(entryId, routeId, at);
    if (confirmation) this.db.prepare('INSERT INTO admission_confirmations VALUES(?,?)').run(entryId, confirmation);
    return { state: 'received', requestId, expiresAt };
  }

  queue(sponsor: Member, input: unknown, service: string, now: number) {
    const { grantId } = parse(wire.cloudQueue, input);
    this.grant(grantId, now, sponsor);
    const route = this.db.prepare('SELECT * FROM admission_routes WHERE grant_id=?').get(grantId) as Route | undefined;
    requireAccess(route && route.service === service && this.store.getRoom(sponsor.roomId)?.allowSelfRegister,
      'not_cloud_sponsor', 403);
    const pending = this.db.prepare(`SELECT r.application_json,e.expires_at,c.requested_at FROM admission_cloud c
      JOIN admission_entries e ON c.entry_id=e.id JOIN admission_requests r ON r.entry_id=e.id
      WHERE c.route_id=? AND e.grant_id=? AND e.closed_at IS NULL AND e.expires_at>? AND r.approval_json IS NULL
      ORDER BY e.created_at,e.id LIMIT 32`).all(route.id, grantId, now);
    return {
      endorsement: JSON.parse(route.endorsement_json),
      historyThrough: historyWatermark(this.db, sponsor.roomId),
      approveUntil: now + 2 * minute,
      requests: pending.map(row => ({ submission: JSON.parse(String(row.application_json)),
        at: Number(row.requested_at), expiresAt: Number(row.expires_at) })),
    };
  }

  decline(sponsor: Member, input: unknown, now: number) {
    const { rejection, signature } = parse(wire.decline, input);
    const cloud = this.entry(rejection.entryId);
    requireAccess(cloud);
    const route = this.route(cloud.route_id);
    const grant = this.grant(route.grant_id, now, sponsor);
    checkSignature('decline', rejection, grant.public_key, signature);
    requireAccess(rejection.authority === digest('delegation', JSON.parse(route.endorsement_json).certificate));
    const row = this.db.prepare(`SELECT r.application_json FROM admission_requests r
      JOIN admission_entries e ON e.id=r.entry_id WHERE r.id=? AND e.id=? AND e.grant_id=?
      AND r.approval_json IS NULL AND e.expires_at>?`).get(rejection.requestId, rejection.entryId, grant.id, now);
    requireAccess(row && rejection.applicationHash === digest('application', JSON.parse(String(row.application_json)).application));
    this.db.prepare('UPDATE admission_cloud SET declined_at=? WHERE entry_id=?').run(now, rejection.entryId);
    this.db.prepare('UPDATE admission_entries SET closed_at=? WHERE id=?').run(now, rejection.entryId);
    return { state: 'declined', requestId: rejection.requestId };
  }

  approve(grant: Grant, approval: z.infer<typeof wire.approval>, applicantKey: string) {
    const cloud = this.entry(approval.entryId);
    if (!cloud) {
      requireAccess(approval.authority === undefined && approval.identity === undefined);
      return false;
    }
    const route = this.route(cloud.route_id);
    requireAccess(route.grant_id === grant.id && approval.selected &&
      approval.authority === digest('delegation', JSON.parse(route.endorsement_json).certificate));
    // A matching fingerprint records the sponsor's assertion of independent
    // verification. The service cannot observe their outside trust channel.
    requireAccess(approval.identity === digest('fingerprint', { publicKey: applicantKey }) ||
      (approval.identity === 'unverified' && approval.history === 'none'), 'identity_required');
    this.db.prepare('UPDATE admission_cloud SET endorsement_json=? WHERE entry_id=?')
      .run(route.endorsement_json, approval.entryId);
    this.db.prepare('UPDATE admission_entries SET history=? WHERE id=?').run(approval.history, approval.entryId);
    return true;
  }

  receipt(entryId: string) {
    const cloud = this.entry(entryId);
    return cloud?.endorsement_json ? { endorsement: JSON.parse(cloud.endorsement_json),
      projectFingerprint: this.bindings.confirmation(entryId) } : {};
  }
}
