'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAcpState } = require('../src/agent-acp-state');

const initialize = () => ({ protocolVersion: 1,
  agentInfo: { name: 'owned-acp-fixture', version: '1.0.0', title: 'Owned fixture' },
  authMethods: [{ id: 'existing-login', name: 'Use existing CLI login', type: 'agent' }],
  agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: false },
    mcpCapabilities: { http: true, sse: false }, sessionCapabilities: { resume: {}, list: {}, fork: null } }
});
const options = () => [
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'ask',
    options: [{ value: 'ask', name: 'Ask' }, { value: 'code', name: 'Code' }] },
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'vendor/model-2',
    options: [{ group: 'recommended', name: 'Recommended', options: [
      { value: 'vendor/model-1', name: 'One' }, { value: 'vendor/model-2', name: 'Two' }
    ] }] },
  { id: 'multitask', name: 'Multitask', category: '_vendor/multitask', type: 'boolean', currentValue: false }
];
const newSession = () => ({ sessionId: 'owned-session-1',
  modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'code', name: 'Code' }] },
  models: { currentModelId: 'vendor/model-2', availableModels: [
    { modelId: 'vendor/model-1', name: 'One' }, { modelId: 'vendor/model-2', name: 'Two' }
  ] }, configOptions: options()
});
function ready() {
  const state = createAcpState();
  state.applyInitialize(initialize());
  state.applySession(newSession(), { source: 'new' });
  return state;
}

test('initialize projects observed capabilities and keeps explicit false distinct from unknown', () => {
  const state = createAcpState();
  assert.equal(state.snapshot().capabilities.loadSession, null);
  const observed = state.applyInitialize(initialize());
  assert.equal(observed.initialized, true);
  assert.equal(observed.protocolVersion, 1);
  assert.deepEqual(observed.agentInfo, initialize().agentInfo);
  assert.deepEqual(observed.authMethods, initialize().authMethods);
  assert.deepEqual(observed.capabilities.prompt, { image: true, audio: false, embeddedContext: null });
  assert.deepEqual(observed.capabilities.mcp, { http: true, sse: false });
  assert.deepEqual(observed.capabilities.session, { list: true, resume: true, fork: false, close: null, delete: null, additionalDirectories: null });
  state.applyInitialize({ protocolVersion: 1 });
  assert.equal(state.snapshot().agentInfo, null);
  assert.equal(state.snapshot().authMethods, null);
  assert.equal(state.snapshot().capabilities.loadSession, null);
});

test('invalid initialize replies fail atomically without leaking remote payload into errors', () => {
  const state = ready(), previous = state.snapshot();
  for (const reply of [null, [], { protocolVersion: '1' }, { protocolVersion: 2 },
    { protocolVersion: 1, agentCapabilities: [] }, { protocolVersion: 1, agentInfo: { name: 'missing-version' } },
    { protocolVersion: 1, authMethods: {} }, { protocolVersion: 1, authMethods: [{ id: 'missing-name' }] },
    { protocolVersion: 1, authMethods: [{ id: 'a', name: 'A' }, { id: 'a', name: 'B' }] }]) {
    assert.throws(() => state.applyInitialize(reply), /^Error: ACP_/);
    assert.deepEqual(state.snapshot(), previous);
  }
  assert.throws(() => state.applyInitialize({ protocolVersion: 1, _meta: { credential: 'x'.repeat(300000) } }),
    { code: 'ACP_STATE_PAYLOAD_TOO_LARGE' });
  assert.deepEqual(state.snapshot(), previous);
});

test('new/load keep mode, model and config options separate and never select the first model', () => {
  const state = createAcpState();
  assert.throws(() => state.applySession(newSession()), { code: 'ACP_NOT_INITIALIZED' });
  state.applyInitialize(initialize());
  const observed = state.applySession(newSession());
  assert.equal(observed.session.id, 'owned-session-1');
  assert.equal(observed.session.source, 'new');
  assert.equal(observed.session.modes.currentModeId, 'ask');
  assert.equal(observed.session.models.currentModelId, 'vendor/model-2');
  assert.equal(state.getConfigOption('model').currentValue, 'vendor/model-2');
  state.applySession({ modes: { currentModeId: 'code', availableModes: [] },
    models: { availableModels: [{ modelId: 'available-only', name: 'Available' }] } },
  { source: 'load', sessionId: 'owned-saved-session' });
  const loaded = state.snapshot();
  assert.equal(loaded.session.id, 'owned-saved-session');
  assert.equal(loaded.session.source, 'load');
  assert.equal(loaded.session.models.currentModelId, null);
  assert.equal(loaded.session.configOptions, null, 'load does not inherit another session configuration');
  assert.throws(() => state.applySession({ sessionId: '' }), { code: 'ACP_INVALID_SESSION_ID' });
  assert.deepEqual(state.snapshot(), loaded);
});

test('grouped select and typed boolean validation is pure and never changes observed state', () => {
  const state = ready(), previous = state.snapshot();
  assert.deepEqual(state.selectConfigValue('model', 'vendor/model-1'), { configId: 'model', value: 'vendor/model-1' });
  assert.equal(state.getConfigOption('model').options[0].group, 'recommended');
  assert.deepEqual(state.selectConfigValue('multitask', true), { configId: 'multitask', type: 'boolean', value: true });
  for (const value of ['true', 1, null, {}]) {
    assert.throws(() => state.selectConfigValue('multitask', value), { code: 'ACP_INVALID_CONFIG_VALUE' });
  }
  assert.throws(() => state.selectConfigValue('model', 'guessed-model'), { code: 'ACP_INVALID_CONFIG_VALUE' });
  assert.throws(() => state.selectConfigValue('absent', 'x'), { code: 'ACP_UNKNOWN_CONFIG_OPTION' });
  assert.deepEqual(state.snapshot(), previous, 'validation is not a setter acknowledgement');
  const returned = state.getConfigOption('model');
  returned.options[0].value = 'mutated';
  assert.equal(state.getConfigOption('model').options[0].value, 'vendor/model-1');
});

