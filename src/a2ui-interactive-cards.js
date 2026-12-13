'use strict';

const crypto = require('node:crypto');
const { validBotId } = require('./persistence');
const { redactSecrets } = require('./secret-redactor');

const A2UI_CARD_SCHEMA = 'openbot.a2ui-card/1';
const A2UI_CATALOG_ID = 'https://github.com/Harzva/A2Page/catalogs/page-v1';

const CARD_ARCHETYPES = Object.freeze(['approval', 'user_input', 'team_task_board']);
const APPROVAL_RISKS = Object.freeze(['low', 'medium', 'high', 'critical', 'read', 'confirm', 'danger']);
const TASK_BOARD_STATUSES = Object.freeze([
  'pending', 'queued', 'in_progress', 'running', 'blocked', 'completed', 'failed', 'cancelled', 'unknown',
]);

const INTERACTIVE_LIMITS = Object.freeze({
  maxIdChars: 160,
  maxTitleChars: 160,
  maxSummaryChars: 2000,
  maxQuestions: 32,
  maxOptionsPerQuestion: 32,
  maxTasks: 50,
  maxSurfaceTasks: 24,
  maxPayloadBytes: 16384,
  maxPayloadStringChars: 4096,
  maxPayloadDepth: 8,
  maxPayloadKeys: 64,
});

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MULTILINE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toJSON']);
const SECRET_KEY_RE = /(?:token|secret|password|passwd|apikey|api_key|authorization|credential|private_key|cookie|session_key)/i;

function fail(message, code = 'A2UI_CARD_INVALID') {
  return Object.assign(new Error(message), { code });
}

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertSafeId(value, label, maxLen = INTERACTIVE_LIMITS.maxIdChars, code = 'A2UI_CARD_INVALID') {
  if (typeof value !== 'string' || !value || value.length > maxLen || !SAFE_ID_RE.test(value) || UNSAFE_KEYS.has(value)) {
    throw fail(`无效的 ${label}`, code);
  }
  return value;
}

function assertOptionalBotId(botId, code = 'A2UI_CARD_INVALID') {
  if (botId === undefined || botId === null || botId === '') return undefined;
  if (!validBotId(botId)) throw fail('无效的 Bot 标识', code);
  return botId;
}

function sanitizeText(value, maxChars, { allowEmpty = false, multiline = false, label = '文本', code = 'A2UI_CARD_INVALID' } = {}) {
  if (value === undefined || value === null) {
    if (allowEmpty) return '';
    throw fail(`缺少${label}`, code);
  }
  if (typeof value !== 'string') throw fail(`${label}必须是字符串`, code);
  const ctrlRe = multiline ? MULTILINE_CONTROL_RE : CONTROL_CHAR_RE;
  if (ctrlRe.test(value)) throw fail(`${label}包含非法控制字符`, code);
  const trimmed = value.trim();
  if (!allowEmpty && !trimmed) throw fail(`${label}不能为空`, code);
  const redacted = redactSecrets(trimmed).text;
  if (redacted.length > maxChars) {
    throw fail(`${label}超出长度限制（最多 ${maxChars} 字符）`, code);
  }
  return redacted;
}

function buildTextComponent(id, text, variant = 'body') {
  return {
    id,
    component: 'Text',
    text: text.slice(0, 2000),
    ...(variant === 'caption' ? { variant: 'caption' } : {}),
  };
}

function wrapSurface(components, dataModel = {}) {
  return {
    version: '1.0',
    createSurface: {
      surfaceId: 'page',
      catalogId: A2UI_CATALOG_ID,
      components,
      dataModel,
    },
  };
}

