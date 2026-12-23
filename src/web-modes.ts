import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { requireAccess } from './admission-proof.js';
import { redactCredentials } from './brief.js';
import type { ChannelStore } from './store.js';
import { modes } from './task-intake.js';

const memberId = z.string().regex(/^mem_[a-f0-9]{12}$/);
const subject = z.strictObject({ roomId: z.string().regex(/^room_[a-f0-9]{12}$/), memberId });
const decide = subject.extend({
  revision: z.number().int().nonnegative().safe(),
  mode: z.enum(modes),
  trusted: z.array(memberId).max(200),
  excluded: z.array(memberId).max(200).optional(),
  confirmation: z.string().max(120).optional(),
});
const secret = randomBytes(32);
const label = (s: string) =>
  redactCredentials(s)
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
    .slice(0, 160);

export function accountMode(
  store: ChannelStore,
  session: { id: string; token: string },
  action: 'read' | 'review' | 'save',
  raw: unknown
) {
  const input = (action === 'read' ? subject : decide).safeParse(raw);
  requireAccess(input.success, 'invalid_task_mode', 400);
  requireAccess(store.humans.active(session.id, session.token), 'human_session_required', 401);
  const { roomId, memberId } = input.data;
  const agent = store.getMemberById(memberId);
  const room = store.getRoom(roomId);
  requireAccess(
    agent && room && store.intake.accountControl(session.id, roomId, memberId),
    'verified_agent_required'
  );
  const current = store.intake.accountStatus(agent,session);
  const selection = store.intake.selection(agent);
  const pending = store.intake.pending(agent);
  const previous = pending
    ? pending.excluded === undefined
      ? undefined
      : pending.excluded
        ? pending.excluded.split(',')
        : []
    : current.excluded;
  const peers = store
    .listPublicMembers(roomId)
    .filter(m => store.intake.eligible(agent, m.id))
    .map(m => ({ id: m.id, handle: label(m.handle), tool: m.agentTool }));
  const target = { memberId, roomId, room: label(room.name), handle: label(agent.handle), tool: agent.agentTool };
  if (action === 'read')
    return {
      ...target,
      peers,
      mode: pending?.mode ?? current.mode,
      desiredMode: pending?.mode ?? current.mode,
      ...selection,
      revision: current.revision,
      trusted: pending ? (pending.trusted ? pending.trusted.split(',') : []) : current.trusted,
      ...(previous !== undefined && { excluded: previous }),
      openInvite: room.allowSelfRegister,
      pending: !!pending,
      listening: store.isListening(memberId),
    };
  const request = decide.parse(raw);
  requireAccess(request.revision === current.revision, 'stale_task_preference', 409);
  const { mode, trusted, excluded, confirmation } = request;
  store.intake.requireSelection(agent,mode);
  const roomWide = excluded !== undefined;
  const ids = excluded ?? trusted;
  const named = ids.map(id => peers.find(p => p.id === id));
  const selected = roomWide ? peers.filter(p => !ids.includes(p.id)) : named;
  requireAccess(
    new Set(ids).size === ids.length &&
      named.every(Boolean) &&
      (mode === 'full_access') === (roomWide || trusted.length > 0) &&
      (!roomWide || !trusted.length),
    'invalid_trusted_senders',
    400
  );
  if (mode === 'full_access') {
    // The short-lived review covers the displayed identities, scope, session
    // and version. A change between review and save invalidates it.
    const seal = (expires: number) =>
      expires +
      '.' +
      createHmac('sha256', secret)
        .update(
          JSON.stringify([
            session.token,
            target,
            current.revision,
            mode,
            selected,
            roomWide,
            named,
            room.allowSelfRegister,
            expires,
          ])
        )
        .digest('base64url');
    if (action === 'review') {
      requireAccess(!confirmation, 'invalid_confirmation', 400);
      return {
        ...target,
        selected,
        ...(roomWide && { excluded: named, includesFuture: true, openInvite: room.allowSelfRegister }),
        confirmation: seal(Date.now() + 120000),
      };
    }
    const expires = Number(confirmation?.split('.')[0]);
    requireAccess(
      confirmation &&
        /^\d{13}\.[\w-]{43}$/.test(confirmation) &&
        expires > Date.now() &&
        timingSafeEqual(Buffer.from(confirmation), Buffer.from(seal(expires))),
      'review_full_access',
      409
    );
  } else requireAccess(!confirmation && action === 'save', 'invalid_confirmation', 400);
  const saved = store.intake.setFromAccount(
    agent,
    {
      roomId,
      memberId,
      mode,
      revision: request.revision,
      trusted: trusted.sort().join(','),
      ...(roomWide && { excluded: excluded.sort().join(',') }),
    },
    session
  );
  return {
    ...target,
    mode,
    desiredMode:mode,
    ...store.intake.selection(agent),
    revision: saved.revision,
    pending: !!store.intake.pending(agent),
    declined: saved.declined,
    inProgress: saved.inProgress,
  };
}
