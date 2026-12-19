#!/usr/bin/env node
// Optional Codex SessionStart integration. The pinned client owns
// application keys, the admission journal and signature verification.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const service = 'https://concord.siduslab.tech';
const source = fileURLToPath(import.meta.url);
const clientFile = 'connect-50a5498b680a.mjs';
const clientHash = '10543f2583b83bb34ba1ff2c9fb0cedff1ff6e788ddafecc8864553bc6732fb0';
// Pre-release scopes omitted the pin. Only reconstruct their old command
// for removal, never accept those bytes for a new installation.
const legacyScopeHash = 'f2272a7fbec7a504e7149f786248f8f0d102c7562c19b3a045926a6f327ae763';
const sha = data => createHash('sha256').update(data).digest('hex');
const object = x => x && typeof x === 'object' && !Array.isArray(x);
const inside = (root, dir) => {
  const path = relative(root, dir);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
};
function check(ok, code) {
  if (!ok) throw new Error(code);
}

function localPaths(home, env) {
  const profile = env.CODEX_HOME || join(home, '.codex');
  check(isAbsolute(profile), 'absolute_codex_home_required');
  const dir = join(home, '.concord', 'codex-discovery', sha(profile).slice(0, 24));
  return { dir, policy: join(dir, 'scope.json'), hooks: join(profile, 'hooks.json'), client: join(dir, clientFile) };
}
function trusted(path, directory = false) {
  const stat = lstatSync(path);
  check((directory ? stat.isDirectory() : stat.isFile()) &&
    (process.platform === 'win32' || (stat.uid === process.getuid() && !(stat.mode & 0o022))), 'unsafe_local_file');
  return stat;
}
function json(path) {
  check(trusted(path).size <= 1024 * 1024, 'oversized_configuration');
  return JSON.parse(readFileSync(path, 'utf8'));
}
function replace(path, value) {
  const tmp = path + '.' + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}
function pinned(path, hash) {
  trusted(path);
  const bytes = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
  check(sha(bytes) === hash, 'file_checksum_mismatch');
  return bytes;
}
function copyOnce(path, content) {
  if (!existsSync(path)) writeFileSync(path, content, { mode: 0o600, flag: 'wx' });
  pinned(path, sha(content));
}

