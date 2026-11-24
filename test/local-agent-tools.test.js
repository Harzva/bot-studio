'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  LOCAL_AGENT_TOOL_NAMES,
  withProjectAgentDelegation,
  createLocalAgentDependency,
  sanitizedEnv
} = require('../src/local-agent-tools');
const toolLib = require('../src/tools');

test('sanitizedEnv removes CODEX_HOME, CFFIXED_USER_HOME, and OPENBOT_DELEGATION_TOKEN while preserving PATH/HOME', () => {
  const out = sanitizedEnv({
    HOME: '/Users/mac',
    PATH: '/usr/bin',
    CODEX_HOME: '/tmp/poison',
    CFFIXED_USER_HOME: '/tmp/cf',
    OPENBOT_DELEGATION_TOKEN: 'obdel_' + 'A'.repeat(43)
  });
  assert.equal(out.HOME, '/Users/mac');
  assert.equal(out.PATH, '/usr/bin');
  assert.equal(Object.hasOwn(out, 'CODEX_HOME'), false);
  assert.equal(Object.hasOwn(out, 'CFFIXED_USER_HOME'), false);
  assert.equal(Object.hasOwn(out, 'OPENBOT_DELEGATION_TOKEN'), false);
});

test('local_agent tools are registered and respect invocation contracts', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-local-agent-cwd-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const names = new Set(toolLib.TOOLS.map(item => item.name));
  for (const name of LOCAL_AGENT_TOOL_NAMES) {
    assert.equal(names.has(name), true);
  }

  let ranWith = null;
  const attemptIds = [];
  const fakeAgents = [
    { id: 'codex', name: 'Codex CLI', vendor: 'OpenAI', installed: true, version: '0.99', transports: { cli: true, acp: false }, path: '/usr/local/bin/codex' },
    { id: 'gemini', name: 'Gemini CLI', vendor: 'Google', installed: true, version: '0.1', transports: { cli: true, acp: true }, path: '/usr/local/bin/gemini' },
    { id: 'pi', name: 'Pi', vendor: 'Pi', installed: true, version: '1.5', transports: { cli: true, acp: false }, path: '/usr/local/bin/pi' },
    { id: 'aider', name: 'Aider', vendor: 'Aider', installed: false, version: '', transports: { cli: true, acp: false }, path: '' }
  ];

  const invoke = createLocalAgentDependency({
    botId: 'bot-1',
    cwdProvider: () => cwd,
    detectAgentsImpl: async () => fakeAgents,
    getSpecImpl: id => fakeAgents.find(a => a.id === id) ? { id, name: id.toUpperCase(), cli: { bin: id } } : null,
    runAgentImpl: async opts => {
      attemptIds.push(opts.spec.id);
      ranWith = opts;
      assert.equal(Object.hasOwn(opts.env, 'CODEX_HOME'), false);
      if (opts.spec.id === 'pi') throw new Error('pi transient failure');
      return { text: '  delegated answer  ', model: 'gemini-3', transport: 'cli' };
    }
  });

  const listed = await invoke({ operation: 'list' });
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.usableCliAgentIds, ['codex', 'gemini', 'pi']);

  // auto prioritizes external subscription pi -> fails over cleanly to gemini ahead of codex
  const res = await invoke({ operation: 'run', agentId: 'auto', prompt: 'Summarize architecture' });
  assert.equal(res.ok, true);
  assert.deepEqual(attemptIds, ['pi', 'gemini']);
  assert.equal(res.agentId, 'gemini');
  assert.equal(res.text, 'delegated answer');
  assert.equal(res.cwd, cwd);
  assert.equal(ranWith.transport, 'cli');

  // Unavailable agent fails cleanly
  await assert.rejects(
    invoke({ operation: 'run', agentId: 'aider', prompt: 'hi' }),
    err => err.code === 'LOCAL_AGENT_NOT_INSTALLED'
  );
});

