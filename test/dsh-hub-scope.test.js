'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createDshHubProtocol } = require('../src/dsh-hub-protocol');
const { createDshHubService } = require('../src/dsh-hub-service');
const { identity } = require('../src/dsh-hub-client');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const actualMainScope = main.slice(main.indexOf('function openDesktopDshHubRun('), main.indexOf('function commitAgentSettingsState(')) +
  main.slice(main.indexOf('function replaceCurrentState('), main.indexOf('function saveRendererState('));
const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
const actualPaneScope = renderer.slice(renderer.indexOf("var botDshPaneKey="), renderer.indexOf('function openBotRightPane('));
const artifactId = 'example-bundle';
const { id, indexUrl } = identity(artifactId);
const capabilities = [{ id: 'example.tools', title: 'Example', tools: ['example_tool'] }];
const entry = {
  id, resolved: true, version: '1.2.3', capabilities, toolSchemas: [{ name: 'example_tool' }],
  source: { indexUrl, packageName: 'example-bundle', bundleSha256: '1'.repeat(64) }
};

function deferred() {
  let resolve;
  const promise = new Promise(fn => { resolve = fn; });
  return { promise, resolve };
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dsh-hub-scope-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const opened = deferred(), answer = deferred();
  const effects = [], bots = ['alpha', 'beta'].map(id => ({ id, settingsRevision: 1 }));
  const initial = { activeId: 'alpha', botMode: 'all', bots };
  const noop = () => {};
  const service = createDshHubService({ home, rootDir: path.join(home, 'dsh'), client: {},
    assertBot: id => bots.some(bot => bot.id === id),
    manager: {
      catalogView: () => ({ plugins: [entry] }),
      getCatalog: () => [entry],
      async inspect() { return { revision: '2'.repeat(64), plugins: [], capabilities: [] }; },
      async getConfiguration() { return { plugins: [] }; },
      async installResolved() { assert.fail('The fixture bundle is already admitted'); },
      async configure({ botId, signal }, { assertCurrent }) {
        await assertCurrent();
        signal.throwIfAborted();
        effects.push(botId);
        return { ok: true, revision: '3'.repeat(64), allowedTools: ['example_tool'] };
      }
    }
  });
  const protocol = createDshHubProtocol({ service });
  const frame = {}, owner = { id: 12, mainFrame: frame, isDestroyed: () => false };
  const win = { webContents: owner, isDestroyed: () => false };
  const event = { sender: owner, senderFrame: frame };
  const sandbox = {
    AbortController, crypto, win, currentState: initial, dshHubOwnerLifetimes: new WeakMap(),
    dshHubProtocol: protocol, dshHubService: service, dshHubEligible: bot => bots.includes(bot),
    executorDispatch: { current: () => ({ binding: { executorId: 'dsh' }, guard: noop }) },
    assertExecutionOpen: noop, requireDshHubBot: id => bots.find(bot => bot.id === id),
    toolLib: { checkAbort: signal => signal.throwIfAborted(), RISK: { confirm: 'confirm' } },
    dshHubApprovalView: () => ({}), uiText: first => first, toolHistory: { record: noop },
    dialog: { showMessageBox(_window, { signal }) { opened.resolve(signal); return answer.promise; } },
    codexHomeRuntime: null, superterminalManager: null, hardwareInputModes: null, botServiceManager: null,
    jarvisDeliveryReview: null, weixinClawbotManager: null, feishuManager: null, supervisor: null, syncReplySpeechContext: noop, cancelInvalidToolRuns: noop,
    cancelDeletedBotTasks: noop, resetDeletedAgentSessions: noop, knowledgeSelectionRevision: 0
  };
  vm.runInNewContext(actualMainScope, sandbox, { filename: 'main.js (DSH scope)' });
  return {
    effects, answer, protocol,
    open: () => protocol.open({ botId: 'alpha', ...sandbox.dshHubOwnerContext(event, 'alpha', true) }),
    select: (activeId, extra = {}) => sandbox.replaceCurrentState({ ...initial, activeId, ...extra }),
    invalidate: () => sandbox.invalidateDshHubOwner(owner, owner.id),
    childContext: () => sandbox.dshHubOwnerContext({ sender: owner, senderFrame: {} }, 'alpha', true),
    async waitForApproval(request) {
      return Promise.race([opened.promise, request.then(async response => assert.fail('Approval not requested: ' + await response.text()))]);
    },
    run: (request, controller, senderFrame = frame) => sandbox.openDesktopDshHubRun({ ...event, senderFrame }, request,
      bots[0], { id: 'alpha-run' }, controller.signal, () => controller.signal.throwIfAborted())
  };
}

function readState(protocol, url) {
  return protocol.handle(new Request(new URL('/api/dsh-fish/state', url)));
}

function install(protocol, url) {
  return protocol.handle(new Request(new URL('/api/dsh-fish/install', url), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ artifactId })
  }));
}

