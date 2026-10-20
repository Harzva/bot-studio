'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { BrowserScreenDriver } = require('../src/screen-driver');
const { managerFixture } = require('./screen-driver.test');
const { ScreenManager } = require('../src/screen');
const { NodeBrowserWindows, pngImage } = require('../src/node-browser-window');
const { DesktopTools } = require('../src/desktop-tools');
const { getTool, toolSchemas, runToolLoop } = require('../src/tools');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const HOST = 'local_73e92d36-27a2-48e2-ad1f-c8d203dab683';
const browserTools = ['snapshot', 'click', 'fill', 'select', 'wait', 'tabs', 'tab', 'dialog', 'files', 'upload'].map(name => 'browser_' + name);
const methods = ['browserSnapshot', 'browserAct', 'browserTabs', 'browserFiles', 'registerBrowserUpload', 'readBrowserDownload'];
async function legacy(fn) {
  const before = process.env.OPENBOT_BROWSER_LEGACY; process.env.OPENBOT_BROWSER_LEGACY = '1';
  try { await fn(); } finally { if (before === undefined) delete process.env.OPENBOT_BROWSER_LEGACY; else process.env.OPENBOT_BROWSER_LEGACY = before; }
}
function image() {
  const bytes = Buffer.alloc(24); Buffer.from([137,80,78,71,13,10,26,10]).copy(bytes);
  bytes.writeUInt32BE(1280,16); bytes.writeUInt32BE(820,20); return pngImage(bytes);
}

test('legacy switch refuses every new driver operation without calling the manager, while old screen paths work', () => legacy(async () => {
  let dom = 0;
  const { manager, calls } = managerFixture(Object.fromEntries(methods.map(name => [name, () => { dom++; return { ok: true }; }])));
  const driver = new BrowserScreenDriver({ manager, hostId: HOST });
  assert.ok(!driver.describe().capabilities.some(name => name.startsWith('browser-')));
  for (const actor of ['agent', 'human']) for (const method of methods) {
    const args = method === 'browserAct' ? [{ type: 'wait', state: 'visible' }] : method === 'registerBrowserUpload' ? ['/host/unused', { name: 'unused' }] : method === 'readBrowserDownload' ? ['artifact_owned'] : [];
    const result = await driver[method]('alpha', ...args, { actor });
    assert.equal(result.ok, false); assert.equal(result.code, 'BROWSER_DOM_UNAVAILABLE');
  }
  assert.equal(dom, 0);
  assert.equal((await driver.navigate('alpha', 'http://owned.test/')).ok, true);
  assert.equal((await driver.capture('alpha')).ok, true);
  assert.equal((await driver.act('alpha', { type: 'click', x: 1, y: 1 })).ok, true);
  assert.deepEqual(calls.map(call => call.name), ['navigate', 'capture', 'act']);
}));

test('driver advertises optional browser capabilities only when their complete manager interface exists', () => {
  const before = process.env.OPENBOT_BROWSER_LEGACY; delete process.env.OPENBOT_BROWSER_LEGACY;
  try {
    const { manager } = managerFixture({ browserSnapshot() {}, browserFiles() {}, browserTabs() {} });
    const driver = new BrowserScreenDriver({ manager, hostId: HOST });
    assert.ok(!driver.describe().capabilities.includes('browser-dom'));
    assert.ok(!driver.describe().capabilities.includes('browser-files'));
    assert.ok(driver.describe().capabilities.includes('browser-tabs'));
    manager.browserAct = () => {}; manager.registerBrowserUpload = () => {}; manager.readBrowserDownload = () => {};
    assert.ok(driver.describe().capabilities.includes('browser-dom'));
    assert.ok(driver.describe().capabilities.includes('browser-files'));
  } finally { if (before !== undefined) process.env.OPENBOT_BROWSER_LEGACY = before; }
});

