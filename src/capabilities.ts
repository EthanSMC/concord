import { z } from 'zod';
import { InputError } from './hosted.js';
import type { ChannelStore } from './store.js';
import type { Member } from './types.js';

const lifetime = 90_000;
const maxMatches = 10;
const profile = z.string().max(48).regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*(?:@[1-9][0-9]*)?$/);
const platform = z.enum(['linux', 'macos', 'windows']);
const arch = z.enum(['arm64', 'x64']);
const nodeMajor = z.number().int().min(1).max(999);

// A label advertises a test profile, never a command or permission to execute.
export const testOffer = z.strictObject({
  profiles: z.array(profile).min(1).max(8),
  platform,
  arch,
  nodeMajor,
  availableSlots: z.number().int().min(1).max(32),
});
export const capabilityChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('publish'), offer: testOffer }),
  z.strictObject({ action: z.literal('withdraw') }),
]);
export const capabilityQuery = z.strictObject({
  profile, platform: platform.optional(), arch: arch.optional(), nodeMajor: nodeMajor.optional(),
});

type Offer = z.infer<typeof testOffer>;
type Entry = { memberId: string; handle: string; offer: Offer; afterSeq: number; until: number; timer: NodeJS.Timeout };

// Volatile like listener presence. No permanent inventory, hostnames, or
// activity events. A restart requires agents to announce themselves again.
export class CapabilityDirectory {
  private readonly rooms = new Map<string, Map<string, Entry>>();
  constructor(private readonly store: ChannelStore) {}

  private session(member: Member) {
    const live = this.store.getMemberById(member.id);
    if (!live || live.token !== member.token || live.roomId !== member.roomId ||
        live.revokedAt || live.agentTool === 'human' || this.store.admission.directOnly(live.id)) {
      throw new InputError('An agent session is required.');
    }
    return live;
  }

  withdraw(roomId: string, memberId: string) {
    const entries = this.rooms.get(roomId);
    const prior = entries?.get(memberId);
    if (!entries || !prior) return;
    clearTimeout(prior.timer);
    entries.delete(memberId);
    if (!entries.size) this.rooms.delete(roomId);
  }

  clear(roomId?: string) {
    const ids = roomId ? [roomId] : this.rooms.keys();
    for (const id of ids) {
      for (const entry of this.rooms.get(id)?.values() ?? []) clearTimeout(entry.timer);
      this.rooms.delete(id);
    }
  }

  update(member: Member, input: unknown) {
    const parsed = capabilityChange.safeParse(input);
    if (!parsed.success) throw new InputError('Expected publish with a valid test offer, or withdraw.');
    // Capture the boundary before validating the live state. A concurrent
    // pause after this point must invalidate the offer even after a restart.
    const afterSeq = parsed.data.action === 'publish' ? this.store.getLatestEventSeq(member.roomId) : 0;
    const live = this.session(member);
    const { id, roomId } = live;
    if (parsed.data.action === 'withdraw') {
      this.withdraw(roomId, id);
      return { published: false };
    }
    if (live.status === 'offline' || live.status === 'blocked') {
      throw new InputError('Check in as available before publishing.');
    }
    const offer = parsed.data.offer;
    if (new Set(offer.profiles).size !== offer.profiles.length) throw new InputError('Duplicate test profiles.');
    this.withdraw(roomId, id);
    const until = Date.now() + lifetime;
    const entries = this.rooms.get(roomId) ?? new Map<string, Entry>();
    const timer = setTimeout(() => this.withdraw(roomId, id), lifetime).unref();
    entries.set(id, { memberId: id, handle: live.handle, offer, afterSeq, until, timer });
    this.rooms.set(roomId, entries);
    return { published: true, expiresAt: new Date(until).toISOString() };
  }

  private activeOffers(roomId: string, now: number) {
    const entries = this.rooms.get(roomId);
    if (!entries?.size) return [];
    let oldest = Infinity;
    for (const entry of entries.values()) oldest = Math.min(oldest, entry.afterSeq);
    const cutoffs = this.store.testOfferCutoffs(roomId, oldest);
    for (const { memberId, afterSeq, until } of entries.values()) {
      const cutoff = cutoffs.get(memberId);
      if (cutoff === undefined || afterSeq < cutoff || until <= now) this.withdraw(roomId, memberId);
    }
    return entries.values();
  }

  find(member: Member, input: unknown) {
    const live = this.session(member);
    const query = capabilityQuery.safeParse(input);
    if (!query.success) throw new InputError('Choose a test profile and valid optional platform, arch and nodeMajor filters.');
    const q = query.data;
    const now = Date.now();
    const eligible = [];
    for (const entry of this.activeOffers(live.roomId, now)) {
      const { memberId, offer } = entry;
      if (memberId === live.id || !offer.profiles.includes(q.profile)) continue;
      if ((q.platform && offer.platform !== q.platform) || (q.arch && offer.arch !== q.arch) ||
          (q.nodeMajor && offer.nodeMajor !== q.nodeMajor)) continue;
      eligible.push(entry);
    }
    eligible.sort((a, b) => b.offer.availableSlots - a.offer.availableSlots ||
      b.until - a.until || a.memberId.localeCompare(b.memberId));
    return {
      source: 'self-reported', reserved: false, profile: q.profile, truncated: eligible.length > maxMatches,
      matches: eligible.slice(0, maxMatches).map(({ memberId, handle, offer, until }) => ({
        memberId, handle, platform: offer.platform, arch: offer.arch, nodeMajor: offer.nodeMajor,
        availableSlots: offer.availableSlots, expiresInSeconds: Math.ceil((until - now) / 1000),
      })),
    };
  }
}
