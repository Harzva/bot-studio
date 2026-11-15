'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright-core');

const {
  CODEX_WORKBENCH_PRESET_SCHEMA,
  CODEX_WORKBENCH_VIEW_SCHEMA,
  CREATOR_CAPABILITY_BLOCKS,
  listBuiltinCodexPresets,
  getBuiltinCodexPreset,
  validateCodexWorkbenchPreset,
  generateCodexWorkbenchPreset,
  renderWorkbenchAgentMarkdown,
  renderWorkbenchLlmsTxt,
  renderStandaloneWorkbenchPageHtml,
} = require('../src/codex-workbench-presets');
const {
  CODEX_WORKBENCH_MARKET_SCHEMA,
  CODEX_WORKBENCH_PLUGIN_SCHEMA,
  adaptCatalogRecordToDshManifest,
  createCodexWorkbenchMarket,
} = require('../src/codex-workbench-market');
const {
  assertCodexWorkbenchExecutor,
  createCodexStudioWorkbenchController,
  computeWorkbenchRevision,
  compileTurnTemplate,
} = require('../src/codex-workbench-controller');
const {
  DSH_MARKETPLACE_SAMPLES,
  convertDshToCodexPreset,
} = require('../src/dsh2codex-workbench');
const { createDelegationTaskReceipt } = require('../src/task-receipt');

const ROOT = path.resolve(__dirname, '..');

function makeCodexBot(overrides = {}) {
  return {
    id: 'codex-studio-1',
    name: 'Codex Architect',
    harness: null,
    model: 'gpt-5.3-codex',
    agent: {
      id: 'codex',
      transport: 'appserver',
      model: 'gpt-5.3-codex',
      codexHomeId: 'abcdef012345',
    },
    executorBinding: {
      schema: 1,
      executorId: 'agent:codex',
      transport: 'appserver',
      model: 'gpt-5.3-codex',
      codexHomeId: 'abcdef012345',
      codexHomeIdentity: '1000:1000',
      revision: 1,
      generation: 0,
    },
    ...overrides,
  };
}

function makeDshBot(overrides = {}) {
  return {
    id: 'bot_digital_wedding',
    name: '数字婚礼 BOT',
    harness: 'dsh',
    model: 'deepseek-chat',
    agent: null,
    executorBinding: {
      schema: 1,
      executorId: 'dsh',
      transport: null,
      model: 'deepseek-chat',
      revision: 1,
      generation: 0,
    },
    ...overrides,
  };
}

test('Presets: lists all 5 standardized domain presets including wedding and rejects unsafe definitions', () => {
  const listed = listBuiltinCodexPresets();
  const ids = listed.map(item => item.id).sort();
  assert.deepEqual(ids, ['engineering', 'ops', 'product', 'research', 'wedding']);

  for (const item of listed) {
    const preset = getBuiltinCodexPreset(item.id);
    assert.ok(preset, `preset ${item.id} should exist`);
    assert.equal(preset.schema, CODEX_WORKBENCH_PRESET_SCHEMA);
    const revalidated = validateCodexWorkbenchPreset(preset);
    assert.equal(revalidated.id, preset.id);
  }

  const wedding = getBuiltinCodexPreset('wedding');
  assert.equal(wedding.domain, 'wedding');
  assert.equal(wedding.panels.length, 2);
  assert.equal(wedding.panels[0].id, 'wedding_template_intake');
  assert.deepEqual(
    wedding.panels[0].fields.map(f => f.id),
    ['templateStyle', 'clientPackagePath', 'strictAcceptance'],
  );
  assert.deepEqual(
    wedding.panels[1].actions.map(a => a.mode),
    ['bridge_l2', 'delegate_bot', 'appserver_rpc'],
  );

  // Reject XSS HTML angle brackets
  assert.throws(
    () => validateCodexWorkbenchPreset({
      schema: CODEX_WORKBENCH_PRESET_SCHEMA,
      id: 'bad_xss',
      title: 'Bad <script>alert(1)</script>',
      panels: [
        {
          id: 'p1',
          title: 'Panel 1',
          actions: [{ id: 'a1', title: 'Act', mode: 'appserver_rpc', rpcMethod: 'model/list' }],
        },
      ],
    }),
    err => err.code === 'CODEX_WORKBENCH_UNSAFE_HTML',
  );

  // Reject javascript: URI in template
  assert.throws(
    () => validateCodexWorkbenchPreset({
      schema: CODEX_WORKBENCH_PRESET_SCHEMA,
      id: 'bad_uri',
      title: 'Bad URI',
      panels: [
        {
          id: 'p1',
          title: 'Panel 1',
          actions: [{ id: 'a1', title: 'Run', mode: 'turn_template', promptTemplate: 'javascript:alert(1)' }],
        },
      ],
    }),
    err => err.code === 'CODEX_WORKBENCH_UNSAFE_HTML',
  );

  // Reject secret literals
  assert.throws(
    () => validateCodexWorkbenchPreset({
      schema: CODEX_WORKBENCH_PRESET_SCHEMA,
      id: 'bad_secret',
      title: 'Secret Test',
      panels: [
        {
          id: 'p1',
          title: 'Panel 1',
          actions: [{ id: 'a1', title: 'Run', mode: 'turn_template', promptTemplate: 'use key sk-proj-1234567890abcdefghijklmnop' }],
        },
      ],
    }),
    err => Boolean(err.code),
  );

  // Reject mutating RPC outside read-only allowlist
  assert.throws(
    () => validateCodexWorkbenchPreset({
      schema: CODEX_WORKBENCH_PRESET_SCHEMA,
      id: 'bad_rpc',
      title: 'Forbidden RPC',
      panels: [
        {
          id: 'p1',
          title: 'Panel 1',
          actions: [{ id: 'a1', title: 'Write', mode: 'appserver_rpc', rpcMethod: 'turn/start' }],
        },
      ],
    }),
    err => err.code === 'CODEX_WORKBENCH_RPC_FORBIDDEN',
  );

  // Reject unsupported L2 bridge tool
  assert.throws(
    () => validateCodexWorkbenchPreset({
      schema: CODEX_WORKBENCH_PRESET_SCHEMA,
      id: 'bad_bridge',
      title: 'Forbidden Bridge',
      panels: [
        {
          id: 'p1',
          title: 'Panel 1',
          actions: [{ id: 'a1', title: 'Shell', mode: 'bridge_l2', bridgeTool: 'shell_exec' }],
        },
      ],
    }),
    err => err.code === 'CODEX_BRIDGE_TOOL_UNSUPPORTED',
  );
});

