'use strict';

const { assertNoSecretLiterals } = require('./deepseek-l2-tools');
const { makeCodeError } = require('./dsh-concept-manifest');
const { canonical, sha256Hex } = require('./task-receipt');
const {
  CODEX_WORKBENCH_PRESET_SCHEMA,
  CODEX_DOMAIN_PRESETS,
  derivePageSlug,
  validateCodexWorkbenchPreset,
  renderWorkbenchAgentMarkdown,
  renderWorkbenchLlmsTxt,
  renderStandaloneWorkbenchPageHtml,
} = require('./codex-workbench-presets');
const {
  DSH_MARKETPLACE_SAMPLES,
  getDshMarketplaceSample,
  convertDshToCodexPreset,
} = require('./dsh2codex-workbench');

const CODEX_WORKBENCH_MARKET_SCHEMA = 'openbot.codex-workbench-market/1';
const CODEX_WORKBENCH_PLUGIN_SCHEMA = 'openbot.codex-workbench-plugin/1';
const SAFE_PLUGIN_ID_RE = /^[a-zA-Z0-9@][a-zA-Z0-9._:/@-]{0,119}$/;

const ADAPTER_ARCHITECTURE = Object.freeze({
  schema: 'openbot.dsh2codex-adapter/1',
  eliminatesPerPluginAdapters: true,
  summary: 'dsh2codex 作为统一协议适配器（Adapter），直接把 DSH 插件市场（openbot.agent-plugin-catalog/1）的能力与工作台面板编译为 Codex AppServer 标准化工作台插件，无需为每个插件手写独立适配器。',
  layers: Object.freeze([
    Object.freeze({
      id: 'dsh-market-source',
      title: '1. DSH 插件市场契约 (dsh.fish / agent-plugin-catalog)',
      detail: '读取插件包的 capabilities、toolSchemas、workbench.panels 与 specialization，无需修改原 DSH 插件代码。',
    }),
    Object.freeze({
      id: 'dsh2codex-adapter',
      title: '2. dsh2codex 通用适配器层',
      detail: '自动将 JSON Schema 转译为表单控件，并将工具映射到 appserver_rpc / bridge_l2 (0-LLM) / turn_template / delegate_bot (TaskReceipt)。',
    }),
    Object.freeze({
      id: 'codex-workbench-plugin',
      title: '3. Codex Workbench Plugin + 独立 Pages',
      detail: '输出标准插件包 openbot.codex-workbench-plugin/1，附带 4 屏独立 Pages 与可复用预设，安装即挂载。',
    }),
  ]),
});

function normalizePluginId(raw) {
  const value = String(raw || '').trim();
  if (!SAFE_PLUGIN_ID_RE.test(value)) {
    throw makeCodeError('CODEX_MARKET_PLUGIN_INVALID', `Invalid plugin identifier "${value}"`);
  }
  return value;
}

function guessDomainFromCapabilities(text) {
  const lower = String(text || '').toLowerCase();
  if (/wedding|婚礼/.test(lower)) return 'wedding';
  if (/ecommerce|commerce|product|market|电商|选品/.test(lower)) return 'commerce';
  if (/security|audit|code|github|git|pr|工程|安全/.test(lower)) return 'engineering';
  if (/ops|daemon|health|monitor|运维|巡检/.test(lower)) return 'ops';
  if (/research|search|fetch|intel|调研|情报/.test(lower)) return 'research';
  return 'general';
}

/**
 * Adapt a live installed DSH Agent Plugin record (`openbot.agent-plugin-catalog/1`)
 * into a DSH manifest that `dsh2codex` can convert without any per-plugin adapter.
 */