test('the Antigravity tool uses ACP while retaining the host guard and result contract', async () => {
  const cwd = __dirname;
  const spec = require('../src/agents').getSpec('agy');
  const run = toolLib.TOOLS.find(item => item.name === 'local_agent_run');
  const transports = { cli: true, acp: true };
  let allowed = true;
  const attempts = [];
  const localAgentInvoke = createLocalAgentDependency({
    cwdProvider: () => cwd,
    detectAgentsImpl: async () => [{ id: 'agy', installed: true, transports }],
    guard: () => { if (!allowed) throw Object.assign(new Error('host denied'), { code: 'HOST_DENIED' }); },
    runAgentImpl: async opts => {
      attempts.push(opts.transport);
      opts.beforeExecute();
      assert.equal(opts.spec, spec);
      assert.equal(opts.cwd, cwd);
      assert.equal(opts.onPermission, undefined);
      return { text: '  delegated answer  ' };
    }
  });
  const execute = agentId => run.run({ agentId, prompt: 'Review this project' }, { localAgentInvoke });
  const { delegationChain: agyChain, ...agyActual } = await execute('agy');
  assert.deepEqual(agyActual, { ok: true, agentId: 'agy', agentName: 'Antigravity',
    model: 'Antigravity · ACP', transport: 'acp', cwd, text: 'delegated answer' });
  assert.equal(Array.isArray(agyChain), true);
  assert.equal((await execute('auto')).transport, 'acp');
  transports.acp = false;
  await assert.rejects(execute('agy'), { code: 'LOCAL_AGENT_ACP_UNSUPPORTED' });
  allowed = false;
  await assert.rejects(execute('agy'), { code: 'HOST_DENIED' });
  assert.deepEqual(attempts, ['acp', 'acp']);
});

test('createLocalAgentDependency enforces delegation depth, cycle, AsyncLocalStorage propagation, and WorktreeLockRegistry lease release', async t => {
  const {
    DelegationRegistry,
    WorktreeLockRegistry,
    getActiveDelegationContext,
    runWithDelegationContext,
  } = require('../src/delegation-guard');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-local-agent-lock-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const lockRegistry = new WorktreeLockRegistry();
  const fakeAgents = [
    { id: 'codex', name: 'Codex', vendor: 'OpenAI', installed: true, version: '1', transports: { cli: true, acp: false }, path: '/usr/local/bin/codex' },
    { id: 'claude', name: 'Claude', vendor: 'Anthropic', installed: true, version: '1', transports: { cli: true, acp: false }, path: '/usr/local/bin/claude' },
  ];
  let entered, release;
  const enteredPromise = new Promise(r => { entered = r; });
  const releasePromise = new Promise(r => { release = r; });
  let seenContext = null;

  const invoke = createLocalAgentDependency({
    botId: 'bot-a',
    cwdProvider: () => cwd,
    worktreeLockRegistry: lockRegistry,
    detectAgentsImpl: async () => fakeAgents,
    getSpecImpl: id => fakeAgents.find(a => a.id === id) ? { id, name: id, cli: { bin: id }, appserver: { args: ['app-server'] } } : null,
    runCodexAppServerImpl: async opts => {
      seenContext = getActiveDelegationContext();
      if (opts.prompt === 'hold-lock') {
        entered();
        await releasePromise;
      }
      if (opts.prompt === 'fail-run') {
        throw Object.assign(new Error('boom'), { code: 'BOOM' });
      }
      return { text: 'ok', model: 'codex', transport: 'cli' };
    },
  });

  // 1. Overlapping worktree write rejected with UW_WORKTREE_BUSY; released in finally.
  const firstRun = invoke({ operation: 'run', agentId: 'codex', prompt: 'hold-lock' });
  await enteredPromise;
  assert.equal(lockRegistry.size, 1);
  await assert.rejects(
    invoke({ operation: 'run', agentId: 'claude', prompt: 'concurrent' }),
    { code: 'UW_WORKTREE_BUSY' }
  );
  release();
  await firstRun;
  assert.equal(lockRegistry.size, 0);
  assert.equal(seenContext.chain.length, 2);
  assert.equal(seenContext.chain[1].kind, 'session');
  assert.equal(seenContext.chain[1].adapterId, 'codex');

  // Failed run also releases WorktreeLockRegistry lease in finally.
  await assert.rejects(invoke({ operation: 'run', agentId: 'codex', prompt: 'fail-run' }), { code: 'BOOM' });
  assert.equal(lockRegistry.size, 0);

  // 2. Depth === 3 rejected via AsyncLocalStorage context.
  await runWithDelegationContext({
    chain: [
      { kind: 'bot', id: 'b0' },
      { kind: 'session', id: 's0', adapterId: 'claude', rootId: 'r0' },
      { kind: 'bot', id: 'bot-a' },
    ],
  }, async () => {
    await assert.rejects(
      invoke({ operation: 'run', agentId: 'codex', prompt: 'too deep' }),
      { code: 'DELEGATION_DEPTH_EXCEEDED' }
    );
  });

  // 3. Same (adapterId, cwd) cycle rejected with DELEGATION_CYCLE_FORBIDDEN.
  await runWithDelegationContext({
    chain: [
      { kind: 'session', id: 's-prev', adapterId: 'codex', cwd },
      { kind: 'bot', id: 'bot-a' },
    ],
  }, async () => {
    await assert.rejects(
      invoke({ operation: 'run', agentId: 'codex', prompt: 'cycle' }),
      { code: 'DELEGATION_CYCLE_FORBIDDEN' }
    );
  });

  // 4. Invalid context.delegationToken rejected when delegationRegistry is wired.
  const registry = new DelegationRegistry();
  const guardedInvoke = createLocalAgentDependency({
    botId: 'bot-a',
    cwdProvider: () => cwd,
    delegationRegistry: registry,
    detectAgentsImpl: async () => fakeAgents,
    getSpecImpl: id => ({ id, name: id, cli: { bin: id }, appserver: { args: ['app-server'] } }),
    runAgentImpl: async () => ({ text: 'ok' }),
    runCodexAppServerImpl: async () => ({ text: 'ok' }),
  });
  await assert.rejects(
    guardedInvoke({ operation: 'run', agentId: 'codex', prompt: 'x' }, { delegationToken: 'obdel_invalid' }),
    { code: 'DELEGATION_TOKEN_INVALID' }
  );
});

