// Reproducible, dependency-free fixture. Never read a candidate from a moving branch.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { files, hash, checksumList } from './intake.mjs';

export const bootstrap = [
  'test/relay-receiver.mjs',
  'test/qa250/intake.mjs',
  'test/qa250/receiver.mjs',
  'test/qa250/packet.mjs',
  'test/qa250/forwarder.mjs',
];
export function packCandidate(commit, read) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error('Use a full source commit');
  const version = JSON.parse(read('package.json')).version;
  const contents = Object.fromEntries(
    files.map((name) => [name, read(name === 'connect.mjs' ? 'scripts/connect.mjs' : 'test/qa250/' + name)]),
  );
  const source = contents['connect.mjs'];
  if (version !== '2.5.2' || !source.includes("export const clientVersion = '2.5.2';"))
    throw Error('Wrong client version');
  const payload = gzipSync(JSON.stringify({ commit, version, files: contents }), { level: 9 });
  const pins = {
    version,
    commit,
    clientSha256: hash(source),
    panelSha256: hash(read('src/ui/index.html')),
    payloadSha256: hash(payload),
    manifestSha256: hash(checksumList(contents)),
    mailboxSha256: hash(read('test/qa250/mailbox.mjs')),
  };
  return { pins, payload };
}

export function buildKit(commit, out) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error('Use a full source commit');
  const read = (path) =>
    execFileSync('git', ['show', commit + ':' + path], { encoding: 'utf8', maxBuffer: 2000000 });
  const { pins, payload } = packCandidate(commit, read);
  mkdirSync(out, { mode: 0o700 });
  const save = (name, data) => writeFileSync(join(out, name), data, { flag: 'wx', mode: 0o600 });
  const sums = [];
  for (const path of bootstrap) {
    const contents = read(path);
    mkdirSync(dirname(join(out, path)), { recursive: true, mode: 0o700 });
    save(path, contents);
    sums.push(hash(contents) + '  ' + path);
  }
  save('bundle.json.gz', payload);
  const json = JSON.stringify(pins, null, 2) + '\n';
  save('pins.json', json);
  sums.push(hash(json) + '  pins.json', pins.payloadSha256 + '  bundle.json.gz');
  const manifest = sums.join('\n') + '\n';
  save('SHA256SUMS', manifest);
  return { ...pins, kitSha256: hash(manifest) };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  console.log(JSON.stringify(buildKit(process.argv[2], process.argv[3]), null, 2));
}
