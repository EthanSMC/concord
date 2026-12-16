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
      hidden: true, value: '', selectionStart: 0, attrs: {}, children: Array.from({ length: 5 }, () => ({ scrollIntoView() {} })),
      setAttribute(key: string, value: string) { this.attrs[key] = value; },
      removeAttribute(key: string) { delete this.attrs[key]; },
      setSelectionRange(start: number) { this.selectionStart = start; },
      classList: { toggle() {} },
      addEventListener(type: string, handler: Function) { this[type] = handler; },
      focus() {},
    };
  }
  const keys = section("$('msgBodyInput').addEventListener('keydown'", "$('toggleDecisionFormBtn').addEventListener");
  const script = [
    "const composeInput = $('msgBodyInput'), t = (en,zh) => zh, icon = () => '', outbox = {revision:0};",
    "let composing=false, task=null, mentions=0; function closeMentions(){} function showMentions(){mentions++}",
    "function openTask(){task=composeInput.value} function updateComposer(){}",
    section('const messageTypes = {', 'function updateComposer()'),
    section('function setDraft(text', "$('recoverDraft').onclick"),
    keys,
    'return {slashQuery, messageTypes, suggestCommands, state:()=>({task,mentions,messageKind,slash})};',
  ].join('\n');
  const app = new Function('$', script)($);
  const input = $('msgBodyInput');
  const type = (text: string) => { input.value = text; input.selectionStart = text.length; app.suggestCommands(); };
  const key = (key: string, props = {}) => {
    let prevented = false;
    input.keydown({ key, preventDefault() { prevented = true; }, stopPropagation() {}, ...props });
    return prevented;
  };
  return { ...app, input, type, key, $ };
}

test('slash commands show Chinese names and English codes, support prefixes, Chinese IME and keyboard choice', () => {
  const { type, key, $, input, state, messageTypes } = composer();
  type('/');
  for (const item of Object.values<any>(messageTypes)) {
    assert.ok($('kindMenu').innerHTML.includes(item.name[1] + '<code>/' + item.code + '</code>'));
  }
  assert.equal(key('Enter', { isComposing: true }), false);
  assert.equal(key('Enter', { keyCode: 229 }), false);
  assert.equal(key('ArrowUp'), true);
  assert.equal(input.attrs['aria-activedescendant'], 'kind-blocker');
  assert.equal(key('Tab'), true);
  assert.equal(state().messageKind, 'blocker');
  assert.equal(input.value, '');
  assert.equal($('kindPopup').hidden, true);
  type('/q');
  assert.equal(key('Enter'), true);
  assert.equal(state().messageKind, 'question');
  type('／交接　@friend/dsh 继续');
  assert.equal(state().messageKind, 'handoff');
  assert.equal(input.value, '@friend/dsh 继续');
  assert.equal(state().mentions, 1);
  type('/MESSAGE hello');
  assert.equal(state().messageKind, 'update');
  assert.equal(input.value, 'hello');
  type('/提问');
  assert.equal(key('Escape'), true);
  assert.equal(state().slash, null);
  assert.equal(input.value, '/提问');
});

test('a task opens the form for review and ordinary slashes remain text', () => {
  const { type, key, input, state, slashQuery } = composer();
  for (const body of ['/tmp/file.ts', 'https://github.com/x/y', '@user/agent', '/other', 'hello /task', '/t hi', '//task']) {
    assert.equal(slashQuery(body), null, body);
  }
  type('/ta');
  assert.equal(key('Enter'), true);
  assert.equal(state().task, '');
  type('/任务 @agent/claude Fix this\nand test it');
  assert.equal(state().task, '@agent/claude Fix this\nand test it');
  assert.equal(state().messageKind, 'update');
  assert.equal(input.value, state().task);
  type('/task @alice/opencode Fix the typo');
  assert.equal(state().task, '@alice/opencode Fix the typo');
});
