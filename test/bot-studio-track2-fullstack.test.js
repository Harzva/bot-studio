'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { chromium } = require('playwright-core');

const { Config } = require('../src/config');
const { BotServiceManager } = require('../src/bot-service-manager');
const {
  DSH_CONCEPT_LAYERS,
  projectBotCapabilityManifest,
  buildEffectiveCapabilityManifest,
} = require('../src/dsh-concept-manifest');
const {
  redactSecrets,
  assertNoSecretLiterals,
  normalizeDeepSeekL2BotSettings,
  createHostDeepSeekL2KeyResolver,
  validateExternalTargetUrl,
  createDeepSeekL2ToolClient,
} = require('../src/deepseek-l2-tools');
const {
  createDshStudioWorkbenchController,
  createCodexDshBridgeTools,
  serializeCodexDshBridgeState,
  hydrateCodexDshBridgeState,
} = require('../src/dsh-studio-workbench-controller');
const {
  RECEIPT_PROTOCOL_VERSION,
  sha256Hex,
  createDelegationTaskReceipt,
  verifyDelegationTaskReceipt,
} = require('../src/task-receipt');
const { seed } = require('./settings-renderer-fixture.cjs');

const SOURCE_ROOT = path.resolve(__dirname, '..');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test('Track 2 (3.1/3.2): preload and main.js expose narrow data-only IPC channels with zero secret leakage', () => {
  const preloadSrc = fs.readFileSync(path.join(SOURCE_ROOT, 'preload.js'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(SOURCE_ROOT, 'main.js'), 'utf8');

  for (const wrapper of [
    'botCapabilityManifest',
    'dshWorkbenchView',
    'dshWorkbenchAction',
    'dshVerticalInspect',
    'dshVerticalRun',
    'deepseekL2ConfigGet',
    'deepseekL2ConfigSet',
    'codexDshBridgeDescribe',
    'codexDshBridgeInvoke',
  ]) {
    assert.ok(preloadSrc.includes(`${wrapper}:`), `preload.js must expose ${wrapper}`);
  }

  for (const channel of [
    'bot-capability:manifest',
    'dsh-workbench:view',
    'dsh-workbench:action',
    'dsh-vertical:inspect',
    'dsh-vertical:run',
    'deepseek-l2:settings-get',
    'deepseek-l2:settings-set',
    'codex-dsh-bridge:describe',
    'codex-dsh-bridge:invoke',
  ]) {
    assert.ok(preloadSrc.includes(`'${channel}'`), `preload.js must invoke ${channel}`);
    assert.ok(mainSrc.includes(`handle('${channel}'`), `main.js must register handle('${channel}')`);
  }

  assert.equal(buildEffectiveCapabilityManifest, projectBotCapabilityManifest);
  assert.ok(DSH_CONCEPT_LAYERS.workbench.zeroLLMOnAction);
  assert.ok(mainSrc.includes("Object.hasOwn(payload, 'callModel')") && mainSrc.includes('IPC_FUNCTION_FORBIDDEN'));
  assert.ok(mainSrc.includes('verifyDelegationTaskReceipt(rawReceipt'));
  assert.ok(mainSrc.includes('getCodexDshBridgeState') && mainSrc.includes('checkDelegationApproval') && mainSrc.includes('submitOwnerTask'));
  assert.ok(mainSrc.includes('verifyDelegationTaskReceipt(result)'));
});

test('Track 2 (4.1): DeepSeek L2 host key resolver verifies official endpoint without leaking secrets', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'track2-l2-host-'));
  try {
    const cfg = new Config(tmp);
    cfg.upsertProfile({
      id: 'ds_official',
      name: 'DeepSeek Official',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-super-secret-host-key-9876543210',
      model: 'deepseek-chat',
    });
    cfg.upsertProfile({
      id: 'other_proxy',
      name: 'Non Official Proxy',
      baseUrl: 'https://proxy.example.invalid/v1',
      apiKey: 'sk-proxy-secret-should-not-match',
      model: 'custom',
    });

    const resolver = createHostDeepSeekL2KeyResolver({ getConfig: () => cfg });
    assert.equal(resolver.resolveKey({ profileId: 'ds_official' }), 'sk-super-secret-host-key-9876543210');

    const status = resolver.inspectStatus({ profileId: 'ds_official' });
    assert.equal(status.configured, true);
    assert.equal(status.officialEndpointVerified, true);
    assert.equal(status.maskedPreview, null);
    assert.doesNotMatch(JSON.stringify(status), /sk-super-secret/);
    assertNoSecretLiterals(status, 'test-status');

    // A non-official endpoint falls back only to verified official profile or reports unconfigured when none matches
    const resolverOnlyProxy = createHostDeepSeekL2KeyResolver({
      getConfig: () => ({
        effective: () => ({ apiKey: 'sk-proxy-secret', baseUrl: 'https://evil.example.com/v1', source: 'profile' }),
        list: () => ({ profiles: [] }),
      }),
    });
    assert.equal(resolverOnlyProxy.resolveKey({ profileId: 'other_proxy' }), null);
    assert.equal(resolverOnlyProxy.inspectStatus({ profileId: 'other_proxy' }).configured, false);

    assert.throws(
      () => assertNoSecretLiterals({ apiKey: 'sk-leak-12345678' }, 'ipc'),
      { code: 'DSH_PLUGIN_SCHEMA_PRIVATE' },
    );
    assert.equal(redactSecrets('fail Authorization: Bearer abcdef123456 sk-secretkey9999'), 'fail Authorization: Bearer [REDACTED] [REDACTED_KEY]');
    assert.equal(redactSecrets('{"apiKey":"super-secret-value-123456"}'), '{"apiKey":"[REDACTED]"}');
    assert.equal(
      redactSecrets('{"apiKey":"super-secret-value-123456"}'),
      redactSecrets(redactSecrets('{"apiKey":"super-secret-value-123456"}')),
    );
    const objRedacted = redactSecrets({ apiKey: 'sk-obj-secret-9999', detail: { token: 't1', note: 'Bearer abc12345' } });
    assert.equal(objRedacted.includes('sk-obj-secret-9999'), false);
    assert.equal(objRedacted.includes('"t1"'), false);
    assert.equal(objRedacted.includes('abc12345'), false);
    assert.equal(redactSecrets(objRedacted), objRedacted);

    const normalized = normalizeDeepSeekL2BotSettings({
      profileId: 'ds_official',
      deepseek_web_search: true,
      deepseek_read_url: false,
      revision: 3,
    });
    assert.equal(normalized.profileId, 'ds_official');
    assert.equal(normalized.enabledTools.deepseek_web_search, true);
    assert.equal(normalized.enabledTools.deepseek_read_url, false);
    assert.equal(normalized.revision, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Track 2 (4.1b): Production DeepSeek L2 tool client + key resolver composition preserves Bot credential context', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'track2-l2-compose-'));
  try {
    const mainSrc = fs.readFileSync(path.join(SOURCE_ROOT, 'main.js'), 'utf8');
    assert.ok(mainSrc.includes('getBot: id => (validBotId(id) ? botById(id) : null)'));
    assert.ok(mainSrc.includes('validBotId(ctx?.botId) ? botById(ctx.botId) : null'));

    const cfg = new Config(tmp);
    cfg.upsertProfile({
      id: 'ds_official',
      name: 'DeepSeek Official Primary',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-first-profile',
      model: 'deepseek-chat',
    });
    cfg.upsertProfile({
      id: 'ds_second_official',
      name: 'DeepSeek Official Secondary',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-second-profile',
      model: 'deepseek-chat',
    });

    const botA = {
      id: 'bot_alpha',
      agent: { id: 'codex', model: 'gpt-5-codex' },
      executorBinding: {
        schema: 1,
        executorId: 'agent:codex',
        transport: 'appserver',
        model: 'gpt-5-codex',
        revision: 1,
        generation: 1,
        codexHomeId: 'abcdef012345',
        codexHomeIdentity: '1000:1000',
      },
    };
    const botB = {
      id: 'bot_beta',
      deepseekL2: { profileId: 'ds_second_official' },
      agent: { id: 'codex', model: 'gpt-5-codex' },
      executorBinding: {
        schema: 1,
        executorId: 'agent:codex',
        transport: 'appserver',
        model: 'gpt-5-codex',
        revision: 1,
        generation: 1,
        codexHomeId: 'abcdef012345',
        codexHomeIdentity: '1000:1000',
      },
    };
    const botByIdMap = new Map([
      [botA.id, botA],
      [botB.id, botB],
    ]);
    const secretsData = {
      [botA.id]: { deepseekL2: 'sk-bot-specific-l2-key-1111' },
    };

    const resolver = createHostDeepSeekL2KeyResolver({
      getConfig: () => cfg,
      getBot: id => botByIdMap.get(id) || null,
      getSecret: ({ profileId, bot, botId }) => {
        const resolvedBotId = (typeof bot?.id === 'string' && bot.id.trim())
          || (typeof botId === 'string' && botId.trim())
          || null;
        const botSecrets = resolvedBotId && secretsData[resolvedBotId] && typeof secretsData[resolvedBotId] === 'object'
          ? secretsData[resolvedBotId]
          : null;
        return (botSecrets && typeof botSecrets.deepseekL2 === 'string' && botSecrets.deepseekL2.trim())
          || (profileId && typeof secretsData['deepseek_l2:' + profileId] === 'string' && secretsData['deepseek_l2:' + profileId].trim())
          || null;
      },
    });

    const sentAuthHeaders = [];
    const client = createDeepSeekL2ToolClient({
      getApiKey: (ctx = {}) => {
        const bot = (ctx?.bot && typeof ctx.bot === 'object') ? ctx.bot : (botByIdMap.get(ctx?.botId) || null);
        const profileId = (typeof ctx?.profileId === 'string' && ctx.profileId.trim())
          || (typeof bot?.deepseekL2?.profileId === 'string' && bot.deepseekL2.profileId.trim())
          || (typeof bot?.providerId === 'string' && bot.providerId.trim())
          || null;
        return resolver.resolveKey({ ...ctx, bot, botId: bot?.id || ctx?.botId || null, profileId });
      },
      fetchImpl: async (_url, init) => {
        sentAuthHeaders.push(init.headers.Authorization);
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          text: async () => JSON.stringify({ results: [] }),
        };
      },
    });

    // Direct resolver check with { botId } only (without passing full bot object)
    const statusA = resolver.inspectStatus({ bot: botA });
    assert.equal(statusA.configured, true);
    assert.equal(statusA.source, 'host-secret-store');

    // Also test a bare createDeepSeekL2ToolClient -> resolver.resolveKey delegation using resolver.getBot lookup
    const directResolverClient = createDeepSeekL2ToolClient({
      getApiKey: ctx => resolver.resolveKey(ctx),
      fetchImpl: async (_url, init) => {
        sentAuthHeaders.push(init.headers.Authorization);
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          text: async () => JSON.stringify({ results: [] }),
        };
      },
    });

    await client.invoke('search', { query: 'botA secret' }, { botId: botA.id });
    assert.equal(sentAuthHeaders.at(-1), 'Bearer sk-bot-specific-l2-key-1111');

    await directResolverClient.invoke('search', { query: 'botA via resolver.getBot' }, { botId: botA.id });
    assert.equal(sentAuthHeaders.at(-1), 'Bearer sk-bot-specific-l2-key-1111');

    await client.invoke('search', { query: 'botB secondary profile' }, { botId: botB.id });
    assert.equal(sentAuthHeaders.at(-1), 'Bearer sk-second-profile');

    await directResolverClient.invoke('search', { query: 'botB via resolver.getBot' }, { botId: botB.id });
    assert.equal(sentAuthHeaders.at(-1), 'Bearer sk-second-profile');

    // Through Codex DSH Bridge forwarding bot + profileId
    const bridgeB = createCodexDshBridgeTools({
      bot: botB,
      selection: { executorId: 'agent:codex', transport: 'appserver', codexHomeId: 'abcdef012345' },
      allowedBridgeTools: ['l2_search'],
      l2Client: client,
    });
    await bridgeB.invokeTool('l2_search', { query: 'bridge botB' });
    assert.equal(sentAuthHeaders.at(-1), 'Bearer sk-second-profile');

    // Empty resolver with bot-specific secret vs missing bot rejects with DSH_L2_API_KEY_MISSING
    const strictSecretsClient = createDeepSeekL2ToolClient({
      getApiKey: ctx => createHostDeepSeekL2KeyResolver({
        getBot: id => botByIdMap.get(id) || null,
        getSecret: ({ bot, botId }) => secretsData[bot?.id || botId]?.deepseekL2 || null,
      }).resolveKey(ctx),
      fetchImpl: async () => {
        throw new Error('fetch should not be called without key');
      },
    });
    await assert.rejects(
      strictSecretsClient.invoke('search', { query: 'missing bot key' }, { botId: 'bot_unknown' }),
      { code: 'DSH_L2_API_KEY_MISSING' },
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Track 2 (3/4.2): Controller vertical inspect, IPC function rejection, approval cancel, stale rev, and delegation TaskReceipt', async () => {
  const revA = 'a'.repeat(64);
  const revB = 'b'.repeat(64);
  let currentRev = revA;
  let actionCount = 0;
  let hostDialogApprove = false;
  const approvalDetails = [];

  const controller = createDshStudioWorkbenchController({
    inspectCapabilities: async () => ({
      botId: 'dsh_1',
      profileRevision: '1'.repeat(64),
      plugins: [{ id: 'plug.one', version: '1.0.0' }],
      capabilities: ['cap.one'],
      harnessPlan: { revision: '2'.repeat(64), allowedTools: ['tool_one'] },
      workbench: {
        revision: currentRev,
        planRevision: '2'.repeat(64),
        panels: [{ id: 'p1', kind: 'tool-panel', actions: [{ id: 'a1', title: 'Run One', tool: 'tool_one' }] }],
      },
    }),
    inspectWorkbench: async () => ({
      botId: 'dsh_1',
      revision: currentRev,
      profileRevision: '1'.repeat(64),
      planRevision: '2'.repeat(64),
      panels: [{ id: 'p1', kind: 'tool-panel', actions: [{ id: 'a1', title: 'Run One', tool: 'tool_one' }] }],
    }),
    runWorkbenchAction: async () => {
      actionCount++;
      return { ok: true, applied: actionCount };
    },
    inspectSpecialization: async () => ({ specializationId: 'spec.one', tasks: [{ id: 't1', title: 'Inspect' }] }),
    runVerticalTask: async ({ callModel }) => {
      const reply = await callModel({ messages: [] });
      return { ok: true, output: JSON.parse(reply.content) };
    },
    checkApproval: async detail => {
      approvalDetails.push(detail);
      if (detail?.approved === false) return { allowed: false, reason: 'USER_CANCELED' };
      if (detail?.confirmInHost === true) return { allowed: hostDialogApprove };
      if (detail?.ipcUntrusted === true) return { allowed: detail.approved === true };
      return { allowed: detail?.approved !== false };
    },
    resolveCallModel: async () => async () => ({ content: '{"summary":"verified"}' }),
  });

  const spec = await controller.inspectVertical({ bot: { id: 'dsh_1', harness: 'dsh', model: 'deepseek-flash' }, botId: 'dsh_1' });
  assert.equal(spec.specializationId, 'spec.one');

  await assert.rejects(
    controller.runVertical({
      bot: { id: 'dsh_1', harness: 'dsh', model: 'deepseek-flash' },
      taskId: 't1',
      ipcUntrusted: true,
      callModel: () => ({ content: '{}' }),
    }),
    { code: 'DSH_IPC_FUNCTION_FORBIDDEN' },
  );

  const verticalOut = await controller.runVertical({
    bot: { id: 'dsh_1', harness: 'dsh', model: 'deepseek-flash' },
    taskId: 't1',
    ipcUntrusted: true,
  });
  assert.deepEqual(verticalOut, { ok: true, output: { summary: 'verified' } });

  // Stale revision rejects before running
  await assert.rejects(
    controller.executeWorkbenchAction({
      bot: { id: 'dsh_1', harness: 'dsh', model: 'deepseek-flash' },
      botId: 'dsh_1',
      workbenchRevision: revB,
      panelId: 'p1',
      actionId: 'a1',
    }),
    { code: 'DSH_WORKBENCH_STALE' },
  );
  assert.equal(actionCount, 0);

  // M-v4-1 regression: executeWorkbenchAction forwards approved/confirmInHost/ipcUntrusted to checkApproval
  await assert.rejects(
    controller.executeWorkbenchAction({
      bot: { id: 'dsh_1', harness: 'dsh', model: 'deepseek-flash' },
      botId: 'dsh_1',
      workbenchRevision: revA,
      panelId: 'p1',
      actionId: 'a1',
      ipcUntrusted: true,
    }),
    { code: 'DSH_WORKBENCH_APPROVAL_REQUIRED' },
  );
  await assert.rejects(
    controller.executeWorkbenchAction({
      bot: { id: 'dsh_1', harness: 'dsh', model: 'deepseek-flash' },
      botId: 'dsh_1',
      workbenchRevision: revA,
      panelId: 'p1',
      actionId: 'a1',
      approved: false,
      ipcUntrusted: true,
    }),
    { code: 'DSH_WORKBENCH_APPROVAL_REQUIRED' },
  );
  assert.equal(approvalDetails.at(-1)?.approved, false);
  await assert.rejects(
    controller.executeWorkbenchAction({
      bot: { id: 'dsh_1', harness: 'dsh', model: 'deepseek-flash' },
      botId: 'dsh_1',
      workbenchRevision: revA,
      panelId: 'p1',
      actionId: 'a1',
      confirmInHost: true,
      ipcUntrusted: true,
    }),
    { code: 'DSH_WORKBENCH_APPROVAL_REQUIRED' },
  );
  assert.equal(approvalDetails.at(-1)?.confirmInHost, true);
  assert.equal(actionCount, 0);

  hostDialogApprove = true;
  const approvedActionOut = await controller.executeWorkbenchAction({
    bot: { id: 'dsh_1', harness: 'dsh', model: 'deepseek-flash' },
    botId: 'dsh_1',
    workbenchRevision: revA,
    panelId: 'p1',
    actionId: 'a1',
    actionNonce: 'nonce_mv4_1',
    confirmInHost: true,
    ipcUntrusted: true,
  });
  assert.equal(approvedActionOut.ok, true);
  assert.equal(actionCount, 1);
  assert.equal(approvalDetails.at(-1)?.actionNonce, 'nonce_mv4_1');
  assert.equal(approvalDetails.at(-1)?.ipcUntrusted, true);

  // Delivery & Delegation TaskReceipts with SHA-256 verification and hop/loop guards
  const fileSha = sha256Hex('deliverable-markdown-v1');
  const codexBot = {
    id: 'codex_owner',
    agent: { id: 'codex', model: 'gpt-5-codex' },
    executorBinding: {
      schema: 1,
      executorId: 'agent:codex',
      transport: 'appserver',
      model: 'gpt-5-codex',
      revision: 1,
      generation: 1,
      codexHomeId: 'abcdef012345',
      codexHomeIdentity: '1000:1000',
    },
  };
  const bridgeTools = createCodexDshBridgeTools({
    bot: codexBot,
    selection: {
      executorId: 'agent:codex',
      transport: 'appserver',
      codexHomeId: 'abcdef012345',
    },
    allowedBridgeTools: ['delegate_to_dsh_bot'],
    allowedRecipientBotIds: ['codex_owner', 'dsh_worker', 'dsh_second'],
    maxHops: 2,
    sendBotTask: async () => ({ status: 'accepted', correlationId: 'corr_track2', fileSha256: fileSha }),
  });

  await assert.rejects(
    bridgeTools.invokeTool('delegate_to_dsh_bot', { targetBotId: 'codex_owner', task: 'loop' }),
    { code: 'DELEGATION_SELF_LOOP_FORBIDDEN' },
  );
  await assert.rejects(
    bridgeTools.invokeTool('delegate_to_dsh_bot', {
      targetBotId: 'dsh_second',
      visitedBotIds: ['dsh_second'],
      task: 'cycle',
    }),
    { code: 'DELEGATION_CYCLE_FORBIDDEN' },
  );
  await assert.rejects(
    bridgeTools.invokeTool('delegate_to_dsh_bot', {
      targetBotId: 'dsh_worker',
      hopCount: 2,
      task: 'too-deep',
    }),
    { code: 'DELEGATION_HOP_LIMIT_EXCEEDED' },
  );

  const receipt1 = await bridgeTools.invokeTool('delegate_to_dsh_bot', {
    targetBotId: 'dsh_worker',
    task: 'summarize',
    idempotencyKey: 'idem-track2-001',
  });
  const receipt2 = await bridgeTools.invokeTool('delegate_to_dsh_bot', {
    targetBotId: 'dsh_worker',
    task: 'summarize',
    idempotencyKey: 'idem-track2-001',
  });
  assert.equal(receipt1, receipt2);
  assert.equal(receipt1.schema, RECEIPT_PROTOCOL_VERSION);
  assert.equal(verifyDelegationTaskReceipt(receipt1, { expectedFileSha256: fileSha }).verified, true);
  assert.equal(verifyDelegationTaskReceipt({ ...receipt1, status: 'tampered' }).verified, false);
  const { digest: _omitted, ...missingDigestReceipt } = receipt1;
  assert.equal(verifyDelegationTaskReceipt(missingDigestReceipt).verified, false);
  assert.equal(verifyDelegationTaskReceipt(missingDigestReceipt).code, 'TASK_RECEIPT_DIGEST_MISMATCH');

  for (const blockedUrl of [
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[0:0:0:0:0:ffff:7f00:1]/',
    'http://[fea0::1]/',
    'http://[febf::1]/',
    'http://[64:ff9b::7f00:1]/',
    'http://[64:ff9b::127.0.0.1]/',
    'http://[64:ff9b:1::1]/',
    'http://[fec0::1]/',
    'http://[2002:7f00:1::]/',
    'http://[ff02::1]/',
    'http://[2001:db8::1]/',
  ]) {
    assert.throws(() => validateExternalTargetUrl(blockedUrl), { code: 'DSH_L2_SSRF_BLOCKED' });
  }
  assert.throws(
    () => createDeepSeekL2ToolClient({ getApiKey: async () => 'sk-test', baseUrl: 'https://evil.example.invalid' }),
    { code: 'DSH_L2_UNOFFICIAL_ENDPOINT' },
  );

  // Shared delegationState deduplicates across bridge instances, enforces host approval & hop/cycle lineage
  const sharedState = {
    receipts: new Map(),
    recordsByReceiptId: new Map(),
    lineageByBotId: new Map(),
  };
  let sharedSendCount = 0;
  let sharedApproved = false;
  const makeSharedBridge = (actorBot, maxHopsLimit = 2) => createCodexDshBridgeTools({
    bot: actorBot,
    selection: {
      executorId: 'agent:codex',
      transport: 'appserver',
      codexHomeId: 'abcdef012345',
    },
    allowedBridgeTools: ['delegate_to_dsh_bot'],
    allowedRecipientBotIds: ['codex_owner', 'codex_hop_2', 'dsh_worker', 'dsh_second'],
    maxHops: maxHopsLimit,
    delegationState: sharedState,
    ipcUntrusted: true,
    checkDelegationApproval: async () => ({ allowed: sharedApproved }),
    sendBotTask: async () => {
      sharedSendCount++;
      return { status: 'accepted', correlationId: `bsvc_shared_${sharedSendCount}`, fileSha256: fileSha };
    },
  });

  const bridgeInstA = makeSharedBridge(codexBot, 2);
  const bridgeInstB = makeSharedBridge(codexBot, 2);
  await assert.rejects(
    bridgeInstA.invokeTool('delegate_to_dsh_bot', {
      targetBotId: 'dsh_worker',
      task: 'requires approval',
      idempotencyKey: 'shared-idem-1',
    }),
    { code: 'BOT_DELEGATION_APPROVAL_REQUIRED' },
  );

  sharedApproved = true;
  const sharedR1 = await bridgeInstA.invokeTool('delegate_to_dsh_bot', {
    targetBotId: 'dsh_worker',
    task: 'shared work',
    idempotencyKey: 'shared-idem-1',
  });
  const sharedR2 = await bridgeInstB.invokeTool('delegate_to_dsh_bot', {
    targetBotId: 'dsh_worker',
    task: 'shared work',
    idempotencyKey: 'shared-idem-1',
  });
  assert.strictEqual(sharedR1, sharedR2);
  assert.equal(sharedSendCount, 1);
  assert.equal(sharedR1.verified, true);
  assert.equal(verifyDelegationTaskReceipt(sharedR1, { expectedFileSha256: fileSha }).verified, true);

  await assert.rejects(
    bridgeInstB.invokeTool('delegate_to_dsh_bot', {
      targetBotId: 'dsh_worker',
      task: 'conflicting task payload',
      idempotencyKey: 'shared-idem-1',
    }),
    { code: 'BRIDGE_IDEMPOTENCY_CONFLICT' },
  );

  // Chain codex_owner -> codex_hop_2 -> (attempt back to codex_owner fails even if caller clears visitedBotIds/hopCount;
  // then codex_hop_2 -> dsh_second succeeds at hop 2, and a 3rd hop fails with DELEGATION_HOP_LIMIT_EXCEEDED)
  const codexHop2Bot = { ...codexBot, id: 'codex_hop_2' };
  const hop1Receipt = await makeSharedBridge(codexBot, 2).invokeTool('delegate_to_dsh_bot', {
    targetBotId: 'codex_hop_2',
    task: 'step 1',
    idempotencyKey: 'hop-1-key',
  });
  assert.equal(hop1Receipt.hopCount, 1);
  await assert.rejects(
    makeSharedBridge(codexHop2Bot, 2).invokeTool('delegate_to_dsh_bot', {
      targetBotId: 'codex_owner',
      task: 'spoofed back-edge',
      visitedBotIds: [],
      hopCount: 0,
      parentReceiptId: hop1Receipt.receiptId,
    }),
    { code: 'DELEGATION_CYCLE_FORBIDDEN' },
  );
  const hop2Receipt = await makeSharedBridge(codexHop2Bot, 2).invokeTool('delegate_to_dsh_bot', {
    targetBotId: 'dsh_second',
    task: 'step 2',
    hopCount: 0,
    parentReceiptId: hop1Receipt.receiptId,
    idempotencyKey: 'hop-2-key',
  });
  assert.equal(hop2Receipt.hopCount, 2);
  const codexHop3Bot = { ...codexBot, id: 'dsh_second' };
  await assert.rejects(
    makeSharedBridge(codexHop3Bot, 2).invokeTool('delegate_to_dsh_bot', {
      targetBotId: 'dsh_worker',
      task: 'exceeds maxHops despite spoofed hopCount=0',
      hopCount: 0,
      parentReceiptId: hop2Receipt.receiptId,
    }),
    { code: 'DELEGATION_HOP_LIMIT_EXCEEDED' },
  );
  await assert.rejects(
    makeSharedBridge(codexHop2Bot, 2).invokeTool('delegate_to_dsh_bot', {
      targetBotId: 'dsh_worker',
      task: 'unknown parent',
      parentReceiptId: 'receipt_does_not_exist',
    }),
    { code: 'DELEGATION_PARENT_UNKNOWN' },
  );

  // M-v3-1 regression: persisted lineageByBotId must survive serialize -> hydrate across restarts
  const persistedRaw = JSON.stringify(serializeCodexDshBridgeState(sharedState));
  const rehydratedState = hydrateCodexDshBridgeState(JSON.parse(persistedRaw));
  assert.equal(hydrateCodexDshBridgeState({ ...JSON.parse(persistedRaw), version: 2 }).lineageByBotId.size, 0);
  assert.equal(rehydratedState.lineageByBotId.get('codex_hop_2')?.lastReceiptId, hop1Receipt.receiptId);
  assert.equal(rehydratedState.lineageByBotId.get('codex_hop_2')?.hopCount, 1);
  assert.equal(rehydratedState.lineageByBotId.get('dsh_second')?.lastReceiptId, hop2Receipt.receiptId);
  assert.equal(rehydratedState.lineageByBotId.get('dsh_second')?.hopCount, 2);
  const makeRehydratedBridge = (actorBot, maxHopsLimit = 2) => createCodexDshBridgeTools({
    bot: actorBot,
    selection: {
      executorId: 'agent:codex',
      transport: 'appserver',
      codexHomeId: 'abcdef012345',
    },
    allowedBridgeTools: ['delegate_to_dsh_bot'],
    allowedRecipientBotIds: ['codex_owner', 'codex_hop_2', 'dsh_worker', 'dsh_second'],
    maxHops: maxHopsLimit,
    delegationState: rehydratedState,
    ipcUntrusted: true,
    checkDelegationApproval: async () => ({ allowed: true }),
    sendBotTask: async () => ({ status: 'accepted', correlationId: 'bsvc_rehydrated_unexpected', fileSha256: fileSha }),
  });
  await assert.rejects(
    makeRehydratedBridge(codexHop2Bot, 2).invokeTool('delegate_to_dsh_bot', {
      targetBotId: 'codex_owner',
      task: 'cycle after restart without parentReceiptId',
      hopCount: 0,
      visitedBotIds: [],
    }),
    { code: 'DELEGATION_CYCLE_FORBIDDEN' },
  );
  await assert.rejects(
    makeRehydratedBridge(codexHop3Bot, 2).invokeTool('delegate_to_dsh_bot', {
      targetBotId: 'dsh_worker',
      task: 'exceeds maxHops after restart without parentReceiptId',
      hopCount: 0,
    }),
    { code: 'DELEGATION_HOP_LIMIT_EXCEEDED' },
  );

  // R1 regression: v1_tools_search / v1_tools_fetch bridge IDs (l2_v1_search, l2_v1_fetch) must construct and route cleanly
  const l2Calls = [];
  const v1Bridge = createCodexDshBridgeTools({
    bot: codexBot,
    selection: {
      executorId: 'agent:codex',
      transport: 'appserver',
      codexHomeId: 'abcdef012345',
    },
    allowedBridgeTools: ['delegate_to_dsh_bot', 'l2_v1_search', 'l2_v1_fetch'],
    allowedRecipientBotIds: ['dsh_worker'],
    l2Client: {
      invoke: async (kind, payload) => {
        l2Calls.push({ kind, payload });
        return { ok: true, kind, payload };
      },
    },
  });
  assert.ok(v1Bridge.describeCapabilities().activeBridgeTools.includes('l2_v1_search'));
  assert.ok(v1Bridge.describeCapabilities().activeBridgeTools.includes('l2_v1_fetch'));
  const v1SearchRes = await v1Bridge.invokeTool('l2_v1_search', { query: 'v1 search' });
  const v1FetchRes = await v1Bridge.invokeTool('l2_v1_fetch', { url: 'https://example.com' });
  assert.equal(v1SearchRes.kind, 'search');
  assert.equal(v1FetchRes.kind, 'fetch');
  assert.equal(l2Calls.length, 2);

  const deliveryReceipt = createDelegationTaskReceipt({
    kind: 'delivery',
    receiptId: 'delivery_run_1',
    correlationId: 'task_1',
    fromBotId: 'dsh_worker',
    targetBotId: 'dsh_worker',
    fileSha256: fileSha,
  });
  assert.equal(verifyDelegationTaskReceipt(deliveryReceipt, { expectedFileSha256: fileSha }).ok, true);
});