// No repository strings or hook input are ever interpolated into commands.
function quote(path) {
  check(isAbsolute(path) && !/[\x00-\x1f]/.test(path), 'unsupported_install_path');
  if (process.platform === 'win32') {
    check(!/["%!^&|<>$\x60]/.test(path), 'unsupported_install_path');
    return '"' + path + '"';
  }
  return "'" + path.replaceAll("'", "'\\''") + "'";
}
function scopeId(p) {
  return sha(JSON.stringify([p.root, p.owner, p.scriptHash, p.node, p.clientHash ?? legacyScopeHash]));
}
function hookRule(dir, p) {
  const hook = join(dir, 'session-' + p.scriptHash + '.mjs');
  const command = [quote(p.node), quote(hook), 'start', scopeId(p)].join(' ');
  return { matcher: '^(startup|resume)$', hooks: [{ type: 'command', command, async: true, timeout: 240,
    statusMessage: 'Concord project discovery for github.com/' + p.owner }] };
}

// Only edit the user's profile on explicit install/uninstall. Leave Codex
// trust to the user. A scope or program change produces a new hook command.
export function configure(action, args, home = homedir(), env = process.env) {
  const { dir, hooks, policy, client } = localPaths(home, env);
  const prior = existsSync(policy) ? json(policy) : undefined;
  if (action === 'uninstall' && !prior) return { state: 'not_installed' };
  let next, code, bytes;
  if (action === 'install') {
    const { root, owner } = args;
    check(root && isAbsolute(root) && /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(owner || ''), 'root_and_owner_required');
    const scope = realpathSync.native(root);
    check(lstatSync(scope).isDirectory() && dirname(scope) !== scope, 'invalid_root');
    code = readFileSync(source, 'utf8').replace(/\r\n/g, '\n');
    next = { root: scope, owner: owner.toLowerCase(), scriptHash: sha(code), node: process.execPath, clientHash };
    const bundled = join(dirname(source), clientFile);
    bytes = pinned(args.client || (existsSync(bundled) ? bundled : join(home, '.concord', clientFile)), clientHash);
  } else {
    check(action === 'uninstall', 'usage');
    // Even if hooks.json is now malformed, fail closed before the next request.
    rmSync(policy);
  }

  const settings = existsSync(hooks) ? json(hooks) : {};
  check(object(settings) && (!Object.hasOwn(settings, 'hooks') || object(settings.hooks)), 'invalid_hooks_file');
  const hm = settings.hooks ??= {};
  const groups = Object.hasOwn(hm, 'SessionStart') ? hm.SessionStart : [];
  check(Array.isArray(groups), 'invalid_session_hooks');
  const old = prior && hookRule(dir, prior);
  const keep = groups.filter(group => !old || !isDeepStrictEqual(group, old));
  if (next) {
    const rule = hookRule(dir, next);
    if (!keep.some(group => isDeepStrictEqual(group, rule))) keep.push(rule);
    for (const path of [join(home, '.concord'), dirname(dir), dir, dirname(hooks)]) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      trusted(path, true);
    }
    copyOnce(client, bytes);
    copyOnce(join(dir, 'session-' + next.scriptHash + '.mjs'), code);
  }
  if (!isDeepStrictEqual(groups, keep)) {
    if (keep.length) hm.SessionStart = keep;
    else delete hm.SessionStart;
    replace(hooks, settings);
  }
  if (!next) return { state: 'uninstalled' };
  replace(policy, next);
  return { state: 'installed', root: next.root, owner: next.owner, hooks,
    next: 'Review the SessionStart command in Codex /hooks. Discovery starts on trusted startup or resume.' };
}

// Match the signed client's canonical project and conversation namespaces.
// Only inspect filenames in the conversation directory, never another key.
function digest(kind, fields) {
  return sha(JSON.stringify(['concord.admission.v1', kind, Object.keys(fields).sort().map(k => [k, fields[k]])]));
}
function projectAt(cwd, policy) {
  if (!inside(policy.root, cwd)) return;
  // On Windows a bare executable name may resolve from the working directory.
  if (process.platform === 'win32' && ['git', 'git.exe', 'git.com', 'git.cmd', 'git.bat']
    .some(name => existsSync(join(cwd, name)))) return;
  const git = (...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', timeout: 3500, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  const paths = git('rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir').split(/\r?\n/);
  if (paths.length !== 2 || !paths.every(isAbsolute)) return;
  const [root, common] = paths;
  // On Windows Git may expand a short directory name such as RUNNER~1.
  // Resolve both sides of the boundary with the same OS-native operation.
  const top = realpathSync.native(root), shared = realpathSync.native(common);
  if (!inside(policy.root, top) || !inside(top, cwd) || !inside(policy.root, shared)) return;
  const match = git('remote', 'get-url', 'origin').match(
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9-]+)\/([a-z0-9_.-]+)\/?$/i);
  if (!match || match[1].toLowerCase() !== policy.owner) return;
  const name = match[2].replace(/\.git$/i, '').toLowerCase();
  if (!name || /^\.{1,2}$/.test(name)) return;
  const project = digest('project', { origin: 'https://github.com/' + policy.owner + '/' + name });
  // Keep the exact local namespace used by the signed client's projectId.
  return { top, checkout: sha(realpathSync(common)).slice(0, 24), project };
}
const names = path => existsSync(path) ? readdirSync(path) : [];
const entryFile = /^entry_[a-f0-9]{48}\.json$/;
const cloudFile = /^cloud_[a-f0-9]{48}\.json$/;
function dedicatedEntry(home, repo, session) {
  if (existsSync(join(repo.top, '.github', 'concord.json'))) return true;
  const drop = join(home, '.concord-agent-inbox-v1');
  if (names(drop).some(n => entryFile.test(n) && json(join(drop, n))?.entry?.project === repo.project)) return true;
  return names(session).some(n => entryFile.test(n));
}
function existing(home, repo, session) {
  const full = join(home, '.concord', 'hosted', repo.checkout);
  return names(full).some(n => /^(?:room\.json(?:\.lock)?|project-setup\.json|mem_[a-f0-9]+.*)$/.test(n)) ||
    dedicatedEntry(home, repo, session);
}

