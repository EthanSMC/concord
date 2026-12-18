import type { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';
import type { ChannelStore } from './store.js';
import type { ChannelEvent, Room } from './types.js';
import { githubRepoUrl } from './repository.js';
import { intakeQuestion } from './task-intake.js';
import * as wire from './admission-proof.js';
import { digest, parse, projectTag, requireAccess } from './admission-proof.js';

type Target = { routeId: string; projectKey: string; fingerprint: string };
export function bindingFingerprint(service: string, project: string, routeId: string, projectKey: string) {
  return digest('project-binding', { service, project, routeId, projectKey });
}

// All writes share the admission transaction with registration, revocation
// and redemption. No room is selected by display name or creation order.
export class ProjectBindings {
  constructor(private readonly db: DatabaseSync, private readonly store: ChannelStore) {}

  create(person: string, input: unknown, service: string, now: number, events: ChannelEvent[]) {
    const { ticket, ...intent } = parse(wire.createProject, input);
    const repoUrl = githubRepoUrl(intent.repoUrl);
    requireAccess(repoUrl && repoUrl.toLowerCase() === intent.repoUrl, 'project_mismatch', 400);
    const key = digest('setup-ticket', { ticket });
    const fingerprint = digest('setup-intent', { service, ...intent });
    // Only the original human credential AND private setup ticket can
    // recover a lost response. Never log the request or expose the ticket.
    const prior = this.db.prepare('SELECT * FROM admission_setups WHERE ticket_digest=?').get(key);
    if (prior) {
      requireAccess(prior.person_id === person && prior.intent_digest === fingerprint, 'setup_conflict', 409);
      requireAccess(Number(prior.created_at) + 86_400_000 > now, 'recovery_expired', 410);
      const room = this.store.getRoom(String(prior.room_id));
      const member = this.store.getMemberById(String(prior.member_id));
      requireAccess(room && member && !member.revokedAt && member.roomId === room.id &&
        room.repoUrl === repoUrl && this.store.humans.access(person, room.id)?.memberId === null, 'revoked', 410);
      return { roomId: room.id, memberId: member.id, accessKey: member.token, adminToken: room.adminToken,
        joinedSeq: Number(prior.joined_seq), repoUrl, recovered: true };
    }
    const room = this.store.createRoom(intent.name, repoUrl);
    this.store.humans.link(person, room.id, null);
    const member = this.store.createMember(room.id, { owner: intent.owner, agentTool: intent.tool }, events);
    if (intent.taskPublicKey) this.store.intake.bind(member, intent.taskPublicKey);
    const joinedSeq = this.store.getLatestEventSeq(room.id);
    this.db.prepare('INSERT INTO admission_setups VALUES(?,?,?,?,?,?,?)')
      .run(key, person, fingerprint, room.id, member.id, joinedSeq, now);
    return { roomId: room.id, memberId: member.id, accessKey: member.token, adminToken: room.adminToken,
      joinedSeq, repoUrl, recovered: false, taskConsent: intakeQuestion };
  }

  verifyOwner(room: Room, certificate: z.infer<typeof wire.certificate>) {
    const prior = this.db.prepare(`SELECT g.sponsor_id FROM admission_routes r
      JOIN admission_grants g ON r.grant_id=g.id WHERE r.room_id=? AND r.project=? AND r.service=?`)
      .get(room.id, certificate.project, certificate.service);
    requireAccess(!prior || prior.sponsor_id === certificate.sponsorId, 'handover_required', 409);
  }

  bind(c: z.infer<typeof wire.certificate>, now: number) {
    const fingerprint = bindingFingerprint(c.service, c.project, c.routeId, c.projectKey);
    this.db.prepare(`INSERT INTO admission_bindings VALUES(?,?,?,NULL) ON CONFLICT(route_id) DO UPDATE SET
      enabled_at=excluded.enabled_at,disabled_at=NULL WHERE admission_bindings.disabled_at IS NOT NULL`)
      .run(c.routeId, fingerprint, now);
    return { state: 'bound', grantId: c.grantId, projectFingerprint: fingerprint, expiresAt: c.expiresAt };
  }

  unbind(room: Room, input: unknown, service: string, now: number) {
    const { roomId, memberId, project, preview } = parse(wire.unbind, input);
    const member = this.store.getMemberById(memberId);
    requireAccess(room.id === roomId && project === projectTag(room.repoUrl) && member &&
      member.roomId === room.id && !member.revokedAt && member.agentTool !== 'human' &&
      !this.store.admission.directOnly(memberId));
    const route = this.db.prepare(`SELECT b.route_id FROM admission_routes r
      JOIN admission_bindings b ON r.id=b.route_id WHERE r.room_id=? AND r.project=? AND r.service=?`)
      .get(room.id, project, service);
    requireAccess(route, 'not_bound', 404);
    const counts = this.db.prepare(`SELECT COUNT(*) AS count, COUNT(r.approved_at) AS approved
      FROM admission_cloud c JOIN admission_requests r ON r.entry_id=c.entry_id
      JOIN admission_entries e ON e.id=c.entry_id WHERE c.route_id=? AND e.expires_at>?
      AND e.closed_at IS NULL AND r.member_id IS NULL`).get(route.route_id, now)!;
    if (!preview) {
      this.db.prepare('UPDATE admission_bindings SET disabled_at=COALESCE(disabled_at,?) WHERE route_id=?')
        .run(now, route.route_id);
      this.db.prepare(`UPDATE admission_entries SET closed_at=? WHERE closed_at IS NULL AND id IN (
        SELECT c.entry_id FROM admission_cloud c JOIN admission_requests r ON r.entry_id=c.entry_id
        WHERE c.route_id=? AND r.member_id IS NULL)`).run(now, route.route_id);
    }
    return { state: preview ? 'preview' : 'unbound', roomId, pending: Number(counts.count) - Number(counts.approved),
      unclaimed: Number(counts.approved), existingMembersPreserved: true };
  }

  lookup(input: unknown, service: string, now: number) {
    const { project, expected } = parse(wire.lookup, input);
    const rows = this.db.prepare(`SELECT r.id AS routeId,r.project_key AS projectKey,b.fingerprint
      FROM admission_routes r JOIN admission_bindings b ON b.route_id=r.id
      JOIN admission_grants g ON g.id=r.grant_id JOIN rooms p ON p.id=r.room_id
      JOIN members m ON m.id=g.sponsor_id
      WHERE r.project=? AND r.service=? AND b.disabled_at IS NULL AND p.allow_self_register=1
        AND g.revoked_at IS NULL AND g.expires_at>? AND m.revoked_at IS NULL
        AND (? IS NULL OR b.fingerprint=?) LIMIT 2`).all(project, service, now, expected ?? null, expected ?? null) as Target[];
    if (rows.length === 0) return { state: 'unbound' as const };
    if (rows.length > 1) return { state: 'ambiguous' as const };
    return { state: 'found' as const, ...rows[0] };
  }

  // Recheck uniqueness under the write lock. The directory can change
  // between a client's read-only lookup and submitting its signed request.
  checkApplication(routeId: string, project: string, service: string, selector: string | undefined, now: number) {
    const binding = this.db.prepare('SELECT fingerprint,disabled_at FROM admission_bindings WHERE route_id=?')
      .get(routeId);
    requireAccess(!binding || binding.disabled_at === null, 'closed', 410);
    if (selector) {
      const target = this.lookup({ project, ...(selector !== 'unique' && { expected: selector }) }, service, now);
      requireAccess(target.state !== 'ambiguous', 'ambiguous', 409);
      requireAccess(target.state === 'found' && target.routeId === routeId, 'project_mismatch', 409);
    }
    return binding && String(binding.fingerprint);
  }

  confirmation(entryId: string) {
    const row = this.db.prepare('SELECT fingerprint FROM admission_confirmations WHERE entry_id=?').get(entryId);
    return row ? String(row.fingerprint) : undefined;
  }

  verifyConfirmation(entryId: string, decision: z.infer<typeof wire.approval>, confirmation?: string) {
    const fingerprint = this.confirmation(entryId);
    if (!fingerprint) return requireAccess(confirmation === undefined);
    requireAccess(confirmation === fingerprint || (confirmation === 'direct-only' &&
      decision.identity === 'unverified' && decision.history === 'none'), 'project_verification_required');
  }
}
