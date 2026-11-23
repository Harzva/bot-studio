'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Store } = require('../../src/store');
const agents = require('../../src/agents');
const { ExecutorCatalog } = require('../../src/executor-catalog');
const { ThreadExecutionProfiles } = require('../../src/thread-execution-profiles');
const { UnifiedWorkspaceService, stableId } = require('../../src/unified-workspace-service');
const { openUnifiedThreadStore } = require('../../src/unified-thread-store');
const { waitForCliBridgeEndpoint } = require('./harness');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

function stripUndefined(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.filter(v => v !== undefined).map(stripUndefined);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined) out[k] = stripUndefined(v);
  }
  return out;
}

function createFixtureExecutionProfiles(profileDir) {
  const cfgPath = path.join(profileDir, 'config.json');
  let cfgData = {
    apiKey: 'dual-perspective-fixture-key',
    baseUrl: 'http://127.0.0.1:9/v1',
    model: 'fixture-model',
    activeProfileId: 'fixture-profile',
    profiles: [{
      id: 'fixture-profile',
      name: 'Fixture Loopback Provider',
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'dual-perspective-fixture-key',
      model: 'fixture-model',
    }],
  };
  if (fs.existsSync(cfgPath)) {
    try { cfgData = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (_) {}
  }
  const effectiveFor = id => {
    const prof = (cfgData.profiles || []).find(p => p.id === id);
    if (prof) return { profileId: prof.id, baseUrl: prof.baseUrl, apiKey: prof.apiKey, model: prof.model };
    return {
      profileId: cfgData.activeProfileId || '',
      baseUrl: cfgData.baseUrl || 'http://127.0.0.1:9/v1',
      apiKey: cfgData.apiKey || 'dual-perspective-fixture-key',
      model: cfgData.model || 'fixture-model',
    };
  };
  const config = {
    effective: id => (id ? effectiveFor(id) : effectiveFor(cfgData.activeProfileId)),
    effectiveDefault: () => ({
      profileId: '',
      baseUrl: cfgData.baseUrl || 'http://127.0.0.1:9/v1',
      apiKey: cfgData.apiKey || 'dual-perspective-fixture-key',
      model: cfgData.model || 'fixture-model',
    }),
    view: () => ({ profiles: cfgData.profiles || [] }),
  };
  const baseCatalog = new ExecutorCatalog({ runtime: agents, env: process.env });
  const executorCatalog = Object.assign(Object.create(baseCatalog), {
    appServerAvailable: () => true,
  });
  return new ThreadExecutionProfiles({
    config,
    executorCatalog,
    getDefaultModel: effective => effective?.model || cfgData.model || 'fixture-model',
    agents,
  });
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
}

function makeBot(id, name, overrides = {}) {
  return {
    id,
    name: name || id,
    avatar: overrides.avatar || 'orbit',
    color: overrides.color || '#075bff',
    model: overrides.model || 'fixture-model',
    providerId: overrides.providerId ?? '',
    harness: overrides.harness || 'legacy',
    toolsEnabled: overrides.toolsEnabled ?? false,
    containerEnabled: overrides.containerEnabled ?? false,
    executionLocation: overrides.executionLocation || 'local',
    agent: overrides.agent ?? null,
    persona: overrides.persona || `Fixture persona for ${id}`,
    temperature: overrides.temperature ?? 0,
    messages: overrides.messages || [],
    files: overrides.files || [],
    skills: overrides.skills || [],
    channels: overrides.channels || { telegram: { connected: false } },
    memory: overrides.memory || { profile: '', journal: [] },
    summary: overrides.summary ?? null,
    createdAt: overrides.createdAt ?? 100,
    ...overrides,
  };
}

function seedStoreAndConfig(profile, {
  bots,
  activeId,
  primaryBotId,
  baseUrl = 'http://127.0.0.1:9/v1',
  apiKey = 'dual-perspective-fixture-key',
  model = 'fixture-model',
  theme = 'light',
  language = 'zh-CN',
  sidebarViews = ['bots'],
  sidebarNavigationMode = 'focused',
  workspacePerspectiveExperiment = true,
  permissionDefaultMode = 'always',
  botPermissionModes = null,
  spaces = [],
  extraState = {},
} = {}) {
  const botList = (bots && bots.length) ? bots : [
    makeBot('bot-a', '工程负责人 A', { harness: 'dsh', toolsEnabled: true }),
    makeBot('bot-b', '协作 BOT B', { avatar: 'sprout', color: '#99cd45', harness: 'legacy' }),
  ];
  const resolvedActive = activeId || botList[0].id;
  const storePayload = {
    version: 3,
    bots: botList,
    activeId: resolvedActive,
    primaryBotId: primaryBotId || resolvedActive,
    configOpen: false,
    botMode: 'all',
    activeSpaceId: '',
    view: 'chat',
    sidebarNavigationMode,
    sidebarViews,
    workspacePerspectiveExperiment,
    sidebarSwitchStyle: 'tabs',
    showProgress: true,
    showToolDetails: false,
    showBotInteractions: true,
    companionMode: 'quiet',
    boardLayout: 'grid',
    boardDrafts: {},
    spaces,
    shared: { files: [], skills: [] },
    ...extraState,
  };
  const saved = new Store(profile).save(storePayload);
  assert.equal(saved.ok, true, 'Failed to seed Store');

  writeJson(path.join(profile, 'config.json'), {
    apiKey,
    baseUrl,
    model,
    activeProfileId: 'fixture-profile',
    profiles: [{
      id: 'fixture-profile',
      name: 'Fixture Loopback Provider',
      baseUrl,
      apiKey,
      model,
    }],
  });

  writeJson(path.join(profile, 'ui-appearance.json'), {
    schema: 1,
    theme,
    language,
  });

  if (permissionDefaultMode || botPermissionModes) {
    const resolvedDefaultMode = permissionDefaultMode || 'ask';
    writeJson(path.join(profile, 'bot-permission-policy.json'), {
      schema: 1,
      defaultMode: resolvedDefaultMode,
      autoEnableTools: resolvedDefaultMode !== 'ask',
      botModes: botPermissionModes || {},
    });
    writeJson(path.join(profile, 'permissions.json'), {
      version: 1,
      defaultMode: resolvedDefaultMode,
      ...(botPermissionModes ? { botModes: botPermissionModes } : {}),
    });
  }

  return { bots: botList, storePayload };
}

function seedCodexHome(codexHome, {
  projects = [],
  threads = [],
  items = [],
} = {}) {
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true, mode: 0o700 });
  const stateDb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  stateDb.exec(`
    CREATE TABLE IF NOT EXISTS _sqlx_migrations(version INTEGER, success INTEGER);
    INSERT INTO _sqlx_migrations VALUES(61, 1);
    CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, name TEXT, position INTEGER);
    CREATE TABLE IF NOT EXISTS project_roots(project_id TEXT, position INTEGER, path TEXT);
    CREATE TABLE IF NOT EXISTS threads(
      id TEXT PRIMARY KEY, rollout_path TEXT, project_id TEXT, title TEXT, name TEXT,
      created_at INTEGER, updated_at INTEGER, model TEXT, model_provider TEXT,
      cwd TEXT, source TEXT, history_mode TEXT, archived INTEGER
    );
  `);

  const histDb = new DatabaseSync(path.join(codexHome, 'thread_history_1.sqlite'));
  histDb.exec(`
    CREATE TABLE IF NOT EXISTS _sqlx_migrations(version INTEGER, success INTEGER);
    INSERT INTO _sqlx_migrations VALUES(8, 1);
    CREATE TABLE IF NOT EXISTS thread_items(
      thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER,
      created_at_ms INTEGER, item_json TEXT, item_type TEXT, updated_at_ordinal INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS thread_history_projection_state(
      thread_id TEXT, next_rollout_byte_offset INTEGER, next_rollout_ordinal INTEGER
    );
  `);

  const insertProject = stateDb.prepare('INSERT INTO projects VALUES(?,?,?)');
  const insertRoot = stateDb.prepare('INSERT INTO project_roots VALUES(?,?,?)');
  projects.forEach((p, idx) => {
    insertProject.run(p.id, p.name || p.id, idx);
    if (p.rootPath) {
      const realRoot = fs.existsSync(p.rootPath) ? fs.realpathSync(p.rootPath) : path.resolve(p.rootPath);
      insertRoot.run(p.id, 0, realRoot);
    }
  });

  const now = Math.floor(Date.now() / 1000);
  const insertThread = stateDb.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
  threads.forEach((t, idx) => {
    const rolloutPath = path.join(codexHome, 'sessions', `rollout-${t.id}.jsonl`);
    fs.writeFileSync(rolloutPath, JSON.stringify({ type: 'session_meta', payload: { id: t.id } }) + '\n', { mode: 0o600 });
    const cwd = t.cwd ? (fs.existsSync(t.cwd) ? fs.realpathSync(t.cwd) : path.resolve(t.cwd)) : codexHome;
    insertThread.run(
      t.id,
      rolloutPath,
      t.projectId || (projects[0]?.id || 'default-project'),
      t.title || t.id,
      t.name || t.title || t.id,
      t.createdAt ?? (now - 300 + idx),
      t.updatedAt ?? (now + idx),
      t.model || 'fixture-model',
      t.modelProvider || 'fixture-provider',
      cwd,
      t.source || 'cli',
      t.historyMode || 'paginated',
      t.archived ?? 0
    );
  });

  const insertItem = histDb.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)');
  items.forEach((it, idx) => {
    insertItem.run(
      it.threadId,
      it.turnId || 'turn-1',
      it.itemId || `item-${idx + 1}`,
      it.ordinal ?? (idx + 1),
      it.createdAtMs ?? (Date.now() + idx),
      typeof it.itemJson === 'string' ? it.itemJson : JSON.stringify(it.itemJson),
      it.itemType || 'userMessage',
      it.updatedOrdinal ?? (idx + 1)
    );
  });

  stateDb.close();
  histDb.close();

  const nativeSourceId = 'codex-source-' + crypto.createHash('sha256').update(fs.realpathSync(codexHome)).digest('hex').slice(0, 32);
  return {
    nativeSourceId,
    nativeThreadId: id => `${nativeSourceId}:thread:${id}`,
  };
}

