'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, fork } = require('node:child_process');
const { once } = require('node:events');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { createProjectSupervisorHost } = require('../src/project-supervisor-host');

const scope = { spaceId: 'personal', scopeRevision: 0 };
const operationId = 'isolated-goal-restart';
const check = { file: 'delivery.txt', contains: 'synthetic-goal-evidence' };
const bots = [
  { id: 'restart-supervisor', harness: 'dsh', toolsEnabled: true, supervisionEnabled: true, permissionRevision: 1 },
  { id: 'restart-worker', agent: { id: 'codex', transport: 'appserver' }, permissionRevision: 1 },
];

function open(home, options) {
  const workspace = new UnifiedWorkspaceService({
    dir: path.join(home, 'workspace'), startupSpaceIds: ['personal'],
    getSnapshot: () => ({ bots: structuredClone(bots), spaces: [], instances: [], legacyTasks: [] }),
    getBot: ({ botId }) => structuredClone(bots.find(bot => bot.id === botId)),
    getLegacyMessages: () => [],
    describeExecution: () => { throw Error('Unexpected Unified Workspace dispatch'); },
    execute: async () => { throw Error('Unexpected Unified Workspace dispatch'); },
    fileOptions: { watch: false },
  });
  const host = createProjectSupervisorHost({
    getWorkspace: async () => workspace,
    getProjectCollaboration: () => ({ call: async method => assert.equal(method, 'read') }),
    getState: () => ({ bots }), worktreeRoot: path.join(home, 'worktrees'),
    getApi: () => ({ apiKey: 'fixture-only', model: 'fixture-review' }), ...options,
  });
  return { workspace, host };
}

async function childMain() {
  const home = fs.realpathSync(process.argv[3]);
  const beforeAutoSend = process.argv[4] === 'before-auto-send';
  assert.equal(path.dirname(home), fs.realpathSync(os.tmpdir()));
  assert.match(path.basename(home), /^goal-restart-/u);
  const gitRoot = path.join(home, 'project');
  fs.mkdirSync(gitRoot);
  const git = (...args) => execFileSync('git', ['-C', gitRoot, ...args], { stdio: 'ignore' });
  git('init', '-q');
  git('config', 'core.hooksPath', '/dev/null');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'user.name', 'Goal fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(gitRoot, 'README.md'), 'Synthetic Git source.\n');
  git('add', '--', 'README.md');
  git('commit', '-qm', 'baseline');

  let signalAdmission;
  const admitted = new Promise(resolve => { signalAdmission = resolve; });
  let project;
  let turns = 0;
  async function checkpoint(type) {
    const { runId, leaseId } = await admitted;
    const stored = workspace.read('personal', 'Run', runId);
    const operation = workspace.repository.getOperation({ spaceId: 'personal', operationId });
    process.send({ type, pid: process.pid, home, projectId: project.id,
      runId, leaseId, status: stored.status, goalStatus: stored.goalSupervision.status,
      evidence: stored.goalSupervision.evidence, dispatchStatus: operation.status,
      autoRepairUsed: stored.goalSupervision.autoRepairUsed, round: stored.goalSupervision.round,
      roundOne: stored.goalSupervision.rounds[0] || null });
    await new Promise(() => {});
  }
  const { workspace, host } = open(home, {
    runCodexTurn: async options => {
      turns++;
      options.beforeExecute();
      await options.onSession({ sessionId: 'restart-native-session' });
      await options.onDispatch();
      await options.beforeTurnAdmission?.();
      if (beforeAutoSend && turns === 2) await checkpoint('consumed-before-send');
      options.beforeTurnStart();
      if (!beforeAutoSend) fs.writeFileSync(path.join(options.cwd, check.file), check.contains + '\n');
      return { sessionId: 'restart-native-session', turnId: 'restart-native-turn',
        nativeTurnStatus: 'completed', environmentIdentity: 'fixture-environment', text: 'Synthetic edit completed.' };
    },
    chatOnce: async () => {
      if (beforeAutoSend) return { finishReason: 'stop', tool_calls: [],
        text: '{"action":"continue","reason":"Missing synthetic artifact."}' };
      return checkpoint('checked-before-review');
    },
  });
  await workspace.files.ready();
  workspace.state(scope);
  project = workspace.command({ ...scope, action: 'createProject', operationId: 'fixture-project', name: 'Synthetic restart proof' }).entity;
  workspace.bindRoot({ ...scope, projectId: project.id, operationId: 'fixture-root' }, gitRoot);
  const result = await host.personalL1Dispatch({ ...scope, projectId: project.id, operationId,
    workerBotId: 'restart-worker', goal: 'Create the synthetic file',
    goalSupervision: { supervisorBotId: 'restart-supervisor', check, autoRepair: beforeAutoSend } });
  assert.equal(result.status, 'admitted');
  signalAdmission(result.receipt);
}

