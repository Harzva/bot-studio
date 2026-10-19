'use strict';

// A small DOM harness for the workspace renderer. It intentionally exercises
// the shipped renderer source through its public API instead of duplicating
// the state helpers in a second module. The harness only implements the DOM
// selectors and form controls used by this dialog.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'renderer/openbot-agent-workspace.js'), 'utf8');

const decode = value => String(value || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

class Element {
  constructor(tag = 'div', attrs = {}) {
    this.tagName = tag.toUpperCase(); this.attributes = Object.create(null); this.children = [];
    this.parentNode = null; this.listeners = Object.create(null); this.classList = {
      add: (...names) => names.forEach(name => { this._classes().add(name); }),
      remove: (...names) => names.forEach(name => { this._classes().delete(name); }),
      contains: name => this._classes().has(name)
    };
    this.hidden = false; this.disabled = false; this.value = ''; this.textContent = '';
    this.innerHTML = ''; this.open = false; this.isConnected = true;
    Object.entries(attrs).forEach(([key, value]) => this.setAttribute(key, value));
  }
  _classes() { return this._classSet || (this._classSet = new Set(String(this.attributes.class || '').split(/\s+/).filter(Boolean))); }
  append(child) { child.parentNode = this; this.children.push(child); return child; }
  setAttribute(key, value = '') { this.attributes[key] = String(value); if (key === 'disabled') this.disabled = true; }
  getAttribute(key) { return Object.hasOwn(this.attributes, key) ? this.attributes[key] : null; }
  hasAttribute(key) { return Object.hasOwn(this.attributes, key); }
  removeAttribute(key) { delete this.attributes[key]; if (key === 'disabled') this.disabled = false; }
  matches(selector) {
    selector = String(selector || '').trim();
    if (selector.includes(',')) return selector.split(',').some(part => this.matches(part));
    const not = selector.match(/^([a-z0-9-]+)?\:not\(\[([^=\]]+)(?:=["']?([^\]"']+)["']?)?\)$/i);
    if (not) return (!not[1] || this.tagName.toLowerCase() === not[1].toLowerCase()) && !this.hasAttribute(not[2]);
    const id = selector.match(/^#([\w-]+)$/); if (id) return this.getAttribute('id') === id[1];
    const tagAttr = selector.match(/^([a-z0-9-]+)?\[([^=\]]+)(?:=["']?([^\]"']+)["']?)?\]$/i);
    if (tagAttr) return (!tagAttr[1] || this.tagName.toLowerCase() === tagAttr[1].toLowerCase()) && this.hasAttribute(tagAttr[2]) && (tagAttr[3] == null || this.getAttribute(tagAttr[2]) === decode(tagAttr[3]));
    const attr = selector.match(/^\[([^=\]]+)(?:=["']?([^\]"']+)["']?)?\]$/i);
    if (attr) return this.hasAttribute(attr[1]) && (attr[2] == null || this.getAttribute(attr[1]) === decode(attr[2]));
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }
  querySelectorAll(selector) {
    selector = String(selector || '').trim();
    if (selector.includes(',')) {
      const all = [];
      selector.split(',').forEach(part => this.querySelectorAll(part.trim()).forEach(node => { if (!all.includes(node)) all.push(node); }));
      return all;
    }
    if (/\s/.test(selector)) {
      const parts = selector.split(/\s+/);
      const leaf = this.querySelectorAll(parts.pop());
      return leaf.filter(node => {
        let current = node.parentNode;
        for (let index = parts.length - 1; index >= 0; index -= 1) {
          while (current && !current.matches(parts[index])) current = current.parentNode;
          if (!current) return false;
          current = current.parentNode;
        }
        return true;
      });
    }
    const found = [];
    const walk = node => { node.children.forEach(child => { if (child.matches(selector)) found.push(child); walk(child); }); };
    walk(this); return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  contains(node) { let current = node; while (current) { if (current === this) return true; current = current.parentNode; } return false; }
  focus() {}
  closest(selector) { let current = this; while (current) { if (current.matches(selector)) return current; current = current.parentNode; } return null; }
  addEventListener(type, handler) { (this.listeners[type] || (this.listeners[type] = [])).push(handler); }
  dispatchEvent(event) { event.target = event.target || this; event.preventDefault = event.preventDefault || (() => {}); (this.listeners[event.type] || []).forEach(handler => handler(event)); }
  set innerHTML(value) {
    this._innerHTML = String(value || '');
    if (this.getAttribute && this.getAttribute('id') === 'aw-agent-list') parseCards(this, this._innerHTML);
    if (this.tagName === 'SELECT') parseOptions(this, this._innerHTML);
  }
  get innerHTML() { return this._innerHTML; }
}

function attrsFrom(tag) {
  const attrs = {};
  for (const match of String(tag).matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) {
    if (['select', 'option', 'textarea', 'article', 'button', 'details', 'div', 'span', 'p', 'label'].includes(match[1])) continue;
    attrs[match[1]] = match[2] == null ? '' : decode(match[2]);
  }
  return attrs;
}

function parseOptions(select, html) {
  select.children = [];
  let selected = '';
  for (const match of String(html).matchAll(/<option([^>]*)>([\s\S]*?)<\/option>/gi)) {
    const attrs = attrsFrom(match[1]); const option = new Element('option', attrs);
    option.textContent = decode(match[2]); option.value = attrs.value || '';
    if (Object.hasOwn(attrs, 'selected')) selected = option.value;
    select.append(option);
  }
  select.value = selected;
}

function parseCards(listNode, html) {
  listNode.children = [];
  for (const match of String(html).matchAll(/<article([^>]*)>([\s\S]*?)<\/article>/gi)) {
    const card = new Element('article', attrsFrom(match[1]));
    const body = match[2];
    const controls = [];
    const patterns = [
      ['select', /<select([^>]*)>([\s\S]*?)<\/select>/gi],
      ['textarea', /<textarea([^>]*)>([\s\S]*?)<\/textarea>/gi],
      ['button', /<button([^>]*)>([\s\S]*?)<\/button>/gi],
      ['details', /<details([^>]*)>([\s\S]*?)<\/details>/gi]
    ];
    patterns.forEach(([tag, pattern]) => {
      for (const match of body.matchAll(pattern)) controls.push({ tag, attrs:match[1], content:match[2], index:match.index });
    });
    controls.sort((left, right) => left.index - right.index);
    for (const control of controls) {
      const element = new Element(control.tag, attrsFrom(control.attrs));
      const content = control.content;
      if (element.tagName === 'SELECT') { element.innerHTML = content; }
      else if (element.tagName === 'TEXTAREA') { element.value = decode(content); element.textContent = element.value; }
      else if (element.tagName === 'DETAILS') { element.open = false; }
      card.append(element);
    }
    const rowStatus = new Element('span', { 'data-aw-row-status': '' }); card.append(rowStatus);
    listNode.append(card);
  }
}

function createDocument() {
  const body = new Element('body');
  const root = new Element('div', { id: 'agent-mask' }); body.append(root);
  const nodes = {};
  const ids = ['aw-error', 'aw-error-message', 'aw-loading', 'aw-empty', 'aw-agent-list', 'aw-missing', 'aw-missing-list', 'aw-missing-count', 'aw-workspace-title', 'aw-workspace-meta', 'aw-status', 'aw-refresh', 'aw-onboard'];
  ids.forEach(id => { nodes[id] = new Element(id === 'aw-agent-list' ? 'section' : 'div', { id }); root.append(nodes[id]); });
  nodes['aw-onboard'].tagName = 'BUTTON'; nodes['aw-refresh'].tagName = 'BUTTON';
  const document = {
    body, activeElement: body,
    getElementById: id => nodes[id] || (id === 'agent-mask' ? root : null),
    querySelector: selector => selector === '#agent-mask' ? root : root.querySelector(selector),
    querySelectorAll: selector => root.querySelectorAll(selector),
    addEventListener: (type, handler) => body.addEventListener(type, handler)
  };
  return { document, root, nodes };
}

function fixtureSnapshot(overrides = {}) {
  const bot = {
    id: 'awb_codex', name: 'Codex Bot', agentId: 'codex', vendor: 'OpenAI', version: '1.2.3', installed: true,
    model: 'model-a', reasoningEffort: 'high', specialties: ['代码审查'], modelStatus: 'live',
    models: [
      { id: 'model-a', name: 'Model A', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low' },
      { id: 'model-b', name: 'Model B', reasoningEfforts: ['low'], defaultReasoningEffort: 'low' }
    ], quotaSummary: { state: 'available', remainingPercent: 80 }, quota: { source: 'fixture' }
  };
  return { ok: true, workspace: { id: 'aw_test', name: '智能体工作空间' }, agents: [{ id: 'codex', name: 'Codex', vendor: 'OpenAI', installed: true, features: ['models'] }], bots: [{ ...bot, ...(overrides.bot || {}) }], ...(overrides.errors ? { errors: overrides.errors } : {}) };
}

function loadRenderer(bridge) {
  const { document, root, nodes } = createDocument();
  const window = { grokbot: bridge, CSS: { escape: value => String(value) }, setTimeout, clearTimeout };
  const context = { window, document, console, Date, Array, String, Object, Promise, Error, isFinite, setTimeout, clearTimeout };
  vm.runInNewContext(source, context, { filename: 'openbot-agent-workspace.js' });
  return { api: window.OpenBotAgentWorkspace, document, root, nodes };
}

function clone(value) { return structuredClone(value); }
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

test('renderer clears stale reasoning when switching to the adapter default model and disables empty selectors', async () => {
  let current = fixtureSnapshot(); const calls = [];
  const bridge = {
    agentWorkspaceSnapshot: async () => clone(current),
    refreshAgentWorkspace: async () => clone(current),
    configureAgentWorkspace: async payload => { calls.push(payload); current = fixtureSnapshot({ bot: { ...current.bots[0], model: payload.model, reasoningEffort: payload.reasoningEffort, specialties: payload.specialties } }); return clone(current); }
  };
  const { api, root } = loadRenderer(bridge); await api.open();
  const card = root.querySelector('[data-aw-bot="awb_codex"]'); const model = card.querySelector('[data-aw-model]'); const effort = card.querySelector('[data-aw-effort]');
  assert.equal(model.value, 'model-a'); assert.equal(effort.disabled, false);
  model.value = ''; root.dispatchEvent({ type: 'change', target: model });
  assert.equal(effort.value, ''); assert.equal(effort.disabled, true);
  root.dispatchEvent({ type: 'click', target: card.querySelector('[data-aw-save]') }); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), { botId: 'awb_codex', specialties: ['代码审查'], model: null, reasoningEffort: null });
});

