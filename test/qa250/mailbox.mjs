// A single ephemeral QA mailbox handler. The operator supplies the existing
// authenticated, TLS-protected route. This module opens no ports or routes.
import { timingSafeEqual } from 'node:crypto';
import { bind, check, database, digest, maxEnvelope, nameAllowed, other, receipt } from './packet.mjs';

export function createMailbox({ binding, file, tokens, prefix = '/', resume = false }) {
  const scope = bind(binding);
  check(/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(prefix));
  const roles = ['host', 'mini'];
  check(
    roles.every((role) => typeof tokens[role] === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(tokens[role])) &&
      tokens.host !== tokens.mini,
  );
  const tokenHashes = roles.map((role) => Buffer.from(digest('Bearer ' + tokens[role]), 'hex'));
  const route = prefix + scope.session + '/';
  const identity = digest(
    JSON.stringify([scope.session, prefix, ...tokenHashes.map((h) => h.toString('hex'))]),
  );
  const db = database(
    file,
    identity,
    resume,
    `
    CREATE TABLE packets(sender TEXT NOT NULL,name TEXT NOT NULL,body BLOB NOT NULL,
       PRIMARY KEY(sender,name)) WITHOUT ROWID;`,
  );
  const find = db.prepare('SELECT body FROM packets WHERE sender=? AND name=?');
  const list = db.prepare('SELECT name FROM packets WHERE sender=? ORDER BY name');
  const put = db.prepare('INSERT OR IGNORE INTO packets(sender,name,body) VALUES (?,?,?)');
  let closed = false;
  async function handle(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    const end = (status, data) => {
      res.writeHead(status, {
        'Content-Type': Buffer.isBuffer(data) ? 'application/octet-stream' : 'application/json',
      });
      res.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
    };
    try {
      if (closed || Date.now() >= scope.expiresAt) return end(410);
      const incoming = Buffer.from(digest(req.headers.authorization || ''), 'hex');
      const role = roles[tokenHashes.findIndex((t) => timingSafeEqual(t, incoming))];
      if (!role || !req.url.startsWith(route)) return end(403);
      const path = req.url.slice(route.length);
      if (req.method === 'GET' && path === 'packets') {
        return end(
          200,
          list.all(other(role)).map((row) => row.name),
        );
      }
      const parts = /^(packets|receipts)\/([a-z0-9-]+)$/.exec(path);
      if (!parts) return end(404);
      const [, resource, name] = parts;
      if (req.method === 'GET') {
        // Only the original uploader may look up a receipt. The receiver
        // gets a non-destructive read of the other side's sealed packet.
        const sender = resource === 'receipts' ? role : other(role);
        if (!nameAllowed(sender, name)) return end(403);
        const row = find.get(sender, name);
        if (!row) return end(404);
        const bytes = Buffer.from(row.body);
        return end(200, resource === 'receipts' ? receipt(scope, role, name, bytes) : bytes);
      }
      if (req.method !== 'POST' || resource !== 'packets' || !nameAllowed(role, name)) return end(403);
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > maxEnvelope) return end(413);
        chunks.push(chunk);
      }
      if (!req.complete || length <= 28) return end(400);
      if (closed || Date.now() >= scope.expiresAt) return end(410);
      const bytes = Buffer.concat(chunks);
      // Commit first. Neither an acknowledgement nor a receipt is created
      // from uncommitted request headers. The original row is immutable.
      if (!put.run(role, name, bytes).changes) return end(409);
      end(201, receipt(scope, role, name, bytes));
    } catch {
      if (!res.headersSent && !res.destroyed) end(500);
    }
  }
  return {
    handle,
    close() {
      if (!closed) {
        closed = true;
        db.close();
      }
    },
  };
}
