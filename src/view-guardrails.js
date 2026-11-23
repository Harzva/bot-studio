'use strict';

const DEFAULT_MAX_HIDDEN_FRAMES = 5;
const DEFAULT_INLINE_FALLBACK_PX = 150;
const DEFAULT_INLINE_MAX_PX = 800;
const DEFAULT_INLINE_SETTLE_MS = 100;

function createHiddenFrameLru({ maxHidden = DEFAULT_MAX_HIDDEN_FRAMES, onEvict } = {}) {
  if (!Number.isSafeInteger(maxHidden) || maxHidden < 0) {
    throw new Error('Invalid maxHidden cap');
  }
  const visible = new Map();
  const hidden = new Map();

  function evictOne(viewId, entry) {
    if (typeof onEvict !== 'function') return;
    try {
      onEvict(viewId, entry);
    } catch (_) {
      // Teardown is best-effort and synchronous; eviction must never stall.
    }
  }

  function show(viewId, entry) {
    if (typeof viewId !== 'string' || !viewId) return;
    const next = entry !== undefined ? entry : (visible.has(viewId) ? visible.get(viewId) : hidden.get(viewId));
    hidden.delete(viewId);
    visible.delete(viewId);
    visible.set(viewId, next);
  }

  function hide(viewId, entry) {
    if (typeof viewId !== 'string' || !viewId) return [];
    const next = entry !== undefined ? entry : (hidden.has(viewId) ? hidden.get(viewId) : visible.get(viewId));
    visible.delete(viewId);
    hidden.delete(viewId);
    hidden.set(viewId, next);
    const evicted = [];
    while (hidden.size > maxHidden) {
      const oldestId = hidden.keys().next().value;
      const oldestEntry = hidden.get(oldestId);
      hidden.delete(oldestId);
      evicted.push({ viewId: oldestId, entry: oldestEntry });
      evictOne(oldestId, oldestEntry);
    }
    return evicted;
  }

  function close(viewId) {
    if (typeof viewId !== 'string' || !viewId) return false;
    const hadVisible = visible.has(viewId);
    const hadHidden = hidden.has(viewId);
    if (!hadVisible && !hadHidden) return false;
    const entry = hadVisible ? visible.get(viewId) : hidden.get(viewId);
    visible.delete(viewId);
    hidden.delete(viewId);
    evictOne(viewId, entry);
    return true;
  }

  function clear() {
    const entries = [...visible.entries(), ...hidden.entries()];
    visible.clear();
    hidden.clear();
    for (const [viewId, entry] of entries) {
      evictOne(viewId, entry);
    }
  }

  return Object.freeze({
    show,
    hide,
    close,
    clear,
    has: viewId => visible.has(viewId) || hidden.has(viewId),
    get: viewId => (visible.has(viewId) ? visible.get(viewId) : hidden.get(viewId)),
    isVisible: viewId => visible.has(viewId),
    isHidden: viewId => hidden.has(viewId),
    hiddenIds: () => [...hidden.keys()],
    visibleIds: () => [...visible.keys()],
    size: () => visible.size + hidden.size,
  });
}