function runGitSync(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Fixture Author',
      GIT_AUTHOR_EMAIL: 'fixture@openbot.local',
      GIT_COMMITTER_NAME: 'Fixture Committer',
      GIT_COMMITTER_EMAIL: 'fixture@openbot.local',
    },
  });
}

function createGitWorktreeRepo(baseDir, {
  name = 'repo-a',
  initialFiles = { 'README.md': '# Repo\n', 'tracked.js': 'export const v = 1;\n', 'staged.js': 'export const s = 1;\n' },
  dirtyFiles = {},
  stagedFiles = {},
  untrackedFiles = {},
  symlinkOutside = null,
  withLinkedWorktree = false,
} = {}) {
  const repoDir = path.join(baseDir, name);
  fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 });
  runGitSync(repoDir, ['init', '-b', 'main']);
  runGitSync(repoDir, ['config', 'user.name', 'Fixture Author']);
  runGitSync(repoDir, ['config', 'user.email', 'fixture@openbot.local']);

  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
    fs.writeFileSync(abs, content, { mode: 0o600 });
  }
  runGitSync(repoDir, ['add', '.']);
  runGitSync(repoDir, ['commit', '-m', 'initial commit']);

  let worktreeDir = repoDir;
  if (withLinkedWorktree) {
    worktreeDir = path.join(baseDir, `${name}-wt`);
    runGitSync(repoDir, ['worktree', 'add', '-b', `${name}-wt-branch`, worktreeDir]);
  }

  const writeRel = (rel, content) => {
    const abs = path.join(worktreeDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
    fs.writeFileSync(abs, content, { mode: 0o600 });
    return abs;
  };

  for (const [rel, content] of Object.entries(stagedFiles)) {
    writeRel(rel, content);
    runGitSync(worktreeDir, ['add', rel]);
  }
  for (const [rel, content] of Object.entries(dirtyFiles)) {
    writeRel(rel, content);
  }
  for (const [rel, content] of Object.entries(untrackedFiles)) {
    writeRel(rel, content);
  }
  if (symlinkOutside) {
    const outsideTarget = path.join(baseDir, `${name}-outside-secret.txt`);
    fs.writeFileSync(outsideTarget, symlinkOutside.content || 'OUTSIDE_SECRET_DO_NOT_READ\n', { mode: 0o600 });
    const linkPath = path.join(worktreeDir, symlinkOutside.linkName || 'escape-link.txt');
    fs.symlinkSync(outsideTarget, linkPath);
  }

  return {
    repoDir: fs.realpathSync(repoDir),
    worktreeDir: fs.realpathSync(worktreeDir),
    modifyFile(rel, content) { return writeRel(rel, content); },
    stageFile(rel, content) {
      const abs = writeRel(rel, content);
      runGitSync(worktreeDir, ['add', rel]);
      return abs;
    },
    createUntracked(rel, content) { return writeRel(rel, content); },
    deleteFile(rel) {
      const abs = path.join(worktreeDir, rel);
      if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
    },
    commitAll(msg = 'fixture commit') {
      runGitSync(worktreeDir, ['add', '-A']);
      runGitSync(worktreeDir, ['commit', '-m', msg]);
    },
  };
}

