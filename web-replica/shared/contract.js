'use strict';

/**
 * Frozen API, DataGovernor, SSE, and Wave 3 L3 Slot contract for bot-studio-web.
 *
 * Single source of truth shared across:
 * - Node.js CommonJS (`const contract = require('./shared/contract.js')`)
 * - Node.js ESM (`import contract, { DEFAULT_PORT, ... } from './shared/contract.js'`)
 * - Browser ESM served at `GET /shared/contract.js` via `toBrowserEsmSource()`
 */

const APP_NAME = 'bot-studio-web';
const CONTRACT_VERSION = 1;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3182;
const DEFAULT_BASE_URL = 'http://127.0.0.1:3182';

const GOVERNOR_MODES = Object.freeze({
  ISOLATED_PROFILE: 'ISOLATED_PROFILE',
  LIVE_BRIDGE_PROXY: 'LIVE_BRIDGE_PROXY',
  DIRECT_DATA_EXCLUSIVE: 'DIRECT_DATA_EXCLUSIVE',
  FENCED_READONLY: 'FENCED_READONLY',
});

const GOVERNOR_MODE_LIST = Object.freeze(Object.values(GOVERNOR_MODES));

const GOVERNOR_MODE_SPECS = Object.freeze({
  ISOLATED_PROFILE: Object.freeze({
    mode: 'ISOLATED_PROFILE',
    readonly: false,
    writesAllowed: true,
    usesDesktopBridge: false,
    acquiresNodeLock: false,
    touchesDesktopUserData: false,
    description: 'Standalone isolated profile directory with full local read-write.',
  }),
  LIVE_BRIDGE_PROXY: Object.freeze({
    mode: 'LIVE_BRIDGE_PROXY',
    readonly: false,
    writesAllowed: true,
    usesDesktopBridge: true,
    acquiresNodeLock: false,
    touchesDesktopUserData: false,
    description: 'Desktop Electron is running and CliBridge is reachable; supported routes proxy through CliBridge while unsupported mutations are fenced.',
  }),
  DIRECT_DATA_EXCLUSIVE: Object.freeze({
    mode: 'DIRECT_DATA_EXCLUSIVE',
    readonly: false,
    writesAllowed: true,
    usesDesktopBridge: false,
    acquiresNodeLock: true,
    touchesDesktopUserData: true,
    description: 'Desktop Electron is stopped; web server holds exclusive .node-instance.lock on target dataDir.',
  }),
  FENCED_READONLY: Object.freeze({
    mode: 'FENCED_READONLY',
    readonly: true,
    writesAllowed: false,
    usesDesktopBridge: false,
    acquiresNodeLock: false,
    touchesDesktopUserData: true,
    description: 'Desktop Electron or another writer holds lock without CliBridge, or explicit --readonly; zero disk writes permitted.',
  }),
});

const ENDPOINTS = Object.freeze({
  HEALTHZ: '/api/v1/healthz',
  SESSION: '/api/v1/session',
  BOTS: '/api/v1/bots',
  BOT_DETAIL: '/api/v1/bots/:id',
  BOT_INBOX: '/api/v1/bots/:id/inbox',
  BOT_CHAT: '/api/v1/bots/:id/chat',
  RUN_ABORT: '/api/v1/runs/:runId/abort',
  SPACES: '/api/v1/spaces',
  SPACE_MESSAGES: '/api/v1/spaces/:id/messages',
  TASKS: '/api/v1/tasks',
  TASKS_DISPATCH: '/api/v1/tasks/dispatch',
  TASK_DETAIL: '/api/v1/tasks/:id',
  NATIVE_HANDOFF: '/api/v1/workspace/native-handoff',
  NATIVE_HANDOFF_STATUS: '/api/v1/workspace/native-handoff/status',
  TASK_CANCEL: '/api/v1/tasks/:id/cancel',
  SKILLS: '/api/v1/skills',
  HEALTH_OVERVIEW: '/api/v1/health/overview',
  VAULTS: '/api/v1/vaults',
  CONFIG: '/api/v1/config',
  CAS_PACKS: '/api/v1/cas/packs',
  CAS_SLOTS: '/api/v1/cas/slots',
  CAS_PACK_FRAME: '/api/v1/cas/packs/:packId/frame',
  GOVERNOR_STATUS: '/api/v1/governor/status',
  CONTROL_PLANE_OVERVIEW: '/api/v1/control-plane/overview',
  EVENTS: '/api/v1/events',
  AUTH_BOOTSTRAP: '/auth/bootstrap',
  AUTH_TICKET: '/auth/ticket',
  SHARED_CONTRACT: '/shared/contract.js',
});