test('legacy tool policy removes DOM schemas and refuses cached calls; direct tools and raw manager deps cannot bypass', () => legacy(async () => {
  let dom = 0, screenshots = 0;
  const deps = Object.fromEntries(['browserSnapshot', 'browserAct', 'browserTabs', 'browserFiles'].map(name => [name, () => { dom++; return { ok: true }; }]));
  for (const name of browserTools) await assert.rejects(getTool(name).run({ botId: 'alpha' }, deps), { code: 'BROWSER_DOM_UNAVAILABLE' });
  assert.ok(!toolSchemas().some(spec => spec.function.name.startsWith('browser_')));
  let turn = 0;
  const result = await runToolLoop({ messages: [], deps: { ...deps,
    screenCapture: async () => { screenshots++; return { ok: true, generation: 1, inputRevision: 0 }; } },
    callModel: async request => {
      assert.ok(!request.tools.some(spec => spec.function.name.startsWith('browser_')));
      const name = ['browser_snapshot', 'screen_capture'][turn++];
      return name ? { tool_calls: [{ id: 'call_' + turn, function: { name, arguments: '{"botId":"alpha"}' } }] } : { content: 'done' };
    } });
  assert.equal(result.calls[0].code, 'TOOL_NOT_ALLOWED'); assert.equal(result.calls[1].ok, true);
  assert.equal(dom, 0); assert.equal(screenshots, 1);
  const raw = new DesktopTools({ getState: () => ({ primaryBotId: 'alpha', bots: [{ id: 'alpha', toolsEnabled: true }] }),
    screens: { ...deps, capture: async () => ({ ok: true, generation: 1, inputRevision: 0 }) } }).depsFor('alpha', new Map(), new Set(), { selfOnly: true });
  for (const name of ['browserSnapshot', 'browserTabs', 'browserFiles']) await assert.rejects(raw[name]('alpha'), { code: 'BROWSER_DOM_UNAVAILABLE' });
  await assert.rejects(raw.browserAct('alpha', { type: 'wait', state: 'visible' }), { code: 'BROWSER_DOM_UNAVAILABLE' });
  assert.equal((await raw.screenCapture('alpha')).ok, true); assert.equal(dom, 0);
}));

test('legacy Node factory skips the new backend and restores popup/download/dialog restrictions while screen input works', () => legacy(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-legacy-'));
  const context = new EventEmitter(), cdp = new EventEmitter(), events = [];
  function page() {
    const value = new EventEmitter(); let url = 'about:blank', closed = false;
    Object.assign(value, { url: () => url, title: async () => 'owned', isClosed: () => closed,
      mainFrame: () => value, goto: async next => { url = next; value.emit('framenavigated', value); },
      screenshot: async () => image().toPNG(), evaluate: async () => undefined,
      close: async () => { if (!closed) { closed = true; value.emit('close'); } } }); return value;
  }
  const main = page(), extra = page(), pages = [main, extra]; let route;
  Object.assign(context, { pages: () => pages.filter(value => !value.isClosed()), clearPermissions: async () => {},
    route: async (_pattern, handler) => { route = handler; }, newCDPSession: async () => cdp,
    close: async () => { context.emit('close'); } });
  Object.assign(cdp, { send: async (method, args) => { events.push({ method, args }); return {}; }, detach: async () => {} });
  let launch;
  const browser = new NodeBrowserWindows({ dir: path.join(home, 'profiles'), executablePath: process.execPath,
    chromium: { launchPersistentContext: async (_dir, options) => { launch = options; return context; } } });
  const manager = new ScreenManager({ dir: home, createWindow: id => browser.createWindow(id), postInputFrameWaitMs: 50 });
  const driver = new BrowserScreenDriver({ manager, hostId: HOST });
  try {
    assert.equal((await driver.navigate('alpha', 'http://owned.test/')).ok, true);
    const win = browser.windows.get('alpha'); assert.equal(win.webContents.browserBackend, undefined);
    assert.equal(win.webContents.browserSnapshot, undefined); assert.equal(launch.acceptDownloads, false);
    assert.equal(extra.isClosed(), true); assert.equal(fs.existsSync(path.join(home, 'profiles', 'artifacts')), false);
    const popup = page(); pages.push(popup); context.emit('page', popup); assert.equal(popup.isClosed(), true);
    let downloads = 0, dialogs = 0;
    main.emit('download', { cancel: async () => { downloads++; } }); main.emit('dialog', { dismiss: async () => { dialogs++; } });
    assert.equal(downloads, 1); assert.equal(dialogs, 1);
    let blocked = 0, allowed = 0;
    const navigation = framePage => ({ request: () => ({ isNavigationRequest: () => true, url: () => 'http://owned.test/',
      frame: () => ({ page: () => framePage }), redirectedFrom: () => null }), abort: () => { blocked++; }, continue: () => { allowed++; } });
    await route(navigation(main)); await route(navigation(popup)); assert.equal(allowed, 1); assert.equal(blocked, 1);
    const shot = await driver.agentCapture('alpha'); assert.equal(shot.ok, true);
    const input = await driver.act('alpha', { type: 'click', x: 10, y: 20 }, { actor: 'agent', generation: shot.generation, inputRevision: shot.inputRevision });
    assert.equal(input.ok, true); assert.equal(events.filter(event => event.method === 'Input.dispatchMouseEvent').length, 3);
    assert.equal((await driver.agentCapture('alpha')).ok, true);
  } finally { await driver.shutdown(); await browser.closeAll(); fs.rmSync(home, { recursive: true, force: true }); }
}));