function bindInlineCardHeightGuard(element, {
  fallbackPx = DEFAULT_INLINE_FALLBACK_PX,
  maxPx = DEFAULT_INLINE_MAX_PX,
  settleMs = DEFAULT_INLINE_SETTLE_MS,
} = {}) {
  if (!element) return () => {};
  if (element.style && typeof element.style.setProperty === 'function') {
    element.style.setProperty('--ob-inline-card-max-height', maxPx + 'px');
    element.style.setProperty('--ob-inline-card-fallback-height', fallbackPx + 'px');
  }

  let disposed = false;
  let settled = false;
  let timer = null;
  let resizeObserver = null;
  let mutationObserver = null;

  function measureContentHeight() {
    const fallbackActive = element.dataset?.heightFallback === 'true';
    if (!fallbackActive) {
      const rectH = element.getBoundingClientRect?.().height ?? 0;
      const offH = element.offsetHeight ?? 0;
      return Math.max(Number(rectH) || 0, Number(offH) || 0);
    }
    const children = element.children ? Array.from(element.children) : [];
    let maxChild = 0;
    for (const child of children) {
      const rectH = child.getBoundingClientRect?.().height ?? 0;
      const offH = child.offsetHeight ?? 0;
      const h = Math.max(Number(rectH) || 0, Number(offH) || 0);
      if (h > maxChild) maxChild = h;
    }
    return maxChild;
  }

  function sync() {
    if (disposed || !element.dataset) return;
    const height = measureContentHeight();
    if (height > 0) {
      delete element.dataset.heightFallback;
    } else if (settled) {
      element.dataset.heightFallback = 'true';
    }
  }

  sync();

  if (typeof ResizeObserver === 'function') {
    try {
      resizeObserver = new ResizeObserver(() => sync());
      resizeObserver.observe(element);
      if (element.firstElementChild) resizeObserver.observe(element.firstElementChild);
    } catch (_) {
      resizeObserver = null;
    }
  }

  if (typeof MutationObserver === 'function') {
    try {
      mutationObserver = new MutationObserver(() => {
        if (resizeObserver && element.firstElementChild) {
          try { resizeObserver.observe(element.firstElementChild); } catch (_) {}
        }
        sync();
      });
      mutationObserver.observe(element, { childList: true, subtree: true });
    } catch (_) {
      mutationObserver = null;
    }
  }

  timer = setTimeout(() => {
    timer = null;
    settled = true;
    sync();
  }, settleMs);
  if (typeof timer.unref === 'function') timer.unref();

  return function dispose() {
    if (disposed) return;
    disposed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    resizeObserver?.disconnect();
    resizeObserver = null;
    mutationObserver?.disconnect();
    mutationObserver = null;
    if (element.dataset) delete element.dataset.heightFallback;
  };
}

function checkboxLabelFor(el, index) {
  const aria = typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : '';
  if (aria && aria.trim()) return aria.trim().slice(0, 200);
  const labelWrap = typeof el.closest === 'function' ? el.closest('label') : null;
  const labelText = labelWrap?.textContent?.trim();
  if (labelText) return labelText.slice(0, 200);
  const siblingText = el.parentElement?.querySelector?.('.a2ui-check-box-text')?.textContent?.trim();
  if (siblingText) return siblingText.slice(0, 200);
  if (el.id) return String(el.id).slice(0, 120);
  return 'item-' + (index + 1);
}

function collectA2uiCheckboxes(container) {
  if (!container) return [];
  const results = [];
  const seen = new Set();

  function visit(root) {
    if (!root) return;
    if (typeof root.querySelectorAll === 'function') {
      const candidates = root.querySelectorAll('input[type="checkbox"], [role="checkbox"]');
      for (const el of candidates) {
        if (seen.has(el)) continue;
        seen.add(el);
        const isNative = String(el.tagName || '').toUpperCase() === 'INPUT' && el.type === 'checkbox';
        const checked = isNative
          ? Boolean(el.checked)
          : el.getAttribute?.('aria-checked') === 'true';
        const id = (typeof el.closest === 'function' ? el.closest('[id]')?.id : '') || el.id || ('checkbox_' + results.length);
        results.push({
          id: String(id).slice(0, 120),
          label: checkboxLabelFor(el, results.length),
          checked,
        });
      }
    }
    const nodes = root.children ? Array.from(root.children) : [];
    for (const child of nodes) {
      if (child.shadowRoot) visit(child.shadowRoot);
      visit(child);
    }
  }

  if (container.shadowRoot) visit(container.shadowRoot);
  visit(container);
  return results;
}

