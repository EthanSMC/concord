// Source-only adapter. An isolated profile is provisioned by the test owner,
// never by the room or by content delivered to the model.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function requireState(condition, code) {
  if (!condition) throw new Error(code);
}

const privateStat = s => process.platform === 'win32' || (s.uid === process.getuid() && !(s.mode & 0o077));
export function directory(dir) {
  const stat = lstatSync(dir);
  requireState(stat.isDirectory() && privateStat(stat), 'unsafe_directory');
  return dir;
}

function fileStat(stat) {
  requireState(stat.isFile() && privateStat(stat) && stat.nlink === 1 && stat.size < 65536, 'unsafe_record');
}
export function read(file, optional = false) {
  let st;
  try { st = lstatSync(file); } catch (e) {
    if (optional && e.code === 'ENOENT') return;
    throw new Error('record_unavailable');
  }
  fileStat(st);
  const fd = openSync(file, 'r');
  try {
    const current = fstatSync(fd);
    fileStat(current);
    requireState(st.dev === current.dev && st.ino === current.ino, 'record_changed');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}

function create(file, value) {
  const fd = openSync(file, 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value) + '\n');
    fsyncSync(fd);
  } finally { closeSync(fd); }
}
export function save(file, value) {
  const temp = file + '.' + randomUUID();
  create(temp, value);
  try { renameSync(temp, file); }
  catch (e) { unlinkSync(temp); throw e; }
}

const validSession = /^session-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export const validMember = /^mem_[a-f0-9]{12}$/;
export const validRoom = /^room_[a-f0-9]{12}$/;
export function endpoint(base) {
  const url = new URL(base);
  requireState(url.origin === base && url.protocol === 'http:' && url.hostname === '127.0.0.1' &&
    Number(url.port) > 0, 'isolated_loopback_only');
}

export function current(host) {
  const live = host.current();
  requireState(live?.isolated === true && validSession.test(live.sessionId) && typeof live.cwd === 'string' &&
    isAbsolute(live.cwd), 'host_not_ready');
  return { threadId: live.sessionId, cwd: realpathSync(live.cwd) };
}

export function sameScope(a, b) {
  return !!a && a.base === b.base && a.adapter === 'dsh' && a.roomId === b.roomId && a.threadId === b.threadId;
}

// Locate the already-bound member under a protected profile. Never guess from
// the latest session, the room name, an event field or a repository file.
export function resolveBinding(home, base, live) {
  endpoint(base);
  const root = directory(realpathSync(home));
  const profile = directory(join(root, '.concord'));
  const owner = read(join(profile, 'dsh-isolated.json'));
  const rel = relative(root, live.cwd);
  requireState(rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel) &&
    live.cwd === owner.cwd && owner.base === base && owner.threadId === live.threadId &&
    validMember.test(owner.memberId) && validRoom.test(owner.roomId) && owner.adapter === 'dsh' &&
    /^[a-f0-9]{24}$/.test(owner.checkout) && Number.isSafeInteger(owner.expiresAt) &&
    owner.expiresAt > Date.now() && owner.expiresAt <= Date.now() + 1800000, 'unverified_profile');
  const dir = directory(join(directory(join(profile, 'hosted')), owner.checkout));
  const matches = [];
  for (const name of readdirSync(dir)) {
    if (!/^mem_[a-f0-9]{12}\.json$/.test(name)) continue;
    const id = name.slice(0, -5);
    const member = read(join(dir, name));
    const config = read(join(dir, id + '.listener.json'), true);
    const all = [config, member.pendingBinding, member.taskBinding, member.admissionBinding].filter(Boolean);
    if (!all.some(b => b.adapter === 'dsh' && b.threadId === live.threadId && b.base === base)) continue;
    matches.push({id, member, config, all});
  }
  requireState(matches.length === 1, 'ambiguous_or_missing');
  const {id, member, config, all} = matches[0];
  requireState(id === owner.memberId && owner.roomId === member.roomId && all.every(b => sameScope(b, owner)) &&
    /^cc_[\w-]{18,}$/.test(member.accessKey) && digest(member.accessKey) === owner.credential &&
    (!config?.cwd || realpathSync(config.cwd) === live.cwd), 'wrong_binding');
  const prefix = join(dir, id);
  const progress = read(prefix + '.cursor.json', true);
  const optOut = member.listener?.reason === 'opted-out' || member.listener?.state === 'paused' ||
    (config && config.enabled !== true) || ['paused', 'ended', 'offline', 'disabled', 'revoked'].includes(progress?.state);
  const scope = digest([base, owner.checkout, id, owner.roomId, live.threadId]);
  const consent = read(prefix + '.bridge-consent.json', true);
  const decision = consent?.scope === scope && consent?.enabled === true && !optOut &&
    typeof consent.autoUpdate === 'boolean' && typeof consent.revision === 'string' && consent.revision.length > 0;
  return {dir, prefix, scope, owner, member, allowed: !!decision, paused: !!optOut || consent?.enabled === false,
    revision: consent?.revision, autoUpdate: !!decision && consent.autoUpdate && config?.autoUpdate !== false &&
      member.autoUpdate !== false && process.env.CONCORD_AUTO_UPDATE !== '0',
    cursor: progress?.cursor ?? config?.cursor ?? member.joinedSeq};
}

// Use the same exclusive-create path as listenWorker. A malformed or stale
// lock is never removed on startup. Only its owner may release this instance.
export function acquire(binding) {
  const file = binding.prefix + '.pid';
  const nonce = randomUUID();
  try { create(file, {pid: process.pid, nonce, client:'concord-bridge', version:'isolated'}); }
  catch (e) { throw new Error(e.code === 'EEXIST' ? 'listener_busy' : 'lock_unavailable'); }
  const owns = () => {
    try {
      const value = read(file);
      return value.pid === process.pid && value.nonce === nonce;
    } catch { return false; }
  };
  return {owns, release() { if (owns()) unlinkSync(file); }};
}

export function privateDir(dir) {
  try { mkdirSync(dir, {mode:0o700}); }
  catch (e) { if (e.code !== 'EEXIST') throw e; }
  return directory(dir);
}
