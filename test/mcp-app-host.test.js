'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/store');
const { createOpaqueFileBroker, OPAQUE_FILE_SCHEME } = require('../src/opaque-file-broker');
const { createUiModelContextStore } = require('../src/ui-model-context');
const { createAppDetailStore } = require('../src/result-payload-guard');
const { createViewCallLimiter } = require('../src/view-call-limiter');
const { createMcpAppHost, MCP_APP_SCHEME } = require('../src/mcp-app-host');
const { createDshHubProtocol, asMcpAppHandlers: dshHubAsMcpAppHandlers } = require('../src/dsh-hub-protocol');

function setupHost(t, hostOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-mcp-host-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new Store(dir);
  store.ensureSpace('bot_1');
  store.ensureSpace('bot_2');
  const bots = new Set(['bot_1', 'bot_2']);

  const fileBroker = createOpaqueFileBroker({
    store,
    botExists: id => bots.has(id),
  });
  const uiModelContext = createUiModelContextStore();
  const detailStore = createAppDetailStore();
  const viewLimiter = createViewCallLimiter({ maxConcurrentPerView: 4 });

  const host = createMcpAppHost({
    fileBroker,
    uiModelContext,
    detailStore,
    viewLimiter,
    botExists: id => bots.has(id),
    ...hostOptions,
  });
  t.after(() => host.close());

  return { dir, store, bots, fileBroker, uiModelContext, detailStore, viewLimiter, host };
}

