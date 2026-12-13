'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { createOwnerSettingsActions } = require('../src/agent-settings-owner-actions');
const { createAgentSettingsHost } = require('../src/agent-settings-host');
const { createDshHost } = require('../src/dsh-host');
const { bindAgSetWorkspaceTools } = require('../src/ag-set-execution-scope');
const { HARNESS_CODING_TOOL_NAMES } = require('../src/harness-coding-tools');

const mainPath = path.join(__dirname, '../main.js');

function mountChatAdmission(options) {
  const source = fs.readFileSync(mainPath, 'utf8');
  const start = source.indexOf('const agSetWorkspaceHosts =');
  const end = source.indexOf('function settingsDependencies(', start);
  assert(start >= 0 && end > start);
  return vm.runInNewContext(source.slice(start, end) + '\n({ getAgSetWorkspace, claimAgSetWorkspaceForChat, canSelectAgSetWorkspace, agSetPersonalChatAdmission })', {
    ...options,
    fs,
    path,
    WeakMap,
    require: createRequire(mainPath),
  });
}

function toolCall(name, args, id) {
  return { message: { role: 'assistant', content: '', tool_calls: [
    { id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ] } };
}
function setting(actionId, args = {}) {
  return toolCall('settings_manage', { actionId, json: JSON.stringify(args) }, actionId);
}
function output(request) {
  return JSON.parse(request.messages.filter(message => message.role === 'tool').at(-1).content);
}
function done() {
  return { message: { role: 'assistant', content: 'verified', tool_calls: [] } };
}

test('AG Set from actual settings tool to next desktop chat and real repository read', { timeout: 60000 }, async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-set-runtime-')));
  const repo = path.join(home, 'bot-studio-assets');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  fs.writeFileSync(path.join(repo, 'README.md'), 'AG_SET_REGISTERED_REPO_PROOF\n');
  fs.writeFileSync(path.join(home, 'out-of-scope.txt'), 'DO_NOT_RETURN_OUTSIDE_SCOPE');
  const brain = { id: 'brain', name: 'Fixture HarvisBrain', harness: 'dsh', executionLocation: 'local',
    messages: [{ id: 'already-queued', role: 'user' }] };
  const state = { bots: [brain], primaryBotId: brain.id, botMode: 'all' };
  const service = new UnifiedWorkspaceService({
    dir: path.join(home, 'unified-workspace'),
    getSnapshot: () => ({ bots: state.bots, spaces: [], instances: [], legacyTasks: [] }),
    getBot: ({ botId }) => state.bots.find(bot => bot.id === botId),
    getLegacyMessages: () => [],
    describeExecution: () => { throw new Error('This test should not start a project thread'); },
    execute: async () => { throw new Error('No external execution'); },
    fileOptions: { watch: false },
  });
  t.after(async () => { await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  await service.files.ready();
  const bound = service.bindRoot({ spaceId: 'personal', scopeRevision: 1, operationId: 'owned-root' }, repo);
  const sender = {};
  const unify = Promise.resolve(service);
  const { getAgSetWorkspace, claimAgSetWorkspaceForChat, canSelectAgSetWorkspace, agSetPersonalChatAdmission } = mountChatAdmission({
    app: { getPath: () => home },
    win: { webContents: sender },
    currentState: state,
    botById: id => state.bots.find(bot => bot.id === id),
    primaryIdentity: s => ({ primaryBotId: s.primaryBotId }),
    harnessCodingAvailable: bot => !bot.agent,
    assertExecutionOpen() {},
    hardwareRuntime: null,
    toolHistory: null,
    getUnifiedWorkspaceService: () => unify,
    unifiedWorkspaceServicePromise: unify,
    bindAgSetWorkspaceTools,
  });
  const workspace = await getAgSetWorkspace();
  const ownerAction = createOwnerSettingsActions({ getState: () => state, getAgSetWorkspace,
    isAgSetWorkspaceEligible: canSelectAgSetWorkspace });
  const approvals = [];
  const host = createAgentSettingsHost({
    home,
    getState: () => state,
    commitState() { throw new Error('workspace selection uses its own atomic adapter'); },
    ownerAction,
    async approve(detail, ctx) {
      assert.equal(detail.action, 'workspace.execution-apply');
      const preview = await workspace.preview(detail.arguments, ctx);
      assert.equal(preview.canonicalPath, repo);
      assert.equal(preview.rootId, bound.entity.id);
      approvals.push(preview);
      return true;
    }
  });
  const dsh = createDshHost({ rootDir: path.join(home, 'dsh') });
  const deps = host.depsFor({ botId: brain.id, mode: 'private', spaceId: null }, { runId: 'setup-run' });
  let proposalId;
  const steps = [
    () => setting('settings.describe', { actionId: 'workspace.execution-read' }),
    request => {
      const actual = output(request);
      assert.equal(actual.data.items[0].id, 'workspace.execution-read');
      return setting('workspace.execution-read');
    },
    request => {
      const result = output(request);
      assert.equal(result.ok, true, JSON.stringify(result));
      const { roots, snapshot } = result.data;
      assert.deepEqual(roots, [{ rootId: bound.entity.id, label: 'bot-studio-assets' }]);
      return setting('workspace.execution-propose', { rootId: roots[0].rootId, expectedRevision: snapshot.revision });
    },
    request => {
      const result = output(request);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.data.state, 'awaiting_confirmation');
      assert.equal(approvals.length, 0);
      proposalId = result.data.proposalId;
      return setting('workspace.execution-apply', { proposalId });
    },
    request => {
      const result = output(request);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.data.state, 'committed');
      assert.equal(result.data.snapshot.activation, 'pending');
      return done();
    },
  ];
  function run(modelSteps, options) {
    return dsh.runAgentTools({
      botId: brain.id,
      context: { botId: brain.id, runId: 'scripted-e2e' },
      messages: [{ role: 'user', content: 'Work in the registered repository.' }],
      maxSteps: 12,
      callModel: req => {
        const next = modelSteps.shift();
        assert(next, 'Run must terminate within the scripted tool sequence');
        return Promise.resolve(next(req));
      },
      ...options,
    }, 'dsh');
  }
  await run(steps, { deps, allowedTools: ['settings_manage'] });
  assert.equal(steps.length, 0);
  assert.equal(approvals.length, 1);

  const req = { [agSetPersonalChatAdmission]: true, sourceMessageId: 'new-owner-chat' };
  const request = { event: { sender }, req, bot: brain, turn: {}, runId: 'work-run', guard() {} };
  brain.agent = { id: 'codex' };
  const unsupported = await deps.settingsDescribe({ actionId: 'workspace.execution-apply' });
  assert.equal(unsupported.items[0].status, 'denied');
  assert.equal(await claimAgSetWorkspaceForChat(request), null);
  delete brain.agent;
  assert.equal(await claimAgSetWorkspaceForChat({ ...request, req: {} }), null);
  assert.equal(await claimAgSetWorkspaceForChat({ ...request, req: { ...req, sourceMessageId: 'already-queued' } }), null);
  assert.equal(await claimAgSetWorkspaceForChat({ ...request, event: { sender: {} } }), null);
  assert.equal(await claimAgSetWorkspaceForChat({ ...request, req: { ...req, expectedStreamId: 'prior' } }), null);
  assert.equal(await claimAgSetWorkspaceForChat({ ...request, req: { ...req, hardwareTicketId: 'ticket' } }), null);
  assert.equal(await claimAgSetWorkspaceForChat({ ...request, req: { ...req, orgSpaceId: 'not-personal' } }), null);
  assert.equal(await claimAgSetWorkspaceForChat({ ...request, req: { ...req, selectedTaskId: 'existing-task' } }), null);
  const mounted = await claimAgSetWorkspaceForChat(request);
  assert(mounted);
  const names = mounted.toolNames(HARNESS_CODING_TOOL_NAMES);
  assert.deepEqual(names, ['harness_workspace_info', 'harness_read']);
  assert.equal(await claimAgSetWorkspaceForChat({ ...request, runId: 'unrelated-next-run' }), null);
  await assert.rejects(mounted.invoke('harness_list_dir', { path: '.' }), { code: 'HARNESS_AUTHORITY_REVOKED' });
  await assert.rejects(mounted.invoke('harness_write', { file_path: 'README.md', content: 'blocked' }), { code: 'HARNESS_AUTHORITY_REVOKED' });
  await assert.rejects(mounted.invoke('harness_read', { file_path: path.join(repo, 'README.md') }), { code: 'HARNESS_PATH_DENIED' });
  await assert.rejects(mounted.invoke('harness_read', { file_path: '../out-of-scope.txt' }), { code: 'HARNESS_PATH_DENIED' });

  const readSteps = [
    () => toolCall('harness_read', { file_path: 'README.md' }, 'actual-repo-read'),
    request => {
      const result = output(request);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.match(JSON.stringify(result), /AG_SET_REGISTERED_REPO_PROOF/);
      return done();
    },
  ];
  await run(readSteps, { allowedTools: names, deps: { harnessInvoke: mounted.invoke } });
  assert.equal(readSteps.length, 0);
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'AG_SET_REGISTERED_REPO_PROOF\n');

  fs.renameSync(repo, repo + '.relocated');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), 'REPLACEMENT_MUST_NOT_BE_READ');
  await assert.rejects(mounted.invoke('harness_read', { file_path: 'README.md' }), { code: 'SETTINGS_SCOPE_DENIED' });
});
