'use strict';

// ACP v1 state validation. This module never starts processes, authenticates,
// selects defaults or sends protocol methods. Unknown optional capabilities
// remain null for diagnostics; consumers must require === true to use them.
const MAX_PAYLOAD_BYTES = 256 * 1024;
const MAX_ITEMS = 128;
const MAX_SELECT_CHOICES = 512;
const MAX_TEXT_BYTES = 512;
const MAX_ID_BYTES = 256;
const SECRET_FIELD = /(?:secret|password|credential|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization)/i;
const SECRET_VALUE = /(?:\bBearer\s+\S+|\bsk-[A-Za-z0-9_-]{12,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@)/i;
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = value => JSON.parse(JSON.stringify(value));

function invalid(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function boundedPayload(value) {
  if (!record(value)) throw invalid('ACP_INVALID_STATE_PAYLOAD');
  let encoded;
  try { encoded = JSON.stringify(value); }
  catch { throw invalid('ACP_INVALID_STATE_PAYLOAD'); }
  if (Buffer.byteLength(encoded, 'utf8') > MAX_PAYLOAD_BYTES) throw invalid('ACP_STATE_PAYLOAD_TOO_LARGE');
}

function text(value, max = MAX_TEXT_BYTES) {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value, 'utf8') > max ||
      /[\u0000-\u001f\u007f]/.test(value) || SECRET_VALUE.test(value)) return null;
  return value;
}

function id(value) { return text(value, MAX_ID_BYTES); }
function flag(object, key, objectCapability = false) {
  if (!record(object) || !own(object, key)) return null;
  const value = object[key];
  if (typeof value === 'boolean') return value;
  if (value === null) return false;
  return objectCapability && record(value) ? true : null;
}

function capabilities(input) {
  const c = record(input) ? input : {};
  const prompt = record(c.promptCapabilities) ? c.promptCapabilities : {};
  const mcp = record(c.mcpCapabilities) ? c.mcpCapabilities : {};
  const session = record(c.sessionCapabilities) ? c.sessionCapabilities : {};
  return {
    loadSession: flag(c, 'loadSession'),
    prompt: { image: flag(prompt, 'image'), audio: flag(prompt, 'audio'), embeddedContext: flag(prompt, 'embeddedContext') },
    mcp: { http: flag(mcp, 'http'), sse: flag(mcp, 'sse') },
    session: Object.fromEntries(['list', 'resume', 'fork', 'close', 'delete', 'additionalDirectories']
      .map(key => [key, flag(session, key, true)]))
  };
}

function namedItems(input, valueKey) {
  if (!Array.isArray(input)) return [];
  const result = [], seen = new Set();
  for (const item of input.slice(0, MAX_ITEMS)) {
    if (!record(item)) continue;
    const value = id(item[valueKey]);
    const name = text(item.name);
    if (!value || !name || seen.has(value)) continue;
    seen.add(value);
    result.push({ [valueKey]: value, name });
  }
  return result;
}

function normalizeModes(input) {
  if (!record(input)) return null;
  return { currentModeId: id(input.currentModeId), availableModes: namedItems(input.availableModes, 'id') };
}

function normalizeModels(input) {
  if (!record(input)) return null;
  // currentModelId is observed, never inferred from the first available model.
  return { currentModelId: id(input.currentModelId), availableModels: namedItems(input.availableModels, 'modelId') };
}

function selectChoices(input) {
  if (!Array.isArray(input)) return [];
  const choices = [], seen = new Set();
  let visited = 0;
  const add = (item, group) => {
    if (++visited > MAX_SELECT_CHOICES || !record(item)) return;
    const value = id(item.value), name = text(item.name);
    if (!value || !name || seen.has(value)) return;
    seen.add(value);
    choices.push({ value, name, ...(group ? { group } : {}) });
  };
  // Grouping is one protocol-defined level; arbitrary recursive metadata is ignored.
  for (const item of input.slice(0, MAX_SELECT_CHOICES)) {
    if (visited >= MAX_SELECT_CHOICES) break;
    if (record(item) && Array.isArray(item.options)) {
      const group = id(item.group);
      if (!group || !text(item.name)) continue;
      for (const child of item.options.slice(0, MAX_SELECT_CHOICES)) add(child, group);
    } else add(item);
  }
  return choices;
}

function normalizeConfigOptions(input) {
  if (!Array.isArray(input)) return null;
  const result = [], seen = new Set();
  for (const item of input.slice(0, MAX_ITEMS)) {
    if (!record(item)) continue;
    const configId = id(item.id), name = text(item.name);
    if (!configId || !name || seen.has(configId) || SECRET_FIELD.test(configId) || SECRET_FIELD.test(item.category || '')) continue;
    const category = text(item.category);
    const base = { id: configId, name, ...(category ? { category } : {}) };
    if (item.type === 'select') {
      const options = selectChoices(item.options);
      const currentValue = id(item.currentValue);
      if (!options.length || !currentValue) continue;
      result.push({ ...base, type: 'select', currentValue, options });
    } else if (item.type === 'boolean' && typeof item.currentValue === 'boolean') {
      result.push({ ...base, type: 'boolean', currentValue: item.currentValue });
    } else continue;
    seen.add(configId);
  }
  return result;
}

