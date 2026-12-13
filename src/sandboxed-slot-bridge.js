'use strict';

// Wave 3 L3 Sandboxed Contribution Slot Bridge:
// - MessageChannel JSON-RPC 2.0 protocol envelope codec (openbot.slot.v1)
// - Lightweight Guest SDK client for browser / Node MessageChannel testing
// - Static security & red-team escape scanner for L3 HTML/JS/plugin directories
const fs = require('node:fs');
const path = require('node:path');
const semver = require('semver');
const {
  HOST_API_VERSION,
  FORBIDDEN_PATCH_FILENAME,
  plain,
  canonical,
  validateManifest,
  validateUiSlots,
} = require('./desktop-plugin-contract');

const SLOT_PROTOCOL = 'openbot.slot.v1';
const JSONRPC_VERSION = '2.0';
const MAX_RPC_PAYLOAD_BYTES = 64 * 1024;

const HOST_LIFECYCLE_METHODS = Object.freeze(['mount', 'resize', 'themeChange', 'dispose']);

// Explicit guest -> host RPC allowlist mapping method -> required approved permission.
const GUEST_RPC_METHODS = Object.freeze({
  'slot.getTheme': 'slot.read.theme',
  'slot.getWorkspaceSummary': 'slot.read.workspaceSummary',
  'slot.emitToast': 'slot.emit.toast',
  'slot.storage.get': 'slot.storage.isolated',
  'slot.storage.set': 'slot.storage.isolated',
  'slot.storage.delete': 'slot.storage.isolated',
});

const GUEST_RPC_PARAM_SCHEMAS = Object.freeze({
  'slot.getTheme': Object.freeze({
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  }),
  'slot.getWorkspaceSummary': Object.freeze({
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  }),
  'slot.emitToast': Object.freeze({
    type: 'object',
    properties: {
      message: { type: 'string', minLength: 1, maxLength: 240 },
      tone: { type: 'string', enum: ['info', 'success', 'warning', 'error'] },
    },
    required: ['message'],
    additionalProperties: false,
  }),
  'slot.storage.get': Object.freeze({
    type: 'object',
    properties: {
      key: { type: 'string', minLength: 1, maxLength: 128 },
    },
    required: ['key'],
    additionalProperties: false,
  }),
  'slot.storage.set': Object.freeze({
    type: 'object',
    properties: {
      key: { type: 'string', minLength: 1, maxLength: 128 },
      value: { type: 'string', maxLength: 8192 },
    },
    required: ['key', 'value'],
    additionalProperties: false,
  }),
  'slot.storage.delete': Object.freeze({
    type: 'object',
    properties: {
      key: { type: 'string', minLength: 1, maxLength: 128 },
    },
    required: ['key'],
    additionalProperties: false,
  }),
});

const FORBIDDEN_NATIVE_EXTENSIONS = new Set([
  '.node', '.dylib', '.so', '.dll', '.exe', '.pkg', '.dmg', '.app', '.bin',
]);

