'use strict';

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { validBotId } = require('./persistence');
const agentDriver = require('./agent-driver');
const { resolveDshNodeExecutable } = require('./dsh-module');
const { createDshStartupReadiness } = require('./dsh-startup-readiness');

function freeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}

// Compare both lexical and real ancestor identities, including when the final
// scratch directory does not exist yet. A readiness fixture must never contain
// or alias the business profile tree.
function resolvedOwnedPath(value) {
  const suffix = [];
  let current = value;
  for (;;) {
    try { return path.join(fs.realpathSync(current), ...suffix); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}
function overlaps(a, b) {
  const within = (root, child) => {
    const rel = path.relative(root, child);
    return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
  };
  return within(a,b) || within(b,a);
}
function assertStartupRoot(root, scratch) {
  if (typeof scratch !== 'string' || !path.isAbsolute(scratch) || path.resolve(scratch) !== scratch ||
      overlaps(root,scratch) || overlaps(resolvedOwnedPath(root),resolvedOwnedPath(scratch))) {
    throw Object.assign(new Error('DSH startup scratch must be separate from Bot profiles'), { code: 'DSH_HOST_INVALID' });
  }
}

/** Bind execution to one trusted host's private data root and reviewed catalog. */
function createDshHost({ rootDir, pluginCatalog = [], getPluginCatalog, runtimeModule = '@openbot/bot-agent-runtime', runAgentTools = agentDriver.runAgentTools, startupWarmupRoot } = {}) {
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir) || [os.homedir(), path.parse(rootDir).root].includes(path.resolve(rootDir))) {
    throw Object.assign(new Error('DSH 宿主需要独立的绝对运行目录'), { code: 'DSH_RUNTIME_HOME_REQUIRED' });
  }
  if (getPluginCatalog !== undefined && typeof getPluginCatalog !== 'function' || !Array.isArray(pluginCatalog) || typeof runtimeModule !== 'string' || !runtimeModule || typeof runAgentTools !== 'function') {
    throw Object.assign(new Error('DSH 宿主配置无效'), { code: 'DSH_HOST_INVALID' });
  }
  const catalog = freeze(structuredClone(pluginCatalog));
  const root = path.resolve(rootDir);
  if (startupWarmupRoot !== undefined) assertStartupRoot(root, startupWarmupRoot);
  const warmup = startupWarmupRoot === undefined ? null : createDshStartupReadiness({ scratchRoot: startupWarmupRoot, runtimeModule });
  return Object.freeze({ rootDir: root,
    startStartupWarmup() { return warmup?.start(); },
    cancelStartupWarmup() { warmup?.cancel('DSH_WARMUP_CANCELED'); },
    closeStartupWarmup() { return warmup?.close(); },
    startupReadiness() { return warmup?.status() ?? { status: 'disabled', externalModelCalls: 0 }; },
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
      if (isDsh) warmup?.cancel('DSH_BUSINESS_TASK_STARTED');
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
