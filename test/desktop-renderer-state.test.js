'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const turn = () => new Promise(resolve => setImmediate(resolve));

// Real renderer state/event code with a minimal DOM and deferred IPC receipts.
// This verifies ordering and failure handling; it is not visual acceptance.
function fixture() {
  const requests = [], elements = new Map();
  const timers = new Map();
  let nextTimer = 0, repaints = 0;
  const node = (dataset = {}) => {
    const listeners = new Map();
    return { dataset, value: '', textContent: '', selectionStart: 0, selectionEnd: 0,
      addEventListener: (name, fn) => listeners.set(name, fn),
      removeEventListener: (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); },
      emit(name = 'click', extra = {}) { listeners.get(name)?.({ currentTarget: this, preventDefault() {}, clientX: 1, clientY: 1, ...extra }); },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 820 }) };
  };
  const element = key => {
    if (!elements.has(key)) elements.set(key, node());
    return elements.get(key);
  };
  const newCard = () => {
    const value = node();
    value.querySelector = selector => element(selector.match(/\[data-ob-desktop-([^\]]+)\]/)[1]);
    value.querySelectorAll = selector => selector.includes('launch') ? ['editor', 'files', 'browser'].map(app => {
      const button = element('launch-' + app); button.dataset.obDesktopLaunch = app; return button;
    }) : selector.includes('save') ? [Object.assign(element('save'), { dataset: { obDesktopSave: 'owned.txt' } })] : [];
    return value;
  };
  let card = newCard();
  const root = { querySelector: () => card };
  const document = Object.assign(node(), { hidden: false, body: { contains: value => value === card } });
  const enqueue = (operation, body) => new Promise((resolve, reject) => requests.push({ operation, body, resolve, reject }));
  const window = { confirm: () => true, OpenBotBridge: {
    desktopRequest: body => enqueue(body.operation, body),
    desktopSaveFile: body => enqueue('save-file', body),
    desktopSelectFile: body => enqueue('select-file', body),
    dispatchTask: body => enqueue('dispatch', body)
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/openbot-desktop.js'), 'utf8'),
    { window, document, setTimeout(fn, delay) { const id = ++nextTimer; timers.set(id, { fn, delay }); return id; },
      clearTimeout(id) { timers.delete(id); }, console });
  const api = window.OpenBotDesktop, state = api.stateFor('owned');
  const frame = (extra = {}) => ({ ok: true, botId: 'owned', hostId: 'owned_node', screenDriverId: 'linux-desktop',
    screenId: 'desktop_owned', generation: 2, inputRevision: 3, dataUrl: 'data:image/png;base64,b3duZWQ=', ...extra });
  Object.assign(state, frame(), { running: true, owner: 'human', available: true, desktopEnabled: true,
    statusAt: Date.now(), shot: frame(), files: [{ name: 'owned.txt', size: 1 }], draftText: '保留草稿', taskDraft: 'owned task' });
  element('control').dataset.obDesktopControl = 'release';
  const repaint = () => { repaints++; card = newCard(); bind(); };
  const bind = () => api.bind(root, { id: 'owned', executionLocation: 'node' }, { rerender: repaint });
  bind();
  const fireTimer = delay => {
    const entry = [...timers].find(([, timer]) => timer.delay === delay);
    if (!entry) return false;
    timers.delete(entry[0]); entry[1].fn(); return true;
  };
  return { api, state, requests, element, frame, root, fireTimer, repaint, get repaints() { return repaints; } };
}

test('control, close and input invalidate older pending captures before any response can restore them', async () => {
  for (const operation of ['control', 'close', 'input']) {
    const f = fixture(), old = f.api.capture(f.state);
    await turn();
    assert.equal(f.requests[0].operation, 'capture');
    f.element(operation === 'input' ? 'send-key' : operation).emit();
    await turn();
    const next = operation === 'input' ? f.frame({ inputRevision: 4 }) : f.frame({ generation: 3,
      owner: 'agent', running: operation !== 'close' });
    f.requests[1].resolve(next); await turn();
    f.requests[0].resolve(f.frame({ dataUrl: 'old-capture' })); await old;
    assert.equal(f.state.generation, next.generation);
    assert.equal(f.state.inputRevision, next.inputRevision);
    assert.notEqual(f.state.shot?.dataUrl, 'old-capture');
    if (operation === 'input') {
      assert.equal(f.requests[2].operation, 'capture');
      f.requests[2].resolve(next); await turn();
      assert.equal(f.state.shot.inputRevision, 4);
    } else assert.equal(f.state.running, operation !== 'close');
    assert.equal(f.state.loading, false);
  }
});

test('capture cannot overwrite a newer status identity, generation or input revision', async () => {
  for (const changed of [{ hostId: 'other_node' }, { generation: 3 }, { inputRevision: 4 }]) {
    const f = fixture(), old = f.api.capture(f.state);
    await turn();
    f.element('refresh').emit(); await turn();
    f.requests[1].resolve(f.frame(changed)); await turn();
    f.requests[0].resolve(f.frame({ dataUrl: 'old-capture' })); await old;
    for (const [key, value] of Object.entries(changed)) assert.equal(f.state[key], value);
    assert.equal(f.state.shot, null);
    assert.equal(f.state.loading, false);
  }
});