const FORBIDDEN_CODE_PATTERNS = Object.freeze([
  {
    code: 'SANDBOX_ESCAPE_WINDOW_PARENT',
    regex: /\b(?:window|self|globalThis|frames)\s*\.\s*parent\b|\bparent\s*\.\s*(?:postMessage|location|document|window)\b|(?:window|self|globalThis)\s*\[\s*['"]parent['"]\s*\]/,
    message: 'Access to window.parent is forbidden inside L3 sandboxed slots',
  },
  {
    code: 'SANDBOX_ESCAPE_WINDOW_TOP',
    regex: /\b(?:window|self|globalThis|frames)\s*\.\s*top\b|\btop\s*\.\s*(?:postMessage|location|document|window)\b|(?:window|self|globalThis)\s*\[\s*['"]top['"]\s*\]/,
    message: 'Access to window.top is forbidden inside L3 sandboxed slots',
  },
  {
    code: 'SANDBOX_ESCAPE_WINDOW_OPENER',
    regex: /\b(?:window|self|globalThis)\s*\.\s*opener\b|(?:window|self|globalThis)\s*\[\s*['"]opener['"]\s*\]/,
    message: 'Access to window.opener is forbidden inside L3 sandboxed slots',
  },
  {
    code: 'SANDBOX_ESCAPE_HOST_BRIDGE',
    regex: /\b(?:window|self|globalThis)\s*\.\s*(?:grokbot|openbotDesktop|openbotPluginBridge|openbot)\b|\b(?:grokbot|openbotDesktop|openbotPluginBridge)\b|(?:window|self|globalThis)\s*\[\s*['"](?:grokbot|openbotDesktop|openbotPluginBridge|openbot)['"]\s*\]/,
    message: 'Direct access to privileged host preload bridges (window.grokbot/openbotDesktop) is forbidden',
  },
  {
    code: 'SANDBOX_ESCAPE_ELECTRON_IPC',
    regex: /\b(?:ipcRenderer|contextBridge|webFrame|remote\.require)\b|['"]electron['"]/,
    message: 'Electron ipcRenderer/contextBridge references are forbidden in L3 sandboxed slots',
  },
  {
    code: 'SANDBOX_ESCAPE_NODE_REQUIRE',
    regex: /\brequire\s*\(/,
    message: 'Node require() is forbidden inside L3 sandboxed slots',
  },
  {
    code: 'SANDBOX_ESCAPE_NODE_PROCESS',
    regex: /\bprocess\s*\.\s*(?:env|argv|cwd|exit|binding|dlopen|mainModule|versions)\b/,
    message: 'Node process.* access is forbidden inside L3 sandboxed slots',
  },
  {
    code: 'SANDBOX_ESCAPE_CHILD_PROCESS',
    regex: /\bchild_process\b/,
    message: 'child_process references are forbidden inside L3 sandboxed slots',
  },
  {
    code: 'SANDBOX_XSS_EVAL',
    regex: /\beval\s*\(/,
    message: 'Dynamic eval() execution is forbidden inside L3 sandboxed slots',
  },
  {
    code: 'SANDBOX_XSS_NEW_FUNCTION',
    regex: /\bnew\s+Function\b|(?:window|self|globalThis)\s*\.\s*Function\s*\(|constructor\s*\.\s*constructor\s*\(/,
    message: 'Dynamic Function constructor execution is forbidden inside L3 sandboxed slots',
  },
  {
    code: 'SANDBOX_XSS_DOCUMENT_WRITE',
    regex: /\bdocument\s*\.\s*(?:write|writeln|domain)\b/,
    message: 'document.write/document.domain is forbidden inside L3 sandboxed slots',
  },
  {
    code: 'SANDBOX_XSS_JAVASCRIPT_URI',
    regex: /\bjavascript\s*:/i,
    message: 'javascript: URIs are forbidden inside L3 sandboxed slots',
  },
  {
    code: 'SANDBOX_FORBIDDEN_FLAG',
    regex: /\ballow-same-origin\b/i,
    message: 'allow-same-origin sandbox weakening is strictly forbidden',
  },
]);

function makeError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function hasNativeBinaryMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  const u32 = buf.readUInt32BE(0);
  if (
    u32 === 0x7f454c46 || // ELF
    u32 === 0xfeedface || // Mach-O 32 BE
    u32 === 0xfeedfacf || // Mach-O 64 BE
    u32 === 0xcefaedfe || // Mach-O 32 LE
    u32 === 0xcffaedfe || // Mach-O 64 LE
    u32 === 0xcafebabe || // Mach-O universal BE
    u32 === 0xbebafeca    // Mach-O universal LE
  ) {
    return true;
  }
  if (buf[0] === 0x4d && buf[1] === 0x5a) return true; // PE / MZ
  return false;
}

function assertPayloadSize(value, maxBytes = MAX_RPC_PAYLOAD_BYTES) {
  let clean;
  try {
    clean = plain(value);
  } catch (err) {
    throw makeError('SLOT_PROTOCOL_INVALID', `Slot payload must be plain JSON: ${err?.message || err}`);
  }
  const encoded = JSON.stringify(clean);
  const bytes = Buffer.byteLength(encoded, 'utf8');
  if (bytes > maxBytes) {
    throw makeError('SLOT_PAYLOAD_TOO_LARGE', `Slot payload (${bytes} bytes) exceeds limit (${maxBytes} bytes)`, {
      bytes,
      maxBytes,
    });
  }
  return { clean, bytes };
}

function encodeRpcRequest({ id, method, params = {} } = {}, { maxBytes = MAX_RPC_PAYLOAD_BYTES } = {}) {
  if (typeof id !== 'string' && typeof id !== 'number') {
    throw makeError('SLOT_PROTOCOL_INVALID', 'JSON-RPC request id must be string or number');
  }
  if (typeof method !== 'string' || !method.trim() || method.length > 120) {
    throw makeError('SLOT_PROTOCOL_INVALID', 'JSON-RPC request method is required');
  }
  const envelope = {
    protocol: SLOT_PROTOCOL,
    jsonrpc: JSONRPC_VERSION,
    id,
    method,
    params,
  };
  return assertPayloadSize(envelope, maxBytes).clean;
}

function encodeRpcResponse({ id, result = null } = {}, { maxBytes = MAX_RPC_PAYLOAD_BYTES } = {}) {
  if (typeof id !== 'string' && typeof id !== 'number') {
    throw makeError('SLOT_PROTOCOL_INVALID', 'JSON-RPC response id must be string or number');
  }
  const envelope = {
    protocol: SLOT_PROTOCOL,
    jsonrpc: JSONRPC_VERSION,
    id,
    result,
  };
  return assertPayloadSize(envelope, maxBytes).clean;
}

function encodeRpcError({ id = null, code = 'SLOT_RPC_ERROR', message = 'RPC failed', data = undefined } = {}, { maxBytes = MAX_RPC_PAYLOAD_BYTES } = {}) {
  const envelope = {
    protocol: SLOT_PROTOCOL,
    jsonrpc: JSONRPC_VERSION,
    id,
    error: {
      code: String(code),
      message: String(message).slice(0, 512),
      ...(data !== undefined ? { data } : {}),
    },
  };
  return assertPayloadSize(envelope, maxBytes).clean;
}

function decodeSlotEnvelope(raw, { maxBytes = MAX_RPC_PAYLOAD_BYTES } = {}) {
  const { clean, bytes } = assertPayloadSize(raw, maxBytes);
  if (!clean || Array.isArray(clean) || typeof clean !== 'object') {
    throw makeError('SLOT_PROTOCOL_INVALID', 'Slot message envelope must be a JSON object');
  }
  if (clean.protocol !== SLOT_PROTOCOL || clean.jsonrpc !== JSONRPC_VERSION) {
    throw makeError('SLOT_PROTOCOL_INVALID', `Expected protocol ${SLOT_PROTOCOL} / jsonrpc ${JSONRPC_VERSION}`);
  }
  const hasMethod = typeof clean.method === 'string' && clean.method.length > 0;
  const hasResult = Object.hasOwn(clean, 'result');
  const hasError = Object.hasOwn(clean, 'error') && clean.error && typeof clean.error === 'object';
  if (hasMethod && !hasResult && !hasError) {
    if (typeof clean.id !== 'string' && typeof clean.id !== 'number') {
      throw makeError('SLOT_PROTOCOL_INVALID', 'JSON-RPC request must include a valid id');
    }
    return {
      kind: 'request',
      id: clean.id,
      method: clean.method,
      params: Object.hasOwn(clean, 'params') ? clean.params : {},
      bytes,
    };
  }
  if (!hasMethod && hasResult && !hasError) {
    return {
      kind: 'response',
      id: clean.id,
      result: clean.result,
      bytes,
    };
  }
  if (!hasMethod && !hasResult && hasError) {
    return {
      kind: 'error',
      id: clean.id ?? null,
      error: {
        code: String(clean.error.code || 'SLOT_RPC_ERROR'),
        message: String(clean.error.message || 'Unknown slot RPC error'),
        ...(Object.hasOwn(clean.error, 'data') ? { data: clean.error.data } : {}),
      },
      bytes,
    };
  }
  throw makeError('SLOT_PROTOCOL_INVALID', 'Malformed JSON-RPC 2.0 envelope');
}

function attachMessagePortListener(port, onData) {
  if (!port || typeof port.postMessage !== 'function') {
    throw makeError('SLOT_PORT_INVALID', 'A valid MessagePort with postMessage() is required');
  }
  if (typeof port.addEventListener === 'function') {
    const wrapped = event => onData(
      event && typeof event === 'object' && 'data' in event && !(Object.hasOwn(event, 'protocol') && Object.hasOwn(event, 'jsonrpc'))
        ? event.data
        : event
    );
    port.addEventListener('message', wrapped);
    if (typeof port.start === 'function') port.start();
    return () => {
      if (typeof port.removeEventListener === 'function') {
        port.removeEventListener('message', wrapped);
      }
    };
  }
  if (typeof port.on === 'function') {
    const wrapped = data => onData(data);
    port.on('message', wrapped);
    if (typeof port.start === 'function') port.start();
    return () => {
      if (typeof port.off === 'function') port.off('message', wrapped);
      else if (typeof port.removeListener === 'function') port.removeListener('message', wrapped);
    };
  }
  throw makeError('SLOT_PORT_INVALID', 'MessagePort must support addEventListener or on');
}

function createGuestSlotClient(port, {
  onMount = null,
  onResize = null,
  onThemeChange = null,
  onDispose = null,
  rpcTimeoutMs = 5000,
  maxPayloadBytes = MAX_RPC_PAYLOAD_BYTES,
} = {}) {
  let seq = 0;
  let closed = false;
  const state = {
    mounted: false,
    disposed: false,
    lastMountPayload: null,
    lastViewport: null,
    lastTheme: null,
  };
  const pending = new Map();

  function safePost(message) {
    if (closed) return;
    port.postMessage(message);
  }

  async function handleHostLifecycle(req) {
    try {
      let result = { ok: true };
      if (req.method === 'mount') {
        state.mounted = true;
        state.lastMountPayload = req.params;
        state.lastTheme = req.params?.theme ?? null;
        state.lastViewport = req.params?.viewport ?? null;
        if (typeof onMount === 'function') {
          const out = await onMount(req.params);
          if (out !== undefined) result = out;
        }
      } else if (req.method === 'resize') {
        state.lastViewport = req.params?.viewport ?? req.params ?? null;
        if (typeof onResize === 'function') {
          const out = await onResize(req.params);
          if (out !== undefined) result = out;
        }
      } else if (req.method === 'themeChange') {
        state.lastTheme = req.params?.theme ?? req.params ?? null;
        if (typeof onThemeChange === 'function') {
          const out = await onThemeChange(req.params);
          if (out !== undefined) result = out;
        }
      } else if (req.method === 'dispose') {
        state.disposed = true;
        state.mounted = false;
        if (typeof onDispose === 'function') {
          const out = await onDispose(req.params);
          if (out !== undefined) result = out;
        }
      } else {
        safePost(encodeRpcError({
          id: req.id,
          code: 'SLOT_LIFECYCLE_UNKNOWN',
          message: `Unknown host lifecycle method: ${req.method}`,
        }, { maxBytes: maxPayloadBytes }));
        return;
      }
      safePost(encodeRpcResponse({ id: req.id, result }, { maxBytes: maxPayloadBytes }));
      if (req.method === 'dispose') close();
    } catch (err) {
      safePost(encodeRpcError({
        id: req.id,
        code: err?.code || 'SLOT_GUEST_ERROR',
        message: String(err?.message || err),
      }, { maxBytes: maxPayloadBytes }));
    }
  }

  const detach = attachMessagePortListener(port, raw => {
    if (closed) return;
    let envelope;
    try {
      envelope = decodeSlotEnvelope(raw, { maxBytes: maxPayloadBytes });
    } catch (_) {
      return;
    }
    if (envelope.kind === 'request') {
      void handleHostLifecycle(envelope);
      return;
    }
    const waiter = pending.get(envelope.id);
    if (!waiter) return;
    pending.delete(envelope.id);
    clearTimeout(waiter.timer);
    if (envelope.kind === 'response') {
      waiter.resolve(envelope.result);
    } else {
      waiter.reject(makeError(envelope.error.code, envelope.error.message, {
        ...(envelope.error.data !== undefined ? { data: envelope.error.data } : {}),
      }));
    }
  });

  function callHost(method, params = {}) {
    if (closed) {
      return Promise.reject(makeError('SLOT_PORT_CLOSED', 'Guest slot port is closed'));
    }
    const id = `g_${++seq}`;
    let payload;
    try {
      payload = encodeRpcRequest({ id, method, params }, { maxBytes: maxPayloadBytes });
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(makeError('SLOT_RPC_TIMEOUT', `Host RPC timed out: ${method}`));
      }, rpcTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      pending.set(id, { resolve, reject, timer });
      try {
        port.postMessage(payload);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(makeError('SLOT_PORT_SEND_FAILED', String(err?.message || err)));
      }
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    detach();
    for (const [id, waiter] of pending.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(makeError('SLOT_PORT_CLOSED', 'Guest slot closed before host replied'));
      pending.delete(id);
    }
    if (typeof port.close === 'function') {
      try { port.close(); } catch (_) {}
    }
  }

  return Object.freeze({
    callHost,
    getState: () => ({ ...state }),
    close,
  });
}

function buildGuestBootstrapScript() {
  return [
    '(function(){',
    '  const PROTOCOL = "openbot.slot.v1";',
    '  let port = null;',
    '  let seq = 0;',
    '  const pending = new Map();',
    '  const handlers = { mount: null, resize: null, themeChange: null, dispose: null };',
    '  function post(msg) { if (port) port.postMessage(msg); }',
    '  function onMessage(ev) {',
    '    const msg = ev && ev.data;',
    '    if (!msg || msg.protocol !== PROTOCOL || msg.jsonrpc !== "2.0") return;',
    '    if (typeof msg.method === "string") {',
    '      const fn = handlers[msg.method];',
    '      Promise.resolve().then(() => (fn ? fn(msg.params || {}) : { ok: true }))',
    '        .then(result => post({ protocol: PROTOCOL, jsonrpc: "2.0", id: msg.id, result: result === undefined ? { ok: true } : result }))',
    '        .catch(err => post({ protocol: PROTOCOL, jsonrpc: "2.0", id: msg.id, error: { code: "SLOT_GUEST_ERROR", message: String(err && err.message || err) } }));',
    '      return;',
    '    }',
    '    const waiter = pending.get(msg.id);',
    '    if (!waiter) return;',
    '    pending.delete(msg.id);',
    '    if (msg.error) waiter.reject(Object.assign(new Error(msg.error.message || "RPC error"), { code: msg.error.code || "SLOT_RPC_ERROR" }));',
    '    else waiter.resolve(msg.result);',
    '  }',
    '  window.addEventListener("message", function(ev) {',
    '    if (!ev || !ev.data || ev.data.type !== "openbot.slot.v1.init" || !ev.ports || !ev.ports[0]) return;',
    '    port = ev.ports[0];',
    '    port.addEventListener("message", onMessage);',
    '    port.start();',
    '  });',
    '  globalThis.OpenBotSlotClient = Object.freeze({',
    '    on(name, fn) { if (Object.prototype.hasOwnProperty.call(handlers, name)) handlers[name] = fn; },',
    '    callHost(method, params) {',
    '      if (!port) return Promise.reject(new Error("Slot port not initialized"));',
    '      const id = "g_" + (++seq);',
    '      return new Promise(function(resolve, reject) {',
    '        pending.set(id, { resolve, reject });',
    '        post({ protocol: PROTOCOL, jsonrpc: "2.0", id, method, params: params || {} });',
    '      });',
    '    }',
    '  });',
    '})();',
  ].join('\n');
}

function scanCodePatterns(source, filePath) {
  const violations = [];
  for (const rule of FORBIDDEN_CODE_PATTERNS) {
    if (rule.regex.test(source)) {
      violations.push({
        code: rule.code,
        severity: 'error',
        file: filePath,
        message: rule.message,
      });
    }
  }
  return violations;
}

function auditSandboxedScript(source, filePath = '<inline-script>') {
  const text = Buffer.isBuffer(source) ? source.toString('utf8') : String(source ?? '');
  const violations = scanCodePatterns(text, filePath);
  if (/\bimport\s*\(\s*['"](?:https?:|\/\/|node:|file:)/i.test(text)) {
    violations.push({
      code: 'SANDBOX_EXTERNAL_IMPORT',
      severity: 'error',
      file: filePath,
      message: 'External or node: dynamic import() is forbidden inside L3 sandboxed slots',
    });
  }
  if (/\b(?:fetch|WebSocket|EventSource|XMLHttpRequest)\b[\s\S]{0,120}(?:https?:\/\/|wss?:\/\/)/i.test(text)) {
    violations.push({
      code: 'SANDBOX_EXTERNAL_NETWORK',
      severity: 'error',
      file: filePath,
      message: 'Direct external network requests are forbidden inside L3 sandboxed slots',
    });
  }
  return {
    ok: violations.length === 0,
    file: filePath,
    violations,
  };
}

function auditSandboxedBundleHtml(html, filePath = 'index.html') {
  const text = Buffer.isBuffer(html) ? html.toString('utf8') : String(html ?? '');
  const violations = [];
  const localScriptRefs = [];

  // 1. Inspect every <script ...> tag for external/unsafe src attributes
  const scriptTagRe = /<script\b([^>]*)>/gi;
  let match;
  while ((match = scriptTagRe.exec(text)) !== null) {
    const attrs = match[1] || '';
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    if (srcMatch) {
      const srcVal = (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '').trim();
      if (
        !srcVal ||
        /^(?:https?:|\/\/|data:|javascript:|file:|\/)/i.test(srcVal) ||
        srcVal.includes('..') ||
        srcVal.includes('\\')
      ) {
        violations.push({
          code: 'SANDBOX_EXTERNAL_SCRIPT',
          severity: 'error',
          file: filePath,
          message: `External or unsafe <script src="${srcVal}"> is strictly forbidden in L3 sandboxed slots`,
        });
      } else {
        localScriptRefs.push(srcVal);
      }
    }
  }

  // 2. External stylesheet or resource links
  if (/<link\b[^>]*\bhref\s*=\s*["']?\s*(?:https?:|\/\/|file:)/i.test(text)) {
    violations.push({
      code: 'SANDBOX_EXTERNAL_STYLE',
      severity: 'error',
      file: filePath,
      message: 'External <link href="..."> stylesheet or resource is forbidden in L3 sandboxed slots',
    });
  }

  // 3. Disallowed embedded browsing/plugin tags
  const forbiddenTag = /<(iframe|webview|object|embed|applet|base)\b/i.exec(text);
  if (forbiddenTag) {
    violations.push({
      code: 'SANDBOX_FORBIDDEN_TAG',
      severity: 'error',
      file: filePath,
      message: `Forbidden HTML tag <${forbiddenTag[1].toLowerCase()}> inside L3 sandboxed slot`,
    });
  }

  // 4. Meta refresh redirect
  if (/<meta\b[^>]*http-equiv\s*=\s*["']?\s*refresh/i.test(text)) {
    violations.push({
      code: 'SANDBOX_META_REFRESH',
      severity: 'error',
      file: filePath,
      message: '<meta http-equiv="refresh"> is forbidden inside L3 sandboxed slots',
    });
  }

  // 4b. Inline HTML event handler attributes (e.g. onerror=, onload=, onclick=)
  if (/<[a-z][^>]*\s+on[a-z]{2,24}\s*=/i.test(text)) {
    violations.push({
      code: 'SANDBOX_XSS_INLINE_HANDLER',
      severity: 'error',
      file: filePath,
      message: 'Inline HTML event handler attributes (on*=) are forbidden inside L3 sandboxed slots',
    });
  }

  // 5. All escape/XSS/host-bridge patterns across inline HTML/scripts
  violations.push(...scanCodePatterns(text, filePath));

  // 5b. Scan inline <script> bodies for external dynamic import() or network calls
  const inlineScriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let inlineMatch;
  while ((inlineMatch = inlineScriptRe.exec(text)) !== null) {
    const body = inlineMatch[1] || '';
    if (!body.trim()) continue;
    const scriptAudit = auditSandboxedScript(body, filePath);
    for (const v of scriptAudit.violations) {
      if (!violations.some(existing => existing.code === v.code && existing.file === v.file)) {
        violations.push(v);
      }
    }
  }

  return {
    ok: violations.length === 0,
    file: filePath,
    localScriptRefs,
    violations,
  };
}

function auditPluginDirectory(dirPath, {
  requireUiSlots = true,
  requireHostApi12 = true,
} = {}) {
  const absDir = path.resolve(String(dirPath || ''));
  const violations = [];
  const auditedFiles = [];
  let manifest = null;

  if (!fs.existsSync(absDir)) {
    violations.push({
      code: 'PLUGIN_DIR_MISSING',
      severity: 'error',
      file: absDir,
      message: `Plugin directory does not exist: ${absDir}`,
    });
    return {
      ok: false,
      hostApiVersion: HOST_API_VERSION,
      pluginDir: absDir,
      manifest: null,
      fileCount: 0,
      auditedFiles,
      violations,
    };
  }

  const rootStat = fs.lstatSync(absDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    violations.push({
      code: 'PLUGIN_DIR_INVALID',
      severity: 'error',
      file: absDir,
      message: 'Plugin directory must be a real non-symlink directory',
    });
    return {
      ok: false,
      hostApiVersion: HOST_API_VERSION,
      pluginDir: absDir,
      manifest: null,
      fileCount: 0,
      auditedFiles,
      violations,
    };
  }

  const regularFiles = [];
  function walk(currentDir, relPrefix) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const rel = relPrefix + ent.name;
      const abs = path.join(currentDir, ent.name);
      if (ent.name.toLowerCase() === FORBIDDEN_PATCH_FILENAME) {
        violations.push({
          code: 'CORDIS_PATCH_FORBIDDEN',
          severity: 'error',
          file: rel,
          message: `cordis.patch.yml is strictly forbidden in plugin directories: ${rel}`,
        });
        continue;
      }
      if (ent.isSymbolicLink()) {
        violations.push({
          code: 'SANDBOX_SYMLINK_FORBIDDEN',
          severity: 'error',
          file: rel,
          message: `Symlinks are forbidden in sandboxed plugin directories: ${rel}`,
        });
        continue;
      }
      if (ent.isDirectory()) {
        if (ent.name === '.git' || ent.name === 'node_modules') {
          violations.push({
            code: 'DISALLOWED_DIRECTORY',
            severity: 'error',
            file: rel,
            message: `Disallowed directory inside plugin bundle: ${rel}`,
          });
          continue;
        }
        walk(abs, rel + '/');
      } else if (ent.isFile()) {
        regularFiles.push({ rel, abs });
      } else {
        violations.push({
          code: 'SANDBOX_UNEXPECTED_ENTRY',
          severity: 'error',
          file: rel,
          message: `Special filesystem entry forbidden: ${rel}`,
        });
      }
    }
  }
  walk(absDir, '');

  const fileSet = new Set(regularFiles.map(f => f.rel));

  // 1. Validate manifest.json
  const manifestPath = path.join(absDir, 'manifest.json');
  if (!fileSet.has('manifest.json')) {
    violations.push({
      code: 'MANIFEST_MISSING',
      severity: 'error',
      file: 'manifest.json',
      message: 'Required manifest.json not found at plugin root',
    });
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifest = validateManifest(parsed);
      if (manifest.runtime.kind !== 'sandboxed-iframe') {
        violations.push({
          code: 'SANDBOX_RUNTIME_REQUIRED',
          severity: 'error',
          file: 'manifest.json',
          message: `Third-party plugin must declare runtime.kind === "sandboxed-iframe" (got "${manifest.runtime.kind}")`,
        });
      }
      if (requireHostApi12 && !semver.satisfies(HOST_API_VERSION, manifest.hostApi)) {
        violations.push({
          code: 'HOST_API_INCOMPATIBLE',
          severity: 'error',
          file: 'manifest.json',
          message: `manifest.hostApi "${manifest.hostApi}" does not satisfy HOST_API_VERSION ${HOST_API_VERSION}`,
        });
      }
      if (requireUiSlots) {
        if (!Array.isArray(manifest.uiSlots) || manifest.uiSlots.length === 0) {
          violations.push({
            code: 'UI_SLOT_INVALID',
            severity: 'error',
            file: 'manifest.json',
            message: 'Third-party sandboxed UI plugin must declare at least one uiSlots entry',
          });
        } else {
          validateUiSlots(manifest.uiSlots);
          for (const slot of manifest.uiSlots) {
            if (!fileSet.has(slot.entry)) {
              violations.push({
                code: 'UI_SLOT_ENTRY_MISSING',
                severity: 'error',
                file: slot.entry,
                message: `Declared uiSlot entry "${slot.entry}" does not exist in plugin directory`,
              });
            }
          }
        }
      }
    } catch (err) {
      violations.push({
        code: err?.code || 'MANIFEST_INVALID',
        severity: 'error',
        file: 'manifest.json',
        message: String(err?.message || err),
      });
    }
  }

  // 2. Scan every file for native binaries, HTML/JS escapes, and broken relative script links
  for (const { rel, abs } of regularFiles) {
    auditedFiles.push(rel);
    const ext = path.extname(rel).toLowerCase();
    const buf = fs.readFileSync(abs);
    if (FORBIDDEN_NATIVE_EXTENSIONS.has(ext) || hasNativeBinaryMagic(buf)) {
      violations.push({
        code: 'NATIVE_BINARY_FORBIDDEN',
        severity: 'error',
        file: rel,
        message: `Native binary forbidden in L3 third-party plugin: ${rel}`,
      });
      continue;
    }
    if (ext === '.html' || ext === '.htm') {
      const report = auditSandboxedBundleHtml(buf, rel);
      violations.push(...report.violations);
      for (const ref of report.localScriptRefs) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), ref));
        if (resolved.startsWith('..') || !fileSet.has(resolved)) {
          violations.push({
            code: 'SANDBOX_SCRIPT_REF_MISSING',
            severity: 'error',
            file: rel,
            message: `Local script reference "${ref}" (resolved "${resolved}") not found inside plugin directory`,
          });
        }
      }
    } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      const report = auditSandboxedScript(buf, rel);
      violations.push(...report.violations);
    }
  }

  return {
    ok: violations.length === 0,
    hostApiVersion: HOST_API_VERSION,
    pluginDir: absDir,
    manifest,
    fileCount: regularFiles.length,
    auditedFiles,
    violations,
  };
}

module.exports = {
  SLOT_PROTOCOL,
  JSONRPC_VERSION,
  MAX_RPC_PAYLOAD_BYTES,
  HOST_LIFECYCLE_METHODS,
  GUEST_RPC_METHODS,
  GUEST_RPC_PARAM_SCHEMAS,
  FORBIDDEN_NATIVE_EXTENSIONS,
  FORBIDDEN_CODE_PATTERNS,
  hasNativeBinaryMagic,
  assertPayloadSize,
  encodeRpcRequest,
  encodeRpcResponse,
  encodeRpcError,
  decodeSlotEnvelope,
  attachMessagePortListener,
  createGuestSlotClient,
  buildGuestBootstrapScript,
  auditSandboxedScript,
  auditSandboxedBundleHtml,
  auditPluginDirectory,
};
