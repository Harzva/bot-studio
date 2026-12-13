'use strict';
// Reused under repository MIT license from native-team-async-module
// 6ed60cc280045bab4180bc84dab622a54a037523; project contract changes documented
// in docs/project-async-contract.md.
// Thin desktop-owner adapter: existing workspace and TeamMode remain the
// authorities. No private Bot prompts/memory, shell or plugin tools are loaded.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createTeamAsyncCoordinator, DEFAULT_POLICY, SCHEMA } = require('./team-async-coordinator.cjs');
const { sharedBotRuntimeGate, keyForWorkspaceBot } = require('./bot-runtime-gate');
const { sameFilesystemIdentity } = require('./fs-identity');
const { redactSecrets } = require('./secret-redactor');
const llm = require('./llm');
const SECRET_KEY_RE = /^(apiKey|api_key|authorization|credential|password|secret|token)$/i;
function scrubString(text, secret) {
  let out = text;
  if (typeof secret === 'string' && secret) {
    out = out.split(secret).join('[已隐藏]');
    const trimmed = secret.trim();
    if (trimmed && trimmed !== secret) out = out.split(trimmed).join('[已隐藏]');
  }
  return out;
}
const canonical = value => value === undefined ? 'null' : value === null || typeof value !== 'object' ? JSON.stringify(value) : Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']' : '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
const hash = value => crypto.createHash('sha256').update(canonical(value)).digest('hex');
const publicValue = (value, secret) => typeof value === 'string' ? scrubString(value, secret) : Array.isArray(value) ? value.map(item => publicValue(item, secret)) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => !SECRET_KEY_RE.test(key)).map(([key, item]) => [key, publicValue(item, secret)])) : value;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const ref = value => ({ type: value.type, id: value.id });
const fields = value => Object.fromEntries(Object.entries(value).filter(([key]) => !['schemaVersion', 'spaceId', 'revision', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt'].includes(key)));
const identity = stat => [stat.dev, stat.ino, stat.birthtimeNs || stat.birthtimeMs].join(':');
const fail = code => { throw Object.assign(new Error(code), { code }); };
function object(input, keys) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype || Object.keys(input).some(key => !keys.includes(key))) fail('TA_INVALID_INPUT');
}
function privateDir(dir) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || stat.mode & 0o077 || fs.realpathSync(dir) !== dir) fail('TA_UNSAFE_ARTIFACT_ROOT');
  return stat;
}
function component(name) {
  if (typeof name !== 'string' || !name.trim() || name.length > 120 || /[/\\\0]/.test(name) || ['.', '..'].includes(name) || name !== name.trim()) fail('TA_PATH_DENIED');
  return name;
}
const DEFINITIONS = [
  { name: 'read_context', description: 'Read one explicitly approved source by zero-based index. No arbitrary paths or private Bot data.', parameters: { type: 'object', properties: { index: { type: 'integer', minimum: 0 } }, required: ['index'], additionalProperties: false } },
  { name: 'search_context', description: 'Search only the explicitly approved task sources. This does not access the internet.', parameters: { type: 'object', properties: { query: { type: 'string', maxLength: 200 } }, required: ['query'], additionalProperties: false } },
  { name: 'create_artifact', description: 'Create a new UTF-8 draft in this attempt directory. Existing files cannot be overwritten.', parameters: { type: 'object', properties: { name: { type: 'string', maxLength: 120 }, content: { type: 'string', maxLength: 262144 } }, required: ['name', 'content'], additionalProperties: false } }
];
class TeamAsyncService {
  constructor({ workspace, team, artifactRoot, getApi, assertOpen = () => {}, onChanged = () => {}, onError = () => {}, onTaskReflection, chatOnce = llm.chatOnce, runtimeGate = sharedBotRuntimeGate, authorizeProject = () => true, watchGuard, watchReserve }) {
    if (!workspace?.repository || typeof team?.executionPolicy !== 'function' || !path.isAbsolute(artifactRoot || '') || typeof getApi !== 'function') fail('TA_HOST_CONTRACT_REQUIRED');
    this.workspace = workspace; this.team = team; this.db = workspace.repository; this.getApi = getApi; this.assertOpen = assertOpen;
    this.onChanged = onChanged; this.onError = onError; this.chatOnce = chatOnce; this.runtimeGate = runtimeGate;
    this.authorizeProject = authorizeProject; this.watchGuard = watchGuard; this.watchReserve = watchReserve; this.watchSubmissions = new Map();
    this.actorRef = { sourceType: 'desktop-owner', storeId: 'local', nativeId: 'owner' };
    // The host's userData may use macOS /var -> /private/var aliases. Resolve
    // its trusted parent once; the owned leaf itself must never be a symlink.
    const requested = path.resolve(artifactRoot);
    fs.mkdirSync(path.dirname(requested), { recursive: true, mode: 0o700 });
    this.artifactRoot = path.join(fs.realpathSync(path.dirname(requested)), path.basename(requested));
    try { fs.mkdirSync(this.artifactRoot, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    this.artifactRootIdentity = identity(fs.statSync(this.artifactRoot, { bigint: true })); privateDir(this.artifactRoot);
    this.roots = new Map(); this.protocol = new Map(); this.checkingRoots = new Set(); this.closing = false;
    if (workspace.authorizeTeamSource) fail('TA_DUPLICATE_HOST');
    workspace.authorizeTeamSource = input => this.authorizeSource(input);
    this.core = createTeamAsyncCoordinator({ repository: this.db, transcripts: workspace.transcripts, runtimeGate,
      authorize: input => this.authorize(input), executor: { describe: input => this.describe(input), request: input => this.request(input) },
      tools: { definitions: DEFINITIONS, invoke: input => this.invoke(input) },
      onReflection: typeof onTaskReflection === 'function' ? input => this.reflectTask(input, onTaskReflection) : undefined,
      reserveUsage: input => this.reserveWatchUsage(input), onError, onChanged: input => {
        this.protocol.forEach((value, runId) => {
          if (value.spaceId !== input.spaceId) return;
          try { if (this.db.getEntity({ spaceId: input.spaceId, ref: { type: 'Run', id: runId } }).status !== 'running') this.protocol.delete(runId); } catch (_) { this.protocol.delete(runId); }
        });
        onChanged(input);
      } });
    workspace.hasActiveTeamRun = (spaceId, runId) => this.core.hasActiveRun(spaceId, runId);
  }
  reflectTask({ spaceId, botRef, identityDigest, configurationIdentity, runId, taskId, canonicalTaskId, eventId, title, outcome, evidenceDigest, requestPlan, plan, criteria, settledAt, ownerConfirmed }, notify) {
    const { botId, bot } = this.bot({ spaceId }, botRef);
    const instance = this.workspace.selection(spaceId).snapshot.instances?.find(item => item.spaceId === spaceId && item.botId === botId);
    if (!bot || bot.temporary || bot.temporaryContext ||
        !instance?.instanceId || instance.temporary || bot.workspaceInstanceId !== instance.instanceId ||
        this.workspace.botReference(spaceId, botId).id !== botRef.id) return;
    const saved = this.workspace.read(spaceId, 'BotInstanceRef', botRef.id);
    if (saved.botId !== botId || saved.instanceId !== instance.instanceId ||
        hash([saved.botId, saved.instanceId, saved.personalIdentityRef || null]) !== identityDigest) return;
    const api = this.getApi({ spaceId, botId, bot });
    const currentConfiguration = hash([botId, bot.workspaceInstanceId, bot.workspaceInstanceRevision, bot.providerId, bot.model, bot.harness, api]);
    const apiKey = api?.apiKey;
    const clean = value => redactSecrets(scrubString(value, apiKey)).text;
    const planSteps = plan?.map(clean) || [];
    const criteriaLines = Array.isArray(criteria) ? criteria : typeof criteria === 'string' ? criteria.split(/\r?\n/) : [];
    return notify({
      source: 'team', spaceId, botId, instanceId: instance.instanceId, eventId, runId, taskId, canonicalTaskId,
      instanceRevision: currentConfiguration === configurationIdentity ? bot.workspaceInstanceRevision : null,
      title: clean(title), outcome, evidenceDigest, planText: planSteps.join('\n'), requestPlan: clean(requestPlan),
      plan: planSteps, criteria: criteriaLines.filter(value => typeof value === 'string' && value.trim()).map(clean), settledAt,
      ...(ownerConfirmed ? { review: {
        kind: 'owner-confirmation', status: 'passed', reviewerId: 'desktop-owner:local:owner',
        receiptId: eventId, taskId, sourceRunId: runId, outputDigest: evidenceDigest
      } } : {})
    });
  }
  async withProjectWatchSubmission(binding, invoke) {
    if (!binding?.requestId || !binding.watchId || this.watchSubmissions.has(binding.requestId)) fail('TA_WATCH_BINDING_REQUIRED');
    this.watchSubmissions.set(binding.requestId, structuredClone(binding));
    try { return await invoke(); } finally { this.watchSubmissions.delete(binding.requestId); }
  }
  watchInput({ action, ctx, root, run, input }) {
    const binding = root?.asyncTeam?.projectWatch || input?.projectWatch;
    return binding ? { ...binding, spaceId: ctx.spaceId, rootId: root?.id || input.taskId,
      action: ['model', 'tool'].includes(action) ? action : 'execute', runId: run?.id } : null;
  }
  checkWatch(input) {
    const value = this.watchInput(input);
    if (!value || ['inspect', 'cancel', 'takeover', 'recover', 'settle', 'result', 'archive-result', 'read-result', 'accept', 'context-current', 'read-ack'].includes(input.action)) return true;
    // A watched root keeps its frozen execution contract; human review stays available.
    if (['amend', 'new-goal', 'new-context'].includes(input.action)) return false;
    if (typeof this.watchGuard !== 'function') return false;
    const result = this.watchGuard(value);
    if (result?.then) { result.catch(() => {}); return false; }
    return result === true || !!(result && result.watchId === value.watchId && result.generation === value.generation);
  }
  reserveWatchUsage({ ctx, root, run, kind, usageId }) {
    const value = this.watchInput({ action: kind, ctx, root, run });
    if (!value) return;
    if (!this.checkWatch({ action: kind, ctx, root, run }) || typeof this.watchReserve !== 'function') fail('TA_WATCH_FORBIDDEN');
    const result = this.watchReserve({ ...value, kind, usageId });
    if (!result || result.then) { result?.catch?.(() => {}); fail('TA_WATCH_BUDGET_REQUIRED'); }
  }
  executionProjection({ spaceId, projectId }) {
    this.project(this.ctx(spaceId, false, projectId));
    const own = this.core.executionProjection({ spaceId, projectId });
    const other = this.db.listEntities({ spaceId, type: 'Run' }).filter(run => !run.asyncAttempt && run.projectRef?.id === projectId && ['queued', 'running', 'needs_review', 'interrupted'].includes(run.status)).map(run => ({
      runId: run.id, rootId: run.taskRef?.id, generation: run.generation ?? null, status: run.status,
      active: this.workspace.active?.has(run.id) === true,
      unknown: run.outcomeUnknown === true || run.status === 'running' && this.workspace.active?.has(run.id) !== true
    }));
    return [...own, ...other];
  }
  ctx(spaceId, control = false, projectId = null) {
    if (this.closing && !control) fail('TA_CLOSED');
    if (!control) this.assertOpen();
    if (typeof spaceId !== 'string' || spaceId === 'personal') fail('TA_SPACE_REQUIRED');
    this.workspace.selection(spaceId); return { spaceId, actorRef: this.actorRef, ...(projectId ? { projectId } : {}) };
  }
  project(ctx, projectId = ctx.projectId, action = 'inspect') {
    if (!projectId || ctx.projectId && ctx.projectId !== projectId) fail('TA_PROJECT_MISMATCH');
    const project = this.workspace.read(ctx.spaceId, 'Project', projectId);
    if (this.authorizeProject({ spaceId: ctx.spaceId, projectId, action }) !== true) fail('TA_PROJECT_FORBIDDEN');
    return project;
  }
  contextInProject(ctx, source) {
    this.project(ctx);
    if (source?.type === 'Thread') {
      const relations = this.db.queryRelations({ spaceId: ctx.spaceId, ref: { type: 'Thread', id: source.id }, predicate: 'task_uses_thread' });
      if (!relations.length || !relations.every(r => this.workspace.read(ctx.spaceId, 'WorkTask', r.subjectRef.id).primaryProjectId === ctx.projectId)) fail('TA_PROJECT_MISMATCH');
    } else if (source?.type === 'FileRef') {
      const relations = this.db.queryRelations({ spaceId: ctx.spaceId, ref: { type: 'Project', id: ctx.projectId }, predicate: 'project_binds_root' });
      if (!relations.some(r => r.objectRef.id === source.rootId)) fail('TA_PROJECT_MISMATCH');
    } else fail('TA_INVALID_CONTEXT');
  }
  root(ctx, rootId) {
    const root = this.workspace.read(ctx.spaceId, 'WorkTask', rootId);
    if (root.asyncTeam?.schema !== SCHEMA) fail('TA_NOT_TEAM_TASK'); this.project(ctx, root.primaryProjectId); return root;
  }
  bot(ctx, botRef) {
    const botId = this.workspace.botId(ctx.spaceId, botRef);
    return { botId, bot: this.workspace.getBot({ spaceId: ctx.spaceId, botId }) };
  }
  describe({ ctx, botRef }) {
    const { botId, bot } = this.bot(ctx, botRef);
    if (!bot || bot.agent?.id || bot.workspaceBinding || bot.nodeHostId || ['node', 'remote'].includes(bot.executionLocation)) fail('TA_EXECUTOR_UNSUPPORTED');
    const api = this.getApi({ spaceId: ctx.spaceId, botId, bot });
    if (!api?.apiKey || typeof api.model !== 'string' || !api.model.trim()) fail('TA_API_UNAVAILABLE');
    return { adapterId: 'team-restricted-api', hostId: 'local', resourceKey: keyForWorkspaceBot({ spaceId: ctx.spaceId, botRef }), transport: 'api', singleRequest: true, boundedTools: true,
      requestedModel: publicValue(bot.model || null, api.apiKey), resolvedModel: publicValue(api.model, api.apiKey),
      configurationIdentity: hash([botId, bot.workspaceInstanceId, bot.workspaceInstanceRevision, bot.providerId, bot.model, bot.harness, api]) };
  }
  ai(ctx, botRef) {
    this.project(ctx);
    const joined = this.db.queryRelations({ spaceId: ctx.spaceId, ref: { type: 'Project', id: ctx.projectId } }).some(r => ['bot_owns_project', 'bot_participates_project'].includes(r.predicate) && r.subjectRef.id === botRef.id && r.objectRef.id === ctx.projectId) || this.db.listEntities({ spaceId: ctx.spaceId, type: 'WorkTask' }).some(t => t.primaryProjectId === ctx.projectId && t.ownerBotRef?.id === botRef.id);
    if (!joined) return false;
    const { botId } = this.bot(ctx, botRef), policy = this.team.executionPolicy(botId);
    return policy.registered === true && policy.mode === 'ai';
  }
  allowedEntries(ctx, grant) {
    if (!grant?.projectId || ctx.projectId && ctx.projectId !== grant.projectId || grant?.schema !== 'openbot.team-grant/1' || grant.spaceId !== ctx.spaceId || hash(grant.actorRef) !== hash(ctx.actorRef) || !Array.isArray(grant.entries)) return false;
    try { const scoped = { ...ctx, projectId: grant.projectId }; this.project(scoped); for (const entry of grant.entries) this.readEntry(scoped, entry); return true; } catch (_) { return false; }
  }
  authorize({ action, ctx, root, run, input, botRef }) {
    try {
      if (this.closing && !['settle', 'result', 'archive-result', 'inspect', 'recover', 'cancel', 'takeover'].includes(action)) return false;
      if (!this.closing && !['cancel', 'takeover', 'inspect', 'settle', 'recover'].includes(action)) this.assertOpen();
      if (hash(ctx.actorRef) !== hash(this.actorRef) || ctx.spaceId === 'personal') return false;
      this.workspace.selection(ctx.spaceId);
      const projectId = root?.primaryProjectId || input?.primaryProjectId || ctx.projectId;
      this.project(ctx, projectId, action); ctx = { ...ctx, projectId };
      if (!this.checkWatch({ action, ctx, root, run, input })) return false;
      if (action === 'candidate-ai') return this.ai(ctx, botRef);
      if (action === 'submit' && !root) {
        return input.entry === 'team-execution' && input.autoSummarize === true && this.allowedEntries(ctx, input.grantRef) &&
          [input.leaderRef, ...input.memberRefs].every(botRef => this.ai(ctx, botRef));
      }
      if (!root) return false;
      this.bot(ctx, root.ownerBotRef);
      if (['inspect', 'cancel', 'takeover', 'recover', 'settle', 'advance', 'amend', 'accept'].includes(action)) return true;
      if (action === 'leader-ai') return this.ai(ctx, root.ownerBotRef);
      const grant = ['new-goal', 'new-context', 'read-ack'].includes(action) ? input.grantRef : run?.asyncAttempt?.grantRef || root.asyncTeam.grantRef;
      if (!this.allowedEntries(ctx, grant)) return false;
      if (run) {
        const scope = grant.executionScope;
        if (!scope || scope.rootId !== root.id || scope.projectId !== root.primaryProjectId || grant.projectId !== root.primaryProjectId || run.projectRef?.id !== root.primaryProjectId || scope.runId !== run.id || scope.recipientRef?.id !== run.executorBotRef.id ||
            scope.generation !== run.asyncAttempt.generation || scope.taskRevision !== run.asyncAttempt.taskRevision ||
            hash(grant) !== run.asyncAttempt.grantId || hash(root.asyncTeam.grantHistory[run.asyncAttempt.grantId]) !== hash(grant)) return false;
      }
      if (action === 'context-current') return true;
      if (action === 'read-ack') return true;
      if (action === 'plan-summary') return this.ai(ctx, root.ownerBotRef);
      if (action === 'archive-result' || action === 'read-result' || action === 'result') return !run || Boolean(this.bot(ctx, run.executorBotRef));
      if (['model', 'tool', 'dispatch', 'execute'].includes(action)) return this.ai(ctx, run?.executorBotRef || root.ownerBotRef);
      if (action === 'submit') return true;
      return action === 'new-goal' || action === 'new-context';
    } catch (_) { return false; }
  }
  authorizeSource({ spaceId, sourceRef }) {
    const parts = sourceRef.storeId.split(':'), rootId = parts[1], grantId = parts[2], key = rootId + ':' + grantId;
    if (parts[0] !== 'team-async' || !rootId || this.checkingRoots.has(key)) return false;
    this.checkingRoots.add(key);
    try {
      const ctx = { spaceId, actorRef: this.actorRef }, root = this.root(ctx, rootId);
      const grant = grantId ? root.asyncTeam.grantHistory?.[grantId] : root.asyncTeam.grantRef;
      return this.allowedEntries({ ...ctx, projectId: root.primaryProjectId }, grant);
    } catch (_) { return false; }
    finally { this.checkingRoots.delete(key); }
  }
  fileContents(ctx, entry) {
    const root = this.workspace.root(ctx.spaceId, entry.rootId);
    if (root.revision !== entry.rootRevision || path.isAbsolute(entry.relativePath) || entry.relativePath.split(/[\\/]/).includes('..')) fail('TA_SOURCE_CHANGED');
    const filename = path.join(root.canonicalPath, entry.relativePath);
    let canonical;
    try { canonical = fs.realpathSync(filename); } catch (_) { fail('TA_SOURCE_CHANGED'); }
    if (canonical !== filename || !canonical.startsWith(root.canonicalPath + path.sep)) fail('TA_PATH_DENIED');
    let fd;
    try { fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch (_) { fail('TA_SOURCE_CHANGED'); }
    try {
      const before = fs.fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size > 65536n || !sameFilesystemIdentity(entry.filesystemIdentity, identity(before))) fail('TA_SOURCE_CHANGED');
      const bytes = fs.readFileSync(fd), after = fs.fstatSync(fd, { bigint: true });
      if (before.mtimeNs !== after.mtimeNs || before.size !== after.size || bytes.length > 65536 || digest(bytes) !== entry.digest) fail('TA_SOURCE_CHANGED');
      this.workspace.root(ctx.spaceId, entry.rootId);
      return bytes.toString('utf8');
    } finally { fs.closeSync(fd); }
  }
  readEntry(ctx, entry) {
    this.contextInProject(ctx, entry.ref);
    if (entry.type === 'FileRef') return { source: entry.ref, text: this.fileContents(ctx, entry) };
    if (entry.type !== 'Thread') fail('TA_INVALID_CONTEXT');
    const thread = this.workspace.thread(ctx.spaceId, entry.id), messages = this.workspace.messages(ctx.spaceId, thread);
    const selected = entry.messageIds.map(id => {
      const message = messages.find(value => value.id === id && value.sourceAvailable !== false && value.resultAvailable !== false);
      if (!message || typeof message.text !== 'string') fail('TA_SOURCE_CHANGED');
      if (message.role !== 'user' || message.resultRef) fail('TA_SOURCE_PROOF_REQUIRED', '请选择原始用户消息或文件。BOT 派生成果需要完整来源证明。');
      return { id, text: message.text };
    });
    if (hash(selected) !== entry.digest) fail('TA_SOURCE_CHANGED');
    return { source: entry.ref, messages: selected };
  }
  async grant(ctx, references = []) {
    if (!Array.isArray(references) || references.length > 8) fail('TA_INVALID_CONTEXT');
    const entries = [];
    for (const source of references) {
      this.contextInProject(ctx, source);
      if (source?.type === 'FileRef') {
        object(source, ['type', 'id', 'rootId', 'revision', 'line']);
        const preview = await this.workspace.files.preview({ spaceId: ctx.spaceId, rootId: source.rootId, fileId: source.id, expectedRevision: source.revision, line: source.line || 1, scopeRevision: 0 });
        if (preview.ok === false) fail(preview.code || 'TA_SOURCE_UNAVAILABLE');
        const root = this.workspace.root(ctx.spaceId, source.rootId), proof = this.workspace.verifiedFileProof(root, preview);
        let sourceFd, bytes;
        try { sourceFd = fs.openSync(proof.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch (_) { fail('TA_SOURCE_CHANGED'); }
        try { if (fs.fstatSync(sourceFd).size > 65536) fail('TA_SOURCE_TOO_LARGE'); bytes = fs.readFileSync(sourceFd); } finally { fs.closeSync(sourceFd); }
        if (bytes.length > 65536) fail('TA_SOURCE_TOO_LARGE');
        const entry = { type: 'FileRef', ref: structuredClone(source), rootId: root.id, rootRevision: root.revision,
          relativePath: preview.relativePath, filesystemIdentity: proof.filesystemIdentity, digest: digest(bytes) };
        this.fileContents(ctx, entry); entries.push(entry);
      } else if (source?.type === 'Thread') {
        object(source, ['type', 'id', 'messageIds']);
        if (!Array.isArray(source.messageIds) || !source.messageIds.length || source.messageIds.length > 30 || new Set(source.messageIds).size !== source.messageIds.length) fail('TA_INVALID_CONTEXT');
        const thread = this.workspace.thread(ctx.spaceId, source.id), messages = this.workspace.messages(ctx.spaceId, thread);
        const selected = source.messageIds.map(id => { const message = messages.find(value => value.id === id && value.sourceAvailable !== false && value.resultAvailable !== false); if (!message || typeof message.text !== 'string') fail('TA_INVALID_CONTEXT');
          if (message.role !== 'user' || message.resultRef) fail('TA_SOURCE_PROOF_REQUIRED', '请选择原始用户消息或文件。BOT 派生成果需要完整来源证明。');
          return { id, text: message.text }; });
        if (Buffer.byteLength(JSON.stringify(selected)) > 65536) fail('TA_SOURCE_TOO_LARGE');
        entries.push({ type: 'Thread', ref: structuredClone(source), id: source.id, messageIds: [...source.messageIds], digest: hash(selected) });
      } else fail('TA_INVALID_CONTEXT');
    }
    return { schema: 'openbot.team-grant/1', projectId: ctx.projectId, actorRef: this.actorRef, spaceId: ctx.spaceId, entries };
  }
  async request(input) {
    const { botId, bot } = this.bot(input.ctx, input.botRef), api = this.getApi({ spaceId: input.ctx.spaceId, botId, bot });
    const previous = this.protocol.get(input.runId);
    const messages = input.messages.map(message => {
      if (message.role === 'assistant' && message.toolCalls) {
        const key = message.toolCalls.map(value => value.id).join(':');
        if (previous?.messages.has(key)) return previous.messages.get(key);
        return { role: 'assistant', content: message.content, tool_calls: message.toolCalls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } })) };
      }
      if (message.role === 'tool') return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
      return message;
    });
    let rawResponse;
    try {
      rawResponse = await this.chatOnce({ ...api, runtimeBotId: botId, messages,
        tools: input.tools.map(definition => ({ type: 'function', function: definition })), signal: input.signal, maxTokens: 4096 });
    } catch (error) {
      const safeMsg = redactSecrets(scrubString(String(error?.message || 'TA_EXECUTION_FAILED'), api?.apiKey)).text;
      const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code) ? error.code : 'TA_EXECUTION_FAILED';
      const clean = Object.assign(new Error(safeMsg), { code });
      if (typeof error?.outcomeUnknown === 'boolean') clean.outcomeUnknown = error.outcomeUnknown;
      throw clean;
    }
    const response = publicValue(rawResponse, api?.apiKey);
    const calls = (response.tool_calls || []).map(call => {
      let args; try { args = publicValue(JSON.parse(call.function.arguments), api?.apiKey); } catch (_) { fail('TA_INVALID_TOOL_ARGUMENTS'); }
      return { id: call.id, name: call.function.name, args };
    });
    if (calls.length) {
      let keep = false;
      try { const run = this.workspace.read(input.ctx.spaceId, 'Run', input.runId), root = this.root(input.ctx, run.asyncAttempt.rootId);
        keep = run.status === 'running' && this.authorize({ action: 'execute', ctx: input.ctx, root, run }); } catch (_) {}
      if (keep) {
        const state = previous || { spaceId: input.ctx.spaceId, messages: new Map() };
        state.messages.set(calls.map(value => value.id).join(':'), response.message); this.protocol.set(input.runId, state);
      } else this.protocol.delete(input.runId);
    }
    return { complete: true, text: response.text, toolCalls: calls, usage: response.usage || null, reportedModel: response.model || null };
  }
  attemptDirectory(root, run) {
    privateDir(this.artifactRoot);
    if (identity(fs.statSync(this.artifactRoot, { bigint: true })) !== this.artifactRootIdentity) fail('TA_UNSAFE_ARTIFACT_ROOT');
    const directory = path.join(this.artifactRoot, hash([root.spaceId, root.id, run.id]));
    if (!fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 });
    privateDir(directory); return directory;
  }
  createArtifact({ ctx, root, run, args, requestId, signal }) {
    object(args, ['name', 'content']); component(args.name);
    if (typeof args.content !== 'string' || Buffer.byteLength(args.content) > 262144) fail('TA_ARTIFACT_TOO_LARGE');
    if (signal.aborted) fail('ABORTED');
    const directory = this.attemptDirectory(root, run), before = identity(fs.statSync(directory, { bigint: true }));
    const filename = path.join(directory, args.name);
    let fd;
    try { fd = fs.openSync(filename, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600); }
    catch (error) { fail(error?.code === 'EEXIST' ? 'TA_ARTIFACT_EXISTS' : 'TA_ARTIFACT_WRITE_FAILED'); }
    try { fs.writeFileSync(fd, args.content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    privateDir(directory); if (identity(fs.statSync(directory, { bigint: true })) !== before) fail('TA_ARTIFACT_IDENTITY_CHANGED');
    const directoryFd = fs.openSync(directory, 'r'); try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
    const rootId = 'ta_artifact_root_' + hash(run.id).slice(0, 32), fileId = 'ta_file_' + hash([run.id, args.name]).slice(0, 32), receipt = { fileId, rootId, name: args.name, digest: digest(args.content), bytes: Buffer.byteLength(args.content) };
    const freshRun = this.workspace.read(ctx.spaceId, 'Run', run.id), commands = [];
    if (signal.aborted) fail('ABORTED');
    try { this.workspace.read(ctx.spaceId, 'RootBinding', rootId); }
    catch (error) {
      if (error.code !== 'NOT_FOUND') throw error;
      commands.push({ kind: 'put', expectedRevision: 0, entity: { type: 'RootBinding', id: rootId, hostId: 'local', canonicalPath: directory, locatorRevision: 1,
        filesystemIdentity: before, authorizationRef: { sourceType: 'team-artifact-root', storeId: 'team-async:' + root.id + ':' + run.asyncAttempt.grantId, nativeId: run.id }, ownerBotRef: run.executorBotRef, online: true } });
      commands.push({ kind: 'relate', relation: { id: 'ta_artifact_project_' + hash(run.id).slice(0, 32), subjectRef: { type: 'Project', id: root.primaryProjectId }, predicate: 'project_binds_root', objectRef: { type: 'RootBinding', id: rootId }, evidence: { kind: 'tool_receipt', requestId } } });
      commands.push({ kind: 'relate', relation: { id: 'ta_artifact_run_' + hash(run.id).slice(0, 32), subjectRef: ref(run), predicate: 'run_in_root', objectRef: { type: 'RootBinding', id: rootId }, evidence: { kind: 'tool_receipt', requestId } } });
    }
    commands.push({ kind: 'put', expectedRevision: 0, entity: { type: 'FileRef', id: fileId, rootId, relativePath: args.name, digest: receipt.digest, fileRevision: 1, ownerBotRef: run.executorBotRef } },
      { kind: 'relate', relation: { id: 'ta_produced_' + fileId, subjectRef: { type: 'FileRef', id: fileId }, predicate: 'file_produced_by_task', objectRef: run.taskRef, evidence: { kind: 'tool_receipt', requestId, digest: receipt.digest } } },
      { kind: 'relate', relation: { id: 'ta_wrote_' + fileId, subjectRef: ref(run), predicate: 'run_modifies_file', objectRef: { type: 'FileRef', id: fileId }, evidence: { kind: 'tool_receipt', requestId, digest: receipt.digest } } });
    freshRun.asyncAttempt.artifacts = [...(freshRun.asyncAttempt.artifacts || []), receipt];
    commands.push({ kind: 'put', entity: fields(freshRun), expectedRevision: freshRun.revision });
    this.db.apply({ spaceId: ctx.spaceId, operationId: 'ta_artifact_' + hash(requestId), actorRef: this.actorRef, commands });
    return receipt;
  }
  invoke(input) {
    const { root, ctx, name, args, signal } = input;
    if (signal.aborted || !this.authorize({ action: 'tool', ...input })) fail('TA_FORBIDDEN');
    const entries = input.run.asyncAttempt.grantRef.entries;
    if (name === 'create_artifact') return this.createArtifact(input);
    if (name === 'read_context') {
      object(args, ['index']); if (!Number.isSafeInteger(args.index) || !entries[args.index]) fail('TA_CONTEXT_NOT_GRANTED');
      return this.readEntry(ctx, entries[args.index]);
    }
    if (name === 'search_context') {
      object(args, ['query']); if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 200) fail('TA_INVALID_INPUT');
      return entries.map((entry, index) => ({ index, source: this.readEntry(ctx, entry) })).filter(value => JSON.stringify(value.source).toLowerCase().includes(args.query.toLowerCase()));
    }
    fail('TA_TOOL_DENIED');
  }
  state({ spaceId }) {
    const ctx = this.ctx(spaceId), base = this.workspace.state({ spaceId, scopeRevision: 0 });
    const bots = base.bots.flatMap(botRef => {
      let resolved;
      try { resolved = this.bot(ctx, ref(botRef)); }
      catch (error) {
        if (['UW_BOT_REVOKED', 'ORG_BOT_UNAVAILABLE', 'ORG_INSTANCE_MISSING', 'ORG_SPACE_UNAVAILABLE', 'NOT_FOUND', 'SCOPE_DENIED'].includes(error?.code)) return [];
        throw error;
      }
      const { botId, bot } = resolved; let reason = '';
      try { this.describe({ ctx, botRef: ref(botRef) }); } catch (error) { reason = error.code; }
      const mode = this.team.executionPolicy(botId);
      return [{ botRef: ref(botRef), botId, name: bot?.name || botId, mode: mode.mode, available: mode.registered && mode.mode === 'ai' && !reason, reason: reason || (!mode.registered ? 'TA_EMPLOYEE_REQUIRED' : mode.mode !== 'ai' ? 'TEAM_HUMAN_MODE' : '') }];
    });
    const tasks = base.tasks.filter(task => task.asyncTeam?.schema === SCHEMA).flatMap(task => {
      try {
        const inspected = this.core.inspect(ctx, task.id);
        this.roots.set(task.id, ctx);
        return [{ goal: task.goal, acceptanceCriteria: task.acceptanceCriteria, ...inspected }];
      } catch (error) {
        if (['TA_FORBIDDEN', 'TA_PROJECT_FORBIDDEN', 'TA_PROJECT_MISMATCH', 'NOT_FOUND', 'SCOPE_DENIED'].includes(error?.code)) return [];
        throw error;
      }
    });
    return { ok: true, spaceId, bots, tasks, sources: { threads: base.threads.map(thread => ({ id: thread.id, title: thread.title, botRef: thread.botRef })), roots: base.roots.map(root => ({ id: root.id, name: root.name || path.basename(root.path), status: root.status })) }, policy: DEFAULT_POLICY, allowedScope: 'read-analysis-drafts-new-attempt-artifacts' };
  }
  result(ctx, rootId, runId) {
    const root = this.root(ctx, rootId), run = this.workspace.read(ctx.spaceId, 'Run', runId);
    if (run.projectRef?.id !== root.primaryProjectId || run.asyncAttempt?.rootId !== rootId || !this.authorize({ action: 'read-result', ctx, root, run })) fail('TA_FORBIDDEN');
    const resultRef = run.asyncAttempt.resultRef || run.asyncAttempt.lateResultRef;
    if (!resultRef) return { runId, text: null, origin: run.asyncAttempt.origin || null, status: run.status, artifacts: run.asyncAttempt.artifacts || [] };
    const message = this.workspace.transcripts.read({ spaceId: ctx.spaceId, threadId: resultRef.threadId }).messages.find(value => value.id === resultRef.messageId);
    if (!message || digest(message.text) !== resultRef.digest) fail('TA_RESULT_CONFLICT');
    return { runId, text: message.text, origin: run.asyncAttempt.origin || null, status: run.status, resultRef, artifacts: run.asyncAttempt.artifacts || [],
      requestedModel: run.requestedModel || null, resolvedModel: run.resolvedModel || null, modelEvidence: run.asyncAttempt.modelEvidence || null };
  }
  async command(input) {
    object(input, ['action', 'spaceId', 'projectId', 'taskId', 'requestId', 'rootId', 'runId', 'fileId', 'goal', 'acceptanceCriteria', 'leaderBotId', 'memberBotIds', 'contextRefs', 'policy', 'expected', 'kind', 'expectedRevision', 'acceptedScope', 'unmetCriteria']);
    const action = input.action, ctx = this.ctx(input.spaceId, ['cancel', 'takeover'].includes(action), input.projectId);
    if (action === 'submit' || action === 'submitExisting') {
      this.project(ctx);
      const watchBinding = this.watchSubmissions.get(input.requestId);
      if (watchBinding) {
        const envelope = { spaceId: input.spaceId, projectId: input.projectId, taskId: input.taskId, expectedRevision: input.expectedRevision, leaderBotId: input.leaderBotId, memberBotIds: input.memberBotIds, contextRefs: input.contextRefs || [] };
        if (action !== 'submitExisting' || !watchBinding.submission || hash(envelope) !== hash(watchBinding.submission)) fail('TA_WATCH_SUBMISSION_MISMATCH');
      }
      if (!Array.isArray(input.memberBotIds) || input.memberBotIds.length > 32 || !input.memberBotIds.length) fail('TA_INVALID_MEMBERS');
      this.workspace.state({ spaceId: ctx.spaceId, scopeRevision: 0 });
      const grantRef = await this.grant(ctx, input.contextRefs);
      const state = this.core[action](ctx, { ...(watchBinding ? { projectWatch: structuredClone(watchBinding) } : {}), primaryProjectId: ctx.projectId, taskId: input.taskId, expectedRevision: input.expectedRevision, requestId: input.requestId, entry: 'team-execution', autoSummarize: true, goal: input.goal,
        acceptanceCriteria: input.acceptanceCriteria, leaderRef: this.workspace.botReference(ctx.spaceId, input.leaderBotId),
        memberRefs: input.memberBotIds.map(botId => this.workspace.botReference(ctx.spaceId, botId)), contextRefs: input.contextRefs || [], policy: input.policy, grantRef });
      this.roots.set(state.rootId, ctx); this.core.advance(ctx, state.rootId); return this.core.inspect(ctx, state.rootId);
    }
    this.root(ctx, input.rootId);
    if (action === 'inspect') return this.core.inspect(ctx, input.rootId);
    if (action === 'cancel' || action === 'takeover') return this.core[action](ctx, input.rootId, input.requestId);
    if (action === 'accept' || action === 'acknowledgePartial') {
      object(input.expected, ['taskRevision', 'generation', 'summaryDigest', 'criteriaSatisfied']);
      return action === 'accept' ? this.core.accept(ctx, input.rootId, input.requestId, input.expected) :
        this.core.acknowledgePartial(ctx, input.rootId, input.requestId, input.expected, input);
    }
    if (action === 'result') return this.result(ctx, input.rootId, input.runId);
    if (action === 'amend') {
      if (!Array.isArray(input.contextRefs)) fail('TA_CONTEXT_SELECTION_REQUIRED');
      if (input.memberBotIds !== undefined && (!Array.isArray(input.memberBotIds) || !input.memberBotIds.length || input.memberBotIds.length > 32)) fail('TA_INVALID_MEMBERS');
      const grantRef = await this.grant(ctx, input.contextRefs);
      this.roots.set(input.rootId, ctx);
      const updated = this.core.amend(ctx, input.rootId, { ...input, grantRef,
        ...(input.memberBotIds ? { memberRefs: input.memberBotIds.map(botId => this.workspace.botReference(ctx.spaceId, botId)) } : {}) });
      return input.kind === 'goal' ? this.core.advance(ctx, input.rootId) : updated;
    }
    if (action === 'artifact') {
      const result = this.result(ctx, input.rootId, input.runId), selected = result.artifacts.find(item => item.fileId === input.fileId);
      if (!selected) fail('TA_ARTIFACT_NOT_FOUND');
      component(selected.name);
      const root = this.workspace.root(ctx.spaceId, selected.rootId), filename = path.join(root.canonicalPath, selected.name);
      let stat;
      try { stat = fs.lstatSync(filename); }
      catch (error) { fail(error?.code === 'ENOENT' ? 'TA_ARTIFACT_NOT_FOUND' : 'TA_PATH_DENIED'); }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 262144) fail('TA_PATH_DENIED');
      let fd;
      try { fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
      catch (error) { fail(error?.code === 'ENOENT' ? 'TA_ARTIFACT_NOT_FOUND' : 'TA_PATH_DENIED'); }
      try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > 262144) fail('TA_PATH_DENIED');
        const bytes = fs.readFileSync(fd);
        if (bytes.length > 262144) fail('TA_PATH_DENIED');
        if (digest(bytes) !== selected.digest) fail('TA_RESULT_CONFLICT');
        return { ...selected, text: bytes.toString('utf8') };
      } finally { fs.closeSync(fd); }
    }
    fail('TA_INVALID_ACTION');
  }
  restore(spaceIds) {
    const recovered = [];
    for (const spaceId of spaceIds) {
      try {
        const ctx = this.ctx(spaceId);
        for (const root of this.db.listEntities({ spaceId, type: 'WorkTask' }).filter(value => value.asyncTeam?.schema === SCHEMA)) {
          try { this.roots.set(root.id, ctx); this.core.recover(ctx, root.id); recovered.push({ rootId: root.id, ctx }); }
          catch (error) { this.onError(error); }
        }
      } catch (error) { this.onError(error); }
    }
    // Recovery must finish for all roots/spaces before the first advance can
    // acquire an execution slot; recover deliberately rejects active drivers.
    for (const { rootId, ctx } of recovered) { try { this.core.refreshAuthorization(ctx, rootId); } catch (error) { this.onError(error); } }
  }
  policyChanged() {
    for (const [rootId, ctx] of this.roots) { try { this.core.refreshAuthorization(ctx, rootId); } catch (error) { this.onError(error); } }
  }
  isBusy() { return this.core.isBusy(); }
  async close() { this.closing = true; const result = await this.core.close(); this.protocol.clear(); return result; }
}
module.exports = { TeamAsyncService, DEFINITIONS };
