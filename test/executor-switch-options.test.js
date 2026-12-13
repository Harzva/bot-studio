'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const AgentBrand = require('../renderer/openbot-agent-brand.js');

const sourcePath = path.join(__dirname, '../renderer/openbot-executor-switch.js');
const source = fs.readFileSync(sourcePath, 'utf8');

function createDomStub(lang = 'zh-CN') {
  const byId = new Map();
  const docListeners = new Map();

  function makeClassList(el) {
    const set = new Set();
    return {
      add(...names) { names.filter(Boolean).forEach(n => set.add(n)); el.className = Array.from(set).join(' '); },
      remove(...names) { names.forEach(n => set.delete(n)); el.className = Array.from(set).join(' '); },
      toggle(name, force) {
        const next = force === undefined ? !set.has(name) : Boolean(force);
        if (next) set.add(name);
        else set.delete(name);
        el.className = Array.from(set).join(' ');
        return next;
      },
      contains(name) { return set.has(name); },
      sync(raw) {
        set.clear();
        String(raw || '').split(/\s+/).filter(Boolean).forEach(n => set.add(n));
      }
    };
  }

  function makeElement(tag) {
    const tagUpper = String(tag || 'div').toUpperCase();
    let idValue = '';
    let classValue = '';
    let selectValue = '';
    const el = {
      tagName: tagUpper,
      children: [],
      parentElement: null,
      hidden: false,
      disabled: false,
      required: false,
      checked: false,
      title: '',
      placeholder: '',
      textContent: '',
      innerHTML: '',
      type: '',
      autocomplete: '',
      spellcheck: false,
      maxLength: 0,
      rows: 0,
      htmlFor: '',
      src: '',
      srcset: '',
      media: '',
      dataset: {},
      style: {},
      attributes: new Map(),
      listeners: new Map(),
      get id() { return idValue; },
      set id(val) {
        if (idValue && byId.get(idValue) === el) byId.delete(idValue);
        idValue = String(val || '');
        if (idValue) byId.set(idValue, el);
      },
      get className() { return classValue; },
      set className(val) { classValue = String(val || ''); classList.sync(classValue); },
      get value() {
        if (tagUpper === 'SELECT') return selectValue;
        return el._value || '';
      },
      set value(val) {
        const next = String(val ?? '');
        if (tagUpper === 'SELECT') selectValue = next;
        else el._value = next;
      },
      get options() {
        return el.children.filter(c => c.tagName === 'OPTION');
      },
      get isConnected() {
        let cur = el;
        while (cur.parentElement) cur = cur.parentElement;
        return cur.attached === true;
      },
      appendChild(child) {
        if (!child) return child;
        if (child.tagName === '#FRAGMENT') {
          child.children.slice().forEach(item => el.appendChild(item));
          child.children = [];
          return child;
        }
        if (child.parentElement) child.remove();
        child.parentElement = el;
        el.children.push(child);
        return child;
      },
      append(...nodes) { nodes.forEach(n => el.appendChild(n)); },
      replaceChildren(...nodes) {
        el.children.forEach(c => { c.parentElement = null; });
        el.children = [];
        nodes.forEach(n => el.appendChild(n));
      },
      remove() {
        if (el.parentElement) {
          const idx = el.parentElement.children.indexOf(el);
          if (idx >= 0) el.parentElement.children.splice(idx, 1);
          el.parentElement = null;
        }
      },
      setAttribute(name, val) { el.attributes.set(String(name), String(val)); },
      getAttribute(name) { return el.attributes.has(String(name)) ? el.attributes.get(String(name)) : null; },
      removeAttribute(name) { el.attributes.delete(String(name)); },
      addEventListener(type, fn) {
        if (!el.listeners.has(type)) el.listeners.set(type, []);
        el.listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = el.listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch(type, extra = {}) {
        const list = el.listeners.get(type) || [];
        const event = { type, target: el, preventDefault() {}, stopPropagation() {}, ...extra };
        list.forEach(fn => fn(event));
      },
      querySelector(selector) { return el.querySelectorAll(selector)[0] || null; },
      querySelectorAll(selector) {
        const out = [];
        const trimmed = String(selector || '').trim();
        const match = node => {
          if (trimmed.startsWith('.')) return node.classList.contains(trimmed.slice(1));
          if (trimmed.startsWith('#')) return node.id === trimmed.slice(1);
          if (trimmed === '[data-executor-id]') return typeof node.dataset.executorId === 'string';
          if (trimmed === '[data-visual-fallback]') return typeof node.dataset.visualFallback === 'string';
          return false;
        };
        const walk = node => {
          for (const child of node.children) {
            if (match(child)) out.push(child);
            walk(child);
          }
        };
        walk(el);
        return out;
      },
      insertAdjacentHTML() {},
      closest() { return null; },
      scrollIntoView() {},
      getClientRects() { return el.hidden ? [] : [{ width: 100, height: 24 }]; },
      focus() { document.activeElement = el; },
      select() {},
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      }
    };
    const classList = makeClassList(el);
    el.classList = classList;
    return el;
  }

  const body = makeElement('body');
  body.attached = true;
  const header = makeElement('header');
  header.id = 'bot-header';
  const composerMount = makeElement('span');
  composerMount.id = 'composer-executor-mount';
  body.appendChild(header);
  body.appendChild(composerMount);

  const document = {
    body,
    documentElement: { lang },
    activeElement: null,
    createElement: tag => makeElement(tag),
    createDocumentFragment: () => makeElement('#FRAGMENT'),
    getElementById: id => byId.get(id) || null,
    querySelector: selector => body.querySelector(selector),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener() {}
  };

  return { document, byId };
}