test('withProjectAgentDelegation enforces depth/cycle/WorktreeLockRegistry and forwards delegationChain to delegateTask', async t => {
  const { withProjectAgentDelegation } = require('../src/local-agent-tools');
  const { WorktreeLockRegistry, runWithDelegationContext } = require('../src/delegation-guard');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-proj-deleg-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const lockRegistry = new WorktreeLockRegistry();
  const commands = [];
  const fakeWorkspace = {
    worktreeLockRegistry: lockRegistry,
    botReference: (_s, id) => ({ type: 'BotInstanceRef', id: 'botref_' + id }),
    botId: () => 'bot-1',
    read: () => ({ id: 'task-1', ownerBotRef: { type: 'BotInstanceRef', id: 'botref_bot-1' }, primaryProjectId: 'proj-1' }),
    root: () => ({ id: 'root-1', path: cwd }),
    repository: { getOperation: () => null },
    command: (input, opts) => {
      commands.push({ input, opts });
      if (input.action === 'delegateTask') {
        return { entity: { id: 'child-task-1' }, thread: { id: 'child-thread-1' }, returnThreadId: 'ret-1' };
      }
      return { runId: 'run-1', status: 'submitted' };
    },
  };
  const wrapped = withProjectAgentDelegation(async () => ({ ok: true }), {
    botId: 'bot-1',
    getWorkspace: async () => fakeWorkspace,
    worktreeLockRegistry: lockRegistry,
  });

  // Cycle check (Omini A2: same adapterId + rootId).
  await runWithDelegationContext({
    chain: [
      { kind: 'session', id: 'thread_ancestor', adapterId: 'codex', rootId: 'root-1' },
      { kind: 'bot', id: 'bot-1' },
    ],
  }, async () => {
    await assert.rejects(
      wrapped({ operation: 'project-run', agentId: 'codex', prompt: 'go', projectTask: { taskId: 'task-1', rootId: 'root-1', requestId: 'req-1' } }),
      { code: 'DELEGATION_CYCLE_FORBIDDEN' }
    );
  });

  // Worktree lock conflict check.
  const lease = lockRegistry.acquire({ realCwd: cwd, rootId: 'root-1', ownerId: 'other-run', readOnly: false });
  await assert.rejects(
    wrapped({ operation: 'project-run', agentId: 'codex', prompt: 'go', projectTask: { taskId: 'task-1', rootId: 'root-1', requestId: 'req-2' } }),
    { code: 'UW_WORKTREE_BUSY' }
  );
  lease.release();

  // Valid project-run forwards extended delegationChain into delegateTask with autoOpenbotMcp=true.
  const ok = await wrapped({
    operation: 'project-run',
    agentId: 'codex',
    prompt: 'implement feature',
    projectTask: { taskId: 'task-1', rootId: 'root-1', requestId: 'req-3' },
  });
  assert.equal(ok.ok, true);
  assert.equal(commands[0].input.action, 'delegateTask');
  assert.equal(commands[0].opts.autoOpenbotMcp, true);
  assert.equal(commands[0].opts.delegationContext.chain.length, 2);
  assert.equal(commands[0].opts.delegationContext.chain[0].kind, 'bot');
  assert.equal(commands[0].opts.delegationContext.chain[1].kind, 'session');
  assert.equal(commands[0].opts.delegationContext.chain[1].adapterId, 'codex');
  assert.equal(commands[0].opts.delegationContext.chain[1].rootId, 'root-1');
  assert.equal(commands[0].opts.delegationContext.chain[1].cwd, cwd);
});