function adaptCatalogRecordToDshManifest(record) {
  if (!record || typeof record !== 'object' || typeof record.id !== 'string') {
    throw makeCodeError('CODEX_MARKET_PLUGIN_INVALID', 'Invalid DSH catalog record');
  }
  const packageName = record.source?.packageName || record.id;
  const caps = Array.isArray(record.capabilities) ? record.capabilities : [];
  const capTitle = caps[0]?.title || packageName;
  const toolSchemas = Array.isArray(record.toolSchemas) ? record.toolSchemas : [];
  const tools = toolSchemas.length > 0
    ? toolSchemas.map(schema => ({
        name: String(schema.name || schema.id || 'dsh_tool').trim(),
        description: String(schema.description || capTitle || 'DSH plugin tool').slice(0, 240),
        parameters: schema.inputSchema || schema.parameters || { type: 'object', properties: {} },
        requiresDshRuntime: true,
      }))
    : caps.flatMap(cap => (cap.tools || []).map(toolName => ({
        name: String(toolName),
        description: `${cap.title || record.id} · ${toolName}`,
        parameters: {
          type: 'object',
          properties: {
            taskInput: { type: 'string', title: '任务参数', description: `${toolName} input`, default: '' },
          },
        },
        requiresDshRuntime: true,
      })));

  if (tools.length === 0) {
    tools.push({
      name: `${derivePageSlug(record.id, 'plugin').replace(/-/g, '_')}_run`,
      description: `${capTitle} 执行入口`,
      parameters: {
        type: 'object',
        properties: {
          goal: { type: 'string', title: '执行目标', description: '请描述希望通过此插件完成的任务', default: '' },
        },
      },
      requiresDshRuntime: true,
    });
  }

  return {
    id: record.id,
    name: record.id,
    packageName,
    version: record.version || '1.0.0',
    title: `${capTitle}（DSH 市场插件）`,
    domain: guessDomainFromCapabilities(`${record.id} ${packageName} ${capTitle}`),
    description: `从 DSH 插件市场目录（${packageName}@${record.version || 'latest'}）自动接入，经由 dsh2codex 适配器直接供 Codex 调用。`,
    tools,
    workbench: {
      panels: [
        {
          id: `${derivePageSlug(record.id, 'plugin').replace(/-/g, '_')}_panel`,
          title: `${capTitle} · DSH2Codex 适配面板`,
          description: `由 ${packageName} 声明能力自动生成（无需手写 Adapter）。`,
          actions: tools.slice(0, 6).map(tool => ({
            id: tool.name,
            title: tool.description || tool.name,
            tool: tool.name,
          })),
        },
      ],
    },
  };
}

function buildCodexWorkbenchPluginPackage(rawPreset, metadata = {}) {
  assertNoSecretLiterals(metadata, 'codex-workbench-plugin:metadata');
  const preset = rawPreset?.pages && rawPreset?.pageSlug ? rawPreset : validateCodexWorkbenchPreset(rawPreset);
  const slug = preset.pageSlug;
  const origin = metadata.origin || (preset.source === 'imported' ? 'dsh2codex-adapter' : 'zero-to-one');
  const pluginId = metadata.pluginId || (origin === 'dsh2codex-adapter' ? `dsh2codex.${preset.id}` : `codex.${preset.id}`);
  const packageName = metadata.packageName || `@codex-market/${slug}`;
  const version = String(metadata.version || '1.1.0');
  const body = {
    schema: CODEX_WORKBENCH_PLUGIN_SCHEMA,
    pluginId,
    packageName,
    version,
    origin,
    sourceOrigin: metadata.sourceOrigin || (preset.source === 'imported' ? 'dsh-marketplace-sample' : 'builtin'),
    adapter: metadata.adapter || (origin === 'dsh2codex-adapter'
      ? { engine: 'dsh2codex', mode: metadata.strategy || 'auto', eliminatesCustomAdapter: true, sourcePlugin: metadata.sourcePlugin || packageName }
      : { engine: 'codex-native', mode: 'zero-to-one', eliminatesCustomAdapter: true }),
    title: preset.title,
    description: preset.description,
    domain: preset.domain,
    presetId: preset.id,
    pageSlug: slug,
    pageUrl: preset.pageUrl,
    pages: preset.pages,
    panelCount: preset.panels.length,
    actionCount: preset.panels.reduce((sum, p) => sum + (p.actions?.length || 0), 0),
    preset,
  };
  const sha256 = sha256Hex(canonical(body));
  return Object.freeze({ ...body, sha256 });
}

/**
 * Create a standardized Codex Workbench Market manager where workbenches are
 * packaged as installable plugins and `dsh2codex` acts as the universal adapter
 * for DSH Market (`dsh.fish` / `openbot.agent-plugin-catalog/1`) plugins.
 */
