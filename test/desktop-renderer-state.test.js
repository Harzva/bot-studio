'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const turn = () => new Promise(resolve => setImmediate(resolve));

// Real renderer state/event code with a minimal DOM and deferred IPC receipts.
// This verifies ordering and failure handling; it is not visual acceptance.
function fixture(options = {}) {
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
  const frame = (extra = {}) => ({ ok: true, previewSupported: true, botId: 'owned', hostId: 'owned_node', screenDriverId: 'linux-desktop',
    screenId: 'desktop_owned', generation: 2, inputRevision: 3, dataUrl: 'data:image/png;base64,b3duZWQ=', ...extra });
  Object.assign(state, frame(), { running: true, owner: 'human', available: true, desktopEnabled: true,
    statusAt: Date.now(), previewSupported: options.previewSupported !== false, shot: frame(), files: [{ name: 'owned.txt', size: 1 }], draftText: '保留草稿', taskDraft: 'owned task' });
  element('control').dataset.obDesktopControl = 'release';
  const repaint = () => {
    repaints++; elements.clear(); card = newCard();
    element('control').dataset.obDesktopControl = state.owner === 'human' ? 'release' : 'takeover';
    element('task-status').textContent = state.taskNotice || '任务状态由现有审批与任务面板返回。';
    bind();
  };
  const bind = () => api.bind(root, { id: 'owned', executionLocation: 'node' }, { rerender: repaint });
  bind();
  const fireTimer = (delay, occurrence) => {
    const matches = [...timers].filter(([, timer]) => timer.delay === delay);
    const entry = matches[occurrence === undefined ? matches.length - 1 : occurrence];
    if (!entry) return false;
    timers.delete(entry[0]); entry[1].fn(); return true;
  };
  return { api, state, requests, element, frame, root, fireTimer, repaint, document,
    get timers() { return [...timers.values()].map(timer => timer.delay); },
    get repaints() { return repaints; } };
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
    if (operation === 'dispatch') {
      assert.match(f.element('task-status').textContent, /owned network failure/);
      assert.match(f.element('task-status').textContent, /未确认任务提交结果.*避免重复派发/);
    }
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
  assert.deepEqual(f.timers, [500], 'double click removes only its own timer, not background preview');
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

test('a lost connection removes stale input authority and recovers by status then observation only', async () => {
  const f = fixture(), capture = f.api.capture(f.state, f.repaint);
  await turn();
  f.requests[0].reject(new Error('connection interrupted')); await capture; await turn();
  assert.equal(f.state.shot, null);
  assert.equal(f.state.recoveryNeeded, true);
  assert.match(f.api.html({ bot: { id: 'owned', executionLocation: 'node' } }), /连接待恢复/);
  f.element('send-key').emit(); await turn();
  assert.equal(f.requests.length, 1, 'old frame cannot authorize input while disconnected');
  assert.equal(f.fireTimer(4000), true);
  await turn();
  assert.equal(f.requests[1].operation, 'status');
  f.requests[1].resolve(f.frame({ generation: 4, inputRevision: 0, running: true, available: true }));
  await turn();
  assert.equal(f.requests[2].operation, 'capture');
  assert.equal(f.requests[2].body.generation, 4);
  f.requests[2].resolve(f.frame({ generation: 4, inputRevision: 0 }));
  await turn(); await turn();
  assert.equal(f.state.recoveryNeeded, false);
  assert.equal(f.state.shot.generation, 4);
  assert.deepEqual(f.requests.map(r => r.operation), ['capture', 'status', 'capture']);
  assert.deepEqual(f.timers, [500], 'only the active card owns one low-frame-rate preview timer');
});

test('recovery backs off, pauses when hidden and does not reopen a stopped remote session', async () => {
  const f = fixture(), capture = f.api.capture(f.state, f.repaint);
  await turn();
  f.requests[0].resolve({ ok: false, message: 'node unreachable' }); await capture; await turn();
  assert.equal(f.fireTimer(4000), true); await turn();
  f.requests[1].reject(new Error('still offline')); await turn(); await turn();
  assert.equal(f.fireTimer(8000), true); await turn();
  f.requests[2].resolve({ ok: false, message: 'still offline' }); await turn(); await turn();
  assert.deepEqual(f.timers, [16000]);
  f.document.hidden = true; f.document.emit('visibilitychange'); await turn();
  assert.deepEqual(f.timers, []);
  f.document.hidden = false; f.document.emit('visibilitychange'); await turn();
  assert.equal(f.requests[3].operation, 'status');
  f.requests[3].resolve(f.frame({ running: false, generation: 5, inputRevision: 0 }));
  await turn(); await turn();
  assert.equal(f.state.running, false);
  assert.equal(f.state.recoveryNeeded, false);
  assert.equal(f.requests.length, 4);
  assert(!f.requests.some(r => ['input', 'open', 'control'].includes(r.operation)));
});

test('import refreshes files using its acknowledged revision and shows a persistent receipt', async () => {
  const f = fixture();
  f.element('import').emit(); await turn();
  f.requests[0].resolve(f.frame({ inputRevision: 4, name: 'imported.txt', actionApplied: true }));
  await turn();
  assert.equal(f.requests[1].operation, 'files');
  assert.equal(f.requests[1].body.inputRevision, 4);
  f.requests[1].resolve(f.frame({ inputRevision: 4, files: [{ name: 'imported.txt', size: 8 }] }));
  await turn();
  assert.equal(f.requests[2].operation, 'capture');
  f.requests[2].resolve(f.frame({ inputRevision: 4 })); await turn();
  const html = f.api.html({ bot: { id: 'owned', executionLocation: 'node' } });
  assert.match(html, /已导入 imported.txt/);
  assert.equal(f.state.files[0].name, 'imported.txt');
  assert.equal(f.state.filesLoaded, true);
  assert.equal(f.requests.filter(r => r.operation === 'select-file').length, 1);
});

test('canceled import stays silent and an unknown import never repeats the transfer', async () => {
  const f = fixture();
  f.element('import').emit(); await turn();
  f.requests[0].resolve({ ok: false, canceled: true, message: '未选择文件' }); await turn();
  assert.equal(f.state.error, '');
  assert.equal(f.requests.length, 1);
  f.element('import').emit(); await turn();
  f.requests[1].reject(new Error('import acknowledgement lost')); await turn();
  assert.equal(f.requests[2].operation, 'capture');
  assert.equal(f.requests.filter(r => r.operation === 'select-file').length, 2);
  f.requests[2].resolve(f.frame({ inputRevision: 4 })); await turn();
  assert.match(f.state.actionNotice, /操作可能已执行/);
});

test('files from a previous node are cleared and an unread directory is not described as empty', async () => {
  const f = fixture();
  f.state.filesLoaded = true;
  f.element('refresh').emit(); await turn();
  f.requests[0].resolve(f.frame({ hostId: 'replacement_node', generation: 0, inputRevision: 0, running: false }));
  await turn();
  assert.equal(f.state.files.length, 0);
  assert.equal(f.state.filesLoaded, false);
  const html = f.api.html({ bot: { id: 'owned', executionLocation: 'node' } });
  assert.match(html, /尚未读取工作目录/);
  assert.doesNotMatch(html, /工作目录暂无文件/);
});

test('task receipts survive actual card replacement and pin the node selected at submission', async () => {
  const f = fixture(), observedAt = f.state.statusAt;
  f.element('dispatch').emit(); await turn();
  assert.equal(f.requests[0].body.hostId, 'owned_node');
  f.requests[0].resolve({ ok: true, task: { id: 'owned_task', botId: 'owned', hostId: 'owned_node',
    screenDriverId: 'linux-desktop', status: 'queued' } });
  await turn();
  assert.equal(f.state.taskId, 'owned_task');
  assert.equal(f.state.statusAt, observedAt, 'task enqueue is not a screen status observation');
  assert.match(f.element('task-status').textContent, /任务已提交/);
  assert.match(f.api.html({ bot: { id: 'owned', executionLocation: 'node' } }), /任务已提交/);
  assert.equal(f.state.taskDraft, 'owned task');
});

test('a late screenshot cannot restore input after a newer connection failure', async () => {
  const f = fixture(), old = f.api.capture(f.state, f.repaint);
  await turn();
  f.element('refresh').emit(); await turn();
  f.requests[1].reject(new Error('disconnected')); await turn();
  f.requests[0].resolve(f.frame()); await old;
  assert.equal(f.state.recoveryNeeded, true);
  assert.equal(f.state.shot, null);
  f.element('send-key').emit(); await turn();
  assert.equal(f.requests.length, 2);
});

test('import acknowledgement is retained when its file-list refresh fails', async () => {
  const f = fixture();
  f.element('import').emit(); await turn();
  f.requests[0].resolve(f.frame({ inputRevision: 4, name: 'imported.txt' })); await turn();
  f.requests[1].resolve({ ok: false, message: 'list unavailable' }); await turn();
  assert.match(f.state.filesNotice, /已导入 imported.txt/);
  assert.match(f.state.filesNotice, /list unavailable/);
  f.requests[2].resolve(f.frame({ inputRevision: 4 })); await turn();
  assert.equal(f.requests.filter(r => r.operation === 'select-file').length, 1);
});

test('duplicate file refresh clicks do not replace a successful list with a failure notice', async () => {
  const f = fixture();
  f.element('files').emit(); f.element('files').emit(); await turn();
  assert.equal(f.requests.length, 1);
  f.requests[0].resolve(f.frame({ files: [{ name: 'new.txt', size: 12 }] })); await turn();
  assert.equal(f.state.files[0].name, 'new.txt');
  assert.equal(f.state.filesNotice, '');
});

test('status recovery starts a fresh capture and rejects a pre-disconnect reply', async () => {
  const f = fixture(), old = f.api.capture(f.state, f.repaint);
  await turn();
  f.element('refresh').emit(); await turn();
  f.requests[1].reject(new Error('disconnected')); await turn();
  f.element('refresh').emit(); await turn();
  f.requests[2].resolve(f.frame()); await turn();
  assert.equal(f.requests[3]?.operation, 'capture', 'recovery must observe a fresh frame');
  f.requests[0].resolve(f.frame({ dataUrl: 'pre-disconnect' })); await old;
  assert.equal(f.state.shot, null);
  assert.equal(f.state.loading, true, 'old completion cannot clear current capture state');
  f.element('send-key').emit(); await turn();
  assert.equal(f.requests.length, 4);
  f.requests[3].resolve(f.frame({ dataUrl: 'recovered-frame' })); await turn();
  assert.equal(f.state.shot.dataUrl, 'recovered-frame');
  assert.equal(f.state.loading, false);
});

test('an idle card discovers a remotely started desktop using status before capture', async () => {
  const f = fixture();
  Object.assign(f.state, { running: false, owner: 'agent', shot: null });
  f.repaint(); await turn();
  assert.equal(f.fireTimer(10000), true);
  await turn();
  assert.equal(f.requests[0].operation, 'status');
  f.requests[0].resolve(f.frame({ running: true, owner: 'agent', generation: 4, inputRevision: 0 }));
  await turn();
  assert.equal(f.requests[1].operation, 'capture');
  assert.equal(f.requests[1].body.generation, 4);
  f.requests[1].resolve(f.frame({ generation: 4, inputRevision: 0 })); await turn();
  assert.equal(f.state.running, true);
  assert.equal(f.state.shot.generation, 4);
  assert.deepEqual(f.requests.map(r => r.operation), ['status', 'capture']);
  assert.deepEqual(f.timers, [500]);
});

test('idle polling stays read-only and pauses while the card is hidden', async () => {
  const f = fixture();
  Object.assign(f.state, { running: false, shot: null });
  f.repaint(); await turn();
  for (let i = 0; i < 2; i++) {
    assert.equal(f.fireTimer(10000), true); await turn();
    f.requests[i].resolve(f.frame({ running: false })); await turn();
    assert.deepEqual(f.timers, [10000]);
  }
  assert.deepEqual(f.requests.map(r => r.operation), ['status', 'status']);
  f.document.hidden = true; f.document.emit('visibilitychange'); await turn();
  assert.deepEqual(f.timers, []);
});

test('task receipt keeps its original node after later status changes', async () => {
  const f = fixture();
  f.element('dispatch').emit(); await turn();
  f.requests[0].resolve({ ok: true, task: { id: 'owned_task', botId: 'owned', hostId: 'owned_node', screenDriverId: 'linux-desktop' } });
  await turn();
  f.element('refresh').emit(); await turn();
  f.requests[1].resolve(f.frame({ hostId: 'replacement_node', running: false, generation: 0, inputRevision: 0 }));
  await turn();
  assert.equal(f.state.taskId, 'owned_task');
  assert.equal(f.state.taskHostId, 'owned_node');
  assert.match(f.api.html({ bot: { id: 'owned', executionLocation: 'node' } }), /任务已在原节点提交/);
});

test('lost task acknowledgement preserves the draft and directs review before another dispatch', async () => {
  const f = fixture();
  f.element('dispatch').emit(); await turn();
  f.requests[0].reject(new Error('connection lost after enqueue')); await turn();
  assert.match(f.state.taskNotice, /connection lost after enqueue/);
  assert.match(f.state.taskNotice, /未确认任务提交结果.*避免重复派发/);
  assert.equal(f.state.taskDraft, 'owned task');
  assert.equal(f.state.taskId, '');
  assert.equal(f.state.busy, false);
  assert.equal(f.requests.filter(r => r.operation === 'dispatch').length, 1);
});

test('missing and malformed task receipts remain unconfirmed while explicit failures keep their reason', async () => {
  for (const receipt of [null, undefined, { message: 'malformed reply' }, { ok: true, message: 'missing task' }]) {
    const f = fixture();
    f.element('dispatch').emit(); await turn();
    f.requests[0].resolve(receipt); await turn();
    assert.match(f.state.taskNotice, /未确认任务提交结果.*避免重复派发/);
    assert.equal(f.state.taskId, '');
    assert.equal(f.requests.length, 1);
  }
  const f = fixture();
  f.element('dispatch').emit(); await turn();
  f.requests[0].resolve({ ok: false, message: 'explicit denial' }); await turn();
  assert.equal(f.state.taskNotice, 'explicit denial');
});

test('running desktops schedule one 500ms read-only preview after each receipt without disabling input', async () => {
  const f = fixture(); await turn();
  assert.deepEqual(f.timers, [500]);
  assert.equal(f.fireTimer(500, 0), true); await turn();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].operation, 'preview');
  assert.equal(f.requests[0].body.inputRevision, 3);
  assert.equal(f.state.previewPending, true);
  assert.equal(f.state.loading, false);
  assert.doesNotMatch(f.api.html({ bot: { id: 'owned', executionLocation: 'node' } }), /data-ob-desktop-send-key disabled/);
  await f.api.preview(f.state); await turn();
  assert.equal(f.requests.length, 1, 'a card never queues a second physical preview');
  assert.equal(f.fireTimer(500), false, 'the next delay starts only after the current frame settles');
  f.requests[0].resolve(f.frame({ dataUrl: 'preview-1', previewSequence: 1, capturedAt: Date.now() }));
  await turn(); await turn();
  assert.equal(f.state.shot.dataUrl, 'preview-1');
  assert.equal(f.state.previewSequence, 1);
  assert.equal(f.state.previewPending, false);
  assert.equal(f.state.loading, false);
  assert.deepEqual(f.timers, [500]);
  assert.equal(f.requests.filter(request => request.operation === 'capture').length, 0);
});

