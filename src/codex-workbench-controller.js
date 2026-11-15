'use strict';

const { executorBindingFromBot, assertFixedExecutorSelection } = require('./executor-catalog');
const { makeCodeError } = require('./dsh-concept-manifest');
const { assertNoSecretLiterals, redactSecrets } = require('./deepseek-l2-tools');
const { canonical, sha256Hex, verifyDelegationTaskReceipt } = require('./task-receipt');
const {
  CODEX_WORKBENCH_VIEW_SCHEMA,
  CREATOR_CAPABILITY_BLOCKS,
  CODEX_DOMAIN_PRESETS,
  listBuiltinCodexPresets,
  getBuiltinCodexPreset,
  validateCodexWorkbenchPreset,
  generateCodexWorkbenchPreset,
} = require('./codex-workbench-presets');
const {
  listDshMarketplaceSamples,
  getDshMarketplaceSample,
  convertDshToCodexPreset,
} = require('./dsh2codex-workbench');
const { createCodexWorkbenchMarket } = require('./codex-workbench-market');

const HEX64_RE = /^[a-f0-9]{64}$/;
const SAFE_ARG_KEY_RE = /^[a-zA-Z0-9._-]{1,80}$/;

function assertCodexWorkbenchExecutor(bot, { instanceId = null, selection = null } = {}) {
  const binding = executorBindingFromBot(bot);
  if (binding.executorId !== 'agent:codex') {
    throw makeCodeError(
      'CODEX_WORKBENCH_EXECUTOR_MISMATCH',
      `Executor "${binding.executorId}" cannot run Codex AppServer workbench directly.`,
    );
  }
  if (selection && typeof selection === 'object') {
    assertFixedExecutorSelection(binding, selection);
  }
  if (typeof instanceId === 'string' && instanceId.trim()) {
    throw makeCodeError(
      'CODEX_INSTANCE_TEXT_ONLY',
      'Instance-scoped Codex execution is text-only and forbids interactive workbench flows.',
    );
  }
  return binding;
}

function sanitizeActionArguments(rawArgs, panel) {
  if (rawArgs !== undefined && (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
    throw makeCodeError('CODEX_REQUEST_INVALID', 'Action arguments must be a plain object');
  }
  const input = rawArgs || {};
  for (const [key, val] of Object.entries(input)) {
    if (!SAFE_ARG_KEY_RE.test(key)) {
      throw makeCodeError('CODEX_REQUEST_INVALID', `Invalid argument key "${key}"`);
    }
    if (typeof val === 'function' || typeof val === 'symbol' || typeof val === 'bigint') {
      throw makeCodeError('CODEX_IPC_FUNCTION_FORBIDDEN', 'Action arguments must not contain functions or non-JSON values');
    }
    if (typeof val === 'number' && !Number.isFinite(val)) {
      throw makeCodeError('CODEX_REQUEST_INVALID', `Argument "${key}" must be a finite number`);
    }
    if (typeof val === 'string') {
      if (/[<>]/.test(val) || /\b(?:javascript|data|vbscript)\s*:/i.test(val)) {
        throw makeCodeError('CODEX_WORKBENCH_UNSAFE_HTML', `Argument "${key}" contains disallowed markup or URI`);
      }
      if (val.length > 4000) {
        throw makeCodeError('CODEX_REQUEST_INVALID', `Argument "${key}" exceeds max length`);
      }
    }
  }
  assertNoSecretLiterals(input, 'codex-workbench:arguments');

  const sanitized = {};
  const fields = Array.isArray(panel?.fields) ? panel.fields : [];
  for (const field of fields) {
    const hasProp = Object.hasOwn(input, field.id) && input[field.id] !== undefined;
    const rawValue = hasProp ? input[field.id] : field.defaultValue;
    if (field.type === 'toggle') {
      sanitized[field.id] = rawValue === true;
    } else if (field.type === 'select') {
      const strVal = typeof rawValue === 'string' ? rawValue.trim() : '';
      const valid = (field.options || []).some(opt => opt.value === strVal);
      if (!valid) {
        throw makeCodeError('CODEX_REQUEST_INVALID', `Invalid option "${strVal}" for field "${field.id}"`);
      }
      sanitized[field.id] = strVal;
    } else {
      const strVal = rawValue === undefined || rawValue === null ? '' : String(rawValue).trim();
      if (field.required && !strVal) {
        throw makeCodeError('CODEX_REQUEST_INVALID', `Field "${field.id}" is required`);
      }
      sanitized[field.id] = strVal;
    }
  }

  for (const extraKey of ['query', 'url', 'targetUrl', 'targetBotId', 'task', 'idempotencyKey', 'input']) {
    if (Object.hasOwn(input, extraKey) && input[extraKey] !== undefined && !Object.hasOwn(sanitized, extraKey)) {
      sanitized[extraKey] = typeof input[extraKey] === 'string' ? input[extraKey].trim() : input[extraKey];
    }
  }
  return sanitized;
}

function compileTurnTemplate(template, args) {
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9._-]+)\s*\}\}/g, (_match, key) => {
    if (!Object.hasOwn(args, key) || args[key] === undefined || args[key] === null) return '';
    return String(args[key]);
  });
}

