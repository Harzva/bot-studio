'use strict';

const { assertNoSecretLiterals } = require('./deepseek-l2-tools');
const { makeCodeError } = require('./dsh-concept-manifest');

const CODEX_WORKBENCH_PRESET_SCHEMA = 'openbot.codex-workbench-preset/1';
const CODEX_WORKBENCH_VIEW_SCHEMA = 'openbot.codex-workbench-view/1';

const ALLOWED_CODEX_ACTION_MODES = Object.freeze([
  'appserver_rpc',
  'bridge_l2',
  'delegate_bot',
  'turn_template',
]);

const ALLOWED_APPSERVER_RPC_METHODS = Object.freeze([
  'account/rateLimits/read',
  'thread/list',
  'thread/loaded/list',
  'model/list',
  'daemon/status',
]);

const ALLOWED_BRIDGE_L2_TOOLS = Object.freeze([
  'l2_search',
  'l2_fetch',
  'l2_v1_search',
  'l2_v1_fetch',
  'l2_ocr',
  'l2_asr',
  'l2_tts',
]);

const ALLOWED_FIELD_TYPES = Object.freeze(['text', 'select', 'toggle']);

const CREATOR_CAPABILITY_BLOCKS = Object.freeze([
  Object.freeze({
    id: 'appserver_rpc',
    title: '0-LLM AppServer 管控',
    description: '实时读取账号速率限制、线程队列、预热模型与 Daemon 状态（0 Token）。',
  }),
  Object.freeze({
    id: 'bridge_l2',
    title: '0-LLM L2 感知加速器',
    description: '通过宿主隔离通道调用 DeepSeek L2 搜索与网页抓取能力。',
  }),
  Object.freeze({
    id: 'delegate_bot',
    title: '跨 Bot DSH 协同委派',
    description: '通过受控桥接向指定 DSH Bot 派单并核验 TaskReceipt 回执。',
  }),
  Object.freeze({
    id: 'turn_template',
    title: '1-Turn 标准化动作模板',
    description: '把面板表单参数安全编译为结构化 Codex Turn 执行模板。',
  }),
]);

const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/;
const SAFE_PROTOCOL_RE = /\b(?:javascript|data|vbscript)\s*:/i;

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  for (const nested of Object.values(value)) {
    deepFreeze(nested);
  }
  return Object.freeze(value);
}

function assertSafeString(value, fieldName, { maxLength = 2000, allowEmpty = false } = {}) {
  if (typeof value !== 'string') {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `${fieldName} must be a string`);
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `${fieldName} contains control characters`);
  }
  const trimmed = value.trim();
  if (!allowEmpty && !trimmed) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `${fieldName} must not be empty`);
  }
  if (trimmed.length > maxLength) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `${fieldName} exceeds max length (${maxLength})`);
  }
  if (/[<>]/.test(trimmed)) {
    throw makeCodeError('CODEX_WORKBENCH_UNSAFE_HTML', `${fieldName} must not contain HTML angle brackets`);
  }
  if (SAFE_PROTOCOL_RE.test(trimmed)) {
    throw makeCodeError('CODEX_WORKBENCH_UNSAFE_HTML', `${fieldName} must not contain unsafe script/data URIs`);
  }
  return trimmed;
}

function assertNoFunctions(value, location = 'preset') {
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `Unsupported non-JSON value at ${location}`);
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoFunctions(item, `${location}[${idx}]`));
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    assertNoFunctions(nested, `${location}.${key}`);
  }
}

