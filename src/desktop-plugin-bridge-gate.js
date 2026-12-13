'use strict';

// 4-Gate Fail-Closed Generic Plugin Bridge IPC Gate.
// Gate 4: L3 sandboxed-iframe / untrusted-frame isolation (PLUGIN_RPC_L3_FORBIDDEN)
// Gate 3: Source slot & desktop-host frame identity auth (PLUGIN_RPC_SOURCE_UNAUTHORIZED)
// Gate 1: Registered/enabled plugin + manifest rpcMethods whitelist (PLUGIN_RPC_METHOD_DENIED)
// Gate 2: Pure JSON + anti-prototype-pollution + validateValue schema (PLUGIN_RPC_SCHEMA_INVALID)
const { validateValue: defaultValidateValue, id: validatePluginId, MAX_DATA_BYTES } = require('./desktop-plugin-contract');
const { SUPPORTED_SLOTS } = require('./plugin-slot-bus');

const BRIDGE_CHANNELS = Object.freeze({
  INVOKE: 'plugin-bridge:invoke',
  COLLECT_SLOT_CARDS: 'plugin-bridge:collect-slot-cards',
  LIST_PLUGINS: 'plugin-bridge:list-plugins',
  SLOT_UPDATE: 'plugin-bridge:slot-update',
  EVENT: 'plugin-bridge:event',
});

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toJSON']);
const L3_TIERS = new Set(['l3', 'sandboxed-ui', 'sandboxed-iframe', 'iframe', 'untrusted', 'third-party-iframe']);
const L3_FRAME_KINDS = new Set(['sandboxed-iframe', 'l3-iframe', 'iframe', 'sandboxed-ui', 'untrusted']);
const L3_URL_RE = /^(?:about:srcdoc|data:|blob:|sandbox:|openbot-sandbox:)/i;
const TRUSTED_TIERS = new Set(['l0', 'l1', 'desktop-host', 'trusted-host', 'trusted-plugin', 'host', 'renderer-host']);
const TRUSTED_URL_RE = /^(?:file:\/\/|app:\/\/|openbot:\/\/)/i;
const WEB_URL_RE = /^https?:\/\//i;

function gateError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

function assertPureJsonValue(value, { code = 'PLUGIN_RPC_SCHEMA_INVALID', maxDepth = 24 } = {}) {
  const seen = new WeakSet();
  function walk(node, depth) {
    if (depth > maxDepth) throw gateError(code, 'Payload exceeds maximum nesting depth');
    if (node === null || typeof node === 'boolean' || typeof node === 'string') return node;
    if (typeof node === 'number') {
      if (!Number.isFinite(node)) throw gateError(code, 'Non-finite number rejected');
      return node;
    }
    if (typeof node !== 'object') throw gateError(code, `Non-JSON value type rejected: ${typeof node}`);
    const proto = Object.getPrototypeOf(node);
    if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) {
      throw gateError(code, 'Non-plain object or polluted prototype rejected');
    }
    if (seen.has(node)) throw gateError(code, 'Circular reference rejected');
    seen.add(node);
    try {
      const ownKeys = Reflect.ownKeys(node);
      if (ownKeys.length > 2048) throw gateError(code, 'Payload exceeds maximum field count');
      if (Array.isArray(node)) {
        if (proto !== Array.prototype || ownKeys.length !== node.length + 1) {
          throw gateError(code, 'Sparse or decorated arrays are forbidden');
        }
        return Array.from({ length: node.length }, (_, i) => {
          const desc = Object.getOwnPropertyDescriptor(node, String(i));
          if (!desc || !Object.hasOwn(desc, 'value')) throw gateError(code, 'Array getters are forbidden');
          return walk(desc.value, depth + 1);
        });
      }
      if (ownKeys.some(k => typeof k !== 'string')) throw gateError(code, 'Symbol keys are forbidden');
      const clean = {};
      for (const key of ownKeys) {
        if (FORBIDDEN_KEYS.has(key)) throw gateError(code, `Forbidden prototype-pollution key rejected: ${key}`);
        const desc = Object.getOwnPropertyDescriptor(node, key);
        if (!desc || !Object.hasOwn(desc, 'value')) throw gateError(code, `Accessor property rejected: ${key}`);
        clean[key] = walk(desc.value, depth + 1);
      }
      return clean;
    } finally {
      seen.delete(node);
    }
  }
  const result = walk(value, 0);
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_DATA_BYTES) {
    throw gateError(code, 'Payload exceeds maximum byte limit');
  }
  return result;
}

