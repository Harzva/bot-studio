'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventType } = require('@ag-ui/core');
const { Config } = require('../src/config');
const { CliBridge } = require('../src/cli-bridge');

const {
  AntigravityMcpClient,
  validateLoopbackEndpoint,
  discoverAntigravityBotdRuntime,
  probeOfflineInstallAndConfig,
  directLoopbackHttpRequest,
} = require('../src/antigravity-mcp-client');
const {
  DESKTOP_BRIDGE_STATUS_SCHEMA,
  normalizeDesktopBridgeStatus,
  probeCodexDesktopBridgeStatus,
  buildCombinedDesktopBridgesStatus,
} = require('../src/desktop-bridge-status');
const {
  ANTIGRAVITY_BOT_ID,
  ANTIGRAVITY_MCP_HARNESS,
  isAntigravityMcpBot,
  createDefaultAntigravityBot,
  formatAntigravityProgressLine,
  formatAntigravityFinalReply,
} = require('../src/antigravity-desktop-bot');
const {
  createAntigravityMcpHost,
  mapBotdEventToAguiEvents,
  projectApprovalCard,
} = require('../src/antigravity-mcp-host');

function makeTempDir(prefix = 'agy-mcp-bridge-test-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writePrivateJson(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), { mode });
  fs.chmodSync(filePath, mode);
}

function startMockBotdServer({
  token = 'botd_secret_token_0123456789abcdef',
  projects = [{ id: 'proj-alpha', name: 'Alpha' }],
  handlers = {},
} = {}) {
  const requests = [];
  const eventsQueue = [];
  let seqCounter = 0;

  const pushEvent = ev => {
    seqCounter += 1;
    const item = { seq: seqCounter, ts: Date.now(), ...ev };
    eventsQueue.push(item);
    return item;
  };

  const server = http.createServer(async (req, res) => {
    const reqHeaders = { ...req.headers };
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body = null;
    if (rawBody) {
      try { body = JSON.parse(rawBody); } catch { body = rawBody; }
    }
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    requests.push({
      method: req.method,
      pathname: parsedUrl.pathname,
      search: parsedUrl.search,
      headers: reqHeaders,
      body,
    });

    if (reqHeaders.origin || Object.keys(reqHeaders).some(k => k.toLowerCase().startsWith('sec-fetch-'))) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'ORIGIN_FORBIDDEN' }));
      return;
    }

    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (req.method === 'GET' && parsedUrl.pathname === '/v1/health') {
      if (handlers.health) return send(200, await handlers.health(reqHeaders));
      return send(200, { ok: true, status: 'healthy', version: '1.2.0' });
    }

    if (reqHeaders.authorization !== `Bearer ${token}`) {
      return send(401, { ok: false, error: 'UNAUTHORIZED', message: `Invalid auth ${reqHeaders.authorization || ''}` });
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/v1/status') {
      if (handlers.status) return send(200, await handlers.status());
      return send(200, {
        ok: true,
        installed: { ok: true },
        configured: { ok: true, configSnippet: { sidecars: { 'antigravity-supervisor/botd': { enabled: true } } } },
        connected: { ok: true, pid: process.pid, endpoint: `http://127.0.0.1:${server.address().port}`, lsReachable: true },
        lsReachable: true,
        projects,
        capabilities: {
          steerExistingSession: true,
          crossProjectCreate: true,
          smartRename: true,
          deleteSession: false,
        },
      });
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/v1/tool') {
      if (handlers.tool) return send(200, await handlers.tool(body));
      if (body?.action === 'get') {
        return send(200, {
          ok: true,
          conversation: {
            conversationId: body.conversationId,
            metadata: { title: 'Existing Title', tags: ['existing-tag'] },
          },
        });
      }
      if (body?.action === 'create') {
        const cid = body.conversationId || '11111111-2222-4333-8444-555555555555';
        return send(200, { ok: true, conversationId: cid, projectId: body.projectId || 'proj-alpha' });
      }
      if (body?.action === 'list') {
        return send(200, { ok: true, conversations: [{ conversationId: 'conv-1', title: 'Session 1' }] });
      }
      return send(200, { ok: true, action: body?.action, params: body });
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/v1/steer') {
      if (handlers.steer) {
        const out = await handlers.steer(body, { pushEvent });
        if (out && out.__status) return send(out.__status, out.body);
        return send(200, out);
      }
      return send(200, { ok: true, conversationId: body.conversationId, transcriptCursor: 10 });
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/v1/events') {
      if (handlers.events) return send(200, await handlers.events(parsedUrl));
      const since = Number.parseInt(parsedUrl.searchParams.get('since') || '0', 10) || 0;
      const limit = Number.parseInt(parsedUrl.searchParams.get('limit') || '50', 10) || 50;
      const sliced = eventsQueue.filter(e => e.seq > since).slice(0, limit);
      const nextSince = sliced.length ? sliced.at(-1).seq : since;
      return send(200, { ok: true, events: sliced, nextSince });
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/v1/batch') {
      if (handlers.batch) return send(200, await handlers.batch(body));
      return send(200, {
        ok: true,
        planHash: body.planHash || 'plan_hash_abc123',
        dryRun: Boolean(body.dryRun),
        action: body.action || 'apply',
      });
    }

    return send(404, { ok: false, error: 'NOT_FOUND' });
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        endpoint: `http://127.0.0.1:${port}`,
        token,
        requests,
        pushEvent,
        close: () => new Promise(done => server.close(done)),
      });
    });
  });
}