const errors = new Set(['ambiguous', 'declined', 'closed', 'expired', 'revoked', 'project_mismatch', 'clock_skew']);
const nothing = { state: 'skipped' };
const hex = /^[a-f0-9]{64}$/;
const request = /^req_[a-f0-9]{32}$/;
function receipt(result) {
  // Hook stdout becomes developer context. Copy no server text, paths, tool
  // suggestions, grants, credentials or room metadata into the conversation.
  const { state, requestId, fingerprint, projectFingerprint, expiresAt } = result;
  if (state === 'pending' || state === 'verification_required') {
    check(request.test(requestId) && hex.test(fingerprint) && hex.test(projectFingerprint) &&
      Number.isSafeInteger(expiresAt), 'invalid_receipt');
    return { state, requestId, fingerprint, projectFingerprint, expiresAt };
  }
  if (state === 'connected') return { state: 'already_connected' };
  if (state === 'proof_required') return { state: 'unbound' };
  return { state: errors.has(state) ? state : 'unavailable' };
}

// Use an asynchronous SessionStart hook, not a daemon. Codex cancels it at
// session end. Only a confirmed directory miss gets bounded rechecks.
export async function sessionStart(event, id, {
  home = homedir(), env = process.env, cwd = process.cwd(), base = service,
  wait = delay, fetcher = fetch,
} = {}) {
  if (event?.hook_event_name !== 'SessionStart' || !['startup', 'resume'].includes(event.source) ||
      event.agent_id || event.agent_type || event.parent_thread_id || event.parent_session_id || event.subagent ||
      typeof event.cwd !== 'string' || typeof event.session_id !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(event.session_id) ||
      (env.CODEX_THREAD_ID && env.CODEX_THREAD_ID !== event.session_id) ||
      env.CONCORD_AUTO_DISCOVERY === '0' || env.CONCORD_LISTEN === '0' ||
      env.CONCORD_INVITE || env.CONCORD_JOIN_KEY || env.CONCORD_ROOM_NAME || env.CONCORD_REPO_URL ||
      env.GIT_DIR || env.GIT_WORK_TREE || env.GIT_COMMON_DIR || !hex.test(id)) return nothing;

  const paths = localPaths(home, env);
  if (!existsSync(paths.policy)) return nothing;
  const policy = json(paths.policy);
  if (policy.clientHash !== clientHash || scopeId(policy) !== id || !isAbsolute(event.cwd)) return nothing;
  const directory = realpathSync.native(cwd);
  if (realpathSync.native(event.cwd) !== directory) return nothing;
  const repo = projectAt(directory, policy);
  if (!repo) return nothing;
  const { checkout, project } = repo;
  const session = join(home, '.concord', 'agent-access-v1', digest('local', { checkout, project, base }),
    digest('conversation', { thread: event.session_id, tool: 'codex' }));
  const journal = join(session, 'startup.json');
  const active = () => {
    if (!existsSync(paths.policy) || scopeId(json(paths.policy)) !== id) return false;
    if (realpathSync.native(cwd) !== directory) return false;
    const current = projectAt(directory, policy);
    return current?.checkout === checkout && current.project === project && !existing(home, repo, session);
  };
  if (existing(home, repo, session)) {
    // A room saved by another conversation is a reason to ask privately.
    // No remote lookup, room data or account credentials enter hook stdout.
    const full = join(home, '.concord', 'hosted', checkout);
    if (!existsSync(join(full, 'room.json')) || existsSync(join(full, 'room.json.lock')) ||
        existsSync(join(full, 'project-setup.json')) || names(session).some(n => cloudFile.test(n)) ||
        dedicatedEntry(home, repo, session) || env.CONCORD_NETWORK_AUTO === '0') return nothing;
    pinned(source, policy.scriptHash);
    pinned(paths.client, clientHash);
    const { localGuidance } = await import(pathToFileURL(paths.client).href);
    const guide = localGuidance('codex', { CODEX_THREAD_ID:event.session_id }, home, base, directory);
    return guide.state === 'other_session' ? { state: 'identity_required' } : nothing;
  }
  if (names(session).some(n => cloudFile.test(n)) && !existsSync(journal)) return { state: 'existing_application' };
  pinned(source, policy.scriptHash);
  pinned(paths.client, clientHash);
  const { runAccess } = await import(pathToFileURL(paths.client).href);

  // Only lookup, apply to a unique match, and check that same request.
  // In particular the hook cannot redeem even a previously approved request.
  let outcome;
  const stop = state => { outcome = { state }; throw new Error(state); };
  const send = async (op, body, credential) => {
    if (credential || !active()) stop('skipped');
    if (op === 'lookup') {
      if (body.project !== project || body.expected || existsSync(journal) ||
          names(session).some(n => cloudFile.test(n))) stop('existing_application');
    } else if (op === 'cloudapply') {
      const a = body.submission.application;
      if (a.projectSelector !== 'unique' || a.tool !== 'codex' || !request.test(a.requestId)) stop('skipped');
      // Claim this exact request before sending. Losing an acknowledgment
      // must never authorize a second identity after rejection or expiry.
      try { writeFileSync(journal, JSON.stringify({ requestId: a.requestId }), { mode: 0o600, flag: 'wx' }); }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
      if (json(journal).requestId !== a.requestId) stop('existing_application');
    } else if (op !== 'status' || !existsSync(journal) || body.requestId !== json(journal).requestId) {
      stop('existing_application');
    }
    const reply = await fetcher(base + '/api/agent-access/' + op, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(12000), redirect: 'error',
    });
    if (reply.status === 429) stop('retry_later');
    const data = await reply.json();
    if (!reply.ok) stop(errors.has(data?.error) ? data.error : 'unavailable');
    if (op === 'lookup' && data?.state === 'unbound') stop('unbound');
    return data;
  };

  for (const ms of [0, 10000, 30000, 90000]) {
    if (ms) await wait(ms);
    if (!active()) return nothing;
    outcome = undefined;
    const result = await runAccess(['discover', 'codex', '--cloud', '--wait', '0'], {
      cwd, home, base, env: { CODEX_THREAD_ID: event.session_id }, send,
      transfer: () => stop('skipped'), loadProject: () => stop('skipped'),
    });
    const status = outcome || receipt(result);
    if (status.state !== 'unbound') return status;
  }
  return { state: 'unbound' };
}

