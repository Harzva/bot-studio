'use strict';

// Deterministic Fast-Path admission for channel events (Super 模式两级准入的程序层).
// 第一条命中的规则决定处置；无规则或未启用时一律放行——默认行为与旧版完全一致。
// 语义层（要不要真的响应）仍归 Bot 自己的策略提示词，这里只做确定性筛选。

const MAX_RULES = 50;
const ACTIONS = ['pass', 'ignore'];
const MATCH_FIELDS = ['chatId', 'chatType', 'senderId', 'textContains'];

function fail(code, message = '准入规则无效。') { throw Object.assign(new Error(message), { code }); }

function validateAdmission(input) {
  if (input === undefined) return { enabled: false, rules: [] };
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_ARGUMENT');
  if (Object.keys(input).some(k => !['enabled', 'rules'].includes(k))) fail('INVALID_ARGUMENT');
  const enabled = input.enabled === true;
  const rules = input.rules === undefined ? [] : input.rules;
  if (!Array.isArray(rules) || rules.length > MAX_RULES) fail('INVALID_ARGUMENT');
  const seen = new Set();
  const normalized = rules.map(rule => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) fail('INVALID_ARGUMENT');
    if (typeof rule.id !== 'string' || !rule.id.trim() || rule.id.length > 80 || seen.has(rule.id)) fail('INVALID_ARGUMENT');
    seen.add(rule.id);
    const match = rule.match ?? {};
    const keys = Object.keys(match);
    if (!keys.length || keys.some(k => !MATCH_FIELDS.includes(k))) fail('INVALID_ARGUMENT');
    for (const key of ['chatId', 'chatType', 'senderId']) {
      if (match[key] !== undefined && (typeof match[key] !== 'string' || !match[key].trim() || match[key].length > 160)) fail('INVALID_ARGUMENT');
    }
    if (match.textContains !== undefined && (typeof match.textContains !== 'string' || match.textContains.length > 200)) fail('INVALID_ARGUMENT');
    if (!ACTIONS.includes(rule.action)) fail('INVALID_ARGUMENT', '准入动作只能是 pass 或 ignore。');
    return { id: rule.id, action: rule.action, match: { ...match }, note: typeof rule.note === 'string' ? rule.note.slice(0, 200) : '' };
  });
  return { enabled, rules: normalized };
}

// snapshot: { chatId?, chatType?, senderId?, text? } — 缺失字段视为不匹配该条件。
function evaluateAdmission(admission, snapshot) {
  if (!admission?.enabled) return { action: 'pass', ruleId: null };
  const text = String(snapshot?.text || '');
  for (const rule of admission.rules) {
    const m = rule.match;
    if (m.chatId !== undefined && m.chatId !== snapshot?.chatId) continue;
    if (m.chatType !== undefined && m.chatType !== snapshot?.chatType) continue;
    if (m.senderId !== undefined && m.senderId !== snapshot?.senderId) continue;
    if (m.textContains !== undefined && !text.includes(m.textContains)) continue;
    return { action: rule.action, ruleId: rule.id };
  }
  return { action: 'pass', ruleId: null };
}

// 从飞书 im.message.receive_v1 事件提取匹配快照；解析失败按空值处理（不匹配文本条件）。
function snapshotFromFeishuEvent(event) {
  const message = event?.message ?? {};
  let text = '';
  try { text = String(JSON.parse(message.content ?? '{}').text ?? ''); } catch (_) {}
  return { chatId: message.chat_id, chatType: message.chat_type,
    senderId: event?.sender?.sender_id?.open_id, text };
}

module.exports = { validateAdmission, evaluateAdmission, snapshotFromFeishuEvent, MAX_RULES, ACTIONS, MATCH_FIELDS };