test('antigravity-mcp-client validates 0600 runtime files, rejects 0644/symlinks/non-loopback, strips Origin/Sec-Fetch-*, and executes all 6 HTTP verbs', async t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Non-loopback endpoint rejected
  assert.throws(() => validateLoopbackEndpoint('http://192.168.1.25:19487'), { code: 'BOTD_NON_LOOPBACK_ENDPOINT' });
  assert.throws(() => validateLoopbackEndpoint('https://127.0.0.1:19487'), { code: 'BOTD_INVALID_ENDPOINT' });
  await assert.rejects(
    () => directLoopbackHttpRequest('http://example.com:19487/v1/health'),
    { code: 'BOTD_NON_LOOPBACK_ENDPOINT' }
  );

  const mock = await startMockBotdServer();
  t.after(() => mock.close());

  // 0644 permission rejected
  const badPermPath = path.join(root, 'bad-perm', 'botd-runtime.json');
  writePrivateJson(badPermPath, { endpoint: mock.endpoint, token: mock.token, pid: 123 }, 0o644);
  const badPermDiscovery = discoverAntigravityBotdRuntime({
    runtimePathOverride: badPermPath,
    userHome: root,
    antigravityAppHome: root,
  });
  assert.equal(badPermDiscovery.found, false);
  assert.equal(badPermDiscovery.rejected[0].code, 'BOTD_RUNTIME_INSECURE_PERMS');
  assert.throws(
    () => AntigravityMcpClient.fromRuntime({ runtimePathOverride: badPermPath, userHome: root, antigravityAppHome: root }),
    { code: 'BOTD_RUNTIME_NOT_FOUND' }
  );

  // Symlink rejected
  const realRuntimePath = path.join(root, 'real', 'botd-runtime.json');
  writePrivateJson(realRuntimePath, { endpoint: mock.endpoint, token: mock.token, pid: 456 }, 0o600);
  const symlinkPath = path.join(root, 'link-runtime.json');
  fs.symlinkSync(realRuntimePath, symlinkPath);
  const symDiscovery = discoverAntigravityBotdRuntime({
    runtimePathOverride: symlinkPath,
    userHome: root,
    antigravityAppHome: root,
  });
  assert.equal(symDiscovery.found, false);
  assert.equal(symDiscovery.rejected[0].code, 'BOTD_RUNTIME_UNSAFE_FILE');

  // Non-loopback endpoint inside 0600 runtime rejected
  const remoteRuntimePath = path.join(root, 'remote', 'botd-runtime.json');
  writePrivateJson(remoteRuntimePath, { endpoint: 'http://10.0.0.5:19487', token: mock.token }, 0o600);
  const remoteDiscovery = discoverAntigravityBotdRuntime({
    runtimePathOverride: remoteRuntimePath,
    userHome: root,
    antigravityAppHome: root,
  });
  assert.equal(remoteDiscovery.found, false);
  assert.equal(remoteDiscovery.rejected[0].code, 'BOTD_NON_LOOPBACK_ENDPOINT');

  // Valid 0600 runtime discovery does NOT leak token
  const pubDiscovery = discoverAntigravityBotdRuntime({
    runtimePathOverride: realRuntimePath,
    userHome: root,
    antigravityAppHome: root,
  });
  assert.equal(pubDiscovery.found, true);
  assert.equal(pubDiscovery.hasToken, true);
  assert.equal('token' in pubDiscovery, false);
  assert.equal(JSON.stringify(pubDiscovery).includes(mock.token), false);

  const client = AntigravityMcpClient.fromRuntime({
    runtimePathOverride: realRuntimePath,
    userHome: root,
    antigravityAppHome: root,
  });

  // Zero Origin / Sec-Fetch-* headers even when caller tries to inject them
  const rawHealth = await client._request('GET', '/v1/health', {
    requireAuth: false,
    headers: {
      Origin: 'https://evil.example',
      'Sec-Fetch-Site': 'cross-site',
      'Sec-Fetch-Mode': 'cors',
      'X-Custom-Header': 'ok',
    },
  });
  assert.equal(rawHealth.ok, true);
  const lastHdrs = mock.requests.at(-1).headers;
  assert.equal(lastHdrs.origin, undefined);
  assert.equal(Object.keys(lastHdrs).some(k => k.toLowerCase().startsWith('sec-fetch-')), false);
  assert.equal(lastHdrs['x-custom-header'], 'ok');

  // All 6 HTTP verbs
  const h = await client.health();
  assert.equal(h.status, 'healthy');

  const s = await client.status();
  assert.equal(s.lsReachable, true);
  assert.equal(s.projects.length, 1);

  const tRes = await client.tool('list', { pageSize: 10 });
  assert.equal(tRes.ok, true);
  assert.equal(tRes.conversations[0].conversationId, 'conv-1');

  const stRes = await client.steer({ conversationId: 'conv-1', prompt: 'hello world' });
  assert.equal(stRes.ok, true);

  mock.pushEvent({ eventType: 'SESSION_IDLE', conversationId: 'conv-1', payload: {} });
  const evRes = await client.events({ since: 0, limit: 10 });
  assert.equal(evRes.events.length, 1);

  const bRes = await client.batch({ dryRun: true, command: 'archive old' });
  assert.equal(bRes.dryRun, true);
  assert.equal(bRes.planHash, 'plan_hash_abc123');

  // DELETE_CONVERSATION_DISABLED enforcement
  await assert.rejects(() => client.tool('delete', { conversationId: 'conv-1' }), { code: 'DELETE_CONVERSATION_DISABLED' });
  await assert.rejects(() => client.tool('DeleteConversation', { conversationId: 'conv-1' }), { code: 'DELETE_CONVERSATION_DISABLED' });
  await assert.rejects(
    () => client.tool('updateAnnotations', { conversationId: 'conv-1', patch: { delete: true } }),
    { code: 'DELETE_CONVERSATION_DISABLED' }
  );
  await assert.rejects(
    () => client.batch({ actions: [{ action: 'delete', conversationId: 'conv-1' }] }),
    { code: 'DELETE_CONVERSATION_DISABLED' }
  );

  // Error redaction never leaks bearer token
  const badClient = new AntigravityMcpClient({ endpoint: mock.endpoint, token: 'wrong_secret_token_99999999' });
  await assert.rejects(
    () => badClient.status(),
    err => err.code === 'UNAUTHORIZED' && !err.message.includes(mock.token) && !err.message.includes('wrong_secret')
  );
});

