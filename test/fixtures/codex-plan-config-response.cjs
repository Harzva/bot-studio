'use strict';

// A captured official config/read shape; only deterministic adversarial edits
// are applied here. Production validation never imports this test fixture.
module.exports = function configResponse(readCount) {
  const result = structuredClone(require('./chatgpt-plan-config.json'));
  const config = result.config, mode = process.env.FAKE_CONFIG_MODE;
  config.sqlite_home = process.env.CODEX_HOME;
  config.mcp_servers = {};
  if (mode === 'unsafe-mcp') config.mcp_servers.unexpected = {
    command: '/usr/bin/true', args: [], env_vars: ['ACCESS_TOKEN'], enabled: true, environment_id: 'local'
  };
  if (mode === 'changed-process' && process.env.ACCESS_TOKEN || mode === 'changed-attach' && readCount > 1) config.model = 'different-model';
  if (mode === 'invalid-shape') return { config: null };
  return result;
};