test('session config update replaces the entire list and ignores stale or unrelated notifications', () => {
  const state = ready(), original = state.snapshot();
  const otherSession = { sessionId: 'unowned-session', update: { sessionUpdate: 'config_option_update', configOptions: [] } };
  assert.equal(state.applySessionUpdate(otherSession), false);
  assert.equal(state.applySessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'ordinary output' } }), false);
  assert.equal(state.applySessionUpdate({ sessionUpdate: 'config_option_update' }), false);
  assert.deepEqual(state.snapshot(), original);
  const updated = { ...options()[1], currentValue: 'vendor/model-1' };
  assert.equal(state.applySessionUpdate({ sessionId: 'owned-session-1', update: {
    sessionUpdate: 'config_option_update', configOptions: [updated]
  } }), true);
  assert.equal(state.getConfigOption('mode'), null);
  assert.equal(state.getConfigOption('multitask'), null);
  assert.equal(state.getConfigOption('model').currentValue, 'vendor/model-1');
  assert.equal(state.snapshot().session.models.currentModelId, 'vendor/model-2', 'separate old model API is not fabricated from a category');
  assert.equal(state.applySessionUpdate({ sessionUpdate: 'config_option_update', configOptions: [] }), true);
  assert.deepEqual(state.snapshot().session.configOptions, []);
});

test('current mode update changes only mode and does not infer available modes or model', () => {
  const state = ready();
  assert.equal(state.applySessionUpdate({ sessionId: 'owned-session-1', update: {
    sessionUpdate: 'current_mode_update', currentModeId: 'code'
  } }), true);
  const observed = state.snapshot();
  assert.equal(observed.session.modes.currentModeId, 'code');
  assert.equal(observed.session.models.currentModelId, 'vendor/model-2');
  assert.equal(state.getConfigOption('mode').currentValue, 'ask', 'config state waits for its own authoritative update');
  assert.equal(state.applySessionUpdate({ sessionUpdate: 'current_mode_update', currentModeId: '' }), false);
});

test('opaque extensions, auth commands, credentials and unsupported config input types never project', () => {
  const state = createAcpState(), secret = 'owned-private-value-do-not-project';
  state.applyInitialize({ ...initialize(), env: { PASSWORD: secret },
    _meta: { session: secret }, agentCapabilities: { ...initialize().agentCapabilities, _meta: { token: secret } },
    authMethods: [{ id: 'login', name: 'Existing CLI login', type: 'terminal',
      args: ['--token', secret], command: secret, description: secret, _meta: { token: secret } }] });
  state.applySession({ sessionId: 'safe', _meta: { token: secret }, configOptions: [
    ...options(), { id: 'api_key', name: 'Key', type: 'select', currentValue: secret, options: [{ value: secret, name: 'Key' }] },
    { id: 'token-entry', name: 'String secret', type: 'string', currentValue: secret },
    { id: 'secret-url', name: 'URL', type: 'select', currentValue: 'https://user:password@example.invalid',
      options: [{ value: 'https://user:password@example.invalid', name: 'URL' }] },
    { id: 'future', name: 'Future type', type: 'future-control', currentValue: secret }
  ] });
  const encoded = JSON.stringify(state.snapshot());
  assert(!encoded.includes(secret));
  assert(!encoded.includes('password@example.invalid'));
  assert(!encoded.includes('_meta'));
  assert(!encoded.includes('command'));
  assert.deepEqual(state.snapshot().authMethods, [{ id: 'login', name: 'Existing CLI login', type: 'terminal' }]);
  assert.equal(state.getConfigOption('api_key'), null);
});

test('catalogue size and text bounds apply to session state, without mutating caller values', () => {
  const state = createAcpState();
  state.applyInitialize(initialize());
  const input = { sessionId: 'owned', configOptions: Array.from({ length: 200 }, (_, index) => ({
    id: `option-${index}`, name: 'Option', type: 'select', currentValue: 'value-1', options: [
      { value: 'value-1', name: 'One' }, { value: 'value-1', name: 'Duplicate' }, { value: 'large', name: 'x'.repeat(600) }
    ]
  })) };
  const original = JSON.stringify(input);
  state.applySession(input);
  assert.equal(state.snapshot().session.configOptions.length, 128);
  assert.deepEqual(state.getConfigOption('option-0').options, [{ value: 'value-1', name: 'One' }]);
  assert.equal(JSON.stringify(input), original);
  const snapshot = state.snapshot();
  snapshot.session.id = 'tampered';
  assert.equal(state.snapshot().session.id, 'owned');
});

test('reconnect discards prior session and its derived choices', () => {
  const state = ready();
  state.applyInitialize({ protocolVersion: 1, authMethods: [] });
  assert.equal(state.snapshot().session.id, null);
  assert.equal(state.getConfigOption('model'), null);
  assert.equal(state.applySessionUpdate({ sessionUpdate: 'current_mode_update', currentModeId: 'late' }), false);
});
