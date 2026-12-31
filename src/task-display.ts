import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Message } from './types.js';

// Only the text that room readers can already see is eligible. In older
// histories a goal may still include a private transfer reference or a path.
export function previewText(raw:unknown) {
  if(typeof raw!=='string') return '';
  return raw.normalize('NFC')
    .replace(/[\p{Cf}\u0000-\u0008\u000b-\u001f\u007f]/gu,'')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,'[已隐藏]')
    .replace(/(?:https?|ssh|file|ftp):\/\/[^\s，。；、）】》]+|(?:^|\s)git@[^:\s]+:[^\s]+/gi,'[链接已隐藏]')
    .replace(/(?:[a-z]:[\\/]|(?:~|\/(?:Users|home|private|tmp|var|opt))\/|\.concord[\\/])[^\s，。；、）】》]+/gi,'[路径已隐藏]')
    .replace(/(?:cadm|cjoin|cc|cbrowser|chuman|clogin|cnet|member|mem|msg|room|person|sess?|ticket|oc|req|agent|it)_[a-z0-9_-]{8,}|(?:gh[pousr]_|github_pat_|sk-)[a-z0-9_-]{8,}/gi,'[已隐藏]')
    .replace(/(?:bearer|(?:cookie|token|api[_ -]?key|secret|password|authorization|密钥|验证码|配对码|指纹)\s*[:=：])\s*[^\s，。；、]+/gi,'[已隐藏]')
    .replace(/\b(?:[a-f0-9]{8}(?:-[\da-f]{4}){3}-[a-f0-9]{12}|[a-z0-9_+/=-]{32,}|(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?|\d{6})\b/gi,'[已隐藏]')
    .trim().slice(0,2000);
}

export function titleKey(room:string,seq:number,publicGoal:string) {
  return createHash('sha256').update(JSON.stringify([room,seq,publicGoal])).digest('hex');
}

// Optional, operator-reviewed captions. There is no room write endpoint.
// Keep the title tied to the exact unedited original as well as its room
// and number. A changed path must invalidate it even if redaction is equal.
export function installTaskTitles(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS task_display_titles (
    seq INTEGER PRIMARY KEY REFERENCES events(seq) ON DELETE CASCADE,
    room TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL, title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 80)
  )`);
}

export function excerpt(goal:string) {
  const text = goal.split(/\n(?:验收标准：|Acceptance criteria: )/)[0].trim();
  if (Array.from(text).length<=42) return;
  const lead = text.split(/[。！？\n]|[.!?]\s/).map(s=>s.trim()).find(s=>s.length>=6) || text;
  const chars = Array.from(lead);
  return chars.length<=42 ? lead : chars.slice(0,40).join('').trimEnd()+'…';
}

export function dashboardMessage(m:Message) {
  return {...m,body:previewText(m.body),relatedScopes:[]};
}

export function dashboardTitle(db:DatabaseSync,room:string,seq:number,original:string) {
  const row=db.prepare('SELECT title FROM task_display_titles WHERE room=? AND seq=? AND fingerprint=?')
    .get(room,seq,titleKey(room,seq,original));
  return previewText(row?.title) || excerpt(previewText(original));
}
