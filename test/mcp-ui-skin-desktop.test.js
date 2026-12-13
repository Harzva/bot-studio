'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const cssSource = fs.readFileSync(path.join(root, 'renderer', 'openbot-mcp-skin.css'), 'utf8');
const htmlSource = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
const skinModule = require('../renderer/openbot-mcp-skin');

function makeFakeElement(tag, ownerDoc) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    ownerDocument: ownerDoc,
    _doc: ownerDoc,
    children: [],
    parentNode: null,
    dataset: {},
    attrs: {},
    events: {},
    style: {},
    hidden: false,
    disabled: false,
    tabIndex: 0,
    _value: '',
    _text: '',
    _classList: new Set(),
    get className() { return Array.from(el._classList).join(' '); },
    set className(val) { el._classList = new Set(String(val || '').trim().split(/\s+/).filter(Boolean)); },
    classList: {
      add: (...names) => names.forEach((n) => el._classList.add(n)),
      remove: (...names) => names.forEach((n) => el._classList.delete(n)),
      toggle: (name, force) => {
        const next = force === undefined ? !el._classList.has(name) : !!force;
        if (next) el._classList.add(name);
        else el._classList.delete(name);
      },
      contains: (name) => el._classList.has(name),
    },
    get firstChild() { return el.children[0] || null; },
    get childNodes() { return el.children; },
    setAttribute(name, value) {
      const str = String(value);
      el.attrs[name] = str;
      if (name === 'id') el.id = str;
      if (name === 'class') el.className = str;
      if (name === 'tabindex') el.tabIndex = Number(str);
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        el.dataset[key] = str;
      }
    },
    getAttribute(name) {
      if (name === 'id') return el.id || null;
      if (name === 'class') return el.className || null;
      return Object.prototype.hasOwnProperty.call(el.attrs, name) ? el.attrs[name] : null;
    },
    toggleAttribute(name, force) {
      const has = Object.prototype.hasOwnProperty.call(el.attrs, name);
      const next = force === undefined ? !has : Boolean(force);
      if (next) el.attrs[name] = '';
      else delete el.attrs[name];
      return next;
    },
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) {
        el.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    replaceChildren(...nodes) {
      el.children.forEach((c) => { c.parentNode = null; });
      el.children = [];
      el._text = '';
      nodes.forEach((n) => el.appendChild(n));
    },
    addEventListener(type, fn) {
      (el.events[type] ||= []).push(fn);
    },
    removeEventListener(type, fn) {
      if (!el.events[type]) return;
      el.events[type] = el.events[type].filter((f) => f !== fn);
    },
    dispatchEvent(ev) {
      const eventObj = Object.assign({ target: el, preventDefault() {}, stopPropagation() {} }, ev);
      for (const fn of (el.events[eventObj.type] || []).slice()) {
        fn.call(el, eventObj);
      }
      if (eventObj.type === 'keydown' && el.parentNode && typeof el.parentNode.dispatchEvent === 'function') {
        el.parentNode.dispatchEvent(eventObj);
      }
      return true;
    },
    click() {
      el.dispatchEvent({ type: 'click', target: el });
    },
    focus() {
      if (el._doc) el._doc.activeElement = el;
    },
    scrollIntoView() {},
    closest(sel) {
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        for (let n = el; n; n = n.parentNode) if (n._classList.has(cls)) return n;
      }
      if (sel.startsWith('#')) {
        const id = sel.slice(1);
        for (let n = el; n; n = n.parentNode) if (n.id === id) return n;
      }
      return null;
    },
    querySelectorAll(sel) {
      const results = [];
      const selectors = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
      const matchesOne = (node, part) => {
        if (part.startsWith('#')) return node.id === part.slice(1);
        if (part.startsWith('.')) return node._classList.has(part.slice(1));
        const attr = part.match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/);
        if (attr) {
          const val = node.getAttribute(attr[1]);
          return val !== null && (attr[2] === undefined || val === attr[2]);
        }
        return /^[a-z]+$/i.test(part) && node.tagName === part.toUpperCase();
      };
      const visit = (node) => {
        for (const child of node.children) {
          if (selectors.some((part) => matchesOne(child, part))) results.push(child);
          visit(child);
        }
      };
      visit(el);
      return results;
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] || null;
    },
  };
  Object.defineProperty(el, 'textContent', {
    get() { return el._text + el.children.map((c) => c.textContent).join(''); },
    set(v) { el._text = String(v ?? ''); el.children = []; },
  });
  Object.defineProperty(el, 'value', {
    get() { return el._value; },
    set(v) { el._value = String(v ?? ''); },
  });
  return el;
}

