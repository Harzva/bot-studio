'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { validBotId, writeJson } = require('./persistence');
const { checkAbort, failure } = require('./tools');
const { actionProperties } = require('./dsh-workbench-tools');

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function createSharedDshWorkbench({ file, getConsumer, getProvider, listProviders, supportsAgentTools, getBridge, assertOpen, beforeSave }) {
  function bindings() {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 256 * 1024) throw new Error('Invalid file');
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (value?.version !== 1 || !value.bindings || Object.getPrototypeOf(value.bindings) !== Object.prototype ||
          Object.entries(value.bindings).some(([botId, row]) => !validBotId(botId) || !validBotId(row?.providerBotId) ||
            typeof row.id !== 'string' || !uuid.test(row.id))) throw new Error('Invalid binding');
      return value.bindings;
    } catch (error) {
      if (error?.code === 'ENOENT' && !fs.existsSync(file + '.bak')) return {};
      throw failure('无法核验共享工作台绑定。', 'DSH2AGENT_BINDING_UNAVAILABLE');
    }
  }

  function consumer(botId) {
    assertOpen();
    const bot = validBotId(botId) && getConsumer(botId);
    if (!bot || bot.id !== botId) throw failure('当前 Bot 无法使用本机共享工作台。', 'DSH2AGENT_SCOPE_DENIED');
    return bot;
  }

  function catalog(botId) {
    const bot = consumer(botId);
    return { providerBotId: bindings()[bot.id]?.providerBotId ?? null,
      providers: listProviders().filter(provider => provider.botId !== bot.id), agentTools: supportsAgentTools(bot) };
  }

  function bind(botId, providerBotId) {
    const bot = consumer(botId);
    if (providerBotId !== null && (!validBotId(providerBotId) || providerBotId === bot.id || !getProvider(providerBotId))) {
      throw failure('请选择另一个本机 DSH Bot。', 'DSH2AGENT_SCOPE_DENIED');
    }
    const next = bindings();
    if ((next[bot.id]?.providerBotId ?? null) !== providerBotId) {
      if (providerBotId === null) delete next[bot.id];
      else next[bot.id] = { id: randomUUID(), providerBotId };
      beforeSave();
      writeJson(file, { version: 1, bindings: next });
    }
    return catalog(bot.id);
  }

  function connect(botId, { signal, guard, agent = false } = {}) {
    const bot = consumer(botId);
    const row = bindings()[bot.id];
    if (agent && (!row || !supportsAgentTools(bot))) return null;
    if (!row) throw failure('请先选择 DSH 工作台提供者。', 'DSH2AGENT_BINDING_REQUIRED');

    const check = () => {
      checkAbort(signal);
      const allowed = guard?.();
      if (allowed && typeof allowed.then === 'function') Promise.resolve(allowed).catch(() => {});
      if (allowed === false || (allowed && typeof allowed.then === 'function')) {
        throw failure('当前 Agent 回合的工作台权限不可用。', 'DSH2AGENT_SCOPE_DENIED');
      }
      const current = consumer(bot.id);
      const live = bindings()[current.id];
      if (live?.id !== row.id || live.providerBotId !== row.providerBotId ||
          !getProvider(row.providerBotId) || (agent && !supportsAgentTools(current))) {
        throw failure('共享工作台授权已变化。', 'DSH2AGENT_SCOPE_DENIED');
      }
    };
    const scope = { consumerBotId: bot.id, providerBotId: row.providerBotId, signal, guard: check };
    return {
      bindingId: row.id,
      async list() {
        check();
        const view = await getBridge().list(row.providerBotId);
        check();
        return view;
      },
      invoke(input) {
        check();
        if (!input || typeof input !== 'object' || Array.isArray(input) ||
            Object.keys(input).length !== Object.keys(actionProperties).length ||
            Object.keys(actionProperties).some(key => !Object.hasOwn(input, key))) {
          throw failure('工作台动作请求字段无效。', 'INVALID_ARGUMENT');
        }
        return getBridge().invoke({ ...input, botId: row.providerBotId }, scope);
      },
      status(id) {
        check();
        return getBridge().status(id, scope);
      },
    };
  }

  return { catalog, bind, connect };
}

module.exports = { createSharedDshWorkbench };
