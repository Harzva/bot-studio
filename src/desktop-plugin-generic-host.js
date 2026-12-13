'use strict';

const {
  MANIFEST_SCHEMA,
  id: validatePluginId,
  validateManifest,
  validateValue,
} = require('./desktop-plugin-contract');
const {
  BUILTIN_PROFILES,
  BUILTIN_PROFILE_IDS,
  resolveProfileSpec,
  computerManifest,
  validateExport,
} = require('./desktop-plugin-host-profiles');

function hostError(message, code) {
  return Object.assign(new Error(message), { code });
}

function normalizeCustomSpec(spec) {
  let manifest = spec.manifest || null;
  if (manifest && manifest.schema === MANIFEST_SCHEMA) {
    manifest = validateManifest(manifest);
  }
  const pluginId = spec.pluginId || manifest?.id;
  if (typeof pluginId !== 'string' || !pluginId.trim()) {
    throw hostError('Generic plugin host spec requires pluginId or manifest.id', 'GENERIC_PLUGIN_HOST_INVALID_SPEC');
  }
  validatePluginId(pluginId);

  const profileId = typeof spec.profileId === 'string' && spec.profileId.trim() ? spec.profileId.trim() : pluginId;
  const methodSchemas = { ...(spec.methodSchemas || {}) };
  const manifestMethods = [];
  const manifestContributions = [];

  if (manifest?.contributions) {
    for (const surface of ['tools', 'actions', 'settings', 'panels']) {
      for (const item of manifest.contributions[surface] || []) {
        manifestContributions.push(item);
        manifestMethods.push(item.method);
        if (!methodSchemas[item.method]) {
          methodSchemas[item.method] = { input: item.input, capabilities: item.capabilities };
        }
        if (!methodSchemas[item.id]) {
          methodSchemas[item.id] = { input: item.input, capabilities: item.capabilities };
        }
      }
    }
  }

  const handlers = spec.handlers && typeof spec.handlers === 'object' ? { ...spec.handlers } : {};
  const capabilities = Object.freeze([
    ...new Set([
      ...(Array.isArray(spec.capabilities) ? spec.capabilities : []),
      ...(Array.isArray(manifest?.capabilities) ? manifest.capabilities : []),
    ]),
  ]);
  const rpcMethods = Object.freeze([
    ...new Set([
      ...(Array.isArray(spec.rpcMethods) ? spec.rpcMethods : []),
      ...manifestMethods,
      ...Object.keys(handlers),
    ]),
  ]);

  return {
    ...spec,
    pluginId,
    profileId,
    manifest,
    capabilities,
    rpcMethods,
    methodSchemas,
    manifestContributions,
    handlers,
  };
}

function createDeclarativeRuntime(spec, deps) {
  const state = typeof spec.createState === 'function' ? spec.createState(deps) : {};
  let busyCount = 0;

  async function runHandler(method, input = {}, options = {}) {
    const handler = spec.handlers[method];
    if (typeof handler !== 'function') {
      throw hostError(`Plugin host "${spec.pluginId}" does not implement method "${method}"`, 'GENERIC_PLUGIN_HOST_METHOD_NOT_FOUND');
    }
    const schemaEntry = spec.methodSchemas[method];
    const validatedInput = schemaEntry?.input ? validateValue(schemaEntry.input, input) : input;
    busyCount += 1;
    try {
      const result = await handler(validatedInput, { ...options, pluginId: spec.pluginId, deps, state });
      return schemaEntry?.output ? validateValue(schemaEntry.output, result) : result;
    } finally {
      busyCount -= 1;
    }
  }

  const broker = {};
  for (const contrib of spec.manifestContributions) {
    const handlerKey = typeof spec.handlers[contrib.method] === 'function'
      ? contrib.method
      : (typeof spec.handlers[contrib.id] === 'function' ? contrib.id : null);
    if (!handlerKey) continue;
    broker[contrib.id] = {
      capability: contrib.capabilities?.[0],
      input: contrib.input,
      output: spec.methodSchemas[handlerKey]?.output || spec.methodSchemas[contrib.id]?.output,
      async invoke(input, ctx) {
        if (typeof ctx?.assertCurrent === 'function') ctx.assertCurrent();
        if (ctx?.pluginId && ctx.pluginId !== spec.pluginId) {
          throw hostError(`Broker scope mismatch for plugin "${spec.pluginId}"`, 'GENERIC_PLUGIN_HOST_SCOPE');
        }
        return runHandler(handlerKey, input, { ctx, scope: ctx?.scope });
      },
    };
  }

  return {
    broker,
    facade: typeof spec.createFacade === 'function' ? spec.createFacade({ deps, state, invoke: runHandler }) : {},
    isBusy: () => busyCount > 0,
    getStatus: () => (typeof spec.onStatus === 'function' ? spec.onStatus({ deps, state, busy: busyCount > 0 }) : { ready: true }),
    getHealth: () => (typeof spec.onHealth === 'function' ? spec.onHealth({ deps, state, busy: busyCount > 0 }) : { ok: true }),
    start: () => spec.onStart?.({ deps, state }),
    stop: () => spec.onStop?.({ deps, state }),
    sync: () => spec.onSync?.({ deps, state }),
    invokeMethod: runHandler,
    close: () => spec.onDispose?.({ deps, state }),
  };
}