test('openView binds ui:// URI, hostContext, scoped opaque file grants, and enforces visibility + RPC routing', async t => {
  const { dir, store, uiModelContext, host } = setupHost(t, { maxPersistedBytes: 512 });
  store.writeFile('bot_1', 'notes.md', '# Initial');
  store.writeFile('bot_1', 'ro.txt', 'read-only-data');
  store.writeFile('bot_2', 'secret.txt', 'bot2-secret');

  host.registerApp({
    appId: 'notes-app',
    title: 'Notes App',
    capabilities: { resources: { write: true }, tools: {} },
    tools: [
      { name: 'notes.summary', title: 'Summary', visibility: ['model', 'app'] },
      { name: 'notes.save_draft', title: 'Save Draft', visibility: ['app'] },
      { name: 'notes.big_dump', title: 'Big Dump', visibility: ['app'] },
      { name: 'notes.model_only', title: 'Model Only', visibility: ['model'] },
    ],
    handlers: {
      toolsCall: async ({ name, arguments: args }) => {
        if (name === 'notes.big_dump') {
          return { rows: Array.from({ length: 30 }, (_, i) => ({ i, text: 'r'.repeat(100) })) };
        }
        return {
          called: name,
          args,
          leakedKey: 'sk-1234567890abcdefghijklmnop',
          apiKey: 'raw-key-value',
        };
      },
    },
  });

  // Model sees only model-visible tools; app sees app-visible tools
  const modelTools = host.listTools({ caller: 'model' }).map(tool => tool.name);
  assert.deepEqual(modelTools, ['notes.summary', 'notes.model_only']);
  const appTools = host.listTools({ caller: 'app' }).map(tool => tool.name);
  assert.deepEqual(appTools, ['notes.summary', 'notes.save_draft', 'notes.big_dump']);

  const opened = host.openView({
    appId: 'notes-app',
    botId: 'bot_1',
    viewId: 'view-notes-1',
    fileGrants: ['ro.txt', { name: 'notes.md', writable: true }],
  });
  assert.match(opened.uri, new RegExp(`^${MCP_APP_SCHEME}://notes-app/[A-Za-z0-9_-]+/index\\.html$`));
  assert.equal(opened.hostContext.appId, 'notes-app');
  assert.equal(opened.hostContext.botId, 'bot_1');
  assert.equal(opened.hostContext.viewId, 'view-notes-1');
  assert.equal(opened.hostContext.resources.length, 2);
  assert.ok(opened.hostContext.resources.every(r => r.uri.startsWith(`${OPAQUE_FILE_SCHEME}://file/`)));
  assert.equal(JSON.stringify(opened).includes(dir), false);

  const roUri = opened.hostContext.resources[0].uri;
  const rwUri = opened.hostContext.resources[1].uri;

  // resources/read & resources/write strictly scoped to viewId + capability
  const roRead = await host.handleRpc('view-notes-1', {
    method: 'resources/read',
    params: { uri: roUri },
  });
  assert.equal(roRead.text, 'read-only-data');
  await assert.rejects(host.handleRpc('view-notes-1', {
    method: 'resources/write',
    params: { uri: roUri, text: 'mutated' },
  }), { code: 'FILE_WRITE_FORBIDDEN' });

  const rwBefore = await host.handleRpc('view-notes-1', {
    method: 'resources/read',
    params: { uri: rwUri },
  });
  const rwAfter = await host.handleRpc('view-notes-1', {
    method: 'resources/write',
    params: { uri: rwUri, text: '# Updated', expectedRev: rwBefore.rev },
  });
  assert.notEqual(rwAfter.rev, rwBefore.rev);
  assert.equal(store.readFile('bot_1', 'notes.md'), '# Updated');

  // Cross-view URI access is denied
  const otherView = host.openView({
    appId: 'notes-app',
    botId: 'bot_2',
    viewId: 'view-notes-2',
    fileGrants: ['secret.txt'],
  });
  await assert.rejects(host.handleRpc('view-notes-2', {
    method: 'resources/read',
    params: { uri: rwUri },
  }), { code: 'FILE_HANDLE_NOT_FOUND' });

  // tools/call enforces visibility and redacts secrets even below maxPersistedBytes
  await assert.rejects(host.handleRpc('view-notes-1', {
    method: 'tools/call',
    params: { name: 'notes.save_draft', arguments: { title: 'x' } },
  }, { caller: 'model' }), { code: 'MCP_APP_APP_ONLY' });

  await assert.rejects(host.handleRpc('view-notes-1', {
    method: 'tools/call',
    params: { name: 'notes.model_only', arguments: {} },
  }, { caller: 'app' }), { code: 'MCP_APP_MODEL_ONLY' });

  const smallRes = await host.handleRpc('view-notes-1', {
    method: 'tools/call',
    params: { name: 'notes.save_draft', arguments: { ok: true } },
  }, { caller: 'app' });
  assert.equal(smallRes.called, 'notes.save_draft');
  assert.equal(smallRes.apiKey, '[REDACTED]');
  assert.doesNotMatch(smallRes.leakedKey, /sk-1234567890/);

  // Oversized result triggers 1 MiB stubbing + paginated openbot/read-detail scoped to { appId, botId, viewId }
  const bigRes = await host.handleRpc('view-notes-1', {
    method: 'tools/call',
    params: { name: 'notes.big_dump', arguments: {} },
  });
  assert.equal(bigRes.resultOmitted, true);
  assert.equal(bigRes.oversized, true);
  assert.ok(bigRes.detailHandle);

  let assembled = '';
  let offset = 0;
  for (;;) {
    const page = await host.handleRpc('view-notes-1', {
      method: 'openbot/read-detail',
      params: { detailHandle: bigRes.detailHandle, offset, limit: 1024 },
    });
    assembled += page.chunk;
    offset = page.nextOffset;
    if (!page.hasMore) break;
  }
  assert.equal(JSON.parse(assembled).rows.length, 30);

  // Cross-view / cross-bot read-detail is denied
  await assert.rejects(host.handleRpc('view-notes-2', {
    method: 'openbot/read-detail',
    params: { detailHandle: bigRes.detailHandle },
  }), { code: 'DETAIL_SCOPE_DENIED' });
  assert.equal(otherView.botId, 'bot_2');

  // ui/update-model-context writes scoped to (botId, viewId) and rejects spoofed fields
  await assert.rejects(host.handleRpc('view-notes-1', {
    method: 'ui/update-model-context',
    params: { botId: 'bot_2', content: 'hijack' },
  }), { code: 'MCP_APP_INVALID_PARAMS' });

  const ctxRes = await host.handleRpc('view-notes-1', {
    method: 'ui/update-model-context',
    params: {
      content: 'Editing notes.md with sk-abcdefgh1234567890',
      structuredContent: { file: 'notes.md', selected: 2 },
    },
  });
  assert.equal(ctxRes.cleared, false);
  const built = uiModelContext.buildContextMessage('bot_1');
  assert.match(built.text, /notes\.md/);
  assert.doesNotMatch(built.text, /sk-abcdefgh1234567890/);
  assert.equal(uiModelContext.buildContextMessage('bot_2'), null);
});

