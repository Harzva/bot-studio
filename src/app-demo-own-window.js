'use strict';

const fail = message => { throw Object.assign(new Error(message), { code: 'APP_DEMO_OWN_WINDOW' }); };
const same = (a, b) => ['bundleId', 'pid', 'processBirth', 'windowId'].every(key => a?.[key] === b?.[key]);

// Host-only dependencies. Neither a BrowserWindow nor a process identity comes
// from tool arguments. Use the same recording-window getter as the backend.
function createOwnWindowBinding({ app, getWindow, getRecordingWindow }) {
  if (!app || typeof getWindow !== 'function' || typeof getRecordingWindow !== 'function') fail('缺少本机窗口宿主');
  let held = false;
  return {
    async acquire(client, { guard, signal } = {}) {
      if (held || typeof guard !== 'function') fail('自录窗口正在使用或宿主权限无效');
      // Reserve before the first await; parallel preparations cannot both own
      // the accessibility setting or restore it while the other is recording.
      held = true;
      let before;
      let changed = false, released = false;
      const release = () => {
        if (released) return;
        // Change only this application's runtime accessibility setting.
        if (changed && app.isAccessibilitySupportEnabled() === true) app.setAccessibilitySupportEnabled(before);
        released = true; held = false;
      };
      try {
        signal?.throwIfAborted(); await guard(); signal?.throwIfAborted();
        const window = getWindow();
        if (!app.isReady() || !window || window.isDestroyed() || !window.isVisible() || window.isMinimized() || getRecordingWindow() !== window) fail('Bot Studio主窗口当前不可录制');
        const mediaId = window.getMediaSourceId(), match = /^window:([1-9]\d*):\d+$/.exec(mediaId);
        if (!match || !Number.isSafeInteger(Number(match[1]))) fail('无法确认自身窗口身份');
        before = app.isAccessibilitySupportEnabled();
        if (!before) { app.setAccessibilitySupportEnabled(true); changed = true; }
        signal?.throwIfAborted(); await guard();
        const enumerated = await client.enumerate({ signal });
        const matches = enumerated?.status === 'enumerated' && Array.isArray(enumerated.windows)
          ? enumerated.windows.filter(row => row.target?.pid === process.pid && row.target?.windowId === Number(match[1])) : [];
        if (matches.length !== 1) fail('未找到唯一的自身原生窗口');
        const target = structuredClone(matches[0].target);
        if (typeof target.bundleId !== 'string' || !target.bundleId || !/^\d+(?:\.\d{1,6})?$/.test(target.processBirth || '')) fail('自身进程身份不完整');
        const validate = async () => {
          signal?.throwIfAborted(); await guard();
          if (released || getWindow() !== window || getRecordingWindow() !== window || window.isDestroyed() ||
              !window.isVisible() || window.isMinimized() || window.getMediaSourceId() !== mediaId) fail('自身窗口已关闭、隐藏或改变');
          signal?.throwIfAborted();
        };
        await validate();
        const resolved = Object.freeze({ windowId: target.windowId,
          app: Object.freeze({ pid: process.pid, bundle: target.bundleId, launchDate: Number(target.processBirth) }), validate });
        return Object.freeze({ target: Object.freeze(target), selectedWindow: structuredClone(matches[0]),
          resolve: async () => { await validate(); return resolved; },
          validateIdentity: candidate => same(candidate, target), release,
          audit: Object.freeze({ hostPID: process.pid, targetPID: target.pid, windowId: target.windowId,
            accessibilityBefore: before, accessibilityEnabledByHost: changed, sameHost: true }) });
      } catch (error) { release(); throw error; }
    }
  };
}

module.exports = { createOwnWindowBinding };
