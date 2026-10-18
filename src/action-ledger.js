'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJson, validBotId } = require('./persistence');

const ACTIONS = ['click', 'type', 'key', 'scroll'];
const FINAL = ['done', 'stopped', 'failed', 'canceled', 'needs-review', 'interrupted'];
const STATES = ['reserved', 'applied', 'not-applied', 'unknown'];
const MAX_TASKS = 5000;
const MAX_RESERVATIONS = 1000;
const copy = value => JSON.parse(JSON.stringify(value));
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
function fail(message, code = 'BAD_ACTION_CONTRACT') { throw Object.assign(new Error(message), { code }); }
function fields(value, allowed, label) {
  if (!plain(value) || Object.keys(value).some(key => !allowed.includes(key))) fail(label + '包含无效字段');
}
function text(value, label, max = 160) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(label + '无效');
  return value;
}
function id(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value)) fail(label + '无效');
  return value;
}
function screenId(value) { if (!validBotId(value)) fail('屏幕所属 Bot 无效'); return value; }

// Origin is supplied by the host, never inferred for an old record. Keeping
// these fields optional lets v0.0.6 ledgers retain their original unknowns.
function executionOrigin(value) {
  const origin = {};
  for (const key of ['hostId', 'screenDriverId']) if (value[key] !== undefined) origin[key] = id(value[key], key);
  if (Object.hasOwn(origin, 'hostId') !== Object.hasOwn(origin, 'screenDriverId')) fail('执行主机和屏幕后端必须一并固定', 'BAD_EXECUTION_LINEAGE');
  return origin;
}
function assertExecutionOrigin(task, input) {
  const expected = executionOrigin(task), supplied = executionOrigin(input);
  for (const key of Object.keys(supplied)) if (supplied[key] !== expected[key]) {
    fail('执行主机或屏幕后端与原任务不一致；请核查原任务，不能自动换位置执行', 'ACTION_EXECUTION_SCOPE_DENIED');
  }
  return expected;
}
function reservationLineage(task, input) {
  const lineage = assertExecutionOrigin(task, input);
  for (const key of ['screenId', 'approvalId']) if (input[key] !== undefined) lineage[key] = id(input[key], key);
  for (const key of ['generation', 'inputRevision']) if (input[key] !== undefined) {
    if (!Number.isSafeInteger(input[key]) || input[key] < 0) fail('动作责任序号无效', 'BAD_EXECUTION_LINEAGE');
    lineage[key] = input[key];
  }
  return lineage;
}

/** Only host/user configuration can enter here. Tool arguments are never contracts. */
function normalizeContract(explicit, { botId } = {}) {
  if (botId !== undefined) screenId(botId);
  if (explicit === undefined) return { version: 1, rules: [], postconditions: [] };
  fields(explicit, ['version', 'rules', 'postconditions'], '动作约束');
  if (explicit.version !== undefined && explicit.version !== 1) fail('不支持的动作约束版本');
  const inputRules = explicit.rules === undefined ? [] : explicit.rules;
  const inputChecks = explicit.postconditions === undefined ? [] : explicit.postconditions;
  if (!Array.isArray(inputRules) || inputRules.length > 20 || !Array.isArray(inputChecks) || inputChecks.length > 20) fail('动作约束数量无效');
  const seen = new Set();
  const rules = inputRules.map(rule => {
    fields(rule, ['screenBotId', 'limits'], '动作上限');
    const target = screenId(rule.screenBotId === undefined ? botId : rule.screenBotId);
    if (seen.has(target)) fail('同一屏幕的动作上限不能重复声明');
    seen.add(target);
    fields(rule.limits, ACTIONS, '动作次数');
    if (!Object.keys(rule.limits).length) fail('动作上限不能为空');
    const limits = {};
    for (const type of ACTIONS) if (Object.hasOwn(rule.limits, type)) {
      const n = rule.limits[type];
      if (!Number.isSafeInteger(n) || n < 0 || n > 100) fail('动作次数必须是 0 到 100 的整数');
      limits[type] = n;
    }
    return { screenBotId: target, limits };
  }).sort((a, b) => a.screenBotId.localeCompare(b.screenBotId));
  const postconditions = inputChecks.map(check => {
    const target = screenId(check && check.screenBotId === undefined ? botId : check && check.screenBotId);
    if (check && check.kind === 'text-includes') {
      fields(check, ['screenBotId', 'kind', 'text'], '页面文字条件');
      return { screenBotId: target, kind: check.kind, text: text(check.text, '预期页面文字', 200) };
    }
    if (check && check.kind === 'attribute-equals') {
      fields(check, ['screenBotId', 'kind', 'selector', 'attribute', 'expected'], '页面属性条件');
      const attribute = text(check.attribute, '页面属性', 80);
      if (!/^(?:data-[a-z0-9_-]+|aria-[a-z0-9_-]+|title)$/.test(attribute)) fail('不支持读取此页面属性');
      if (typeof check.expected !== 'string' || check.expected.length > 200) fail('预期页面属性值无效');
      return { screenBotId: target, kind: check.kind, selector: text(check.selector, '页面选择器', 200), attribute, expected: check.expected };
    }
    fail('不支持的业务后置条件');
  });
  return { version: 1, rules, postconditions };
}