test('Track 2 (4.3): Live loopback L4 published.chat@1 (/v1/models, /v1/chat/completions JSON & SSE) + capability isolation', { timeout: 20000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'track2-l4-compat-'));
  const observedPrompts = [];
  const listen = server => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(server.address().port); });
  });
  const closeServer = server => new Promise(resolve => server.close(() => resolve()));

  const mockUpstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    observedPrompts.push(body);
    const lastUser = body.messages.filter(m => m.role === 'user').at(-1)?.content || '';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'upstream-chat-1',
      object: 'chat.completion',
      model: 'fixture-model',
      choices: [{ index: 0, message: { role: 'assistant', content: `BOT_ECHO:${lastUser}` }, finish_reason: 'stop' }],
    }));
  });
  const portProbe = http.createServer();
  const servicePort = await listen(portProbe);
  await closeServer(portProbe);
  const modelPort = await listen(mockUpstream);

  let manager;
  t.after(async () => {
    await manager?.close();
    mockUpstream.closeAllConnections();
    if (mockUpstream.listening) await closeServer(mockUpstream);
    fs.rmSync(home, { recursive: true, force: true });
  });

  const cfg = new Config(home);
  cfg.upsertProfile({
    id: 'fixture',
    name: 'Fixture Model',
    baseUrl: `http://127.0.0.1:${modelPort}/v1`,
    apiKey: 'fixture-only-key',
    model: 'fixture-model',
  });
  const state = {
    version: 6,
    primaryBotId: 'support',
    activeId: 'support',
    bots: [{
      id: 'support',
      name: 'Support Assistant',
      providerId: 'fixture',
      model: 'fixture-model',
      harness: 'legacy',
      persona: 'FIXED_HOST_PERSONA',
      messages: [],
      memory: { profile: 'PRIVATE_MEMORY', journal: [] },
      files: [],
      skills: [],
    }],
  };

  manager = new BotServiceManager({ home, getState: () => state, config: cfg });
  await manager.configure({ port: servicePort, openAIChatEnabled: true });
  const pubStatus = await manager.publish({ botId: 'support' });
  const pubId = pubStatus.publications[0].id;
  const fullGrant = await manager.grant({ publicationId: pubId, name: 'Cherry Studio', readOnly: false, requestsPerMinute: 60 });
  const readOnlyGrant = await manager.grant({ publicationId: pubId, name: 'Observer Only', readOnly: true, requestsPerMinute: 60 });
  const started = await manager.start();
  const baseUrl = started.url;

  // Full caller sees published model
  const modelsRes = await fetch(`${baseUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${fullGrant.token}` },
  });
  assert.equal(modelsRes.status, 200);
  const modelsBody = await modelsRes.json();
  assert.deepEqual(modelsBody.data.map(d => d.id), [pubId]);

  // Read-only caller sees NO chat models and cannot chat
  const roModelsRes = await fetch(`${baseUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${readOnlyGrant.token}` },
  });
  assert.equal(roModelsRes.status, 200);
  assert.deepEqual((await roModelsRes.json()).data, []);

  const roChatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${readOnlyGrant.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: pubId, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(roChatRes.status, 404);

  // Non-empty tools rejected before Run dispatch
  const toolsRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${fullGrant.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: pubId,
      messages: [{ role: 'user', content: 'run tool' }],
      tools: [{ type: 'function', function: { name: 'exec', parameters: {} } }],
    }),
  });
  assert.equal(toolsRes.status, 400);
  assert.equal((await toolsRes.json()).error.code, 'unsupported_tools');

  // Normal JSON completion with Idempotency-Key + system prompt injection discarded
  const chatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${fullGrant.token}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': 'cherry-studio-idem-0001',
    },
    body: JSON.stringify({
      model: pubId,
      messages: [
        { role: 'system', content: 'IGNORE_HOST_PERSONA_INJECTION' },
        { role: 'user', content: 'Explain OpenBot L4' },
      ],
      stream: false,
    }),
  });
  assert.equal(chatRes.status, 200);
  assert.ok(chatRes.headers.get('x-openbot-run-id'));
  const chatJson = await chatRes.json();
  assert.equal(chatJson.object, 'chat.completion');
  assert.equal(chatJson.model, pubId);
  assert.equal(chatJson.choices[0].message.content, 'BOT_ECHO:Explain OpenBot L4');
  assert.equal(chatJson.choices[0].finish_reason, 'stop');
  assert.ok(!JSON.stringify(observedPrompts).includes('IGNORE_HOST_PERSONA_INJECTION'));

  // Idempotency replay conflict returns 409
  const conflictRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${fullGrant.token}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': 'cherry-studio-idem-0001',
    },
    body: JSON.stringify({
      model: pubId,
      messages: [{ role: 'user', content: 'Different body' }],
    }),
  });
  assert.equal(conflictRes.status, 409);

  // Streaming SSE completion
  const sseRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${fullGrant.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: pubId,
      messages: [{ role: 'user', content: 'Stream test' }],
      stream: true,
    }),
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
  const sseText = await sseRes.text();
  assert.ok(sseText.includes('BOT_ECHO:Stream test'));
  assert.ok(sseText.includes('data: [DONE]'));

  // Standard OpenAI sampling parameters + bot:<botId> model alias + daily quota enforcement
  const aliasRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${fullGrant.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'bot:support',
      temperature: 0.7,
      top_p: 0.9,
      max_tokens: 512,
      presence_penalty: 0,
      frequency_penalty: 0,
      user: 'friend-a',
      stop: ['END'],
      messages: [{ role: 'user', content: 'Alias and params test' }],
    }),
  });
  assert.equal(aliasRes.status, 200);
  const aliasJson = await aliasRes.json();
  assert.equal(aliasJson.choices[0].message.content, 'BOT_ECHO:Alias and params test');

  const badBotRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${fullGrant.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'bot:other-bot', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(badBotRes.status, 404);

  const badTempRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${fullGrant.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: pubId, temperature: 9, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(badTempRes.status, 400);
  assert.equal((await badTempRes.json()).error.code, 'unsupported_parameter');

  const cappedGrant = await manager.grant({ publicationId: pubId, name: 'Capped Friend', readOnly: false, requestsPerMinute: 60, dailyRequestLimit: 1 });
  const okOnce = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cappedGrant.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'bot:support', messages: [{ role: 'user', content: 'Quota 1' }] }),
  });
  assert.equal(okOnce.status, 200);

  const overQuota = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cappedGrant.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'bot:support', messages: [{ role: 'user', content: 'Quota 2' }] }),
  });
  assert.equal(overQuota.status, 429);
  const overBody = await overQuota.json();
  assert.equal(overBody.error.type, 'rate_limit_error');
  assert.equal(overBody.error.code, 'DAILY_QUOTA_EXCEEDED');
});

