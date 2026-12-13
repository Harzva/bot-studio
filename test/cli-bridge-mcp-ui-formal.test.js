'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {
  MCP_UI_SKINS,
  normalizeUiSkin,
  buildBotDirectoryHtml,
  buildTaskStatusHtml,
} = require('../src/cli-bridge-mcp-ui');
const { buildAvatarAssets, toSymbol } = require('../src/cli-bridge-mcp-avatars');

function makeNode(tag = 'div') {
  const node = {
    tagName: String(tag).toUpperCase(),
    className: '',
    textContent: '',
    innerHTML: '',
    value: '',
    checked: false,
    hidden: false,
    disabled: false,
    children: [],
    attrs: {},
    events: {},
    style: { setProperty(key, value) { this[key] = value; } },
    setAttribute(key, value) { this.attrs[key] = String(value); },
    getAttribute(key) { return this.attrs[key] ?? null; },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) { this.children = this.children.filter(item => item !== child); },
    replaceChildren(...children) { this.children = []; children.forEach(child => this.appendChild(child)); },
    contains(target) { return target === this || this.children.some(child => (typeof child.contains === 'function' ? child.contains(target) : child === target)); },
    addEventListener(type, fn) { (this.events[type] ||= []).push(fn); },
    trigger(type, event = {}) { for (const fn of this.events[type] || []) fn({ target: this, ...event }); },
    querySelectorAll(selector) { return findAll(this, item => selector === 'button' && item.tagName === 'BUTTON'); },
    focus() { this.focused = true; if (this.ownerDocument) this.ownerDocument.activeElement = this; },
    select() { this.selected = true; },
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

function avatarMarkup(card) {
  return findAll(card, node => typeof node.innerHTML === 'string' && node.innerHTML.includes('data-avatar-key='))
    .map(node => node.innerHTML).join('');
}

function scriptOf(html) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match);
  return match[1];
}

function harness(kind, options) {
  const html = kind === 'task' ? buildTaskStatusHtml(options) : buildBotDirectoryHtml(options);
  const initialSkinMatch = html.match(/<html[^>]*data-skin="([^"]+)"/);
  const initialSkin = initialSkinMatch ? initialSkinMatch[1] : 'studio';
  const taskIds = ['task-container', 'status-note', 'error-box', 'btn-skin-switch', 'skin-menu', 'btn-view-mode', 'btn-history', 'btn-show-all', 'btn-refresh', 'btn-cancel', 'stream-bar', 'header-progress', 'header-progress-fill', 'overall-timer', 'sync-state'];
  const directoryIds = ['bot-grid', 'summary-line', 'error-box', 'btn-skin-switch', 'skin-menu', 'search-input', 'filter-dispatchable', 'filter-all', 'filter-agent', 'btn-dir-mode', 'btn-refresh', 'btn-more', 'directory-filters'];
  const elements = Object.fromEntries((kind === 'task' ? taskIds : directoryIds).map(id => [id, makeNode()]));
  elements['skin-menu'].hidden = true;
  elements['btn-skin-switch'].setAttribute('aria-expanded', 'false');
  for (const skinId of ['studio', 'kimi', 'rail', 'terminal']) {
    const optBtn = makeNode('button');
    optBtn.className = 'skin-option' + (skinId === initialSkin ? ' is-active' : '');
    optBtn.setAttribute('role', 'menuitemradio');
    optBtn.setAttribute('data-skin-option', skinId);
    optBtn.setAttribute('aria-checked', String(skinId === initialSkin));
    elements['skin-menu'].appendChild(optBtn);
  }
  if (kind === 'directory') {
    const label = makeNode('label');
    label.className = 'segment toggle-label';
    label.appendChild(elements['filter-dispatchable']);
  }
  const documentElement = makeNode('html');
  documentElement.setAttribute('data-skin', initialSkin);
  Object.assign(documentElement, { scrollWidth: 720, scrollHeight: 480, offsetWidth: 720, offsetHeight: 480 });
  const body = makeNode('body');
  Object.assign(body, { scrollWidth: 720, scrollHeight: 480, offsetWidth: 720, offsetHeight: 480 });
  const docListeners = {};
  const document = {
    documentElement,
    body,
    activeElement: null,
    getElementById: id => elements[id] || null,
    createElement(tag) { const node = makeNode(tag); node.ownerDocument = document; return node; },
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    execCommand: () => true,
  };
  const listeners = [];
  const sent = [];
  const timers = [];
  const intervals = [];
  const resizeObservers = [];
  const parent = { postMessage(message) { sent.push(message); } };
  let clock = 100000;
  class FakeDate extends Date { static now() { return clock; } }
  const copied = [];
  const sandbox = {
    window: null,
    document,
    navigator: { clipboard: { writeText(text) { copied.push(text); return Promise.resolve(); } } },
    setTimeout(fn, delay) { const timer = { fn, delay, cleared: false }; timers.push(timer); return timer; },
    clearTimeout(timer) { if (timer) timer.cleared = true; },
    setInterval(fn, delay) { const timer = { fn, delay }; intervals.push(timer); return timer; },
    clearInterval() {},
    ResizeObserver: class {
      constructor(fn) { this.fn = fn; this.observed = []; resizeObservers.push(this); }
      observe(node) { this.observed.push(node); }
    },
    Map, Date: FakeDate, Number, String, Boolean, Array, Object, JSON, Promise, Error, Math,
  };
  sandbox.window = {
    parent,
    addEventListener(type, fn) { if (type === 'message') listeners.push(fn); },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };
  vm.runInNewContext(scriptOf(html), sandbox, { filename: `${kind}-formal-ui.js` });
  return {
    html, elements, listeners, docListeners, sent, timers, intervals, resizeObservers, copied, document,
    nextClock(ms) { clock += ms; },
    emit(message, source = parent) { listeners[0]({ source, data: message }); },
    emitDocument(type, event = {}) { for (const fn of docListeners[type] || []) fn(event); },
    skinOptions() { return elements['skin-menu'].children; },
    flushSize() { for (const timer of timers.filter(item => item.delay === 40 && !item.cleared)) timer.fn(); },
  };
}

function toolResult(h, data, id) {
  h.emit({ jsonrpc: '2.0', ...(id ? { id } : { method: 'ui/notifications/tool-result' }), ...(id ? { result: { structuredContent: data } } : { params: { structuredContent: data } }) });
}