test('Creator Mode: generates cross-domain declarative presets including wedding and commerce profiles', () => {
  assert.equal(CREATOR_CAPABILITY_BLOCKS.length, 4);

  const weddingGenerated = generateCodexWorkbenchPreset({
    domain: 'wedding',
    prompt: '为 wedding-template-studio 创建数字婚礼客户素材接入与验收工作台',
    blocks: ['appserver_rpc', 'bridge_l2', 'delegate_bot', 'turn_template'],
    customFields: [
      { id: 'weddingDate', label: '档期日期', type: 'text', placeholder: '2026-10-01', defaultValue: '2026-10-01' },
    ],
  });

  assert.equal(weddingGenerated.schema, CODEX_WORKBENCH_PRESET_SCHEMA);
  assert.equal(weddingGenerated.source, 'creator');
  assert.equal(weddingGenerated.domain, 'wedding');
  assert.equal(weddingGenerated.panels.length, 4);
  const domainPanel = weddingGenerated.panels.find(p => p.id === 'creator_domain_actions');
  assert.ok(domainPanel);
  assert.deepEqual(
    domainPanel.fields.map(f => f.id),
    ['templateStyle', 'clientPackagePath', 'strictAcceptance', 'weddingDate'],
  );

  const ecommerceGenerated = generateCodexWorkbenchPreset({
    domain: 'commerce',
    prompt: '跨境电商选品与竞品定价分析台',
    blocks: ['bridge_l2', 'turn_template'],
  });
  assert.equal(ecommerceGenerated.panels.length, 2);
  const commerceFields = ecommerceGenerated.panels.find(p => p.id === 'creator_domain_actions').fields;
  assert.ok(commerceFields.some(f => f.id === 'category'));
  assert.ok(commerceFields.some(f => f.id === 'channel'));
});

