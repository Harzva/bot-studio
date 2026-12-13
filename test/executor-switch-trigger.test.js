'use strict';

// The executor switch trigger is a local-machine control. A node Bot runs the
// executor configured on its node, so the composer must not offer the local
// switch for it; this fixture pins that behavior without launching an App.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../renderer/openbot-executor-switch.js'), 'utf8');

function makeElement(tag) {
  const element = {
    tagName: String(tag || 'div').toUpperCase(), children: [], parentElement: null,
    className: '', id: '', hidden: false, textContent: '', dataset: {}, handlers: new Map(),
    style: {}, attributes: new Map(),
    get isConnected() { let node = element; while (node.parentElement) node = node.parentElement; return node.attached === true; },
    appendChild(child) { child.parentElement = element; element.children.push(child); return child; },
    append(...nodes) { nodes.forEach(node => element.appendChild(node)); },
    replaceChildren(...nodes) { element.children.forEach(child => { child.parentElement = null; }); element.children = []; nodes.forEach(node => element.appendChild(node)); },
    remove() { if (element.parentElement) { const at = element.parentElement.children.indexOf(element); if (at >= 0) element.parentElement.children.splice(at, 1); } element.parentElement = null; },
    setAttribute(name, value) { element.attributes.set(String(name), String(value)); },
    getAttribute(name) { return element.attributes.has(String(name)) ? element.attributes.get(String(name)) : null; },
    addEventListener(name, handler) { element.handlers.set(String(name), handler); },
    removeEventListener(name, handler) { if (element.handlers.get(String(name)) === handler) element.handlers.delete(String(name)); },
    closest(selector) {
      assert.match(selector, /^\.[a-z0-9_-]+$/i);
      for (let node = element; node; node = node.parentElement) {
        if (node.className.split(/\s+/).includes(selector.slice(1))) return node;
      }
      return null;
    },
    querySelector(selector) { return element.querySelectorAll(selector)[0] || null; },
    querySelectorAll(selector) {
      const key = String(selector || '').replace(/^[.\[]/, '').replace(/[\]"]+$/, '').split('"')[0];
      const found = [];
      const walk = node => { node.children.forEach(child => { if (child.className === key || child.dataset[key] === 'true' || child.id === key) found.push(child); walk(child); }); };
      walk(element);
      return found;
    },
    focus() {},
    contains() { return false; }
  };
  return element;
}

function fixture() {
  const header = makeElement('header');
  header.attached = true;
  const identity = makeElement('div');
  identity.className = 'header-identity';
  header.appendChild(identity);
  const composerMount = makeElement('span');
  composerMount.id = 'composer-executor-mount';
  const document = {
    body: makeElement('body'),
    documentElement: { lang: 'zh-CN' },
    addEventListener() {}, removeEventListener() {},
    getElementById: id => (id === 'bot-header' ? header : id === 'composer-executor-mount' ? composerMount : null),
    createElement: tag => makeElement(tag),
    activeElement: null
  };
  document.body.attached = true;
  document.body.appendChild(composerMount);
  const bridge = {
    listExecutors: () => Promise.resolve({ ok: true, executors: [] }),
    inspectExecutor: () => Promise.resolve({ ok: true }),
    switchExecutor: () => Promise.resolve({ ok: true })
  };
  let bot = null;
  const window = {
    document, grokbot: bridge,
    setTimeout: () => 1, clearTimeout() {},
    requestAnimationFrame: () => 1,
    matchMedia: () => ({ matches: false, addEventListener() {} })
  };
  window.window = window;
  const context = vm.createContext(window);
  vm.runInContext(source, context);
  const chat = { value: true };
  context.OpenBotExecutorSwitch.init({
    bridge,
    getActiveBot: () => bot,
    isChatView: () => chat.value
  });
  return {
    window, header, identity, composerMount,
    triggerConnected: () => !!(identity.children.concat(header.children).find(child => child.dataset.executorSwitchTrigger === 'true') || header.querySelector('[data-executor-switch-trigger]')),
    composerTriggerConnected: () => composerMount.children.some(child => child.dataset.executorSwitchTrigger === 'true'),
    setBot: value => { bot = value; context.OpenBotExecutorSwitch.sync(); },
    setChat: value => { chat.value = value; context.OpenBotExecutorSwitch.sync(); }
  };
}

const localBot = { id: 'local-1', name: '本机 Bot', harness: 'dsh' };
const nodeBot = { id: 'nas-1', name: 'NAS Bot', executionLocation: 'node', nodeHostId: 'nas_host' };

test('the local executor trigger mounts only below the composer', () => {
  const f = fixture();
  f.setBot(localBot);
  assert.equal(f.triggerConnected(), false);
  assert.equal(f.composerTriggerConnected(), true);
});

test('a node Bot never offers the local executor switch, and it returns when the Bot is back on this machine', () => {
  const f = fixture();
  f.setBot(localBot);
  assert.equal(f.composerTriggerConnected(), true);
  f.setBot(nodeBot);
  assert.equal(f.composerTriggerConnected(), false, 'node Bot must not show the local executor trigger');
  f.setBot(localBot);
  assert.equal(f.composerTriggerConnected(), true, 'trigger returns after the Bot moves back to local');
});

test('leaving the chat view still removes the trigger for either Bot kind', () => {
  const f = fixture();
  f.setBot(nodeBot);
  assert.equal(f.triggerConnected(), false);
  f.setBot(localBot);
  assert.equal(f.composerTriggerConnected(), true);
  f.setChat(false);
  assert.equal(f.triggerConnected(), false);
  assert.equal(f.composerTriggerConnected(), false);
});