function validatePresetField(rawField, panelIndex, fieldIndex) {
  if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `panels[${panelIndex}].fields[${fieldIndex}] must be an object`);
  }
  const id = assertSafeString(rawField.id, `panels[${panelIndex}].fields[${fieldIndex}].id`, { maxLength: 80 });
  if (!ID_RE.test(id)) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `Invalid field id "${id}"`);
  }
  const label = assertSafeString(rawField.label, `panels[${panelIndex}].fields[${fieldIndex}].label`, { maxLength: 120 });
  const type = assertSafeString(rawField.type, `panels[${panelIndex}].fields[${fieldIndex}].type`, { maxLength: 32 });
  if (!ALLOWED_FIELD_TYPES.includes(type)) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `Unsupported field type "${type}"`);
  }
  const placeholder = rawField.placeholder !== undefined
    ? assertSafeString(String(rawField.placeholder), `panels[${panelIndex}].fields[${fieldIndex}].placeholder`, {
        maxLength: 200,
        allowEmpty: true,
      })
    : '';
  const required = rawField.required === true;

  let options = [];
  if (type === 'select') {
    if (!Array.isArray(rawField.options) || rawField.options.length === 0) {
      throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `select field "${id}" requires non-empty options`);
    }
    options = rawField.options.map((opt, optIdx) => {
      if (typeof opt === 'string') {
        const val = assertSafeString(opt, `field "${id}" option[${optIdx}]`, { maxLength: 80 });
        return { value: val, label: val };
      }
      if (!opt || typeof opt !== 'object' || Array.isArray(opt)) {
        throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `field "${id}" option[${optIdx}] must be object or string`);
      }
      const val = assertSafeString(opt.value, `field "${id}" option[${optIdx}].value`, { maxLength: 80 });
      const optLabel = opt.label !== undefined
        ? assertSafeString(opt.label, `field "${id}" option[${optIdx}].label`, { maxLength: 120 })
        : val;
      return { value: val, label: optLabel };
    });
  }

  let defaultValue;
  if (type === 'toggle') {
    defaultValue = rawField.defaultValue === true;
  } else if (type === 'select') {
    const rawDef = rawField.defaultValue !== undefined
      ? assertSafeString(String(rawField.defaultValue), `field "${id}".defaultValue`, { maxLength: 80, allowEmpty: true })
      : '';
    defaultValue = options.some(o => o.value === rawDef) ? rawDef : options[0].value;
  } else {
    defaultValue = rawField.defaultValue !== undefined
      ? assertSafeString(String(rawField.defaultValue), `field "${id}".defaultValue`, { maxLength: 500, allowEmpty: true })
      : '';
  }

  return {
    id,
    label,
    type,
    ...(placeholder ? { placeholder } : {}),
    ...(type === 'select' ? { options } : {}),
    defaultValue,
    required,
  };
}

function validatePresetAction(rawAction, panelIndex, actionIndex) {
  if (!rawAction || typeof rawAction !== 'object' || Array.isArray(rawAction)) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `panels[${panelIndex}].actions[${actionIndex}] must be an object`);
  }
  const id = assertSafeString(rawAction.id, `panels[${panelIndex}].actions[${actionIndex}].id`, { maxLength: 80 });
  if (!ID_RE.test(id)) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `Invalid action id "${id}"`);
  }
  const title = assertSafeString(rawAction.title, `panels[${panelIndex}].actions[${actionIndex}].title`, { maxLength: 120 });
  const mode = assertSafeString(rawAction.mode, `panels[${panelIndex}].actions[${actionIndex}].mode`, { maxLength: 40 });
  if (!ALLOWED_CODEX_ACTION_MODES.includes(mode)) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `Unsupported action mode "${mode}"`);
  }
  const description = rawAction.description !== undefined
    ? assertSafeString(String(rawAction.description), `action "${id}".description`, { maxLength: 240, allowEmpty: true })
    : '';

  const normalized = {
    id,
    title,
    mode,
    zeroLLM: mode !== 'turn_template',
    requiresApproval: rawAction.requiresApproval !== false,
    ...(description ? { description } : {}),
  };

  if (mode === 'appserver_rpc') {
    const rpcMethod = assertSafeString(rawAction.rpcMethod, `action "${id}".rpcMethod`, { maxLength: 80 });
    if (!ALLOWED_APPSERVER_RPC_METHODS.includes(rpcMethod)) {
      throw makeCodeError('CODEX_WORKBENCH_RPC_FORBIDDEN', `RPC method "${rpcMethod}" is not in read-only allowlist`);
    }
    normalized.rpcMethod = rpcMethod;
  } else if (mode === 'bridge_l2') {
    const bridgeTool = assertSafeString(rawAction.bridgeTool, `action "${id}".bridgeTool`, { maxLength: 80 });
    if (!ALLOWED_BRIDGE_L2_TOOLS.includes(bridgeTool)) {
      throw makeCodeError('CODEX_BRIDGE_TOOL_UNSUPPORTED', `Bridge L2 tool "${bridgeTool}" is not supported`);
    }
    normalized.bridgeTool = bridgeTool;
  } else if (mode === 'delegate_bot') {
    normalized.bridgeTool = 'delegate_to_dsh_bot';
    if (rawAction.defaultTask !== undefined) {
      normalized.defaultTask = assertSafeString(rawAction.defaultTask, `action "${id}".defaultTask`, { maxLength: 500, allowEmpty: true });
    }
  } else if (mode === 'turn_template') {
    normalized.promptTemplate = assertSafeString(rawAction.promptTemplate, `action "${id}".promptTemplate`, { maxLength: 2000 });
  }

  return normalized;
}

/**
 * Validate and normalize a declarative Codex Workbench preset into frozen pure JSON.
 *
 * @param {unknown} rawPreset
 * @returns {Readonly<object>}
 */
