'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createProjectCollaborationHost } = require('../src/project-collaboration-host');
function fixture(team) {
  return createProjectCollaborationHost({ assertOpen() {}, getWorkspace: () => ({}), getTeamAsync: () => team,
    createBridge(ports) { return { async setEnabled(value) { if (value) await ports.getTeamAsync(await ports.getWorkspace()); return { enabled: value }; }, dispose() {} }; } });
}
test('host retries a failed team drain and does not mark a pending execution as closed', async () => {
  let calls = 0;
  const host = fixture({ async close() { calls++; if (calls === 1) throw Object.assign(new Error('drain'), { code: 'DRAIN_FAILED' });
    return { activeRunIds: calls === 2 ? ['pending'] : [], requiresReview: calls === 2 }; } });
  await host.enable(true);
  await assert.rejects(() => host.close(), { code: 'DRAIN_FAILED' });
  await assert.rejects(() => host.close(), { code: 'PC_CLOSE_PENDING' });
  await host.close(); await host.close(); assert.equal(calls, 3);
  await assert.rejects(() => host.enable(true), { code: 'PC_CLOSED' });
});
test('closing during team initialization drains the resulting service exactly once', async () => {
  let release, calls = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const host = createProjectCollaborationHost({ assertOpen() {}, getWorkspace: () => ({}), getTeamAsync: () => pending,
    createBridge(ports) { return { async setEnabled() { await ports.getTeamAsync(await ports.getWorkspace()); return {}; }, dispose() {} }; } });
  const enabling = host.enable(true); await new Promise(resolve => setImmediate(resolve));
  const closing = host.close(); release({ async close() { calls++; return { activeRunIds: [], requiresReview: false }; } });
  await Promise.all([enabling, closing]); await host.close(); assert.equal(calls, 1);
});
test('host lifecycle reports a pending command and a running coordinator without exposing task data', async () => {
  let release, busy = false;
  const pending = new Promise(resolve => { release = resolve; });
  const host = createProjectCollaborationHost({ assertOpen() {}, getWorkspace: async () => ({}),
    getTeamAsync: async () => ({ isBusy: () => busy }),
    createBridge(ports) { return { async setEnabled() { await ports.getTeamAsync(await ports.getWorkspace()); },
      async call() { await pending; return {}; }, dispose() {} }; } });
  await host.enable(true); assert.equal(host.isBusy(), false);
  const call = host.call('read', {}, {}); assert.equal(host.isBusy(), true);
  release(); await call; assert.equal(host.isBusy(), false);
  busy = true; assert.equal(host.isBusy(), true); busy = false; assert.equal(host.isBusy(), false);
});
