import {
  SLOT_PROTOCOL,
  SLOT_JSONRPC_VERSION,
  SLOT_MAX_RPC_PAYLOAD_BYTES,
  SLOT_REQUIRED_SANDBOX,
  SLOT_GUEST_RPC_METHODS,
  validateSlotSandbox,
  isAllowedSlotRpcMethod,
} from '/shared/contract.js';

const VALID_TOAST_TONES = new Set(['info', 'success', 'warning', 'error']);
const SENSITIVE_KEY_RE = /(?:key|secret|token|password|credential|auth|cookie|private)/i;
const MAX_STORAGE_KEYS = 64;
const MAX_STORAGE_VALUE_LEN = 8192;
const MAX_RPC_PER_SECOND = 60;

function byteLength(str) {
  try {
    return new TextEncoder().encode(String(str)).length;
  } catch (_) {
    return String(str).length * 2;
  }
}

function scrubObject(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return value ?? null;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => scrubObject(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(k)) continue;
    out[k] = scrubObject(v, depth + 1);
  }
  return out;
}

function sanitizeWorkspaceSummary(raw) {
  const src = raw && typeof raw === 'object' ? scrubObject(raw) : {};
  return {
    botCount: Number.isFinite(Number(src.botCount)) ? Math.max(0, Math.floor(Number(src.botCount))) : 0,
    spaceCount: Number.isFinite(Number(src.spaceCount)) ? Math.max(0, Math.floor(Number(src.spaceCount))) : 0,
    mode: typeof src.mode === 'string' && src.mode ? src.mode : 'ISOLATED_PROFILE',
    activeBotName: typeof src.activeBotName === 'string' ? src.activeBotName.slice(0, 64) : '',
    readonly: Boolean(src.readonly),
    activeView: typeof src.activeView === 'string' ? src.activeView : 'chat',
  };
}

function createScopedStorage(packId) {
  const safePack = String(packId || 'default').replace(/[^A-Za-z0-9._-]/g, '_');
  const prefix = `bs_slot_${safePack}_`;
  const memFallback = new Map();

  function listKeys() {
    const keys = new Set(memFallback.keys());
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        for (let i = 0; i < window.localStorage.length; i += 1) {
          const k = window.localStorage.key(i);
          if (k && k.startsWith(prefix)) keys.add(k.slice(prefix.length));
        }
      }
    } catch (_) {}
    return keys;
  }

  return {
    prefix,
    get(key) {
      if (memFallback.has(key)) {
        return { found: true, value: memFallback.get(key) };
      }
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          const val = window.localStorage.getItem(prefix + key);
          if (val !== null) {
            memFallback.set(key, val);
            return { found: true, value: val };
          }
        }
      } catch (_) {}
      return { found: false, value: null };
    },
    set(key, value) {
      const existing = listKeys();
      if (!existing.has(key) && existing.size >= MAX_STORAGE_KEYS) {
        const err = new Error(`Isolated slot storage exceeds ${MAX_STORAGE_KEYS} keys`);
        err.rpcCode = -32004;
        throw err;
      }
      memFallback.set(key, value);
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem(prefix + key, value);
        }
      } catch (_) {}
      return { stored: true, key };
    },
    delete(key) {
      const existedMem = memFallback.delete(key);
      let existedLs = false;
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          existedLs = window.localStorage.getItem(prefix + key) !== null;
          window.localStorage.removeItem(prefix + key);
        }
      } catch (_) {}
      return { deleted: existedMem || existedLs, key };
    },
  };
}

/**
 * Mount a Wave 3 L3 Sandboxed Slot Host inside `container`.
 * Strictly enforces sandbox="allow-scripts" (NEVER allow-same-origin),
 * MessageChannel JSON-RPC 2.0 (`openbot.slot.v1`), allowlisted guest RPCs,
 * and fail-closed permission checks.
 */
