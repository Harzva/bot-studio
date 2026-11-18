'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ExecutorDependencies } = require('../src/executor-dependencies');

test('timed-out waitExecution late rejection never emits unhandledRejection', async () => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const deps = new ExecutorDependencies();
    let rejectExec;
    const execution = new Promise((_resolve, reject) => { rejectExec = reject; });
    const ac = new AbortController();
    ac.abort();

    await assert.rejects(
      () => deps.waitExecution(execution, ac.signal, 10),
      { code: 'EXECUTOR_DRAIN_PENDING' }
    );

    rejectExec(Object.assign(new Error('late cleanup failure'), { code: 'AGENT_CLEANUP_FAILED' }));
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(unhandled.length, 0, 'Late rejection after timeout must not cause unhandledRejection');
    assert.equal(deps.cleanupError?.code, 'AGENT_CLEANUP_FAILED');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});
