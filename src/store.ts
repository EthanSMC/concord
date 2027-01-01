import { messageAddresses } from './addressing.js';
import { Humans, type Profile } from './humans.js';
import { SessionProjects } from './session-projects.js';
import { SessionDevices } from './session-devices.js';
import { AgentNetwork } from './network.js';
import { OwnerClaims } from './owner-claims.js';
import { matchingUpdate } from './mention-receipts.js';
import { readBrief, redactCredentials, type BriefQuery } from './brief.js';
import { agentWork } from './agent-work.js';
import { Proposals, type IssuePublisher } from './proposals.js';
import { feedbackRole } from './assignments.js';
import { Delegations } from './signing/registry.js';
import { TaskIntake } from './task-intake.js';
import { TaskTimeouts } from './task-timeouts.js';
import { TaskContinuity } from './task-continuity.js';
import { TaskPermissions } from './task-permissions.js';
import { TaskReviews } from './task-reviews.js';
import { CapabilityDirectory } from './capabilities.js';
import { WorkRouting } from './work-routing.js';
import { WorkQueue } from './work-queue.js';
import { AgentDirectory, type Enrollment } from './agent-directory.js';
import { installAgentPersonas, roomPersonas } from './agent-personas.js';
import { dashboardMessage, dashboardTitle, installTaskTitles } from './task-display.js';
import { TaskGroups } from './task-groups.js';
import { RoomFollow } from './follow.js';
import { NativeHosts } from './native-host.js';
import { ProjectAdmission } from './admission.js';
import { InputError } from './hosted.js';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ChannelEventBus } from './events.js';
import { publicRepoUrl } from './repository.js';
import { currentRelease } from './release.js';
import { describeOverlap, normalizeScope, scopesOverlap } from './scope.js';
import type {
  BoardSnapshot,
  ChannelEvent,
  ChannelEventType,
  Claim,
  ClaimConflict,
  Decision,
  DecisionStatus,
  Member,
  Message,
  MessageKind,
  PresenceStatus,
  PublicMember,
  Room,
} from './types.js';

function nowIso(): string {
  return new Date().toISOString();
}

