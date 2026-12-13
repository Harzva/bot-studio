'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { normalizeMcpServers } = require('./agents');
const { RESOURCE } = require('./chatgpt-plan-auth');
const failure = () => Object.assign(new Error('CHATGPT_CONFIG_UNSAFE'), { code: 'CHATGPT_CONFIG_UNSAFE' });
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const empty = value => value == null || plain(value) && Object.keys(value).length === 0;
const need = value => { if (!value) throw failure(); };
const nullable = (value, check) => value == null || check(value);
const boolean = value => typeof value === 'boolean';
const text = value => typeof value === 'string' && value.length <= 131072 && !value.includes('\0');
const integer = value => Number.isSafeInteger(value) && value >= 0;

// Only values without behavior are passed through. Newly introduced settings
// need an explicit review; a future binary must not silently widen this grant.
const TEXT_FIELDS = new Set([
  'model', 'review_model', 'model_auto_compact_token_limit_scope', 'compact_prompt', 'developer_instructions',
  'instructions', 'model_reasoning_effort', 'model_reasoning_summary', 'model_verbosity', 'service_tier',
  'file_opener', 'personality', 'plan_mode_reasoning_effort', 'web_search'
]);
const NUMBER_FIELDS = new Set([
  'model_context_window', 'model_auto_compact_token_limit', 'model_post_turn_compact_threshold_percent',
  'project_doc_max_bytes', 'background_terminal_max_timeout', 'thread_unload_delay_secs', 'tool_output_token_limit',
  'mcp_optional_startup_grace_ms'
]);
const BOOLEAN_FIELDS = new Set([
  'check_for_update_on_startup', 'disable_paste_burst', 'hide_agent_reasoning', 'show_raw_agent_reasoning',
  'include_apps_instructions', 'include_collaboration_mode_instructions', 'include_environment_context',
  'include_environment_context_time', 'include_permissions_instructions', 'suppress_unstable_features_warning'
]);
// These can install/start code, add credentials, write elsewhere, alter runtime
// permissions, or send data to another service. The first plan runtime supports
// their absent/empty state only. Native Codex Homes keep their existing behavior.
const EMPTY_FIELDS = new Set([
  'agents', 'apps', 'apps_mcp_product_sku', 'audio', 'auto_review', 'browser_use', 'cloud', 'computer_use',
  'daybreak', 'default_permissions', 'desktop', 'experimental_compact_prompt_file',
  'experimental_realtime_start_instructions', 'experimental_realtime_webrtc_call_base_url',
  'experimental_realtime_ws_backend_prompt', 'experimental_realtime_ws_base_url', 'experimental_realtime_ws_model',
  'experimental_realtime_ws_startup_context', 'experimental_thread_store', 'experimental_thread_store_endpoint',
  'experimental_use_unified_exec_tool', 'forced_chatgpt_workspace_id', 'forced_login_method', 'ghost_snapshot',
  'goals', 'hooks', 'js_repl_node_module_dirs', 'js_repl_node_path', 'log_dir', 'marketplaces',
  'mcp_enterprise_managed_auth', 'mcp_oauth_callback_port', 'mcp_oauth_callback_url', 'memories',
  'model_catalog_json', 'model_instructions_file', 'notice', 'notify', 'openai_base_url', 'orchestrator',
  'oss_provider', 'otel', 'permissions', 'plugins', 'profile', 'profiles', 'realtime', 'responses_api_metadata',
  'sandbox_workspace_write', 'skills', 'tool_suggest', 'tools', 'tui', 'windows',
  'code_mode', 'responses', 'rollout_trace'
]);
const EMPTY_MAP_FIELDS = new Set(['marketplaces', 'plugins', 'profiles']);
const SPECIAL_FIELDS = new Set([
  'allow_login_shell', 'allow_symlinked_codex_home', 'analytics', 'approval_policy', 'approvals_reviewer',
  'chatgpt_base_url', 'cli_auth_credentials_store', 'features', 'feedback', 'history', 'mcp_oauth_credentials_store',
  'mcp_servers', 'model_provider', 'model_providers', 'project_doc_fallback_filenames', 'project_root_markers',
  'projects', 'sandbox_mode', 'shell_environment_policy', 'sqlite_home'
]);
const DISABLED_FEATURES = new Set([
  'shell_snapshot', 'shell_snapshot_v2', 'hooks', 'plugins', 'remote_plugin', 'apps', 'multi_agent',
  'skill_mcp_dependency_install'
]);
const OPTIONAL_OFF_FEATURES = new Set([
  'network_proxy', 'background_paginated_rollout_migration', 'codex_apps_mcp_2026_07_28', 'mcp_2026_07_28',
  'memories', 'remote_control', 'windows_sandbox_service', 'multi_agent_v2', 'daybreak_program_propagation',
  'mcp_connection_sharing', 'mcp_lazy_stdio_startup', 'mcp_shared_repl_cwd', 'realtime_frames_local'
]);
const INERT_FEATURES = new Set(['api_key_cyber_access_programs', 'api_key_model_discovery', 'auth_elicitation', 'mentions_v2', 'tool_suggest']);