test('duplicate sequences and changed preview identities cannot overwrite the current frame', async () => {
  for (const changed of [{ previewSequence: 7 }, { previewSequence: 8, generation: 3 },
    { previewSequence: 8, inputRevision: 4 }, { previewSequence: 8, hostId: 'other_node' }]) {
    const f = fixture(); f.state.previewSequence = 7;
    const original = f.state.shot, pending = f.api.preview(f.state, f.repaint);
    await turn();
    f.requests[0].resolve(f.frame({ dataUrl: 'stale-preview', ...changed })); await pending;
    assert.equal(f.state.shot, original);
    assert.equal(f.state.previewSequence, 7);
    assert.equal(f.state.previewPending, false);
    assert.equal(f.state.recoveryNeeded, false);
    assert.equal(f.repaints, 0);
  }
});

test('a formal capture re-bases preview sequence so a restarted node can begin at one', async () => {
  const f = fixture(); f.state.previewSequence = 19;
  const formal = f.api.capture(f.state); await turn();
  f.requests[0].resolve(f.frame({ dataUrl: 'recovered-capture' })); await formal;
  assert.equal(f.state.previewSequence, 0);
  const watching = f.api.preview(f.state); await turn();
  f.requests[1].resolve(f.frame({ dataUrl: 'restarted-node-frame', previewSequence: 1 })); await watching;
  assert.equal(f.state.previewSequence, 1);
  assert.equal(f.state.shot.dataUrl, 'restarted-node-frame');
});