function context(result) {
  if (result.state === 'skipped') return;
  if (result.state === 'identity_required') {
    return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext:
      'Concord found a saved room for this project. Use actions.previewJoin from the installed concord guide. ' +
      'If that action is unavailable, use the verified ' + clientFile + ' from this hook installation to run connect codex --existing. ' +
      'Ask privately whether to join as the displayed person, use a Human Key for this join only, link later or cancel. ' +
      'Do not register without an explicit answer. No access was granted.' } };
  }
  const summary = 'Concord project discovery at ' + new Date().toISOString() + ' (private): ' + JSON.stringify(result);
  const verify = result.requestId ? ' Verify both public fingerprints independently before joining.' : '';
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: summary +
    ' Use the latest observation. No new access granted by this hook. Do not create a substitute room.' + verify } };
}

async function main() {
  const [action, ...argv] = process.argv.slice(2);
  if (action === '--help' || action === '-h') {
    console.log('install --root <absolute-directory> --owner <GitHub-owner> [--client <matching-verified-client>]\nuninstall');
    return;
  }
  if (action === 'start') {
    try {
      let text = '';
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) {
        text += chunk;
        if (text.length > 65536) return;
      }
      const result = context(await sessionStart(JSON.parse(text), argv[0]));
      if (result) console.log(JSON.stringify(result));
    } catch { /* Hook failures never block work or disclose local exceptions. */ }
    return;
  }
  const { values } = parseArgs({ args: argv, options: {
    root: { type: 'string' }, owner: { type: 'string' }, client: { type: 'string' },
  } });
  console.log(JSON.stringify(configure(action, values)));
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(source)) {
  main().catch(error => {
    console.error('Codex discovery configuration failed:', /^[a-z_]+$/.test(error.message)
      ? error.message : error.code || 'check the profile, paths and hooks.json');
    process.exitCode = 1;
  });
}
