// Test-only transport. The source digest checks script agreement, not identity.
// Use a fresh, private directory and run ID shared by the two test participants.
import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync, renameSync, writeFileSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const limit = 32000;
const transient = new Set(['ETIMEDOUT', 'EAGAIN', 'EBUSY', 'EINTR', 'ESTALE', 'ENODATA', 'EIO']);
const pending = () => Object.assign(Error('Incomplete transfer'), { code: 'EAGAIN' });
async function readPacket(file) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size >= limit) throw Error('Invalid sync file');
  if (!stat.size) throw pending();
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size >= limit) throw Error('Invalid sync file');
    if (before.size !== stat.size || before.ino !== stat.ino || before.dev !== stat.dev) throw pending();
    const buffer = Buffer.alloc(before.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const after = await handle.stat();
    if (bytesRead !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw pending();
    // The producer writes compact JSON objects. A prefix may end inside a
    // multibyte character or immediately after a nested object's closing brace.
    if (buffer[bytesRead - 1] !== 0x7d) throw pending();
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
    return raw;
  } finally {
    await handle.close();
  }
}

function publish(file, raw) {
  if (existsSync(file)) throw Error('Use a fresh test run');
  const temp = file + '.' + randomUUID();
  writeFileSync(temp, raw, { mode: 0o600, flag: 'wx' });
  renameSync(temp, file);
}
function fixtureOnly(raw) {
  if (Buffer.byteLength(raw) >= limit || /(?:cadm|cjoin|chuman|cc|clogin|cnet|cbrowser)_[\w-]{12,}|PRIVATE KEY|accessKey|joinToken|adminToken|privateKey|Bearer |\/Users\/|\/home\//i.test(raw))
    throw Error('Non-fixture data');
}

export function relay({ root, role, id, source, deadline, read = readPacket, sleep = delay }) {
  const other = role === 'host' ? 'mini' : 'host';
  const trace = createHash('sha256');
  const sent = new Set([0]); // Zero means the other side has not verified any packet yet.
  const path = label => join(root, id + '-' + label + '.json');
  let index = 0, verified = 0, warned = false;
  function abort() {
    try {
      publish(path('abort-' + role), JSON.stringify({ id, source, role, verified }));
    } catch { /* best effort only, original deadline still applies */ }
  }
  async function checkAbort() {
    let marker;
    try {
      marker = JSON.parse(await read(path('abort-' + other)));
    } catch (e) {
      if (e.code === 'ENOENT' || transient.has(e.code)) return;
    }
    if (marker?.id === id && marker.source === source && marker.role === other && sent.has(marker.verified))
      throw Error('Peer stopped after verifying packet ' + marker.verified);
    if (!warned) console.warn('Ignored invalid stop marker');
    warned = true;
  }
  function record(n, raw) {
    trace.update(raw);
    index = n;
  }
  async function receive(...names) {
    const n = index + 1;
    if (n > 100) throw Error('Packet limit exceeded');
    let failures = 0;
    while (Date.now() < deadline) {
      await checkAbort();
      let incomplete = false;
      for (const name of names) {
        let raw;
        try {
          raw = await read(path(n + '-' + name));
        } catch (e) {
          if (e.code === 'ENOENT') continue;
          if (!transient.has(e.code)) throw Error('Invalid sync file at packet ' + n);
          incomplete = true;
          continue;
        }
        if (Date.now() >= deadline) break;
        fixtureOnly(raw);
        let value;
        try { value = JSON.parse(raw); }
        catch {
          // A complete inner object can still be missing the outer closing brace.
          incomplete = true;
          continue;
        }
        if (value?.id !== id || value.source !== source || value.n !== n || value.name !== name ||
            !Object.hasOwn(value, 'data')) throw Error('Unexpected packet ' + n);
        record(n, raw);
        verified = n;
        console.log('Verified', n, name);
        return value;
      }
      // Once visible, disappearing files also consume the retry budget.
      if ((incomplete || failures > 0) && ++failures >= 8) throw Error('Read limit reached at packet ' + n);
      const backoff = failures ? Math.min(2000, 250 * 2 ** (failures - 1)) : 250;
      await sleep(Math.min(Math.max(0, deadline - Date.now()), backoff));
    }
    throw Error('Timed out on packet ' + n);
  }
  async function packet(name, data) {
    if (data === undefined) return (await receive(name)).data;
    const n = index + 1;
    if (n > 100 || Date.now() >= deadline) throw Error('Transfer limit reached');
    await checkAbort();
    if (Date.now() >= deadline) throw Error('Transfer limit reached');
    const raw = JSON.stringify({ id, n, source, name, data });
    fixtureOnly(raw);
    publish(path(n + '-' + name), raw);
    record(n, raw);
    sent.add(n);
    console.log('Sent', n, name);
  }
  return { packet, receive, abort, lastVerified: () => verified, result: () => [index, trace.digest('hex')] };
}
