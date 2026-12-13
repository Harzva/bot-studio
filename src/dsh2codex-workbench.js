'use strict';

const { assertNoSecretLiterals } = require('./deepseek-l2-tools');
const { makeCodeError } = require('./dsh-concept-manifest');
const {
  CODEX_WORKBENCH_PRESET_SCHEMA,
  validateCodexWorkbenchPreset,
} = require('./codex-workbench-presets');

const ALLOWED_STRATEGIES = Object.freeze(['auto', 'codex_native', 'delegate_dsh']);
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/;
const UNSAFE_PROTOCOL_RE = /\b(?:javascript|data|vbscript)\s*:/i;

const DSH_MARKETPLACE_SAMPLES = Object.freeze([
  Object.freeze({
    id: 'dsh-plugin-digital-wedding',
    packageName: '@dsh-market/digital-wedding',
    title: '数字婚礼模板与交付中心',
    domain: 'wedding',
    companionBotId: 'bot_digital_wedding',
    description: '管理 wedding-template-studio 客户素材接入清单、模板风格适配、线上婚礼页巡检与产品交付验收。',
    tools: [
      {
        name: 'wedding_asset_intake',
        description: '核对客户婚礼照片/故事线素材包完备度并匹配模板风格',
        parameters: {
          type: 'object',
          properties: {
            templateStyle: {
              type: 'string',
              title: '婚礼模板风格',
              enum: ['romantic_forest', 'neo_chinese', 'minimal_modern', 'cinema_story'],
              enumLabels: {
                romantic_forest: '森系浪漫 (romantic_forest)',
                neo_chinese: '新中式雅致 (neo_chinese)',
                minimal_modern: '现代极简 (minimal_modern)',
                cinema_story: '电影叙事 (cinema_story)',
              },
              default: 'romantic_forest',
            },
            clientPackagePath: {
              type: 'string',
              title: '客户素材包路径/分支',
              description: 'cases/2026-wedding-client-a',
              default: 'cases/2026-wedding-client-a',
            },
            strictAcceptance: {
              type: 'boolean',
              title: '启用严格交付门禁核验',
              default: true,
            },
          },
          required: ['templateStyle', 'clientPackagePath'],
        },
      },
      {
        name: 'wedding_preview_fetch',
        description: '抓取并检查数字婚礼预览页面可访问性与资源状态',
        parameters: {
          type: 'object',
          properties: {
            targetUrl: {
              type: 'string',
              title: '婚礼预览页 URL',
              description: 'https://wave.sh.cn/wedding-story',
              default: 'https://wave.sh.cn/wedding-story',
            },
          },
          required: ['targetUrl'],
        },
      },
      {
        name: 'wedding_story_sync',
        description: '同步婚礼故事线与客户档案到 DSH 插件持久化存储',
        requiresDshRuntime: true,
        parameters: {
          type: 'object',
          properties: {
            storySlug: {
              type: 'string',
              title: '婚礼故事标识',
              description: 'lin-chen-2026',
              default: 'lin-chen-2026',
            },
          },
          required: ['storySlug'],
        },
      },
    ],
    workbench: {
      panels: [
        {
          id: 'wedding_intake_panel',
          title: '客户素材接入与预览检查',
          description: '由 DSH digital-wedding 插件工作台声明自动转译。',
          actions: [
            { id: 'intake', title: '生成素材接入清单与模板适配方案', tool: 'wedding_asset_intake' },
            { id: 'fetch_preview', title: '巡检线上婚礼预览页', tool: 'wedding_preview_fetch' },
            { id: 'sync_story', title: '同步客户故事档案 (DSH)', tool: 'wedding_story_sync' },
          ],
        },
      ],
    },
    vertical: {
      specialization: {
        id: 'wedding_delivery',
        title: '数字婚礼交付验收契约 (Vertical)',
      },
      tasks: [
        {
          id: 'wedding_delivery_acceptance',
          title: '执行产品功能与交付验收',
          instructions: '逐项核查客户素材完整度、模板适配无破图、时间线与发布回执',
          requiredTools: ['wedding_asset_intake'],
          successCriteria: ['素材路径可访问', '核心图片与文案清单完整', '交付门禁勾选通过'],
        },
      ],
    },
  }),
  Object.freeze({
    id: 'dsh-plugin-ecommerce-radar',
    packageName: '@dsh-market/ecommerce-radar',
    title: '跨境电商选品与竞品雷达',
    domain: 'commerce',
    companionBotId: 'dsh_commerce_bot',
    description: '集合全网搜索、竞品页面抓取与利润定价拆解，适合跨境选品运营。',
    tools: [
      {
        name: 'market_web_search',
        description: '检索细分品类海外热销趋势与用户痛点',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', title: '品类检索词', description: 'smart pet feeder 2026 trends', default: '' },
          },
          required: ['query'],
        },
      },
      {
        name: 'competitor_page_fetch',
        description: '读取指定竞品商品详情页或独立站文案结构',
        parameters: {
          type: 'object',
          properties: {
            targetUrl: { type: 'string', title: '竞品页面链接', description: 'https://example.com/product', default: '' },
          },
        },
      },
      {
        name: 'pricing_margin_analyzer',
        description: '结合渠道佣金与客单价输出定价策略与卖点矩阵',
        parameters: {
          type: 'object',
          properties: {
            channel: {
              type: 'string',
              title: '目标平台',
              enum: ['amazon', 'tiktok_shop', 'shopify'],
              default: 'amazon',
            },
            targetMarginPct: { type: 'string', title: '目标毛利率 (%)', description: '35%', default: '35%' },
          },
        },
      },
    ],
    workbench: {
      panels: [
        {
          id: 'commerce_radar_panel',
          title: '市场检索与定价分析',
          actions: [
            { id: 'search_trend', title: '检索品类趋势', tool: 'market_web_search' },
            { id: 'fetch_listing', title: '读取竞品 Listing', tool: 'competitor_page_fetch' },
            { id: 'analyze_margin', title: '生成定价与卖点方案', tool: 'pricing_margin_analyzer' },
          ],
        },
      ],
    },
  }),
  Object.freeze({
    id: 'dsh-plugin-sec-code-audit',
    packageName: '@dsh-market/sec-code-audit',
    title: '代码安全审计与运行态核验',
    domain: 'engineering',
    companionBotId: 'dsh_sec_bot',
    description: '结合只读运行态探测、代码差异安全审计与依赖许可证扫描。',
    tools: [
      {
        name: 'daemon_health_probe',
        description: '检查当前 AppServer Daemon 与常驻会话健康状况',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'repo_diff_scan',
        description: '按指定安全规则目录扫描代码权限边界、XSS 与注入风险',
        parameters: {
          type: 'object',
          properties: {
            targetPath: { type: 'string', title: '扫描目录', default: 'src/' },
            severity: {
              type: 'string',
              title: '最低告警级别',
              enum: ['critical', 'high', 'medium'],
              default: 'high',
            },
          },
        },
      },
      {
        name: 'sbom_license_check',
        description: '核查新增第三方依赖许可证合规与风险清单',
        parameters: {
          type: 'object',
          properties: {
            strictOssOnly: { type: 'boolean', title: '仅允许常见宽松开源协议', default: true },
          },
        },
      },
    ],
    workbench: {
      panels: [
        {
          id: 'sec_audit_panel',
          title: '安全巡检与合规门禁',
          actions: [
            { id: 'probe_daemon', title: '巡检 AppServer 运行态', tool: 'daemon_health_probe' },
            { id: 'scan_diff', title: '执行边界与安全扫描', tool: 'repo_diff_scan' },
            { id: 'check_sbom', title: '生成依赖许可证检查表', tool: 'sbom_license_check' },
          ],
        },
      ],
    },
  }),
  Object.freeze({
    id: 'dsh-plugin-ops-incident',
    packageName: '@dsh-market/ops-incident',
    title: '线上故障应急与日志识别',
    domain: 'ops',
    companionBotId: 'dsh_ops_bot',
    description: '面向值班排障，打通配额巡检、报错截图 OCR 与标准化止血预案生成。',
    tools: [
      {
        name: 'quota_ratelimit_check',
        description: '读取账号速率限制与配额窗口水位',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'log_ocr_extract',
        description: '对监控报错截图执行 OCR 提取关键错误栈',
        parameters: {
          type: 'object',
          properties: {
            imagePath: { type: 'string', title: '报错截图路径', description: 'evidence/error.png', default: '' },
          },
        },
      },
      {
        name: 'incident_runbook_gen',
        description: '根据服务名与只读约束生成线上故障止血与回滚方案',
        parameters: {
          type: 'object',
          properties: {
            serviceName: { type: 'string', title: '服务名', default: 'openbot-gateway' },
            readOnlyFirst: { type: 'boolean', title: '优先只读排查', default: true },
          },
        },
      },
    ],
    workbench: {
      panels: [
        {
          id: 'ops_triage_panel',
          title: '应急巡检与预案台',
          actions: [
            { id: 'check_quota', title: '读取订阅速率水位', tool: 'quota_ratelimit_check' },
            { id: 'ocr_log', title: '截图报错 OCR 提取', tool: 'log_ocr_extract' },
            { id: 'build_runbook', title: '生成故障止血预案', tool: 'incident_runbook_gen' },
          ],
        },
      ],
    },
  }),
]);

