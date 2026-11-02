'use strict';

// Real authenticated Node HTTP and remote proxy, with a deterministic sidecar
// transport. The X11/container acceptance is intentionally a separate test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const { NodeClient } = require('../src/remote');
const { RemoteExecution } = require('../src/remote-execution');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');
const { DesktopScreenDriver, ACCEPTANCE_VERSION } = require('../src/desktop-screen-driver');
const { readDesktopConfig } = require('../node/execution');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, ms = 5000) { const end = Date.now() + ms; for (;;) { const out = await fn(); if (out) return out; if (Date.now() > end) throw Error('fixture timeout'); await wait(10); } }
const fields = ['hostId', 'screenDriverId', 'screenId', 'generation', 'inputRevision'];
const png = Buffer.alloc(24); Buffer.from('89504e470d0a1a0a', 'hex').copy(png); png.writeUInt32BE(1280, 16); png.writeUInt32BE(820, 20);

function sidecar(botId) {
  let sessionId = null, runtimeGeneration = 0, blocked = null, captureSeq = 0;
  const calls = [], files = new Map();
  const response = (value = {}) => ({ ok: true, protocol: 1, botId, runtimeId: 'runtime_' + botId,
    sessionId, runtimeGeneration, ready: !!sessionId, ...value });
  return {
    calls, files,
    pauseInput() { let release; blocked = new Promise(resolve => { release = resolve; }); return () => { blocked = null; release(); }; },
    identity: () => ({ path: '/owned/' + botId + '.sock', key: 'owned:' + botId }),
    async request(endpoint, body) {
      calls.push({ endpoint, body });
      if (endpoint === '/health') return response({ available: true, viewport: { width: 1280, height: 820 } });
      if (endpoint === '/open') { sessionId = 'desktop_session_' + botId; runtimeGeneration++; return response({ ready: true }); }
      assert.equal(body.sessionId, sessionId);
      if (endpoint === '/capture') {
        // Every physical capture returns a distinct valid frame so tests can
        // prove a second preview never replays a cached old frame.
        captureSeq++;
        const frame = Buffer.concat([png, Buffer.from([captureSeq & 0xff])]);
        return response({ dataUrl: 'data:image/png;base64,' + frame.toString('base64'), width: 1280, height: 820 });
      }
      if (endpoint === '/reset-input') { runtimeGeneration++; return response(); }
      if (endpoint === '/close') { sessionId = null; return response({ ready: false }); }
      if (endpoint === '/files') return response({ files: [...files].map(([name, bytes]) => ({ name, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') })) });
      if (endpoint === '/file/read') {
        const bytes = files.get(body.name); return response({ name: body.name, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), dataBase64: bytes.toString('base64') });
      }
      if (endpoint === '/act' || endpoint === '/launch' || endpoint === '/file/write') {
        const generation = body.runtimeGeneration;
        if (blocked) await blocked;
        if (generation !== runtimeGeneration) return response({ ok: false, code: 'STALE_RUNTIME', actionApplied: false, actionOutcome: 'not-applied' });
        let extra = {};
        if (endpoint === '/file/write') {
          if (files.has(body.name)) return response({ ok: false, code: 'DESKTOP_FILE_EXISTS', actionApplied: false, actionOutcome: 'not-applied' });
          const bytes = Buffer.from(body.dataBase64, 'base64'); files.set(body.name, bytes);
          extra = { name: body.name, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
        }
        return response({ ...extra, actionApplied: true, actionOutcome: 'applied' });
      }
      throw Error('unhandled ' + endpoint);
    },
    async shutdown() {}
  };
}
async function boot({ desktop = true, accepted = true, llm, runAgentTask } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-desktop-channel-'));
  const runtime = new NodeRuntime({ home, startChannels: false });
  runtime.replaceState({ primaryBotId: 'alpha', bots: ['alpha', 'beta'].map(id => ({ id, name: id, providerId: 'owned', model: 'owned', harness: 'legacy',
    toolsEnabled: true, messages: [], files: [], skills: [], channels: {}, memory: { journal: [] } })), shared: { files: [], skills: [] } });
  runtime.config.upsertProfile({ id: 'owned', name: 'fixture', apiKey: 'owned-fixture-key', baseUrl: 'http://127.0.0.1:1/v1', model: 'owned' });
  const browser = new BrowserScreenDriver({ manager: new ScreenManager({ dir: home, createWindow: () => { throw Error('browser must not open for desktop'); } }) });
  const runtimes = { alpha: sidecar('alpha'), beta: sidecar('beta') };
  const driver = desktop ? new DesktopScreenDriver({ dir: path.join(home, 'desktop-shots'),
    runtimes: Object.fromEntries(Object.keys(runtimes).map(id => [id, '/owned/' + id + '.sock'])),
    acceptanceVersion: accepted ? ACCEPTANCE_VERSION : undefined, clientFactory: ({ botId }) => runtimes[botId] }) : null;
  const server = createNodeServer({ runtime, rateLimit: 0, execution: { screens: browser, desktopScreens: driver, ...(llm ? { llm } : {}), ...(runAgentTask ? { runAgentTask } : {}) } });
  const { port } = await server.listen(0, '127.0.0.1'); await runtime.execution.desktopProbe;
  const url = 'http://127.0.0.1:' + port;
  const call = async (route, body, token = runtime.token) => {
    const reply = await fetch(url + '/api/v1/execution/' + route, { method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: reply.status, body: await reply.json() };
  };
  let sessionId = (await call('session/open', { clientId: 'owned-client' })).body.sessionId;
  const target = (botId = 'alpha') => ({ sessionId, ...Object.fromEntries(fields.map(key => [key, driver.status(botId)[key]])) });
  const permission = async (enabled, botId = 'alpha') => call('screens/' + botId + '/permission', { sessionId, hostId: runtime.execution.host.describe().id,
    screenDriverId: 'linux-desktop', enabled, permissionRevision: runtime.state.bots.find(bot => bot.id === botId).permissionRevision || 0 });
  return { home, runtime, execution: runtime.execution, driver, browser, runtimes, server, call, target, permission, url,
    get sessionId() { return sessionId; }, set sessionId(value) { sessionId = value; },
    close: async () => { await server.close(); fs.rmSync(home, { recursive: true, force: true }); } };
}

test('desktop capability needs acceptance and explicit permission, including primary; old browser stays default', async () => {
  const n = await boot();
  try {
    const describe = (await n.call('describe')).body;
    assert.equal(describe.screenDriver.id, 'chromium-browser');
    assert.equal(describe.screenDrivers.find(driver => driver.id === 'linux-desktop').nativeDesktop, true);
    assert.equal(describe.bots[0].desktopEnabled, false);
    assert.equal(describe.bots[0].plans.some(plan => plan.screenDriverId === 'linux-desktop'), false);
    assert.equal((await n.call('screens/alpha/open', n.target())).body.code, 'DESKTOP_DISABLED');
    assert.equal((await n.permission(true)).body.permissions.desktop, true);
    assert.equal((await n.call('describe')).body.bots[0].plans.find(plan => plan.screenDriverId === 'linux-desktop').apiExecution.version, 3);
    assert.equal((await n.call('screens/alpha/status', { sessionId: n.sessionId })).body.screenDriverId, 'chromium-browser');
    assert.equal((await n.call('screens/alpha/browser-state', n.target())).body.code, 'UNKNOWN_SCREEN_DRIVER');
  } finally { await n.close(); }
  const pending = await boot({ accepted: false });
  try {
    assert.equal((await pending.permission(true)).body.code, 'DESKTOP_UNAVAILABLE');
    assert.equal(pending.execution.describe().screenDrivers.find(driver => driver.id === 'linux-desktop').nativeDesktop, false);
    assert.equal(pending.execution.describe().available, true);
  } finally { await pending.close(); }
});

test('desktop permission requires owner session and current revision; failed persistence rolls back', async () => {
  const n = await boot();
  try {
    const body = { sessionId: n.sessionId, screenDriverId: 'linux-desktop', enabled: true, permissionRevision: 0 };
    assert.equal((await n.call('screens/alpha/permission', body, 'wrong')).status, 401);
    assert.equal((await n.call('screens/alpha/permission', { ...body, sessionId: 'stale' })).status, 409);
    assert.equal((await n.call('screens/alpha/permission', { ...body, permissionRevision: 1 })).body.code, 'PERMISSION_REVISION_CHANGED');
    assert.equal((await n.call('screens/alpha/permission', { ...body, path: '/forbidden.sock' })).status, 400);
    const save = n.runtime.store.save; n.runtime.store.save = () => ({ ok: false });
    try { assert.equal((await n.call('screens/alpha/permission', body)).body.code, 'PERMISSION_SAVE_FAILED'); }
    finally { n.runtime.store.save = save; }
    assert.notEqual(n.runtime.state.bots[0].desktopEnabled, true);
    assert.equal(n.runtime.state.bots[0].permissionRevision || 0, 0);
    const record = n.execution.history.record; n.execution.history.record = () => { throw Error('audit disk unavailable'); };
    try { const granted = await n.permission(true); assert.equal(granted.body.ok, true); assert.match(granted.body.warning, /权限已保存/); }
    finally { n.execution.history.record = record; }
    assert.equal(n.runtime.store.load().bots[0].desktopEnabled, true);
    assert.equal((await n.call('screens/alpha/permission', body)).body.code, 'PERMISSION_REVISION_CHANGED');
  } finally { await n.close(); }
});

test('viewing never takes control; human actions require exact frame and takeover, then invalidate old input', async () => {
  const n = await boot();
  try {
    await n.permission(true);
    assert.equal((await n.call('screens/alpha/open', n.target())).body.owner, 'agent');
    let shot = (await n.call('screens/alpha/capture', n.target())).body; assert.equal(shot.owner, 'agent');
    assert.equal((await n.call('screens/alpha/input', { ...n.target(), action: { type: 'key', key: 'Ctrl+S' } })).body.code, 'SCREEN_NOT_TAKEN_OVER');
    await n.call('screens/alpha/control', { ...n.target(), command: 'takeover' });
    shot = (await n.call('screens/alpha/capture', n.target())).body;
    const request = { ...n.target(), action: { type: 'type', text: '中文测试' } };
    assert.equal((await n.call('screens/alpha/input', { ...request, screenId: 'desktop_beta' })).body.code, 'STALE_SCREEN');
    assert.equal((await n.call('screens/alpha/input', request)).body.actionOutcome, 'applied');
    assert.equal((await n.call('screens/alpha/input', request)).body.code, 'STALE_SCREEN');
    await n.call('screens/alpha/capture', n.target());
    assert.equal((await n.call('screens/alpha/launch', { ...n.target(), app: 'files' })).body.ok, true);
    await n.call('screens/alpha/control', { ...n.target(), command: 'release' });
    assert.equal((await n.call('screens/alpha/launch', { ...n.target(), app: 'editor' })).body.code, 'SCREEN_NOT_TAKEN_OVER');
    assert.equal(n.runtimes.beta.calls.some(call => call.endpoint !== '/health'), false);
    assert.equal(n.browser.status('alpha').running, false);
  } finally { await n.close(); }
});

test('revocation invalidates an in-flight operation and queued input, leaves browser identity intact', async () => {
  const n = await boot();
  try {
    await n.permission(true); await n.call('screens/alpha/open', n.target());
    await n.call('screens/alpha/control', { ...n.target(), command: 'takeover' });
    await n.call('screens/alpha/capture', n.target());
    const release = n.runtimes.alpha.pauseInput();
    const pending = n.call('screens/alpha/input', { ...n.target(), action: { type: 'key', key: 'Ctrl+S' } });
    await until(() => n.runtimes.alpha.calls.some(call => call.endpoint === '/act'));
    const old = n.target();
    assert.equal((await n.permission(false)).body.permissions.desktop, false);
    release();
    const receipt = (await pending).body;
    assert.equal(receipt.ok, false);
    assert.notEqual(n.target().generation, old.generation);
    assert.equal((await n.call('screens/alpha/input', { ...old, action: { type: 'key', key: 'Ctrl+S' } })).body.code, 'DESKTOP_DISABLED');
    assert.equal(n.execution.describe().screenDriver.id, 'chromium-browser');
    assert.equal((await n.call('screens/alpha/control', { ...n.target(), command: 'takeover' })).body.ok, true);
    assert.equal((await n.call('screens/alpha/close', n.target())).body.ok, true);
  } finally { await n.close(); }
});

test('desktop files are exact-target, permission-scoped, bounded transfers with byte integrity and no overwrite', async () => {
  const n = await boot();
  try {
    await n.permission(true); await n.call('screens/alpha/open', n.target());
    await n.call('screens/alpha/control', { ...n.target(), command: 'takeover' });
    await n.call('screens/alpha/capture', n.target());
    const bytes = Buffer.from('owned 中文结果\n'), file = { name: 'result.txt', dataBase64: bytes.toString('base64'), sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    assert.equal((await n.call('screens/alpha/file-write', { ...n.target(), ...file, path: '/etc/passwd' })).body.code, 'BAD_DESKTOP_FILE');
    assert.equal((await n.call('screens/alpha/file-write', { ...n.target(), ...file })).body.actionOutcome, 'applied');
    const listing = (await n.call('screens/alpha/files', n.target())).body;
    assert.equal(listing.files[0].name, file.name); assert(!JSON.stringify(listing).includes(n.home));
    const read = (await n.call('screens/alpha/file-read', { ...n.target(), name: file.name })).body;
    assert.deepEqual(Buffer.from(read.dataBase64, 'base64'), bytes); assert.equal(read.sha256, file.sha256);
    assert.equal((await n.call('screens/alpha/file-read', { ...n.target(), name: '../result.txt' })).status, 400);
    await n.call('screens/alpha/capture', n.target());
    assert.equal((await n.call('screens/alpha/file-write', { ...n.target(), ...file })).body.code, 'DESKTOP_FILE_EXISTS');
    assert.equal(n.runtimes.beta.files.size, 0);
  } finally { await n.close(); }
});

test('desktop close waits for the runtime acknowledgement and only an explicit retry resolves failed cleanup', async () => {
  const n = await boot();
  const runtime = n.runtimes.alpha, request = runtime.request.bind(runtime);
  let closeAttempts = 0, releaseClose, failed = true;
  const closing = new Promise(resolve => { releaseClose = resolve; });
  runtime.request = async (endpoint, body) => {
    if (endpoint !== '/close') return request(endpoint, body);
    closeAttempts++;
    if (failed) {
      await closing;
      return { ...await request('/health', {}), ok: false, code: 'DESKTOP_CLOSE_UNCONFIRMED', message: 'owned cleanup failure' };
    }
    return request(endpoint, body);
  };
  try {
    await n.permission(true);
    await n.call('screens/alpha/open', n.target());
    await n.call('screens/alpha/control', { ...n.target(), command: 'takeover' });
    const sessionId = n.driver.status('alpha').sessionId;
    const closingTarget = n.target();
    let returned = false;
    const pending = n.call('screens/alpha/close', closingTarget).then(result => { returned = true; return result; });
    await until(() => closeAttempts === 1);
    await wait(20);
    assert.equal(returned, false, 'HTTP must not report success while runtime cleanup is still pending');
    releaseClose();
    const result = await pending;
    assert.equal(result.body.ok, false);
    assert.equal(result.body.code, 'DESKTOP_CLOSE_UNCONFIRMED');
    assert.equal((await request('/health', {})).sessionId, sessionId, 'failed cleanup keeps the actual runtime session');
    assert.equal(n.driver.describe('alpha').available, false);
    const status = (await n.call('screens/alpha/status', n.target())).body;
    assert.equal(status.running, false);
    assert.equal(status.cleanupRequired, true);
    assert.equal(status.closing, false);
    assert(status.generation > closingTarget.generation);
    assert.equal((await n.call('screens/alpha/close', closingTarget)).body.code, 'STALE_SCREEN');
    assert.equal((await n.call('screens/alpha/open', n.target())).body.ok, false);
    assert.equal(closeAttempts, 1, 'status/open never replay close or input');

    failed = false;
    const retried = await n.call('screens/alpha/close', n.target());
    assert.equal(retried.body.ok, true);
    assert.equal(retried.body.closing, false);
    assert.equal(retried.body.cleanupRequired, false);
    assert.equal(retried.body.sessionId, null);
    assert.equal((await request('/health', {})).sessionId, null);
    assert.equal(n.driver.sessions.has('alpha'), false);
    assert.equal(closeAttempts, 2, 'only the explicit retry sends the second close');
    assert.equal(runtime.calls.filter(call => ['/act', '/launch', '/file/write'].includes(call.endpoint)).length, 0);
  } finally { releaseClose(); failed = false; await n.close(); }
});

test('real Node model tool loop fixes desktop plan and records applied effects as needs-review without inventing completion', async () => {
  let step = 0; const schemas = [];
  const n = await boot({ llm: { chatOnce: async request => {
    schemas.push(request.tools.map(tool => tool.function.name));
    const call = step++ === 0 ? ['desktop_open', { botId: 'alpha' }] : step === 2 ? ['desktop_launch', { botId: 'alpha', app: 'editor' }] : null;
    return call ? { content: '', tool_calls: [{ id: 'owned_call_' + step, type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { content: '已打开编辑器，请查看桌面结果。', tool_calls: [] };
  } } });
  try {
    await n.permission(true);
    const request = { sessionId: n.sessionId, requestId: 'desktop_model_owned', botId: 'alpha', mode: 'desktop', screenDriverId: 'linux-desktop', instruction: '打开自己的桌面并启动编辑器，等待人工检查。' };
    const result = await n.call('tasks', request); assert.equal(result.status, 200, JSON.stringify(result));
    const id = result.body.task.id, approvals = new Set();
    const task = await until(async () => {
      for (const approval of n.execution.pendingApprovals()) if (!approvals.has(approval.id)) {
        approvals.add(approval.id); assert.equal(approval.screenDriverId, 'linux-desktop');
        await n.call('approvals', { sessionId: n.sessionId, id: approval.id, decision: 'approve' });
      }
      const value = n.execution.board.get(id); return ['done', 'failed', 'canceled'].includes(value.status) ? value : null;
    }, 10000);
    assert.equal(task.errorCode, 'DESKTOP_TASK_INCOMPLETE', JSON.stringify(n.execution.history.list({ botId: 'alpha' })));
    const ledger = n.execution.ledger.inspect(task.actionTaskId); assert.equal(ledger.status, 'needs-review');
    assert.equal(ledger.reservations.length, 1); assert.equal(ledger.reservations[0].state, 'applied');
    assert.equal(n.runtimes.alpha.calls.filter(call => call.endpoint === '/launch').length, 1);
    assert(schemas.length >= 3); assert(schemas.every(names => names.includes('desktop_open') && !names.some(name => name.startsWith('browser_') || name === 'screen_open')));
    assert.equal((await n.call('tasks', request)).body.deduplicated, true);
    assert.equal((await n.call('tasks', { ...request, mode: 'browser', screenDriverId: 'chromium-browser' })).body.code, 'REQUEST_ID_CONFLICT');
  } finally { await n.close(); }
});

test('remote proxy picks desktop explicitly, refreshes permission plans, rejects old Node and unknown input is not retried', async () => {
  const n = await boot(); let bridge;
  try {
    await n.call('session/close', { sessionId: n.sessionId });
    const client = new NodeClient({ url: n.url, token: n.runtime.token });
    bridge = new RemoteExecution({ getClient: () => client, pollMs: 30000 });
    await bridge.connect(); n.sessionId = bridge.connection.sessionId;
    assert.throws(() => bridge.plan('alpha', { mode: 'desktop' }), error => error.code === 'NODE_DESKTOP_UNAVAILABLE');
    await bridge.screen('alpha', 'permission', { screenDriverId: 'linux-desktop', enabled: true, permissionRevision: 0 });
    assert.equal(bridge.plan('alpha', { mode: 'desktop' }).screenDriverId, 'linux-desktop');
    assert.equal(bridge.plan('alpha').screenDriverId, 'chromium-browser');
    await bridge.screen('alpha', 'open', n.target());
    await bridge.screen('alpha', 'control', { ...n.target(), command: 'takeover' });
    await bridge.screen('alpha', 'capture', n.target());
    let posts = 0; client.executionScreen = async () => { posts++; throw Error('lost acknowledgement'); };
    await assert.rejects(bridge.screen('alpha', 'input', { ...n.target(), action: { type: 'key', key: 'Enter' } }), error => error.actionOutcome === 'unknown' && error.requiresObservation);
    assert.equal(posts, 1);
    delete bridge.connection.description.screenDrivers;
    await assert.rejects(bridge.screen('alpha', 'status', { screenDriverId: 'linux-desktop' }), error => error.code === 'NODE_DESKTOP_UPGRADE_REQUIRED');
  } finally { await bridge?.disconnect(); await n.close(); }
});

test('operator desktop config rejects writable or symlink files and unexpected fields', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-desktop-config-')), file = path.join(dir, 'desktop.json');
  try {
    const config = { version: 1, acceptanceVersion: ACCEPTANCE_VERSION, runtimes: { alpha: '/owned/alpha.sock' } };
    fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 }); assert.deepEqual(readDesktopConfig(file), config);
    fs.symlinkSync(file, file + '.link'); assert.throws(() => readDesktopConfig(file + '.link'), error => error.code === 'BAD_DESKTOP_CONFIG');
    fs.chmodSync(file, 0o666); assert.throws(() => readDesktopConfig(file), error => error.code === 'BAD_DESKTOP_CONFIG');
    fs.chmodSync(file, 0o600); fs.writeFileSync(file, JSON.stringify({ ...config, host: 'untrusted' })); assert.throws(() => readDesktopConfig(file), error => error.code === 'BAD_DESKTOP_CONFIG');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- desktop preview (read-only routing, exact target, no control) ----------
const stubPreview = (execution, body) => {
  const seen = [];
  execution.desktopPreview = { preview: async (botId, options) => { seen.push({ botId, options }); return body(); } };
  return seen;
};

test('preview routes only to the configured linux desktop, validates the exact target and never grants control or input', async () => {
  const n = await boot();
  try {
    const seen = stubPreview(n.execution, () => ({ ok: true, dataUrl: 'data:image/png;base64,' + png.toString('base64'), width: 1280, height: 820 }));
    // No screenDriverId and the browser driver never receive preview.
    assert.equal((await n.call('screens/alpha/preview', { sessionId: n.sessionId })).body.code, 'UNKNOWN_SCREEN_DRIVER');
    assert.equal((await n.call('screens/alpha/preview', { ...n.target(), screenDriverId: 'chromium-browser' })).body.code, 'UNKNOWN_SCREEN_DRIVER');
    // Wrong host, screen, generation or inputRevision are rejected through the shared screenTarget fence.
    assert.equal((await n.call('screens/alpha/preview', { ...n.target(), hostId: 'other_host' })).body.code, 'UNKNOWN_EXECUTION_HOST');
    assert.equal((await n.call('screens/alpha/preview', { ...n.target(), screenId: 'desktop_beta' })).body.code, 'STALE_SCREEN');
    assert.equal((await n.call('screens/alpha/preview', { ...n.target(), generation: 99 })).body.code, 'STALE_SCREEN');
    assert.equal((await n.call('screens/alpha/preview', { ...n.target(), inputRevision: 99 })).body.code, 'STALE_SCREEN');
    assert.equal((await n.call('screens/alpha/preview', { ...n.target(), socket: '/owned/alpha.sock' })).status, 400);
    assert.equal((await n.call('screens/alpha/preview', { ...n.target(), actor: 'human' })).status, 400);
    assert.equal((await n.call('screens/alpha/preview', { ...n.target(), sessionId: 'stale' })).body.code, 'EXECUTION_SESSION_REQUIRED');
    assert.equal(seen.length, 0);
    // Read-only preview works before desktop permission is granted and never asserts it.
    const result = (await n.call('screens/alpha/preview', n.target())).body;
    assert.equal(result.ok, true);
    assert.equal(result.screenDriverId, 'linux-desktop');
    assert.equal(result.hostId, n.driver.status('alpha').hostId);
    assert.equal(seen.length, 1); assert.equal(seen[0].botId, 'alpha');
    assert.deepEqual(Object.keys(seen[0].options).sort(), ['generation', 'inputRevision', 'screenId', 'signal']);
    assert(seen[0].options.signal instanceof AbortSignal);
    // Preview emits no control state change and never touches the frame counters.
    const before = { sequence: n.execution.sequence, status: n.driver.status('alpha') };
    assert.equal((await n.call('screens/alpha/preview', n.target())).body.ok, true);
    assert.equal(n.execution.sequence, before.sequence);
    const after = n.driver.status('alpha');
    assert.equal(after.generation, before.status.generation); assert.equal(after.inputRevision, before.status.inputRevision);
    assert.equal(after.owner, before.status.owner);
    assert.equal(n.runtimes.alpha.calls.some(call => ['/act', '/launch', '/file/write', '/reset-input'].includes(call.endpoint)), false);

    await n.permission(true);
    await n.call('screens/alpha/open', n.target());
    assert.equal((await n.call('screens/alpha/preview', n.target())).body.ok, true);
    assert.equal(n.driver.status('alpha').owner, 'agent'); // viewing never takes over
    // Input still requires explicit takeover and the exact frame.
    assert.equal((await n.call('screens/alpha/input', { ...n.target(), action: { type: 'key', key: 'Ctrl+S' } })).body.code, 'SCREEN_NOT_TAKEN_OVER');
    await n.call('screens/alpha/control', { ...n.target(), command: 'takeover' });
    await n.call('screens/alpha/capture', n.target());
    const target = n.target();
    assert.equal((await n.call('screens/alpha/input', { ...target, action: { type: 'key', key: 'Ctrl+S' } })).body.actionOutcome, 'applied');
    assert.equal((await n.call('screens/alpha/preview', target)).body.code, 'STALE_SCREEN');
    assert.equal(n.driver.status('alpha').owner, 'human', 'preview must not take control back');
  } finally { await n.close(); }
});

test('a desktop-less node never routes preview and reports the missing capability', async () => {
  const n = await boot({ desktop: false });
  try {
    assert.equal((await n.call('screens/alpha/preview', { sessionId: n.sessionId })).body.code, 'UNKNOWN_SCREEN_DRIVER');
    assert.equal((await n.call('screens/alpha/preview', { sessionId: n.sessionId, screenDriverId: 'linux-desktop' })).body.code, 'NODE_DESKTOP_UPGRADE_REQUIRED');
    assert.equal(n.execution.desktopPreview, null);
  } finally { await n.close(); }
});

test('late preview frames fail after session replacement, revocation or desktop close', async () => {
  const n = await boot();
  try {
    await n.permission(true);
    await n.call('screens/alpha/open', n.target());
    await n.call('screens/alpha/control', { ...n.target(), command: 'takeover' });
    await n.call('screens/alpha/capture', n.target());
    let release = () => {};
    n.execution.desktopPreview = { preview: async () => { await new Promise(resolve => { release = resolve; }); return { ok: true, dataUrl: 'data:image/png;base64,late' }; } };
    // The HTTP session is replaced while the frame is in flight.
    let pending = n.call('screens/alpha/preview', n.target());
    await wait(20);
    await n.call('session/close', { sessionId: n.sessionId });
    release();
    assert.equal((await pending).body.code, 'EXECUTION_SESSION_REQUIRED');
    // Revocation fences a frame that resolves afterwards.
    n.sessionId = (await n.call('session/open', { clientId: 'owned-client' })).body.sessionId;
    await n.permission(true);
    await n.call('screens/alpha/control', { ...n.target(), command: 'takeover' });
    await n.call('screens/alpha/capture', n.target());
    pending = n.call('screens/alpha/preview', n.target());
    await wait(20);
    await n.permission(false);
    release();
    assert.equal((await pending).body.code, 'STALE_SCREEN');
    // A closed desktop can no longer accept an old preview frame either.
    await n.permission(true);
    await n.call('screens/alpha/control', { ...n.target(), command: 'takeover' });
    await n.call('screens/alpha/capture', n.target());
    pending = n.call('screens/alpha/preview', n.target());
    await wait(20);
    await n.call('screens/alpha/close', n.target());
    release();
    assert.equal((await pending).body.code, 'STALE_SCREEN');
  } finally { await n.close(); }
});

test('remote proxy routes preview over real HTTP, fetches fresh frames and never caches them with a TTL', async () => {
  const n = await boot();
  let bridge;
  try {
    await n.call('session/close', { sessionId: n.sessionId });
    const client = new NodeClient({ url: n.url, token: n.runtime.token });
    bridge = new RemoteExecution({ getClient: () => client, pollMs: 30000 });
    await bridge.connect(); n.sessionId = bridge.connection.sessionId;
    let seq = 0;
    n.execution.desktopPreview = { preview: async (botId, options) => ({ ok: true, dataUrl: 'data:image/png;base64,' + (++seq),
      generation: options.generation, inputRevision: options.inputRevision, screenId: options.screenId }) };
    await assert.rejects(bridge.screen('alpha', 'preview', { screenDriverId: 'chromium-browser' }).then(result => {
      if (result.ok === false) throw Object.assign(new Error(result.message || '预览目标不是完整桌面'), { code: result.code });
      return result;
    }), error => error.code === 'UNKNOWN_SCREEN_DRIVER');
    await n.permission(true);
    await bridge.screen('alpha', 'open', n.target());
    let posts = 0; const raw = client.executionScreen.bind(client);
    client.executionScreen = async (botId, operation, body) => { posts++; return raw(botId, operation, body); };
    // A relay-style read TTL must not turn preview into a cached read.
    bridge.connection.readPollMs = 5000;
    const first = await bridge.screen('alpha', 'preview', n.target());
    assert.equal(first.ok, true);
    assert.equal(first.screenDriverId, 'linux-desktop');
    assert.equal(first.hostId, n.driver.status('alpha').hostId);
    assert.equal(first.remote, true);
    const second = await bridge.screen('alpha', 'preview', n.target());
    assert.equal(second.ok, true);
    assert.notEqual(second.dataUrl, first.dataUrl, 'the second preview must not replay a TTL old frame');
    assert.equal(posts, 2, 'two consecutive previews must reach the Node twice');
    assert(![...bridge.connection.reads.keys()].some(key => key.startsWith('screen:') && key.includes('preview')));
    assert.equal(n.driver.status('alpha').owner, 'agent', 'remote preview watching never takes over');
    const sequence = n.execution.sequence;
    assert.equal((await bridge.screen('alpha', 'preview', n.target())).ok, true);
    assert.equal(n.execution.sequence, sequence, 'preview emits no control state change');
    // The exact frame is still required end to end.
    const stale = await bridge.screen('alpha', 'preview', { ...n.target(), generation: 99 });
    assert.equal(stale.ok, false); assert.equal(stale.code, 'STALE_SCREEN');
    assert.equal(posts, 4, 'stale targets still reach the node and are fenced there');
  } finally { await bridge?.disconnect(); await n.close(); }
});

test('the real desktop preview adapter performs one physical capture per call without stale frames', async () => {
  const n = await boot();
  try {
    await n.permission(true);
    await n.call('screens/alpha/open', n.target());
    const baseline = n.runtimes.alpha.calls.filter(call => call.endpoint === '/capture').length;
    const first = (await n.call('screens/alpha/preview', n.target())).body;
    const second = (await n.call('screens/alpha/preview', n.target())).body;
    assert.equal(first.ok, true); assert.equal(second.ok, true);
    assert.equal(first.screenDriverId, 'linux-desktop'); assert.equal(first.hostId, n.driver.status('alpha').hostId);
    const captures = n.runtimes.alpha.calls.filter(call => call.endpoint === '/capture').length;
    assert.equal(captures - baseline, 2, 'two consecutive previews must be exactly two physical captures');
    assert.notEqual(first.dataUrl, second.dataUrl, 'the node must not hand back the previous frame');
    assert.equal(n.driver.status('alpha').owner, 'agent');
  } finally { await n.close(); }
});


test('Node status advertises preview only while its adapter is available', async () => {
  const n = await boot();
  try {
    const read = async () => (await n.call('screens/alpha/status', n.target())).body;
    assert.equal((await read()).previewSupported, true);
    n.execution.desktopPreview = null;
    assert.equal((await read()).previewSupported, false);
  } finally { await n.close(); }
});
