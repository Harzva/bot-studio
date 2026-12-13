'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {
  SPACE_WORKSPACE_URI,
  buildSpaceWorkspaceHtml,
} = require('../src/cli-bridge-mcp-space-ui');
const mcpUi = require('../src/cli-bridge-mcp-ui');

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function makeNode(tag = 'div') {
  const node = {
    tagName: String(tag).toUpperCase(),
    id: '',
    className: '',
    textContent: '',
    innerHTML: '',
    value: '',
    hidden: false,
    disabled: false,
    children: [],
    attrs: {},
    events: {},
    style: { setProperty(key, value) { this[key] = value; } },
    setAttribute(key, value) {
      this.attrs[key] = String(value);
      if (key === 'id') this.id = String(value);
    },
    getAttribute(key) { return this.attrs[key] ?? null; },
    appendChild(child) {
      this.children.push(child);
      child.parentNode = this;
      return child;
    },
    removeChild(child) {
      this.children = this.children.filter(item => item !== child);
    },
    replaceChildren(...children) {
      this.children = [];
      children.forEach(child => this.appendChild(child));
    },
    contains(target) {
      return target === this || this.children.some(c => (typeof c.contains === 'function' ? c.contains(target) : c === target));
    },
    addEventListener(type, fn) { (this.events[type] ||= []).push(fn); },
    trigger(type, event = {}) { for (const fn of this.events[type] || []) fn({ target: this, ...event }); },
    click() { this.trigger('click'); },
    querySelectorAll(selector) { return findAll(this, item => selector === 'button' && item.tagName === 'BUTTON'); },
    focus() { this.focused = true; if (this.ownerDocument) this.ownerDocument.activeElement = this; },
  };
  return node;
}

function collectText(node) {
  if (!node) return '';
  return [node.textContent || '', ...(node.children || []).map(collectText)].filter(Boolean).join(' ');
}

function findAll(node, predicate, output = []) {
  if (!node) return output;
  if (predicate(node)) output.push(node);
  for (const child of node.children || []) findAll(child, predicate, output);
  return output;
}

function scriptOf(html) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match);
  return match[1];
}