function createSilentContextSync({ send, debounceMs = 80 } = {}) {
  let timer = null;
  let lastSerialized = '';
  let disposed = false;

  function emit(buildPayload) {
    if (disposed || typeof send !== 'function' || typeof buildPayload !== 'function') return;
    let payload;
    try {
      payload = buildPayload();
    } catch (_) {
      return;
    }
    if (!payload) return;
    let serialized;
    try {
      serialized = JSON.stringify(payload);
    } catch (_) {
      return;
    }
    if (serialized === lastSerialized) return;
    lastSerialized = serialized;
    Promise.resolve().then(() => send(payload)).catch(() => {});
  }

  function schedule(buildPayload) {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    if (debounceMs <= 0) {
      emit(buildPayload);
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      emit(buildPayload);
    }, debounceMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function dispose() {
    disposed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return Object.freeze({ schedule, dispose });
}

function bindSilentChecklistSync({ container, getMeta, send, debounceMs = 80 } = {}) {
  if (!container || typeof container.addEventListener !== 'function' ||
      typeof container.removeEventListener !== 'function' || typeof getMeta !== 'function') {
    return () => {};
  }
  const syncer = createSilentContextSync({ send, debounceMs });
  const emitState = () => {
    let meta;
    try { meta = getMeta(); } catch (_) { return; }
    if (!meta || !meta.botId || !meta.viewId || !meta.source) return;
    syncer.schedule(() => {
      let currentMeta;
      try { currentMeta = getMeta(); } catch (_) { return null; }
      if (!currentMeta || !currentMeta.botId || !currentMeta.viewId || !currentMeta.source) return null;
      const items = collectA2uiCheckboxes(container);
      if (!items.length) return null;
      const checked = items.filter(i => i.checked).map(i => i.label);
      const unchecked = items.filter(i => !i.checked).map(i => i.label);
      const title = String(currentMeta.title || 'A2UI 清单').slice(0, 160);
      const summaryLabel = String(currentMeta.summaryLabel || title).slice(0, 200);
      return {
        botId: currentMeta.botId,
        viewId: currentMeta.viewId,
        source: currentMeta.source,
        title,
        content: [{
          type: 'text',
          text: `${summaryLabel}：已勾选 ${checked.length}/${items.length}（${checked.join('、') || '无'}）`,
        }],
        structuredContent: {
          kind: currentMeta.kind || `${currentMeta.source}-checklist`,
          ...(currentMeta.structured && typeof currentMeta.structured === 'object' ? currentMeta.structured : {}),
          total: items.length,
          checked,
          unchecked,
        },
      };
    });
  };
  const onInteract = () => queueMicrotask(emitState);
  container.addEventListener('change', onInteract);
  let disposed = false;
  return function dispose() {
    if (disposed) return;
    disposed = true;
    container.removeEventListener('change', onInteract);
    syncer.dispose();
  };
}

function createFreshMountFetcher(fetcher) {
  if (typeof fetcher !== 'function') {
    throw new Error('Fetcher function is required');
  }
  let epoch = 0;
  let activeController = null;

  async function mount(...args) {
    const currentEpoch = ++epoch;
    if (activeController) activeController.abort();
    const controller = new AbortController();
    activeController = controller;
    try {
      const value = await fetcher(controller.signal, ...args);
      if (currentEpoch !== epoch || controller.signal.aborted) {
        return { stale: true, value: null };
      }
      return { stale: false, value };
    } catch (error) {
      if (currentEpoch !== epoch || controller.signal.aborted) {
        return { stale: true, value: null };
      }
      throw error;
    } finally {
      if (activeController === controller) activeController = null;
    }
  }

  function cancel() {
    epoch++;
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  }

  return Object.freeze({
    mount,
    cancel,
    currentEpoch: () => epoch,
  });
}

module.exports = {
  DEFAULT_MAX_HIDDEN_FRAMES,
  DEFAULT_INLINE_FALLBACK_PX,
  DEFAULT_INLINE_MAX_PX,
  DEFAULT_INLINE_SETTLE_MS,
  createHiddenFrameLru,
  bindInlineCardHeightGuard,
  collectA2uiCheckboxes,
  createSilentContextSync,
  bindSilentChecklistSync,
  createFreshMountFetcher,
};
