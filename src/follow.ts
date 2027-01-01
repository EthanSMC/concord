import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { checkSignature, parse, requireAccess } from './admission-proof.js';
import type { ChannelStore } from './store.js';
import type { Member } from './types.js';

const packet = z.strictObject({
  action: z.enum(['on', 'off', 'status', 'pull', 'leave', 'begin', 'unsent', 'steered', 'queued', 'read', 'reported']),
  service: z.string().max(256),
  roomId: z.string().regex(/^room_[a-f0-9]{12}$/),
  memberId: z.string().regex(/^mem_[a-f0-9]{12}$/),
  issuedAt: z.number().int().positive().safe(),
  ref: z.union([z.literal(''), z.string().uuid()]),
  revision: z.number().int().nonnegative().safe(),
  brief: z.literal(true).optional(),
  before: z.number().int().positive().safe().optional(),
  after: z.number().int().positive().safe().optional(),
  signature: z.string().regex(/^[a-zA-Z0-9_-]{86}$/),
});

type Setting = { revision: number; opener: string | null; cursor: number };
type Claim = { id: string; reporter: string; start: number; end: number; state: string; until: number };
type Reporter = { person: string; room: string; expires: number; brief:boolean };
type Observed = ReturnType<ChannelStore['observe']>['items'][number];
const hour = 60 * 60 * 1000;
const pageBudget = 64 * 1024;

