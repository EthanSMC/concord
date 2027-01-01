// Local fault injection exercising the same mailbox and sender as dual-host QA.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createMailbox } from './mailbox.mjs';

export async function loopback(root, ready, drop) {
  const fresh = () => randomBytes(32).toString('hex');
  const binding = { ...ready, host: fresh(), mini: fresh(), expiresAt: Date.now() + 300000 };
  const tokens = { host: fresh(), mini: fresh() },
    key = randomBytes(32);
  const db = createMailbox({ binding, tokens, file: join(root, 'store.db') });
  const writes = new Map(),
    reads = new Map(),
    audit = [];
  const server = createServer(async (req, res) => {
    const path = req.url.split('/').slice(2).join('/');
    const name = path.split('/')[1];
    if (req.method === 'POST') {
      writes.set(name, 1 + (writes.get(name) || 0));
      audit.push('post ' + name);
      if (drop && name === 'req-10') {
        // Commit normally, then withhold only this transport acknowledgement.
        // No response body, error or redirect instructs the sender to retry.
        res.end = () => res;
      }
    } else if (path.startsWith('receipts/')) audit.push('lookup ' + name);
    else if (name) {
      reads.set(name, 1 + (reads.get(name) || 0));
      audit.push('fetch ' + name);
    }
    await db.handle(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const config = (role) => ({
    binding,
    role,
    ready,
    base: 'http://127.0.0.1:' + server.address().port + '/',
    key,
    token: tokens[role],
    journal: join(root, role + '.db'),
    timeoutMs: drop ? 14500 : 5000,
  });
  return {
    config,
    check() {
      assert([...writes.values()].every((n) => n === 1));
      assert([...reads.values()].every((n) => n === 1));
      for (const name of ['start', 'req-10', 'res-10', 'req-11', 'res-11', 'peer', 'exit'])
        assert.equal(writes.get(name), 1);
      assert.equal(reads.get('req-10'), 1);
      assert.equal(reads.get('res-10'), 1);
      const lookups = audit.filter((s) => s.startsWith('lookup '));
      assert.deepEqual(lookups, drop ? ['lookup req-10'] : []);
      if (drop) {
        assert(audit.indexOf('fetch res-10') < audit.indexOf('lookup req-10'));
        assert(audit.indexOf('lookup req-10') < audit.indexOf('post req-11'));
      }
      console.log(
        JSON.stringify({
          phase: 'transfer_checked',
          writes: writes.size,
          reads: reads.size,
          duplicates: 0,
          lookups: lookups.length,
          request10: writes.get('req-10'),
          request11: writes.get('req-11'),
        }),
      );
    },
    close() {
      server.closeAllConnections();
      server.close();
      db.close();
    },
  };
}