function assertNoFunctions(value, location = 'dshInput') {
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    throw makeCodeError('DSH2CODEX_NON_JSON', `Unsupported non-JSON value at ${location}`);
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoFunctions(v, `${location}[${i}]`));
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    assertNoFunctions(v, `${location}.${k}`);
  }
}

function assertSafeText(value, fieldName, { maxLength = 1000, allowEmpty = false } = {}) {
  if (typeof value !== 'string') {
    throw makeCodeError('DSH2CODEX_INVALID_INPUT', `${fieldName} must be a string`);
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw makeCodeError('DSH2CODEX_INVALID_INPUT', `${fieldName} contains control characters`);
  }
  const trimmed = value.trim();
  if (!allowEmpty && !trimmed) {
    throw makeCodeError('DSH2CODEX_INVALID_INPUT', `${fieldName} must not be empty`);
  }
  if (trimmed.length > maxLength) {
    throw makeCodeError('DSH2CODEX_INVALID_INPUT', `${fieldName} exceeds max length (${maxLength})`);
  }
  if (/[<>]/.test(trimmed) || UNSAFE_PROTOCOL_RE.test(trimmed)) {
    throw makeCodeError('DSH2CODEX_UNSAFE_HTML', `${fieldName} contains disallowed markup or script/data URI`);
  }
  assertNoSecretLiterals(trimmed, fieldName);
  return trimmed;
}

