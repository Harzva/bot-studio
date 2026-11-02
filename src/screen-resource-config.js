'use strict';

// Advanced host settings, deliberately separate from per-Bot authorization.
// Invalid configuration fails closed instead of silently removing a budget.
function screenResourceOptions(env = process.env) {
  const result = {};
  for (const [name, key, max] of [
    ['OPENBOT_MAX_SCREENS', 'maxScreens', 64],
    ['OPENBOT_SCREEN_IDLE_MS', 'idleMs', 86400000],
    ['OPENBOT_SCREEN_WAIT_MS', 'waitMs', 3600000]
  ]) {
    if (env[name] === undefined) continue;
    const raw = env[name];
    if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > max) {
      throw Object.assign(new Error(name + ' 必须为 1 到 ' + max + ' 的整数'), { code: 'BAD_SCREEN_RESOURCE_CONFIG' });
    }
    result[key] = Number(raw);
  }
  return result;
}

module.exports = { screenResourceOptions };
