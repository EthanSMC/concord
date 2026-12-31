// Offline, one-time operator migration. Only after a verified backup, with
// writes stopped. No token, room endpoint or public installer accepts this.
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { installAgentPersonas } from './agent-personas.js';
import { installTaskTitles, previewText, titleKey } from './task-display.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const seed = z.strictObject({
  room: digest,
  agents: z.array(z.strictObject({
    fingerprint:digest, portrait:z.number().int().min(0).max(9999),
    label:z.string().regex(/^[a-zA-Z0-9_-]{1,24}$/).optional(),
  })).min(1).max(1000),
  titles:z.array(z.strictObject({
    seq:z.number().int().positive().safe(), fingerprint:digest, preview:digest,
    title:z.string().min(1).max(80).refine(s=>previewText(s)===s && !/[<>\p{C}\p{Zl}\p{Zp}]/u.test(s)),
  })).max(10000),
});
export const displayDigest=(...parts:string[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
function verified(ok:unknown):asserts ok {
  if(!ok) throw Error('Unverified room display data.');
}

export function importRoomDisplay(db:DatabaseSync,input:unknown) {
  const parsed=seed.safeParse(input);
  verified(parsed.success);
  const {room, agents, titles}=parsed.data;
  db.exec('BEGIN IMMEDIATE');
  try {
    const matches=db.prepare('SELECT id,name,repo_url FROM rooms').all().filter(
      r=>displayDigest(String(r.id),String(r.name),String(r.repo_url??''))===room);
    verified(matches.length===1);
    const id=String(matches[0].id);
    const members=new Map(db.prepare(`SELECT id,handle FROM members WHERE room_id=?
      AND revoked_at IS NULL AND agent_tool!='human'`).all(id)
      .map(m=>[displayDigest(id,String(m.id),String(m.handle)),String(m.id)]));
    const slots=agents.map(a=>{
      const member=members.get(a.fingerprint);
      verified(member);
      return {member,portrait:a.portrait,label:a.label};
    });
    verified(new Set(slots.map(m=>m.member)).size===slots.length);
    verified(new Set(slots.map(m=>m.portrait)).size===slots.length);
    verified(new Set(titles.map(t=>t.seq)).size===titles.length);
    installAgentPersonas(db,slots);
    installTaskTitles(db);
    const original=db.prepare(`SELECT json_extract(payload_json,'$.message.body') AS goal FROM events
      WHERE seq=? AND room_id=? AND type='message'
        AND json_extract(payload_json,'$.message.kind')='assignment'
        AND json_extract(payload_json,'$.assignment.recipient') IS NOT NULL`);
    const save=db.prepare('INSERT INTO task_display_titles(seq,room,fingerprint,title) VALUES(?,?,?,?)');
    for(const {seq,fingerprint,preview,title} of titles) {
      const goal=original.get(seq,id)?.goal;
      verified(typeof goal==='string' && titleKey(id,seq,goal)===fingerprint &&
        titleKey(id,seq,previewText(goal))===preview);
      save.run(seq,id,fingerprint,title);
    }
    db.exec('COMMIT');
    return {members:slots.length,titles:titles.length};
  } catch(e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