function createPluginRegistry(initial = []) {
  const map = new Map();
  function register(entry) {
    if (!entry || typeof entry !== 'object') throw gateError('PLUGIN_REGISTRY_INVALID', 'Plugin descriptor required');
    const pluginId = entry.id || entry.packId || entry.manifest?.id;
    validatePluginId(pluginId);
    map.set(pluginId, { ...entry, id: pluginId, enabled: entry.enabled !== false });
    return () => { if (map.get(pluginId)?.id === pluginId) map.delete(pluginId); };
  }
  for (const item of initial) register(item);
  return Object.freeze({
    register,
    unregister: pluginId => map.delete(pluginId),
    get: pluginId => map.get(pluginId) || null,
    has: pluginId => map.has(pluginId),
    list: () => [...map.values()],
  });
}

function resolveRegistry(registry) {
  if (!registry) return createPluginRegistry();
  if (registry instanceof Map) return { get: id => registry.get(id) || null, list: () => [...registry.values()] };
  if (typeof registry.get === 'function' && typeof registry.list === 'function') return registry;
  if (typeof registry === 'object') {
    return { get: id => (Object.hasOwn(registry, id) ? registry[id] : null), list: () => Object.values(registry) };
  }
  throw gateError('PLUGIN_REGISTRY_INVALID', 'Invalid plugin registry');
}

function resolveMethodSpec(plugin, method) {
  const source = plugin?.rpcMethods || plugin?.manifest?.rpcMethods;
  if (!source) return null;
  if (Array.isArray(source)) return source.find(item => item && (item.method === method || item.name === method)) || null;
  if (typeof source === 'object' && Object.hasOwn(source, method)) {
    const spec = source[method];
    return spec && typeof spec === 'object' ? spec : null;
  }
  return null;
}

function extractSenderInfo(senderEvent, meta) {
  const hasSender = Boolean(senderEvent && typeof senderEvent === 'object');
  const evt = hasSender ? senderEvent : {};
  const frame = evt.senderFrame && typeof evt.senderFrame === 'object' ? evt.senderFrame : null;
  const sender = evt.sender && typeof evt.sender === 'object' ? evt.sender : null;
  let frameUrl = '';
  if (typeof frame?.url === 'string') frameUrl = frame.url;
  else if (typeof evt.frameUrl === 'string') frameUrl = evt.frameUrl;
  else if (typeof evt.url === 'string') frameUrl = evt.url;
  else if (typeof sender?.getURL === 'function') { try { frameUrl = String(sender.getURL() || ''); } catch (_) {} }
  const hasParentFrame = Boolean(frame && (frame.parent != null || (frame.top && frame.top !== frame)));
  let isMainFrame = false;
  if (typeof evt.isMainFrame === 'boolean') isMainFrame = evt.isMainFrame;
  else if (frame && sender?.mainFrame) isMainFrame = frame === sender.mainFrame && !hasParentFrame;
  else if (frame) isMainFrame = !hasParentFrame;
  return {
    rawPresent: hasSender,
    webContentsId: sender?.id ?? evt.webContentsId ?? null,
    frameId: frame?.routingId ?? frame?.frameTreeNodeId ?? evt.frameId ?? null,
    frameUrl,
    origin: String(frame?.origin ?? evt.origin ?? ''),
    hasParentFrame,
    isMainFrame,
    callerTier: String(evt.callerTier ?? evt.tier ?? '').toLowerCase(),
    metaTier: String(meta?.callerTier ?? meta?.tier ?? '').toLowerCase(),
    frameKind: String(evt.frameKind ?? evt.sourceKind ?? frame?.frameKind ?? '').toLowerCase(),
    metaFrameKind: String(meta?.frameKind ?? meta?.sourceKind ?? '').toLowerCase(),
    packKind: String(evt.packKind ?? meta?.packKind ?? '').toLowerCase(),
    isSandboxedIframe: Boolean(
      evt.isSandboxedIframe || evt.sandboxed || evt.isIframe || evt.untrusted ||
      frame?.sandboxed || frame?.isSandboxedIframe || meta?.isSandboxedIframe || meta?.sandboxed
    ),
    senderSlotId: typeof evt.slotId === 'string' ? evt.slotId : '',
    metaSlotId: typeof meta?.slotId === 'string' ? meta.slotId : '',
    trusted: evt.trusted === true,
    raw: hasSender ? evt : null,
  };
}