function createSkinDomFixture() {
  const doc = {
    documentElement: { lang: 'zh-CN' },
    activeElement: null,
    body: null,
    createElement(tag) { return makeFakeElement(tag, doc); },
    getElementById(id) { return doc.body.querySelector('#' + id); },
    querySelector(sel) { return doc.body.querySelector(sel); },
    querySelectorAll(sel) { return doc.body.querySelectorAll(sel); },
  };
  doc.body = doc.createElement('body');
  doc.activeElement = doc.body;

  const select = doc.createElement('select');
  select.id = 'set-mcp-ui-skin';
  for (const id of ['studio', 'kimi', 'rail', 'terminal']) {
    const opt = doc.createElement('option');
    opt.value = id;
    opt.textContent = id;
    select.appendChild(opt);
  }
  const generalStatus = doc.createElement('p');
  generalStatus.id = 'set-mcp-ui-skin-status';
  const openGalleryBtn = doc.createElement('button');
  openGalleryBtn.id = 'btn-open-mcp-skin-gallery';

  const section = doc.createElement('section');
  section.id = 'mcp-ui-skin-settings';
  const rootEl = doc.createElement('div');
  rootEl.id = 'mcp-ui-skin-root';
  section.appendChild(rootEl);

  doc.body.appendChild(select);
  doc.body.appendChild(generalStatus);
  doc.body.appendChild(openGalleryBtn);
  doc.body.appendChild(section);

  return { doc, select, generalStatus, openGalleryBtn, section, rootEl };
}