test('input and its formal capture fence a preview dispatched before the mutation', async () => {
  const f = fixture(), old = f.api.preview(f.state, f.repaint);
  await turn();
  f.element('send-key').emit(); await turn();
  assert.equal(f.requests[1].operation, 'input');
  f.requests[1].resolve(f.frame({ inputRevision: 4 })); await turn();
  assert.equal(f.requests[2].operation, 'capture', 'post-input observation remains a formal capture');
  f.requests[0].resolve(f.frame({ dataUrl: 'pre-input-preview', previewSequence: 1 })); await old;
  assert.notEqual(f.state.shot?.dataUrl, 'pre-input-preview');
  assert.equal(f.state.inputRevision, 4);
  f.requests[2].resolve(f.frame({ inputRevision: 4, dataUrl: 'post-input-capture' })); await turn();
  assert.equal(f.state.shot.dataUrl, 'post-input-capture');
});

test('hidden and disposed cards ignore late previews and resume through status then formal capture', async () => {
  const f = fixture(), original = f.state.shot, old = f.api.preview(f.state, f.repaint);
  await turn();
  f.document.hidden = true; f.document.emit('visibilitychange');
  f.requests[0].resolve(f.frame({ dataUrl: 'hidden-preview', previewSequence: 1 })); await old;
  assert.equal(f.state.shot, original);
  assert.equal(f.repaints, 0);
  assert.deepEqual(f.timers, []);
  f.document.hidden = false; f.document.emit('visibilitychange'); await turn();
  assert.equal(f.requests[1].operation, 'status');
  f.requests[1].resolve(f.frame()); await turn();
  assert.equal(f.requests[2].operation, 'capture');
  f.requests[2].resolve(f.frame({ dataUrl: 'visible-capture' })); await turn();
  assert.equal(f.state.shot.dataUrl, 'visible-capture');
  const late = f.api.preview(f.state); await turn();
  f.root.querySelector().__obDesktopBinding.dispose();
  f.requests[3].resolve(f.frame({ dataUrl: 'disposed-preview', previewSequence: 2 })); await late;
  assert.equal(f.state.shot.dataUrl, 'visible-capture');
});

