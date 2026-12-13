'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { CliBridge } = require('../src/cli-bridge');
const { createOpenBotMcpServer } = require('../src/cli-bridge-mcp');
const { createCliBridgeSettings, RECEIPT_SCHEMA } = require('../src/cli-bridge-settings');
const { createOwnerSettingsActions } = require('../src/agent-settings-owner-actions');
const { createSettingsCommitContext } = require('../src/agent-settings-commit-context');

function sha256(v) {
  return createHash('sha256').update(v).digest('hex');
}

function createHarness(t, opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cli-settings-'));
  let state = {
    version: 6,
    primaryBotId: 'brain',
    hiddenBotIds: [],
    bots: [
      {
        id: 'brain',
        name: 'HarvisBrain',
        title: 'Primary Brain',
        avatar: 'orbit',
        color: '#2563eb',
        providerId: 'p1',
        model: 'deepseek-flash',
        harness: 'dsh',
        temperature: 0.7,
        toolsEnabled: true,
        containerEnabled: false,
        settingsRevision: 0,
        skills: [],
        files: [],
        messages: [],
        memory: { profile: '', journal: [] },
        channels: {},
      },
    ],
  };

  const audits = [];
  const desktopApprovals = [];
  const commitContext = createSettingsCommitContext();
  const config = {
    view: () => ({
      profiles: [{ id: 'p1', name: 'Primary Model', baseUrl: 'https://api.example.com/v1', model: 'm1' }],
    }),
    effective: () => ({ apiKey: 'test-key', baseUrl: 'https://api.example.com/v1', model: 'm1' }),
  };

  const commitState = (next) => {
    state = next;
    return { ok: true };
  };

  const handlers = new Map([
    ['config:get', () => ({ profiles: [{ id: 'p1', name: 'Primary Model', baseUrl: 'https://api.example.com/v1', hasKey: true }] })],
    ['config:profile-upsert', req => ({ ok: true, id: req.id })],
    ['primary:set', botId => {
      state = { ...state, primaryBotId: botId };
      return { ok: true, primaryBotId: botId };
    }],
  ]);
  const invoke = (channel, ...args) => handlers.get(channel)(...args);
  invoke.supports = channel => handlers.has(channel);
  invoke.withContext = (ctx, channel, ...args) => commitContext.run(ctx, () => invoke(channel, ...args));

  const getDesktopDeps = (_botId, ctx) => ({
    createBot: async req => {
      commitContext.assertCurrent();
      const id = 'bot_' + sha256(req.name + ':' + state.bots.length + ':' + randomUUID()).slice(0, 12);
      const bot = {
        id,
        name: String(req.name).slice(0, 24),
        persona: String(req.persona || ''),
        model: req.model || 'deepseek-flash',
        providerId: 'p1',
        harness: 'dsh',
        temperature: 0.7,
        avatar: 'pal-peek',
        color: '#7aa2f7',
        toolsEnabled: req.toolsEnabled === true,
        containerEnabled: req.containerEnabled === true,
        permissionRevision: 0,
        settingsRevision: 0,
        skills: [],
        files: [],
        messages: [],
        memory: { profile: '', journal: [] },
        channels: {},
      };
      state = { ...state, bots: [...state.bots, bot] };
      return { id: bot.id, name: bot.name, toolsEnabled: bot.toolsEnabled, containerEnabled: bot.containerEnabled };
    },
    removeBot: async botId => {
      commitContext.assertCurrent();
      state = { ...state, bots: state.bots.filter(b => b.id !== botId) };
      return { ok: true, botId, removed: true };
    },
    ...(ctx ? {} : {}),
  });

  const ownerAction = createOwnerSettingsActions({
    invoke,
    getState: () => state,
    commitState: (next, ctx) => commitContext.run(ctx, () => commitState(next)),
    config,
    getDesktopDeps: (botId, ctx) => {
      const base = getDesktopDeps(botId, ctx);
      return Object.fromEntries(Object.entries(base).map(([name, fn]) => [
        name,
        (...args) => commitContext.run(ctx, () => fn(...args)),
      ]));
    },
  });

  const buildSettings = () => createCliBridgeSettings({
    home,
    getState: () => state,
    commitState,
    config,
    ownerAction,
    desktopApprove: async detail => {
      desktopApprovals.push(detail);
      return { approved: opts.desktopApproveResult === true };
    },
    audit: ev => audits.push(ev),
  });

  let settings = buildSettings();
  const grantToken = 'obsvc_grant_secret_token_for_settings_test';
  const bridge = new CliBridge({
    home,
    getState: () => state,
    config,
    settings: () => settings,
    availabilityForBot: () => '',
    grantAuthorizations: () => [{ grantId: 'g1', botId: 'brain', scopes: ['bot:read', 'task:execute'], tokenHash: sha256(grantToken) }],
  });

  t.after(async () => {
    await bridge.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  return {
    home,
    bridge,
    grantToken,
    audits,
    desktopApprovals,
    getState: () => state,
    rebuildSettings: () => { settings = buildSettings(); },
  };
}

async function apiCall(port, token, method, route, body) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await res.json();
  return { status: res.status, payload };
}

function runCliAsync(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ status: code, stdout, stderr }));
  });
}

