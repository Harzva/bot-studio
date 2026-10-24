'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');
const { DesktopTools } = require('../src/desktop-tools');
const { runToolLoop, createToolPolicy } = require('../src/tools');
const { BROWSER_TOOLS, DESKTOP_TOOLS } = require('../src/delegation');
const PNG = Buffer.from([137,80,78,71,13,10,26,10,1]);
const image = { isEmpty: () => false, getSize: () => ({ width: 2560, height: 1640 }), toPNG: () => PNG };
const nativeResult = () => ({ engine: 'apple-vision', width: 2560, height: 1640, blocks: [
  { text: '保存', confidence: .99, bounds: { x: .25, y: .5, width: .1, height: .05 } },
  { text: '保存', confidence: .7, bounds: { x: .75, y: .5, width: .1, height: .05 } }
] });
const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function fixture(t, recognizeText = async () => nativeResult()) {
  let url = '';
  const inputs = [];
  const wc = Object.assign(new EventEmitter(), { capturePage: async () => image, getURL: () => url, getTitle: () => 'Owned',
    stop() {}, setWindowOpenHandler() {}, sendInputEvent: e => inputs.push(e), executeJavaScript: async () => {},
    invalidate() { wc.emit('paint', {}, {}, image); } });
  const win = Object.assign(new EventEmitter(), { webContents: wc, isDestroyed: () => false,
    loadURL: async value => { url = value; wc.emit('did-navigate', {}, value); }, destroy() { win.emit('closed'); } });
  const manager = new ScreenManager({ createWindow: () => win, recognizeText });
  t.after(() => manager.shutdown());
  assert.equal((await manager.navigate('worker', 'https://owned.test', { actor: 'agent' })).ok, true);
  const driver = new BrowserScreenDriver({ manager, hostId: 'local_00000000-0000-4000-8000-000000000001' });
  const state = { primaryBotId: 'brain', bots: [{ id: 'worker', toolsEnabled: true }, { id: 'brain' }] };
  const desktop = new DesktopTools({ getState: () => state, screens: driver });
  const deps = desktop.depsFor('worker', new Map(), new Set(), { selfOnly: true });
  return { manager, driver, inputs, wc, state, deps };
}
const opts = shot => ({ actor: 'agent', generation: shot.generation, inputRevision: shot.inputRevision });
const click = shot => ({ type: 'click', x: 384, y: 430, observationId: shot.observationId });

test('OCR is read-only, keeps duplicate candidates and maps Retina pixels to the click viewport', async t => {
  const f = await fixture(t); const shot = await f.driver.ocr('worker', { actor: 'agent' });
  assert.equal(shot.ok, true); assert.equal(f.inputs.length, 0);
  assert.equal(shot.saved, false); assert.equal(shot.ocr.untrusted, true);
  assert.equal(shot.ocr.blocks.length, 2);
  assert.deepEqual(shot.ocr.blocks[0].bounds, { x: 320, y: 410, width: 128, height: 41 });
  assert.equal(shot.ocr.imageWidth, 2560); assert.equal(shot.ocr.coordinateSpace, 'viewport');
  assert.equal((await f.driver.act('worker', click(shot), opts(shot))).ok, true);
  assert.equal(f.inputs.filter(e => e.type === 'mouseDown').length, 1);
});

for (const cause of ['missing-id', 'wrong-id', 'repaint', 'navigation', 'new-capture', 'pixel-change', 'expired', 'takeover']) {
  test('OCR click refuses ' + cause + ' before reservation or native input', async t => {
    const f = await fixture(t); const shot = await f.driver.ocr('worker', { actor: 'agent' });
    const action = click(shot); let reservations = 0;
    if (cause === 'missing-id') delete action.observationId;
    if (cause === 'wrong-id') action.observationId = 'foreign';
    if (cause === 'repaint') f.wc.emit('paint', {}, {}, image);
    if (cause === 'navigation') f.wc.emit('did-navigate', {}, 'https://owned.test/next');
    if (cause === 'new-capture') await f.driver.capture('worker', { actor: 'agent', persist: false });
    if (cause === 'pixel-change') f.wc.capturePage = async () => ({ ...image, toPNG: () => Buffer.from('changed pixels without paint event') });
    if (cause === 'expired') f.manager.sessions.get('worker').ocrObservation.at -= 31000;
    if (cause === 'takeover') f.driver.control('worker', 'takeover');
    const result = await f.driver.act('worker', action, { ...opts(shot), beforeDispatch: () => { reservations++; } });
    assert.equal(result.ok, false); assert.equal(f.inputs.length, 0); assert.equal(reservations, 0);
  });
}

for (const cause of ['takeover', 'navigation', 'repaint', 'cancel']) test('in-flight OCR rejects ' + cause, async t => {
  const started = defer(), done = defer();
  const f = await fixture(t, () => { started.resolve(); return done.promise; });
  const controller = new AbortController();
  const pending = f.driver.ocr('worker', { actor: 'agent', signal: controller.signal });
  await started.promise;
  if (cause === 'takeover') f.driver.control('worker', 'takeover');
  if (cause === 'navigation') f.wc.emit('did-navigate', {}, 'https://owned.test/next');
  if (cause === 'repaint') f.wc.emit('paint', {}, {}, image);
  if (cause === 'cancel') controller.abort();
  done.resolve(nativeResult());
  assert.equal((await pending).ok, false); assert.equal(f.inputs.length, 0);
});

