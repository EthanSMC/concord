#!/usr/bin/env node
// Per-user recovery for previously bound, opted-in Concord listeners.
// Fixed service and pinned trust root. No project code or room-supplied URLs.
import { createHash, randomUUID, verify } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const service = 'https://concord.siduslab.tech';
const publicKey = 'MCowBQYDK2VwAyEApeCorUbgTSqINWdKZgMaxBWT/Pp14fHRWc+u05/NePM=';
const floor = '1.3.0';
const sha = b => createHash('sha256').update(b).digest('hex');
const version = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/;
const nameRE = /^(mem_[a-f0-9]{12})\.listener\.json$/;
const maxSize = 2 * 1024 * 1024;
const windows = process.platform === 'win32';
class Skip extends Error {}
function check(test, reason = 'invalid_record') {
  if (!test) throw new Skip(reason);
}
function compare(a, b) {
  check(typeof a === 'string' && typeof b === 'string' && version.test(a) && version.test(b), 'invalid_version');
  const x = a.split('.').map(Number),
    y = b.split('.').map(Number);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}
function protectedPath(st, privateFile = false) {
  return windows || (st.uid === process.getuid() && !(st.mode & (privateFile ? 0o077 : 0o022)));
}
function directory(path) {
  const st = lstatSync(path);
  check(st.isDirectory() && protectedPath(st), 'unsafe_directory');
  return path;
}
function bytes(path, limit = 65536, strict = true) {
  const stat = lstatSync(path);
  check(stat.isFile() && stat.nlink === 1 && stat.size <= limit && protectedPath(stat, strict), 'unsafe_file');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const st = fstatSync(fd);
    check(st.ino === stat.ino && st.dev === stat.dev && st.size <= limit && protectedPath(st, strict), 'file_changed');
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
function load(path, optional = false) {
  try {
    return JSON.parse(bytes(path).toString('utf8'));
  } catch (error) {
    if (optional && error.code === 'ENOENT') return;
    throw error;
  }
}
function atomic(path, data, replace = false) {
  const tmp = path + '.guard-' + randomUUID();
  writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 });
  try {
    if (replace) renameSync(tmp, path);
    else linkSync(tmp, path);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}