test('antigravity-mcp-client offline 3-state probe handles not_installed, needs_config, and installed/degraded', t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const emptyHome = path.join(root, 'empty-home');
  const emptyApp = path.join(root, 'empty-app');
  fs.mkdirSync(emptyHome, { recursive: true });
  fs.mkdirSync(emptyApp, { recursive: true });

  // 1. not_installed
  const notInstalled = probeOfflineInstallAndConfig({
    userHome: emptyHome,
    antigravityAppHome: emptyApp,
    env: { PATH: '' },
  });
  assert.equal(notInstalled.schemaVersion, DESKTOP_BRIDGE_STATUS_SCHEMA);
  assert.equal(notInstalled.installed, false);
  assert.equal(notInstalled.configured, false);
  assert.equal(notInstalled.connected, false);
  assert.equal(notInstalled.overallState, 'not_installed');
  assert.ok(notInstalled.sidecarSnippet?.sidecars?.['antigravity-supervisor/botd']);

  // 2. needs_config (plugin installed, config.json missing sidecar / no agentapi)
  const pluginDir = path.join(emptyApp, '.gemini', 'config', 'plugins', 'antigravity-supervisor');
  fs.mkdirSync(path.join(pluginDir, 'sidecars', 'botd'), { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'sidecars', 'botd', 'botd.py'), '#!/usr/bin/env python3\n', { mode: 0o755 });
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify({ name: 'antigravity-supervisor', version: '1.2.0' }));

  const needsConfig = probeOfflineInstallAndConfig({
    userHome: emptyHome,
    antigravityAppHome: emptyApp,
    env: { PATH: '' },
  });
  assert.equal(needsConfig.installed, true);
  assert.equal(needsConfig.configured, false);
  assert.equal(needsConfig.connected, false);
  assert.equal(needsConfig.overallState, 'needs_config');

  // 3. installed + configured (with Antigravity 2.0 auto-registered entry without explicit enabled:true) -> offline degraded
  const configPath = path.join(emptyApp, '.gemini', 'config', 'config.json');
  writePrivateJson(configPath, {
    sidecars: {
      'antigravity-supervisor/botd': {
        projectId: 'proj-uuid-1234',
        schemaVersion: 1,
      },
    },
  }, 0o600);
  const agentapiPath = path.join(emptyApp, '.gemini', 'antigravity', 'bin', 'agentapi');
  fs.mkdirSync(path.dirname(agentapiPath), { recursive: true });
  fs.writeFileSync(agentapiPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(agentapiPath, 0o755);

  const configuredOffline = probeOfflineInstallAndConfig({
    userHome: emptyHome,
    antigravityAppHome: emptyApp,
    env: { PATH: '' },
  });
  assert.equal(configuredOffline.installed, true);
  assert.equal(configuredOffline.configured, true);
  assert.equal(configuredOffline.connected, false);
  assert.equal(configuredOffline.overallState, 'degraded');
  assert.equal(configuredOffline.sidecarSnippet.sidecars['antigravity-supervisor/botd'].projectId, 'proj-uuid-1234');

  // Explicitly disabled (enabled: false) -> needs_config
  writePrivateJson(configPath, {
    sidecars: {
      'antigravity-supervisor/botd': {
        enabled: false,
        projectId: 'proj-uuid-1234',
      },
    },
  }, 0o600);
  const disabledCfg = probeOfflineInstallAndConfig({
    userHome: emptyHome,
    antigravityAppHome: emptyApp,
    env: { PATH: '' },
  });
  assert.equal(disabledCfg.installed, true);
  assert.equal(disabledCfg.configured, false);
  assert.equal(disabledCfg.overallState, 'needs_config');
});

test('a saved or stale ready flag cannot promote an offline desktop client', () => {
  for (const provider of ['antigravity', 'codexhost']) {
    for (const overallState of ['ready', 'connected']) {
      for (const connected of [false, { ok: false }, undefined]) {
        const raw = { provider, installed: true, configured: true, connected, overallState,
          summary: 'Old connected message' };
        const view = normalizeDesktopBridgeStatus(raw);
        assert.equal(view.connected, false);
        assert.equal(view.overallState, 'degraded');
        assert.notEqual(view.summary, raw.summary);
        const combined = buildCombinedDesktopBridgesStatus({
          [provider === 'antigravity' ? 'antigravityStatus' : 'codexStatus']: raw,
        });
        assert.equal(combined.providers[provider].overallState, 'degraded');
      }
      const fresh = { provider, installed: true, configured: true, connected: true, overallState };
      assert.equal(normalizeDesktopBridgeStatus(fresh).overallState, 'ready');
      assert.equal(normalizeDesktopBridgeStatus({ ...fresh, configured: false }).overallState, 'needs_config');
      assert.equal(normalizeDesktopBridgeStatus({ ...fresh, installed: false }).overallState, 'not_installed');
    }
  }
});