test('OCR failure preserves ordinary screenshot fallback', async t => {
  const f = await fixture(t, async () => { throw Object.assign(new Error('missing'), { code: 'OCR_UNAVAILABLE' }); });
  assert.equal((await f.driver.ocr('worker', { actor: 'agent' })).ok, false);
  const shot = await f.driver.capture('worker', { actor: 'agent', persist: false });
  assert.equal(shot.ok, true);
  assert.equal((await f.driver.act('worker', { type: 'click', x: 1, y: 1 }, opts(shot))).ok, true);
});

test('OCR output has a bounded feedback budget without merging duplicate labels', async t => {
  const result = nativeResult(); result.blocks = Array.from({ length: 200 }, () => result.blocks[0]);
  const f = await fixture(t, async () => result);
  const shot = await f.driver.ocr('worker', { actor: 'agent' });
  assert.equal(shot.ocr.truncated, true); assert(shot.ocr.blocks.length <= 16);
  assert(JSON.stringify(shot.ocr).length < 2600);
});

test('OCR respects permission revocation, Bot scope, cloud desktop and remote boundaries', async t => {
  const f = await fixture(t);
  assert.equal(typeof f.deps.screenOcr, 'function');
  const shot = await f.deps.screenOcr('worker', undefined, {}); assert(shot.observationId);
  f.state.bots[0].toolsEnabled = false;
  await assert.rejects(f.deps.screenOcr('worker', undefined, {}), { code: 'SCREEN_PERMISSION_DENIED' });
  assert.throws(() => f.driver.ocr('worker', { actor: 'agent', scope: 'workspace' }), { code: 'BROWSER_SCOPE_UNAVAILABLE' });
  const cloud = new DesktopTools({ getState: () => f.state, screens: f.driver }).depsFor('worker', new Map(), new Set(), { selfOnly: true, screenDriverId: 'linux-desktop' });
  assert.equal(cloud.screenOcr, undefined);
  assert(BROWSER_TOOLS.includes('screen_ocr')); assert(!DESKTOP_TOOLS.includes('screen_ocr'));
  assert(!createToolPolicy({ callModel: async () => ({}), deps: {}, allowedTools: BROWSER_TOOLS }).schemas.some(t => t.function.name === 'screen_ocr'));
});

test('OCR revoked during recognition cannot return usable data through the host', async t => {
  const f = await fixture(t, async () => { f.state.bots[0].toolsEnabled = false; return nativeResult(); });
  await assert.rejects(f.deps.screenOcr('worker', undefined, {}), { code: 'SCREEN_PERMISSION_DENIED' });
});

const tool = (name, args = {}) => ({ content: '', tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify({ botId: 'worker', ...args }) } }] });
test('OCR is safe observation; ensuing screen click retains human approval', async t => {
  const f = await fixture(t); let approvals = 0, frame;
  const replies = [tool('screen_ocr'), () => tool('screen_click', { x: 384, y: 430, observationId: frame.observationId }), { content: 'denied' }];
  const result = await runToolLoop({ allowedTools: BROWSER_TOOLS, messages: [],
    approve: async () => { approvals++; return false; },
    callModel: async () => { const r = replies.shift(); return typeof r === 'function' ? r() : r; },
    deps: { ...f.deps, screenOcr: async (...args) => { frame = await f.deps.screenOcr(...args); return frame; } } });
  assert.equal(result.calls[0].ok, true); assert.equal(result.calls[1].code, 'DENIED');
  assert.equal(approvals, 1); assert.equal(f.inputs.length, 0);
});


test('target text filtering finds late candidates, retains duplicates and reports no match honestly', async t => {
  const result = nativeResult();
  result.blocks = [...Array.from({length: 50}, () => ({ ...result.blocks[0], text: 'Header' })), ...result.blocks];
  const f = await fixture(t, async () => result);
  const filtered = await f.deps.screenOcr('worker', '保存', {});
  assert.equal(filtered.ocr.blocks.length, 2); assert.equal(filtered.ocr.truncated, false);
  const missing = await f.deps.screenOcr('worker', 'absent', {});
  assert.deepEqual(missing.ocr.blocks, []);
});


test('delegated OCR-only completion stays read-only without accepting failed observations or input', () => {
  const { isReadOnlyBrowserResult } = require('../src/delegation');
  const done = { status: 'not-required' }, ledger = { reservations: [] };
  assert(isReadOnlyBrowserResult({ calls: [{ name: 'screen_ocr', ok: true }] }, done, ledger));
  for (const call of [{ name: 'screen_ocr', ok: false }, { name: 'screen_click', ok: true }]) {
    assert.equal(isReadOnlyBrowserResult({ calls: [call] }, done, ledger), false);
  }
  assert.equal(isReadOnlyBrowserResult({ calls: [{ name: 'screen_ocr', ok: true }] }, done, { reservations: [{}] }), false);
  assert.equal(isReadOnlyBrowserResult({ calls: [{ name: 'screen_ocr', ok: true }] }, {status:'unmet'}, ledger), false);
});
