'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {UnifiedWorkspaceService} = require('../../src/unified-workspace-service');
const scope = {spaceId:'personal',scopeRevision:1};
const tick = () => new Promise(resolve => setImmediate(resolve));

async function serviceFixture(t, options = {}) {
  const explicitHome=options.fixtureHome;
  if(explicitHome){
    const tmp=fs.realpathSync(os.tmpdir());
    if(path.dirname(explicitHome)!==tmp||path.basename(explicitHome)!=='desktop-native-workspace')throw Error('Unowned synthetic fixture home');
    fs.mkdirSync(explicitHome,{recursive:true,mode:0o700});
    if(fs.realpathSync(explicitHome)!==explicitHome)throw Error('Synthetic fixture home cannot be a symlink');
  }
  const home = explicitHome || fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-phase1-svc-')));
  const rootPath = path.join(home, 'repo-root');
  const secondRootPath = path.join(home, 'repo-root-2');
  fs.mkdirSync(rootPath, { recursive: true });
  fs.mkdirSync(secondRootPath, { recursive: true });

  const snapshot = {
    primaryBotId: 'jarvis',
    bots: [
      { id: 'b1', name: 'Worker One', persona: 'Worker One persona', memory: { profile: '', journal: [] }, skills: [], files: [] },
      { id: 'b2', name: 'Partner Bot', persona: 'Partner persona', memory: { profile: '', journal: [] }, skills: [], files: [] },
      { id: 'jarvis', name: '贾维斯', role: 'jarvis', persona: 'Jarvis advisor', memory: { profile: '', journal: [] }, skills: [], files: [] },
    ],
    spaces: [
      { id: 'team-a', name: 'Team A', memberBotIds: ['b1', 'b2', 'jarvis'] },
    ],
    instances: [],
    legacyTasks: [],
  };

  const transport = options.transport || 'cli';
  const calls = [];
  const draftCalls = [];
  const coldStartCalls = [];
  const adviseCalls = [];

  const buildDescriptor = (choiceOrTransport) => {
    const tMode = choiceOrTransport || transport;
    return {
      adapterId: tMode === 'appserver' ? 'codex' : tMode === 'acp' ? 'fixture-acp' : 'fixture-cli',
      hostId: 'local',
      transport: tMode,
      configIdentity: 'cfg-' + tMode,
      requestedModel: 'requested-model',
      resolvedModel: 'resolved-model',
      providerId: 'fixture-provider',
      modelCapability: options.modelCapability || null,
      spec: { cli: {}, acp: {}, appserver: {}, adapter: { capabilities: { sessions: 'acp-load' } } },
    };
  };

  const makeConfig = () => ({
    dir: path.join(home, 'profile'),
    getSnapshot: () => structuredClone(snapshot),
    getBot: ({ botId }) => structuredClone(snapshot.bots.find(bot => bot.id === botId)),
    getLegacyMessages: () => [],
    bindThreadExecution: ({ executionChoice }) => ({
      schema: 'openbot.thread-binding/1',
      choiceId: executionChoice,
      executorId: executionChoice === 'codex-appserver' ? 'agent:codex' : 'agent:cli',
      transport: executionChoice === 'codex-appserver' ? 'appserver' : executionChoice === 'kimi-acp' ? 'acp' : 'cli',
      label: 'Exec ' + executionChoice,
    }),
    resolveThreadExecution: ({ binding, thread }) => ({
      id: 'thread_exec_' + thread.id,
      name: binding.label || 'Executor',
      executionBinding: binding,
    }),
    describeExecution: ({ bot }) => {
      const boundTransport = bot?.executionBinding?.transport || transport;
      const descriptor = buildDescriptor(boundTransport);
      if (options.claudeTarget && bot?.executionBinding?.choiceId === 'claude-cli') descriptor.adapterId = 'claude';
      return descriptor;
    },
    execute: async input => {
      calls.push({
        threadId: input.thread.id,
        runId: input.runId,
        transport: input.descriptor.transport,
        messages: structuredClone(input.messages),
        previousNativeLink: input.previousNativeLink ? structuredClone(input.previousNativeLink) : null,
      });
      if (options.execute) return options.execute(input, { calls, service });
      input.beforeExecute();
      const ev = input.descriptor.transport === 'appserver'
        ? {
            transport: 'appserver',
            sessionId: 'native-' + input.thread.id,
            sessionMode: input.previousNativeLink ? 'resume' : 'start',
            resumed: Boolean(input.previousNativeLink),
            environmentIdentity: 'env-1',
            adapterState: { capabilities: { loadSession: true } },
          }
        : { transport: input.descriptor.transport, sessionId: null, sessionMode: 'oneshot' };
      await input.onSession(ev);
      input.onDispatch();
      const usage = typeof options.usageForCall === 'function'
        ? options.usageForCall(calls.length, input)
        : { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
      return {
        ...ev,
        text: 'RESULT_' + input.runId,
        ...(usage !== undefined ? { usage } : {}),
      };
    },
    handoffDraftGenerator: options.handoffDraftGenerator
      ? async ctx => {
          draftCalls.push(ctx);
          return options.handoffDraftGenerator(ctx);
        }
      : null,
    handoffColdStartConfirmer: options.handoffColdStartConfirmer
      ? async ctx => {
          coldStartCalls.push(ctx);
          return options.handoffColdStartConfirmer(ctx);
        }
      : null,
    sidecarAdvise: options.sidecarAdvise
      ? async ctx => {
          adviseCalls.push(ctx);
          return options.sidecarAdvise(ctx);
        }
      : null,
    fileOptions: { watch: false, rescanIntervalMs: 60000 },
    ...(options.serviceOptions || {}),
  });

  let service = new UnifiedWorkspaceService(makeConfig());
  await service.files.ready();
  t.after(async () => {
    if (!service.closed) await service.close();
    if(!explicitHome)fs.rmSync(home, { recursive: true, force: true });
  });

  const f = {
    home,
    profileDir: path.join(home, 'profile'),
    rootPath,
    secondRootPath,
    snapshot,
    calls,
    draftCalls,
    coldStartCalls,
    adviseCalls,
    get service() { return service; },
    async restart() {
      await service.close();
      service = new UnifiedWorkspaceService(makeConfig());
      await service.files.ready();
      return service;
    },
    command(action, operationId, input = {}, spaceId = 'personal') {
      return service.command({ ...scope, spaceId, action, operationId, ...input });
    },
    bot(botId = 'b1', spaceId = 'personal') {
      return service.botReference(spaceId, botId);
    },
    createThread(id, botId = 'b1', input = {}) {
      return f.command('createThread', id, { botRef: f.bot(botId), title: id, ...input }).entity;
    },
    async execute(thread, operationId, text = 'USER_PROMPT', input = {}) {
      const started = f.command('sendThread', operationId, { threadId: thread.id, text, ...input });
      const pending = service.active.get(started.runId)?.promise;
      if (pending) await pending;
      await tick();
      return service.read(input.spaceId || 'personal', 'Run', started.runId);
    },
  };
  service.state(scope);
  return f;
}

module.exports = {serviceFixture};
