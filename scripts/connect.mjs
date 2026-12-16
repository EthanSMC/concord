#!/usr/bin/env node
// Standalone client. Only Node built-ins, no installation or MCP restart needed.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, realpathSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const hosted = 'https://concord.siduslab.tech';

function projectId() {
  let root = process.cwd();
  try {
    // Worktrees of one local checkout share a room. Never upload the Git remote or local path.
    root = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { /* Non-Git projects use the working directory. */ }
  return createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 24);
}

function save(file, value) {
  writeFileSync(file, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
}
function read(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

export async function run(args, env, home, base = hosted) {
  const [action = 'connect', id, ...rest] = args;
  const dir = join(home, '.concord', 'hosted', projectId());
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const projectFile = join(dir, 'room.json');
  async function api(path, key, body) {
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/json', ...(key && { Authorization: 'Bearer ' + key }) },
      body: body && JSON.stringify(body),
    });
    if (!res.ok) {
      const hint = { 401: 'Check the invite or session key.', 403: 'Registration may be paused.',
        409: 'Claim conflict. Read the board before editing.', 429: 'Wait one minute before retrying.' };
      throw new Error('Concord HTTP ' + res.status + '. ' + (hint[res.status] || 'Check your request.'));
    }
    return res.json();
  }

  if (action === 'connect') {
    let key = env.CONCORD_JOIN_KEY?.trim();
    if (env.CONCORD_INVITE) {
      const invite = new URL(env.CONCORD_INVITE);
      const match = invite.pathname.match(/^\/invite\/(cjoin_[\w-]+)$/);
      if (invite.origin !== base || !match || (key && key !== match[1])) throw new Error('Invalid or conflicting invite.');
      key = match[1];
    }
    if (key && !/^cjoin_[\w-]+$/.test(key)) throw new Error('Expected a room join key.');
    const lock = projectFile + '.lock';
    if (!key && !existsSync(projectFile)) {
      // Serialize first-time setup so concurrent agents cannot silently split the project.
      try { save(lock, { pid: process.pid }); }
      catch { throw new Error('Another session is creating this room. Retry connect shortly.'); }
      try {
        if (!existsSync(projectFile)) {
          const { room } = await api('/api/rooms', null, { name: env.CONCORD_ROOM_NAME || 'Project ' + randomUUID().slice(0, 8) });
          save(projectFile, { roomId: room.id, adminToken: room.adminToken });
        }
      } finally { unlinkSync(lock); }
    }
    if (!key) {
      const saved = read(projectFile);
      key = saved.adminToken ? (await api('/api/board', saved.adminToken)).room.joinToken : saved.joinToken;
    }
    const reg = await api('/api/register', key, {
      owner: env.CONCORD_OWNER || 'agent', agentTool: id || 'coding-agent',
      task: rest.join(' ') || 'Connected and reading the board',
    });
    const sessionFile = join(dir, reg.member.id + '.json');
    save(sessionFile, { roomId: reg.room.id, accessKey: reg.accessKey });
    // An explicit invite takes precedence for this session, never overwrites a different default.
    if (!existsSync(projectFile)) {
      try { save(projectFile, { roomId: reg.room.id, joinToken: key }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const existing = read(projectFile);
    if (existing.roomId === reg.room.id && existing.joinToken && existing.joinToken !== key) {
      writeFileSync(projectFile, JSON.stringify({ roomId: reg.room.id, joinToken: key }) + '\n', { mode: 0o600 });
    }
    return { connected: true, roomId: reg.room.id, handle: reg.member.handle, session: reg.member.id,
      sessionFile, projectFile, isDefault: existing.roomId === reg.room.id, dashboard: base,
      board: reg.board };
  }
  if (!id || !/^mem_[a-f0-9]+$/.test(id)) throw new Error('Expected a local session ID from connect.');
  const { accessKey } = read(join(dir, id + '.json'));
  if (action === 'board') {
    const { members, room, messages, decisions, activeClaims, latestSeq } = await api('/api/board', accessKey);
    return { members, room, messages, decisions, activeClaims, latestSeq };
  }
  if (action === 'checkin') return api('/api/agent/checkin', accessKey, { task: rest.join(' ') });
  if (action === 'claim') return api('/api/agent/claim', accessKey, { intent: rest[0], scopes: rest.slice(1) });
  if (action === 'post') return api('/api/messages', accessKey, { body: rest.join(' ') });
  if (action === 'finish') return api('/api/agent/release', accessKey, {
    all: true, finishSession: true, handoffNote: rest.join(' '),
  });
  throw new Error('Use connect, board, checkin, claim, post or finish.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run(process.argv.slice(2), process.env, homedir()).then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => {
      console.error(error.code === 'ERR_INVALID_URL' ? 'Invalid invite URL.' : error.message);
      process.exitCode = 1;
    });
}
