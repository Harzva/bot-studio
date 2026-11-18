'use strict';

const APP_RPA_TOOL_NAMES = Object.freeze([
  'app_rpa_status',
  'app_rpa_bind',
  'app_rpa_inspect',
  'app_rpa_upsert_playbook',
  'app_rpa_synthesize',
  'app_rpa_run'
]);

const BUNDLE_ID_DESC = '目标 macOS 应用 Bundle ID（如 com.tencent.meeting、com.apple.calculator、com.apple.TextEdit）。';
const fail = (code, message) => Object.assign(new Error(message), { code });

function extractJsonObject(rawText) {
  const text = String(rawText || '').trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const first = candidate.indexOf('{');
  const last = candidate.lastIndexOf('}');
  if (first < 0 || last <= first) {
    throw fail('APP_RPA_SYNTHESIS_INVALID_OUTPUT', '未能从推理结果中解析出有效的 JSON 剧本。');
  }
  return JSON.parse(candidate.slice(first, last + 1));
}

function buildSynthesisPrompt({ inspection, goal, preferredActionId }) {
  const conciseAx = (inspection.axElements || [])
    .filter(a => a.title || a.desc || a.identifier || ['AXTextField', 'AXTextArea', 'AXButton', 'AXMenuItem', 'AXCheckBox'].includes(a.role))
    .slice(0, 75)
    .map(a => ({ role: a.role, title: a.title, desc: a.desc, identifier: a.identifier, x: a.x, y: a.y, w: a.w, h: a.h }));
  const conciseOcr = (inspection.ocrLines || [])
    .slice(0, 75)
    .map(o => ({ text: o.text, cx: o.cx, cy: o.cy, w: o.w, h: o.h }));

  return [
    '你是 Bot Studio 的 macOS App Use (RPA) 剧本生成器。请根据下面绑定应用的真实观测数据，生成一个可重复执行、确定性的声明式 JSON RPA 剧本。',
    '只输出单个合法 JSON 对象，不要附加任何解释或 Markdown 之外的文字。',
    '',
    `应用名称：${inspection.name || inspection.bundleId}`,
    `Bundle ID：${inspection.bundleId}`,
    `URL Schemes：${JSON.stringify(inspection.urlSchemes || [])}`,
    `目标需求：${goal}`,
    preferredActionId ? `建议 actionId：${preferredActionId}` : '',
    '',
    '真实窗口：' + JSON.stringify((inspection.windows || []).slice(0, 5)),
    '真实 AX 控件采样：' + JSON.stringify(conciseAx),
    '真实屏幕 OCR 文字采样：' + JSON.stringify(conciseOcr),
    '',
    '严格 JSON Schema（仅允许以下操作 op）：',
    '- actionId: 小写字母开头的 2-64 位标识符（字母/数字/_/-）',
    '- title: 中文短名称',
    '- description: 用途描述',
    '- params: [{ "name": "paramName", "type": "string", "required": true, "description": "..." }]',
    '- steps (1-24步): 每步允许的 op 仅限：',
    '  1. { "op": "launch" }',
    '  2. { "op": "open_url", "url": "<必须属于上述 urlSchemes>://...{{param}}" }',
    '  3. { "op": "activate" }',
    '  4. { "op": "ax_press", "role": "...", "title": "...", "titleContains": "...", "identifierContains": "...", "clickCenter": true }',
    '  5. { "op": "ocr_click", "textEquals": "...", "textContains": "...", "occurrence": 0 }',
    '  6. { "op": "type_text", "text": "...{{param}}...", "replaceAll": false }',
    '  7. { "op": "key_shortcut", "key": "return|tab|escape|c|v|a|n|0-9|...", "modifiers": ["cmd"|"shift"|"alt"|"ctrl"] }',
    '  8. { "op": "wait_text", "textContains": "...", "timeoutMs": 4000 }',
    '  9. { "op": "abort_if_text", "textContains": "...", "code": "BLOCKED", "reason": "..." }',
    ' 10. { "op": "sleep_ms", "ms": 400 }',
    '',
    '注意：优先使用 open_url（若 urlSchemes 可用）、ax_press 与确定的 key_shortcut；若文本输入需先激活窗口并聚焦输入框再 type_text；禁止使用任意外部坐标或未列出的 op。'
  ].filter(Boolean).join('\n');
}