test('desktop-bridge-status normalizes desktop-bridge-status/1 and probes codexhost 3 states without leaking secrets', async t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const normAgy = normalizeDesktopBridgeStatus({
    provider: 'antigravity',
    installed: { ok: true },
    configured: { ok: true, configSnippet: { sidecars: { 'antigravity-supervisor/botd': { enabled: true } }, secretToken: 'SHOULD_STRIP' } },
    connected: { ok: true, endpoint: 'http://127.0.0.1:19487?token=abc', latencyMs: 4, lsReachable: true },
    capabilities: { steerExistingSession: true, deleteSession: false },
  });
  assert.equal(normAgy.schemaVersion, DESKTOP_BRIDGE_STATUS_SCHEMA);
  assert.equal(normAgy.provider, 'antigravity');
  assert.equal(normAgy.installed, true);
  assert.equal(normAgy.configured, true);
  assert.equal(normAgy.connected, true);
  assert.equal(normAgy.overallState, 'ready');
  assert.equal(normAgy.endpoint.url, 'http://127.0.0.1:19487');
  assert.equal(JSON.stringify(normAgy).includes('SHOULD_STRIP'), false);
  assert.ok(normAgy.honestCapabilities.supported.length >= 1);
  assert.ok(normAgy.honestCapabilities.unsupported.length >= 1);

  // CodexHost 3-state probe
  const fakeBinDir = path.join(root, 'bin');
  fs.mkdirSync(fakeBinDir, { recursive: true });
  const fakeCodex = path.join(fakeBinDir, 'codex');
  fs.writeFileSync(fakeCodex, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(fakeCodex, 0o755);

  const codexHome = path.join(root, 'codex-home');
  fs.mkdirSync(codexHome, { mode: 0o700 });
  fs.chmodSync(codexHome, 0o700);
  writePrivateJson(path.join(codexHome, 'auth.json'), { access_token: 'CODEX_CANARY_SECRET_XYZ' }, 0o600);

  const codexReady = await probeCodexDesktopBridgeStatus({
    userHome: root,
    codexHome,
    codexBin: 'codex',
    pathEnv: fakeBinDir,
    probeConsoleImpl: async () => ({ ok: true, statusCode: 200, latencyMs: 3 }),
    probeAppServerImpl: async () => ({ ok: true, version: '0.45.0', latencyMs: 12 }),
  });
  assert.equal(codexReady.schemaVersion, DESKTOP_BRIDGE_STATUS_SCHEMA);
  assert.equal(codexReady.provider, 'codexhost');
  assert.equal(codexReady.installed, true);
  assert.equal(codexReady.configured, true);
  assert.equal(codexReady.connected, true);
  assert.equal(codexReady.overallState, 'ready');
  assert.equal(JSON.stringify(codexReady).includes('CODEX_CANARY_SECRET_XYZ'), false);

  const combined = buildCombinedDesktopBridgesStatus({
    antigravityStatus: normAgy,
    codexStatus: codexReady,
  });
  assert.equal(combined.schemaVersion, DESKTOP_BRIDGE_STATUS_SCHEMA);
  assert.equal(combined.items.length, 2);
  assert.equal(combined.providers.antigravity.overallState, 'ready');
  assert.equal(combined.providers.codexhost.overallState, 'ready');
});

