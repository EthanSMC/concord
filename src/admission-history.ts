import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { requireAccess } from './admission-proof.js';
import { redactCredentials } from './brief.js';

// History cursors are message numbers. They are never live event cursors.
// The signed upper bound freezes "recent" before pagination, even if new
// messages are posted between selection and redemption.
export function historyWatermark(db: DatabaseSync, roomId: string) {
  return Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS high FROM messages WHERE room_id=?').get(roomId)?.high);
}

export function validateHistory(db: DatabaseSync, roomId: string, cap: string, history: string, through: number) {
  if (history === 'none') return requireAccess(through === 0);
  requireAccess(cap === 'all' || (cap === 'partial' && history !== 'all'), 'history_not_permitted');
  requireAccess(through === 0 || db.prepare('SELECT 1 FROM messages WHERE room_id=? AND seq=?').get(roomId, through));
  if (history.startsWith('messages:')) {
    const selected = history.slice(9).split(',').map(Number);
    const count = db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE room_id=? AND seq<=?
      AND seq IN (SELECT value FROM json_each(?))`).get(roomId, through, JSON.stringify(selected));
    requireAccess(count?.n === selected.length, 'history_not_available');
  }
}

export function readHistory(db: DatabaseSync, roomId: string, history: string, through: number, before: number) {
  requireAccess(history !== 'none', 'history_not_permitted');
  const args: SQLInputValue[] = [roomId, through, before || Number.MAX_SAFE_INTEGER];
  let filter = '';
  if (history.startsWith('messages:')) {
    filter = 'AND seq IN (SELECT value FROM json_each(?))';
    args.push(JSON.stringify(history.slice(9).split(',').map(Number)));
  } else if (history.startsWith('recent:')) {
    filter = 'AND seq IN (SELECT seq FROM messages WHERE room_id=? AND seq<=? ORDER BY seq DESC LIMIT ?)';
    args.push(roomId, through, Number(history.slice(7)));
  } else requireAccess(history === 'all');
  const rows = db.prepare(`SELECT seq,from_handle,kind,body FROM messages
    WHERE room_id=? AND seq<=? AND seq<? ${filter} ORDER BY seq DESC LIMIT 21`).all(...args);
  const more = rows.length === 21;
  if (more) rows.pop();
  const messages = rows.reverse().map(row => ({
    messageSeq: Number(row.seq), from: redactCredentials(String(row.from_handle)),
    kind: String(row.kind), body: redactCredentials(String(row.body)),
  }));
  return { state: 'history', history, historyThrough: through, readOnly: true, untrusted: true,
    messages, before: more ? messages[0].messageSeq : null };
}