function buildApprovalCard(input) {
  if (!isPlainRecord(input)) throw fail('审批卡片配置必须是纯对象');
  const requestId = assertSafeId(input.requestId, 'requestId', 128);
  const toolName = sanitizeText(input.toolName, 128, { label: '工具名称' });
  const title = input.title === undefined
    ? sanitizeText(`操作确认 · ${toolName}`, INTERACTIVE_LIMITS.maxTitleChars, { label: '标题' })
    : sanitizeText(input.title, INTERACTIVE_LIMITS.maxTitleChars, { label: '标题' });
  const risk = input.risk === undefined ? 'confirm' : input.risk;
  if (typeof risk !== 'string' || !APPROVAL_RISKS.includes(risk)) {
    throw fail('无效的风险等级');
  }
  const summary = sanitizeText(input.summary ?? '', INTERACTIVE_LIMITS.maxSummaryChars, {
    allowEmpty: true,
    multiline: true,
    label: '操作摘要',
  });
  const botId = assertOptionalBotId(input.botId);
  const cardId = `approval:${requestId}`;

  const riskLabelMap = {
    low: '低风险',
    medium: '中风险',
    high: '高风险',
    critical: '极高风险',
    read: '只读操作',
    confirm: '需单次确认',
    danger: '高危操作',
  };
  const components = [
    { id: 'root', component: 'Column', children: ['card'] },
    { id: 'card', component: 'Card', child: 'body' },
    {
      id: 'body',
      component: 'Column',
      children: summary ? ['heading', 'meta', 'div1', 'summary'] : ['heading', 'meta'],
    },
    buildTextComponent('heading', title, 'caption'),
    buildTextComponent('meta', `工具: ${toolName} · 风险: ${riskLabelMap[risk] || risk}`),
    ...(summary ? [{ id: 'div1', component: 'Divider' }, buildTextComponent('summary', summary)] : []),
  ];

  return Object.freeze({
    schema: A2UI_CARD_SCHEMA,
    cardId,
    archetype: 'approval',
    requestId,
    ...(botId ? { botId } : {}),
    toolName,
    title,
    risk,
    summary,
    actions: [
      { actionId: 'approve', label: '允许一次', style: 'primary', operationId: `approval:approve:${requestId}` },
      { actionId: 'decline', label: '拒绝', style: 'secondary', operationId: `approval:decline:${requestId}` },
      { actionId: 'cancel', label: '取消', style: 'danger', operationId: `approval:cancel:${requestId}` },
    ],
    a2uiSurface: wrapSurface(components, {}),
  });
}

function normalizeQuestionOptions(options, questionIndex) {
  if (options === undefined || options === null) return [];
  if (!Array.isArray(options)) throw fail(`第 ${questionIndex + 1} 题 options 必须是数组`);
  if (options.length > INTERACTIVE_LIMITS.maxOptionsPerQuestion) {
    throw fail(`第 ${questionIndex + 1} 题选项数量超出上限`);
  }
  return options.map((opt, optIdx) => {
    if (typeof opt === 'string') {
      return {
        label: sanitizeText(opt, 200, { label: `选项 ${optIdx + 1}` }),
        description: '',
      };
    }
    if (!isPlainRecord(opt)) throw fail(`第 ${questionIndex + 1} 题选项格式无效`);
    const label = sanitizeText(opt.label, 200, { label: `选项 ${optIdx + 1} 标签` });
    const description = sanitizeText(opt.description ?? '', 500, {
      allowEmpty: true,
      multiline: true,
      label: `选项 ${optIdx + 1} 说明`,
    });
    return { label, description };
  });
}

