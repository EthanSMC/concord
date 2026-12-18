import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { signingFixture } from './signing-fixture.js';

const cli = fileURLToPath(new URL('../src/signing/cli.ts', import.meta.url));
test('the local companion can request and resume using an existing private membership, but cannot approve over a pipe', async t => {
  const f = await signingFixture(t);
  const folder = join(f.root, 'profiles');
  mkdirSync(folder, { mode: 0o700 });
  const command = async (who: 'sender' | 'receiver', verb: string, ...args: string[]) => {
    const actor = f[who];
    const file = join(folder, actor.id + '.json');
    writeFileSync(file, JSON.stringify({ accessKey: actor.token, roomId: f.room.id, serverUrl: f.url }), { mode: 0o600 });
    const home = join(folder, who);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const child = spawn(process.execPath, ['--import', 'tsx', cli, verb, file, ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ['pipe','pipe','pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', b => out += b);
    child.stderr.on('data', b => err += b);
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error',reject);
      child.once('close',resolve);
      child.stdin.end('0'.repeat(64)+'\n');
    });
    assert(!out.includes(actor.token) && !err.includes(actor.token));
    return { out, err, code };
  };
  const initial = await command('sender', 'request', f.receiver.id, '60');
  assert.equal(initial.code, 0, initial.err);
  const r = JSON.parse(initial.out);
  assert.equal(r.expiresAt - r.createdAt, 3600_000);
  assert.match(r.fingerprint, /^[a-f0-9]{64}$/);
  const again = await command('sender', 'retry-request', r.id);
  assert.deepEqual(JSON.parse(again.out), r);
  const status = await command('receiver', 'list');
  assert.equal(JSON.parse(status.out).delegations[0].state,'pending');
  const piped = await command('receiver','approve',r.id,f.owner.id);
  assert.notEqual(piped.code, 0);
  assert.match(piped.err,/local_console_required/);
  assert.equal((await f.mini.list()).delegations[0].state,'pending');
  const idle = await command('receiver','receive');
  assert.deepEqual(JSON.parse(idle.out), []);
  assert.equal(f.metrics.signatures,0);
});
