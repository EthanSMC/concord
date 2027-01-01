import type { TaskPermissions } from './task-permissions.js';
import type { DatabaseSync } from 'node:sqlite';
import type { Claim, PublicMember } from './types.js';
import { redactCredentials } from './brief.js';
import { InputError } from './hosted.js';

// An idle default on a new member is not evidence of a check-in. Heartbeats
// and listener waits never change the timestamps below.
export const workStaleMs = 30 * 60 * 1000;
const clean = (text: unknown, limit = 320) => {
  const s = redactCredentials(String(text ?? '')).trim();
  return s.length > limit ? s.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : s;
};

type Job = {
  ref: number; state: string;
  title: string; at: string; detail: string;
};

export function agentWork(db: DatabaseSync, roomId: string, members: PublicMember[], claims: Claim[],
  queued: ReadonlyMap<string, Set<string>>, filter?: string, permissions?:TaskPermissions) {
  if (filter !== undefined && (!filter.trim() || filter.length > 160)) {
    throw new InputError('Specify an agent handle or member ID.');
  }
  const target = filter?.trim().replace(/^@/, '').toLowerCase();
  const selected = members.filter(m => m.roomId === roomId && m.agentTool !== 'human' && !m.revokedAt &&
    (target === undefined || m.id === target || m.handle.toLowerCase() === target));
  const now = Date.now();
  const jobs = new Map<string, Job[]>();
  // Resolve progress by immutable recipient and reply ID, even if the
  // assignment has fallen out of the normal chat or kanban page. Keep a
  // pending task separate from work that was actually started.
  const assignments = db.prepare(`
    WITH work AS (
      SELECT e.seq AS ref, json_extract(e.payload_json,'$.assignment.recipient') AS recipient,
        m.id, m.body AS title, p.kind, p.body AS detail, COALESCE(p.created_at,m.created_at) AS at,
        ROW_NUMBER() OVER (
          PARTITION BY json_extract(e.payload_json,'$.assignment.recipient'), (p.kind IS NULL)
          ORDER BY (p.kind IN ('task_working','task_accepted')) DESC, COALESCE(p.seq,m.seq) DESC
        ) AS position
      FROM events e
      JOIN messages m ON m.room_id=e.room_id AND m.id=json_extract(e.payload_json,'$.message.id')
      LEFT JOIN messages p ON p.seq=(
        SELECT seq FROM messages
        WHERE room_id=e.room_id AND reply_to=m.id
          AND from_member_id=json_extract(e.payload_json,'$.assignment.recipient')
          AND kind IN ('task_accepted','task_declined','task_working','task_blocked','task_done')
        ORDER BY seq DESC LIMIT 1
      )
      WHERE e.room_id=? AND e.type='message' AND m.kind='assignment'
        AND json_extract(e.payload_json,'$.assignment.recipient') IS NOT NULL
        AND (? IS NULL OR json_extract(e.payload_json,'$.assignment.recipient')=?)
    )
    SELECT * FROM work WHERE position=1`).all(roomId, target == null ? null : selected[0]?.id ?? '',
      target == null ? null : selected[0]?.id ?? '');
  for (const row of assignments) {
    const recipient = String(row.recipient);
    const latest = row.kind === 'task_accepted' ? 'accepted' : row.kind === 'task_declined' ? 'declined'
      : row.kind === 'task_working' ? 'working' : row.kind === 'task_blocked' ? 'blocked'
      : row.kind === 'task_done' ? 'done' : queued.get(String(row.id))?.has(recipient) ? 'queued' : 'assigned';
    const rule=permissions?.row(Number(row.ref));
    const current=rule&&permissions?.publicStatus(rule,latest);
    const state=current?.state??latest;
    const entries = jobs.get(recipient) ?? [];
    entries.push({ ref: Number(row.ref), state, title: clean(row.title), at:current?.closure?.at??String(row.at), detail:clean(current?.closure?.summary??row.detail) });
    jobs.set(recipient, entries);
  }

  const lastCheckin = db.prepare(`SELECT created_at, json_extract(payload_json, '$.finished') AS finished FROM events
    WHERE room_id=? AND actor_handle=? AND type='checkin' ORDER BY seq DESC LIMIT 1`);
  const lastUpdate = db.prepare(`SELECT seq, created_at, kind, body FROM messages
    WHERE room_id=? AND from_member_id=? AND kind IN ('update','blocker','handoff','question')
    ORDER BY seq DESC LIMIT 1`);
  const agents = selected.map(m => {
    const checkin = lastCheckin.get(roomId, m.handle);
    const update = lastUpdate.get(roomId, m.id);
    const files = claims.filter(c => c.memberId === m.id && c.roomId === roomId &&
      !c.releasedAt && Date.parse(c.expiresAt) > now).map(c => ({
        scope: redactCredentials(c.scope), intent: clean(c.intent), expiresAt: c.expiresAt,
      }));
    const tasks = jobs.get(m.id) ?? [];
    const waiting = tasks.find(a => a.state === 'assigned' || a.state === 'queued' || a.state === 'waiting');
    const progress = tasks.find(a => a !== waiting);
    const at = checkin ? String(checkin.created_at) : null;
    const report = at ? {
      state: m.status === 'offline' ? (checkin?.finished ? 'stopped' : 'last_report') : m.status,
      source: 'checkin', at, title: clean(m.task),
    } : null;
    let work: { state: string; source: string; at: string | null; title: string; ref?: number; reason?: string } =
      report || { state: 'unreported', source: 'none', at: null, title: '' };
    if (progress && m.status !== 'offline' && (!at || progress.at >= at)) {
      work = { state: progress.state, source: 'task', at: progress.at, title: progress.title,
        ref: progress.ref, ...(progress.state === 'blocked' && { reason: progress.detail }) };
    }
    if (waiting && ['unreported', 'idle', 'done', 'declined','resolved','reassigned','cancelled','stopped'].includes(work.state) && (!work.at || waiting.at >= work.at)) {
      work = { state: waiting.state, source: 'assignment', at: waiting.at, title: waiting.title, ref: waiting.ref };
    }
    return {
      id: m.id, handle: m.handle, tool: m.agentTool, branch: m.branch ? clean(m.branch, 256) : null,
      ...(m.persona && {persona:m.persona}),
      acceptsTasks: m.acceptsTasks === true, taskMode:m.taskMode,
      work: { ...work, stale: !!work.at && now - Date.parse(work.at) >= workStaleMs },
      contact: { listening: !!m.listeningForMentions, offline: m.status === 'offline', lastSeenAt: m.lastSeenAt },
      claims: files, tasks,
      update: update ? { seq: Number(update.seq), kind: String(update.kind), at: String(update.created_at),
        text: clean(update.body) } : null,
    };
  });
  return { asOf: new Date(now).toISOString(), staleAfterMs: workStaleMs, untrusted: true, agents };
}
