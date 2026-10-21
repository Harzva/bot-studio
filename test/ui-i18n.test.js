'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const root = path.resolve(__dirname, '..');

// A small authored tree, not an HTML renderer. Reads on unmarked content are
// observable, so a future whole-document text replacement cannot pass unnoticed.
class Element {
  constructor(attributes = {}, text = '', children = []) {
    this.attributes = new Map(Object.entries(attributes));
    this.content = text;
    this.children = children;
    this.textReads = 0;
    this.value = '';
  }
  get textContent() { this.textReads++; return this.content + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this.content = String(value); this.children = []; }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  matches(selector) {
    const names = Array.from(selector.matchAll(/\[([^\]]+)\]/g), match => match[1]);
    assert.ok(names.length, 'authored localization must select explicit attributes');
    return names.every(name => this.attributes.has(name));
  }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [ ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector) ]);
  }
}

function browser({ navigatorLanguage = 'zh-CN', query = '', element = new Element() } = {}) {
  const document = { documentElement: element, querySelectorAll: selector => element.querySelectorAll(selector) };
  const window = { navigator: { language: navigatorLanguage }, location: { search: query }, document };
  const context = vm.createContext({ window, URLSearchParams, Intl, Date, Promise });
  return { window, context, document };
}

function run(b, file) {
  const filename = path.join(root, file);
  vm.runInContext(fs.readFileSync(filename, 'utf8'), b.context, { filename });
}

function preload(b, language) {
  const calls = [];
  const ipc = new EventEmitter();
  ipc.invoke = (...args) => { calls.push(args); return Promise.resolve({ activeLanguage: 'zh-CN' }); };
  b.context.process = { platform: 'darwin', argv: ['owned-electron', '--openbot-ui-language=' + language] };
  b.context.require = name => {
    assert.equal(name, 'electron');
    return { ipcRenderer: ipc, contextBridge: { exposeInMainWorld: (name, value) => { b.window[name] = value; } } };
  };
  run(b, 'preload.js');
  return calls;
}

test('the actual preload boot language is synchronous before feature metadata, even when navigator and query disagree', async () => {
  const b = browser({ navigatorLanguage: 'zh-CN', query: '?uiLanguage=zh-CN' });
  const calls = preload(b, 'en');
  run(b, 'renderer/openbot-i18n.js');
  run(b, 'renderer/openbot-presence.js');
  // Presence constructs its labels at module load, before awaiting readiness.
  assert.equal(b.window.OpenBotPresence.labels.thinking, 'Thinking');
  assert.equal(b.window.OpenBotI18n.locale, 'en');
  assert.equal(b.document.documentElement.lang, 'en');
  assert.equal(calls.length, 0, 'boot must not race an asynchronous appearance request');
  await b.window.OpenBotI18n.ready;
});

test('a Chinese boot selection also overrides an English navigator and auxiliary query', () => {
  const b = browser({ navigatorLanguage: 'en-US', query: '?uiLanguage=en' });
  preload(b, 'zh-CN');
  run(b, 'renderer/openbot-i18n.js');
  assert.equal(b.window.OpenBotI18n.locale, 'zh-CN');
  assert.equal(b.window.OpenBotI18n.t('保存', 'Save'), '保存');
});

test('auxiliary query locales accept only supported exact values and otherwise use the browser language', () => {
  for (const [query, expected] of [
    ['?uiLanguage=en', 'en'], ['?uiLanguage=zh-CN', 'zh-CN'],
    ['?uiLanguage=en-US', 'zh-CN'], ['?uiLanguage=EN', 'zh-CN'],
    ['?uiLanguage=%22%3E%3Cscript%3E', 'zh-CN'], ['?uiLanguage=', 'zh-CN']
  ]) {
    const b = browser({ query });
    run(b, 'renderer/openbot-i18n.js');
    assert.equal(b.window.OpenBotI18n.locale, expected, query);
  }
  const b = browser({ navigatorLanguage: 'fr-FR' });
  run(b, 'renderer/openbot-i18n.js');
  assert.equal(b.window.OpenBotI18n.locale, 'en');
});