const HEALTHZ_REQUIRED_KEYS = Object.freeze([
  'ok',
  'app',
  'version',
  'profileHash',
  'mode',
  'readonly',
  'pid',
  'port',
  'botCount',
  'spaceCount',
]);

const SSE_FRAME_KEYS = Object.freeze([
  'seq',
  'ts',
  'topic',
  'runId',
  'botId',
  'spaceId',
  'payload',
]);

const SSE_TOPICS = Object.freeze({
  HELLO: 'hello',
  HEARTBEAT: 'heartbeat',
  CHAT_DELTA: 'chat.delta',
  CHAT_DONE: 'chat.done',
  CHAT_ERROR: 'chat.error',
  CHAT_ABORTED: 'chat.aborted',
  RUN_STATUS: 'run.status',
  TASK_UPDATED: 'task.updated',
  SPACE_MESSAGE: 'space.message',
  BOT_UPDATED: 'bot.updated',
  HEALTH_UPDATED: 'health.updated',
  GOVERNOR_CHANGED: 'governor.changed',
  SLOT_TOAST: 'slot.toast',
});

const SSE_TOPIC_LIST = Object.freeze(Object.values(SSE_TOPICS));

const SLOT_PROTOCOL = 'openbot.slot.v1';
const SLOT_JSONRPC_VERSION = '2.0';
const SLOT_MAX_RPC_PAYLOAD_BYTES = 64 * 1024;
const SLOT_REQUIRED_SANDBOX = 'allow-scripts';

const SLOT_FORBIDDEN_SANDBOX_FLAGS = Object.freeze([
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

const SLOT_STRICT_CSP = [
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

const SLOT_HOST_LIFECYCLE_METHODS = Object.freeze([
  'mount',
  'resize',
  'themeChange',
  'dispose',
]);

const SLOT_GUEST_RPC_METHODS = Object.freeze({
  'slot.getTheme': 'slot.read.theme',
  'slot.getWorkspaceSummary': 'slot.read.workspaceSummary',
  'slot.emitToast': 'slot.emit.toast',
  'slot.storage.get': 'slot.storage.isolated',
  'slot.storage.set': 'slot.storage.isolated',
  'slot.storage.delete': 'slot.storage.isolated',
});

const SLOT_GUEST_RPC_ALLOWLIST = Object.freeze(Object.keys(SLOT_GUEST_RPC_METHODS));

function buildEndpointPath(template, params) {
  const p = params && typeof params === 'object' ? params : {};
  return String(template).replace(/:([A-Za-z0-9_]+)/g, function (_, key) {
    if (!Object.prototype.hasOwnProperty.call(p, key) || p[key] === undefined || p[key] === null) {
      throw new Error('Missing route parameter: ' + key);
    }
    return encodeURIComponent(String(p[key]));
  });
}

function isValidGovernorMode(mode) {
  return typeof mode === 'string' && GOVERNOR_MODE_LIST.includes(mode);
}

function isReadonlyMode(mode) {
  return mode === GOVERNOR_MODES.FENCED_READONLY;
}

function validateHealthzPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'healthz payload must be an object' };
  }
  for (const key of HEALTHZ_REQUIRED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(payload, key)) {
      return { ok: false, error: 'missing healthz key: ' + key };
    }
  }
  if (typeof payload.ok !== 'boolean') return { ok: false, error: 'ok must be boolean' };
  if (payload.app !== APP_NAME) return { ok: false, error: 'app must be ' + APP_NAME };
  if (typeof payload.version !== 'string' || !payload.version) return { ok: false, error: 'version must be non-empty string' };
  if (typeof payload.profileHash !== 'string' || !payload.profileHash) return { ok: false, error: 'profileHash must be non-empty string' };
  if (!isValidGovernorMode(payload.mode)) return { ok: false, error: 'invalid governor mode: ' + String(payload.mode) };
  if (typeof payload.readonly !== 'boolean') return { ok: false, error: 'readonly must be boolean' };
  if (!Number.isInteger(payload.pid) || payload.pid <= 0) return { ok: false, error: 'pid must be positive integer' };
  if (!Number.isInteger(payload.port) || payload.port <= 0 || payload.port > 65535) return { ok: false, error: 'port must be 1..65535' };
  if (!Number.isInteger(payload.botCount) || payload.botCount < 0) return { ok: false, error: 'botCount must be >= 0 integer' };
  if (!Number.isInteger(payload.spaceCount) || payload.spaceCount < 0) return { ok: false, error: 'spaceCount must be >= 0 integer' };
  return { ok: true };
}

