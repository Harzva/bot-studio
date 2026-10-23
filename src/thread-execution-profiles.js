'use strict';

const crypto = require('node:crypto');
const runtime = require('./agents');
const sha = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

// A Thread freezes a portable execution selection, never a credential or an
// executable supplied by the renderer. Connections remain config-owned.
class ThreadExecutionProfiles {
  constructor({ config, executorCatalog, getDefaultModel = () => '', agents = runtime }) {
    Object.assign(this, { config, executorCatalog, getDefaultModel, agents });
  }
  api(binding) {
    const effective = binding.providerSource === 'profile' ? this.config.effective(binding.providerId) : this.config.effectiveDefault();
    if (sha(effective.baseUrl) !== binding.endpointDigest) fail('UW_THREAD_CONNECTION_CHANGED', '此会话的模型连接地址已变化，请核对连接设置');
    if (!effective.apiKey) fail('NO_KEY', '请先配置此会话使用的模型连接');
    return { ...effective, model: binding.model };
  }
  choice(choiceId = 'default') {
    if (typeof choiceId !== 'string') fail('UW_THREAD_EXECUTOR_INVALID', '请选择有效的智能体');
    if (choiceId === 'codex-appserver') {
      const spec = this.agents.getSpec('codex');
      if (!spec?.appserver) fail('UW_THREAD_EXECUTOR_INVALID', 'Codex 持续会话不可用');
      return { schema: 1, kind: 'thread-execution', choiceId, executorId: 'agent:codex',
        label: 'Codex · 持续会话', providerSource: null, providerId: '', model: '',
        transport: 'appserver', definitionDigest: sha(spec) };
    }
    if (choiceId === 'default' || choiceId.startsWith('api:')) {
      const effective = choiceId === 'default' ? this.config.effective() : this.config.effective(choiceId.slice(4));
      const model = String(effective.model || (choiceId === 'default' ? this.getDefaultModel(effective) : '') || '').trim();
      const profile = this.config.view().profiles.find(item => item.id === effective.profileId);
      return { schema: 1, kind: 'thread-execution', choiceId, executorId: 'dsh',
        label: choiceId === 'default' ? '默认（DSH）' : profile?.name || effective.profileId,
        providerSource: effective.profileId ? 'profile' : 'default', providerId: effective.profileId || '', model,
        transport: null, endpointDigest: sha(effective.baseUrl) };
    }
    const description = this.executorCatalog.describe(choiceId);
    if (description.kind !== 'native') fail('UW_THREAD_EXECUTOR_INVALID', '请选择有效的智能体');
    const spec = this.agents.getSpec(choiceId.slice(6));
    return { schema: 1, kind: 'thread-execution', choiceId, executorId: choiceId, label: description.name,
      providerSource: null, providerId: '', model: '', transport: description.transport, definitionDigest: sha(spec) };
  }
  bind({ executionChoice = 'default' }) {
    const binding = this.choice(executionChoice);
    if (binding.providerSource) {
      if (!binding.model || binding.model === 'custom') fail('BOT_MODEL_REQUIRED', '请先在模型连接中配置默认 API 模型');
      this.api(binding);
    }
    return binding;
  }
  resolve({ binding, thread }) {
    if (!binding || binding.kind !== 'thread-execution' || binding.schema !== 1) fail('UW_THREAD_EXECUTOR_INVALID', '会话执行配置不可用');
    const common = { id: 'thread_exec_' + thread.id, name: binding.label, persona: '', temperature: 0.7,
      toolsEnabled: false, containerEnabled: false, executionLocation: 'local', files: [], skills: [],
      memory: { profile: '', journal: [] }, messages: [], permissionRevision: 0, settingsRevision: 0 };
    if (binding.providerSource) {
      this.api(binding);
      return { ...common, harness: 'dsh', providerId: binding.providerId, model: binding.model, agent: null,
        executorBinding: { schema: 1, executorId: 'dsh', model: binding.model, transport: null, revision: 0, generation: 0 } };
    }
    if (!binding.executorId?.startsWith('agent:')) fail('UW_THREAD_EXECUTOR_INVALID', '会话执行配置不可用');
    const spec = this.agents.getSpec(binding.executorId.slice(6));
    if (!spec || sha(spec) !== binding.definitionDigest) fail('EXECUTOR_CATALOG_CHANGED', '此会话的智能体适配配置已变化，请核对后新建会话');
    if (!spec[binding.transport]) fail('AGENT_TRANSPORT_UNSUPPORTED', '此会话使用的智能体协议已不可用');
    return { ...common, harness: '', providerId: '', model: spec.id,
      agent: { id: spec.id, name: binding.label, transport: binding.transport, model: binding.model } };
  }
  async catalog() {
    const choices = [];
    const addApi = id => {
      try {
        const binding = this.choice(id);
        let reason = '';
        try { this.bind({ executionChoice: id }); } catch (error) { reason = error.message; }
        choices.push({ id, label: binding.label, model: binding.model, kind: 'api', available: !reason, ...(reason ? { reason } : {}) });
      } catch (error) { choices.push({ id, label: id === 'default' ? '默认（DSH）' : id, kind: 'api', available: false, reason: error.message }); }
    };
    addApi('default');
    for (const profile of this.config.view().profiles) addApi('api:' + profile.id);
    const catalog = await this.executorCatalog.list();
    for (const row of catalog.executors.filter(item => item.kind === 'native')) choices.push({ id: row.id, label: row.name,
      kind: 'native', available: row.available, ...(row.available ? {} : { reason: '未检测到本机智能体' }) });
    const codex = catalog.executors.find(item => item.id === 'agent:codex');
    const appServerAvailable = typeof this.executorCatalog.appServerAvailable === 'function' ? this.executorCatalog.appServerAvailable() : codex?.available === true;
    if (this.agents.getSpec('codex')?.appserver) choices.push({ id: 'codex-appserver', label: 'Codex · 持续会话',
      kind: 'native', available: appServerAvailable,
      ...(appServerAvailable ? {} : { reason: '未检测到本机 Codex' }) });
    return { defaultChoiceId: 'default', choices };
  }
}
module.exports = { ThreadExecutionProfiles };