test('OpenBotMcpSkin renders 4 skin cards, syncs <select>, handles live updates, and stays truthful on failure', async (t) => {
  t.after(() => skinModule.destroy());

  assert.equal(skinModule.normalizeSkin('KIMI'), 'kimi');
  assert.equal(skinModule.normalizeSkin('unknown'), 'studio');
  assert.deepEqual(Object.keys(skinModule.SKINS), ['studio', 'kimi', 'rail', 'terminal']);

  const fx = createSkinDomFixture();
  let prefsListener = null;
  const setCalls = [];
  let failNextSet = false;

  const bridge = {
    getMcpUiPreferences: async () => ({
      ok: true,
      mcpUiSkin: 'kimi',
      availableSkins: ['studio', 'kimi', 'rail', 'terminal'],
      updatedAt: 1000,
    }),
    setMcpUiPreferences: async (input) => {
      setCalls.push(input);
      if (failNextSet) {
        return { ok: false, code: 'CLI_SCOPE_DENIED', message: '仅本机拥有者可修改 MCP 展示皮肤。' };
      }
      return {
        ok: true,
        mcpUiSkin: input.mcpUiSkin,
        availableSkins: ['studio', 'kimi', 'rail', 'terminal'],
        updatedAt: 2000,
      };
    },
    onMcpUiPreferencesChanged: (cb) => {
      prefsListener = cb;
      return () => { prefsListener = null; };
    },
  };

  let jumpCount = 0;
  await skinModule.init({
    document: fx.doc,
    bridge,
    root: fx.rootEl,
    select: fx.select,
    generalStatus: fx.generalStatus,
    openGalleryBtn: fx.openGalleryBtn,
    openAppsSkinSettings: () => {
      jumpCount += 1;
      fx.section.tabIndex = -1;
      fx.section.focus();
    },
  });

  const radiogroup = fx.rootEl.querySelector('[role="radiogroup"]');
  assert.ok(radiogroup);
  const cards = fx.rootEl.querySelectorAll('.ob-mcp-skin-card');
  assert.equal(cards.length, 4);
  assert.deepEqual(cards.map((c) => c.dataset.mcpSkin), ['studio', 'kimi', 'rail', 'terminal']);
  assert.equal(fx.select.value, 'kimi');
  assert.equal(cards.find((c) => c.dataset.mcpSkin === 'kimi').getAttribute('aria-checked'), 'true');
  assert.equal(cards.find((c) => c.dataset.mcpSkin === 'studio').getAttribute('aria-checked'), 'false');

  // Clicking a card updates via bridge.setMcpUiPreferences and syncs <select>.
  const railCard = cards.find((c) => c.dataset.mcpSkin === 'rail');
  railCard.click();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(setCalls[0], { mcpUiSkin: 'rail' });
  assert.equal(fx.select.value, 'rail');
  assert.equal(railCard.getAttribute('aria-checked'), 'true');

  // Changing <select> syncs back to the 4-card gallery.
  fx.select.value = 'terminal';
  fx.select.dispatchEvent({ type: 'change' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(setCalls[1], { mcpUiSkin: 'terminal' });
  assert.equal(cards.find((c) => c.dataset.mcpSkin === 'terminal').getAttribute('aria-checked'), 'true');

  // External MCP card switch updates both cards and <select> live.
  assert.equal(typeof prefsListener, 'function');
  prefsListener({ ok: true, mcpUiSkin: 'studio', updatedAt: 3000 });
  assert.equal(fx.select.value, 'studio');
  assert.equal(cards.find((c) => c.dataset.mcpSkin === 'studio').getAttribute('aria-checked'), 'true');

  // Keyboard navigation moves focus & selects next card.
  const studioCard = cards.find((c) => c.dataset.mcpSkin === 'studio');
  studioCard.focus();
  studioCard.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
  await new Promise((r) => setImmediate(r));
  assert.equal(fx.doc.activeElement, cards[1]);
  assert.equal(fx.select.value, 'kimi');

  // Jump button navigates and focuses #mcp-ui-skin-settings.
  fx.openGalleryBtn.click();
  assert.equal(jumpCount, 1);
  assert.equal(fx.doc.activeElement, fx.section);

  // Failure keeps previous skin selected and surfaces truthful status error.
  failNextSet = true;
  const ok = await skinModule.selectSkin('terminal');
  assert.equal(ok, false);
  assert.equal(fx.select.value, 'kimi');
  assert.equal(cards.find((c) => c.dataset.mcpSkin === 'kimi').getAttribute('aria-checked'), 'true');
  const statusEl = fx.rootEl.querySelector('[role="status"]');
  assert.equal(statusEl.dataset.state, 'error');
  assert.match(statusEl.textContent, /仅本机拥有者/);
  assert.equal(fx.generalStatus.dataset.state, 'error');
});

test('OpenBotMcpSkin reports unavailable desktop bridge truthfully', async (t) => {
  t.after(() => skinModule.destroy());
  const fx = createSkinDomFixture();

  const loaded = await skinModule.init({
    document: fx.doc,
    bridge: null,
    root: fx.rootEl,
    select: fx.select,
    generalStatus: fx.generalStatus,
  });
  assert.equal(loaded, false);
  const statusEl = fx.rootEl.querySelector('[role="status"]');
  assert.equal(statusEl.dataset.state, 'error');
  assert.match(statusEl.textContent, /桌面版/);

  const saved = await skinModule.selectSkin('rail');
  assert.equal(saved, false);
  assert.equal(fx.select.value, 'studio');
  assert.equal(statusEl.dataset.state, 'error');
});

test('openbot-mcp-skin.css hides @plus avatar overlays, enforces font-size >= 11px, zero emojis, and dark-mode rules', () => {
  assert.match(cssSource, /#header-bot-switcher\s+\.header-bot-option\s+\.bot-codex-home-tag/);
  assert.match(cssSource, /#bot-header\s+#btn-avatar\s+\.bot-codex-home-tag/);
  assert.match(cssSource, /#bot-list\s+\.bot-avatar-stack\s*>\s*\.bot-codex-home-tag/);
  assert.match(cssSource, /display:\s*none\s*!important/);

  assert.match(cssSource, /\.bot-avatar-stack\[data-codex-state="low"\]::after/);
  assert.match(cssSource, /\.bot-avatar-stack\[data-codex-state="unauthenticated"\]::after/);
  assert.match(cssSource, /\.bot-avatar-stack\[data-codex-state="expired"\]::after/);
  assert.doesNotMatch(cssSource, /\.bot-avatar-stack\[data-codex-state="available"\]::after/);

  assert.match(cssSource, /#bot-codex-account-pill\.codex-account-pill\[data-state="available"\]/);
  assert.match(cssSource, /@media\s*\(prefers-color-scheme:\s*dark\)/);
  assert.match(cssSource, /:where\(:root\[data-theme="dark"\],\s*body\[data-theme="dark"\],\s*body\.dark\)/);

  // Zero emojis
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(cssSource), false);
  const jsSource = fs.readFileSync(path.join(root, 'renderer', 'openbot-mcp-skin.js'), 'utf8');
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(jsSource), false);

  // Every font-size >= 11px
  const fontMatches = Array.from(cssSource.matchAll(/font-size\s*:\s*([0-9.]+)px/gi));
  assert(fontMatches.length > 0, 'expected font-size declarations in CSS');
  for (const m of fontMatches) {
    assert(Number(m[1]) >= 11, 'font-size must be >= 11px, got ' + m[0]);
  }
});

test('renderer/index.html integrates openbot-mcp-skin tags, avatar state attrs, hover titles, and settings controls', () => {
  const railIdx = htmlSource.indexOf('<link rel="stylesheet" href="openbot-rail-shortcuts.css">');
  const skinCssIdx = htmlSource.indexOf('<link rel="stylesheet" href="openbot-mcp-skin.css">');
  assert(railIdx > 0 && skinCssIdx > railIdx, 'openbot-mcp-skin.css must follow openbot-rail-shortcuts.css');

  const bridgesJsIdx = htmlSource.indexOf('<script src="openbot-desktop-bridges.js"></script>');
  const skinJsIdx = htmlSource.indexOf('<script src="openbot-mcp-skin.js"></script>');
  assert(bridgesJsIdx > 0 && skinJsIdx > bridgesJsIdx, 'openbot-mcp-skin.js must follow openbot-desktop-bridges.js');

  assert.match(htmlSource, /id="set-mcp-ui-skin"/);
  assert.match(htmlSource, /id="btn-open-mcp-skin-gallery"/);
  assert.match(htmlSource, /id="mcp-ui-skin-settings"/);
  assert.match(htmlSource, /id="mcp-ui-skin-root"/);

  // Extract botAvatarStack and verify data-codex-state is emitted onto .bot-avatar-stack
  const start = htmlSource.indexOf('function botAvatarStack(');
  assert(start > 0);
  let fnSrc = '';
  for (let end = htmlSource.indexOf('}', start); end >= 0; end = htmlSource.indexOf('}', end + 1)) {
    const candidate = htmlSource.slice(start, end + 1);
    try { new vm.Script('(' + candidate + ')'); fnSrc = candidate; break; } catch (_) {}
  }
  const ctx = vm.createContext({
    describeBotCodexHome: () => ({ pillState: 'low', tooltip: 'plus', avatarTag: '@plus' }),
    esc: (s) => String(s),
    remoteSignalMarkup: () => '',
    roleLabelFor: () => '主 BOT',
    state: { primaryBotId: 'other' },
  });
  vm.runInContext(fnSrc, ctx);
  const markup = ctx.botAvatarStack({ id: 'b1' }, '<svg></svg>', false);
  assert.match(markup, /class="bot-avatar-stack"[^>]*data-codex-state="low"/);
});