function createSseFrame(input) {
  const src = input && typeof input === 'object' ? input : {};
  const seq = Number.isInteger(src.seq) && src.seq >= 0 ? src.seq : 0;
  const ts = Number.isFinite(src.ts) ? src.ts : Date.now();
  const topic = typeof src.topic === 'string' && src.topic ? src.topic : SSE_TOPICS.HEARTBEAT;
  const runId = typeof src.runId === 'string' && src.runId ? src.runId : null;
  const botId = typeof src.botId === 'string' && src.botId ? src.botId : null;
  const spaceId = typeof src.spaceId === 'string' && src.spaceId ? src.spaceId : null;
  const payload = src.payload !== undefined ? src.payload : null;
  return { seq, ts, topic, runId, botId, spaceId, payload };
}

function validateSseFrame(frame) {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
    return { ok: false, error: 'SSE frame must be an object' };
  }
  for (const key of SSE_FRAME_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(frame, key)) {
      return { ok: false, error: 'missing SSE frame key: ' + key };
    }
  }
  if (!Number.isInteger(frame.seq) || frame.seq < 0) return { ok: false, error: 'seq must be >= 0 integer' };
  if (!Number.isFinite(frame.ts) || frame.ts < 0) return { ok: false, error: 'ts must be finite number' };
  if (typeof frame.topic !== 'string' || !frame.topic) return { ok: false, error: 'topic must be non-empty string' };
  if (frame.runId !== null && typeof frame.runId !== 'string') return { ok: false, error: 'runId must be string|null' };
  if (frame.botId !== null && typeof frame.botId !== 'string') return { ok: false, error: 'botId must be string|null' };
  if (frame.spaceId !== null && typeof frame.spaceId !== 'string') return { ok: false, error: 'spaceId must be string|null' };
  return { ok: true };
}

function isAllowedSlotRpcMethod(method) {
  return typeof method === 'string' && Object.prototype.hasOwnProperty.call(SLOT_GUEST_RPC_METHODS, method);
}

function validateSlotSandbox(rawSandbox) {
  if (typeof rawSandbox !== 'string' || !rawSandbox.trim()) {
    return { ok: false, code: 'SANDBOX_ATTRIBUTE_INVALID', error: 'sandbox must be strictly "allow-scripts"' };
  }
  const tokens = rawSandbox.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const forbidden = tokens.filter(function (t) {
    return SLOT_FORBIDDEN_SANDBOX_FLAGS.includes(t) || t !== SLOT_REQUIRED_SANDBOX;
  });
  if (forbidden.length > 0 || tokens.length !== 1 || tokens[0] !== SLOT_REQUIRED_SANDBOX) {
    return {
      ok: false,
      code: 'SANDBOX_ATTRIBUTE_FORBIDDEN',
      error: 'Only sandbox="allow-scripts" is permitted; forbidden tokens: ' + forbidden.join(', '),
    };
  }
  return { ok: true, sandbox: SLOT_REQUIRED_SANDBOX };
}

