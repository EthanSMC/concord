import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
function section(a: string, b: string) {
  const start = html.indexOf(a);
  const end = html.indexOf(b, start);
  assert.ok(start >= 0 && end > start, 'Missing composer code ' + a);
  return html.slice(start, end);
}

// Use the production inline handlers with a minimal DOM. The dashboard also
// ships as a single offline file and must not import test/runtime dependencies.
function composer() {
  const controls: Record<string, any> = {};
  function $(id: string) {
    return controls[id] ||= {
      hidden: true, value: '', selectionStart: 0, selectionEnd: 0, attrs: {}, style: {},
      children: Array.from({ length: 5 }, () => ({ scrollIntoView() {}, setAttribute() {} })),
      querySelector() { return null; },
      setAttribute(key: string, value: string) { this.attrs[key] = value; },
      removeAttribute(key: string) { delete this.attrs[key]; },
      setSelectionRange(start: number, end = start) { this.selectionStart = start; this.selectionEnd = end; },
      setRangeText(text: string, start: number, end: number) {
        this.value = this.value.slice(0, start) + text + this.value.slice(end);
        this.setSelectionRange(start + text.length);
      },
      classList: { toggle() {}, contains() { return false; } },
      requestSubmit() { this.submit({ preventDefault() {} }); },
      addEventListener(type: string, handler: Function) { this[type] = handler; },
      focus() {},
    };
  }
  const script = [
    "const t = (en,zh) => zh, icon = () => '', matchMedia = ()=>({matches:false});",
    "const board = {members:[{id:'me',handle:'sam',agentTool:'human'}, {id:'a',handle:'dev/codex',agentTool:'codex',listening:true,listeningForMentions:true}],room:{repoUrl:'https://github.com/x/y'}, messages:[]};",
    "const state = {board}, localStorage = {getItem:()=>null}, currentRoom = '', inboxKey = ()=>'room';",
    "let lastDispatch, failed = false; const sent = [], toasts = [];",
    "const document = {activeElement: $('msgBodyInput')}, avatar = () => '', escapeHtml = String, availability = () => '';",
    "async function api(path, options) {sent.push({path, ...JSON.parse(options.body)}); if (failed) throw Error();return {message:{id:sent.length}}}",
    "const showToast = text=>toasts.push(text);",
    "function renderMessages(){} function latest(){} function scheduleRefresh(){}",
    section('function parseMentions(text, members)', 'function messageHtml('),
    section('function mentionQuery(value', 'function availability('),
    section('let mentionItems = []', 'const messageTypes = {'),
    section('function githubURL(value', 'function repoFromInput('),
    section('const messageTypes = {', 'function mention(handle)'),
    section("const composeInput = $('msgBodyInput')", "$('kindBtn').onclick"),
    section('const unsent = [];', "$('toggleDecisionFormBtn').addEventListener"),
    'return {slashQuery, messageTypes, chooseKind, board, sent, toasts, draft:()=>draftContent(composeInput.value),',
    '  prefer:id=>{localAgentId = id}, fail:()=>{failed = true}, settle:()=>outbox.queue, updateComposer};',
  ].join('\n');
  const app = new Function('$', script)($);
  const input = $('msgBodyInput');
  const type = (text: string) => {
    input.value = text;
    input.setSelectionRange(text.length);
    input.oninput({});
  };
  const key = (key: string, props = {}) => {
    let prevented = false;
    input.keydown({ key, preventDefault() { prevented = true; }, stopPropagation() {}, ...props });
    return prevented;
  };
  return { ...app, input, type, key, $ };
}

test('slash and Tab complete the selected code without sending or interfering with IME and focus shortcuts', () => {
  const { type, key, $, input, draft, sent, messageTypes } = composer();
  type('/');
  for (const item of Object.values<any>(messageTypes)) {
    assert.ok($('kindMenu').innerHTML.includes(item.name[1] + '<code>/' + item.code + '</code>'));
  }
  for (const props of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
    assert.equal(key('Tab', props), false);
  }
  assert.equal(key('Enter', { isComposing: true }), false);
  assert.equal(key('ArrowUp'), true);
  assert.equal(input.attrs['aria-activedescendant'], 'kind-blocker');
  assert.equal(key('Tab'), true);
  assert.equal(input.value, '/blocker ');
  assert.equal(draft().kind, 'blocker');
  assert.equal($('kindPopup').hidden, true);
  assert.equal(key('Tab'), false);
  for (const prefix of ['/ta', '/TASK', '／任', '/任务']) {
    type(prefix);
    assert.equal(key('Tab'), true);
    assert.equal(input.value, '/task ');
    assert.equal(input.selectionStart, 6);
    assert.equal($('sendBtn').disabled, true);
    assert.equal(key('Enter'), true);
  }
  assert.equal(sent.length, 0);
  type('/q');
  assert.equal(key('Enter'), true);
  assert.equal(input.value, '/question ');
  type('／交接　@friend/dsh 继续');
  assert.deepEqual(draft(), { kind: 'handoff', body: '@friend/dsh 继续' });
  type('/MESSAGE hello');
  assert.deepEqual(draft(), { kind: 'update', body: 'hello' });
  type('/提问');
  assert.equal(key('Escape'), true);
  assert.equal(key('Tab'), false);
  assert.equal(input.value, '/提问');
});

