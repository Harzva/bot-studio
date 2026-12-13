'use strict';

// Wave 3 L3 <iframe sandbox="allow-scripts"> Contribution Slots Host Runtime.
// Enforces:
// - Exact sandbox="allow-scripts" ONLY (hard-rejects allow-same-origin, allow-top-navigation, allow-popups, etc.)
// - Zero Electron preload, zero Node integration, zero direct ipcRenderer exposure
// - Strict CSP header & meta injection
// - Fail-closed permission approval checks before mounting and on every Guest -> Host RPC
// - MessageChannel JSON-RPC 2.0 (openbot.slot.v1) lifecycle & fault/timeout isolation
const crypto = require('node:crypto');
const {
  HOST_API_VERSION,
  plain,
  validateValue,
  validateUiSlot,
  assertSlotPermissionsApproved,
} = require('./desktop-plugin-contract');
const {
  SLOT_PROTOCOL,
  MAX_RPC_PAYLOAD_BYTES,
  GUEST_RPC_METHODS,
  GUEST_RPC_PARAM_SCHEMAS,
  encodeRpcRequest,
  encodeRpcResponse,
  encodeRpcError,
  decodeSlotEnvelope,
  attachMessagePortListener,
  auditSandboxedBundleHtml,
} = require('./sandboxed-slot-bridge');

const REQUIRED_IFRAME_SANDBOX = 'allow-scripts';

const FORBIDDEN_SANDBOX_FLAGS = Object.freeze([
  'allow-same-origin',
  'allow-top-navigation',
  'allow-top-navigation-by-user-activation',
  'allow-top-navigation-to-custom-protocols',
  'allow-popups',
  'allow-popups-to-escape-sandbox',
  'allow-modals',
  'allow-pointer-lock',
  'allow-forms',
  'allow-downloads',
  'allow-presentation',
  'allow-storage-access-by-user-activation',
]);

const STRICT_SLOT_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const SENSITIVE_FIELD_RE = /(?:key|secret|token|password|credential|auth|cookie|private)/i;

function makeError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function validateSandboxAttribute(rawSandbox) {
  if (typeof rawSandbox !== 'string' || !rawSandbox.trim()) {
    throw makeError('SANDBOX_ATTRIBUTE_INVALID', 'iframe sandbox attribute must be explicitly set to "allow-scripts"');
  }
  const tokens = rawSandbox.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const forbidden = tokens.filter(t => FORBIDDEN_SANDBOX_FLAGS.includes(t) || t !== REQUIRED_IFRAME_SANDBOX);
  if (forbidden.length > 0) {
    throw makeError(
      'SANDBOX_ATTRIBUTE_FORBIDDEN',
      `Forbidden iframe sandbox token(s): [${forbidden.join(', ')}]. Only sandbox="allow-scripts" is permitted.`,
      { forbiddenFlags: forbidden }
    );
  }
  if (tokens.length !== 1 || tokens[0] !== REQUIRED_IFRAME_SANDBOX) {
    throw makeError('SANDBOX_ATTRIBUTE_INVALID', 'iframe sandbox attribute must be strictly "allow-scripts"');
  }
  return REQUIRED_IFRAME_SANDBOX;
}

function injectStrictCsp(rawHtml, csp = STRICT_SLOT_CSP) {
  const source = Buffer.isBuffer(rawHtml) ? rawHtml.toString('utf8') : String(rawHtml ?? '');
  // Strip any guest-supplied CSP meta tag so untrusted markup cannot weaken CSP.
  const stripped = source.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?\s*content-security-policy\s*["']?[^>]*>/gi, '');
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
  let html;
  if (/<head\b[^>]*>/i.test(stripped)) {
    html = stripped.replace(/<head\b([^>]*)>/i, `<head$1>\n  ${metaTag}`);
  } else if (/<html\b[^>]*>/i.test(stripped)) {
    html = stripped.replace(/<html\b([^>]*)>/i, `<html$1>\n<head>\n  ${metaTag}\n</head>`);
  } else {
    html = `<!doctype html>\n<html>\n<head>\n  ${metaTag}\n</head>\n<body>\n${stripped}\n</body>\n</html>`;
  }
  return {
    html,
    csp,
    headers: Object.freeze({
      'Content-Security-Policy': csp,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    }),
  };
}

function scrubSensitiveData(value, depth = 0) {
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => scrubSensitiveData(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_FIELD_RE.test(k)) continue;
    out[k] = scrubSensitiveData(v, depth + 1);
  }
  return out;
}