function sanitizeId(raw, fallback = 'item') {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^@[^/]+\//, '')
    .replace(/[^a-zA-Z0-9._:-]+/g, '_')
    .replace(/^[^a-zA-Z0-9]+/, '')
    .replace(/_+$/, '');
  const id = (cleaned || fallback).slice(0, 80);
  return ID_RE.test(id) ? id : fallback;
}

function truncateSafe(str, maxLength) {
  const trimmed = String(str || '').trim();
  if (trimmed.length <= maxLength) return trimmed;
  return trimmed.slice(0, Math.max(0, maxLength - 1)) + '…';
}

function jsonSchemaPropertyToCodexField(propKey, propSchema = {}, requiredList = []) {
  const id = sanitizeId(propKey, 'field');
  if (!propSchema || typeof propSchema !== 'object' || Array.isArray(propSchema)) {
    throw makeCodeError('DSH2CODEX_INVALID_SCHEMA', `Property "${propKey}" schema must be an object`);
  }
  const rawLabel = propSchema.title || propSchema.label || propSchema.description || propKey;
  const label = assertSafeText(truncateSafe(String(rawLabel), 110), `field(${id}).label`, { maxLength: 120 });
  const required = Array.isArray(requiredList) && requiredList.includes(propKey);
  const rawDesc = typeof propSchema.description === 'string' ? propSchema.description : '';
  const placeholder = rawDesc
    ? assertSafeText(truncateSafe(rawDesc, 180), `field(${id}).placeholder`, { maxLength: 200, allowEmpty: true })
    : '';

  if (propSchema.type === 'boolean') {
    return {
      id,
      label,
      type: 'toggle',
      defaultValue: propSchema.default === true,
      required,
    };
  }

  if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
    const labelMap = propSchema.enumLabels && typeof propSchema.enumLabels === 'object' ? propSchema.enumLabels : {};
    const options = propSchema.enum.map((val, idx) => {
      const value = assertSafeText(String(val), `field(${id}).enum[${idx}]`, { maxLength: 80 });
      const optLabel = Object.hasOwn(labelMap, value)
        ? assertSafeText(String(labelMap[value]), `field(${id}).enumLabel[${idx}]`, { maxLength: 120 })
        : value;
      return { value, label: optLabel };
    });
    const rawDefault = propSchema.default !== undefined
      ? assertSafeText(String(propSchema.default), `field(${id}).default`, { maxLength: 80, allowEmpty: true })
      : '';
    const defaultValue = options.some(o => o.value === rawDefault) ? rawDefault : options[0].value;
    return {
      id,
      label,
      type: 'select',
      options,
      defaultValue,
      required,
    };
  }

  const defaultValue = propSchema.default !== undefined
    ? assertSafeText(String(propSchema.default), `field(${id}).default`, { maxLength: 500, allowEmpty: true })
    : '';
  return {
    id,
    label,
    type: 'text',
    ...(placeholder ? { placeholder } : {}),
    defaultValue,
    required,
  };
}

function extractFieldsFromParameters(parameters, seenIds = new Set()) {
  if (!parameters || typeof parameters !== 'object') return [];
  const props = parameters.properties && typeof parameters.properties === 'object' ? parameters.properties : {};
  const required = Array.isArray(parameters.required) ? parameters.required : [];
  const out = [];
  for (const [key, schema] of Object.entries(props)) {
    const field = jsonSchemaPropertyToCodexField(key, schema, required);
    if (!seenIds.has(field.id)) {
      seenIds.add(field.id);
      out.push(field);
    }
  }
  return out;
}