function json(path, value) {
  atomic(path, JSON.stringify(value) + '\n', true);
}
function pidState(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647) return 'unknown_process';
  try {
    process.kill(pid, 0);
    return 'running';
  } catch (error) {
    return error.code === 'ESRCH' ? 'dead' : 'unknown_process';
  }
}
function lease(path) {
  const prior = load(path, true);
  if (prior !== undefined) {
    check(prior && pidState(prior.pid) === 'dead', 'busy');
    check(JSON.stringify(load(path)) === JSON.stringify(prior), 'busy');
    unlinkSync(path);
  }
  const token = randomUUID();
  try {
    atomic(path, JSON.stringify({ pid: process.pid, token }));
  } catch (e) {
    if (e.code === 'EEXIST') throw new Skip('busy');
    throw e;
  }
  return () => {
    if (load(path, true)?.token === token) unlinkSync(path);
  };
}
function signed(m, trust) {
  check(m && typeof m === 'object', 'bad_signature');
  const { version: v, commit, clientSha256, panelSha256, signature } = m;
  check(
    [v, commit, clientSha256, panelSha256, signature].every(x => typeof x === 'string') &&
      version.test(v) &&
      /^[a-f0-9]{40}$/.test(commit) &&
      [clientSha256, panelSha256].every(s => /^[a-f0-9]{64}$/.test(s)) &&
      /^[a-zA-Z0-9+/]{86}==$/.test(signature),
    'bad_signature'
  );
  const data = Buffer.from(JSON.stringify(['concord-client-v1', v, commit, clientSha256, panelSha256]));
  check(
    verify(
      null,
      data,
      { key: Buffer.from(trust, 'base64'), type: 'spki', format: 'der' },
      Buffer.from(signature, 'base64')
    ),
    'bad_signature'
  );
  return { version: v, commit, clientSha256, panelSha256, signature };
}
function pair(root, m) {
  const filename = join(root, 'connect-' + m.commit.slice(0, 12));
  return [
    [filename + '.mjs', m.clientSha256],
    [filename + '.html', m.panelSha256],
  ];
}
function verifyDisk(root, m) {
  for (const [file, digest] of pair(root, m))
    check(sha(bytes(file, maxSize, false)) === digest, 'changed_installation');
}
function installPair(root, m, client, panel) {
  for (const [i, [file, digest]] of pair(root, m).entries()) {
    try {
      atomic(file, i === 0 ? client : panel);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    check(sha(bytes(file, maxSize, false)) === digest, 'changed_installation');
  }
}
const validThread = (adapter, t) => {
  if (typeof t !== 'string') return false;
  if (adapter === 'opencode') return /^ses_[a-zA-Z0-9_-]{6,128}$/.test(t);
  if (adapter === 'dsh') return t.startsWith('session-') && validThread('codex', t.slice(8));
  return ['codex', 'agy', 'claude'].includes(adapter) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(t);
};
function paths(home) {
  const root = join(home, '.concord');
  return { root, hosted: join(root, 'hosted'), human: join(root, 'human-' + sha(service).slice(0, 24) + '.json') };
}
function candidates(home) {
  const { root, hosted } = paths(home);
  if (!existsSync(hosted)) return [];
  directory(root);
  const candidates = [],
    seen = new Set(),
    duplicates = new Set();
  for (const folder of readdirSync(directory(hosted)).sort()) {
    if (!/^[a-f0-9]{24}$/.test(folder)) continue;
    const dir = join(hosted, folder);
    let names;
    try {
      names = readdirSync(directory(dir));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      const id = nameRE.exec(name)?.[1];
      if (!id) continue;
      if (seen.has(id)) duplicates.add(id);
      seen.add(id);
      candidates.push({ root, dir, id, prefix: join(dir, id), ref: sha(id).slice(0, 12) });
    }
  }
  return candidates.map(x => ({ ...x, ambiguous: duplicates.has(x.id) }));
}
function inspect(c, base, trust) {
  check(!c.ambiguous, 'duplicate_binding');
  directory(c.root);
  directory(dirname(c.dir));
  directory(c.dir);
  const p = c.prefix,
    cfg = load(p + '.listener.json'),
    member = load(p + '.json');
  check(cfg?.base === base, 'different_service');
  check(cfg.enabled === true, 'paused');
  check(
    cfg.autoUpdate !== false && member?.autoUpdate !== false && process.env.CONCORD_AUTO_UPDATE !== '0',
    'updates_off'
  );
  check(
    member?.roomId === cfg.roomId && /^room_[a-f0-9]{12}$/.test(cfg.roomId) && /^cc_[\w-]{18,}$/.test(member.accessKey),
    'wrong_identity'
  );
  const adapter = cfg.adapter || 'codex';
  check(validThread(adapter, cfg.threadId), 'unbound');
  for (const b of [member.admissionBinding, member.taskBinding, member.pendingBinding].filter(Boolean)) {
    check(
      b.threadId === cfg.threadId && b.roomId === cfg.roomId && b.base === base && (b.adapter || 'codex') === adapter,
      'wrong_binding'
    );
  }
  const lock = load(p + '.pid', true);
  if (lock !== undefined) {
    const state = pidState(lock?.pid);
    check(state === 'dead', state);
  }
  const progress = load(p + '.cursor.json', true);
  check(!['ended', 'offline', 'revoked', 'paused', 'disabled'].includes(progress?.state), 'ended');
  check(
    Number.isSafeInteger(cfg.cursor) &&
      cfg.cursor >= 0 &&
      (!progress ||
        (Number.isSafeInteger(progress.cursor) &&
          progress.cursor >= cfg.cursor &&
          (progress.textCursor === undefined ||
            (Number.isSafeInteger(progress.textCursor) && progress.textCursor >= cfg.cursor)))),
    'invalid_cursor'
  );
  const old = load(p + '.release.json', true);
  if (old !== undefined) verifyDisk(c.root, signed(old, trust));
  if (lock?.version) check(compare(lock.version, '0.0.0') >= 0, 'invalid_version');
  const identity = sha(JSON.stringify([cfg, member, lock, progress, old]));
  const autoLink =
    process.env.CONCORD_NETWORK_AUTO !== '0' &&
    [cfg, member, member.taskBinding, member.pendingBinding, member.admissionBinding].every(
      b => b?.networkAuto !== false
    );
  return { cfg, member, lock, progress, old, identity, autoLink, adapter };
}

async function request(base, route, token, signal, limit = maxSize) {
  const res = await fetch(base + route, {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(route === '/api/client-update' ? 120000 : 45000)]),
    headers: { Authorization: 'Bearer ' + token },
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Skip([401, 403, 404, 410].includes(res.status) ? 'access_unavailable' : 'service_unavailable');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    check(size <= limit, 'oversized_response');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function verifyMember(c, state, base, signal) {
  const board = await request(base, '/api/board', state.member.accessKey, signal, 8 * maxSize);
  const { cfg } = state;
  const m = board.members?.find(item => item.id === c.id);
  check(
    board.role === 'member' &&
      board.room?.id === cfg.roomId &&
      board.currentMember?.id === c.id &&
      m &&
      (!cfg.handle || m.handle === cfg.handle) &&
      m.agentTool === state.adapter &&
      !m.revokedAt,
    'wrong_member'
  );
  check(m.status !== 'offline', 'ended');
  check(!m.listeningForMentions, 'already_listening');
  check(board.latestSeq >= (state.progress?.cursor ?? cfg.cursor), 'cursor_ahead');
  return { version: board.version, room: board.room.name, handle: m.handle };
}
async function download(state, current, base, trust, signal, cache) {
  const bundle =
    cache.get(current.version) ?? (await request(base, '/api/client-update', state.member.accessKey, signal));
  const m = signed(bundle.manifest, trust);
  check(m.version === current.version && compare(m.version, floor) >= 0, 'version_mismatch');
  for (const v of [state.old?.version, state.lock?.version].filter(Boolean))
    check(compare(m.version, v) >= 0, 'downgrade');
  if (state.old?.version === m.version) check(state.old.commit === m.commit, 'version_conflict');
  check(
    typeof bundle.client === 'string' &&
      typeof bundle.panel === 'string' &&
      sha(bundle.client) === m.clientSha256 &&
      sha(bundle.panel) === m.panelSha256,
    'bad_download'
  );
  check(
    bundle.client.includes("export const clientVersion = '" + m.version + "';") &&
      bundle.client.includes("const updatePublicKey = '" + trust + "';") &&
      bundle.panel.includes('data-hosted="false"'),
    'version_mismatch'
  );
  cache.set(m.version, { manifest: m, client: bundle.client, panel: bundle.panel });
  return { m, client: bundle.client, panel: bundle.panel };
}

// The watchdog runs outside any checkout. Never inherit project-controlled
// PATH, NODE_OPTIONS, tool configuration or unrelated provider credentials.
function runtime(home, state) {
  const search = windows
    ? [
        join(home, '.local', 'bin'),
        join(home, 'AppData', 'Local', 'Programs', 'codex'),
        join(process.env.SystemRoot || 'C:\\Windows', 'System32'),
      ]
    : [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  const env = { HOME: home, PATH: [...search, dirname(process.execPath)].join(delimiter) };
  for (const k of ['USER', 'LOGNAME', 'LANG', 'USERPROFILE', 'SystemRoot', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  if (!state.autoLink) env.CONCORD_NETWORK_AUTO = '0';
  const { cfg, adapter } = state;
  const required = {
    codex: [['queue'], ['--thread', '--message', '--resume']],
    opencode: [['run'], ['--session', '--format', '--pure']],
    dsh: [['headless'], ['--session-id', '--json', '--permission-mode', '--approval-policy']],
    agy: [
      [],
      [
        '--conversation',
        '--input-format',
        '--output-format',
        '--disable-slash-commands',
        '--mode',
        '--sandbox',
        '--settings',
      ],
    ],
    claude: [[], ['--resume', '--tools', '--strict-mcp-config', '--output-format', '--disable-slash-commands']],
  };
  const [prefix, flags] = required[adapter];
  const program = search.map(dir => join(dir, adapter + (windows ? '.exe' : ''))).find(file => existsSync(file));
  check(program, 'missing_adapter');
  if (adapter === 'codex') {
    check(!cfg.cli || (isAbsolute(cfg.cli) && realpathSync(cfg.cli) === realpathSync(program)), 'different_adapter');
    env.CODEX_APP_RUNTIME_CLI_PATH = program;
    env.CODEX_HOME = join(home, '.codex');
    check(!cfg.codexHome || resolve(cfg.codexHome) === env.CODEX_HOME, 'different_profile');
    if (existsSync(env.CODEX_HOME)) directory(env.CODEX_HOME);
  } else {
    check(isAbsolute(cfg.cwd || '') && existsSync(cfg.cwd), 'missing_checkout');
    if (adapter === 'opencode') env.OPENCODE_PERMISSION = '{"*":"deny"}';
  }
  const result = spawnSync(program, [...prefix, '--help'], {
    env,
    cwd: home,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  check(result.status === 0 && flags.every(f => (result.stdout + result.stderr).includes(f)), 'unsupported_adapter');
  return env;
}

// Start only the signed worker. The interactive "listen" command can resume
// an explicitly paused session and is deliberately never used here.
async function launch(c, m, env) {
  const script = pair(c.root, m)[0][0];
  const child = spawn(process.execPath, [script, '_listen', c.id, c.dir], {
    cwd: c.dir,
    env,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const ready = await new Promise(resolve => {
    const done = value => {
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => done(false), 12000);
    child.once('message', message => done(message === 'ready'));
    child.once('error', () => done(false));
    child.once('exit', () => done(false));
  });
  try {
    const lock = load(c.prefix + '.pid', true);
    check(
      ready &&
        lock?.pid === child.pid &&
        lock?.version === m.version &&
        lock.client === realpathSync(script) &&
        pidState(child.pid) === 'running',
      'worker_not_ready'
    );
  } catch (err) {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    throw err;
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}

async function association(home, c, state, signal) {
  if (!state.autoLink) return 'disabled';
  try {
    const account = load(paths(home).human, true);
    if (!account) return 'needs_proof';
    check(/^chuman_[\w-]{43}$/.test(account.key), 'invalid_account');
    for (const pause of [500, 2000, 4500]) {
      await delay(pause, undefined, { signal });
      const config = load(c.prefix + '.listener.json'),
        member = load(c.prefix + '.json');
      if (
        !config.enabled ||
        config.networkAuto === false ||
        member.networkAuto === false ||
        config.threadId !== state.cfg.threadId ||
        member.accessKey !== state.member.accessKey ||
        load(paths(home).human)?.key !== account.key
      )
        return 'unchecked';
      const view = await request(service, '/api/human/network', account.key, signal);
      if (view.agents.some(a => a.sessions.some(s => s.roomId === state.cfg.roomId && s.memberId === c.id)))
        return 'linked';
    }
    return 'needs_proof';
  } catch {
    return 'unchecked';
  }
}

async function resume(home, c, checkOnly, signal, cache) {
  const before = inspect(c, service, publicKey);
  const current = await verifyMember(c, before, service, signal);
  const { m, client, panel } = await download(before, current, service, publicKey, signal, cache);
  const info = { from: before.old?.version ?? before.lock?.version ?? null, version: m.version };
  const env = runtime(home, before);
  const unchanged = () => {
    signal.throwIfAborted();
    check(inspect(c, service, publicKey).identity === before.identity, 'record_changed');
  };
  unchanged();
  if (checkOnly) return { ...info, state: 'recoverable', association: before.autoLink ? 'unchecked' : 'disabled' };
  const path = c.prefix + '.release.json';
  const release = lease(path + '.pid');
  try {
    unchanged();
    const refreshed = await verifyMember(c, before, service, signal);
    check(refreshed.version === m.version, 'version_changed');
    unchanged();
    installPair(c.root, m, client, panel);
    unchanged();
    const switchPin = before.old?.commit !== m.commit;
    if (switchPin) json(path, m);
    try {
      await launch(c, m, env);
    } catch (error) {
      // Never undo a concurrent upgrade or a user's edits.
      if (switchPin && JSON.stringify(load(path, true)) === JSON.stringify(m)) {
        if (before.old) json(path, before.old);
        else unlinkSync(path);
      }
      throw error;
    }
  } finally {
    release();
  }
  return { ...info, state: 'recovered', association: await association(home, c, before, signal) };
}

function reason(error) {
  if (error instanceof Skip) return error.message;
  if (error instanceof SyntaxError) return 'invalid_record';
  if (['EACCES', 'EPERM', 'ELOOP', 'ENOENT', 'ENOTDIR'].includes(error?.code)) return 'unsafe_or_missing_file';
  if (error?.name === 'AbortError') return 'stopped';
  if (error?.name === 'TimeoutError' || error instanceof TypeError) return 'service_unavailable';
  return 'recovery_failed';
}
const quiet = new Set([
  'running',
  'paused',
  'different_service',
  'updates_off',
  'ended',
  'unbound',
  'duplicate_binding',
]);

// Run at most one check per saved binding per scan and avoid local writes
// on healthy sessions. Only an incomplete launch triggers a bounded retry.
async function scan(home, signal, checkOnly = false, retries = new Map()) {
  const rows = [],
    cache = new Map();
  for (const c of candidates(home)) {
    if (signal.aborted) break;
    const prior = retries.get(c.ref);
    let result;
    try {
      inspect(c, service, publicKey);
      if (prior?.retryAt > Date.now()) {
        rows.push(prior);
        continue;
      }
      result = await resume(home, c, checkOnly, signal, cache);
      retries.delete(c.ref);
    } catch (e) {
      const state = reason(e);
      result = { state };
      if (!checkOnly && !quiet.has(state)) {
        const attempts = Math.min(6, (prior?.attempts || 0) + 1);
        result.attempts = attempts;
        result.retryAt = Date.now() + Math.min(900, 30 * 2 ** (attempts - 1)) * 1000;
        retries.set(c.ref, { ref: c.ref, ...result });
      } else retries.delete(c.ref);
    }
    rows.push({ ref: c.ref, ...result });
  }
  return rows;
}

async function main(action) {
  const home = homedir(),
    root = paths(home).root;
  const stop = new AbortController();
  process.once('SIGTERM', () => stop.abort());
  process.once('SIGINT', () => stop.abort());
  if (['enable', 'disable', 'status'].includes(action)) return loginService(home, action);
  check(['recover', 'check', 'run'].includes(action), 'use_check_recover_run_enable_disable_status');
  if (!existsSync(root)) return { listeners: [] };
  directory(root);
  if (action !== 'run') return { listeners: await scan(home, stop.signal, action === 'check') };
  const release = lease(join(root, 'listener-guard.pid'));
  const retries = new Map(),
    file = join(root, 'listener-guard.status.json');
  const results = new Map();
  let last = '';
  try {
    while (!stop.signal.aborted) {
      const listeners = await scan(home, stop.signal, false, retries);
      for (const entry of listeners) {
        if (entry.state === 'recovered') results.set(entry.ref, { at: Date.now(), ...entry });
        else if (entry.state === 'running' && results.has(entry.ref)) entry.lastRecovery = results.get(entry.ref);
        else results.delete(entry.ref);
      }
      const state = JSON.stringify(listeners);
      if (state !== last && !stop.signal.aborted) {
        json(file, { changedAt: Date.now(), listeners });
        last = state;
      }
      await delay(30000, undefined, { signal: stop.signal }).catch(() => {});
    }
  } finally {
    release();
  }
}

// The optional login item belongs to the current GUI user, has no shell,
// credentials or remote parameters and never stops the workers on disable.
function loginService(home, action) {
  check(process.platform === 'darwin', 'use_run_in_user_service');
  const label = 'tech.siduslab.concord.listener-guard';
  const domain = 'gui/' + process.getuid();
  const library = directory(join(home, 'Library'));
  const folder = join(library, 'LaunchAgents');
  const root = directory(paths(home).root);
  const file = join(folder, label + '.plist');
  const installed = join(root, 'listener-guard.mjs');
  const exec = (...args) => spawnSync('/bin/launchctl', args, { stdio: 'ignore', timeout: 20000 }).status === 0;
  const loaded = () => exec('print', domain + '/' + label);
  const status = () => ({
    enabled: existsSync(file),
    loaded: loaded(),
    lastScan: load(join(root, 'listener-guard.status.json'), true),
  });
  if (action === 'status') return status();
  if (!existsSync(folder)) mkdirSync(folder, { mode: 0o700 });
  directory(folder);
  const node = '/opt/homebrew/bin/node';
  const executable =
    existsSync(node) && realpathSync(node) === realpathSync(process.execPath) ? node : process.execPath;
  const xml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const contents = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    '<key>Label</key><string>' + label + '</string>',
    '<key>ProgramArguments</key><array><string>' +
      xml(executable) +
      '</string><string>' +
      xml(installed) +
      '</string><string>run</string></array>',
    '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer>',
    '<key>ProcessType</key><string>Background</string></dict></plist>',
    '',
  ].join('\n');
  const existing = existsSync(file);
  if (existing) check(bytes(file).toString() === contents, 'different_login_item');
  if (action === 'disable') {
    if (!existing) return { enabled: false, loaded: loaded() };
    if (loaded()) check(exec('bootout', domain + '/' + label), 'cannot_disable');
    unlinkSync(file);
    return { enabled: false, loaded: false };
  }
  const source = bytes(fileURLToPath(import.meta.url), maxSize, false);
  if (!existsSync(installed)) atomic(installed, source);
  check(sha(bytes(installed, maxSize)) === sha(source), 'different_guard');
  if (!existing) atomic(file, contents);
  if (!loaded() && !exec('bootstrap', domain, file)) {
    if (!existing) unlinkSync(file);
    throw new Skip('login_item_unavailable');
  }
  return status();
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    check(process.argv.length === 3, 'use_check_recover_run_enable_disable_status');
    const result = await main(process.argv[2]);
    if (result) console.log(JSON.stringify(result));
  } catch (error) {
    console.log(JSON.stringify({ state: reason(error) }));
    process.exitCode = 1;
  }
}