/**
 * Contract-driven unified desktop plugin host.
 * Accepts either a built-in profile ID ('algorithm', 'botbar', 'capture', 'computer', 'n8n'
 * or their canonical pluginIds) or an arbitrary declarative manifest-driven host spec.
 */
function createGenericPluginHost(specOrProfileId, deps = {}) {
  const rawSpec = resolveProfileSpec(specOrProfileId);
  const spec = typeof rawSpec.createRuntime === 'function' ? rawSpec : normalizeCustomSpec(rawSpec);
  const runtime = typeof spec.createRuntime === 'function'
    ? spec.createRuntime(deps)
    : createDeclarativeRuntime(spec, deps);

  const pluginId = spec.pluginId;
  const profileId = spec.profileId || pluginId;
  const capabilities = Object.freeze([...(spec.capabilities || [])]);
  const rpcMethods = Object.freeze([...(spec.rpcMethods || [])]);
  const manifest = spec.manifest || null;
  const broker = runtime.broker || {};

  let lifecycleState = 'idle';
  let disposed = false;

  function assertNotDisposed() {
    if (disposed) {
      throw hostError(`Plugin host "${pluginId}" has been disposed`, 'GENERIC_PLUGIN_HOST_DISPOSED');
    }
  }

  async function start() {
    assertNotDisposed();
    if (lifecycleState === 'running') return status();
    await runtime.start?.();
    lifecycleState = 'running';
    return status();
  }

  async function stop() {
    if (disposed || lifecycleState === 'stopped') return status();
    await runtime.stop?.();
    lifecycleState = 'stopped';
    return status();
  }

  function status() {
    const detail = typeof runtime.getStatus === 'function' ? runtime.getStatus() : {};
    return {
      ...detail,
      pluginId,
      profileId,
      state: lifecycleState,
      busy: Boolean(detail?.busy ?? runtime.isBusy?.()),
    };
  }

  function health() {
    if (disposed) {
      return { ok: false, pluginId, profileId, state: 'disposed', busy: false, checkedAt: Date.now() };
    }
    try {
      const detail = typeof runtime.getHealth === 'function' ? runtime.getHealth() : { ok: true };
      return {
        ok: detail?.ok !== false,
        ...detail,
        pluginId,
        profileId,
        state: lifecycleState,
        busy: Boolean(detail?.busy ?? runtime.isBusy?.()),
        checkedAt: Date.now(),
      };
    } catch (error) {
      return {
        ok: false,
        pluginId,
        profileId,
        state: lifecycleState,
        busy: Boolean(runtime.isBusy?.()),
        error: error.message,
        code: error.code || 'GENERIC_PLUGIN_HOST_HEALTH_FAILED',
        checkedAt: Date.now(),
      };
    }
  }

  async function invoke(methodOrPayload, args, options) {
    assertNotDisposed();
    if (methodOrPayload && typeof methodOrPayload === 'object' && !Array.isArray(methodOrPayload) && typeof runtime.invokeRaw === 'function') {
      return runtime.invokeRaw(methodOrPayload, args);
    }
    if (typeof methodOrPayload !== 'string' || !methodOrPayload.trim()) {
      throw hostError(`Plugin host "${pluginId}" invoke requires a method name`, 'GENERIC_PLUGIN_HOST_INVALID_METHOD');
    }
    if (typeof runtime.invokeMethod !== 'function') {
      throw hostError(`Plugin host "${pluginId}" does not support method invocation`, 'GENERIC_PLUGIN_HOST_METHOD_NOT_FOUND');
    }
    return runtime.invokeMethod(methodOrPayload, args, options);
  }

  function sync() {
    if (disposed) return;
    runtime.sync?.();
  }

  async function dispose() {
    if (disposed) return { pluginId, profileId, state: lifecycleState };
    try {
      await runtime.close?.();
      disposed = true;
      lifecycleState = 'disposed';
      return { pluginId, profileId, state: lifecycleState };
    } catch (error) {
      lifecycleState = 'error';
      throw error;
    }
  }

  const host = {
    pluginId,
    profileId,
    manifest,
    capabilities,
    rpcMethods,
    broker,
    get state() { return lifecycleState; },
    get busy() { return Boolean(runtime.isBusy?.()); },
    start,
    stop,
    status,
    health,
    invoke,
    sync,
    dispose,
    close: dispose,
  };

  if (runtime.facade && typeof runtime.facade === 'object') {
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(runtime.facade))) {
      if (['pluginId', 'profileId', 'broker', 'start', 'stop', 'status', 'health', 'invoke', 'sync', 'dispose', 'close', 'state', 'busy'].includes(key)) {
        continue;
      }
      Object.defineProperty(host, key, descriptor);
    }
  }

  return host;
}

