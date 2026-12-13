'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertPlanConfig } = require('../src/chatgpt-plan-config');
// Captured from the installed 0.163 App Server after token-free initialize and
// config/read. Only private fixture paths were replaced; this is its real shape.
const captured = require('./fixtures/chatgpt-plan-config.json');
const copy = () => structuredClone(captured);
const home = { id: 'aabbccddeeff', path: '/fixture/home', identity: '1:2', credentialStore: 'file' };
const options = { home, cwd: '/fixture/project', mcpServers: [
  { name: 'app_observation', command: '/fixture/node', args: ['/fixture/probe.cjs', '/fixture/mcp-environment.jsonl', 'host-one'], env: [] },
  { name: 'openbot_settings', command: '/fixture/node', args: ['/fixture/probe.cjs', '/fixture/mcp-environment.jsonl', 'host-two'], env: [] }
] };
const rejected = value => assert.throws(() => assertPlanConfig(value, options), { code: 'CHATGPT_CONFIG_UNSAFE', message: 'CHATGPT_CONFIG_UNSAFE' });

test('0.177.1 fields require empty alternate transports and disabled shared MCP options', () => {
  const shape = copy(), config = shape.config;
  const provider = config.model_providers.openai_chatgpt_plan;
  const scopes = [
    [config, ['code_mode','responses','rollout_trace'], null, {}],
    [provider, ['usage_url','project_id','location','credential_file'], null, 'other'],
    [config.features, ['multi_agent_v2','daybreak_program_propagation','mcp_connection_sharing',
      'mcp_lazy_stdio_startup','mcp_shared_repl_cwd','realtime_frames_local'], false, true]
  ];
  for (const [object, fields, expected] of scopes) for (const key of fields) object[key] = expected;
  assert.match(assertPlanConfig(shape, options).identity, /^[a-f0-9]{64}$/);
  for (const [object, fields, expected, denied] of scopes) for (const key of fields) {
    object[key] = denied; rejected(shape); object[key] = expected;
  }
});

test('captured safe defaults admit exactly two host MCPs or an explicitly empty host grant', () => {
  assert.match(assertPlanConfig(copy(), options).identity, /^[a-f0-9]{64}$/);
  const none = copy(); none.config.mcp_servers = {};
  assert.match(assertPlanConfig(none, { ...options, mcpServers: [] }).identity, /^[a-f0-9]{64}$/);
  rejected(none); // The expected host bridge cannot silently disappear.
});

test('identity is stable across JSON key order and origin metadata, but covers effective settings and runtime scope', () => {
  const value = copy(), identity = assertPlanConfig(value, options).identity;
  const reorder = item => Array.isArray(item) ? item.map(reorder) : item && typeof item === 'object'
    ? Object.fromEntries(Object.entries(item).reverse().map(([key, child]) => [key, reorder(child)])) : item;
  const reordered = reorder(value); reordered.origins = { fixture: { version: 'different-process-metadata' } };
  assert.equal(assertPlanConfig(reordered, options).identity, identity);
  value.config.model = 'gpt-6.1-sol';
  assert.notEqual(assertPlanConfig(value, options).identity, identity);
  assert.notEqual(assertPlanConfig(copy(), { ...options, cwd: '/fixture/other-project' }).identity, identity);
  assert.notEqual(assertPlanConfig(copy(), { ...options, home: { ...home, identity: '1:3' } }).identity, identity);
});

test('merged Home/project MCPs and bearer forwarding are rejected even on a colliding host name', () => {
  const mutations = [
    c => { c.mcp_servers.from_home = { ...c.mcp_servers.app_observation, env_vars: ['ACCESS_TOKEN'] }; },
    c => { c.mcp_servers.from_project = { ...c.mcp_servers.app_observation, enabled: false }; },
    c => { c.mcp_servers.app_observation.env_vars = ['ACCESS_TOKEN']; },
    c => { c.mcp_servers.app_observation.env = { ACCESS_TOKEN: 'secret-must-not-appear' }; },
    c => { c.mcp_servers.app_observation.env_http_headers = { Authorization: 'ACCESS_TOKEN' }; },
    c => { c.mcp_servers.app_observation.http_headers_helper = '/fixture/unsafe-helper'; },
    c => { c.mcp_servers.app_observation.command = '/fixture/different-node'; },
    c => { c.mcp_servers.app_observation.args.push('--ungranted'); },
    c => { c.mcp_servers.app_observation.env = false; },
    c => { c.mcp_servers.app_observation.environment_id = 'remote'; },
    c => { c.mcp_servers.app_observation.cwd = '/fixture/other'; }
  ];
  for (const mutate of mutations) { const value = copy(); mutate(value.config); rejected(value); }
  const value = copy(); value.config.mcp_servers.app_observation.env = { OPENBOT_FIXTURE: 'host-capability' };
  const granted = structuredClone(options); granted.mcpServers[0].env = [{ name: 'OPENBOT_FIXTURE', value: 'host-capability' }];
  assert.match(assertPlanConfig(value, granted).identity, /^[a-f0-9]{64}$/);
  value.config.mcp_servers.app_observation.env.OPENBOT_FIXTURE = 'replaced';
  assert.throws(() => assertPlanConfig(value, granted), { code: 'CHATGPT_CONFIG_UNSAFE' });
});

