'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { harnessViews, harnessWorkspaceViews } = require('../src/bot-health-views');

const readSource = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const main = readSource('main.js');
const renderer = readSource('renderer/openbot-health-center.js');
const preload = readSource('preload.js');

function mainSection(start, end) {
  const from = main.indexOf(start);
  const to = main.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `Missing main IPC section ${start}`);
  return main.slice(from, to);
}

function mountConsumer() {
  const invoked = [], workspaceReads = [];
  const handlers = new Map();
  const scopeError = Object.assign(new Error('Scope denied by fixture'), { code: 'SCOPE_DENIED' });
  const historyHarness = { id: 'agent:codex', coverage: 'complete', projectCount: 0, sessionCount: 0,
    sources: [{ sourceId: 'fixture-history', coverage: 'complete', projectCount: 0, sessionCount: 0, projects: [] }] };
  const service = {
    selection(spaceId) {
      workspaceReads.push(['selection', spaceId]);
      if (spaceId !== 'personal') throw scopeError;
    },
    async developmentPanorama(scope) {
      workspaceReads.push(['panorama', scope]);
      return { spaceId: scope.spaceId, scopeRevision: scope.scopeRevision, harnesses: [], runs: [],
        coverage: { status: scope.includeHistory === true ? 'observed' : 'partial' },
        directoryFacts: { directories: [] },
        history: scope.includeHistory === true ? { status: 'available', harnesses: [historyHarness] }
          : { status: 'not-requested', harnesses: [] } };
    },
  };
  vm.runInNewContext([
    mainSection('  const unifiedReply = ', "  handle('local-discovery:action'"),
    mainSection("  handle('bot-health:harness'", "  handle('bot-health:agent-projection'"),
  ].join('\n'), {
    getUnifiedWorkspaceService: async () => { workspaceReads.push(['get-service']); return service; },
    assertExecutionOpen() {},
    buildBotHealthRows: async () => [{ id: 'fixture-bot', harness: 'agent:codex', layers: { harness: { status: 'healthy' } } }],
    harnessViews,
    harnessWorkspaceViews,
    handle: (channel, handler) => handlers.set(channel, handler),
  }, { filename: 'main.js (health workspace handlers)' });

  const window = {};
  const electron = {
    contextBridge: { exposeInMainWorld: (name, value) => { window[name] = value; } },
    ipcRenderer: {
      on() {},
      async invoke(channel, ...args) {
        invoked.push([channel, ...args]);
        if (channel === 'smart-route:action') return { ok: false };
        const handler = handlers.get(channel);
        assert.ok(handler, `Unexpected IPC channel ${channel}`);
        return structuredClone(await handler({}, ...structuredClone(args)));
      },
    },
  };
  vm.runInNewContext(preload, { require: id => { assert.equal(id, 'electron'); return electron; },
    process: { platform: 'darwin', argv: [] } }, { filename: 'preload.js' });

  return { window, invoked, workspaceReads };
}

test('the existing health center load uses the zero-argument IPC and does not get workspace data', async () => {
  const { window, invoked, workspaceReads } = mountConsumer();
  const exportLine = 'root.OpenBotHealthCenter = { open: open, close: closeDialog };';
  assert.ok(renderer.includes(exportLine));
  vm.runInNewContext(renderer.replace(exportLine,
    `${exportLine}\nroot.testHarnessLoad = { loadHarnesses: loadHarnesses, state: state };`),
  { window }, { filename: 'openbot-health-center.js' });
  const { loadHarnesses, state } = window.testHarnessLoad;
  await loadHarnesses({ force: true });
  assert.equal(state.harnessesError, '');
  assert.equal(state.harnesses[0].id, 'agent:codex');
  assert.deepEqual(invoked.filter(([channel]) => channel === 'bot-health:harness'), [['bot-health:harness']]);
  const reply = await window.grokbot.botHealthHarness({ spaceId: 'personal', scopeRevision: 11 });
  assert.deepEqual(Object.keys(reply).sort(), ['at', 'harnesses', 'ok']);
  assert.deepEqual(workspaceReads, []);
});

test('an explicit authorized scope returns both unknown counts and genuine zero through the health IPC', async () => {
  const { window, invoked, workspaceReads } = mountConsumer();
  const unknownScope = { spaceId: 'personal', scopeRevision: 11 };
  const emptyScope = { ...unknownScope, scopeRevision: 12, includeHistory: true };
  const unknownRequest = { developmentScope: unknownScope };
  const emptyRequest = { developmentScope: emptyScope };
  const unknown = (await window.grokbot.botHealthHarness(unknownRequest)).development;
  const empty = (await window.grokbot.botHealthHarness(emptyRequest)).development;
  assert.deepEqual(invoked, [['bot-health:harness', unknownRequest], ['bot-health:harness', emptyRequest]]);
  assert.deepEqual(workspaceReads, [['get-service'], ['selection', 'personal'], ['panorama', unknownScope],
    ['get-service'], ['selection', 'personal'], ['panorama', emptyScope]]);
  for (const [reply, scope] of [[unknown, unknownScope], [empty, emptyScope]]) {
    assert.equal(reply.ok, true);
    assert.equal(reply.spaceId, scope.spaceId);
    assert.equal(reply.scopeRevision, scope.scopeRevision);
    assert.equal(reply.harnessIndex[0].workspace.scopeRevision, scope.scopeRevision);
  }
  const unknownRow = unknown.harnessIndex[0].workspace;
  assert.equal(unknownRow.coverage.history, 'not-requested');
  assert.equal(unknownRow.coverage.execution, 'partial');
  assert.deepEqual(unknownRow.directories, { ids: [], count: null, coverage: 'unavailable' });
  assert.deepEqual(unknownRow.projects, { historyCount: null, workspaceCount: null });
  assert.deepEqual(unknownRow.sessions, { historyCount: null, runNativeCount: null, uniqueNativeCount: null });
  const emptyRow = empty.harnessIndex[0].workspace;
  assert.deepEqual(emptyRow.directories, { ids: [], count: 0, coverage: 'complete' });
  assert.deepEqual(emptyRow.projects, { historyCount: 0, workspaceCount: 0 });
  assert.deepEqual(emptyRow.sessions, { historyCount: 0, runNativeCount: 0, uniqueNativeCount: 0 });
});

test('scope rejection stays in the workspace reply and leaves the Harness health result available', async () => {
  const { window, workspaceReads } = mountConsumer();
  const developmentScope = { spaceId: 'restricted-fixture', scopeRevision: 13 };
  const reply = await window.grokbot.botHealthHarness({ developmentScope });
  assert.equal(reply.ok, true);
  assert.equal(reply.harnesses[0].lamp, 'ok');
  assert.deepEqual(reply.development, { ok: false, ...developmentScope, code: 'SCOPE_DENIED', message: 'Scope denied by fixture' });
  assert.deepEqual(workspaceReads, [['get-service'], ['selection', 'restricted-fixture']]);
});