test('failed and duplicate operations preserve running state, text drafts and file lists', async () => {
  const f = fixture(), originalFiles = f.state.files;
  for (const [button, operation] of [['send-text', 'input'], ['files', 'files']]) {
    const count = f.requests.length;
    f.element(button).emit(); f.element(button).emit(); await turn();
    assert.equal(f.requests.length, count + 1);
    assert.equal(f.requests[count].operation, operation);
    f.requests[count].resolve({ ok: false, message: 'owned refusal' }); await turn();
    assert.equal(f.state.busy, false);
    assert.equal(f.state.running, true);
    assert.equal(f.state.draftText, '保留草稿');
    assert.equal(f.element('text').value, '保留草稿');
    assert.equal(f.state.files, originalFiles);
    assert.equal(f.state.error, 'owned refusal');
  }
});

test('unknown input displays failure, preserves the draft and observes without replaying input', async () => {
  const f = fixture();
  f.element('send-text').emit(); await turn();
  f.requests[0].reject(new Error('owned acknowledgement lost')); await turn();
  assert.equal(f.state.error, 'owned acknowledgement lost');
  assert.equal(f.state.draftText, '保留草稿');
  assert.equal(f.state.shot, null);
  assert.equal(f.requests[1].operation, 'capture');
  f.element('send-text').emit(); await turn();
  assert.equal(f.requests.filter(request => request.operation === 'input').length, 1);
  f.requests[1].resolve(f.frame({ inputRevision: 4 })); await turn();
  assert.equal(f.state.shot.inputRevision, 4);
  assert.equal(f.state.draftText, '保留草稿');
});

test('native file and task promises are serialized and rejected receipts stay handled', async () => {
  for (const [button, operation] of [['save', 'save-file'], ['import', 'select-file'], ['dispatch', 'dispatch']]) {
    const f = fixture();
    f.element(button).emit(); f.element(button).emit(); await turn();
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].operation, operation);
    f.requests[0].reject(new Error('owned network failure')); await turn();
    assert.equal(f.state.error, 'owned network failure');
    assert.equal(f.state.busy, false);
    if (operation === 'dispatch') assert.equal(f.element('task-status').textContent, 'owned network failure');
    if (f.requests[1]) { f.requests[1].resolve(f.frame()); await turn(); }
  }
});

test('successful text input does not erase a newer draft or move its caret', async () => {
  const f = fixture(), text = f.element('text');
  f.element('send-text').emit(); await turn();
  text.value = '下一段文字'; text.selectionStart = text.selectionEnd = 2; text.emit('input');
  f.requests[0].resolve(f.frame({ inputRevision: 4 })); await turn();
  assert.equal(f.state.draftText, '下一段文字');
  assert.equal(text.value, '下一段文字');
  assert.equal(text.selectionStart, 2);
  assert.equal(text.selectionEnd, 2);
  f.requests[1].resolve(f.frame({ inputRevision: 4 })); await turn();
});

test('failed close refreshes status once, exposes explicit cleanup retry and preserves revoke access', async () => {
  const f = fixture();
  f.element('close').emit(); await turn();
  assert.equal(f.requests[0].operation, 'close');
  f.requests[0].resolve({ ok: false, code: 'DESKTOP_CLOSE_UNCONFIRMED', message: 'owned cleanup failure' });
  await turn(); await turn();
  assert.equal(f.requests[1].operation, 'status');
  f.requests[1].resolve(f.frame({ dataUrl: undefined, generation: 3, inputRevision: 4,
    running: false, owner: 'human', available: false, desktopEnabled: true,
    cleanupRequired: true }));
  await turn(); await turn();
  assert.equal(f.state.cleanupRequired, true);
  assert.equal(f.state.running, false);
  assert.equal(f.state.generation, 3);
  assert.equal(f.state.inputRevision, 4);
  assert.equal(f.state.shot, null);
  assert.equal(f.state.error, 'owned cleanup failure');
  assert.equal(f.requests.filter(request => request.operation === 'close').length, 1,
    'a failed close must not be retried by status refresh');
  const html = f.api.html({ bot: { id: 'owned', executionLocation: 'node' }, state: f.state });
  assert.match(html, /关闭桌面权限/);
  assert.match(html, /重试关闭/);
  assert.doesNotMatch(html, /data-ob-desktop-open/);
});

test('an explicit unavailable status fences stale descriptor availability and manual input', async () => {
  const f = fixture();
  Object.assign(f.state, { statusAt: Date.now(), available: false, running: true,
    driver: { available: true }, blocked: true });
  const html = f.api.html({ bot: { id: 'owned', executionLocation: 'node' }, state: f.state });
  assert.match(html, /data-ob-desktop-text[^>]*disabled/);
  assert.doesNotMatch(html, /人工接管/);
});