test('createLocalAgentDependency blocks 3B2/3E symlink & subdir cycles even when activeCtx carries rootId', async t => {
  const { runWithDelegationContext } = require('../src/delegation-guard');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-local-3e-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo');
  const sub = path.join(repo, 'packages', 'app');
  const symlinkRepo = path.join(base, 'repo-symlink');
  fs.mkdirSync(sub, { recursive: true });
  fs.symlinkSync(repo, symlinkRepo);

  const fakeAgents = [{ id: 'codex', name: 'Codex', vendor: 'OpenAI', installed: true, version: '1', transports: { cli: true, acp: false }, path: '/usr/local/bin/codex' }];
  let currentCwd = symlinkRepo;
  const invoke = createLocalAgentDependency({
    botId: 'bot-a',
    cwdProvider: () => currentCwd,
    detectAgentsImpl: async () => fakeAgents,
    getSpecImpl: () => ({ id: 'codex', name: 'Codex', cli: { bin: 'codex' }, appserver: { args: ['app-server'] } }),
    runAgentImpl: async () => ({ text: 'SHOULD_NOT_RUN' }),
    runCodexAppServerImpl: async () => ({ text: 'SHOULD_NOT_RUN' }),
  });

  // Chain ancestor has both rootId & cwd; child targets symlink & subdir while activeCtx also carries rootId.
  await runWithDelegationContext({
    rootId: 'root-1',
    cwd: repo,
    chain: [
      { kind: 'session', id: 'thread_1', adapterId: 'codex', rootId: 'root-1', cwd: repo },
      { kind: 'bot', id: 'bot-a' },
    ],
  }, async () => {
    currentCwd = symlinkRepo;
    await assert.rejects(
      invoke({ operation: 'run', agentId: 'codex', prompt: 'symlink cycle' }),
      { code: 'DELEGATION_CYCLE_FORBIDDEN' }
    );
    currentCwd = sub;
    await assert.rejects(
      invoke({ operation: 'run', agentId: 'codex', prompt: 'subdir cycle' }),
      { code: 'DELEGATION_CYCLE_FORBIDDEN' }
    );
  });
});

