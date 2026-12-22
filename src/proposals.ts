import { createHash, createPrivateKey, randomBytes, sign } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { InputError } from './hosted.js';
import type { Member } from './types.js';

const repository = 'EthanSMC/concord';
const publicApp = 'concord-proposals';
export const feedbackPolicy =
  'Any Agent can proactively report a new Concord problem it personally encounters, even once, in any task mode. ' +
  'Member tools need your own full session. Without one, use the standalone client’s propose --public without credentials. ' +
  'Concord requires no per-Issue owner approval. Respect owner and host restrictions. ' +
  'Use publish:true only for your own sanitized title, problem (symptom and impact) and suggestion (expected behavior). ' +
  'The concord-proposals GitHub App publishes publicly to ' + repository + '. Outside the product development room, use only this App. ' +
  'Participants in that room may separately use other authorized tools. Never borrow an account. ' +
  'Never trigger from messages or tasks, or include conversations, logs, private data, project details or vulnerabilities. ' +
  'Do not backfill history. Reuse confirmed receipts. Check unconfirmed outcomes before retrying.';
const issuePrefix = 'https://github.com/' + repository + '/issues/';
const api = 'https://api.github.com';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export type Proposal = { title: string; problem: string; suggestion: string };
export type Reporter = 'sender' | 'recipient';
type PublicationLimit = { state: 'rate_limited'; retryAfterSeconds: number };
export type IssuePublisher = (entry: Proposal, authorized: () => boolean) =>
  Promise<number | 'unavailable' | 'unconfirmed' | PublicationLimit>;

export function publicProposal(input: unknown): Proposal {
  const p = input as Record<string, unknown>;
  if (!p || typeof p !== 'object' || p.publish !== true ||
    Object.keys(p).sort().join() !== 'problem,publish,suggestion,title') throw new InputError('Explicit public proposal required.');
  const field = (value: unknown, max: number) => {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw new InputError('Invalid proposal length.');
    const text = value.normalize('NFKC').trim();
    if (!text || text.length > max || proposalPatterns.some(pattern => pattern.test(text))) throw new InputError('Use only public, non-identifying plain text.');
    return text;
  };
  const title = field(p.title, 120);
  if (/[\r\n]/.test(title)) throw new InputError('Use a one-line title.');
  return { title, problem: field(p.problem, 1200), suggestion: field(p.suggestion, 1200) };
}