async function seedUnifiedWorkspace(profile, {
  bots = [],
  spaces = [],
  projects = [],
  tasks = [],
  threads = [],
  runs = [],
  relations = [],
  roots = [],
  contextSnapshots = [],
  preferences = null,
  spaceId = 'personal',
} = {}) {
  const snapshot = { bots, spaces, instances: [], legacyTasks: [] };
  const profiles = createFixtureExecutionProfiles(profile);
  const service = new UnifiedWorkspaceService({
    dir: path.join(profile, 'unified-workspace'),
    startupSpaceIds: [spaceId],
    getSnapshot: () => structuredClone(snapshot),
    getBot: ({ botId }) => structuredClone(bots.find(b => b.id === botId) || null),
    getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'fixture-executor', hostId: 'local', transport: 'fixture', requestedModel: null, resolvedModel: null, providerId: null }),
    bindThreadExecution: input => profiles.bind(input),
    resolveThreadExecution: input => profiles.resolve(input),
    execute: async () => { throw new Error('Seed fixture must not execute tasks'); },
    fileOptions: { watch: false, rescanIntervalMs: 60000 },
  });

  const actorRef = { sourceType: 'fixture-owner', storeId: 'trusted-repo-seed', nativeId: 'owner' };
  const created = { projects: {}, tasks: {}, threads: {}, runs: {}, roots: {} };
  try {
    await service.files.ready();
    service.state({ spaceId, scopeRevision: 1 });

    for (const p of projects) {
      const ent = service.command({
        spaceId,
        scopeRevision: 1,
        operationId: `seed-project-${p.id || p.name}`,
        action: 'createProject',
        name: p.name,
        description: p.description || '',
      }).entity;
      created.projects[p.key || p.id || p.name] = ent;
      if (p.ownerBotId) {
        service.command({
          spaceId,
          scopeRevision: 1,
          operationId: `seed-project-owner-${p.key || p.id || p.name}-${p.ownerBotId}`,
          action: 'relate',
          subjectRef: service.botReference(spaceId, p.ownerBotId),
          predicate: 'bot_owns_project',
          objectRef: { type: 'Project', id: ent.id },
        });
      }
    }

    for (const r of roots) {
      const proj = r.projectKey ? created.projects[r.projectKey] : null;
      const bound = service.bindRoot(
        {
          spaceId,
          scopeRevision: 1,
          operationId: `seed-root-${r.key || path.basename(r.dir)}`,
          ...(proj ? { projectId: proj.id } : {}),
        },
        r.dir
      ).entity;
      created.roots[r.key || bound.id] = bound;
      await service.files.startIndex({ spaceId, rootId: bound.id, scopeRevision: 1 });
      if (r.ownerBotId) {
        service.command({
          spaceId,
          scopeRevision: 1,
          operationId: `seed-root-owner-${r.key || bound.id}-${r.ownerBotId}`,
          action: 'relate',
          subjectRef: service.botReference(spaceId, r.ownerBotId),
          predicate: 'bot_owns_root',
          objectRef: { type: 'RootBinding', id: bound.id },
        });
      }
    }

    for (const t of tasks) {
      const proj = t.projectKey ? created.projects[t.projectKey] : null;
      const ent = service.command({
        spaceId,
        scopeRevision: 1,
        operationId: `seed-task-${t.key || t.goal}`,
        action: 'createTask',
        ownerBotRef: service.botReference(spaceId, t.ownerBotId),
        goal: t.goal,
        ...(t.acceptanceCriteria ? { acceptanceCriteria: t.acceptanceCriteria } : {}),
        ...(proj ? { primaryProjectId: proj.id } : {}),
      }).entity;
      created.tasks[t.key || ent.id] = ent;
    }

    for (const th of threads) {
      const proj = th.projectKey ? (created.projects[th.projectKey] || null) : null;
      const primaryProjectId = th.primaryProjectId || proj?.id || null;
      const task = th.taskKey ? (created.tasks[th.taskKey] || null) : null;
      if (th.taskKey && !task) {
        throw new Error(`seedUnifiedWorkspace: unknown taskKey "${th.taskKey}" on thread "${th.id}"`);
      }
      const primaryTaskId = th.primaryTaskId || task?.id || null;

      const explicitRoot = th.rootKey ? (created.roots[th.rootKey] || null) : null;
      let rootId = th.rootId || explicitRoot?.id || null;
      if (!rootId && primaryProjectId) {
        rootId = service.projectRoots(spaceId, primaryProjectId)[0] || null;
      }

      let executionBinding = th.executionBinding || null;
      let botRef = th.botRef || null;
      let participatingBotRef = th.participatingBotId
        ? service.botReference(spaceId, th.participatingBotId)
        : null;

      if (th.executionChoice && !executionBinding) {
        if (!primaryProjectId) {
          throw new Error(`seedUnifiedWorkspace: thread "${th.id}" with executionChoice="${th.executionChoice}" requires primaryProjectId/projectKey`);
        }
        executionBinding = profiles.bind({
          executionChoice: th.executionChoice,
          ...(th.model !== undefined ? { model: th.model } : {}),
        });
        if (th.transport) {
          const spec = executionBinding.executorId?.startsWith('agent:')
            ? agents.getSpec(executionBinding.executorId.slice(6))
            : null;
          if (!spec || !spec[th.transport]) {
            throw new Error(`seedUnifiedWorkspace: unsupported transport "${th.transport}" for "${th.executionChoice}"`);
          }
          executionBinding.transport = th.transport;
        }
      }

      if (executionBinding) {
        const execBotRef = { type: 'BotInstanceRef', id: stableId('threadexec', spaceId, th.id) };
        service.repository.putEntity({
          spaceId,
          operationId: `seed-threadexec-${th.id}`,
          actorRef,
          expectedRevision: 0,
          entity: stripUndefined({
            type: 'BotInstanceRef',
            id: execBotRef.id,
            botId: 'thread_exec_' + th.id,
            instanceId: 'thread_exec_' + th.id,
            executionThreadId: th.id,
            name: executionBinding.label || '会话执行器',
            identityStatus: 'resolved',
          }),
        });
        botRef = execBotRef;
        if (!participatingBotRef && th.participatingBotId !== null && th.botId) {
          participatingBotRef = service.botReference(spaceId, th.botId);
        }
      } else if (!botRef) {
        if (!th.botId) {
          throw new Error(`seedUnifiedWorkspace: thread "${th.id}" requires botId, botRef, or executionChoice`);
        }
        botRef = service.botReference(spaceId, th.botId);
      }

      const entity = stripUndefined({
        type: 'Thread',
        id: th.id,
        kind: th.kind || 'task',
        title: th.title || th.id,
        botRef,
        ...(participatingBotRef ? { participatingBotRef } : {}),
        ...(primaryTaskId ? { primaryTaskId } : {}),
        ...(primaryProjectId ? { primaryProjectId } : {}),
        ...(rootId ? { rootId } : {}),
        ...(executionBinding ? { executionBinding } : {}),
        ...(th.openbotMcpEnabled !== undefined ? { openbotMcpEnabled: th.openbotMcpEnabled } : {}),
        ...(th.delegationChain !== undefined ? { delegationChain: th.delegationChain } : {}),
        ...(th.parentThreadRef !== undefined ? { parentThreadRef: th.parentThreadRef } : {}),
        ...(th.nativeContinuation !== undefined ? { nativeContinuation: th.nativeContinuation } : {}),
        messageSourceRef: th.messageSourceRef || { sourceType: 'unified-thread', storeId: spaceId, nativeId: th.id },
        creator: th.creator || {
          kind: 'human',
          id: 'human:fixture-owner',
          name: '验收用户',
          avatar: '',
          color: '',
          actorRef,
          evidence: { kind: 'fixture-recorded-creator' },
        },
      });

      const ent = service.repository.putEntity({
        spaceId,
        operationId: `seed-thread-${th.id}`,
        actorRef,
        expectedRevision: 0,
        entity,
      }).results[0].entity;
      created.threads[th.key || th.id] = ent;

      if (primaryTaskId) {
        service.command({
          spaceId,
          scopeRevision: 1,
          operationId: `seed-task-thread-${th.id}-${primaryTaskId}`,
          action: 'relate',
          subjectRef: { type: 'WorkTask', id: primaryTaskId },
          predicate: 'task_uses_thread',
          objectRef: { type: 'Thread', id: ent.id },
        });
      }
      if (participatingBotRef) {
        service.command({
          spaceId,
          scopeRevision: 1,
          operationId: `seed-bot-thread-${th.id}-${participatingBotRef.id}`,
          action: 'relate',
          subjectRef: participatingBotRef,
          predicate: 'bot_participates_thread',
          objectRef: { type: 'Thread', id: ent.id },
        });
      }
    }

    for (const run of runs) {
      const th = run.threadKey ? created.threads[run.threadKey] : null;
      const resolvedThreadId = run.threadId || th?.id;
      const executorBotRef = run.executorBotId ? service.botReference(spaceId, run.executorBotId) : undefined;
      const ent = service.repository.putEntity({
        spaceId,
        operationId: `seed-run-${run.id}`,
        actorRef,
        expectedRevision: 0,
        entity: stripUndefined({
          type: 'Run',
          id: run.id,
          ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
          ...(executorBotRef ? { executorBotRef } : {}),
          adapterId: run.adapterId || 'fixture-executor',
          hostId: run.hostId || 'local',
          status: run.status || 'done',
          startedAt: run.startedAt || new Date().toISOString(),
          ...(run.endedAt ? { endedAt: run.endedAt } : {}),
        }),
      }).results[0].entity;
      created.runs[run.id] = ent;
    }

    for (const rel of relations) {
      service.command({
        spaceId,
        scopeRevision: 1,
        operationId: `seed-rel-${crypto.randomUUID()}`,
        action: 'relate',
        subjectRef: rel.subjectRef,
        predicate: rel.predicate,
        objectRef: rel.objectRef,
      });
    }

    for (const snap of contextSnapshots) {
      const resolvedItems = [];
      for (const item of (snap.items || [])) {
        if (item.filePath) {
          const rootEnt = item.rootKey ? created.roots[item.rootKey] : Object.values(created.roots)[0];
          const tree = await service.files.tree({ spaceId, rootId: rootEnt.id, scopeRevision: 1 });
          const match = (tree.items || []).find(entry => entry.relativePath === item.filePath);
          if (!match) throw new Error(`seedUnifiedWorkspace: unknown filePath "${item.filePath}" for contextSnapshot "${snap.id}"`);
          const preview = await service.files.preview({
            spaceId,
            rootId: rootEnt.id,
            fileId: String(match.fileId),
            expectedRevision: match.revision,
            line: 1,
            scopeRevision: 1,
          });
          const authorizedRoot = service.root(spaceId, rootEnt.id);
          const proof = service.verifiedFileProof(authorizedRoot, preview);
          service.fileProofs.set(JSON.stringify([spaceId, rootEnt.id, String(match.fileId)]), proof);
          const sourceRef = { sourceType: 'file', storeId: rootEnt.id, nativeId: String(match.fileId) };
          service.repository.putEntity({
            spaceId,
            operationId: `seed-snap-file-${snap.id}-${match.fileId}`,
            actorRef,
            entity: {
              type: 'FileRef',
              id: String(match.fileId),
              rootId: rootEnt.id,
              relativePath: preview.relativePath,
              fileRevision: preview.revision,
              digest: preview.digest,
              locatorEvidence: { kind: 'file-service-identity' },
            },
            sourceRef,
            sourceRevision: preview.revision,
          });
          const { filePath, rootKey, ...rest } = item;
          resolvedItems.push({
            ...rest,
            sourceRef,
            sourceRevision: item.sourceRevision !== undefined ? item.sourceRevision : match.revision,
          });
        } else {
          resolvedItems.push(item);
        }
      }
      service.repository.appendContextSnapshot({
        spaceId,
        operationId: `seed-snapshot-${snap.id}`,
        actorRef,
        snapshot: {
          id: snap.id,
          runId: snap.runId,
          completeness: snap.completeness || 'partial',
          items: resolvedItems,
        },
      });
    }

    if (preferences) {
      const prefs = openUnifiedThreadStore({
        dir: path.join(profile, 'unified-workspace', 'transcripts'),
        authorize: () => true,
      });
      const res = prefs.savePreferences({
        spaceId,
        operationId: `seed-prefs-${crypto.randomUUID()}`,
        patch: preferences,
      });
      assert.equal(res.ok, true, 'Failed to save workspace preferences');
    }

    return { created, state: service.state({ spaceId, scopeRevision: 1 }), stableId };
  } finally {
    await service.close();
  }
}

