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

test('personal space collaboration read uses base unified adapter without TeamAsync TA_SPACE_REQUIRED', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
  const { openOrgWorkspaceService } = require('../src/org-workspace-service');
  const { TeamAsyncService } = require('../src/team-async-service');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-pc-host-personal-')));
  let org = null;
  let workspace = null;
  let host = null;
  let teamSvc = null;
  try {
    const bots = [{ id: 'main', name: 'Main Bot', toolsEnabled: false, messages: [] }];
    org = await openOrgWorkspaceService({
      home: path.join(home, 'org'),
      getBots: () => bots,
      getPrimaryBotId: () => 'main',
      runText: async () => { throw new Error('No model'); }
    });
    workspace = new UnifiedWorkspaceService({
      dir: path.join(home, 'workspace'),
      getSnapshot: () => ({ ...org.state(), bots, legacyTasks: [] }),
      getBot: ({ botId }) => bots.find(b => b.id === botId),
      getLegacyMessages: () => [],
      describeExecution: () => { throw new Error('No execution'); },
      execute: () => { throw new Error('No execution'); },
      fileOptions: { watch: false }
    });
    await workspace.files.ready();
    workspace.state({ spaceId: 'personal', scopeRevision: 0 });
    const created = workspace.command({
      spaceId: 'personal',
      scopeRevision: 0,
      operationId: 'op-personal-read-test',
      action: 'createProject',
      name: 'Personal Repo',
      description: 'Personal collaboration check'
    });
    const projectId = created.entity.id;
    host = createProjectCollaborationHost({
      assertOpen() {},
      getWorkspace: async () => workspace,
      getTeamAsync: async (ws, authorize) => {
        teamSvc = new TeamAsyncService({
          workspace: ws,
          team: { executionPolicy: () => ({ mode: 'deny' }) },
          artifactRoot: path.join(home, 'artifacts'),
          getApi: () => ({}),
          authorizeProject: sel => authorize(sel),
          assertOpen() {},
          watchGuard: () => ({ ok: true }),
          watchReserve: () => ({ ok: true })
        });
        return teamSvc;
      }
    });
    await assert.rejects(() => host.call('read', { spaceId: 'personal', projectId }), { code: 'PC_DISABLED' });
    await host.enable(true);
    const projectView = await host.call('read', { spaceId: 'personal', projectId });
    assert.equal(projectView.projects.length, 1);
    assert.equal(projectView.projects[0].id, projectId);
    await host.enable(false);
    await assert.rejects(() => host.call('read', { spaceId: 'personal', projectId }), { code: 'PC_DISABLED' });
  } finally {
    await teamSvc?.close?.().catch(() => {});
    await host?.close().catch(() => {});
    await workspace?.close().catch(() => {});
    await org?.close().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});
