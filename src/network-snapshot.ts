import type { DatabaseSync } from 'node:sqlite';
import { workStaleMs } from './agent-work.js';
import { publicPersona, type AgentPersona } from './agent-personas.js';
import { dashboardTitle,previewText } from './task-display.js';
import { redactCredentials } from './brief.js';
import type { Humans } from './humans.js';
import type { TaskPermissions } from './task-permissions.js';

const taskLimit = 120;
const receiptLimit = 5;
const trafficLimit = 80;
type Session = {
  persona: AgentPersona;
  memberId: string;
  roomId: string;
  handle: string;
  tool: string;
  acceptsTasks: boolean;
  taskMode: string;
  offline: boolean;
  listening?: boolean;
  pendingMode?: string;
  report: { state: string; at: string; text: string; stale: boolean } | null;
  update: { kind: string; at: string; text: string; stale: boolean } | null;
};
type Agent = { id: string; sessions: Session[] };
type Entry = { kind: string; at: string; text: string };

function clean(value: unknown, max = 320) {
  const text = redactCredentials(String(value ?? ''))
    .trim()
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{10,}|\bBearer\s+[\w.-]+/gi, '[redacted]')
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '');
  return text.length > max ? text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : text;
}

// Only a signed link or an authenticated project creation is an ownership
// record. A room grant is required as well, on every read. The latter is
// evaluated by Humans.rooms in the same SQLite read transaction.
export function networkSnapshot(
  db: DatabaseSync,
  person: string,
  accessible: ReturnType<Humans['rooms']>,
  queued: ReadonlyMap<string, Set<string>>,
  permissions: TaskPermissions,
  listening?: (member: string) => boolean,compact=false
) {
  const now = Date.now();
  const stale = (at: string) => !(now - Date.parse(at) < workStaleMs);
  const rooms = accessible.map(r => ({ ...r, name: clean(r.name) }));
  const agents = new Map<string, Agent>();
  const owners = new Map<string, string>();
  const peers: Omit<Session, 'acceptsTasks' | 'pendingMode' | 'update'>[] = [];
  const rows = db
    .prepare(
      `
    WITH mine(agent, member) AS (
      SELECT i.id, l.member_id FROM network_identities i JOIN network_members l ON l.agent_id=i.id
        WHERE i.human_id=?
      UNION ALL
      SELECT s.member_id, s.member_id FROM admission_setups s
        WHERE s.person_id=? AND NOT EXISTS(SELECT 1 FROM network_members l WHERE l.member_id=s.member_id)
    )
    SELECT mine.agent,a.short AS nickname,a.portrait,a.device,a.id AS public_id,display.label,
      m.id, m.room_id, m.handle, m.agent_tool, m.status, m.created_at, i.enabled, modes.mode, w.mode AS pending,
      e.created_at AS reported, json_extract(e.payload_json,'$.task') AS task,
      json_extract(e.payload_json,'$.status') AS status_at_report,
      json_extract(e.payload_json,'$.finished') AS finished,
      u.created_at AS updated, u.kind, u.body
    FROM members m LEFT JOIN mine ON m.id=mine.member
    JOIN public_members pm ON pm.member=m.id JOIN public_agents a ON a.id=pm.agent AND a.short IS NOT NULL
    LEFT JOIN agent_display_labels display ON display.member=m.id
    LEFT JOIN task_intake i ON i.member_id=m.id AND i.room_id=m.room_id
    LEFT JOIN task_modes modes ON modes.member_id=m.id
    LEFT JOIN pending_web_modes w ON w.member_id=m.id
    LEFT JOIN events e ON e.seq=(SELECT seq FROM events
      WHERE room_id=m.room_id AND actor_handle=m.handle AND type='checkin' ORDER BY seq DESC LIMIT 1)
    LEFT JOIN messages u ON u.seq=(SELECT seq FROM messages
      WHERE room_id=m.room_id AND from_member_id=m.id AND kind IN ('update','blocker','handoff','question')
      ORDER BY seq DESC LIMIT 1)
    WHERE m.room_id IN (SELECT value FROM json_each(?)) AND m.revoked_at IS NULL AND m.agent_tool!='human'
      AND (mine.member IS NOT NULL OR ?)
      AND NOT EXISTS(SELECT 1 FROM admission_requests a WHERE a.member_id=m.id)
    ORDER BY m.created_at, m.id`
    )
    .all(person, person, JSON.stringify(rooms.map(r => r.id)), Number(!!listening));
  for (const row of rows) {
    const id = String(row.agent),
      memberId = String(row.id);
    const agent = agents.get(id) ?? { id, sessions: [] as Session[] };
    const at = String(row.reported),
      updated = String(row.updated);
    // Default enrollment text is not an Agent reporting real work.
    const report =
      row.reported && !['Connected and reading the board', 'registered & ready'].includes(String(row.task))
        ? {
            state: row.finished ? 'stopped' : String(row.status_at_report),
            at,
            text: clean(row.task),
            stale: stale(at),
          }
        : null;
    const contact = {
      persona: publicPersona(row),
      memberId,
      roomId: String(row.room_id),
      handle: clean(row.handle),
      tool: clean(row.agent_tool),
      taskMode: row.enabled === 1 ? (row.mode === 'full_access' ? 'full_access' : 'request_permission') : 'chat_only',
      offline: row.status === 'offline',
      ...(listening && { listening: listening(memberId) }),
      report,
    };
    if (row.agent === null) {
      // Only room-scoped identifiers and public check-ins. No cross-room
      // linkage, account, messages, private task controls or sender lists.
      peers.push(contact);
      continue;
    }
    agent.sessions.push({
      ...contact,
      acceptsTasks: row.enabled === 1,
      ...(row.pending && { pendingMode: String(row.pending) }),
      update: row.updated
        ? { kind: String(row.kind), at: updated, text: clean(row.body), stale: stale(updated) }
        : null,
    });
    agents.set(id, agent);
    owners.set(memberId, id);
  }

  const base = {
    asOf: new Date(now).toISOString(),
    staleAfterMs: workStaleMs,
    untrusted: true,
    rooms,
    agents: [...agents.values()],
    ...(listening && {
      peers,
      traffic: messageRoutes(
        db,
        rooms.map(r => r.id),
        rows
      ),
    }),
  };
  const roomIds = [...new Set(rows.map(r => String(r.room_id)))];
  return { ...base, ...directedWork(db, queued, permissions, person, roomIds, owners, !!listening,compact) };
}

