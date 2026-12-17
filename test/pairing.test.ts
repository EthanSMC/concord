import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Use the shipped handlers and independently hold each request open so the
// intermediate feedback remains observable even on a fast test machine.
const html = readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
const handlers = html.slice(html.indexOf('const pairInput ='), html.indexOf("$('pairBtn').onclick"));

function pairing() {
  const events: Record<string, Function> = {};
  const field = { value: '', readOnly: false, oninput() {}, select() {}, focus() {}, setAttribute() {}, removeAttribute() {} };
  const form = {
    addEventListener(name: string, handler: Function) { events[name] = handler; },
    requestSubmit() { return events.submit({ preventDefault() {} }); },
  };
  const button = { disabled: false };
  const error = { textContent: '' };
  const progress = { textContent: '', setAttribute() {}, removeAttribute() {} };
  const elements: Record<string, object> = { pairForm: form, pairCode: field, pairSubmit: button,
    authError: error, pairProgress: progress };
  const checks: string[] = [], notifications: string[] = [];
  const response = Promise.withResolvers<Response>();
  const board = Promise.withResolvers<boolean>();
  const fetch = (_: string, options: RequestInit) => { checks.push(new Headers(options.headers).get('authorization')!); return response.promise; };
  const script = "const t=(en,zh)=>zh, state={board:{room:{name:'Demo'}}}, localStorage={setItem(){}};\n" + handlers;
  new Function('$', 'fetch', 'bootstrap', 'showToast', script)(
    (id: string) => elements[id], fetch, () => board.promise, (message: string) => notifications.push(message));
  return { field, form, button, error, progress, checks, notifications, response, board };
}

test('pairing auto-submits once, shows both phases and reports success after the room opens', async () => {
  const { field, form, button, progress, checks, notifications, response, board } = pairing();
  field.value = '12345';
  field.oninput();
  assert.equal(checks.length, 0);
  field.value = '１２３ ４５６';
  field.oninput();
  await form.requestSubmit();
  assert.deepEqual(checks, ['Pair 123456']);
  assert.ok(button.disabled && field.readOnly);
  assert.match(progress.textContent, /正在验证/);
  response.resolve(Response.json({ key: 'test-local' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.match(progress.textContent, /验证通过.*正在加载/);
  assert.equal(notifications.length, 0);
  board.resolve(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(notifications, ['已连接到「Demo」']);
  assert.equal(field.value, '');
  assert.equal(progress.textContent, '');
});

test('pairing distinguishes a wrong code, lockout, expiry, and slow board failure', async () => {
  for (const [data, pattern] of [
    [{ remaining: 3 }, /还可尝试 3 次/],
    [{ remaining: 0 }, /次数已用完/],
    [{ reason: 'expired' }, /已过期/],
    [{ key: 'test-local' }, /已配对.*刷新/],
  ] as const) {
    const { field, form, button, error, response, board, notifications } = pairing();
    field.value = '123456';
    response.resolve(Response.json(data, { status: 'key' in data ? 200 : 401 }));
    board.resolve(false);
    await form.requestSubmit();
    assert.match(error.textContent, pattern);
    assert.ok(!button.disabled && !field.readOnly);
    assert.equal(notifications.length, 0);
  }
});