function classifyDshToolToCodexAction(item, options = {}) {
  const strategy = ALLOWED_STRATEGIES.includes(options.strategy) ? options.strategy : 'auto';
  const defaultTargetBotId = assertSafeText(String(options.defaultTargetBotId || 'dsh_companion_bot'), 'defaultTargetBotId', { maxLength: 80 });
  const sourceName = String(item.tool || item.name || item.id || 'action').trim();
  const title = assertSafeText(truncateSafe(String(item.title || item.description || sourceName), 110), `action(${sourceName}).title`, { maxLength: 120 });
  const id = sanitizeId(item.id || sourceName, 'action');
  const combined = `${sourceName} ${title} ${item.description || ''} ${item.instructions || ''}`.toLowerCase();
  const fields = Array.isArray(options.fields) ? options.fields : [];
  const fieldRefs = fields.length > 0
    ? fields.map(f => `${f.label}={{${f.id}}}`).join('；')
    : '输入={{input}}';

  if (strategy === 'delegate_dsh') {
    return {
      action: {
        id,
        title: title.includes('DSH') ? title : truncateSafe(`${title} (DSH 委派)`, 118),
        mode: 'delegate_bot',
        zeroLLM: true,
        requiresApproval: true,
        bridgeTool: 'delegate_to_dsh_bot',
        defaultTask: truncateSafe(`执行 DSH 插件能力「${sourceName}」：${title}`, 480),
      },
      reportItem: {
        sourceId: sourceName,
        targetActionId: id,
        mode: 'delegate_bot',
        route: 'delegate_to_dsh_bot',
        reason: `策略 delegate_dsh：保留在 DSH Bot (${defaultTargetBotId}) 隔离执行`,
      },
    };
  }

  if (/(ratelimit|rate_limit|quota|额度|速率|limit)/i.test(combined)) {
    return {
      action: { id, title: truncateSafe(`${title} (0-LLM)`, 118), mode: 'appserver_rpc', zeroLLM: true, requiresApproval: true, rpcMethod: 'account/rateLimits/read' },
      reportItem: { sourceId: sourceName, targetActionId: id, mode: 'appserver_rpc', route: 'account/rateLimits/read', reason: '速率/额度巡检 -> 0-LLM AppServer RPC' },
    };
  }
  if (/(loaded.*thread|hot.*thread|热线程|已加载线程)/i.test(combined)) {
    return {
      action: { id, title: truncateSafe(`${title} (0-LLM)`, 118), mode: 'appserver_rpc', zeroLLM: true, requiresApproval: true, rpcMethod: 'thread/loaded/list' },
      reportItem: { sourceId: sourceName, targetActionId: id, mode: 'appserver_rpc', route: 'thread/loaded/list', reason: '热线程巡检 -> 0-LLM AppServer RPC' },
    };
  }
  if (/(thread.*list|session.*list|会话列表|线程列表)/i.test(combined)) {
    return {
      action: { id, title: truncateSafe(`${title} (0-LLM)`, 118), mode: 'appserver_rpc', zeroLLM: true, requiresApproval: true, rpcMethod: 'thread/list' },
      reportItem: { sourceId: sourceName, targetActionId: id, mode: 'appserver_rpc', route: 'thread/list', reason: '线程列表 -> 0-LLM AppServer RPC' },
    };
  }
  if (/(model.*list|catalog.*model|模型目录|可用模型)/i.test(combined)) {
    return {
      action: { id, title: truncateSafe(`${title} (0-LLM)`, 118), mode: 'appserver_rpc', zeroLLM: true, requiresApproval: true, rpcMethod: 'model/list' },
      reportItem: { sourceId: sourceName, targetActionId: id, mode: 'appserver_rpc', route: 'model/list', reason: '模型目录 -> 0-LLM AppServer RPC' },
    };
  }
  if (/(daemon|runtime_status|health_probe|warm_runtime|守护进程|运行态|构建会话)/i.test(combined)) {
    return {
      action: { id, title: truncateSafe(`${title} (0-LLM)`, 118), mode: 'appserver_rpc', zeroLLM: true, requiresApproval: true, rpcMethod: 'daemon/status' },
      reportItem: { sourceId: sourceName, targetActionId: id, mode: 'appserver_rpc', route: 'daemon/status', reason: 'Daemon 运行态 -> 0-LLM AppServer RPC' },
    };
  }

  if (/(ocr|screenshot_read|log_ocr|图像识字|文字提取)/i.test(combined)) {
    return {
      action: { id, title: truncateSafe(`${title} (0-LLM L2 OCR)`, 118), mode: 'bridge_l2', zeroLLM: true, requiresApproval: true, bridgeTool: 'l2_ocr' },
      reportItem: { sourceId: sourceName, targetActionId: id, mode: 'bridge_l2', route: 'l2_ocr', reason: 'OCR 识字 -> 0-LLM L2 OCR' },
    };
  }
  if (/(asr|audio_transcribe|speech_to_text|语音转写)/i.test(combined)) {
    return {
      action: { id, title: truncateSafe(`${title} (0-LLM L2 ASR)`, 118), mode: 'bridge_l2', zeroLLM: true, requiresApproval: true, bridgeTool: 'l2_asr' },
      reportItem: { sourceId: sourceName, targetActionId: id, mode: 'bridge_l2', route: 'l2_asr', reason: '语音转写 -> 0-LLM L2 ASR' },
    };
  }
  if (/(tts|text_to_speech|语音合成)/i.test(combined)) {
    return {
      action: { id, title: truncateSafe(`${title} (0-LLM L2 TTS)`, 118), mode: 'bridge_l2', zeroLLM: true, requiresApproval: true, bridgeTool: 'l2_tts' },
      reportItem: { sourceId: sourceName, targetActionId: id, mode: 'bridge_l2', route: 'l2_tts', reason: '语音合成 -> 0-LLM L2 TTS' },
    };
  }
  if (/(fetch|crawl|scrape|webpage|preview_url|preview_check|网页|抓取|预览页)/i.test(combined)) {
    return {
      action: { id, title: truncateSafe(`${title} (0-LLM L2 Fetch)`, 118), mode: 'bridge_l2', zeroLLM: true, requiresApproval: true, bridgeTool: 'l2_fetch' },
      reportItem: { sourceId: sourceName, targetActionId: id, mode: 'bridge_l2', route: 'l2_fetch', reason: '网页读取 -> 0-LLM L2 Fetch' },
    };
  }
  if (/(web_search|market_search|search_web|检索|联网搜索|全网查询)/i.test(combined)) {
    return {
      action: { id, title: truncateSafe(`${title} (0-LLM L2 Search)`, 118), mode: 'bridge_l2', zeroLLM: true, requiresApproval: true, bridgeTool: 'l2_search' },
      reportItem: { sourceId: sourceName, targetActionId: id, mode: 'bridge_l2', route: 'l2_search', reason: '联网搜索 -> 0-LLM L2 Search' },
    };
  }

  if (strategy === 'auto' && (item.requiresDshRuntime === true || /(plugin_state|dsh_sync|story_sync|cordis|archive_sync|仓库同步|插件态|归档回写)/i.test(combined))) {
    return {
      action: {
        id,
        title: truncateSafe(`${title} (委派 DSH)`, 118),
        mode: 'delegate_bot',
        zeroLLM: true,
        requiresApproval: true,
        bridgeTool: 'delegate_to_dsh_bot',
        defaultTask: truncateSafe(`调用 DSH 插件工具「${sourceName}」：${item.description || title}`, 480),
      },
      reportItem: {
        sourceId: sourceName,
        targetActionId: id,
        mode: 'delegate_bot',
        route: 'delegate_to_dsh_bot',
        reason: `有状态 DSH 插件能力 -> 受控委派 ${defaultTargetBotId} (TaskReceipt)`,
      },
    };
  }

  const instructionBlock = item.instructions
    ? `任务指引：${assertSafeText(truncateSafe(item.instructions, 600), 'vertical.instructions', { maxLength: 620 })}。`
    : (item.description ? `能力目标：${assertSafeText(truncateSafe(item.description, 400), 'tool.description', { maxLength: 420 })}。` : '');
  const criteriaBlock = Array.isArray(item.successCriteria) && item.successCriteria.length > 0
    ? `验收标准：${assertSafeText(truncateSafe(item.successCriteria.join('；'), 350), 'vertical.criteria', { maxLength: 380 })}。`
    : '';
  const promptTemplate = truncateSafe(
    `[从 DSH 转译到 Codex AppServer 执行 · ${sourceName}] ${instructionBlock}${criteriaBlock} 结构化输入参数：${fieldRefs}。请直接在当前工作区完成分析或产出可验证结果。`,
    1900,
  );

  return {
    action: {
      id,
      title,
      mode: 'turn_template',
      zeroLLM: false,
      requiresApproval: true,
      promptTemplate,
    },
    reportItem: {
      sourceId: sourceName,
      targetActionId: id,
      mode: 'turn_template',
      route: 'codex_appserver_turn',
      reason: '参数化编译为 Codex 1-Turn 标准动作模板',
    },
  };
}