function resolveSlotSpec({ manifest, slotId, slotSpec }) {
  if (slotSpec) return validateUiSlot(slotSpec);
  if (!manifest || !Array.isArray(manifest.uiSlots) || manifest.uiSlots.length === 0) {
    throw makeError('UI_SLOT_NOT_FOUND', 'Manifest does not declare any uiSlots');
  }
  const found = slotId
    ? manifest.uiSlots.find(s => s && s.id === slotId)
    : manifest.uiSlots[0];
  if (!found) {
    throw makeError('UI_SLOT_NOT_FOUND', `uiSlot "${String(slotId)}" not found in manifest`);
  }
  return validateUiSlot(found);
}

function buildSandboxedSlotDescriptor({
  pluginId,
  manifest = null,
  slotId = null,
  slotSpec = null,
  entryHtml,
  entryPath = null,
  approvedGrants = null,
  sandbox = REQUIRED_IFRAME_SANDBOX,
} = {}) {
  const validatedSandbox = validateSandboxAttribute(sandbox);
  const spec = resolveSlotSpec({ manifest, slotId, slotSpec });
  const resolvedPluginId = pluginId || manifest?.id;
  if (!resolvedPluginId || typeof resolvedPluginId !== 'string') {
    throw makeError('UI_SLOT_INVALID', 'pluginId is required to build a sandboxed slot descriptor');
  }

  // Fail-closed permission approval gate before any markup/container is prepared.
  const grantedPermissions = assertSlotPermissionsApproved({
    pluginId: resolvedPluginId,
    slotId: spec.id,
    requestedPermissions: spec.permissions,
    approvedGrants,
  });

  // Static security audit of the guest HTML bundle.
  const audit = auditSandboxedBundleHtml(entryHtml, entryPath || spec.entry);
  if (!audit.ok) {
    const first = audit.violations[0];
    throw makeError(
      first?.code || 'SANDBOX_HTML_AUDIT_FAILED',
      `Sandboxed slot HTML failed security audit: ${first?.message || 'forbidden pattern detected'}`,
      { violations: audit.violations }
    );
  }

  const injected = injectStrictCsp(entryHtml, STRICT_SLOT_CSP);

  return Object.freeze({
    protocol: SLOT_PROTOCOL,
    hostApiVersion: HOST_API_VERSION,
    pluginId: resolvedPluginId,
    slotId: spec.id,
    targetSlot: spec.slot,
    title: spec.title,
    type: 'sandboxed-iframe',
    sandbox: validatedSandbox,
    csp: injected.csp,
    cspHeaders: injected.headers,
    preload: null,
    nodeIntegration: false,
    contextIsolation: true,
    ipcRendererExposed: false,
    grantedPermissions,
    srcdoc: injected.html,
    iframeAttributes: Object.freeze({
      sandbox: validatedSandbox,
      referrerpolicy: 'no-referrer',
      loading: 'lazy',
      'data-openbot-slot': spec.slot,
      'data-openbot-plugin': resolvedPluginId,
      'data-openbot-slot-id': spec.id,
    }),
  });
}

function normalizeGrantStore(initialGrants) {
  const store = new Map();
  if (!initialGrants) return store;
  const entries = initialGrants instanceof Map
    ? [...initialGrants.entries()]
    : (typeof initialGrants === 'object' ? Object.entries(initialGrants) : []);
  for (const [key, val] of entries) {
    if (Array.isArray(val) || val instanceof Set) {
      store.set(key, new Set(val));
    } else if (val && typeof val === 'object') {
      const s = new Set();
      for (const [p, allowed] of Object.entries(val)) {
        if (allowed === true) s.add(p);
      }
      store.set(key, s);
    }
  }
  return store;
}

