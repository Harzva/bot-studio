'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { validBotId, writeJson } = require('./persistence');
const { RISK, checkAbort, failure } = require('./tools');

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const requestId = { type: 'string', minLength: 36, maxLength: 36 };
const actionProperties = {
  requestId,
  workbenchRevision: { type: 'string', minLength: 64, maxLength: 64 },
  panelId: { type: 'string', minLength: 1, maxLength: 257 },
  actionId: { type: 'string', minLength: 1, maxLength: 128 },
  arguments: { type: 'object' },
};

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

function sharedDshWorkbenchTools(workbench) {
  if (!workbench) return [];
  const tool = (name, title, desc, properties, run) => ({
    name, title, desc, risk: RISK.safe,
    params: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }, run,
  });
  const { arguments: _args, ...actionFields } = actionProperties;
  // The invocation only admits a request. The desktop still confirms the exact
  // DSH effect, and the turn's scope is checked again before the plugin acts.
  return [
    tool('dsh_workbench_list', '读取共享 DSH 工作台', '读取当前 Bot 已绑定提供者的动作、参数 schema 与修订。', {},
      async () => ({ workbench: await workbench.list() })),
    tool('dsh_workbench_invoke', '请求执行共享 DSH 动作',
      '提交已绑定工作台的指定动作，将动作参数对象编码为 argumentsJson。保存小写 UUID v4 requestId。桌面会确认，accepted 后查询原 ID。',
      { ...actionFields, argumentsJson: { type: 'string', minLength: 2, maxLength: 16384 } },
      async ({ argumentsJson, ...input }) => {
        let args;
        try { args = JSON.parse(argumentsJson); }
        catch (_) { throw failure('argumentsJson 必须是 JSON 对象。', 'INVALID_ARGUMENT'); }
        return { receipt: await workbench.invoke({ ...input, arguments: args }) };
      }),
    tool('dsh_workbench_status', '查询共享 DSH 动作',
      '用同一 requestId 查状态，等待最多 6 秒。未知时保留原 ID。', { requestId },
      async ({ requestId: id }, _deps, context) => {
        const deadline = Date.now() + 6000;
        let receipt = await workbench.status(id);
        while (receipt.status === 'accepted' && Date.now() < deadline) {
          await delay(125, undefined, { signal: context.signal });
          receipt = await workbench.status(id);
        }
        return { receipt };
      }),
  ];
}

module.exports = { createSharedDshWorkbench, sharedDshWorkbenchTools };
