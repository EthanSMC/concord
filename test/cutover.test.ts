import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { currentRelease } from '../src/release.js';
import { createChannelServer } from '../src/server.js';
import { ChannelStore } from '../src/store.js';

// Application-level rehearsal only. No gateway or external endpoint.
test('single writer restart preserves board and SSE access and announces a release once', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cutover-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = join(root, 'fixture.db');
  const seed = new ChannelStore(db, undefined, true);
  const room = seed.createRoom('Synthetic cutover');
  const member = seed.createMember(room.id, { owner: 'probe', agentTool: 'codex' });
  seed.close();

  async function probe(file: string, notices: number) {
    const store = new ChannelStore(file, undefined, true);
    const server = createChannelServer({ store, port: 0 });
    const stop = new AbortController();
    try {
      const { url } = await server.start();
      assert.equal(new URL(url).hostname, '127.0.0.1');
      assert.equal(store.publishRelease(currentRelease), notices);
      const get = (path: string) => fetch(url + path, {
        redirect: 'error',
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(8000)]),
        headers: path.startsWith('/api/') ? { Authorization: 'Bearer ' + member.token } : {},
      });
      const health = await get('/health');
      assert.equal(health.status, 200);
      assert.equal((await health.json()).version, currentRelease.id);
      const page = await get('/');
      assert.equal(page.status, 200);
      assert.ok((await page.text()).includes('<html'));
      if (file !== db) return;
      const board = await get('/api/board');
      assert.equal(board.status, 200);
      assert.equal((await board.json()).room.id, room.id);
      assert.equal(store.listMessages(room.id, 100).filter(m =>
        m.kind === 'system' && m.body.startsWith('Concord 更新 · ' + currentRelease.id)).length, 1);
      const events = await get('/api/events');
      assert.equal(events.status, 200);
      assert.equal(events.headers.get('content-type'), 'text/event-stream');
      const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
      store.postMessage(room.id, {
        fromMemberId: member.id, fromHandle: member.handle, fromTool: member.agentTool, body: 'stream probe',
      });
      const seq = store.getLatestEventSeq(room.id);
      let frame = '';
      while (!frame.includes('id: ' + seq + '\n')) {
        const { done, value } = await reader.read();
        assert.ok(!done && frame.length < 32000, 'stream ended before probe');
        frame += value;
      }
      await reader.cancel();
    } finally {
      stop.abort();
      await server.stop();
      store.close();
    }
  }
  await probe(':memory:', 0); // Preflight must never consume the real release marker.
  await probe(db, 1);
  await probe(db, 0);
});