test('withProjectAgentDelegation auto-enables openbotMcpEnabled for MCP-capable adapters and leaves false for non-MCP adapters', async t => {
  const { withProjectAgentDelegation } = require('../src/local-agent-tools');
  const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
  const native = require('../src/agents');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-proj-automcp-')));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  t.after(async () => {
    if (!service.closed) await service.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const snapshot = {
    bots: [{ id: 'b1', name: 'Owner Bot', memory: { profile: '', journal: [] }, skills: [], files: [] }],
    spaces: [],
    instances: [],
    legacyTasks: [],
  };
  let service = new UnifiedWorkspaceService({
    dir: path.join(home, 'ws'),
    getSnapshot: () => structuredClone(snapshot),
    getBot: ({ botId }) => structuredClone(snapshot.bots.find(b => b.id === botId)),
    getLegacyMessages: () => [],
    bindThreadExecution: ({ executionChoice }) => {
      const adapterId = executionChoice.startsWith('agent:') ? executionChoice.slice(6) : 'codex';
      const transport = adapterId === 'opencode' ? 'acp' : adapterId === 'codex' ? 'appserver' : 'cli';
      return { schema: 1, executorId: 'agent:' + adapterId, transport, model: 'm', label: adapterId };
    },
    resolveThreadExecution: ({ binding, thread }) => {
      const id = binding.executorId.slice(6);
      return { id: 'thread_exec_' + thread.id, name: id, agent: { id, transport: binding.transport, model: 'm' } };
    },
    describeExecution: ({ bot }) => {
      const id = bot?.agent?.id || 'dsh';
      const transport = bot?.agent?.transport || 'api';
      return {
        adapterId: id,
        hostId: 'local',
        transport,
        configIdentity: 'cfg-' + id,
        requestedModel: 'm',
        resolvedModel: 'm',
        providerId: 'p',
        spec: native.getSpec(id),
      };
    },
    execute: async input => {
      input.beforeExecute();
      await input.onSession({ transport: input.descriptor.transport, sessionId: null, sessionMode: 'oneshot' });
      input.onDispatch();
      return { text: 'OK', transport: input.descriptor.transport, sessionMode: 'oneshot' };
    },
    fileOptions: { watch: false, rescanIntervalMs: 60000 },
  });
  await service.files.ready();
  service.state({ spaceId: 'personal', scopeRevision: 1 });

  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const proj = service.command({ ...scope, action: 'createProject', operationId: 'p1', name: 'Proj' }).entity;
  const rootEntity = service.bindRoot({ ...scope, operationId: 'r1' }, repo).entity;
  service.command({
    ...scope,
    action: 'relate',
    operationId: 'rel1',
    subjectRef: { type: 'Project', id: proj.id },
    predicate: 'project_binds_root',
    objectRef: { type: 'RootBinding', id: rootEntity.id },
  });
  const ownerRef = service.botReference('personal', 'b1');
  const task = service.command({ ...scope, action: 'createTask', operationId: 't1', goal: 'Build', ownerBotRef: ownerRef, primaryProjectId: proj.id }).entity;

  const wrapped = withProjectAgentDelegation(async () => ({ ok: true }), {
    botId: 'b1',
    getWorkspace: async () => service,
  });

  // 1. opencode ACP supports MCP -> auto-enabled true.
  const ocRes = await wrapped({
    operation: 'project-run',
    agentId: 'opencode',
    prompt: 'run opencode',
    projectTask: { taskId: task.id, rootId: rootEntity.id, requestId: 'req-oc-1' },
  });
  assert.equal(service.thread('personal', ocRes.threadId).openbotMcpEnabled, true);
  await service.active.get(ocRes.runId)?.promise;

  // 2. codex AppServer supports MCP -> auto-enabled true.
  const cxRes = await wrapped({
    operation: 'project-run',
    agentId: 'codex',
    prompt: 'run codex',
    projectTask: { taskId: task.id, rootId: rootEntity.id, requestId: 'req-cx-1' },
  });
  assert.equal(service.thread('personal', cxRes.threadId).openbotMcpEnabled, true);
  await service.active.get(cxRes.runId)?.promise;

  // 3. kimi CLI does NOT support MCP -> auto-resolves to openbotMcpEnabled: false (does NOT throw).
  const kmRes = await wrapped({
    operation: 'project-run',
    agentId: 'kimi',
    prompt: 'run kimi',
    projectTask: { taskId: task.id, rootId: rootEntity.id, requestId: 'req-km-1' },
  });
  assert.equal(service.thread('personal', kmRes.threadId).openbotMcpEnabled, false);
  await service.active.get(kmRes.runId)?.promise;

  // 4. Explicit openbotMcpEnabled: true on kimi CLI fails closed with AGENT_MCP_UNSUPPORTED.
  await assert.rejects(
    wrapped({
      operation: 'project-run',
      agentId: 'kimi',
      prompt: 'force kimi mcp',
      openbotMcpEnabled: true,
      projectTask: { taskId: task.id, rootId: rootEntity.id, requestId: 'req-km-force' },
    }),
    { code: 'AGENT_MCP_UNSUPPORTED' }
  );

  // 5. Explicit openbotMcpEnabled: false on codex keeps openbotMcpEnabled: false.
  const cxOffRes = await wrapped({
    operation: 'project-run',
    agentId: 'codex',
    prompt: 'codex no mcp',
    projectTask: { taskId: task.id, rootId: rootEntity.id, requestId: 'req-cx-off', openbotMcpEnabled: false },
  });
  assert.equal(service.thread('personal', cxOffRes.threadId).openbotMcpEnabled, false);
  await service.active.get(cxOffRes.runId)?.promise;
});