function ensureDelegationFields(fields, seenFieldIds, defaultTargetBotId) {
  if (!seenFieldIds.has('targetBotId')) {
    seenFieldIds.add('targetBotId');
    fields.push({
      id: 'targetBotId',
      label: '目标 DSH Bot ID',
      type: 'text',
      placeholder: defaultTargetBotId,
      defaultValue: defaultTargetBotId,
      required: false,
    });
  }
  if (!seenFieldIds.has('task')) {
    seenFieldIds.add('task');
    fields.push({
      id: 'task',
      label: '委派子任务说明',
      type: 'text',
      placeholder: '输入交由 DSH Bot 执行的子任务详情',
      defaultValue: '',
      required: false,
    });
  }
}

function ensureL2Fields(fields, seenFieldIds, bridgeTool) {
  if ((bridgeTool === 'l2_fetch' || bridgeTool === 'l2_v1_fetch') && !seenFieldIds.has('targetUrl') && !seenFieldIds.has('url')) {
    seenFieldIds.add('targetUrl');
    fields.push({
      id: 'targetUrl',
      label: '目标网页 URL',
      type: 'text',
      placeholder: 'https://example.com',
      defaultValue: '',
      required: false,
    });
  } else if ((bridgeTool === 'l2_search' || bridgeTool === 'l2_v1_search') && !seenFieldIds.has('query')) {
    seenFieldIds.add('query');
    fields.push({
      id: 'query',
      label: '检索关键词',
      type: 'text',
      placeholder: '输入检索关键词',
      defaultValue: '',
      required: false,
    });
  }
}