test('formal MCP HTML is self-contained, namespaced, motion-safe and syntactically valid', () => {
  const assets = buildAvatarAssets();
  for (const key of ['codex', 'kimi', 'claude', 'agy', 'dsh', 'qwen', 'grok', 'character-sprout', 'character-mochi', 'studio-studio-b']) {
    assert.ok(assets.keys.includes(key), `missing local avatar ${key}`);
  }
  assert.equal(assets.keys.filter(key => !key.startsWith('character-') && !key.startsWith('studio-')).length, 20);
  const symbol = toSymbol('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><linearGradient id="paint"><stop stop-color="#fff"/></linearGradient><path fill="url(#paint)" d="M0 0h24v24z"/></svg>', 'Repeated Key');
  assert.match(symbol, /id="ob-repeated-key-paint"/);
  assert.match(symbol, /fill="url\(#ob-repeated-key-paint\)"/);
  assert.doesNotMatch(symbol, /xmlns|https?:\/\//i);

  for (const html of [buildBotDirectoryHtml(), buildTaskStatusHtml()]) {
    assert.doesNotMatch(html, /https?:\/\//i);
    assert.doesNotMatch(html, /xmlns\s*=/i);
    assert.doesNotMatch(html, /[\u{1F300}-\u{1FAFF}]/u);
    assert.match(html, /prefers-reduced-motion:\s*reduce/);
    assert.match(html, /ResizeObserver/);
    assert.match(html, /ui\/notifications\/size-changed/);
    assert.match(html, /ctx\.styles\.variables/);
    assert.match(html, /font-variant-numeric:\s*tabular-nums/);
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
    assert.equal(new Set(ids).size, ids.length, 'all inline SVG and DOM IDs must be unique');
    const sizes = [...html.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/gi)].map(match => Number(match[1]));
    assert.ok(sizes.every(size => size >= 11));
    assert.doesNotThrow(() => new vm.Script(scriptOf(html)));
  }
});

test('task UI renders from tool-input, merges parallel recentTasks and throttles polling', async () => {
  const h = harness('task');
  assert.equal(h.listeners.length, 1);
  h.flushSize();
  assert.ok(h.sent.some(message => message.method === 'ui/notifications/size-changed' && message.params.width === 720 && message.params.height === 480));
  assert.equal(h.resizeObservers.length, 1);
  assert.equal(h.resizeObservers[0].observed.length, 2);

  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: {
    theme: 'dark',
    styles: { variables: { '--color-background-primary': '#101018', '--color-text-primary': '#f4f4f8', '--host-custom': '17px' } },
  } });
  assert.equal(h.document.documentElement.attrs['data-theme'], 'dark');
  assert.equal(h.document.documentElement.style['--bg'], '#101018');
  assert.equal(h.document.documentElement.style['--text'], '#f4f4f8');
  assert.equal(h.document.documentElement.style['--host-custom'], '17px');

  const requestId = '1796c09c-4007-4626-a1b0-60e7f0d60fbf';
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: {
    name: 'openbot_dispatch', arguments: { bot: 'Codex Bot', text: '重构并行卡片', requestId },
  } });
  assert.equal(h.elements['stream-bar'].hidden, false, 'progress starts before tool-result');
  assert.match(collectText(h.elements['task-container']), /Codex Bot/);
  assert.match(collectText(h.elements['task-container']), /排队中/);
  assert.match(collectText(h.elements['task-container']), /已受理/);
  assert.ok(findAll(h.elements['task-container'], node => node.className.includes('progress-ring active')).length > 0);
  assert.equal(h.elements['overall-timer'].hidden, false);
  const timerBefore = h.elements['overall-timer'].textContent;
  h.nextClock(100);
  h.intervals[0].fn();
  assert.notEqual(h.elements['overall-timer'].textContent, timerBefore);

  toolResult(h, { recentTasks: [
    { id: 'clitask_a', requestId, botName: 'Codex Bot', agentId: 'agent-openai', harness: 'appserver', status: 'running', createdAt: 100000, result: { text: '正在重构' } },
    { id: 'clitask_b', botName: 'GitOpsBot', botId: 'grok-gitopsbot', harness: 'dsh', status: 'completed', createdAt: 100000, updatedAt: 103600, result: { text: '构建已核验' } },
  ] });
  const grid = h.elements['task-container'].children[0];
  assert.equal(grid.children.length, 2);
  assert.doesNotMatch(grid.className, /single/);
  assert.match(h.elements['status-note'].textContent, /多 Bot 协同执行/);
  assert.match(avatarMarkup(grid.children[0]), /data-avatar-key="codex"/);
  assert.match(avatarMarkup(grid.children[1]), /data-avatar-key="character-sprout"/);
  assert.match(avatarMarkup(grid.children[1]), /executor-badge/);
  assert.doesNotMatch(collectText(grid), /clitask_a|1796c09c/, 'technical IDs stay outside card summaries');

  grid.children[0].children[0].trigger('click');
  assert.equal(h.elements['btn-cancel'].disabled, false);
  h.nextClock(2000);
  h.intervals[0].fn();
  const polls = h.sent.filter(message => message.method === 'tools/call' && message.params.name === 'openbot_task');
  assert.equal(polls.length, 1, 'only the active task is polled');
  assert.equal(polls[0].params.arguments.id, 'clitask_a');
  h.nextClock(5000);
  h.intervals[0].fn();
  assert.equal(h.sent.filter(message => message.method === 'tools/call' && message.params.name === 'openbot_task').length, 1, 'in-flight poll is not duplicated');

  toolResult(h, { task: { id: 'clitask_a', requestId, botName: 'Codex Bot', status: 'running', createdAt: 100000, result: { text: '仍在执行' } } }, polls[0].id);
  await new Promise(resolve => setImmediate(resolve));
  const drawer = h.elements['task-container'].children[1];
  const outputTab = findAll(drawer, node => node.textContent === '输出预览' && node.tagName === 'BUTTON')[0];
  h.document.activeElement = outputTab;
  outputTab.trigger('click');
  const restoredOutputTab = findAll(h.elements['task-container'].children[1], node => node.textContent === '输出预览' && node.tagName === 'BUTTON')[0];
  assert.equal(restoredOutputTab.focused, true, 'tab focus survives the redraw');
  assert.match(collectText(h.elements['task-container'].children[1]), /仍在执行/);
  const copyButton = findAll(h.elements['task-container'].children[1], node => node.textContent === '复制' && node.tagName === 'BUTTON')[0];
  copyButton.trigger('click');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.copied[0], '仍在执行');

  h.elements['btn-cancel'].trigger('click');
  const cancel = h.sent.find(message => message.method === 'tools/call' && message.params.name === 'openbot_cancel');
  assert.ok(cancel);
  assert.equal(cancel.params.arguments.id, 'clitask_a');
});

test('directory exposes formal cards, Agent filtering and official/custom local avatars', async () => {
  const h = harness('directory');
  h.elements['btn-more'].trigger('click');
  const request = h.sent.findLast(message => message.method === 'tools/call');
  assert.equal(request.params.arguments.all, true);
  assert.equal(request.params.arguments.compact, true);
  toolResult(h, { lookup: { all: true }, bots: [
    { id: 'native-codex', name: 'Codex Bot', agentId: 'codex', available: true, textAvailable: false, workspaceAvailable: true },
    { id: 'kimi-bot', name: 'Kimi Code Bot', agentId: 'kimi', available: true, textAvailable: true },
    { id: 'custom-gitops', name: 'GitOpsBot', harness: 'dsh', available: true, textAvailable: true },
    { id: 'custom-mika', name: '米卡', harness: 'dsh', available: true, textAvailable: true },
  ] }, request.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.elements['bot-grid'].children.length, 4);
  const cards = h.elements['bot-grid'].children;
  assert.match(avatarMarkup(cards[0]), /data-avatar-key="codex"/);
  assert.match(avatarMarkup(cards[1]), /data-avatar-key="kimi"/);
  assert.match(avatarMarkup(cards[2]), /data-avatar-key="character-sprout"/);
  assert.match(avatarMarkup(cards[3]), /data-avatar-key="character-mochi"/);

  h.elements['filter-agent'].trigger('click');
  assert.equal(h.elements['bot-grid'].children.length, 2);
  assert.deepEqual(h.elements['bot-grid'].children.map(card => card.attrs['data-bot-id']), ['native-codex', 'kimi-bot']);
  h.elements['filter-all'].trigger('click');
  h.elements['filter-dispatchable'].checked = true;
  h.elements['filter-dispatchable'].trigger('change');
  assert.equal(h.elements['bot-grid'].children.length, 3);
  h.elements['search-input'].value = '米卡';
  h.elements['search-input'].trigger('input');
  assert.equal(h.elements['bot-grid'].children.length, 1);
  assert.equal(h.elements['bot-grid'].children[0].attrs['data-bot-id'], 'custom-mika');
});