function createPluginBridgeGate({
  registry,
  slotBus = null,
  validateValue = defaultValidateValue,
  authorizeSender = null,
  allowedSlots = SUPPORTED_SLOTS,
  allowedWebContentsIds = null,
  allowedFrameUrls = null,
} = {}) {
  const reg = resolveRegistry(registry);
  const validSlots = new Set(Array.isArray(allowedSlots) ? allowedSlots : SUPPORTED_SLOTS);
  const wcAllowlist = allowedWebContentsIds ? new Set(allowedWebContentsIds) : null;
  const urlAllowlist = allowedFrameUrls ? new Set(allowedFrameUrls) : null;

  function enforceGate4(info) {
    if (
      info.isSandboxedIframe || L3_TIERS.has(info.callerTier) || L3_TIERS.has(info.metaTier) ||
      L3_FRAME_KINDS.has(info.frameKind) || L3_FRAME_KINDS.has(info.metaFrameKind) ||
      info.packKind === 'sandboxed-ui' || info.origin === 'null' || L3_URL_RE.test(info.frameUrl) ||
      (info.hasParentFrame && (!info.frameUrl || /^about:blank$/i.test(info.frameUrl)))
    ) {
      throw gateError('PLUGIN_RPC_L3_FORBIDDEN', 'L3 sandboxed-iframe / untrusted frame is physically isolated from pluginBridge');
    }
  }

  function enforceGate3(info, context) {
    if (!info.rawPresent) throw gateError('PLUGIN_RPC_SOURCE_UNAUTHORIZED', 'Missing IPC sender identity');
    if (info.metaTier && info.callerTier && info.metaTier !== info.callerTier) {
      throw gateError('PLUGIN_RPC_SOURCE_UNAUTHORIZED', 'Caller tier mismatch between sender and metadata');
    }
    if (info.metaSlotId) {
      if (!validSlots.has(info.metaSlotId)) throw gateError('PLUGIN_RPC_SOURCE_UNAUTHORIZED', `Unregistered slot identity: ${info.metaSlotId}`);
      if (info.senderSlotId && info.metaSlotId !== info.senderSlotId) throw gateError('PLUGIN_RPC_SOURCE_UNAUTHORIZED', 'Spoofed slot identity mismatch');
    }
    if (info.senderSlotId && !validSlots.has(info.senderSlotId)) {
      throw gateError('PLUGIN_RPC_SOURCE_UNAUTHORIZED', `Unknown sender slot: ${info.senderSlotId}`);
    }
    if (typeof authorizeSender === 'function') {
      const verdict = authorizeSender(info, context);
      if (verdict !== true && !(verdict && typeof verdict === 'object' && verdict.ok === true)) {
        throw gateError('PLUGIN_RPC_SOURCE_UNAUTHORIZED', verdict?.reason || 'Sender rejected by host authorizer');
      }
      return;
    }
    if (wcAllowlist && !wcAllowlist.has(info.webContentsId)) throw gateError('PLUGIN_RPC_SOURCE_UNAUTHORIZED', 'Sender webContentsId is not authorized');
    if (urlAllowlist && !urlAllowlist.has(info.frameUrl)) throw gateError('PLUGIN_RPC_SOURCE_UNAUTHORIZED', 'Sender frame URL is not authorized');
    if (info.frameUrl && WEB_URL_RE.test(info.frameUrl) && !urlAllowlist?.has(info.frameUrl)) {
      throw gateError('PLUGIN_RPC_SOURCE_UNAUTHORIZED', 'Remote web frame is not authorized for pluginBridge');
    }
    const trustedTier = TRUSTED_TIERS.has(info.callerTier);
    const trustedUrl = Boolean(info.frameUrl && TRUSTED_URL_RE.test(info.frameUrl));
    const okMain = info.isMainFrame === true && (trustedTier || trustedUrl || info.trusted || Boolean(wcAllowlist?.has(info.webContentsId)));
    const okSlot = Boolean(info.senderSlotId && validSlots.has(info.senderSlotId) && (trustedTier || info.trusted || info.isMainFrame === true));
    if (!okMain && !okSlot) {
      throw gateError('PLUGIN_RPC_SOURCE_UNAUTHORIZED', 'Sender is neither an authorized desktop host frame nor a verified slot');
    }
  }

  function enforceGate1(pluginId, method) {
    if (typeof pluginId !== 'string' || !pluginId) throw gateError('PLUGIN_RPC_METHOD_DENIED', 'Invalid pluginId');
    try { validatePluginId(pluginId); } catch (_) { throw gateError('PLUGIN_RPC_METHOD_DENIED', `Invalid pluginId format: ${pluginId}`); }
    if (typeof method !== 'string' || !method || method.length > 120 || FORBIDDEN_KEYS.has(method)) {
      throw gateError('PLUGIN_RPC_METHOD_DENIED', 'Invalid RPC method name');
    }
    const plugin = reg.get(pluginId);
    if (!plugin || plugin.enabled === false || plugin.status === 'disabled' || plugin.status === 'suspended') {
      throw gateError('PLUGIN_RPC_METHOD_DENIED', `Plugin not registered or disabled: ${pluginId}`);
    }
    const methodSpec = resolveMethodSpec(plugin, method);
    if (!methodSpec) throw gateError('PLUGIN_RPC_METHOD_DENIED', `Method ${method} is not whitelisted for ${pluginId}`);
    return { plugin, methodSpec };
  }

  function enforceGate2(methodSpec, rawArgs) {
    const paramSchema = methodSpec.inputSchema || methodSpec.schema || methodSpec.input;
    if (!paramSchema || typeof paramSchema !== 'object') {
      throw gateError('PLUGIN_RPC_SCHEMA_INVALID', 'RPC method lacks a declared parameter schema');
    }
    const pureArgs = assertPureJsonValue(rawArgs === undefined ? {} : rawArgs, { code: 'PLUGIN_RPC_SCHEMA_INVALID' });
    try { return validateValue(paramSchema, pureArgs); } catch (err) {
      throw gateError('PLUGIN_RPC_SCHEMA_INVALID', `RPC schema validation failed: ${err?.message || err}`);
    }
  }

  async function invoke(rawRequest, senderEvent) {
    const rawMeta = rawRequest && typeof rawRequest === 'object' ? rawRequest.meta : undefined;
    const senderInfo = extractSenderInfo(senderEvent, rawMeta);
    enforceGate4(senderInfo);
    if (!rawRequest || typeof rawRequest !== 'object' || Array.isArray(rawRequest)) {
      throw gateError('PLUGIN_RPC_SCHEMA_INVALID', 'RPC request envelope must be a plain object');
    }
    for (const key of Reflect.ownKeys(rawRequest)) {
      if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key)) {
        throw gateError('PLUGIN_RPC_SCHEMA_INVALID', `Forbidden key on RPC envelope: ${String(key)}`);
      }
    }
    if (rawMeta !== undefined) assertPureJsonValue(rawMeta, { code: 'PLUGIN_RPC_SCHEMA_INVALID' });
    const { pluginId, method, args } = rawRequest;
    const effectiveSlotId = senderInfo.senderSlotId || senderInfo.metaSlotId || null;
    enforceGate3(senderInfo, { channel: BRIDGE_CHANNELS.INVOKE, pluginId, method, slotId: effectiveSlotId, meta: rawMeta });
    const { plugin, methodSpec } = enforceGate1(pluginId, method);
    if (Array.isArray(plugin.allowedSlots) && effectiveSlotId && !plugin.allowedSlots.includes(effectiveSlotId)) {
      throw gateError('PLUGIN_RPC_SOURCE_UNAUTHORIZED', `Slot ${effectiveSlotId} not allowed for plugin ${pluginId}`);
    }
    const validatedArgs = enforceGate2(methodSpec, args);
    const handler = typeof methodSpec.handler === 'function' ? methodSpec.handler
      : typeof plugin.handlers?.[method] === 'function' ? plugin.handlers[method]
      : typeof plugin.invoke === 'function' ? (a, ctx) => plugin.invoke(method, a, ctx) : null;
    if (!handler) throw gateError('PLUGIN_RPC_METHOD_DENIED', `No handler bound for ${pluginId}.${method}`);
    const callContext = deepFreeze({
      pluginId, method, slotId: effectiveSlotId,
      callerTier: senderInfo.callerTier || 'desktop-host',
      requestedAt: new Date().toISOString(),
    });
    const rawResult = await handler(validatedArgs, callContext);
    return assertPureJsonValue(rawResult === undefined ? null : rawResult, { code: 'PLUGIN_RPC_RESPONSE_INVALID' });
  }

  async function collectSlotCards(rawRequest, senderEvent) {
    const senderInfo = extractSenderInfo(senderEvent, rawRequest?.meta);
    enforceGate4(senderInfo);
    const req = typeof rawRequest === 'string'
      ? { slotId: rawRequest, query: {} }
      : assertPureJsonValue(rawRequest || {}, { code: 'PLUGIN_RPC_SCHEMA_INVALID' });
    enforceGate3(senderInfo, { channel: BRIDGE_CHANNELS.COLLECT_SLOT_CARDS, slotId: req.slotId || null });
    if (!slotBus || typeof slotBus.collectSlotCards !== 'function') throw gateError('PLUGIN_SLOT_UNAVAILABLE', 'PluginSlotBus is not configured');
    if (typeof req.slotId !== 'string' || !validSlots.has(req.slotId)) throw gateError('PLUGIN_SLOT_INVALID', `Unsupported slotId: ${String(req.slotId)}`);
    return slotBus.collectSlotCards(req.slotId, req.query || {});
  }

  async function listPlugins(senderEvent) {
    const senderInfo = extractSenderInfo(senderEvent);
    enforceGate4(senderInfo);
    enforceGate3(senderInfo, { channel: BRIDGE_CHANNELS.LIST_PLUGINS, slotId: senderInfo.senderSlotId || null });
    return deepFreeze(reg.list().map(p => {
      const rpcSource = p.rpcMethods || p.manifest?.rpcMethods || {};
      const methods = Array.isArray(rpcSource)
        ? rpcSource.map(m => m.method || m.name).filter(Boolean).sort()
        : Object.keys(rpcSource).filter(k => !FORBIDDEN_KEYS.has(k)).sort();
      return {
        id: p.id, name: typeof p.name === 'string' ? p.name : p.id,
        packKind: typeof p.packKind === 'string' ? p.packKind : 'trusted-plugin',
        version: typeof p.version === 'string' ? p.version : '1.0.0',
        enabled: p.enabled !== false, slots: Array.isArray(p.slots) ? [...p.slots] : [], rpcMethods: methods,
      };
    }).sort((a, b) => a.id.localeCompare(b.id)));
  }

  return Object.freeze({ channels: BRIDGE_CHANNELS, invoke, collectSlotCards, listPlugins });
}