export function mountL3SlotHost(container, options = {}) {
  if (!container || !(container instanceof HTMLElement)) {
    throw new Error('mountL3SlotHost requires a valid HTMLElement container');
  }

  const {
    slotId = 'workspace-slot',
    packId = 'studio-telemetry-card',
    frameUrl = `/api/v1/cas/packs/${encodeURIComponent(packId)}/frame`,
    permissions = [],
    sandbox = SLOT_REQUIRED_SANDBOX,
    title = `Sandboxed Slot: ${packId}`,
    theme: initialTheme = 'light',
    skin: initialSkin = 'studio',
    workspaceSummary = () => ({}),
    onToast = null,
    onStatusChange = null,
    onRpcEvent = null,
  } = options;

  // Hard security gate: validate sandbox strictly equals "allow-scripts"
  const sandboxCheck = validateSlotSandbox(sandbox);
  if (!sandboxCheck.ok || sandboxCheck.sandbox !== SLOT_REQUIRED_SANDBOX) {
    const err = new Error(sandboxCheck.error || 'Only sandbox="allow-scripts" is permitted');
    err.code = sandboxCheck.code || 'SANDBOX_ATTRIBUTE_FORBIDDEN';
    throw err;
  }

  const grantedPermissions = new Set(
    Array.isArray(permissions) ? permissions.filter((p) => typeof p === 'string' && p.trim()) : []
  );
  const storage = createScopedStorage(packId);

  let currentTheme = initialTheme === 'dark' ? 'dark' : 'light';
  let currentSkin = typeof initialSkin === 'string' && initialSkin ? initialSkin : 'studio';
  let destroyed = false;
  let channel = null;
  let port = null;
  let hostSeq = 0;
  let handshakeCompleted = false;
  let rpcHandledCount = 0;
  let rpcDeniedCount = 0;
  const rpcTimestamps = [];

  // Build iframe with exact required sandbox attribute
  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', SLOT_REQUIRED_SANDBOX);
  iframe.setAttribute('referrerpolicy', 'no-referrer');
  iframe.setAttribute('title', String(title));
  iframe.setAttribute('data-openbot-slot-id', String(slotId));
  iframe.setAttribute('data-openbot-pack-id', String(packId));
  iframe.setAttribute('data-slot-protocol', SLOT_PROTOCOL);
  iframe.className = 'bs-l3-slot-iframe';
  iframe.style.width = '100%';
  iframe.style.height = '100%';
  iframe.style.border = '0';
  iframe.style.display = 'block';
  iframe.style.background = 'transparent';

  // Double-check live DOM attribute before attaching src
  const domCheck = validateSlotSandbox(iframe.getAttribute('sandbox'));
  if (!domCheck.ok) {
    throw new Error(domCheck.error || 'Iframe sandbox attribute validation failed');
  }

  function getViewport() {
    const rect = container.getBoundingClientRect();
    return {
      width: Math.max(0, Math.round(rect.width || container.clientWidth || 360)),
      height: Math.max(0, Math.round(rect.height || container.clientHeight || 320)),
    };
  }

  function resolveWorkspaceSummary() {
    const raw = typeof workspaceSummary === 'function' ? workspaceSummary() : workspaceSummary;
    return sanitizeWorkspaceSummary(raw);
  }

  function safePostToPort(envelope) {
    if (destroyed || !port) return false;
    try {
      const encoded = JSON.stringify(envelope);
      if (byteLength(encoded) > SLOT_MAX_RPC_PAYLOAD_BYTES) {
        return false;
      }
      port.postMessage(envelope);
      return true;
    } catch (_) {
      return false;
    }
  }

  function sendRpcResult(id, result) {
    safePostToPort({
      protocol: SLOT_PROTOCOL,
      jsonrpc: SLOT_JSONRPC_VERSION,
      id,
      result,
    });
  }

  function sendRpcError(id, code, message, data) {
    rpcDeniedCount += 1;
    safePostToPort({
      protocol: SLOT_PROTOCOL,
      jsonrpc: SLOT_JSONRPC_VERSION,
      id: id ?? null,
      error: {
        code,
        message: String(message || 'RPC error').slice(0, 512),
        ...(data !== undefined ? { data } : {}),
      },
    });
    if (typeof onRpcEvent === 'function') {
      try {
        onRpcEvent({ direction: 'error', id, code, message });
      } catch (_) {}
    }
  }

  function sendHostLifecycle(method, params) {
    if (destroyed || !port) return false;
    const id = `h_${++hostSeq}`;
    return safePostToPort({
      protocol: SLOT_PROTOCOL,
      jsonrpc: SLOT_JSONRPC_VERSION,
      id,
      method,
      params: params && typeof params === 'object' ? params : {},
    });
  }

  function handleGuestRpcRequest(msg) {
    const id = msg.id;
    const method = msg.method;
    const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
      ? msg.params
      : {};

    // Sliding 1s rate limit
    const now = Date.now();
    while (rpcTimestamps.length > 0 && now - rpcTimestamps[0] >= 1000) {
      rpcTimestamps.shift();
    }
    if (rpcTimestamps.length >= MAX_RPC_PER_SECOND) {
      sendRpcError(id, -32005, 'Rate limit exceeded for sandboxed slot', {
        rpcCode: 'SLOT_RATE_LIMIT_EXCEEDED',
      });
      return;
    }
    rpcTimestamps.push(now);

    // 1. Strict method allowlist
    if (!isAllowedSlotRpcMethod(method)) {
      sendRpcError(id, -32601, `Method "${String(method)}" is not allowed`, {
        rpcCode: 'SLOT_RPC_METHOD_DENIED',
      });
      return;
    }

    // 2. Fail-closed permission verification
    const requiredPermission = SLOT_GUEST_RPC_METHODS[method];
    if (!grantedPermissions.has(requiredPermission)) {
      sendRpcError(
        id,
        -32003,
        `Permission "${requiredPermission}" not approved for ${packId}:${slotId}`,
        { rpcCode: 'PERMISSION_APPROVAL_REQUIRED', permission: requiredPermission }
      );
      return;
    }

    // 3. Execute bounded host handler
    try {
      let result;
      switch (method) {
        case 'slot.getTheme': {
          result = {
            theme: currentTheme,
            mode: currentTheme,
            skin: currentSkin,
          };
          break;
        }
        case 'slot.getWorkspaceSummary': {
          result = resolveWorkspaceSummary();
          break;
        }
        case 'slot.emitToast': {
          const message = typeof params.message === 'string' ? params.message.trim() : '';
          if (message.length < 1 || message.length > 240) {
            sendRpcError(id, -32602, 'slot.emitToast requires message string (1..240 chars)');
            return;
          }
          const tone = params.tone === undefined ? 'info' : String(params.tone);
          if (!VALID_TOAST_TONES.has(tone)) {
            sendRpcError(id, -32602, 'slot.emitToast tone must be info|success|warning|error');
            return;
          }
          if (typeof onToast === 'function') {
            onToast({ slotId, packId, message, tone });
          }
          result = { delivered: true, message, tone };
          break;
        }
        case 'slot.storage.get': {
          const key = typeof params.key === 'string' ? params.key : '';
          if (key.length < 1 || key.length > 128) {
            sendRpcError(id, -32602, 'slot.storage.get requires key string (1..128 chars)');
            return;
          }
          result = storage.get(key);
          break;
        }
        case 'slot.storage.set': {
          const key = typeof params.key === 'string' ? params.key : '';
          const value = typeof params.value === 'string' ? params.value : null;
          if (key.length < 1 || key.length > 128 || value === null || value.length > MAX_STORAGE_VALUE_LEN) {
            sendRpcError(id, -32602, 'slot.storage.set requires key (1..128) and string value (<=8192)');
            return;
          }
          result = storage.set(key, value);
          break;
        }
        case 'slot.storage.delete': {
          const key = typeof params.key === 'string' ? params.key : '';
          if (key.length < 1 || key.length > 128) {
            sendRpcError(id, -32602, 'slot.storage.delete requires key string (1..128 chars)');
            return;
          }
          result = storage.delete(key);
          break;
        }
        default: {
          sendRpcError(id, -32601, `Unsupported method: ${String(method)}`);
          return;
        }
      }
      rpcHandledCount += 1;
      sendRpcResult(id, result);
      if (typeof onRpcEvent === 'function') {
        try {
          onRpcEvent({ direction: 'handled', id, method, result });
        } catch (_) {}
      }
    } catch (err) {
      sendRpcError(id, err?.rpcCode || -32000, String(err?.message || err));
    }
  }

  function handlePortMessage(event) {
    if (destroyed) return;
    const raw = event && 'data' in event ? event.data : event;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;

    let sizeOk = true;
    try {
      if (byteLength(JSON.stringify(raw)) > SLOT_MAX_RPC_PAYLOAD_BYTES) {
        sizeOk = false;
      }
    } catch (_) {
      sizeOk = false;
    }
    if (!sizeOk) {
      sendRpcError(raw.id ?? null, -32600, 'Slot RPC payload exceeds 64 KiB limit', {
        rpcCode: 'SLOT_PAYLOAD_TOO_LARGE',
      });
      return;
    }

    if (raw.protocol !== SLOT_PROTOCOL || raw.jsonrpc !== SLOT_JSONRPC_VERSION) {
      return;
    }

    if (typeof raw.method === 'string' && raw.method.length > 0) {
      handleGuestRpcRequest(raw);
    }
  }

  function closeChannel() {
    if (port) {
      try {
        port.removeEventListener('message', handlePortMessage);
        port.close();
      } catch (_) {}
      port = null;
    }
    channel = null;
  }

  function performHandshake() {
    if (destroyed || !iframe.contentWindow) return;
    closeChannel();

    channel = new MessageChannel();
    port = channel.port1;
    port.addEventListener('message', handlePortMessage);
    port.start();

    try {
      iframe.contentWindow.postMessage(
        {
          protocol: SLOT_PROTOCOL,
          type: 'init',
          slotId,
          packId,
          theme: currentTheme,
          skin: currentSkin,
        },
        '*',
        [channel.port2]
      );
      handshakeCompleted = true;
      iframe.setAttribute('data-slot-handshake', 'ready');

      const viewport = getViewport();
      sendHostLifecycle('mount', {
        slotId,
        packId,
        theme: currentTheme,
        mode: currentTheme,
        skin: currentSkin,
        viewport,
        grantedPermissions: [...grantedPermissions],
        workspaceSummary: resolveWorkspaceSummary(),
      });

      if (typeof onStatusChange === 'function') {
        try {
          onStatusChange({ status: 'mounted', slotId, packId, theme: currentTheme, skin: currentSkin });
        } catch (_) {}
      }
    } catch (err) {
      if (typeof onStatusChange === 'function') {
        try {
          onStatusChange({ status: 'error', error: String(err?.message || err) });
        } catch (_) {}
      }
    }
  }

  iframe.addEventListener('load', performHandshake);

  container.textContent = '';
  container.appendChild(iframe);
  iframe.src = frameUrl;

  let resizeObserver = null;
  let resizeTimer = null;
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => {
      if (destroyed || !handshakeCompleted) return;
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (!destroyed && handshakeCompleted) {
          const vp = getViewport();
          sendHostLifecycle('resize', { viewport: vp, width: vp.width, height: vp.height });
        }
      }, 60);
    });
    resizeObserver.observe(container);
  }

  return {
    setTheme(nextTheme) {
      if (destroyed) return;
      const normalized = nextTheme === 'dark' ? 'dark' : 'light';
      currentTheme = normalized;
      if (handshakeCompleted) {
        sendHostLifecycle('themeChange', {
          theme: currentTheme,
          mode: currentTheme,
          skin: currentSkin,
        });
      }
    },
    setSkin(nextSkin) {
      if (destroyed) return;
      if (typeof nextSkin === 'string' && nextSkin.trim()) {
        currentSkin = nextSkin.trim();
        if (handshakeCompleted) {
          sendHostLifecycle('themeChange', {
            theme: currentTheme,
            mode: currentTheme,
            skin: currentSkin,
          });
        }
      }
    },
    resize() {
      if (destroyed || !handshakeCompleted) return;
      const vp = getViewport();
      sendHostLifecycle('resize', { viewport: vp, width: vp.width, height: vp.height });
    },
    getIframe() {
      return iframe;
    },
    getState() {
      return {
        slotId,
        packId,
        sandbox: iframe.getAttribute('sandbox'),
        theme: currentTheme,
        skin: currentSkin,
        handshakeCompleted,
        rpcHandledCount,
        rpcDeniedCount,
        destroyed,
      };
    },
    destroy() {
      if (destroyed) return;
      if (handshakeCompleted) {
        sendHostLifecycle('dispose', { reason: 'host-dispose' });
      }
      destroyed = true;
      if (resizeTimer) {
        clearTimeout(resizeTimer);
        resizeTimer = null;
      }
      if (resizeObserver) {
        try {
          resizeObserver.disconnect();
        } catch (_) {}
        resizeObserver = null;
      }
      iframe.removeEventListener('load', performHandshake);
      closeChannel();
      if (iframe.parentNode) {
        iframe.parentNode.removeChild(iframe);
      }
    },
  };
}

export default mountL3SlotHost;