test('detail tabs move selection and document focus together across arrow-key boundaries', () => {
  const h = harness('task');
  toolResult(h, { task: { id: 'clitask_tabs', botName: 'Codex Bot', status: 'completed', result: { text: 'done' } } });
  function tab(label) {
    return findAll(h.elements['task-container'], node => node.tagName === 'BUTTON' && node.textContent === label)[0];
  }
  function assertSelectedAndFocused(label) {
    assert.equal(tab(label).attrs['aria-selected'], 'true', `${label} must be selected`);
    assert.equal(h.document.activeElement, tab(label), `${label} must own document focus`);
  }

  h.document.activeElement = tab('回执详情');
  h.document.activeElement.trigger('keydown', { key: 'ArrowLeft' });
  assertSelectedAndFocused('输出预览');
  h.document.activeElement.trigger('keydown', { key: 'ArrowLeft' });
  assertSelectedAndFocused('执行动态');
  h.document.activeElement.trigger('keydown', { key: 'ArrowLeft' });
  assertSelectedAndFocused('回执详情');
  h.document.activeElement.trigger('keydown', { key: 'ArrowRight' });
  assertSelectedAndFocused('执行动态');
  h.document.activeElement.trigger('keydown', { key: 'ArrowLeft' });
  assertSelectedAndFocused('回执详情');
  h.document.activeElement.trigger('keydown', { key: 'ArrowRight' });
  assertSelectedAndFocused('执行动态');
  assert.match(buildTaskStatusHtml(), /button:focus-visible/);
});

test('directory keeps long workspace names readable and de-duplicates only equivalent availability copy', async () => {
  const h = harness('directory');
  h.elements['btn-more'].trigger('click');
  const request = h.sent.findLast(message => message.method === 'tools/call');
  toolResult(h, { lookup: { all: true }, bots: [
    { id: 'qwen-workspace', name: 'QwenWorkspace', agentId: 'qwen', available: true, textAvailable: false, workspaceAvailable: true, reason: '仅工作区文本桥' },
    { id: 'codex-workspace', name: 'CodexWorkspace', agentId: 'codex', available: true, textAvailable: false, workspaceAvailable: true, reason: 'CLI_ACP_UNSUPPORTED' },
    { id: 'broken-bot', name: 'BrokenBot', available: false, textAvailable: false, workspaceAvailable: false, reason: 'MISSING_KEY' },
  ] }, request.id);
  await new Promise(resolve => setImmediate(resolve));
  const [qwen, codex, broken] = h.elements['bot-grid'].children;
  const qwenText = collectText(qwen);
  assert.ok(findAll(qwen, node => node.tagName === 'H2' && node.textContent === 'QwenWorkspace').length === 1);
  assert.equal((qwenText.match(/仅工作区/g) || []).length, 1, qwenText);
  assert.doesNotMatch(qwenText, /仅工作区\s*·\s*仅工作区/);
  assert.match(collectText(codex), /仅工作区 · CLI_ACP_UNSUPPORTED/);
  assert.match(collectText(broken), /不可用 · MISSING_KEY/);

  const html = buildBotDirectoryHtml();
  assert.match(html, /\.bot-card-head\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(html, /\.bot-name-wrap\s*\{[^}]*flex:\s*1 1 150px/);
  assert.match(html, /html\s*\{[^}]*overflow-x:\s*hidden/);
});

test('terminal task stages and activity copy preserve truthful terminal semantics', () => {
  for (const status of ['canceled', 'failed']) {
    const h = harness('task');
    toolResult(h, { task: { id: `clitask_${status}`, botName: 'Codex Bot', status, createdAt: 100000, updatedAt: 104000 } });
    if (status === 'failed') {
      assert.equal(h.elements['btn-show-all'].hidden, false);
      assert.equal(h.elements['btn-show-all'].getAttribute('aria-pressed'), 'false');
      assert.match(collectText(h.elements['task-container']), /已自动过滤 1 条执行失败任务/);
      h.elements['btn-show-all'].trigger('click');
      assert.equal(h.elements['btn-show-all'].getAttribute('aria-pressed'), 'true');
    }
    const container = h.elements['task-container'];
    const labels = findAll(container, node => node.className === 'step-label').map(node => node.textContent);
    assert.deepEqual(labels, ['已受理', status === 'canceled' ? '已取消' : '执行失败', '终态已确认']);
    const rows = findAll(container, node => node.className === 'activity-row');
    assert.equal(rows[2].children[1].textContent, status === 'canceled' ? '已取消' : '执行失败');
    assert.doesNotMatch(collectText(container), /执行中|等待终态/);
  }

  for (const status of ['queued', 'running', 'completed']) {
    const h = harness('task');
    toolResult(h, { task: { id: `clitask_${status}`, botName: 'Codex Bot', status, createdAt: 100000, updatedAt: 104000 } });
    const container = h.elements['task-container'];
    const labels = findAll(container, node => node.className === 'step-label').map(node => node.textContent);
    assert.deepEqual(labels, ['已受理', '执行中', '已完成'], `${status} keeps its original three stages`);
    const rows = findAll(container, node => node.className === 'activity-row');
    if (status === 'completed') assert.notEqual(rows[2].children[1].textContent, '等待终态');
    else assert.equal(rows[2].children[1].textContent, '等待终态');
  }
});

test('Kimi official white mark has a local high-contrast backdrop in both themes', () => {
  function luminance(hex) {
    const channels = hex.match(/[a-f\d]{2}/gi).map(value => parseInt(value, 16) / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  }
  const selector = '.avatar-stack[data-avatar-key="kimi"] > .bot-avatar, .executor-badge[data-avatar-key="kimi"]';
  for (const html of [buildBotDirectoryHtml(), buildTaskStatusHtml()]) {
    const rule = html.match(/\.avatar-stack\[data-avatar-key="kimi"\] > \.bot-avatar, \.executor-badge\[data-avatar-key="kimi"\]\s*\{\s*background:\s*(#[a-f\d]{6});/i);
    assert.ok(rule, `${selector} must have a fixed local backdrop independent of the theme`);
    const ratio = (luminance('#ffffff') + 0.05) / (luminance(rule[1]) + 0.05);
    assert.ok(ratio >= 4.5, `Kimi white mark contrast must be at least 4.5:1, got ${ratio}`);
  }

  const assets = buildAvatarAssets();
  const symbol = assets.definitions.match(/<symbol id="ob-avatar-kimi"[\s\S]*?<\/symbol>/);
  assert.ok(symbol);
  assert.match(symbol[0], /fill="#fff"/);
  assert.match(symbol[0], /fill="#1783FF"/);

  const h = harness('task');
  toolResult(h, { task: { id: 'clitask_kimi_badge', botName: 'Kimi Workspace', agentId: 'kimi', avatar: 'character-sprout', status: 'completed' } });
  assert.match(avatarMarkup(h.elements['task-container']), /class="executor-badge" data-avatar-key="kimi"/);
});

test('header 2px progress bar starts immediately on tool-input and tracks completion ratio', () => {
  const taskHtml = buildTaskStatusHtml();
  assert.match(taskHtml, /\.header-bar\s*\{[^}]*position:\s*relative/);
  assert.match(taskHtml, /\.header-progress\s*\{[^}]*bottom:\s*0;[^}]*height:\s*2px/);
  assert.match(taskHtml, /id="header-progress"[^>]*><span id="header-progress-fill"/);

  const h = harness('task');
  assert.equal(h.elements['header-progress'].hidden, true);

  h.emit({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-input',
    params: { name: 'openbot_dispatch', arguments: { bot: 'Codex Bot', agentId: 'codex', requestId: 'req-prog-1', text: '检查进度' } },
  });
  assert.equal(h.elements['stream-bar'].hidden, false);
  assert.equal(h.elements['header-progress'].hidden, false);
  assert.match(h.elements['header-progress'].className, /\bis-active\b/);
  assert.match(h.elements['header-progress'].className, /\bis-indeterminate\b/);
  assert.equal(h.elements['header-progress-fill'].style.width, '36%');
  assert.ok(findAll(h.elements['sync-state'], node => node.className.includes('live-dot active')).length === 1);
  assert.match(collectText(h.elements['sync-state']), /实时同步/);

  toolResult(h, {
    recentTasks: [
      { id: 'clitask_p1', requestId: 'req-prog-1', botName: 'Codex Bot', agentId: 'codex', status: 'completed', createdAt: 100000, updatedAt: 102000, result: { text: '完成' } },
      { id: 'clitask_p2', botName: 'Kimi Code Bot', agentId: 'kimi', status: 'running', createdAt: 100000 },
    ],
  });
  assert.equal(h.elements['header-progress'].hidden, false);
  assert.match(h.elements['header-progress'].className, /\bis-active\b/);
  assert.doesNotMatch(h.elements['header-progress'].className, /\bis-indeterminate\b/);
  assert.equal(h.elements['header-progress'].attrs['data-progress-pct'], '50');
  assert.equal(h.elements['header-progress-fill'].style.width, '50%');

  toolResult(h, {
    recentTasks: [
      { id: 'clitask_p1', requestId: 'req-prog-1', botName: 'Codex Bot', agentId: 'codex', status: 'completed', createdAt: 100000, updatedAt: 102000, result: { text: '完成' } },
      { id: 'clitask_p2', botName: 'Kimi Code Bot', agentId: 'kimi', status: 'completed', createdAt: 100000, updatedAt: 103000, result: { text: '完成' } },
    ],
  });
  assert.match(h.elements['header-progress'].className, /\bis-complete\b/);
  assert.doesNotMatch(h.elements['header-progress'].className, /\bis-active\b/);
  assert.equal(h.elements['header-progress-fill'].style.width, '100%');
  assert.equal(findAll(h.elements['sync-state'], node => node.className.includes('live-dot active')).length, 0);
  assert.match(collectText(h.elements['sync-state']), /状态已核对/);
});

test('single-bot focused card deduplicates stepper and 执行动态 labels while keeping receipt copy', async () => {
  const h = harness('task');
  toolResult(h, {
    task: {
      id: 'clitask_single_dedup',
      requestId: 'req-single-dedup',
      botName: 'Codex Bot',
      agentId: 'codex',
      harness: 'appserver',
      model: 'gpt-local',
      status: 'running',
      createdAt: 100000,
      preview: '正在校验单卡去重展示',
    },
  });
  const container = h.elements['task-container'];
  const stepLabels = findAll(container, node => node.className === 'step-label').map(node => node.textContent);
  assert.deepEqual(stepLabels, ['已受理', '执行中', '已完成']);

  const drawer = container.children[1];
  const activityRows = findAll(drawer, node => node.className === 'activity-row');
  assert.equal(activityRows.length, 3);
  assert.equal(activityRows[0].children[0].textContent, '请求受理时间');
  assert.equal(activityRows[1].children[0].textContent, '执行器与通道');
  assert.equal(activityRows[1].children[1].textContent, 'appserver · gpt-local');
  assert.equal(activityRows[2].children[0].textContent, '回执与终态');
  assert.equal(activityRows[2].children[1].textContent, '等待终态');
  assert.equal(findAll(drawer, node => node.className === 'step-label').length, 0, 'single-bot drawer must not duplicate the stepper');

  const receiptTab = findAll(drawer, node => node.tagName === 'BUTTON' && node.textContent === '回执详情')[0];
  receiptTab.trigger('click');
  const nextDrawer = h.elements['task-container'].children[1];
  const techDetails = findAll(nextDrawer, node => node.className === 'technical-details')[0];
  assert.equal(techDetails.open, true);
  assert.match(collectText(techDetails), /clitask_single_dedup/);
  const copyBtn = findAll(nextDrawer, node => node.className === 'btn detail-copy')[0];
  copyBtn.trigger('click');
  await new Promise(resolve => setImmediate(resolve));
  assert.match(h.copied[0], /任务 ID: clitask_single_dedup/);
});

test('directory renders dispatchable filter as segmented pill and strips noisy harness/model prefixes', async () => {
  const dirHtml = buildBotDirectoryHtml();
  assert.match(dirHtml, /\.toggle-label input\s*\{[^}]*position:\s*absolute;[^}]*opacity:\s*0;[^}]*width:\s*1px;[^}]*height:\s*1px;[^}]*pointer-events:\s*none;/);
  assert.match(dirHtml, /\.toggle-label:focus-within\s*\{[^}]*outline:\s*2px solid var\(--accent\)/);
  assert.match(dirHtml, /\.segment\.is-active,\s*\.segment:has\(input:checked\)/);

  const h = harness('directory');
  h.elements['btn-more'].trigger('click');
  const request = h.sent.findLast(message => message.method === 'tools/call');
  toolResult(h, {
    lookup: { all: true },
    bots: [
      { id: 'codex-main', name: 'Codex Bot', agentId: 'codex', harness: 'appserver', model: 'gpt-5', available: true, textAvailable: true, workspaceAvailable: true },
      { id: 'ws-only', name: 'WsBot', agentId: 'claude', harness: 'acp', available: true, textAvailable: false, workspaceAvailable: true },
    ],
  }, request.id);
  await new Promise(resolve => setImmediate(resolve));

  const firstCardText = collectText(h.elements['bot-grid'].children[0]);
  assert.doesNotMatch(firstCardText, /\bharness:\s*/);
  assert.doesNotMatch(firstCardText, /\bmodel:\s*/);
  assert.match(firstCardText, /\bappserver\b/);
  assert.match(firstCardText, /\bgpt-5\b/);

  h.elements['filter-dispatchable'].checked = true;
  h.elements['filter-dispatchable'].trigger('change');
  assert.equal(h.elements['bot-grid'].children.length, 1);
  assert.match(h.elements['filter-dispatchable'].parentNode.className, /\bis-active\b/);
  assert.doesNotMatch(h.elements['filter-all'].className, /\bis-active\b/);
});

