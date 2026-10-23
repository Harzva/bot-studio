'use strict';

// These definitions are first-party host ports. The package never chooses the
// executing actor, scope, approval, data directory or continuation receipt.
const { TOOL_DEFINITIONS } = require('@rsi-bot/core');
const RSI_TOOL_NAMES = Object.freeze(TOOL_DEFINITIONS.map(tool => tool.function.name));
const TITLES = Object.freeze({ rsi_inspect: '查看本实例适应状态', rsi_adapt: '调整本实例工作方法',
  rsi_rollback: '恢复本实例工作方法', rsi_publish: '共享可复用工作方法', rsi_adopt: '采用共享工作方法' });

function createRsiTools({ RISK, failure }) {
  return TOOL_DEFINITIONS.map(({ function: definition }) => ({
    name: definition.name,
    title: TITLES[definition.name] || definition.name,
    desc: definition.description,
    risk: definition.name === 'rsi_inspect' ? RISK.safe : RISK.confirm,
    // The bound host rechecks self authority. Publish/adopt obtain approval
    // there with the exact material preview, rather than only model-supplied IDs.
    delegatedSettings: true,
    params: structuredClone(definition.parameters),
    run(args, deps, context) {
      if (typeof deps.rsiInvoke !== 'function') throw failure('当前执行宿主未接通本实例适应能力。', 'RSI_UNAVAILABLE');
      return deps.rsiInvoke(definition.name, args, context);
    }
  }));
}

module.exports = { RSI_TOOL_NAMES, createRsiTools };