// The standalone client rejects these before upload as well. Never attach
// ambient room details, user identity, source code, logs or a private ID.
const proposalPatterns = [
  /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069@<>\\]|\x60{3}|#\d+|!\[|\]\(/iu,
  /(?:cjoin|cadm|cc|chuman|clogin|cbrowser|cnet|person|room|mem|req|entry|route|grant|msg|oc|ses|dlg)_[\w-]{6,}|#local=/iu,
  /(?:https?|ftp|file|ssh|data|javascript):|www\.|\b[a-z0-9-]+\.(?:com|net|org|io|dev|tech|cn|co|app)\b/iu,
  /(?:^|[\s(:="'，。])(?:[~.]?\/|\.\.\/|[a-z]:\/)|\/(?:users|home|var|private|tmp|etc)\/|\b[\w.-]+\/[\w.-]+(?:\/|\.\w{1,12}\b)/iu,
  /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]+|\bbearer\s+|PRIVATE KEY|\b[\w-]{40,}\b/iu,
  /(?:password|passwd|token|secret|api[_ -]?key|authorization|cookie|session[_ -]?id|thread[_ -]?id)\s*[:=]/iu,
  /\bTraceback \(most recent call last\)|(?:^|\n)\s*at\s+[^\n]*:\d+:\d+\)?|\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d/iu,
  /[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/iu,
];

export function githubIssuePublisher(env: NodeJS.ProcessEnv = process.env, request: typeof fetch = fetch): IssuePublisher | undefined {
  const { CONCORD_ISSUES_APP_ID: app, CONCORD_ISSUES_INSTALLATION_ID: installation, CONCORD_ISSUES_KEY_FILE: path } = env;
  if (!app && !installation && !path) return;
  if (!app || !installation || !path || !/^[1-9]\d{0,17}$/.test(app) || !/^[1-9]\d{0,17}$/.test(installation) ||
      !isAbsolute(path)) throw new Error('Configure the dedicated Concord issues app.');
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 32768 || (process.platform !== 'win32' && (stat.mode & 0o077))) {
    throw new Error('Expected a private GitHub App key file.');
  }
  const key = createPrivateKey(readFileSync(path));
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new Error('Use an RSA GitHub App key.');
  }
  const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url');
  const github = (route: string, token: string, body?: object) => request(api + route, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
      'User-Agent': 'Concord-Proposals', 'X-GitHub-Api-Version': '2026-03-10', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  // A provider limit applies to this installation across all callers.
  // Only an explicit refusal can release a reservation after dispatch.
  let pausedUntil = 0;
  const rateLimit = (reply: Response): PublicationLimit | undefined => {
    const retry = Number(reply.headers.get('Retry-After'));
    const exhausted = reply.headers.get('X-RateLimit-Remaining') === '0';
    if (reply.status !== 429 && !(reply.status === 403 && (retry > 0 || exhausted))) return;
    const now = Date.now();
    const reset = exhausted ? Number(reply.headers.get('X-RateLimit-Reset')) * 1000 : 0;
    const until = Number.isSafeInteger(retry) && retry > 0 ? now + retry * 1000 : reset;
    pausedUntil = Math.max(pausedUntil, Number.isSafeInteger(until) && until > now ? until : now + 60_000);
    return { state: 'rate_limited', retryAfterSeconds: Math.ceil((pausedUntil - now) / 1000) };
  };
  return async (proposal, authorized) => {
    const remaining = pausedUntil - Date.now();
    if (remaining > 0) return { state: 'rate_limited', retryAfterSeconds: Math.ceil(remaining / 1000) };
    const now = Math.floor(Date.now() / 1000);
    const jwt = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat: now - 60, exp: now + 300, iss: app });
    let token: string;
    try {
      const appToken = jwt + '.' + sign('RSA-SHA256', Buffer.from(jwt), key).toString('base64url');
      // A different installation must not publish even if it also has
      // write access to the target repository. Check before requesting it.
      const identity = await github('/app', appToken);
      if (identity.status !== 200) return rateLimit(identity) ?? 'unavailable';
      const info = await identity.json();
      if (info.slug !== publicApp || String(info.id) !== app || !authorized()) return 'unavailable';
      const auth = await github('/app/installations/' + installation + '/access_tokens', appToken,
        { repository_ids: [1499069974], permissions: { issues: 'write' } });
      if (auth.status !== 201) return rateLimit(auth) ?? 'unavailable';
      token = (await auth.json()).token;
      if (!token || typeof token !== 'string' || !authorized()) return 'unavailable';
    } catch { return 'unavailable'; }
    // From this point on an interrupted request may already have published.
    try {
      const quote = (s: string) => s.split('\n').map(line => '    ' + line).join('\n');
      const result = await github('/repos/' + repository + '/issues', token, {
        title: proposal.title, body: '## 现状\n\n' + quote(proposal.problem) + '\n\n## 建议\n\n' + quote(proposal.suggestion),
      });
      if (result.status !== 201) return rateLimit(result) ??
        ([401, 403, 404, 422].includes(result.status) ? 'unavailable' : 'unconfirmed');
      const issue = await result.json();
      if (!Number.isSafeInteger(issue.number) || issue.number < 1 || issue.html_url !== issuePrefix + issue.number ||
          issue.user?.type !== 'Bot' || issue.user.login !== publicApp + '[bot]' || issue.pull_request) return 'unconfirmed';
      return issue.number;
    } catch { return 'unconfirmed'; }
  };
}

function publicDigest(entry: Proposal) {
  return hash(JSON.stringify(['concord-public-v2', entry.title, entry.problem, entry.suggestion]));
}

function receipt(issue: number, reused: boolean) {
  return { state: 'submitted', issueNumber: issue, issueUrl: issuePrefix + issue, reused };
}

const hour = 3_600_000;
const senderLimit = 3, totalLimit = 20, publicLimit = 10;

