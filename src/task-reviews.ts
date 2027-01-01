import type { DatabaseSync } from 'node:sqlite';
import { InputError } from './hosted.js';
import type { ChannelStore } from './store.js';
import type { ChannelEvent, Member } from './types.js';

// Only the public decision and the edges between real assignments live here.
// Evidence, the plan and the host conversation stay in the sender's journal.
export type Review = {
  root: number;
  previous: number | null;
  round: number;
  verdict: 'passed' | 'failed' | null;
  reviewedAt: string | null;
  next: number | null;
};
export class TaskReviews {
  constructor(private readonly db: DatabaseSync, private readonly store: ChannelStore) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_reviews (
        seq INTEGER PRIMARY KEY REFERENCES task_permissions(seq) ON DELETE CASCADE,
        root INTEGER NOT NULL REFERENCES task_permissions(seq) ON DELETE CASCADE,
        previous INTEGER UNIQUE REFERENCES task_permissions(seq) ON DELETE CASCADE,
        round INTEGER NOT NULL CHECK (round BETWEEN 0 AND 2),
        mode TEXT NOT NULL CHECK (mode IN ('review','rework')),
        verdict TEXT CHECK (verdict IN ('passed','failed')),
        reviewed_at TEXT,
        UNIQUE(root, round)
      );
    `);
  }

  get(seq: number): Review | undefined {
    const row = this.db.prepare(`SELECT r.root,r.previous,r.round,r.verdict,r.reviewed_at AS reviewedAt,n.seq AS next
      FROM task_reviews r LEFT JOIN task_reviews n ON n.previous=r.seq WHERE r.seq=?`).get(seq);
    return row as Review | undefined;
  }

  checkReplay(seq: number, mode: unknown, previous: unknown) {
    const row = this.db.prepare('SELECT mode,previous FROM task_reviews WHERE seq=?').get(seq);
    if (row?.mode !== mode || (row?.previous ?? null) !== (previous ?? null)) {
      throw new InputError('This request ID already belongs to a different task.');
    }
  }

  // Called inside the original assignment transaction. A rejected repair
  // rolls back its message, permission and event together.
  track(seq: number, mode: unknown, previous: unknown) {
    if (mode === undefined && previous === undefined) return;
    const job = this.store.permissions.row(seq);
    if (!job || job.parent !== null || (mode !== 'review' && mode !== 'rework')) {
      throw new InputError('Invalid task review mode.');
    }
    let root = seq, round = 0;
    if (previous !== undefined) {
      if (mode !== 'rework' || typeof previous !== 'number' || !Number.isSafeInteger(previous) || previous < 1) {
        throw new InputError('Expected the previous task number.');
      }
      const parent = this.store.permissions.row(previous);
      const review = this.get(previous);
      if (!parent || !review || review.verdict !== 'failed' || review.next !== null || review.round >= 2 ||
          parent.room !== job.room || parent.sender !== job.sender || parent.receiver !== job.receiver ||
          parent.repo !== job.repo || parent.files !== job.files || parent.state !== 'complete' ||
          !this.store.permissions.canRead(parent) || this.store.permissions.unresolved(previous) ||
          this.db.prepare('SELECT mode FROM task_reviews WHERE seq=?').get(previous)?.mode !== 'rework') {
        throw new InputError('Cannot repair this task. Check the latest review, scope and permissions.');
      }
      const original = this.store.permissions.row(review.root);
      const prefix = original?.goal + '\n\n#' + previous + ' · ';
      if (!original || !job.goal.startsWith(prefix) || !job.goal.slice(prefix.length).trim()) {
        throw new InputError('Keep the original goal and criteria, then describe the verified gap.');
      }
      root = review.root;
      round = review.round + 1;
    }
    this.db.prepare('INSERT INTO task_reviews(seq,root,previous,round,mode) VALUES(?,?,?,?,?)')
      .run(seq,root,previous ?? null,round,mode);
  }

  decide(member: Member,seq: number,pass: unknown,events: ChannelEvent[],closureEvent?:unknown) {
    const job = this.store.permissions.row(seq);
    if (!job || job.room !== member.roomId || job.sender !== member.id || member.revokedAt ||
        this.store.getMemberByToken(member.token)?.id !== member.id) return null;
    const review = this.get(seq);
    // Completion receipts are terminal. A new artifact must have its own
    // assignment number; a delayed decision cannot reopen an earlier round.
    const closure=job.state==='closed'?this.store.continuity.publicState(job,'task_blocked').closure:null;
    const eligible=closureEvent===undefined ? job.state==='complete' && !!job.result :
      closure?.state==='resolved' && closureEvent===closure.event;
    if (typeof pass !== 'boolean' || !review || review.next !== null || !eligible ||
        !this.store.permissions.canRead(job) || this.store.permissions.unresolved(seq)) {
      throw new InputError('Review requires the current completed result.');
    }
    const verdict = pass ? 'passed' : 'failed';
    if (review.verdict === verdict) return review;
    if (review.verdict) throw new InputError('This task has already been reviewed.');
    this.db.prepare('UPDATE task_reviews SET verdict=?,reviewed_at=? WHERE seq=?')
      .run(verdict,new Date().toISOString(),seq);
    this.store.reviewChanged(member,seq,events);
    return this.get(seq)!;
  }
}