test('Controller: enforces Codex fixed executor, Harvis revision/approval/nonce, TaskReceipt, and all 4 action modes', async () => {
  const bot = makeCodexBot();
  const dshBot = makeDshBot();
  const presetStore = new Map();
  let rpcCalls = 0;
  let turnPrompts = [];
  let delegateTamper = false;

  const controller = createCodexStudioWorkbenchController({
    getBotPreset: ({ botId }) => presetStore.get(botId) || null,
    saveBotPreset: ({ botId, preset }) => { presetStore.set(botId, preset); },
    checkApproval: async ({ approved }) => {
      if (approved === false) return { allowed: false, reason: 'USER_CANCELED' };
      return approved === true ? { allowed: true } : { allowed: false, reason: 'APPROVAL_REQUIRED' };
    },
    readAppServerRpc: async ({ method, params }) => {
      rpcCalls++;
      return { ok: true, method, params, windowRemaining: 95 };
    },
    invokeBridgeTool: async ({ toolName, args }) => {
      if (toolName === 'delegate_to_dsh_bot') {
        const receipt = createDelegationTaskReceipt({
          taskId: 'task-wedding-1',
          fromBotId: bot.id,
          sourceExecutorId: 'agent:codex',
          targetBotId: args.targetBotId || 'bot_digital_wedding',
          targetExecutorId: 'dsh',
          mode: 'dsh',
          action: 'intake',
          status: 'accepted',
          summary: args.task || 'ok',
        });
        if (delegateTamper) {
          return { ...receipt, digest: '0'.repeat(64) };
        }
        return receipt;
      }
      return { ok: true, toolName, args };
    },
    runTurnTemplate: async ({ prompt, arguments: args }) => {
      turnPrompts.push(prompt);
      return { ok: true, dispatched: true, prompt, args };
    },
  });

  // 1. Executor guard rejects DSH bot and instance-scoped execution
  assert.throws(
    () => assertCodexWorkbenchExecutor(dshBot),
    err => err.code === 'CODEX_WORKBENCH_EXECUTOR_MISMATCH',
  );
  await assert.rejects(
    () => controller.getCodexWorkbenchView({ bot: dshBot, botId: dshBot.id }),
    err => err.code === 'CODEX_WORKBENCH_EXECUTOR_MISMATCH',
  );
  await assert.rejects(
    () => controller.getCodexWorkbenchView({ bot, botId: bot.id, instanceId: 'team-inst-1' }),
    err => err.code === 'CODEX_INSTANCE_TEXT_ONLY',
  );

  // 2. Apply wedding preset & verify revision format
  const view = await controller.applyCodexWorkbenchPreset({ bot, botId: bot.id, presetId: 'wedding' });
  assert.equal(view.schema, CODEX_WORKBENCH_VIEW_SCHEMA);
  assert.equal(view.workbench.presetId, 'wedding');
  assert.match(view.workbench.revision, /^[a-f0-9]{64}$/);
  assert.equal(
    view.workbench.revision,
    computeWorkbenchRevision(bot.id, view.executorBinding, view.activePreset),
  );

  // 3. Reject callModel from untrusted IPC & require approval / handle cancel
  await assert.rejects(
    () => controller.executeCodexWorkbenchAction({
      bot,
      botId: bot.id,
      workbenchRevision: view.workbench.revision,
      panelId: 'wedding_ops_and_collab',
      actionId: 'rpc_wedding_session',
      ipcUntrusted: true,
      callModel: () => {},
    }),
    err => err.code === 'CODEX_IPC_FUNCTION_FORBIDDEN',
  );
  await assert.rejects(
    () => controller.executeCodexWorkbenchAction({
      bot,
      botId: bot.id,
      workbenchRevision: view.workbench.revision,
      panelId: 'wedding_ops_and_collab',
      actionId: 'rpc_wedding_session',
      ipcUntrusted: true,
    }),
    err => err.code === 'CODEX_WORKBENCH_APPROVAL_REQUIRED',
  );
  await assert.rejects(
    () => controller.executeCodexWorkbenchAction({
      bot,
      botId: bot.id,
      workbenchRevision: view.workbench.revision,
      panelId: 'wedding_ops_and_collab',
      actionId: 'rpc_wedding_session',
      approved: false,
      ipcUntrusted: true,
    }),
    err => err.code === 'CODEX_WORKBENCH_APPROVAL_CANCELED',
  );
  assert.equal(rpcCalls, 0);

  // 4. Nonce idempotency on appserver_rpc
  const rpcOut1 = await controller.executeCodexWorkbenchAction({
    bot,
    botId: bot.id,
    workbenchRevision: view.workbench.revision,
    panelId: 'wedding_ops_and_collab',
    actionId: 'rpc_wedding_session',
    actionNonce: 'nonce-1',
    approved: true,
    ipcUntrusted: true,
  });
  const rpcOut2 = await controller.executeCodexWorkbenchAction({
    bot,
    botId: bot.id,
    workbenchRevision: view.workbench.revision,
    panelId: 'wedding_ops_and_collab',
    actionId: 'rpc_wedding_session',
    actionNonce: 'nonce-1',
    approved: true,
    ipcUntrusted: true,
  });
  assert.equal(rpcOut1.zeroLLM, true);
  assert.equal(rpcCalls, 1);
  assert.deepEqual(rpcOut2, rpcOut1);

  // 5. bridge_l2 maps targetUrl -> url
  const l2Out = await controller.executeCodexWorkbenchAction({
    bot,
    botId: bot.id,
    workbenchRevision: view.workbench.revision,
    panelId: 'wedding_ops_and_collab',
    actionId: 'l2_check_wedding_page',
    arguments: { targetUrl: 'https://wave.sh.cn/wedding-story' },
    approved: true,
    ipcUntrusted: true,
  });
  assert.equal(l2Out.zeroLLM, true);
  assert.equal(l2Out.result.toolName, 'l2_fetch');
  assert.equal(l2Out.result.args.url, 'https://wave.sh.cn/wedding-story');

  // 6. delegate_bot enforces real TaskReceipt SHA-256 verification
  const delOut = await controller.executeCodexWorkbenchAction({
    bot,
    botId: bot.id,
    workbenchRevision: view.workbench.revision,
    panelId: 'wedding_ops_and_collab',
    actionId: 'delegate_wedding_dsh',
    arguments: { targetBotId: 'bot_digital_wedding', task: '核对客户素材' },
    approved: true,
    ipcUntrusted: true,
  });
  assert.equal(delOut.result.receiptVerified, true);
  assert.equal(delOut.result.receipt.targetBotId, 'bot_digital_wedding');

  delegateTamper = true;
  await assert.rejects(
    () => controller.executeCodexWorkbenchAction({
      bot,
      botId: bot.id,
      workbenchRevision: view.workbench.revision,
      panelId: 'wedding_ops_and_collab',
      actionId: 'delegate_wedding_dsh',
      arguments: { targetBotId: 'bot_digital_wedding', task: '核对客户素材' },
      approved: true,
      ipcUntrusted: true,
    }),
    err => err.code === 'TASK_RECEIPT_DIGEST_MISMATCH',
  );
  delegateTamper = false;

  // 7. turn_template interpolates variables safely and stale revision is rejected
  const turnOut = await controller.executeCodexWorkbenchAction({
    bot,
    botId: bot.id,
    workbenchRevision: view.workbench.revision,
    panelId: 'wedding_template_intake',
    actionId: 'intake_checklist',
    arguments: { templateStyle: 'neo_chinese', clientPackagePath: 'cases/2026-wang', strictAcceptance: true },
    approved: true,
    ipcUntrusted: true,
  });
  assert.equal(turnOut.zeroLLM, false);
  assert.ok(turnPrompts[0].includes('neo_chinese'));
  assert.ok(turnPrompts[0].includes('cases/2026-wang'));
  assert.equal(compileTurnTemplate('A {{x}} B', { x: 42 }), 'A 42 B');

  await controller.applyCodexWorkbenchPreset({ bot, botId: bot.id, presetId: 'ops' });
  await assert.rejects(
    () => controller.executeCodexWorkbenchAction({
      bot,
      botId: bot.id,
      workbenchRevision: view.workbench.revision,
      panelId: 'wedding_template_intake',
      actionId: 'intake_checklist',
      approved: true,
      ipcUntrusted: true,
    }),
    err => err.code === 'CODEX_WORKBENCH_STALE',
  );

  // 8. convertAndApplyDshWorkbench translates DSH Marketplace samples & custom presets
  const convertedView = await controller.convertAndApplyDshWorkbench({
    bot,
    botId: bot.id,
    sampleId: 'dsh-plugin-ecommerce-radar',
    strategy: 'auto',
    targetBotId: 'dsh_commerce_bot',
    ipcUntrusted: true,
  });
  assert.equal(convertedView.workbench.source, 'imported');
  assert.equal(convertedView.conversionReport.sourcePlugin, '@dsh-market/ecommerce-radar');
  assert.ok(convertedView.dshMarketplaceSamples.length === DSH_MARKETPLACE_SAMPLES.length);
  assert.ok(convertedView.availablePresets.some(p => p.id === convertedView.workbench.presetId && p.origin === 'dsh2codex'));

  // Direct import of exported `openbot.codex-workbench-preset/1` via dsh2codex
  const { preset: weddingCompiled } = convertDshToCodexPreset(DSH_MARKETPLACE_SAMPLES[0], { strategy: 'auto' });
  const directImportView = await controller.convertAndApplyDshWorkbench({
    bot,
    botId: bot.id,
    manifest: weddingCompiled,
    ipcUntrusted: true,
  });
  assert.equal(directImportView.workbench.presetId, weddingCompiled.id);
  assert.equal(directImportView.conversionReport.strategy, 'direct-preset');
});