function buildUserInputFormCard(input) {
  if (!isPlainRecord(input)) throw fail('输入表单卡片配置必须是纯对象');
  const requestId = assertSafeId(input.requestId, 'requestId', 128);
  const title = input.title === undefined
    ? '需要补充信息'
    : sanitizeText(input.title, INTERACTIVE_LIMITS.maxTitleChars, { label: '表单标题' });
  const botId = assertOptionalBotId(input.botId);
  if (!Array.isArray(input.questions) || input.questions.length === 0) {
    throw fail('输入表单至少需要 1 个问题');
  }
  if (input.questions.length > INTERACTIVE_LIMITS.maxQuestions) {
    throw fail(`输入表单问题数量不能超过 ${INTERACTIVE_LIMITS.maxQuestions}`);
  }

  const seenIds = new Set();
  const questions = input.questions.map((rawQ, idx) => {
    if (!isPlainRecord(rawQ)) throw fail(`第 ${idx + 1} 个问题必须是纯对象`);
    const id = assertSafeId(rawQ.id, `questions[${idx}].id`, 128);
    if (seenIds.has(id)) throw fail(`问题 ID 重复: ${id}`);
    seenIds.add(id);
    const question = sanitizeText(rawQ.question, INTERACTIVE_LIMITS.maxSummaryChars, {
      multiline: true,
      label: `问题 ${idx + 1}`,
    });
    const header = rawQ.header === undefined
      ? sanitizeText(id, INTERACTIVE_LIMITS.maxTitleChars, { label: '问题标题' })
      : sanitizeText(rawQ.header, INTERACTIVE_LIMITS.maxTitleChars, { label: '问题标题' });
    const options = normalizeQuestionOptions(rawQ.options, idx);
    if (rawQ.isOther !== undefined && typeof rawQ.isOther !== 'boolean') {
      throw fail(`questions[${idx}].isOther 必须是布尔值`);
    }
    if (rawQ.isSecret !== undefined && typeof rawQ.isSecret !== 'boolean') {
      throw fail(`questions[${idx}].isSecret 必须是布尔值`);
    }
    if (rawQ.required !== undefined && typeof rawQ.required !== 'boolean') {
      throw fail(`questions[${idx}].required 必须是布尔值`);
    }
    return {
      id,
      header,
      question,
      options,
      isOther: Boolean(rawQ.isOther),
      isSecret: Boolean(rawQ.isSecret),
      required: rawQ.required !== false,
    };
  });

  const bodyChildren = ['heading'];
  const components = [
    { id: 'root', component: 'Column', children: ['card'] },
    { id: 'card', component: 'Card', child: 'body' },
    buildTextComponent('heading', title, 'caption'),
  ];
  const surfaceQuestions = questions.slice(0, 15);
  surfaceQuestions.forEach((q, idx) => {
    const qId = `q_${idx}`;
    const optSummary = q.options.length
      ? `（可选项: ${q.options.map(o => o.label).join(' / ')}）`
      : '';
    const line = `${q.header ? q.header + '：' : ''}${q.question}${optSummary}${q.isSecret ? ' [保密输入]' : ''}`;
    bodyChildren.push(qId);
    components.push(buildTextComponent(qId, line));
  });
  if (questions.length > surfaceQuestions.length) {
    bodyChildren.push('more_questions');
    components.push(buildTextComponent('more_questions', `还有 ${questions.length - surfaceQuestions.length} 个问题未在摘要展示`));
  }
  components.splice(2, 0, { id: 'body', component: 'Column', children: bodyChildren });

  return Object.freeze({
    schema: A2UI_CARD_SCHEMA,
    cardId: `user-input:${requestId}`,
    archetype: 'user_input',
    requestId,
    ...(botId ? { botId } : {}),
    title,
    questions,
    responseShape: 'answers-map',
    actions: [
      { actionId: 'submit', label: '提交回答', style: 'primary', operationId: `user-input:submit:${requestId}` },
      { actionId: 'cancel', label: '取消', style: 'secondary', operationId: `user-input:cancel:${requestId}` },
    ],
    a2uiSurface: wrapSurface(components, {}),
  });
}

