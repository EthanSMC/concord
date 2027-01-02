// Bootstrap on the receiving computer, verified separately from the payload.
// The operator supplies an authenticated channel, never an endpoint or code
// selected by the incoming packet. Only the local caller can launch the peer.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { setTimeout as wait } from 'node:timers/promises';
import { relayReceiver } from '../relay-receiver.mjs';

export const files = Object.freeze(['connect.mjs', 'live.mjs', 'worker.mjs', 'mini.mjs', 'wire.mjs']);
export const hash = (data) => createHash('sha256').update(data).digest('hex');
export const checksumList = (values) => files.map((f) => hash(values[f]) + '  ' + f + '\n').join('');
const digest = /^[a-f0-9]{64}$/;
const maxClear = 900000;
function check(ok) {
  if (!ok) throw Error('Acceptance check failed');
}
export function privateDir(dir) {
  const stat = lstatSync(dir);
  check(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077));
}
function matches(a, b) {
  return a?.run === b.run && a.commit === b.commit && a.manifestSha256 === b.manifestSha256;
}
function verifyFiles(values, expected) {
  check(values && Object.keys(values).length === files.length);
  for (const file of files)
    check(Object.hasOwn(values, file) && typeof values[file] === 'string' && values[file].length > 0);
  const manifest = checksumList(values);
  check(hash(manifest) === expected.manifestSha256 && hash(values['connect.mjs']) === expected.clientSha256);
  return manifest;
}
export function verifyDirectory(dir, expected) {
  privateDir(dir);
  const entries = readdirSync(dir);
  check(entries.length === files.length + 1);
  const read = (file) => {
    const full = join(dir, file),
      stat = lstatSync(full);
    check(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.uid === process.getuid() &&
        !(stat.mode & 0o077) &&
        stat.size <= maxClear,
    );
    return readFileSync(full, 'utf8');
  };
  const values = Object.fromEntries(files.map((f) => [f, read(f)]));
  check(verifyFiles(values, expected) === read('SHA256SUMS'));
}
function stage(bytes, dir, expected) {
  check(Buffer.isBuffer(bytes) && bytes.length <= 600000 && hash(bytes) === expected.payloadSha256);
  const bundle = JSON.parse(gunzipSync(bytes, { maxOutputLength: maxClear }).toString('utf8'));
  check(bundle.commit === expected.commit && bundle.version === expected.version);
  const manifest = verifyFiles(bundle.files, expected);
  mkdirSync(dir, { mode: 0o700 });
  for (const name of [...files, 'SHA256SUMS']) {
    writeFileSync(join(dir, name), name === 'SHA256SUMS' ? manifest : bundle.files[name], {
      mode: 0o600,
      flag: 'wx',
    });
  }
  verifyDirectory(dir, expected);
}

// A second invocation for the same run in this directory fails even after
// rejection, a crash or a lost acknowledgement. Keep this receipt local.
export async function receiveCandidate({
  root,
  run,
  pins,
  channel,
  approve,
  report,
  timeoutMs = 1200000,
  pollMs = 1000,
}) {
  const deadline = new AbortController();
  const signal = deadline.signal;
  const receiver = relayReceiver(report, signal);
  const expected = Object.freeze({ ...pins, run });
  const id = Object.freeze({ run, commit: expected.commit, manifestSha256: expected.manifestSha256 });
  let dir, timer;
  try {
    await receiver.pair(async () => {
      check(
        typeof process.getuid === 'function' &&
          typeof run === 'string' &&
          /^[a-f0-9]{12}$/.test(run) &&
          typeof id.commit === 'string' &&
          /^[a-f0-9]{40}$/.test(id.commit) &&
          expected.version === '2.6.0' &&
          [id.manifestSha256, expected.clientSha256, expected.panelSha256, expected.payloadSha256].every(
            (s) => typeof s === 'string' && digest.test(s),
          ),
      );
      check(
        Number.isSafeInteger(timeoutMs) &&
          timeoutMs > 0 &&
          timeoutMs <= 2700000 &&
          Number.isSafeInteger(pollMs) &&
          pollMs > 0 &&
          pollMs <= 2700000,
      );
      root = resolve(root);
      privateDir(root);
      const reserve = join(root, 'intake-' + run);
      mkdirSync(reserve, { mode: 0o700 });
      dir = join(reserve, 'bundle');
      timer = setTimeout(() => deadline.abort(new DOMException('Expired', 'TimeoutError')), timeoutMs);
      const paired = await channel.pair(id, signal);
      return paired?.paired === true && matches(paired, id) && !signal.aborted;
    });
    let received = false;
    while (!received) {
      received = await receiver.receive(
        () => channel.receive(id, signal),
        async (bytes) => {
          signal.throwIfAborted();
          const opened = await channel.open(bytes, id, signal);
          check(opened?.run === run);
          return opened.bytes;
        },
        async (bytes) => {
          stage(bytes, dir, expected);
          // Approval belongs to the local operator, not a field in the bundle.
          check((await approve(dir, id, signal)) === true);
          signal.throwIfAborted();
          verifyDirectory(dir, expected);
          return true;
        },
        () => wait(pollMs, undefined, { signal }),
      );
    }

    await receiver.ready(async () => {
      signal.throwIfAborted();
      const receipt = await channel.ready(id, signal);
      signal.throwIfAborted();
      return receipt?.ready === true && matches(receipt, id);
    });
    // No business traffic or imports before the matching ready acknowledgement.
    return { dir, receipt: Object.freeze({ ...id, ready: true }) };
  } finally {
    clearTimeout(timer);
  }
}