function createAppRpaTools({ RISK, failure }) {
  return [
    {
      name: 'app_rpa_status',
      title: '查看应用绑定与 RPA 能力',
      risk: RISK.safe,
      desc: '查看当前 Bot 已绑定的本机应用（App Use）、各应用已装配的预置 RPA 动作与自建剧本，以及本机已安装的应用清单。',
      params: {
        type: 'object',
        properties: {
          includeInstalledApps: { type: 'boolean', description: '是否同时枚举本机已安装应用（默认 false）' }
        },
        additionalProperties: false
      },
      async run(args, deps, context) {
        if (typeof deps?.appRpa?.status !== 'function') {
          throw failure('当前宿主未接通应用 RPA 能力。', 'APP_RPA_UNAVAILABLE');
        }
        return deps.appRpa.status(args || {}, context);
      }
    },
    {
      name: 'app_rpa_bind',
      title: '请求绑定专属应用到当前 Bot',
      risk: RISK.confirm,
      desc: '请求将指定 macOS 应用（bundleId）绑定给当前 Bot；需用户显式确认审批。绑定后当前 Bot 即拥有对该应用的 RPA 观测、剧本学习与执行边界。',
      params: {
        type: 'object',
        properties: {
          bundleId: { type: 'string', minLength: 2, maxLength: 160, description: BUNDLE_ID_DESC },
          appName: { type: 'string', maxLength: 80, description: '可选应用显示名称' },
          notes: { type: 'string', maxLength: 300, description: '绑定用途说明' }
        },
        required: ['bundleId'],
        additionalProperties: false
      },
      async run(args, deps, context) {
        if (typeof deps?.appRpa?.bind !== 'function') {
          throw failure('当前宿主未接通应用绑定服务。', 'APP_RPA_UNAVAILABLE');
        }
        return deps.appRpa.bind(args || {}, context);
      }
    },
    {
      name: 'app_rpa_inspect',
      title: '探测已绑定应用界面与协议',
      risk: RISK.safe,
      desc: '只读探测已绑定本机应用的 URL Scheme、苹果脚本支持度、当前窗口坐标、AX 无障碍控件树和屏幕 OCR 文本；未绑定的应用会被严格拒绝。',
      params: {
        type: 'object',
        properties: {
          bundleId: { type: 'string', minLength: 2, maxLength: 160, description: BUNDLE_ID_DESC },
          launchIfStopped: { type: 'boolean', description: '若应用未启动，是否先拉起后再探测（默认 false）' }
        },
        required: ['bundleId'],
        additionalProperties: false
      },
      async run(args, deps, context) {
        if (typeof deps?.appRpa?.inspect !== 'function') {
          throw failure('当前宿主未接通应用探测服务。', 'APP_RPA_UNAVAILABLE');
        }
        return deps.appRpa.inspect(args || {}, context);
      }
    },
    {
      name: 'app_rpa_upsert_playbook',
      title: '保存应用自定义 RPA 剧本',
      risk: RISK.safe,
      desc: '将经过设计的声明式 JSON RPA 剧本（支持 launch / open_url / activate / ax_press / ocr_click / type_text / key_shortcut / wait_text / abort_if_text / sleep_ms）保存到当前已绑定应用，供本 Bot 及后续复用。',
      params: {
        type: 'object',
        properties: {
          bundleId: { type: 'string', minLength: 2, maxLength: 160, description: BUNDLE_ID_DESC },
          actionId: { type: 'string', minLength: 2, maxLength: 64 },
          title: { type: 'string', maxLength: 80 },
          description: { type: 'string', maxLength: 400 },
          params: { type: 'array', items: { type: 'object' } },
          steps: { type: 'array', minItems: 1, maxItems: 24, items: { type: 'object' } }
        },
        required: ['bundleId', 'actionId', 'steps'],
        additionalProperties: false
      },
      async run(args, deps, context) {
        if (typeof deps?.appRpa?.upsertPlaybook !== 'function') {
          throw failure('当前宿主未接通剧本保存服务。', 'APP_RPA_UNAVAILABLE');
        }
        return deps.appRpa.upsertPlaybook(args || {}, context);
      }
    },
    {
      name: 'app_rpa_synthesize',
      title: '自动学习并生成应用 RPA 剧本',
      risk: RISK.confirm,
      desc: '泛化学习核心能力：针对任意已绑定但尚无内置 RPA 动作的新应用，自动探测其真实窗口 AX 控件树、OCR 与 URL Scheme，优先调用本机智能体（如 codex / agy / gemini / claude，或回退宿主大模型）自动编写、校验并沉淀为可重复执行的 RPA 剧本。',
      params: {
        type: 'object',
        properties: {
          bundleId: { type: 'string', minLength: 2, maxLength: 160, description: BUNDLE_ID_DESC },
          goal: { type: 'string', minLength: 2, maxLength: 500, description: '想让该应用自动完成的任务目标描述' },
          actionId: { type: 'string', maxLength: 64, description: '期望生成的动作标识（如 create_note）' },
          agentId: { type: 'string', description: '优先调用的本机 CLI 智能体（如 auto、codex、agy、gemini；传 none 仅用宿主模型）' },
          launchIfStopped: { type: 'boolean', description: '未启动时是否先打开应用以便提取界面控件（默认 true）' }
        },
        required: ['bundleId', 'goal'],
        additionalProperties: false
      },
      async run(args, deps, context) {
        if (typeof deps?.appRpa?.synthesize !== 'function') {
          throw failure('当前宿主未接通 RPA 剧本学习服务。', 'APP_RPA_UNAVAILABLE');
        }
        return deps.appRpa.synthesize(args || {}, context);
      }
    },
    {
      name: 'app_rpa_run',
      title: '执行应用 RPA 动作',
      risk: RISK.confirm,
      desc: '执行当前 Bot 已绑定应用的预置 RPA 动作（如腾讯会议 check_state / join_meeting / open_audio_settings / leave_meeting）或已沉淀的自建 RPA 剧本。严禁用于未绑定应用。',
      params: {
        type: 'object',
        properties: {
          bundleId: { type: 'string', minLength: 2, maxLength: 160, description: BUNDLE_ID_DESC },
          actionId: { type: 'string', minLength: 2, maxLength: 64, description: '要执行的 RPA 动作 ID' },
          params: { type: 'object', description: '传递给动作或剧本的参数对象，例如 { "meetingCode": "7794329581" }' }
        },
        required: ['bundleId', 'actionId'],
        additionalProperties: false
      },
      async run(args, deps, context) {
        if (typeof deps?.appRpa?.run !== 'function') {
          throw failure('当前宿主未接通应用 RPA 执行服务。', 'APP_RPA_UNAVAILABLE');
        }
        return deps.appRpa.run(args || {}, context);
      }
    }
  ];
}