test('pending initial status is not reissued by a consecutive card rebind', async () => {
  const f = fixture();
  f.state.statusAt = 0;
  f.api.bind(f.root, { id: 'owned', executionLocation: 'node' });
  await turn();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].operation, 'status');
  f.api.bind(f.root, { id: 'owned', executionLocation: 'node' });
  await turn();
  assert.equal(f.requests.length, 1);
  assert.equal(f.state.busy, true);
  f.requests[0].resolve(f.frame({ running: false, available: true }));
  await turn();
  assert.equal(f.requests.length, 1);
});

test('failed initial status settles before a later rebind can request again', async () => {
  for (const settle of ['reject', 'error']) {
    const f = fixture();
    f.state.statusAt = 0;
    f.api.bind(f.root, { id: 'owned', executionLocation: 'node' });
    await turn();
    if (settle === 'reject') f.requests[0].reject(new Error('owned status timeout'));
    else f.requests[0].resolve({ ok: false, message: 'owned status refusal' });
    await turn(); await turn();
    const count = f.requests.length;
    assert.equal(f.state.busy, false);
    assert.ok(f.state.statusAt > 0);
    f.api.bind(f.root, { id: 'owned', executionLocation: 'node' });
    await turn();
    assert.equal(f.requests.length, count);
  }
});

test('a background capture cannot repaint away a pending single click', async () => {
  const f = fixture(), old = f.api.capture(f.state, f.repaint);
  await turn();
  f.element('img').emit('click', { detail: 1, clientX: 45, clientY: 67 });
  f.requests[0].resolve(f.frame({ inputRevision: 4, dataUrl: 'newer-frame' }));
  await old;
  assert.equal(f.repaints, 0, 'capture must defer repaint during the double-click interval');
  assert.equal(f.fireTimer(500), true, 'the pending pointer timer survives the screenshot receipt');
  await turn();
  const inputs = f.requests.filter(r => r.operation === 'input');
  assert.equal(inputs.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(inputs[0].body.action)),
    { type: 'click', button: 'left', clickCount: 1, x: 45, y: 67 });
  assert.equal(inputs[0].body.inputRevision, 3);
});

test('pending double click pauses new captures and sends just one double-click input', async () => {
  const f = fixture();
  f.element('img').emit('click', { detail: 1 });
  const capture = f.api.capture(f.state);
  await turn();
  assert.equal(f.requests.length, 0);
  await capture;
  f.element('img').emit('click', { detail: 2 });
  await turn();
  assert.equal(f.fireTimer(500), false);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].body.action.clickCount, 2);
});

test('disposing a card cancels its delayed click and releases the capture pause', async () => {
  const f = fixture();
  f.element('img').emit('click', { detail: 1 });
  f.root.querySelector().__obDesktopBinding.dispose();
  assert.equal(f.fireTimer(500), false);
  const capture = f.api.capture(f.state);
  await turn();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].operation, 'capture');
  f.requests[0].resolve(f.frame()); await capture;
});

test('an unconfirmed input remains visible after observation until a later confirmed input', async () => {
  const f = fixture();
  f.element('send-text').emit(); await turn();
  f.requests[0].reject(new Error('acknowledgement lost')); await turn();
  f.requests[1].resolve(f.frame({ inputRevision: 4 })); await turn();
  const html = () => f.api.html({ bot: { id: 'owned', executionLocation: 'node' } });
  assert.match(html(), /操作可能已执行/);
  assert.match(html(), /acknowledgement lost/);
  assert.equal(f.requests.filter(r => r.operation === 'input').length, 1);
  f.element('send-key').emit(); await turn();
  f.requests[2].resolve(f.frame({ inputRevision: 5 })); await turn();
  assert.doesNotMatch(html(), /操作可能已执行/);
  f.requests[3].resolve(f.frame({ inputRevision: 5 })); await turn();
});

test('a running desktop can be closed without a successful screenshot', async () => {
  const f = fixture();
  f.state.shot = null;
  f.state.loading = true;
  const html = f.api.html({ bot: { id: 'owned', executionLocation: 'node' } });
  assert.match(html, /data-ob-desktop-close (?!disabled)[^>]*>/);
  assert.match(html, /data-ob-desktop-send-key disabled/);
  f.element('close').emit(); await turn();
  assert.equal(f.requests[0].operation, 'close');
  assert.equal(f.requests[0].body.screenId, 'desktop_owned');
  assert.equal(f.requests[0].body.inputRevision, 3);
});

test('post-input observation repaints the replacement card without waiting for another poll', async () => {
  const f = fixture();
  f.element('send-key').emit(); await turn();
  f.requests[0].resolve(f.frame({ inputRevision: 4 })); await turn();
  assert.equal(f.repaints, 1, 'input receipt replaces the card');
  assert.equal(f.requests[1].operation, 'capture');
  f.requests[1].resolve(f.frame({ inputRevision: 4 })); await turn();
  assert.equal(f.state.shot.inputRevision, 4);
  assert.equal(f.repaints, 2, 'observation receipt updates the currently mounted card');
});