test('concurrent withProjectAgentDelegation project-run race persists zero orphaned WorkTask/Thread and preserves requestId idempotency', { timeout: 15000 }, async t => {
  const { withProjectAgentDelegation } = require('../src/local-agent-tools');
  const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
  const { WorktreeLockRegistry } = require('../src/delegation-guard');

  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-project-run-race-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo, { recursive: true });

  const lockRegistry = new WorktreeLockRegistry();
  let releaseExec;
  const execGate = new Promise(resolve => { releaseExec = resolve; });
  const snapshot = { bots: [{ id: 'b1', name: 'Owner', persona: 'owner', memory: { profile: '', journal: [] }, skills: [], files: [] }] };
  const service = new UnifiedWorkspaceService({
    dir: path.join(home, 'profile'),
    worktreeLockRegistry: lockRegistry,
    getSnapshot: () => structuredClone(snapshot),
    getBot: ({ botId }) => structuredClone(snapshot.bots.find(b => b.id === botId)),
    getLegacyMessages: () => [],
    bindThreadExecution: ({ executionChoice, threadId }) => ({
      choice: executionChoice,
      executorId: 'agent:opencode',
      transport: 'acp',
      threadId,
    }),
    resolveThreadExecution: ({ binding, thread }) => {
      const id = binding.executorId.slice(6);
      return { id: 'thread_exec_' + thread.id, name: id, agent: { id, transport: binding.transport, model: 'm' } };
    },
    describeExecution: () => ({
      adapterId: 'opencode',
      hostId: 'local',
      transport: 'acp',
      configIdentity: 'opencode-race',
      requestedModel: 'm',
      resolvedModel: 'm',
      providerId: 'p',
      spec: { id: 'opencode', name: 'OpenCode', acp: {}, adapter: { capabilities: { sessions: 'acp-load', mcp: 'acp' } } },
    }),
    execute: async input => {
      input.beforeExecute();
      await input.onSession({ transport: 'acp', sessionId: 'ses-1', sessionMode: 'created', adapterState: { capabilities: { loadSession: true } } });
      input.onDispatch();
      await execGate;
      return { transport: 'acp', sessionId: 'ses-1', sessionMode: 'created', text: 'RACE_WINNER_DONE' };
    },
    fileOptions: { watch: false, rescanIntervalMs: 60000 },
  });
  await service.files.ready();
  t.after(async () => { releaseExec?.(); if (!service.closed) await service.close(); });

  const scope = { spaceId: 'personal', scopeRevision: 1 };
  service.state(scope);
  const proj = service.command({ ...scope, action: 'createProject', operationId: 'p-race', name: 'ProjRace' }).entity;
  const rootEntity = service.bindRoot({ ...scope, operationId: 'r-race' }, repo).entity;
  service.command({
    ...scope,
    action: 'relate',
    operationId: 'rel-race',
    subjectRef: { type: 'Project', id: proj.id },
    predicate: 'project_binds_root',
    objectRef: { type: 'RootBinding', id: rootEntity.id },
  });
  const ownerRef = service.botReference('personal', 'b1');
  const task = service.command({ ...scope, action: 'createTask', operationId: 't-race', goal: 'Race', ownerBotRef: ownerRef, primaryProjectId: proj.id }).entity;

  // Yield one async microtask in guard() to widen the concurrent race window.
  const wrapped = withProjectAgentDelegation(async () => ({ ok: true }), {
    botId: 'b1',
    getWorkspace: async () => service,
    worktreeLockRegistry: lockRegistry,
    guard: async () => { await Promise.resolve(); },
  });

  const beforeTasks = service.repository.listEntities({ spaceId: 'personal', type: 'WorkTask' }).length;
  const beforeThreads = service.repository.listEntities({ spaceId: 'personal', type: 'Thread' }).length;

  const p1 = wrapped({
    operation: 'project-run',
    agentId: 'opencode',
    prompt: 'winner task',
    projectTask: { taskId: task.id, rootId: rootEntity.id, requestId: 'req-race-1' },
  });
  const p2 = wrapped({
    operation: 'project-run',
    agentId: 'opencode',
    prompt: 'loser task',
    projectTask: { taskId: task.id, rootId: rootEntity.id, requestId: 'req-race-2' },
  });

  const [r1, r2] = await Promise.allSettled([p1, p2]);
  assert.equal(r1.status, 'fulfilled');
  assert.equal(r2.status, 'rejected');
  assert.equal(r2.reason?.code, 'UW_WORKTREE_BUSY');

  const afterTasks = service.repository.listEntities({ spaceId: 'personal', type: 'WorkTask' }).length;
  const afterThreads = service.repository.listEntities({ spaceId: 'personal', type: 'Thread' }).length;
  assert.equal(afterTasks - beforeTasks, 1, 'loser must NOT persist an orphaned WorkTask');
  assert.equal(afterThreads - beforeThreads, 2, 'only winner child thread + return thread may be persisted');

  // Idempotent retry of winner requestId while winner is active must succeed with duplicate: true.
  const winnerDup = await wrapped({
    operation: 'project-run',
    agentId: 'opencode',
    prompt: 'winner task',
    projectTask: { taskId: task.id, rootId: rootEntity.id, requestId: 'req-race-1' },
  });
  assert.equal(winnerDup.duplicate, true);
  assert.equal(winnerDup.runId, r1.value.runId);

  // Settle winner, then retrying loser's requestId must succeed cleanly.
  releaseExec();
  await service.active.get(r1.value.runId)?.promise;
  const loserRetry = await wrapped({
    operation: 'project-run',
    agentId: 'opencode',
    prompt: 'loser task',
    projectTask: { taskId: task.id, rootId: rootEntity.id, requestId: 'req-race-2' },
  });
  assert.equal(loserRetry.ok, true);
  assert.equal(loserRetry.duplicate, false);
  await service.active.get(loserRetry.runId)?.promise;
});

