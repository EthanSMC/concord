import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'intake-snapshot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = readFileSync(new URL('../scripts/connect.mjs', import.meta.url), 'utf8');
  const helper = join(dir, 'client.mjs');
  writeFileSync(helper, source + '\nexport {taskIntake, syncIntake};\n', { mode: 0o600 });
  const client = await import(pathToFileURL(helper).href);
  const id = 'mem_000000000001', roomId = 'room_000000000002', change = randomUUID();
  const file = join(dir, id + '.intake.json');
  const pending = JSON.stringify({ change, enabled:false, synced:false, pid:process.pid });
  const confirmed = JSON.stringify({ change, enabled:true, synced:true, mode:'request_permission', revision:1 });
  writeFileSync(file, pending, { mode: 0o600 });
  writeFileSync(file + '.next', confirmed, { mode: 0o600 });
  writeFileSync(join(dir, id + '.json'), JSON.stringify({ roomId, accessKey:'fixture' }), { mode: 0o600 });
  const confirm = () => renameSync(file + '.next', file);
  return { client, dir, id, roomId, file, change, pending, confirmed, confirm };
}

test('a listener observes the writer PID from the same intake snapshot as the pending flag', async t => {
  const f = await fixture(t);
  const parse = JSON.parse;
  // Publish the owner confirmation precisely after the listener has read
  // the old file. No sleep, retry or change to the client's implementation.
  const hook = t.mock.method(JSON, 'parse', (text: string, reviver?: Parameters<typeof parse>[1]) => {
    const value = parse(text, reviver);
    if (text === f.pending) f.confirm();
    return value;
  });
  try {
    const first = f.client.taskIntake(f.dir, f.id);
    assert.equal(readFileSync(f.file, 'utf8'), f.confirmed);
    assert.equal(first.pending, true);
    assert.equal(first.applying, true);
  } finally { hook.mock.restore(); }
  const second = f.client.taskIntake(f.dir, f.id);
  assert.equal(second.enabled, true);
  assert.equal(second.applying, false);
});

for (const phase of ['read', 'write']) {
  test('intake recovery respects an owner confirmation during the service ' + phase, async t => {
    const f = await fixture(t);
    let posts = 0;
    const api = async (path: string, key: string, body?: object) => {
      assert.equal(path, '/api/agent/task-intake');
      assert.equal(key, 'fixture');
      if (body) posts++;
      if ((body ? 'write' : 'read') === phase) f.confirm();
      return { roomId:f.roomId, memberId:f.id, revision:body ? 2 : 1, enabled:false, mode:'chat_only' };
    };
    await assert.rejects(f.client.syncIntake(f.dir, f.id, 'https://example.invalid', false, f.change, api),
      phase === 'read' ? /Task preference changed/ : /Unconfirmed preference/);
    assert.equal(posts, phase === 'read' ? 0 : 1);
    assert.equal(readFileSync(f.file, 'utf8'), f.confirmed);
    assert.equal(f.client.taskIntake(f.dir, f.id).enabled, true);
  });
}
