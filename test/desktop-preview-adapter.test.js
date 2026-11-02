'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DesktopScreenDriver, ACCEPTANCE_VERSION } = require('../src/desktop-screen-driver');
const { DesktopPreviewAdapter } = require('../src/desktop-preview-adapter');
const { DesktopRuntimeClient } = require('../src/desktop-runtime-client');
const { LocalExecutionHost } = require('../src/execution-hosts');
const { DesktopRuntime } = require('../desktop-runtime/runtime');
const { createDesktopServer } = require('../desktop-runtime/server');
const image = Buffer.alloc(24); Buffer.from('89504e470d0a1a0a', 'hex').copy(image); image.writeUInt32BE(1280, 16); image.writeUInt32BE(820, 20);
const dataUrl = 'data:image/png;base64,' + image.toString('base64');
const deferred = () => { let resolve; const promise = new Promise(r => resolve = r); return { promise, resolve }; };

async function fixture(t, { bots = ['alpha'], clientFactory } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ob-preview-')));
  fs.chmodSync(dir, 0o700);
  const servers = [], runtimes = {}, backends = {}, mapping = {};
  for (const botId of bots) {
    const backend = {
      available: true, calls: [], captures: 0, gate: null,
      async start() { this.started = true; },
      async capture() { this.captures++; if (this.gate) { this.gate.started.resolve(); await this.gate.release.promise; } return { dataUrl, width: 1280, height: 820 }; },
      async act(action, { state }) { state.dispatched = true; this.calls.push(action); },
      async launch(app, { state }) { state.dispatched = true; this.calls.push({ app }); },
      async reset() { this.resets = (this.resets || 0) + 1; },
      async close() { this.started = false; this.closes = (this.closes || 0) + 1; },
      async files() { return []; }
    };
    const runtime = new DesktopRuntime({ botId, backend, runtimeId: 'runtime_' + botId });
    const socketPath = path.join(dir, botId + '.sock');
    const server = createDesktopServer({ runtime, socketPath });
    await server.listen();
    servers.push(server); runtimes[botId] = runtime; backends[botId] = backend; mapping[botId] = { socketPath };
  }
  const driver = new DesktopScreenDriver({ runtimes: mapping, dir, acceptanceVersion: ACCEPTANCE_VERSION, clientFactory });
  const host = new LocalExecutionHost({ dir, screenDrivers: [driver], runAgentTask: () => {} });
  const adapter = new DesktopPreviewAdapter({ driver });
  t.after(async () => {
    try { await driver.shutdown(); } catch (_) {}
    await Promise.allSettled(servers.map(s => s.stop()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, driver, host, adapter, backends, runtimes, mapping, servers };
}
async function openDesktop(driver, botId = 'alpha') {
  const value = await driver.open(botId, { actor: 'agent' });
  assert.equal(value.ok, true, JSON.stringify(value));
  return value;
}

test('sequential previews leave observation, screenshots and files untouched and grant no agent input', async t => {
  const { driver, adapter } = await fixture(t);
  await openDesktop(driver);
  const status = driver.status('alpha');
  const blind = await driver.act('alpha', { type: 'key', key: 'Enter' }, { actor: 'agent', generation: status.generation, inputRevision: status.inputRevision });
  assert.equal(blind.code, 'SCREEN_NEEDS_OBSERVATION');

  const formal = await driver.capture('alpha', { actor: 'agent' });
  assert.equal(formal.ok, true, JSON.stringify(formal));
  assert.equal(formal.saved, true);
  const snapshot = driver.status('alpha');
  const files = driver.shots('alpha', 1000).map(f => f.name);
  assert.equal(files.length, 1);

  const frames = [
    await adapter.preview('alpha'),
    await adapter.preview('alpha'),
    await adapter.preview('alpha', { generation: snapshot.generation, inputRevision: snapshot.inputRevision, screenId: snapshot.screenId, sessionId: snapshot.sessionId })
  ];
  frames.forEach((frame, index) => {
    assert.equal(frame.ok, true, JSON.stringify(frame));
    assert.equal(frame.previewSequence, index + 1);
    assert.equal(frame.dataUrl, dataUrl);
    assert.equal(frame.observationSource, 'x11-preview');
    assert.ok(Number.isFinite(frame.captureMs) && frame.captureMs >= 0);
    assert.ok(frame.capturedAt > 0);
    assert.equal(frame.path, undefined);
    assert.equal(frame.owner, 'agent');
  });
  const after = driver.status('alpha');
  for (const key of ['owner', 'generation', 'inputRevision', 'observedRevision', 'sessionId', 'runtimeId', 'shots', 'lastShot', 'lastAt']) {
    assert.deepEqual(after[key], snapshot[key], key);
  }
  assert.deepEqual(driver.shots('alpha', 1000).map(f => f.name), files);

  // Previews neither consumed nor replaced the formal observation.
  const typed = await driver.act('alpha', { type: 'type', text: 'hello' },
    { actor: 'agent', generation: formal.generation, inputRevision: formal.inputRevision, observationId: formal.observationId });
  assert.equal(typed.ok, true, JSON.stringify(typed));

  // After input, a preview alone does not re-authorize agent input.
  const previewed = await adapter.preview('alpha');
  assert.equal(previewed.ok, true);
  assert.equal(previewed.previewSequence, 4);
  const stale = await driver.act('alpha', { type: 'key', key: 'Enter' }, { actor: 'agent', generation: previewed.generation, inputRevision: previewed.inputRevision });
  assert.equal(stale.code, 'SCREEN_NEEDS_OBSERVATION');
});

test('one physical preview per Bot in flight and sequences stay per Bot', async t => {
  const { driver, adapter, backends } = await fixture(t, { bots: ['alpha', 'beta'] });
  await openDesktop(driver, 'alpha');
  await openDesktop(driver, 'beta');
  assert.equal(backends.alpha.captures, 1);

  const gate = { started: deferred(), release: deferred() };
  backends.alpha.gate = gate;
  const first = adapter.preview('alpha');
  await gate.started.promise;
  const second = await adapter.preview('alpha');
  assert.equal(second.ok, false);
  assert.equal(second.code, 'PREVIEW_IN_FLIGHT');
  gate.release.resolve();
  backends.alpha.gate = null;
  const done = await first;
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.previewSequence, 1);
  assert.equal(backends.alpha.captures, 2, 'exactly one physical /capture for the two concurrent previews');

  const [a, b] = await Promise.all([adapter.preview('alpha'), adapter.preview('beta')]);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(a.previewSequence, 2);
  assert.equal(b.previewSequence, 1, 'beta does not share alpha sequence or in-flight state');
});

test('late preview frames are rejected after takeover, release and close without consuming sequence', async t => {
  const { driver, adapter, backends } = await fixture(t);
  await openDesktop(driver);
  const flight = interrupt => {
    const gate = { started: deferred(), release: deferred() };
    backends.alpha.gate = gate;
    const pending = adapter.preview('alpha');
    return gate.started.promise.then(() => {
      interrupt();
      gate.release.resolve();
      backends.alpha.gate = null;
      return pending;
    });
  };

  const taken = await flight(() => driver.control('alpha', 'takeover'));
  assert.equal(taken.ok, false);
  assert.equal(taken.code, 'STALE_SCREEN');
  assert.equal(taken.previewSequence, undefined);

  const released = await flight(() => driver.control('alpha', 'release'));
  assert.equal(released.ok, false);
  assert.equal(released.code, 'STALE_SCREEN');

  const closed = await flight(() => driver.close('alpha'));
  assert.equal(closed.ok, false);
  assert.equal(closed.code, 'SCREEN_CLOSED');
  await driver.whenClosed('alpha');
  assert.equal(driver.status('alpha').running, false);
  assert.equal((await adapter.preview('alpha')).code, 'SCREEN_NOT_RUNNING');

  await openDesktop(driver);
  const fresh = await adapter.preview('alpha');
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.equal(fresh.previewSequence, 1, 'failed late frames never consumed a sequence');
});

test('stale target fields, tampered identity and invalid frames are rejected and never mutate state', async t => {
  const tamper = { badImage: false, runtimeGeneration: false, runtimeId: false };
  const { driver, adapter } = await fixture(t, { clientFactory: config => {
    const client = new DesktopRuntimeClient(config), original = client.request.bind(client);
    client.request = async (endpoint, body) => {
      const result = await original(endpoint, body);
      if (endpoint === '/capture' && result.ok === true) {
        if (tamper.badImage) return { ...result, dataUrl: 'data:image/png;base64,AAAA' };
        if (tamper.runtimeGeneration) return { ...result, runtimeGeneration: result.runtimeGeneration + 100 };
        if (tamper.runtimeId) return { ...result, runtimeId: 'runtime_replaced' };
      }
      return result;
    };
    return client;
  } });
  await openDesktop(driver);
  const snapshot = driver.status('alpha');

  assert.equal((await driver.preview('alpha', { generation: snapshot.generation + 1 })).code, 'STALE_SCREEN');
  assert.equal((await driver.preview('alpha', { inputRevision: snapshot.inputRevision + 1 })).code, 'STALE_SCREEN');
  assert.equal((await driver.preview('alpha', { screenId: 'desktop_other' })).code, 'STALE_SCREEN');
  assert.equal((await driver.preview('alpha', { sessionId: 'other-session' })).code, 'STALE_SCREEN');
  for (const bad of [{ actor: 'agent' }, { actor: 'human' }, { socketPath: '/tmp/x.sock' }, { endpoint: '/act' }, { persist: true }]) {
    assert.equal((await driver.preview('alpha', bad)).code, 'BAD_SCREEN_OPTIONS', JSON.stringify(bad));
  }

  tamper.badImage = true;
  assert.equal((await adapter.preview('alpha')).code, 'BAD_DESKTOP_FRAME');
  tamper.badImage = false;
  tamper.runtimeGeneration = true;
  assert.equal((await adapter.preview('alpha')).code, 'STALE_SCREEN');
  tamper.runtimeGeneration = false;
  tamper.runtimeId = true;
  assert.equal((await adapter.preview('alpha')).code, 'DESKTOP_RUNTIME_CHANGED');
  tamper.runtimeId = false;

  const good = await adapter.preview('alpha');
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(good.previewSequence, 1, 'rejected frames never consumed a sequence');
  const after = driver.status('alpha');
  for (const key of ['owner', 'generation', 'inputRevision', 'observedRevision', 'sessionId', 'runtimeId', 'shots', 'lastShot', 'lastAt']) {
    assert.deepEqual(after[key], snapshot[key], key);
  }
});

test('a replaced desktop socket is rejected as a changed runtime channel', async t => {
  const { driver, adapter, mapping, runtimes, servers } = await fixture(t);
  await openDesktop(driver);
  await servers[0].stop();
  fs.rmSync(mapping.alpha.socketPath, { force: true });
  const replacement = createDesktopServer({ runtime: runtimes.alpha, socketPath: mapping.alpha.socketPath });
  await replacement.listen();
  t.after(async () => { await replacement.stop().catch(() => {}); });
  const result = await adapter.preview('alpha');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'DESKTOP_RUNTIME_CHANGED');
});

test('preview keeps owner, never authorizes human input, writes no files and validates the adapter', async t => {
  assert.throws(() => new DesktopPreviewAdapter({}), { code: 'BAD_PREVIEW_DRIVER' });
  const { driver, adapter, backends } = await fixture(t);
  await openDesktop(driver);
  assert.equal(driver.status('alpha').owner, 'agent');

  const seen = await adapter.preview('alpha');
  assert.equal(seen.ok, true, JSON.stringify(seen));
  assert.equal(seen.owner, 'agent');
  assert.equal(driver.status('alpha').owner, 'agent', 'preview never takes over or releases the desktop');

  const denied = await driver.act('alpha', { type: 'key', key: 'Enter' },
    { actor: 'human', generation: seen.generation, inputRevision: seen.inputRevision, sessionId: seen.sessionId });
  assert.equal(denied.code, 'SCREEN_NOT_TAKEN_OVER');
  assert.equal(backends.alpha.calls.length, 0);
  assert.equal(driver.shots('alpha', 1000).length, 0);

  const missing = await adapter.preview('ghost');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'DESKTOP_NOT_CONFIGURED');
  const again = await adapter.preview('alpha');
  assert.equal(again.ok, true);
  assert.equal(again.previewSequence, 2);
});