test('task UI defaults to compact mode, animates active bots, and filters stale history behind toggle', () => {
  const h = harness('task');
  h.nextClock(22 * 3600 * 1000);
  const tNow = 100000 + 22 * 3600 * 1000;
  toolResult(h, {
    task: {
      id: 'cur_run',
      status: 'running',
      botId: 'agy-cli',
      botName: 'Antigravity CLI Bot',
      harness: 'agy',
      createdAt: tNow - 5000,
      updatedAt: tNow - 1000,
    },
    recentTasks: [
      {
        id: 'cur_run',
        status: 'running',
        botId: 'agy-cli',
        botName: 'Antigravity CLI Bot',
        harness: 'agy',
        createdAt: tNow - 5000,
        updatedAt: tNow - 1000,
      },
      {
        id: 'cur_done',
        status: 'completed',
        botId: 'kimibot',
        botName: 'Kimi Code Bot',
        harness: 'kimi',
        createdAt: tNow - 8000,
        updatedAt: tNow - 2000,
        result: { text: 'OK' },
      },
      {
        id: 'old_done',
        status: 'completed',
        botId: 'swe',
        botName: 'SWEBot',
        createdAt: 100000,
        updatedAt: 140000,
        result: { text: 'old done' },
      },
      {
        id: 'old_fail',
        status: 'failed',
        botId: 'mika',
        botName: '米卡',
        createdAt: 100000,
        updatedAt: 166400,
        errorMessage: 'old failure',
      },
    ],
  });

  const container = h.elements['task-container'];
  assert.ok(String(container.className).includes('is-compact'));
  assert.equal(h.elements['btn-view-mode'].getAttribute('aria-pressed'), 'true');

  let cards = findAll(container, (node) => node.tagName === 'ARTICLE' && String(node.className || '').includes('task-card'));
  assert.equal(cards.length, 2);
  assert.equal(h.elements['btn-history'].hidden, false);
  assert.ok(h.elements['btn-history'].textContent.includes('历史 (1)'), 'only non-failed history is counted by default');
  assert.equal(h.elements['btn-show-all'].hidden, false);
  assert.equal(h.elements['btn-show-all'].getAttribute('aria-pressed'), 'false');
  assert.ok(!h.elements['overall-timer'].textContent.startsWith('22:'));
  assert.ok(!String(h.elements['header-progress'].className).includes('is-danger'));

  const runningCard = cards.find((node) => node.getAttribute('data-task-key') === 'id:cur_run');
  const doneCard = cards.find((node) => node.getAttribute('data-task-key') === 'id:cur_done');
  assert.ok(runningCard && doneCard);
  assert.ok(avatarMarkup(runningCard).includes('avatar-stack is-running'));
  assert.ok(!avatarMarkup(doneCard).includes('avatar-stack is-running'));
  assert.equal(findAll(runningCard, (node) => String(node.className || '').includes('eq-bars')).length, 1);
  assert.equal(findAll(doneCard, (node) => String(node.className || '').includes('eq-bars')).length, 0);

  h.elements['btn-view-mode'].trigger('click');
  assert.ok(!String(h.elements['task-container'].className).includes('is-compact'));
  assert.equal(h.elements['btn-view-mode'].getAttribute('aria-pressed'), 'false');

  h.elements['btn-history'].trigger('click');
  cards = findAll(h.elements['task-container'], (node) => node.tagName === 'ARTICLE' && String(node.className || '').includes('task-card'));
  assert.equal(cards.length, 3, 'history shows healthy historical tasks while keeping failed tasks filtered out');
  assert.equal(h.elements['btn-history'].getAttribute('aria-pressed'), 'true');

  h.elements['btn-show-all'].trigger('click');
  cards = findAll(h.elements['task-container'], (node) => node.tagName === 'ARTICLE' && String(node.className || '').includes('task-card'));
  assert.equal(cards.length, 4, 'clicking 显示全部 reveals failed tasks too');
  assert.equal(h.elements['btn-show-all'].getAttribute('aria-pressed'), 'true');
  assert.ok(h.elements['btn-history'].textContent.includes('隐藏历史 (2)'));
});

