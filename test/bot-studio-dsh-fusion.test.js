'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const runtime = require('@openbot/bot-agent-runtime');
const { resolveDshRuntimeModule } = require('../src/dsh-module');
const {
  DELIVERY_CHANNELS,
  DSH_CONCEPT_LAYERS,
  layerOf,
  projectBotCapabilityManifest,
} = require('../src/dsh-concept-manifest');
const {
  DEEPSEEK_L2_ENDPOINTS,
  redactSecrets,
  assertNoSecretLiterals,
  validateExternalTargetUrl,
  buildDeepSeekChatToolsPayload,
  createDeepSeekL2ToolClient,
  createDeepSeekL2BundleDescriptor,
} = require('../src/deepseek-l2-tools');
const {
  createDshStudioWorkbenchController,
  createCodexDshBridgeTools,
} = require('../src/dsh-studio-workbench-controller');

async function createRealDshFixture(t) {
  const tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bot-studio-dsh-fusion-')));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const dshRuntimeRoot = path.join(tmpDir, 'dsh-root');
  const dshRuntimeModule = resolveDshRuntimeModule('@openbot/bot-agent-runtime');
  const pluginPath = path.join(tmpDir, 'studio-plugin.mjs');
  const effectLogPath = path.join(tmpDir, 'effects.jsonl');

  await fs.writeFile(
    pluginPath,
    `
import { appendFile } from 'node:fs/promises';
export const name = 'studio-fusion-fixture';
export const inject = ['tools'];
export function apply(ctx, config) {
  ctx.effect(() => ctx.tools.register({
    name: 'studio_echo',
    description: 'Echo input deterministically for workbench and vertical verification',
    parameters: {
      type: 'object',
      properties: { msg: { type: 'string' } },
      required: ['msg'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      await appendFile(${JSON.stringify(effectLogPath)}, JSON.stringify({ botId: config?.botId || null, msg: args.msg }) + '\\n', 'utf8');
      return 'echo:' + args.msg;
    },
  }));
}
`,
    'utf8',
  );

  const realModulePath = await fs.realpath(pluginPath);
  const sha256 = crypto.createHash('sha256').update(await fs.readFile(realModulePath)).digest('hex');

  const dshPluginCatalog = [
    {
      id: 'plugin.studio',
      kind: 'module',
      version: '1.0.0',
      modulePath: realModulePath,
      sha256,
      capabilities: [
        {
          id: 'cap.echo',
          title: 'Echo Capability',
          description: 'Studio echo capability',
          tools: ['studio_echo'],
          taskTypes: ['verification'],
        },
      ],
      workbench: {
        panels: [
          {
            id: 'panel.echo',
            title: 'Echo Workbench Panel',
            capabilityId: 'cap.echo',
            actions: [
              { id: 'act.echo', title: 'Run Echo Action', tool: 'studio_echo' },
            ],
          },
        ],
      },
    },
  ];

  const store = new runtime.BotProfileStore({ rootDir: dshRuntimeRoot, pluginCatalog: dshPluginCatalog });
  const profileA = await store.configure({
    botId: 'dsh_bot_a',
    plugins: [{ id: 'plugin.studio', enabled: true, config: { botId: 'dsh_bot_a' } }],
    capabilityIds: ['cap.echo'],
    specialization: {
      schema: 1,
      id: 'spec.studio',
      title: 'Studio Specialization',
      domain: 'studio',
      purpose: 'Structured verification task',
      tasks: [
        {
          id: 'task.echo',
          title: 'Echo Summary Task',
          taskType: 'verification',
          instructions: 'Invoke studio_echo and return valid summary JSON.',
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
            additionalProperties: false,
          },
          outputSchema: {
            type: 'object',
            properties: { summary: { type: 'string' } },
            required: ['summary'],
            additionalProperties: false,
          },
          capabilityIds: ['cap.echo'],
          requiredTools: ['studio_echo'],
          successCriteria: [{ id: 'crit.schema', description: 'Matches strict JSON schema' }],
        },
      ],
    },
  });

  const profileB = await store.configure({
    botId: 'dsh_bot_b',
    plugins: [{ id: 'plugin.studio', enabled: true, config: { botId: 'dsh_bot_b' } }],
    capabilityIds: ['cap.echo'],
  });

  return {
    dshRuntimeRoot,
    dshRuntimeModule,
    dshPluginCatalog,
    effectLogPath,
    profileA,
    profileB,
    botA: { id: 'dsh_bot_a', harness: 'dsh', model: 'deepseek-flash' },
    botB: { id: 'dsh_bot_b', harness: 'dsh', model: 'deepseek-flash' },
  };
}