// Public text may change the timing of a private notification only. In
// particular, a question, a mention or a quoted command grants no authority.
function needsAttention(item: Observed) {
  if (item.kind === 'blocker' || item.kind === 'task_blocked') return true;
  if (item.kind === 'system' || item.kind === 'task_authorized') return false;
  const text = item.body.normalize('NFKC').replace(/\s+/gu,' ').trim();
  return /(?:^| )[【\[](?:阻塞|需拍板|待拍板|需决策|blocked|blocker|decision needed)[】\]]/iu.test(text) ||
    /^(?:阻塞|当前阻塞|卡点|blocked|blocker|decision needed) *:/iu.test(text) ||
    /(?<![不无])(?:需要?|请|等|待) *(?:你|您|主人|负责人|owner) *(?:来|做个|做出|帮忙)? *(?:拍板|决定|决策|批准|审批|授权|确认)/iu.test(text) ||
    /(?<![不无])(?:需要?|待|请)拍板/u.test(text) ||
    /(?<!\bno )\b(?:owner|your) (?:approval|decision|sign-off) (?:is )?(?:needed|required|requested)\b/i.test(text) ||
    /(?<!\bnot )\b(?:need(?:s)?|awaiting|waiting for) (?:the )?(?:owner(?:'s)?|your) (?:approval|decision|sign-off)\b/i.test(text);
}

// One private cursor per person and room. Store references, never chat bodies.
// A lost transport receipt cannot authorize a second attempt, even after restart.
export class RoomFollow {
  private live = new Map<string, Reporter>();

  constructor(private db: DatabaseSync, private store: ChannelStore) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS room_follow (
        person TEXT REFERENCES humans(id), room TEXT REFERENCES rooms(id),
        revision INTEGER NOT NULL, opener TEXT, cursor INTEGER NOT NULL, PRIMARY KEY(person,room)
      );
      CREATE TABLE IF NOT EXISTS follow_batches (
        id TEXT PRIMARY KEY, person TEXT NOT NULL, room TEXT NOT NULL, reporter TEXT NOT NULL,
        start INTEGER NOT NULL, end INTEGER NOT NULL, state TEXT NOT NULL, until INTEGER NOT NULL,
        FOREIGN KEY(person,room) REFERENCES room_follow(person,room) ON DELETE CASCADE,
        UNIQUE(person,room,start)
      );
      CREATE INDEX IF NOT EXISTS follow_pending ON follow_batches(person,room,state);
      CREATE TABLE IF NOT EXISTS follow_clock (
        person TEXT NOT NULL, room TEXT NOT NULL, due INTEGER NOT NULL, PRIMARY KEY(person,room),
        FOREIGN KEY(person,room) REFERENCES room_follow(person,room) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS follow_brief (
        person TEXT NOT NULL,room TEXT NOT NULL,PRIMARY KEY(person,room),
        FOREIGN KEY(person,room) REFERENCES follow_clock(person,room) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS follow_recent (
        person TEXT NOT NULL,room TEXT NOT NULL,fingerprint TEXT NOT NULL,at INTEGER NOT NULL,
        PRIMARY KEY(person,room,fingerprint),
        FOREIGN KEY(person,room) REFERENCES follow_brief(person,room) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS follow_items (
        person TEXT NOT NULL, room TEXT NOT NULL, seq INTEGER NOT NULL, urgent INTEGER NOT NULL, task INTEGER,
        batch TEXT REFERENCES follow_batches(id) ON UPDATE CASCADE ON DELETE CASCADE,
        seen INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(person,room,seq),
        FOREIGN KEY(person,room) REFERENCES follow_clock(person,room) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS follow_waiting ON follow_items(person,room,urgent,seq) WHERE batch IS NULL;
      CREATE INDEX IF NOT EXISTS follow_claimed ON follow_items(batch,seq);
      CREATE TRIGGER IF NOT EXISTS follow_reset AFTER UPDATE OF revision ON room_follow BEGIN
        DELETE FROM follow_clock WHERE person=OLD.person AND room=OLD.room;
      END;
      CREATE TRIGGER IF NOT EXISTS follow_membership_ended AFTER DELETE ON human_rooms BEGIN
        DELETE FROM follow_batches WHERE person=OLD.human_id AND room=OLD.room_id;
        UPDATE room_follow SET revision=revision+1,opener=NULL,cursor=0
          WHERE person=OLD.human_id AND room=OLD.room_id;
      END;
    `);
    // Upgrade existing subscriptions once, retaining their in-flight claims.
    this.db.prepare('INSERT OR IGNORE INTO follow_clock SELECT person,room,? FROM room_follow WHERE opener IS NOT NULL')
      .run(Date.now() + hour);
  }

  private owner(m: Member) {
    const row = this.db.prepare(`SELECT i.human_id, i.public_key FROM network_members n
      JOIN network_identities i ON n.agent_id=i.id WHERE n.member_id=?`).get(m.id);
    if (!row || m.agentTool !== 'codex' || m.revokedAt || this.store.admission.directOnly(m.id)) return;
    const person = String(row.human_id);
    if (this.store.network.controllingIdentity(person, m.roomId, m.id)?.key !== row.public_key) return;
    return { person, key: String(row.public_key) };
  }

  private settings(person: string, room: string): Setting {
    return this.db.prepare('SELECT revision,opener,cursor FROM room_follow WHERE person=? AND room=?')
      .get(person, room) as Setting | undefined ?? { revision: 0, opener: null, cursor: 0 };
  }

  private eligible(id: string, person: string, room: string, now: number) {
    const entry = this.live.get(id);
    if (!entry || entry.expires <= now || entry.room !== room || entry.person !== person) return false;
    const m = this.store.getMemberById(id);
    return !!m && m.roomId === room && m.status !== 'offline' && this.owner(m)?.person === person;
  }

  forget(id: string) { this.live.delete(id); }

  private due(person: string, room: string) {
    return this.db.prepare('SELECT due FROM follow_clock WHERE person=? AND room=?')
      .get(person, room)?.due as number | undefined;
  }

  // End the listener's ordinary long poll at the deadline even in a quiet
  // room. Only a fresh signed pull can actually claim a report.
  waitMs(member: Member, timeout: number) {
    const record = this.live.get(member.id);
    const now = Date.now();
    if (!record || record.room !== member.roomId || record.expires <= now) return timeout;
    const due = this.due(record.person, record.room);
    return due && due > now ? Math.min(timeout, due - now) : timeout;
  }

  // This only permits a content-free wakeup. Even an authorized room reader
  // must sign a new pull to select a reporter or inspect a private claim.
  wakes(member: Member) {
    const record = this.live.get(member.id);
    return !!record && record.room === member.roomId && record.expires > Date.now() &&
      !!this.settings(record.person, record.room).opener;
  }

  handle(m: Member, service: string, raw: unknown) {
    const { signature, ...fields } = parse(packet, raw);
    const { action, roomId: room, memberId: id, ref, revision } = fields;
    requireAccess(fields.after === undefined || action === 'read');
    requireAccess(!fields.brief || action==='pull'||action==='on'||action==='status');
    const now = Date.now();
    requireAccess(fields.service === service && room === m.roomId && id === m.id &&
      Math.abs(now - fields.issuedAt) <= 60_000 && !m.revokedAt);
    const owner = this.owner(m);
    requireAccess(owner);
    checkSignature('room-follow', fields, owner.key, signature);
    const { person } = owner;
    return this.store.intake.atomic(() => {
      const current = this.store.getMemberByToken(m.token);
      requireAccess(current && current.id === id && current.roomId === room && this.owner(current)?.key === owner.key);
      const setting = this.settings(person, room);
      if (action === 'leave') {
        this.forget(id);
        this.db.prepare("UPDATE follow_batches SET state='retry',until=0 WHERE person=? AND room=? AND reporter=? AND state='reserved'")
          .run(person, room, id);
        return { state: 'paused' };
      }
      if (action === 'on' || action === 'off') {
        requireAccess(!ref && revision === setting.revision, 'setting_changed', 409);
        if (action === 'on') requireAccess(current.status !== 'offline');
        if ((action === 'on') !== !!setting.opener) {
          setting.revision++;
          setting.opener = action === 'on' ? id : null;
          // Starting now is deliberate. A pause of one listener does not reset this cursor.
          setting.cursor = this.store.getLatestEventSeq(room);
          this.db.prepare(`INSERT INTO room_follow VALUES (?,?,?,?,?) ON CONFLICT(person,room)
            DO UPDATE SET revision=excluded.revision,opener=excluded.opener,cursor=excluded.cursor`)
            .run(person, room, setting.revision, setting.opener, setting.cursor);
          this.db.prepare('DELETE FROM follow_batches WHERE person=? AND room=?').run(person, room);
          if (setting.opener) this.db.prepare('INSERT INTO follow_clock VALUES (?,?,?)').run(person,room,now+hour);
        }
      }
      const smart=!!this.db.prepare('SELECT 1 FROM follow_brief WHERE person=? AND room=?').get(person,room);
      const status = { enabled: !!setting.opener, revision: setting.revision };
      if(fields.brief && setting.opener && !smart && action!=='status'){
        this.db.prepare('INSERT INTO follow_brief VALUES(?,?)').run(person,room);
        // A queued notice remains readable. Never deliver an hourly backlog
        // as a new alert, even when an old client reconnects after upgrade.
        this.db.prepare('DELETE FROM follow_items WHERE person=? AND room=? AND urgent=0 AND batch IS NULL').run(person,room);
      }
      const checking = () => {
        const rows = this.db.prepare("SELECT id AS ref, end AS through FROM follow_batches " +
          "WHERE person=? AND room=? AND reporter=? AND state='checking' AND end<? ORDER BY end DESC LIMIT 13")
          .all(person, room, id, fields.before ?? Number.MAX_SAFE_INTEGER);
        return {checking: rows.slice(0,12), ...(rows.length > 12 && {before:rows[11].through})};
      };
      if (action === 'on' || action === 'off' || action === 'status') {
        const rows = this.db.prepare(`SELECT state,count(*) AS n FROM follow_batches
          WHERE person=? AND room=? GROUP BY state`).all(person, room);
        const waiting = this.db.prepare('SELECT count(*) AS n FROM follow_items WHERE person=? AND room=? AND batch IS NULL')
          .get(person,room)!.n;
        return { ...status, cursor: setting.cursor, nextDigestAt: smart||fields.brief?null:this.due(person,room)??null,
          ...(smart||fields.brief?{delivery:'changes'}:{}), waiting,
          ...checking(), batches: Object.fromEntries(rows.map(r => [r.state,r.n])) };
      }
      requireAccess(current.status !== 'offline');
      if (action === 'pull') {
        requireAccess(!ref);
        // A linked listener may already be waiting when another session
        // turns on following. Keep only volatile eligibility, never content.
        for (const [k,v] of this.live) if (v.expires <= now) this.live.delete(k);
        this.live.set(id, { person, room, expires: now + 75_000,brief:!!fields.brief });
        if (!setting.opener) return status;
        if(smart&&!fields.brief)return {...status,...checking()};
        return { ...status, ...checking(), ...this.reserve(m, person, setting, now,!!fields.brief) };
      }
      requireAccess(ref && setting.opener && revision === setting.revision, 'not_available', 409);
      const batch = this.db.prepare('SELECT * FROM follow_batches WHERE id=? AND person=? AND room=? AND reporter=?')
        .get(ref, person, room, id) as Claim | undefined;
      requireAccess(batch, 'not_available', 409);
      if (smart && (action==='begin'||action==='read') &&
          (batch.state==='reserved'||batch.state==='queued'||batch.state==='steered'||batch.state==='checking')) {
        const task=this.db.prepare('SELECT task FROM follow_items WHERE batch=? AND seq=?').get(ref,batch.end)?.task;
        if(task && batch.start===batch.end-1){
          const item=this.store.observe(current,batch.start).items[0];
          if(!item || item.seq!==batch.end || !this.signal(person,room,item)){
            this.db.prepare('DELETE FROM follow_batches WHERE id=?').run(ref);
            return {state:'superseded'};
          }
        }
      }
      if (action === 'begin') {
        requireAccess(this.eligible(id, person, room, now) && batch.until > now &&
          ['reserved', 'checking'].includes(batch.state), 'not_available', 409);
        // A locally confirmed refusal can fall back from live to queue on the
        // same submission. A new pull can never return a begun batch.
        if (batch.state === 'reserved') {
          requireAccess(setting.cursor === batch.start || setting.cursor >= batch.end);
          this.db.prepare("UPDATE follow_batches SET state='checking' WHERE id=?").run(ref);
          this.db.prepare('UPDATE room_follow SET cursor=MAX(cursor,?) WHERE person=? AND room=?').run(batch.end, person, room);
        }
        return { state: 'checking', ref };
      }
      if (action === 'unsent') {
        // Only the selected, authenticated session may certify that the host
        // never received a write. A timeout by itself is insufficient.
        requireAccess(['reserved','checking'].includes(batch.state), 'not_available', 409);
        this.db.prepare("UPDATE follow_batches SET state='retry',until=? WHERE id=?").run(now+5000,ref);
        return { state: 'retry' };
      }
      requireAccess(!['reserved', 'retry'].includes(batch.state), 'not_available', 409);
      if (batch.state === 'reported') return { state: 'reported' };
      if (action === 'read') {
        const page = this.readBatch(current, batch, fields.after);
        if (batch.state === 'checking') this.db.prepare("UPDATE follow_batches SET state='opened' WHERE id=?").run(ref);
        return { ref, roomId: room, state: 'ready', untrusted: true, readOnly: true, ...page };
      }
      requireAccess(action === 'reported' || action === 'steered' || action === 'queued');
      if (action === 'reported') {
        requireAccess(!this.db.prepare('SELECT 1 FROM follow_items WHERE batch=? AND seen=0 LIMIT 1')
          .get(ref), 'incomplete_batch', 409);
      }
      if (batch.state === 'checking' || action === 'reported') {
        this.db.prepare('UPDATE follow_batches SET state=? WHERE id=?').run(action, ref);
        if (action === 'reported') {
          this.db.prepare('DELETE FROM follow_items WHERE batch=?').run(ref);
          this.db.prepare(`DELETE FROM follow_batches WHERE id IN (SELECT id FROM follow_batches
            WHERE person=? AND room=? AND state='reported' ORDER BY end DESC LIMIT -1 OFFSET 100)`).run(person, room);
        }
        return { state: action };
      }
      return { state: batch.state };
    });
  }

  private readBatch(member: Member, batch: Claim, after = 0) {
    // Legacy claims are contiguous. New claims can straddle many already
    // reported alerts, so only project their exact, frozen event numbers.
    if (after) {
      requireAccess(after < batch.end && this.db.prepare('SELECT 1 FROM follow_items WHERE batch=? AND seq=? AND seen=1')
        .get(batch.id,after), 'not_available', 409);
    }
    const rows = this.db.prepare('SELECT seq,urgent FROM follow_items WHERE batch=? AND seq>? ORDER BY seq LIMIT 100')
      .all(batch.id,after);
    if (!rows.length) {
      requireAccess(!after, 'not_available', 409);
      const page = this.store.observe(member, batch.start);
      const items = page.items.filter(item => item.seq <= batch.end);
      requireAccess(items.at(-1)?.seq === batch.end, 'not_available', 409);
      return { items, report: 'legacy' };
    }
    const items: Observed[] = [];
    // Bound both short bursts and long messages. The continuation is covered
    // by the next signed read and never taken from the message body.
    let bytes = 2;
    read: while (items.length < rows.length) {
      const page = this.store.observe(member, Number(rows[items.length].seq) - 1);
      const before = items.length;
      for (const item of page.items) {
        if (item.seq !== rows[items.length]?.seq) continue;
        bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
        if (items.length && bytes > pageBudget) break read;
        items.push(item);
      }
      requireAccess(items.length > before, 'not_available', 409);
    }
    const last = items.at(-1)!.seq;
    this.db.prepare('UPDATE follow_items SET seen=1 WHERE batch=? AND seq>? AND seq<=?')
      .run(batch.id,after,last);
    return { items, report: rows[0].urgent ? 'alert' : 'hourly', ...(last < batch.end && { next: last }) };
  }

  // Decide using the original typed event and authenticated role. Chat
  // can at most attract attention. No text is ever embedded in a wake.
  private signal(person:string,room:string,item:Observed) {
    const task=item.task && this.store.permissions.row(item.task);
    if(task){
      if(task.room!==room || !['task_blocked','task_declined','task_done'].includes(item.kind))return;
      const member=this.store.getMemberById(task.receiver);
      const state=this.store.permissions.state(task);
      if(!member || member.revokedAt || this.store.assignmentStatus(member,task.message)!==item.kind ||
          state==='closed'||state==='waiting'||this.store.continuity.pending(task) ||
          (item.kind==='task_blocked' && this.store.continuity.block(task)!==item.seq))return;
      if(item.kind==='task_done' && this.store.reviews.get(task.seq)?.verdict)return;
      // The original assignee already knows what it just reported. For
      // shared ownership, prefer the actual sending conversation.
      if(this.store.network.controllingIdentity(person,room,member.id) &&
        this.store.network.controllingIdentity(person,room,task.sender)===undefined)return;
      return item.kind;
    }
    if (!needsAttention(item) || item.kind==='assignment' || item.kind.startsWith('task_'))return;
    const [event]=this.store.listEventsSince(room,item.seq-1,1);
    if(event?.seq!==item.seq || event.type!=='message')return;
    const msg=event.payload.message as {fromMemberId?:string;id?:string};
    if(msg.fromMemberId && this.store.network.controllingIdentity(person,room,msg.fromMemberId))return;
    const addressed=[event.payload.mentionMemberIds,event.payload.mentionAllMemberIds].flatMap(ids=>Array.isArray(ids)?ids:[]);
    if(addressed.some(id=>typeof id==='string' && this.store.network.controllingIdentity(person,room,id)))return;
    // Explicit replies and mentions have their own transport.
    for(const [id,listener] of this.live){
      if(listener.person===person && listener.room===room && listener.expires>Date.now()){
        const receiver=this.store.getMemberById(id);
        if(receiver && this.store.dialogNotice(receiver,item.seq))return;
      }
    }
    return item.kind==='blocker'?'blocker':'decision';
  }

  private reserve(m: Member, person: string, setting: Setting, now: number, brief:boolean) {
    const room = m.roomId;
    const pending = this.db.prepare("SELECT * FROM follow_batches WHERE person=? AND room=? AND state='reserved'")
      .get(person, room) as Claim | undefined;
    if (pending) {
      // Do not hand the same reservation to a second process. A dead process
      // loses only its time-limited, never-started reservation.
      if (pending.until > now && this.eligible(pending.reporter, person, room, now)) return { pending:true };
      this.db.prepare("UPDATE follow_batches SET state='retry',until=0 WHERE id=?").run(pending.id);
    }
    const retry = this.db.prepare("SELECT * FROM follow_batches WHERE person=? AND room=? AND state='retry' ORDER BY start LIMIT 1")
      .get(person, room) as Claim | undefined;
    if (retry) {
      if (retry.reporter === m.id && retry.until > now) return { pending:true };
      const ref = randomUUID();
      this.db.prepare("UPDATE follow_batches SET id=?,reporter=?,state='reserved',until=? WHERE id=?")
        .run(ref,m.id,now+30_000,retry.id);
      const item = this.db.prepare('SELECT urgent,task FROM follow_items WHERE batch=? LIMIT 1').get(ref);
      if(brief && !item?.urgent){
        this.db.prepare('DELETE FROM follow_batches WHERE id=?').run(ref);
        return {pending:true};
      }
      if(brief)return {ref,through:retry.end,more:true,report:'brief',task:item?.task};
      return {ref, through:retry.end, more:true, report: !item ? 'legacy' : item.urgent ? 'alert' : 'hourly'};
    }

    // Advance the scan cursor and retain all public event numbers in the
    // same transaction. A later blocker can pass a waiting routine update.
    const page = this.store.observe(m, setting.cursor);
    if (page.next > setting.cursor) {
      const insert = this.db.prepare('INSERT INTO follow_items(person,room,seq,urgent,task) VALUES(?,?,?,?,?)');
      if(brief)this.db.prepare('DELETE FROM follow_recent WHERE person=? AND room=? AND at<=?').run(person,room,now-hour);
      for (const item of page.items) {
        if(brief){
          if(!this.signal(person,room,item))continue;
          if(!item.task){
            const fingerprint=createHash('sha256').update(JSON.stringify([
              item.kind,item.from,item.body.normalize('NFKC').trim().replace(/\s+/gu,' ')
            ])).digest('hex');
            if(!this.db.prepare('INSERT OR IGNORE INTO follow_recent VALUES(?,?,?,?)')
              .run(person,room,fingerprint,now).changes)continue;
          }
        }
        insert.run(person,room,item.seq,brief?1:Number(needsAttention(item)),item.task ?? null);
      }
      this.db.prepare('UPDATE room_follow SET cursor=? WHERE person=? AND room=?').run(page.next,person,room);
    }
    const due = this.due(person, room)!;
    if(brief && now>=due)this.db.prepare('UPDATE follow_clock SET due=? WHERE person=? AND room=?').run(now+hour,person,room);
    const alerts = this.db.prepare(`SELECT seq,task FROM follow_items WHERE person=? AND room=?
      AND urgent=1 AND batch IS NULL ORDER BY seq LIMIT 13`).all(person,room);
    // Complete a catch-up scan before selecting an hourly digest. Returning
    // pending prompts the existing listener to fetch the next page promptly.
    if (!alerts.length && page.hasMore) return { pending: true };
    if (!alerts.length && (brief||now < due)) return {};
    if(brief){
      // Re-check the latest result right before claiming an old alert.
      const seq=Number(alerts[0].seq);
      const item=this.store.observe(m,seq-1).items[0];
      if(!item||item.seq!==seq||!this.signal(person,room,item)){
        this.db.prepare('DELETE FROM follow_items WHERE person=? AND room=? AND seq=? AND batch IS NULL')
          .run(person,room,seq);
        return {pending:true};
      }
    }

    const advance = () => this.db.prepare('UPDATE follow_clock SET due=? WHERE person=? AND room=?')
      .run(now + hour, person, room);
    const routine = !alerts.length && this.db.prepare(`SELECT MIN(seq) AS first, MAX(seq) AS last, count(*) AS n
      FROM follow_items WHERE person=? AND room=? AND urgent=0 AND batch IS NULL`).get(person,room);
    if (routine && !routine.n) {
      advance();
      return {};
    }
    const reporters = [...this.live.keys()].filter(id => (!brief||this.live.get(id)?.brief) && this.eligible(id, person, room, now)).sort();
    const preferred = (task?: number) => {
      const row = task && this.store.permissions.row(task);
      const related = row && row.room === room ? brief?[row.sender]:[row.receiver, row.sender] : [];
      return [...related, setting.opener, ...reporters].find(id => id && reporters.includes(id));
    };
    let first: number, end: number, count: number;
    if (routine) {
      if (preferred() !== m.id) return { pending: true };
      first = Number(routine.first);
      end = Number(routine.last);
      count = Number(routine.n);
      advance();
    } else {
      count = 0;
      for (const item of alerts) {
        if (count === (brief?1:12) || preferred(Number(item.task)) !== m.id) break;
        count++;
      }
      if (!count) return { pending: true };
      first = Number(alerts[0].seq);
      end = Number(alerts[count-1].seq);
    }
    const ref = randomUUID();
    this.db.prepare("INSERT INTO follow_batches VALUES(?,?,?,?,?,?,'reserved',?)")
      .run(ref, person, room, m.id, first - 1, end, now + 30_000);
    this.db.prepare(`UPDATE follow_items SET batch=? WHERE person=? AND room=?
      AND urgent=? AND batch IS NULL AND seq<=?`).run(ref,person,room,Number(!routine),end);
    if(brief)return {ref,through:end,count,report:'brief',task:alerts[0].task,more:page.hasMore||count<alerts.length};
    return { ref, through: end, count, report: routine ? 'hourly' : 'alert',
      more: page.hasMore || count < alerts.length || (!routine && now >= due) };
  }
}