test('antigravity-mcp-host persists 0600 config, redacts tokens, maps AG-UI & A2UI approval cards, and drives connect() + runBotTurn()', async t => {
  const root = makeTempDir();
  const botStudioHome = path.join(root, 'botstudio-home');
  const runtimePath = path.join(root, 'botd-runtime.json');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let steerCalls = 0;
  const mock = await startMockBotdServer({
    handlers: {
      steer: async (body, { pushEvent }) => {
        steerCalls += 1;
        pushEvent({
          eventType: 'TOOL_ACTIVITY',
          conversationId: body.conversationId,
          payload: { toolName: 'run_command', phase: 'start', args: { cmd: 'ls -la', token: 'secret_inline_token_1234' } },
        });
        pushEvent({
          eventType: 'WAITING_HUMAN_APPROVAL',
          conversationId: body.conversationId,
          payload: { toolName: 'run_command', stepIndex: 3, summary: '需要批准执行命令' },
        });
        pushEvent({
          eventType: 'ASSISTANT_DELTA',
          conversationId: body.conversationId,
          payload: { delta: '已完成操作', messageStart: true, messageEnd: true },
        });
        pushEvent({
          eventType: 'SESSION_IDLE',
          conversationId: body.conversationId,
          payload: {},
        });
        return { ok: true, conversationId: body.conversationId, transcriptCursor: 1 };
      },
    },
  });
  t.after(() => mock.close());

  writePrivateJson(runtimePath, { endpoint: mock.endpoint, token: mock.token, pid: process.pid }, 0o600);

  // Unit check for projectApprovalCard & mapBotdEventToAguiEvents
  const approvalCard = projectApprovalCard({
    seq: 42,
    conversationId: 'conv-approval-1',
    payload: { toolName: 'run_command', summary: 'Approve shell run with Bearer secret_abc_123456' },
  });
  assert.equal(approvalCard.schema, 'openbot.a2ui-card/1');
  assert.equal(approvalCard.archetype, 'approval');
  assert.equal(approvalCard.risk, 'high');
  assert.equal(JSON.stringify(approvalCard).includes('secret_abc_123456'), false);

  const aguiApproval = mapBotdEventToAguiEvents({
    seq: 42,
    eventType: 'WAITING_HUMAN_APPROVAL',
    conversationId: 'conv-approval-1',
    payload: { toolName: 'run_command', summary: 'Confirm command' },
  });
  assert.equal(aguiApproval.length, 1);
  assert.equal(aguiApproval[0].type, EventType.ACTIVITY_SNAPSHOT);
  assert.equal(aguiApproval[0].activityType, 'a2ui-approval');
  assert.equal(aguiApproval[0].content.schema, 'openbot.a2ui-card/1');

  const aguiIdle = mapBotdEventToAguiEvents({ seq: 43, eventType: 'SESSION_IDLE', conversationId: 'conv-approval-1' });
  assert.deepEqual(aguiIdle.map(e => e.type), [EventType.STEP_FINISHED, EventType.RUN_FINISHED]);

  const aguiCancelled = mapBotdEventToAguiEvents({ seq: 44, eventType: 'SOFT_CANCEL_APPLIED', conversationId: 'conv-approval-1' });
  assert.equal(aguiCancelled[0].type, EventType.RUN_FINISHED);
  assert.equal(aguiCancelled[0].outcome, 'cancelled');

  const feedbacks = [];
  const eventsSeen = [];
  const host = createAntigravityMcpHost({
    home: botStudioHome,
    onFeedback: fb => feedbacks.push(fb),
    onEvent: ev => eventsSeen.push(ev),
    probeOfflineImpl: () => normalizeDesktopBridgeStatus({
      provider: 'antigravity',
      installed: true,
      configured: true,
      connected: false,
      overallState: 'degraded',
    }),
    probeCodexImpl: async () => normalizeDesktopBridgeStatus({
      provider: 'codexhost',
      installed: true,
      configured: true,
      connected: true,
      overallState: 'ready',
    }),
  });
  t.after(() => host.close());

  const connected = await host.connect({
    botId: ANTIGRAVITY_BOT_ID,
    runtimePathOverride: runtimePath,
    defaultProjectId: 'proj-alpha',
    allowedProjectIds: ['proj-alpha'],
    includeCodex: true,
  });
  assert.equal(connected.ok, true);
  assert.equal(connected.connected, true);
  assert.equal(connected.overallState, 'ready');
  assert.equal(connected.projects.length, 1);
  assert.equal(connected.codexhost.overallState, 'ready');

  // Verify 0600 config persistence & redacted view
  const cfgStat = fs.lstatSync(host.configFile);
  assert.equal(cfgStat.mode & 0o777, 0o600);
  const dirStat = fs.lstatSync(path.dirname(host.configFile));
  assert.equal(dirStat.mode & 0o777, 0o700);
  assert.equal(JSON.stringify(host.getConfig()).includes(mock.token), false);

  // runBotTurn with existing conversationId + AG-UI + approval card callback
  const aguiEvents = [];
  const approvals = [];
  const turn = await host.runBotTurn({
    botId: ANTIGRAVITY_BOT_ID,
    threadId: 'thread-openbot-1',
    conversationId: 'conv-live-1',
    text: '请检查项目状态',
    pollIntervalMs: 10,
    onAguiEvent: ev => aguiEvents.push(ev),
    onApproval: card => approvals.push(card),
  });
  assert.equal(steerCalls, 1);
  assert.equal(turn.ok, true);
  assert.equal(turn.conversationId, 'conv-live-1');
  assert.equal(turn.text, '已完成操作');
  assert.equal(turn.completion.status, 'confirmed');
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].schema, 'openbot.a2ui-card/1');
  assert.equal(feedbacks.length, 1);
  assert.ok(aguiEvents.some(e => e.type === EventType.RUN_STARTED));
  assert.ok(aguiEvents.some(e => e.type === EventType.TOOL_CALL_START));
  assert.ok(aguiEvents.some(e => e.type === EventType.ACTIVITY_SNAPSHOT && e.activityType === 'a2ui-approval'));
  assert.ok(aguiEvents.some(e => e.type === EventType.TEXT_MESSAGE_CONTENT));
  assert.ok(aguiEvents.some(e => e.type === EventType.RUN_FINISHED));
  assert.equal(JSON.stringify(aguiEvents).includes('secret_inline_token_1234'), false);

  // updateAnnotations RMW mergeWithCurrent + refuse delete
  const merged = await host.updateAnnotations({
    conversationId: 'conv-live-1',
    tags: ['new-tag'],
    mergeWithCurrent: true,
  });
  assert.deepEqual(merged.params.patch.tags, ['existing-tag', 'new-tag']);
  await assert.rejects(
    () => host.updateAnnotations({ conversationId: 'conv-live-1', patch: { delete: true } }),
    { code: 'DELETE_CONVERSATION_DISABLED' }
  );

  // Bot identity helpers
  const bot = createDefaultAntigravityBot({ endpoint: mock.endpoint, projectId: 'proj-alpha' });
  assert.equal(bot.harness, ANTIGRAVITY_MCP_HARNESS);
  assert.equal(isAntigravityMcpBot(bot), true);
  assert.equal(isAntigravityMcpBot({ ...bot, executionLocation: 'remote' }), false);
  assert.match(formatAntigravityProgressLine({ eventType: 'WAITING_HUMAN_APPROVAL', payload: { toolName: 'bash' } }), /bash/);
  assert.equal(formatAntigravityFinalReply({ softCancelled: true }), '已在工具边界对 Antigravity 会话执行软取消。');
});