test('R2 Iter 3 Blocking: agent:pi rejects with DELEGATION_CYCLE_FORBIDDEN in both withProjectAgentDelegation and createLocalAgentDependency', async t => {
  const { runWithDelegationContext } = require('../src/delegation-guard');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-pi-cycle-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo, { recursive: true });

  const piAncestorChain = [
    { kind: 'session', id: 'thread_pi_ancestor', adapterId: 'pi', rootId: 'root-1', cwd: repo },
    { kind: 'bot', id: 'bot-a' },
  ];

  // 1. withProjectAgentDelegation({ operation: 'project-run', agentId: 'pi', projectTask })
  const workspace = {
    botReference: (spaceId, botId) => ({ type: 'BotInstanceRef', id: botId }),
    botId: (spaceId, ref) => ref.id,
    read: () => ({ id: 'task-1', ownerBotRef: { id: 'bot-a' }, primaryProjectId: 'proj-1' }),
    root: () => ({ id: 'root-1', path: repo }),
    repository: { getOperation: () => null },
    command: () => { throw new Error('delegateTask should not be reached on pi cycle'); },
  };
  const wrapped = withProjectAgentDelegation(async () => ({ ok: true }), {
    botId: 'bot-a',
    getWorkspace: async () => workspace,
    delegationContext: { chain: piAncestorChain, parentThreadId: 'thread_pi_ancestor' },
  });
  await assert.rejects(
    wrapped({
      operation: 'project-run',
      agentId: 'pi',
      prompt: 're-enter pi',
      projectTask: { taskId: 'task-1', rootId: 'root-1', requestId: 'req-pi-cycle' },
    }),
    { code: 'DELEGATION_CYCLE_FORBIDDEN' }
  );

  // 2. createLocalAgentDependency({ agentId: 'pi' })
  const fakeAgents = [{ id: 'pi', name: 'Pi', vendor: 'Earendil', installed: true, version: '1.0', transports: { cli: true, acp: false }, path: '/usr/local/bin/pi' }];
  const invoke = createLocalAgentDependency({
    botId: 'bot-a',
    cwdProvider: () => repo,
    detectAgentsImpl: async () => fakeAgents,
    getSpecImpl: () => ({ id: 'pi', name: 'Pi', cli: { args: ['-p', '--mode', 'json'], stdin: true } }),
    runAgentImpl: async () => ({ text: 'SHOULD_NOT_RUN' }),
  });
  await runWithDelegationContext({ rootId: 'root-1', cwd: repo, chain: piAncestorChain }, async () => {
    await assert.rejects(
      invoke({ operation: 'run', agentId: 'pi', prompt: 're-enter local pi' }),
      { code: 'DELEGATION_CYCLE_FORBIDDEN' }
    );
  });
});

test('local_agent_list serializes projectTasks before agents and installed agents before uninstalled within 4k budget', async () => {
  const { withProjectAgentDelegation, createLocalAgentDependency } = require('../src/local-agent-tools');
  const fakeAgents = [];
  for (let i = 0; i < 20; i++) {
    fakeAgents.push({
      id: `uninstalled-${i}`,
      name: `Uninstalled Agent ${i}`,
      vendor: 'VendorX',
      installed: false,
      version: '',
      transports: { cli: true, acp: false },
      path: '',
    });
  }
  fakeAgents.push({
    id: 'codex',
    name: 'Codex',
    vendor: 'OpenAI',
    installed: true,
    version: '1.0.0',
    transports: { cli: true, acp: false },
    path: '/usr/local/bin/codex',
  });
  const baseInvoke = createLocalAgentDependency({
    botId: 'bot-a',
    detectAgentsImpl: async () => fakeAgents,
  });
  const taskId = 'task_' + 'a'.repeat(64);
  const workspace = {
    botReference: (spaceId, botId) => ({ type: 'BotInstanceRef', id: `personal:${botId}` }),
    botId: () => 'bot-a',
    state: () => ({
      projects: [{ id: 'proj-1', name: 'Proj 1' }],
      roots: [{ id: 'root-1', name: 'repo', hostId: 'local', status: 'online' }],
      tasks: [{ id: taskId, ownerBotRef: { id: 'personal:bot-a' }, primaryProjectId: 'proj-1', goal: 'Goal' }],
    }),
    detail: async () => ({ profileRootLinks: [] }),
    projectRoots: () => ['root-1'],
  };
  const wrapped = withProjectAgentDelegation(baseInvoke, {
    botId: 'bot-a',
    getWorkspace: async () => workspace,
  });
  const res = await wrapped({ operation: 'list' });
  assert.equal(res.agents[0].id, 'codex');
  assert.equal(res.agents[0].installed, true);
  const serialized = JSON.stringify(res);
  assert(serialized.indexOf(taskId) >= 0 && serialized.indexOf(taskId) < 4000, 'taskId must fit well within 4000-char limit');
  assert(Object.keys(res).indexOf('projectTasks') < Object.keys(res).indexOf('agents'));
});