function withoutQuotedMaterial(message, keepQuotes = false) {
  let clean = message.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`[^`\n]*(?:`|$)/g, ' ').replace(/^\s*>.*$/gm, ' ')
    .replace(/\[[^\]\n]*\]\(\s*https?:\/\/[^)\n]*\)/gi, ' ')
    .replace(/https?:\/\/[^\s<>"'“”「」，。；！？,;!?)]+/gi, ' ');
  if (!keepQuotes) clean = clean.replace(/[“「『][^”」』\n]*[”」』]/g, ' ').replace(/"[^"\n]*"|'[^'\n]*'/g, ' ');
  return clean;
}
function countNumber(value) {
  const numbers = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
    once: 1, twice: 2, one: 1, two: 2, three: 3, four: 4, five: 5 };
  const key = value.toLowerCase();
  if (Object.hasOwn(numbers, key)) return numbers[key];
  if (/^\d+$/.test(key)) return Number(key);
  const tens = key.match(/^([一二两三四五六七八九]?)十([一二三四五六七八九]?)$/);
  if (tens) return (tens[1] ? numbers[tens[1]] : 1) * 10 + (tens[2] ? numbers[tens[2]] : 0);
  if (key === '百' || key === '一百') return 100;
  return NaN;
}

function trustedMessageText(message) {
  let original = message;
  if (plain(message)) {
    if (message.role !== 'user' || typeof message.text !== 'string') fail('动作约束只能来自保存的用户消息');
    original = message.text;
  }
  if (typeof original !== 'string') fail('缺少用户消息');
  return original;
}

function derivePostconditions({ botId, message } = {}) {
  screenId(botId);
  const conditions = withoutQuotedMaterial(trustedMessageText(message), true);
  const quoted = [...conditions.matchAll(/[“「『][^”」』\n]*[”」』]|"[^"\n]*"|'[^'\n]*'/g)];
  const matches = [...conditions.matchAll(/确认(?:画面|页面)(?:上)?显示\s*(.{1,200}?)\s*(?:后|再)(?:结束|停止)/g)]
    .filter(match => !quoted.some(quote => match.index > quote.index && match.index < quote.index + quote[0].length));
  if (matches.length > 1) fail('有多个页面完成条件，请在对话中说明本轮需要核查的唯一完成条件', 'AMBIGUOUS_ACTION_CONTRACT');
  const postconditions = [];
  if (matches.length) {
    const expected = matches[0][1].replace(/^[“「『"']|[”」』"']$/g, '').trim();
    if (expected) postconditions.push({ screenBotId: botId, kind: 'text-includes', text: expected });
  }
  return normalizeContract({ postconditions }, { botId }).postconditions;
}

/**
 * Conservative convenience grammar for a persisted human message, not an LLM
 * interpretation: one explicit count per action type, outside quotes/code.
 * Multiple counted clauses of the same type are ambiguous and must be supplied
 * as a structured contract instead. An inferred finite task closes the other
 * input types; requesting another uncounted input type requires explicit config.
 * A count is a cap for this Bot's screen, not permission on any other resource.
 */
function deriveActionContract({ botId, message, explicit } = {}) {
  screenId(botId);
  if (explicit !== undefined) return normalizeContract(explicit, { botId });
  const original = trustedMessageText(message);
  const limits = {}, found = new Set(), requestedTypes = new Set(), uncountedTypes = new Set(), positiveCounts = new Set();
  const actionPattern = /双击|点击|单击|(?<!圆)点按|按下回车|按键|按下|回车|输入|键入|滚动|(?<!圆)点(?=[零一二两三四五六七八九十\d]+(?:次|下)|按钮|这个|那个|目标|提交|确认)|double[ -]?click|\bclick\b|\btype\b|\bpress\b|\bscroll\b/ig;
  const instructions = original.replace(/确认(?:画面|页面)(?:上)?显示\s*.{1,200}?\s*(?:后|再)(?:结束|停止)/g, ' ');
  for (const clause of withoutQuotedMaterial(instructions).split(/[，,。;；!?！？\n]|\b(?:and|then|but)\b|并且|然后|而且|以及|且/ig)) {
    const tokens = [...clause.matchAll(actionPattern)];
    tokens.forEach((match, index) => {
      const verb = match[0].toLowerCase();
      const prefix = clause.slice(index ? tokens[index - 1].index + tokens[index - 1][0].length : 0, match.index);
      const negatives = [...prefix.matchAll(/不要|不能|禁止|无需|不必|勿|别|\bdon['’]?t\b|\bdo not\b|\bnever\b|\bmust not\b|\bavoid\b/ig)];
      const negative = negatives.length > 0;
      const negativePrefix = negative ? prefix.slice(negatives[negatives.length - 1].index) : '';
      const segment = clause.slice(match.index + match[0].length, tokens[index + 1] ? tokens[index + 1].index : undefined);
      const double = /双击|double/.test(verb);
      const type = /击|点|click/.test(verb) ? 'click' : /输入|键入|type/.test(verb) ? 'type' : /滚动|scroll/.test(verb) ? 'scroll' : 'key';
      if (/[零一二两三四五六七八九十百千万\d]+\s*(?:或|或者|到|至|[-~])\s*[零一二两三四五六七八九十百千万\d]+\s*(?:次|下)/.test(segment) ||
          /\b(?:one|two|three|four|five|\d+)\s+(?:or|to)\s+(?:one|two|three|four|five|\d+)\s+times?\b/i.test(segment)) {
        fail('动作次数使用了范围或任选数量，请在对话中说明本轮各类操作的总次数上限', 'AMBIGUOUS_ACTION_CONTRACT');
      }
      const count = segment.match(/^.{0,80}?([零一二两三四五六七八九十百千万\d]+)\s*(?:次|下)/) ||
        segment.match(/^.{0,80}?\b(once|twice)\b/i) ||
        segment.match(/^.{0,80}?\b(one|two|three|four|five|\d+)\s+times?\b/i);
      const upperBound = negative && count && /超过|多于|\bmore than\b/i.test(segment);
      if (negative && !upperBound) {
        if (count || double || /[零一二两三四五六七八九十百千万\d]+\s*(?:次|下)|\bonce\b|\btwice\b/i.test(negativePrefix)) {
          fail('否定的次数要求不够明确，请在对话中说明本轮各类操作的总次数上限', 'AMBIGUOUS_ACTION_CONTRACT');
        }
        return;
      }
      requestedTypes.add(type);
      if (!count && !double) { uncountedTypes.add(type); return; }
      if ([...segment.matchAll(/(?:[零一二两三四五六七八九十百千万\d]+\s*(?:次|下)|\b(?:once|twice|(?:one|two|three|four|five|\d+)\s+times?)\b)/gi)].length > 1) {
        fail('同一动作有多个次数要求，请在对话中说明本轮各类操作的总次数上限', 'AMBIGUOUS_ACTION_CONTRACT');
      }
      const n = (count ? countNumber(count[1]) : 1) * (double ? 2 : 1);
      if (!Number.isSafeInteger(n) || n < 0 || n > 100) fail('用户指定的动作次数超出支持范围');
      if (!upperBound && positiveCounts.has(type)) fail('同类动作有多个次数要求，请在对话中说明本轮各类操作的总次数上限', 'AMBIGUOUS_ACTION_CONTRACT');
      if (!upperBound) positiveCounts.add(type);
      limits[type] = found.has(type) ? Math.min(limits[type], n) : n;
      found.add(type);
    });
  }
  if (found.size) {
    if (uncountedTypes.size || [...requestedTypes].some(type => !found.has(type))) fail('部分输入动作缺少明确次数，请在对话中说明本轮各类操作的总次数上限', 'AMBIGUOUS_ACTION_CONTRACT');
    for (const type of ACTIONS) if (!Object.hasOwn(limits, type)) limits[type] = 0;
  }
  const postconditions = derivePostconditions({ botId, message: original });
  return normalizeContract({ version: 1, rules: Object.keys(limits).length ? [{ screenBotId: botId, limits }] : [], postconditions }, { botId });
}

function actionRequest(action) {
  if (!plain(action) || !ACTIONS.includes(action.type)) fail('动作类型无效', 'BAD_ACTION_BUDGET_REQUEST');
  const target = screenId(action.screenBotId);
  const units = action.units === undefined ? 1 : action.units;
  if (!Number.isSafeInteger(units) || units < 1 || units > 100) fail('动作计费次数无效', 'BAD_ACTION_BUDGET_REQUEST');
  return { screenBotId: target, type: action.type, units };
}
function completionReceipt(value) {
  if (value === undefined) return undefined;
  if (!plain(value)) fail('完成检查回执无效');
  const safe = {};
  for (const key of ['status', 'source', 'code']) if (typeof value[key] === 'string') safe[key] = value[key].slice(0, 160);
  if (Number.isSafeInteger(value.checkedAt) && value.checkedAt >= 0) safe.checkedAt = value.checkedAt;
  if (Array.isArray(value.checks)) safe.checks = value.checks.slice(0, 20).map(check => {
    const out = {};
    if (!plain(check)) return out;
    for (const key of ['screenBotId', 'kind', 'status', 'source', 'code']) if (typeof check[key] === 'string') out[key] = check[key].slice(0, 160);
    if (typeof check.screenId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(check.screenId)) out.screenId = check.screenId;
    if (typeof check.matched === 'boolean') out.matched = check.matched;
    for (const key of ['checkedAt', 'generation', 'inputRevision']) if (Number.isSafeInteger(check[key]) && check[key] >= 0) out[key] = check[key];
    return out;
  });
  return safe;
}

/** Canonical, non-pruned authority. Audit history is only a projection of it. */
class ActionLedger {
  constructor(dir, options = {}) {
    this.file = path.join(dir, 'action-tasks.json');
    this.warning = '';
    this.locked = false;
    this._write = options.writeJson || writeJson;
    this._fingerprint = null;
    this.data = { version: 1, tasks: [] };
    if (!fs.existsSync(this.file)) {
      if (fs.existsSync(this.file + '.bak')) this._lock('动作账目缺失，不能使用较旧备份重新授予动作额度');
      return;
    }
    try {
      const bytes = fs.readFileSync(this.file, 'utf8');
      const loaded = JSON.parse(bytes);
      this._validate(loaded);
      this.data = loaded;
      this._fingerprint = crypto.createHash('sha256').update(bytes).digest('hex');
    } catch (_) { this._lock('动作账目无法完整验证，已停止输入；请核查存储和备份'); return; }
    const next = copy(this.data);
    let recovered = false;
    for (const task of next.tasks) {
      if (task.status === 'active') { task.status = 'interrupted'; task.updatedAt = Date.now(); recovered = true; }
      for (const reservation of task.reservations) if (reservation.state === 'reserved') {
        reservation.state = 'unknown'; reservation.updatedAt = Date.now(); recovered = true;
      }
    }
    if (recovered) {
      try { this._commit(next); } catch (_) { /* Locked; no action may run. */ }
    }
  }
  _lock(message) { this.locked = true; this.warning = message; }
  _ready() {
    if (!this.locked) {
      try {
        const actual = fs.existsSync(this.file) ? crypto.createHash('sha256').update(fs.readFileSync(this.file)).digest('hex') : null;
        if (actual !== this._fingerprint) this._lock('动作账目已被其他实例修改，已停止输入；请重新载入核查');
      } catch (_) { this._lock('动作账目无法重新验证，已停止输入'); }
    }
    if (this.locked) fail(this.warning || '动作账目不可用', 'ACTION_LEDGER_UNAVAILABLE');
  }
  _validate(data) {
    fields(data, ['version', 'tasks'], '动作账目');
    if (data.version !== 1 || !Array.isArray(data.tasks) || data.tasks.length > MAX_TASKS) fail('动作账目版本或容量无效');
    const taskIds = new Set(), sources = new Set(), reservations = new Set();
    for (const task of data.tasks) {
      fields(task, ['id', 'botId', 'sourceMessageId', 'runId', 'runIds', 'status', 'startedAt', 'updatedAt', 'contract', 'reservations', 'completion', 'hostId', 'screenDriverId'], '持久任务');
      id(task.id, '任务 ID'); screenId(task.botId); id(task.sourceMessageId, '用户消息 ID'); id(task.runId, '轮次 ID');
      executionOrigin(task);
      if (taskIds.has(task.id) || sources.has(task.botId + ':' + task.sourceMessageId)) fail('重复的动作任务');
      taskIds.add(task.id); sources.add(task.botId + ':' + task.sourceMessageId);
      if (!['active', ...FINAL].includes(task.status) || !Number.isSafeInteger(task.startedAt) || !Number.isSafeInteger(task.updatedAt)) fail('持久任务状态无效');
      if (!Array.isArray(task.runIds) || !task.runIds.length || task.runIds.length > 1000) fail('轮次关联无效');
      task.runIds.forEach(value => id(value, '轮次 ID'));
      if (!task.runIds.includes(task.runId)) fail('当前轮次关联无效');
      if (JSON.stringify(normalizeContract(task.contract, { botId: task.botId })) !== JSON.stringify(task.contract)) fail('持久动作约束无效');
      if (!Array.isArray(task.reservations) || task.reservations.length > MAX_RESERVATIONS) fail('持久动作记录无效');
      for (const reservation of task.reservations) {
        fields(reservation, ['id', 'screenBotId', 'type', 'units', 'runId', 'callId', 'state', 'createdAt', 'updatedAt', 'contradiction',
          'hostId', 'screenDriverId', 'screenId', 'generation', 'inputRevision', 'approvalId'], '动作预留');
        id(reservation.id, '动作预留 ID'); actionRequest(reservation); id(reservation.runId, '动作轮次 ID');
        const lineage = reservationLineage(task, reservation);
        if (Object.keys(lineage).some(key => lineage[key] !== reservation[key])) fail('动作预留缺少固定的执行归属', 'BAD_EXECUTION_LINEAGE');
        if (!task.runIds.includes(reservation.runId)) fail('动作不属于已登记的轮次');
        if (!STATES.includes(reservation.state) || !Number.isSafeInteger(reservation.createdAt) || !Number.isSafeInteger(reservation.updatedAt)) fail('动作预留状态无效');
        if (typeof reservation.callId !== 'string' || reservation.callId.length > 160) fail('动作调用关联无效');
        if (reservations.has(reservation.id)) fail('动作预留重复');
        reservations.add(reservation.id);
      }
      if (task.completion !== undefined && JSON.stringify(completionReceipt(task.completion)) !== JSON.stringify(task.completion)) fail('持久完成回执无效');
    }
  }
  _commit(next) {
    this._ready();
    try {
      this._write(this.file, next);
      this._fingerprint = crypto.createHash('sha256').update(fs.readFileSync(this.file)).digest('hex');
    }
    catch (_) { this._lock('动作账目保存失败，已停止输入；请核查本机存储'); fail(this.warning, 'ACTION_LEDGER_UNAVAILABLE'); }
    this.data = next;
  }
  _task(taskId) {
    const task = this.data.tasks.find(value => value.id === taskId);
    if (!task) fail('找不到动作任务', 'ACTION_TASK_NOT_FOUND');
    return task;
  }
  _spent(task, target, type) {
    return task.reservations.filter(item => item.screenBotId === target && item.type === type && item.state !== 'not-applied').reduce((n, item) => n + item.units, 0);
  }
  _public(task) {
    const out = copy(task);
    out.rules = copy(task.contract.rules);
    out.postconditions = copy(task.contract.postconditions);
    const resources = new Set([...task.contract.rules.map(rule => rule.screenBotId), ...task.reservations.map(item => item.screenBotId)]);
    out.spent = []; out.remaining = [];
    for (const target of resources) for (const type of ACTIONS) {
      const rule = task.contract.rules.find(value => value.screenBotId === target);
      const bounded = !!rule && Object.hasOwn(rule.limits, type);
      const spent = this._spent(task, target, type);
      if (spent) out.spent.push({ screenBotId: target, type, units: spent });
      if (bounded) out.remaining.push({ screenBotId: target, type, limit: rule.limits[type], spent, remaining: Math.max(0, rule.limits[type] - spent) });
    }
    out.hasUnknownEffects = task.reservations.some(item => ['unknown', 'reserved'].includes(item.state));
    return out;
  }
  open({ botId, sourceMessageId, runId, contract, resumeTaskId, hostId, screenDriverId } = {}) {
    this._ready(); screenId(botId); id(sourceMessageId, '用户消息 ID'); id(runId, '轮次 ID');
    const origin = executionOrigin({ hostId, screenDriverId });
    const existing = this.data.tasks.find(task => task.botId === botId && task.sourceMessageId === sourceMessageId);
    if (resumeTaskId !== undefined) {
      id(resumeTaskId, '待恢复任务 ID');
      if (!existing || existing.id !== resumeTaskId) fail('恢复任务与用户消息不匹配', 'ACTION_TASK_SCOPE_DENIED');
      if (!['interrupted', 'needs-review'].includes(existing.status)) fail('此任务不能恢复', 'TASK_ALREADY_PROCESSED');
      assertExecutionOrigin(existing, origin);
      if (existing.runIds.includes(runId)) fail('不能再次使用旧执行轮次', 'TASK_ALREADY_PROCESSED');
      if (contract !== undefined && JSON.stringify(normalizeContract(contract, { botId })) !== JSON.stringify(existing.contract)) fail('恢复不能变更原动作上限');
      if (existing.runIds.length >= 1000) fail('任务恢复次数达到上限', 'ACTION_LEDGER_CAPACITY');
      const next = copy(this.data), task = next.tasks.find(value => value.id === existing.id);
      task.status = 'active'; task.runId = runId; task.runIds.push(runId); task.updatedAt = Date.now();
      delete task.completion;
      this._commit(next); return this._public(task);
    }
    if (existing) fail('这条用户消息已有持久任务，不能重新授予动作额度；请核查原任务', ['interrupted', 'needs-review'].includes(existing.status) ? 'TASK_INTERRUPTED' : 'TASK_ALREADY_PROCESSED');
    if (this.data.tasks.length >= MAX_TASKS) fail('动作任务存储达到上限，请先核查与归档', 'ACTION_LEDGER_CAPACITY');
    const now = Date.now();
    const task = { id: 'action_' + crypto.randomUUID(), botId, sourceMessageId, runId, runIds: [runId], status: 'active', startedAt: now, updatedAt: now,
      contract: normalizeContract(contract, { botId }), reservations: [], ...origin };
    const next = copy(this.data); next.tasks.push(task); this._commit(next); return this._public(task);
  }
  preflight(taskId, action) {
    this._ready();
    const task = this._task(taskId), request = actionRequest(action);
    assertExecutionOrigin(task, action);
    if (task.status !== 'active') fail('动作任务已停止，不能继续输入', 'ACTION_TASK_NOT_ACTIVE');
    const rule = task.contract.rules.find(value => value.screenBotId === request.screenBotId);
    const bounded = !!rule && Object.hasOwn(rule.limits, request.type);
    // Sparse explicit rules close each declared action type across resources.
    // A type absent from ALL rules remains unbounded, but cannot be moved to an
    // unlisted screen to evade a cap imposed elsewhere.
    if (!bounded && task.contract.rules.some(value => Object.hasOwn(value.limits, request.type))) {
      fail('该屏幕没有这类动作的任务额度，不能改换目标绕过动作上限', 'ACTION_RESOURCE_NOT_ALLOWED');
    }
    const limit = bounded ? rule.limits[request.type] : null;
    const spent = this._spent(task, request.screenBotId, request.type);
    if (bounded && spent + request.units > limit) fail('已达到用户指定的动作次数上限；请核查结果，不要重复执行', 'ACTION_BUDGET_EXCEEDED');
    return { taskId, ...request, bounded, limit, spent, remaining: bounded ? Math.max(0, limit - spent) : null };
  }
  reserve(taskId, action) {
    const request = this.preflight(taskId, action);
    const current = this._task(taskId);
    const lineage = reservationLineage(current, action);
    if (current.reservations.length >= MAX_RESERVATIONS) fail('任务动作记录达到上限', 'ACTION_LEDGER_CAPACITY');
    if (action.runId !== undefined && action.runId !== current.runId) fail('动作来自旧执行轮次', 'ACTION_TASK_STALE_RUN');
    const now = Date.now();
    const reservation = { id: 'effect_' + crypto.randomUUID(), screenBotId: request.screenBotId, type: request.type, units: request.units,
      runId: current.runId, callId: typeof action.callId === 'string' ? action.callId.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 160) : '',
      state: 'reserved', createdAt: now, updatedAt: now, ...lineage };
    const next = copy(this.data), task = next.tasks.find(value => value.id === taskId);
    task.reservations.push(reservation); task.updatedAt = now; this._commit(next);
    return { taskId, ...copy(reservation) };
  }
  settle(taskId, reservationId, receipt) {
    this._ready();
    if (!plain(receipt) || !['applied', 'not-applied', 'unknown'].includes(receipt.state)) fail('动作结果回执无效', 'BAD_ACTION_RECEIPT');
    const current = this._task(taskId), previous = current.reservations.find(value => value.id === reservationId);
    if (!previous) fail('找不到动作预留', 'ACTION_RESERVATION_NOT_FOUND');
    let state = receipt.state;
    if (previous.state === 'applied') state = 'applied';
    if (previous.state === 'unknown' && state === 'not-applied') state = 'unknown';
    if (state === previous.state) return { taskId, ...copy(previous) };
    const next = copy(this.data), task = next.tasks.find(value => value.id === taskId), reservation = task.reservations.find(value => value.id === reservationId);
    if (previous.state === 'not-applied' && state !== 'not-applied') {
      reservation.contradiction = true;
      task.status = 'needs-review';
    }
    reservation.state = state; reservation.updatedAt = Date.now(); task.updatedAt = reservation.updatedAt;
    this._commit(next); return { taskId, ...copy(reservation) };
  }
  finish(taskId, { status = 'done', completion } = {}) {
    this._ready(); this._task(taskId);
    if (!FINAL.includes(status)) fail('动作任务结束状态无效');
    const next = copy(this.data), task = next.tasks.find(value => value.id === taskId);
    task.status = status; task.updatedAt = Date.now();
    for (const reservation of task.reservations) if (reservation.state === 'reserved') { reservation.state = 'unknown'; reservation.updatedAt = task.updatedAt; }
    if (completion !== undefined) task.completion = completionReceipt(completion);
    this._commit(next); return this._public(task);
  }
  inspect(taskId) { const task = this.data.tasks.find(value => value.id === taskId); return task ? this._public(task) : null; }
  list({ botId } = {}) { return this.data.tasks.filter(task => !botId || task.botId === botId).map(task => this._public(task)).sort((a, b) => b.updatedAt - a.updatedAt); }
}

module.exports = { ActionLedger, normalizeContract, deriveActionContract, derivePostconditions };