test('settings bridge rejects non-owner grant tokens and annotates bridgeTier on describe', async t => {
  const h = createHarness(t);
  const status = await h.bridge.start();
  const ownerToken = fs.readFileSync(path.join(h.home, 'cli-bridge', 'token'), 'utf8').trim();

  const deniedDescribe = await apiCall(status.port, h.grantToken, 'GET', '/v1/settings/describe');
  assert.equal(deniedDescribe.status, 403);
  assert.equal(deniedDescribe.payload.code, 'CLI_SCOPE_DENIED');

  const deniedAction = await apiCall(status.port, h.grantToken, 'POST', '/v1/settings/action', {
    requestId: randomUUID(),
    actionId: 'bot.create',
    args: { name: 'BlockedBot' },
  });
  assert.equal(deniedAction.status, 403);
  assert.equal(deniedAction.payload.code, 'CLI_SCOPE_DENIED');

  const desc = await apiCall(status.port, ownerToken, 'GET', '/v1/settings/describe?domain=bot');
  assert.equal(desc.status, 200);
  assert.equal(desc.payload.ok, true);
  const createRow = desc.payload.items.find(item => item.id === 'bot.create');
  const removeRow = desc.payload.items.find(item => item.id === 'bot.remove');
  assert.equal(createRow.bridgeTier, 'owner-direct');
  assert.equal(removeRow.bridgeTier, 'desktop-confirm');
});

test('owner-direct bot.create, settings.update, idempotency, conflict 409, and restart receipt reload', async t => {
  const h = createHarness(t);
  const status = await h.bridge.start();
  const ownerToken = fs.readFileSync(path.join(h.home, 'cli-bridge', 'token'), 'utf8').trim();

  const reqCreate = randomUUID();
  const createRes = await apiCall(status.port, ownerToken, 'POST', '/v1/settings/action', {
    requestId: reqCreate,
    actionId: 'bot.create',
    args: { name: 'QA Reviewer', persona: 'Visual QA inspector' },
  });
  assert.equal(createRes.status, 200);
  assert.equal(createRes.payload.ok, true);
  const rcpt = createRes.payload.receipt;
  assert.equal(rcpt.schema, RECEIPT_SCHEMA);
  assert.equal(rcpt.presentation, 'headless-receipt');
  assert.equal(rcpt.requestId, reqCreate);
  assert.equal(rcpt.status, 'committed');
  assert.equal(rcpt.approvalMode, 'owner-direct');
  assert.equal(rcpt.idempotentReplay, false);
  assert.match(rcpt.receiptId, /^setrcpt_[a-f0-9]{24}$/);
  assert.match(rcpt.resultSha256, /^[a-f0-9]{64}$/);
  const createdBotId = rcpt.botId;
  assert.ok(createdBotId);
  assert.equal(h.getState().bots.length, 2);

  // Idempotent replay with same requestId and args must NOT create a third Bot.
  const replayRes = await apiCall(status.port, ownerToken, 'POST', '/v1/settings/action', {
    requestId: reqCreate,
    actionId: 'bot.create',
    args: { name: 'QA Reviewer', persona: 'Visual QA inspector' },
  });
  assert.equal(replayRes.status, 200);
  assert.equal(replayRes.payload.receipt.idempotentReplay, true);
  assert.equal(replayRes.payload.receipt.receiptId, rcpt.receiptId);
  assert.equal(h.getState().bots.length, 2);

  // Conflicting payload with same requestId fails 409.
  const conflictRes = await apiCall(status.port, ownerToken, 'POST', '/v1/settings/action', {
    requestId: reqCreate,
    actionId: 'bot.create',
    args: { name: 'Different Bot', persona: 'Different' },
  });
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.payload.code, 'SETTINGS_REQUEST_CONFLICT');

  // Read newly created bot class & update title/color/skills.
  const readRes = await apiCall(status.port, ownerToken, 'GET', `/v1/settings/read?target=class&botId=${encodeURIComponent(createdBotId)}`);
  assert.equal(readRes.status, 200);
  assert.equal(readRes.payload.revision, 0);

  const reqUpdate = randomUUID();
  const updateRes = await apiCall(status.port, ownerToken, 'POST', '/v1/settings/update', {
    requestId: reqUpdate,
    target: 'class',
    botId: createdBotId,
    expectedRevision: 0,
    patch: {
      title: '视觉验收官',
      color: '#E11D48',
      skills: [{ id: 'qa_gate', name: '7门禁验收', desc: '检查边框/箭头/画布' }],
    },
  });
  assert.equal(updateRes.status, 200);
  assert.equal(updateRes.payload.receipt.status, 'committed');
  assert.equal(updateRes.payload.receipt.beforeRevision, 0);
  assert.equal(updateRes.payload.receipt.afterRevision, 1);

  // Simulate restart: reload ledger from disk (0600 file).
  const ledgerFile = path.join(h.home, 'cli-bridge', 'settings-receipts.json');
  const stat = fs.lstatSync(ledgerFile);
  assert.equal(stat.mode & 0o077, 0);
  h.rebuildSettings();

  const reloaded = await apiCall(status.port, ownerToken, 'GET', `/v1/settings/receipts/${reqUpdate}`);
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.payload.receipt.receiptId, updateRes.payload.receipt.receiptId);
  assert.equal(reloaded.payload.receipt.botId, createdBotId);
});

