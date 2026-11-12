'use strict';

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { validBotId } = require('./persistence');
const agentDriver = require('./agent-driver');
const { resolveDshNodeExecutable } = require('./dsh-module');

function freeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}

/** Bind execution to one trusted host's private data root and reviewed catalog. */
function createDshHost({ rootDir, pluginCatalog = [], getPluginCatalog, runtimeModule = '@openbot/bot-agent-runtime', runAgentTools = agentDriver.runAgentTools } = {}) {
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir) || [os.homedir(), path.parse(rootDir).root].includes(path.resolve(rootDir))) {
    throw Object.assign(new Error('DSH 宿主需要独立的绝对运行目录'), { code: 'DSH_RUNTIME_HOME_REQUIRED' });
  }
  if (getPluginCatalog !== undefined && typeof getPluginCatalog !== 'function' || !Array.isArray(pluginCatalog) || typeof runtimeModule !== 'string' || !runtimeModule || typeof runAgentTools !== 'function') {
    throw Object.assign(new Error('DSH 宿主配置无效'), { code: 'DSH_HOST_INVALID' });
  }
  const catalog = freeze(structuredClone(pluginCatalog));
  const root = path.resolve(rootDir);
  return Object.freeze({ rootDir: root,
    assertAvailable(botId) {
      if (!validBotId(botId)) throw Object.assign(new Error('DSH Bot 身份无效'), { code: 'DSH_BOT_INVALID' });
      // Runtime 0.6.0 deliberately retains its empty lock after an uncertain
      // exit. It carries no PID proof: do not delete it or clone the workspace
      // just to bypass it. Fail before a new binding/task can be admitted.
      for (const name of ['run.lock', 'configure.lock']) {
        try { fs.lstatSync(path.join(root, botId, name)); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        throw Object.assign(new Error('DSH 仍保留执行或配置锁，尚不能确认旧运行已退出。请保留现场并核查原任务的执行结果；本轮不会自动切换执行器或重投任务。'),
          { code: 'DSH_RUNTIME_LOCKED' });
      }
      return true;
    },
    runAgentTools(options = {}, id) {
      const currentCatalog = getPluginCatalog === undefined ? catalog : freeze(structuredClone(getPluginCatalog()));
      if (!Array.isArray(currentCatalog)) throw Object.assign(new Error('受信插件目录无效'), { code: 'DSH_HOST_INVALID' });
      const isDsh = agentDriver.describeAgentDriver(id).id === 'dsh';
      if (!isDsh && options.dshPluginFlow !== undefined) {
        throw Object.assign(new Error('当前执行器不支持本轮 DSH 插件装配'), { code: 'DSH_PLUGIN_FLOW_UNAVAILABLE' });
      }
      const nodeExecutable = isDsh ? resolveDshNodeExecutable() : undefined;
      return runAgentTools({ ...options, dshRuntimeRoot: root, dshRuntimeModule: runtimeModule, dshPluginCatalog: currentCatalog,
        dshNodeExecutable: nodeExecutable }, id);
    },
  });
}

module.exports = { createDshHost };