/**
 * Compile either a DSH plugin manifest or a direct `openbot.codex-workbench-preset/1`
 * JSON document into a validated Codex Workbench preset and migration report.
 */
function convertDshToCodexPreset(dshInput, options = {}) {
  if (!dshInput || typeof dshInput !== 'object' || Array.isArray(dshInput)) {
    throw makeCodeError('DSH2CODEX_INVALID_INPUT', 'DSH manifest input must be a plain JSON object');
  }
  assertNoFunctions(dshInput, 'dshInput');
  assertNoSecretLiterals(dshInput, 'dsh2codex:input');

  // Direct import support for exported `openbot.codex-workbench-preset/1` payloads
  if (dshInput.schema === CODEX_WORKBENCH_PRESET_SCHEMA && Array.isArray(dshInput.panels)) {
    const validated = validateCodexWorkbenchPreset({ ...dshInput, source: dshInput.source || 'imported' });
    const mappedCounts = { appserver_rpc: 0, bridge_l2: 0, delegate_bot: 0, turn_template: 0 };
    const items = [];
    for (const panel of validated.panels) {
      for (const action of panel.actions) {
        if (Object.hasOwn(mappedCounts, action.mode)) mappedCounts[action.mode]++;
        items.push({
          panelId: panel.id,
          sourceId: action.id,
          targetActionId: action.id,
          mode: action.mode,
          route: action.rpcMethod || action.bridgeTool || 'codex_appserver_turn',
          reason: '直接导入标准化 openbot.codex-workbench-preset/1 JSON',
        });
      }
    }
    return {
      preset: validated,
      report: Object.freeze({
        sourcePlugin: validated.id,
        strategy: 'direct-preset',
        companionBotId: null,
        totalPanels: validated.panels.length,
        totalTools: 0,
        totalActions: items.length,
        mappedCounts,
        items,
      }),
    };
  }

  const strategy = ALLOWED_STRATEGIES.includes(options.strategy) ? options.strategy : 'auto';
  const defaultTargetBotId = assertSafeText(
    String(options.targetBotId || options.defaultTargetBotId || dshInput.companionBotId || 'dsh_companion_bot'),
    'targetBotId',
    { maxLength: 80 },
  );
  const rawName = dshInput.packageName || dshInput.id || dshInput.name || 'dsh_plugin';
  const rawTitle = dshInput.title || rawName;
  const domain = assertSafeText(String(options.domain || dshInput.domain || 'dsh-migrated'), 'preset.domain', { maxLength: 60 });
  const title = assertSafeText(truncateSafe(`${rawTitle} (Codex 版)`, 110), 'preset.title', { maxLength: 120 });
  const description = assertSafeText(
    truncateSafe(dshInput.description || `由 DSH 插件 ${rawName} 转译生成的 Codex 标准化工作台（策略：${strategy}）`, 380),
    'preset.description',
    { maxLength: 400, allowEmpty: true },
  );

  const tools = Array.isArray(dshInput.tools) ? dshInput.tools : [];
  const toolsByName = new Map();
  for (const tool of tools) {
    if (tool && typeof tool === 'object' && typeof tool.name === 'string' && tool.name.trim()) {
      toolsByName.set(tool.name.trim(), tool);
    }
  }

  const usedToolNames = new Set();
  const seenPanelIds = new Set();
  const panels = [];
  const reportItems = [];

  const srcPanels = Array.isArray(dshInput.workbench?.panels) ? dshInput.workbench.panels : [];
  for (let pIdx = 0; pIdx < srcPanels.length; pIdx++) {
    const srcPanel = srcPanels[pIdx];
    if (!srcPanel || typeof srcPanel !== 'object') continue;
    let panelId = sanitizeId(srcPanel.id || `panel_${pIdx + 1}`, `panel_${pIdx + 1}`);
    if (seenPanelIds.has(panelId)) panelId = sanitizeId(`${panelId}_${pIdx + 1}`, `panel_${pIdx + 1}`);
    seenPanelIds.add(panelId);

    const panelTitle = assertSafeText(truncateSafe(String(srcPanel.title || panelId), 110), `panel(${panelId}).title`, { maxLength: 120 });
    const panelDesc = srcPanel.description
      ? assertSafeText(truncateSafe(String(srcPanel.description), 230), `panel(${panelId}).description`, { maxLength: 240, allowEmpty: true })
      : '';

    const seenFieldIds = new Set();
    const fields = [];
    const srcActions = Array.isArray(srcPanel.actions) ? srcPanel.actions : [];
    for (const srcAct of srcActions) {
      const linkedTool = srcAct?.tool ? toolsByName.get(srcAct.tool) : null;
      if (linkedTool) {
        usedToolNames.add(linkedTool.name);
        fields.push(...extractFieldsFromParameters(linkedTool.parameters, seenFieldIds));
      }
    }

    const seenActionIds = new Set();
    const actions = [];
    for (let aIdx = 0; aIdx < srcActions.length; aIdx++) {
      const srcAct = srcActions[aIdx];
      if (!srcAct || typeof srcAct !== 'object') continue;
      const linkedTool = srcAct.tool ? toolsByName.get(srcAct.tool) : null;
      const { action, reportItem } = classifyDshToolToCodexAction(
        {
          id: srcAct.id || `act_${aIdx + 1}`,
          title: srcAct.title || linkedTool?.description || srcAct.tool || `Action ${aIdx + 1}`,
          tool: srcAct.tool,
          description: linkedTool?.description || srcAct.description || '',
          requiresDshRuntime: srcAct.requiresDshRuntime ?? linkedTool?.requiresDshRuntime,
        },
        { strategy, defaultTargetBotId, fields },
      );
      if (seenActionIds.has(action.id)) {
        action.id = sanitizeId(`${action.id}_${aIdx + 1}`, `act_${aIdx + 1}`);
      }
      seenActionIds.add(action.id);
      if (action.mode === 'delegate_bot') ensureDelegationFields(fields, seenFieldIds, defaultTargetBotId);
      if (action.mode === 'bridge_l2') ensureL2Fields(fields, seenFieldIds, action.bridgeTool);
      actions.push(action);
      reportItems.push({ panelId, ...reportItem });
    }

    if (actions.length > 0 && panels.length < 12) {
      panels.push({
        id: panelId,
        title: panelTitle,
        kind: 'codex-panel',
        ...(panelDesc ? { description: panelDesc } : {}),
        fields,
        actions,
      });
    }
  }

  const remainingTools = tools.filter(t => t && t.name && !usedToolNames.has(t.name));
  if (remainingTools.length > 0 && panels.length < 12) {
    const seenFieldIds = new Set();
    const fields = [];
    const seenActionIds = new Set();
    const actions = [];
    for (const t of remainingTools) {
      fields.push(...extractFieldsFromParameters(t.parameters, seenFieldIds));
    }
    for (let i = 0; i < remainingTools.length; i++) {
      const t = remainingTools[i];
      const { action, reportItem } = classifyDshToolToCodexAction(t, { strategy, defaultTargetBotId, fields });
      if (seenActionIds.has(action.id)) {
        action.id = sanitizeId(`${action.id}_${i + 1}`, `tool_${i + 1}`);
      }
      seenActionIds.add(action.id);
      if (action.mode === 'delegate_bot') ensureDelegationFields(fields, seenFieldIds, defaultTargetBotId);
      if (action.mode === 'bridge_l2') ensureL2Fields(fields, seenFieldIds, action.bridgeTool);
      actions.push(action);
      reportItems.push({ panelId: 'dsh_plugin_tools', ...reportItem });
    }
    const panelId = seenPanelIds.has('dsh_plugin_tools') ? sanitizeId(`dsh_tools_${panels.length + 1}`) : 'dsh_plugin_tools';
    panels.push({
      id: panelId,
      title: '插件工具动作面板',
      kind: 'codex-panel',
      description: truncateSafe(`从 ${rawName} 工具 JSON Schema 自动提取参数与执行映射。`, 230),
      fields,
      actions,
    });
    seenPanelIds.add(panelId);
  }

  const verticalTasks = Array.isArray(dshInput.vertical?.tasks) ? dshInput.vertical.tasks : [];
  if (verticalTasks.length > 0 && panels.length < 12) {
    const specId = sanitizeId(dshInput.vertical?.specialization?.id || 'vertical_tasks', 'vertical_tasks');
    const seenFieldIds = new Set();
    const fields = [];
    const seenActionIds = new Set();
    const actions = [];
    for (const task of verticalTasks) {
      if (task?.inputSchema) {
        fields.push(...extractFieldsFromParameters(task.inputSchema, seenFieldIds));
      }
      for (const reqToolName of Array.isArray(task?.requiredTools) ? task.requiredTools : []) {
        const linkedTool = toolsByName.get(reqToolName);
        if (linkedTool) fields.push(...extractFieldsFromParameters(linkedTool.parameters, seenFieldIds));
      }
    }
    for (let i = 0; i < verticalTasks.length; i++) {
      const task = verticalTasks[i];
      if (!task || typeof task !== 'object') continue;
      const { action, reportItem } = classifyDshToolToCodexAction(
        {
          id: task.id || `vertical_task_${i + 1}`,
          title: task.title || task.id || `垂直任务 ${i + 1}`,
          description: task.instructions || '',
          instructions: task.instructions,
          successCriteria: task.successCriteria,
        },
        { strategy: strategy === 'delegate_dsh' ? 'delegate_dsh' : 'codex_native', defaultTargetBotId, fields },
      );
      if (seenActionIds.has(action.id)) {
        action.id = sanitizeId(`${action.id}_${i + 1}`, `vtask_${i + 1}`);
      }
      seenActionIds.add(action.id);
      if (action.mode === 'delegate_bot') ensureDelegationFields(fields, seenFieldIds, defaultTargetBotId);
      actions.push(action);
      reportItems.push({ panelId: specId, ...reportItem });
    }
    if (actions.length > 0) {
      const panelId = seenPanelIds.has(specId) ? sanitizeId(`${specId}_panel`) : specId;
      panels.push({
        id: panelId,
        title: assertSafeText(truncateSafe(String(dshInput.vertical?.specialization?.title || '垂直交付与验收任务'), 110), 'vertical.title', { maxLength: 120 }),
        kind: 'codex-panel',
        description: '由 DSH Vertical 契约与验收标准自动编译为 Codex 结构化执行卡。',
        fields,
        actions,
      });
    }
  }

  if (panels.length === 0) {
    throw makeCodeError('DSH2CODEX_EMPTY_MANIFEST', 'DSH manifest must contain at least one workbench panel, tool, or vertical task');
  }

  const preset = validateCodexWorkbenchPreset({
    schema: CODEX_WORKBENCH_PRESET_SCHEMA,
    id: sanitizeId(`dsh2codex_${rawName}`, 'dsh2codex_custom'),
    domain,
    title,
    description,
    source: 'imported',
    panels,
  });

  const mappedCounts = { appserver_rpc: 0, bridge_l2: 0, delegate_bot: 0, turn_template: 0 };
  for (const item of reportItems) {
    if (Object.hasOwn(mappedCounts, item.mode)) mappedCounts[item.mode]++;
  }

  const report = Object.freeze({
    sourcePlugin: String(rawName),
    strategy,
    companionBotId: defaultTargetBotId,
    totalPanels: panels.length,
    totalTools: tools.length,
    totalActions: reportItems.length,
    mappedCounts,
    items: reportItems,
  });

  return { preset, report };
}

function listDshMarketplaceSamples() {
  return DSH_MARKETPLACE_SAMPLES.map(s => ({
    id: s.id,
    packageName: s.packageName,
    title: s.title,
    domain: s.domain,
    companionBotId: s.companionBotId || 'dsh_companion_bot',
    description: s.description,
    toolCount: (s.tools || []).length,
  }));
}

function getDshMarketplaceSample(sampleId) {
  const key = String(sampleId || '').trim();
  return DSH_MARKETPLACE_SAMPLES.find(s => s.id === key || s.packageName === key) || null;
}

module.exports = {
  ALLOWED_STRATEGIES,
  DSH_MARKETPLACE_SAMPLES,
  listDshMarketplaceSamples,
  getDshMarketplaceSample,
  jsonSchemaPropertyToCodexField,
  classifyDshToolToCodexAction,
  convertDshToCodexPreset,
};