test('renderer retains only dirty fields across refresh and surfaces partial status as a warning', async () => {
  let current = fixtureSnapshot(); const calls = [];
  const bridge = {
    agentWorkspaceSnapshot: async () => clone(current),
    refreshAgentWorkspace: async () => clone({ ...current, errors: [{ botId: 'awb_codex', code: 'INSPECTION_PARTIAL', message: '未能读取最新额度' }] }),
    configureAgentWorkspace: async payload => { calls.push(payload); current = fixtureSnapshot({ bot: { ...current.bots[0], ...payload, model: payload.model, reasoningEffort: payload.reasoningEffort } }); return clone(current); }
  };
  const { api, root, nodes } = loadRenderer(bridge); await api.open();
  const card = root.querySelector('[data-aw-bot="awb_codex"]'); const specialties = card.querySelector('[data-aw-specialties]');
  specialties.value = '本地工具'; root.dispatchEvent({ type: 'input', target: specialties });
  current = fixtureSnapshot({ bot: { model: null, reasoningEffort: null, specialties: ['后台更新'] } });
  await api.refresh();
  const refreshed = root.querySelector('[data-aw-bot="awb_codex"]');
  assert.equal(refreshed.querySelector('[data-aw-model]').value, '');
  assert.equal(refreshed.querySelector('[data-aw-effort]').value, '');
  assert.equal(refreshed.querySelector('[data-aw-specialties]').value, '本地工具');
  assert.equal(nodes['aw-status'].getAttribute('data-tone'), 'warn');
  assert.match(nodes['aw-status'].textContent, /部分状态未读取/);
  root.dispatchEvent({ type: 'click', target: refreshed.querySelector('[data-aw-save]') }); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), { botId: 'awb_codex', specialties: ['本地工具'], model: null, reasoningEffort: null });
});