function keys(value, allowed) {
  need(plain(value));
  need(Object.keys(value).every(key => allowed.has(key)));
}
function canonical(value) {
  let nodes = 0;
  const visit = (item, depth) => {
    need(++nodes <= 30000 && depth <= 24);
    if (item === null || typeof item === 'boolean') return item;
    if (typeof item === 'string') { need(text(item)); return item; }
    if (typeof item === 'number') { need(Number.isFinite(item)); return item; }
    if (Array.isArray(item)) return item.map(child => visit(child, depth + 1));
    need(plain(item));
    const result = Object.create(null), descriptors = Object.getOwnPropertyDescriptors(item);
    need(Reflect.ownKeys(item).length === Object.keys(item).length);
    for (const key of Object.keys(item).sort()) {
      need(!['__proto__', 'prototype', 'constructor'].includes(key) && Object.hasOwn(descriptors[key], 'value'));
      result[key] = visit(descriptors[key].value, depth + 1);
    }
    return result;
  };
  const result = JSON.stringify(visit(value, 0));
  need(Buffer.byteLength(result) <= 512 * 1024);
  return result;
}
function assertProvider(config) {
  need(config.model_provider === 'openai_chatgpt_plan');
  keys(config.model_providers, new Set(['openai_chatgpt_plan']));
  const provider = config.model_providers.openai_chatgpt_plan;
  const fixed = { name: 'ChatGPT plan', base_url: RESOURCE, env_key: 'ACCESS_TOKEN', wire_api: 'responses',
    requires_openai_auth: false, supports_websockets: false };
  const absent = new Set(['model_catalog_url', 'env_key_instructions', 'experimental_bearer_token', 'auth', 'gateway_oauth',
    'aws', 'capabilities', 'query_params', 'http_headers', 'env_http_headers', 'usage_url', 'project_id',
    'location', 'credential_file']);
  const timing = new Set(['request_max_retries', 'stream_max_retries', 'stream_idle_timeout_ms', 'websocket_connect_timeout_ms']);
  keys(provider, new Set([...Object.keys(fixed), ...absent, ...timing, 'supports_standalone_web_search']));
  for (const [key, value] of Object.entries(fixed)) need(provider[key] === value);
  for (const key of absent) need(['query_params', 'http_headers', 'env_http_headers'].includes(key) ? empty(provider[key]) : provider[key] == null);
  for (const key of timing) need(nullable(provider[key], integer));
  need(provider.supports_standalone_web_search == null || provider.supports_standalone_web_search === false);
}
function assertShell(config) {
  need(config.allow_login_shell === false);
  const policy = config.shell_environment_policy;
  keys(policy, new Set(['inherit', 'ignore_default_excludes', 'exclude', 'include_only', 'set', 'filters', 'experimental_use_profile']));
  need(policy.inherit === 'all' && policy.ignore_default_excludes === false && policy.experimental_use_profile === false);
  need(policy.exclude == null && policy.include_only == null && empty(policy.set));
  keys(policy.filters, new Set(['ACCESS_TOKEN']));
  need(policy.filters.ACCESS_TOKEN === 'exclude');
  keys(config.features, new Set([...DISABLED_FEATURES, ...OPTIONAL_OFF_FEATURES, ...INERT_FEATURES]));
  for (const key of DISABLED_FEATURES) need(config.features[key] === false);
  for (const key of OPTIONAL_OFF_FEATURES) need(config.features[key] == null || config.features[key] === false);
  for (const key of INERT_FEATURES) need(nullable(config.features[key], boolean));
}
function assertMcp(config, servers) {
  const names = new Set(servers.map(server => server.name));
  keys(config.mcp_servers, names);
  need(Object.keys(config.mcp_servers).length === servers.length);
  for (const expected of servers) {
    const actual = config.mcp_servers[expected.name];
    keys(actual, new Set(['command', 'args', 'env', 'env_vars', 'environment_id', 'enabled', 'required',
      'startup_timeout_sec', 'tool_timeout_sec', 'cwd']));
    need(actual.command === expected.command && canonical(actual.args) === canonical(expected.args));
    need(actual.environment_id === 'local' && actual.enabled === true);
    need(actual.cwd == null && (actual.env_vars == null || Array.isArray(actual.env_vars) && actual.env_vars.length === 0));
    need(nullable(actual.required, boolean));
    for (const key of ['startup_timeout_sec', 'tool_timeout_sec']) need(nullable(actual[key], value => Number.isFinite(value) && value > 0 && value <= 600));
    const env = Object.fromEntries(expected.env.map(entry => [entry.name, entry.value]));
    need(expected.env.every(entry => !/^ACCESS_TOKEN$/i.test(entry.name)));
    need(actual.env == null || plain(actual.env));
    need(canonical(actual.env || {}) === canonical(env));
  }
}

