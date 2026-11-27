'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runCodexWorkspaceTurn, resolveCodexWorkspaceContext } = require('../src/codex-workspace-executor');
const { createNativeAndroidPhoneTools } = require('../src/android-device-tools');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-phone-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), cwd = path.join(root, 'work'), bin = path.join(root, 'codex');
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  const fake = path.join(__dirname, 'fixtures/codex-app-server.cjs');
  fs.writeFileSync(bin, `#!${process.execPath}\nrequire(${JSON.stringify(fake)});\n`, { mode: 0o700 });
  const stat = fs.statSync(home);
  return { bin, cwd, prompt: 'synthetic protocol fixture',
    codexHome: { id: 'aaaaaaaaaaaa', path: home, identity: `${stat.dev}:${stat.ino}`, credentialStore: 'file' },
    env: { PATH: '/usr/bin:/bin' }, beforeExecute: () => {} };
}
async function phone(t, botId = 'owned-bot') {
  const bridge = await createNativeAndroidPhoneTools({ botId, runId: 'owned-run', guard: () => {},
    nodePath: process.execPath, turn: { invoke: () => assert.fail('no phone operation in identity test'), close: async () => {} } });
  t.after(() => bridge.close());
  return bridge;
}
const bridgeOptions = b => ({ mcpServers: b.mcpServers, androidPhoneSessionIdentity: b.sessionIdentity });
const link = r => ({ nativeSessionId: r.sessionId, nativeEnvironmentIdentity: r.environmentIdentity });

test('Vault-authorized Codex continuation supports a native fork in the exact Home and worktree', t => {
  const options = fixture(t);
  const stat = fs.statSync(options.codexHome.path);
  const context = resolveCodexWorkspaceContext({
    ...options,
    continuation: {
      home: options.codexHome.path,
      homeIdentity: `${stat.dev}:${stat.ino}`,
      cwd: options.cwd,
      nativeThreadId: 'source-thread',
      mode: 'fork',
      vaultAgentConnectionId: 'vault-grant',
    },
  });
  assert.equal(context.mode, 'fork');
  assert.equal(context.threadId, 'source-thread');
});

test('rotated live phone lease resumes same Codex thread with stable owned scope', async t => {
  const options = fixture(t), firstBridge = await phone(t);
  const first = await runCodexWorkspaceTurn({ ...options, ...bridgeOptions(firstBridge) });
  await firstBridge.close();
  const secondBridge = await phone(t);
  assert.notDeepEqual(secondBridge.mcpServers, firstBridge.mcpServers);
  const second = await runCodexWorkspaceTurn({ ...options, ...bridgeOptions(secondBridge), previousLink: link(first) });
  assert.equal(second.resumed, true);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.environmentIdentity, first.environmentIdentity);
});

