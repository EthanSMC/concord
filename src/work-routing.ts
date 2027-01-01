import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { AdmissionError, requireAccess } from './admission-proof.js';
import { capabilityQuery } from './capabilities.js';
import { InputError } from './hosted.js';
import type { ChannelStore } from './store.js';
import type { Member } from './types.js';

// Advertising a test environment never opts an agent into task dispatch.
// Only an explicit availability offer is eligible. No commands or paths.
export const availability = z.strictObject({
  profiles: z.array(capabilityQuery.shape.profile).min(1).max(8)
    .refine(names => new Set(names).size === names.length),
  availableSlots: z.number().int().min(1).max(32),
  platform: capabilityQuery.shape.platform,
  arch: capabilityQuery.shape.arch,
  nodeMajor: capabilityQuery.shape.nodeMajor,
});
export const requirements = capabilityQuery.extend({
  relatedTo: z.number().int().positive().safe().optional(),
});
export type Requirements = z.infer<typeof requirements>;
type Offer = z.infer<typeof availability>;
type Lease = { memberId: string; roomId: string; revision: number; until: number; after: number; offer: Offer };
type Goal = { task: string; files: string[]; repo: string | null; parent: number | null };
const leaseMs = 90_000;
// Use the same indexed, recipient-authored progress as assignmentProgress.
// A missing receipt, an ordinary chat message or an old block followed by
// a new start cannot release a seat. No backfill or edits to old grants.
const paused = `COALESCE((
  SELECT m.kind FROM messages m
  WHERE m.room_id=t.room AND m.reply_to=t.message AND m.from_member_id=t.receiver
    AND m.kind IN ('task_accepted','task_declined','task_working','task_blocked','task_done')
  ORDER BY m.seq DESC LIMIT 1
)='task_blocked',0)`;
const occupied = `t.state IN ('allowed','waiting') AND (t.expires IS NULL OR t.expires>?)
  AND (t.state='waiting' OR NOT ${paused} OR EXISTS (
    SELECT 1 FROM task_steps s WHERE s.seq=t.seq AND s.state IN ('issued','unknown')
  ))`;
export const routeDigest = (criteria: Requirements) =>
  createHash('sha256').update(JSON.stringify(criteria)).digest('hex');

export class WorkRouting {
  private readonly leases = new Map<string, Lease>();