test('Tier-2 high-risk operations fail closed headless and never leak secrets into receipt ledger', async t => {
  const h = createHarness(t, { desktopApproveResult: false });
  const status = await h.bridge.start();
  const ownerToken = fs.readFileSync(path.join(h.home, 'cli-bridge', 'token'), 'utf8').trim();

  // 1. bot.create requesting toolsEnabled: true escalates to Tier-2 and is rejected headless.
  const privCreate = await apiCall(status.port, ownerToken, 'POST', '/v1/settings/action', {
    requestId: randomUUID(),
    actionId: 'bot.create',
    args: { name: 'PrivBot', toolsEnabled: true },
  });
  assert.equal(privCreate.status, 403);
  assert.equal(privCreate.payload.code, 'SETTINGS_DESKTOP_APPROVAL_REQUIRED');
  assert.equal(privCreate.payload.receipt.status, 'rejected');
  assert.equal(privCreate.payload.receipt.approvalMode, 'desktop-confirm');
  assert.equal(h.getState().bots.length, 1);

  // 2. settings.update raising toolsEnabled: true is also blocked.
  const privUpdate = await apiCall(status.port, ownerToken, 'POST', '/v1/settings/update', {
    requestId: randomUUID(),
    target: 'class',
    botId: 'brain',
    expectedRevision: 0,
    patch: { toolsEnabled: true },
  });
  // brain already has toolsEnabled: true, so test raising containerEnabled: true!
  assert.equal(privUpdate.status, 200); // unchanged toolsEnabled is non-escalating
  const containerEscalate = await apiCall(status.port, ownerToken, 'POST', '/v1/settings/update', {
    requestId: randomUUID(),
    target: 'class',
    botId: 'brain',
    expectedRevision: 1,
    patch: { containerEnabled: true },
  });
  assert.equal(containerEscalate.status, 403);
  assert.equal(containerEscalate.payload.code, 'SETTINGS_DESKTOP_APPROVAL_REQUIRED');
  assert.equal(h.getState().bots[0].containerEnabled, false);

  // 3. bot.remove & primary.change fail closed without touching state.
  const removeAttempt = await apiCall(status.port, ownerToken, 'POST', '/v1/settings/action', {
    requestId: randomUUID(),
    actionId: 'bot.remove',
    args: { botId: 'brain' },
  });
  assert.equal(removeAttempt.status, 403);
  assert.equal(removeAttempt.payload.code, 'SETTINGS_DESKTOP_APPROVAL_REQUIRED');
  assert.equal(h.getState().bots.length, 1);

  // 4. connections.upsert fails closed and does NOT persist raw apiKey anywhere in receipt ledger.
  const secretValue = 'sk-super-secret-value-never-persist-99999';
  const secretAttempt = await apiCall(status.port, ownerToken, 'POST', '/v1/settings/action', {
    requestId: randomUUID(),
    actionId: 'connections.upsert',
    args: { id: 'secret_conn', name: 'Secret', baseUrl: 'https://api.example.com/v1', apiKey: secretValue },
  });
  assert.equal(secretAttempt.status, 403);
  assert.equal(secretAttempt.payload.code, 'SETTINGS_DESKTOP_APPROVAL_REQUIRED');
  const rawLedger = fs.readFileSync(path.join(h.home, 'cli-bridge', 'settings-receipts.json'), 'utf8');
  assert.equal(rawLedger.includes(secretValue), false);
});