test('local_agent_run never falls back to Codex CLI when App Server is unavailable', async () => {
  const runAgentCalls = [];
  const dep = createLocalAgentDependency({
    cwdProvider: () => process.cwd(),
    detectAgentsImpl: async () => [{ id: 'codex', installed: true, transports: { cli: true, acp: false } }],
    runAgentImpl: async opts => { runAgentCalls.push(opts); return { text: 'CLI_SHOULD_NOT_RUN' }; }
  });
  await assert.rejects(dep({ operation: 'run', agentId: 'codex', prompt: 'hi' }), err => {
    assert.equal(err.code, 'CODEX_APPSERVER_REQUIRED');
    assert.equal(err.remediation?.agentId, 'codex');
    return true;
  });
  assert.equal(runAgentCalls.length, 0);
});

test('local_agent_run routes codex to App Server when available, kimi to ACP, and attaches remediation on failure', async t => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-local-tier-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const realAgents = require('../src/agents');
  const fakeAgents = [
    { id: 'codex', name: 'Codex', vendor: 'OpenAI', installed: true, version: '0.165', transports: { cli: true, acp: false }, path: '/usr/local/bin/codex' },
    { id: 'kimi', name: 'Kimi Code', vendor: 'Moonshot', installed: true, version: '2.5.2', transports: { cli: true, acp: true }, path: '/usr/local/bin/kimi' },
    { id: 'claude', name: 'Claude Code', vendor: 'Anthropic', installed: true, version: '2.1', transports: { cli: true, acp: false }, path: '/usr/local/bin/claude' }
  ];
  const calls = [];
  const invoke = createLocalAgentDependency({
    botId: 'harvis',
    cwdProvider: () => cwd,
    detectAgentsImpl: async () => fakeAgents,
    getSpecImpl: id => realAgents.getSpec(id),
    runCodexAppServerImpl: async opts => {
      calls.push(['appserver', opts.spec.id, opts.transport]);
      return { text: 'CODEX_APPSERVER_OK', model: 'Codex · gpt-6.2-sol', transport: 'appserver' };
    },
    runAgentImpl: async opts => {
      calls.push([opts.transport, opts.spec.id]);
      if (opts.spec.id === 'kimi') {
        return { text: 'KIMI_ACP_OK', model: 'Kimi Code · ACP', transport: 'acp' };
      }
      throw new Error('智能体退出（code 1）：Not logged in · Please run /login');
    }
  });

  const listed = await invoke({ operation: 'list' });
  assert.equal(listed.agents[0].supportsAppServer, true);
  assert.deepEqual(listed.usableAgentIds, ['codex', 'kimi', 'claude']);

  const codexRes = await invoke({ operation: 'run', agentId: 'codex', prompt: 'hi' });
  assert.equal(codexRes.transport, 'appserver');
  assert.equal(codexRes.text, 'CODEX_APPSERVER_OK');

  const kimiRes = await invoke({ operation: 'run', agentId: 'kimi', prompt: 'hi' });
  assert.equal(kimiRes.transport, 'acp');
  assert.equal(kimiRes.text, 'KIMI_ACP_OK');

  await assert.rejects(
    invoke({ operation: 'run', agentId: 'claude', prompt: 'hi' }),
    err => {
      assert.equal(err.code, 'AGENT_AUTH_REQUIRED');
      assert.equal(err.agentId, 'claude');
      assert.equal(err.transport, 'cli');
      assert.equal(err.remediation?.category, 'auth_401');
      assert.equal(err.remediation?.loginCommand, 'claude login');
      return true;
    }
  );
  assert.deepEqual(calls, [['appserver', 'codex', 'appserver'], ['acp', 'kimi'], ['cli', 'claude']]);
});
