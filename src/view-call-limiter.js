'use strict';

const MAX_CONCURRENT_CALLS_PER_VIEW = 4;
const VIEW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

function fail(message, code = 'VIEW_CALL_ERROR') {
  return Object.assign(new Error(message), { code });
}

function assertViewId(viewId) {
  if (typeof viewId !== 'string' || !VIEW_ID_RE.test(viewId)) {
    throw fail('无效的视图标识', 'VIEW_ID_INVALID');
  }
  return viewId;
}

function createViewCallLimiter({ maxConcurrentPerView = MAX_CONCURRENT_CALLS_PER_VIEW } = {}) {
  if (!Number.isSafeInteger(maxConcurrentPerView) || maxConcurrentPerView < 1) {
    throw fail('无效的并发上限配置', 'VIEW_LIMITER_INVALID');
  }
  const activeByView = new Map();
  let closed = false;

  function acquire(viewId, { signal } = {}) {
    assertViewId(viewId);
    if (closed) {
      throw fail('宿主视图调度已关闭', 'VIEW_CLOSED_ABORTED');
    }
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : fail('视图请求已取消', 'VIEW_CLOSED_ABORTED');
    }
    let bucket = activeByView.get(viewId);
    if (bucket && bucket.size >= maxConcurrentPerView) {
      throw fail(`当前视图并发请求数已达上限（最多 ${maxConcurrentPerView} 个）`, 'VIEW_CONCURRENCY_LIMIT');
    }
    if (!bucket) {
      bucket = new Set();
      activeByView.set(viewId, bucket);
    }
    const controller = new AbortController();
    bucket.add(controller);
    const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    let released = false;
    function release() {
      if (released) return;
      released = true;
      bucket.delete(controller);
      if (bucket.size === 0 && activeByView.get(viewId) === bucket) {
        activeByView.delete(viewId);
      }
    }
    return { signal: combinedSignal, release };
  }

  function abortView(viewId) {
    assertViewId(viewId);
    const bucket = activeByView.get(viewId);
    if (!bucket || bucket.size === 0) return 0;
    activeByView.delete(viewId);
    const reason = fail('视图已关闭，进行中的请求已中止。', 'VIEW_CLOSED_ABORTED');
    let count = 0;
    for (const controller of bucket) {
      controller.abort(reason);
      count++;
    }
    return count;
  }

  function activeCount(viewId) {
    if (typeof viewId !== 'string' || !VIEW_ID_RE.test(viewId)) return 0;
    return activeByView.get(viewId)?.size || 0;
  }

  function close() {
    closed = true;
    const reason = fail('视图已关闭，进行中的请求已中止。', 'VIEW_CLOSED_ABORTED');
    let count = 0;
    for (const bucket of activeByView.values()) {
      for (const controller of bucket) {
        controller.abort(reason);
        count++;
      }
    }
    activeByView.clear();
    return count;
  }

  return Object.freeze({
    acquire,
    abortView,
    activeCount,
    close,
  });
}

module.exports = {
  MAX_CONCURRENT_CALLS_PER_VIEW,
  createViewCallLimiter,
};