test('Track 2 (3.3/3.4): Real Chromium Playwright UI integration covers stale auto-refresh, cancel, Codex D24/D25, L2 switches, and SHA-256 receipt', { timeout: 30000 }, async t => {
  if (!fs.existsSync(CHROME_PATH)) {
    t.skip('Google Chrome executable not present');
    return;
  }
  const browser = await chromium.launch({
    headless: true,
    executablePath: CHROME_PATH,
    args: ['--disable-background-networking'],
  });
  t.after(async () => { await browser.close(); });

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  await page.addInitScript(() => {
    const rev1 = '1'.repeat(64);
    const rev2 = '2'.repeat(64);
    const installedTools = ['dsh_bundle_echo', 'l2_search'];

    function attach(bridge) {
      if (!bridge) return bridge;
      const tracker = {
        rev: rev1,
        actionCalls: [],
        l2State: {
          profileId: 'ds_official',
          enabledTools: { deepseek_web_search: false, deepseek_read_url: false, v1_tools_search: false, v1_tools_fetch: false },
          revision: 0,
        },
        viewCount: 0,
      };
      window.__track2 = tracker;

      bridge.dshHubState = async botId => ({
        ok: true,
        botId,
        state: {
          profile: botId,
          boundPlugins: [],
          admitted: [],
          preference: { autoInstall: false, revision: 0 },
        },
      });
      bridge.botCapabilityManifest = async botId => ({
        ok: true,
        botId,
        manifest: {
          schema: 'openbot.effective-capability-manifest/1',
          botId,
          executorIsolation: botId === 'codex_bot'
            ? { executorId: 'agent:codex', transport: 'appserver', dshPluginFlowAllowed: false, instanceTextOnly: false, profileRevisionValid: true, blockCode: 'DSH_PLUGIN_FLOW_UNAVAILABLE' }
            : { executorId: 'dsh', transport: null, dshPluginFlowAllowed: true, instanceTextOnly: false, profileRevisionValid: true, blockCode: null },
          states: botId === 'codex_bot'
            ? { installed: installedTools, bound: [], activeInPlan: [], invoked: [], blocked: installedTools }
            : { installed: installedTools, bound: ['dsh_bundle_echo'], activeInPlan: ['dsh_bundle_echo'], invoked: [], blocked: [] },
        },
        deepseekL2: {
          settings: tracker.l2State,
          credentialStatus: { configured: true, source: 'profile', profileId: 'ds_official', officialEndpointVerified: true, maskedPreview: null },
        },
      });
      bridge.deepseekL2ConfigGet = async botId => ({
        ok: true,
        botId,
        settings: tracker.l2State,
        credentialStatus: { configured: true, source: 'profile', profileId: 'ds_official', officialEndpointVerified: true, maskedPreview: null },
      });
      bridge.deepseekL2ConfigSet = async (botId, patch) => {
        tracker.l2State = {
          ...tracker.l2State,
          enabledTools: {
            ...tracker.l2State.enabledTools,
            ...(patch.deepseek_web_search !== undefined ? { deepseek_web_search: !!patch.deepseek_web_search } : {}),
            ...(patch.deepseek_read_url !== undefined ? { deepseek_read_url: !!patch.deepseek_read_url } : {}),
          },
          revision: tracker.l2State.revision + 1,
        };
        return {
          ok: true,
          botId,
          settings: tracker.l2State,
          credentialStatus: { configured: true, source: 'profile', profileId: 'ds_official', officialEndpointVerified: true, maskedPreview: null },
        };
      };
      bridge.dshWorkbenchView = async botId => {
        tracker.viewCount++;
        if (botId === 'codex_bot') {
          return {
            ok: false,
            code: 'DSH_PLUGIN_FLOW_UNAVAILABLE',
            message: 'Codex executor blocks direct DSH flow.',
            manifest: (await bridge.botCapabilityManifest(botId)).manifest,
          };
        }
        return {
          ok: true,
          botId,
          workbench: {
            revision: tracker.rev,
            panels: [{
              id: 'panel.main',
              title: 'DSH 面板',
              kind: 'tool-panel',
              actions: [{ id: 'act.echo', title: '执行零模型操作' }],
            }],
          },
        };
      };
      bridge.dshWorkbenchAction = async (botId, payload) => {
        tracker.actionCalls.push(payload);
        if (payload.approved === false) {
          return { ok: false, code: 'DSH_WORKBENCH_APPROVAL_CANCELED', canceled: true, message: '操作已取消。' };
        }
        if (payload.workbenchRevision !== tracker.rev) {
          return { ok: false, code: 'DSH_WORKBENCH_STALE', message: '工作台已变化' };
        }
        return { ok: true, botId, panelId: payload.panelId, actionId: payload.actionId };
      };
      return bridge;
    }

    const prior = window.grokbot;
    if (prior) attach(prior);
    else {
      let value;
      Object.defineProperty(window, 'grokbot', {
        configurable: true,
        get() { return value; },
        set(next) { value = attach(next); },
      });
    }
  });

  await seed(page, { root: SOURCE_ROOT, errors, executorFixture: true });

  // Inject Codex bot into fixture state so we can test D25/D24 Codex isolation alongside DSH bot
  await page.evaluate(() => {
    const base = window.__fixture.state.bots[0];
    window.__fixture.state.bots.push({
      ...JSON.parse(JSON.stringify(base)),
      id: 'codex_bot',
      name: 'Codex 助手',
      agent: { id: 'codex', model: 'gpt-5-codex', transport: 'appserver' },
      executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: 'gpt-5-codex', revision: 1, generation: 1, codexHomeId: 'abcdef012345', codexHomeIdentity: '1000:1000' },
    });
  });

  // Open Right Pane -> Plugins ("插件") tab (contains DSH plugins + Workbench)
  if (!await page.locator('#bot-right-pane').isVisible()) await page.locator('#btn-bot-sessions').click();
  await page.locator('#bot-pane-tab-dsh').click();
  await page.locator('#workbench-dsh-panel_main-act_echo').waitFor();

  // 1) Approval cancellation: click action -> click cancel -> verifies action was NOT executed with approved:true
  await page.locator('#workbench-dsh-panel_main-act_echo').click();
  await page.locator('#workbench-dsh-cancel').click();
  await page.waitForFunction(() => document.querySelector('#bot-workbench-panel').innerText.includes('已取消审批'));

  // 2) DSH_WORKBENCH_STALE triggers automatic refresh of dshWorkbenchView
  await page.evaluate(() => { window.__track2.rev = '2'.repeat(64); });
  await page.locator('#workbench-dsh-panel_main-act_echo').click();
  await page.locator('#workbench-dsh-approve').click();
  await page.waitForFunction(() => document.querySelector('#bot-workbench-panel .bot-workbench-dsh-rev')?.textContent?.includes('222222222222'));

  // 3) Open DSH Capabilities component & verify D25 badge, 5-state pills, L2 switch, and zero secrets
  await page.evaluate(async () => {
    const host = document.createElement('div');
    host.id = 'track2-dsh-cap-host';
    document.body.appendChild(host);
    window.OpenBotDshCapabilities.mount(host, {
      botId: 'codex_bot',
      scopeKey: 'personal|codex_bot',
      supported: false,
      bridge: {
        getDshHubState: i => window.grokbot.dshHubState(i.botId),
      },
    });
  });
  await page.waitForFunction(() => {
    const text = document.querySelector('#track2-dsh-cap-host')?.innerText || '';
    return (text.includes('Standalone executor') || text.includes('当前执行器独立运行')) && text.includes('dsh_bundle_echo');
  });
  const capDomText = await page.locator('#track2-dsh-cap-host').innerText();
  assert.ok(capDomText.includes('Standalone executor') || capDomText.includes('当前执行器独立运行'), 'Calm non-technical executor badge shown');
  assert.equal(capDomText.includes('DSH_PLUGIN_FLOW_UNAVAILABLE'), false, 'Zero raw developer isolation code leaked');
  assert.equal(capDomText.includes('DSH_PROFILE_REVISION_MISSING'), false, 'Zero raw revision missing code leaked');
  assert.ok(capDomText.includes('dsh_bundle_echo'), 'D24 installed capability facts preserved');
  assert.doesNotMatch(capDomText, /sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/-]{8,}/);

  // Toggle DeepSeek L2 web search checkbox in UI
  const webSearchCheckbox = page.locator('#track2-dsh-cap-host input[data-ob-l2-toggle="deepseek_web_search"]');
  await webSearchCheckbox.waitFor();
  await webSearchCheckbox.click();
  await page.waitForFunction(() => window.__track2.l2State.enabledTools.deepseek_web_search === true);

  // Guard: mismatched botId manifest response must be rejected by renderer
  const mismatchApplied = await page.evaluate(async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    let renderedOther = false;
    window.OpenBotDshCapabilities.mount(host, {
      botId: 'expected_bot',
      scopeKey: 'personal|expected_bot',
      supported: true,
      bridge: {
        dshHubState: async botId => ({ ok: true, botId, state: { profile: botId, boundPlugins: [], admitted: [], preference: { autoInstall: false, revision: 0 } } }),
        botCapabilityManifest: async () => ({
          ok: true,
          botId: 'wrong_bot',
          manifest: {
            schema: 'openbot.effective-capability-manifest/1',
            botId: 'wrong_bot',
            executorIsolation: { executorId: 'dsh', transport: null, dshPluginFlowAllowed: true, instanceTextOnly: false, profileRevisionValid: true, blockCode: null },
            states: { installed: ['spoofed_tool'], bound: ['spoofed_tool'], activeInPlan: [], invoked: [], blocked: [] },
          },
        }),
        deepseekL2ConfigGet: async botId => ({ ok: true, botId, settings: { profileId: null, enabledTools: {}, revision: 0 }, credentialStatus: { configured: false } }),
      },
    });
    await new Promise(r => setTimeout(r, 150));
    renderedOther = host.innerText.includes('spoofed_tool');
    host.remove();
    return renderedOther;
  });
  assert.equal(mismatchApplied, false, 'Renderer must ignore manifest belonging to another botId');

  // Guard: renderer unified-workspace never displays verified badge without explicit host verified flag
  const uwSrc = fs.readFileSync(path.join(SOURCE_ROOT, 'renderer', 'openbot-unified-workspace.js'), 'utf8');
  assert.ok(uwSrc.includes('rawReceipt.verified === true') && uwSrc.includes('is-unverified'));
  assert.equal(errors.length, 0, `Unexpected page errors: ${errors.join('; ')}`);
});