test('phone authority binds exact transport, revocation and Bot; raw configurations stay fingerprinted', async t => {
  const options = fixture(t), bridge = await phone(t);
  const first = await runCodexWorkspaceTurn({ ...options, ...bridgeOptions(bridge) });
  const altered = structuredClone(bridge.mcpServers);
  altered[0].env.find(x => x.name === 'OPENBOT_COMPUTER_BRIDGE_KEY').value = 'forged-transport';
  await assert.rejects(runCodexWorkspaceTurn({ ...options, ...bridgeOptions(bridge), mcpServers: altered, previousLink: link(first) }), { code: 'PHONE_AUTHORITY_REQUIRED' });
  const otherBot = await phone(t, 'other-bot');
  await assert.rejects(runCodexWorkspaceTurn({ ...options, ...bridgeOptions(otherBot), previousLink: link(first) }), { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
  await bridge.close();
  await assert.rejects(runCodexWorkspaceTurn({ ...options, ...bridgeOptions(bridge), previousLink: link(first) }), { code: 'PHONE_AUTHORITY_REQUIRED' });
  // Without a host token, configuration is NOT replaced by stable Bot scope.
  const raw = await runCodexWorkspaceTurn({ ...options, mcpServers: otherBot.mcpServers });
  await assert.rejects(runCodexWorkspaceTurn({ ...options, mcpServers: altered, previousLink: link(raw) }), { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
});

test('openbot_mcp retains stable environmentIdentity & warmKey across token rotation/cloning and bypasses warm pool so fresh token spawns (Omini A3)', async t => {
  const { resolveCodexWorkspaceContext, codexWarmRuntime } = require('../src/codex-workspace-executor');
  const { DelegationRegistry, createOpenBotMcpLease } = require('../src/delegation-guard');
  const options = fixture(t);
  const registry = new DelegationRegistry();
  const lease1 = createOpenBotMcpLease({
    delegationRegistry: registry,
    spaceId: 'personal',
    thread: { id: 't-codex-mcp', rootId: 'r-1' },
    bot: { id: 'b-1' },
    runId: 'run-1',
    cwd: options.cwd,
    descriptor: { adapterId: 'codex' },
    userDataDir: options.codexHome.path,
    command: process.execPath,
    mcpBinPath: '/app/bin/openbot-mcp',
  });
  const warmIdentity = { spaceId: 'personal', threadId: 't-codex-mcp', botRefId: 'b-1', sessionIdentitySha256: 'c'.repeat(64) };
  const ctx1 = resolveCodexWorkspaceContext({
    ...options,
    warmIdentity,
    mcpServers: JSON.parse(JSON.stringify(lease1.mcpServers)),
    openbotMcpSessionIdentity: structuredClone(lease1.sessionIdentity),
  });
  const first = await runCodexWorkspaceTurn({
    ...options,
    warmIdentity,
    sessionPool: codexWarmRuntime().pool,
    mcpServers: lease1.mcpServers,
    openbotMcpSessionIdentity: lease1.sessionIdentity,
  });
  lease1.close();

  const lease2 = createOpenBotMcpLease({
    delegationRegistry: registry,
    spaceId: 'personal',
    thread: { id: 't-codex-mcp', rootId: 'r-1' },
    bot: { id: 'b-1' },
    runId: 'run-2',
    cwd: options.cwd,
    descriptor: { adapterId: 'codex' },
    userDataDir: options.codexHome.path,
    command: process.execPath,
    mcpBinPath: '/app/bin/openbot-mcp',
  });
  t.after(() => lease2.close());
  const ctx2 = resolveCodexWorkspaceContext({
    ...options,
    warmIdentity,
    mcpServers: structuredClone(lease2.mcpServers),
    openbotMcpSessionIdentity: JSON.parse(JSON.stringify(lease2.sessionIdentity)),
  });
  assert.equal(ctx2.environmentIdentity, ctx1.environmentIdentity);
  assert.equal(ctx2.warmKey, ctx1.warmKey);

  // Turn 2 resumes the exact same native Codex thread while spawning a fresh client with Turn 2's token (pool bypassed).
  const second = await runCodexWorkspaceTurn({
    ...options,
    warmIdentity,
    sessionPool: codexWarmRuntime().pool,
    mcpServers: lease2.mcpServers,
    openbotMcpSessionIdentity: lease2.sessionIdentity,
    previousLink: link(first),
  });
  assert.equal(second.resumed, true);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.environmentIdentity, first.environmentIdentity);
});


function goalFixture(t, mode) {
  const options = fixture(t);
  const log = path.join(options.codexHome.path, 'goal-rpc.jsonl');
  options.env = { ...options.env, FAKE_CONFIG_MODE: mode, FAKE_LOG: log };
  options.isolatedWorkspaceOnly = true;
  return { options, requests: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [] };
}

test('Goal App Server accepts only proven disabled tools over a direct connection and pins resume identity', async t => {
  const { options, requests } = goalFixture(t, 'goal-safe');
  options.sessionPool = { acquire: () => assert.fail('Goal cannot reuse a pooled session') };
  options.appServerHost = { probe: () => assert.fail('Goal cannot probe or start a daemon') };
  options.warmIdentity = {
    spaceId: 'personal', threadId: 'goal-thread', botRefId: 'goal-codex', sessionIdentitySha256: 'a'.repeat(64),
  };
  const first = await runCodexWorkspaceTurn(options);
  const second = await runCodexWorkspaceTurn({ ...options, previousLink: link(first) });
  assert.equal(first.nativeTurnStatus, 'completed');
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.resumed, true);
  assert.notEqual(first.environmentIdentity, resolveCodexWorkspaceContext({ ...options, isolatedWorkspaceOnly: false }).environmentIdentity);
  assert.equal(resolveCodexWorkspaceContext(options).warmKey, null);
  assert.deepEqual(requests().map(request => request.method).filter(method => method && method !== 'thread/unsubscribe'), [
    'initialize', 'initialized', 'config/read',
    'initialize', 'initialized', 'config/read', 'thread/start', 'config/read', 'turn/start',
    'initialize', 'initialized', 'config/read',
    'initialize', 'initialized', 'config/read', 'thread/resume', 'config/read', 'turn/start',
  ]);
});

test('Goal App Server reads inherited tool names without attaching, then disables them in a separate process', async t => {
  const { options, requests } = goalFixture(t, 'goal-inherited');
  assert.equal((await runCodexWorkspaceTurn(options)).nativeTurnStatus, 'completed');
  assert.deepEqual(requests().map(request => request.method).filter(method => method && method !== 'thread/unsubscribe'), [
    'initialize', 'initialized', 'config/read',
    'initialize', 'initialized', 'config/read', 'thread/start', 'config/read', 'turn/start',
  ]);
});

for (const mode of ['goal-invalid', 'goal-invalid-name', 'goal-too-many', 'goal-feature', 'goal-notify',
  'goal-new-server', 'goal-drift', 'goal-provider-drift']) {
  test('Goal App Server refuses unsafe config before dispatch: ' + mode, async t => {
    const { options, requests } = goalFixture(t, mode);
    await assert.rejects(runCodexWorkspaceTurn(options), { code: 'CODEX_ISOLATION_CONFIG_INVALID', outcomeUnknown: false });
    const methods = requests().map(request => request.method);
    assert.equal(methods.includes('thread/start'), mode.endsWith('-drift'));
    assert.equal(methods.includes('turn/start'), false);
  });
}

test('Goal App Server accepts only attach-added trust bookkeeping for the approved Git origin', async t => {
  const { options, requests } = goalFixture(t, 'goal-origin-trust');
  const origin = path.join(path.dirname(options.cwd), 'origin');
  fs.mkdirSync(origin);
  options.env.FAKE_GOAL_ORIGIN = origin;
  const result = await runCodexWorkspaceTurn({ ...options, isolatedWorkspaceOrigin: origin });
  assert.equal(result.nativeTurnStatus, 'completed');
  assert.equal(requests().filter(request => request.method === 'turn/start').length, 1);
});

for (const mode of ['goal-origin-trust-before-attach', 'goal-origin-trust-preexisting', 'goal-origin-trust-extra',
  'goal-origin-trust-model-drift', 'goal-other-trust']) {
  test('Goal App Server still refuses unrelated or early configuration drift: ' + mode, async t => {
    const { options, requests } = goalFixture(t, mode);
    const origin = path.join(path.dirname(options.cwd), 'origin');
    fs.mkdirSync(origin);
    options.env.FAKE_GOAL_ORIGIN = origin;
    await assert.rejects(runCodexWorkspaceTurn({ ...options, isolatedWorkspaceOrigin: origin }),
      { code: 'CODEX_ISOLATION_CONFIG_INVALID', outcomeUnknown: false });
    const methods = requests().map(request => request.method);
    assert.equal(methods.includes('thread/start'), mode !== 'goal-origin-trust-before-attach');
    assert.equal(methods.includes('turn/start'), false);
  });
}

test('Goal App Server rejects injected tools, skills and approvals before spawning', async t => {
  const { options, requests } = goalFixture(t, 'goal-safe');
  const disallowed = [
    { mcpServers: [{ name: 'openbot_mcp', command: '/usr/bin/true', args: [] }] },
    { explicitCodexSkills: [{ name: 'fixture', path: '/fixture' }] },
    { extraSkillRoots: ['/fixture'] },
    { onPermission: () => 'accept' },
    { continuation: { mode: 'resume' } },
  ];
  for (const patch of disallowed) {
    await assert.rejects(runCodexWorkspaceTurn({ ...options, ...patch }), { code: 'CODEX_ISOLATION_OPTIONS_INVALID' });
  }
  assert.deepEqual(requests(), []);
});
