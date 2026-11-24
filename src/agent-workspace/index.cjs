'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const bundled = require('../agents.js');
const { Store, fail } = require('./store.cjs');
const { describe } = require('./catalog.cjs');
const { unknownQuota, summarizeQuota } = require('./quota.cjs');
const { inspectCodex } = require('./codex-inspector.cjs');
const hash = value => crypto.createHash('sha256').update(value).digest('hex').slice(0, 24);
const stamp = () => new Date().toISOString();
const must = state => { if (!state) throw fail('NOT_INITIALIZED', '请先初始化智能体工作空间'); return state; };
const botById = (state, id) => { const bot = state.bots.find(b => b.id === id); if (!bot) throw fail('BOT_NOT_FOUND', '找不到这个 Bot'); return bot; };
const checkAbort = signal => { if (signal?.aborted) throw Object.assign(fail('ABORT_ERR', '已停止'), { name: 'AbortError' }); };
const notOlder = (value, previous) => !Number.isFinite(Date.parse(previous)) ||
  (Number.isFinite(Date.parse(value)) && Date.parse(value) >= Date.parse(previous));

class AgentWorkspace {
  constructor({ dir = path.join(os.homedir(), '.openbot-agent-workspace'), runtime = bundled,
    inspector = inspectCodex, env = process.env, transportPreference, executorDescription, selectRunExecutable } = {}) {
    if ([transportPreference, executorDescription, selectRunExecutable].some(value => value !== undefined && typeof value !== 'function')) throw fail('HOST_POLICY_REQUIRED', '执行器目录必须由可信宿主提供');
    this.store = new Store(dir); this.runtime = runtime; this.inspector = inspector; this.env = { ...env };
    this.transportPreference = transportPreference; this.executorDescription = executorDescription; this.selectRunExecutable = selectRunExecutable;
    this.refreshing = new Map(); this.inspectionSequence = 0; this.committedInspections = new Map();
  }
  describe(spec) {
    const base = describe(spec), shared = this.executorDescription?.(spec);
    if (!shared) return base;
    return { ...base, executorId: shared.id, preferredTransport: shared.transport,
      capabilities: structuredClone(shared.capabilities),
      features: { ...base.features, session: shared.capabilities.resume === 'acp-load-if-negotiated' ? 'acp-negotiated' : 'oneshot' } };
  }
  contextKey(agentId) {
    const home = path.resolve(this.env.HOME || os.homedir());
    const configHome = agentId === 'codex' ? path.resolve(this.env.CODEX_HOME || path.join(home, '.codex')) : '';
    return 'context_' + hash(agentId + '\0' + home + '\0' + configHome);
  }
  init({ name = '智能体工作空间', root = process.cwd() } = {}) {
    const realRoot = fs.realpathSync(root);
    if (!fs.statSync(realRoot).isDirectory()) throw fail('INVALID_ROOT', '工作目录必须是文件夹');
    return this.store.update(old => {
      if (old) throw fail('ALREADY_INITIALIZED', '这个工作空间已经初始化');
      return { schema: 'openbot.agent-workspace/1', id: 'aw_' + crypto.randomUUID(), name,
        root: realRoot, createdAt: stamp(), agents: [], bots: [], pools: [] };
    });
  }
  async scan() {
    const result = await this.runtime.detectAgents({ pathEnv: this.env.PATH || '', catalog: this.runtime.CATALOG });
    const admitted = new Set(this.runtime.CATALOG.map(spec => spec.id));
    return result.filter(agent => admitted.has(agent.id)).map(agent => agent);
  }
  async onboard({ transportPreference = this.transportPreference } = {}) {
    if (transportPreference !== undefined && typeof transportPreference !== 'function') throw fail('HOST_POLICY_REQUIRED', '新绑定协议必须由可信宿主选择');
    must(this.store.read());
    const detected = await this.scan();
    return this.store.update(old => {
      const state = must(old);
      state.agents.forEach(agent => {
        let retained = false;
        if (this.selectRunExecutable && agent.agentId === 'opencode') {
          try { retained = fs.realpathSync(agent.executable) === agent.executable && fs.statSync(agent.executable).isFile(); } catch (_) {}
        }
        agent.installed = retained;
      });
      for (const found of detected.filter(a => a.installed)) {
        // App Server-only executors (Codex) are not CLI/ACP workspace agents.
        const foundSpec = this.runtime.getSpec(found.id);
        if (foundSpec && !foundSpec.cli && !foundSpec.acp) continue;
        const executable = fs.realpathSync(found.path);
        // This is a credential-context key, not a claim of a verified account ID.
        // Multiple bots bound to this context share one pool; model-to-bucket mapping is unknown.
        const scopeKey = this.contextKey(found.id);
        const id = 'agent_' + hash(found.id + '\0' + executable + '\0' + scopeKey);
        let agent = state.agents.find(a => a.id === id);
        const spec = this.runtime.getSpec(found.id);
        const descriptor = { id, agentId: found.id, executable, version: found.version,
          installed: true, scopeKey, lastSeenAt: stamp(), ...this.describe(spec) };
        descriptor.id = id;
        if (agent) Object.assign(agent, descriptor); else { agent = descriptor; state.agents.push(agent); }
        if (!state.pools.some(p => p.scopeKey === scopeKey)) state.pools.push({ scopeKey, quota: unknownQuota('not-refreshed') });
        if (!state.bots.some(b => b.binding.agentInstanceId === id)) {
          // A shared catalog may prefer ACP for new bindings. Existing stored
          // transports are never rewritten by an inventory refresh.
          const transport = transportPreference ? transportPreference(spec) : spec.defaultTransport || (spec.cli ? 'cli' : 'acp');
          if (!['cli', 'acp'].includes(transport) || !spec[transport]) throw fail('AGENT_TRANSPORT_UNSUPPORTED', '执行器目录未提供可用协议');
          state.bots.push({ id: 'bot_' + hash(state.id + '\0' + id), name: found.name + ' Bot',
            workspaceId: state.id, binding: { agentInstanceId: id, agentId: found.id, executable, scopeKey, transport },
            model: null, reasoningEffort: null, specialties: this.describe(spec).specialties,
            createdAt: stamp(), runs: { completed: 0, failed: 0 } });
        }
      }
      return state;
    });
  }
  snapshot() {
    const state = must(this.store.read());
    return { ...state, bots: state.bots.map(bot => {
      const agent = state.agents.find(a => a.id === bot.binding.agentInstanceId);
      const quota = state.pools.find(p => p.scopeKey === bot.binding.scopeKey)?.quota || unknownQuota();
      return { ...bot, installed: !!agent?.installed, models: agent?.models || [],
        modelStatus: agent?.modelStatus || 'unavailable', features: { ...agent?.features,
          session: bot.binding.transport === 'acp' && this.runtime.getSpec(bot.binding.agentId)?.adapter?.capabilities.sessions !== 'oneshot' ? 'acp-negotiated' : 'oneshot' },
        quota, quotaSummary: summarizeQuota(quota) };
    }) };
  }
  async refresh(botId, { signal, independent = false } = {}) {
    checkAbort(signal);
    const state = must(this.store.read());
    const bot = botById(state, botId);
    const agent = state.agents.find(a => a.id === bot.binding.agentInstanceId);
    if (this.contextKey(bot.binding.agentId) !== bot.binding.scopeKey) throw fail('CONTEXT_MISMATCH', '本地登录配置目录已变化，请在独立工作空间重新绑定');
    if (!agent?.installed) throw fail('AGENT_UNAVAILABLE', '绑定的本地智能体当前不可用，请重新扫描');
    if (bot.binding.agentId !== 'codex') return this.snapshot();
    const key = agent.id + '\0' + bot.binding.scopeKey;
    // Coalesce only overlapping manual reads. A task always owns a fresh,
    // separately cancellable inspection; completed inventory is never a cache.
    if (!signal && !independent && this.refreshing.has(key)) return this.refreshing.get(key);
    const work = this.inspect(bot, agent, state, signal);
    if (signal || independent) return work;
    this.refreshing.set(key, work);
    try { return await work; }
    finally { if (this.refreshing.get(key) === work) this.refreshing.delete(key); }
  }
  async inspect(bot, agent, state, signal) {
    const sequence = ++this.inspectionSequence;
    const inventory = await this.inspector({ bin: bot.binding.executable, cwd: state.root, env: this.env,
      scopeKey: bot.binding.scopeKey, signal });
    checkAbort(signal);
    const modelKey = 'model:' + agent.id, quotaKey = 'quota:' + bot.binding.scopeKey;
    let wroteModels = false, wroteQuota = false;
    const updated = this.store.update(old => {
      const next = must(old);
      const current = next.agents.find(a => a.id === agent.id);
      if (sequence >= (this.committedInspections.get(modelKey) || 0) && notOlder(inventory.inspectedAt, current.inspectedAt)) {
        current.models = inventory.models; current.modelStatus = inventory.modelStatus;
        current.inspectedAt = inventory.inspectedAt; wroteModels = true;
      }
      const pool = next.pools.find(p => p.scopeKey === bot.binding.scopeKey);
      if (sequence >= (this.committedInspections.get(quotaKey) || 0) &&
        (inventory.quota.status !== 'known' || notOlder(inventory.quota.observedAt, pool.quota.observedAt))) {
        if (inventory.quota.status === 'known' || pool.quota.status !== 'known') {
          pool.quota = { ...inventory.quota, scopeKey: pool.scopeKey };
        }
        pool.refreshStatus = inventory.quota.status === 'known' ? 'live' : 'unavailable'; wroteQuota = true;
      }
      return next;
    });
    if (wroteModels) this.committedInspections.set(modelKey, sequence);
    if (wroteQuota) this.committedInspections.set(quotaKey, sequence);
    return updated;
  }
  configure(botId, patch) {
    if (!patch || Object.keys(patch).some(key => !['name', 'model', 'reasoningEffort', 'specialties'].includes(key))) {
      throw fail('INVALID_PATCH', '只能设置名称、模型、思考强度和擅长任务');
    }
    return this.store.update(old => {
      const state = must(old); const bot = botById(state, botId);
      const candidate = { ...bot, ...patch };
      if (typeof candidate.name !== 'string' || !candidate.name.trim() || candidate.name.length > 80) throw fail('INVALID_NAME', 'Bot 名称无效');
      if (!Array.isArray(candidate.specialties) || candidate.specialties.length > 30 || candidate.specialties.some(s => typeof s !== 'string' || !s.trim() || s.length > 200)) throw fail('INVALID_SPECIALTIES', '擅长任务格式无效');
      if (Object.hasOwn(patch, 'model') || Object.hasOwn(patch, 'reasoningEffort')) this.validateSettings(state, candidate);
      Object.assign(bot, patch);
      return state;
    });
  }
  validateSettings(state, bot) {
    if (bot.model == null && bot.reasoningEffort == null) return;
    const agent = state.agents.find(a => a.id === bot.binding.agentInstanceId);
    if (bot.binding.agentId !== 'codex') throw fail('SETTINGS_UNSUPPORTED', '这个适配器尚未验证模型切换；使用本地智能体默认配置');
    const model = agent?.models?.find(m => m.id === bot.model);
    if (!model || agent.modelStatus !== 'live') throw fail('MODEL_UNAVAILABLE', '请刷新模型列表并选择实际可用的模型');
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(bot.model)) throw fail('MODEL_UNAVAILABLE', '模型标识无效');
    if (bot.reasoningEffort != null && (!/^[a-z_]{1,30}$/.test(bot.reasoningEffort) || !model.reasoningEfforts.includes(bot.reasoningEffort))) {
      throw fail('REASONING_UNAVAILABLE', '这个模型未提供所选思考强度');
    }
  }
  async run(botId, { prompt, signal, onDelta, onStatus, beforeExecute, timeoutMs } = {}) {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 200000) throw fail('INVALID_PROMPT', '任务不能为空或过长');
    checkAbort(signal);
    const state = must(this.store.read()); const bot = botById(state, botId);
    const unlock = this.store.lock('run-' + hash(botId));
    try {
      // Share live quota across bots in the same local credential context before every Codex task.
      if (bot.binding.agentId === 'codex') await this.refresh(botId, { signal, independent: true });
      checkAbort(signal);
      const fresh = must(this.store.read()); const current = botById(fresh, botId);
      this.validateSettings(fresh, current);
      const agent = fresh.agents.find(a => a.id === current.binding.agentInstanceId);
      if (this.contextKey(current.binding.agentId) !== current.binding.scopeKey) throw fail('CONTEXT_MISMATCH', '本地登录配置目录已变化，未执行');
      const trusted = this.selectRunExecutable?.(current.binding);
      if ((!trusted && !agent?.installed) || fs.realpathSync(trusted || current.binding.executable) !== (trusted || current.binding.executable)) throw fail('AGENT_UNAVAILABLE', '原本绑定的智能体不可用，未切换到其他执行器');
      const quota = this.snapshot().bots.find(b => b.id === botId).quotaSummary;
      if (quota.state === 'exhausted') throw fail('QUOTA_EXHAUSTED', '该智能体的共享额度已耗尽，请等待恢复');
      if (quota.state === 'unknown' || quota.state === 'stale') onStatus?.('额度未知或已过期；本地智能体会自行核验账户额度');
      const spec = structuredClone(this.runtime.getSpec(current.binding.agentId));
      if (!spec) throw fail('AGENT_UNAVAILABLE', '适配器不可用');
      if (current.binding.agentId === 'codex' && current.reasoningEffort != null) spec.cli.args.push('-c', 'model_reasoning_effort=' + JSON.stringify(current.reasoningEffort));
      // No arbitrary env, executable, cwd or permission override is accepted from task input.
      let result;
      try {
        result = await this.runtime.runAgent({ spec, bin: trusted || current.binding.executable, model: current.model,
          prompt, cwd: fresh.root, env: this.env, transport: current.binding.transport,
          signal, onDelta, onStatus, beforeExecute, timeoutMs });
      } catch (error) {
        try { this.recordRun(botId, 'failed'); } catch (_) { error.recordingFailed = true; }
        throw error;
      }
      let recorded = true;
      try { this.recordRun(botId, 'completed'); } catch (_) { recorded = false; }
      return { ...result, botId, workspaceId: fresh.id, agentId: current.binding.agentId, quotaState: quota.state,
        recorded, ...(recorded ? {} : { recordingWarning: '任务已完成，运行计数保存失败；不要因此重新执行任务' }) };
    } finally { unlock(); }
  }
  recordRun(botId, status) {
    this.store.update(state => { const bot = botById(must(state), botId); bot.runs[status]++; bot.runs.lastAt = stamp(); return state; });
  }
}
module.exports = { AgentWorkspace, Store, catalog: require('./catalog.cjs').catalog, summarizeQuota, unknownQuota };