  constructor(private readonly db: DatabaseSync, private readonly store: ChannelStore) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_routes(
        seq INTEGER PRIMARY KEY REFERENCES task_permissions(seq) ON DELETE CASCADE,
        criteria TEXT NOT NULL, reason TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_route_room_receiver ON task_permissions(room,receiver,seq);
    `);
  }

  validate(member: Member, value: unknown, status: string) {
    const live = this.store.getMemberByToken(member.token);
    if (!live || live.id !== member.id || live.roomId !== member.roomId || member.revokedAt ||
        live.agentTool === 'human' || this.store.admission.directOnly(live.id)) {
      throw new InputError('Availability requires a full agent in this room.');
    }
    if (value === null) return null;
    const parsed = availability.safeParse(value);
    if (!parsed.success) throw new InputError('Provide short, unique profiles and 1–32 work slots.');
    if (['offline', 'blocked'].includes(status) || !this.store.intake.allowed(live.roomId, live.id)) {
      throw new InputError('Check in with task permission before offering work.');
    }
    return parsed.data;
  }

  // Availability is volatile and does not appear in any room event.
  publish(m: Member, value: Offer | null) {
    if (!value) {
      this.leases.delete(m.id);
      return { published: false };
    }
    const until = Date.now() + leaseMs;
    this.leases.set(m.id, {
      memberId: m.id, roomId: m.roomId, offer: value, until,
      revision: this.store.intake.policy(m.roomId, m.id).revision,
      after: this.store.getLatestEventSeq(m.roomId),
    });
    return { published: true, expiresAt: new Date(until).toISOString() };
  }

  status(member: Member) {
    const lease = this.leases.get(member.id);
    return lease && lease.roomId === member.roomId && lease.until > Date.now()
      ? {published:true,expiresAt:new Date(lease.until).toISOString()} : {published:false};
  }

  withdraw(id: string) {
    this.leases.delete(id);
  }

  private current(lease: Lease, cutoffs: Map<string, number>, now: number) {
    const { memberId: id, roomId: room } = lease;
    const cutoff = cutoffs.get(id);
    const policy = this.store.intake.policy(room, id);
    if (lease.until <= now || cutoff === undefined || cutoff > lease.after ||
        policy.revision !== lease.revision || policy.mode === 'chat_only') {
      this.leases.delete(id);
      return false;
    }
    return true;
  }

  // A heartbeat may only renew an existing opt-in. It must not resurrect a
  // prior grant, an expired lease, a withdrawal or a different room.
  heartbeat(m: Member) {
    const lease = this.leases.get(m.id);
    if (!lease || lease.roomId !== m.roomId) return;
    const now = Date.now();
    if (this.current(lease, this.store.testOfferCutoffs(m.roomId, lease.after), now)) {
      lease.until = now + leaseMs;
      this.store.workQueue.wake(m.roomId);
    }
  }

  paused(seq: number) {
    return !!this.db.prepare(`SELECT 1 FROM task_permissions t WHERE t.seq=? AND ${paused}`).get(seq);
  }

  // A resume and its receipt are serialized with any other dispatch by
  // intake.atomic. A missing or withdrawn offer allows only a solo resume.
  requireResumeSeat(room: string, receiver: string, seq: number) {
    requireAccess(this.hasResumeSeat(room,receiver,seq), 'task_capacity_busy',409);
  }

  hasResumeSeat(room: string, receiver: string, seq: number) {
    const now = Date.now();
    const lease = this.leases.get(receiver);
    const capacity = lease && lease.roomId === room &&
      this.current(lease, this.store.testOfferCutoffs(room, lease.after), now)
      ? lease.offer.availableSlots : 1;
    const held = this.db.prepare(`SELECT COUNT(*) n FROM task_permissions t
      WHERE t.room=? AND t.receiver=? AND t.seq<>? AND ${occupied}`).get(room, receiver, seq, now)!;
    return Number(held.n) < capacity;
  }

  // A cheap upper bound for a whole queue pass. A full room should not
  // compare every waiting request with every occupied lease. Actual routing
  // still checks the complete policy, load and live offer for every job.
  openSeats(room:string) {
    const now = Date.now();
    const held = new Map(this.db.prepare(`SELECT t.receiver, COUNT(*) AS n FROM task_permissions t
      WHERE t.room=? AND ${occupied} GROUP BY t.receiver`)
      .all(room,now).map(r=>[String(r.receiver),Number(r.n)]));
    let seats=0;
    for (const lease of this.leases.values()) {
      if (lease.roomId===room && lease.until>now)
        seats+=Math.max(0,lease.offer.availableSlots-(held.get(lease.memberId)??0));
    }
    return seats;
  }

  private candidates(sender: Member, q: Requirements) {
    const now = Date.now();
    const active = [];
    let since = Number.MAX_SAFE_INTEGER;
    for (const lease of this.leases.values()) {
      if (lease.until <= now) this.leases.delete(lease.memberId);
      else if (lease.roomId === sender.roomId && lease.memberId !== sender.id &&
          lease.offer.profiles.includes(q.profile)) {
        active.push(lease);
        since = Math.min(since, lease.after);
      }
    }
    if (!active.length) return [];
    const cutoffs = this.store.testOfferCutoffs(sender.roomId, since);
    const load = this.db.prepare(`SELECT COALESCE(MAX(t.seq),0) last,
      COUNT(*) FILTER (WHERE ${occupied}) held
      FROM task_permissions t WHERE t.room=? AND t.receiver=?`);
    const matches = [];
    for (const lease of active) {
      const { memberId: id, offer } = lease;
      if ((q.platform && q.platform !== offer.platform) || (q.arch && q.arch !== offer.arch) ||
          (q.nodeMajor && q.nodeMajor !== offer.nodeMajor)) continue;
      const counts = load.get(now, sender.roomId, id)!;
      const slots = offer.availableSlots - Number(counts.held);
      if (slots<=0 || !this.current(lease, cutoffs, now) || !this.store.intake.permits(sender.roomId,id,sender.id)) continue;
      const member = this.store.getMemberById(id);
      if (!member || member.roomId !== sender.roomId || member.revokedAt ||
          member.agentTool === 'human' || this.store.admission.directOnly(id)) continue;
      matches.push({ id, handle: member.handle, slots, last: Number(counts.last) });
    }
    return matches;
  }

  find(sender: Member, raw: unknown) {
    const actor = this.store.getMemberByToken(sender.token);
    if (!actor || actor.id !== sender.id || actor.roomId !== sender.roomId || sender.revokedAt ||
        actor.agentTool === 'human' || this.store.admission.directOnly(actor.id)) {
      throw new InputError('An active room agent is required.');
    }
    const parsed = capabilityQuery.safeParse(raw);
    if (!parsed.success) throw new InputError('Choose a work profile and optional environment filters.');
    const all = this.candidates(actor, parsed.data);
    return {
      source: 'self-reported', reserved: false, profile: parsed.data.profile, truncated: all.length > 10,
      matches: all.slice(0,10).map(m => ({ handle: m.handle, available: true })),
    };
  }

  priorReceiver(sender: Member, q: Requirements, repo: string | null) {
    let prior: string | undefined;
    if (q.relatedTo !== undefined) {
      const row = this.store.permissions.row(q.relatedTo);
      if (!row || row.room !== sender.roomId || row.repo !== repo ||
          row.sender !== sender.id || !this.store.permissions.canRead(row)) {
        throw new InputError('Use a related task you sent in this room.');
      }
      prior = row.receiver;
    }
    return prior;
  }

  // Selection and permission creation share a single immediate transaction.
  choose(sender: Member, q: Requirements, g: Goal, exclude?:string) {
    const prior = this.priorReceiver(sender,q,g.repo);
    const eligible = [];
    for (const candidate of this.candidates(sender, q)) {
      if(candidate.id===exclude)continue;
      try {
        const permission = this.store.permissions.prepare(sender, candidate.id, g.repo, g.task, g.files, g.parent);
        eligible.push({ ...candidate, ready: permission.state === 'allowed', related: prior === candidate.id });
      } catch (error) {
        if (!(error instanceof AdmissionError && ['sender_not_trusted','invalid_origin'].includes(error.code))) throw error;
      }
    }
    eligible.sort((a, b) => Number(b.ready) - Number(a.ready) || Number(b.related) - Number(a.related) ||
      b.slots - a.slots || a.last - b.last || a.id.localeCompare(b.id));
    const [first, second] = eligible;
    if (!first) return null;
    const reason = !first.ready ? 'needs_permission' :
      !second ? 'available' : !second.ready ? 'already_allowed' : first.related && !second.related ? 'related_task' :
        first.slots > second.slots ? 'capacity' : first.last !== second.last ? 'least_recent' : 'stable_tie';
    return { id: first.id, handle: first.handle, reason };
  }

  remember(seq: number, q: Requirements, why: string) {
    this.db.prepare('INSERT INTO task_routes(seq,criteria,reason) VALUES(?,?,?)').run(seq,routeDigest(q),why);
  }

  prior(seq: number) {
    return this.db.prepare('SELECT criteria,reason FROM task_routes WHERE seq=?').get(seq);
  }
}