function loadOptionHooks(lang = 'zh-CN') {
  const { document } = createDomStub(lang);
  const root = {
    document,
    setTimeout: fn => { fn(); return 1; },
    clearTimeout() {},
    requestAnimationFrame: fn => { fn(); return 1; },
    matchMedia: () => ({ matches: false, addEventListener() {} })
  };
  root.window = root;
  const instrumented = source.replace('  root.OpenBotExecutorSwitch = {', `
    root.optionHooks = {
      CLAUDE_EFFORT_OPTIONS,
      CLAUDE_MODE_OPTIONS,
      GROK_EFFORT_OPTIONS,
      GROK_MODE_OPTIONS,
      PI_EFFORT_OPTIONS,
      ZCODE_MODE_OPTIONS,
      modeOptionsFor,
      effortOptionsFor,
      nativeModelPlaceholder,
      nativeModelTitle
    };
  root.OpenBotExecutorSwitch = {`);
  const context = vm.createContext(root);
  vm.runInContext(instrumented, context);
  return context.optionHooks;
}

function createInteractiveFixture({ executorId, transport = 'cli', model = '', executionMode = '', reasoningEffort = '', modelSelectionSupported = true, lang = 'zh-CN' }) {
  const { document, byId } = createDomStub(lang);
  const submitted = [];
  const executorRow = {
    id: executorId,
    kind: 'native',
    name: executorId,
    available: true,
    transport,
    transports: { [transport]: true },
    transportCapabilities: {
      [transport]: { modelSelectionSupported }
    }
  };
  const binding = {
    executorId,
    transport,
    model,
    executionMode,
    reasoningEffort,
    revision: 7,
    generation: 1
  };
  const bot = {
    id: 'bot-1',
    name: 'Test Bot',
    agent: {
      id: executorId.replace(/^agent:/, ''),
      transport,
      model,
      executionMode,
      reasoningEffort
    },
    executorBinding: binding
  };
  const bridge = {
    listExecutors: () => Promise.resolve({ ok: true, executors: [executorRow], defaultExecutorId: 'dsh' }),
    inspectExecutor: () => Promise.resolve({ ok: true, botId: 'bot-1', binding, state: { status: 'idle' }, busy: false }),
    inspectExecutorSettings: () => Promise.resolve({
      ok: true,
      botId: 'bot-1',
      row: executorRow,
      binding,
      state: { status: 'idle' },
      busy: false
    }),
    switchExecutor: req => {
      submitted.push(req);
      return Promise.resolve({
        ok: true,
        binding: {
          ...binding,
          model: req.model ?? binding.model,
          executionMode: req.executionMode ?? '',
          reasoningEffort: req.reasoningEffort ?? '',
          revision: binding.revision + 1
        }
      });
    }
  };

  const window = {
    document,
    grokbot: bridge,
    crypto: { randomUUID: () => 'req-uuid-1' },
    setTimeout: fn => { fn(); return 1; },
    clearTimeout() {},
    requestAnimationFrame: fn => { fn(); return 1; },
    matchMedia: () => ({ matches: false, addEventListener() {} })
  };
  window.window = window;

  const context = vm.createContext(window);
  vm.runInContext(source, context);
  context.OpenBotExecutorSwitch.init({
    bridge,
    getActiveBot: () => bot,
    isChatView: () => true
  });

  return {
    context,
    byId,
    submitted,
    async openDialog() {
      context.OpenBotExecutorSwitch.open();
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
    }
  };
}

