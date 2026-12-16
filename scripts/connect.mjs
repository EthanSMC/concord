#!/usr/bin/env node
// Standalone client. Only Node built-ins, no installation or MCP restart needed.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, realpathSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { basename, resolve, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const hosted = 'https://concord.siduslab.tech';
const client = fileURLToPath(import.meta.url);
const sessionId = /^mem_[a-f0-9]+$/;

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

// A shortcut is safe to link in chat. It contains only local paths and IDs.
// Resolve the project by its saved hash, even if opened from Finder or Explorer.
function makeShortcut(dir, id) {
  if (!sessionId.test(id)) throw new Error('Invalid session ID.');
  const win = process.platform === 'win32';
  const suffix = win ? '.cmd' : process.platform === 'darwin' ? '.command' : '.sh';
  const file = join(dir, 'Concord-' + id + suffix);
  const args = [process.execPath, client, 'dashboard', id, '--open', basename(dir)];
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  const command = win
    ? '@echo off\r\nsetlocal DisableDelayedExpansion\r\n' + args.map(s => '"' + s.replaceAll('%', '%%') + '"').join(' ') + '\r\n'
    : '#!/bin/sh\nexec ' + args.map(quote).join(' ') + '\n';
  if (!existsSync(file)) writeFileSync(file, command, { flag: 'wx', mode: 0o700 });
  return file;
}

// Both the downloaded client (sibling .html) and the working tree use the same UI.
function dashboardHtml(base) {
  const installed = client.replace(/\.mjs$/, '.html');
  const file = basename(client) === 'connect.mjs' && !existsSync(installed)
    ? new URL('../src/ui/index.html', import.meta.url) : installed;
  if (!existsSync(file)) throw new Error('Download the matching Concord dashboard HTML alongside the client.');
  const html = readFileSync(file, 'utf8');
  return html.replace('data-hosted="false"', 'data-hosted="true" data-local="' + new URL(base).origin + '"');
}

// Only dashboard operations for the selected room. Never forward arbitrary URLs,
// redirects, browser cookies, or client-supplied credentials to the hosted server.
const dashboardRoutes = new Set([
  'GET /api/board', 'GET /api/events', 'GET /api/agents-md',
  'POST /api/messages', 'POST /api/decisions',
  'PATCH /api/room', 'POST /api/room/rotate-join-key',
]);

export async function startDashboard(dir, id, base = hosted) {
  if (!sessionId.test(id)) throw new Error('Expected the session ID from connect.');
  const session = read(join(dir, id + '.json'));
  const project = read(join(dir, 'room.json'));
  const admin = project.roomId === session.roomId && project.adminToken;
  const credential = admin || session.accessKey;
  const html = dashboardHtml(base);
  const localKey = randomUUID();
  const entryFile = join(dir, 'open-' + randomUUID() + '.html');
  let origin, idle, pairing, streams = 0;
  function close() {
    clearTimeout(idle);
    server.close();
    server.closeAllConnections();
    if (existsSync(entryFile)) unlinkSync(entryFile);
  }
  function refresh() {
    clearTimeout(idle);
    if (!streams) idle = setTimeout(close, 30 * 60 * 1000);
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    function fail(status, error) {
      if (res.headersSent) return res.destroy();
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error }));
    }
    if ('http://' + req.headers.host !== origin || (req.headers.origin && req.headers.origin !== origin)) {
      return fail(403, 'Local access only.');
    }
    const route = req.method + ' ' + req.url;
    if (route === 'GET /') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    // A second browser has its own storage. An authenticated browser can
    // authorize it on this machine without transferring any hosted credentials.
    if (route === 'POST /local/redeem' && req.headers.origin === origin) {
      if (!pairing || pairing.expires <= Date.now() || pairing.tries <= 0) {
        return fail(401, 'Request a new pairing code.');
      }
      pairing.tries--;
      if (req.headers.authorization !== 'Pair ' + pairing.code) return fail(401, 'Invalid pairing code.');
      pairing = undefined;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ key: localKey }));
    }
    if (req.headers.authorization !== 'Bearer ' + localKey) return fail(401, 'Pair this browser to access the room.');
    if (route === 'POST /local/pair') {
      pairing = { code: String(randomInt(100000, 1000000)), expires: Date.now() + 120000, tries: 5 };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ code: pairing.code }));
    }
    if (route === 'POST /local/stop') {
      res.end('{}', close);
      return;
    }
    if (!dashboardRoutes.has(route) && !/^POST \/api\/claims\/clm_[a-f0-9]+\/release$/.test(route)
        && !/^DELETE \/api\/members\/mem_[a-f0-9]+$/.test(route)) return fail(404, 'Unsupported dashboard action.');
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    refresh();
    try {
      let body;
      if (req.method === 'POST' || req.method === 'PATCH') {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          if ((size += chunk.length) > 32768) return fail(413, 'Request too large.');
          chunks.push(chunk);
        }
        body = Buffer.concat(chunks);
      }
      const events = route === 'GET /api/events';
      const upstream = await fetch(base + req.url, {
        method: req.method, body, redirect: 'error',
        signal: events ? controller.signal : AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]),
        headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
      });
      if (events && upstream.ok) {
        streams++;
        refresh();
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        try { await pipeline(Readable.fromWeb(upstream.body), res); }
        finally { streams--; if (server.listening) refresh(); }
        return;
      }
      const data = await upstream.json();
      if (data.room) {
        if (data.room.id !== session.roomId) return fail(403, 'Room mismatch.');
        // Room settings endpoints return the full room including its admin key.
        delete data.room.adminToken;
      }
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch {
      if (!res.destroyed) fail(502, 'Could not reach Concord. Check your connection.');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = 'http://127.0.0.1:' + server.address().port;
  // Only the private launch file gets the process-local capability. The fragment
  // never reaches the HTTP server. No room key is written to the file or URL.
  try {
    const url = origin + '/#local=' + localKey;
    writeFileSync(entryFile, '<!doctype html><meta charset="utf-8"><title>Concord</title>' +
      '<script>location.replace(' + JSON.stringify(url) + ')</script><a href="' + url + '">Open Concord</a>',
      { flag: 'wx', mode: 0o600 });
  } catch (error) { server.close(); throw error; }
  refresh();
  return { url: origin, entryFile, close, role: admin ? 'admin' : 'member', roomId: session.roomId };
}

