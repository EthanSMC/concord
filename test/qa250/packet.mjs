// Test transport only. The two authenticated operators pin the same run,
// candidate and peer fingerprints. No endpoint or key comes from a packet.
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const maxEnvelope = 64000;
export const other = (role) => (role === 'mini' ? 'host' : 'mini');
export function check(condition, code = 'invalid') {
  if (!condition) throw Error('QA channel: ' + code);
}
export function nameAllowed(role, name) {
  if (typeof name !== 'string') return false;
  if (name === 'stop') return true;
  if (role === 'host' && (name === 'start' || name === 'exit')) return true;
  if (role === 'mini' && name === 'peer') return true;
  const m = /^(req|res)-([1-9]\d{0,2})$/.exec(name);
  return !!m && Number(m[2]) <= 130 && m[1] === (role === 'mini' ? 'req' : 'res');
}
export function bind({ run, commit, manifestSha256, host, mini, expiresAt }) {
  const hex = (s, n) => typeof s === 'string' && s.length === n && /^[a-f0-9]+$/.test(s);
  check(
    hex(run, 12) &&
      hex(commit, 40) &&
      hex(manifestSha256, 64) &&
      hex(host, 64) &&
      hex(mini, 64) &&
      host !== mini,
  );
  check(
    Number.isSafeInteger(expiresAt) && expiresAt > Date.now() && expiresAt - Date.now() <= 2700000,
    'expired',
  );
  const session = digest(
    JSON.stringify(['qa-packet-v1', run, commit, manifestSha256, host, mini, expiresAt]),
  );
  return Object.freeze({ session, run, expiresAt });
}
export function address(scope, role, name) {
  check(['host', 'mini'].includes(role) && nameAllowed(role, name));
  return { session: scope.session, run: scope.run, from: role, to: other(role), name };
}
export function receipt(scope, role, name, bytes) {
  return { ...address(scope, role, name), length: bytes.length, sha256: digest(bytes) };
}

// A fresh, dedicated 32-byte packet key is supplied by the paired channel.
// It never enters the relay, the local journal, an argument or a log.
export function packetCipher(key) {
  check(Buffer.isBuffer(key) && key.length === 32);
  const aad = (id) => Buffer.from(JSON.stringify(id));
  return {
    seal(id, clear) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(aad(id));
      const data = Buffer.concat([cipher.update(clear), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), data]);
    },
    open(id, body) {
      check(body.length > 28 && body.length <= maxEnvelope);
      const cipher = createDecipheriv('aes-256-gcm', key, body.subarray(0, 12));
      cipher.setAAD(aad(id));
      cipher.setAuthTag(body.subarray(12, 28));
      return Buffer.concat([cipher.update(body.subarray(28)), cipher.final()]);
    },
  };
}

export function privateDirectory(path) {
  const s = lstatSync(path);
  check(
    s.isDirectory() && (process.platform === 'win32' || (s.uid === process.getuid() && !(s.mode & 0o077))),
  );
  return s;
}
export function database(path, identity, resume, schema) {
  privateDirectory(dirname(path));
  if (!resume) closeSync(openSync(path, 'wx', 0o600));
  const st = lstatSync(path);
  check(
    st.isFile() &&
      st.nlink === 1 &&
      (!resume || st.size > 0) &&
      (process.platform === 'win32' || (st.uid === process.getuid() && !(st.mode & 0o077))),
    'state',
  );
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=1500; PRAGMA trusted_schema=OFF;');
    if (!resume) {
      db.exec('BEGIN IMMEDIATE; CREATE TABLE binding(id TEXT PRIMARY KEY);' + schema);
      db.prepare('INSERT INTO binding VALUES(?)').run(identity);
      db.exec('COMMIT');
    }
    check(db.prepare('PRAGMA quick_check').get().quick_check === 'ok', 'state');
    const rows = db.prepare('SELECT id FROM binding').all();
    check(rows.length === 1 && rows[0].id === identity, 'state');
    return db;
  } catch {
    db.close();
    throw Error('QA channel: state');
  }
}
