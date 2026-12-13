'use strict';

const { randomUUID } = require('node:crypto');
const { validBotId } = require('./persistence');

// One existing managed contribution, with no path, arguments or contribution
// chosen by the renderer. A binding gates this workbench entry; the ordinary
// plugin approval and release/scope checks still apply to every execution.
const PLUGIN_ID = 'algorithm-lab';
const CONTRIBUTION_ID = 'algorithm.status';
const FIELD = 'workbenchLocalTool';
const EMPTY = Object.freeze({ revision: 0, bindingId: null, pinned: false });
const fail = (code, message) => Object.assign(new Error(message), { code });

function settings(bot) {
  const v = bot?.[FIELD];
  if (v === undefined) return EMPTY;
  if (!v || !Number.isSafeInteger(v.revision) || v.revision < 1 || typeof v.pinned !== 'boolean' ||
      (v.bindingId === null ? v.pinned : !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v.bindingId || ''))) {
    throw fail('WORKBENCH_TOOL_STATE', '请先核查工作台本地工具的设置。');
  }
  return v;
}

function protectWorkbenchLocalTool(incoming, current) {
  const oldBots = new Map(current.bots.map(bot => [bot.id, bot]));
  return { ...incoming, bots: incoming.bots.map(bot => {
    const row = { ...bot }, previous = oldBots.get(bot.id)?.[FIELD];
    if (previous === undefined) delete row[FIELD];
    else row[FIELD] = { ...previous };
    return row;
  }) };
}

function createWorkbenchLocalTool({ getState, commitState, assertAllowed, getManager, readStatus }) {
  function botFor(state, botId) {
    if (!validBotId(botId)) throw fail('WORKBENCH_TOOL_BOT', 'Bot 标识无效。');
    const matches = state.bots.filter(bot => bot?.id === botId);
    if (matches.length !== 1) throw fail('WORKBENCH_TOOL_BOT', '找不到此 Bot。');
    return matches[0];
  }
  function assertUnreferenced(pluginId) {
    if (pluginId === PLUGIN_ID && getState().bots.some(bot => settings(bot).bindingId !== null)) {
      throw fail('DESKTOP_PLUGIN_REFERENCED', '仍有 Bot 绑定此插件。请先在各 Bot 的工作台解除绑定。');
    }
  }
  function view(bot) {
    const { revision, bindingId, pinned } = settings(bot);
    const plugin = getManager()?.status(PLUGIN_ID);
    return { botId: bot.id, revision, bound: bindingId !== null, pinned, installed: plugin?.installed === true,
      ready: plugin?.enabled === true && !plugin.changing, version: plugin?.version || null };
  }
  async function request(input) {
    const { botId, action, expectedRevision } = input || {};
    if (!['list', 'bind', 'pin', 'unpin', 'unbind', 'read'].includes(action) ||
        Object.keys(input || {}).some(key => !['botId', 'action', 'expectedRevision'].includes(key)))
      throw fail('WORKBENCH_TOOL_ACTION', '本地工具操作无效。');
    assertAllowed(botId);
    const state = getState(), bot = botFor(state, botId), current = settings(bot);
    if (action === 'list') return view(bot);
    if (current.revision !== expectedRevision) throw fail('STALE_REVISION', '工作台入口已改变，请刷新。');
    if (action === 'read') {
      if (!current.bindingId || !current.pinned) throw fail('WORKBENCH_TOOL_UNBOUND', '请先固定此工作台入口。');
      const guard = () => {
        assertAllowed(botId);
        const latest = botFor(getState(), botId);
        if (latest.createdAt !== bot.createdAt || settings(latest).bindingId !== current.bindingId)
          throw fail('WORKBENCH_TOOL_UNBOUND', '此工作台入口已解除绑定。');
      };
      const result = await readStatus({ botId, guard });
      guard();
      return { ...view(botFor(getState(), botId)), result };
    }
    if (current.revision >= Number.MAX_SAFE_INTEGER) throw fail('WORKBENCH_TOOL_STATE', '工作台入口版本已用完。');
    let next = { ...current, revision: current.revision + 1 };
    if (action === 'bind') {
      if (current.bindingId) throw fail('WORKBENCH_TOOL_ACTION', '此工作台入口已经绑定。');
      // A disabled/uninstalling worker cannot gain a new live reference. Keep
      // this synchronous through commit so removal cannot interleave here.
      if (!view(bot).ready) throw fail('WORKBENCH_TOOL_DISABLED', '请先安装并启用 Algorithm Lab 插件。');
      getManager().service.binding(PLUGIN_ID);
      next = { ...next, bindingId: randomUUID(), pinned: true };
    } else {
      if (!current.bindingId) throw fail('WORKBENCH_TOOL_UNBOUND', '此工作台入口尚未绑定。');
      if (action === 'unbind') next = { ...next, bindingId: null, pinned: false };
      else next.pinned = action === 'pin';
    }
    const updated = { ...bot, [FIELD]: next };
    const saved = commitState({ ...state, bots: state.bots.map(row => row === bot ? updated : row) });
    if (saved?.ok !== true) throw fail('WORKBENCH_TOOL_SAVE', '工作台入口未保存。');
    return view(updated);
  }
  return Object.freeze({ request, assertUnreferenced });
}

module.exports = { createWorkbenchLocalTool, protectWorkbenchLocalTool, PLUGIN_ID, CONTRIBUTION_ID };