test('Independent Workbench Pages & Standardized codex-workbench-market: dsh2codex compiles live DSH catalog plugins without per-plugin adapters', async () => {
  const summaries = listBuiltinCodexPresets();
  const presets = summaries.map(summary => {
    assert.ok(summary.pageSlug, `missing pageSlug on ${summary.id}`);
    assert.equal(summary.pageUrl, `pages/${summary.pageSlug}/index.html`);
    assert.equal(summary.pageCount, 4);
    const full = getBuiltinCodexPreset(summary.id);
    assert.deepEqual(full.pages.map(p => p.id), ['overview', 'console', 'workflows', 'page_spec']);
    return full;
  });

  const weddingPreset = getBuiltinCodexPreset('wedding');
  const md = renderWorkbenchAgentMarkdown(weddingPreset);
  const llms = renderWorkbenchLlmsTxt(presets);
  const html = renderStandaloneWorkbenchPageHtml(weddingPreset, { allPresets: presets });
  assert.ok(md.includes(`page_url: pages/${weddingPreset.pageSlug}/index.html`));
  assert.ok(llms.includes(`pages/${weddingPreset.pageSlug}/index.html`));
  assert.ok(html.includes('<!doctype html>'));
  assert.ok(html.includes(weddingPreset.title));

  // Verify HTML escaping against XSS payloads
  const unsafePreset = {
    ...weddingPreset,
    title: 'Test <script>alert(1)</script>',
  };
  const safeHtml = renderStandaloneWorkbenchPageHtml(unsafePreset);
  assert.ok(!safeHtml.includes('<script>alert(1)</script>'));
  assert.ok(safeHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  // Simulate live DSH catalog entry (`openbot.agent-plugin-catalog/1`)
  const liveCatalogRecord = {
    id: 'dsh.live.invoice_qc',
    version: '2.1.0',
    source: { packageName: '@dsh-fish/invoice-qc' },
    capabilities: [
      { id: 'cap.invoice', title: '发票与合规质检', tools: ['inspect_invoice_batch', 'verify_tax_code'] },
    ],
    toolSchemas: [
      {
        name: 'inspect_invoice_batch',
        description: '批量核查票据合规性',
        inputSchema: {
          type: 'object',
          properties: {
            batchPath: { type: 'string', title: '票据目录', default: 'invoices/2026-q4' },
            strictAudit: { type: 'boolean', title: '严格校验', default: true },
          },
        },
      },
    ],
  };

  const adaptedManifest = adaptCatalogRecordToDshManifest(liveCatalogRecord);
  assert.equal(adaptedManifest.packageName, '@dsh-fish/invoice-qc');

  let persistedMarket = [];
  const market = createCodexWorkbenchMarket({
    getInstalledDshPlugins: () => [liveCatalogRecord],
    getInstalledMarketPlugins: () => persistedMarket,
    saveInstalledMarketPlugins: entries => { persistedMarket = entries; },
  });

  const bot = makeCodexBot();
  const presetStore = new Map();
  const controller = createCodexStudioWorkbenchController({
    market,
    getBotPreset: ({ botId }) => presetStore.get(botId) || null,
    saveBotPreset: ({ botId, preset }) => { presetStore.set(botId, preset); },
  });

  const initialView = await controller.getCodexWorkbenchView({ bot, botId: bot.id });
  assert.equal(initialView.market.schema, CODEX_WORKBENCH_MARKET_SCHEMA);
  assert.equal(initialView.market.adapterArchitecture.eliminatesPerPluginAdapters, true);
  assert.ok(initialView.workbench.pages.length === 4);
  const liveEntry = initialView.market.plugins.find(p => p.pluginId === 'dsh-live:dsh.live.invoice_qc');
  assert.ok(liveEntry, 'Live installed DSH plugin should appear in codex-workbench-market');
  assert.equal(liveEntry.sourceOrigin, 'dsh-live-catalog');
  assert.equal(liveEntry.adapter.engine, 'dsh2codex');
  assert.equal(liveEntry.adapter.eliminatesCustomAdapter, true);

  // Install & mount live DSH catalog plugin directly as standardized Codex Workbench Plugin
  const mounted = await controller.installCodexWorkbenchPlugin({
    bot,
    botId: bot.id,
    pluginId: 'dsh-live:dsh.live.invoice_qc',
    mount: true,
    ipcUntrusted: true,
  });
  assert.equal(mounted.installedPlugin.schema, CODEX_WORKBENCH_PLUGIN_SCHEMA);
  assert.equal(mounted.installedPlugin.adapter.engine, 'dsh2codex');
  assert.equal(mounted.installedPlugin.pages.length, 4);
  assert.equal(mounted.workbench.presetId, mounted.installedPlugin.presetId);
  assert.ok(persistedMarket.some(p => p.pluginId === 'dsh-live:dsh.live.invoice_qc'));

  const htmlArtifact = await controller.getCodexWorkbenchPageArtifact({
    bot,
    botId: bot.id,
    presetId: mounted.installedPlugin.presetId,
    format: 'html',
  });
  assert.equal(htmlArtifact.format, 'html');
  assert.ok(htmlArtifact.content.includes('<!doctype html>'));

  const mdArtifact = await controller.getCodexWorkbenchPageArtifact({
    bot,
    botId: bot.id,
    presetId: mounted.installedPlugin.presetId,
    format: 'md',
  });
  assert.equal(mdArtifact.format, 'md');
  assert.ok(mdArtifact.content.includes('dsh2codex'));

  const afterUninstall = await controller.uninstallCodexWorkbenchPlugin({
    bot,
    botId: bot.id,
    pluginId: 'dsh-live:dsh.live.invoice_qc',
    ipcUntrusted: true,
  });
  assert.equal(afterUninstall.removed, true);
  assert.equal(persistedMarket.length, 0);
});

test('IPC & Preload Contract: main.js and preload.js expose all Codex workbench, market, and page channels cleanly', () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');

  for (const symbol of [
    'getCodexStudioController',
    "'codex-workbench:view'",
    "'codex-workbench:preset-apply'",
    "'codex-workbench:creator-generate'",
    "'codex-workbench:dsh-convert'",
    "'codex-workbench:action'",
    "'codex-workbench:market-install'",
    "'codex-workbench:market-uninstall'",
    "'codex-workbench:page-artifact'",
    'CODEX_IPC_FUNCTION_FORBIDDEN',
  ]) {
    assert.ok(mainSrc.includes(symbol), `main.js must contain ${symbol}`);
  }

  for (const wrapper of [
    'codexWorkbenchView',
    'codexWorkbenchAction',
    'codexWorkbenchPresetApply',
    'codexWorkbenchCreatorGenerate',
    'codexWorkbenchDshConvert',
    'codexWorkbenchMarketInstall',
    'codexWorkbenchMarketUninstall',
    'codexWorkbenchPageArtifact',
  ]) {
    assert.ok(preloadSrc.includes(wrapper), `preload.js must expose ${wrapper}`);
  }
});