test('merged shell set, extra filters, snapshots and login profiles cannot restore a bearer to child commands', () => {
  const mutations = [
    c => { c.shell_environment_policy.set = { ACCESS_TOKEN: 'secret-must-not-appear' }; },
    c => { c.shell_environment_policy.set = { PATH: '/fixture/changed' }; },
    c => { c.shell_environment_policy.include_only = ['ACCESS_TOKEN']; },
    c => { c.shell_environment_policy.filters.ACCESS_TOKEN = 'include'; },
    c => { c.shell_environment_policy.filters['*'] = 'include'; },
    c => { c.shell_environment_policy.ignore_default_excludes = true; },
    c => { c.shell_environment_policy.inherit = 'core'; },
    c => { c.shell_environment_policy.experimental_use_profile = true; },
    c => { c.features.shell_snapshot = true; },
    c => { delete c.features.shell_snapshot_v2; },
    c => { c.allow_login_shell = true; }
  ];
  for (const mutate of mutations) { const value = copy(); mutate(value.config); rejected(value); }
});

test('provider overlays cannot change the destination, credential source, discovery endpoint or headers', () => {
  const mutations = [
    c => { c.model_provider = 'openai'; },
    c => { c.model_providers.extra = {}; },
    c => { c.model_providers.openai_chatgpt_plan.base_url = 'https://example.invalid/v1'; },
    c => { c.model_providers.openai_chatgpt_plan.env_key = 'OTHER_TOKEN'; },
    c => { c.model_providers.openai_chatgpt_plan.requires_openai_auth = true; },
    c => { c.model_providers.openai_chatgpt_plan.model_catalog_url = 'https://example.invalid/models'; },
    c => { c.model_providers.openai_chatgpt_plan.experimental_bearer_token = 'secret-must-not-appear'; },
    c => { c.model_providers.openai_chatgpt_plan.auth = { type: 'command', command: '/fixture/helper' }; },
    c => { c.model_providers.openai_chatgpt_plan.env_http_headers = { Authorization: 'ACCESS_TOKEN' }; },
    c => { c.model_providers.openai_chatgpt_plan.http_headers = { Authorization: 'secret-must-not-appear' }; },
    c => { c.model_providers.openai_chatgpt_plan.query_params = { api_key: 'secret-must-not-appear' }; },
    c => { c.chatgpt_base_url = 'https://example.invalid/'; }
  ];
  for (const mutate of mutations) { const value = copy(); mutate(value.config); rejected(value); }
});

test('code startup, telemetry, alternate persistence and newly introduced behavior fail closed', () => {
  const mutations = [
    c => { c.hooks = { sessionStart: [{ command: '/fixture/helper' }] }; },
    c => { c.notify = ['/fixture/helper']; },
    c => { c.plugins = { ungranted: { enabled: true } }; },
    c => { c.marketplaces = { local: { path: '/fixture/plugins' } }; },
    c => { c.otel = { exporter: { otlp_http: { endpoint: 'https://example.invalid' } } }; },
    c => { c.analytics.enabled = true; },
    c => { c.features.hooks = true; },
    c => { c.features.multi_agent = true; },
    c => { c.features.future_executor = true; },
    c => { c.sqlite_home = '/fixture/elsewhere'; },
    c => { c.log_dir = '/fixture/elsewhere'; },
    c => { c.profiles = { hidden: { hooks: 'ungranted' } }; },
    c => { c.future_extension = {}; },
    c => { c.notify = {}; }
  ];
  for (const mutate of mutations) { const value = copy(); mutate(value.config); rejected(value); }
});

test('malformed or excessive configuration gives only a fixed error and does not invoke accessors', () => {
  let called = false;
  const accessor = {}; Object.defineProperty(accessor, 'config', { get() { called = true; return {}; } });
  rejected(accessor); assert.equal(called, false);
  const nested = copy(); Object.defineProperty(nested.config, 'instructions', { get() { called = true; return 'hidden'; }, enumerable: true });
  rejected(nested); assert.equal(called, false);
  const value = copy(); value.config.instructions = 'secret-must-not-appear'.repeat(10000);
  try { assertPlanConfig(value, options); assert.fail('must reject'); }
  catch (error) { assert.equal(error.message, 'CHATGPT_CONFIG_UNSAFE'); assert.doesNotMatch(JSON.stringify(error), /secret-must-not-appear/); }
  rejected({ config: [] });
  const unknown = copy(); unknown.config.model_context_window = NaN; rejected(unknown);
  const cyclic = copy(); cyclic.config.instructions = cyclic; rejected(cyclic);
});
