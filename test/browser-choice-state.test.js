'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const snapshot = (permissionMode = 'tools', nativeBrowserSupported = true) => ({ permissionMode, nativeBrowserSupported });
function segment(from, until) {
  const start = html.indexOf(from), end = html.indexOf(until, start);
  assert(start >= 0 && end > start, 'Production browser-choice source boundaries exist: ' + from);
  return html.slice(start, end);
}
function fixture({ bound = false, language = 'zh' } = {}) {
  const elements = new Map(), requests = [], rendered = [], notices = [], pending = new Map();
  const b = { id: 'A', messages: [], toolsEnabled: !bound, ...(bound ? { workspaceBinding: {} } : {}) };
  let active = b;
  class Element {
    constructor() { this.style = {}; this.isConnected = true; this.attributes = {}; this.events = {}; this.hidden = false; this.disabled = false; this.checked = false; this.value = ''; this.options = Object.create(null); this.textContent = ''; }
    replaceChildren(...children) { this.textContent = children.map(n => n.textContent || String(n)).join(''); }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    removeAttribute(name) { delete this.attributes[name]; }
    querySelector(selector) { const match = /\[value=['\"]?([^'\"\]]+)/.exec(selector); return match ? (this.options[match[1]] ||= { disabled: false, title: '' }) : null; }
    addEventListener(name, fn) { (this.events[name] ||= []).push(fn); }
    dispatch(name) { for (const fn of this.events[name] || []) fn.call(this, { target: this }); }
    classList = { add() {}, toggle() {} };
  }
  const $ = selector => { if (!elements.has(selector)) elements.set(selector, new Element()); return elements.get(selector); };
  const context = vm.createContext({ b, $, activeBot: () => active, aguiBot: false, nativeBrowserBotId: null, nativeComputerMode: 'browser', nativeComputerSnapshotKey: null,
    appRecordingUi: null, appObservationUi: null,
    pendingFor: id => pending.get(id), activePending: () => pending.get(active.id), setBusy() {}, syncComposerTaskTargets() {},
    tr: (zh, en) => language === 'zh' ? zh : en, toast: value => notices.push(value),
    invalidateRuntimeHealth() {}, updateRuntimeHealthUi() {}, save() {}, flush: () => new Promise(() => {}),
    document: { activeElement: null }, window: { OpenBotComputerCapabilities: { render: (_el, value) => rendered.push(value) } },
    bridge: { computerCapabilities(id) { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      requests.push({ id, resolve, reject }); return promise; } }
  });
  vm.runInContext(segment('function nativeComputerCapabilityKey(', 'function clearNativeComputerChoice(){') + '\n' +
    segment('function syncAppObservationUi(){', '\n') + '\n' +
    segment('function clearNativeComputerChoice(){', 'function syncNativeBrowserChoice(){') + '\n' +
    segment('function syncNativeBrowserChoice(){', '\nfunction showNoEngineNotice(') + '\n' +
    segment("  var capabilityBox = $('#computer-capabilities');", "  var harnessInput = $('#cfg-harness');"), context);
  return { context, requests, rendered, notices, pending, b,
    button: $('#native-browser-toggle'), mode: $('#native-computer-mode'), choice: $('#native-browser-choice'), box: $('#computer-capabilities'),
    selectBot(value) { active = value; },
    async settle(value = snapshot(bound ? 'per-turn' : 'tools')) { await tick(); requests.at(-1).resolve(value); await tick(); },
    async fail() { await tick(); requests.at(-1).reject(new Error('Owned read failure')); await tick(); } };
}

for (const bound of [false, true]) test((bound ? 'bound per-turn' : 'personal tools-on') + ' choice stays disabled after capability failure and busy completion until a fresh successful query', async () => {
  const f = fixture({ bound });
  f.context.updateActiveBusy();
  assert.equal(f.button.disabled, true, 'no initial snapshot means no usable browser choice');
  assert.equal(f.mode.disabled, true);
  await f.settle(); assert.equal(f.button.disabled, false);
  f.context.refreshActiveComputerCapabilities(); await f.fail();
  assert.equal(f.button.disabled, true); assert.equal(f.mode.disabled, true);
  f.pending.set('A', { id: 'owned_run' }); f.context.updateActiveBusy();
  f.pending.delete('A'); f.context.updateActiveBusy();
  assert.equal(f.button.disabled, true, 'busy-to-idle must not revive a failed capability query');
  assert.equal(f.mode.disabled, true);
  f.context.refreshActiveComputerCapabilities(); await f.settle();
  assert.equal(f.button.disabled, false); assert.equal(f.mode.disabled, false);
  assert.equal(f.b.toolsEnabled, !bound, 'refreshing capabilities never changes a permission');
});

test('a superseded capability response cannot overwrite a newer unsupported or successful result', async () => {
  const f = fixture(); await f.settle();
  f.context.refreshActiveComputerCapabilities(); await tick(); const old = f.requests.at(-1);
  f.context.refreshActiveComputerCapabilities(); await f.settle(snapshot('tools', false));
  old.resolve(snapshot()); await tick(); f.context.updateActiveBusy();
  assert.equal(f.button.hidden, true); assert.equal(f.button.disabled, true);
  f.context.refreshActiveComputerCapabilities(); await tick(); const failedOld = f.requests.at(-1);
  f.context.refreshActiveComputerCapabilities(); await f.settle();
  failedOld.reject(new Error('Owned late failure')); await tick();
  assert.equal(f.button.hidden, false); assert.equal(f.button.disabled, false);
});

test('switching Bots cannot borrow the previous Bot’s capability or apply its late failure to the next Bot', async () => {
  const f = fixture({ bound: true }); await f.settle();
  f.context.refreshActiveComputerCapabilities(); await tick(); const old = f.requests.at(-1);
  f.selectBot({ id: 'B', toolsEnabled: true }); f.context.updateActiveBusy();
  assert.equal(f.button.disabled, true, 'A’s cached capabilities do not authorize the visible B choice');
  // A replacement settings view now owns the shared composer control.
  f.button.setAttribute('data-browser-bot', 'B'); f.button.setAttribute('data-browser-ready', 'true');
  f.button.setAttribute('data-browser-permission', 'tools'); f.context.updateActiveBusy();
  old.reject(new Error('Owned late A failure')); await tick();
  assert.equal(f.button.disabled, false, 'an old A failure cannot disable B’s verified choice');
  assert.equal(f.box.textContent, '');
});

test('a late success for an inactive or detached Bot does not replace the current capability view', async () => {
  for (const detached of [false, true]) {
    const f = fixture();
    if (detached) f.box.isConnected = false; else f.selectBot({ id: 'B', toolsEnabled: true });
    await f.settle();
    assert.equal(f.rendered.length, 0); assert.equal(f.button.hidden, true);
  }
});

test('a delayed refresh belonging to the old settings view cannot disable or query for the newly active Bot', async () => {
  const f = fixture(); await f.settle();
  f.selectBot({ id: 'B', toolsEnabled: true });
  f.button.setAttribute('data-browser-bot', 'B'); f.button.setAttribute('data-browser-ready', 'true');
  f.context.updateActiveBusy();
  const count = f.requests.length;
  await f.context.refreshComputerCapabilities();
  assert.equal(f.requests.length, count); assert.equal(f.button.disabled, false);
  assert.equal(f.button.getAttribute('data-browser-ready'), 'true');
});

test('enabling the tools switch cannot expose a usable choice before its snapshot save and capability refresh', async () => {
  const f = fixture(); f.b.toolsEnabled = false; await f.settle();
  f.context.refreshActiveComputerCapabilities(); await f.fail();
  // Obtain the real listener's element through the production lookup.
  const toolsSwitch = f.context.$('#cfg-tools-enabled'); toolsSwitch.checked = true; toolsSwitch.dispatch('change');
  assert.equal(f.b.toolsEnabled, true); assert.equal(f.button.disabled, true); assert.equal(f.mode.disabled, true);
  f.context.updateActiveBusy(); assert.equal(f.button.disabled, true);
});

for (const language of ['zh', 'en']) test(language + ' controls consistently describe the next message and automatic clearing after sending', async () => {
  const f = fixture({ language }); await f.settle();
  const next = language === 'zh' ? /下一条/ : /next message/i;
  const clears = language === 'zh' ? /发送后自动取消/ : /clears after sending/i;
  assert.match(f.button.textContent, next);
  assert.match(f.button.getAttribute('title'), clears);
  assert.match(f.button.getAttribute('aria-description'), clears);
  assert.equal(f.choice.hidden, false);
  f.button.onclick();
  assert.equal(f.context.nativeBrowserBotId, 'A'); assert.match(f.button.textContent, next);
  assert.equal(f.button.getAttribute('aria-pressed'), 'true');
  f.button.onclick(); assert.equal(f.context.nativeBrowserBotId, null);
  assert.equal(f.button.getAttribute('aria-pressed'), 'false');
});

test('the real send function consumes browser selection before dispatch and preserves it only on that pending run', async () => {
  const f = fixture(); await f.settle();
  f.button.onclick();
  Object.assign(f.context, { state: { showProgress: false }, CTX: { assemble: () => ({ stats: {}, messages: [] }) },
    modelContextOptions: () => ({}), now: () => 1, setPendingFor: (id, value) => f.pending.set(id, value),
    syncBrainActivity() {}, flush: () => new Promise(() => {}) });
  vm.runInContext(segment('function startReal(', '\nfunction failPending('), f.context);
  f.context.startReal(f.b, 'Owned message');
  assert.equal(f.context.nativeBrowserBotId, null);
  assert.equal(f.pending.get('A').computerUse, 'browser');
  assert.equal(f.button.getAttribute('aria-pressed'), 'false');
  f.pending.delete('A'); f.context.updateActiveBusy();
  assert.equal(f.context.nativeBrowserBotId, null, 'ending or failing a run never silently reselects browser use');
  assert.equal(f.button.disabled, false);
});