function createSpaceHarness(options) {
  const html = buildSpaceWorkspaceHtml(options);
  const initialSkinMatch = html.match(/<html[^>]*data-skin="([^"]+)"/);
  const initialSkin = initialSkinMatch ? initialSkinMatch[1] : 'studio';
  const ids = [
    'space-surface', 'stream-bar', 'space-title', 'space-kind-pill', 'space-counts', 'space-desc',
    'sync-state', 'btn-skin-switch', 'btn-space-mode', 'btn-refresh', 'header-progress', 'header-progress-fill',
    'skin-menu', 'error-box', 'members-rail', 'tab-btn-thread', 'tab-count-thread', 'tab-btn-tasks',
    'tab-count-tasks', 'tab-btn-wiki', 'tab-count-wiki', 'panel-thread', 'thread-meta', 'btn-load-older',
    'thread-list', 'composer-input', 'composer-target', 'btn-post-msg', 'panel-tasks', 'task-list',
    'task-inspector', 'panel-wiki', 'wiki-search-input', 'btn-wiki-search', 'wiki-list', 'wiki-reader',
  ];
  const elements = Object.fromEntries(ids.map(id => [id, makeNode(id.includes('input') ? 'input' : id.startsWith('btn-') || id.startsWith('tab-btn-') ? 'button' : 'div')]));
  elements['skin-menu'].hidden = true;
  elements['btn-skin-switch'].setAttribute('aria-expanded', 'false');
  elements['panel-tasks'].hidden = true;
  elements['panel-wiki'].hidden = true;
  elements['task-inspector'].hidden = true;
  elements['wiki-reader'].hidden = true;
  for (const skinId of ['studio', 'kimi', 'rail', 'terminal']) {
    const optBtn = makeNode('button');
    optBtn.className = 'skin-option' + (skinId === initialSkin ? ' is-active' : '');
    optBtn.setAttribute('role', 'menuitemradio');
    optBtn.setAttribute('data-skin-option', skinId);
    optBtn.setAttribute('aria-checked', String(skinId === initialSkin));
    elements['skin-menu'].appendChild(optBtn);
  }
  const documentElement = makeNode('html');
  documentElement.setAttribute('data-skin', initialSkin);
  Object.assign(documentElement, { scrollWidth: 860, scrollHeight: 540, offsetWidth: 860, offsetHeight: 540 });
  const body = makeNode('body');
  Object.assign(body, { scrollWidth: 860, scrollHeight: 540, offsetWidth: 860, offsetHeight: 540 });
  const docListeners = {};
  const document = {
    documentElement,
    body,
    activeElement: null,
    getElementById: id => elements[id] || findAll(documentElement, n => n.id === id)[0] || findAll(elements['task-inspector'], n => n.id === id)[0] || null,
    createElement(tag) { const node = makeNode(tag); node.ownerDocument = document; return node; },
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
  };
  const listeners = [];
  const sent = [];
  const timers = [];
  const intervals = [];
  const resizeObservers = [];
  const parent = { postMessage(message) { sent.push(message); } };
  let clock = 100000;
  class FakeDate extends Date { static now() { return clock; } }
  const sandbox = {
    window: null,
    document,
    setTimeout(fn, delay) { const timer = { fn, delay, cleared: false }; timers.push(timer); return timer; },
    clearTimeout(timer) { if (timer) timer.cleared = true; },
    setInterval(fn, delay) { const timer = { fn, delay }; intervals.push(timer); return timer; },
    clearInterval() {},
    ResizeObserver: class {
      constructor(fn) { this.fn = fn; this.observed = []; resizeObservers.push(this); }
      observe(node) { this.observed.push(node); }
    },
    Map, Date: FakeDate, Number, String, Boolean, Array, Object, JSON, Promise, Error, Math, Uint8Array,
  };
  sandbox.window = {
    parent,
    addEventListener(type, fn) { if (type === 'message') listeners.push(fn); },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };
  vm.runInNewContext(scriptOf(html), sandbox, { filename: 'space-workspace-ui.js' });
  return {
    html, elements, listeners, docListeners, sent, timers, intervals, resizeObservers, document,
    nextClock(ms) { clock += ms; },
    emit(message, source = parent) { listeners[0]({ source, data: message }); },
    emitDocument(type, event = {}) { for (const fn of docListeners[type] || []) fn(event); },
    skinOptions() { return elements['skin-menu'].children; },
    flushSize() { for (const timer of timers.filter(item => item.delay === 40 && !item.cleared)) timer.fn(); },
  };
}

function emitToolResult(h, data, id) {
  h.emit({
    jsonrpc: '2.0',
    ...(id ? { id } : { method: 'ui/notifications/tool-result' }),
    ...(id ? { result: { structuredContent: data } } : { params: { structuredContent: data } }),
  });
}

test('space workspace HTML satisfies CSP, hygiene, unique IDs, 2026-12-06 rules and 4 skins', () => {
  assert.equal(SPACE_WORKSPACE_URI, 'ui://openbot/space-workspace');
  assert.equal(mcpUi.SPACE_WORKSPACE_URI, SPACE_WORKSPACE_URI);
  assert.equal(typeof mcpUi.buildSpaceWorkspaceHtml, 'function');

  assert.match(buildSpaceWorkspaceHtml(), /<html lang="zh-CN" data-skin="studio">/);
  assert.match(buildSpaceWorkspaceHtml({ initialSkin: 'invalid' }), /<html lang="zh-CN" data-skin="studio">/);

  for (const skin of ['studio', 'kimi', 'rail', 'terminal']) {
    const html = buildSpaceWorkspaceHtml({ initialSkin: skin });
    assert.match(html, new RegExp(`<html lang="zh-CN" data-skin="${skin}">`));
    assert.doesNotMatch(html, /https?:\/\//i);
    assert.doesNotMatch(html, /xmlns\s*=/i);
    assert.doesNotMatch(html, /[\u{1F300}-\u{1FAFF}]/u);
    assert.doesNotMatch(html, /<details|<summary/i, 'must not use <details> or <summary>');
    assert.match(html, /prefers-reduced-motion:\s*reduce/);
    assert.match(html, /ResizeObserver/);
    assert.match(html, /ui\/notifications\/size-changed/);
    assert.match(html, /ctx\.styles\.variables/);
    assert.match(html, /font-variant-numeric:\s*tabular-nums/);
    assert.match(html, /:root\[data-skin="kimi"\]/);
    assert.match(html, /:root\[data-skin="rail"\]/);
    assert.match(html, /:root\[data-skin="terminal"\]/);
    assert.match(html, /@media\s*\(max-width:\s*620px\)[\s\S]*\.composer-target\s*\{[^}]*flex:\s*0 0 auto;[^}]*height:\s*34px/);
    assert.match(html, /overflow-x:\s*hidden/);
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
    assert.equal(new Set(ids).size, ids.length, `duplicate DOM/SVG IDs found for skin ${skin}`);
    const sizes = [...html.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/gi)].map(match => Number(match[1]));
    assert.ok(sizes.every(size => size >= 11), `all CSS font-size must be >= 11px for skin ${skin}`);
    assert.doesNotThrow(() => new vm.Script(scriptOf(html)));
  }
});