test('cli-bridge exposes /v1/desktop-bridges/status and /v1/antigravity/* owner-only routes with antigravity-mcp harness', async t => {
  const root = makeTempDir();
  const bridgeHome = path.join(root, 'cli-home');
  const hostHome = path.join(root, 'host-home');
  const runtimePath = path.join(root, 'botd-runtime.json');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const mock = await startMockBotdServer({
    handlers: {
      steer: async (body, { pushEvent }) => {
        pushEvent({
          eventType: 'ASSISTANT_DELTA',
          conversationId: body.conversationId,
          payload: { delta: 'CLI_BRIDGE_OK', messageStart: true, messageEnd: true },
        });
        pushEvent({ eventType: 'SESSION_IDLE', conversationId: body.conversationId, payload: {} });
        return { ok: true, conversationId: body.conversationId, transcriptCursor: 1 };
      },
    },
  });
  t.after(() => mock.close());
  writePrivateJson(runtimePath, { endpoint: mock.endpoint, token: mock.token, pid: process.pid }, 0o600);

  const host = createAntigravityMcpHost({
    home: hostHome,
    probeOfflineImpl: () => normalizeDesktopBridgeStatus({
      provider: 'antigravity',
      installed: true,
      configured: true,
      connected: false,
      overallState: 'degraded',
    }),
    probeCodexImpl: async () => normalizeDesktopBridgeStatus({
      provider: 'codexhost',
      installed: true,
      configured: true,
      connected: true,
      overallState: 'ready',
      endpoint: { transport: 'stdio-appserver', latencyMs: 9 },
    }),
  });
  t.after(() => host.close());
  host.configure({ botId: ANTIGRAVITY_BOT_ID, runtimePathOverride: runtimePath, defaultProjectId: 'proj-alpha' });

  const agyBot = createDefaultAntigravityBot({ endpoint: mock.endpoint, projectId: 'proj-alpha' });
  const supportBot = {
    id: 'support',
    name: 'Lily',
    providerId: 'fixture',
    model: 'fixture-model',
    harness: 'dsh',
    executionLocation: 'local',
    messages: [],
    files: [],
    skills: [],
  };
  const grantToken = 'obsvc_' + 'g'.repeat(40);
  const bridge = new CliBridge({
    home: bridgeHome,
    getState: () => ({ version: 6, primaryBotId: 'support', bots: [supportBot, agyBot] }),
    config: new Config(bridgeHome),
    availabilityForBot: () => '',
    grantAuthorizations: () => [{
      grantId: 'grant-1',
      botId: 'support',
      scopes: ['bot:read', 'bot:invoke'],
      tokenHash: crypto.createHash('sha256').update(grantToken).digest('hex'),
    }],
    antigravityMcp: {
      isBot: isAntigravityMcpBot,
      combinedStatus: opts => host.probe({ botId: opts?.botId || ANTIGRAVITY_BOT_ID, includeCodex: true }),
      status: opts => host.probe({ botId: opts?.botId || ANTIGRAVITY_BOT_ID, ...opts }),
      connect: opts => host.connect(opts),
      run: opts => host.runBotTurn({ ...opts, conversationId: opts.conversationId || 'conv-cli-1', pollIntervalMs: 10 }),
      listSessions: opts => host.listSessions(opts),
      listProjects: opts => host.listProjects(opts),
      createSession: opts => host.createSession(opts),
      smartRename: opts => host.smartRename(opts),
      updateAnnotations: opts => host.updateAnnotations(opts),
      proposeBatch: opts => host.proposeBatch(opts),
      applyBatch: opts => host.applyBatch(opts),
      undoBatch: opts => host.undoBatch(opts),
      steer: opts => host.steerSession(opts),
      releaseLease: opts => host.releaseLease(opts),
      requestSoftCancel: opts => host.requestSoftCancel(opts),
      pollEvents: opts => host.pollEvents(opts),
    },
    appVersion: () => 'test-1.0',
  });
  const started = await bridge.start();
  t.after(() => bridge.close());

  const ownerToken = fs.readFileSync(path.join(bridgeHome, 'cli-bridge', 'token'), 'utf8').trim();
  const call = async (method, route, body, token = ownerToken) => {
    const res = await fetch(`http://127.0.0.1:${started.port}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json };
  };

  // Owner sees antigravity-mcp harness formatting; non-owner grant does not
  const ownerBots = await call('GET', '/v1/bots');
  assert.equal(ownerBots.status, 200);
  const listedAgy = ownerBots.body.bots.find(b => b.id === ANTIGRAVITY_BOT_ID);
  assert.equal(listedAgy.harness, 'antigravity-mcp');
  assert.equal(listedAgy.antigravityMode, 'antigravity-mcp');
  assert.equal(listedAgy.available, true);

  const grantBots = await call('GET', '/v1/bots', undefined, grantToken);
  assert.equal(grantBots.status, 200);
  assert.equal(grantBots.body.bots.some(b => b.id === ANTIGRAVITY_BOT_ID), false);

  // Owner-only enforcement on /v1/desktop-bridges/status and /v1/antigravity/*
  for (const [method, route, body] of [
    ['GET', '/v1/desktop-bridges/status'],
    ['GET', '/v1/antigravity/status'],
    ['POST', '/v1/antigravity/connect', { defaultProjectId: 'proj-alpha' }],
    ['POST', '/v1/antigravity/tool', { action: 'list' }],
    ['POST', '/v1/antigravity/steer', { conversationId: 'conv-cli-1', prompt: 'hi' }],
    ['POST', '/v1/antigravity/batch', { dryRun: true, command: 'archive' }],
    ['GET', '/v1/antigravity/events?since=0&limit=5'],
  ]) {
    const denied = await call(method, route, body, grantToken);
    assert.equal(denied.status, 403, `${method} ${route} should reject non-owner`);
    assert.equal(denied.body.code, 'CLI_SCOPE_DENIED');
  }

  // Owner routes succeed
  const combined = await call('GET', '/v1/desktop-bridges/status');
  assert.equal(combined.status, 200);
  assert.equal(combined.body.schemaVersion, DESKTOP_BRIDGE_STATUS_SCHEMA);
  assert.equal(combined.body.providers.antigravity.overallState, 'ready');
  assert.equal(combined.body.providers.codexhost.overallState, 'ready');

  const agyStatus = await call('GET', '/v1/antigravity/status?includeCodex=true');
  assert.equal(agyStatus.status, 200);
  assert.equal(agyStatus.body.antigravity.connected, true);
  assert.equal(agyStatus.body.codexhost.connected, true);

  const connRes = await call('POST', '/v1/antigravity/connect', { defaultProjectId: 'proj-alpha' });
  assert.equal(connRes.status, 200);
  assert.equal(connRes.body.ok, true);

  const listRes = await call('POST', '/v1/antigravity/tool', { action: 'list' });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.conversations[0].conversationId, 'conv-1');

  // DELETE_CONVERSATION_DISABLED 403 guard
  const delRes = await call('POST', '/v1/antigravity/tool', { action: 'delete', conversationId: 'conv-1' });
  assert.equal(delRes.status, 403);
  assert.equal(delRes.body.code, 'DELETE_CONVERSATION_DISABLED');

  const steerRes = await call('POST', '/v1/antigravity/steer', { conversationId: 'conv-cli-1', prompt: 'ping' });
  assert.equal(steerRes.status, 200);
  assert.equal(steerRes.body.ok, true);

  const batchRes = await call('POST', '/v1/antigravity/batch', { dryRun: true, command: 'tidy' });
  assert.equal(batchRes.status, 200);
  assert.equal(batchRes.body.planHash, 'plan_hash_abc123');

  const evRes = await call('GET', '/v1/antigravity/events?since=0&limit=10');
  assert.equal(evRes.status, 200);
  assert.equal(evRes.body.ok, true);

  // Dispatch turn via POST /v1/tasks
  const dispatch = await call('POST', '/v1/tasks', { bot: ANTIGRAVITY_BOT_ID, text: '执行桌面任务' });
  assert.equal(dispatch.status, 200);
  assert.equal(dispatch.body.task.antigravityMode, 'antigravity-mcp');
  let task = null;
  for (let i = 0; i < 60; i += 1) {
    const r = await call('GET', `/v1/tasks/${dispatch.body.task.id}`);
    task = r.body.task;
    if (task && !['queued', 'running'].includes(task.status)) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(task.status, 'completed');
  assert.equal(task.result.text, 'CLI_BRIDGE_OK');
});

function createDomStub() {
  class StubElement {
    constructor(tag, doc) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.ownerDocument = doc;
      this.className = '';
      this.id = '';
      this.textContent = '';
      this.value = '';
      this.disabled = false;
      this.dataset = {};
      this.attributes = {};
      this.style = {};
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.listeners = {};
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k] ?? null; }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      this.children.push(child);
      child.parentNode = this;
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    replaceChildren(...items) {
      this.children.forEach(c => { c.parentNode = null; });
      this.children.length = 0;
      items.forEach(item => this.appendChild(item));
    }
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    }
    async click() {
      for (const fn of this.listeners.click || []) await fn({ target: this });
    }
    select() {}
    matches(selector) {
      if (selector.startsWith('#')) return this.id === selector.slice(1);
      if (selector.startsWith('.')) return this.className.split(/\s+/).includes(selector.slice(1));
      const dataMatch = /^\[data-([a-z-]+)(?:="([^"]*)")?\]$/.exec(selector);
      if (dataMatch) {
        const key = dataMatch[1].replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        return Object.hasOwn(this.dataset, key) && (dataMatch[2] === undefined || this.dataset[key] === dataMatch[2]);
      }
      return this.tagName.toLowerCase() === selector.toLowerCase();
    }
    querySelectorAll(selector) {
      const parts = selector.split(',').map(s => s.trim());
      const out = [];
      const walk = node => {
        for (const child of node.children) {
          if (parts.some(sel => child.matches(sel))) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }

  const doc = {
    documentElement: { lang: 'zh-CN' },
    createElement: tag => new StubElement(tag, doc),
    getElementById: id => doc.body.querySelector(`#${id}`),
  };
  doc.body = new StubElement('body', doc);
  return doc;
}

test('renderer openbot-desktop-bridges renders 3 status pills (已安装 / 配置完整 / 连接顺畅) for Antigravity Desktop and Codex Desktop', async () => {
  const code = fs.readFileSync(path.join(__dirname, '../renderer/openbot-desktop-bridges.js'), 'utf8');
  const doc = createDomStub();
  const rootEl = doc.createElement('div');
  rootEl.id = 'desktop-bridges-root';
  doc.body.appendChild(rootEl);

  const copied = [];
  const connectCalls = [];
  let currentPayload = {
    ok: true,
    schemaVersion: DESKTOP_BRIDGE_STATUS_SCHEMA,
    items: [
      normalizeDesktopBridgeStatus({
        provider: 'antigravity',
        displayName: 'Antigravity Desktop',
        installed: true,
        configured: true,
        connected: true,
        overallState: 'ready',
        endpoint: { transport: 'loopback-http', url: 'http://127.0.0.1:19487', latencyMs: 6, pid: 37620 },
        sidecarSnippet: { sidecars: { 'antigravity-supervisor/botd': { enabled: true } } },
        checks: [{ id: 'daemon_health', label: 'botd 本地守护进程', stage: 'connected', status: 'pass', detail: '200 OK' }],
      }),
      normalizeDesktopBridgeStatus({
        provider: 'codexhost',
        displayName: 'Codex Desktop (CodexHost)',
        installed: true,
        configured: true,
        connected: true,
        overallState: 'ready',
        endpoint: { transport: 'stdio-appserver', latencyMs: 14 },
        checks: [{ id: 'codex_binary', label: 'Codex CLI', stage: 'installed', status: 'pass', detail: 'found' }],
      }),
    ],
  };

  const sandbox = {
    window: {
      document: doc,
      navigator: { clipboard: { writeText: async txt => { copied.push(txt); } } },
    },
    document: doc,
    console,
    Promise,
    RegExp,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
  };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(code, sandbox);
  const api = sandbox.window.OpenBotDesktopBridges;
  assert.ok(api && typeof api.init === 'function');

  const fakeBridge = {
    desktopBridgesStatus: async () => currentPayload,
    antigravityMcpConnect: async req => {
      connectCalls.push(req);
      return { ok: true, botName: 'Antigravity' };
    },
    onAntigravityMcpEvent: () => () => {},
  };

  const ok = await api.init({ bridge: fakeBridge, root: rootEl });
  assert.equal(ok, true);

  const agyCard = rootEl.querySelector('[data-bridge-provider="antigravity"]');
  const codexCard = rootEl.querySelector('[data-bridge-provider="codexhost"]');
  assert.ok(agyCard);
  assert.ok(codexCard);

  const agyPills = agyCard.querySelectorAll('.desktop-bridge-pill').map(n => n.textContent);
  assert.deepEqual(agyPills, ['已安装', '配置完整', '连接顺畅 · 6ms']);

  const codexPills = codexCard.querySelectorAll('.desktop-bridge-pill').map(n => n.textContent);
  assert.deepEqual(codexPills, ['已安装', '配置完整', '连接顺畅 · 14ms']);

  // Copy sidecar snippet + connect action
  await agyCard.querySelector('[data-bridge-action="copy-snippet"]').click();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(copied.length, 1);
  assert.ok(copied[0].includes('antigravity-supervisor/botd'));

  await agyCard.querySelector('[data-bridge-action="connect"]').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(connectCalls.length, 1);

  // Also verify negative / missing states render cleanly
  api.render({
    items: [
      normalizeDesktopBridgeStatus({
        provider: 'antigravity',
        installed: false,
        configured: false,
        connected: false,
        overallState: 'not_installed',
      }),
    ],
  }, rootEl);
  const missingPills = rootEl
    .querySelector('[data-bridge-provider="antigravity"]')
    .querySelectorAll('.desktop-bridge-pill')
    .map(n => n.textContent);
  assert.deepEqual(missingPills, ['未安装', '待配置', '未连接']);
});

test('buildRuntimeCandidatePaths avoids doubling Antigravity Google/home under sandbox HOME', () => {
  const { resolveAntigravityHomes, buildRuntimeCandidatePaths } = require('../src/antigravity-mcp-client');
  const sandboxHome = '/Users/mac/Library/Application Support/Antigravity Google/home';
  const resolved = resolveAntigravityHomes(sandboxHome);
  assert.equal(resolved.baseUserHome, '/Users/mac');
  assert.equal(resolved.agyAppHome, sandboxHome);

  const candidates = buildRuntimeCandidatePaths({ userHome: sandboxHome, env: {} });
  assert.equal(
    candidates.some(p => p.includes('Antigravity Google/home/Library/Application Support/Antigravity Google/home')),
    false
  );
  assert.ok(
    candidates.includes('/Users/mac/Library/Application Support/Antigravity Google/home/.gemini/antigravity/plugin_data/antigravity-supervisor/botd-runtime.json')
  );
  assert.ok(
    candidates.includes('/Users/mac/.gemini/config/plugin-data/antigravity-supervisor/botd-runtime.json')
  );
});

test('probeCodexDesktopBridgeStatus supports self-owned symlink CODEX_HOME and rejects broken symlinks', async t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeBinDir = path.join(root, 'bin');
  fs.mkdirSync(fakeBinDir, { recursive: true });
  const fakeCodex = path.join(fakeBinDir, 'codex');
  fs.writeFileSync(fakeCodex, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(fakeCodex, 0o755);

  const externalCodexTarget = path.join(root, 't7-agenthomes-codex');
  fs.mkdirSync(externalCodexTarget, { mode: 0o755 });
  fs.chmodSync(externalCodexTarget, 0o755);
  writePrivateJson(path.join(externalCodexTarget, 'auth.json'), { access_token: 'CODEX_SYMLINK_SECRET' }, 0o600);

  const symlinkCodexHome = path.join(root, 'dot-codex');
  fs.symlinkSync(externalCodexTarget, symlinkCodexHome);

  const symlinkReady = await probeCodexDesktopBridgeStatus({
    userHome: root,
    codexHome: symlinkCodexHome,
    codexBin: 'codex',
    pathEnv: fakeBinDir,
    probeConsoleImpl: async () => ({ ok: true, statusCode: 200, latencyMs: 2 }),
    probeAppServerImpl: async () => ({ ok: true, version: '0.45.0', latencyMs: 11 }),
  });
  assert.equal(symlinkReady.installed, true);
  assert.equal(symlinkReady.configured, true);
  assert.equal(symlinkReady.connected, true);
  assert.equal(symlinkReady.overallState, 'ready');
  assert.equal(JSON.stringify(symlinkReady).includes('CODEX_SYMLINK_SECRET'), false);

  const brokenSymlinkHome = path.join(root, 'broken-codex');
  fs.symlinkSync(path.join(root, 'nonexistent-target'), brokenSymlinkHome);
  const brokenRes = await probeCodexDesktopBridgeStatus({
    userHome: root,
    codexHome: brokenSymlinkHome,
    codexBin: 'codex',
    pathEnv: fakeBinDir,
    probeConsoleImpl: async () => ({ ok: false, error: 'ECONNREFUSED' }),
    probeAppServerImpl: async () => ({ ok: false, error: 'SKIPPED' }),
  });
  assert.equal(brokenRes.configured, false);
  assert.equal(brokenRes.overallState, 'needs_config');
});