if (process.argv[2] === '--goal-restart-child' && process.send) {
  childMain().catch(error => { process.send({ type: 'failed', error: error.message }); process.exitCode = 1; });
} else {
  const test = require('node:test');
  for (const beforeAutoSend of [false, true]) {
    const title = beforeAutoSend ? 'Goal restart quarantines a consumed repair grant before native send'
      : 'Goal restart quarantines an admitted run even when the prior host check passed';
    test(title, { timeout: 20000 }, async t => {
      const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'goal-restart-'));
      const child = fork(__filename, ['--goal-restart-child', home, beforeAutoSend ? 'before-auto-send' : 'before-review'],
        { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
      let workspace;
      let host;
      let stderr = '';
      child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString()).slice(-2000); });
      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          const ending = once(child, 'exit');
          child.kill('SIGKILL');
          await ending;
        }
        host?.close();
        await workspace?.close();
        fs.rmSync(home, { recursive: true, force: true });
      });
      const checkpoint = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Child timed out before checkpoint: ' + stderr)), 10000);
        child.once('message', message => {
          clearTimeout(timer);
          if (message.type === 'failed') reject(Error(message.error)); else resolve(message);
        });
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.once('exit', (status, signal) => { clearTimeout(timer); reject(Error(`Child exited before checkpoint: ${status}/${signal}`)); });
      });
      assert.equal(checkpoint.type, beforeAutoSend ? 'consumed-before-send' : 'checked-before-review');
      assert.equal(checkpoint.pid, child.pid);
      assert.notEqual(checkpoint.pid, process.pid);
      assert.equal(checkpoint.home, home);
      assert.equal(checkpoint.status, 'running');
      assert.equal(checkpoint.goalStatus, beforeAutoSend ? 'running' : 'reviewing');
      assert.equal(checkpoint.dispatchStatus, 'dispatched');
      if (beforeAutoSend) {
        assert.equal(checkpoint.autoRepairUsed, true);
        assert.equal(checkpoint.round, 2);
        assert.equal(checkpoint.roundOne?.evidence.status, 'failed');
      } else assert.equal(checkpoint.evidence.status, 'passed');

      const ending = once(child, 'exit');
      assert.equal(child.kill('SIGKILL'), true);
      assert.deepEqual(await ending, [null, 'SIGKILL']);
      let executions = 0, reviews = 0;
      ({ workspace, host } = open(home, {
        runCodexTurn: async () => { executions++; throw Error('Recovery must not replay a turn'); },
        chatOnce: async () => { reviews++; throw Error('Recovery must not replay review'); },
      }));
      await workspace.files.ready();
      assert.equal(workspace.startupRecovery.automaticReplayAllowed, false);
      const recovered = await host.recoverWorktrees(scope);
      assert.deepEqual(recovered.quarantined.map(item => item.id), [checkpoint.leaseId]);
      const input = { ...scope, projectId: checkpoint.projectId, leaseId: checkpoint.leaseId };
      const { deliveries: [delivery] } = await host.personalL1Status(input);
      assert.equal(delivery.run.id, checkpoint.runId);
      assert.equal(delivery.run.status, 'needs_review');
      assert.equal(delivery.run.outcomeUnknown, true);
      assert.equal(delivery.run.outputMessageId, undefined);
      assert.equal(delivery.task.status, 'waiting_input');
      assert.equal(delivery.lease.status, 'quarantined');
      assert.equal(delivery.goalSupervision.status, 'unknown');
      assert.equal(delivery.goalSupervision.canContinue, false);
      assert.equal(delivery.goalSupervision.canAccept, false);
      if (beforeAutoSend) {
        assert.equal(delivery.run.goalSupervision.autoRepairUsed, true);
        assert.equal(delivery.run.goalSupervision.rounds.length, 1);
        assert.equal(fs.existsSync(path.join(delivery.lease.worktreePath, check.file)), false);
      } else {
        assert.equal(delivery.run.goalSupervision.evidence.sha256, checkpoint.evidence.sha256);
        assert.equal(fs.readFileSync(path.join(delivery.lease.worktreePath, check.file), 'utf8'), check.contains + '\n');
      }
      const control = { ...input, runId: delivery.run.id, expectedRevision: delivery.lease.revision,
        expectedControlEpoch: delivery.lease.controlEpoch, humanConfirmed: true };
      await assert.rejects(host.personalL1Continue({ ...control, operationId: 'retry-after-restart' }), { code: 'GOAL_CONTROL_STALE' });
      await assert.rejects(host.personalL1Accept({ ...control, operationId: 'accept-after-restart' }), { code: 'WT_LEASE_QUARANTINED' });
      assert.equal(workspace.repository.getOperation({ spaceId: 'personal', operationId }).status, 'needs_review');
      assert.equal(executions, 0);
      assert.equal(reviews, 0);
    });
  }
}