test('space overview renders members, @mentions, tasks, wiki, and keeps XSS harmless', async () => {
  const h = createSpaceHarness();
  h.flushSize();
  assert.ok(h.sent.some(m => m.method === 'ui/notifications/size-changed' && m.params.width === 860));

  h.emit({
    jsonrpc: '2.0',
    method: 'ui/notifications/host-context-changed',
    params: { theme: 'dark', styles: { variables: { '--color-background-primary': '#0b0e14', '--color-text-primary': '#f2f4f8' } } },
  });
  assert.equal(h.document.documentElement.attrs['data-theme'], 'dark');
  assert.equal(h.document.documentElement.style['--bg'], '#0b0e14');

  emitToolResult(h, {
    view: 'overview',
    uiSkin: 'kimi',
    space: { id: 'sp-alpha', name: 'Alpha 研发空间', kind: 'org', description: '联调与代码评审', leaderBotId: 'b1', revision: 3 },
    members: [
      { id: 'b1', name: 'Lily', avatar: 'orbit', color: '#4169d8', role: 'leader', harness: 'dsh', model: 'deepseek-flash', running: true },
      { id: 'b2', name: 'Codex Bot', avatar: '', color: '#15713a', role: 'member', harness: 'appserver', agentId: 'codex', model: 'gpt-5', running: false },
    ],
    messages: [
      {
        seq: 1,
        id: 'm1',
        authorType: 'owner',
        authorId: 'owner',
        authorName: 'Owner',
        text: '请 [@Lily](#member:b1) 和 [@here](#here) 检查 `<script>window.__xss=1</script>` 问题',
        mentions: [{ kind: 'member', id: 'b1', label: 'Lily' }, { kind: 'here', id: 'here', label: 'here' }],
        createdAt: 100000,
      },
    ],
    nextSeq: 1,
    tasks: [
      {
        id: 't1',
        requestId: '1796c09c-4007-4626-a1b0-60e7f0d60fbf',
        botId: 'b1',
        botName: 'Lily',
        avatar: 'orbit',
        harness: 'dsh',
        model: 'deepseek-flash',
        status: 'running',
        createdAt: 100000,
        updatedAt: 101500,
        spaceId: 'sp-alpha',
        result: { text: '正在检查模块依赖' },
        activity: { toolCount: 2, stepCount: 1, phase: '工具调用', steps: [{ name: 'read_file', label: '读取源码', summary: 'main.js', status: 'completed', durationMs: 120 }] },
      },
    ],
    wiki: [
      { id: 'w1', title: 'Alpha 架构规范', revision: 2, updatedAt: 100000, excerpt: '包含核心接口约定', source: 'docs/arch.md' },
    ],
  });

  assert.equal(h.document.documentElement.getAttribute('data-skin'), 'kimi');
  assert.equal(h.elements['space-title'].textContent, 'Alpha 研发空间');
  assert.equal(h.elements['space-kind-pill'].textContent, '协作空间');
  assert.equal(h.elements['space-counts'].textContent, '2 位成员 · 1 执行中');

  const railText = collectText(h.elements['members-rail']);
  assert.match(railText, /Lily/);
  assert.match(railText, /Leader/);
  assert.equal(findAll(h.elements['members-rail'], n => String(n.innerHTML || '').includes('is-running')).length, 1);

  const threadText = collectText(h.elements['thread-list']);
  assert.match(threadText, /@Lily/);
  assert.match(threadText, /@here/);
  assert.match(threadText, /<script>window\.__xss=1<\/script>/);
  const mentionChips = findAll(h.elements['thread-list'], n => n.className === 'mention-chip');
  assert.equal(mentionChips.length, 2);
  assert.equal(findAll(h.elements['thread-list'], n => n.tagName === 'SCRIPT' || n.tagName === 'IMG').length, 0);

  // Switch to Tasks tab via ArrowRight and inspect task
  h.document.activeElement = h.elements['tab-btn-thread'];
  h.elements['tab-btn-thread'].trigger('keydown', { key: 'ArrowRight' });
  assert.equal(h.elements['tab-btn-tasks'].getAttribute('aria-selected'), 'true');
  assert.equal(h.elements['panel-tasks'].hidden, false);
  assert.equal(findAll(h.elements['task-list'], n => n.className === 'dot-cell').length, 30);

  const inspectBtn = findAll(h.elements['task-list'], n => n.tagName === 'BUTTON' && n.textContent === '查看详情')[0];
  assert.ok(inspectBtn);
  inspectBtn.trigger('click');
  assert.equal(h.elements['task-inspector'].hidden, false);
  assert.match(collectText(h.elements['task-inspector']), /读取源码/);

  const cancelBtn = h.document.getElementById('btn-cancel-task');
  assert.ok(cancelBtn);
  cancelBtn.trigger('click');
  const cancelRpc = h.sent.find(m => m.method === 'tools/call' && m.params.name === 'openbot_cancel');
  assert.ok(cancelRpc);
  assert.equal(cancelRpc.params.arguments.id, 't1');
  emitToolResult(h, { task: { id: 't1', status: 'canceled', updatedAt: 102000 } }, cancelRpc.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(collectText(h.elements['task-inspector']), /已取消/);

  // Switch to Wiki tab, search and read page
  h.elements['tab-btn-wiki'].trigger('click');
  assert.equal(h.elements['panel-wiki'].hidden, false);
  h.elements['wiki-search-input'].value = '架构';
  h.elements['btn-wiki-search'].trigger('click');
  const searchRpc = h.sent.findLast(m => m.method === 'tools/call' && m.params.name === 'openbot_space_knowledge_search');
  assert.equal(searchRpc.params.arguments.spaceId, 'sp-alpha');
  assert.equal(searchRpc.params.arguments.query, '架构');
  emitToolResult(h, { view: 'wiki', space: { id: 'sp-alpha', name: 'Alpha 研发空间', kind: 'org' }, query: '架构', pages: [{ id: 'w1', title: 'Alpha 架构规范', revision: 2, excerpt: '核心约定' }] }, searchRpc.id);
  await new Promise(resolve => setImmediate(resolve));

  const wikiBtn = findAll(h.elements['wiki-list'], n => n.tagName === 'BUTTON')[0];
  wikiBtn.trigger('click');
  const readRpc = h.sent.findLast(m => m.method === 'tools/call' && m.params.name === 'openbot_space_knowledge_read');
  assert.equal(readRpc.params.arguments.id, 'w1');
  emitToolResult(h, { view: 'wiki', page: { id: 'w1', title: 'Alpha 架构规范', body: '# 架构详情\n\n**关键结论**', revision: 2, source: 'docs/arch.md' } }, readRpc.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.elements['wiki-reader'].hidden, false);
  assert.match(collectText(h.elements['wiki-reader']), /架构详情/);
  assert.match(collectText(h.elements['wiki-reader']), /关键结论/);
});

test('space composer sends RFC4122 UUID v4 requestId, skin switcher syncs, and adaptive polling respects idle/active/typing', async () => {
  const h = createSpaceHarness();
  emitToolResult(h, {
    view: 'overview',
    space: { id: 'personal', name: '个人空间', kind: 'personal' },
    members: [{ id: 'b1', name: 'Lily', role: 'primary', running: false }],
    messages: [{ seq: 5, id: 'm5', authorType: 'bot', authorId: 'b1', authorName: 'Lily', text: '已就绪', mentions: [], createdAt: 100000 }],
    nextSeq: 5,
    tasks: [],
    wiki: [],
  });

  // Post message with targetBot
  h.elements['composer-target'].value = 'b1';
  h.elements['composer-input'].value = '请帮我跑一下单测';
  h.elements['btn-post-msg'].trigger('click');
  const postRpc = h.sent.findLast(m => m.method === 'tools/call' && m.params.name === 'openbot_space_post');
  assert.ok(postRpc);
  assert.equal(postRpc.params.arguments.spaceId, 'personal');
  assert.equal(postRpc.params.arguments.targetBot, 'b1');
  assert.equal(postRpc.params.arguments.text, '请帮我跑一下单测');
  assert.match(postRpc.params.arguments.requestId, UUID_V4_RE);
  emitToolResult(h, {
    view: 'messages',
    posted: { seq: 6, id: 'm6', authorType: 'owner', authorId: 'owner', authorName: 'Owner', text: '请帮我跑一下单测', mentions: [], createdAt: 100500 },
    nextSeq: 6,
  }, postRpc.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.elements['composer-input'].value, '');
  assert.equal(h.elements['tab-count-thread'].textContent, '2');

  // Typing pauses polling
  h.elements['composer-input'].trigger('focus');
  h.elements['composer-input'].trigger('input');
  h.nextClock(9000);
  h.intervals[0].fn();
  assert.equal(h.sent.filter(m => m.method === 'tools/call' && m.params.name === 'openbot_space_messages').length, 0);

  // Blur and wait beyond typing cooldown + idle 8000ms -> polls openbot_space_messages
  h.elements['composer-input'].trigger('blur');
  h.nextClock(9000);
  h.intervals[0].fn();
  const msgPolls = h.sent.filter(m => m.method === 'tools/call' && m.params.name === 'openbot_space_messages');
  assert.equal(msgPolls.length, 1);
  assert.equal(msgPolls[0].params.arguments.sinceSeq, 6);

  // In-flight poll is not duplicated
  h.nextClock(9000);
  h.intervals[0].fn();
  assert.equal(h.sent.filter(m => m.method === 'tools/call' && m.params.name === 'openbot_space_messages').length, 1);
  emitToolResult(h, { view: 'messages', messages: [], nextSeq: 6, hasMore: false }, msgPolls[0].id);
  await new Promise(resolve => setImmediate(resolve));

  // Active task triggers 2.4s overview polling
  emitToolResult(h, {
    view: 'tasks',
    tasks: [{ id: 't_run', botId: 'b1', botName: 'Lily', status: 'running', createdAt: 100000 }],
  });
  h.nextClock(2500);
  h.intervals[0].fn();
  const ovPolls = h.sent.filter(m => m.method === 'tools/call' && m.params.name === 'openbot_space_overview');
  assert.equal(ovPolls.length, 1);

  // Skin menu open/switch/Escape/outside-click
  h.elements['btn-skin-switch'].trigger('click');
  assert.equal(h.elements['skin-menu'].hidden, false);
  h.emitDocument('keydown', { key: 'Escape' });
  assert.equal(h.elements['skin-menu'].hidden, true);
  h.elements['btn-skin-switch'].trigger('click');
  const termOpt = h.skinOptions().find(n => n.getAttribute('data-skin-option') === 'terminal');
  termOpt.trigger('click');
  assert.equal(h.document.documentElement.getAttribute('data-skin'), 'terminal');
  const skinRpc = h.sent.findLast(m => m.method === 'tools/call' && m.params.name === 'openbot_ui_skin');
  assert.equal(skinRpc.params.arguments.skin, 'terminal');
});
