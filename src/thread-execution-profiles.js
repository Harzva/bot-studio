'use strict';

const crypto = require('node:crypto');
const runtime = require('./agents');
const { resolveModelCapability, endpointDigest } = require('./model-capabilities');
const { assertFixedExecutorSelection } = require('./executor-catalog');
const sha = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const CODEX_APP_SERVER_LABEL = 'Codex · App Server';
const absentHome = Object.freeze({ codexHomeId: null, codexHomeIdentity: null });
const homeFromChoice = choiceId => typeof choiceId === 'string' && choiceId.startsWith('codex-home:') ? choiceId.slice(11) : null;
const adapterIdForExecutor = executorId => executorId === 'dsh' ? 'dsh'
  : typeof executorId === 'string' && executorId.startsWith('agent:') ? (executorId.slice(6) || 'dsh') : 'dsh';

function assertThreadModel(model, binding) {
  if (typeof model !== 'string' || model !== model.trim() || model.length > 120 || /[\x00-\x1f\x7f]/.test(model) ||
      (binding.providerSource ? (!model || model === 'custom') : model && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(model)))
    fail('UW_THREAD_MODEL_INVALID', '会话模型标识无效');
}

function threadFixedSelection(binding) {
  if (!binding || binding.schema !== 1 || binding.kind !== 'thread-execution' ||
      (binding.hostId !== undefined && binding.hostId !== 'local') ||
      !(binding.executorId === 'dsh' ? binding.transport === null &&
        ['default', 'profile'].includes(binding.providerSource) &&
        (binding.providerSource === 'default' ? binding.providerId === '' : Boolean(binding.providerId)) &&
        typeof binding.providerId === 'string' && /^[a-f0-9]{64}$/.test(binding.endpointDigest || '')
        : /^agent:[a-zA-Z0-9_-]+$/.test(binding.executorId || '') && binding.providerSource == null &&
        (binding.providerId == null || binding.providerId === '') &&
        ['appserver', 'cli', 'acp'].includes(binding.transport) &&
        /^[a-f0-9]{64}$/.test(binding.definitionDigest || ''))) {
    fail('EXECUTOR_BINDING_INVALID', '旧会话没有可核实的固定执行器绑定');
  }
  const codexHomeId = binding.codexHomeId ?? null, codexHomeIdentity = binding.codexHomeIdentity ?? null;
  const selectedHome = homeFromChoice(binding.choiceId);
  if ((codexHomeId !== null || codexHomeIdentity !== null || selectedHome !== null) &&
      (binding.executorId !== 'agent:codex' || binding.transport !== 'appserver' ||
        !/^[a-f0-9]{12}$/.test(codexHomeId || '') || !/^\d+:\d+$/.test(codexHomeIdentity || '') ||
        selectedHome !== null && codexHomeId !== selectedHome))
    fail('EXECUTOR_BINDING_INVALID', '会话的 Codex Home 绑定无效');
  // This is a complete selection: missing Home is a distinct scope, not a
  // wildcard matching an explicitly bound account.
  return { executorId: binding.executorId, transport: binding.transport, codexHomeId, codexHomeIdentity,
    connectionId: binding.connectionId ?? null, connectionRevision: binding.connectionRevision ?? null,
    hostId: binding.hostId ?? 'local' };
}

function tunedThreadBinding(frozen, requested) {
  const before = threadFixedSelection(frozen), after = threadFixedSelection(requested);
  if (before.hostId !== after.hostId) {
    fail('EXECUTOR_FIXED_BINDING', '此会话的执行宿主机已固定');
  }
  assertFixedExecutorSelection(
    { executorId: before.executorId, transport: before.transport, codexHomeId: before.codexHomeId,
      codexHomeIdentity: before.codexHomeIdentity, connectionId: before.connectionId, connectionRevision: before.connectionRevision },
    { executorId: after.executorId, transport: after.transport, codexHomeId: after.codexHomeId,
      codexHomeIdentity: after.codexHomeIdentity, connectionId: after.connectionId, connectionRevision: after.connectionRevision }
  );
  for (const key of ['providerSource', 'providerId', 'endpointDigest', 'definitionDigest']) {
    if ((frozen[key] ?? null) !== (requested[key] ?? null))
      fail('EXECUTOR_FIXED_BINDING', '此会话的执行入口与模型连接已固定');
  }
  assertThreadModel(requested.model, frozen);
  // Keep every original identity field. Only the model and the evidence for
  // that model may come from a pending selection, including older rows.
  const binding = { ...frozen, model: requested.model };
  if (frozen.providerSource) for (const key of ['modelCapability', 'capabilityDigest', 'capabilityObservedAt']) {
    if (Object.hasOwn(requested, key)) binding[key] = requested[key];
    else delete binding[key];
  }
  return binding;
}