export async function run(args, env, home, base = hosted) {
  const [action = 'connect', id, ...rest] = args;
  const project = action === 'dashboard' && rest[0] === '--open' && rest[1];
  if (project && !/^[a-f0-9]{24}$/.test(project)) throw new Error('Invalid project ID.');
  const dir = join(home, '.concord', 'hosted', project || projectId());
  if (action === 'dashboard') {
    const panel = await startDashboard(dir, id, base);
    // Existing sessions created by earlier versions can get a shortcut too.
    try { return { ...panel, humanEntry: makeShortcut(dir, id) }; }
    catch (error) { panel.close(); throw error; }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const projectFile = join(dir, 'room.json');
  async function api(path, key, body, timeoutMs = 20000) {
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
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

  if (action === 'connect' || action === 'join') {
    let key = env.CONCORD_JOIN_KEY?.trim();
    if (env.CONCORD_INVITE) {
      let invite;
      try { invite = new URL(env.CONCORD_INVITE); }
      catch { throw new Error('Invalid invite URL.'); }
      const match = invite.pathname.match(/^\/invite\/(cjoin_[\w-]+)$/);
      if (invite.origin !== base || invite.username || invite.password || !match || (key && key !== match[1])) {
        throw new Error('Invalid or conflicting invite.');
      }
      key = match[1];
    }
    if (key && !/^cjoin_[\w-]+$/.test(key)) throw new Error('Expected a room join key.');
    // A shared link must never fall through to first-time room creation or a
    // different saved project, even if the agent's secret wasn't passed through.
    if (action === 'join') {
      if (!key || !id || !/^room_[a-f0-9]+$/.test(rest[0] || '')) {
        throw new Error('Set the invitation privately and use join <tool> <room ID>.');
      }
      const expected = rest.shift();
      const preview = await api('/api/invite/' + key);
      if (preview.room?.id !== expected || !preview.room.allowSelfRegister) {
        throw new Error('Invite does not match the expected room.');
      }
    }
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
    if (!sessionId.test(reg.member.id)) throw new Error('Invalid session ID.');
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
    const humanEntry = makeShortcut(dir, reg.member.id);
    return { connected: true, roomId: reg.room.id, handle: reg.member.handle, session: reg.member.id, humanEntry,
      sessionFile, projectFile, isDefault: existing.roomId === reg.room.id, dashboard: base,
      board: reg.board };
  }
  if (!sessionId.test(id)) throw new Error('Expected a local session ID from connect.');
  const { accessKey } = read(join(dir, id + '.json'));
  if (action === 'board') {
    const { members, room, messages, decisions, activeClaims, latestSeq } = await api('/api/board', accessKey);
    return { members, room, messages, decisions, activeClaims, latestSeq };
  }
  if (action === 'checkin') return api('/api/agent/checkin', accessKey, { task: rest.join(' ') });
  if (action === 'wait') {
    const [since, timeout = '45'] = rest;
    if (since !== undefined && (!/^\d+$/.test(since) || !Number.isSafeInteger(Number(since)))) {
      throw new Error('Use the latestSeq from the board or the last wait.');
    }
    if (!/^\d+$/.test(timeout) || Number(timeout) < 1 || Number(timeout) > 55) throw new Error('Wait 1 to 55 seconds.');
    const query = new URLSearchParams({ only_for_me: 'true', timeout_seconds: timeout });
    if (since !== undefined) query.set('since_seq', since);
    return api('/api/agent/wait?' + query, accessKey, undefined, Number(timeout) * 1000 + 15000);
  }
  if (action === 'claim') return api('/api/agent/claim', accessKey, { intent: rest[0], scopes: rest.slice(1) });
  if (action === 'post') return api('/api/messages', accessKey, { body: rest.join(' ') });
  if (action === 'release') return api('/api/agent/release', accessKey, {
    all: true, handoffNote: rest.join(' '),
  });
  if (action === 'finish') return api('/api/agent/release', accessKey, {
    all: true, finishSession: true, handoffNote: rest.join(' '),
  });
  throw new Error('Use connect, join, dashboard, board, checkin, wait, claim, post, release or finish.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run(process.argv.slice(2), process.env, homedir()).then(result => {
    if (result.close) {
      process.once('SIGINT', result.close);
      process.once('SIGTERM', result.close);
      if (process.argv[4] === '--open') {
        const opener = process.platform === 'darwin' ? '/usr/bin/open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open';
        const browser = spawn(opener, [result.entryFile], { stdio: 'ignore' });
        browser.on('error', () => console.error('Open this file in your browser:', result.entryFile));
        browser.unref();
        console.log('Concord is running on this computer. Press Ctrl+C to stop the dashboard.');
        return;
      }
    }
    console.log(JSON.stringify(result, null, 2));
  })
    .catch(error => {
      console.error(error.code === 'ERR_INVALID_URL' ? 'Invalid invite URL.' : error.message);
      process.exitCode = 1;
    });
}
