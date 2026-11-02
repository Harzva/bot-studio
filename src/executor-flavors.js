'use strict';
// M4 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：对齐上游 acp-flavor——执行框架差异=声明式钩子表。
//
// 纪律（照抄上游 acp-flavor.ts 的规则）：
// 1. 缺省钩子 = 执行器/协议默认行为；不登记就没有差异。
// 2. 仅为观察到的具体执行器版本登记钩子，并在 version 里注明观察依据。
// 3. 匹配必须精确（adapterId 必配、transport 可选收窄）：选错 flavor 会误判会话丢失
//    并导致替换 provider 会话，宁缺勿猜。
// 4. 钩子只做防御性判定（会话是否丢失、失败文案、空回复定性），不做权限或执行决策。
//
// 上游参照：nightly-labs/openbot src/backend/acp-flavor.ts
//   "an absent hook is the protocol's own behavior. Add a hook only for an observed agent version."

const HOOK_NAMES = Object.freeze(['sessionNotFound', 'turnFailure', 'emptyAnswerFailure']);
const flavors = [];

function fail(message, code) { throw Object.assign(new Error(message), { code }); }

/** 登记一个执行器 flavor。entry: { name, adapterId, transport?, version, hooks } */
function defineExecutorFlavor(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('flavor 定义必须是对象', 'INVALID_FLAVOR');
  const { name, adapterId, transport, version, hooks } = entry;
  if (typeof name !== 'string' || !name.trim() || name.length > 120) fail('flavor 名无效', 'INVALID_FLAVOR');
  if (typeof adapterId !== 'string' || !adapterId.trim() || adapterId.length > 160) fail('flavor adapterId 无效', 'INVALID_FLAVOR');
  if (transport !== undefined && transport !== null && typeof transport !== 'string') fail('flavor transport 无效', 'INVALID_FLAVOR');
  if (typeof version !== 'string' || !version.trim() || version.length > 400) fail('flavor 必须注明观察到的版本依据', 'INVALID_FLAVOR');
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) fail('flavor hooks 必须是对象', 'INVALID_FLAVOR');
  for (const key of Object.keys(hooks)) {
    if (!HOOK_NAMES.includes(key)) fail(`未知钩子 ${key}；可用：${HOOK_NAMES.join('/')}`, 'INVALID_FLAVOR');
    if (typeof hooks[key] !== 'function') fail(`钩子 ${key} 必须是函数`, 'INVALID_FLAVOR');
  }
  if (flavors.some(existing => existing.name === name)) fail('同名 flavor 不得重复登记', 'INVALID_FLAVOR');
  const flavor = { name, adapterId: adapterId.trim(), transport: transport || null, version, hooks: { ...hooks } };
  flavors.push(flavor);
  return flavor;
}

/** 按 descriptor（含 adapterId/transport）精确匹配；匹配不到返回 null（=默认行为）。 */
function flavorFor(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') return null;
  const adapterId = String(descriptor.adapterId || '');
  const transport = String(descriptor.transport || '');
  return flavors.find(flavor => flavor.adapterId === adapterId &&
    (flavor.transport === null || flavor.transport === transport)) || null;
}

/**
 * 失败文案：flavor 可把原始错误转成用户可读且脱敏的说明。
 * 返回 null/空时回落到 detail（默认行为）。
 */
function turnFailureMessage(flavor, error, detail, model) {
  if (flavor && typeof flavor.hooks.turnFailure === 'function') {
    const custom = flavor.hooks.turnFailure(error, detail, model);
    if (typeof custom === 'string' && custom.trim()) return custom.trim();
  }
  return detail || String((error && error.message) || '执行器未提供失败说明');
}

/**
 * 会话是否丢失：返回 true/false（flavor 明确判定）或 null（未判定）。
 * 未判定时调用方不得据此替换 provider 会话（上游 -32002 纪律）。
 */
function sessionLost(flavor, error, sessionId) {
  if (flavor && typeof flavor.hooks.sessionNotFound === 'function') {
    const verdict = flavor.hooks.sessionNotFound(error, sessionId);
    if (verdict === true || verdict === false) return verdict;
  }
  return null;
}

/**
 * 空回复定性：返回说明文案（=空回复算失败）或 null（=空回复按成功处理，上游缺省）。
 */
function emptyAnswerFailure(flavor, reasoned) {
  if (flavor && typeof flavor.hooks.emptyAnswerFailure === 'function') {
    const verdict = flavor.hooks.emptyAnswerFailure(reasoned === true);
    if (typeof verdict === 'string' && verdict.trim()) return verdict.trim();
  }
  return null;
}

function listExecutorFlavors() { return flavors.map(flavor => ({ ...flavor, hooks: { ...flavor.hooks } })); }

module.exports = { defineExecutorFlavor, flavorFor, turnFailureMessage, sessionLost, emptyAnswerFailure, listExecutorFlavors, HOOK_NAMES };