function createSandboxedSlotHost({
  approvedGrants = null,
  themeProvider = () => ({ mode: 'dark', accent: '#3b82f6' }),
  workspaceSummaryProvider = () => ({ workspaceName: 'default', botCount: 0, activeTasks: 0 }),
  onToast = () => {},
  maxRpcPerSecond = 30,
  maxPayloadBytes = MAX_RPC_PAYLOAD_BYTES,
  lifecycleTimeoutMs = 1500,
  storageMaxKeys = 64,
} = {}) {
  const grants = normalizeGrantStore(approvedGrants);
  const sessions = new Map();
  const isolatedStorage = new Map();
  let rpcSeq = 0;

  function grantKey(pluginId, slotId) {
    return slotId ? `${pluginId}:${slotId}` : pluginId;
  }

  function grantPermissions(pluginId, permissions, { slotId = null } = {}) {
    const key = grantKey(pluginId, slotId);
    const set = grants.get(key) || new Set();
    for (const perm of permissions || []) set.add(perm);
    grants.set(key, set);
    return [...set];
  }

  function revokePermissions(pluginId, { slotId = null, permissions = null } = {}) {
    const key = grantKey(pluginId, slotId);
    if (!permissions) {
      grants.delete(key);
      return;
    }
    const set = grants.get(key);
    if (!set) return;
    for (const perm of permissions) set.delete(perm);
    if (set.size === 0) grants.delete(key);
  }

  function getSlotStorage(pluginId, slotId) {
    const k = `${pluginId}:${slotId}`;
    let map = isolatedStorage.get(k);
    if (!map) {
      map = new Map();
      isolatedStorage.set(k, map);
    }
    return map;
  }

  function sendLifecycleCall(session, method, params, timeoutMs = lifecycleTimeoutMs) {
    if (session.state === 'disposed') {
      return Promise.reject(makeError('SLOT_SESSION_DISPOSED', `Slot session ${session.sessionId} is disposed`));
    }
    const id = `h_${++rpcSeq}`;
    let payload;
    try {
      payload = encodeRpcRequest({ id, method, params }, { maxBytes: maxPayloadBytes });
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        const err = makeError('SLOT_GUEST_TIMEOUT', `Guest slot ${session.pluginId}:${session.slotId} timed out on ${method}`);
        session.faultCount++;
        session.lastError = { code: err.code, message: err.message };
        if (method !== 'dispose') session.state = 'faulted';
        reject(err);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      session.pending.set(id, { resolve, reject, timer, method });
      try {
        session.port.postMessage(payload);
      } catch (err) {
        clearTimeout(timer);
        session.pending.delete(id);
        const wrapped = makeError('SLOT_PORT_SEND_FAILED', String(err?.message || err));
        session.faultCount++;
        session.lastError = { code: wrapped.code, message: wrapped.message };
        session.state = 'faulted';
        reject(wrapped);
      }
    });
  }

  async function handleGuestRpc(session, req) {
    const replyError = (code, message, data) => {
      try {
        session.port.postMessage(encodeRpcError({ id: req.id, code, message, data }, { maxBytes: maxPayloadBytes }));
      } catch (_) {}
    };

    // 1. Sliding 1-second rate limit per slot
    const now = Date.now();
    session.rpcTimestamps = session.rpcTimestamps.filter(ts => now - ts < 1000);
    if (session.rpcTimestamps.length >= maxRpcPerSecond) {
      replyError('SLOT_RATE_LIMIT_EXCEEDED', `Slot exceeded ${maxRpcPerSecond} RPC calls/second`);
      return;
    }
    session.rpcTimestamps.push(now);

    // 2. Method allowlist check
    if (!Object.hasOwn(GUEST_RPC_METHODS, req.method)) {
      replyError('SLOT_RPC_METHOD_DENIED', `RPC method "${req.method}" is not allowed for L3 sandboxed slots`);
      return;
    }
    const requiredPermission = GUEST_RPC_METHODS[req.method];

    // 3. Fail-closed permission verification (descriptor grant + live user grant)
    try {
      if (!session.descriptor.grantedPermissions.includes(requiredPermission)) {
        throw makeError(
          'PERMISSION_APPROVAL_REQUIRED',
          `Permission "${requiredPermission}" was not declared & approved for ${session.pluginId}:${session.slotId}`
        );
      }
      assertSlotPermissionsApproved({
        pluginId: session.pluginId,
        slotId: session.slotId,
        requestedPermissions: [requiredPermission],
        approvedGrants: grants,
      });
    } catch (err) {
      replyError(err?.code || 'PERMISSION_APPROVAL_REQUIRED', String(err?.message || err));
      return;
    }

    // 4. Strict JSON Schema parameter validation
    let validParams;
    try {
      validParams = validateValue(GUEST_RPC_PARAM_SCHEMAS[req.method], req.params ?? {});
    } catch (err) {
      replyError('SLOT_RPC_SCHEMA_INVALID', `Invalid RPC params for ${req.method}: ${err?.message || err}`);
      return;
    }

    // 5. Execute bounded host handler with complete fault isolation
    try {
      let result;
      switch (req.method) {
        case 'slot.getTheme': {
          result = plain(scrubSensitiveData(await themeProvider({ pluginId: session.pluginId, slotId: session.slotId })));
          break;
        }
        case 'slot.getWorkspaceSummary': {
          result = plain(scrubSensitiveData(await workspaceSummaryProvider({ pluginId: session.pluginId, slotId: session.slotId })));
          break;
        }
        case 'slot.emitToast': {
          await onToast({
            pluginId: session.pluginId,
            slotId: session.slotId,
            message: validParams.message,
            tone: validParams.tone || 'info',
          });
          result = { delivered: true };
          break;
        }
        case 'slot.storage.get': {
          const store = getSlotStorage(session.pluginId, session.slotId);
          result = { found: store.has(validParams.key), value: store.has(validParams.key) ? store.get(validParams.key) : null };
          break;
        }
        case 'slot.storage.set': {
          const store = getSlotStorage(session.pluginId, session.slotId);
          if (!store.has(validParams.key) && store.size >= storageMaxKeys) {
            throw makeError('SLOT_STORAGE_QUOTA_EXCEEDED', `Isolated slot storage exceeds ${storageMaxKeys} keys`);
          }
          store.set(validParams.key, validParams.value);
          result = { stored: true, key: validParams.key };
          break;
        }
        case 'slot.storage.delete': {
          const store = getSlotStorage(session.pluginId, session.slotId);
          const deleted = store.delete(validParams.key);
          result = { deleted, key: validParams.key };
          break;
        }
        default:
          throw makeError('SLOT_RPC_METHOD_DENIED', `Unsupported method: ${req.method}`);
      }
      session.port.postMessage(encodeRpcResponse({ id: req.id, result }, { maxBytes: maxPayloadBytes }));
    } catch (err) {
      replyError(err?.code || 'SLOT_RPC_HANDLER_ERROR', String(err?.message || err));
    }
  }

  function cleanupSession(session, finalState = 'disposed') {
    session.state = finalState;
    if (session.detach) {
      try { session.detach(); } catch (_) {}
      session.detach = null;
    }
    for (const [id, waiter] of session.pending.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(makeError('SLOT_SESSION_CLOSED', `Slot session closed (${finalState})`));
      session.pending.delete(id);
    }
    if (session.port && typeof session.port.close === 'function') {
      try { session.port.close(); } catch (_) {}
    }
  }

  async function mountSlot({
    pluginId,
    manifest = null,
    slotId = null,
    slotSpec = null,
    entryHtml,
    entryPath = null,
    port,
    viewport = { width: 360, height: 480 },
    sandbox = REQUIRED_IFRAME_SANDBOX,
  } = {}) {
    const descriptor = buildSandboxedSlotDescriptor({
      pluginId,
      manifest,
      slotId,
      slotSpec,
      entryHtml,
      entryPath,
      approvedGrants: grants,
      sandbox,
    });

    const sessionId = `slot_${crypto.randomBytes(8).toString('hex')}`;
    const session = {
      sessionId,
      pluginId: descriptor.pluginId,
      slotId: descriptor.slotId,
      targetSlot: descriptor.targetSlot,
      descriptor,
      port,
      state: 'mounting',
      faultCount: 0,
      lastError: null,
      rpcTimestamps: [],
      pending: new Map(),
      detach: null,
    };

    session.detach = attachMessagePortListener(port, raw => {
      if (session.state === 'disposed') return;
      let envelope;
      try {
        envelope = decodeSlotEnvelope(raw, { maxBytes: maxPayloadBytes });
      } catch (err) {
        const replyId = raw && typeof raw === 'object' && (typeof raw.id === 'string' || typeof raw.id === 'number')
          ? raw.id
          : null;
        try {
          session.port.postMessage(encodeRpcError({
            id: replyId,
            code: err?.code || 'SLOT_PROTOCOL_INVALID',
            message: String(err?.message || err),
          }, { maxBytes: maxPayloadBytes }));
        } catch (_) {}
        return;
      }

      if (envelope.kind === 'request') {
        void handleGuestRpc(session, envelope);
        return;
      }

      const waiter = session.pending.get(envelope.id);
      if (!waiter) return;
      session.pending.delete(envelope.id);
      clearTimeout(waiter.timer);
      if (envelope.kind === 'response') {
        waiter.resolve(envelope.result);
      } else {
        const err = makeError(envelope.error.code, envelope.error.message, {
          ...(envelope.error.data !== undefined ? { data: envelope.error.data } : {}),
        });
        session.faultCount++;
        session.lastError = { code: err.code, message: err.message };
        waiter.reject(err);
      }
    });

    sessions.set(sessionId, session);

    try {
      const theme = plain(scrubSensitiveData(await themeProvider({ pluginId: descriptor.pluginId, slotId: descriptor.slotId })));
      const mountResult = await sendLifecycleCall(session, 'mount', {
        pluginId: descriptor.pluginId,
        slotId: descriptor.slotId,
        targetSlot: descriptor.targetSlot,
        hostApiVersion: HOST_API_VERSION,
        theme,
        viewport: plain(viewport),
        grantedPermissions: [...descriptor.grantedPermissions],
      });
      session.state = 'mounted';
      return { sessionId, state: session.state, descriptor, mountResult };
    } catch (err) {
      cleanupSession(session, 'faulted');
      throw err;
    }
  }

  async function resizeSlot(sessionId, viewport) {
    const session = sessions.get(sessionId);
    if (!session) throw makeError('SLOT_SESSION_NOT_FOUND', `Unknown slot session: ${sessionId}`);
    if (session.state !== 'mounted') {
      throw makeError('SLOT_SESSION_NOT_MOUNTED', `Slot session ${sessionId} is in state ${session.state}`);
    }
    try {
      const result = await sendLifecycleCall(session, 'resize', { viewport: plain(viewport) });
      return { ok: true, sessionId, result };
    } catch (err) {
      cleanupSession(session, 'faulted');
      throw err;
    }
  }

  async function broadcastThemeChange(theme) {
    const safeTheme = plain(scrubSensitiveData(theme));
    const active = [...sessions.values()].filter(s => s.state === 'mounted');
    const settled = await Promise.allSettled(
      active.map(async session => {
        try {
          const result = await sendLifecycleCall(session, 'themeChange', { theme: safeTheme });
          return { sessionId: session.sessionId, ok: true, result };
        } catch (err) {
          cleanupSession(session, 'faulted');
          throw Object.assign(err, { sessionId: session.sessionId });
        }
      })
    );
    let delivered = 0;
    let faulted = 0;
    const results = settled.map((item, idx) => {
      const sid = active[idx].sessionId;
      if (item.status === 'fulfilled') {
        delivered++;
        return item.value;
      }
      faulted++;
      return {
        sessionId: sid,
        ok: false,
        code: item.reason?.code || 'SLOT_GUEST_ERROR',
        error: String(item.reason?.message || item.reason),
      };
    });
    return { delivered, faulted, results };
  }

  async function disposeSlot(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return { ok: true, sessionId, alreadyDisposed: true };
    if (session.state === 'mounted') {
      try {
        await sendLifecycleCall(session, 'dispose', { reason: 'host-dispose' }, Math.min(lifecycleTimeoutMs, 500));
      } catch (_) {
        // Guest fault or timeout during dispose must never block host cleanup.
      }
    }
    cleanupSession(session, 'disposed');
    sessions.delete(sessionId);
    return { ok: true, sessionId, disposed: true };
  }

  async function disposeAll() {
    const ids = [...sessions.keys()];
    await Promise.allSettled(ids.map(id => disposeSlot(id)));
  }

  function getSession(sessionId) {
    const s = sessions.get(sessionId);
    if (!s) return null;
    return Object.freeze({
      sessionId: s.sessionId,
      pluginId: s.pluginId,
      slotId: s.slotId,
      targetSlot: s.targetSlot,
      state: s.state,
      faultCount: s.faultCount,
      lastError: s.lastError,
      descriptor: s.descriptor,
    });
  }

  function listSessions() {
    return [...sessions.keys()].map(id => getSession(id));
  }

  return Object.freeze({
    grantPermissions,
    revokePermissions,
    mountSlot,
    resizeSlot,
    broadcastThemeChange,
    disposeSlot,
    disposeAll,
    getSession,
    listSessions,
  });
}

module.exports = {
  REQUIRED_IFRAME_SANDBOX,
  FORBIDDEN_SANDBOX_FLAGS,
  STRICT_SLOT_CSP,
  validateSandboxAttribute,
  injectStrictCsp,
  buildSandboxedSlotDescriptor,
  createSandboxedSlotHost,
};