test('bot directory defaults to compact mode and toggles with btn-dir-mode', () => {
  const h = harness('directory');
  toolResult(h, {
    query: 'codex',
    bots: [
      { id: 'codexbot', name: 'CodexBot', harness: 'codex', model: 'gpt-5', textAvailable: true, workspaceAvailable: true },
    ],
  });

  assert.ok(String(h.elements['bot-grid'].className).includes('is-compact'));
  assert.equal(h.elements['btn-dir-mode'].getAttribute('aria-pressed'), 'true');

  h.elements['btn-dir-mode'].trigger('click');
  assert.equal(h.elements['bot-grid'].className, 'bot-grid');
  assert.equal(h.elements['btn-dir-mode'].getAttribute('aria-pressed'), 'false');
});

test('task cards render .tool-count-chip and 30-cell .dot-matrix across lifecycle statuses', () => {
  const taskHtml = buildTaskStatusHtml();
  assert.match(taskHtml, /\.dot-matrix\s*\{[^}]*grid-template-columns:\s*repeat\(10,\s*4px\)/);
  assert.match(taskHtml, /\.task-collection\.is-compact\.is-inspecting\s+\.details-drawer\s*\{\s*display:\s*block;\s*\}/);
  assert.match(taskHtml, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.dot-matrix\.is-active\s+\.dot-cell/);

  const h = harness('task');
  toolResult(h, {
    recentTasks: [
      { id: 't_run_tools', botName: 'Codex Bot', agentId: 'codex', status: 'running', createdAt: 100000, activity: { toolCount: 5, stepCount: 2, phase: '工具调用', steps: [] } },
      { id: 't_run_notools', botName: 'Kimi Bot', agentId: 'kimi', status: 'running', createdAt: 100000 },
      { id: 't_done', botName: 'Claude Bot', agentId: 'claude', status: 'completed', createdAt: 100000, updatedAt: 104000, result: { text: '完成' } },
      { id: 't_fail', botName: 'Qwen Bot', agentId: 'qwen', status: 'failed', createdAt: 100000, updatedAt: 103000, errorMessage: 'boom' },
      { id: 't_cancel', botName: 'Grok Bot', agentId: 'grok', status: 'canceled', createdAt: 100000, updatedAt: 102000 },
    ],
  });

  let grid = h.elements['task-container'].children[0];
  assert.equal(grid.children.length, 4, 'failed card is automatically filtered out by default');
  assert.equal(h.elements['btn-show-all'].hidden, false);
  h.elements['btn-show-all'].trigger('click');
  grid = h.elements['task-container'].children[0];
  assert.equal(grid.children.length, 5, 'all 5 cards render when 显示全部 is enabled');
  const cards = grid.children;

  const expected = [
    { chip: '5 个工具', matrixClass: 'dot-matrix is-active' },
    { chip: '实时执行中', matrixClass: 'dot-matrix is-active' },
    { chip: '查看详情', matrixClass: 'dot-matrix is-completed' },
    { chip: '查看详情', matrixClass: 'dot-matrix is-failed' },
    { chip: '查看详情', matrixClass: 'dot-matrix is-warn' },
  ];

  cards.forEach((card, idx) => {
    const chip = findAll(card, node => node.className === 'tool-count-chip')[0];
    assert.ok(chip, `card ${idx} must have .tool-count-chip`);
    assert.equal(chip.textContent, expected[idx].chip);
    const matrix = findAll(card, node => String(node.className || '').startsWith('dot-matrix'))[0];
    assert.ok(matrix, `card ${idx} must have .dot-matrix`);
    assert.equal(matrix.className, expected[idx].matrixClass);
    const cells = findAll(matrix, node => node.className === 'dot-cell');
    assert.equal(cells.length, 30, `card ${idx} .dot-matrix must contain 3x10=30 cells`);
  });
});

test('compact click-to-inspect opens Kimi inspector sheet, switches cards, toggles closed, and renders activity.steps', () => {
  const h = harness('task');
  toolResult(h, {
    recentTasks: [
      {
        id: 't_alpha',
        botName: 'Codex Bot',
        agentId: 'codex',
        status: 'completed',
        promptPreview: '检查登录态与接口健康',
        createdAt: 100000,
        updatedAt: 108500,
        activity: {
          toolCount: 2,
          stepCount: 2,
          phase: 'completed',
          steps: [
            { name: 'read_file', label: '读取配置', summary: 'config.json (42 lines)', status: 'completed', durationMs: 320 },
            { name: 'run_test', label: '', summary: 'node --test passed', status: 'completed', durationMs: 1500 },
          ],
        },
        result: { text: '# 巡检结论\n\n一切正常' },
      },
      {
        id: 't_beta',
        botName: 'Kimi Code Bot',
        agentId: 'kimi',
        status: 'running',
        promptPreview: '审查前端样式细节',
        createdAt: 100000,
        result: { text: '正在审查 CSS 变量' },
      },
    ],
  });

  const container = h.elements['task-container'];
  assert.match(container.className, /\bis-compact\b/);
  assert.doesNotMatch(container.className, /\bis-inspecting\b/);

  // Click first card -> opens inspector for t_alpha
  container.children[0].children[0].children[0].trigger('click');
  assert.match(container.className, /\bis-inspecting\b/);
  let drawer = h.elements['task-container'].children[1];
  const inspHead = findAll(drawer, node => node.className === 'inspector-head')[0];
  assert.ok(inspHead);
  assert.match(collectText(inspHead), /Codex Bot/);
  assert.match(collectText(inspHead), /任务：检查登录态与接口健康/);

  const fold = findAll(drawer, node => node.className === 'work-trace-fold')[0];
  assert.ok(fold);
  assert.equal(fold.open, true);
  assert.match(fold.children[0].textContent, /工作了 8 秒 · 2 个工具/);
  const stepRows = findAll(fold, node => String(node.className || '').includes('trace-step-row'));
  assert.equal(stepRows.length, 2);
  assert.match(collectText(stepRows[0]), /读取配置/);
  assert.match(collectText(stepRows[0]), /config\.json \(42 lines\)/);
  assert.match(collectText(stepRows[0]), /320ms/);
  assert.match(collectText(stepRows[1]), /run_test/);
  assert.match(collectText(stepRows[1]), /1\.5s/);

  // Both trace fold AND .md-report under .inspector-output are immediately visible
  const inlineReport = findAll(drawer, node => node.className === 'inspector-output')[0];
  assert.ok(inlineReport, '.inspector-output must be shown right under .work-trace-fold in compact inspect mode');
  assert.ok(findAll(inlineReport, node => node.className === 'md-report').length === 1);
  assert.match(collectText(inlineReport), /巡检结论/);

  // Clicking second card switches inspected target to t_beta
  h.elements['task-container'].children[0].children[1].children[0].trigger('click');
  assert.match(h.elements['task-container'].className, /\bis-inspecting\b/);
  drawer = h.elements['task-container'].children[1];
  assert.match(collectText(findAll(drawer, node => node.className === 'inspector-head')[0]), /Kimi Code Bot/);
  assert.match(collectText(findAll(drawer, node => node.className === 'inspector-head')[0]), /任务：审查前端样式细节/);
  // t_beta has no steps -> falls back to truthful stage rows inside .work-trace-fold
  const betaFold = findAll(drawer, node => node.className === 'work-trace-fold')[0];
  assert.ok(findAll(betaFold, node => String(node.className || '').includes('trace-step-row')).length >= 2);

  // Clicking same card again clears is-inspecting
  h.elements['task-container'].children[0].children[1].children[0].trigger('click');
  assert.doesNotMatch(h.elements['task-container'].className, /\bis-inspecting\b/);

  // Open again and close via .inspector-close
  h.elements['task-container'].children[0].children[0].children[0].trigger('click');
  assert.match(h.elements['task-container'].className, /\bis-inspecting\b/);
  const closeBtn = findAll(h.elements['task-container'].children[1], node => String(node.className || '').includes('inspector-close'))[0];
  assert.ok(closeBtn);
  assert.equal(closeBtn.getAttribute('aria-label'), '收起详情');
  closeBtn.trigger('click');
  assert.doesNotMatch(h.elements['task-container'].className, /\bis-inspecting\b/);
});