const CONTRACT_CONSTANTS = Object.freeze({
  APP_NAME,
  CONTRACT_VERSION,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_BASE_URL,
  GOVERNOR_MODES,
  GOVERNOR_MODE_LIST,
  GOVERNOR_MODE_SPECS,
  ENDPOINTS,
  HEALTHZ_REQUIRED_KEYS,
  SSE_FRAME_KEYS,
  SSE_TOPICS,
  SSE_TOPIC_LIST,
  SLOT_PROTOCOL,
  SLOT_JSONRPC_VERSION,
  SLOT_MAX_RPC_PAYLOAD_BYTES,
  SLOT_REQUIRED_SANDBOX,
  SLOT_FORBIDDEN_SANDBOX_FLAGS,
  SLOT_STRICT_CSP,
  SLOT_HOST_LIFECYCLE_METHODS,
  SLOT_GUEST_RPC_METHODS,
  SLOT_GUEST_RPC_ALLOWLIST,
});

function toBrowserEsmSource() {
  const lines = [
    '// Auto-generated Browser ESM projection of web-replica/shared/contract.js (single source of truth).',
  ];
  for (const [key, val] of Object.entries(CONTRACT_CONSTANTS)) {
    lines.push('export const ' + key + ' = Object.freeze(' + JSON.stringify(val, null, 2) + ');');
  }
  lines.push('');
  lines.push('export ' + buildEndpointPath.toString());
  lines.push('export ' + isValidGovernorMode.toString());
  lines.push('export ' + isReadonlyMode.toString());
  lines.push('export ' + validateHealthzPayload.toString());
  lines.push('export ' + createSseFrame.toString());
  lines.push('export ' + validateSseFrame.toString());
  lines.push('export ' + isAllowedSlotRpcMethod.toString());
  lines.push('export ' + validateSlotSandbox.toString());
  lines.push('');
  lines.push('const CONTRACT = Object.freeze({');
  for (const key of Object.keys(CONTRACT_CONSTANTS)) {
    lines.push('  ' + key + ',');
  }
  lines.push('  buildEndpointPath,');
  lines.push('  isValidGovernorMode,');
  lines.push('  isReadonlyMode,');
  lines.push('  validateHealthzPayload,');
  lines.push('  createSseFrame,');
  lines.push('  validateSseFrame,');
  lines.push('  isAllowedSlotRpcMethod,');
  lines.push('  validateSlotSandbox,');
  lines.push('});');
  lines.push('export default CONTRACT;');
  return lines.join('\n') + '\n';
}

module.exports = {
  APP_NAME,
  CONTRACT_VERSION,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_BASE_URL,
  GOVERNOR_MODES,
  GOVERNOR_MODE_LIST,
  GOVERNOR_MODE_SPECS,
  ENDPOINTS,
  HEALTHZ_REQUIRED_KEYS,
  SSE_FRAME_KEYS,
  SSE_TOPICS,
  SSE_TOPIC_LIST,
  SLOT_PROTOCOL,
  SLOT_JSONRPC_VERSION,
  SLOT_MAX_RPC_PAYLOAD_BYTES,
  SLOT_REQUIRED_SANDBOX,
  SLOT_FORBIDDEN_SANDBOX_FLAGS,
  SLOT_STRICT_CSP,
  SLOT_HOST_LIFECYCLE_METHODS,
  SLOT_GUEST_RPC_METHODS,
  SLOT_GUEST_RPC_ALLOWLIST,
  buildEndpointPath,
  isValidGovernorMode,
  isReadonlyMode,
  validateHealthzPayload,
  createSseFrame,
  validateSseFrame,
  isAllowedSlotRpcMethod,
  validateSlotSandbox,
  toBrowserEsmSource,
};
