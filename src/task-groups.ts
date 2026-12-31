import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { InputError } from './hosted.js';
import type { Member } from './types.js';

// An optional public label. Never derive this from the private owner request,
// project path, thread ID, plan journal key or the text on a task card.
export const taskGroup = z.strictObject({
  id: z.uuidv4(),
  title: z.string().trim().min(1).max(80).refine(s =>
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>@\\]|:\/\/|(?:^|\s)[~/]|(?:[a-z]:\/)|(?:cadm|cjoin|cc|chuman|clogin|cbrowser|cnet|room|msg|mem|it|ses)_[\w-]{6,}|(?:gh[pousr]_|github_pat_|sk-)[\w-]{10,}|(?:token|cookie|password|authorization|api[_ -]?key|secret)\s*[:=]|PRIVATE KEY|[a-z0-9_-]{32,}/iu.test(s.normalize('NFKC'))),
});
export type TaskGroup = z.infer<typeof taskGroup>;

export function groupInput(raw:unknown, inherited=false) {
  if (raw===undefined) return;
  const parsed=taskGroup.safeParse(raw);
  if (inherited || !parsed.success) {
    throw new InputError('Only new work may specify a group. Use a UUID and a safe public title up to 80 characters.');
  }
  return parsed.data;
}

export class TaskGroups {
  constructor(private readonly db:DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_groups (
        id TEXT PRIMARY KEY, room TEXT NOT NULL REFERENCES rooms(id),
        owner TEXT NOT NULL REFERENCES members(id), title TEXT NOT NULL, repo TEXT
      );
      CREATE TABLE IF NOT EXISTS grouped_tasks (
        seq INTEGER PRIMARY KEY REFERENCES task_permissions(seq) ON DELETE CASCADE,
        group_id TEXT NOT NULL REFERENCES task_groups(id)
      );
    `);
  }

  // The client-provided UUID has no authority, even if another member reuses it.
  private id(m:Member, group:TaskGroup) {
    return createHash('sha256').update(JSON.stringify([m.roomId,m.id,group.id])).digest('hex');
  }

  // Called only in the transaction admitting or dispatching work.
  register(m:Member, group:TaskGroup, repo:string|null) {
    const id=this.id(m,group);
    this.db.prepare('INSERT OR IGNORE INTO task_groups(id,room,owner,title,repo) VALUES(?,?,?,?,?)')
      .run(id,m.roomId,m.id,group.title,repo);
    const row=this.db.prepare('SELECT title,repo FROM task_groups WHERE id=? AND room=? AND owner=?').get(id,m.roomId,m.id);
    if (!row || row.title!==group.title || row.repo!==repo) throw new InputError('This group is bound to another goal or repository.');
    return id;
  }

  link(seq:number,m:Member,group:TaskGroup|undefined,repo:string|null,source:number|null) {
    if (source!==null) {
      // The sender chain or same-recipient repair has already been validated.
      this.db.prepare(`INSERT INTO grouped_tasks(seq,group_id)
        SELECT ?,gt.group_id FROM grouped_tasks gt JOIN task_groups g ON gt.group_id=g.id
        WHERE gt.seq=? AND g.room=? AND g.repo IS ?`).run(seq,source,m.roomId,repo);
    } else if (group) {
      this.db.prepare('INSERT INTO grouped_tasks(seq,group_id) VALUES(?,?)').run(seq,this.register(m,group,repo));
    }
  }

  checkReplay(seq:number,m:Member,group:TaskGroup|undefined,inherited:boolean) {
    if (inherited) return;
    const existing=this.forTask(m.roomId,seq);
    if (existing?.id !== (group && this.id(m,group)) || existing?.title!==group?.title)
      throw new InputError('This request ID already belongs to a different task group.');
  }

  forTask(room:string,seq:number) {
    return this.db.prepare(`SELECT g.id,g.title,g.owner AS ownerId,m.handle AS ownerHandle
      FROM grouped_tasks t JOIN task_groups g ON g.id=t.group_id JOIN members m ON m.id=g.owner AND m.room_id=g.room
      WHERE g.room=? AND t.seq=?`).get(room,seq);
  }

  forTicket(room:string,sender:string,ticket:string) {
    return this.db.prepare(`SELECT g.id,g.title,g.owner AS ownerId,m.handle AS ownerHandle
      FROM task_groups g JOIN members m ON m.id=g.owner AND m.room_id=g.room
      WHERE g.room=? AND g.owner=? AND g.id=?`).get(room,sender,ticket);
  }
}
