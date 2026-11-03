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
  return result;
};