// ---------------------------------------------------------------------------
// Compatibility Host Factories (1:1 drop-in replacements for the 5 deleted files)
// ---------------------------------------------------------------------------
const createAlgorithmHost = deps => createGenericPluginHost('algorithm', deps);
const createBotbarHost = deps => createGenericPluginHost('botbar', deps);
const createCaptureHost = deps => createGenericPluginHost('capture', deps);
const createComputerHost = deps => createGenericPluginHost('computer', deps);
const createN8nHost = deps => createGenericPluginHost('n8n', deps);

const createDesktopAlgorithmHost = createAlgorithmHost;
const createDesktopBotBarHost = createBotbarHost;
const createDesktopCaptureHost = createCaptureHost;
const createDesktopComputerHost = createComputerHost;
const createN8nWorkflowsHost = createN8nHost;

// ---------------------------------------------------------------------------
// Unified Generic Plugin Host Registry
// ---------------------------------------------------------------------------
function createGenericPluginHostRegistry(defaultDeps = {}) {
  const hostsByPluginId = new Map();
  const aliasToPluginId = new Map();

  function resolveId(id) {
    if (hostsByPluginId.has(id)) return id;
    if (aliasToPluginId.has(id)) return aliasToPluginId.get(id);
    const builtin = BUILTIN_PROFILES[id];
    if (builtin && hostsByPluginId.has(builtin.pluginId)) return builtin.pluginId;
    return null;
  }

  function register(specOrHost, hostDeps = {}) {
    const isInstance = specOrHost && typeof specOrHost === 'object'
      && typeof specOrHost.pluginId === 'string'
      && typeof specOrHost.status === 'function'
      && typeof specOrHost.dispose === 'function';
    const host = isInstance
      ? specOrHost
      : createGenericPluginHost(specOrHost, { ...defaultDeps, ...hostDeps });

    hostsByPluginId.set(host.pluginId, host);
    if (host.profileId && host.profileId !== host.pluginId) {
      aliasToPluginId.set(host.profileId, host.pluginId);
    }
    return host;
  }

  function unregister(id) {
    const key = resolveId(id);
    if (!key) return false;
    const host = hostsByPluginId.get(key);
    hostsByPluginId.delete(key);
    if (host?.profileId) aliasToPluginId.delete(host.profileId);
    return true;
  }

  function get(id) {
    const key = resolveId(id);
    return key ? hostsByPluginId.get(key) : null;
  }

  function requireHost(id) {
    const host = get(id);
    if (!host) {
      throw hostError(`Desktop plugin host "${id}" is not registered`, 'GENERIC_PLUGIN_HOST_NOT_FOUND');
    }
    return host;
  }

  function list() {
    return [...hostsByPluginId.values()].map(host => ({
      pluginId: host.pluginId,
      profileId: host.profileId,
      state: host.state,
      busy: host.busy,
      capabilities: host.capabilities,
      rpcMethods: host.rpcMethods,
    }));
  }

  function getBroker() {
    const merged = {};
    for (const host of hostsByPluginId.values()) {
      Object.assign(merged, host.broker || {});
    }
    return merged;
  }

  async function startAll() {
    const results = [];
    for (const host of hostsByPluginId.values()) results.push(await host.start());
    return results;
  }

  async function stopAll() {
    const results = [];
    for (const host of hostsByPluginId.values()) results.push(await host.stop());
    return results;
  }

  function syncAll() {
    for (const host of hostsByPluginId.values()) host.sync();
  }

  async function disposeAll() {
    const entries = [...hostsByPluginId.values()];
    const settled = await Promise.allSettled(entries.map(host => host.dispose()));
    hostsByPluginId.clear();
    aliasToPluginId.clear();
    const errors = settled.filter(item => item.status === 'rejected').map(item => item.reason);
    if (errors.length) throw new AggregateError(errors, 'Generic plugin host registry cleanup incomplete');
  }

  return {
    register,
    unregister,
    get,
    has: id => resolveId(id) !== null,
    list,
    getStatus: id => requireHost(id).status(),
    getHealth: id => requireHost(id).health(),
    invoke: (id, method, args, options) => requireHost(id).invoke(method, args, options),
    getBroker,
    startAll,
    stopAll,
    syncAll,
    disposeAll,
    close: disposeAll,
    createAlgorithmHost: opts => register('algorithm', opts),
    createBotbarHost: opts => register('botbar', opts),
    createCaptureHost: opts => register('capture', opts),
    createComputerHost: opts => register('computer', opts),
    createN8nHost: opts => register('n8n', opts),
    createDesktopAlgorithmHost: opts => register('algorithm', opts),
    createDesktopBotBarHost: opts => register('botbar', opts),
    createDesktopCaptureHost: opts => register('capture', opts),
    createDesktopComputerHost: opts => register('computer', opts),
    createN8nWorkflowsHost: opts => register('n8n', opts),
  };
}