test('MCP headless settings tools operate end-to-end without _meta.ui and CLI bot create imports package', async t => {
  const h = createHarness(t);
  const status = await h.bridge.start();
  const ownerToken = fs.readFileSync(path.join(h.home, 'cli-bridge', 'token'), 'utf8').trim();
  const resolved = {
    call: async (method, route, body) => {
      const { status: code, payload } = await apiCall(status.port, ownerToken, method, route, body);
      if (code >= 400 || payload?.ok === false) {
        throw Object.assign(new Error(payload?.message || 'failed'), { code: payload?.code });
      }
      return payload;
    },
  };
  const server = createOpenBotMcpServer({ client: resolved });
  const client = new Client({ name: 'settings-mcp-test', version: '0.1.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  t.after(async () => { await client.close(); await server.close(); });

  const mcpCreateId = randomUUID();
  const created = await client.callTool({
    name: 'openbot_settings_action',
    arguments: { requestId: mcpCreateId, actionId: 'bot.create', args: { name: 'MCP Created Bot', persona: 'Via MCP' } },
  });
  assert.equal(created.isError, undefined);
  assert.equal(created.structuredContent.receipt.status, 'committed');
  const mcpBotId = created.structuredContent.receipt.botId;

  const lookedUp = await client.callTool({ name: 'openbot_settings_receipt', arguments: { requestId: mcpCreateId } });
  assert.equal(lookedUp.structuredContent.receipt.botId, mcpBotId);

  // Also verify unpacked bin/openbot CLI `bot create --from-package` + `settings receipt`.
  const pkgPath = path.join(h.home, 'test-qa-bot.botstudio.json');
  fs.writeFileSync(pkgPath, JSON.stringify({
    schema: 'botstudio.profile-package/1',
    profile: {
      schema: 'openbot.meta-profile/1',
      bots: [{
        name: '网页视频视觉验收 Bot',
        title: 'HTML 网页视频布局与箭头验收官',
        avatar: 'orbit',
        color: '#E11D48',
        persona: '7项视觉验收门禁',
        providerId: 'legacy-default',
        harness: 'dsh',
        temperature: 0.2,
        skills: [{ id: 'dom_qa', name: 'DOM几何检查', desc: '检查溢出' }],
        tags: [{ type: 'role', label: '视觉验收' }],
      }],
    },
  }), 'utf8');

  const cliReqId = randomUUID();
  const cliBin = path.resolve(__dirname, '..', 'bin', 'openbot');
  const cliOut = await runCliAsync([
    cliBin, '--home', h.home, 'bot', 'create',
    '--from-package', pkgPath,
    '--request-id', cliReqId,
    '--json',
  ]);
  assert.equal(cliOut.status, 0, cliOut.stderr);
  const cliJson = JSON.parse(cliOut.stdout);
  assert.equal(cliJson.ok, true);
  assert.equal(cliJson.bot.name, '网页视频视觉验收 Bot');
  assert.equal(cliJson.bot.color, '#E11D48');
  assert.equal(cliJson.bot.skillCount, 1);
  assert.equal(cliJson.bot.providerId, 'p1');
  assert.equal(cliJson.receipts.length, 2);

  const rcptOut = await runCliAsync([
    cliBin, '--home', h.home, 'settings', 'receipt', cliReqId, '--json',
  ]);
  assert.equal(rcptOut.status, 0, rcptOut.stderr);
  const rcptJson = JSON.parse(rcptOut.stdout);
  assert.equal(rcptJson.receipt.botId, cliJson.botId);
});