test('ordinary slashes stay literal and editing a command preserves the text after the caret', async () => {
  const { type, key, input, slashQuery, sent, settle } = composer();
  for (const body of ['/tmp/file.ts', 'https://github.com/x/y', '@user/agent', '/other', 'hello /task', '/t hi', '//task']) {
    assert.equal(slashQuery(body), null, body);
  }
  type('/q keep me');
  input.setSelectionRange(2);
  input.onclick();
  assert.equal(key('Tab'), true);
  assert.equal(input.value, '/question keep me');
  assert.equal(input.selectionStart, '/question '.length);
  key('Enter');
  await settle();
  assert.equal(sent[0].path, '/api/messages');
  assert.equal(sent[0].body, 'keep me');
  assert.equal(sent[0].kind, 'question');
});

test('one menu and inline /task send exactly one assignment with only a goal, then reset to chat', async () => {
  assert.doesNotMatch(html, /id="(?:taskBtn|taskModal)"/);
  const { type, key, input, draft, sent, settle, chooseKind, $ } = composer();
  type('修复输入框');
  chooseKind('task');
  assert.equal(input.value, '修复输入框');
  assert.equal(draft().kind, 'task');
  assert.equal($('mentionLabel').textContent, 'dev/codex');
  key('Enter');
  assert.equal(input.value, '');
  assert.equal(draft().kind, 'update');
  await settle();
  assert.deepEqual(sent, [{
    path: '/api/tasks', fromHandle: '房主', to: 'dev/codex', recipientId: 'a',
    task: '修复输入框', repoUrl: 'https://github.com/x/y',
  }]);
  type('/task 修复输入框');
  key('Enter');
  type('下一条消息');
  await settle();
  assert.equal(sent[1].task, '修复输入框');
  assert.equal(input.value, '下一条消息');
  key('Enter');
  await settle();
  assert.equal(sent[2].path, '/api/messages');
  assert.equal(sent[2].body, '下一条消息');
});

test('the linked agent is preferred, explicit @ works in either order and ambiguous tasks never broadcast', async () => {
  const { type, key, input, board, prefer, sent, settle, $, updateComposer } = composer();
  board.members.push({ id: 'b', handle: 'b/opencode', agentTool: 'opencode', listening: true, listeningForMentions: true });
  for (const invalid of ['/task 无指定', '/task @all 修复', '/task @sam 修复', '/task @unknown 修复',
    '/task 修复 @', '/task 修复 @typo', '/task @dev/codex 修复 @lin',
    '/task @dev/codex @b/opencode 修复', '@dev/codex /task ', '/task @dev/codex ' + 'x'.repeat(2001)]) {
    type(invalid);
    assert.equal($('sendBtn').disabled, true, invalid);
    key('Enter');
    await settle();
  }
  assert.equal(sent.length, 0);
  prefer(null);
  board.members[2].listening = false;
  type('/task 身份加载中');
  assert.equal($('sendBtn').disabled, true);
  prefer('b');
  type('/task 优化体验');
  assert.equal($('mentionLabel').textContent, 'b/opencode');
  key('Enter');
  type('@dev/codex /ta');
  key('Tab');
  assert.equal(input.value, '@dev/codex /task ');
  type(input.value + '修复\n并测试');
  key('Enter');
  type('/任务 @dev/codex 修复');
  key('Enter');
  await settle();
  assert.deepEqual(sent.map((s: any) => [s.recipientId, s.task]), [['b', '优化体验'], ['a', '修复\n并测试'], ['a', '修复']]);
  type('/task 保留目标');
  board.members.pop();
  updateComposer();
  assert.equal($('sendBtn').disabled, true);
  type('/task @dev/codex 仍需仓库');
  board.room.repoUrl = '';
  updateComposer();
  assert.equal($('sendBtn').disabled, true);
});

