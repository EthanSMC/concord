import type { DatabaseSync } from 'node:sqlite';
import type { Member, Message } from './types.js';

// A conservative hint for a listener that also works from the board. Never
// turn an ordinary update into a public reply, an approval or task progress.
const windowMs = 15 * 60_000;

function workId(text: string, recipient: string) {
  for (const match of text.matchAll(/[@＠]([\p{L}\p{M}\p{N}._/-]+)/gu)) {
    if (match[1].normalize('NFC').toLowerCase().replace(/\.+$/, '') !== recipient) return;
  }
  // Require a ticket (ABC-123) or a mixed-case run identifier (Q-a1B2c3D4).
  // Handles, a bare #number, URLs, versions and common words are not evidence.
  const ids = new Set<string>();
  for (const [token, suffix] of text.matchAll(/(?<![\w@＠./-])[A-Z][A-Z0-9]{0,15}-([A-Za-z0-9]{2,32})(?![\w/-])/g)) {
    if (/^[1-9]\d{1,9}$/.test(suffix) ||
        (suffix.length >= 8 && /[a-z]/.test(suffix) && /[A-Z]/.test(suffix) && /\d/.test(suffix))) ids.add(token);
  }
  if (ids.size === 1) return [...ids][0];
}

export function matchingUpdate(db: DatabaseSync, me: Member, question: Message): string | undefined {
  if (question.kind !== 'question' || me.agentTool === 'human' || !question.fromMemberId ||
      question.toHandle !== me.handle || !workId(question.body, me.handle)) return;
  const time = Date.parse(question.createdAt);
  // Replay the pair in message order so two consecutive exchanges may use
  // the same ticket. Never guess which of several open questions was answered.
  const rows = db.prepare(
    'SELECT id, from_member_id, body, reply_to, created_at FROM messages WHERE room_id=? AND created_at BETWEEN ? AND ? AND (' +
    " (from_member_id=? AND to_handle=? AND kind='question' AND reply_to IS NULL) OR" +
    " (from_member_id=? AND (reply_to IS NOT NULL OR (kind='update' AND to_handle=?)))) ORDER BY seq LIMIT 101"
  ).all(me.roomId, new Date(time - windowMs).toISOString(), new Date(time + windowMs).toISOString(),
    question.fromMemberId, me.handle, me.id, question.fromHandle);
  if (rows.length > 100) return;
  const open = new Map<string, { work?: string; time: number }>();
  for (const row of rows) {
    const id = String(row.id);
    const at = Date.parse(String(row.created_at));
    for (const [key, item] of open) if (at - item.time > windowMs) open.delete(key);
    if (row.from_member_id === question.fromMemberId) {
      open.set(id, { work: workId(String(row.body), me.handle), time: at });
    } else if (row.reply_to) {
      open.delete(String(row.reply_to));
    } else if (open.size === 1 && !/[?？]/.test(String(row.body))) {
      const [key, item] = [...open][0];
      if (item.work && item.work === workId(String(row.body), question.fromHandle)) {
        if (key === question.id) return id;
        open.delete(key);
      }
    }
  }
}