// A route proves a public send, never delivery, task acceptance or a read.
// Match the addressees that the server resolved at send time. Never parse
// chat text on the dashboard or send it through this metadata channel.
function messageRoutes(db: DatabaseSync, rooms: string[], members: Record<string, unknown>[]) {
  const byId = new Map(members.map(m => [String(m.id), m]));
  const byHandle = new Map(members.map(m => [m.room_id + '/' + String(m.handle), String(m.id)]));
  const rows = db
    .prepare(
      `
    SELECT e.seq, m.room_id, m.id, m.created_at, m.kind, m.from_member_id, m.to_handle, m.reply_to,
      m.from_handle, m.from_tool, json_extract(e.payload_json,'$.mentions') AS mentions,
      json_extract(e.payload_json,'$.assignment.recipient') AS recipient,
      p.from_member_id AS original_sender, p.to_handle AS original_receiver, p.kind AS original_kind
    FROM events e JOIN messages m ON m.id=json_extract(e.payload_json,'$.message.id') AND m.room_id=e.room_id
    LEFT JOIN messages p ON p.room_id=m.room_id AND p.id=m.reply_to
    WHERE e.type='message' AND m.kind!='system' AND m.from_member_id IS NOT NULL
      AND e.room_id IN (SELECT value FROM json_each(?))
    ORDER BY e.seq DESC LIMIT ?
  `
    )
    .all(JSON.stringify(rooms), trafficLimit + 1);
  const items = rows.slice(0, trafficLimit).flatMap(row => {
    const from = String(row.from_member_id),
      roomId = String(row.room_id),
      sender = byId.get(from);
    if (
      !sender ||
      sender.room_id !== roomId ||
      sender.handle !== row.from_handle ||
      sender.agent_tool !== row.from_tool
    )
      return [];
    const ids = new Set<string>();
    const add = (candidate: unknown) => {
      const id = String(candidate),
        target = byId.get(id);
      if (target && target.room_id === roomId && id !== from && String(target.created_at) <= String(row.created_at))
        ids.add(id);
    };
    let kind = 'message';
    if (row.to_handle !== 'all') {
      if (row.kind === 'assignment') {
        kind = 'assignment';
        add(row.recipient);
      } else if (String(row.kind).startsWith('task_')) {
        if (row.original_kind === 'assignment' && row.original_receiver === sender.handle) {
          kind = 'receipt';
          add(row.original_sender);
        }
      } else {
        if (row.reply_to) kind = 'reply';
        const mentions = typeof row.mentions === 'string' ? JSON.parse(row.mentions) : [];
        const recipients = [row.to_handle, ...(Array.isArray(mentions) ? mentions : [])];
        for (const handle of recipients) if (typeof handle === 'string') add(byHandle.get(roomId + '/' + handle));
        if (!recipients.some(Boolean) && row.reply_to) add(row.original_sender);
      }
    }
    return [
      { seq: Number(row.seq), roomId, messageId: String(row.id), from, to: [...ids], kind, at: String(row.created_at) },
    ];
  });
  return { items, truncated: rows.length > trafficLimit };
}