function addMinutesIso(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

function randomId(prefix: string, bytes = 8): string {
  return `${prefix}_${crypto.randomBytes(bytes).toString('hex')}`;
}

function randomToken(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(20).toString('base64url')}`;
}

function credentialHash(value: string) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export const ownerSessionSeconds = 7 * 24 * 60 * 60;

function sanitizeHandlePart(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'agent';
}

// Validate the optional view *before* creating a member or recording a check-in.
// Apply the same normalization that createMember uses for human identities.
export function briefRequested(view: unknown, agentTool: string) {
  if (view === undefined || view === 'full') return false;
  if (view !== 'brief' || sanitizeHandlePart(agentTool) === 'human') {
    throw new InputError('Use view "full" or request "brief" for an agent.');
  }
  return true;
}

// Personal invitations accept names in the user's own writing system.
function displayName(value: string): string {
  const name = value.normalize('NFC').trim()
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return name.toLowerCase() === 'all' ? 'all-human' : name || 'guest';
}

export interface ClaimResult {
  ok: boolean;
  forced: boolean;
  granted: Claim[];
  conflicts: ClaimConflict[];
}

export interface ReleaseResult {
  released: Claim[];
  handoffMessage: Message | null;
}

export class ChannelStore {
  private db: DatabaseSync;
  readonly directory: AgentDirectory;
  readonly capabilities = new CapabilityDirectory(this);
  readonly workRouting: WorkRouting;
  readonly workQueue: WorkQueue;
  readonly taskGroups: TaskGroups;
  readonly reviews: TaskReviews;
  readonly follow: RoomFollow;
  readonly admission: ProjectAdmission;
  readonly nativeHosts: NativeHosts;
  readonly humans: Humans;
  readonly network: AgentNetwork;
  readonly sessionDevices: SessionDevices;
  readonly sessionProjects: SessionProjects;
  readonly ownerClaims: OwnerClaims;
  readonly delegations: Delegations;
  readonly intake: TaskIntake;
  readonly timeouts: TaskTimeouts;
  readonly continuity: TaskContinuity;
  readonly permissions: TaskPermissions;
  private readonly proposals: Proposals;
  public readonly events: ChannelEventBus;
  // Volatile presence only. A check-in or open dashboard is not an agent waiting for work.
  private readonly waiting = new Map<string, number>();
  private readonly mentionWaits = new Map<string, number>();
  private readonly notified = new WeakMap<ChannelEvent, Set<string>>();
  private readonly presence = new EventEmitter().setMaxListeners(250);
  private readonly queued = new Map<string, Set<string>>();
  private readonly deliveryMethods = new Map<string, Map<string, 'steered'|'queued'|'unconfirmed'>>();

  onQueued(roomId: string, listener: (messageId: string, memberId: string) => void) {
    const key = 'queued:' + roomId;
    this.presence.on(key, listener);
    return () => this.presence.off(key, listener);
  }

  onListening(roomId: string, listener: (memberId: string, listening: boolean, listeningForMentions: boolean) => void) {
    this.presence.on(roomId, listener);
    return () => this.presence.off(roomId, listener);
  }

  private changeWaits(member: Member, delta: 1 | -1, mentionsOnly: boolean) {
    const before = this.mentionWaits.has(member.id);
    if (mentionsOnly) {
      const n = (this.mentionWaits.get(member.id) ?? 0) + delta;
      if (n) this.mentionWaits.set(member.id, n);
      else this.mentionWaits.delete(member.id);
    }
    const count = (this.waiting.get(member.id) ?? 0) + delta;
    if (count) this.waiting.set(member.id, count);
    else this.waiting.delete(member.id);
    const after = this.mentionWaits.has(member.id);
    if (count === 0 || (count === 1 && delta === 1) || before !== after) {
      this.presence.emit(member.roomId, member.id, count > 0, after);
    }
  }

  constructor(dbPath: string, eventBus?: ChannelEventBus, readonly hosted = false) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.events = eventBus ?? new ChannelEventBus();
    this.initSchema();
    this.admission = new ProjectAdmission(this.db, this);
    this.humans = new Humans(this.db);
    this.nativeHosts = new NativeHosts(this.db,this);
    this.delegations = new Delegations(this.db, this);
    this.intake = new TaskIntake(this.db, this);
    this.permissions = new TaskPermissions(this.db, this);
    this.timeouts = new TaskTimeouts(this.db,this);
    this.continuity = new TaskContinuity(this.db,this);
    this.reviews = new TaskReviews(this.db, this);
    this.workRouting = new WorkRouting(this.db, this);
    this.workQueue = new WorkQueue(this.db, this);
    this.taskGroups = new TaskGroups(this.db);
    this.network = new AgentNetwork(this.db, this, this.queued);
    installAgentPersonas(this.db);
    this.directory = new AgentDirectory(this.db);
    installTaskTitles(this.db);
    this.follow = new RoomFollow(this.db, this);
    this.sessionDevices = new SessionDevices(this.db, this);
    this.sessionProjects = new SessionProjects(this.db, this);
    this.ownerClaims = new OwnerClaims(this.db, this);
    this.proposals = new Proposals(this.db);
    // Bound the hosted database to 2 GiB with SQLite's default 4 KiB pages.
    if (hosted) this.db.exec('PRAGMA max_page_count = 524288');
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repo_url TEXT,
        admin_token TEXT NOT NULL UNIQUE,
        join_token TEXT NOT NULL UNIQUE,
        allow_self_register INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS owner_logins (
        digest TEXT PRIMARY KEY,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('ticket', 'session')),
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_owner_logins_expiry ON owner_logins(expires_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_owner_ticket ON owner_logins(room_id) WHERE kind = 'ticket';

      CREATE TABLE IF NOT EXISTS members (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        handle TEXT NOT NULL,
        owner TEXT NOT NULL,
        agent_tool TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE,
        branch TEXT,
        task TEXT,
        status TEXT NOT NULL DEFAULT 'idle',
        last_seen_at TEXT,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        UNIQUE(room_id, handle),
        FOREIGN KEY(room_id) REFERENCES rooms(id)
      );

      CREATE TABLE IF NOT EXISTS claims (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        intent TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        released_at TEXT,
        forced INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY(room_id) REFERENCES rooms(id),
        FOREIGN KEY(member_id) REFERENCES members(id)
      );

      CREATE INDEX IF NOT EXISTS idx_claims_room_active
        ON claims (room_id, released_at, expires_at);

      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        room_id TEXT NOT NULL,
        from_member_id TEXT,
        from_handle TEXT NOT NULL,
        from_tool TEXT NOT NULL,
        to_handle TEXT,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        reply_to TEXT,
        related_scopes_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        FOREIGN KEY(room_id) REFERENCES rooms(id)
      );

      CREATE INDEX IF NOT EXISTS idx_messages_room_seq
        ON messages (room_id, seq);
      CREATE INDEX IF NOT EXISTS idx_agent_update ON messages(room_id, from_member_id, seq DESC)
        WHERE kind IN ('update','blocker','handoff','question');
      CREATE INDEX IF NOT EXISTS idx_task_progress_v2
        ON messages (room_id, reply_to, seq)
        WHERE kind IN ('task_accepted', 'task_declined', 'task_working', 'task_blocked', 'task_done');

      CREATE TABLE IF NOT EXISTS decisions (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        title TEXT NOT NULL,
        decision TEXT NOT NULL,
        scopes_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'agreed',
        author_handle TEXT NOT NULL,
        supersedes_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(room_id) REFERENCES rooms(id)
      );

      CREATE INDEX IF NOT EXISTS idx_decisions_room_updated
        ON decisions (room_id, updated_at);

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL,
        type TEXT NOT NULL,
        actor_handle TEXT NOT NULL,
        target_handle TEXT,
        summary TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(room_id) REFERENCES rooms(id)
      );

      CREATE INDEX IF NOT EXISTS idx_events_room_seq
        ON events (room_id, seq);
      CREATE INDEX IF NOT EXISTS idx_agent_report ON events(room_id, actor_handle, seq DESC)
        WHERE type = 'checkin';
      CREATE INDEX IF NOT EXISTS idx_mention_source ON events(room_id, json_extract(payload_json,'$.message.id'))
        WHERE type='message';
      CREATE INDEX IF NOT EXISTS idx_mention_reply ON messages(room_id,from_member_id,reply_to)
        WHERE reply_to IS NOT NULL;
      CREATE TABLE IF NOT EXISTS mention_answers (
        member_id TEXT NOT NULL REFERENCES members(id),
        original_id TEXT NOT NULL REFERENCES messages(id),
        reply_id TEXT NOT NULL REFERENCES messages(id),
        request_hash TEXT NOT NULL,
        PRIMARY KEY(member_id,original_id)
      );
      CREATE INDEX IF NOT EXISTS idx_assignment_events ON events (room_id, seq)
        WHERE type = 'message' AND json_extract(payload_json, '$.assignment.recipient') IS NOT NULL;

      CREATE TABLE IF NOT EXISTS published_releases (
        id TEXT PRIMARY KEY,
        published_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS listener_notices (
        member_id TEXT PRIMARY KEY REFERENCES members(id),
        room_id TEXT NOT NULL REFERENCES rooms(id),
        version TEXT NOT NULL REFERENCES published_releases(id),
        event_seq INTEGER NOT NULL,
        body TEXT NOT NULL,
        connected_at TEXT
      );
    `);

    // Migrate older SQLite databases created before join_token / allow_self_register
    const roomCols = this.db.prepare(`PRAGMA table_info(rooms)`).all() as Array<Record<string, unknown>>;
    const colNames = new Set(roomCols.map((c) => String(c.name)));
    if (!colNames.has('join_token')) {
      this.db.exec(`ALTER TABLE rooms ADD COLUMN join_token TEXT`);
    }
    if (!colNames.has('allow_self_register')) {
      this.db.exec(`ALTER TABLE rooms ADD COLUMN allow_self_register INTEGER NOT NULL DEFAULT 1`);
    }
    const missingJoin = this.db
      .prepare(`SELECT id FROM rooms WHERE join_token IS NULL OR join_token = ''`)
      .all() as Array<Record<string, unknown>>;
    for (const row of missingJoin) {
      this.db
        .prepare(`UPDATE rooms SET join_token = ? WHERE id = ?`)
        .run(randomToken('cjoin'), String(row.id));
    }
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_rooms_join_token ON rooms (join_token)`);
  }

  close(): void {
    this.capabilities.clear();
    this.db.close();
  }

  // ---------- Rooms ----------

  ensureDefaultRoom(options?: {
    name?: string;
    repoUrl?: string | null;
    seedDefaults?: boolean;
  }): { room: Room; created: boolean; members: Member[] } {
    const existing = this.listRooms();
    if (existing.length > 0) {
      const room = existing[0];
      return { room, created: false, members: this.listMembersWithTokens(room.id) };
    }

    const room = this.createRoom(options?.name ?? 'shared-project', options?.repoUrl ?? null);
    const members: Member[] = [];
    if (options?.seedDefaults !== false) {
      members.push(this.createMember(room.id, { owner: 'you', agentTool: 'codex' }));
      members.push(this.createMember(room.id, { owner: 'friend', agentTool: 'dsh' }));
    }
    return { room, created: true, members };
  }

  createRoom(name: string, repoUrl: string | null = null): Room {
    if (this.hosted && Number(this.db.prepare('SELECT COUNT(*) AS n FROM rooms').get()?.n) >= 10000) {
      throw new InputError('Hosted room capacity reached');
    }
    const room: Room = {
      id: randomId('room', 6),
      name: name.trim() || 'shared-project',
      repoUrl: repoUrl?.trim() || null,
      adminToken: randomToken('cadm'),
      joinToken: randomToken('cjoin'),
      allowSelfRegister: true,
      createdAt: nowIso(),
    };
    this.db
      .prepare(
        `INSERT INTO rooms (id, name, repo_url, admin_token, join_token, allow_self_register, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        room.id,
        room.name,
        room.repoUrl,
        room.adminToken,
        room.joinToken,
        room.allowSelfRegister ? 1 : 0,
        room.createdAt
      );
    return room;
  }

  listRooms(): Room[] {
    const rows = this.db
      .prepare(
        `SELECT id, name, repo_url, admin_token, join_token, allow_self_register, created_at
         FROM rooms ORDER BY created_at ASC`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map(this.mapRoom);
  }

  getRoom(roomId: string): Room | null {
    const row = this.db
      .prepare(
        `SELECT id, name, repo_url, admin_token, join_token, allow_self_register, created_at
         FROM rooms WHERE id = ?`
      )
      .get(roomId) as Record<string, unknown> | undefined;
    return row ? this.mapRoom(row) : null;
  }

  getRoomByAdminToken(adminToken: string): Room | null {
    const row = this.db
      .prepare(
        `SELECT id, name, repo_url, admin_token, join_token, allow_self_register, created_at
         FROM rooms WHERE admin_token = ?`
      )
      .get(adminToken) as Record<string, unknown> | undefined;
    return row ? this.mapRoom(row) : null;
  }

  getRoomByJoinToken(joinToken: string): Room | null {
    const row = this.db
      .prepare(
        `SELECT id, name, repo_url, admin_token, join_token, allow_self_register, created_at
         FROM rooms WHERE join_token = ?`
      )
      .get(joinToken) as Record<string, unknown> | undefined;
    return row ? this.mapRoom(row) : null;
  }

  rotateJoinToken(roomId: string): Room | null {
    const current = this.getRoom(roomId);
    if (!current) return null;
    const nextToken = randomToken('cjoin');
    this.db.prepare(`UPDATE rooms SET join_token = ? WHERE id = ?`).run(nextToken, roomId);
    return { ...current, joinToken: nextToken };
  }

  updateRoom(
    roomId: string,
    patch: { name?: string; repoUrl?: string | null; allowSelfRegister?: boolean }
  ): Room | null {
    const current = this.getRoom(roomId);
    if (!current) return null;
    const nextName = patch.name !== undefined ? patch.name.trim() || current.name : current.name;
    const nextRepo = patch.repoUrl !== undefined ? patch.repoUrl?.trim() || null : current.repoUrl;
    const nextAllow =
      patch.allowSelfRegister !== undefined ? Boolean(patch.allowSelfRegister) : current.allowSelfRegister;
    this.db
      .prepare(`UPDATE rooms SET name = ?, repo_url = ?, allow_self_register = ? WHERE id = ?`)
      .run(nextName, nextRepo, nextAllow ? 1 : 0, roomId);
    if (nextRepo !== current.repoUrl) {
      this.capabilities.clear(roomId);
      this.recordEvent(roomId, 'room_updated', 'admin', null, 'Updated the project repository', {});
    }
    return { ...current, name: nextName, repoUrl: nextRepo, allowSelfRegister: nextAllow };
  }

  // The newest unused link replaces earlier links. Existing browser sessions
  // are independent and never receive the room's permanent admin token.
  issueOwnerLogin(roomId: string) {
    const ticket = randomToken('clogin');
    const expiresAt = Date.now() + 10 * 60_000;
    this.db.prepare('DELETE FROM owner_logins WHERE expires_at <= ?').run(Date.now());
    this.db.prepare("INSERT OR REPLACE INTO owner_logins VALUES (?, ?, 'ticket', ?)")
      .run(credentialHash(ticket), roomId, expiresAt);
    return { roomId, ticket, expiresAt };
  }

  redeemOwnerLogin(ticket: string) {
    const session = randomToken('cbrowser');
    const now = Date.now();
    // One atomic exchange, even for simultaneous clicks or multiple workers.
    const row = this.db.prepare(`UPDATE owner_logins SET digest = ?, kind = 'session', expires_at = ?
      WHERE digest = ? AND kind = 'ticket' AND expires_at > ? RETURNING room_id`)
      .get(credentialHash(session), now + ownerSessionSeconds * 1000, credentialHash(ticket), now);
    return row ? { roomId: String(row.room_id), session } : null;
  }

  hasOwnerSession(roomId: string, session: string) {
    return !!this.db.prepare(`SELECT 1 FROM owner_logins
      WHERE digest = ? AND room_id = ? AND kind = 'session' AND expires_at > ?`)
      .get(credentialHash(session), roomId, Date.now());
  }

  endOwnerSession(session: string) {
    this.db.prepare("DELETE FROM owner_logins WHERE digest = ? AND kind = 'session'").run(credentialHash(session));
  }

  updateProfile(id: string, input: Partial<Profile>) {
    this.humans.update(id, input);
    for (const room of this.humans.rooms(id)) {
      this.recordEvent(room.id, 'room_updated', 'human', null, 'Updated a public profile', {});
    }
  }

  // ---------- Members ----------

  createMember(
    roomId: string,
    input: { owner: string; agentTool: string; handle?: string; enrollment?:Enrollment },
    pending?: ChannelEvent[]
  ): Member {
    if (!pending && !this.db.isTransaction) return this.intake.atomic(events=>this.createMember(roomId,input,events));
    this.admission.expire();
    if (this.hosted && Number(this.db.prepare('SELECT COUNT(*) AS n FROM members WHERE room_id = ? AND revoked_at IS NULL').get(roomId)?.n) >= 200) {
      throw new InputError('Room session limit reached. Revoke unused sessions first.');
    }
    if (input.owner.length > 80 || input.agentTool.length > 80 || (input.handle?.length ?? 0) > 256) {
      throw new InputError('Session name is too long');
    }
    const agentTool = sanitizeHandlePart(input.agentTool);
    const owner = agentTool === 'human' ? displayName(input.owner) : sanitizeHandlePart(input.owner);
    const baseHandle = agentTool === 'human'
      ? displayName(input.handle || owner).toLowerCase()
      : input.handle
        ? input.handle.trim().toLowerCase().replace(/[^a-z0-9/._-]+/g, '-')
        : `${owner}/${agentTool}`;

    // Ensure unique handle within room (append -2, -3 if needed)
    let handle = baseHandle;
    let suffix = 2;
    while (
      this.db
        .prepare(`SELECT 1 FROM members WHERE room_id = ? AND handle = ?`)
        .get(roomId, handle) || this.directory.reserved(handle)
    ) {
      handle = `${baseHandle}-${suffix++}`;
    }

    const member: Member = {
      id: randomId('mem', 6),
      roomId,
      handle,
      owner,
      agentTool,
      token: randomToken('cc'),
      branch: null,
      task: null,
      status: 'idle',
      lastSeenAt: null,
      createdAt: nowIso(),
      revokedAt: null,
    };

    this.db
      .prepare(
        `INSERT INTO members (
          id, room_id, handle, owner, agent_tool, token, branch, task, status, last_seen_at, created_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        member.id,
        member.roomId,
        member.handle,
        member.owner,
        member.agentTool,
        member.token,
        member.branch,
        member.task,
        member.status,
        member.lastSeenAt,
        member.createdAt,
        member.revokedAt
      );

    if (agentTool !== 'human') this.directory.enroll(member.id,input.enrollment);
    this.recordEvent(roomId, 'member_created', member.handle, null, `Invited ${member.handle} (${member.agentTool})`, {
      memberId: member.id,
      handle: member.handle,
      agentTool: member.agentTool,
    }, pending);

    return member;
  }

  getMemberByToken(token: string): Member | null {
    const row = this.db
      .prepare(
        `SELECT id, room_id, handle, owner, agent_tool, token, branch, task, status, last_seen_at, created_at, revoked_at
         FROM members
         WHERE token = ? AND revoked_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM admission_requests r WHERE r.member_id=members.id)
           AND NOT EXISTS (SELECT 1 FROM native_host_requests h WHERE h.member=members.id)`
      )
      .get(token) as Record<string, unknown> | undefined;
    return row ? this.mapMember(row) : null;
  }

  getMemberById(memberId: string): Member | null {
    const row = this.db
      .prepare(
        `SELECT id, room_id, handle, owner, agent_tool, token, branch, task, status, last_seen_at, created_at, revoked_at
         FROM members WHERE id = ?`
      )
      .get(memberId) as Record<string, unknown> | undefined;
    return row ? this.mapMember(row) : null;
  }

  getMemberByHandle(roomId: string, handle: string): Member | null {
    const normalized = handle.trim().toLowerCase();
    const row = this.db
      .prepare(
        `SELECT id, room_id, handle, owner, agent_tool, token, branch, task, status, last_seen_at, created_at, revoked_at
         FROM members
         WHERE room_id = ? AND LOWER(handle) = ? AND revoked_at IS NULL`
      )
      .get(roomId, normalized) as Record<string, unknown> | undefined;
    return row ? this.mapMember(row) : null;
  }

  registerAgent(
    roomId: string,
    input: {
      owner: string;
      agentTool: string;
      handle?: string;
      branch?: string;
      task?: string;
      enrollment?: Enrollment;
      taskPublicKey?: string;
    }, pending?:ChannelEvent[]
  ): { member: Member; created: boolean } {
    if (!pending && !this.db.isTransaction) return this.intake.atomic(events=>this.registerAgent(roomId,input,events));
    const room = this.getRoom(roomId);
    if (!room) {
      throw new Error('Room not found');
    }
    if (!room.allowSelfRegister) {
      throw new Error('Self-registration is currently disabled for this room');
    }

    const agentTool = sanitizeHandlePart(input.agentTool);
    // createMember normalizes handles and preserves names for human participants.
    const owner = agentTool === 'human' ? input.owner : sanitizeHandlePart(input.owner);
    const desiredHandle = input.handle?.trim() || undefined;

    // Always create a distinct unique account + unique access key (auto-suffixes handle if taken)
    const member = this.createMember(roomId, {
      owner,
      agentTool,
      handle: desiredHandle, enrollment:input.enrollment,
    },pending);
    if(input.taskPublicKey)this.intake.bind(member,input.taskPublicKey);

    if (input.task?.trim() || input.branch?.trim()) {
      this.checkin(member, {
        task: input.task?.trim() || 'registered & ready',
        branch: input.branch,
        status: 'working',
      },pending);
    } else {
      this.touchMember(member.id);
    }

    return { member: this.getMemberById(member.id)!, created: true };
  }

  listMembersWithTokens(roomId: string): Member[] {
    this.admission.expire();
    const rows = this.db
      .prepare(
        `SELECT id, room_id, handle, owner, agent_tool, token, branch, task, status, last_seen_at, created_at, revoked_at
         FROM members
         WHERE room_id = ? AND revoked_at IS NULL
         ORDER BY created_at ASC`
      )
      .all(roomId) as Array<Record<string, unknown>>;
    return rows.map(this.mapMember);
  }

  isListening(member: string) {
    return this.mentionWaits.has(member);
  }

  listPublicMembers(roomId: string): PublicMember[] {
    const open = this.intake.modesForRoom(roomId);
    const members=this.listMembersWithTokens(roomId);
    const cards=roomPersonas(this.db,roomId);
    return members.map(({ token: _token, ...pub }) => ({
      ...pub, listening: this.waiting.has(pub.id), listeningForMentions: this.mentionWaits.has(pub.id),
      ...(pub.agentTool !== 'human' && { persona:cards.get(pub.id), acceptsTasks: open.has(pub.id),taskMode:open.get(pub.id)??'chat_only' as const }),
    }));
  }

  intakeChanged(m: Member, enabled: boolean, events: ChannelEvent[]) {
    this.recordEvent(m.roomId, 'room_updated', m.handle, null,
      enabled ? 'Accepting tasks' : 'Task intake closed', { memberId: m.id, acceptsTasks: enabled }, events);
  }

  permissionChanged(m:Member,seq:number,events:ChannelEvent[],approvalVersion?:number) {
    this.recordEvent(m.roomId,'room_updated',m.handle,m.handle,'Task permission updated',
      {authorizedTask:seq,recipient:m.id,...(approvalVersion && {approvalVersion})},events);
  }

  taskChanged(m:Member,seq:number,change:string,summary:string,recipient:string,events:ChannelEvent[]) {
    return this.recordEvent(m.roomId,'room_updated',m.handle,null,'Task #'+seq+' · '+summary,
      {taskChange:seq,change,summary,recipient},events);
  }

  reviewChanged(m:Member,seq:number,events:ChannelEvent[]) {
    this.recordEvent(m.roomId,'room_updated',m.handle,null,'Task review updated',{reviewedTask:seq},events);
  }

  queueChanged(room:string, events:ChannelEvent[]) {
    this.recordEvent(room,'room_updated','system',null,'Task queue updated',{queueChanged:true},events);
  }

  revokeMember(roomId: string, memberId: string, pending?: ChannelEvent[]): boolean {
    const member = this.getMemberById(memberId);
    if (!member || member.roomId !== roomId || member.revokedAt) {
      return false;
    }
    const ts = nowIso();
    this.db.prepare(`UPDATE members SET revoked_at = ?, status = 'offline' WHERE id = ?`).run(ts, memberId);
    this.humans.unlinkMember(memberId);
    this.capabilities.withdraw(roomId, memberId);
    this.workRouting.withdraw(memberId);
    this.follow.forget(memberId);
    // Release any active claims held by the revoked member
    this.db
      .prepare(`UPDATE claims SET released_at = ? WHERE room_id = ? AND member_id = ? AND released_at IS NULL`)
      .run(ts, roomId, memberId);

    this.recordEvent(roomId, 'member_revoked', member.handle, null, `Revoked ${member.handle} and released its claims`, {
      memberId,
      handle: member.handle,
    }, pending);
    return true;
  }

  // ---------- Check-in / Presence ----------

  touchMember(memberId: string): void {
    this.db.prepare(`UPDATE members SET last_seen_at = ? WHERE id = ?`).run(nowIso(), memberId);
  }

  checkin(
    member: Member,
    input: {
      branch?: string;
      task: string;
      status?: PresenceStatus;
      finished?: boolean;
      availability?: unknown;
    }, pending?: ChannelEvent[]
  ): PublicMember {
    const ts = nowIso();
    const status: PresenceStatus = input.status ?? 'working';
    if (!['working', 'blocked', 'reviewing', 'idle', 'offline'].includes(status) ||
        input.task.length > 2048 || (input.branch?.length ?? 0) > 256) {
      throw new InputError('Invalid status, task or branch');
    }
    const offer = input.availability === undefined ? undefined :
      this.workRouting.validate(member, input.availability, status);
    const branch = input.branch !== undefined ? input.branch.trim() || null : member.branch;
    const task = input.task.trim();

    this.db
      .prepare(
        `UPDATE members
         SET branch = ?, task = ?, status = ?, last_seen_at = ?
         WHERE id = ?`
      )
      .run(branch, task, status, ts, member.id);
    if (status === 'offline' || status === 'blocked' || input.finished) {
      this.capabilities.withdraw(member.roomId, member.id);
      this.workRouting.withdraw(member.id);
      if (status === 'offline') this.follow.forget(member.id);
    } else if (offer !== undefined) this.workRouting.publish(member, offer);

    this.recordEvent(
      member.roomId,
      'checkin',
      member.handle,
      null,
      `${member.handle} checked in (${status}${branch ? ` on ${branch}` : ''}): ${task}`,
      { branch, task, status, ...(status === 'offline' && input.finished && { finished: true }) },pending
    );

    if (offer && !input.finished) this.workQueue.wake(member.roomId);
    const updated = this.getMemberById(member.id)!;
    const { token: _token, ...pub } = updated;
    return pub;
  }

  // ---------- Claims & Conflict Prevention ----------

  listActiveClaims(roomId: string): Claim[] {
    const ts = nowIso();
    const rows = this.db
      .prepare(
        `SELECT
           c.id, c.room_id, c.member_id, c.scope, c.intent,
           c.created_at, c.updated_at, c.expires_at, c.released_at, c.forced,
           m.handle AS member_handle, m.agent_tool AS member_tool, m.branch AS member_branch
         FROM claims c
         JOIN members m ON m.id = c.member_id
         WHERE c.room_id = ?
           AND c.released_at IS NULL
           AND c.expires_at > ?
           AND m.revoked_at IS NULL
         ORDER BY c.updated_at DESC`
      )
      .all(roomId, ts) as Array<Record<string, unknown>>;
    return rows.map(this.mapClaim);
  }

  claimScopes(
    member: Member,
    input: {
      scopes: string[];
      intent: string;
      ttlMinutes?: number;
      force?: boolean;
    }
  ): ClaimResult {
    if (input.scopes.length > 32 || input.scopes.some(s => typeof s !== 'string' || s.length > 256)) {
      throw new InputError('Claim at most 32 paths, each up to 256 characters');
    }
    const cleanedScopes = Array.from(
      new Set(
        input.scopes
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => normalizeScope(s))
      )
    );
    if (cleanedScopes.length === 0) {
      return { ok: false, forced: false, granted: [], conflicts: [] };
    }

    if (input.intent.length > 1024 || (input.ttlMinutes !== undefined && !Number.isFinite(input.ttlMinutes))) {
      throw new InputError('Invalid claim intent or duration');
    }
    const ttl = Math.min(Math.max(Math.round(input.ttlMinutes ?? 45), 5), 240);
    const force = !this.hosted && input.force === true;
    const intent = input.intent.trim() || 'working on scope';

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.touchMember(member.id);
      const activeClaims = this.listActiveClaims(member.roomId);
      if (this.hosted && new Set([...activeClaims.map(c => c.scope), ...cleanedScopes]).size > 256) {
        throw new InputError('Room has too many active claims. Release unused paths first.');
      }
      const otherClaims = activeClaims.filter((c) => c.memberId !== member.id);
      const ownClaims = activeClaims.filter((c) => c.memberId === member.id);

      const conflicts: ClaimConflict[] = [];
      for (const reqScope of cleanedScopes) {
        for (const other of otherClaims) {
          if (scopesOverlap(reqScope, other.scope)) {
            conflicts.push({
              requestedScope: reqScope,
              existingClaim: other,
              reason: describeOverlap(reqScope, other.scope),
            });
            if (!force) break;
          }
        }
      }

      if (conflicts.length > 0 && !force) {
        this.db.exec('COMMIT');
        const conflictTargets = Array.from(new Set(conflicts.map((c) => c.existingClaim.memberHandle))).join(', ');
        this.recordEvent(
          member.roomId,
          'claim_conflict',
          member.handle,
          conflicts[0]?.existingClaim.memberHandle ?? null,
          `Conflict prevented: ${member.handle} tried to claim [${cleanedScopes.join(', ')}] overlapping ${conflictTargets}`,
          { requestedScopes: cleanedScopes, conflicts }
        );
        return { ok: false, forced: false, granted: [], conflicts };
      }

      const ts = nowIso();
      const expiresAt = addMinutesIso(ttl);
      const grantedIds: string[] = [];

      for (const scope of cleanedScopes) {
        const existingOwn = ownClaims.find((c) => c.scope === scope);
        if (existingOwn) {
          this.db
            .prepare(
              `UPDATE claims
               SET intent = ?, updated_at = ?, expires_at = ?, forced = ?
               WHERE id = ?`
            )
            .run(intent, ts, expiresAt, force && conflicts.length > 0 ? 1 : existingOwn.forced ? 1 : 0, existingOwn.id);
          grantedIds.push(existingOwn.id);
        } else {
          const id = randomId('clm', 6);
          this.db
            .prepare(
              `INSERT INTO claims (
                id, room_id, member_id, scope, intent, created_at, updated_at, expires_at, released_at, forced
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
            )
            .run(id, member.roomId, member.id, scope, intent, ts, ts, expiresAt, force && conflicts.length > 0 ? 1 : 0);
          grantedIds.push(id);
        }
      }

      this.db.exec('COMMIT');

      const refreshed = this.listActiveClaims(member.roomId);
      const granted = refreshed.filter((c) => grantedIds.includes(c.id));

      this.recordEvent(
        member.roomId,
        'claim',
        member.handle,
        null,
        `${member.handle} ${force && conflicts.length > 0 ? 'FORCE-claimed' : 'claimed'} [${cleanedScopes.join(', ')}]: ${intent}`,
        { scopes: cleanedScopes, intent, expiresAt, forced: force && conflicts.length > 0, conflicts }
      );

      if (force && conflicts.length > 0) {
        const holders = Array.from(new Set(conflicts.map((c) => c.existingClaim.memberHandle))).join(', ');
        this.postMessage(member.roomId, {
          fromMemberId: member.id,
          fromHandle: member.handle,
          fromTool: member.agentTool,
          toHandle: conflicts[0]?.existingClaim.memberHandle ?? 'all',
          kind: 'system',
          body: `⚠️ Force-claimed [${cleanedScopes.join(', ')}] while ${holders} held overlapping claim(s). Intent: ${intent}`,
          relatedScopes: cleanedScopes,
        });
      }

      return { ok: true, forced: force && conflicts.length > 0, granted, conflicts };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  releaseScopes(
    member: Member,
    input: {
      claimIds?: string[];
      scopes?: string[];
      all?: boolean;
      handoffNote?: string;
      commitOrBranch?: string;
    }
  ): ReleaseResult {
    this.touchMember(member.id);
    const activeOwn = this.listActiveClaims(member.roomId).filter((c) => c.memberId === member.id);
    const normalizedTargets = new Set((input.scopes ?? []).map((s) => normalizeScope(s)));
    const idTargets = new Set(input.claimIds ?? []);

    const toRelease = activeOwn.filter((c) => {
      if (input.all) return true;
      if (idTargets.size === 0 && normalizedTargets.size === 0) return true;
      return idTargets.has(c.id) || normalizedTargets.has(c.scope);
    });

    const ts = nowIso();
    for (const c of toRelease) {
      this.db.prepare(`UPDATE claims SET released_at = ?, updated_at = ? WHERE id = ?`).run(ts, ts, c.id);
    }

    if (toRelease.length > 0) {
      const scopesText = toRelease.map((c) => c.scope).join(', ');
      this.recordEvent(
        member.roomId,
        'release',
        member.handle,
        null,
        `${member.handle} released [${scopesText}]${input.handoffNote ? ` — ${input.handoffNote}` : ''}`,
        {
          releasedScopes: toRelease.map((c) => c.scope),
          handoffNote: input.handoffNote ?? null,
          commitOrBranch: input.commitOrBranch ?? null,
        }
      );
    }

    let handoffMessage: Message | null = null;
    if (input.handoffNote?.trim()) {
      const refSuffix = input.commitOrBranch?.trim() ? ` (ref: ${input.commitOrBranch.trim()})` : '';
      handoffMessage = this.postMessage(member.roomId, {
        fromMemberId: member.id,
        fromHandle: member.handle,
        fromTool: member.agentTool,
        toHandle: 'all',
        kind: 'handoff',
        body: `${input.handoffNote.trim()}${refSuffix}`,
        relatedScopes: toRelease.map((c) => c.scope),
      });
    }

    return {
      released: toRelease.map((c) => ({ ...c, releasedAt: ts })),
      handoffMessage,
    };
  }

  adminForceReleaseClaim(roomId: string, claimId: string, actorHandle = 'human/admin'): boolean {
    const active = this.listActiveClaims(roomId).find((c) => c.id === claimId);
    if (!active) return false;
    const ts = nowIso();
    this.db.prepare(`UPDATE claims SET released_at = ?, updated_at = ? WHERE id = ?`).run(ts, ts, claimId);
    this.recordEvent(
      roomId,
      'release',
      actorHandle,
      active.memberHandle,
      `${actorHandle} manually released ${active.memberHandle}'s claim on [${active.scope}]`,
      { claimId, scope: active.scope, previousHolder: active.memberHandle }
    );
    return true;
  }

  // ---------- Messages ----------

  // Run once the hosted service binds its port. Persist the marker and all
  // deliveries atomically, including a release with no existing rooms.
  publishRelease(release: { id: string; notes: string[]; listenerNotice?: string }): number {
    const pending: ChannelEvent[] = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const applied = this.db.prepare('INSERT OR IGNORE INTO published_releases (id, published_at) VALUES (?, ?)')
        .run(release.id, nowIso());
      if (applied.changes) {
        const body = ['Concord 更新 · ' + release.id, ...release.notes.map(line => '• ' + line)].join('\n');
        for (const room of this.db.prepare('SELECT id FROM rooms').all()) {
          this.postMessage(String(room.id), {
            fromHandle: 'Concord', fromTool: 'concord', kind: 'system', toHandle: 'all', body,
          }, pending);
          // Keep one actionable notice per agent, including offline sessions.
          // No new message or @mention is generated on reconnect.
          if (release.listenerNotice) {
            this.db.prepare(
              "INSERT OR REPLACE INTO listener_notices(member_id, room_id, version, event_seq, body) " +
              "SELECT id, room_id, ?, ?, ? FROM members WHERE room_id = ? AND revoked_at IS NULL AND agent_tool <> 'human'"
            ).run(release.id, pending.at(-1)!.seq, release.listenerNotice, String(room.id));
          }
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    // No live subscriber should see a partial release or a rolled-back notice.
    for (const event of pending) this.events.emit(event);
    return pending.length;
  }

  listenerNotice(member: PublicMember) {
    if (member.agentTool === 'human' || member.revokedAt) return undefined;
    const notice = this.db.prepare(
      'SELECT version, event_seq AS seq, body FROM listener_notices ' +
      'WHERE member_id = ? AND room_id = ? AND connected_at IS NULL'
    ).get(member.id, member.roomId);
    if (!notice) return undefined;
    return { version: String(notice.version), seq: Number(notice.seq), body: String(notice.body) };
  }

  confirmListener(member: Member, version: string) {
    if (version !== currentRelease.id || member.agentTool === 'human' || member.revokedAt) return;
    this.db.prepare(
      'UPDATE listener_notices SET connected_at = ? WHERE member_id = ? AND room_id = ? AND version = ? AND connected_at IS NULL'
    ).run(nowIso(), member.id, member.roomId, version);
  }

  findAssignment(roomId: string, deliveryKey: string) {
    const row = this.db.prepare(`SELECT seq, payload_json FROM events
      WHERE room_id=? AND type='message' AND json_extract(payload_json,'$.assignment.recipient') IS NOT NULL
      AND json_extract(payload_json,'$.assignment.deliveryKey')=? LIMIT 1`).get(roomId, deliveryKey);
    return row && { seq: Number(row.seq), message: JSON.parse(String(row.payload_json)).message as Message };
  }

  assignmentStatus(member: Member, sourceId: string) {
    return this.assignmentProgress(member, sourceId).status;
  }

  assignmentProgress(member: Member, sourceId: string) {
    const row = this.db.prepare(
      "SELECT kind, body, created_at, related_scopes_json FROM messages WHERE room_id = ? AND from_member_id = ? AND reply_to = ? " +
      "AND kind IN ('task_accepted', 'task_declined', 'task_working', 'task_blocked', 'task_done') ORDER BY seq DESC LIMIT 1"
    ).get(member.roomId, member.id, sourceId);
    return { status: row ? String(row.kind) : 'pending',
      deliveryMethod: this.deliveryMethods.get(sourceId)?.get(member.id),
      queued: !row && !!this.queued.get(sourceId)?.has(member.id),
      result: row ? String(row.body) : null, at: row ? String(row.created_at) : null,
      scopes: row ? JSON.parse(String(row.related_scopes_json)) as string[] : [] };
  }

  // Use the addressees captured at send time, including secondary mentions.
  // Replies, ordinary broadcasts and self-mentions never start a turn.
  private addressedMessage(member: Member, ev: ChannelEvent): Message | null {
    if (ev.roomId !== member.roomId || ev.type !== 'message') return null;
    const msg = ev.payload.message as Message | undefined;
    if (!msg || msg.kind === 'assignment' || msg.fromMemberId === member.id || msg.replyTo) return null;
    // "all" is also the default destination of ordinary chat. Only an explicit
    // @all snapshots the room membership. Late joiners cannot replay old pings.
    const everyone = ev.payload.mentionAllMemberIds;
    if (Array.isArray(everyone)) return everyone.includes(member.id) ? msg : null;
    const ids=ev.payload.mentionMemberIds;
    if(Array.isArray(ids))return ids.includes(member.id)?msg:null;
    const mentions = Array.isArray(ev.payload.mentions) ? ev.payload.mentions : [];
    return member.handle !== 'all' && (ev.targetHandle === member.handle || mentions.includes(member.handle)) ? msg : null;
  }

  getMention(member: Member, eventSeq: number) {
    const [event] = this.listEventsSince(member.roomId, eventSeq - 1, 1);
    if (event?.seq !== eventSeq) return null;
    const message = this.addressedMessage(member, event);
    if (!message) return null;
    return { message, replyId: this.mentionReply(member, message.id) };
  }

  private mentionReply(member: Member, id: string) {
    const reply = this.db.prepare(`
      SELECT reply_id AS id FROM mention_answers WHERE member_id=? AND original_id=?
      UNION ALL SELECT id FROM messages WHERE room_id=? AND from_member_id=? AND reply_to=? LIMIT 1
    `).get(member.id, id, member.roomId, member.id, id);
    return reply ? String(reply.id) : null;
  }

  // Only original event metadata can prove a direct, secondary or @all address.
  // Never infer coverage from a sender, a board sequence or text in a post.
  private addressedOriginals(member: Member, ids: string[]) {
    const rows = this.db.prepare(`
      SELECT * FROM events WHERE room_id=? AND type='message'
        AND json_extract(payload_json,'$.message.id') IN (SELECT value FROM json_each(?))
    `).all(member.roomId, JSON.stringify(ids));
    const originals = new Map<string, Message>();
    for (const row of rows) {
      const message = this.addressedMessage(member, this.mapEvent(row));
      if (message && message.kind !== 'system') originals.set(message.id, message);
    }
    return originals;
  }

  // Preserve immutable @all and secondary targets on the light room view.
  // A later member with a reused short name must never inherit a reminder.
  inboxFlags(room:string,messages:Message[],viewer?:Member) {
    const rows=this.db.prepare(`SELECT * FROM events WHERE room_id=? AND type='message'
      AND json_extract(payload_json,'$.message.id') IN (SELECT value FROM json_each(?))`)
      .all(room,JSON.stringify(messages.map(m=>m.id)));
    const flags=new Map<string,{everyone?:true;addressed?:true}>();
    for(const row of rows) {
      const event=this.mapEvent(row), message=event.payload.message as Message;
      const everyone=event.payload.mentionAllMemberIds;
      if(Array.isArray(everyone)&&(!viewer||everyone.includes(viewer.id)))flags.set(message.id,{everyone:true});
      else if(viewer&&this.addressedMessage(viewer,event))flags.set(message.id,{addressed:true});
    }
    return flags;
  }

  boardMentions(member: Member, messages: Message[]) {
    return [...this.addressedOriginals(member, messages.map(m => m.id)).keys()]
      .filter(id => !this.mentionReply(member, id));
  }

  // Commit the answer and ALL associations together before waking a listener.
  respond(member: Member, ids: unknown, body: unknown) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 ||
        ids.some(id => typeof id !== 'string' || !/^msg_[a-f0-9]{12}$/.test(id)) ||
        typeof body !== 'string' || !body.trim() || body.length > 8000) {
      throw new InputError('Supply original message IDs and one public answer.');
    }
    const selected = [...new Set<string>(ids)];
    const digest = crypto.createHash('sha256').update(JSON.stringify([selected, body.trim()])).digest('hex');
    const pending: ChannelEvent[] = [];
    let result;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (member.agentTool === 'human' || this.getMemberByToken(member.token)?.id !== member.id) {
        throw new InputError('Active agent required.');
      }
      const originals = this.addressedOriginals(member, selected);
      const first = originals.get(selected[0]);
      if (!first || originals.size !== selected.length || (selected.length > 1 && !first.fromMemberId) ||
          [...originals.values()].some(m => m.fromMemberId !== first.fromMemberId)) {
        throw new InputError('Select only your own mentions from one sender in this room.');
      }
      const prior = this.db.prepare('SELECT reply_id FROM mention_answers WHERE member_id=? AND original_id=? AND request_hash=?')
        .get(member.id, first.id, digest);
      if (prior) {
        result = { id: String(prior.reply_id), duplicate: true };
      } else {
        if (selected.some(id => this.mentionReply(member, id))) throw new InputError('Already answered. Refresh the board.');
        const answer = this.postMessage(member.roomId, {
          fromMemberId: member.id, fromHandle: member.handle, fromTool: member.agentTool,
          toHandle: first.fromMemberId ? first.fromHandle : null, body, replyTo: first.id,
          answeredMentionIds: selected,
        }, pending);
        const link = this.db.prepare('INSERT INTO mention_answers(member_id,original_id,reply_id,request_hash) VALUES(?,?,?,?)');
        for (const id of selected) link.run(member.id, id, answer.id, digest);
        result = { id: answer.id, duplicate: false };
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    for (const event of pending) this.events.emit(event);
    return { ...result, answeredMentionIds: selected };
  }

  // An explicit answer may wake its original author for information only.
  // It is never a new mention, even when its text includes an @ address.
  private answerNotice(member:Member, event:ChannelEvent) {
    if(event.type!=='message'||event.roomId!==member.roomId)return null;
    const message=event.payload.message as Message|undefined;
    if(!message?.replyTo || !message.fromMemberId || message.fromMemberId===member.id ||
      !['update','question','blocker','handoff'].includes(message.kind))return null;
    const source=this.db.prepare(`
      SELECT 1 FROM messages m JOIN members s ON s.room_id=m.room_id
      WHERE m.room_id=? AND m.id=? AND m.from_member_id=? AND m.reply_to IS NULL
        AND m.kind NOT IN ('system','assignment') AND s.id=? AND s.handle=? AND s.agent_tool=?
        AND s.agent_tool!='human' AND s.revoked_at IS NULL
    `).get(member.roomId,message.replyTo,member.id,message.fromMemberId,message.fromHandle,message.fromTool);
    return source ? message : null;
  }

  dialogNotice(member:Member, seq:number) {
    const [ev]=this.listEventsSince(member.roomId,seq-1,1);
    const answer=ev?.seq===seq && this.answerNotice(member,ev);
    return answer ? {message:answer,readOnly:true,replyId:null} : this.mentionDelivery(member,seq);
  }

  reportDelivery(member:Member,seq:number,method:unknown, messageId?:unknown) {
    const item=this.dialogNotice(member,seq);
    if(!item || (messageId !== undefined && messageId !== item.message.id))return null;
    return { method: this.recordDelivery(member, item.message.id, method, !item.replyId) };
  }

  // Callers have already checked the addressed dialog or task envelope.
  // Transport is private to the endpoints and never adds a message or event.
  recordDelivery(member: Member, key: string, method: unknown, pending: boolean) {
    if (method !== 'steered' && method !== 'queued' && method !== 'unconfirmed')
      throw new InputError('Unknown delivery method.');
    const seen=this.deliveryMethods.get(key)??new Map<string,'steered'|'queued'|'unconfirmed'>();
    const previous=seen.get(member.id);
    if(!previous || previous==='unconfirmed')seen.set(member.id,method);
    this.deliveryMethods.set(key,seen);
    if(this.deliveryMethods.size>1000)this.deliveryMethods.delete(this.deliveryMethods.keys().next().value!);
    if(seen.get(member.id)==='queued' && pending)this.markQueued(member,key);
    return seen.get(member.id);
  }

  deliveryReceipt(member:Member,id:string) {
    const source=this.db.prepare('SELECT from_member_id FROM messages WHERE id=? AND room_id=?')
      .get(id,member.roomId);
    if(source?.from_member_id!==member.id || this.getMemberByToken(member.token)?.id!==member.id)return null;
    const methods=this.deliveryMethods.get(id)??new Map();
    const ids=new Set<string>([...methods.keys(),...this.queued.get(id)??[]]);
    // An answer may precede a transport report, or outlive the ephemeral
    // cache. Only include original addressees, never other participants who
    // happened to reply to the same message.
    const answers = this.db.prepare(`
      SELECT m.id FROM members m WHERE m.room_id=? AND m.revoked_at IS NULL AND (
        EXISTS (SELECT 1 FROM mention_answers WHERE member_id=m.id AND original_id=?) OR
        EXISTS (SELECT 1 FROM messages WHERE room_id=m.room_id AND from_member_id=m.id AND reply_to=?)
      )
    `).all(member.roomId, id, id);
    for (const answer of answers) ids.add(String(answer.id));
    return {messageId:id,untrusted:true,transient:true,recipients:[...ids].flatMap(target=>{
      const peer=this.getMemberById(target);
      if(!peer||peer.revokedAt||peer.roomId!==member.roomId)return [];
      const method = methods.get(target) ?? (this.queued.get(id)?.has(target) ? 'queued' : null);
      if (!method && !this.addressedOriginals(peer, [id]).has(id)) return [];
      return [{memberId:target,handle:peer.handle,method,
        replied:!!this.mentionReply(peer,id)}];
    })};
  }

  // This hint is local to the recipient's notification flow. It never alters
  // how room history, other recipients, approvals or explicit replies work.
  mentionDelivery(member: Member, eventSeq: number) {
    const item = this.getMention(member, eventSeq);
    if (!item || item.replyId) return item;
    const updateId = matchingUpdate(this.db, member, item.message);
    return updateId ? { ...item, updateId } : item;
  }

  replyTarget(roomId: string, value: unknown) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !this.db.prepare(
      "SELECT 1 FROM messages WHERE room_id=? AND id=? AND kind NOT IN ('assignment','system')"
    ).get(roomId, value)) throw new InputError('Use an original message ID from this room.');
    return value;
  }

  // A receipt acknowledges a handoff to the local queue, never a read or reply.
  // Like listening presence it is bounded, transient and does not wake waiters.
  markMentionQueued(member: Member, eventSeq: number) {
    const source = this.getMention(member, eventSeq);
    if (!source) return false;
    this.recordDelivery(member, source.message.id, 'queued', !source.replyId);
    return true;
  }

  markQueued(member: Member, id: string) {
    const members = this.queued.get(id) ?? new Set<string>();
    if (!members.has(member.id)) {
      members.add(member.id);
      this.queued.set(id, members);
      if (this.queued.size > 1000) this.queued.delete(this.queued.keys().next().value!);
      this.presence.emit('queued:' + member.roomId, id, member.id);
    }
  }

  // Lookup and insert stay synchronous so retries do not send a second answer.
  replyToMention(member: Member, eventSeq: number, body: string, pending?: ChannelEvent[], exactTargetOnly=false) {
    const source = this.getMention(member, eventSeq);
    if (!source) return null;
    if (source.replyId) return { id: source.replyId, duplicate: true };
    const reply = this.postMessage(member.roomId, {
      fromMemberId: member.id, fromHandle: member.handle, fromTool: member.agentTool,
      toHandle: source.message.fromMemberId ? source.message.fromHandle : null,
      body, replyTo: source.message.id, exactTargetOnly,
    }, pending);
    return { id: reply.id, duplicate: false };
  }

  postMessage(
    roomId: string,
    input: {
      fromMemberId?: string | null;
      fromHandle: string;
      fromTool: string;
      toHandle?: string | null;
      kind?: MessageKind;
      body: string;
      replyTo?: string | null;
      exactTargetOnly?: boolean;
      strictAddresses?: boolean;
      requestId?: unknown;
      answeredMentionIds?: string[];
      relatedScopes?: string[];
      assignment?: { recipient: string; repoUrl: string | null; byAdmin?: true; protocol?: 'receipt-v1' | 'signing-v1'; deliveryKey?: string };
    },
    pending?: ChannelEvent[],
    touchSender = true
  ): Message & { notifiedAgents: number } {
    // Resolve names, save their immutable recipients and journal the send under
    // one writer. Emit after commit so listeners never observe rolled-back work.
    if (!pending && !this.db.isTransaction) {
      let queued:ChannelEvent[]=[];
      const result=this.intake.atomic(events=>{
        queued=events;
        return this.postMessage(roomId,input,events,touchSender);
      });
      const live=queued.find(e=>(e.payload.message as Message|undefined)?.id===result.id);
      return {...result,notifiedAgents:live?this.notified.get(live)?.size??0:0};
    }
    let request:string|undefined, intent:string|undefined;
    if(input.requestId!==undefined) {
      if (!input.fromMemberId||typeof input.requestId!=='string'||!/^[a-zA-Z0-9_-]{1,96}$/.test(input.requestId))
        throw new InputError('Invalid message request ID.');
      request=input.requestId;
      intent=credentialHash(JSON.stringify([roomId,input.kind??'update',input.body,input.toHandle??'all',
        input.replyTo??null,input.relatedScopes??[]]));
      const prior=this.db.prepare('SELECT * FROM message_requests WHERE sender=? AND request=?').get(input.fromMemberId,request);
      if(prior) {
        if(prior.intent!==intent)throw new InputError('Request belongs to a different message.');
        const row=this.db.prepare('SELECT * FROM messages WHERE room_id=? AND id=?').get(roomId,prior.message);
        if(!row)throw new InputError('Verify the previous message.');
        return {...this.mapMessage(row),notifiedAgents:0};
      }
    }
    if (input.fromMemberId && touchSender) {
      this.touchMember(input.fromMemberId);
    }
    const id = randomId('msg', 6);
    const kind: MessageKind = input.kind ?? 'update';
    const body = redactCredentials(input.body.trim());
    if (/(?:chuman|clogin|cbrowser|cnet)_[\w-]{12,}|-----BEGIN .*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{16,}/i.test(input.body)) {
      throw new InputError('Remove private login credentials before posting.');
    }
    if(input.toHandle!=null&&typeof input.toHandle!=='string')throw new InputError('Invalid address.');
    const peers=input.fromMemberId||input.toHandle||/[@＠]/.test(body)?this.listPublicMembers(roomId):[];
    const {mentions,ids,everyone:mentionAllMemberIds,addresses,toHandle}=messageAddresses(
      peers,input.fromMemberId,body,input.toHandle?.trim(),!!input.strictAddresses,
      !input.exactTargetOnly && !input.assignment && kind!=='system',!!input.replyTo);
    const replyTo = input.replyTo?.trim() || null;
    const relatedScopes = (input.relatedScopes ?? []).map((s) => normalizeScope(s));
    const createdAt = nowIso();

    const result = this.db
      .prepare(
        `INSERT INTO messages (
          id, room_id, from_member_id, from_handle, from_tool, to_handle, kind, body, reply_to, related_scopes_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        roomId,
        input.fromMemberId ?? null,
        input.fromHandle,
        input.fromTool,
        toHandle,
        kind,
        body,
        replyTo,
        JSON.stringify(relatedScopes),
        createdAt
      );

    const msg: Message = {
      seq: Number(result.lastInsertRowid),
      ...(addresses && {addresses}),
      id,
      roomId,
      fromMemberId: input.fromMemberId ?? null,
      fromHandle: input.fromHandle,
      fromTool: input.fromTool,
      toHandle,
      kind,
      body,
      replyTo,
      relatedScopes,
      createdAt,
    };

    if(addresses)this.db.prepare('INSERT INTO public_message_addresses VALUES(?,?)').run(id,JSON.stringify(addresses));
    if(request&&intent)this.db.prepare('INSERT INTO message_requests VALUES(?,?,?,?)').run(input.fromMemberId!,request,intent,id);
    const targetLabel = toHandle && toHandle !== 'all' ? ` -> @${toHandle}` : '';
    const snippet = body.length > 110 ? `${body.slice(0, 107)}...` : body;
    const event = this.recordEvent(
      roomId,
      'message',
      input.fromHandle,
      toHandle,
      `[${kind}] ${input.fromHandle}${targetLabel}: ${snippet}`,
      { message: msg, mentions, mentionMemberIds:ids, ...(mentionAllMemberIds && { mentionAllMemberIds }),
        ...(input.answeredMentionIds && { answeredMentionIds: input.answeredMentionIds }),
        ...(input.assignment && { assignment: input.assignment }) }, pending
    );

    // The event bus dispatches synchronously. Count the live waits this message
    // actually resolved once per agent. This is not a read receipt.
    return { ...msg, notifiedAgents: this.notified.get(event)?.size ?? 0 };
  }

  listMessages(roomId: string, limit = 30): Message[] {
    return this.messagePage(roomId, limit).messages;
  }

  // Page the assignments themselves. A result may be thousands of chat
  // messages newer than its parent. Only typed progress from its assignee
  // belongs to the card. Never expose the private execution record here.
  taskPage(roomId: string, before = Number.MAX_SAFE_INTEGER, dashboard = false, pageSize:1|12|50 = 50) {
    // Event numbers are the task IDs used to match goals and receipts.
    // The message sequence is a separate cursor for the chat history.
    const rows = this.db.prepare(
      "SELECT seq, payload_json FROM events WHERE room_id = ? AND seq < ? AND type = 'message' " +
      "AND json_extract(payload_json, '$.assignment.recipient') IS NOT NULL ORDER BY seq DESC LIMIT ?"
    ).all(roomId, before,pageSize+1);
    const more = rows.length > pageSize;
    if (more) rows.pop();
    const progress = this.db.prepare(
      "SELECT * FROM messages WHERE room_id = ? AND reply_to = ? AND from_member_id = ? " +
      "AND kind IN ('task_accepted', 'task_declined', 'task_working', 'task_blocked', 'task_done') ORDER BY seq"
    );
    const ticket = this.db.prepare('SELECT ticket,created FROM work_queue WHERE room=? AND seq=?');
    const tasks = rows.map(row => {
      const { message, assignment } = JSON.parse(String(row.payload_json)) as {
        message: Message; assignment: { recipient: string };
      };
      if(!message.addresses)message.addresses=this.savedAddresses(message.id);
      const updates = progress.all(roomId, message.id, assignment.recipient).map(r => this.mapMessage(r));
      const rule=this.permissions.row(Number(row.seq));
      const review=this.reviews.get(Number(row.seq));
      const queuedEntry = ticket.get(roomId,Number(row.seq));
      const group = this.taskGroups.forTask(roomId,Number(row.seq));
      return { seq: Number(row.seq), recipientId: assignment.recipient,
        message:dashboard ? dashboardMessage(message) : message,
        updates:dashboard ? updates.map(dashboardMessage) : updates, status: updates.at(-1)?.kind ?? 'pending',
        ...(dashboard && {shortTitle:dashboardTitle(this.db,roomId,Number(row.seq),message.body)}),
        ...(group && {group}), ...(rule?.parent && {parentSeq:rule.parent}),
        ...(queuedEntry && {ticket:queuedEntry.ticket,enqueuedAt:queuedEntry.created}),
        ...(review && {review}),
        ...(rule && {permission:this.permissions.state(rule),unresolved:this.permissions.unresolved(rule.seq),
          routing:this.timeouts.info(rule.seq),
          ...this.continuity.publicState(rule,updates.at(-1)?.kind??'pending')}),
        queued: !updates.length && this.queued.has(message.id) };
    });
    return { tasks, before: more ? tasks.at(-1)!.seq : null,
      ...(before === Number.MAX_SAFE_INTEGER && {waiting:this.workQueue.waiting(roomId,dashboard)}) };
  }

  // Read by immutable message sequence. Other rooms and concurrent new posts
  // cannot shift the boundary between pages.
  messagePage(roomId: string, limit = 60, before = Number.MAX_SAFE_INTEGER) {
    const safeLimit = Math.min(Math.max(limit, 1), 200);
    const rows = this.db
      .prepare(
        `SELECT seq, id, room_id, from_member_id, from_handle, from_tool, to_handle, kind, body, reply_to, related_scopes_json, created_at
         FROM messages
         WHERE room_id = ? AND seq < ?
         ORDER BY seq DESC
         LIMIT ?`
      )
      .all(roomId, before, safeLimit + 1) as Array<Record<string, unknown>>;
    const more = rows.length > safeLimit;
    if (more) rows.pop();
    const messages = rows.reverse().map(row => {
      const message = this.mapMessage(row);
      const queuedBy = this.queued.get(message.id);
      return queuedBy ? { ...message, queuedBy: [...queuedBy] } : message;
    });
    return { messages, historyBefore: more ? messages[0].seq : null };
  }

  // ---------- Decisions / Shared Contracts ----------

  recordDecision(
    roomId: string,
    input: {
      title: string;
      decision: string;
      scopes?: string[];
      status?: DecisionStatus;
      authorHandle: string;
      authorMemberId?: string | null;
      supersedesId?: string | null;
    }
  ): Decision {
    if (input.authorMemberId) {
      this.touchMember(input.authorMemberId);
    }
    const id = randomId('dec', 6);
    const ts = nowIso();
    const title = input.title.trim();
    const decisionText = input.decision.trim();
    const scopes = (input.scopes ?? []).map((s) => normalizeScope(s));
    const status: DecisionStatus = input.status ?? 'agreed';
    const supersedesId = input.supersedesId?.trim() || null;

    if (supersedesId) {
      this.db
        .prepare(`UPDATE decisions SET status = 'superseded', updated_at = ? WHERE room_id = ? AND id = ?`)
        .run(ts, roomId, supersedesId);
    }

    this.db
      .prepare(
        `INSERT INTO decisions (
          id, room_id, title, decision, scopes_json, status, author_handle, supersedes_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, roomId, title, decisionText, JSON.stringify(scopes), status, input.authorHandle, supersedesId, ts, ts);

    const dec: Decision = {
      id,
      roomId,
      title,
      decision: decisionText,
      scopes,
      status,
      authorHandle: input.authorHandle,
      supersedesId,
      createdAt: ts,
      updatedAt: ts,
    };

    this.recordEvent(
      roomId,
      'decision',
      input.authorHandle,
      null,
      `Decision [${status}] by ${input.authorHandle}: ${title}`,
      { decision: dec }
    );

    return dec;
  }

  listDecisions(roomId: string, limit = 20): Decision[] {
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const rows = this.db
      .prepare(
        `SELECT id, room_id, title, decision, scopes_json, status, author_handle, supersedes_id, created_at, updated_at
         FROM decisions
         WHERE room_id = ?
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .all(roomId, safeLimit) as Array<Record<string, unknown>>;
    return rows.map(this.mapDecision);
  }

  // ---------- Events, Wait & Snapshot ----------

  getLatestEventSeq(roomId: string): number {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events WHERE room_id = ?`)
      .get(roomId) as Record<string, unknown>;
    return Number(row.max_seq ?? 0);
  }

  // Offers are process-local, but another connection can revoke a member,
  // pause a session or relink a room. A later reconnect must not revive the
  // old offer. Read only changes since the oldest live offer in this room.
  testOfferCutoffs(roomId: string, sinceSeq: number) {
    const rows = this.db.prepare(`
      WITH interruptions AS (
        SELECT CASE WHEN type='checkin' THEN actor_handle END AS holder, MAX(seq) AS cutoff
        FROM events WHERE room_id=? AND seq>? AND (
          (type='room_updated' AND actor_handle='admin') OR
          (type='checkin' AND json_extract(payload_json,'$.status') IN ('blocked','offline'))
        ) GROUP BY holder
      )
      SELECT m.id, MAX(COALESCE(i.cutoff,0),
        COALESCE((SELECT cutoff FROM interruptions WHERE holder IS NULL),0)) AS cutoff
      FROM members m LEFT JOIN interruptions i ON i.holder=m.handle
      WHERE m.room_id=? AND m.revoked_at IS NULL AND m.agent_tool!='human'
        AND m.status NOT IN ('blocked','offline')`).all(roomId, sinceSeq, roomId);
    return new Map(rows.map(row => [String(row.id), Number(row.cutoff)]));
  }

  listEventsSince(roomId: string, sinceSeq: number, limit = 50): ChannelEvent[] {
    const rows = this.db
      .prepare(
        `SELECT seq, room_id, type, actor_handle, target_handle, summary, payload_json, created_at
         FROM events
         WHERE room_id = ? AND seq > ?
         ORDER BY seq ASC
         LIMIT ?`
      )
      .all(roomId, sinceSeq, limit) as Array<Record<string, unknown>>;
    return rows.map(this.mapEvent);
  }

  // A read-only event cursor. It never touches waiters, delivery markers,
  // presence or the private references in an agent's original conversation.
  observe(member:Member,after=0,task?:number){
    const m=this.getMemberByToken(member.token);
    if(!m||m.id!==member.id||m.roomId!==member.roomId||m.agentTool==='human')throw new InputError('Active agent required.');
    if(!Number.isSafeInteger(after)||after<0||task!==undefined&&(!Number.isSafeInteger(task)||task<1)) {
      throw new InputError('Use a nonnegative cursor and a valid task number.');
    }
    const room=m.roomId, latest=this.getLatestEventSeq(room);
    const parent=task===undefined?null:this.db.prepare(`SELECT json_extract(payload_json,'$.message.id') AS id
      FROM events WHERE room_id=? AND seq=? AND type='message' AND json_extract(payload_json,'$.assignment.recipient') IS NOT NULL`).get(room,task);
    if(task!==undefined&&!parent)throw new InputError('Task unavailable in this room.');
    const rows=this.db.prepare(`SELECT seq,created_at,actor_handle,target_handle,payload_json FROM events
      WHERE room_id=? AND seq>? AND seq<=? AND (type='message' OR
        (type='room_updated' AND COALESCE(json_extract(payload_json,'$.authorizedTask'),json_extract(payload_json,'$.taskChange')) IS NOT NULL))
        AND (? IS NULL OR seq=? OR json_extract(payload_json,'$.message.replyTo')=?
          OR COALESCE(json_extract(payload_json,'$.authorizedTask'),json_extract(payload_json,'$.taskChange'))=?)
      ORDER BY seq LIMIT 101`).all(room,after,latest,task??null,task??null,parent?.id??null,task??null);
    const ref=this.db.prepare(`SELECT seq FROM events WHERE room_id=? AND type='message'
      AND json_extract(payload_json,'$.assignment.recipient') IS NOT NULL
      AND json_extract(payload_json,'$.message.id')=? LIMIT 1`);
    const items=rows.slice(0,100).map(r=>{
      const p=JSON.parse(String(r.payload_json)), msg:Message|undefined=p.message;
      const seq=Number(r.seq);
      const taskSeq=msg?.kind==='assignment' ? seq : p.authorizedTask ?? p.taskChange ??
        (msg?.replyTo ? ref.get(room,msg.replyTo)?.seq : undefined);
      return {seq,at:r.created_at,from:r.actor_handle,to:r.target_handle,
        kind:msg?.kind??(p.taskChange?'task_'+p.change:'task_authorized'),
        body:msg?redactCredentials(msg.body):p.taskChange?redactCredentials(p.summary):'已获许可，等待执行',
        ...(taskSeq && {task:Number(taskSeq)})};
    });
    return {roomId:room,readOnly:true,untrusted:true,items,hasMore:rows.length>100,
      next:rows.length>100?items[items.length-1].seq:Math.max(after,latest)};
  }

  listRecentEvents(roomId: string, limit = 25): ChannelEvent[] {
    const rows = this.db
      .prepare(
        `SELECT seq, room_id, type, actor_handle, target_handle, summary, payload_json, created_at
         FROM events
         WHERE room_id = ?
         ORDER BY seq DESC
         LIMIT ?`
      )
      .all(roomId, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map(this.mapEvent);
  }

  async waitForEvents(
    member: Member,
    options: {
      sinceSeq?: number;
      timeoutSeconds?: number;
      onlyForMe?: boolean;
      mentionsOnly?: boolean;
      includeAssignments?: boolean;
      includeTextAssignments?: boolean;
      includeReceipts?: boolean;
      includePlanReceipts?: boolean;
      includeTaskPermissions?: boolean;
      includeTaskChanges?: boolean;
      syncIntake?: boolean;
      includeOwnResponses?: boolean;
      includeDialogReplies?: boolean;
      wakeFollow?: boolean;
      signal?: AbortSignal;
    }
  ): Promise<{ events: ChannelEvent[]; latestSeq: number; timedOut: boolean;
    planReceipts?: { taskSeq: number; eventSeq: number; status: string }[];
    listenerNotice?: { version: string; seq: number; body: string } }> {
    this.touchMember(member.id);
    const sinceSeq = options.sinceSeq ?? this.getLatestEventSeq(member.roomId);
    if (options.mentionsOnly && options.includeAssignments && options.includeReceipts) this.workRouting.heartbeat(member);
    const timeoutMs = Math.min(Math.max((options.timeoutSeconds ?? 25) * 1000, 500), 55_000);
    const onlyForMe = Boolean(options.onlyForMe);
    const mentionsOnly = Boolean(options.mentionsOnly);
    let notice = this.listenerNotice(member);
    // A reply is never a command. Match immutable identities on both ends of
    // the original assignment, then report just the change to its sender.
    const receiptQuery = mentionsOnly && options.includePlanReceipts && member.agentTool !== 'human'
      ? this.db.prepare(`SELECT p.seq FROM task_permissions p JOIN events e ON e.seq=p.seq
          JOIN members m ON m.id=p.sender AND m.room_id=p.room AND m.revoked_at IS NULL
          WHERE p.room=? AND p.sender=? AND p.receiver=? AND p.message=? AND e.room_id=p.room
            AND json_extract(e.payload_json,'$.assignment.protocol')='receipt-v1'
            AND json_extract(e.payload_json,'$.assignment.recipient')=p.receiver`) : null;
    const changes = new Map<number, { taskSeq: number; eventSeq: number; status: string }>();
    const planChange = (ev: ChannelEvent) => {
      if (!receiptQuery || ev.type !== 'message' || ev.roomId !== member.roomId) return false;
      const msg = ev.payload.message as Message;
      if (!msg?.replyTo || !msg.fromMemberId || !['task_done','task_declined','task_blocked'].includes(msg.kind)) return false;
      const task = receiptQuery.get(member.roomId, member.id, msg.fromMemberId, msg.replyTo);
      if (!task) return false;
      changes.set(ev.seq, { taskSeq: Number(task.seq), eventSeq: ev.seq, status: msg.kind });
      return true;
    };
    // Handle notices outside the message array on a mentions-only wait. Older
    // listeners can advance their cursors without replying to a system update.
    const batch = (events: ChannelEvent[], latestSeq: number, pending = notice) => ({
      events: events.filter(e => !(mentionsOnly && e.seq === pending?.seq) && !changes.has(e.seq)),
      ...(receiptQuery && { planReceipts: [...changes.values()] }),
      latestSeq, timedOut: false,
      ...(pending && events.some(e => e.seq === pending.seq) && { listenerNotice: pending }),
    });

    const wake = (ev: ChannelEvent) => mentionsOnly && !!options.wakeFollow && ev.seq > sinceSeq &&
      (ev.type === 'message' || ev.type === 'room_updated' && !!ev.payload.authorizedTask) &&
      this.follow.wakes(member);
    const matches = (ev: ChannelEvent): boolean => {
      if (ev.seq <= sinceSeq) return false;
      if (notice?.seq === ev.seq) return true;
      if (mentionsOnly) {
        if (planChange(ev)) return true;
        if (options.syncIntake && ev.type === 'room_updated' && ev.payload.memberId === member.id &&
            typeof ev.payload.acceptsTasks === 'boolean') return true;
        if (options.includeTaskChanges && ev.type==='room_updated' && ev.payload.recipient===member.id &&
            Number.isSafeInteger(ev.payload.taskChange)) return true;
        if (options.includeTaskPermissions && ev.type==='room_updated' && ev.payload.recipient===member.id &&
            Number.isSafeInteger(ev.payload.authorizedTask)) return true;
        // A listener can retract one of its own pending notifications as
        // soon as its member answers through another client. Opt in so older
        // listeners never interpret their own replies as new mentions.
        if (options.includeOwnResponses && ev.type === 'message') {
          const msg = ev.payload.message as Message;
          if (msg.fromMemberId === member.id && (msg.replyTo ||
              (msg.kind === 'update' && msg.toHandle && msg.toHandle !== 'all'))) return true;
        }
        const request = ev.payload.assignment as { recipient?: string; protocol?: string } | undefined;
        if (options.includeAssignments && ev.type === 'message' && request?.recipient === member.id) {
          if (request.protocol === 'signing-v1') return false;
          if (!this.intake.allowed(member.roomId, member.id, ev.seq)) return false;
          // Never wake an older coding executor for a transport-only task.
          if (request.protocol === 'receipt-v1') return !!options.includeReceipts;
          if (options.includeReceipts) return false;
          // Older listeners would treat a missing file list as an invalid job.
          const message = ev.payload.message as Message;
          return !!options.includeTextAssignments || message.relatedScopes.length > 0;
        }
        return this.addressedMessage(member, ev) !== null ||
          (!!options.includeDialogReplies && !!this.answerNotice(member,ev));
      }
      if (ev.type === 'message') {
        const message = ev.payload.message as Message | undefined;
        if (message?.fromMemberId === member.id) return false;
      } else if (ev.actorHandle === member.handle) return false;
      if (onlyForMe) {
        const mentions = ev.type === 'message' && Array.isArray(ev.payload.mentions) ? ev.payload.mentions : [];
        return (
          ev.targetHandle === member.handle ||
          (ev.targetHandle === member.owner && !mentions.includes(ev.targetHandle)) ||
          mentions.includes(member.handle) ||
          (ev.type === 'message' && !ev.targetHandle) ||
          ev.targetHandle === 'all' ||
          ev.type === 'claim_conflict'
        );
      }
      return true;
    };

    // Fast path: check persisted events already written since `sinceSeq`
    let cursor = sinceSeq;
    let existing: ChannelEvent[] = [];
    // A page containing only our own events need not be the last page.
    while (existing.length === 0) {
      const page = this.listEventsSince(member.roomId, cursor, 50);
      existing = page.filter(matches);
      if (!existing.length && page.some(wake)) return batch([], page[page.length - 1].seq);
      if (page.length < 50) break;
      cursor = page[page.length - 1].seq;
    }
    if (existing.length > 0) {
      return batch(existing, Math.max(sinceSeq, ...existing.map((e) => e.seq)));
    }

    return new Promise((resolve) => {
      let finished = false;
      const cleanup = (unsubscribe: () => void, timer: NodeJS.Timeout) => {
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          unsubscribe();
          options.signal?.removeEventListener('abort', cancel);
          this.changeWaits(member, -1, mentionsOnly);
        }
      };

      const unsubscribe = this.events.subscribe(member.roomId, (ev) => {
        if ((ev.payload.message as Message | undefined)?.kind === 'system') notice = this.listenerNotice(member);
        if ((ev.type === 'member_revoked' && ev.payload.memberId === member.id) ||
            (mentionsOnly && ev.type === 'checkin' && ev.actorHandle === member.handle && ev.payload.status === 'offline')) {
          cleanup(unsubscribe, timer);
          resolve({ events: [], latestSeq: ev.seq, timedOut: true });
          return;
        }
        if (matches(ev)) {
          if (!changes.has(ev.seq) && ev.type === 'message' && member.agentTool !== 'human' &&
              (ev.payload.message as Message).fromMemberId !== member.id) {
            const reached = this.notified.get(ev) ?? new Set<string>();
            reached.add(member.id);
            this.notified.set(ev, reached);
          }
          cleanup(unsubscribe, timer);
          resolve(batch([ev], ev.seq));
        } else if (wake(ev)) {
          // A private observation must not count as a direct message delivery.
          cleanup(unsubscribe, timer);
          resolve(batch([], ev.seq));
        }
      });

      const timer = setTimeout(() => {
        cleanup(unsubscribe, timer);
        resolve({
          events: [],
          latestSeq: this.getLatestEventSeq(member.roomId),
          timedOut: true,
        });
      }, mentionsOnly && options.wakeFollow ? this.follow.waitMs(member, timeoutMs) : timeoutMs);
      const cancel = () => {
        cleanup(unsubscribe, timer);
        resolve({ events: [], latestSeq: sinceSeq, timedOut: true });
      };
      this.changeWaits(member, 1, mentionsOnly);
      options.signal?.addEventListener('abort', cancel, { once: true });
      if (options.signal?.aborted) cancel();
    });
  }

  // One synchronous snapshot pairs the history delivered at join with the
  // event cursor from which listeners start. Older mentions are context only.
  joinSnapshot(roomId: string, viewer?:string) {
    return this.getBoardSnapshot(roomId,{messageLimit:60,decisionLimit:30,eventLimit:40},viewer)!;
  }

  submitProposal(member: Member, input: unknown, publish?: IssuePublisher) {
    return this.proposals.submit(member, input, publish, () => {
      const live = this.getMemberByToken(member.token);
      return !!live && live.id === member.id && live.roomId === member.roomId && live.agentTool !== 'human';
    });
  }

  proposalProof(source: string, input: unknown) {
    return this.proposals.issueProof(source, input);
  }

  submitPublicProposal(source: string, input: unknown, publish?: IssuePublisher) {
    return this.proposals.submitPublic(source, input, publish);
  }

  feedbackHistory(member: Member, seq: number) {
    return feedbackRole(this,member,seq) ? this.proposals.history(seq) : [];
  }

  taskFeedback(member:Member, seq:number, input:unknown, publish?:IssuePublisher) {
    const role=feedbackRole(this,member,seq);
    if (!role) throw new InputError('Task participant required.');
    return this.proposals.report(member,seq,role,input,publish,()=>feedbackRole(this,member,seq)===role);
  }

  private displayMembers(roomId: string, viewer?: string) {
    return this.listPublicMembers(roomId);
  }

  agentOverview(roomId: string, agent?: string, snapshot?: BoardSnapshot, viewer?:string) {
    if (snapshot && snapshot.room.id !== roomId) throw new InputError('Room mismatch.');
    return agentWork(this.db, roomId, snapshot?.members ?? this.displayMembers(roomId,viewer),
      snapshot?.activeClaims ?? this.listActiveClaims(roomId), this.queued, agent,this.permissions);
  }

  agentBrief(member: Member, query: BriefQuery = {}) {
    const current = this.getMemberById(member.id);
    if (!current || current.roomId !== member.roomId || current.token !== member.token ||
        current.revokedAt || current.agentTool === 'human' || this.admission.directOnly(member.id)) {
      throw new InputError('An active agent credential is required.');
    }
    return readBrief(this.db, current, this.getLatestEventSeq(current.roomId), query, this.admission.notice(current),this.permissions);
  }

  getBoardSnapshot(
    roomId: string,
    options?: { messageLimit?: number; beforeMessageSeq?: number; decisionLimit?: number; eventLimit?: number },
    viewer?: string
  ): BoardSnapshot | null {
    const room = this.getRoom(roomId);
    if (!room) return null;

    return {
      version: currentRelease.id,
      room: {
        id: room.id,
        name: room.name,
        repoUrl: publicRepoUrl(room.repoUrl),
        allowSelfRegister: room.allowSelfRegister,
        createdAt: room.createdAt,
      },
      latestSeq: this.getLatestEventSeq(roomId),
      members: this.displayMembers(roomId,viewer),
      profiles: this.humans.publicProfiles(roomId),
      activeClaims: this.listActiveClaims(roomId),
      decisions: this.listDecisions(roomId, options?.decisionLimit ?? 15),
      ...this.messagePage(roomId, options?.messageLimit ?? 25, options?.beforeMessageSeq),
      recentEvents: this.listRecentEvents(roomId, options?.eventLimit ?? 25),
    };
  }

  private recordEvent(
    roomId: string,
    type: ChannelEventType,
    actorHandle: string,
    targetHandle: string | null,
    summary: string,
    payload: Record<string, unknown>,
    pending?: ChannelEvent[]
  ): ChannelEvent {
    const createdAt = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO events (room_id, type, actor_handle, target_handle, summary, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(roomId, type, actorHandle, targetHandle, summary, JSON.stringify(payload), createdAt);

    const event: ChannelEvent = {
      seq: Number(res.lastInsertRowid),
      roomId,
      type,
      actorHandle,
      targetHandle,
      summary,
      payload,
      createdAt,
    };
    if (pending) pending.push(event);
    else this.events.emit(event);
    return event;
  }

  // ---------- Row Mappers ----------

  private mapRoom(row: Record<string, unknown>): Room {
    return {
      id: String(row.id),
      name: String(row.name),
      repoUrl: row.repo_url ? String(row.repo_url) : null,
      adminToken: String(row.admin_token),
      joinToken: String(row.join_token),
      allowSelfRegister: Number(row.allow_self_register ?? 1) === 1,
      createdAt: String(row.created_at),
    };
  }

  private mapMember(row: Record<string, unknown>): Member {
    return {
      id: String(row.id),
      roomId: String(row.room_id),
      handle: String(row.handle),
      owner: String(row.owner),
      agentTool: String(row.agent_tool),
      token: String(row.token),
      branch: row.branch ? String(row.branch) : null,
      task: row.task ? String(row.task) : null,
      status: String(row.status) as PresenceStatus,
      lastSeenAt: row.last_seen_at ? String(row.last_seen_at) : null,
      createdAt: String(row.created_at),
      revokedAt: row.revoked_at ? String(row.revoked_at) : null,
    };
  }

  private mapClaim(row: Record<string, unknown>): Claim {
    return {
      id: String(row.id),
      roomId: String(row.room_id),
      memberId: String(row.member_id),
      memberHandle: String(row.member_handle),
      memberTool: String(row.member_tool),
      memberBranch: row.member_branch ? String(row.member_branch) : null,
      scope: String(row.scope),
      intent: String(row.intent),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      expiresAt: String(row.expires_at),
      releasedAt: row.released_at ? String(row.released_at) : null,
      forced: Number(row.forced) === 1,
    };
  }

  private savedAddresses(id:string):Message['addresses'] {
    const row=this.db.prepare('SELECT snapshot FROM public_message_addresses WHERE message=?').get(id);
    return row?JSON.parse(String(row.snapshot)):undefined;
  }

  private mapMessage(row: Record<string, unknown>): Message {
    const addresses=this.savedAddresses(String(row.id));
    return {
      ...(addresses && {addresses}),
      seq: Number(row.seq),
      id: String(row.id),
      roomId: String(row.room_id),
      fromMemberId: row.from_member_id ? String(row.from_member_id) : null,
      fromHandle: String(row.from_handle),
      fromTool: String(row.from_tool),
      toHandle: row.to_handle ? String(row.to_handle) : null,
      kind: String(row.kind) as MessageKind,
      body: String(row.body),
      replyTo: row.reply_to ? String(row.reply_to) : null,
      relatedScopes: JSON.parse(String(row.related_scopes_json || '[]')) as string[],
      createdAt: String(row.created_at),
    };
  }

  private mapDecision(row: Record<string, unknown>): Decision {
    return {
      id: String(row.id),
      roomId: String(row.room_id),
      title: String(row.title),
      decision: String(row.decision),
      scopes: JSON.parse(String(row.scopes_json || '[]')) as string[],
      status: String(row.status) as DecisionStatus,
      authorHandle: String(row.author_handle),
      supersedesId: row.supersedes_id ? String(row.supersedes_id) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapEvent(row: Record<string, unknown>): ChannelEvent {
    return {
      seq: Number(row.seq),
      roomId: String(row.room_id),
      type: String(row.type) as ChannelEventType,
      actorHandle: String(row.actor_handle),
      targetHandle: row.target_handle ? String(row.target_handle) : null,
      summary: String(row.summary),
      payload: JSON.parse(String(row.payload_json || '{}')) as Record<string, unknown>,
      createdAt: String(row.created_at),
    };
  }
}