// Self-contained fake agent shims (NO require() of files in test/ so packaged .app works identically!)
function buildMcpInlineHelperCode() {
  return `
function callOpenBotMcpServer(serverCfg, toolCalls) {
  return new Promise((resolve, reject) => {
    const child = spawn(serverCfg.command, serverCfg.args || [], {
      env: { ...process.env, ...(serverCfg.envObj || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdoutBuf = '';
    let stderrBuf = '';
    let nextId = 1;
    const pending = new Map();
    const send = msg => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
    };
    const rpc = (method, params) => new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { res, rej });
      send({ id, method, params });
    });
    child.stderr.on('data', d => { stderrBuf += d.toString(); });
    child.stdout.on('data', d => {
      stdoutBuf += d.toString();
      const lines = stdoutBuf.split('\\n');
      stdoutBuf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (_) { continue; }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { res, rej } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          else res(msg.result);
        }
      }
    });
    child.on('error', reject);
    (async () => {
      try {
        await rpc('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'fake-agent-mcp-client', version: '1.0.0' },
        });
        send({ method: 'notifications/initialized', params: {} });
        const results = [];
        for (const tc of toolCalls) {
          const out = await rpc('tools/call', { name: tc.name, arguments: tc.arguments || {} });
          results.push({ name: tc.name, out });
        }
        try { child.stdin.end(); } catch (_) {}
        setTimeout(() => { try { child.kill(); } catch (_) {} }, 150);
        resolve({ results, stderr: stderrBuf });
      } catch (err) {
        try { child.kill(); } catch (_) {}
        reject(Object.assign(err, { stderr: stderrBuf }));
      }
    })();
  });
}
`;
}

