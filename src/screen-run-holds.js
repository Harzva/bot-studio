'use strict';

// This is run bookkeeping only. The ScreenManager owns the physical budget;
// remembering intent here never acquires a slot or creates an environment.
class ScreenRunHolds {
  constructor(getScreens) {
    this.getScreens = getScreens;
    this.byRun = new Map();
  }
  touch(runId, botId) {
    if (typeof runId !== 'string' || !runId || typeof botId !== 'string' || !botId) {
      throw Object.assign(new Error('屏幕资源缺少实际任务归属'), { code: 'BAD_SCREEN_HOLDER' });
    }
    let holds = this.byRun.get(runId);
    if (!holds) { holds = new Map(); this.byRun.set(runId, holds); }
    if (holds.has(botId)) return;
    const screens = this.getScreens();
    const release = typeof screens?.hold === 'function' ? screens.hold(botId, runId) : () => {};
    holds.set(botId, release);
  }
  release(runId) {
    const holds = this.byRun.get(runId);
    if (!holds) return;
    this.byRun.delete(runId);
    const errors = [];
    for (const release of holds.values()) {
      try { release(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, '屏幕资源持有尚未完全释放');
  }
}

module.exports = { ScreenRunHolds };