function validateCodexWorkbenchPreset(rawPreset) {
  if (!rawPreset || typeof rawPreset !== 'object' || Array.isArray(rawPreset)) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', 'Preset must be a plain JSON object');
  }
  assertNoFunctions(rawPreset, 'preset');
  assertNoSecretLiterals(rawPreset, 'codex-workbench-preset');

  const schema = rawPreset.schema !== undefined
    ? assertSafeString(rawPreset.schema, 'preset.schema', { maxLength: 80 })
    : CODEX_WORKBENCH_PRESET_SCHEMA;
  if (schema !== CODEX_WORKBENCH_PRESET_SCHEMA) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `Unsupported preset schema "${schema}"`);
  }

  const id = assertSafeString(rawPreset.id, 'preset.id', { maxLength: 80 });
  if (!ID_RE.test(id)) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `Invalid preset id "${id}"`);
  }
  const domain = rawPreset.domain !== undefined
    ? assertSafeString(rawPreset.domain, 'preset.domain', { maxLength: 60 })
    : 'custom';
  const title = assertSafeString(rawPreset.title, 'preset.title', { maxLength: 120 });
  const description = rawPreset.description !== undefined
    ? assertSafeString(String(rawPreset.description), 'preset.description', { maxLength: 400, allowEmpty: true })
    : '';
  const source = rawPreset.source === 'creator' || rawPreset.source === 'imported' ? rawPreset.source : 'builtin';

  if (!Array.isArray(rawPreset.panels) || rawPreset.panels.length === 0) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', 'Preset must define at least one panel');
  }
  if (rawPreset.panels.length > 12) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', 'Preset cannot exceed 12 panels');
  }

  const seenPanels = new Set();
  const panels = rawPreset.panels.map((rawPanel, panelIdx) => {
    if (!rawPanel || typeof rawPanel !== 'object' || Array.isArray(rawPanel)) {
      throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `panels[${panelIdx}] must be an object`);
    }
    const panelId = assertSafeString(rawPanel.id, `panels[${panelIdx}].id`, { maxLength: 80 });
    if (!ID_RE.test(panelId)) {
      throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `Invalid panel id "${panelId}"`);
    }
    if (seenPanels.has(panelId)) {
      throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `Duplicate panel id "${panelId}"`);
    }
    seenPanels.add(panelId);

    const panelTitle = assertSafeString(rawPanel.title, `panels[${panelIdx}].title`, { maxLength: 120 });
    const kind = rawPanel.kind !== undefined
      ? assertSafeString(rawPanel.kind, `panels[${panelIdx}].kind`, { maxLength: 40 })
      : 'codex-panel';
    const panelDescription = rawPanel.description !== undefined
      ? assertSafeString(String(rawPanel.description), `panels[${panelIdx}].description`, { maxLength: 280, allowEmpty: true })
      : '';

    const rawFields = Array.isArray(rawPanel.fields) ? rawPanel.fields : [];
    const seenFields = new Set();
    const fields = rawFields.map((rawField, fieldIdx) => {
      const normalizedField = validatePresetField(rawField, panelIdx, fieldIdx);
      if (seenFields.has(normalizedField.id)) {
        throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `Duplicate field id "${normalizedField.id}" in panel "${panelId}"`);
      }
      seenFields.add(normalizedField.id);
      return normalizedField;
    });

    if (!Array.isArray(rawPanel.actions) || rawPanel.actions.length === 0) {
      throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `Panel "${panelId}" must define at least one action`);
    }
    const seenActions = new Set();
    const actions = rawPanel.actions.map((rawAction, actionIdx) => {
      const normalizedAction = validatePresetAction(rawAction, panelIdx, actionIdx);
      if (seenActions.has(normalizedAction.id)) {
        throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', `Duplicate action id "${normalizedAction.id}" in panel "${panelId}"`);
      }
      seenActions.add(normalizedAction.id);
      return normalizedAction;
    });

    return {
      id: panelId,
      title: panelTitle,
      kind,
      ...(panelDescription ? { description: panelDescription } : {}),
      fields,
      actions,
    };
  });

  return deepFreeze({
    schema: CODEX_WORKBENCH_PRESET_SCHEMA,
    id,
    domain,
    title,
    description,
    source,
    panels,
  });
}