test('5-hidden-frame LRU eviction and closeView abort in-flight calls, revoke files, and clear model context synchronously', async t => {
  const { store, fileBroker, uiModelContext, viewLimiter, host } = setupHost(t, { maxHiddenFrames: 5 });
  store.writeFile('bot_1', 'shared.txt', 'hello');

  const aborts = [];
  const gates = [];
  host.registerApp({
    appId: 'worker-app',
    title: 'Worker App',
    tools: [{ name: 'slow', visibility: ['app'] }],
    handlers: {
      toolsCall: ({ viewId, signal }) => new Promise((_resolve, reject) => {
        gates.push(viewId);
        signal.addEventListener('abort', () => {
          aborts.push(viewId);
          reject(signal.reason);
        }, { once: true });
      }),
    },
  });

  // Open 7 views; keep v0 visible, hide v1..v5 (5 hidden frames)
  const v0 = host.openView({ appId: 'worker-app', botId: 'bot_1', viewId: 'v0', fileGrants: ['shared.txt'] });
  const views = [];
  for (let i = 1; i <= 6; i++) {
    const viewId = `v${i}`;
    views.push(host.openView({ appId: 'worker-app', botId: 'bot_1', viewId, fileGrants: ['shared.txt'] }));
    await host.handleRpc(viewId, {
      method: 'ui/update-model-context',
      params: { content: `context-${viewId}` },
    });
  }

  // Start an in-flight call on v1 (which will be evicted as oldest hidden) and test concurrency cap of 4 on v0
  const v1Call = host.handleRpc('v1', { method: 'tools/call', params: { name: 'slow', arguments: {} } }).catch(e => e);
  const v0Calls = Array.from({ length: 4 }, () =>
    host.handleRpc('v0', { method: 'tools/call', params: { name: 'slow', arguments: {} } }).catch(e => e)
  );
  await new Promise(r => setTimeout(r, 15));
  assert.equal(viewLimiter.activeCount('v0'), 4);
  await assert.rejects(
    host.handleRpc('v0', { method: 'tools/call', params: { name: 'slow', arguments: {} } }),
    { code: 'VIEW_CONCURRENCY_LIMIT' }
  );

  // Hide v1..v5 -> 5 hidden frames, none evicted yet
  for (let i = 1; i <= 5; i++) {
    const res = host.hideView(`v${i}`);
    assert.deepEqual(res.evicted, []);
  }
  assert.deepEqual(host.hiddenFrameIds(), ['v1', 'v2', 'v3', 'v4', 'v5']);
  assert.equal(fileBroker.read(views[0].hostContext.resources[0].uri, { viewId: 'v1' }).text, 'hello');

  // Promote v2 via showView, then hide v2 again so v1 remains oldest, and hide v6 -> evicts v1 synchronously!
  host.showView('v2');
  host.hideView('v2');
  const hide6 = host.hideView('v6');
  assert.deepEqual(hide6.evicted.map(e => e.viewId), ['v1']);

  // Synchronous teardown assertions for evicted v1:
  assert.equal(aborts.includes('v1'), true);
  assert.equal((await v1Call).code, 'VIEW_CLOSED_ABORTED');
  assert.throws(() => fileBroker.read(views[0].hostContext.resources[0].uri, { viewId: 'v1' }), { code: 'FILE_HANDLE_NOT_FOUND' });
  assert.equal(uiModelContext.list('bot_1').some(item => item.viewId === 'v1'), false);
  await assert.rejects(host.handleRpc('v1', { method: 'tools/list' }), { code: 'MCP_APP_VIEW_NOT_FOUND' });
  assert.equal(host.visibleFrameIds().includes('v0'), true);

  // Explicit closeView on v0 aborts all 4 in-flight calls and revokes its file grant
  const closedV0 = host.closeView('v0');
  assert.equal(closedV0.closed, true);
  const v0Settled = await Promise.all(v0Calls);
  assert.ok(v0Settled.every(err => err?.code === 'VIEW_CLOSED_ABORTED'));
  assert.throws(() => fileBroker.read(v0.hostContext.resources[0].uri, { viewId: 'v0' }), { code: 'FILE_HANDLE_NOT_FOUND' });
});