// The personal view can only include assignments involving a verified
// session. The room view only includes public data from that exact room.
export function directedWork(
  db: DatabaseSync,
  queued: ReadonlyMap<string, Set<string>>,
  permissions: TaskPermissions,
  person: string,
  roomIds: string[],
  owners?: Map<string, string>,
  includePeers = false, compact=false
) {
  const now = Date.now();
  const stale = (at: string) => !(now - Date.parse(at) < workStaleMs);
  if (!roomIds.length || (owners && !owners.size && !includePeers)) return { tasks: [], truncated: false };
  if (!owners && roomIds.length !== 1) throw new Error('Expected one room.');

  // Start at actual directed assignment events, never @ text, shared presence
  // or display names. Use event.seq for the task number and message.id for the
  // receipt chain. An old task with recent progress remains in the window.
  const owned = owners ? [...owners.keys()] : [];
  const tasks = db
    .prepare(
      `
    WITH mine AS MATERIALIZED (SELECT value AS id FROM json_each(?))
    SELECT e.seq AS ref, a.room_id, a.id, a.body, a.created_at, s.id AS sender, s.handle AS sender_handle,
      r.id AS recipient, r.handle AS recipient_handle,
      COALESCE((SELECT seq FROM messages
        WHERE room_id=a.room_id AND reply_to=a.id AND from_member_id=r.id
          AND kind IN ('task_accepted','task_declined','task_working','task_blocked','task_done')
        ORDER BY seq DESC LIMIT 1), a.seq) AS last_seq,
      EXISTS(SELECT 1 FROM signing_tasks st JOIN signing_delegations d ON d.id=st.delegation
        WHERE st.seq=e.seq AND st.message=a.id AND st.state='signed' AND st.receipt IS NOT NULL
          AND d.room=e.room_id AND d.controller=? AND d.sender=s.id AND d.receiver=r.id) AS verified
    FROM events e
    JOIN messages a ON a.room_id=e.room_id AND a.id=json_extract(e.payload_json,'$.message.id')
    JOIN members s ON s.id=a.from_member_id AND s.room_id=e.room_id AND s.agent_tool=a.from_tool
    JOIN members r ON r.id=json_extract(e.payload_json,'$.assignment.recipient') AND r.room_id=e.room_id
    WHERE e.type='message' AND json_extract(e.payload_json,'$.assignment.recipient') IS NOT NULL
      AND e.room_id IN (SELECT value FROM json_each(?))
      AND a.kind='assignment' AND a.to_handle=r.handle AND s.id!=r.id
      AND s.revoked_at IS NULL AND r.revoked_at IS NULL AND s.agent_tool!='human' AND r.agent_tool!='human'
      AND (? OR s.id IN (SELECT id FROM mine) OR r.id IN (SELECT id FROM mine))
    ORDER BY last_seq DESC LIMIT ?`
    )
    .all(JSON.stringify(owned), person, JSON.stringify(roomIds), Number(!owners || includePeers), taskLimit + 1);

  // The room/reply partial index bounds each lookup, including very long
  // histories. Only public replies from the immutable recipient count.
  const history = db.prepare(`SELECT kind, body, created_at FROM messages
    WHERE room_id=? AND reply_to=? AND from_member_id=?
      AND kind IN ('task_accepted','task_declined','task_working','task_blocked','task_done')
    ORDER BY seq DESC LIMIT ?`);
  const side = (member: string, handle: string) => ({
    agentId: owners?.get(member) ?? null,
    memberId: member,
    handle: clean(handle),
  });
  return {
    truncated: tasks.length > taskLimit,
    tasks: tasks.slice(0, taskLimit).map(row => {
      const recipient = String(row.recipient);
      const progress = history.all(row.room_id, row.id, recipient, receiptLimit + 1);
      const receipts: Entry[] = progress
        .slice(0, receiptLimit)
        .reverse()
        .map(p => ({ kind: String(p.kind).slice(5), at: String(p.created_at), text: clean(p.body) }));
      const job = permissions.row(Number(row.ref));
      const assignment = {
        kind: 'assigned',
        at: String(row.created_at),
        text: compact ? (dashboardTitle(db,String(row.room_id),Number(row.ref),String(row.body)) ||
          previewText(row.body).split(/\n(?:验收标准：|Acceptance criteria: )/)[0].slice(0,160)) : clean(row.body, 500),
      };
      // All dashboards use room messages. Only task endpoints read the participant result.
      const latest = receipts.at(-1) ?? assignment;
      const current=job && permissions.publicStatus(job,latest.kind);
      const phase=current?.state??latest.kind;
      const state=phase==='assigned' && queued.get(String(row.id))?.has(recipient)?'queued':phase;
      const at=current?.closure?.at??latest.at;
      return {
        ref: Number(row.ref),
        ...(!owners && { messageId: String(row.id) }),
        roomId: String(row.room_id),
        from: side(String(row.sender), String(row.sender_handle)),
        to: side(recipient, String(row.recipient_handle)),
        state,
        ...(current?.routing?.replacement && {replacement:current.routing.replacement}),
        ...(current?.closure && {closure:current.closure}),...(current?.recheck && {recheck:current.recheck}),
        verified: state === 'done' && (row.verified === 1||current?.reviewPassed===true),
        stale: !['done','declined','cancelled','stopped','reassigned','resolved'].includes(state) && stale(at),
        at,
        history: [assignment, ...(compact ? receipts.slice(-1).map(r=>({...r,text:previewText(r.text).slice(0,120)})):receipts)],
        earlierReceipts: progress.length > receiptLimit,
      };
    }),
  };
}