function buildTeamTaskBoardCard(input) {
  if (!isPlainRecord(input)) throw fail('团队任务看板配置必须是纯对象');
  const boardTitle = input.boardTitle === undefined
    ? '团队任务看板'
    : sanitizeText(input.boardTitle, INTERACTIVE_LIMITS.maxTitleChars, { label: '看板标题' });
  const botId = assertOptionalBotId(input.botId);
  if (!Array.isArray(input.tasks)) throw fail('tasks 必须是数组');
  if (input.tasks.length > INTERACTIVE_LIMITS.maxTasks) {
    throw fail(`任务数量不能超过 ${INTERACTIVE_LIMITS.maxTasks}`);
  }

  const seenTaskIds = new Set();
  const counts = { total: 0, completed: 0, running: 0, pending: 0, failed: 0 };
  const tasks = input.tasks.map((rawTask, idx) => {
    if (!isPlainRecord(rawTask)) throw fail(`tasks[${idx}] 必须是纯对象`);
    const id = assertSafeId(rawTask.id, `tasks[${idx}].id`, 128);
    if (seenTaskIds.has(id)) throw fail(`任务 ID 重复: ${id}`);
    seenTaskIds.add(id);
    const title = sanitizeText(rawTask.title, 200, { label: `任务 ${idx + 1} 标题` });
    const status = rawTask.status === undefined ? 'pending' : rawTask.status;
    if (typeof status !== 'string' || !TASK_BOARD_STATUSES.includes(status)) {
      throw fail(`任务 ${id} 状态无效`);
    }
    const ownerRaw = rawTask.owner ?? rawTask.assignee ?? '';
    const owner = sanitizeText(ownerRaw, 80, { allowEmpty: true, label: '负责人' });
    const taskBotId = assertOptionalBotId(rawTask.botId);
    const summary = sanitizeText(rawTask.summary ?? rawTask.detail ?? '', 500, {
      allowEmpty: true,
      multiline: true,
      label: '任务摘要',
    });
    const checked = typeof rawTask.checked === 'boolean' ? rawTask.checked : status === 'completed';

    counts.total += 1;
    if (status === 'completed') counts.completed += 1;
    else if (status === 'running' || status === 'in_progress') counts.running += 1;
    else if (status === 'failed' || status === 'cancelled') counts.failed += 1;
    else counts.pending += 1;

    return {
      id,
      title,
      status,
      ...(owner ? { owner } : {}),
      ...(taskBotId ? { botId: taskBotId } : {}),
      ...(summary ? { summary } : {}),
      checked,
    };
  });

  const boardId = input.boardId !== undefined
    ? assertSafeId(input.boardId, 'boardId', 120)
    : crypto.createHash('sha256').update(JSON.stringify([boardTitle, tasks.map(t => t.id)])).digest('hex').slice(0, 16);

  const statusTextMap = {
    pending: '待开始',
    queued: '排队中',
    in_progress: '进行中',
    running: '运行中',
    blocked: '阻塞中',
    completed: '已完成',
    failed: '失败',
    cancelled: '已取消',
    unknown: '待核查',
  };

  const bodyChildren = ['heading', 'summary_line'];
  const components = [
    { id: 'root', component: 'Column', children: ['card'] },
    { id: 'card', component: 'Card', child: 'body' },
    buildTextComponent('heading', boardTitle, 'caption'),
    buildTextComponent('summary_line', `共 ${counts.total} 项 · 已完成 ${counts.completed} · 进行中 ${counts.running} · 待办 ${counts.pending}`),
  ];
  const dataModel = {};
  const visibleTasks = tasks.slice(0, INTERACTIVE_LIMITS.maxSurfaceTasks);
  if (!visibleTasks.length) {
    bodyChildren.push('empty');
    components.push(buildTextComponent('empty', '暂无任务'));
  } else {
    bodyChildren.push('div1');
    components.push({ id: 'div1', component: 'Divider' });
    visibleTasks.forEach((task, idx) => {
      const cbId = `task_${idx}`;
      const statusText = statusTextMap[task.status] || task.status;
      const ownerPart = task.owner ? ` · ${task.owner}` : '';
      bodyChildren.push(cbId);
      components.push({
        id: cbId,
        component: 'CheckBox',
        label: `[${statusText}] ${task.title}${ownerPart}`.slice(0, 2000),
        value: { '@path': `/${cbId}` },
      });
      dataModel[cbId] = task.checked;
    });
    if (tasks.length > visibleTasks.length) {
      bodyChildren.push('more_tasks');
      components.push(buildTextComponent('more_tasks', `还有 ${tasks.length - visibleTasks.length} 项任务`));
    }
  }
  components.splice(2, 0, { id: 'body', component: 'Column', children: bodyChildren });

  return Object.freeze({
    schema: A2UI_CARD_SCHEMA,
    cardId: `team-board:${boardId}`,
    archetype: 'team_task_board',
    boardId,
    ...(botId ? { botId } : {}),
    boardTitle,
    title: boardTitle,
    tasks,
    counts,
    actions: [
      { actionId: 'refresh', label: '刷新状态', style: 'secondary', operationId: `team-board:refresh:${boardId}` },
    ],
    a2uiSurface: wrapSurface(components, dataModel),
  });
}