test('explicit authored localization updates UI copy and attributes without reading or rewriting Chinese user content', () => {
  const label = new Element({ 'data-i18n-zh': '设置', 'data-i18n-en': 'Settings' }, '设置');
  const input = new Element({ 'data-i18n-placeholder-zh': '输入名称', 'data-i18n-placeholder-en': 'Enter a name',
    'data-i18n-title-zh': '机器人名称', 'data-i18n-title-en': 'Bot name',
    'data-i18n-aria-label-zh': '编辑名称', 'data-i18n-aria-label-en': 'Edit name' });
  input.value = '我的机器人';
  const bot = new Element({ id: 'bot-name' }, '设置');
  const chat = new Element({ class: 'msg user' }, '保存中文对话，名字是设置。');
  const memory = new Element({ id: 'memory' }, '长期记忆：保留原文');
  const file = new Element({ id: 'file-name' }, '设置说明.md');
  const element = new Element({}, '', [label, input, bot, chat, memory, file]);
  const b = browser({ query: '?uiLanguage=en', element });
  run(b, 'renderer/openbot-i18n.js');
  b.window.OpenBotI18n.localize(b.document);
  assert.equal(label.textContent, 'Settings');
  assert.equal(input.getAttribute('placeholder'), 'Enter a name');
  assert.equal(input.getAttribute('title'), 'Bot name');
  assert.equal(input.getAttribute('aria-label'), 'Edit name');
  assert.equal(input.value, '我的机器人');
  for (const node of [bot, chat, memory, file]) assert.equal(node.textReads, 0, 'unmarked user text must not be inspected');
  assert.equal(bot.content, '设置');
  assert.equal(chat.content, '保存中文对话，名字是设置。');
  assert.equal(memory.content, '长期记忆：保留原文');
  assert.equal(file.content, '设置说明.md');
  assert.equal(b.window.OpenBotI18n.t('你好，{name}', 'Hello, {name}', { name: '设置' }), 'Hello, 设置');
});

test('localizing an explicit subtree includes its authored root and leaves siblings alone', () => {
  const target = new Element({ 'data-i18n-zh': '打开', 'data-i18n-en': 'Open' }, '打开');
  const sibling = new Element({ 'data-i18n-zh': '关闭', 'data-i18n-en': 'Close' }, '关闭');
  const b = browser({ query: '?uiLanguage=en', element: new Element({}, '', [target, sibling]) });
  run(b, 'renderer/openbot-i18n.js');
  b.window.OpenBotI18n.localize(target);
  assert.equal(target.content, 'Open');
  assert.equal(sibling.content, '关闭');
});

test('date and number formatting use the resolved UI locale rather than the Chinese navigator locale', () => {
  const b = browser({ navigatorLanguage: 'zh-CN', query: '?uiLanguage=en' });
  run(b, 'renderer/openbot-i18n.js');
  const i18n = b.window.OpenBotI18n;
  assert.equal(i18n.date('2026-10-20T00:00:00Z', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' }), 'October 20, 2026');
  assert.match(i18n.number(80, { style: 'unit', unit: 'kilometer-per-hour', unitDisplay: 'long' }), /kilometers per hour/);
});

test('legacy asynchronous readiness uses the running language rather than a selection waiting for restart', async () => {
  const b = browser();
  let resolveAppearance;
  b.window.grokbot = { getAppearance: () => new Promise(resolve => { resolveAppearance = resolve; }) };
  run(b, 'renderer/openbot-i18n.js');
  resolveAppearance({ activeLanguage: 'en', effectiveLanguage: 'zh-CN' });
  await b.window.OpenBotI18n.ready;
  assert.equal(b.window.OpenBotI18n.locale, 'en');
});