test('late save response cannot discard a newer draft after close and reopen', async () => {
  let current = fixtureSnapshot(); let save;
  const bridge = {
    agentWorkspaceSnapshot: async () => clone(current),
    configureAgentWorkspace: async payload => {
      save = deferred();
      save.resolveWith = value => { current = clone(value); save.resolve(value); };
      return save.promise;
    }
  };
  const { api, root } = loadRenderer(bridge); await api.open();
  let card = root.querySelector('[data-aw-bot="awb_codex"]');
  const specialties = card.querySelector('[data-aw-specialties]'); specialties.value = '第一次'; root.dispatchEvent({ type: 'input', target: specialties });
  root.dispatchEvent({ type: 'click', target: card.querySelector('[data-aw-save]') }); await new Promise(resolve => setImmediate(resolve));
  api.close(); await api.open();
  card = root.querySelector('[data-aw-bot="awb_codex"]');
  card.querySelector('[data-aw-specialties]').value = '更新后的草稿'; root.dispatchEvent({ type: 'input', target: card.querySelector('[data-aw-specialties]') });
  save.resolveWith(fixtureSnapshot({ bot: { specialties: ['第一次'] } })); await new Promise(resolve => setImmediate(resolve));
  assert.equal(root.querySelector('[data-aw-bot="awb_codex"] [data-aw-specialties]').value, '更新后的草稿');
});

test('closing and reopening during overlapping refreshes restores controls exactly once', async () => {
  let current = fixtureSnapshot(); const refreshes = [];
  const bridge = {
    agentWorkspaceSnapshot: async () => clone(current),
    refreshAgentWorkspace: async () => { const wait = deferred(); refreshes.push(wait); return wait.promise; }
  };
  const { api, root } = loadRenderer(bridge); await api.open();
  let card = root.querySelector('[data-aw-bot="awb_codex"]');
  const model = card.querySelector('[data-aw-model]'); assert.equal(model.disabled, false);
  const first = api.refresh(); await new Promise(resolve => setImmediate(resolve)); assert.equal(model.disabled, true);
  api.close(); assert.equal(model.disabled, false);
  await api.open();
  card = root.querySelector('[data-aw-bot="awb_codex"]');
  const reopenedModel = card.querySelector('[data-aw-model]'); assert.equal(reopenedModel.disabled, false);
  const second = api.refresh(); await new Promise(resolve => setImmediate(resolve));
  refreshes[1].resolve(clone(current)); await second; assert.equal(root.querySelector('[data-aw-bot="awb_codex"] [data-aw-model]').disabled, false);
  refreshes[0].resolve(clone(current)); await first; assert.equal(root.querySelector('[data-aw-bot="awb_codex"] [data-aw-model]').disabled, false);
});

