import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { relay } from './receipt-relay.mjs';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'receipt-relay-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = '012345abcdef', source = 'a'.repeat(64);
  const options = { root, id, source, deadline: Date.now() + 10000 };
  const make = (role: string, overrides = {}) => relay({ ...options, role, ...overrides });
  const path = (suffix: string) => join(root, id + '-' + suffix + '.json');
  const ready = { id, source, n: 1, name: 'ready', data: { ok: true } };
  return { make, path, ready, id, source };
}

test('empty and partial placeholders advance exactly once after a complete read', async t => {
  const { make, path, ready } = setup(t);
  const file = path('1-ready');
  writeFileSync(file, '');
  let attempts = 0;
  const receiver = make('mini', { sleep: async () => {
    const raw = JSON.stringify(ready);
    writeFileSync(file, [raw.slice(0, 6), raw.slice(0, -1), raw][attempts++]);
  } });
  assert.deepEqual(await receiver.packet('ready'), ready.data);
  assert.equal(attempts, 3);
  assert.equal(receiver.lastVerified(), 1);
});

test('transient read errors are bounded, never replay a send, and notify a peer waiting for either label', async t => {
  const { make } = setup(t);
  const host = make('host');
  await host.packet('ready', {});
  let reads = 0;
  const mini = make('mini', { sleep: async () => {}, read: async (file: string) => {
    if (file.includes('-abort-host.')) throw Object.assign(Error(), { code: 'ENOENT' });
    reads++;
    throw Object.assign(Error('private'), { code: 'ETIMEDOUT' });
  } });
  await assert.rejects(mini.packet('ready'), /^Error: Read limit reached at packet 1$/);
  assert.equal(reads, 8);
  assert.equal(mini.lastVerified(), 0);
  mini.abort();
  await assert.rejects(host.receive('joined', 'request'), /Peer stopped after verifying packet 0/);
  assert.equal(host.result()[0], 1);
});

test('stop records are scoped to the run, source, opposite role and packets actually sent', async t => {
  const { make, id, source, path } = setup(t);
  const host = make('host'), peer = make('mini');
  const marker = { id, source, role: 'host', verified: 0 };
  for (const wrong of [{id:'old'}, {source:'other'}, {role:'mini'}, {verified:1}, {verified:-1}]) {
    writeFileSync(path('abort-host'), JSON.stringify({ ...marker, ...wrong }));
    await host.packet('response', {});
    await peer.packet('response');
  }
  assert.deepEqual(host.result(), peer.result());
  peer.abort();
  await assert.rejects(host.packet('next'), /Peer stopped after verifying packet 5/);
});

test('source, sequence, run, label, size, symlink and deadline checks fail closed', async t => {
  const { make, path, ready } = setup(t);
  const file = path('1-ready');
  const peer = make('mini', { sleep: () => assert.fail('unexpected retry') });
  for (const wrong of [{source:'other'}, {n:2}, {id:'old'}, {name:'other'}]) {
    writeFileSync(file, JSON.stringify({ ...ready, ...wrong }));
    await assert.rejects(peer.packet('ready'), /Unexpected packet/);
  }
  writeFileSync(file, 'x'.repeat(32000));
  await assert.rejects(peer.packet('ready'), /Invalid sync file/);
  if (process.platform !== 'win32') {
    rmSync(file);
    symlinkSync(path('target'), file);
    await assert.rejects(peer.packet('ready'), /Invalid sync file/);
  }
  assert.equal(peer.lastVerified(), 0);
  await assert.rejects(make('mini', { deadline: 0 }).packet('ready'), /Timed out/);
});

test('a transient timeout recovers without advancing the transcript twice', async t => {
  const { make, ready } = setup(t);
  const host = make('host');
  await host.packet('ready', ready.data);
  let attempts = 0;
  const mini = make('mini', { sleep: async () => {}, read: async (file: string) => {
    if (file.includes('-abort-host.')) throw Object.assign(Error(), { code: 'ENOENT' });
    if (++attempts === 1) throw Object.assign(Error(), { code: 'ETIMEDOUT' });
    return readFileSync(file, 'utf8');
  } });
  assert.deepEqual(await mini.packet('ready'), ready.data);
  assert.equal(attempts, 2);
  assert.deepEqual(host.result(), mini.result());
});