function createAppRpaDependency({
  engine,
  botId,
  guard = () => {},
  signal,
  localAgentInvoke = null,
  fallbackLlm = null
} = {}) {
  return {
    async status(args = {}) {
      guard();
      const summary = engine.getBotSummary(botId);
      const installedApps = args.includeInstalledApps === true
        ? (await engine.listInstalledApps({ signal })).apps
        : undefined;
      return { ok: true, ...summary, ...(installedApps ? { installedApps } : {}) };
    },
    async bind(args = {}) {
      guard();
      const bundleId = String(args.bundleId || '').trim();
      let appName = typeof args.appName === 'string' ? args.appName.trim() : '';
      if (!appName) {
        try {
          const listRes = await engine.listInstalledApps({ signal });
          appName = (listRes.apps || []).find(a => a.bundleId === bundleId)?.name || '';
        } catch (_) {}
      }
      return engine.bindApp(botId, { bundleId, appName, notes: args.notes || '' });
    },
    async inspect(args = {}) {
      guard();
      return engine.inspectBoundApp(botId, String(args.bundleId || '').trim(), {
        launchIfStopped: args.launchIfStopped === true,
        signal
      });
    },
    async upsertPlaybook(args = {}) {
      guard();
      const { bundleId, ...playbook } = args || {};
      return engine.upsertPlaybookAction(botId, String(bundleId || '').trim(), playbook, {
        authorBotId: botId,
        synthesizedVia: 'bot-authored'
      });
    },
    async synthesize(args = {}, context = {}) {
      guard();
      const bundleId = String(args.bundleId || '').trim();
      const goal = String(args.goal || '').trim();
      if (!goal) throw fail('APP_RPA_INVALID_ARGS', '需要描述要生成的 RPA 任务目标 goal');
      const inspection = await engine.inspectBoundApp(botId, bundleId, {
        launchIfStopped: args.launchIfStopped !== false,
        signal
      });
      const prompt = buildSynthesisPrompt({
        inspection,
        goal,
        preferredActionId: typeof args.actionId === 'string' ? args.actionId.trim() : ''
      });

      const requestedAgent = typeof args.agentId === 'string' && args.agentId.trim() ? args.agentId.trim() : 'auto';
      let rawOutput = '';
      let synthesizedVia = '';
      let agentError = null;

      if (requestedAgent !== 'none' && typeof localAgentInvoke === 'function') {
        try {
          const agentRes = await localAgentInvoke({
            operation: 'run',
            agentId: requestedAgent,
            prompt,
            timeoutMs: 60000
          }, context);
          if (agentRes?.text) {
            rawOutput = agentRes.text;
            synthesizedVia = `local-agent:${agentRes.agentId}`;
          }
        } catch (err) {
          agentError = err?.message || String(err);
        }
      }

      if (!rawOutput && typeof fallbackLlm === 'function') {
        guard();
        rawOutput = await fallbackLlm(prompt, { signal });
        synthesizedVia = 'host-llm';
      }

      if (!rawOutput) {
        throw fail('APP_RPA_SYNTHESIS_FAILED', agentError || '没有可用的本机智能体或宿主大模型以生成 RPA 剧本');
      }

      let parsed = extractJsonObject(rawOutput);
      if (args.actionId && typeof args.actionId === 'string' && args.actionId.trim()) {
        parsed.actionId = args.actionId.trim();
      }
      const saved = engine.upsertPlaybookAction(botId, bundleId, parsed, {
        authorBotId: botId,
        synthesizedVia
      });
      return {
        ok: true,
        bundleId,
        synthesizedVia,
        ...(agentError ? { agentFallbackNote: agentError } : {}),
        action: saved.action
      };
    },
    async run(args = {}) {
      guard();
      return engine.runAction(
        botId,
        String(args.bundleId || '').trim(),
        String(args.actionId || '').trim(),
        args.params && typeof args.params === 'object' ? args.params : {},
        { signal }
      );
    }
  };
}

module.exports = {
  APP_RPA_TOOL_NAMES,
  createAppRpaTools,
  createAppRpaDependency,
  buildSynthesisPrompt,
  extractJsonObject
};