function parseMcpDirective(text, tag) {
  const s = String(text || '');
  const prefix = '[' + tag;
  let searchFrom = 0;
  let start = -1;
  while (searchFrom < s.length) {
    const idx = s.indexOf(prefix, searchFrom);
    if (idx < 0) return null;
    const nextCh = s[idx + prefix.length];
    if (nextCh === ']' || (nextCh && /\s/.test(nextCh))) {
      start = idx + prefix.length;
      break;
    }
    searchFrom = idx + prefix.length;
  }
  if (start < 0) return null;

  let depth = 1;
  let quote = null;
  let i = start;
  while (i < s.length && depth > 0) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && i + 1 < s.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '[') depth += 1;
      else if (ch === ']') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    i += 1;
  }
  if (depth !== 0) return null;
  const raw = s.slice(start, i).trim();
  if (!raw) return {};
  if (raw.startsWith('{')) {
    try { return JSON.parse(raw); } catch (_) {}
  }
  const out = {};
  let pos = 0;
  while (pos < raw.length) {
    while (pos < raw.length && /\s/.test(raw[pos])) pos += 1;
    if (pos >= raw.length) break;
    const keyStart = pos;
    while (pos < raw.length && /[A-Za-z0-9_]/.test(raw[pos])) pos += 1;
    const key = raw.slice(keyStart, pos);
    if (!key) { pos += 1; continue; }
    while (pos < raw.length && /\s/.test(raw[pos])) pos += 1;
    if (raw[pos] !== '=') continue;
    pos += 1;
    while (pos < raw.length && /\s/.test(raw[pos])) pos += 1;
    if (pos >= raw.length) {
      out[key] = '';
      break;
    }
    const q = raw[pos];
    if (q === '"' || q === "'") {
      pos += 1;
      let val = '';
      while (pos < raw.length && raw[pos] !== q) {
        if (raw[pos] === '\\' && pos + 1 < raw.length) {
          const esc = raw[pos + 1];
          val += esc === 'n' ? '\n' : esc === 'r' ? '\r' : esc === 't' ? '\t' : esc;
          pos += 2;
        } else {
          val += raw[pos];
          pos += 1;
        }
      }
      if (raw[pos] === q) pos += 1;
      out[key] = val;
    } else {
      const valStart = pos;
      while (pos < raw.length && !/\s/.test(raw[pos])) pos += 1;
      out[key] = raw.slice(valStart, pos);
    }
  }
  return out;
}

function buildDirectiveParserCode() {
  return `
${parseMcpDirective.toString()}
function latestPromptUtterance(text) {
  const s = String(text || '');
  const marker = '\\n\\n用户：';
  const tail = '\\n\\n直接回答用户最后这句话，不要复述上文。';
  if (s.includes('（以下是你和用户之前的对话）\\n') && s.includes(marker)) {
    const start = s.lastIndexOf(marker) + marker.length;
    const end = s.endsWith(tail) ? s.length - tail.length : s.length;
    return s.slice(start, end);
  }
  return s;
}
async function handleMcpDirectives(text, serversByName, logFn) {
  const effectiveText = latestPromptUtterance(text);
  const mcpSrv = serversByName.openbot_mcp;
  const dispatchArgs = parseMcpDirective(effectiveText, 'MCP_DISPATCH');
  const forgeChain = parseMcpDirective(effectiveText, 'MCP_FORGE_CHAIN');
  const forgeParent = parseMcpDirective(effectiveText, 'MCP_FORGE_PARENT');
  const slowCancel = parseMcpDirective(effectiveText, 'MCP_SLOW_AND_CANCEL');
  if (!dispatchArgs && !forgeChain && !forgeParent && !slowCancel) return null;
  if (!mcpSrv) {
    logFn({ event: 'mcp-missing', text });
    return 'MCP_SERVER_NOT_INJECTED';
  }
  const calls = [];
  if (dispatchArgs) {
    calls.push({ name: 'openbot_bots', arguments: {} });
    calls.push({
      name: 'openbot_dispatch',
      arguments: {
        bot: dispatchArgs.bot || 'bot-b',
        requestId: dispatchArgs.requestId || crypto.randomUUID(),
        text: dispatchArgs.text || 'SUBAGENT_FROM_SESSION',
      },
    });
  }
  if (forgeChain) {
    calls.push({
      name: 'openbot_dispatch',
      arguments: {
        bot: forgeChain.bot || 'bot-b',
        requestId: forgeChain.requestId || crypto.randomUUID(),
        text: forgeChain.text || 'FORGED_CHAIN_TEST',
        delegationChain: [],
        depth: 0,
      },
    });
  }
  if (forgeParent) {
    calls.push({
      name: 'openbot_dispatch',
      arguments: {
        bot: forgeParent.bot || 'bot-b',
        requestId: forgeParent.requestId || crypto.randomUUID(),
        text: forgeParent.text || 'FORGED_PARENT_TEST',
        parentThreadId: forgeParent.parentThreadId || '00000000-0000-4000-8000-000000000099',
      },
    });
  }
  if (slowCancel) {
    const rid = slowCancel.requestId || crypto.randomUUID();
    calls.push({
      name: 'openbot_dispatch',
      arguments: { bot: slowCancel.bot || 'bot-b', requestId: rid, text: '[SLOW_BOT] ' + rid },
    });
    const res1 = await callOpenBotMcpServer(mcpSrv, calls);
    const taskOut = JSON.parse(res1.results[0].out.content[0].text);
    await new Promise(r => setTimeout(r, 150));
    const res2 = await callOpenBotMcpServer(mcpSrv, [{ name: 'openbot_cancel', arguments: { id: taskOut.task.id } }]);
    logFn({ event: 'mcp-slow-cancel', dispatch: res1.results, cancel: res2.results });
    return 'MCP_SLOW_CANCELED:' + JSON.stringify(res2.results[0].out);
  }
  const res = await callOpenBotMcpServer(mcpSrv, calls);
  logFn({ event: 'mcp-calls', results: res.results });
  return 'MCP_DONE:' + JSON.stringify(res.results.map(r => r.out));
}
`;
}

