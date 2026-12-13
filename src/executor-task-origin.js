'use strict';

// In-process capabilities bind recovery evidence to the real TaskBoard caller.
// A renderer stream ID, copied task JSON or serialized token cannot grant it.
function createTaskOrigin({ getTask, readProof, readDelegatedExecutor }) {
  const origins = new WeakMap();
  const resolve = options => {
    const task = origins.get(options?.taskOrigin);
    if (!task || getTask(task.id) !== task || task.botId !== options.botId ||
        (task.runId || task.id) !== options.runId) return null;
    return task;
  };
  return {
    options(task, signal) {
      const taskOrigin = Object.freeze({});
      origins.set(taskOrigin, task);
      return { botId: task.botId, runId: task.runId || task.id, signal, taskOrigin };
    },
    describe(options) {
      const task = resolve(options);
      return task ? readProof(task) : null;
    },
    delegatedExecutor(options) {
      const task = resolve(options);
      return task && typeof readDelegatedExecutor === 'function' ? readDelegatedExecutor(task) : null;
    }
  };
}

module.exports = { createTaskOrigin };