test('Markdown renderer supports rich formatting and keeps untrusted HTML/XSS as plain text', () => {
  const h = harness('task');
  const md = [
    '# 主标题',
    '## 二级标题',
    '### 三级标题',
    '',
    '普通段落包含 **加粗内容** 和 `inline_code()` 片段。',
    '',
    '> 引用内容含 <script>alert(1)</script> 安全文本',
    '',
    '- 列表项一',
    '- 列表项二 **高亮**',
    '',
    '1. 步骤一',
    '2. 步骤二',
    '',
    '---',
    '',
    '```js',
    'const x = "<img src=x onerror=alert(1)>";',
    '```',
    '',
    '<script>window.__xss = true;</script>',
  ].join('\n');

  toolResult(h, {
    task: {
      id: 't_md_xss',
      botName: 'Codex Bot',
      status: 'completed',
      createdAt: 100000,
      updatedAt: 102000,
      result: { text: md },
    },
  });

  // Switch to output tab
  const drawer = h.elements['task-container'].children[1];
  const outputTab = findAll(drawer, node => node.textContent === '输出预览' && node.tagName === 'BUTTON')[0];
  outputTab.trigger('click');

  const nextDrawer = h.elements['task-container'].children[1];
  const report = findAll(nextDrawer, node => node.className === 'md-report')[0];
  assert.ok(report, 'output tab must render .md-report');

  assert.equal(findAll(report, node => node.tagName === 'H1' && node.className === 'md-h1')[0].textContent, '主标题');
  assert.equal(findAll(report, node => node.tagName === 'H2' && node.className === 'md-h2')[0].textContent, '二级标题');
  assert.equal(findAll(report, node => node.tagName === 'H3' && node.className === 'md-h3')[0].textContent, '三级标题');
  assert.ok(findAll(report, node => node.tagName === 'STRONG' && node.textContent === '加粗内容').length === 1);
  assert.ok(findAll(report, node => node.tagName === 'CODE' && node.className === 'md-inline-code' && node.textContent === 'inline_code()').length === 1);
  assert.ok(findAll(report, node => node.tagName === 'BLOCKQUOTE' && node.className === 'md-quote').length === 1);
  assert.ok(findAll(report, node => node.tagName === 'UL').length === 1);
  assert.ok(findAll(report, node => node.tagName === 'OL').length === 1);
  assert.ok(findAll(report, node => node.tagName === 'HR' && node.className === 'md-hr').length === 1);
  assert.ok(findAll(report, node => node.tagName === 'PRE' && node.className === 'md-code-block').length === 1);
  assert.equal(findAll(report, node => node.className === 'md-code-lang')[0].textContent, 'js');

  // Strict XSS guarantees: no script/img nodes created, no innerHTML used inside .md-report, raw <script> preserved as text
  assert.equal(findAll(report, node => node.tagName === 'SCRIPT' || node.tagName === 'IMG').length, 0);
  assert.ok(findAll(report, node => node.innerHTML !== '').length === 0);
  assert.match(collectText(report), /<script>window\.__xss = true;<\/script>/);
  assert.match(collectText(report), /<script>alert\(1\)<\/script>/);
});