function toHost(value) {
  return JSON.parse(JSON.stringify(value));
}

test('CLAUDE_EFFORT_OPTIONS, CLAUDE_MODE_OPTIONS, and GROK_MODE_OPTIONS match agreed values and bilingual labels', () => {
  const hooks = loadOptionHooks('zh-CN');

  assert.deepEqual(
    toHost(hooks.CLAUDE_EFFORT_OPTIONS.map(o => o.value)),
    ['', 'low', 'medium', 'high', 'xhigh', 'max']
  );
  assert.ok(hooks.CLAUDE_EFFORT_OPTIONS[0].modalZh.includes('默认'));
  assert.ok(hooks.CLAUDE_EFFORT_OPTIONS[0].modalEn.includes('Default'));

  assert.deepEqual(
    toHost(hooks.CLAUDE_MODE_OPTIONS.map(o => o.value)),
    ['', 'default', 'plan', 'accept-edits', 'auto', 'dont-ask', 'turbo']
  );
  assert.ok(hooks.CLAUDE_MODE_OPTIONS[0].modalZh.includes('默认'));
  assert.ok(hooks.CLAUDE_MODE_OPTIONS[0].modalEn.includes('Default'));
  assert.ok(hooks.CLAUDE_MODE_OPTIONS.find(o => o.value === 'default').modalZh.includes('manual'));
  assert.deepEqual(
    toHost(hooks.CLAUDE_MODE_OPTIONS.find(o => o.value === 'dont-ask')),
    { value: 'dont-ask', modalZh: '静默拒绝越权 (dont-ask)', modalEn: 'Deny unapproved (dont-ask)' }
  );
  assert.ok(hooks.CLAUDE_MODE_OPTIONS.find(o => o.value === 'turbo').modalZh.includes('bypassPermissions'));

  assert.deepEqual(
    toHost(hooks.GROK_MODE_OPTIONS.map(o => o.value)),
    ['', 'default', 'plan', 'accept-edits', 'auto', 'dont-ask', 'turbo']
  );
  assert.deepEqual(
    toHost(hooks.GROK_MODE_OPTIONS.find(o => o.value === 'dont-ask')),
    { value: 'dont-ask', modalZh: '静默拒绝越权 (dont-ask)', modalEn: 'Deny unapproved (dont-ask)' }
  );
});