// A Thread freezes a portable execution selection, never a credential or an
// executable supplied by the renderer. Connections remain config-owned.
class ThreadExecutionProfiles {
  constructor({ config, executorCatalog, getDefaultModel = () => '', getCodexHomes = async () => [], agents = runtime }) {
    Object.assign(this, { config, executorCatalog, getDefaultModel, getCodexHomes, agents });
    this.codexHomes = new Map(); this.catalogGeneration = 0;
  }
  api(binding) {
    const effective = binding.providerSource === 'profile' ? this.config.effective(binding.providerId) : this.config.effectiveDefault();
    if (sha(effective.baseUrl) !== binding.endpointDigest) fail('UW_THREAD_CONNECTION_CHANGED', '此会话的模型连接地址已变化，请核对连接设置');
    if (!effective.apiKey) fail('NO_KEY', '请先配置此会话使用的模型连接');
    return { ...effective, model: binding.model };
  }
  capabilityFor(binding) {
    if (!binding?.providerSource) return null;
    const effective = this.api(binding);
    return resolveModelCapability({
      providerId: binding.providerId,
      endpoint: effective.baseUrl,
      accountIdentityDigest: endpointDigest(effective.apiKey),
      modelId: binding.model,
    });
  }
  codexAppServerChoice(choiceId) {
    const spec = this.agents.getSpec('codex');
    if (!spec?.appserver) fail('UW_THREAD_EXECUTOR_INVALID', 'Codex App Server 不可用；不会回退到 Codex CLI');
    return { schema: 1, kind: 'thread-execution', choiceId, executorId: 'agent:codex', hostId: 'local', adapterId: 'codex',
      label: CODEX_APP_SERVER_LABEL, providerSource: null, providerId: '', model: '',
      transport: 'appserver', definitionDigest: sha(spec), ...absentHome };
  }
  choice(choiceId = 'default') {
    if (typeof choiceId !== 'string') fail('UW_THREAD_EXECUTOR_INVALID', '请选择有效的智能体');
    if (choiceId.startsWith('codex-home:')) {
      const home = this.codexHomes.get(choiceId.slice(11));
      const spec = this.agents.getSpec('codex');
      if (!home || !spec?.appserver) fail('CODEX_HOME_UNAVAILABLE', '此 Codex Home 不可用，请刷新后重新选择');
      return { schema: 1, kind: 'thread-execution', choiceId, executorId: 'agent:codex', hostId: 'local', adapterId: 'codex',
        label: 'Codex · ' + home.label, providerSource: null, providerId: '', model: '',
        transport: 'appserver', definitionDigest: sha(spec), codexHomeId: home.id, codexHomeIdentity: home.identity };
    }
    // A project Thread may still receive the legacy selector from an old
    // renderer or caller. It creates a new App Server binding; only bindings
    // already persisted with choiceId=agent:codex/transport=cli keep using CLI.
    if (choiceId === 'codex-appserver' || choiceId === 'agent:codex') return this.codexAppServerChoice('codex-appserver');
    if (choiceId === 'default' || choiceId.startsWith('api:')) {
      const effective = choiceId === 'default' ? this.config.effective() : this.config.effective(choiceId.slice(4));
      const model = String(effective.model || (choiceId === 'default' ? this.getDefaultModel(effective) : '') || '').trim();
      const profile = this.config.view().profiles.find(item => item.id === effective.profileId);
      return { schema: 1, kind: 'thread-execution', choiceId, executorId: 'dsh', hostId: 'local', adapterId: 'dsh',
        label: choiceId === 'default' ? '默认（DSH）' : profile?.name || effective.profileId,
        providerSource: effective.profileId ? 'profile' : 'default', providerId: effective.profileId || '', model,
        transport: null, endpointDigest: sha(effective.baseUrl), ...absentHome };
    }
    const description = this.executorCatalog.describe(choiceId);
    if (description.kind !== 'native') fail('UW_THREAD_EXECUTOR_INVALID', '请选择有效的智能体');
    const spec = this.agents.getSpec(choiceId.slice(6));
    return { schema: 1, kind: 'thread-execution', choiceId, executorId: choiceId, hostId: 'local', adapterId: adapterIdForExecutor(choiceId),
      label: description.name, providerSource: null, providerId: '', model: '', transport: description.transport, definitionDigest: sha(spec), ...absentHome };
  }
  bind({ executionChoice, fixedBinding, model }) {
    if (fixedBinding !== undefined) threadFixedSelection(fixedBinding);
    const selection = fixedBinding && executionChoice === undefined ? fixedBinding : this.choice(executionChoice);
    const requested = model === undefined ? selection : { ...selection, model };
    const binding = fixedBinding ? tunedThreadBinding(fixedBinding, requested) : { ...requested };
    if (model !== undefined && !fixedBinding) assertThreadModel(model, binding);
    if (binding.transport === 'appserver' && typeof this.executorCatalog.appServerAvailable === 'function' &&
        !this.executorCatalog.appServerAvailable()) {
      fail('CODEX_APP_SERVER_UNAVAILABLE', '未检测到可用的 Codex App Server；不会回退到 Codex CLI');
    }
    if (binding.providerSource) {
      if (!binding.model || binding.model === 'custom') fail('BOT_MODEL_REQUIRED', '请先在模型连接中配置默认 API 模型');
      this.api(binding);
      const modelCapability = this.capabilityFor(binding);
      binding.modelCapability = modelCapability;
      binding.capabilityDigest = modelCapability.digest;
      binding.capabilityObservedAt = modelCapability.observedAt;
    }
    return binding;
  }
  resolve({ binding, thread }) {
    if (!binding || binding.kind !== 'thread-execution' || binding.schema !== 1) fail('UW_THREAD_EXECUTOR_INVALID', '会话执行配置不可用');
    const common = { id: 'thread_exec_' + thread.id, name: binding.label, persona: '', temperature: 0.7,
      toolsEnabled: false, containerEnabled: false, executionLocation: 'local', files: [], skills: [],
      memory: { profile: '', journal: [] }, messages: [], permissionRevision: 0, settingsRevision: 0 };
    if (binding.providerSource) {
      threadFixedSelection(binding);
      this.api(binding);
      const modelCapability = this.capabilityFor(binding);
      const capabilityDrift = binding.capabilityDigest && binding.capabilityDigest !== modelCapability.digest
        ? { previousDigest: binding.capabilityDigest, currentDigest: modelCapability.digest,
          modelId: binding.model, previousSource: binding.modelCapability?.source || 'unknown',
          currentSource: modelCapability.source, observedAt: modelCapability.observedAt } : null;
      return { ...common, harness: 'dsh', providerId: binding.providerId, model: binding.model, agent: null,
        modelCapability, ...(capabilityDrift ? { capabilityDrift } : {}),
        executorBinding: { schema: 1, executorId: 'dsh', model: binding.model, transport: null, revision: 0, generation: 0,
          capabilityDigest: binding.capabilityDigest || null, modelCapability: binding.modelCapability || null } };
    }
    if (!binding.executorId?.startsWith('agent:')) fail('UW_THREAD_EXECUTOR_INVALID', '会话执行配置不可用');
    const spec = this.agents.getSpec(binding.executorId.slice(6));
    if (!spec || sha(spec) !== binding.definitionDigest) fail('EXECUTOR_CATALOG_CHANGED', '此会话的智能体适配配置已变化，请核对后新建会话');
    if (!spec[binding.transport]) fail('AGENT_TRANSPORT_UNSUPPORTED', '此会话使用的智能体协议已不可用');
    if (spec.id === 'codex' && (binding.choiceId === 'codex-appserver' || String(binding.choiceId || '').startsWith('codex-home:')) &&
        binding.transport !== 'appserver') fail('AGENT_TRANSPORT_UNSUPPORTED', 'Codex 工程会话必须使用 App Server；未切换其他传输');
    const selectedHome = homeFromChoice(binding.choiceId);
    if ((binding.codexHomeId != null || binding.codexHomeIdentity != null || selectedHome != null) &&
        (spec.id !== 'codex' || binding.transport !== 'appserver' ||
          !/^[a-f0-9]{12}$/.test(binding.codexHomeId || '') || !/^\d+:\d+$/.test(binding.codexHomeIdentity || '') ||
          selectedHome !== null && binding.codexHomeId !== selectedHome)) fail('CODEX_HOME_INVALID', '此会话的 Codex Home 绑定无效');
    return { ...common, harness: '', providerId: '', model: spec.id,
      agent: { id: spec.id, name: binding.label, transport: binding.transport, model: binding.model,
        ...(binding.codexHomeId ? { codexHomeId: binding.codexHomeId } : {}) },
      ...(spec.id === 'codex' && binding.transport === 'appserver' ? { executorBinding: { schema: 1,
        executorId: binding.executorId, transport: binding.transport, model: binding.model, revision: 0, generation: 0,
        ...(binding.codexHomeId ? { codexHomeId: binding.codexHomeId, codexHomeIdentity: binding.codexHomeIdentity }
          : { codexHomeMode: 'default' }) } } : {}) };
  }
  async catalog() {
    const generation = ++this.catalogGeneration;
    const choices = [];
    const addApi = id => {
      try {
        const binding = this.choice(id);
        let reason = '';
        try { this.bind({ executionChoice: id }); } catch (error) { reason = error.message; }
        choices.push({ id, label: binding.label, model: binding.model, kind: 'api', hostId: 'local', adapterId: 'dsh', available: !reason, ...(reason ? { reason } : {}) });
      } catch (error) { choices.push({ id, label: id === 'default' ? '默认（DSH）' : id, kind: 'api', hostId: 'local', adapterId: 'dsh', available: false, reason: error.message }); }
    };
    addApi('default');
    for (const profile of this.config.view().profiles) addApi('api:' + profile.id);
    const catalog = await this.executorCatalog.list();
    for (const row of catalog.executors.filter(item => item.kind === 'native' && item.id !== 'agent:codex')) choices.push({ id: row.id, label: row.name,
      kind: 'native', hostId: 'local', adapterId: adapterIdForExecutor(row.id), available: row.available, ...(row.available ? {} : { reason: '未检测到本机智能体' }) });
    const codex = catalog.executors.find(item => item.id === 'agent:codex');
    const appServerAvailable = typeof this.executorCatalog.appServerAvailable === 'function' ? this.executorCatalog.appServerAvailable() : codex?.available === true;
    if (this.agents.getSpec('codex')?.appserver) choices.push({ id: 'codex-appserver', label: CODEX_APP_SERVER_LABEL,
      kind: 'native', hostId: 'local', adapterId: 'codex', available: appServerAvailable,
      ...(appServerAvailable ? {} : { reason: '未检测到本机 Codex' }) });
    let homes;
    try { homes = await this.getCodexHomes(); }
    catch (_) {
      if (generation === this.catalogGeneration) this.codexHomes = new Map();
      choices.push({ id: 'codex-homes-unavailable', label: 'Codex 多账号', kind: 'native', hostId: 'local', adapterId: 'codex', available: false,
        reason: 'Codex Home 列表暂不可用，请在应用连接中检查并刷新' });
      return { defaultChoiceId: 'default', choices };
    }
    const nextHomes = new Map();
    for (const home of homes) {
      if (!/^[a-f0-9]{12}$/.test(home?.id) || !/^\d+:\d+$/.test(home.identity || '')) continue;
      nextHomes.set(home.id, { ...home });
      choices.push({ id: 'codex-home:' + home.id, label: 'Codex · ' + home.label, kind: 'native', hostId: 'local', adapterId: 'codex',
        available: appServerAvailable, ...(appServerAvailable ? {} : { reason: '未检测到本机 Codex' }) });
    }
    if (generation === this.catalogGeneration) this.codexHomes = nextHomes;
    return { defaultChoiceId: 'default', choices };
  }
}
module.exports = { ThreadExecutionProfiles, tunedThreadBinding };