test('skin registry, initialSkin option, fallback, and all HTML hard invariants across builders', () => {
  assert.deepEqual(Object.keys(MCP_UI_SKINS), ['studio', 'kimi', 'rail', 'terminal']);
  assert.equal(MCP_UI_SKINS.studio.label, 'Studio 经典');
  assert.equal(MCP_UI_SKINS.kimi.label, 'Kimi 极简');
  assert.equal(MCP_UI_SKINS.rail.label, '紧凑胶囊');
  assert.equal(MCP_UI_SKINS.terminal.label, '极客终端');

  assert.equal(normalizeUiSkin('kimi'), 'kimi');
  assert.equal(normalizeUiSkin('  TERMINAL  '), 'terminal');
  assert.equal(normalizeUiSkin('invalid-skin'), 'studio');
  assert.equal(normalizeUiSkin(null), 'studio');
  assert.equal(normalizeUiSkin(undefined), 'studio');

  assert.match(buildTaskStatusHtml(), /<html lang="zh-CN" data-skin="studio">/);
  assert.match(buildTaskStatusHtml({ initialSkin: 'kimi' }), /<html lang="zh-CN" data-skin="kimi">/);
  assert.match(buildTaskStatusHtml({ initialSkin: 'kimi' }), />皮肤 · Kimi 极简</);
  assert.match(buildTaskStatusHtml({ initialSkin: 'unknown-xyz' }), /<html lang="zh-CN" data-skin="studio">/);

  assert.match(buildBotDirectoryHtml(), /<html lang="zh-CN" data-skin="studio">/);
  assert.match(buildBotDirectoryHtml({ initialSkin: 'terminal' }), /<html lang="zh-CN" data-skin="terminal">/);
  assert.match(buildBotDirectoryHtml({ initialSkin: 'terminal' }), />皮肤 · 极客终端</);
  assert.match(buildBotDirectoryHtml({ initialSkin: 'bogus' }), /<html lang="zh-CN" data-skin="studio">/);

  for (const skin of ['studio', 'kimi', 'rail', 'terminal']) {
    for (const html of [buildBotDirectoryHtml({ initialSkin: skin }), buildTaskStatusHtml({ initialSkin: skin })]) {
      assert.doesNotMatch(html, /https?:\/\//i);
      assert.doesNotMatch(html, /xmlns\s*=/i);
      assert.doesNotMatch(html, /[\u{1F300}-\u{1FAFF}]/u);
      assert.match(html, /prefers-reduced-motion:\s*reduce/);
      assert.match(html, /:root\[data-skin="kimi"\]/);
      assert.match(html, /:root\[data-skin="rail"\]/);
      assert.match(html, /:root\[data-skin="terminal"\]/);
      assert.match(html, /\.task-surface,\s*\.directory-surface\s*\{[^}]*overflow:\s*hidden/);
      assert.match(html, /<\/header>\s*<div id="skin-menu" class="skin-menu"/);
      assert.match(html, /\.skin-menu\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
      const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
      assert.equal(new Set(ids).size, ids.length, 'all DOM IDs must be unique');
      const sizes = [...html.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/gi)].map(match => Number(match[1]));
      assert.ok(sizes.every(size => size >= 11), `all CSS font-size must be >= 11px for skin ${skin}`);
      assert.doesNotThrow(() => new vm.Script(scriptOf(html)));
    }
  }
});

test('in-card skin switcher cycles all 4 skins, emits openbot_ui_skin RPC, and closes on Escape or outside click', async () => {
  for (const kind of ['task', 'directory']) {
    const h = harness(kind);
    const trigger = h.elements['btn-skin-switch'];
    const menu = h.elements['skin-menu'];

    assert.equal(h.document.documentElement.getAttribute('data-skin'), 'studio');
    assert.equal(trigger.textContent, '皮肤 · Studio 经典');
    assert.equal(menu.hidden, true);
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');

    // Open menu then close with Escape
    trigger.trigger('click');
    assert.equal(menu.hidden, false);
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    h.emitDocument('keydown', { key: 'Escape' });
    assert.equal(menu.hidden, true);
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(trigger.focused, true);

    // Open menu then close via outside click
    trigger.trigger('click');
    assert.equal(menu.hidden, false);
    h.emitDocument('click', { target: h.elements['error-box'] });
    assert.equal(menu.hidden, true);

    const sequence = [
      ['kimi', '皮肤 · Kimi 极简'],
      ['rail', '皮肤 · 紧凑胶囊'],
      ['terminal', '皮肤 · 极客终端'],
      ['studio', '皮肤 · Studio 经典'],
    ];
    for (const [skinId, expectedLabel] of sequence) {
      trigger.trigger('click');
      assert.equal(menu.hidden, false);
      const opt = h.skinOptions().find(node => node.getAttribute('data-skin-option') === skinId);
      assert.ok(opt, `missing option ${skinId} in ${kind}`);
      opt.trigger('click');

      assert.equal(h.document.documentElement.getAttribute('data-skin'), skinId);
      assert.equal(trigger.textContent, expectedLabel);
      assert.equal(menu.hidden, true);
      assert.equal(trigger.getAttribute('aria-expanded'), 'false');

      for (const node of h.skinOptions()) {
        const isCurrent = node.getAttribute('data-skin-option') === skinId;
        assert.equal(node.getAttribute('aria-checked'), String(isCurrent));
        assert.equal(node.className.includes('is-active'), isCurrent);
      }

      const rpc = h.sent.findLast(msg => msg.method === 'tools/call' && msg.params.name === 'openbot_ui_skin');
      assert.ok(rpc);
      assert.equal(rpc.params.arguments.skin, skinId);
      assert.deepEqual({ ...rpc.params.arguments }, { skin: skinId });
    }
  }
});

test('skin bidirectional sync honors initial openbot_ui_skin RPC, tool-result uiSkin, and user override precedence', async () => {
  // 1. Task UI: initial openbot_ui_skin RPC (structuredContent) -> tool-result uiSkin -> user pick overrides
  const hTask = harness('task');
  const initSkinRpc = hTask.sent.find(msg => msg.method === 'tools/call' && msg.params.name === 'openbot_ui_skin' && Object.keys(msg.params.arguments || {}).length === 0);
  assert.ok(initSkinRpc, 'task UI must query openbot_ui_skin on startup');
  hTask.emit({ jsonrpc: '2.0', id: initSkinRpc.id, result: { structuredContent: { mcpUiSkin: 'kimi' } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(hTask.document.documentElement.getAttribute('data-skin'), 'kimi');
  assert.equal(hTask.elements['btn-skin-switch'].textContent, '皮肤 · Kimi 极简');

  // Incoming tool-result with uiSkin updates skin when user hasn't picked manually
  toolResult(hTask, {
    uiSkin: 'terminal',
    recentTasks: [
      { id: 't_skin_1', botName: 'Codex Bot', status: 'running', createdAt: 100000 },
      { id: 't_skin_2', botName: 'Kimi Bot', status: 'completed', createdAt: 100000, updatedAt: 102000, result: { text: 'ok' } },
    ],
  });
  assert.equal(hTask.document.documentElement.getAttribute('data-skin'), 'terminal');
  const cards = findAll(hTask.elements['task-container'], node => node.tagName === 'ARTICLE');
  assert.equal(cards[0].getAttribute('data-tone'), 'accent');
  assert.equal(cards[1].getAttribute('data-tone'), 'ok');
  const ordinals = findAll(hTask.elements['task-container'], node => node.className === 'card-ordinal').map(node => node.textContent);
  assert.deepEqual(ordinals, ['01', '02']);

  // User picks rail -> subsequent tool-result uiSkin must NOT overwrite user choice
  const railOpt = hTask.skinOptions().find(node => node.getAttribute('data-skin-option') === 'rail');
  railOpt.trigger('click');
  assert.equal(hTask.document.documentElement.getAttribute('data-skin'), 'rail');
  toolResult(hTask, {
    uiSkin: 'studio',
    recentTasks: [
      { id: 't_skin_1', botName: 'Codex Bot', status: 'completed', createdAt: 100000, updatedAt: 103000, result: { text: 'done' } },
    ],
  });
  assert.equal(hTask.document.documentElement.getAttribute('data-skin'), 'rail');
  assert.equal(hTask.elements['btn-skin-switch'].textContent, '皮肤 · 紧凑胶囊');

  // 2. Directory UI: initial openbot_ui_skin RPC (content[0].text JSON) + silent error resilience
  const hDir = harness('directory');
  const dirInitSkinRpc = hDir.sent.find(msg => msg.method === 'tools/call' && msg.params.name === 'openbot_ui_skin');
  assert.ok(dirInitSkinRpc, 'directory UI must query openbot_ui_skin on startup');
  hDir.emit({
    jsonrpc: '2.0',
    id: dirInitSkinRpc.id,
    result: { content: [{ type: 'text', text: JSON.stringify({ mcpUiSkin: 'rail' }) }] },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(hDir.document.documentElement.getAttribute('data-skin'), 'rail');

  toolResult(hDir, {
    uiSkin: 'kimi',
    lookup: { query: 'codex' },
    bots: [{ id: 'codex-1', name: 'Codex Bot', textAvailable: true }],
  });
  assert.equal(hDir.document.documentElement.getAttribute('data-skin'), 'kimi');
  const botCard = hDir.elements['bot-grid'].children[0];
  assert.equal(botCard.getAttribute('data-tone'), 'ok');

  // Startup RPC failure must stay completely silent (no error-banner)
  const hFail = harness('task');
  const failRpc = hFail.sent.find(msg => msg.method === 'tools/call' && msg.params.name === 'openbot_ui_skin');
  hFail.emit({ jsonrpc: '2.0', id: failRpc.id, error: { code: -32601, message: 'tool not found' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(hFail.elements['error-box'].hidden, true);
  assert.equal(hFail.elements['error-box'].textContent, '');
});

test('task UI filters failed tasks by default, exposes 显示全部 toggle, and handles all-failed and history-only-failed edge cases', () => {
  // 1. Clean run with zero failed tasks hides 显示全部
  const hClean = harness('task');
  toolResult(hClean, {
    recentTasks: [
      { id: 'ok_1', botName: 'DrEggBot', status: 'completed', createdAt: 100000, updatedAt: 105000, result: { text: 'done 1' } },
      { id: 'ok_2', botName: '任务监督 BOT', status: 'completed', createdAt: 100000, updatedAt: 106000, result: { text: 'done 2' } },
    ],
  });
  assert.equal(hClean.elements['btn-show-all'].hidden, true);
  assert.equal(hClean.elements['task-container'].children[0].children.length, 2);

  // 2. Mixed batch + mixed history: failed tasks are kicked out by default in both current and history views
  const hMix = harness('task');
  hMix.nextClock(2 * 3600 * 1000);
  const tNow = 100000 + 2 * 3600 * 1000;
  toolResult(hMix, {
    task: { id: 'c_sup', botName: '任务监督 BOT', status: 'completed', createdAt: tNow - 10000, updatedAt: tNow, result: { text: 'ok' } },
    recentTasks: [
      { id: 'c_sup', botName: '任务监督 BOT', status: 'completed', createdAt: tNow - 10000, updatedAt: tNow, result: { text: 'ok' } },
      { id: 'c_egg_ok', botName: 'DrEggBot', status: 'completed', createdAt: tNow - 9000, updatedAt: tNow - 1000, result: { text: 'ok' } },
      { id: 'c_grok_fail', botName: 'Grok Build Bot', status: 'failed', createdAt: tNow - 8000, updatedAt: tNow - 2000 },
      { id: 'c_egg_fail', botName: 'DrEggBot', status: 'failed', createdAt: tNow - 7000, updatedAt: tNow - 2000 },
      { id: 'h_rsi', botName: 'RsiBot', status: 'completed', createdAt: 100000, updatedAt: 109400, result: { text: 'ok' } },
      { id: 'h_wm', botName: 'WeMediaBot', status: 'completed', createdAt: 100000, updatedAt: 124100, result: { text: 'ok' } },
      { id: 'h_old_fail', botName: 'OldBot', status: 'failed', createdAt: 100000, updatedAt: 130000 },
    ],
  });
  let cards = findAll(hMix.elements['task-container'], n => n.tagName === 'ARTICLE');
  assert.equal(cards.length, 2, 'current batch shows only the 2 healthy cards');
  assert.equal(hMix.elements['btn-show-all'].hidden, false);
  assert.equal(hMix.elements['btn-show-all'].textContent, '显示全部');
  assert.equal(hMix.elements['btn-show-all'].getAttribute('aria-pressed'), 'false');
  assert.match(hMix.elements['header-progress'].className, /\bis-complete\b/);
  assert.doesNotMatch(hMix.elements['header-progress'].className, /\bis-danger\b/);
  assert.match(hMix.elements['status-note'].textContent, /已过滤 2 条失败/);
  assert.equal(hMix.elements['btn-history'].textContent, '历史 (2)');

  // Expanding history still excludes failed tasks until 显示全部 is clicked
  hMix.elements['btn-history'].trigger('click');
  cards = findAll(hMix.elements['task-container'], n => n.tagName === 'ARTICLE');
  assert.equal(cards.length, 4, '4 healthy cards across current + history');
  assert.match(hMix.elements['header-progress'].className, /\bis-complete\b/);
  assert.match(hMix.elements['status-note'].textContent, /已过滤 3 条失败/);

  // Turning 显示全部 ON shows all 7 cards; inspect a failed card then toggle OFF -> cleanly clears inspection
  hMix.elements['btn-show-all'].trigger('click');
  cards = findAll(hMix.elements['task-container'], n => n.tagName === 'ARTICLE');
  assert.equal(cards.length, 7);
  assert.equal(hMix.elements['btn-show-all'].getAttribute('aria-pressed'), 'true');
  assert.match(hMix.elements['btn-show-all'].className, /\bprimary\b/);
  const failedCard = cards.find(c => c.getAttribute('data-task-key') === 'id:c_grok_fail');
  assert.ok(failedCard);
  failedCard.children[0].trigger('click');
  assert.match(hMix.elements['task-container'].className, /\bis-inspecting\b/);

  hMix.elements['btn-show-all'].trigger('click');
  cards = findAll(hMix.elements['task-container'], n => n.tagName === 'ARTICLE');
  assert.equal(cards.length, 4, 'toggling 显示全部 off re-filters failed cards while preserving manual history state');
  assert.doesNotMatch(hMix.elements['task-container'].className, /\bis-inspecting\b/);
  assert.equal(hMix.elements['btn-history'].getAttribute('aria-pressed'), 'true');

  // 3. All-failed current scope (Screenshot 1): no red bar, no false spinner, inline 显示全部 works, refresh stays enabled
  const hOnlyFail = harness('task');
  hOnlyFail.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { name: 'openbot_task', arguments: { id: 'f_only' } } });
  toolResult(hOnlyFail, {
    task: { id: 'f_only', botName: 'DrEggBot', status: 'failed', createdAt: 100000, updatedAt: 237400 },
    recentTasks: [
      { id: 'f_only', botName: 'DrEggBot', status: 'failed', createdAt: 100000, updatedAt: 237400 },
      { id: 'h_ok', botName: 'RsiBot', status: 'completed', createdAt: 50000, updatedAt: 59000, result: { text: 'ok' } },
    ],
  });
  assert.equal(findAll(hOnlyFail.elements['task-container'], n => n.tagName === 'ARTICLE').length, 0);
  assert.equal(hOnlyFail.elements['stream-bar'].hidden, true);
  assert.equal(hOnlyFail.elements['header-progress'].hidden, true);
  assert.equal(hOnlyFail.elements['overall-timer'].hidden, true);
  assert.equal(hOnlyFail.elements['btn-refresh'].disabled, false, 'refresh remains enabled even when all current tasks are filtered');
  assert.equal(hOnlyFail.elements['btn-history'].textContent, '历史 (1)');
  assert.match(hOnlyFail.elements['status-note'].textContent, /已自动过滤 1 条执行失败任务/);
  const inlineShowAll = findAll(hOnlyFail.elements['task-container'], n => n.tagName === 'BUTTON' && n.textContent === '显示全部')[0];
  assert.ok(inlineShowAll, 'filtered empty state exposes inline 显示全部 button');
  inlineShowAll.trigger('click');
  assert.equal(findAll(hOnlyFail.elements['task-container'], n => n.tagName === 'ARTICLE').length, 1);
  assert.equal(hOnlyFail.elements['btn-show-all'].getAttribute('aria-pressed'), 'true');

  // 4. Failed task exists ONLY in history -> clicking 显示全部 auto-expands history and toggling off restores it
  const hHistFail = harness('task');
  hHistFail.nextClock(3600 * 1000);
  const now2 = 100000 + 3600 * 1000;
  toolResult(hHistFail, {
    task: { id: 'cur_ok', botName: 'DrEggBot', status: 'completed', createdAt: now2 - 5000, updatedAt: now2, result: { text: 'ok' } },
    recentTasks: [
      { id: 'cur_ok', botName: 'DrEggBot', status: 'completed', createdAt: now2 - 5000, updatedAt: now2, result: { text: 'ok' } },
      { id: 'hist_only_fail', botName: 'Grok Build Bot', status: 'failed', createdAt: 100000, updatedAt: 150000 },
    ],
  });
  assert.equal(hHistFail.elements['btn-history'].hidden, true, 'history button stays hidden when history only contains filtered failed tasks');
  assert.equal(hHistFail.elements['btn-show-all'].hidden, false);
  hHistFail.elements['btn-show-all'].trigger('click');
  assert.equal(findAll(hHistFail.elements['task-container'], n => n.tagName === 'ARTICLE').length, 2, '显示全部 opens history-only failed tasks');
  hHistFail.elements['btn-show-all'].trigger('click');
  assert.equal(findAll(hHistFail.elements['task-container'], n => n.tagName === 'ARTICLE').length, 1, 'toggling 显示全部 off collapses auto-opened history');
  assert.equal(hHistFail.elements['btn-history'].hidden, true);
});