test('legacy Node execution obtains screenshot observations without reaching an installed DOM backend', { timeout: 5000 }, () => legacy(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-node-legacy-observation-'));
  let dom = 0, captures = 0, inspect;
  const inspected = new Promise(resolve => { inspect = resolve; });
  const runtime = new NodeRuntime({ home, startChannels: false });
  runtime.replaceState({ primaryBotId: 'alpha', bots: [{ id: 'alpha', name: 'alpha', providerId: 'owned', model: 'owned-model',
    harness: 'legacy', toolsEnabled: true, messages: [], files: [], skills: [], channels: {}, memory: { journal: [] } }], shared: { files: [], skills: [] } });
  runtime.config.upsertProfile({ id: 'owned', name: 'Owned', apiKey: 'owned-unit-only', baseUrl: 'http://127.0.0.1:1/v1', model: 'owned-model' });
  const manager = new ScreenManager({ dir: home, createWindow() {
    const win = new EventEmitter(), wc = new EventEmitter(); let url = '';
    Object.assign(wc, { getURL: () => url, getTitle: () => 'owned', stop() {}, session: new EventEmitter(), setWindowOpenHandler() {},
      capturePage: async () => { captures++; return image(); }, browserSnapshot: async () => { dom++; throw new Error('DOM must remain off'); } });
    Object.assign(win, { webContents: wc, loadURL: async next => { url = next; }, isDestroyed: () => !!win.closed,
      hide() {}, destroy() { win.closed = true; win.emit('closed'); } }); return win;
  } });
  const screens = new BrowserScreenDriver({ manager });
  const server = createNodeServer({ runtime, rateLimit: 0, execution: { screens, runAgentTask: async options => {
    const messages = []; await options.beforeModel({ messages, signal: options.signal }); inspect(messages);
    return { text: 'owned screenshot observed', calls: [], stop: 'done' };
  } } });
  try {
    const execution = runtime.execution, session = execution.openSession({ clientId: 'legacy-owned' });
    assert.ok(!execution.describe().screenDriver.capabilities.includes('browser-dom'));
    assert.equal((await screens.navigate('alpha', 'http://owned.test/')).ok, true);
    execution.submit({ sessionId: session.sessionId, requestId: 'owned_legacy_read', botId: 'alpha', mode: 'browser', instruction: '读取当前网页并报告' });
    let timer;
    const messages = await Promise.race([inspected, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('legacy observation not reached')), 2000); })]).finally(() => clearTimeout(timer));
    assert.ok(messages.some(message => Array.isArray(message.content) && message.content.some(block => block.type === 'image_url')));
    assert.ok(captures > 0); assert.equal(dom, 0);
  } finally { await server.close(); fs.rmSync(home, { recursive: true, force: true }); }
}));