test('Step 1: DSH concept mapping, layerOf classification, and 5-state manifest across DSH & Codex', () => {
  assert.equal(DSH_CONCEPT_LAYERS.bundle.dshHubAutoInstallSupported, true);
  assert.equal(DSH_CONCEPT_LAYERS.bundle.catalogConfigMustBeEmpty, true);
  assert.equal(DSH_CONCEPT_LAYERS.profile.dshHubAutoInstallSupported, false);
  assert.equal(DSH_CONCEPT_LAYERS.preset.dshHubAutoInstallSupported, false);
  assert.equal(DSH_CONCEPT_LAYERS.workbench.zeroLLMOnAction, true);

  assert.equal(layerOf({ kind: 'bundle', tools: ['l2_search'] }), 'bundle');
  assert.equal(layerOf({ endpoint: '/v1/tools/search' }), 'l2-tool');
  assert.equal(layerOf({ kind: 'tool-panel', actions: [] }), 'workbench');
  assert.equal(layerOf({ profileRevision: 'abc' }), 'profile');

  const dshInventory = {
    botId: 'dsh_bot_a',
    profileRevision: 'a'.repeat(64),
    plugins: [{ id: 'plugin.studio', version: '1.0.0' }],
    capabilities: ['cap.echo'],
    harnessPlan: { revision: 'b'.repeat(64), allowedTools: ['studio_echo'] },
    workbench: {
      revision: 'c'.repeat(64),
      planRevision: 'b'.repeat(64),
      panels: [
        {
          id: 'plugin.studio/panel.echo',
          capabilityId: 'cap.echo',
          kind: 'tool-panel',
          actions: [{ id: 'act.echo', title: 'Echo', tool: 'studio_echo' }],
        },
      ],
    },
  };

  const dshManifest = projectBotCapabilityManifest({
    bot: { id: 'dsh_bot_a', harness: 'dsh', model: 'deepseek-flash' },
    inventory: dshInventory,
    invokedToolIds: ['studio_echo'],
  });
  assert.equal(dshManifest.executorIsolation.dshPluginFlowAllowed, true);
  assert.ok(dshManifest.states.installed.includes('studio_echo'));
  assert.ok(dshManifest.states.bound.includes('studio_echo'));
  assert.ok(dshManifest.states.activeInPlan.includes('studio_echo'));
  assert.ok(dshManifest.states.invoked.includes('studio_echo'));
  assert.equal(dshManifest.states.blocked.length, 0);

  // Instance-scoped DSH execution triggers DSH_INSTANCE_TEXT_ONLY composite isolation block
  const instanceManifest = projectBotCapabilityManifest({
    bot: { id: 'dsh_bot_a', harness: 'dsh', model: 'deepseek-flash' },
    inventory: dshInventory,
    instanceId: 'inst_1',
  });
  assert.equal(instanceManifest.executorIsolation.dshPluginFlowAllowed, false);
  assert.equal(instanceManifest.executorIsolation.blockCode, 'DSH_INSTANCE_TEXT_ONLY');

  // Codex Bot retains installed facts but marks DSH plugin capabilities blocked per D24/D25
  const codexBot = {
    id: 'codex_bot_1',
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
  const codexManifest = projectBotCapabilityManifest({
    bot: codexBot,
    inventory: dshInventory,
    installChannels: {
      l2_search: DELIVERY_CHANNELS.HOST_INJECTED,
    },
  });
  assert.equal(codexManifest.executorIsolation.executorId, 'agent:codex');
  assert.equal(codexManifest.executorIsolation.dshPluginFlowAllowed, false);
  assert.equal(codexManifest.executorIsolation.blockCode, 'DSH_PLUGIN_FLOW_UNAVAILABLE');
  assert.ok(codexManifest.states.installed.includes('studio_echo'), 'D24 keeps installed fact intact');
  assert.equal(codexManifest.entries.studio_echo.effectiveStatus, 'blocked');
  assert.deepEqual(codexManifest.entries.studio_echo.blockedReasons, ['DSH_PLUGIN_FLOW_UNAVAILABLE']);
});

test('Step 2: DeepSeek L2 tool client, idempotent secret redaction, SSRF guards, and secret-free bundle', async () => {
  const bundle = createDeepSeekL2BundleDescriptor();
  assert.equal(bundle.id, '@openbot/dsh-bundle-deepseek-tools');
  assert.equal(bundle.deliveryChannel, DELIVERY_CHANNELS.HOST_INJECTED);
  assert.deepEqual(bundle.catalogConfig, {});
  assert.ok(assertNoSecretLiterals(bundle));

  assert.throws(() => assertNoSecretLiterals({ nested: { header: 'Bearer abcdef123456' } }), {
    code: 'DSH_PLUGIN_SCHEMA_PRIVATE',
  });
  assert.throws(() => assertNoSecretLiterals({ nested: { apiKey: 'plain' } }), {
    code: 'DSH_PLUGIN_SCHEMA_PRIVATE',
  });

  const sample = 'auth failed: Authorization: Bearer sk-live1234567890, x-api-key: sec999, Basic dXNlcjpwYXNz, api_key=rawsecret';
  const redactedOnce = redactSecrets(sample);
  const redactedTwice = redactSecrets(redactedOnce);
  assert.equal(redactedOnce, redactedTwice, 'redactSecrets must be idempotent');
  assert.equal(redactedOnce.includes('sk-live1234567890'), false);
  assert.equal(redactedOnce.includes('sec999'), false);
  assert.equal(redactedOnce.includes('dXNlcjpwYXNz'), false);
  assert.equal(redactedOnce.includes('rawsecret'), false);

  assert.throws(() => validateExternalTargetUrl('http://127.0.0.1:8080/internal'), { code: 'DSH_L2_SSRF_BLOCKED' });
  assert.throws(() => validateExternalTargetUrl('http://169.254.169.254/latest/meta-data'), { code: 'DSH_L2_SSRF_BLOCKED' });
  assert.throws(() => validateExternalTargetUrl('https://user:pass@example.com/file'), { code: 'DSH_L2_URL_CREDENTIAL_FORBIDDEN' });
  assert.throws(() => validateExternalTargetUrl('https://example.com/../etc/passwd'), { code: 'DSH_L2_PATH_TRAVERSAL' });
  assert.equal(validateExternalTargetUrl('https://example.com/docs'), 'https://example.com/docs');

  const chatTools = buildDeepSeekChatToolsPayload({
    hostSettings: { enableWebSearch: true, enableReadUrl: true },
  });
  assert.deepEqual(chatTools, [
    { type: 'deepseek_web_search' },
    { type: 'deepseek_read_url' },
  ]);

  const seenRequests = [];
  const client = createDeepSeekL2ToolClient({
    getApiKey: async () => 'sk-secret-host-only-token-999',
    baseUrl: 'https://api.deepseek.com/v1',
    maxResponseBytes: 512,
    fetchImpl: async (url, init) => {
      seenRequests.push({ url, init });
      if (url.endsWith(DEEPSEEK_L2_ENDPOINTS.ocr)) {
        return {
          ok: false,
          status: 502,
          headers: new Map(),
          text: async () => 'upstream echoed Bearer sk-secret-host-only-token-999',
        };
      }
      if (url.endsWith(DEEPSEEK_L2_ENDPOINTS.asr)) {
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-length', '4096']]),
          text: async () => '{}',
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-length', '32']]),
        text: async () => JSON.stringify({ results: [{ title: 'DeepSeek Docs' }] }),
      };
    },
  });

  const searchRes = await client.invoke('search', { query: 'OpenBot L2' }, { botId: 'dsh_bot_a' });
  assert.equal(searchRes.ok, true);
  assert.equal(searchRes.endpoint, '/v1/tools/search');
  assert.equal(seenRequests[0].url, 'https://api.deepseek.com/v1/tools/search');
  assert.equal(seenRequests[0].init.redirect, 'error');
  assert.equal(seenRequests[0].init.credentials, 'omit');

  await assert.rejects(
    client.invoke('ocr', { documentUrl: 'https://example.com/a.pdf' }),
    err => {
      assert.equal(err.code, 'DSH_L2_UPSTREAM_ERROR');
      assert.equal(err.message.includes('sk-secret-host-only-token-999'), false);
      return true;
    },
  );

  await assert.rejects(
    client.invoke('asr', { audioUrl: 'https://example.com/a.wav' }),
    { code: 'DSH_L2_RESPONSE_TOO_LARGE' },
  );
});

test('Step 3: Real @openbot/bot-agent-runtime workbench 0-LLM action, optimistic lock, and vertical task', async t => {
  const fx = await createRealDshFixture(t);
  let approvals = 0;
  let allowNextApproval = true;

  const controller = createDshStudioWorkbenchController({
    checkApproval: async () => {
      approvals++;
      return allowNextApproval;
    },
    resolveCallModel: async ({ taskId }) => {
      let step = 0;
      return async () => {
        step++;
        if (step === 1) {
          return {
            tool_calls: [
              {
                id: 'call_echo_1',
                type: 'function',
                function: {
                  name: 'studio_echo',
                  arguments: JSON.stringify({ msg: `vertical:${taskId}` }),
                },
              },
            ],
          };
        }
        return { content: JSON.stringify({ summary: 'vertical-complete' }) };
      };
    },
  });

  const viewA = await controller.getStudioWorkbenchView({
    bot: fx.botA,
    botId: 'dsh_bot_a',
    dshRuntimeRoot: fx.dshRuntimeRoot,
    dshRuntimeModule: fx.dshRuntimeModule,
    dshPluginCatalog: fx.dshPluginCatalog,
    allowedTools: ['studio_echo'],
  });
  assert.equal(viewA.botId, 'dsh_bot_a');
  assert.equal(viewA.workbench.panels.length, 1);
  assert.equal(viewA.specialization.tasks[0].id, 'task.echo');
  assert.equal(viewA.manifest.executorIsolation.dshPluginFlowAllowed, true);

  const viewB = await controller.getStudioWorkbenchView({
    bot: fx.botB,
    botId: 'dsh_bot_b',
    dshRuntimeRoot: fx.dshRuntimeRoot,
    dshRuntimeModule: fx.dshRuntimeModule,
    dshPluginCatalog: fx.dshPluginCatalog,
    allowedTools: ['studio_echo'],
  });
  assert.equal(viewB.specialization, null, 'Workbench-only Bot without specialization should yield null gracefully');

  // Cross-Bot revision replay rejected with DSH_WORKBENCH_STALE
  await assert.rejects(
    controller.executeStudioWorkbenchAction({
      bot: fx.botA,
      botId: 'dsh_bot_a',
      dshRuntimeRoot: fx.dshRuntimeRoot,
      dshRuntimeModule: fx.dshRuntimeModule,
      dshPluginCatalog: fx.dshPluginCatalog,
      allowedTools: ['studio_echo'],
      workbenchRevision: viewB.workbench.revision,
      panelId: 'plugin.studio/panel.echo',
      actionId: 'act.echo',
      arguments: { msg: 'cross-bot-replay' },
      approve: async () => true,
    }),
    { code: 'DSH_WORKBENCH_STALE' },
  );

  // Malformed revision rejected before execution
  await assert.rejects(
    controller.executeStudioWorkbenchAction({
      bot: fx.botA,
      botId: 'dsh_bot_a',
      dshRuntimeRoot: fx.dshRuntimeRoot,
      dshRuntimeModule: fx.dshRuntimeModule,
      dshPluginCatalog: fx.dshPluginCatalog,
      allowedTools: ['studio_echo'],
      workbenchRevision: 'not-hex',
      panelId: 'plugin.studio/panel.echo',
      actionId: 'act.echo',
      arguments: { msg: 'bad-rev' },
      approve: async () => true,
    }),
    { code: 'DSH_WORKBENCH_REVISION_INVALID' },
  );

  // Denied approval blocks execution
  allowNextApproval = false;
  await assert.rejects(
    controller.executeStudioWorkbenchAction({
      bot: fx.botA,
      botId: 'dsh_bot_a',
      dshRuntimeRoot: fx.dshRuntimeRoot,
      dshRuntimeModule: fx.dshRuntimeModule,
      dshPluginCatalog: fx.dshPluginCatalog,
      allowedTools: ['studio_echo'],
      workbenchRevision: viewA.workbench.revision,
      panelId: 'plugin.studio/panel.echo',
      actionId: 'act.echo',
      arguments: { msg: 'denied-op' },
      approve: async () => true,
    }),
    { code: 'DSH_WORKBENCH_APPROVAL_REQUIRED' },
  );
  allowNextApproval = true;

  // Successful deterministic workbench execution (0 LLM calls) + idempotent actionNonce
  const actionRes1 = await controller.executeStudioWorkbenchAction({
    bot: fx.botA,
    botId: 'dsh_bot_a',
    dshRuntimeRoot: fx.dshRuntimeRoot,
    dshRuntimeModule: fx.dshRuntimeModule,
    dshPluginCatalog: fx.dshPluginCatalog,
    allowedTools: ['studio_echo'],
    workbenchRevision: viewA.workbench.revision,
    panelId: 'plugin.studio/panel.echo',
    actionId: 'act.echo',
    actionNonce: 'nonce-001',
    arguments: { msg: 'wb-ok' },
    approve: async () => true,
  });
  assert.equal(actionRes1.ok, true);
  assert.equal(actionRes1.data, 'echo:wb-ok');
  assert.equal(actionRes1.dsh.pluginCalls, 1);

  const actionRes2 = await controller.executeStudioWorkbenchAction({
    bot: fx.botA,
    botId: 'dsh_bot_a',
    dshRuntimeRoot: fx.dshRuntimeRoot,
    dshRuntimeModule: fx.dshRuntimeModule,
    dshPluginCatalog: fx.dshPluginCatalog,
    allowedTools: ['studio_echo'],
    workbenchRevision: viewA.workbench.revision,
    panelId: 'plugin.studio/panel.echo',
    actionId: 'act.echo',
    actionNonce: 'nonce-001',
    arguments: { msg: 'wb-ok' },
    approve: async () => true,
  });
  assert.strictEqual(actionRes2, actionRes1, 'Reused actionNonce must return cached result without double-execution');

  // Untrusted renderer IPC passing callModel function is blocked
  await assert.rejects(
    controller.executeStudioVerticalTask({
      bot: fx.botA,
      botId: 'dsh_bot_a',
      dshRuntimeRoot: fx.dshRuntimeRoot,
      dshRuntimeModule: fx.dshRuntimeModule,
      dshPluginCatalog: fx.dshPluginCatalog,
      taskId: 'task.echo',
      input: { text: 'hello' },
      ipcUntrusted: true,
      callModel: async () => ({ content: '{}' }),
    }),
    { code: 'DSH_IPC_FUNCTION_FORBIDDEN' },
  );

  // Host-resolved vertical task completes real @openbot/bot-agent-runtime flow
  const verticalRes = await controller.executeStudioVerticalTask({
    bot: fx.botA,
    botId: 'dsh_bot_a',
    dshRuntimeRoot: fx.dshRuntimeRoot,
    dshRuntimeModule: fx.dshRuntimeModule,
    dshPluginCatalog: fx.dshPluginCatalog,
    allowedTools: ['studio_echo'],
    taskId: 'task.echo',
    input: { text: 'hello' },
    approve: async () => true,
  });
  assert.equal(verticalRes.ok, true);
  assert.deepEqual(verticalRes.output, { summary: 'vertical-complete' });
  assert.equal(verticalRes.quality.schemaValid, true);

  // Confirm only 1 workbench write + 1 vertical write occurred (no duplicate replay)
  const effectLines = (await fs.readFile(fx.effectLogPath, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(effectLines.map(x => x.msg), ['wb-ok', 'vertical:task.echo']);
  assert.equal(approvals, 2);
});

test('Step 4: Codex x DSH controlled bridge enforces fixed binding, blocks direct DSH flows, and delegates via TaskReceipt', async () => {
  let currentCodexBot = {
    id: 'codex_bot_main',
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
  let currentSelection = {
    executorId: 'agent:codex',
    transport: 'appserver',
    codexHomeId: 'abcdef012345',
  };

  const sentDelegations = [];
  const l2Client = createDeepSeekL2ToolClient({
    getApiKey: async () => 'sk-bridge-key-0001',
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      headers: new Map(),
      text: async () => JSON.stringify({ hit: url }),
    }),
  });

  const bridge = createCodexDshBridgeTools({
    getBot: () => currentCodexBot,
    getSelection: () => currentSelection,
    allowedBridgeTools: ['l2_search', 'delegate_to_dsh_bot'],
    allowedRecipientBotIds: ['dsh_specialist'],
    l2Client,
    checkDelegationApproval: async ({ targetBotId }) => targetBotId === 'dsh_specialist',
    sendBotTask: async (payload) => {
      sentDelegations.push(payload);
      return { status: 'accepted', correlationId: 'corr_test_123' };
    },
  });

  assert.deepEqual(bridge.describeCapabilities().activeBridgeTools, ['l2_search', 'delegate_to_dsh_bot']);

  // Host L2 perception tool works directly without DSH agent loop
  const l2Out = await bridge.invokeTool('l2_search', { query: 'OpenSpec D25' });
  assert.equal(l2Out.ok, true);
  assert.equal(l2Out.tool, 'search');

  // Unenabled bridge tool rejected
  await assert.rejects(
    bridge.invokeTool('l2_fetch', { url: 'https://example.com' }),
    { code: 'CODEX_BRIDGE_TOOL_UNAUTHORIZED' },
  );

  // Direct DSH workbench/plugin invocation through Codex bridge is strictly rejected
  await assert.rejects(
    bridge.invokeTool('dsh_workbench:panel.echo/act.echo', {}),
    { code: 'DSH_PLUGIN_FLOW_UNAVAILABLE' },
  );
  await assert.rejects(
    bridge.invokeTool('runDshAgent', {}),
    { code: 'DSH_PLUGIN_FLOW_UNAVAILABLE' },
  );

  // Cross-Bot asynchronous delegation returns TaskReceipt and honors idempotencyKey
  const r1 = await bridge.invokeTool('delegate_to_dsh_bot', {
    targetBotId: 'dsh_specialist',
    task: 'vertical.report',
    input: { topic: 'Bot Studio' },
    idempotencyKey: 'idem-001',
  });
  const r2 = await bridge.invokeTool('delegate_to_dsh_bot', {
    targetBotId: 'dsh_specialist',
    task: 'vertical.report',
    input: { topic: 'Bot Studio' },
    idempotencyKey: 'idem-001',
  });
  assert.equal(r1.schema, 'openbot.task-receipt/1');
  assert.equal(r1.status, 'accepted');
  assert.equal(r1.correlationId, 'corr_test_123');
  assert.strictEqual(r2, r1);
  assert.equal(sentDelegations.length, 1);

  // Forbidden recipient blocked
  await assert.rejects(
    bridge.invokeTool('delegate_to_dsh_bot', { targetBotId: 'untrusted_bot', task: 'x' }),
    { code: 'BOT_DELEGATION_TARGET_FORBIDDEN' },
  );

  // Mid-session executor binding drift caught on next invocation (D25)
  currentSelection = { executorId: 'agent:codex', transport: 'cli' };
  await assert.rejects(
    bridge.invokeTool('l2_search', { query: 'should fail drift' }),
    { code: 'EXECUTOR_FIXED_BINDING' },
  );
});