// The caller first runs this on a token-free child, closes it, then compares the
// second child's identity before any thread operation. Do not log result.config.
function assertPlanConfig(result, { mcpServers = [], home, cwd } = {}) {
  try {
    need(plain(result));
    const descriptor = Object.getOwnPropertyDescriptor(result, 'config');
    need(descriptor && Object.hasOwn(descriptor, 'value') && plain(descriptor.value));
    // Canonicalize first so accessors, non-JSON values and excessive input fail
    // before any policy field is inspected. No configuration text is retained.
    const configText = canonical(descriptor.value), config = JSON.parse(configText);
    need(home && /^[a-f0-9]{12}$/.test(home.id || '') && path.isAbsolute(home.path || '') &&
      /^\d+:\d+$/.test(home.identity || '') && home.credentialStore === 'file' && path.isAbsolute(cwd || ''));
    keys(config, new Set([...TEXT_FIELDS, ...NUMBER_FIELDS, ...BOOLEAN_FIELDS, ...EMPTY_FIELDS, ...SPECIAL_FIELDS]));
    for (const key of TEXT_FIELDS) need(nullable(config[key], text));
    for (const key of NUMBER_FIELDS) need(nullable(config[key], integer));
    for (const key of BOOLEAN_FIELDS) need(nullable(config[key], boolean));
    for (const key of EMPTY_FIELDS) need(EMPTY_MAP_FIELDS.has(key) ? empty(config[key]) : config[key] == null);
    need(config.allow_symlinked_codex_home == null || config.allow_symlinked_codex_home === false);
    need(config.cli_auth_credentials_store === 'file');
    need(config.sqlite_home == null || config.sqlite_home === home.path);
    need(config.chatgpt_base_url === 'https://chatgpt.com/backend-api/');
    need(config.approval_policy == null || config.approval_policy === 'on-request');
    need(config.approvals_reviewer == null || config.approvals_reviewer === 'user');
    need(config.sandbox_mode == null || config.sandbox_mode === 'workspace-write');
    need(['auto', 'file'].includes(config.mcp_oauth_credentials_store));
    keys(config.analytics, new Set(['enabled'])); need(config.analytics.enabled === false);
    if (!empty(config.feedback)) { keys(config.feedback, new Set(['enabled'])); need(config.feedback.enabled === false); }
    if (!empty(config.history)) {
      keys(config.history, new Set(['persistence', 'max_bytes']));
      need(['save-all', 'none'].includes(config.history.persistence) && nullable(config.history.max_bytes, integer));
    }
    need(config.project_doc_fallback_filenames == null || Array.isArray(config.project_doc_fallback_filenames) && config.project_doc_fallback_filenames.length === 0);
    need(config.project_root_markers == null || Array.isArray(config.project_root_markers) &&
      config.project_root_markers.length <= 8 && config.project_root_markers.every(value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(value)));
    if (!empty(config.projects)) {
      need(plain(config.projects));
      for (const [directory, project] of Object.entries(config.projects)) {
        need(path.isAbsolute(directory)); keys(project, new Set(['trust_level']));
        need(['trusted', 'untrusted'].includes(project.trust_level));
      }
    }
    assertProvider(config); assertShell(config); assertMcp(config, normalizeMcpServers(mcpServers));
    return { identity: crypto.createHash('sha256').update(canonical({ config: JSON.parse(configText), cwd,
      home: { id: home.id, path: home.path, identity: home.identity, credentialStore: home.credentialStore } })).digest('hex') };
  } catch (_) { throw failure(); }
}

module.exports = { assertPlanConfig };