test('modeOptionsFor and effortOptionsFor wire agent:claude cli, preserve pi/grok/zcode, and leave agy untouched', () => {
  const hooks = loadOptionHooks('zh-CN');
  const nativeRow = id => ({ id, kind: 'native' });

  assert.equal(hooks.modeOptionsFor(nativeRow('agent:claude'), 'cli', null), hooks.CLAUDE_MODE_OPTIONS);
  assert.equal(hooks.effortOptionsFor(nativeRow('agent:claude'), 'cli', null), hooks.CLAUDE_EFFORT_OPTIONS);

  assert.equal(hooks.modeOptionsFor(nativeRow('agent:grok'), 'cli', null), hooks.GROK_MODE_OPTIONS);
  assert.equal(hooks.effortOptionsFor(nativeRow('agent:grok'), 'cli', null), hooks.GROK_EFFORT_OPTIONS);
  assert.equal(hooks.effortOptionsFor(nativeRow('agent:pi'), 'cli', null), hooks.PI_EFFORT_OPTIONS);
  assert.deepEqual(toHost(hooks.modeOptionsFor(nativeRow('agent:pi'), 'cli', null)), []);
  assert.equal(hooks.modeOptionsFor(nativeRow('agent:zcode'), 'cli', null), hooks.ZCODE_MODE_OPTIONS);

  assert.deepEqual(toHost(hooks.modeOptionsFor(nativeRow('agent:claude'), 'acp', null)), []);
  assert.deepEqual(toHost(hooks.effortOptionsFor(nativeRow('agent:claude'), 'acp', null)), []);
  assert.deepEqual(toHost(hooks.modeOptionsFor({ id: 'dsh', kind: 'api' }, 'cli', null)), []);
  assert.deepEqual(toHost(hooks.effortOptionsFor({ id: 'agui:1234', kind: 'agui' }, 'cli', null)), []);

  assert.deepEqual(toHost(hooks.modeOptionsFor(nativeRow('agent:agy'), 'cli', null)), []);
  assert.deepEqual(toHost(hooks.effortOptionsFor(nativeRow('agent:agy'), 'cli', null)), []);
  assert.equal(hooks.nativeModelPlaceholder(nativeRow('agent:agy'), 'cli'), '留空以使用此协议的默认模型');
});

test('nativeModelPlaceholder and nativeModelTitle give concise helpful hints for claude and pi', () => {
  const zh = loadOptionHooks('zh-CN');
  const en = loadOptionHooks('en');
  const claude = { id: 'agent:claude', kind: 'native' };
  const pi = { id: 'agent:pi', kind: 'native' };

  assert.ok(zh.nativeModelPlaceholder(claude, 'cli').includes('sonnet / opus / 模型 ID'));
  assert.ok(en.nativeModelPlaceholder(claude, 'cli').includes('sonnet / opus / model ID'));
  assert.ok(zh.nativeModelTitle(claude, 'cli').includes('Claude Code'));
  assert.ok(en.nativeModelTitle(claude, 'cli').includes('Claude Code'));

  assert.ok(zh.nativeModelPlaceholder(pi, 'cli').includes('provider/model-id 或模型名'));
  assert.ok(en.nativeModelPlaceholder(pi, 'cli').includes('provider/model-id'));
  assert.ok(zh.nativeModelTitle(pi, 'cli').includes('Pi'));
  assert.ok(en.nativeModelTitle(pi, 'cli').includes('Pi'));
});

