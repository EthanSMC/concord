import type { DatabaseSync } from 'node:sqlite';
import type { ChannelStore } from '../store.js';
import type { ChannelEvent, Member } from '../types.js';
import { githubRepoUrl } from '../repository.js';
import { checkOffer, checkRefusal, verifyPairing, type PairOffer, type PairProof } from './pairing.js';
import {
  checkWindow, clockSkew, exact, fingerprint, grantPattern, matches, ownerHash, personPattern,
  positive, repository, requireValid, validateDecision, validateGrant, validateJob, validateRequest,
  type Approval, type Decision, type Delivery, type Grant, type GrantState, type GrantView,
  type Inbox, type Job, type Request, type Signed, type TaskState,
} from './protocol.js';

type Row = {
  id: string; room: string; sender: string; receiver: string; request: string;
  approval: string | null; controller: string | null; expires: number;
  stopped: number | null; acknowledged: number | null;
};
type TaskRow = {
  seq: number; message: string; delegation: string; job: string; state: TaskState;
  claim: string | null; receipt: string | null; reason: string | null;
};

function state(row: Row): GrantState {
  if (row.stopped != null && !row.approval) return 'declined';
  if (row.acknowledged != null) return 'revoked';
  if (row.stopped != null) return 'revoking';
  if (row.expires <= Date.now()) return 'expired';
  return row.approval ? 'active' : 'pending';
}

function approved(row: Row): Grant {
  requireValid(row.approval, 'not_approved', 409);
  return { request: JSON.parse(row.request), approval: JSON.parse(row.approval) };
}