test('Playwright Chromium E2E: Codex Preset switching (wedding), Creator Mode generation, Harvis approval/cancel, and stale auto-refresh', async () => {
  const cssContent = fs.readFileSync(path.join(ROOT, 'renderer/openbot-bot-workbench-pane.css'), 'utf8');
  const jsContent = fs.readFileSync(path.join(ROOT, 'renderer/openbot-bot-workbench-pane.js'), 'utf8');

  const server = http.createServer((req, res) => {
    if (req.url === '/openbot-bot-workbench-pane.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(cssContent);
      return;
    }
    if (req.url === '/openbot-bot-workbench-pane.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(jsContent);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Codex Workbench Creator E2E</title>
  <link rel="stylesheet" href="/openbot-bot-workbench-pane.css">
</head>
<body>
  <section id="bot-workbench-panel"></section>
  <script src="/openbot-bot-workbench-pane.js"></script>
</body>
</html>`);
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const presetStore = new Map();
  const dispatchedTurns = [];
  const codexBot = makeCodexBot();
  const dshBot = makeDshBot();

  const controller = createCodexStudioWorkbenchController({
    getBotPreset: ({ botId }) => presetStore.get(botId) || null,
    saveBotPreset: ({ botId, preset }) => { presetStore.set(botId, preset); },
    checkApproval: async ({ approved }) => (
      approved === false
        ? { allowed: false, reason: 'USER_CANCELED' }
        : (approved === true ? { allowed: true } : { allowed: false, reason: 'APPROVAL_REQUIRED' })
    ),
    readAppServerRpc: async ({ method }) => ({ ok: true, method, source: 'warm-runtime', status: 'ready' }),
    invokeBridgeTool: async ({ toolName, args }) => {
      if (toolName === 'delegate_to_dsh_bot') {
        return createDelegationTaskReceipt({
          taskId: 'e2e-task-1',
          sourceBotId: codexBot.id,
          sourceExecutorId: 'agent:codex',
          targetBotId: args.targetBotId || 'bot_digital_wedding',
          targetExecutorId: 'dsh',
          mode: 'dsh',
          action: 'delegate',
          status: 'accepted',
          summary: args.task || 'ok',
        });
      }
      return { ok: true, toolName, args };
    },
    runTurnTemplate: async ({ prompt, arguments: args }) => {
      dispatchedTurns.push({ prompt, args });
      return { ok: true, dispatched: true, prompt, args };
    },
  });

  const browser = await chromium.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  const pageErrors = [];
  const consoleErrors = [];

  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.exposeFunction('hostDshWorkbenchView', async botId => {
      if (botId === codexBot.id) {
        return {
          ok: false,
          code: 'DSH_PLUGIN_FLOW_UNAVAILABLE',
          message: 'Codex executor preserves D25 installed capabilities only.',
          installed: [{ id: 'dsh.installed', title: 'DSH Preserved' }],
        };
      }
      return {
        ok: true,
        workbench: { revision: 'a'.repeat(64), panels: [] },
      };
    });

    await page.exposeFunction('hostCodexWorkbenchView', async botId => {
      try {
        const bot = botId === dshBot.id ? dshBot : codexBot;
        return { ok: true, ...(await controller.getCodexWorkbenchView({ bot, botId })) };
      } catch (err) {
        return { ok: false, code: err.code || 'ERR', message: err.message };
      }
    });

    await page.exposeFunction('hostCodexWorkbenchPresetApply', async (botId, payload) => {
      try {
        return { ok: true, ...(await controller.applyCodexWorkbenchPreset({ bot: codexBot, botId, presetId: payload.presetId, preset: payload.preset })) };
      } catch (err) {
        return { ok: false, code: err.code || 'ERR', message: err.message };
      }
    });

    await page.exposeFunction('hostCodexWorkbenchCreatorGenerate', async (botId, payload) => {
      try {
        return { ok: true, ...(await controller.generateCodexWorkbenchFromCreator({ bot: codexBot, botId, ...payload })) };
      } catch (err) {
        return { ok: false, code: err.code || 'ERR', message: err.message };
      }
    });

    await page.exposeFunction('hostCodexWorkbenchDshConvert', async (botId, payload) => {
      try {
        return { ok: true, ...(await controller.convertAndApplyDshWorkbench({ bot: codexBot, botId, ...payload, ipcUntrusted: true })) };
      } catch (err) {
        return { ok: false, code: err.code || 'ERR', message: err.message };
      }
    });

    await page.exposeFunction('hostCodexWorkbenchMarketInstall', async (botId, payload) => {
      try {
        return { ok: true, ...(await controller.installCodexWorkbenchPlugin({ bot: codexBot, botId, ...payload, ipcUntrusted: true })) };
      } catch (err) {
        return { ok: false, code: err.code || 'ERR', message: err.message };
      }
    });

    await page.exposeFunction('hostCodexWorkbenchMarketUninstall', async (botId, payload) => {
      try {
        return { ok: true, ...(await controller.uninstallCodexWorkbenchPlugin({ bot: codexBot, botId, ...payload, ipcUntrusted: true })) };
      } catch (err) {
        return { ok: false, code: err.code || 'ERR', message: err.message };
      }
    });

    await page.exposeFunction('hostCodexWorkbenchPageArtifact', async (botId, payload) => {
      try {
        return controller.getCodexWorkbenchPageArtifact({ bot: codexBot, botId, ...payload });
      } catch (err) {
        return { ok: false, code: err.code || 'ERR', message: err.message };
      }
    });

    await page.exposeFunction('hostCodexWorkbenchAction', async (botId, payload) => {
      try {
        return await controller.executeCodexWorkbenchAction({
          bot: codexBot,
          botId,
          workbenchRevision: payload.workbenchRevision,
          panelId: payload.panelId,
          actionId: payload.actionId,
          arguments: payload.arguments,
          actionNonce: payload.actionNonce,
          approved: payload.approved,
          ipcUntrusted: true,
        });
      } catch (err) {
        return { ok: false, code: err.code || 'ERR', message: err.message };
      }
    });

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.evaluate(async ({ codexBotData, dshBotData }) => {
      const root = document.getElementById('bot-workbench-panel');
      const bridge = {
        botCapabilities: async () => [],
        botWorkbenchSummary: async () => ({ summary: 'ok' }),
        dshWorkbenchView: botId => window.hostDshWorkbenchView(botId),
        codexWorkbenchView: botId => window.hostCodexWorkbenchView(botId),
        codexWorkbenchPresetApply: (botId, payload) => window.hostCodexWorkbenchPresetApply(botId, payload),
        codexWorkbenchCreatorGenerate: (botId, payload) => window.hostCodexWorkbenchCreatorGenerate(botId, payload),
        codexWorkbenchDshConvert: (botId, payload) => window.hostCodexWorkbenchDshConvert(botId, payload),
        codexWorkbenchMarketInstall: (botId, payload) => window.hostCodexWorkbenchMarketInstall(botId, payload),
        codexWorkbenchMarketUninstall: (botId, payload) => window.hostCodexWorkbenchMarketUninstall(botId, payload),
        codexWorkbenchPageArtifact: (botId, payload) => window.hostCodexWorkbenchPageArtifact(botId, payload),
        codexWorkbenchAction: (botId, payload) => window.hostCodexWorkbenchAction(botId, payload),
      };
      window.__pane = window.OpenBotBotWorkbenchPane.mount({
        root,
        bridge,
        tr: zh => zh,
      });
      window.__bots = { codexBotData, dshBotData };
      window.__pane.render(dshBotData, true);
    }, { codexBotData: codexBot, dshBotData: dshBot });

    // DSH bot must keep Codex section hidden
    await page.waitForTimeout(100);
    assert.equal(await page.getAttribute('#workbench-codex-section', 'hidden'), '');

    // Switch to Codex bot -> shows Codex section + default engineering preset
    await page.evaluate(() => {
      window.__pane.render(window.__bots.codexBotData, true);
    });
    await page.waitForSelector('#workbench-codex-codex_session_ops-rpc_rate_limits');
    assert.equal(await page.getAttribute('#workbench-codex-section', 'hidden'), null);

    // Switch Preset to 'wedding'
    await page.selectOption('#workbench-codex-preset-select', 'wedding');
    await page.click('#workbench-codex-preset-apply');
    await page.waitForSelector('#workbench-codex-field-wedding_template_intake-templateStyle');
    await page.selectOption('#workbench-codex-field-wedding_template_intake-templateStyle', 'neo_chinese');
    await page.fill('#workbench-codex-field-wedding_template_intake-clientPackagePath', 'cases/2026-zhao-li');

    // Click turn action -> Cancel first -> assert 0 turns dispatched
    await page.click('#workbench-codex-wedding_template_intake-intake_checklist');
    await page.waitForSelector('#workbench-codex-cancel');
    await page.click('#workbench-codex-cancel');
    await page.waitForTimeout(100);
    assert.equal(dispatchedTurns.length, 0);

    // Click turn action -> Approve -> assert Turn dispatched with neo_chinese & cases/2026-zhao-li
    await page.click('#workbench-codex-wedding_template_intake-intake_checklist');
    await page.waitForSelector('#workbench-codex-approve');
    await page.click('#workbench-codex-approve');
    await page.waitForFunction(() => document.querySelector('.bot-workbench-codex-output')?.textContent?.includes('cases/2026-zhao-li'));
    assert.equal(dispatchedTurns.length, 1);
    assert.ok(dispatchedTurns[0].prompt.includes('neo_chinese'));
    assert.ok(dispatchedTurns[0].prompt.includes('cases/2026-zhao-li'));

    // Stale revision test: open approval bar with current wedding revision, then mutate backend preset to 'ops'
    await page.click('#workbench-codex-wedding_ops_and_collab-rpc_wedding_session');
    await page.waitForSelector('#workbench-codex-approve');
    const oldRevText = await page.textContent('.bot-workbench-codex-rev');
    await controller.applyCodexWorkbenchPreset({ bot: codexBot, botId: codexBot.id, presetId: 'ops' });

    // Approving stale action must trigger CODEX_WORKBENCH_STALE and auto-refresh DOM to 'ops' panels
    await page.click('#workbench-codex-approve');
    await page.waitForSelector('#workbench-codex-codex_daemon_health-daemon_status');
    const newRevText = await page.textContent('.bot-workbench-codex-rev');
    assert.notEqual(newRevText, oldRevText);

    // Creator Mode one-click generation + JSON export
    await page.click('#workbench-codex-creator-toggle');
    await page.selectOption('#workbench-codex-creator-domain', 'wedding');
    await page.fill('#workbench-codex-creator-prompt', '婚礼客户素材接入与首产物门禁台');
    await page.check('input[data-codex-block="delegate_bot"]');
    await page.click('#workbench-codex-creator-generate');
    await page.waitForSelector('#workbench-codex-creator_delegation-creator_delegate');
    await page.waitForSelector('#workbench-codex-creator_domain_actions-run_primary_workflow');

    await page.click('#workbench-codex-preset-export');
    const exportedJson = await page.textContent('.bot-workbench-codex-output');
    const parsedExport = JSON.parse(exportedJson);
    assert.equal(parsedExport.schema, CODEX_WORKBENCH_PRESET_SCHEMA);
    assert.equal(parsedExport.source, 'creator');
    assert.equal(parsedExport.domain, 'wedding');
    assert.equal(parsedExport.panels.length, 4);

    // DSH2Codex Marketplace one-click conversion in the right rail
    await page.click('#workbench-codex-dsh-toggle');
    await page.waitForSelector('#workbench-codex-dsh-sample');
    await page.selectOption('#workbench-codex-dsh-sample', 'dsh-plugin-ecommerce-radar');
    await page.selectOption('#workbench-codex-dsh-strategy', 'auto');
    await page.click('#workbench-codex-dsh-convert-btn');
    await page.waitForSelector('#workbench-codex-commerce_radar_panel-search_trend');
    const bannerText = await page.textContent('#workbench-codex-conversion-banner');
    assert.ok(bannerText.includes('@dsh-market/ecommerce-radar'));

    // Standardized Codex Workbench Market install + 4-page tabs + standalone HTML page export + uninstall
    await page.click('#workbench-codex-market-toggle');
    await page.waitForSelector('[data-market-install="dsh-plugin-digital-wedding"]');
    await page.click('[data-market-install="dsh-plugin-digital-wedding"]');
    await page.waitForSelector('#workbench-codex-wedding_intake_panel-sync_story');

    await page.click('[data-codex-page-tab="console"]');
    await page.waitForSelector('#workbench-codex-wedding_intake_panel-fetch_preview');
    await page.click('[data-codex-page-tab="workflows"]');
    await page.waitForSelector('#workbench-codex-wedding_intake_panel-sync_story');
    await page.click('[data-codex-page-tab="page_spec"]');
    await page.waitForSelector('[data-codex-page-export="html"]');
    await page.click('[data-codex-page-export="html"]');
    await page.waitForFunction(() => document.querySelector('.bot-workbench-codex-output')?.textContent?.includes('<!doctype html>'));

    await page.click('#workbench-codex-market-toggle');
    await page.waitForSelector('[data-market-uninstall="dsh-plugin-digital-wedding"]');
    await page.click('[data-market-uninstall="dsh-plugin-digital-wedding"]');
    await page.waitForTimeout(100);
    assert.equal(await page.$('[data-market-uninstall="dsh-plugin-digital-wedding"]'), null);

    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join('; ')}`);
    await context.close();
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});
