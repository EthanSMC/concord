import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { InputError } from './hosted.js';
import type { admissionNotice } from './cloud-admission.js';
import type { Member } from './types.js';
import type { TaskPermissions } from './task-permissions.js';

export const briefSections = ['blockers', 'tasks', 'claims', 'decisions'] as const;
type Section = typeof briefSections[number];
export type BriefQuery = { section?: string; before?: string; ref?: string };
export const briefBudget = 2048;

type Entry = { ref: string; [field: string]: string | string[] | boolean };
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// All free text comes from room participants. Only project the fields used by
// this view. Neither registration data nor a chat/event history is fetched.
export function redactCredentials(value: string) {
  return value.replace(/(?:cadm|cjoin|cc|chuman|clogin|cbrowser|cnet)_[\w-]{12,}|#local=[\w-]+/gi, '[redacted]');
}
const clean = redactCredentials;

// Measure escaped UTF-8, including JSON control escapes. Never show part of a
// path as if it were a real claim. Full details require a deliberate ref read.
function preview(row: Entry): Entry {
  const result: Entry = { ref: row.ref };
  for (const [key, value] of Object.entries(row)) {
    if (Array.isArray(value)) {
      if (bytes(value) <= 96) result[key] = value;
      else result.truncated = true;
      continue;
    }
    const max = ['goal', 'reason', 'text', 'scope'].includes(key) ? 112 : 58;
    if (typeof value !== 'string' || bytes(value) <= max) {
      result[key] = value;
      continue;
    }
    result.truncated = true;
    if (key === 'scope' || key === 'assignedBy' || key === 'heldBy') continue;
    let short = '';
    for (const char of value) {
      if (bytes(short + char + '…') > max) break;
      short += char;
    }
    result[key] = short + '…';
  }
  return result;
}

function sectionRows(db: DatabaseSync, member: Member, section: Section, now: string, q: BriefQuery, permissions?:TaskPermissions): Entry[] {
  const { roomId } = member;
  const reference = q.ref ?? q.before;
  // Read a lookahead row, including when every entry is unusually short.
  const limit = q.ref ? 1 : 33;
  if (section === 'tasks' || section === 'blockers') {
    if (reference !== undefined && (!/^[1-9]\d*$/.test(reference) || !Number.isSafeInteger(Number(reference)))) {
      throw new InputError('Use an assignment event number from the brief.');
    }
    // Resolve progress exactly as the task board does, before pagination.
    // A newer unrelated assignment or a forged chat reply cannot hide work.
    const rows = db.prepare(`
      SELECT e.seq, m.from_handle, m.body, m.related_scopes_json, p.kind, p.body AS reason,
             p.related_scopes_json AS progress_scopes
      FROM events e
      JOIN messages m ON m.room_id=e.room_id AND m.id=json_extract(e.payload_json,'$.message.id')
      LEFT JOIN messages p ON p.seq=(
        SELECT seq FROM messages WHERE room_id=e.room_id AND from_member_id=? AND reply_to=m.id
          AND kind IN ('task_accepted', 'task_declined', 'task_working', 'task_blocked', 'task_done') ORDER BY seq DESC LIMIT 1
      )
      WHERE e.room_id=? AND e.type='message' AND e.seq ${q.ref ? '=' : '<'} ?
        AND json_extract(e.payload_json, '$.assignment.recipient') IS NOT NULL
        AND json_extract(e.payload_json, '$.assignment.recipient')=? AND m.kind='assignment'
        AND NOT EXISTS(SELECT 1 FROM task_permissions p2 WHERE p2.seq=e.seq AND p2.state='closed')
        AND ${section === 'blockers' ? "p.kind='task_blocked'" : "(p.kind IS NULL OR p.kind IN ('task_accepted','task_working'))"}
      ORDER BY e.seq DESC LIMIT ?`).all(member.id, roomId, Number(reference ?? Number.MAX_SAFE_INTEGER), member.id, limit);
    return rows.map(row => {
      const record=permissions?.row(Number(row.seq));
      const own=record && record.receiver===member.id && permissions!.canRead(record);
      return {
      ref: String(row.seq), status: String(row.kind ?? 'pending'), goal: clean(String(own?record.goal:row.body)),
      ...(record && {permission:permissions!.state(record)}),
      assignedTo: member.id, assignedBy: clean(String(row.from_handle)),
      ...(section === 'blockers' && { reason: clean(String(own?record.result??row.reason:row.reason)) }),
      scopes: (JSON.parse(String(own?record.files:row.progress_scopes ?? row.related_scopes_json)) as string[]).map(clean),
    };});
  }
  const claims = section === 'claims';
  if (reference !== undefined && !(claims ? /^clm_[a-f0-9]+$/ : /^dec_[a-f0-9]+$/).test(reference)) {
    throw new InputError('Use a reference from the selected section.');
  }
  // created_at + id stays stable across renewal, expiry and tied timestamps.
  const table = claims ? 'claims' : 'decisions';
  const args: SQLInputValue[] = [roomId];
  let cursor = '';
  if (q.before) {
    cursor = `AND (r.created_at, r.id) < (SELECT created_at, id FROM ${table} WHERE room_id=? AND id=?)`;
    args.push(roomId, q.before);
  } else if (q.ref) {
    cursor = 'AND r.id=?';
    args.push(q.ref);
  }
  const tail = `ORDER BY r.created_at DESC, r.id DESC LIMIT ?`;
  if (claims) {
    const rows = db.prepare(`SELECT r.id, r.scope, r.expires_at, r.intent, m.handle, m.id AS member_id
      FROM claims r JOIN members m ON m.id=r.member_id AND m.room_id=r.room_id
      WHERE r.room_id=? ${cursor} AND r.released_at IS NULL AND r.expires_at>? AND m.revoked_at IS NULL
      ${tail}`).all(...args, now, limit);
    return rows.map(row => ({
      ref: String(row.id), scope: clean(String(row.scope)), heldBy: clean(String(row.handle)),
      memberId: String(row.member_id), expiresAt: String(row.expires_at),
      intent: clean(String(row.intent)),
    }));
  }
  const rows = db.prepare(`SELECT r.id, r.status, r.title, r.decision, r.scopes_json
    FROM decisions r WHERE r.room_id=? ${cursor} AND r.status!='superseded' ${tail}`).all(...args, limit);
  return rows.map(row => ({
    ref: String(row.id), status: String(row.status), title: clean(String(row.title)), text: clean(String(row.decision)),
    scopes: (JSON.parse(String(row.scopes_json)) as string[]).map(clean),
  }));
}

export function readBrief(db: DatabaseSync, member: Member, latestSeq: number, query: BriefQuery = {},
  notice?: ReturnType<typeof admissionNotice>, permissions?:TaskPermissions) {
  if (member.agentTool === 'human' || member.revokedAt) throw new InputError('An agent session is required.');
  const { section, before, ref } = query;
  if ((section !== undefined && !briefSections.some(s => s === section)) ||
      ((before !== undefined || ref !== undefined) && !section) || (before !== undefined && ref !== undefined)) {
    throw new InputError('Use one section and either before or ref. Omit all three for the summary.');
  }
  const asOf = new Date().toISOString();
  const chat = db.prepare(`SELECT seq FROM messages WHERE room_id=?
    AND kind IN ('update','question','handoff','blocker') ORDER BY seq DESC LIMIT 1`).get(member.roomId);
  const base = {
    ...(notice && { pendingAdmissions: notice }),
    roomId: member.roomId, self: { id: member.id, handle: clean(member.handle), status: member.status },
    latestSeq, asOf, untrusted: true,
    // A hint to check for changes that exist only in conversation. Never
    // substitute this message number for the event cursor used by wait.
    omittedChatThrough: chat ? Number(chat.seq) : null,
  };
  const sections = briefSections.filter(s => !section || section === s);
  if (ref !== undefined) {
    const item = sectionRows(db, member, sections[0], asOf, query, permissions)[0];
    return item ? { ...base, section, item } : null;
  }

  const items: Record<string, Entry[]> = {};
  const more: Record<string, string> = {};
  const brief = { ...base, items, more };
  const pending = sections.map(name => {
    items[name] = [];
    const rows = sectionRows(db, member, name, asOf, query, permissions);
    return { name, rows, pos: 0 };
  });
  // Reserve one actual reference per non-empty section before distributing
  // the remaining bytes. A crowded page can never skip its first claim.
  for (const { name, rows } of pending) {
    if (!rows.length) continue;
    items[name].push({ ref: rows[0].ref, truncated: true });
    if (rows.length > 1) more[name] = rows[0].ref;
  }
  let advanced = true;
  while (advanced) {
    advanced = false;
    for (const slot of pending) {
      const { name, rows, pos } = slot;
      if (pos >= rows.length || pos >= 32) continue;
      const previous = more[name];
      const bucket = items[name];
      const prior = bucket[pos];
      bucket[pos] = preview(rows[pos]);
      if (pos + 1 === rows.length) delete more[name];
      else more[name] = rows[pos].ref;
      if (bytes(brief) > briefBudget) {
        if (prior) bucket[pos] = prior;
        else bucket.pop();
        if (previous) more[name] = previous;
        else delete more[name];
        if (pos > 0) continue;
      }
      advanced = true;
      slot.pos++;
    }
  }
  return brief;
}