const RAW_DOMAIN_PRESETS = {
  engineering: {
    schema: CODEX_WORKBENCH_PRESET_SCHEMA,
    id: 'engineering',
    domain: 'engineering',
    title: '工程研发与代码审查台',
    description: '结合 0-LLM AppServer 会话巡检与 1-Turn 代码审查/单测模板，适合日常研发 Bot。',
    source: 'builtin',
    panels: [
      {
        id: 'codex_session_ops',
        title: '0-LLM AppServer 会话与配额',
        kind: 'codex-panel',
        description: '直接通过 AppServer 只读 RPC 查询配额、会话线程与可用模型，零 Token 消耗。',
        fields: [],
        actions: [
          {
            id: 'rpc_rate_limits',
            title: '读取账号速率配额 (0-LLM)',
            mode: 'appserver_rpc',
            rpcMethod: 'account/rateLimits/read',
          },
          {
            id: 'rpc_threads',
            title: '列出工程线程 (0-LLM)',
            mode: 'appserver_rpc',
            rpcMethod: 'thread/list',
          },
          {
            id: 'rpc_models',
            title: '读取可用模型目录 (0-LLM)',
            mode: 'appserver_rpc',
            rpcMethod: 'model/list',
          },
        ],
      },
      {
        id: 'codex_eng_templates',
        title: '代码工程快捷动作',
        kind: 'codex-panel',
        description: '按标准化参数模板一键发起代码改动审查或测试故障诊断。',
        fields: [
          {
            id: 'focus',
            label: '关注重点',
            type: 'select',
            options: [
              { value: 'security', label: '安全与边界 (security)' },
              { value: 'performance', label: '性能与复杂度 (performance)' },
              { value: 'regression', label: '回归与兼容性 (regression)' },
            ],
            defaultValue: 'security',
          },
          {
            id: 'targetPath',
            label: '目标目录或文件',
            type: 'text',
            placeholder: 'src/',
            defaultValue: 'src/',
          },
        ],
        actions: [
          {
            id: 'review_diff',
            title: '审查当前 Git 改动',
            mode: 'turn_template',
            promptTemplate: '请围绕 [{{focus}}] 维度，对工作区路径「{{targetPath}}」的最近改动进行逐项代码审查，列出风险点与最小修复建议。',
          },
          {
            id: 'diagnose_tests',
            title: '诊断单测与回归问题',
            mode: 'turn_template',
            promptTemplate: '请检查路径「{{targetPath}}」相关的单元测试，定位聚焦维度 [{{focus}}] 的失败原因，并给出可验证的修复补丁。',
          },
        ],
      },
    ],
  },
  research: {
    schema: CODEX_WORKBENCH_PRESET_SCHEMA,
    id: 'research',
    domain: 'research',
    title: '深度调研与情报分析台',
    description: '结合 DeepSeek L2 0-LLM 联网检索抓取与 DSH Bot 协同委派，适合研究型 Codex Bot。',
    source: 'builtin',
    panels: [
      {
        id: 'codex_l2_perception',
        title: '0-LLM 联网感知与抓取',
        kind: 'codex-panel',
        description: '通过宿主安全通道调用 L2 搜索与网页读取，无需启动完整 Agent 循环。',
        fields: [
          {
            id: 'query',
            label: '检索关键词',
            type: 'text',
            placeholder: '例如：Codex app-server protocol updates',
            defaultValue: '',
          },
          {
            id: 'targetUrl',
            label: '目标网页 URL',
            type: 'text',
            placeholder: 'https://example.com/docs',
            defaultValue: '',
          },
        ],
        actions: [
          {
            id: 'l2_web_search',
            title: 'L2 全网检索 (0-LLM)',
            mode: 'bridge_l2',
            bridgeTool: 'l2_search',
          },
          {
            id: 'l2_web_fetch',
            title: 'L2 读取网页正文 (0-LLM)',
            mode: 'bridge_l2',
            bridgeTool: 'l2_fetch',
          },
        ],
      },
      {
        id: 'codex_research_synthesis',
        title: '跨 Bot 委派与情报合成',
        kind: 'codex-panel',
        description: '把结构化子任务委派给指定 DSH Bot，或由 Codex 合成研究简报。',
        fields: [
          {
            id: 'topic',
            label: '调研主题',
            type: 'text',
            placeholder: '输入分析主题与结论要求',
            defaultValue: '',
          },
          {
            id: 'targetBotId',
            label: '目标 DSH Bot ID',
            type: 'text',
            placeholder: '例如：research_dsh_bot',
            defaultValue: '',
          },
        ],
        actions: [
          {
            id: 'delegate_dsh_research',
            title: '委派 DSH Bot 执行收集',
            mode: 'delegate_bot',
            defaultTask: '收集并整理指定主题的公开资料摘要',
          },
          {
            id: 'synthesize_brief',
            title: '生成结构化调研简报',
            mode: 'turn_template',
            promptTemplate: '请针对主题「{{topic}}」结合已收集资料，输出包含核心结论、关键依据、风险与下一步行动的调研简报。',
          },
        ],
      },
    ],
  },
  ops: {
    schema: CODEX_WORKBENCH_PRESET_SCHEMA,
    id: 'ops',
    domain: 'ops',
    title: '运维巡检与会话总控台',
    description: '实时监控 Codex AppServer Daemon 状态与活跃会话，快速输出故障诊断恢复方案。',
    source: 'builtin',
    panels: [
      {
        id: 'codex_daemon_health',
        title: '0-LLM Daemon 与运行态巡检',
        kind: 'codex-panel',
        description: '只读核验常驻守护进程 Socket、已加载线程及额度水位。',
        fields: [],
        actions: [
          {
            id: 'daemon_status',
            title: '检查 Daemon 与连接池状态 (0-LLM)',
            mode: 'appserver_rpc',
            rpcMethod: 'daemon/status',
          },
          {
            id: 'loaded_threads',
            title: '查看已加载热线程 (0-LLM)',
            mode: 'appserver_rpc',
            rpcMethod: 'thread/loaded/list',
          },
          {
            id: 'rate_limits_check',
            title: '巡检订阅速率水位 (0-LLM)',
            mode: 'appserver_rpc',
            rpcMethod: 'account/rateLimits/read',
          },
        ],
      },
      {
        id: 'codex_incident_triage',
        title: '故障诊断与恢复模板',
        kind: 'codex-panel',
        description: '按服务名称和只读严格模式生成排查与回滚方案。',
        fields: [
          {
            id: 'serviceName',
            label: '目标服务/模块名',
            type: 'text',
            placeholder: 'codex-app-server',
            defaultValue: 'codex-app-server',
          },
          {
            id: 'strictMode',
            label: '仅执行只读诊断（禁止破坏性变更）',
            type: 'toggle',
            defaultValue: true,
          },
        ],
        actions: [
          {
            id: 'incident_plan',
            title: '生成故障定位与恢复预案',
            mode: 'turn_template',
            promptTemplate: '请针对服务「{{serviceName}}」执行故障排查（strictMode={{strictMode}}），核对日志、锁状态与健康检查结果，并给出低风险恢复步骤。',
          },
        ],
      },
    ],
  },
  product: {
    schema: CODEX_WORKBENCH_PRESET_SCHEMA,
    id: 'product',
    domain: 'product',
    title: '产品设计与内容创作台',
    description: '面向产品经理与内容创作者，集成了受众拆解、PRD 生成与 L2 市场扫描。',
    source: 'builtin',
    panels: [
      {
        id: 'codex_product_studio',
        title: '产品规格与多维拆解',
        kind: 'codex-panel',
        description: '通过结构化受众与目标输入，快速产出 PRD 方案并同步扫描竞品信息。',
        fields: [
          {
            id: 'audience',
            label: '目标受众',
            type: 'select',
            options: [
              { value: 'developer', label: '开发者 (developer)' },
              { value: 'enterprise', label: '企业团队 (enterprise)' },
              { value: 'consumer', label: '大众消费者 (consumer)' },
            ],
            defaultValue: 'developer',
          },
          {
            id: 'featureGoal',
            label: '核心需求目标',
            type: 'text',
            placeholder: '描述产品特性或创作主题',
            defaultValue: '',
          },
        ],
        actions: [
          {
            id: 'generate_prd',
            title: '生成标准 PRD / 方案文档',
            mode: 'turn_template',
            promptTemplate: '请面向 [{{audience}}] 受众，围绕核心目标「{{featureGoal}}」输出一份可执行的产品规格文档（含场景、交互流程、边界与验收标准）。',
          },
          {
            id: 'l2_market_scan',
            title: 'L2 竞品与市场扫描 (0-LLM)',
            mode: 'bridge_l2',
            bridgeTool: 'l2_search',
          },
        ],
      },
    ],
  },
  wedding: {
    schema: CODEX_WORKBENCH_PRESET_SCHEMA,
    id: 'wedding',
    domain: 'wedding',
    title: '数字婚礼模板与交付工作台',
    description: '面向 wedding-template-studio 与数字婚礼交付，集成客户素材接入清单、模板风格适配、跨 Bot 协同（bot_digital_wedding）与交付验收。',
    source: 'builtin',
    panels: [
      {
        id: 'wedding_template_intake',
        title: '客户素材接入与模板适配',
        kind: 'codex-panel',
        description: '针对客户素材包选定视觉模板、检查素材完备度并执行标准交付门禁验收。',
        fields: [
          {
            id: 'templateStyle',
            label: '婚礼模板风格',
            type: 'select',
            options: [
              { value: 'romantic_forest', label: '森系浪漫 (romantic_forest)' },
              { value: 'neo_chinese', label: '新中式雅致 (neo_chinese)' },
              { value: 'minimal_modern', label: '现代极简 (minimal_modern)' },
              { value: 'cinema_story', label: '电影叙事 (cinema_story)' },
            ],
            defaultValue: 'romantic_forest',
          },
          {
            id: 'clientPackagePath',
            label: '客户素材包/分支标识',
            type: 'text',
            placeholder: 'cases/2026-wedding-client-a',
            defaultValue: 'cases/2026-wedding-client-a',
          },
          {
            id: 'strictAcceptance',
            label: '启用交付门禁严格核验',
            type: 'toggle',
            defaultValue: true,
          },
        ],
        actions: [
          {
            id: 'intake_checklist',
            title: '生成素材接入清单与适配方案',
            mode: 'turn_template',
            promptTemplate: '请针对客户素材包「{{clientPackagePath}}」与模板风格 [{{templateStyle}}]（严格验收={{strictAcceptance}}），输出一份数字婚礼素材清单、缺失项提示与模板组件适配方案。',
          },
          {
            id: 'acceptance_gate',
            title: '执行产品功能与交付验收表',
            mode: 'turn_template',
            promptTemplate: '请对「{{clientPackagePath}}」（风格 [{{templateStyle}}]，strictAcceptance={{strictAcceptance}}）执行数字婚礼产品功能与交付验收检查，核对页面、时间线、媒体资源与发布回执。',
          },
        ],
      },
      {
        id: 'wedding_ops_and_collab',
        title: '0-LLM 线上巡检与跨 Bot 协同',
        kind: 'codex-panel',
        description: '0-LLM 巡检婚礼预览页与 AppServer 构建会话，并通过 TaskReceipt 委派数字婚礼 DSH Bot 整理素材。',
        fields: [
          {
            id: 'targetUrl',
            label: '婚礼预览页 URL',
            type: 'text',
            placeholder: 'https://wave.sh.cn/wedding-story',
            defaultValue: 'https://wave.sh.cn/wedding-story',
          },
          {
            id: 'targetBotId',
            label: '协同 DSH Bot ID',
            type: 'text',
            placeholder: 'bot_digital_wedding',
            defaultValue: 'bot_digital_wedding',
          },
          {
            id: 'task',
            label: '委派任务说明',
            type: 'text',
            placeholder: '核对客户素材归档与首产物交付检查表',
            defaultValue: '核对客户素材归档与首产物交付检查表',
          },
        ],
        actions: [
          {
            id: 'l2_check_wedding_page',
            title: '0-LLM 巡检婚礼预览页 (L2 Fetch)',
            mode: 'bridge_l2',
            bridgeTool: 'l2_fetch',
          },
          {
            id: 'delegate_wedding_dsh',
            title: '委派数字婚礼 DSH Bot (TaskReceipt)',
            mode: 'delegate_bot',
            defaultTask: '核对客户素材归档与首产物交付检查表',
          },
          {
            id: 'rpc_wedding_session',
            title: '检查 AppServer 构建会话 (0-LLM)',
            mode: 'appserver_rpc',
            rpcMethod: 'daemon/status',
          },
        ],
      },
    ],
  },
};