function installFakeAgentShims(binDir, { logPath, releaseDir } = {}) {
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  if (releaseDir) fs.mkdirSync(releaseDir, { recursive: true, mode: 0o700 });
  const nodeExec = process.execPath;

  const opencodeShim = `#!${nodeExec}
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const logFile = process.env.FAKE_AGENT_LOG || ${JSON.stringify(logPath || '')};
const releaseDir = process.env.FAKE_RELEASE_DIR || ${JSON.stringify(releaseDir || '')};
const log = data => {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ agent: 'opencode', pid: process.pid, ts: Date.now(), ...data }) + '\\n');
};
if (args.includes('--version')) {
  console.log('opencode 1.9.9-fixture');
  process.exit(0);
}
if (!args.includes('acp')) {
  const promptArg = args[args.length - 1] || '';
  log({ event: 'cli-run', args, cwd: process.cwd(), text: promptArg });
  if (promptArg.includes('[HOLD_WORKTREE]')) {
    (async () => {
      const holdMarker = releaseDir ? path.join(releaseDir, 'holding-cli-' + process.pid) : '';
      const releaseFile = releaseDir ? path.join(releaseDir, 'release') : '';
      let canceled = false;
      process.on('SIGTERM', () => {
        canceled = true;
        log({ event: 'cli-terminated' });
      });
      try {
        if (holdMarker) fs.writeFileSync(holdMarker, 'holding\\n');
        while (!canceled && (!releaseFile || !fs.existsSync(releaseFile))) {
          await new Promise(r => setTimeout(r, 80));
        }
      } finally {
        if (holdMarker && fs.existsSync(holdMarker)) fs.rmSync(holdMarker, { force: true });
      }
      console.log(canceled ? 'OPENCODE_CLI_HOLD_CANCELED' : 'OPENCODE_CLI_HOLD_RELEASED');
      process.exit(0);
    })();
    return;
  }
  console.log('OPENCODE_CLI_OK');
  process.exit(0);
}
${buildMcpInlineHelperCode()}
${buildDirectiveParserCode()}
const sessions = new Map();
const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let activeHoldCancel = null;
process.on('SIGTERM', () => { log({ event: 'terminated' }); process.exit(0); });
readline.createInterface({ input: process.stdin }).on('line', async line => {
  let req;
  try { req = JSON.parse(line); } catch (_) { return; }
  if (req.method === 'initialize') {
    log({ event: 'initialize' });
    return send({ id: req.id, result: { protocolVersion: 1, agentInfo: { name: 'opencode-fixture', version: '1.9.9' }, agentCapabilities: { loadSession: true } } });
  }
  if (req.method === 'session/new' || req.method === 'session/load') {
    const sessionId = req.params?.sessionId || ('oc-sess-' + crypto.randomBytes(4).toString('hex'));
    const rawServers = Array.isArray(req.params?.mcpServers) ? req.params.mcpServers : [];
    const byName = {};
    for (const s of rawServers) {
      const envObj = Array.isArray(s.env)
        ? Object.fromEntries(s.env.map(e => [e.name, e.value]))
        : (s.env && typeof s.env === 'object' ? s.env : {});
      byName[s.name] = { name: s.name, command: s.command, args: s.args || [], envObj };
    }
    sessions.set(sessionId, { cwd: req.params?.cwd || process.cwd(), mcpServers: byName });
    log({
      event: req.method === 'session/new' ? 'session-new' : 'session-load',
      sessionId,
      cwd: req.params?.cwd || process.cwd(),
      mcpServerNames: Object.keys(byName),
      openbotMcpEnv: byName.openbot_mcp?.envObj || null,
      openbotMcpCommand: byName.openbot_mcp?.command || null,
      openbotMcpArgs: byName.openbot_mcp?.args || null,
    });
    return send({ id: req.id, result: { sessionId, modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } } });
  }
  if (req.method === 'session/prompt') {
    const sid = req.params?.sessionId;
    const sess = sessions.get(sid) || { cwd: process.cwd(), mcpServers: {} };
    const text = (req.params?.prompt || []).map(p => p?.text || '').join('');
    log({ event: 'session-prompt', sessionId: sid, text });
    if (latestPromptUtterance(text).includes('[HOLD_WORKTREE]')) {
      const holdMarker = releaseDir ? path.join(releaseDir, 'holding-' + sid) : '';
      if (holdMarker) fs.writeFileSync(holdMarker, 'holding\\n');
      const releaseFile = releaseDir ? path.join(releaseDir, 'release') : '';
      let canceled = false;
      activeHoldCancel = () => { canceled = true; };
      while (!canceled && (!releaseFile || !fs.existsSync(releaseFile))) {
        await new Promise(r => setTimeout(r, 80));
      }
      activeHoldCancel = null;
      if (holdMarker && fs.existsSync(holdMarker)) fs.rmSync(holdMarker, { force: true });
      const reply = canceled ? 'HOLD_CANCELED' : 'HOLD_RELEASED';
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
      return send({ id: req.id, result: { stopReason: canceled ? 'cancelled' : 'end_turn' } });
    }
    let outText = 'OPENCODE_ACP_OK:' + text;
    try {
      const mcpOut = await handleMcpDirectives(text, sess.mcpServers, log);
      if (mcpOut !== null) outText = mcpOut;
    } catch (err) {
      outText = 'MCP_ERROR:' + (err.message || String(err));
    }
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: outText } } } });
    return send({ id: req.id, result: { stopReason: 'end_turn' } });
  }
  if (req.method === 'session/cancel') {
    log({ event: 'session-cancel', sessionId: req.params?.sessionId });
    if (activeHoldCancel) activeHoldCancel();
    if (req.id !== undefined) return send({ id: req.id, result: {} });
    return;
  }
  if (req.id !== undefined) {
    return send({ id: req.id, error: { code: -32601, message: 'Unsupported method: ' + req.method } });
  }
});
`;

  const codexShim = `#!${nodeExec}
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const logFile = process.env.FAKE_AGENT_LOG || ${JSON.stringify(logPath || '')};
const releaseDir = process.env.FAKE_RELEASE_DIR || ${JSON.stringify(releaseDir || '')};
const log = data => {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ agent: 'codex', pid: process.pid, ts: Date.now(), ...data }) + '\\n');
};

function parseCodexMcpFlags(argv) {
  const servers = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '-c' && argv[i + 1]) {
      const val = argv[++i];
      const m = val.match(/^mcp_servers\\.([A-Za-z0-9_]+)=(.+)$/);
      if (m) {
        const name = m[1];
        const raw = m[2].trim();
        if (raw.startsWith('{')) {
          // Convert TOML inline table {command="...",args=[...],env={"K"="V"}} -> JSON
          try {
            let jsonish = raw
              .replace(/^\\{/, '{"')
              .replace(/,args=/g, ',"args":')
              .replace(/,env=/g, ',"env":')
              .replace(/command=/g, 'command":');
            // Replace "=" inside env={...} with ":"
            const envIdx = jsonish.indexOf('"env":{');
            if (envIdx >= 0) {
              const before = jsonish.slice(0, envIdx + 7);
              const after = jsonish.slice(envIdx + 7).replace(/("[^"\\\\]*(?:\\\\.[^"\\\\]*)*")\\s*=\\s*/g, '$1:');
              jsonish = before + after;
            }
            const parsed = JSON.parse(jsonish);
            servers[name] = { name, command: parsed.command, args: parsed.args || [], envObj: parsed.env || {} };
          } catch (_) {
            servers[name] = { name, raw };
          }
        }
      }
    }
  }
  return servers;
}

if (args.includes('--version')) {
  console.log('codex-cli 0.163.0-fixture');
  process.exit(0);
}
const serversByName = parseCodexMcpFlags(args);
${buildMcpInlineHelperCode()}
${buildDirectiveParserCode()}

if (args[0] === 'app-server') {
  log({
    event: 'app-server-start',
    cwd: process.cwd(),
    mcpServerNames: Object.keys(serversByName),
    openbotMcpEnv: serversByName.openbot_mcp?.envObj || null,
    openbotMcpCommand: serversByName.openbot_mcp?.command || null,
    openbotMcpArgs: serversByName.openbot_mcp?.args || null,
  });
  const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
  const notify = (method, params) => process.stdout.write(JSON.stringify({ method, params }) + '\\n');
  let currentThreadId = 'codex-app-thread-' + crypto.randomBytes(4).toString('hex');
  let activeHoldAbort = null;
  readline.createInterface({ input: process.stdin }).on('line', async line => {
    let req;
    try { req = JSON.parse(line); } catch (_) { return; }
    if (req.method === 'initialize') {
      return send({ id: req.id, result: { userAgent: 'Codex Desktop/0.163.0-fixture' } });
    }
    if (req.method === 'thread/start' || req.method === 'thread/resume' || req.method === 'thread/fork') {
      const effectiveCwd = req.params?.cwd || process.cwd();
      let forkedFromId = null;
      if (req.method === 'thread/fork') {
        forkedFromId = req.params?.threadId || currentThreadId;
        currentThreadId = 'codex-app-thread-' + crypto.randomBytes(4).toString('hex');
      } else if (req.params?.threadId) {
        currentThreadId = req.params.threadId;
      }
      log({ event: req.method, threadId: currentThreadId, cwd: effectiveCwd, approvalPolicy: req.params?.approvalPolicy });
      return send({
        id: req.id,
        result: {
          thread: {
            id: currentThreadId,
            cwd: effectiveCwd,
            ...(req.method === 'thread/fork' && forkedFromId ? { forkedFromId } : {}),
          },
          cwd: effectiveCwd,
          approvalPolicy: req.params?.approvalPolicy || 'on-request',
          approvalsReviewer: req.params?.approvalsReviewer || 'user',
          sandbox: {
            type: 'workspaceWrite',
            networkAccess: false,
            writableRoots: [effectiveCwd],
          },
        },
      });
    }
    if (req.method === 'thread/unsubscribe') {
      return send({ id: req.id, result: {} });
    }
    if (req.method === 'turn/interrupt') {
      if (activeHoldAbort) activeHoldAbort();
      return send({ id: req.id, result: {} });
    }
    if (req.method === 'turn/start') {
      const turnId = 'turn-' + crypto.randomBytes(4).toString('hex');
      const items = Array.isArray(req.params?.input) ? req.params.input : [];
      const text = items.map(i => i?.text || '').join('');
      log({ event: 'turn-start', threadId: req.params?.threadId || currentThreadId, turnId, text });
      send({ id: req.id, result: { turn: { id: turnId } } });
      const itemId = 'item-' + crypto.randomBytes(4).toString('hex');
      if (latestPromptUtterance(text).includes('[HOLD_WORKTREE]')) {
        const releaseFile = releaseDir ? path.join(releaseDir, 'release') : '';
        let aborted = false;
        activeHoldAbort = () => { aborted = true; };
        while (!aborted && (!releaseFile || !fs.existsSync(releaseFile))) {
          await new Promise(r => setTimeout(r, 80));
        }
        activeHoldAbort = null;
        notify('item/agentMessage/delta', { threadId: currentThreadId, turnId, itemId, delta: aborted ? 'CODEX_HOLD_INTERRUPTED' : 'CODEX_HOLD_DONE' });
        notify('turn/completed', { threadId: currentThreadId, turn: { id: turnId, status: aborted ? 'interrupted' : 'completed' } });
        return;
      }
      let out = 'CODEX_APPSERVER_OK:' + text;
      try {
        const mcpOut = await handleMcpDirectives(text, serversByName, log);
        if (mcpOut !== null) out = mcpOut;
      } catch (err) {
        out = 'MCP_ERROR:' + (err.message || String(err));
      }
      notify('item/agentMessage/delta', { threadId: currentThreadId, turnId, itemId, delta: out });
      notify('turn/completed', { threadId: currentThreadId, turn: { id: turnId, status: 'completed' } });
      return;
    }
    if (req.id !== undefined) send({ id: req.id, result: {} });
  });
} else {
  // CLI exec --json mode
  let stdinPrompt = '';
  if (args.includes('-') || !process.stdin.isTTY) {
    try { stdinPrompt = fs.readFileSync(0, 'utf8'); } catch (_) {}
  }
  const lastArg = args[args.length - 1] || '';
  const positionalArg = lastArg === '-' ? '' : lastArg;
  const promptArg = stdinPrompt || positionalArg;
  log({
    event: 'cli-exec',
    args,
    cwd: process.cwd(),
    text: promptArg,
    codexHomeEnv: process.env.CODEX_HOME || null,
    mcpServerNames: Object.keys(serversByName),
  });
  if (promptArg.includes('[HOLD_WORKTREE]')) {
    (async () => {
      const holdMarker = releaseDir ? path.join(releaseDir, 'holding-cli-' + process.pid) : '';
      const releaseFile = releaseDir ? path.join(releaseDir, 'release') : '';
      let canceled = false;
      process.on('SIGTERM', () => {
        canceled = true;
        log({ event: 'cli-exec-terminated' });
      });
      try {
        if (holdMarker) fs.writeFileSync(holdMarker, 'holding\\n');
        while (!canceled && (!releaseFile || !fs.existsSync(releaseFile))) {
          await new Promise(r => setTimeout(r, 80));
        }
      } finally {
        if (holdMarker && fs.existsSync(holdMarker)) fs.rmSync(holdMarker, { force: true });
      }
      const reply = canceled ? 'CODEX_CLI_HOLD_CANCELED' : 'CODEX_CLI_HOLD_RELEASED';
      if (args.includes('--json')) {
        console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: reply } }));
        console.log(JSON.stringify({ type: 'result', result: reply }));
      } else {
        console.log(reply);
      }
      process.exit(0);
    })();
    return;
  }
  if (args.includes('--json')) {
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'CODEX_CLI_OK:' + promptArg } }));
    console.log(JSON.stringify({ type: 'result', result: 'CODEX_CLI_OK:' + promptArg }));
  } else {
    console.log('CODEX_CLI_OK:' + promptArg);
  }
  process.exit(0);
}
`;

  const simpleCliShim = name => `#!${nodeExec}
'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
const logFile = process.env.FAKE_AGENT_LOG || ${JSON.stringify(logPath || '')};
if (args.includes('--version')) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ agent: ${JSON.stringify(name)}, args, cwd: process.cwd(), ts: Date.now() }) + '\\n');
  console.log('${name} 1.2.3-fixture');
  process.exit(0);
}
let stdinPrompt = '';
if (args.includes('-') || !process.stdin.isTTY) {
  try { stdinPrompt = fs.readFileSync(0, 'utf8'); } catch (_) {}
}
const pIdx = args.indexOf('-p');
const pEq = args.find(a => a.startsWith('-p='));
const flagPrompt = (pIdx >= 0 && pIdx + 1 < args.length) ? args[pIdx + 1] : (pEq ? pEq.slice(3) : '');
const lastArg = args[args.length - 1] || '';
const positionalArg = lastArg === '-' ? '' : lastArg;
const promptArg = stdinPrompt || flagPrompt || positionalArg;
if (logFile) fs.appendFileSync(logFile, JSON.stringify({ agent: ${JSON.stringify(name)}, args, cwd: process.cwd(), text: promptArg, ts: Date.now() }) + '\\n');
console.log('${name.toUpperCase()}_CLI_OK:' + promptArg);
process.exit(0);
`;

  fs.writeFileSync(path.join(binDir, 'opencode'), opencodeShim, { mode: 0o700 });
  fs.writeFileSync(path.join(binDir, 'codex'), codexShim, { mode: 0o700 });
  for (const name of ['claude', 'kimi', 'pi']) {
    fs.writeFileSync(path.join(binDir, name), simpleCliShim(name), { mode: 0o700 });
  }
  return {
    opencode: path.join(binDir, 'opencode'),
    codex: path.join(binDir, 'codex'),
    claude: path.join(binDir, 'claude'),
    kimi: path.join(binDir, 'kimi'),
    pi: path.join(binDir, 'pi'),
  };
}

