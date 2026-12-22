// Short-lived, fixture-only encrypted mailboxes. No application database or credentials.
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const cfg = JSON.parse(readFileSync(new URL('relay.json', import.meta.url), 'utf8'));
const root = cfg.route;
assert(
  ['suite', 'host', 'mini', 'hostID', 'miniID'].every(
    (k) => typeof cfg[k] === 'string' && /^[a-f0-9]{64}$/.test(cfg[k]),
  ),
);
assert(root === '/concord-qa-' + cfg.suite.slice(0, 32) && cfg.host !== cfg.mini && cfg.hostID !== cfg.miniID);
const lifetime = cfg.until - Date.now();
assert(Number.isSafeInteger(lifetime) && lifetime > 0 && lifetime <= 45 * 60000);
assert(/^\/concord-qa-[0-9a-f]{32}$/.test(root));
const directions = ['host', 'mini'].map((role) => ({
  hash: Buffer.from(cfg[role], 'hex'),
  role,
  send: 0,
  receive: 0,
  queued: [],
  wait: null,
}));
const ready = createHash('sha256')
  .update(JSON.stringify(['ready', cfg.suite, cfg.hostID, cfg.miniID]))
  .digest('hex');
const max = 33000;
let count = 0;
let closed = false;
function respond(res, status, body = Buffer.alloc(0)) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'private, no-store',
    'Content-Length': String(body.length),
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}
function flush(ctx) {
  if (ctx.wait && ctx.queued.length) {
    const pending = ctx.wait;
    ctx.wait = null;
    clearTimeout(pending.timer);
    const next = ctx.queued.shift();
    ctx.receive++;
    respond(pending.res, 200, next);
  }
}
// Use a private container network only, with no host port or product data.
const server = createServer(
  { maxHeaderSize: 4096, requestTimeout: 20000, headersTimeout: 12000, keepAliveTimeout: 45000 },
  async (req, res) => {
    try {
      if (
        closed ||
        Date.now() >= cfg.until ||
        req.url !== root ||
        req.headers.origin ||
        req.headers.cookie ||
        !['GET', 'POST', 'HEAD'].includes(req.method)
      )
        return respond(res, 404);
      if (req.method === 'HEAD') {
        if (
          req.headers.authorization ||
          req.headers['x-concord-test'] !== ready ||
          req.headers['content-length'] ||
          req.headers['transfer-encoding'] ||
          ++count > 2200
        )
          return respond(res, 404);
        res.writeHead(204, { 'Cache-Control': 'private, no-store', 'X-Concord-Ready': ready });
        res.end();
        return;
      }
      const auth = req.headers.authorization || '';
      if (!/^Bearer [a-f0-9]{64}$/.test(auth)) return respond(res, 404);
      const digest = createHash('sha256').update(auth.slice(7)).digest();
      const i = directions.findIndex((c) => timingSafeEqual(digest, c.hash));
      if (i < 0) return respond(res, 404);
      if (++count > 2200) return respond(res, 429);
      const me = directions[i],
        peer = directions[1 - i];
      const n = Number(req.headers['x-transfer-index']);
      if (!Number.isSafeInteger(n) || n < 0 || n > 200) return respond(res, 400);
      if (n === 0) {
        if (req.method === 'GET') {
          if (!me.pub) return respond(res, 409);
          return peer.pub ? respond(res, 200, peer.pub) : respond(res, 204);
        }
        if (
          me.pub ||
          Number(req.headers['content-length']) !== 44 ||
          req.headers['content-type'] !== 'application/octet-stream'
        )
          return respond(res, 400);
        const all = [];
        let bytes = 0;
        for await (const p of req) {
          bytes += p.length;
          if (bytes > 44) return respond(res, 413);
          all.push(p);
        }
        if (me.pub || bytes !== 44 || Date.now() >= cfg.until) return respond(res, 409);
        const der = Buffer.concat(all);
        if (der.subarray(0, 12).toString('hex') !== '302a300506032b656e032100') return respond(res, 400);
        const got = createHash('sha256')
          .update(JSON.stringify([cfg.suite, me.role, der.toString('base64')]))
          .digest('hex');
        if (got !== cfg[me.role + 'ID']) return respond(res, 403);
        me.pub = der;
        return respond(res, 201);
      }
      if (!me.pub || !peer.pub) return respond(res, 403);
      if (req.method === 'GET') {
        if (n !== me.receive + 1 || me.wait) return respond(res, 409);
        const timer = setTimeout(() => {
          if (me.wait?.res === res) me.wait = null;
          respond(res, 204);
        }, 12000);
        me.wait = { timer, res };
        res.on('close', () => {
          if (me.wait?.res === res) me.wait = null;
          clearTimeout(timer);
        });
        flush(me);
        return;
      }
      const total = Number(req.headers['content-length']);
      if (n !== me.send + 1 || peer.queued.length >= 8) return respond(res, 409);
      if (!(total >= 30 && total <= max) || req.headers['content-type'] !== 'application/octet-stream')
        return respond(res, 400);
      const chunks = [];
      let received = 0;
      for await (const part of req) {
        received += part.length;
        if (received > total) return respond(res, 413);
        chunks.push(part);
      }
      if (closed || received !== total || n !== me.send + 1 || peer.queued.length >= 8 || Date.now() >= cfg.until)
        return respond(res, 409);
      me.send++;
      peer.queued.push(Buffer.concat(chunks));
      flush(peer);
      respond(res, 201);
    } catch {
      respond(res, 400);
    }
  },
);
function stop() {
  closed = true;
  for (const d of directions) {
    if (d.wait) {
      clearTimeout(d.wait.timer);
      respond(d.wait.res, 410);
    }
    d.queued.length = 0;
    d.hash.fill(0);
  }
  server.close();
  server.closeAllConnections();
  process.exit(0);
}
server.maxConnections = 20;
server.listen(cfg.local ? 0 : 4242, cfg.local ? '127.0.0.1' : '0.0.0.0', () => {
  if (cfg.local) console.log(server.address().port);
});
setTimeout(stop, lifetime).unref();
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