function sanitizeSubmissionPayload(rawPayload) {
  if (rawPayload === undefined) return { payload: {}, byteLength: 2, redactedHits: 0 };
  if (!isPlainRecord(rawPayload)) {
    throw fail('交互提交 payload 必须是纯 JSON 对象', 'A2UI_SUBMISSION_INVALID');
  }
  const seen = new WeakSet();
  let redactedHits = 0;

  function walk(value, depth) {
    if (depth > INTERACTIVE_LIMITS.maxPayloadDepth) {
      throw fail('交互提交 payload 嵌套过深', 'A2UI_SUBMISSION_INVALID');
    }
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw fail('交互提交 payload 包含非法数字', 'A2UI_SUBMISSION_INVALID');
      return value;
    }
    if (typeof value === 'string') {
      if (value.length > INTERACTIVE_LIMITS.maxPayloadStringChars) {
        throw fail('交互提交字段超出长度上限', 'A2UI_SUBMISSION_TOO_LARGE');
      }
      const res = redactSecrets(value);
      redactedHits += res.hits;
      return res.text;
    }
    if (typeof value !== 'object') {
      throw fail('交互提交 payload 包含不支持的类型', 'A2UI_SUBMISSION_INVALID');
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) {
      throw fail('交互提交 payload 必须是纯 JSON 对象', 'A2UI_SUBMISSION_INVALID');
    }
    if (seen.has(value)) throw fail('交互提交 payload 存在循环引用', 'A2UI_SUBMISSION_INVALID');
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        if (value.length > INTERACTIVE_LIMITS.maxPayloadKeys) {
          throw fail('交互提交数组项过多', 'A2UI_SUBMISSION_TOO_LARGE');
        }
        const keys = Reflect.ownKeys(value);
        if (keys.length !== value.length + 1) {
          throw fail('交互提交数组格式非法', 'A2UI_SUBMISSION_INVALID');
        }
        return Array.from({ length: value.length }, (_, i) => {
          const desc = Object.getOwnPropertyDescriptor(value, String(i));
          if (!desc || !Object.hasOwn(desc, 'value')) {
            throw fail('交互提交禁止 getter', 'A2UI_SUBMISSION_INVALID');
          }
          return walk(desc.value, depth + 1);
        });
      }
      const keys = Reflect.ownKeys(value);
      if (keys.some(k => typeof k !== 'string')) {
        throw fail('交互提交禁止 Symbol 键', 'A2UI_SUBMISSION_INVALID');
      }
      if (keys.length > INTERACTIVE_LIMITS.maxPayloadKeys) {
        throw fail('交互提交字段过多', 'A2UI_SUBMISSION_TOO_LARGE');
      }
      const out = {};
      for (const key of keys) {
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (UNSAFE_KEYS.has(key) || !desc || !Object.hasOwn(desc, 'value')) {
          throw fail('交互提交包含不安全字段', 'A2UI_SUBMISSION_INVALID');
        }
        if (key.length > 128) throw fail('交互提交键名过长', 'A2UI_SUBMISSION_TOO_LARGE');
        if (SECRET_KEY_RE.test(key)) {
          if (desc.value !== undefined && desc.value !== null && desc.value !== '') redactedHits += 1;
          out[key] = '[REDACTED]';
        } else {
          out[key] = walk(desc.value, depth + 1);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  const payload = walk(rawPayload, 0);
  const byteLength = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (byteLength > INTERACTIVE_LIMITS.maxPayloadBytes) {
    throw fail('交互提交 payload 超出大小上限', 'A2UI_SUBMISSION_TOO_LARGE');
  }
  return { payload, byteLength, redactedHits };
}

function validateInteractiveSubmission(input) {
  if (!isPlainRecord(input)) {
    throw fail('交互提交请求必须是纯对象', 'A2UI_SUBMISSION_INVALID');
  }
  const allowedTopKeys = new Set(['cardId', 'actionId', 'operationId', 'payload', 'botId', 'requestId']);
  const ownKeys = Reflect.ownKeys(input);
  if (ownKeys.some(k => typeof k !== 'string' || UNSAFE_KEYS.has(k) || !allowedTopKeys.has(k))) {
    throw fail('交互提交包含未知或非法字段', 'A2UI_SUBMISSION_INVALID');
  }
  for (const key of ownKeys) {
    const desc = Object.getOwnPropertyDescriptor(input, key);
    if (!desc || !Object.hasOwn(desc, 'value')) {
      throw fail('交互提交禁止 getter', 'A2UI_SUBMISSION_INVALID');
    }
  }

  const cardId = assertSafeId(input.cardId, 'cardId', 160, 'A2UI_SUBMISSION_INVALID');
  const actionId = assertSafeId(input.actionId, 'actionId', 80, 'A2UI_SUBMISSION_INVALID');
  const operationId = assertSafeId(input.operationId, 'operationId', 128, 'A2UI_SUBMISSION_INVALID');
  const botId = assertOptionalBotId(input.botId, 'A2UI_SUBMISSION_INVALID');
  const requestId = input.requestId !== undefined
    ? assertSafeId(input.requestId, 'requestId', 128, 'A2UI_SUBMISSION_INVALID')
    : undefined;

  const { payload, byteLength = 2, redactedHits } = sanitizeSubmissionPayload(input.payload);
  return Object.freeze({
    valid: true,
    cardId,
    actionId,
    operationId,
    ...(botId ? { botId } : {}),
    ...(requestId ? { requestId } : {}),
    payload,
    byteLength,
    redactedHits,
  });
}

module.exports = {
  A2UI_CARD_SCHEMA,
  A2UI_CATALOG_ID,
  CARD_ARCHETYPES,
  APPROVAL_RISKS,
  TASK_BOARD_STATUSES,
  INTERACTIVE_LIMITS,
  buildApprovalCard,
  buildUserInputFormCard,
  buildTeamTaskBoardCard,
  validateInteractiveSubmission,
};
