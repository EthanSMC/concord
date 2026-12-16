#!/usr/bin/env node
// Run on the release maintainer's machine after committing the client and UI.
// The signing key never goes into a checkout, container or hosted service.
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root });
const commit = git('rev-parse', 'HEAD').toString().trim();
function committed(file) {
  const bytes = git('show', commit + ':' + file);
  if (!bytes.equals(readFileSync(join(root, file)))) throw new Error('Commit ' + file + ' before signing.');
  return bytes;
}
const { version } = JSON.parse(committed('package.json'));
const helper = committed('scripts/connect.mjs');
const panel = committed('src/ui/index.html');
const keyFile = join(homedir(), '.config', 'concord', 'release-ed25519.pem');
const stat = lstatSync(keyFile);
if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error('Use a private signing key file.');
const key = createPrivateKey(readFileSync(keyFile));
const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
if (key.asymmetricKeyType !== 'ed25519' || !helper.includes("const updatePublicKey = '" + publicKey + "';") ||
    !helper.includes("export const clientVersion = '" + version + "';")) throw new Error('Check the pinned release key and version.');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const clientSha256 = digest(helper), panelSha256 = digest(panel);
const bytes = Buffer.from(JSON.stringify(['concord-client-v1', version, commit, clientSha256, panelSha256]));
const signature = sign(null, bytes, key).toString('base64');
writeFileSync(join(root, 'client-release.json'), JSON.stringify({
  version, commit, clientSha256, panelSha256, signature,
}, null, 2) + '\n');
console.log('Signed Concord v' + version + ' from ' + commit);
