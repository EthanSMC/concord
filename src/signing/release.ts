import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readPrivate, type LocalSigner } from './device.js';
import { matches, releasePayload, requireValid, sha256, shaPattern, validateCandidate, type Candidate } from './protocol.js';

// Pinned in the trusted local installation. The requested tree never supplies
// an executable, trust root, API endpoint, CI workflow or private-key path.
const spki = 'MCowBQYDK2VwAyEApeCorUbgTSqINWdKZgMaxBWT/Pp14fHRWc+u05/NePM=';
export const releasePublicKey = createPublicKey({
  key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki',
}).export({ format: 'jwk' }).x!;
const repo = 'EthanSMC/concord';
const repositoryId = 1499069974;
const workflowId = 456354393;
const workflowSha = '35f98b36914581f8dcc81bb5beb6c367fda2f5dc6c6f380c0da5797450ddb50e';
const github = 'https://api.github.com/repos/' + repo;

async function read(request: typeof fetch, url: string) {
  const res = await request(url, {
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(90_000),
    headers: { 'User-Agent': 'Concord-Signing-Verification', ...(url.startsWith(github + '/') &&
      { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' }) },
  });
  requireValid(res.ok && res.body, 'source_unavailable');
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      requireValid(size <= 4 * 1024 * 1024, 'invalid_source');
      chunks.push(next.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks);
}

function source(commit: string, file: string) {
  requireValid(matches(commit, shaPattern), 'invalid_commit');
  return 'https://raw.githubusercontent.com/' + repo + '/' + commit + '/' + file;
}

export async function candidateAt(commit: string, request: typeof fetch = fetch): Promise<Candidate> {
  const [pkg, client, panel] = await Promise.all(['package.json', 'scripts/connect.mjs', 'src/ui/index.html']
    .map(file => read(request, source(commit, file))));
  const { version, name } = JSON.parse(pkg.toString('utf8'));
  const candidate = { commit, version, clientSha256: sha256(client), panelSha256: sha256(panel) };
  validateCandidate(candidate);
  requireValid(name === 'concord' && client.includes("const updatePublicKey = '" + spki + "';") &&
    client.includes("export const clientVersion = '" + version + "';"), 'source_mismatch');
  return candidate;
}

// Repeat the paired-vote rule as data validation. Never run tests or import
// code from the candidate under the signing account.
export function checkReviewRegister(doc: string) {
  const rows = (text: string) => text.split(/\r?\n/).filter(s => s.startsWith('|')).slice(2)
    .map(s => s.split('|').slice(1, -1).map(cell => cell.trim()));
  const [header, ...entries] = doc.split(/^## /m);
  const index = rows(header);
  requireValid(index.length > 0 && index.length === entries.length, 'review_missing');
  const seen = new Set<string>();
  let implemented = 0;
  for (const [id, name, count, verdict, scope] of index) {
    const detail = entries.find(s => s.split(/\r?\n/, 1)[0] === id + '　' + name);
    requireValid(detail && id && !seen.has(id), 'review_missing');
    seen.add(id);
    const votes = rows(detail);
    requireValid(votes.length === 3 && new Set(votes.map(([who]) => who)).size === 3 &&
      votes.every(([who, a, b, feedback]) => who && feedback &&
        [a,b].every(v => ['愿意','有条件','不愿意'].includes(v))), 'review_invalid');
    const yes = votes.filter(([, a, b]) => a === '愿意' && b === '愿意').length;
    requireValid(count === yes + '/3' && verdict === (yes >= 2 ? '通过' : '待改'), 'review_invalid');
    if (scope !== '设计记录') {
      requireValid(yes >= 2 && ['前轮实现', '本轮实现'].includes(scope), 'review_failed');
      implemented++;
    }
  }
  requireValid(implemented > 0, 'review_missing');
  return implemented;
}

export async function reviewCandidate(candidate: Candidate, request: typeof fetch = fetch) {
  validateCandidate(candidate);
  const sha = candidate.commit;
  const [observed, doc, ci] = await Promise.all([
    candidateAt(sha, request),
    read(request, source(sha, 'docs/agent-customer-reviews.md')),
    read(request, source(sha, '.github/workflows/ci.yml')),
  ]);
  requireValid(releasePayload(candidate).equals(releasePayload(observed)), 'source_mismatch');
  requireValid(sha256(ci) === workflowSha, 'untrusted_workflow');
  const reviewed = checkReviewRegister(doc.toString('utf8'));
  // Fetch the newest run, including in-progress and failed reruns.
  const runs = JSON.parse((await read(request, github +
    '/actions/workflows/ci.yml/runs?head_sha=' + sha + '&per_page=1')).toString());
  const run = runs.workflow_runs?.[0];
  requireValid(run?.id && run.workflow_id === workflowId && run.head_sha === sha &&
    run.path === '.github/workflows/ci.yml' && run.repository?.id === repositoryId &&
    run.head_repository?.id === repositoryId && run.status === 'completed' && run.conclusion === 'success' &&
    ((run.event === 'push' && run.head_branch === 'main') ||
     (run.event === 'pull_request' && run.pull_requests?.some((p: any) => p.head?.sha === sha &&
       p.head.repo?.id === repositoryId && p.base?.repo?.id === repositoryId && p.base.ref === 'main'))),
    'ci_not_approved');
  const jobs = JSON.parse((await read(request, github + '/actions/runs/' + run.id + '/jobs?filter=latest')).toString());
  requireValid(['ubuntu-latest','windows-latest'].every(os =>
    jobs.jobs?.some((job: any) => job.name === 'verify (' + os + ')' && job.head_sha === sha &&
      job.conclusion === 'success' && ['Install dependencies','Typecheck','Build','Run tests'].every(
        step => job.steps?.some((s: any) => s.name === step && s.conclusion === 'success')))), 'ci_incomplete');
  return { commit: sha, reviewed, run: run.id };
}

export const localReleaseSigner: LocalSigner = {
  verifyCandidate: async candidate => { await reviewCandidate(candidate); },
  signManifest(candidate) {
    const bytes = releasePayload(candidate);
    const pem = readPrivate(join(homedir(), '.config', 'concord', 'release-ed25519.pem'));
    try {
      const key = createPrivateKey(pem);
      requireValid(key.asymmetricKeyType === 'ed25519' &&
        createPublicKey(key).export({ format: 'jwk' }).x === releasePublicKey, 'wrong_key');
      return sign(null, bytes, key).toString('base64');
    } finally { pem.fill(0); }
  },
};