test('a preview receipt does not repaint away a pending click and failure recovers without replaying input', async () => {
  const f = fixture(), old = f.api.preview(f.state, f.repaint);
  await turn();
  f.element('img').emit('click', { detail: 1, clientX: 45, clientY: 67 });
  f.requests[0].resolve(f.frame({ previewSequence: 1 })); await old;
  assert.equal(f.repaints, 0);
  assert.equal(f.fireTimer(500), true); await turn();
  assert.equal(f.requests.filter(request => request.operation === 'input').length, 1);
  const g = fixture(); await turn(); assert.equal(g.fireTimer(500, 0), true); await turn();
  g.requests[0].reject(new Error('preview connection lost')); await turn(); await turn();
  assert.equal(g.state.recoveryNeeded, true);
  assert.equal(g.state.shot, null);
  assert.equal(g.fireTimer(4000), true); await turn();
  assert.equal(g.requests[1].operation, 'status');
  g.requests[1].resolve(g.frame()); await turn();
  assert.equal(g.requests[2].operation, 'capture');
  assert(!g.requests.some(request => ['open', 'control', 'input'].includes(request.operation)));
});


test('old Nodes without preview capability keep the 2s status/capture path and current frame', async () => {
  for (const capability of [undefined, false]) {
    const f = fixture({ previewSupported: false }); await turn();
    assert.deepEqual(f.timers, [2000]);
    const shot = f.state.shot;
    assert.equal(f.fireTimer(2000), true); await turn();
    assert.equal(f.requests[0].operation, 'capture');
    assert.equal(f.state.shot, shot, 'polling must preserve the existing valid frame until a receipt');
    f.requests[0].resolve(f.frame({ dataUrl: 'old-node-fresh-frame', previewSupported: capability })); await turn(); await turn();
    assert.equal(f.state.shot.dataUrl, 'old-node-fresh-frame');
    assert.equal(f.state.recoveryNeeded, false);
    assert.deepEqual(f.timers, [2000]);
    await f.api.preview(f.state); await turn();
    assert.equal(f.requests.filter(r => r.operation === 'preview').length, 0);
  }
});