test('only the top-level workbench frame can open a market or a personal DSH Hub run', t => {
  const f = fixture(t), stop = new AbortController();
  assert.throws(f.childContext, { code: 'DSH_HUB_SCOPE' });
  assert.equal(f.run({}, stop, {}), null);
  for (const key of ['orgSpaceId', 'spaceId', 'workspaceId', 'instanceId']) {
    assert.equal(f.run({ [key]: undefined }, stop), null);
  }
});

test('a selected market can bind a previously admitted plugin after approval', async t => {
  const f = fixture(t), { url } = f.open();
  const pending = install(f.protocol, url), signal = await f.waitForApproval(pending);
  assert.equal(signal.aborted, false);
  f.answer.resolve({ response: 1 });
  assert.equal((await pending).status, 200);
  assert.deepEqual(f.effects, ['alpha']);
});

for (const [reason, revoke] of [
  ['workbench owner revocation', f => f.invalidate()],
  ['committed Bot switch away and back', f => { f.select('beta'); f.select('alpha'); }],
  ['committed switch to a space and back', f => { f.select('alpha', { botMode: 'space', activeSpaceId: 'space-1' }); f.select('alpha'); }]
]) {
  test(reason + ' cancels pending approval and revokes the market token', async t => {
    const f = fixture(t), { url } = f.open();
    const pending = install(f.protocol, url), signal = await f.waitForApproval(pending);
    revoke(f);
    f.answer.resolve({ response: 1 });
    assert.equal(signal.aborted, true);
    assert.equal((await pending).ok, false);
    assert.equal((await readState(f.protocol, url)).status, 403);
    assert.deepEqual(f.effects, []);
  });
}

test('switching Bots keeps the existing desktop run available until stopped', async t => {
  const f = fixture(t), stop = new AbortController(), run = f.run({}, stop);
  t.after(() => run.close());
  f.select('beta');
  assert.equal(stop.signal.aborted, false);
  assert.equal((await run.invoke('list')).total, 0);
  stop.abort();
  await assert.rejects(run.invoke('list'), { code: 'ABORTED' });
});

function paneFixture() {
  const saved = deferred(), effects = [];
  const noop = () => {};
  const panel = { hidden: false, setAttribute: noop, removeAttribute: noop };
  const state = { activeId: 'alpha', botMode: 'all', view: 'chat', configOpen: false };
  const bridge = {
    dshHubState: noop,
    dshHubSetPreference(botId, input) {
      effects.push(['preference', botId, input.enabled]);
      return { ok: true };
    },
    dshHubRemove(botId, artifactId) {
      effects.push(['remove', botId, artifactId]);
      return { ok: true };
    }
  };
  const sandbox = { state, bridge, document: { body: { dataset: { ouwView: 'bots' } } }, flush: () => saved.promise,
    $: id => id === '#bot-dsh-capabilities-panel' ? panel : null,
    unifiedWorkspaceScope: () => ({ spaceId: '', scopeRevision: 1 }),
    botHasAgent: () => false, executorIdForBot: () => 'dsh',
    window: { OpenBotDshCapabilities: { dispose: noop, mount: noop } }
  };
  vm.runInNewContext(actualPaneScope, sandbox, { filename: 'renderer/index.html (DSH pane)' });
  const select = (id, show = true) => {
    state.activeId = id;
    sandbox.syncBotDshPane(panel, { id }, sandbox.botPaneContextKey(), show, false);
  };
  select('alpha');
  return { saved, effects, select,
    preference: () => sandbox.botDshPaneBridge.setDshHubAutoInstall({ botId: 'alpha', enabled: true, expectedRevision: 0 }),
    remove: () => sandbox.botDshPaneBridge.dshHubAction({ botId: 'alpha', action: 'remove', artifactId })
  };
}

test('the DSH pane waits for a successful selection save before sending a mutation', async () => {
  const f = paneFixture(), result = f.preference();
  assert.deepEqual(f.effects, []);
  f.saved.resolve({ ok: true });
  assert.equal((await result).ok, true);
  assert.deepEqual(f.effects, [['preference', 'alpha', true]]);
});

test('the DSH pane drops old mutations if selection or pane visibility changes during the save', async () => {
  const switched = paneFixture(), oldPreference = switched.preference();
  switched.select('beta');
  switched.select('alpha');
  switched.saved.resolve({ ok: true });
  await assert.rejects(oldPreference, { code: 'DSH_HUB_SCOPE' });
  assert.deepEqual(switched.effects, []);

  const closed = paneFixture(), oldRemove = closed.remove();
  closed.select('alpha', false);
  closed.saved.resolve({ ok: true });
  await assert.rejects(oldRemove, { code: 'DSH_HUB_SCOPE' });
  assert.deepEqual(closed.effects, []);
});
