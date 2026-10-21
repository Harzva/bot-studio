'use strict';

// In-process capabilities bind recovery evidence to the real TaskBoard caller.
// A renderer stream ID, copied task JSON or serialized token cannot grant it.
function createTaskOrigin({ getTask, readProof }) {
  const origins = new WeakMap();
  return {
    options(task, signal) {
      const taskOrigin = Object.freeze({});
      origins.set(taskOrigin, task);
      return { botId: task.botId, runId: task.runId || task.id, signal, taskOrigin };
    },
    describe(options) {
      const task = origins.get(options.taskOrigin);
      if (!task || getTask(task.id) !== task || task.botId !== options.botId ||
          (task.runId || task.id) !== options.runId) return null;
      return readProof(task);
    }
  };
}

module.exports = { createTaskOrigin };