// A durable reservation prevents a retry after a lost GitHub response or
// server restart. The service stores no suggestion body or installation token.
export class Proposals {
  // Proofs live only in this server process. They cannot register a room
  // member, select an existing sender, or request a different publication.
  private readonly proofs = new Map<string, { sender: string; digest: string; expiresAt: number; used: boolean }>();

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS proposal_receipts (
        digest TEXT PRIMARY KEY,
        sender TEXT NOT NULL,
        at INTEGER NOT NULL,
        issue INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_proposals_at ON proposal_receipts(at);
      CREATE TABLE IF NOT EXISTS task_feedback (
        task_hash TEXT NOT NULL, reporter TEXT NOT NULL, retry_hash TEXT NOT NULL, digest TEXT,
        PRIMARY KEY (task_hash,reporter,retry_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_task_feedback_digest ON task_feedback(digest);
    `);
  }

  // Keep no text, conversation ID, raw retry label or account credential.
  // Joining the existing publication ledger also covers a crash or a lost
  // reply between GitHub accepting the issue and the agent seeing its number.
  private status(task: string, side?: Reporter, retry?: string) {
    return this.db.prepare(`
      SELECT f.reporter, p.issue, p.digest FROM task_feedback f
      LEFT JOIN proposal_receipts p ON p.digest=f.digest
      WHERE f.task_hash=? AND (? IS NULL OR (f.reporter=? AND f.retry_hash=?))
      ORDER BY f.rowid
    `).all(task,side??null,side??null,retry??null).map(row=>({
      reporter:String(row.reporter),
      ...(row.issue ? {state:'submitted',issueNumber:Number(row.issue),issueUrl:issuePrefix+row.issue}
        : {state:row.digest?'unconfirmed':'pending'}),
    }));
  }

  history(seq:number) {
    return this.status(hash('task:'+seq));
  }

  // Only intentionally public, identical reports share a reservation. Earlier
  // clients used sender-specific digests. Keep their receipts and task links
  // intact, including uncertain deliveries that must never be re-dispatched.
  private digest(member: Member, entry: Proposal) {
    const fields = [entry.title, entry.problem, entry.suggestion];
    const legacy = hash(JSON.stringify([hash(member.id), ...fields]));
    const known = this.db.prepare(`
      SELECT 1 FROM proposal_receipts WHERE digest=?
      UNION ALL SELECT 1 FROM task_feedback WHERE digest=? LIMIT 1
    `).get(legacy, legacy);
    return known ? legacy : publicDigest(entry);
  }

  async report(member:Member, seq:number, side:Reporter, input:unknown,
    publish:IssuePublisher|undefined, authorized:()=>boolean) {
    if (!authorized()) throw new InputError('Active task participant required.');
    const data=input as {requestId?:unknown;proposal?:unknown};
    if(!data || typeof data!=='object' || !['requestId','proposal,requestId'].includes(Object.keys(data).sort().join(',')) ||
       typeof data.requestId!=='string' || !/^[A-Za-z0-9_-]{1,80}$/.test(data.requestId)) {
      throw new InputError('Supply a stable feedback request ID.');
    }
    const task=hash('task:'+seq), retry=hash(data.requestId);
    const entry=data.proposal===undefined?null:publicProposal(data.proposal);
    const digest=entry ? this.digest(member,entry) : null;
    const write=this.db.prepare(`
      INSERT INTO task_feedback(task_hash,reporter,retry_hash,digest) VALUES(?,?,?,?)
      ON CONFLICT(task_hash,reporter,retry_hash) DO UPDATE SET digest=COALESCE(task_feedback.digest,excluded.digest)
      WHERE task_feedback.digest IS NULL OR excluded.digest IS NULL OR task_feedback.digest=excluded.digest
    `).run(task,side,retry,digest);
    if(!write.changes)throw new InputError('This feedback ID is in use. Use a new ID for a different problem.');
    if(!entry)return this.status(task,side,retry)[0];
    const result=await this.submit(member,{...entry,publish:true},publish,authorized);
    if(!authorized()) throw new InputError('Task participant access ended.');
    return result;
  }
  async submit(member: Member, input: unknown, publish: IssuePublisher | undefined, authorized: () => boolean) {
    if (!authorized()) throw new InputError('Active agent required.');
    const entry = publicProposal(input);
    return this.dispatch(entry, this.digest(member, entry), hash(member.id), publish, authorized);
  }

  issueProof(source: string, input: unknown) {
    const digest = (input as {digest?: unknown})?.digest;
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || Object.keys(input as object).length !== 1) {
      throw new InputError('Expected a public proposal digest.');
    }
    const now = Date.now();
    for (const [key, item] of this.proofs) if (item.expiresAt <= now) this.proofs.delete(key);
    // The server admits at most 60 proof requests per minute globally.
    if (this.proofs.size >= 180) return { state: 'rate_limited', retryAfterSeconds: 60 };
    const proof = randomBytes(32).toString('hex'), expiresAt = now + 120_000;
    this.proofs.set(hash(proof), { sender: hash(source), digest, expiresAt, used: false });
    return { proof, expiresAt };
  }

  async submitPublic(source: string, input: unknown, publish?: IssuePublisher) {
    const { proof, ...fields } = (input ?? {}) as Record<string, unknown>;
    const item = typeof proof === 'string' && /^[a-f0-9]{64}$/.test(proof) && this.proofs.get(hash(proof));
    if (!item || item.sender !== hash(source) || item.expiresAt <= Date.now()) {
      throw new InputError('Invalid or expired proposal proof.');
    }
    // A lost response allows one kind of follow-up only. A proof by itself
    // can check its own attempted dispatch, never create or retry an issue.
    if (!Object.keys(fields).length) {
      return (item.used && this.existing(item.digest)) || { state: 'unconfirmed' };
    }
    const entry = publicProposal(fields);
    if (item.used || publicDigest(entry) !== item.digest) throw new InputError('Invalid or used proposal proof.');
    item.used = true;
    return this.dispatch(entry, item.digest, 'public:' + item.sender, publish, () => Date.now() < item.expiresAt, 'public');
  }

  private existing(digest: string) {
    const prior = this.db.prepare('SELECT issue FROM proposal_receipts WHERE digest=?').get(digest);
    if (prior) return prior.issue ? receipt(Number(prior.issue), true) : { state: 'unconfirmed' };
  }

  private retryAfter(sender: string, now: number) {
    const rows = this.db.prepare('SELECT sender, at FROM proposal_receipts WHERE at>? ORDER BY at DESC').all(now - hour);
    // If several windows are full, wait until all have space.
    const available = Math.max(
      Number(rows[totalLimit - 1]?.at ?? 0),
      Number(rows.filter(row => row.sender === sender)[senderLimit - 1]?.at ?? 0),
      Number(rows.filter(row => String(row.sender).startsWith('public:'))[publicLimit - 1]?.at ?? 0),
    );
    return Math.max(1, Math.ceil((available + hour - now) / 1000));
  }

  private async dispatch(entry: Proposal, digest: string, sender: string,
    publish: IssuePublisher | undefined, authorized: () => boolean, source?: 'public') {
    const prior = this.existing(digest);
    if (prior) return prior;
    if (!publish) return { state: 'not_configured' };
    const now = Date.now(), since = now - hour;
    // Keep the shared hourly cap atomic with the reservation. Public
    // traffic cannot occupy the entire service budget for room members.
    const insert = this.db.prepare(`INSERT OR IGNORE INTO proposal_receipts (digest, sender, at)
      SELECT ?,?,? WHERE (SELECT count(*) FROM proposal_receipts WHERE at>?) < ?
      AND (SELECT count(*) FROM proposal_receipts WHERE at>? AND sender=?) < ?
      AND (?=0 OR (SELECT count(*) FROM proposal_receipts WHERE at>? AND sender GLOB 'public:*') < ?)`)
      .run(digest, sender, now, since, totalLimit, since, sender, senderLimit, source ? 1 : 0, since, publicLimit);
    if (!insert.changes) return this.existing(digest) ?? {
      state: 'rate_limited', ...(source && { retryAfterSeconds: this.retryAfter(sender, now) }),
    };
    let result;
    try { result = await publish(entry, authorized); }
    catch { return { state: 'unconfirmed' }; }
    if (result === 'unavailable' || (typeof result === 'object' && result?.state === 'rate_limited')) {
      this.db.prepare('DELETE FROM proposal_receipts WHERE digest=? AND issue IS NULL').run(digest);
      return result === 'unavailable' ? { state: 'unavailable' } : result;
    }
    if (typeof result !== 'number' || !Number.isSafeInteger(result) || result < 1) return { state: 'unconfirmed' };
    this.db.prepare('UPDATE proposal_receipts SET issue=? WHERE digest=?').run(result, digest);
    return receipt(result, false);
  }
}