function computeWorkbenchRevision(botId, binding, preset) {
  const payload = JSON.parse(JSON.stringify({
    schema: CODEX_WORKBENCH_VIEW_SCHEMA,
    botId,
    executorBinding: {
      executorId: binding.executorId,
      transport: binding.transport || null,
      model: binding.model || '',
      codexHomeId: binding.codexHomeId || null,
    },
    preset,
  }));
  return sha256Hex(canonical(payload));
}

/**
 * Create an IPC-ready main-process controller for standardized Codex AppServer
 * Workbenches, domain Presets, and One-Click Creator Mode generation.
 *
 * @param {object} [deps]
 */
function createCodexStudioWorkbenchController(deps = {}) {
  const getBotPreset = typeof deps.getBotPreset === 'function' ? deps.getBotPreset : null;
  const saveBotPreset = typeof deps.saveBotPreset === 'function' ? deps.saveBotPreset : null;
  const checkApproval = typeof deps.checkApproval === 'function' ? deps.checkApproval : null;
  const readAppServerRpc = typeof deps.readAppServerRpc === 'function' ? deps.readAppServerRpc : null;
  const invokeBridgeTool = typeof deps.invokeBridgeTool === 'function' ? deps.invokeBridgeTool : null;
  const runTurnTemplate = typeof deps.runTurnTemplate === 'function' ? deps.runTurnTemplate : null;
  const market = deps.market || createCodexWorkbenchMarket({
    getInstalledDshPlugins: deps.getInstalledDshPlugins,
    getInstalledMarketPlugins: deps.getInstalledMarketPlugins,
    saveInstalledMarketPlugins: deps.saveInstalledMarketPlugins,
  });

  const memoryPresets = new Map();
  const botCustomPresets = new Map();
  const lastConversionReports = new Map();
  const botLocks = new Map();
  const nonceCache = new Map();
  const maxNonceEntries = 256;

  function rememberCustomPreset(botId, preset) {
    let map = botCustomPresets.get(botId);
    if (!map) {
      map = new Map();
      botCustomPresets.set(botId, map);
    }
    map.set(preset.id, preset);
  }

  function listAvailablePresetsForBot(botId) {
    const base = listBuiltinCodexPresets().map(p => ({ ...p, origin: '0-to-1' }));
    const seen = new Set(base.map(p => p.id));
    for (const preset of market.getInstalledPresets()) {
      if (seen.has(preset.id)) continue;
      seen.add(preset.id);
      base.push({
        id: preset.id,
        domain: preset.domain,
        title: preset.title,
        description: preset.description,
        panelCount: preset.panels.length,
        pageSlug: preset.pageSlug,
        pageUrl: preset.pageUrl,
        pageCount: preset.pages?.length || 4,
        origin: preset.source === 'imported' ? 'dsh2codex' : '0-to-1',
      });
    }
    const custom = botCustomPresets.get(botId);
    if (!custom || custom.size === 0) return Object.freeze(base);
    for (const preset of custom.values()) {
      if (seen.has(preset.id)) continue;
      seen.add(preset.id);
      base.push({
        id: preset.id,
        domain: preset.domain,
        title: preset.title,
        description: preset.description,
        panelCount: preset.panels.length,
        pageSlug: preset.pageSlug,
        pageUrl: preset.pageUrl,
        pageCount: preset.pages?.length || 4,
        origin: preset.source === 'imported' ? 'dsh2codex' : '0-to-1',
      });
    }
    return Object.freeze(base);
  }

  function withBotLock(botId, task) {
    const key = String(botId || '__codex_default__');
    const prev = botLocks.get(key) || Promise.resolve();
    const next = prev.then(task, task);
    const cleanup = next.then(
      () => { if (botLocks.get(key) === cleanup) botLocks.delete(key); },
      () => { if (botLocks.get(key) === cleanup) botLocks.delete(key); },
    );
    botLocks.set(key, cleanup);
    return next;
  }

  function rememberNonce(nonceKey, result) {
    if (nonceCache.size >= maxNonceEntries) {
      const oldest = nonceCache.keys().next().value;
      nonceCache.delete(oldest);
    }
    nonceCache.set(nonceKey, result);
  }

  async function resolveActivePreset(bot, botId) {
    let raw = null;
    if (getBotPreset) {
      raw = await getBotPreset({ bot, botId });
    } else if (memoryPresets.has(botId)) {
      raw = memoryPresets.get(botId);
    } else if (bot?.codexWorkbench) {
      raw = bot.codexWorkbench;
    }
    if (typeof raw === 'string') {
      return getBuiltinCodexPreset(raw) || CODEX_DOMAIN_PRESETS.engineering;
    }
    if (raw && typeof raw === 'object') {
      if (raw.preset && typeof raw.preset === 'object') {
        return validateCodexWorkbenchPreset(raw.preset);
      }
      if (Array.isArray(raw.panels)) {
        return validateCodexWorkbenchPreset(raw);
      }
      if (typeof raw.presetId === 'string') {
        return getBuiltinCodexPreset(raw.presetId) || CODEX_DOMAIN_PRESETS.engineering;
      }
    }
    return CODEX_DOMAIN_PRESETS.engineering;
  }

  async function persistPreset(bot, botId, preset) {
    if (saveBotPreset) {
      await saveBotPreset({ bot, botId, preset });
    } else {
      memoryPresets.set(botId, preset);
    }
  }

  function buildViewObject(botId, binding, activePreset) {
    const revision = computeWorkbenchRevision(botId, binding, activePreset);
    const savedReport = lastConversionReports.get(botId);
    const lastConversionReport = savedReport && savedReport.targetPresetId === activePreset.id
      ? savedReport.report
      : null;
    return Object.freeze({
      schema: CODEX_WORKBENCH_VIEW_SCHEMA,
      botId,
      executorBinding: binding,
      workbench: Object.freeze({
        revision,
        presetId: activePreset.id,
        domain: activePreset.domain,
        title: activePreset.title,
        description: activePreset.description,
        source: activePreset.source,
        pageSlug: activePreset.pageSlug,
        pageUrl: activePreset.pageUrl,
        pages: activePreset.pages,
        panels: activePreset.panels,
      }),
      activePreset,
      availablePresets: listAvailablePresetsForBot(botId),
      creatorBlocks: CREATOR_CAPABILITY_BLOCKS,
      dshMarketplaceSamples: Object.freeze(listDshMarketplaceSamples()),
      market: market.listMarketCatalog(),
      lastConversionReport,
    });
  }

  async function getCodexWorkbenchView(options = {}) {
    const binding = assertCodexWorkbenchExecutor(options.bot, {
      instanceId: options.instanceId,
      selection: options.selection,
    });
    const botId = String(options.botId || options.bot?.id || '').trim();
    if (!botId) {
      throw makeCodeError('CODEX_REQUEST_INVALID', 'botId is required');
    }
    const activePreset = await resolveActivePreset(options.bot, botId);
    return buildViewObject(botId, binding, activePreset);
  }

  async function applyCodexWorkbenchPreset(options = {}) {
    const binding = assertCodexWorkbenchExecutor(options.bot, {
      instanceId: options.instanceId,
      selection: options.selection,
    });
    const botId = String(options.botId || options.bot?.id || '').trim();
    if (!botId) {
      throw makeCodeError('CODEX_REQUEST_INVALID', 'botId is required');
    }
    return withBotLock(botId, async () => {
      let nextPreset;
      if (options.preset && typeof options.preset === 'object') {
        nextPreset = validateCodexWorkbenchPreset({
          ...options.preset,
          source: options.preset.source || 'imported',
        });
        rememberCustomPreset(botId, nextPreset);
      } else {
        const builtinPreset = getBuiltinCodexPreset(options.presetId)
          || botCustomPresets.get(botId)?.get(String(options.presetId || '').trim())
          || market.getInstalledPresets().find(p => p.id === String(options.presetId || '').trim());
        if (!builtinPreset) {
          throw makeCodeError('CODEX_WORKBENCH_PRESET_NOT_FOUND', `Unknown Codex workbench preset "${String(options.presetId || '')}"`);
        }
        nextPreset = builtinPreset;
      }
      await persistPreset(options.bot, botId, nextPreset);
      return buildViewObject(botId, binding, nextPreset);
    });
  }

  async function generateCodexWorkbenchFromCreator(options = {}) {
    const binding = assertCodexWorkbenchExecutor(options.bot, {
      instanceId: options.instanceId,
      selection: options.selection,
    });
    const botId = String(options.botId || options.bot?.id || '').trim();
    if (!botId) {
      throw makeCodeError('CODEX_REQUEST_INVALID', 'botId is required');
    }
    return withBotLock(botId, async () => {
      const generatedPreset = generateCodexWorkbenchPreset({
        id: options.id,
        domain: options.domain,
        title: options.title,
        prompt: options.prompt,
        blocks: options.blocks,
        customFields: options.customFields,
      });
      rememberCustomPreset(botId, generatedPreset);
      await persistPreset(options.bot, botId, generatedPreset);
      const view = buildViewObject(botId, binding, generatedPreset);
      return Object.freeze({
        ...view,
        generatedPreset,
      });
    });
  }

  async function convertAndApplyDshWorkbench(options = {}) {
    const binding = assertCodexWorkbenchExecutor(options.bot, {
      instanceId: options.instanceId,
      selection: options.selection,
    });
    const botId = String(options.botId || options.bot?.id || '').trim();
    if (!botId) {
      throw makeCodeError('CODEX_REQUEST_INVALID', 'botId is required');
    }
    if (options.ipcUntrusted === true && options.callModel !== undefined) {
      throw makeCodeError('CODEX_IPC_FUNCTION_FORBIDDEN', 'Renderer IPC payload must not supply callModel functions');
    }
    const sourceManifest = options.manifest && typeof options.manifest === 'object'
      ? options.manifest
      : getDshMarketplaceSample(options.sampleId);
    if (!sourceManifest) {
      throw makeCodeError('DSH2CODEX_SOURCE_NOT_FOUND', 'Valid DSH plugin sampleId or manifest object is required');
    }
    return withBotLock(botId, async () => {
      const { preset, report } = convertDshToCodexPreset(sourceManifest, {
        strategy: options.strategy,
        targetBotId: options.targetBotId,
        domain: options.domain,
      });
      rememberCustomPreset(botId, preset);
      lastConversionReports.set(botId, { targetPresetId: preset.id, report });
      await persistPreset(options.bot, botId, preset);
      const view = buildViewObject(botId, binding, preset);
      return Object.freeze({
        ...view,
        convertedPreset: preset,
        conversionReport: report,
      });
    });
  }

  async function executeCodexWorkbenchAction(options = {}) {
    const binding = assertCodexWorkbenchExecutor(options.bot, {
      instanceId: options.instanceId,
      selection: options.selection,
    });
    if (options.ipcUntrusted === true && options.callModel !== undefined) {
      throw makeCodeError('CODEX_IPC_FUNCTION_FORBIDDEN', 'Renderer IPC payload must not supply callModel functions');
    }
    const botId = String(options.botId || options.bot?.id || '').trim();
    if (!botId) {
      throw makeCodeError('CODEX_REQUEST_INVALID', 'botId is required for Codex workbench actions');
    }
    if (typeof options.workbenchRevision !== 'string' || !HEX64_RE.test(options.workbenchRevision)) {
      throw makeCodeError('CODEX_WORKBENCH_REVISION_INVALID', 'workbenchRevision must be a 64-character lowercase hex digest');
    }
    if (typeof options.panelId !== 'string' || !options.panelId.trim()
        || typeof options.actionId !== 'string' || !options.actionId.trim()) {
      throw makeCodeError('CODEX_REQUEST_INVALID', 'panelId and actionId are required');
    }

    const nonceKey = typeof options.actionNonce === 'string' && options.actionNonce.trim()
      ? `${botId}:${options.workbenchRevision}:${options.panelId}:${options.actionId}:${options.actionNonce.trim()}`
      : null;

    return withBotLock(botId, async () => {
      if (nonceKey && nonceCache.has(nonceKey)) {
        return nonceCache.get(nonceKey);
      }

      const activePreset = await resolveActivePreset(options.bot, botId);
      const currentView = buildViewObject(botId, binding, activePreset);
      if (currentView.workbench.revision !== options.workbenchRevision) {
        throw makeCodeError('CODEX_WORKBENCH_STALE', 'Codex workbench revision is stale; please refresh view');
      }

      const panel = currentView.workbench.panels.find(p => p.id === options.panelId);
      const action = panel?.actions?.find(a => a.id === options.actionId);
      if (!panel || !action) {
        throw makeCodeError('CODEX_WORKBENCH_ACTION_UNAVAILABLE', `Workbench action "${options.panelId}.${options.actionId}" is unavailable`);
      }

      const sanitizedArgs = sanitizeActionArguments(options.arguments, panel);

      if (checkApproval) {
        const decision = await checkApproval({
          botId,
          workbenchRevision: options.workbenchRevision,
          panelId: panel.id,
          actionId: action.id,
          mode: action.mode,
          arguments: sanitizedArgs,
          actionNonce: options.actionNonce ?? null,
          approved: options.approved,
          confirmInHost: options.confirmInHost === true,
          ipcUntrusted: options.ipcUntrusted === true,
        });
        if (decision !== true && (!decision || decision.allowed !== true)) {
          throw makeCodeError(
            decision?.reason === 'USER_CANCELED' ? 'CODEX_WORKBENCH_APPROVAL_CANCELED' : 'CODEX_WORKBENCH_APPROVAL_REQUIRED',
            decision?.reason === 'USER_CANCELED' ? 'Codex workbench action canceled by user' : 'Host approval required for Codex workbench action',
          );
        }
        const recheckedPreset = await resolveActivePreset(options.bot, botId);
        const recheckedView = buildViewObject(botId, binding, recheckedPreset);
        if (recheckedView.workbench.revision !== options.workbenchRevision) {
          throw makeCodeError('CODEX_WORKBENCH_STALE', 'Codex workbench revision changed during approval');
        }
      }

      let outcome;
      try {
        if (action.mode === 'appserver_rpc') {
          if (!readAppServerRpc) {
            throw makeCodeError('CODEX_RPC_UNAVAILABLE', 'Host readAppServerRpc adapter is not configured');
          }
          outcome = await readAppServerRpc({
            bot: options.bot,
            botId,
            binding,
            method: action.rpcMethod,
            params: sanitizedArgs,
          });
        } else if (action.mode === 'bridge_l2') {
          if (!invokeBridgeTool) {
            throw makeCodeError('CODEX_BRIDGE_UNAVAILABLE', 'Host invokeBridgeTool adapter is not configured');
          }
          const bridgeArgs = { ...sanitizedArgs };
          if ((action.bridgeTool === 'l2_fetch' || action.bridgeTool === 'l2_v1_fetch') && !bridgeArgs.url && bridgeArgs.targetUrl) {
            bridgeArgs.url = bridgeArgs.targetUrl;
          }
          outcome = await invokeBridgeTool({
            bot: options.bot,
            botId,
            binding,
            toolName: action.bridgeTool,
            args: bridgeArgs,
          });
        } else if (action.mode === 'delegate_bot') {
          if (!invokeBridgeTool) {
            throw makeCodeError('CODEX_BRIDGE_UNAVAILABLE', 'Host invokeBridgeTool adapter is not configured');
          }
          const delegateArgs = {
            targetBotId: sanitizedArgs.targetBotId || '',
            task: sanitizedArgs.task || sanitizedArgs.topic || action.defaultTask || 'Codex workbench delegated task',
            input: sanitizedArgs.input && typeof sanitizedArgs.input === 'object' ? sanitizedArgs.input : sanitizedArgs,
            ...(sanitizedArgs.idempotencyKey ? { idempotencyKey: sanitizedArgs.idempotencyKey } : {}),
            ...(options.approved === true ? { approved: true } : {}),
            ...(options.confirmInHost === true ? { confirmInHost: true } : {}),
          };
          const receipt = await invokeBridgeTool({
            bot: options.bot,
            botId,
            binding,
            toolName: 'delegate_to_dsh_bot',
            args: delegateArgs,
          });
          const verification = verifyDelegationTaskReceipt(receipt);
          if (!verification.ok || !verification.verified) {
            throw makeCodeError(verification.code || 'TASK_RECEIPT_INVALID', 'Delegation receipt failed host verification');
          }
          outcome = { receipt, receiptVerified: true };
        } else if (action.mode === 'turn_template') {
          const compiledPrompt = compileTurnTemplate(action.promptTemplate, sanitizedArgs);
          if (!runTurnTemplate) {
            throw makeCodeError('CODEX_TURN_ADAPTER_UNAVAILABLE', 'Host runTurnTemplate adapter is not configured');
          }
          outcome = await runTurnTemplate({
            bot: options.bot,
            botId,
            binding,
            panelId: panel.id,
            actionId: action.id,
            prompt: compiledPrompt,
            arguments: sanitizedArgs,
          });
        } else {
          throw makeCodeError('CODEX_WORKBENCH_ACTION_UNAVAILABLE', `Unsupported action mode "${action.mode}"`);
        }
      } catch (error) {
        throw makeCodeError(
          error?.code || 'CODEX_WORKBENCH_ACTION_FAILED',
          redactSecrets(error?.message || 'Codex workbench action execution failed'),
        );
      }

      const finalResult = {
        ok: true,
        botId,
        panelId: panel.id,
        actionId: action.id,
        mode: action.mode,
        zeroLLM: action.zeroLLM,
        workbenchRevision: currentView.workbench.revision,
        result: outcome,
      };
      if (nonceKey) {
        rememberNonce(nonceKey, finalResult);
      }
      return finalResult;
    });
  }

  async function installCodexWorkbenchPlugin(options = {}) {
    const binding = assertCodexWorkbenchExecutor(options.bot, {
      instanceId: options.instanceId,
      selection: options.selection,
    });
    const botId = String(options.botId || options.bot?.id || '').trim();
    if (!botId) {
      throw makeCodeError('CODEX_REQUEST_INVALID', 'botId is required');
    }
    if (options.ipcUntrusted === true && options.callModel !== undefined) {
      throw makeCodeError('CODEX_IPC_FUNCTION_FORBIDDEN', 'Renderer IPC payload must not supply callModel functions');
    }
    return withBotLock(botId, async () => {
      const { plugin, preset, conversionReport } = market.installPlugin({
        pluginId: options.pluginId,
        packageName: options.packageName,
        sampleId: options.sampleId,
        presetId: options.presetId,
        plugin: options.plugin,
        manifest: options.manifest,
        strategy: options.strategy || 'auto',
        targetBotId: options.targetBotId,
        domain: options.domain,
      });
      rememberCustomPreset(botId, preset);
      if (conversionReport) {
        lastConversionReports.set(botId, { targetPresetId: preset.id, report: conversionReport });
      }
      if (options.mount !== false) {
        await persistPreset(options.bot, botId, preset);
      }
      const activePreset = options.mount !== false ? preset : await resolveActivePreset(options.bot, botId);
      const view = buildViewObject(botId, binding, activePreset);
      return Object.freeze({
        ...view,
        installedPlugin: plugin,
        conversionReport,
      });
    });
  }

  async function uninstallCodexWorkbenchPlugin(options = {}) {
    const binding = assertCodexWorkbenchExecutor(options.bot, {
      instanceId: options.instanceId,
      selection: options.selection,
    });
    const botId = String(options.botId || options.bot?.id || '').trim();
    if (!botId) {
      throw makeCodeError('CODEX_REQUEST_INVALID', 'botId is required');
    }
    return withBotLock(botId, async () => {
      const removed = market.uninstallPlugin(options.pluginId);
      const activePreset = await resolveActivePreset(options.bot, botId);
      const view = buildViewObject(botId, binding, activePreset);
      return Object.freeze({
        ...view,
        uninstalledPluginId: removed.pluginId,
        removed: removed.removed,
      });
    });
  }

  async function getCodexWorkbenchPageArtifact(options = {}) {
    assertCodexWorkbenchExecutor(options.bot, {
      instanceId: options.instanceId,
      selection: options.selection,
    });
    const botId = String(options.botId || options.bot?.id || '').trim();
    if (!botId) {
      throw makeCodeError('CODEX_REQUEST_INVALID', 'botId is required');
    }
    const targetPreset = options.presetId
      ? (getBuiltinCodexPreset(options.presetId)
        || botCustomPresets.get(botId)?.get(String(options.presetId).trim())
        || market.getInstalledPresets().find(p => p.id === String(options.presetId).trim())
        || options.presetId)
      : await resolveActivePreset(options.bot, botId);
    return market.getPageArtifact(targetPreset, options.format || 'html');
  }

  return Object.freeze({
    getCodexWorkbenchView,
    applyCodexWorkbenchPreset,
    generateCodexWorkbenchFromCreator,
    convertAndApplyDshWorkbench,
    installCodexWorkbenchPlugin,
    uninstallCodexWorkbenchPlugin,
    getCodexWorkbenchPageArtifact,
    executeCodexWorkbenchAction,
  });
}

module.exports = {
  assertCodexWorkbenchExecutor,
  createCodexStudioWorkbenchController,
  computeWorkbenchRevision,
  compileTurnTemplate,
};