/**
 * Convenience composition helper for src/desktop-plugin-host.js and src/main-domains/plugin-hosts.js.
 */
function createLegacyCompatibleHosts(deps = {}) {
  const {
    getService,
    resolveBot,
    home,
    algorithmLab,
    assertOpen,
    nativeCaptureOptions,
    nativeBotBarOptions,
    nativeComputerOptions,
    execPath,
    n8n,
  } = deps;
  const registry = createGenericPluginHostRegistry();
  const algorithm = registry.createAlgorithmHost({ getService, resolveBot, home, lab: algorithmLab, assertOpen });
  const botbar = registry.createBotbarHost({ getService, resolveBot, nativeOptions: nativeBotBarOptions });
  const capture = typeof getService === 'function' && typeof resolveBot === 'function'
    ? registry.createCaptureHost({ getService, resolveBot, nativeOptions: nativeCaptureOptions, execPath })
    : null;
  const computer = typeof getService === 'function' && typeof resolveBot === 'function'
    ? registry.createComputerHost({ getService, resolveBot, nativeOptions: nativeComputerOptions })
    : null;
  const n8nHost = registry.createN8nHost(n8n || {});

  return {
    registry,
    algorithm,
    botbar,
    capture,
    computer,
    n8n: n8nHost,
    get broker() { return registry.getBroker(); },
    syncAll: () => registry.syncAll(),
    disposeAll: () => registry.disposeAll(),
  };
}

module.exports = {
  BUILTIN_PROFILE_IDS,
  resolveProfileSpec,
  createGenericPluginHost,
  createGenericPluginHostRegistry,
  createLegacyCompatibleHosts,
  createAlgorithmHost,
  createBotbarHost,
  createCaptureHost,
  createComputerHost,
  createN8nHost,
  createDesktopAlgorithmHost,
  createDesktopBotBarHost,
  createDesktopCaptureHost,
  createDesktopComputerHost,
  createN8nWorkflowsHost,
  computerManifest,
  validateExport,
};
