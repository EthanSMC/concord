import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { InputError } from './hosted.js';

export type Profile = { name: string; avatar: string; bio: string };
export const humanSessionSeconds = 7 * 24 * 3600;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('base64url');

function profile(input: Partial<Profile>): Profile {
  const field = (value: unknown, limit: number) => {
    if (typeof value !== 'string' || value.length > limit || /[\x00-\x1f\x7f]|(?:chuman|cadm|cjoin|clogin|cbrowser|cnet|cc)_[\w-]{10,}/i.test(value)) {
      throw new InputError('Check profile length and remove credentials.');
    }
    return value.trim().normalize('NFC');
  };
  const name = field(input.name ?? '', 48);
  const avatar = field(input.avatar ?? '', 24);
  if (!/[\p{L}\p{N}]/u.test(name) || (avatar &&
      [...new Intl.Segmenter().segment(avatar)].length !== 1)) throw new InputError('Use a display name and at most one emoji.');
  return { name, avatar, bio: field(input.bio ?? '', 120) };
}

// A human owns a profile across rooms. Rooms and agents never receive a
// human key, its digest, a session secret, or a list of other memberships.
export class Humans {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS humans (
        id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL, avatar TEXT NOT NULL, bio TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS human_rooms (
        human_id TEXT NOT NULL REFERENCES humans(id),
        room_id TEXT NOT NULL REFERENCES rooms(id),
        member_id TEXT UNIQUE REFERENCES members(id),
        PRIMARY KEY(human_id, room_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS human_room_owner ON human_rooms(room_id) WHERE member_id IS NULL;
      CREATE INDEX IF NOT EXISTS human_room_members ON human_rooms(room_id);
      CREATE TABLE IF NOT EXISTS human_sessions (
        digest TEXT PRIMARY KEY, human_id TEXT NOT NULL REFERENCES humans(id), expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS human_session_expiry ON human_sessions(expires_at);
    `);
  }

  create(input: Partial<Profile>) {
    const id = 'person_' + randomBytes(12).toString('hex');
    const key = 'chuman_' + secret();
    const card = profile({ ...input, name: input.name ?? 'Human-' + id.slice(-6) });
    this.db.prepare('INSERT INTO humans VALUES (?,?,?,?,?)').run(id, digest(key), card.name, card.avatar, card.bio);
    return { id, key };
  }

  resolve(key?: string | null) {
    if (!key || !/^chuman_[\w-]{43}$/.test(key)) return;
    const row = this.db.prepare('SELECT id FROM humans WHERE digest=?').get(digest(key));
    return row ? String(row.id) : undefined;
  }

  start(id: string) {
    const token = secret();
    this.db.prepare('DELETE FROM human_sessions WHERE expires_at<=?').run(Date.now());
    this.db.prepare('INSERT INTO human_sessions VALUES (?,?,?)').run(digest(token), id, Date.now() + humanSessionSeconds * 1000);
    return token;
  }

  active(id: string, token: string) {
    return !!this.db.prepare('SELECT 1 FROM human_sessions WHERE digest=? AND human_id=? AND expires_at>?')
      .get(digest(token), id, Date.now());
  }

  logout(token: string) {
    this.db.prepare('DELETE FROM human_sessions WHERE digest=?').run(digest(token));
  }

  profile(id: string) {
    return this.db.prepare('SELECT name,avatar,bio FROM humans WHERE id=?').get(id) as Profile;
  }

  update(id: string, input: Partial<Profile>) {
    const card = profile({ ...this.profile(id), ...input });
    this.db.prepare('UPDATE humans SET name=?, avatar=?, bio=? WHERE id=?').run(card.name, card.avatar, card.bio, id);
  }

  // A null member_id represents the owner. A missing row never grants access.
  access(id: string, room: string) {
    return this.db.prepare(`SELECT hr.member_id AS memberId FROM human_rooms hr
      LEFT JOIN members m ON hr.member_id=m.id AND m.room_id=hr.room_id
      WHERE hr.human_id=? AND hr.room_id=? AND
      (hr.member_id IS NULL OR (m.agent_tool='human' AND m.revoked_at IS NULL))`)
      .get(id, room) as { memberId: string | null } | undefined;
  }

  link(id: string, room: string, memberId: string | null) {
    this.db.prepare('INSERT INTO human_rooms(human_id,room_id,member_id) VALUES (?,?,?)').run(id, room, memberId);
  }

  unlinkMember(memberId: string) {
    this.db.prepare('DELETE FROM human_rooms WHERE member_id=?').run(memberId);
  }

  rooms(id: string, activity = false) {
    // Only the switcher requests activity. Recheck the grant on every read
    // and keep message text, senders and room credentials out of the list.
    return this.db.prepare(`SELECT r.id,r.name,r.created_at AS createdAt,
      ${activity ? 'last.seq AS lastSeq, last.created_at AS lastAt,' : ''}
      CASE WHEN hr.member_id IS NULL THEN 'admin' ELSE 'member' END AS role
      FROM human_rooms hr JOIN rooms r ON hr.room_id=r.id LEFT JOIN members m ON hr.member_id=m.id
      ${activity ? 'LEFT JOIN messages last ON last.seq=(SELECT MAX(seq) FROM messages WHERE room_id=r.id)' : ''}
      WHERE hr.human_id=? AND (hr.member_id IS NULL OR (m.room_id=r.id AND m.agent_tool='human' AND m.revoked_at IS NULL))
      ORDER BY ${activity ? 'last.seq DESC,' : ''} r.created_at DESC, r.id`).all(id) as
      { id: string; name: string; role: string; createdAt: string; lastSeq?: number | null; lastAt?: string | null }[];
  }

  publicProfiles(room: string) {
    const rows = this.db.prepare(`SELECT hr.member_id,h.name,h.avatar,h.bio FROM human_rooms hr
      JOIN humans h ON hr.human_id=h.id WHERE hr.room_id=?`).all(room);
    return Object.fromEntries(rows.map(({ member_id, ...card }) => [member_id ?? 'owner', card])) as Record<string, Profile>;
  }
}