function createAcpState() {
  let state = {
    initialized: false, protocolVersion: null, agentInfo: null, authMethods: null,
    capabilities: capabilities(null),
    session: { id: null, source: null, modes: null, models: null, configOptions: null }
  };
  const snapshot = () => clone(state);
  const getConfigOption = configId => {
    const option = state.session.configOptions?.find(item => item.id === configId);
    return option ? clone(option) : null;
  };
  return {
    snapshot,
    applyInitialize(result) {
      boundedPayload(result);
      if (result.protocolVersion !== 1) throw invalid('ACP_UNSUPPORTED_PROTOCOL_VERSION');
      if (own(result, 'agentCapabilities') && !record(result.agentCapabilities)) throw invalid('ACP_INVALID_AGENT_CAPABILITIES');
      let agentInfo = null;
      if (result.agentInfo != null) {
        if (!record(result.agentInfo) || !id(result.agentInfo.name) || !text(result.agentInfo.version)) throw invalid('ACP_INVALID_AGENT_INFO');
        agentInfo = { name: id(result.agentInfo.name), version: text(result.agentInfo.version) };
        const title = text(result.agentInfo.title);
        if (title) agentInfo.title = title;
      }
      let authMethods = null;
      if (own(result, 'authMethods')) {
        if (!Array.isArray(result.authMethods) || result.authMethods.length > MAX_ITEMS) throw invalid('ACP_INVALID_AUTH_METHODS');
        const seen = new Set();
        authMethods = result.authMethods.map(method => {
          if (!record(method) || !id(method.id) || !text(method.name) || seen.has(method.id)) throw invalid('ACP_INVALID_AUTH_METHODS');
          seen.add(method.id);
          const type = method.type === 'agent' || method.type === 'terminal' ? method.type : null;
          return { id: id(method.id), name: text(method.name), type };
        });
      }
      // Successful reconnect resets old session state; invalid replies mutate nothing.
      state = { initialized: true, protocolVersion: 1, agentInfo, authMethods,
        capabilities: capabilities(result.agentCapabilities),
        session: { id: null, source: null, modes: null, models: null, configOptions: null } };
      return snapshot();
    },
    applySession(result, options = {}) {
      if (!state.initialized) throw invalid('ACP_NOT_INITIALIZED');
      boundedPayload(result);
      const source = options.source || 'new';
      if (source !== 'new' && source !== 'load') throw invalid('ACP_INVALID_SESSION_SOURCE');
      const sessionId = id(result.sessionId) || id(options.sessionId);
      if (!sessionId) throw invalid('ACP_INVALID_SESSION_ID');
      state.session = { id: sessionId, source, modes: normalizeModes(result.modes),
        models: normalizeModels(result.models), configOptions: normalizeConfigOptions(result.configOptions) };
      return snapshot();
    },
    applySessionUpdate(params) {
      if (!state.initialized || !state.session.id || !record(params)) return false;
      const update = record(params.update) ? params.update : params;
      if (own(params, 'sessionId') && params.sessionId !== state.session.id) return false;
      if (update.sessionUpdate !== 'current_mode_update' && update.sessionUpdate !== 'config_option_update') return false;
      boundedPayload(params);
      if (update.sessionUpdate === 'current_mode_update') {
        const modeId = id(update.currentModeId);
        if (!modeId) return false;
        state.session.modes = { ...(state.session.modes || { availableModes: [] }), currentModeId: modeId };
      } else {
        const options = normalizeConfigOptions(update.configOptions);
        if (options === null) return false;
        // Notifications carry the complete list: removed options must disappear.
        state.session.configOptions = options;
      }
      return true;
    },
    getConfigOption,
    applyConfiguration(sessionId, result) {
      if (state.session.id !== sessionId) throw invalid('ACP_STALE_SESSION');
      boundedPayload(result);
      if (!Array.isArray(result.configOptions)) throw invalid('ACP_INVALID_CONFIG_RESPONSE');
      const options = normalizeConfigOptions(result.configOptions);
      if (options.length !== result.configOptions.length || options.some(option => option.type === 'select' &&
          !option.options.some(choice => choice.value === option.currentValue))) throw invalid('ACP_INVALID_CONFIG_RESPONSE');
      state.session.configOptions = options;
      return snapshot();
    },
    selectMode(modeId) {
      if (!state.session.modes?.availableModes.some(mode => mode.id === modeId)) throw invalid('ACP_UNKNOWN_MODE');
      return { modeId };
    },
    applyMode(sessionId, modeId, result) {
      if (state.session.id !== sessionId) throw invalid('ACP_STALE_SESSION');
      boundedPayload(result);
      this.selectMode(modeId);
      state.session.modes.currentModeId = modeId;
      return snapshot();
    },
    selectConfigValue(configId, value) {
      const option = getConfigOption(configId);
      if (!option) throw invalid('ACP_UNKNOWN_CONFIG_OPTION');
      if (option.type === 'boolean') {
        if (typeof value !== 'boolean') throw invalid('ACP_INVALID_CONFIG_VALUE');
        return { configId: option.id, type: 'boolean', value };
      }
      if (typeof value !== 'string' || !option.options.some(item => item.value === value)) throw invalid('ACP_INVALID_CONFIG_VALUE');
      return { configId: option.id, value };
    }
  };
}

module.exports = { createAcpState };
