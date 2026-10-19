'use strict';

// OpenBot owns identity, policy, screens and durable records. Drivers only run
// one ephemeral task. Switching drivers never retries a failed task.
const pkg = require('../package.json');

function describeAgentDriver(id = process.env.OPENBOT_AGENT_ENGINE || 'dsh') {
  if (id === 'pi') return { id: 'pi', name: 'Pi Agent', version: pkg.dependencies['@earendil-works/pi-agent-core'], adapterVersion: '0.1.0', updatePolicy: 'verified-release' };
  if (id === 'legacy') return { id: 'legacy', name: 'OpenBot tool loop', version: pkg.version, adapterVersion: '0.1.0', updatePolicy: 'verified-release' };
  if (id === 'dsh') return { id: 'dsh', name: 'DeepSeek Harness BOT runtime', version: require('./dsh-agent').DSH_VERSION, adapterVersion: '0.6.0', updatePolicy: 'verified-release' };
  throw Object.assign(new Error('未知的 Agent 执行内核：' + String(id)), { code: 'UNKNOWN_AGENT_ENGINE' });
}

async function runAgentTools(options, id) {
  const driver = describeAgentDriver(id);
  const run = driver.id === 'pi' ? require('./pi-agent').runPiAgent
    : driver.id === 'dsh' ? require('./dsh-agent').runDshAgent : require('./tools').runToolLoop;
  const result = await run(options);
  return { ...result, engine: driver.id, engineVersion: driver.version, adapterVersion: driver.adapterVersion };
}

module.exports = { describeAgentDriver, runAgentTools };