test('rendered dialog shows Claude CLI mode, effort, placeholder and submits exact switchExecutor request', async () => {
  const fixture = createInteractiveFixture({ executorId: 'agent:claude', transport: 'cli', lang: 'zh-CN' });
  await fixture.openDialog();

  const modelInput = fixture.byId.get('ob-executor-switch-model');
  const modeGroup = fixture.byId.get('ob-executor-switch-mode-group');
  const modeSelect = fixture.byId.get('ob-executor-switch-mode');
  const effortGroup = fixture.byId.get('ob-executor-switch-effort-group');
  const effortSelect = fixture.byId.get('ob-executor-switch-effort');
  const submitBtn = fixture.byId.get('ob-executor-switch-overlay').querySelector('.ob-executor-switch-submit');

  assert.equal(modelInput.hidden, false);
  assert.ok(modelInput.placeholder.includes('sonnet / opus / 模型 ID'));
  assert.ok(modelInput.title.includes('Claude Code'));
  assert.equal(modeGroup.hidden, false);
  assert.equal(effortGroup.hidden, false);

  assert.deepEqual(
    modeSelect.options.map(o => o.value),
    ['', 'default', 'plan', 'accept-edits', 'auto', 'dont-ask', 'turbo']
  );
  assert.deepEqual(
    effortSelect.options.map(o => o.value),
    ['', 'low', 'medium', 'high', 'xhigh', 'max']
  );

  modelInput.value = 'sonnet';
  modelInput.dispatch('input');
  modeSelect.value = 'dont-ask';
  modeSelect.dispatch('change');
  effortSelect.value = 'xhigh';
  effortSelect.dispatch('change');

  assert.equal(submitBtn.disabled, false);
  submitBtn.dispatch('click');
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(fixture.submitted.length, 1);
  assert.equal(fixture.submitted[0].executorId, 'agent:claude');
  assert.equal(fixture.submitted[0].transport, 'cli');
  assert.equal(fixture.submitted[0].model, 'sonnet');
  assert.equal(fixture.submitted[0].executionMode, 'dont-ask');
  assert.equal(fixture.submitted[0].reasoningEffort, 'xhigh');
});

test('rendered dialog shows Pi CLI model placeholder + effort and Grok dont-ask mode, while agy has none', async () => {
  const piFixture = createInteractiveFixture({ executorId: 'agent:pi', transport: 'cli', lang: 'en' });
  await piFixture.openDialog();
  assert.equal(piFixture.byId.get('ob-executor-switch-model').hidden, false);
  assert.ok(piFixture.byId.get('ob-executor-switch-model').placeholder.includes('provider/model-id'));
  assert.equal(piFixture.byId.get('ob-executor-switch-mode-group').hidden, true);
  assert.equal(piFixture.byId.get('ob-executor-switch-effort-group').hidden, false);
  assert.deepEqual(
    piFixture.byId.get('ob-executor-switch-effort').options.map(o => o.value),
    ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  );

  const grokFixture = createInteractiveFixture({ executorId: 'agent:grok', transport: 'cli', lang: 'zh-CN' });
  await grokFixture.openDialog();
  const grokModeSelect = grokFixture.byId.get('ob-executor-switch-mode');
  assert.ok(grokModeSelect.options.some(o => o.value === 'dont-ask' && o.textContent === '静默拒绝越权 (dont-ask)'));
  grokModeSelect.value = 'dont-ask';
  grokModeSelect.dispatch('change');
  grokFixture.byId.get('ob-executor-switch-overlay').querySelector('.ob-executor-switch-submit').dispatch('click');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(grokFixture.submitted.length, 1);
  assert.equal(grokFixture.submitted[0].executionMode, 'dont-ask');

  const agyFixture = createInteractiveFixture({ executorId: 'agent:agy', transport: 'cli', modelSelectionSupported: false });
  await agyFixture.openDialog();
  assert.equal(agyFixture.byId.get('ob-executor-switch-mode-group').hidden, true);
  assert.equal(agyFixture.byId.get('ob-executor-switch-effort-group').hidden, true);

  const agyLogo = AgentBrand.assetPaths('agent:agy');
  assert.equal(AgentBrand.brandId('agent:agy'), 'agy');
  assert.deepEqual(agyLogo, {
    brand: 'agy',
    light: 'assets/agent-logos/agy.svg',
    dark: 'assets/agent-logos/agy.svg'
  });
  assert.ok(fs.existsSync(path.join(__dirname, '../renderer', agyLogo.light)), 'Antigravity logo resolves to a packaged asset');
  assert.ok(source.includes("agy: 'Antigravity'"), 'executor switch retains the Antigravity display name');
  assert.ok(source.includes("'agent:agy': ['Google Antigravity 智能体，新绑定通过 ACP 接入；工具权限遵循 Antigravity 配置与 Bot Studio 审批',"), 'executor switch retains the Antigravity approval description');
  assert.ok(source.includes("'Google Antigravity agent; new bindings connect over ACP; tool permissions follow Antigravity settings and Bot Studio approval'],"));
});