// Only a generic Task and its progress are room-visible. Signed requests,
// controller bindings and full receipts never enter messages, events or SSE.
export class Delegations {
  constructor(private readonly db: DatabaseSync, private readonly store: ChannelStore) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS signing_delegations (
        id TEXT PRIMARY KEY, room TEXT NOT NULL REFERENCES rooms(id),
        sender TEXT NOT NULL REFERENCES members(id), receiver TEXT NOT NULL REFERENCES members(id),
        request TEXT NOT NULL, approval TEXT, controller TEXT REFERENCES humans(id),
        expires INTEGER NOT NULL, stopped INTEGER, acknowledged INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_signing_receiver ON signing_delegations(room,receiver,expires);
      CREATE INDEX IF NOT EXISTS idx_signing_sender ON signing_delegations(room,sender,expires);
      CREATE INDEX IF NOT EXISTS idx_signing_controller ON signing_delegations(room,controller);
      CREATE TABLE IF NOT EXISTS signing_pairs (
        id TEXT PRIMARY KEY REFERENCES signing_delegations(id),
        nonce TEXT UNIQUE NOT NULL, offer TEXT NOT NULL, proof TEXT
      );
      CREATE TABLE IF NOT EXISTS signing_tasks (
        seq INTEGER PRIMARY KEY REFERENCES events(seq), message TEXT NOT NULL REFERENCES messages(id),
        delegation TEXT NOT NULL REFERENCES signing_delegations(id),
        nonce TEXT NOT NULL, job TEXT NOT NULL, state TEXT NOT NULL, claim TEXT, receipt TEXT, reason TEXT,
        UNIQUE(delegation,nonce)
      );
      CREATE INDEX IF NOT EXISTS idx_signing_todo ON signing_tasks(delegation,state);
      -- A later relink or rejoin cannot reactivate an old permission.
      CREATE TRIGGER IF NOT EXISTS stop_signing_on_relink AFTER UPDATE OF repo_url ON rooms
      WHEN NEW.repo_url IS NOT OLD.repo_url BEGIN
        UPDATE signing_delegations SET stopped=CAST(unixepoch('subsec')*1000 AS INTEGER)
        WHERE room=NEW.id AND stopped IS NULL;
      END;
      CREATE TRIGGER IF NOT EXISTS stop_signing_on_revocation AFTER UPDATE OF revoked_at ON members
      WHEN NEW.revoked_at IS NOT NULL BEGIN
        UPDATE signing_delegations SET stopped=CAST(unixepoch('subsec')*1000 AS INTEGER)
        WHERE room=NEW.room_id AND (sender=NEW.id OR receiver=NEW.id) AND stopped IS NULL;
      END;
      CREATE TRIGGER IF NOT EXISTS stop_signing_on_unlink AFTER DELETE ON human_rooms BEGIN
        UPDATE signing_delegations SET stopped=CAST(unixepoch('subsec')*1000 AS INTEGER)
        WHERE room=OLD.room_id AND controller=OLD.human_id AND stopped IS NULL;
      END;
    `);
  }

  private transaction<T>(op: (pending: ChannelEvent[]) => T) {
    const pending: ChannelEvent[] = [];
    this.db.exec('BEGIN IMMEDIATE');
    let result: T;
    try {
      result = op(pending);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    for (const event of pending) this.store.events.emit(event);
    return result;
  }

  private agent(room: string, id: string) {
    const agent = this.store.getMemberById(id);
    requireValid(agent && agent.roomId === room && !agent.revokedAt && agent.agentTool !== 'human' &&
      this.store.getMemberByToken(agent.token)?.id === id, 'full_agent_required', 403);
    return agent;
  }

  private authenticate(member: Member) {
    requireValid(this.agent(member.roomId, member.id).token === member.token, 'full_agent_required', 403);
  }

  private project(room: string) {
    requireValid(githubRepoUrl(this.store.getRoom(room)?.repoUrl)?.toLowerCase() === repository,
      'wrong_project', 409);
  }

  private find(room: string, id: unknown) {
    requireValid(matches(id, grantPattern));
    return this.db.prepare('SELECT * FROM signing_delegations WHERE id=? AND room=?').get(id, room) as Row | undefined;
  }

  private peer(m: Member, id: unknown) {
    const row = this.find(m.roomId, id);
    requireValid(row && (row.sender === m.id || row.receiver === m.id), 'not_found', 404);
    return row;
  }

  private active(row: Row) {
    requireValid(state(row) === 'active', 'delegation_inactive', 409);
    this.project(row.room);
    this.agent(row.room, row.sender);
    this.agent(row.room, row.receiver);
    requireValid(row.controller && this.store.humans.access(row.controller, row.room), 'controller_unavailable', 403);
  }

  private view(row: Row): GrantView {
    const request: Signed<Request> = JSON.parse(row.request);
    return { id: row.id, state: state(row), repo: request.data.repo, purpose: request.data.purpose,
      expiresAt: row.expires, stoppedAt: row.stopped, acknowledgedAt: row.acknowledged,
      senderId: row.sender, receiverId: row.receiver,
      sender: this.store.getMemberById(row.sender)?.handle ?? '',
      receiver: this.store.getMemberById(row.receiver)?.handle ?? '' };
  }

  forController(room: string, person: string) {
    requireValid(this.store.humans.access(person, room), 'not_found', 404);
    const rows = this.db.prepare('SELECT * FROM signing_delegations WHERE room=? AND controller=? ORDER BY rowid DESC')
      .all(room, person) as Row[];
    return { controller: person, delegations: rows.map(r => this.view(r)) };
  }

  revoke(room: string, person: string, id: unknown) {
    return this.transaction(() => {
      const row = this.find(room, id);
      requireValid(row && row.controller === person && this.store.humans.access(person, room), 'not_found', 404);
      if (row.stopped === null) {
        row.stopped = Date.now();
        this.db.prepare('UPDATE signing_delegations SET stopped=? WHERE id=?').run(row.stopped, row.id);
      }
      return this.view(row);
    });
  }

  list(m: Member) {
    this.authenticate(m);
    const rows = this.db.prepare(`SELECT * FROM signing_delegations WHERE room=? AND (sender=? OR receiver=?)
      ORDER BY rowid DESC`).all(m.roomId, m.id, m.id) as Row[];
    return { delegations: rows.map(r => this.view(r)) };
  }

  private exchange(row: Row) {
    if (state(row) !== 'pending') return;
    const pair = this.db.prepare('SELECT offer,proof FROM signing_pairs WHERE id=?').get(row.id);
    return pair && { offer:JSON.parse(String(pair.offer)) as PairOffer,
      proof:pair.proof ? JSON.parse(String(pair.proof)) as PairProof : null };
  }

  private offer(m: Member, id: unknown, offer: PairOffer) {
    const row = this.peer(m,id);
    requireValid(m.id === row.receiver && state(row) === 'pending', 'not_pending', 409);
    const prior = approved(this.peer(m,offer?.previousId));
    checkOffer(prior, JSON.parse(row.request), offer);
    const existing = this.exchange(row);
    if (existing) {
      requireValid(existing.offer.signature === offer.signature, 'challenge_conflict',409);
      return { state:'challenge_sent' };
    }
    const inserted = this.db.prepare('INSERT OR IGNORE INTO signing_pairs(id,nonce,offer) VALUES (?,?,?)')
      .run(row.id,offer.challenge.nonce,JSON.stringify(offer));
    requireValid(inserted.changes, 'challenge_used',409);
    return { state:'challenge_sent' };
  }

  private prove(m: Member, id: unknown, proof: PairProof) {
    const row = this.peer(m,id);
    const pair = this.exchange(row);
    requireValid(m.id === row.sender && pair, 'not_pending',409);
    const previous = approved(this.peer(m,pair.offer.previousId));
    const context = checkOffer(previous,JSON.parse(row.request),pair.offer);
    if (pair.proof) {
      requireValid(pair.proof.identitySignature === proof?.identitySignature &&
        pair.proof.requestSignature === proof?.requestSignature, 'challenge_used',409);
    } else {
      // An additional consistency check for the relay. The receiver compares
      // the proof with its own trust anchor before any human prompt.
      verifyPairing(context,proof,previous.approval.data.requestHash,nonce =>
        !!this.db.prepare('UPDATE signing_pairs SET proof=? WHERE id=? AND nonce=? AND proof IS NULL')
          .run(JSON.stringify(proof),row.id,nonce).changes);
    }
    return { state:'owner_confirmation_required' };
  }

  private refuse(m: Member, id: unknown, signature: unknown) {
    const row = this.peer(m,id);
    const pair = this.exchange(row);
    requireValid(m.id === row.receiver && pair?.proof, 'not_pending',409);
    const previous = approved(this.peer(m,pair.offer.previousId));
    const context = checkOffer(previous,JSON.parse(row.request),pair.offer);
    checkRefusal(context,previous.approval.data.authorityKey,signature);
    this.db.prepare('UPDATE signing_delegations SET stopped=? WHERE id=?').run(Date.now(),row.id);
    return {id:row.id,state:'declined'};
  }

  private request(m: Member, packet: Signed<Request>, origin: string) {
    const r = validateRequest(packet);
    requireValid(r.service === origin && r.room === m.roomId && r.sender === m.id, 'wrong_identity', 403);
    this.project(r.room);
    this.agent(r.room, r.receiver);
    checkWindow(r);
    const existing = this.find(r.room, r.id);
    if (existing) {
      requireValid(JSON.parse(existing.request).signature === packet.signature, 'duplicate_id', 409);
      return this.view(existing);
    }
    const count = this.db.prepare(`SELECT COUNT(*) AS n FROM signing_delegations
      WHERE room=? AND sender=? AND stopped IS NULL AND expires>?`).get(r.room, m.id, Date.now());
    requireValid(Number(count?.n) < 32, 'too_many_delegations', 429);
    const inserted = this.db.prepare(`INSERT OR IGNORE INTO signing_delegations
      (id,room,sender,receiver,request,expires) VALUES (?,?,?,?,?,?)`)
      .run(r.id, r.room, r.sender, r.receiver, JSON.stringify(packet), r.expiresAt);
    requireValid(inserted.changes, 'duplicate_id', 409);
    return this.view(this.peer(m, r.id));
  }

  private approve(m: Member, packet: Signed<Approval>, controller: unknown) {
    const row = this.peer(m, packet?.data?.id);
    requireValid(m.id === row.receiver && matches(controller, personPattern) &&
      this.store.humans.access(controller, row.room), 'not_found', 404);
    const grant = { request: JSON.parse(row.request), approval: packet };
    const a = validateGrant(grant);
    requireValid(a.ownerHash === ownerHash(row.id, controller), 'wrong_controller', 403);
    requireValid(row.approval === null || JSON.parse(row.approval).signature === packet.signature, 'already_bound', 409);
    this.project(row.room);
    this.agent(row.room, row.sender);
    requireValid(row.stopped === null && row.expires > Date.now(), 'delegation_inactive', 409);
    this.db.prepare('UPDATE signing_delegations SET approval=?,controller=? WHERE id=? AND approval IS NULL')
      .run(JSON.stringify(packet), controller, row.id);
    return this.view(this.peer(m, row.id));
  }

  private delivery(row: Row, task: TaskRow): Delivery {
    return { grant: approved(row), seq: task.seq, job: JSON.parse(task.job), state: task.state,
      ...(task.receipt && { receipt: JSON.parse(task.receipt) }), ...(task.reason && { reason: task.reason }) };
  }

  private task(m: Member, seq: unknown) {
    requireValid(positive(seq));
    const row = this.db.prepare('SELECT * FROM signing_tasks WHERE seq=?').get(seq) as TaskRow | undefined;
    requireValid(row, 'not_found', 404);
    return { task: row, row: this.peer(m, row.delegation) };
  }

  private submit(m: Member, packet: Signed<Job>, pending: ChannelEvent[]) {
    const row = this.peer(m, packet?.data?.id);
    requireValid(m.id === row.sender, 'not_found', 404);
    const j = validateJob(packet, approved(row));
    const prior = this.db.prepare('SELECT * FROM signing_tasks WHERE delegation=? AND nonce=?')
      .get(j.id, j.nonce) as TaskRow | undefined;
    if (prior) {
      requireValid(JSON.parse(prior.job).signature === packet.signature, 'request_conflict', 409);
      return { seq: prior.seq, reused: true, state: prior.state };
    }
    this.active(row);
    this.store.intake.requireOpen(row.room, row.receiver, row.sender);
    checkWindow(j);
    const count = this.db.prepare(`SELECT COUNT(*) AS n FROM signing_tasks
      WHERE delegation=? AND state IN ('queued','claimed')`).get(j.id);
    requireValid(Number(count?.n) < 32, 'queue_full', 429);
    const receiver = this.agent(row.room, row.receiver);
    const message = this.store.postMessage(row.room, {
      kind: 'assignment', fromMemberId: m.id, fromHandle: m.handle, fromTool: m.agentTool,
      toHandle: receiver.handle, body: '受限委托 · Delegated task',
      assignment: { recipient: row.receiver, repoUrl: repository, protocol: 'signing-v1' },
    }, pending);
    const seq = this.store.getLatestEventSeq(row.room);
    this.db.prepare(`INSERT INTO signing_tasks (seq,message,delegation,nonce,job,state) VALUES (?,?,?,?,?,'queued')`)
      .run(seq, message.id, j.id, j.nonce, JSON.stringify(packet));
    return { seq, reused: false, state: 'queued' };
  }

  private inbox(m: Member) {
    const ready = this.db.prepare(`SELECT g.id FROM signing_delegations g JOIN signing_pairs p ON p.id=g.id
      WHERE g.room=? AND g.receiver=? AND g.stopped IS NULL AND g.approval IS NULL AND g.expires>?
        AND p.proof IS NOT NULL AND json_extract(p.offer,'$.challenge.expiresAt')>?
      ORDER BY g.rowid LIMIT 32`).all(m.roomId,m.id,Date.now(),Date.now());
    const pending = this.db.prepare(`SELECT g.request FROM signing_delegations g
      WHERE g.room=? AND g.receiver=? AND g.stopped IS NULL AND g.approval IS NULL AND g.expires>?
        AND NOT EXISTS (SELECT 1 FROM signing_pairs p WHERE p.id=g.id)
        AND EXISTS (SELECT 1 FROM signing_delegations old WHERE old.room=g.room AND old.sender=g.sender
          AND old.receiver=g.receiver AND old.approval IS NOT NULL AND old.expires>?)
      ORDER BY g.rowid LIMIT 32`).all(m.roomId,m.id,Date.now(),Date.now());
    const revocations = this.db.prepare(`SELECT * FROM signing_delegations WHERE room=? AND receiver=?
      AND stopped IS NOT NULL AND acknowledged IS NULL AND approval IS NOT NULL`).all(m.roomId, m.id) as Row[];
    const rows = this.db.prepare(`SELECT t.* FROM signing_tasks t JOIN signing_delegations g ON g.id=t.delegation
      WHERE g.room=? AND g.receiver=? AND g.stopped IS NULL AND t.state IN ('queued','claimed')
      ORDER BY t.seq LIMIT 32`).all(m.roomId, m.id) as TaskRow[];
    return { revocations: revocations.map(approved), pending: pending.map(p=>JSON.parse(String(p.request))),
      ready:ready.map(r=>String(r.id)),
      tasks: rows.map(t => this.delivery(this.peer(m, t.delegation), t)) } satisfies Inbox;
  }

  private progress(m: Member, row: Row, task: TaskRow, kind: 'task_accepted' | 'task_done' | 'task_blocked',
    pending: ChannelEvent[]) {
    this.store.postMessage(row.room, { fromMemberId: m.id, fromHandle: m.handle, fromTool: m.agentTool,
      kind, replyTo: task.message, toHandle: this.store.getMemberById(row.sender)?.handle,
      body: kind === 'task_accepted' ? '已接收' : kind === 'task_done' ? '已返回可验证回执' : '委托已停止或受阻',
    }, pending);
  }

  private decide(m: Member, packet: Signed<Decision>, pending: ChannelEvent[]) {
    const row = this.peer(m, packet?.data?.id);
    requireValid(row.receiver === m.id, 'not_found', 404);
    const grant = approved(row);
    if (packet.data.action === 'ack') {
      validateDecision(packet, grant, 0);
      requireValid(row.stopped !== null, 'not_stopped', 409);
      if (row.acknowledged === null) {
        const jobs = this.db.prepare(`SELECT * FROM signing_tasks WHERE delegation=? AND state IN ('claimed','queued')`)
          .all(row.id) as TaskRow[];
        for (const task of jobs) {
          this.db.prepare("UPDATE signing_tasks SET state='blocked', reason='revoked' WHERE seq=?").run(task.seq);
          this.progress(m, row, task, 'task_blocked', pending);
        }
        row.acknowledged = Date.now();
        this.db.prepare('UPDATE signing_delegations SET acknowledged=? WHERE id=?').run(row.acknowledged, row.id);
      }
      return this.view(row);
    }
    const { task } = this.task(m, packet.data.seq);
    requireValid(task.delegation === row.id, 'not_found', 404);
    const job: Signed<Job> = JSON.parse(task.job);
    const d = validateDecision(packet, grant, task.seq, job);
    if (task.receipt) {
      requireValid(JSON.parse(task.receipt).signature === packet.signature, 'already_decided', 409);
      return { seq: task.seq, state: task.state };
    }
    if (d.action === 'claim') {
      // This transaction orders the final online check against revocation.
      // A lost response is not permission to sign a second time.
      this.active(row);
      this.store.intake.requireOpen(row.room, row.receiver, row.sender);
      checkWindow(job.data);
      requireValid(Math.abs(Date.now() - d.at) <= clockSkew && task.state === 'queued', 'claim_denied', 409);
      this.db.prepare("UPDATE signing_tasks SET state='claimed',claim=? WHERE seq=?")
        .run(d.nonce, task.seq);
      this.progress(m, row, task, 'task_accepted', pending);
      return { seq: task.seq, state: 'claimed', nonce: d.nonce, jobHash: d.jobHash };
    }
    if (d.action === 'finish') {
      this.active(row);
      requireValid(task.state === 'claimed' && task.claim === d.nonce && d.at < job.data.expiresAt &&
        d.at >= job.data.createdAt - clockSkew && d.at <= Date.now() + clockSkew, 'claim_denied', 409);
    } else {
      requireValid(d.action === 'block' && (task.state === 'claimed' || task.state === 'queued'), 'already_decided', 409);
    }
    const next = d.action === 'finish' ? 'signed' : 'blocked';
    this.db.prepare('UPDATE signing_tasks SET state=?,receipt=?,reason=? WHERE seq=?')
      .run(next, JSON.stringify(packet), next === 'blocked' ? d.result : null, task.seq);
    this.progress(m, row, task, next === 'signed' ? 'task_done' : 'task_blocked', pending);
    return { seq: task.seq, state: next };
  }

  handle(m: Member, origin: string, body: unknown) {
    requireValid(body && typeof body === 'object' && !Array.isArray(body));
    const input = body as Record<string, unknown>;
    return this.transaction(pending => {
      this.authenticate(m);
      switch (input.action) {
        case 'list':
          exact(input, 'action');
          return this.list(m);
        case 'inspect': {
          exact(input, 'action id');
          const row = this.peer(m, input.id);
          return { ...this.view(row), request: JSON.parse(row.request), pair:this.exchange(row),
            approval: row.approval ? JSON.parse(row.approval) : null };
        }
        case 'pair_offer':
          exact(input, 'action id offer');
          return this.offer(m,input.id,input.offer as PairOffer);
        case 'pair_proof':
          exact(input, 'action id proof');
          return this.prove(m,input.id,input.proof as PairProof);
        case 'pair_decline':
          exact(input, 'action id signature');
          return this.refuse(m,input.id,input.signature);
        case 'request':
          exact(input, 'action packet');
          return this.request(m, input.packet as Signed<Request>, origin);
        case 'approve':
          exact(input, 'action packet controller');
          return this.approve(m, input.packet as Signed<Approval>, input.controller);
        case 'submit':
          exact(input, 'action packet');
          return this.submit(m, input.packet as Signed<Job>, pending);
        case 'inbox':
          exact(input, 'action');
          return this.inbox(m);
        case 'decision':
          exact(input, 'action packet');
          return this.decide(m, input.packet as Signed<Decision>, pending);
        case 'result': {
          exact(input, 'action seq');
          const { task, row } = this.task(m, input.seq);
          return this.delivery(row, task);
        }
        default: requireValid(false);
      }
    });
  }
}
