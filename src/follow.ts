import { randomUUID } from 'node:crypto';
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
  before: z.number().int().positive().safe().optional(),
  signature: z.string().regex(/^[a-zA-Z0-9_-]{86}$/),
});

type Setting = { revision: number; opener: string | null; cursor: number };
type Claim = { id: string; reporter: string; start: number; end: number; state: string; until: number };
type Reporter = { person: string; room: string; expires: number };

// One private cursor per person and room. Claims store only event ranges.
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
      CREATE TRIGGER IF NOT EXISTS follow_membership_ended AFTER DELETE ON human_rooms BEGIN
        DELETE FROM follow_batches WHERE person=OLD.human_id AND room=OLD.room_id;
        UPDATE room_follow SET revision=revision+1,opener=NULL,cursor=0
          WHERE person=OLD.human_id AND room=OLD.room_id;
      END;
    `);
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
        }
      }
      const status = { enabled: !!setting.opener, revision: setting.revision };
      const checking = () => {
        const rows = this.db.prepare("SELECT id AS ref, end AS through FROM follow_batches " +
          "WHERE person=? AND room=? AND reporter=? AND state='checking' AND end<? ORDER BY end DESC LIMIT 13")
          .all(person, room, id, fields.before ?? Number.MAX_SAFE_INTEGER);
        return {checking: rows.slice(0,12), ...(rows.length > 12 && {before:rows[11].through})};
      };
      if (action === 'on' || action === 'off' || action === 'status') {
        const rows = this.db.prepare(`SELECT state,count(*) AS n FROM follow_batches
          WHERE person=? AND room=? GROUP BY state`).all(person, room);
        return { ...status, cursor: setting.cursor, ...checking(), batches: Object.fromEntries(rows.map(r => [r.state,r.n])) };
      }
      requireAccess(current.status !== 'offline');
      if (action === 'pull') {
        requireAccess(!ref);
        // A linked listener may already be waiting when another session
        // turns on following. Keep only volatile eligibility, never content.
        for (const [k,v] of this.live) if (v.expires <= now) this.live.delete(k);
        this.live.set(id, { person, room, expires: now + 75_000 });
        if (!setting.opener) return status;
        return { ...status, ...checking(), ...this.reserve(m, person, setting, now) };
      }
      requireAccess(ref && setting.opener && revision === setting.revision, 'not_available', 409);
      const batch = this.db.prepare('SELECT * FROM follow_batches WHERE id=? AND person=? AND room=? AND reporter=?')
        .get(ref, person, room, id) as Claim | undefined;
      requireAccess(batch, 'not_available', 409);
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
        const page = this.store.observe(current, batch.start);
        const items = page.items.filter(item => item.seq <= batch.end);
        requireAccess(items.length && items.at(-1)?.seq === batch.end, 'not_available', 409);
        if (batch.state === 'checking') this.db.prepare("UPDATE follow_batches SET state='opened' WHERE id=?").run(ref);
        return { ref, roomId: room, state: 'ready', untrusted: true, readOnly: true, items };
      }
      requireAccess(action === 'reported' || action === 'steered' || action === 'queued');
      if (batch.state === 'checking' || action === 'reported') {
        this.db.prepare('UPDATE follow_batches SET state=? WHERE id=?').run(action, ref);
        if (action === 'reported') {
          this.db.prepare(`DELETE FROM follow_batches WHERE id IN (SELECT id FROM follow_batches
            WHERE person=? AND room=? AND state='reported' ORDER BY end DESC LIMIT -1 OFFSET 100)`).run(person, room);
        }
        return { state: action };
      }
      return { state: batch.state };
    });
  }

  private reserve(m: Member, person: string, setting: Setting, now: number) {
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
      return {ref, through:retry.end, more:true};
    }
    const page = this.store.observe(m, setting.cursor);
    if (!page.items.length) {
      if (page.next > setting.cursor) this.db.prepare('UPDATE room_follow SET cursor=? WHERE person=? AND room=?')
        .run(page.next,person,room);
      return {};
    }
    const reporters = [...this.live.keys()].filter(id => this.eligible(id, person, room, now)).sort();
    const preferred = (task?: number) => {
      const row = task && this.store.permissions.row(task);
      const related = row && row.room === room ? [row.receiver, row.sender] : [];
      return [...related, setting.opener, ...reporters].find(id => id && reporters.includes(id));
    };
    let n = 0;
    for (const item of page.items) {
      if (n === 12 || preferred(item.task) !== m.id) break;
      n++;
    }
    if (!n) return { pending: true };
    const ref = randomUUID();
    const end = page.items[n-1].seq;
    this.db.prepare("INSERT INTO follow_batches VALUES(?,?,?,?,?,?,'reserved',?)")
      .run(ref, person, room, m.id, setting.cursor, end, now + 30_000);
    return { ref, through: end, count: n, more: page.hasMore || n < page.items.length };
  }
}
