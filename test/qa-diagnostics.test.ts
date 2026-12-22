import assert from 'node:assert/strict';
import test from 'node:test';
import { loopbackFetch, recentPage } from './qa-diagnostics.js';

test('loopback failure records only stage, time and a known code without replaying writes', async () => {
  let calls = 0;
  for (const stage of ['prepare', 'submit'] as const) {
    const request = loopbackFetch(stage, async () => {
      calls++;
      throw Error('private request', { cause: { code: stage === 'prepare' ? 'ECONNRESET' : 'private code' } });
    });
    await assert.rejects(request('http://127.0.0.1/private', { method: 'POST' }), (e: Error) =>
      e.message.startsWith('loopback setup ' + stage + ' failed after ') &&
      /\d+ms/.test(e.message) && !e.message.includes('private') &&
      e.message.endsWith(stage === 'prepare' ? '(ECONNRESET)' : '(unknown transport error)'));
  }
  assert.equal(calls, 2);
  const denial = new Response(null, { status: 403 });
  assert.equal(await loopbackFetch('submit', async () => denial)('http://127.0.0.1'), denial);
});

test('history diagnostics distinguish delivery, list and range failures without echoing the response', () => {
  const page = { state: 'history', readOnly: true, history: 'recent:23', messages: 'private' };
  assert.throws(() => recentPage('first', { state: 'delivery_unknown' }, 20), /first failed \(delivery_unknown\)/);
  assert.throws(() => recentPage('first', { state: 'private' }, 20), /^Error: recent history first failed \(unexpected state\)$/);
  assert.throws(() => recentPage('previous', page, 3), /previous invalid list/);
  assert.throws(() => recentPage('outside', { ...page, messages: [{messageSeq:1,body:'private'}] }, 0),
    (e: Error) => e.message.includes('outside page size mismatch') && !e.message.includes('private'));
});