const CODEX_DOMAIN_PRESETS = Object.freeze(
  Object.fromEntries(
    Object.entries(RAW_DOMAIN_PRESETS).map(([key, preset]) => [key, validateCodexWorkbenchPreset(preset)]),
  ),
);

function listBuiltinCodexPresets() {
  return Object.values(CODEX_DOMAIN_PRESETS).map(preset => ({
    id: preset.id,
    domain: preset.domain,
    title: preset.title,
    description: preset.description,
    panelCount: preset.panels.length,
  }));
}

function getBuiltinCodexPreset(presetId) {
  const key = typeof presetId === 'string' ? presetId.trim() : '';
  return key && Object.hasOwn(CODEX_DOMAIN_PRESETS, key) ? CODEX_DOMAIN_PRESETS[key] : null;
}

function deriveSlug(input, fallback = 'custom') {
  const raw = String(input || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return raw ? raw.slice(0, 36) : fallback;
}

function detectPromptProfile(prompt, domain) {
  const lower = String(prompt || '').toLowerCase();
  const hints = [];
  if (/(婚礼|婚庆|请柬|相册|故事线|客户素材|模板接入|wedding)/i.test(lower) || domain === 'wedding') {
    hints.push('wedding');
  }
  if (/(电商|选品|商品|定价|转化|运营|ecommerce|product|sku|market)/i.test(lower)) {
    hints.push('commerce');
  }
  if (/(前端|性能|单测|测试|代码|审查|重构|git|frontend|perf|test|audit)/i.test(lower)) {
    hints.push('code');
  }
  if (/(安全|合规|权限|漏洞|security|compliance|ssrf|auth)/i.test(lower)) {
    hints.push('security');
  }
  if (/(调研|竞品|情报|论文|文献|报告|research|intel|brief)/i.test(lower)) {
    hints.push('intel');
  }
  if (/(运维|监控|日志|告警|部署|故障|ops|daemon|health|incident)/i.test(lower)) {
    hints.push('ops');
  }
  if (hints.length === 0) hints.push(domain || 'general');
  return hints;
}

function buildDomainFieldsForCreator(prompt, domain, hints, customFields = []) {
  const fields = [];
  if (hints.includes('wedding')) {
    fields.push(
      {
        id: 'templateStyle',
        label: '婚礼模板风格',
        type: 'select',
        options: [
          { value: 'romantic_forest', label: '森系浪漫 (romantic_forest)' },
          { value: 'neo_chinese', label: '新中式雅致 (neo_chinese)' },
          { value: 'minimal_modern', label: '现代极简 (minimal_modern)' },
          { value: 'cinema_story', label: '电影叙事 (cinema_story)' },
        ],
        defaultValue: 'romantic_forest',
      },
      {
        id: 'clientPackagePath',
        label: '客户素材包/分支标识',
        type: 'text',
        placeholder: 'cases/2026-wedding-client-a',
        defaultValue: 'cases/2026-wedding-client-a',
      },
      {
        id: 'strictAcceptance',
        label: '启用交付门禁严格核验',
        type: 'toggle',
        defaultValue: true,
      },
    );
  } else if (hints.includes('commerce')) {
    fields.push(
      {
        id: 'category',
        label: '品类或业务赛道',
        type: 'text',
        placeholder: '例如：智能家居 / 户外装备',
        defaultValue: '',
      },
      {
        id: 'channel',
        label: '目标渠道',
        type: 'select',
        options: [
          { value: 'amazon', label: 'Amazon / 独立站' },
          { value: 'tiktok', label: 'TikTok Shop / 社媒' },
          { value: 'domestic', label: '国内主流平台' },
        ],
        defaultValue: 'amazon',
      },
    );
  } else if (hints.includes('code') || hints.includes('security') || domain === 'engineering') {
    fields.push(
      {
        id: 'targetScope',
        label: '目标目录或模块',
        type: 'text',
        placeholder: 'src/',
        defaultValue: 'src/',
      },
      {
        id: 'priority',
        label: '检查优先级',
        type: 'select',
        options: [
          { value: 'stability', label: '稳定性与回归 (stability)' },
          { value: 'performance', label: '性能瓶颈 (performance)' },
          { value: 'security', label: '安全边界 (security)' },
        ],
        defaultValue: hints.includes('security') ? 'security' : 'stability',
      },
    );
  } else if (hints.includes('ops') || domain === 'ops') {
    fields.push(
      {
        id: 'serviceTarget',
        label: '巡检服务或节点',
        type: 'text',
        placeholder: '例如：bot-runtime',
        defaultValue: 'bot-runtime',
      },
      {
        id: 'readOnlyVerify',
        label: '严格只读检查（不改动运行配置）',
        type: 'toggle',
        defaultValue: true,
      },
    );
  } else {
    fields.push(
      {
        id: 'goalInput',
        label: '核心任务目标',
        type: 'text',
        placeholder: `围绕「${prompt.slice(0, 32)}」输入具体对象`,
        defaultValue: '',
      },
      {
        id: 'outputStyle',
        label: '交付形式',
        type: 'select',
        options: [
          { value: 'structured_brief', label: '结构化摘要简报' },
          { value: 'action_checklist', label: '可执行检查清单' },
          { value: 'deep_report', label: '深度分析报告' },
        ],
        defaultValue: 'structured_brief',
      },
    );
  }

  for (const raw of Array.isArray(customFields) ? customFields : []) {
    if (raw && typeof raw === 'object' && !fields.some(f => f.id === raw.id)) {
      fields.push(raw);
    }
  }
  return fields;
}

/**
 * One-Click Creator Mode Compiler: turns a domain, natural-language prompt,
 * and selected capability blocks into a validated `openbot.codex-workbench-preset/1`.
 *
 * @param {object} [spec]
 * @returns {Readonly<object>}
 */
function generateCodexWorkbenchPreset(spec = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', 'Creator spec must be an object');
  }
  assertNoFunctions(spec, 'creatorSpec');
  assertNoSecretLiterals(spec, 'creatorSpec');

  const prompt = assertSafeString(spec.prompt || spec.title || '通用 Codex 工作台', 'creator.prompt', { maxLength: 600 });
  const domain = spec.domain !== undefined
    ? assertSafeString(spec.domain, 'creator.domain', { maxLength: 60 })
    : 'custom';
  const title = spec.title !== undefined && String(spec.title).trim()
    ? assertSafeString(spec.title, 'creator.title', { maxLength: 100 })
    : prompt.slice(0, 36);

  const requestedBlocks = Array.isArray(spec.blocks) && spec.blocks.length > 0
    ? Array.from(new Set(spec.blocks.map(b => String(b).trim()).filter(b => ALLOWED_CODEX_ACTION_MODES.includes(b))))
    : ['appserver_rpc', 'bridge_l2', 'turn_template'];
  if (requestedBlocks.length === 0) {
    throw makeCodeError('CODEX_WORKBENCH_PRESET_INVALID', 'At least one valid capability block is required');
  }

  const hints = detectPromptProfile(prompt, domain);
  const panels = [];

  if (requestedBlocks.includes('appserver_rpc')) {
    panels.push({
      id: 'creator_appserver_ops',
      title: '0-LLM AppServer 运行态管控',
      kind: 'codex-panel',
      description: `为「${title}」配置的 0-LLM 只读监控动作。`,
      fields: [],
      actions: [
        {
          id: 'check_daemon',
          title: '查看 Daemon 与会话池 (0-LLM)',
          mode: 'appserver_rpc',
          rpcMethod: 'daemon/status',
        },
        {
          id: 'check_rate_limits',
          title: '读取速率与额度状态 (0-LLM)',
          mode: 'appserver_rpc',
          rpcMethod: 'account/rateLimits/read',
        },
        {
          id: 'list_threads',
          title: '查看已加载线程 (0-LLM)',
          mode: 'appserver_rpc',
          rpcMethod: 'thread/loaded/list',
        },
      ],
    });
  }

  if (requestedBlocks.includes('bridge_l2')) {
    panels.push({
      id: 'creator_l2_tools',
      title: '0-LLM L2 外部感知与抓取',
      kind: 'codex-panel',
      description: `针对「${title}」的一键 L2 联网搜索与网页正文读取。`,
      fields: [
        {
          id: 'query',
          label: '检索关键词',
          type: 'text',
          placeholder: `输入与「${title}」相关的检索词`,
          defaultValue: '',
        },
        {
          id: 'targetUrl',
          label: '网页链接 (可选)',
          type: 'text',
          placeholder: 'https://example.com',
          defaultValue: '',
        },
      ],
      actions: [
        {
          id: 'creator_l2_search',
          title: '执行 L2 搜索 (0-LLM)',
          mode: 'bridge_l2',
          bridgeTool: 'l2_search',
        },
        {
          id: 'creator_l2_fetch',
          title: '读取网页正文 (0-LLM)',
          mode: 'bridge_l2',
          bridgeTool: 'l2_fetch',
        },
      ],
    });
  }

  if (requestedBlocks.includes('delegate_bot')) {
    panels.push({
      id: 'creator_delegation',
      title: '跨 Bot DSH 协同委派',
      kind: 'codex-panel',
      description: '将结构化子任务安全委派给已授权的 DSH Bot，并回收可验证回执。',
      fields: [
        {
          id: 'targetBotId',
          label: '目标 DSH Bot ID',
          type: 'text',
          placeholder: '例如：dsh_worker',
          defaultValue: '',
        },
        {
          id: 'task',
          label: '委派子任务说明',
          type: 'text',
          placeholder: `请协助完成「${title}」的数据/插件阶段工作`,
          defaultValue: `协助执行「${title}」相关 DSH 子任务`,
        },
      ],
      actions: [
        {
          id: 'creator_delegate',
          title: '发起跨 Bot 委派 (TaskReceipt)',
          mode: 'delegate_bot',
          defaultTask: `协助执行「${title}」相关 DSH 子任务`,
        },
      ],
    });
  }

  if (requestedBlocks.includes('turn_template')) {
    const domainFields = buildDomainFieldsForCreator(prompt, domain, hints, spec.customFields);
    const placeholderRefs = domainFields.map(f => `${f.label}={{${f.id}}}`).join('；');
    panels.push({
      id: 'creator_domain_actions',
      title: `${title} · 标准化动作面板`,
      kind: 'codex-panel',
      description: `由创造模式根据「${prompt}」自动生成的标准化参数与执行模板。`,
      fields: domainFields,
      actions: [
        {
          id: 'run_primary_workflow',
          title: `执行：${title.slice(0, 18)}`,
          mode: 'turn_template',
          promptTemplate: `你正在执行定制工作台「${title}」（领域：${domain}）。用户原始目标：${prompt}。当前结构化输入参数：${placeholderRefs}。请给出严谨、可验证的结构化交付结果。`,
        },
        {
          id: 'generate_checklist',
          title: '生成验收与风险清单',
          mode: 'turn_template',
          promptTemplate: `请针对目标「${prompt}」及当前参数（${placeholderRefs}），输出关键验收标准、边界条件与风险排查清单。`,
        },
      ],
    });
  }

  const presetId = spec.id
    ? assertSafeString(spec.id, 'creator.id', { maxLength: 80 })
    : `creator_${deriveSlug(domain, 'custom')}_${deriveSlug(title, 'wb')}`;

  return validateCodexWorkbenchPreset({
    schema: CODEX_WORKBENCH_PRESET_SCHEMA,
    id: presetId,
    domain,
    title,
    description: `创造模式生成：${prompt}`,
    source: 'creator',
    panels,
  });
}

module.exports = {
  CODEX_WORKBENCH_PRESET_SCHEMA,
  CODEX_WORKBENCH_VIEW_SCHEMA,
  ALLOWED_CODEX_ACTION_MODES,
  ALLOWED_APPSERVER_RPC_METHODS,
  ALLOWED_BRIDGE_L2_TOOLS,
  ALLOWED_FIELD_TYPES,
  CREATOR_CAPABILITY_BLOCKS,
  CODEX_DOMAIN_PRESETS,
  listBuiltinCodexPresets,
  getBuiltinCodexPreset,
  validateCodexWorkbenchPreset,
  generateCodexWorkbenchPreset,
};