function registerGenericPluginBridgeIpc(ipcMain, gate) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw gateError('PLUGIN_BRIDGE_IPC_INVALID', 'ipcMain with .handle() is required');
  if (!gate || typeof gate.invoke !== 'function') throw gateError('PLUGIN_BRIDGE_IPC_INVALID', 'PluginBridgeGate instance is required');
  ipcMain.handle(BRIDGE_CHANNELS.INVOKE, (event, payload) => gate.invoke(payload, event));
  ipcMain.handle(BRIDGE_CHANNELS.COLLECT_SLOT_CARDS, (event, payload) => gate.collectSlotCards(payload, event));
  ipcMain.handle(BRIDGE_CHANNELS.LIST_PLUGINS, (event) => gate.listPlugins(event));
  return Object.freeze({
    channels: [BRIDGE_CHANNELS.INVOKE, BRIDGE_CHANNELS.COLLECT_SLOT_CARDS, BRIDGE_CHANNELS.LIST_PLUGINS],
    unregister() {
      if (typeof ipcMain.removeHandler === 'function') {
        ipcMain.removeHandler(BRIDGE_CHANNELS.INVOKE);
        ipcMain.removeHandler(BRIDGE_CHANNELS.COLLECT_SLOT_CARDS);
        ipcMain.removeHandler(BRIDGE_CHANNELS.LIST_PLUGINS);
      }
    },
  });
}

module.exports = {
  BRIDGE_CHANNELS, FORBIDDEN_KEYS, assertPureJsonValue,
  createPluginRegistry, createPluginBridgeGate, registerGenericPluginBridgeIpc,
};