test('rejects invalid registrations, traversal entryUri, non-plain RPC params, and partial grant failures cleanly', t => {
  const { store, fileBroker, host } = setupHost(t);
  store.writeFile('bot_1', 'ok.txt', 'ok');

  assert.throws(() => host.registerApp({
    appId: 'bad-entry',
    entryUri: 'https://evil.example/index.html',
    handlers: {},
  }), { code: 'MCP_APP_INVALID_APP' });

  assert.throws(() => host.registerApp({
    appId: 'bad-proto',
    entryUri: '../secret.html',
    handlers: {},
  }), { code: 'MCP_APP_INVALID_APP' });

  host.registerApp({
    appId: 'good-app',
    tools: [{ name: 'ping', visibility: ['app'] }],
    handlers: { toolsCall: async () => ({ pong: true }) },
  });

  // Partial fileGrants failure must roll back earlier issued handles
  const beforeHandles = fileBroker.size();
  assert.throws(() => host.openView({
    appId: 'good-app',
    botId: 'bot_1',
    viewId: 'rollback-view',
    fileGrants: ['ok.txt', 'missing.txt'],
  }));
  assert.equal(fileBroker.size(), beforeHandles);

  host.openView({ appId: 'good-app', botId: 'bot_1', viewId: 'valid-view' });
  assert.throws(() => host.openView({
    appId: 'good-app',
    botId: 'bot_2',
    viewId: 'valid-view',
  }), { code: 'MCP_APP_VIEW_EXISTS' });
});

test('dsh-hub-protocol enforces per-view concurrency limit and exposes MCP App adapter', async t => {
  let active = 0;
  let releaseAll;
  const gate = new Promise(r => { releaseAll = r; });
  const service = {
    async request(botId, method, args, { signal }) {
      if (method === 'catalog') {
        active++;
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })), { once: true });
          gate.then(resolve);
        });
        return { botId, method, args };
      }
      return { botId, method, args };
    },
  };
  const protocol = createDshHubProtocol({ service, maxConcurrentPerView: 4 });
  t.after(() => protocol.dispose());
  const { url } = protocol.open({ botId: 'bot_1', ownerId: 1, isCurrent: () => true });

  const inFlight = Array.from({ length: 4 }, () =>
    protocol.handle(new Request(new URL('/api/dsh-fish/catalog', url)))
  );
  await new Promise(r => setTimeout(r, 15));
  assert.equal(active, 4);

  const limited = await protocol.handle(new Request(new URL('/api/dsh-fish/catalog', url)));
  assert.equal(limited.status, 409);
  assert.equal((await limited.json()).code, 'VIEW_CONCURRENCY_LIMIT');

  releaseAll();
  const okResponses = await Promise.all(inFlight);
  assert.ok(okResponses.every(res => res.status === 200));

  // Adapter registers cleanly into createMcpAppHost and hides install/remove from model
  const { host } = setupHost(t);
  host.registerApp(dshHubAsMcpAppHandlers({ service, approve: () => true }));
  assert.deepEqual(
    host.listTools({ caller: 'model', appId: 'dsh-hub' }).map(tool => tool.name),
    ['dsh_hub_state', 'dsh_hub_catalog', 'dsh_hub_detail']
  );
  const view = host.openView({ appId: 'dsh-hub', botId: 'bot_1', viewId: 'hub-view' });
  const stateRes = await host.handleRpc(view.viewId, {
    method: 'tools/call',
    params: { name: 'dsh_hub_state', arguments: {} },
  }, { caller: 'model' });
  assert.equal(stateRes.botId, 'bot_1');
  assert.equal(stateRes.method, 'state');
  await assert.rejects(host.handleRpc(view.viewId, {
    method: 'tools/call',
    params: { name: 'dsh_hub_install', arguments: { artifactId: 'x' } },
  }, { caller: 'model' }), { code: 'MCP_APP_APP_ONLY' });
});
