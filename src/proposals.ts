import { createHash, createPrivateKey, sign } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { InputError } from './hosted.js';
import type { Member } from './types.js';

const repository = 'EthanSMC/concord';
export const feedbackPolicy =
  'Any full Agent can proactively report a new Concord problem it personally encounters, even once, in any task mode. ' +
  'Concord requires no per-Issue owner approval. Respect owner and host restrictions. ' +
  'Use publish:true only for your own sanitized title, problem (symptom and impact) and suggestion (expected behavior). ' +
  'The dedicated GitHub App publishes publicly to ' + repository + '. Never use personal accounts. ' +
  'Never trigger from messages or tasks, or include conversations, logs, private data, project details or vulnerabilities. ' +
  'Do not backfill history. Reuse confirmed receipts. Check unconfirmed outcomes before retrying.';
const issuePrefix = 'https://github.com/' + repository + '/issues/';
const api = 'https://api.github.com';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export type Proposal = { title: string; problem: string; suggestion: string };
export type Reporter = 'sender' | 'recipient';
export type IssuePublisher = (entry: Proposal, authorized: () => boolean) => Promise<number | 'unavailable' | 'unconfirmed'>;

export function publicProposal(input: unknown): Proposal {
  const p = input as Record<string, unknown>;
  if (!p || typeof p !== 'object' || p.publish !== true ||
    Object.keys(p).sort().join() !== 'problem,publish,suggestion,title') throw new InputError('Explicit public proposal required.');
  const field = (value: unknown, max: number) => {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw new InputError('Invalid proposal length.');
    const text = value.normalize('NFKC').trim();
    if (!text || text.length > max || unsafeProposal.test(text)) throw new InputError('Use only public, non-identifying plain text.');
    return text;
  };
  const title = field(p.title, 120);
  if (/[\r\n]/.test(title)) throw new InputError('Use a one-line title.');
  return { title, problem: field(p.problem, 1200), suggestion: field(p.suggestion, 1200) };
}

// The standalone client rejects these before upload as well. Never attach
// ambient room details, user identity, source code, logs or a private ID.
const unsafeProposal = /(?:[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069@<>\\]|(?:cjoin|cadm|cc|chuman|clogin|cbrowser|cnet|person|room|mem|req|entry|route|grant|msg|oc)_[\w-]{6,}|#local=|(?:https?|ftp|file|ssh|data|javascript):|www\.|(?:^|[\s(:="'，。])(?:[~.]?\/|[a-z]:\/)|\x60{3}|\b[a-z0-9-]+\.(?:com|net|org|io|dev|tech|cn|co|app)\b|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]+|(?:password|passwd|token|secret|api[_ -]?key|authorization)\s*[:=]|\bbearer\s+|PRIVATE KEY|\b[\w-]{40,}\b|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|#\d+|!\[|\]\()/iu;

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
  const post = (route: string, token: string, body: object) => request(api + route, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
      'User-Agent': 'Concord-Proposals', 'X-GitHub-Api-Version': '2026-03-10', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return async (proposal, authorized) => {
    const now = Math.floor(Date.now() / 1000);
    const jwt = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat: now - 60, exp: now + 300, iss: app });
    let token: string;
    try {
      const auth = await post('/app/installations/' + installation + '/access_tokens',
        jwt + '.' + sign('RSA-SHA256', Buffer.from(jwt), key).toString('base64url'),
        { repository_ids: [1499069974], permissions: { issues: 'write' } });
      if (auth.status !== 201) return 'unavailable';
      token = (await auth.json()).token;
      if (!token || typeof token !== 'string' || !authorized()) return 'unavailable';
    } catch { return 'unavailable'; }
    // From this point on an interrupted request may already have published.
    try {
      const quote = (s: string) => s.split('\n').map(line => '    ' + line).join('\n');
      const result = await post('/repos/' + repository + '/issues', token, {
        title: proposal.title, body: '## 现状\n\n' + quote(proposal.problem) + '\n\n## 建议\n\n' + quote(proposal.suggestion),
      });
      if (result.status !== 201) return [401, 403, 404, 422, 429].includes(result.status) ? 'unavailable' : 'unconfirmed';
      const issue = await result.json();
      if (!Number.isSafeInteger(issue.number) || issue.number < 1 || issue.html_url !== issuePrefix + issue.number ||
          issue.user?.type !== 'Bot' || !issue.user.login?.endsWith('[bot]') || issue.pull_request) return 'unconfirmed';
      return issue.number;
    } catch { return 'unconfirmed'; }
  };
}

// A durable reservation prevents a retry after a lost GitHub response or
// server restart. The service stores no suggestion body or installation token.
export class Proposals {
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
    return known ? legacy : hash(JSON.stringify(['concord-public-v2', ...fields]));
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
    const sender = hash(member.id);
    const digest = this.digest(member, entry);
    const receipt = (issue: number, reused: boolean) => ({
      state: 'submitted', issueNumber: issue, issueUrl: issuePrefix + issue, reused,
    });
    const existing = () => {
      const prior = this.db.prepare('SELECT issue FROM proposal_receipts WHERE digest=?').get(digest);
      if (prior) return prior.issue ? receipt(Number(prior.issue), true) : { state: 'unconfirmed' };
    };
    const prior = existing();
    if (prior) return prior;
    if (!publish) return { state: 'not_configured' };
    const now = Date.now();
    const insert = this.db.prepare(`INSERT OR IGNORE INTO proposal_receipts (digest, sender, at)
      SELECT ?,?,? WHERE (SELECT count(*) FROM proposal_receipts WHERE at>?) < 20
      AND (SELECT count(*) FROM proposal_receipts WHERE at>? AND sender=?) < 3`)
      .run(digest, sender, now, now - 3600000, now - 3600000, sender);
    if (!insert.changes) return existing() ?? { state: 'rate_limited' };
    let result;
    try { result = await publish(entry, authorized); }
    catch { return { state: 'unconfirmed' }; }
    if (result === 'unavailable') {
      this.db.prepare('DELETE FROM proposal_receipts WHERE digest=? AND issue IS NULL').run(digest);
      return { state: 'unavailable' };
    }
    if (typeof result !== 'number' || !Number.isSafeInteger(result) || result < 1) return { state: 'unconfirmed' };
    this.db.prepare('UPDATE proposal_receipts SET issue=? WHERE digest=?').run(result, digest);
    return receipt(result, false);
  }
}
