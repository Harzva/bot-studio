'use strict';

const path = require('node:path');
const os = require('node:os');
const agentDriver = require('./agent-driver');
const { resolveDshNodeExecutable } = require('./dsh-module');

function freeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}

/** Bind execution to one trusted host's private data root and reviewed catalog. */
function createDshHost({ rootDir, pluginCatalog = [], runtimeModule = '@openbot/bot-agent-runtime', runAgentTools = agentDriver.runAgentTools } = {}) {
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir) || [os.homedir(), path.parse(rootDir).root].includes(path.resolve(rootDir))) {
    throw Object.assign(new Error('DSH 宿主需要独立的绝对运行目录'), { code: 'DSH_RUNTIME_HOME_REQUIRED' });
  }
  if (!Array.isArray(pluginCatalog) || typeof runtimeModule !== 'string' || !runtimeModule || typeof runAgentTools !== 'function') {
    throw Object.assign(new Error('DSH 宿主配置无效'), { code: 'DSH_HOST_INVALID' });
  }
  const catalog = freeze(structuredClone(pluginCatalog));
  const root = path.resolve(rootDir);
  return Object.freeze({ rootDir: root,
    runAgentTools(options = {}, id) {
      const nodeExecutable = agentDriver.describeAgentDriver(id).id === 'dsh' ? resolveDshNodeExecutable() : undefined;
      return runAgentTools({ ...options, dshRuntimeRoot: root, dshRuntimeModule: runtimeModule, dshPluginCatalog: catalog,
        dshNodeExecutable: nodeExecutable }, id);
    },
  });
}

module.exports = { createDshHost };