function createCodexWorkbenchMarket(deps = {}) {
  const getInstalledDshPlugins = typeof deps.getInstalledDshPlugins === 'function' ? deps.getInstalledDshPlugins : () => [];
  const getInstalledMarketPlugins = typeof deps.getInstalledMarketPlugins === 'function' ? deps.getInstalledMarketPlugins : null;
  const saveInstalledMarketPlugins = typeof deps.saveInstalledMarketPlugins === 'function' ? deps.saveInstalledMarketPlugins : null;

  const memoryInstalled = new Map();

  function readInstalledMap() {
    if (getInstalledMarketPlugins) {
      const list = getInstalledMarketPlugins() || [];
      const map = new Map();
      for (const item of list) {
        if (item && typeof item.pluginId === 'string') {
          map.set(item.pluginId, item);
        }
      }
      return map;
    }
    return new Map(memoryInstalled);
  }

  function writeInstalledMap(map) {
    const entries = Array.from(map.values());
    if (saveInstalledMarketPlugins) {
      saveInstalledMarketPlugins(entries);
    } else {
      memoryInstalled.clear();
      for (const [k, v] of map.entries()) memoryInstalled.set(k, v);
    }
  }

  function buildBuiltinEntries() {
    const items = [];
    for (const preset of Object.values(CODEX_DOMAIN_PRESETS)) {
      const pkg = buildCodexWorkbenchPluginPackage(preset, {
        pluginId: `codex.${preset.id}`,
        packageName: `@codex-market/${preset.pageSlug}`,
        origin: 'zero-to-one',
        sourceOrigin: 'builtin',
        version: '1.1.0',
      });
      items.push(pkg);
    }
    for (const sample of DSH_MARKETPLACE_SAMPLES) {
      const { preset, report } = convertDshToCodexPreset(sample, { strategy: 'auto' });
      const pkg = buildCodexWorkbenchPluginPackage(preset, {
        pluginId: sample.id,
        packageName: sample.packageName,
        origin: 'dsh2codex-adapter',
        sourceOrigin: 'dsh-marketplace-sample',
        sourcePlugin: sample.packageName,
        strategy: report.strategy,
        version: '1.1.0',
      });
      items.push(pkg);
    }
    return items;
  }

  function buildLiveDshEntries(existingIds) {
    let raw = [];
    try {
      raw = getInstalledDshPlugins() || [];
    } catch (_) {
      raw = [];
    }
    const items = [];
    for (const rec of raw) {
      if (!rec || typeof rec.id !== 'string') continue;
      if (existingIds.has(rec.id)) continue;
      try {
        const manifest = adaptCatalogRecordToDshManifest(rec);
        const { preset, report } = convertDshToCodexPreset(manifest, { strategy: 'auto' });
        const pkg = buildCodexWorkbenchPluginPackage(preset, {
          pluginId: `dsh-live:${rec.id}`,
          packageName: manifest.packageName,
          origin: 'dsh2codex-adapter',
          sourceOrigin: 'dsh-live-catalog',
          sourcePlugin: rec.id,
          strategy: report.strategy,
          version: String(rec.version || '1.0.0'),
        });
        items.push(pkg);
      } catch (_) {}
    }
    return items;
  }

  function listMarketCatalog() {
    const installed = readInstalledMap();
    const builtins = buildBuiltinEntries();
    const seen = new Set(builtins.map(item => item.pluginId));
    const liveDsh = buildLiveDshEntries(seen);
    const catalog = [];

    for (const entry of [...builtins, ...liveDsh]) {
      seen.add(entry.pluginId);
      const saved = installed.get(entry.pluginId);
      catalog.push({
        pluginId: entry.pluginId,
        packageName: entry.packageName,
        version: entry.version,
        origin: entry.origin,
        sourceOrigin: entry.sourceOrigin,
        adapter: entry.adapter,
        title: entry.title,
        description: entry.description,
        domain: entry.domain,
        presetId: entry.presetId,
        pageSlug: entry.pageSlug,
        pageUrl: entry.pageUrl,
        panelCount: entry.panelCount,
        actionCount: entry.actionCount,
        installed: !!saved || entry.origin === 'zero-to-one',
        customInstalled: !!saved,
        sha256: saved?.sha256 || entry.sha256,
      });
    }

    for (const saved of installed.values()) {
      if (seen.has(saved.pluginId)) continue;
      catalog.push({
        pluginId: saved.pluginId,
        packageName: saved.packageName,
        version: saved.version,
        origin: saved.origin,
        sourceOrigin: saved.sourceOrigin || 'custom-plugin',
        adapter: saved.adapter,
        title: saved.title,
        description: saved.description,
        domain: saved.domain,
        presetId: saved.presetId,
        pageSlug: saved.pageSlug,
        pageUrl: saved.pageUrl,
        panelCount: saved.panelCount,
        actionCount: saved.actionCount,
        installed: true,
        customInstalled: true,
        sha256: saved.sha256,
      });
    }

    return Object.freeze({
      schema: CODEX_WORKBENCH_MARKET_SCHEMA,
      adapterArchitecture: ADAPTER_ARCHITECTURE,
      plugins: catalog,
      installedPlugins: Array.from(installed.values()),
    });
  }

  function resolvePluginPackage(request = {}) {
    assertNoSecretLiterals(request, 'codex-workbench-market:install');
    if (request.plugin && typeof request.plugin === 'object') {
      const p = request.plugin;
      if (p.schema && p.schema !== CODEX_WORKBENCH_PLUGIN_SCHEMA) {
        throw makeCodeError('CODEX_MARKET_PLUGIN_INVALID', `Unsupported plugin schema "${p.schema}"`);
      }
      if (!p.preset || typeof p.preset !== 'object') {
        throw makeCodeError('CODEX_MARKET_PLUGIN_INVALID', 'Plugin package must contain a preset object');
      }
      const preset = validateCodexWorkbenchPreset(p.preset);
      const pkg = buildCodexWorkbenchPluginPackage(preset, {
        pluginId: normalizePluginId(p.pluginId || `plugin.${preset.id}`),
        packageName: p.packageName || `@codex-market/${preset.pageSlug}`,
        version: p.version || '1.0.0',
        origin: p.origin === 'dsh2codex-adapter' ? 'dsh2codex-adapter' : 'zero-to-one',
        sourceOrigin: 'custom-plugin',
      });
      return { plugin: pkg, preset, conversionReport: null };
    }

    if (request.manifest && typeof request.manifest === 'object') {
      const manifest = request.manifest.capabilities && !request.manifest.tools && !request.manifest.workbench
        ? adaptCatalogRecordToDshManifest(request.manifest)
        : request.manifest;
      const { preset, report } = convertDshToCodexPreset(manifest, {
        strategy: request.strategy || 'auto',
        targetBotId: request.targetBotId,
        domain: request.domain,
      });
      const pkg = buildCodexWorkbenchPluginPackage(preset, {
        pluginId: normalizePluginId(request.pluginId || manifest.id || `dsh2codex.${preset.id}`),
        packageName: manifest.packageName || manifest.name || `@dsh-market/${preset.pageSlug}`,
        version: String(manifest.version || '1.0.0'),
        origin: 'dsh2codex-adapter',
        sourceOrigin: 'custom-plugin',
        sourcePlugin: manifest.packageName || manifest.name || manifest.id,
        strategy: report.strategy,
      });
      return { plugin: pkg, preset, conversionReport: report };
    }

    const query = normalizePluginId(request.pluginId || request.packageName || request.sampleId || request.presetId);
    const sample = getDshMarketplaceSample(query);
    if (sample) {
      const { preset, report } = convertDshToCodexPreset(sample, {
        strategy: request.strategy || 'auto',
        targetBotId: request.targetBotId,
        domain: request.domain,
      });
      const pkg = buildCodexWorkbenchPluginPackage(preset, {
        pluginId: sample.id,
        packageName: sample.packageName,
        origin: 'dsh2codex-adapter',
        sourceOrigin: 'dsh-marketplace-sample',
        sourcePlugin: sample.packageName,
        strategy: report.strategy,
        version: '1.1.0',
      });
      return { plugin: pkg, preset, conversionReport: report };
    }

    const builtinPreset = Object.values(CODEX_DOMAIN_PRESETS).find(
      p => p.id === query || `codex.${p.id}` === query || `@codex-market/${p.pageSlug}` === query,
    );
    if (builtinPreset) {
      const pkg = buildCodexWorkbenchPluginPackage(builtinPreset, {
        pluginId: `codex.${builtinPreset.id}`,
        packageName: `@codex-market/${builtinPreset.pageSlug}`,
        origin: 'zero-to-one',
        sourceOrigin: 'builtin',
        version: '1.1.0',
      });
      return { plugin: pkg, preset: builtinPreset, conversionReport: null };
    }

    let rawDsh = [];
    try { rawDsh = getInstalledDshPlugins() || []; } catch (_) { rawDsh = []; }
    const liveRec = rawDsh.find(rec => rec && (rec.id === query || `dsh-live:${rec.id}` === query || rec.source?.packageName === query));
    if (liveRec) {
      const manifest = adaptCatalogRecordToDshManifest(liveRec);
      const { preset, report } = convertDshToCodexPreset(manifest, {
        strategy: request.strategy || 'auto',
        targetBotId: request.targetBotId,
        domain: request.domain,
      });
      const pkg = buildCodexWorkbenchPluginPackage(preset, {
        pluginId: `dsh-live:${liveRec.id}`,
        packageName: manifest.packageName,
        origin: 'dsh2codex-adapter',
        sourceOrigin: 'dsh-live-catalog',
        sourcePlugin: liveRec.id,
        strategy: report.strategy,
        version: String(liveRec.version || '1.0.0'),
      });
      return { plugin: pkg, preset, conversionReport: report };
    }

    throw makeCodeError('CODEX_MARKET_PLUGIN_NOT_FOUND', `Workbench plugin "${query}" not found in codex-workbench-market`);
  }

  function installPlugin(request = {}) {
    const { plugin, preset, conversionReport } = resolvePluginPackage(request);
    const map = readInstalledMap();
    map.set(plugin.pluginId, plugin);
    writeInstalledMap(map);
    return {
      ok: true,
      plugin,
      preset,
      conversionReport,
      market: listMarketCatalog(),
    };
  }

  function uninstallPlugin(pluginId) {
    const key = normalizePluginId(pluginId);
    const map = readInstalledMap();
    const removed = map.delete(key);
    writeInstalledMap(map);
    return {
      ok: true,
      removed,
      pluginId: key,
      market: listMarketCatalog(),
    };
  }

  function getInstalledPresets() {
    const map = readInstalledMap();
    return Array.from(map.values()).map(pkg => validateCodexWorkbenchPreset(pkg.preset));
  }

  function getPageArtifact(presetOrId, format = 'html') {
    let preset = null;
    if (presetOrId && typeof presetOrId === 'object' && Array.isArray(presetOrId.panels)) {
      preset = validateCodexWorkbenchPreset(presetOrId);
    } else {
      const key = String(presetOrId || '').trim();
      const map = readInstalledMap();
      const fromInstalled = Array.from(map.values()).find(pkg => pkg.presetId === key || pkg.pluginId === key || pkg.pageSlug === key);
      if (fromInstalled) {
        preset = validateCodexWorkbenchPreset(fromInstalled.preset);
      } else {
        preset = Object.values(CODEX_DOMAIN_PRESETS).find(p => p.id === key || p.pageSlug === key) || null;
        if (!preset) {
          const sample = DSH_MARKETPLACE_SAMPLES.find(s => s.id === key || s.packageName === key);
          if (sample) preset = convertDshToCodexPreset(sample, { strategy: 'auto' }).preset;
        }
      }
    }
    if (!preset) {
      throw makeCodeError('CODEX_WORKBENCH_PRESET_NOT_FOUND', `Unknown workbench for page artifact "${String(presetOrId || '')}"`);
    }
    const fmt = String(format || 'html').toLowerCase();
    if (fmt === 'md' || fmt === 'markdown') {
      return {
        ok: true,
        format: 'md',
        pageSlug: preset.pageSlug,
        filename: `agents/${preset.pageSlug}.md`,
        content: renderWorkbenchAgentMarkdown(preset),
      };
    }
    if (fmt === 'llms' || fmt === 'llms.txt') {
      return {
        ok: true,
        format: 'llms.txt',
        pageSlug: preset.pageSlug,
        filename: 'llms.txt',
        content: renderWorkbenchLlmsTxt([preset]),
      };
    }
    if (fmt === 'plugin') {
      const pkg = buildCodexWorkbenchPluginPackage(preset);
      return {
        ok: true,
        format: 'plugin',
        pageSlug: preset.pageSlug,
        filename: `plugins/${preset.pageSlug}.plugin.json`,
        content: JSON.stringify(pkg, null, 2),
        plugin: pkg,
      };
    }
    if (fmt === 'pages') {
      return {
        ok: true,
        format: 'pages',
        pageSlug: preset.pageSlug,
        pageUrl: preset.pageUrl,
        pages: preset.pages,
      };
    }
    return {
      ok: true,
      format: 'html',
      pageSlug: preset.pageSlug,
      filename: preset.pageUrl,
      content: renderStandaloneWorkbenchPageHtml(preset),
    };
  }

  return Object.freeze({
    listMarketCatalog,
    installPlugin,
    uninstallPlugin,
    getInstalledPresets,
    getPageArtifact,
  });
}

module.exports = {
  CODEX_WORKBENCH_MARKET_SCHEMA,
  CODEX_WORKBENCH_PLUGIN_SCHEMA,
  ADAPTER_ARCHITECTURE,
  adaptCatalogRecordToDshManifest,
  buildCodexWorkbenchPluginPackage,
  createCodexWorkbenchMarket,
};
