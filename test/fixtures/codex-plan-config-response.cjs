'use strict';

// A captured official config/read shape; only deterministic adversarial edits
// are applied here. Production validation never imports this test fixture.
module.exports = function configResponse(readCount, { multiAgentOverride } = {}) {
  const result = structuredClone(require('./chatgpt-plan-config.json'));
  const config = result.config, mode = process.env.FAKE_CONFIG_MODE;
  let multiAgent = true;
  for (const arg of process.argv.slice(2)) {
    if (arg === 'features.multi_agent=false') multiAgent = false;
    if (arg === 'features.multi_agent=true') multiAgent = true;
  }
  config.features.multi_agent = typeof multiAgentOverride === 'boolean' ? multiAgentOverride : multiAgent;
  config.sqlite_home = process.env.CODEX_HOME;
  config.mcp_servers = {};
  if (mode === 'unsafe-mcp') config.mcp_servers.unexpected = {
    command: '/usr/bin/true', args: [], env_vars: ['ACCESS_TOKEN'], enabled: true, environment_id: 'local'
  };
  if (mode === 'changed-process' && process.env.ACCESS_TOKEN || mode === 'changed-attach' && readCount > 1) config.model = 'different-model';
  if (mode === 'invalid-shape') return { config: null };
  if (mode?.startsWith('goal-')) {
    for (const name of ['apps', 'plugins', 'remote_plugin', 'hooks', 'memories', 'multi_agent', 'multi_agent_v2',
      'skill_mcp_dependency_install', 'shell_snapshot', 'shell_snapshot_v2']) {
      config.features[name] = !process.argv.some((arg, index) => arg === '--disable' && process.argv[index + 1] === name);
    }
    for (const name of ['openbot', 'openbot_mcp']) {
      config.mcp_servers[name] = {
        enabled: !process.argv.includes('mcp_servers.' + name + '={enabled=false,command="/usr/bin/false"}'),
      };
    }
    if (mode === 'goal-inherited' || mode === 'goal-new-server' || mode === 'goal-origin-trust-before-attach') {
      const disabled = process.argv.includes('mcp_servers.Inherited-tool_1.enabled=false');
      config.mcp_servers['Inherited-tool_1'] = { enabled: !disabled, url: 'http://127.0.0.1:1' };
      if (mode === 'goal-new-server' && disabled) config.mcp_servers.newServer = { enabled: true };
    }
    if (mode === 'goal-invalid-name') config.mcp_servers['invalid.dot'] = { enabled: true };
    if (mode === 'goal-too-many') {
      for (let index = 0; index < 33; index++) config.mcp_servers['inherited_' + index] = { enabled: true };
    }
    if (mode === 'goal-drift' && readCount > 1) config.mcp_servers.inherited = { enabled: true };
    if (mode === 'goal-invalid') delete config.mcp_servers;
    config.web_search = process.argv.includes('web_search="disabled"') ? 'disabled' : 'live';
    config.allow_login_shell = !process.argv.includes('allow_login_shell=false');
    config.analytics.enabled = !process.argv.includes('analytics.enabled=false');
    if (mode === 'goal-feature') config.features.apps = true;
    if (mode === 'goal-notify') config.notify = ['/usr/bin/true'];
    if (mode === 'goal-provider-drift' && readCount > 1) config.model = 'new-model';
    if (mode.startsWith('goal-origin-trust') || mode === 'goal-other-trust') {
      const origin = process.env.FAKE_GOAL_ORIGIN;
      config.projects = {};
      if (mode === 'goal-origin-trust-preexisting') config.projects[origin] = { trust_level: 'untrusted' };
      const shouldTrust = readCount > 1 || (mode === 'goal-origin-trust-before-attach' && config.mcp_servers['Inherited-tool_1'].enabled === false);
      if (shouldTrust) {
        const key = mode === 'goal-other-trust' ? '/unbound-synthetic-project' : origin;
        config.projects[key] = { trust_level: 'trusted' };
        if (mode === 'goal-origin-trust-extra') config.projects[key].effect = 'unapproved';
        if (mode === 'goal-origin-trust-model-drift') config.model_provider = 'different-provider';
      }
    }
  }
  return result;
};
