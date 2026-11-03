'use strict';
const crypto = require('node:crypto');
const { fields, plain } = require('./desktop-plugin-contract');
const failure = message => Object.assign(new Error(message), { code: 'DESKTOP_PLUGIN_NAS_NAVIGATION' });

// A navigation request is bound to the invoking plugin epoch and current Bot
// host. The renderer must claim it immediately before using a host-owned route.
function createNasNavigation({ send, assertOpen = () => {}, timeoutMs = 10000 }) {
  const pending = new Map();
  let closed = false;
  function navigate(intent, { signal, guard = () => {} } = {}) {
    assertOpen(); guard(); signal?.throwIfAborted();
    if (closed || pending.size >= 8) throw failure('NAS 导航暂不可用。');
    if (!['connection', 'desktop', 'workspace'].includes(intent.view)) throw failure('NAS 导航目标无效。');
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const check = () => { assertOpen(); guard(); signal?.throwIfAborted(); };
      const finish = (error, opened = false) => {
        if (!pending.delete(requestId)) return;
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
        if (error) { try { send('nas:navigation-cancelled', { requestId }); } catch {} reject(error); }
        else resolve({ opened, view: intent.view });
      };
      const abort = () => finish(signal.reason || failure('NAS 导航已取消。'));
      const timer = setTimeout(() => finish(failure('NAS 页面没有确认打开，请重试。')), timeoutMs);
      pending.set(requestId, { check, finish, claimed: false });
      signal?.addEventListener('abort', abort, { once: true });
      try { check(); send('nas:navigate', { ...intent, requestId }); } catch (error) { finish(error); }
    });
  }
  function receive(raw) {
    const request = plain(raw);
    fields(request, ['action', 'requestId', 'opened'], ['action', 'requestId']);
    if (typeof request.requestId !== 'string' || !['claim', 'complete'].includes(request.action) ||
        (request.action === 'claim' && request.opened !== undefined) ||
        (request.action === 'complete' && typeof request.opened !== 'boolean')) throw failure('NAS 导航回执无效。');
    const entry = pending.get(request.requestId);
    if (!entry) throw failure('NAS 导航已过期，请重新打开。');
    try {
      entry.check();
      if (request.action === 'claim') {
        if (entry.claimed) throw failure('NAS 导航不能重复打开。');
        entry.claimed = true;
      } else {
        if (!entry.claimed) throw failure('NAS 页面未领取导航请求。');
        entry.finish(null, request.opened);
      }
      return { ok: true };
    } catch (error) { entry.finish(error); throw error; }
  }
  return { navigate, receive, close() { closed = true; for (const entry of [...pending.values()]) entry.finish(failure('NAS 应用入口已关闭。')); }, get pendingCount() { return pending.size; } };
}
module.exports = { createNasNavigation };