test('choosing an agent leaves the goal intact and Escape does not disturb the draft', async () => {
  const { type, key, $, input, board, sent, settle } = composer();
  board.members.push({ id: 'b', handle: 'b/opencode', agentTool: 'opencode' });
  type('/task 保留原文');
  $('mentionBtn').onclick();
  assert.doesNotMatch($('mentionMenu').innerHTML, /@all|@sam/);
  assert.equal(key('Escape'), true);
  assert.equal(input.value, '/task 保留原文');
  $('mentionBtn').onclick();
  key('ArrowDown');
  key('Tab');
  assert.equal($('mentionLabel').textContent, 'b/opencode');
  assert.equal(input.value, '/task 保留原文');
  key('Enter');
  await settle();
  assert.equal(sent[0].recipientId, 'b');
  type('/task @typo 修复');
  assert.equal($('sendBtn').disabled, true);
  $('mentionBtn').onclick();
  key('Tab');
  assert.equal(input.value, '/task @dev/codex 修复');
  assert.equal(input.selectionStart, input.value.length);
  type('/task @b');
  key('Tab');
  assert.equal(input.value, '/task @b/opencode ');
});

test('a failed task keeps its original text and recipient without replacing a new draft', async () => {
  const { type, key, input, fail, settle, draft, $ } = composer();
  fail();
  type('/task 修复');
  key('Enter');
  await settle();
  assert.equal(input.value, '/task 修复');
  assert.equal(draft().kind, 'task');
  key('Enter');
  type('新的聊天内容');
  await settle();
  assert.equal(input.value, '新的聊天内容');
  assert.equal($('recoverDraft').hidden, false);
  $('recoverDraft').onclick();
  assert.equal(input.value, '/task 修复');
  assert.equal($('mentionLabel').textContent, 'dev/codex');
});

test('new and historical task replies keep Git references in details and preserve the chat view', async () => {
  const controls: Record<string, any> = {};
  const $ = (id: string) => controls[id] ||= {
    value: '', innerHTML: '', querySelectorAll: () => [], classList: { contains: () => false },
  };
  const branch = 'codex/concord-123abc-5', commit = '123abc456def';
  const common = { createdAt: '2026-01-01T00:00:00Z', fromHandle: 'dev', relatedScopes: ['form.ts'] };
  const message = { ...common, id: 'goal', fromHandle: 'Alex', toHandle: 'dev', kind: 'assignment', body: 'Keep drafts' };
  const start = { ...common, id: 'start', kind: 'task_working', replyTo: 'goal', body: branch };
  const done = { ...common, id: 'done', kind: 'task_done', replyTo: 'goal',
    body: '测试通过 · 本地提交 ' + commit + ' · ' + branch + ' · 未推送' };
  const script = [
    "const t=(en,zh)=>zh, chinese=true, icon=()=>'', avatar=()=>'', mine=()=>false, isRelease=()=>false;",
    "const mentionedMe=()=>false, clockTime=()=>'', latest=()=>{}, messageTypes={question:{name:[]},handoff:{name:[]},blocker:{name:[]}};",
    "const state={key:'one',board:{members:[],room:{id:'r'},messages:[card.message, ...card.updates]}};",
    "let activePane='chatView', lastDispatch, lastMessage, feedSignature, opened, pages=0;",
    "const openDialog=id=>{opened=id}, showToast=msg=>{throw Error(msg)};",
    "async function api(){ pages++; if (switchRooms) state.key='other'; return pages===1?{tasks:[],before:2}:{tasks:[card]}; }",
    section('function escapeHtml(str)', 'function showToast('),
    section('function messageHtml(', 'function mentionQuery('),
    section('function renderMessages()', 'function groupClaims('),
    section('const stages = {', " $('taskFilter').onchange"),
    "renderMessages(); return loadTasks('goal').then(()=>({activePane,opened,pages}));",
  ].join('\n');
  const render = new Function('$', 'card', 'switchRooms', script);
  const legacy = { seq: 5, message, updates: [start, done], status: 'task_done' };
  const current = { ...legacy, updates: [
    { ...start, body: '收到，我来处理。', taskDetails: { branch } },
    { ...done, body: '保存失败时会保留草稿。\n测试通过，已在本地提交。', taskDetails: { branch, commit } },
  ] };
  for (const card of [legacy, current]) {
    assert.deepEqual(await render($, card, false), { activePane: 'chatView', opened: 'taskDetailModal', pages: 2 });
    const chat = $('messageFeed').innerHTML;
    assert.doesNotMatch(chat, /codex\/concord|123abc456def|form\.ts/);
    assert.match(chat, /收到，我来处理/);
    assert.match(chat, /查看任务详情/);
    assert.equal(chat.split('测试通过').length, 2);
    for (const value of [branch, commit, 'form.ts']) assert.ok($('taskInfo').innerHTML.includes(value));
  }
  assert.match($('messageFeed').innerHTML, /保存失败时会保留草稿/);
  assert.equal((await render($, current, true)).opened, undefined);
});