test('a status without capability clears a previously supported Node before rescheduling', async () => {
  const f = fixture(); await turn();
  f.document.hidden = true; f.document.emit('visibilitychange');
  f.document.hidden = false; f.document.emit('visibilitychange'); await turn();
  assert.equal(f.requests[0].operation, 'status');
  f.requests[0].resolve(f.frame({ running: true, available: true, previewSupported: undefined })); await turn(); await turn();
  assert.equal(f.state.previewSupported, false);
  assert.equal(f.requests[1].operation, 'capture');
  f.requests[1].resolve(f.frame()); await turn(); await turn();
  assert.deepEqual(f.timers, [2000]);
});


test('an explicit supported status switches the legacy timer to read-only preview', async () => {
  const f = fixture({ previewSupported: false }); await turn();
  f.document.hidden = true; f.document.emit('visibilitychange');
  f.document.hidden = false; f.document.emit('visibilitychange'); await turn();
  assert.equal(f.requests[0].operation, 'status');
  f.requests[0].resolve(f.frame({ running: true, available: true, previewSupported: true })); await turn(); await turn();
  assert.equal(f.state.previewSupported, true);
  assert.equal(f.requests[1].operation, 'capture');
  f.requests[1].resolve(f.frame()); await turn(); await turn();
  assert.deepEqual(f.timers, [500]);
  assert.equal(f.fireTimer(500), true); await turn();
  assert.equal(f.requests[2].operation, 'preview');
  f.requests[2].resolve(f.frame({ previewSequence: 1 })); await turn(); await turn();
  assert.equal(f.state.recoveryNeeded, false);
});