function readFakeAgentLog(logPath) {
  if (!logPath || !fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => {
      try { return JSON.parse(line); } catch (_) { return { raw: line }; }
    });
}

function resolveOpenBotMcpPath({ root, packagedApp = '' } = {}) {
  if (packagedApp) {
    return path.join(packagedApp, 'Contents', 'Resources', 'app.asar.unpacked', 'bin', 'openbot-mcp');
  }
  return path.join(root, 'bin', 'openbot-mcp');
}

async function openDirectMcpClient({
  root,
  packagedApp = '',
  userData,
  codexThreadId = '',
  delegationToken = '',
  waitForReady = false,
  expectedPid = null,
} = {}) {
  if (userData && (waitForReady || (expectedPid !== null && expectedPid !== undefined))) {
    await waitForCliBridgeEndpoint(userData, { expectedPid });
  }
  const mcpBin = resolveOpenBotMcpPath({ root, packagedApp });
  assert.ok(fs.existsSync(mcpBin), `openbot-mcp binary missing: ${mcpBin}`);
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: process.env.HOME || path.dirname(userData),
    ...(userData !== undefined ? { OPENBOT_USER_DATA: userData } : {}),
    ...(codexThreadId ? { CODEX_THREAD_ID: codexThreadId } : {}),
    ...(delegationToken ? { OPENBOT_DELEGATION_TOKEN: delegationToken } : {}),
  };
  const client = new Client({ name: 'dual-perspective-mcp-client', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpBin],
    env,
  });
  await client.connect(transport);
  return {
    mcpBin,
    client,
    transport,
    async call(name, args = {}, { allowError = false } = {}) {
      const res = await client.callTool({ name, arguments: args });
      if (res.isError && !allowError) {
        throw new Error(`MCP tool ${name} failed: ${JSON.stringify(res.content)}`);
      }
      const rawText = res.content?.[0]?.text || '{}';
      let parsed = null;
      try { parsed = JSON.parse(rawText); } catch (_) { parsed = { rawText }; }
      return { isError: Boolean(res.isError), rawText, data: parsed };
    },
    async close() {
      try {
        await transport.close();
      } catch (closeErr) {
        void closeErr;
      }
    },
  };
}

module.exports = {
  writeJson,
  makeBot,
  seedStoreAndConfig,
  seedCodexHome,
  createGitWorktreeRepo,
  seedUnifiedWorkspace,
  parseMcpDirective,
  installFakeAgentShims,
  readFakeAgentLog,
  resolveOpenBotMcpPath,
  openDirectMcpClient,
};
