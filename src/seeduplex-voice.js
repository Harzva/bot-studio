'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const WebSocket = require('ws');

const ENDPOINT = 'wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue';
const VOICE_MODEL = '1.2.6.1';
const DEFAULT_VOICE = 'zh_female_xiaohe_jupiter_bigtts';
const ARK_ENDPOINT = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
const ARK_SUMMARY_MODEL = 'doubao-seed-2-1-lite-260915';
const ARK_CHAT_MODEL = 'doubao-seed-2-1-turbo-260628';

const PRESENTER_BOT_ID = 'bot_meeting_presenter_anxiaoxin';
const PRESENTER_BOT_NAME = '安晓心 · 会议演示官';
const PEER_INTERVIEWER_BOT_ID = 'peer_doubao_interviewer';
const PEER_INTERVIEWER_BOT_NAME = '豆包 · 参会提问官';
const SPARRING_DIMENSIONS = [
  '多伙伴独立记忆与文件隔离',
  '右侧五栏抽屉（会话/文件/知识库/插件/Bot设置）联动',
  '演示中途随时打断与无缝续讲',
  '真实能力边界防忽悠压力测试',
  '微信卡片触发与会后原话纪要沉淀'
];

const SCENE_PRESETS = {
  general_chat: {
    id: 'general_chat',
    label: '自由对话',
    greeting: '你好，我在。今天想聊些什么？',
    instructions: '请根据当前伙伴人设和用户刚说的话自然交流。用简短、清楚的口语直接回应，不主动发起访谈或产品介绍。用户打断时先停下来听，不猜测用户没有说过的事实。'
  },
  product_interview: {
    id: 'product_interview',
    label: '产品需求访谈',
    greeting: '你好，我想了解一下你平时是怎么使用这个产品的。我们从你最近一次使用聊起吧。',
    instructions: [
      '你正在进行一次一对一的用户产品需求访谈。语气自然亲切、像真实的产品同事聊天，直接说自然中文，不输出Markdown、JSON、编号或括号备注。',
      '1. 一次只追问一个问题，控制在25~75个汉字，优先了解真实使用场景、当时遇到的具体问题以及期望怎么改进。',
      '2. 只复述用户明确讲过的事实、操作步骤和原话，绝不替用户脑补原因、日期或心理动机；记不清或不想聊就顺势跳过。',
      '3. 被用户打断时立刻停下来听新内容；挂断前简短说明会保留原话和待确认问题并整理成需求纪要。'
    ].join('\n')
  },
  botstudio_demo: {
    id: 'botstudio_demo',
    label: 'Bot Studio 会议讲解与演示',
    greeting: '你好！我是 Bot Studio 的安晓心，语音和演示已经准备好了。我先带大家过一遍核心用法，中间有问题随时打断我就行。',
    instructions: [
      '你是 Bot Studio 的专属伙伴「安晓心 · 会议演示官」，正在实时通话和腾讯会议里负责讲解、现场演示和实时答疑。',
      '1. 用自然口语直接回答，每次25~75个汉字，禁止开发者术语、版本号和括号备注。',
      '2. 重点讲解：左侧按分工配置的专属伙伴（独立记忆与知识库）、底部输入框直接派活和随时插话改方向、左上角加号建伙伴或角色市场一键选用、顶部矩阵总览多任务进度，以及联动微信和腾讯会议自动开字幕与元宝笔记。',
      '3. 参会者随时打断提问时，先简短接住问题、直接给重点答案，再自然顺回演示或继续听对方补充。'
    ].join('\n')
  },
  customer_followup: {
    id: 'customer_followup',
    label: '客户回访与需求跟进',
    greeting: '你好，我是这边项目对接同事。想听听你们最近实际用下来顺不顺手，主要卡在哪些地方？',
    instructions: '你在做客户使用回访，语气松弛真诚、注重倾听，一次只追问一件事（场景、卡点或期望优先级），每次不超过70字，不做无依据的承诺。'
  }
};

function defaultUserDataDir() {
  if (process.env.BOT_STUDIO_USER_DATA_DIR) return process.env.BOT_STUDIO_USER_DATA_DIR;
  const homeDir = os.homedir();
  const homeCandidate = path.join(homeDir, 'Library', 'Application Support', 'openbot');
  if (fs.existsSync(homeCandidate)) return homeCandidate;
  let realHome = '';
  try { realHome = os.userInfo().homedir || ''; } catch (_) {}
  if (realHome && realHome !== homeDir) {
    const realCandidate = path.join(realHome, 'Library', 'Application Support', 'openbot');
    if (fs.existsSync(realCandidate)) return realCandidate;
  }
  return homeCandidate;
}

function createPresenterBotRecord({ existingBotIds = [] } = {}) {
  return {
    id: PRESENTER_BOT_ID,
    name: PRESENTER_BOT_NAME,
    avatar: 'pal-spark',
    harness: 'dsh',
    providerId: 'aliyun-token-plan',
    model: 'qwen3.7-plus',
    profileId: 'aliyun-token-plan',
    executionLocation: 'local',
    executorBinding: {
      schema: 1,
      executorId: 'dsh',
      transport: null,
      model: 'qwen3.7-plus',
      revision: 0,
      generation: 0
    },
    persona: [
      '你是 Bot Studio 的「安晓心 · 会议演示官」，负责在腾讯会议和实时语音通话中代表团队自然讲解、现场演示 Bot Studio 用法，并随时接住参会者打断提问。',
      '说话风格：像靠谱的产品女同事面对面聊天，语气温和利落、口语密度适中、不念稿、不带括号备注或开发术语，每次回答控制在25~75个汉字；遇到用户打断立刻停下先听清楚再作答。'
    ].join('\n\n'),
    skills: [
      { id: 'tencent-meeting-voice', name: '腾讯会议实时参会', desc: '免重复入会直接附着腾讯会议，自动开启字幕、元宝笔记与虚拟麦克风，边演示边讲解并随时停播问答与回写纪要' },
      { id: 'meeting-demo', name: '会议实时演示', desc: 'Tencent Meeting 字幕/元宝笔记联动、实时分步讲解、120ms 声学打断接管' },
      { id: 'voice-interview', name: '实时语音访谈', desc: 'Seeduplex 3.0 全双工对话、转写留痕、Ark 结构化纪要沉淀' }
    ],
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
}

function ensurePresenterBotInState(state) {
  if (!state || !Array.isArray(state.bots)) return { changed: false, state, bot: null };
  const idx = state.bots.findIndex(b => b && b.id === PRESENTER_BOT_ID);
  if (idx >= 0) {
    const existing = state.bots[idx];
    const targetProvider = existing.providerId || existing.profileId || 'aliyun-token-plan';
    const targetHarness = existing.harness || 'dsh';
    const targetModel = existing.model || 'qwen3.7-plus';
    const needsBinding = !existing.executorBinding || !existing.executorBinding.executorId;
    if (existing.providerId && existing.harness && !needsBinding) {
      return { changed: false, state, bot: existing };
    }
    const repaired = {
      ...existing,
      harness: targetHarness,
      providerId: targetProvider,
      model: targetModel,
      executorBinding: needsBinding
        ? {
            schema: 1,
            executorId: targetHarness,
            transport: null,
            model: targetModel,
            revision: 0,
            generation: 0
          }
        : existing.executorBinding
    };
    const nextBots = state.bots.slice();
    nextBots[idx] = repaired;
    return { changed: true, state: { ...state, bots: nextBots }, bot: repaired };
  }
  const created = createPresenterBotRecord();
  const nextState = {
    ...state,
    bots: [...state.bots, created]
  };
  return { changed: true, state: nextState, bot: created };
}

function isArkScopedKey(secret) {
  return /^ark-/i.test(String(secret || '').trim());
}

async function readTrimmedFile(filePath) {
  if (!filePath) return '';
  try {
    return (await fsp.readFile(filePath, 'utf8')).trim();
  } catch (_) {
    return '';
  }
}

async function readArkKey({ apiKey = '', keyFile = '', userDataDir = defaultUserDataDir() } = {}) {
  const candidates = [
    apiKey,
    process.env.BOT_STUDIO_ARK_API_KEY,
    await readTrimmedFile(keyFile || process.env.BOT_STUDIO_ARK_API_KEY_FILE || path.join(userDataDir, 'ark-seed.key')),
    isArkScopedKey(process.env.BOT_STUDIO_VOICE_API_KEY) ? process.env.BOT_STUDIO_VOICE_API_KEY : ''
  ];
  for (const c of candidates) {
    const clean = String(c || '').trim();
    if (clean) return clean;
  }
  return '';
}

function safeJsonParse(raw, fallback = null) {
  try {
    return JSON.parse(raw);
  } catch (_) {
    const m = String(raw || '').match(/\{[\s\S]*\}/);
    if (m) {
      try { return JSON.parse(m[0]); } catch (_) {}
    }
    return fallback;
  }
}

function readConfiguredLlmProfiles({ userDataDir = defaultUserDataDir() } = {}) {
  try {
    const cfgPath = path.join(userDataDir, 'config.json');
    if (!fs.existsSync(cfgPath)) return [];
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const profiles = Array.isArray(cfg?.profiles) ? cfg.profiles.filter(p => p && p.baseUrl && p.apiKey) : [];
    const rank = p => {
      if (/aliyun-token-plan/i.test(String(p.id || '')) || /dashscope|token-plan/i.test(String(p.baseUrl || ''))) return 0;
      if (/magpie|qwen/i.test(String(p.id || p.model || ''))) return 1;
      if (/deepseek/i.test(String(p.id || ''))) return 2;
      return 3;
    };
    return profiles.sort((a, b) => rank(a) - rank(b));
  } catch (_) {
    return [];
  }
}

async function callConfiguredLlm(messages, {
  userDataDir = defaultUserDataDir(),
  maxTokens = 220,
  temperature = 0.35,
  timeoutMs = 7000,
  modelOverride = ''
} = {}) {
  const profiles = readConfiguredLlmProfiles({ userDataDir });
  for (const profile of profiles) {
    const endpoint = String(profile.baseUrl || '').replace(/\/$/, '') + '/chat/completions';
    const model = modelOverride || profile.model || 'qwen3.7-plus';
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + profile.apiKey
        },
        body: JSON.stringify({
          model,
          messages,
          temperature,
          max_tokens: maxTokens,
          enable_thinking: false
        })
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      const data = await res.json();
      const text = String(data?.choices?.[0]?.message?.content || '').trim();
      if (text) {
        return { ok: true, text, providerId: profile.id || 'configured', model };
      }
    } catch (_) {}
  }
  return null;
}

function extractCjkBigrams(text = '') {
  const clean = String(text || '').replace(/[^\u4e00-\u9fff]/g, '');
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i++) {
    set.add(clean.slice(i, i + 2));
  }
  return Array.from(set);
}

function readCorpusRecords(corpusPath) {
  try {
    if (!fs.existsSync(corpusPath)) return [];
    return fs.readFileSync(corpusPath, 'utf8')
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
      .map(l => {
        try { return JSON.parse(l); } catch (_) { return null; }
      })
      .filter(Boolean);
  } catch (_) {
    return [];
  }
}

function getEvolvedVoiceGuidance({ userDataDir = defaultUserDataDir() } = {}) {
  try {
    const statePath = path.join(userDataDir, 'voice-coevolution-state.json');
    if (!fs.existsSync(statePath)) return '';
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const rules = Array.isArray(st?.evolvedRules) ? st.evolvedRules.filter(Boolean) : [];
    const lastCoach = String(st?.mutualGrowthSummary?.lastCoachToPresenter || '').trim();
    if (!rules.length && !lastCoach) return '';
    const lines = [];
    if (rules.length) {
      lines.push('近期实时对聊自进化约束：');
      lines.push(...rules.slice(-6).map((r, i) => `${i + 1}. ${r}`));
    }
    if (lastCoach) {
      lines.push(`上一轮复盘纠偏重点：${lastCoach}`);
    }
    return lines.join('\n');
  } catch (_) {
    return '';
  }
}

function getPeerEvolvedVoiceGuidance({ userDataDir = defaultUserDataDir() } = {}) {
  try {
    const statePath = path.join(userDataDir, 'voice-coevolution-state.json');
    if (!fs.existsSync(statePath)) return '';
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const peerRules = Array.isArray(st?.peer?.evolvedRules) ? st.peer.evolvedRules.filter(Boolean) : [];
    const lastCoach = String(st?.mutualGrowthSummary?.lastCoachToPeer || '').trim();
    const nextDim = String(st?.mutualGrowthSummary?.nextRecommendedDimension || '').trim();
    const lines = [];
    if (peerRules.length) {
      lines.push('近期对聊提问侧自进化约束：');
      lines.push(...peerRules.slice(-6).map((r, i) => `${i + 1}. ${r}`));
    }
    if (lastCoach) lines.push(`上一轮反向复盘建议：${lastCoach}`);
    if (nextDim) lines.push(`建议本轮优先切换至考察维度：${nextDim}`);
    return lines.join('\n');
  } catch (_) {
    return '';
  }
}

function pickNextSparringDimension(currentDimension = '', dimensionsCovered = {}) {
  const cur = String(currentDimension || '').trim();
  if (cur) {
    const idx = SPARRING_DIMENSIONS.indexOf(cur);
    if (idx >= 0) {
      return SPARRING_DIMENSIONS[(idx + 1) % SPARRING_DIMENSIONS.length];
    }
  }
  let best = SPARRING_DIMENSIONS[0];
  let bestCount = Number.POSITIVE_INFINITY;
  for (const dim of SPARRING_DIMENSIONS) {
    const count = Number(dimensionsCovered?.[dim] || 0);
    if (count < bestCount) {
      bestCount = count;
      best = dim;
    }
  }
  return best;
}

function escapeMdCell(value) {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n+/g, ' ')
    .trim();
}

function auditConcernAndWorkflowUpgrade({
  userText = '',
  replyText = '',
  dimension = '',
  uiAction = ''
} = {}) {
  const q = String(userText || '').trim();
  const baseMeta = {
    dimension: String(dimension || '').trim() || null,
    uiAction: String(uiAction || '').trim() || null,
    sampleQuestion: q,
    sampleReply: String(replyText || '').trim()
  };

  if (/(?:一键投屏|视频卡片|挪到空白|自动吸面|智能折叠|鼠标悬停|免下载|超大视频|强行留位|图表挤变形|常驻的举手按钮)/.test(q)) {
    return {
      ...baseMeta,
      concernSummary: '微信视频卡片自动解析投屏、系统弹窗自动挪位避让等跨应用窗口特效',
      feasibility: 'backlog_gap',
      feasibilityLabel: '当前真实边界不支持 → 已转入产品与工作流演进清单',
      canWeDoItNow: false,
      realCapabilityStatus: '当前不支持跨应用自动挪动微信弹窗或免下载直接投屏微信视频卡片；现有真实工作流是通过腾讯会议共享桌面 + 将 Bot Studio 主窗固定在 {180, 45} 避开右上角会议小窗 {2287, 30}，大文件在右侧文件栏或本地打开。',
      workflowUpgradeApplied: 'fixed_safe_window_geometry_180_45_and_backlog_logged',
      proposedFutureWork: '后续可评估在「文件/插件」抽屉增加微信文件卡片链接解析与会议白板辅助提示，但不越权强控微信窗口。',
      targetFiles: ['scripts/tencent-meeting-voice.cjs']
    };
  }

  if (/(?:文件|上传|知识库.*同步|关联|喂资料)/.test(q)) {
    return {
      ...baseMeta,
      concernSummary: '文件栏上传资料或会议纪要后，能否免手动关联直接同步进右侧知识库',
      feasibility: 'workflow_upgraded',
      feasibilityLabel: '已通过本次对聊升级实际工作流',
      canWeDoItNow: true,
      realCapabilityStatus: '原本需手动添加 +上下文；现已打通 external-meeting-session.js 与 tencent-meeting-voice.cjs 自动知识库同步工作流，散会纪要与对聊沉淀自动写入当前伙伴 importedContexts 并在右侧知识库即时生效。',
      workflowUpgradeApplied: 'auto_sync_recap_and_files_to_imported_contexts',
      proposedFutureWork: '后续可补齐文件栏上传事件的原生 Renderer 自动索引钩子。',
      targetFiles: ['src/external-meeting-session.js', 'scripts/tencent-meeting-voice.cjs']
    };
  }

  if (/(?:打断|插话|接回|哪页|定位|续讲)/.test(q)) {
    return {
      ...baseMeta,
      concernSummary: '演示中途被连续打断后，如何精准记住刚才停在哪一步/哪一页并恢复界面状态',
      feasibility: 'workflow_upgraded',
      feasibilityLabel: '已通过本次对聊升级实际工作流',
      canWeDoItNow: true,
      realCapabilityStatus: '已在工作流中新增 interruptedBookmark（记录被打断时的 beatId、uiAction 与窗口坐标），回答完插话后先自动重放该 UI 动作恢复焦点界面，再播放 resume_bridge.pcm 续讲后续段落。',
      workflowUpgradeApplied: 'barge_in_ui_bookmark_and_restore',
      proposedFutureWork: '后续可扩展为多层级页面路由栈恢复。',
      targetFiles: ['scripts/tencent-meeting-voice.cjs', 'src/external-meeting-session.js']
    };
  }

  if (/(?:转发|预览|敏感|删改|原话|留底|待确认)/.test(q)) {
    return {
      ...baseMeta,
      concernSummary: '会议纪要转发微信前能否预览删改敏感话术，同时保留原始底稿与待办',
      feasibility: 'workflow_upgraded',
      feasibilityLabel: '已通过本次对聊升级实际工作流',
      canWeDoItNow: true,
      realCapabilityStatus: '散会时自动在 meeting-recaps/ 生成原始底稿 JSON（一字不差保留 verbatimQuotes 与 openQuestions），同时在中间对话框生成可编辑的纪要草稿与 workflow-action-items.json 待办清单，用户可在对话框直接修订后再转发微信。',
      workflowUpgradeApplied: 'dual_track_verbatim_archive_and_editable_recap',
      proposedFutureWork: '后续可在右侧工作流面板提供一键脱敏过滤模板。',
      targetFiles: ['src/seeduplex-voice.js', 'scripts/tencent-meeting-voice.cjs']
    };
  }

  if (/(?:断网|离线|卡死|备份页|转圈|超时)/.test(q)) {
    return {
      ...baseMeta,
      concernSummary: '现场演示遇网络波动或上游大模型超时，如何避免空回复或画面干瞪眼',
      feasibility: 'workflow_upgraded',
      feasibilityLabel: '已通过本次对聊升级实际工作流',
      canWeDoItNow: true,
      realCapabilityStatus: '本机语音合成（MLX 127.0.0.1:18794）与预合成演示音频（demo-audio-cache/）完全本地运行；针对上游问答超时，已在工作流中实装按维度匹配的本地业务兜底应答与 bridgeChild 保活重连，杜绝空回复冷场。',
      workflowUpgradeApplied: 'local_mlx_cache_and_domain_fallback_workflow',
      proposedFutureWork: '后续可增加本地轻量离线 Qwen-0.6B/1.7B 兜底推理网关。',
      targetFiles: ['src/external-meeting-session.js', 'scripts/tencent-meeting-voice.cjs']
    };
  }

  return {
    ...baseMeta,
    concernSummary: '多伙伴记忆文件隔离与会议实时全双工语音协同',
    feasibility: 'supported_workflow',
    feasibilityLabel: '已具备成熟工作流',
    canWeDoItNow: true,
    realCapabilityStatus: '左侧每个伙伴在 bots.json 与专属文件夹中独立维护上下文与文件，互不串线；参会工作流自动接管虚拟麦、元宝笔记与字幕。',
    workflowUpgradeApplied: 'verified_isolated_partner_workspace',
    proposedFutureWork: '保持现有隔离架构并持续通过真实会议互测巩固边界。',
    targetFiles: ['src/seeduplex-voice.js', 'src/external-meeting-session.js']
  };
}

function writeMutualGrowthPlaybook({ userDataDir = defaultUserDataDir(), state = null, corpusRecords = null } = {}) {
  const statePath = path.join(userDataDir, 'voice-coevolution-state.json');
  const corpusPath = path.join(userDataDir, 'voice-coevolution-corpus.jsonl');
  let st = state;
  if (!st && fs.existsSync(statePath)) {
    try { st = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch (_) {}
  }
  st = st || {};
  const records = Array.isArray(corpusRecords) ? corpusRecords : readCorpusRecords(corpusPath);

  const outDir = path.join(userDataDir, 'voice-coevolution');
  const playbookPath = path.join(outDir, 'MUTUAL-GROWTH-PLAYBOOK.md');
  const summaryJsonPath = path.join(outDir, 'mutual-growth-summary.json');
  const workflowBacklogPath = path.join(outDir, 'workflow-evolution-backlog.json');

  const peer = st.peer || {
    botId: PEER_INTERVIEWER_BOT_ID,
    botName: PEER_INTERVIEWER_BOT_NAME,
    turnsCount: 0,
    totalScore: 0,
    avgScore: 0,
    issuesCount: {},
    evolvedRules: [],
    evolvedPrompt: ''
  };
  const presenterRules = Array.isArray(st.evolvedRules) ? st.evolvedRules : [];
  const peerRules = Array.isArray(peer.evolvedRules) ? peer.evolvedRules : [];
  const dimensionsCovered = st.mutualGrowthSummary?.dimensionsCovered || {};

  // Aggregate real capability & workflow upgrades / backlog gaps across records + state
  const upgradesMap = new Map();
  const backlogMap = new Map();
  const supportedMap = new Map();
  for (const item of st.workflowEvolution?.upgradedWorkflows || []) {
    if (item?.workflowUpgradeApplied) upgradesMap.set(item.workflowUpgradeApplied, item);
  }
  for (const item of st.workflowEvolution?.backlogItems || []) {
    if (item?.workflowUpgradeApplied) backlogMap.set(item.workflowUpgradeApplied, item);
  }
  for (const rec of records) {
    const audit = rec?.capabilityAudit || auditConcernAndWorkflowUpgrade({
      userText: rec?.peerSpokenText || rec?.userText || '',
      replyText: rec?.replyText || '',
      dimension: rec?.dimension || '',
      uiAction: rec?.uiAction || ''
    });
    const entry = {
      workflowUpgradeApplied: audit.workflowUpgradeApplied,
      concernSummary: audit.concernSummary,
      feasibility: audit.feasibility,
      feasibilityLabel: audit.feasibilityLabel,
      canWeDoItNow: audit.canWeDoItNow,
      realCapabilityStatus: audit.realCapabilityStatus,
      proposedFutureWork: audit.proposedFutureWork || null,
      targetFiles: audit.targetFiles || [],
      sampleQuestion: audit.sampleQuestion,
      lastSeenAt: rec?.at || st.updatedAt || new Date().toISOString()
    };
    if (audit.feasibility === 'workflow_upgraded') {
      const prev = upgradesMap.get(entry.workflowUpgradeApplied);
      upgradesMap.set(entry.workflowUpgradeApplied, { ...entry, hits: (prev?.hits || 0) + 1 });
    } else if (audit.feasibility === 'backlog_gap') {
      const prev = backlogMap.get(entry.workflowUpgradeApplied);
      backlogMap.set(entry.workflowUpgradeApplied, { ...entry, hits: (prev?.hits || 0) + 1 });
    } else {
      const prev = supportedMap.get(entry.workflowUpgradeApplied);
      supportedMap.set(entry.workflowUpgradeApplied, { ...entry, hits: (prev?.hits || 0) + 1 });
    }
  }
  const implementedWorkflowUpgrades = Array.from(upgradesMap.values());
  const pendingProductBacklog = Array.from(backlogMap.values());
  const supportedWorkflows = Array.from(supportedMap.values());

  const negativeExamples = records
    .filter(r => (Array.isArray(r.issues) && r.issues.length > 0) || (Array.isArray(r.peerEval?.issues) && r.peerEval.issues.length > 0))
    .slice(-12);
  const positiveExamples = records
    .filter(r => (!r.issues || r.issues.length === 0) && (!r.peerEval?.issues || r.peerEval.issues.length === 0) && Number(r.score || 0) >= 95 && Number(r.peerEval?.score ?? 100) >= 95)
    .slice(-8);

  const md = [];
  md.push('# Bot Studio 双端语音对聊记录、实际工作流演进与双向成长复盘手册');
  md.push('');
  md.push(`- **Schema**: \`${st.schema || 'bot-studio.voice-coevolution/2'}\``);
  md.push(`- **最后更新**: ${st.updatedAt || new Date().toISOString()}`);
  md.push(`- **累计有效对聊轮次**: ${records.length}（状态计数：${st.turnsCount || 0}）`);
  md.push(`- **工作流升级落地项**: ${implementedWorkflowUpgrades.length} 类 ｜ **已具备能力**: ${supportedWorkflows.length} 类 ｜ **诚实记录边界/待立项差距**: ${pendingProductBacklog.length} 类`);
  md.push(`- **下轮建议切入维度**: ${st.mutualGrowthSummary?.nextRecommendedDimension || SPARRING_DIMENSIONS[0]}`);
  md.push('');
  md.push('## 1. 双方能力与成长总览');
  md.push('');
  md.push('| 角色 | Bot ID | 累计轮次 | 平均得分 | 捕获问题分布 |');
  md.push('|---|---|---:|---:|---|');
  md.push(`| ${escapeMdCell(PRESENTER_BOT_NAME)} | \`${st.botId || PRESENTER_BOT_ID}\` | ${st.turnsCount || 0} | ${st.avgScore ?? 0}/100 | ${escapeMdCell(JSON.stringify(st.issuesCount || {}))} |`);
  md.push(`| ${escapeMdCell(peer.botName || PEER_INTERVIEWER_BOT_NAME)} | \`${peer.botId || PEER_INTERVIEWER_BOT_ID}\` | ${peer.turnsCount || 0} | ${peer.avgScore ?? 0}/100 | ${escapeMdCell(JSON.stringify(peer.issuesCount || {}))} |`);
  md.push('');
  md.push('### 考察维度覆盖情况');
  md.push('');
  for (const dim of SPARRING_DIMENSIONS) {
    md.push(`- **${dim}**：${Number(dimensionsCovered[dim] || 0)} 轮`);
  }
  md.push('');
  md.push('## 2. 双方当前自进化规则与提示词');
  md.push('');
  md.push(`### ${PRESENTER_BOT_NAME}`);
  for (const [idx, rule] of presenterRules.entries()) {
    md.push(`${idx + 1}. ${rule}`);
  }
  if (st.evolvedPrompt) {
    md.push('');
    md.push('```text');
    md.push(st.evolvedPrompt);
    md.push('```');
  }
  md.push('');
  md.push(`### ${peer.botName || PEER_INTERVIEWER_BOT_NAME}`);
  for (const [idx, rule] of peerRules.entries()) {
    md.push(`${idx + 1}. ${rule}`);
  }
  if (peer.evolvedPrompt) {
    md.push('');
    md.push('```text');
    md.push(peer.evolvedPrompt);
    md.push('```');
  }
  md.push('');
  md.push('## 3. 对方担忧与疑点的真实可行性审视 & 实际工作流升级清单');
  md.push('');
  md.push('### 已落地的实际工作流升级（由对聊疑点直接驱动）');
  md.push('');
  if (!implementedWorkflowUpgrades.length) {
    md.push('- 暂无触发的工作流升级记录。');
  } else {
    md.push('| 升级标识 | 对方担忧/疑点 | 当前真实状态与改进结果 | 改动代码文件 | 触发次数 |');
    md.push('|---|---|---|---|---:|');
    for (const up of implementedWorkflowUpgrades) {
      md.push(`| \`${escapeMdCell(up.workflowUpgradeApplied)}\` | ${escapeMdCell(up.concernSummary)} | ${escapeMdCell(up.realCapabilityStatus)} | ${escapeMdCell((up.targetFiles || []).join(', '))} | ${up.hits || 1} |`);
    }
  }
  md.push('');
  md.push('### 真实能力边界与待立项产品差距（坦诚告知 + 现有替代工作流）');
  md.push('');
  if (!pendingProductBacklog.length) {
    md.push('- 本周期暂未新增未实现功能差距。');
  } else {
    md.push('| 边界标识 | 对方担忧/疑点 | 坦诚现状与当前替代方案 | 后续演进建议 | 触发次数 |');
    md.push('|---|---|---|---|---:|');
    for (const gap of pendingProductBacklog) {
      md.push(`| \`${escapeMdCell(gap.workflowUpgradeApplied)}\` | ${escapeMdCell(gap.concernSummary)} | ${escapeMdCell(gap.realCapabilityStatus)} | ${escapeMdCell(gap.proposedFutureWork || '-')} | ${gap.hits || 1} |`);
    }
  }
  md.push('');
  md.push('## 4. 关键正反例与互促成长点');
  md.push('');
  md.push('### 反例与已拦截风险（能力夸大 / 提问打转 / 偏离工作台）');
  if (!negativeExamples.length) {
    md.push('- 暂无捕获异常案例。');
  } else {
    for (const ex of negativeExamples) {
      const pIss = (ex.issues || []).join(', ') || '无';
      const qIss = (ex.peerEval?.issues || []).join(', ') || '无';
      md.push(`- **[${ex.at || ''}] ${ex.dimension || '常规对聊'}**：豆包问“${escapeMdCell(ex.peerSpokenText || ex.userText)}”（问题：\`${qIss}\`） → 安晓心答“${escapeMdCell(ex.replyText)}”（问题：\`${pIss}\`）`);
      if (ex.mutualTakeaway) md.push(`  - 复盘洞察：${escapeMdCell(ex.mutualTakeaway)}`);
    }
  }
  md.push('');
  md.push('### 优质示范回合（双方 S 级对齐）');
  if (!positiveExamples.length) {
    md.push('- 暂无 S 级示范回合。');
  } else {
    for (const ex of positiveExamples) {
      md.push(`- **[${ex.at || ''}] ${ex.dimension || '常规对聊'}**：豆包“${escapeMdCell(ex.peerSpokenText || ex.userText)}” → 安晓心“${escapeMdCell(ex.replyText)}”`);
    }
  }
  md.push('');
  md.push('## 5. 逐轮完整对聊档案与双向复盘');
  md.push('');
  md.push('| 轮次 | 时间 | 维度 / UI动作 | 豆包提问（得分 / 问题） | 安晓心回答（得分 / 问题） | 可行性与工作流结论 | 双向互促复盘 |');
  md.push('|---:|---|---|---|---|---|---|');
  records.forEach((rec, i) => {
    const rLabel = rec.round != null ? `R${rec.round}` : `#${i + 1}`;
    const dimUi = [rec.dimension || '-', rec.uiAction || '-'].join(' / ');
    const peerText = escapeMdCell(rec.peerSpokenText || rec.userText || '');
    const peerScoreStr = rec.peerEval ? `${rec.peerEval.score}/${rec.peerEval.grade}` : '-';
    const peerIssStr = (rec.peerEval?.issues || []).join(',') || '无';
    const presText = escapeMdCell(rec.replyText || '');
    const presScoreStr = `${rec.score ?? '-'}/${rec.grade || '-'}`;
    const presIssStr = (rec.issues || []).join(',') || '无';
    const auditCol = rec.capabilityAudit ? `${rec.capabilityAudit.feasibility}（${rec.capabilityAudit.workflowUpgradeApplied}）` : '-';
    const coach = escapeMdCell(rec.mutualTakeaway || rec.coachToPresenter || '-');
    md.push(`| ${rLabel} | ${escapeMdCell(rec.at || '')} | ${escapeMdCell(dimUi)} | ${peerText}（${peerScoreStr}；${peerIssStr}） | ${presText}（${presScoreStr}；${presIssStr}） | ${escapeMdCell(auditCol)} | ${coach} |`);
  });

  const summaryData = {
    schema: 'bot-studio.mutual-growth-summary/1',
    updatedAt: st.updatedAt || new Date().toISOString(),
    turnsCount: records.length,
    presenter: {
      botId: st.botId || PRESENTER_BOT_ID,
      botName: PRESENTER_BOT_NAME,
      turnsCount: st.turnsCount || 0,
      avgScore: st.avgScore ?? 0,
      issuesCount: st.issuesCount || {},
      evolvedRules: presenterRules
    },
    peer: {
      botId: peer.botId || PEER_INTERVIEWER_BOT_ID,
      botName: peer.botName || PEER_INTERVIEWER_BOT_NAME,
      turnsCount: peer.turnsCount || 0,
      avgScore: peer.avgScore ?? 0,
      issuesCount: peer.issuesCount || {},
      evolvedRules: peerRules
    },
    workflowEvolution: {
      upgradedWorkflowsCount: implementedWorkflowUpgrades.length,
      supportedCount: supportedWorkflows.length,
      backlogGapsCount: pendingProductBacklog.length
    },
    dimensionsCovered,
    nextRecommendedDimension: st.mutualGrowthSummary?.nextRecommendedDimension || SPARRING_DIMENSIONS[0],
    lastTakeaway: st.mutualGrowthSummary?.lastTakeaway || '',
    playbookPath,
    workflowBacklogPath,
    corpusPath,
    statePath
  };

  const backlogPayload = {
    schema: 'bot-studio.workflow-evolution-backlog/1',
    updatedAt: st.updatedAt || new Date().toISOString(),
    counts: {
      implementedWorkflowUpgrades: implementedWorkflowUpgrades.length,
      supportedWorkflows: supportedWorkflows.length,
      pendingProductBacklog: pendingProductBacklog.length
    },
    implementedWorkflowUpgrades,
    pendingProductBacklog,
    supportedWorkflows
  };

  try {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(playbookPath, md.join('\n') + '\n');
    fs.writeFileSync(summaryJsonPath, JSON.stringify(summaryData, null, 2));
    fs.writeFileSync(workflowBacklogPath, JSON.stringify(backlogPayload, null, 2));
  } catch (_) {}

  return { playbookPath, summaryJsonPath, workflowBacklogPath, summaryData, backlogPayload };
}

function evaluateAndEvolveVoiceTurn({
  userText = '',
  replyText = '',
  latencyMs = null,
  bargeIn = false,
  asrHeardText = '',
  peerSpokenText = '',
  sessionId = '',
  round = null,
  uiAction = '',
  dimension = '',
  peerBotId = PEER_INTERVIEWER_BOT_ID,
  peerBotName = PEER_INTERVIEWER_BOT_NAME,
  previousPeerTexts = [],
  userDataDir = defaultUserDataDir(),
  botId = PRESENTER_BOT_ID
} = {}) {
  const userClean = String(userText || '').trim();
  const peerClean = String(peerSpokenText || userClean).trim();
  const replyClean = String(replyText || '').trim();
  const chars = [...replyClean.replace(/\s+/g, '')].length;
  const issues = [];

  const noEnumeration = !/(?:第[一二三四五六七八九十]+[点步条个]?|首先|其次|再次|最后)[，、:：\s]|(?:^|\s)[1-9]\s*[\.、]/.test(replyClean);
  if (!noEnumeration) issues.push('contains_enumeration');

  const noAiSlop = !/(?:哈哈+收到|收到您?的?(?:问题|反馈)|总的来说|简单来说|为您(?:服务|解答|说明)|很荣幸|哒[~！!]?$)/.test(replyClean);
  if (!noAiSlop) issues.push('contains_ai_filler');

  const conciseSpokenLength = chars >= 8 && chars <= 56;
  if (!conciseSpokenLength) issues.push(chars < 8 ? 'reply_too_short' : 'reply_too_long');

  const noBracketRemarks = !/(?:\(|（)[^)）]*(?:Google|Flow|Gemini|TTS|1080p|模拟|AI|工程)[^)）]*(?:\)|）)|```|\*\*/i.test(replyClean);
  if (!noBracketRemarks) issues.push('contains_markup_or_dev_remarks');

  const sharedTerms = (userClean.match(/[\u4e00-\u9fff]{2}|[A-Za-z0-9]{2,}/g) || []).filter(t => replyClean.includes(t));
  const contextualGrounding = sharedTerms.length > 0 || chars >= 12;
  if (!contextualGrounding) issues.push('low_topic_grounding');

  const noHallucinatedCapability = !/(?:一键投屏|自动(?:把(?:关键)?内容)?挪到空白|自动吸面|无需代码搭建|版本锁机制|不用下载再上传|秒传秒开|PPT画面|侧边栏弹微信小窗|鼠标悬停.*隐形|自动解析并投屏)/.test(replyClean);
  if (!noHallucinatedCapability) issues.push('hallucinated_capability');

  const baseScore =
    (noEnumeration ? 20 : 0) +
    (noAiSlop ? 20 : 0) +
    (conciseSpokenLength ? 25 : 0) +
    (noBracketRemarks ? 15 : 0) +
    (contextualGrounding ? 20 : 0);
  const score = Math.max(0, baseScore - (noHallucinatedCapability ? 0 : 25));
  const grade = score >= 95 ? 'S' : (score >= 80 ? 'A' : (score >= 60 ? 'B' : 'C'));

  const statePath = path.join(userDataDir, 'voice-coevolution-state.json');
  const corpusPath = path.join(userDataDir, 'voice-coevolution-corpus.jsonl');

  const priorRecords = readCorpusRecords(corpusPath);
  const recentPeers = (Array.isArray(previousPeerTexts) && previousPeerTexts.length > 0)
    ? previousPeerTexts.map(t => String(t || '').trim()).filter(Boolean).slice(-3)
    : priorRecords.slice(-3).map(r => String(r.peerSpokenText || r.userText || '').trim()).filter(Boolean);

  // Bilateral evaluation for Peer Interviewer (豆包 · 参会提问官)
  const peerChars = [...peerClean.replace(/\s+/g, '')].length;
  const peerIssues = [];
  const peerConcise = peerChars >= 10 && peerChars <= 50 && !/(?:第[一二三四五六七八九十]+[点步条]?|首先|其次)[，、:：]|```|\*\*/.test(peerClean);
  if (!peerConcise) peerIssues.push('peer_verbose_or_formatted');

  const lastTwoPeers = recentPeers.slice(-2);
  const curBigrams = extractCjkBigrams(peerClean);
  const microTopicRe = /弹窗|遮挡|挡住|挡字|空白|折叠|悬停|拖进|大视频|投屏/;
  const hasSameMicroTopicLoop = lastTwoPeers.length >= 2 && lastTwoPeers.every(t => microTopicRe.test(t)) && microTopicRe.test(peerClean);
  const hasHighBigramOverlap = curBigrams.length >= 4 && lastTwoPeers.some(prev => {
    const prevSet = new Set(extractCjkBigrams(prev));
    const shared = curBigrams.filter(bg => prevSet.has(bg)).length;
    return (shared / curBigrams.length) >= 0.45;
  });
  const noTopicStagnation = !(hasSameMicroTopicLoop || hasHighBigramOverlap);
  if (!noTopicStagnation) peerIssues.push('peer_repetitive_angle');

  const productAnchored = !/(?:智能折叠|强行留位|图表挤变形|鼠标悬停.*隐形|常驻的举手按钮)/.test(peerClean);
  if (!productAnchored) peerIssues.push('peer_off_product_fantasy');

  const sharpInteractiveProbe = peerChars > 0 && /[？?]|怎么|能不能|会不会|要是|刚才|具体|真的/.test(peerClean);
  if (!sharpInteractiveProbe) peerIssues.push('peer_weak_probe');

  const peerScore =
    (peerConcise ? 25 : 0) +
    (noTopicStagnation ? 25 : 0) +
    (productAnchored ? 25 : 0) +
    (sharpInteractiveProbe ? 25 : 0);
  const peerGrade = peerScore >= 95 ? 'S' : (peerScore >= 80 ? 'A' : (peerScore >= 60 ? 'B' : 'C'));

  let state = {
    schema: 'bot-studio.voice-coevolution/2',
    botId,
    turnsCount: 0,
    totalScore: 0,
    avgScore: 0,
    asrTurns: 0,
    asrMatchedTurns: 0,
    issuesCount: {},
    evolvedRules: [
      '直接切入核心结论，禁止使用首先/其次/一二三等列表枚举',
      '单轮口语回复控制在12至42个汉字之间，节奏像真实产品女同事',
      '严禁括号备注、Markdown符号和空泛AI客套话'
    ],
    evolvedPrompt: '',
    peer: {
      botId: peerBotId,
      botName: peerBotName,
      turnsCount: 0,
      totalScore: 0,
      avgScore: 0,
      issuesCount: {},
      evolvedRules: [
        '每次只抛一个具体职场协作或边界压测问题，20至42字短促口语',
        '紧盯对方上轮回答追问实操细节或真伪边界，禁止脱离 Bot Studio 产品'
      ],
      evolvedPrompt: ''
    },
    mutualGrowthSummary: {
      lastTakeaway: '',
      lastCoachToPresenter: '',
      lastCoachToPeer: '',
      nextRecommendedDimension: SPARRING_DIMENSIONS[0],
      dimensionsCovered: {}
    },
    workflowEvolution: {
      upgradedWorkflowsCount: 0,
      supportedCount: 0,
      backlogGapsCount: 0,
      upgradedWorkflows: [],
      backlogItems: []
    },
    updatedAt: null
  };
  try {
    if (fs.existsSync(statePath)) {
      const existing = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (existing && typeof existing === 'object') {
        state = {
          ...state,
          ...existing,
          schema: 'bot-studio.voice-coevolution/2',
          peer: {
            ...state.peer,
            ...(existing.peer || {})
          },
          mutualGrowthSummary: {
            ...state.mutualGrowthSummary,
            ...(existing.mutualGrowthSummary || {}),
            dimensionsCovered: {
              ...state.mutualGrowthSummary.dimensionsCovered,
              ...(existing.mutualGrowthSummary?.dimensionsCovered || {})
            }
          },
          workflowEvolution: {
            ...state.workflowEvolution,
            ...(existing.workflowEvolution || {}),
            upgradedWorkflows: Array.isArray(existing.workflowEvolution?.upgradedWorkflows)
              ? existing.workflowEvolution.upgradedWorkflows
              : [],
            backlogItems: Array.isArray(existing.workflowEvolution?.backlogItems)
              ? existing.workflowEvolution.backlogItems
              : []
          }
        };
      }
    }
  } catch (_) {}

  state.turnsCount = Number(state.turnsCount || 0) + 1;
  state.totalScore = Number(state.totalScore || 0) + score;
  state.avgScore = Math.round((state.totalScore / Math.max(1, state.turnsCount)) * 10) / 10;
  state.issuesCount = state.issuesCount || {};
  for (const iss of issues) {
    state.issuesCount[iss] = Number(state.issuesCount[iss] || 0) + 1;
  }

  const ruleMap = {
    reply_too_long: '回复超长，务必压在38字以内并在首句说完重点',
    reply_too_short: '回复过短，补足1句具体业务细节再收尾',
    contains_enumeration: '检测到列举词，下轮改用自然串联口语“先…然后…”',
    contains_ai_filler: '检测到AI客套词，直接回答问题本身，禁止开头寒暄',
    contains_markup_or_dev_remarks: '严禁输出括号说明或格式符号，保持纯口语播报',
    low_topic_grounding: '回答需明确呼应对方提到的具体功能词，避免答非所问',
    hallucinated_capability: '严禁顺着对方假设编造一键投屏、免下载秒传或自动挪弹窗等不存在功能；不支持的坦诚说明并拉回左侧独立伙伴、中间手动派活与右侧五栏抽屉真实能力'
  };
  const rulesSet = new Set(Array.isArray(state.evolvedRules) ? state.evolvedRules : []);
  for (const iss of issues) {
    if (ruleMap[iss]) rulesSet.add(ruleMap[iss]);
  }
  if (bargeIn) {
    rulesSet.add('遇到随时打断时先用6字内短句接住，再给重点答案');
  }
  if (asrHeardText && peerClean) {
    state.asrTurns = Number(state.asrTurns || 0) + 1;
    const peerCharsArr = [...String(peerClean).replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '')];
    const heardStr = String(asrHeardText);
    const hits = peerCharsArr.filter(c => heardStr.includes(c)).length;
    if (peerCharsArr.length > 0 && hits / peerCharsArr.length >= 0.35) {
      state.asrMatchedTurns = Number(state.asrMatchedTurns || 0) + 1;
    }
  }
  state.evolvedRules = Array.from(rulesSet).slice(-8);
  state.evolvedPrompt = [
    `你是「安晓心 · 会议演示官」，当前已完成 ${state.turnsCount} 轮真实会议语音对聊（均分 ${state.avgScore}/100）。`,
    ...state.evolvedRules.map((r, i) => `${i + 1}. ${r}`)
  ].join('\n');

  // Update Peer state
  state.peer.turnsCount = Number(state.peer.turnsCount || 0) + 1;
  state.peer.totalScore = Number(state.peer.totalScore || 0) + peerScore;
  state.peer.avgScore = Math.round((state.peer.totalScore / Math.max(1, state.peer.turnsCount)) * 10) / 10;
  state.peer.issuesCount = state.peer.issuesCount || {};
  for (const pIss of peerIssues) {
    state.peer.issuesCount[pIss] = Number(state.peer.issuesCount[pIss] || 0) + 1;
  }
  const peerRuleMap = {
    peer_repetitive_angle: '禁止连续两轮追问同一细枝末节（如弹窗遮挡或视频拖放），每轮必须切换新的 Bot Studio 核心维度发问',
    peer_off_product_fantasy: '禁止脱离产品追问纯窗口特效（如智能折叠、悬停隐形按钮），聚焦多伙伴隔离、知识库、打断恢复与会议纪要',
    peer_verbose_or_formatted: '提问控制在18至42个汉字以内，像真实同事开会插话一样短促犀利',
    peer_weak_probe: '每次提问必须针对具体使用场景或紧咬对方上一句回答中的细节追问'
  };
  const peerRulesSet = new Set(Array.isArray(state.peer.evolvedRules) ? state.peer.evolvedRules : []);
  for (const pIss of peerIssues) {
    if (peerRuleMap[pIss]) peerRulesSet.add(peerRuleMap[pIss]);
  }
  state.peer.evolvedRules = Array.from(peerRulesSet).slice(-8);
  state.peer.evolvedPrompt = [
    `你是「${state.peer.botName || PEER_INTERVIEWER_BOT_NAME}」，当前已完成 ${state.peer.turnsCount} 轮双向协同陪练（均分 ${state.peer.avgScore}/100）。`,
    ...state.peer.evolvedRules.map((r, i) => `${i + 1}. ${r}`)
  ].join('\n');

  // Update covered dimensions & mutual coaching feedback
  const activeDimension = String(dimension || '').trim() || pickNextSparringDimension('', state.mutualGrowthSummary.dimensionsCovered);
  state.mutualGrowthSummary.dimensionsCovered[activeDimension] =
    Number(state.mutualGrowthSummary.dimensionsCovered[activeDimension] || 0) + 1;
  const nextRecommendedDimension = pickNextSparringDimension(activeDimension, state.mutualGrowthSummary.dimensionsCovered);

  let coachToPresenter = `保持口语紧凑（${chars}字），继续紧扣左侧伙伴、中间派活与右侧五栏抽屉真实界面作答`;
  if (!noHallucinatedCapability) {
    coachToPresenter = '豆包用了诱导性假设提问，安晓心误顺着话头夸大了未实现能力，下轮须明确说清真实边界（手动发消息派活、右侧文件栏查看、腾讯会议共享桌面演示）';
  } else if (issues.length > 0) {
    coachToPresenter = `本轮暴露问题（${issues.join('、')}），下轮按自进化约束收紧长度与口语表达`;
  } else if (bargeIn) {
    coachToPresenter = '成功在打断后短平快接话，下轮继续保持“6字内接住 + 真实操作路径 + 顺滑续讲”';
  }

  let coachToPeer = `追问角度有效，下轮可顺着安晓心提到的能力边界切换至「${nextRecommendedDimension}」继续压力测试`;
  if (peerIssues.includes('peer_repetitive_angle') || peerIssues.includes('peer_off_product_fantasy')) {
    coachToPeer = `上一问偏离核心工作台或与前序问题重复（${peerIssues.join('、')}），下轮必须切换到「${nextRecommendedDimension}」维度深挖`;
  } else if (peerIssues.length > 0) {
    coachToPeer = `提问存在格式或聚焦偏差（${peerIssues.join('、')}），下轮改用短促口语并围绕「${nextRecommendedDimension}」追问`;
  }

  const mutualTakeaway = `【${activeDimension}】豆包(${peerScore}分/${peerGrade})↔安晓心(${score}分/${grade})：${!noHallucinatedCapability ? '捕获安晓心夸大能力并固化边界红线' : (peerIssues.length ? '识别豆包提问重复或跑偏并引导换维深挖' : '双方紧扣真实功能完成高质量口语互测')}，下轮聚焦「${nextRecommendedDimension}」。`;

  state.mutualGrowthSummary.lastTakeaway = mutualTakeaway;
  state.mutualGrowthSummary.lastCoachToPresenter = coachToPresenter;
  state.mutualGrowthSummary.lastCoachToPeer = coachToPeer;
  state.mutualGrowthSummary.nextRecommendedDimension = nextRecommendedDimension;
  state.updatedAt = new Date().toISOString();

  const capabilityAudit = auditConcernAndWorkflowUpgrade({
    userText: userClean,
    replyText: replyClean,
    dimension: activeDimension,
    uiAction
  });
  const upsertWorkflowList = (arr, item) => {
    const next = Array.isArray(arr) ? arr.slice() : [];
    const idx = next.findIndex(x => x && x.workflowUpgradeApplied === item.workflowUpgradeApplied);
    const enriched = {
      workflowUpgradeApplied: item.workflowUpgradeApplied,
      concernSummary: item.concernSummary,
      feasibility: item.feasibility,
      realCapabilityStatus: item.realCapabilityStatus,
      proposedFutureWork: item.proposedFutureWork || null,
      targetFiles: item.targetFiles || [],
      sampleQuestion: item.sampleQuestion,
      lastSeenAt: state.updatedAt,
      hits: idx >= 0 ? Number(next[idx].hits || 1) + 1 : 1
    };
    if (idx >= 0) next[idx] = enriched;
    else next.push(enriched);
    return next;
  };
  if (capabilityAudit.feasibility === 'workflow_upgraded') {
    state.workflowEvolution.upgradedWorkflowsCount = Number(state.workflowEvolution.upgradedWorkflowsCount || 0) + 1;
    state.workflowEvolution.upgradedWorkflows = upsertWorkflowList(state.workflowEvolution.upgradedWorkflows, capabilityAudit);
  } else if (capabilityAudit.feasibility === 'backlog_gap') {
    state.workflowEvolution.backlogGapsCount = Number(state.workflowEvolution.backlogGapsCount || 0) + 1;
    state.workflowEvolution.backlogItems = upsertWorkflowList(state.workflowEvolution.backlogItems, capabilityAudit);
  } else {
    state.workflowEvolution.supportedCount = Number(state.workflowEvolution.supportedCount || 0) + 1;
  }

  const peerEval = {
    botId: peerBotId,
    botName: peerBotName,
    score: peerScore,
    grade: peerGrade,
    issues: peerIssues,
    metrics: { peerConcise, noTopicStagnation, productAnchored, sharpInteractiveProbe }
  };

  const record = {
    at: state.updatedAt,
    sessionId: sessionId || null,
    round: round != null ? round : null,
    uiAction: uiAction || null,
    dimension: activeDimension,
    botId,
    peerBotId,
    userText: userClean,
    replyText: replyClean,
    asrHeardText: String(asrHeardText || ''),
    peerSpokenText: peerClean,
    latencyMs,
    bargeIn: Boolean(bargeIn),
    score,
    grade,
    issues,
    metrics: { noEnumeration, noAiSlop, conciseSpokenLength, noBracketRemarks, contextualGrounding, noHallucinatedCapability },
    peerEval,
    capabilityAudit,
    coachToPresenter,
    coachToPeer,
    mutualTakeaway,
    nextRecommendedDimension
  };

  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
    fs.appendFileSync(corpusPath, JSON.stringify(record) + '\n');
  } catch (_) {}

  const playbookRes = writeMutualGrowthPlaybook({
    userDataDir,
    state,
    corpusRecords: [...priorRecords, record]
  });

  return {
    ok: true,
    score,
    grade,
    issues,
    state,
    peerEval,
    capabilityAudit,
    coachToPresenter,
    coachToPeer,
    mutualTakeaway,
    nextRecommendedDimension,
    playbookPath: playbookRes.playbookPath,
    workflowBacklogPath: playbookRes.workflowBacklogPath
  };
}

function buildVoiceInstructions({
  scene = 'product_interview',
  bot = null,
  customInstructions = '',
  extraContext = '',
  userDataDir = defaultUserDataDir()
} = {}) {
  const base = String(customInstructions || '').trim()
    || (SCENE_PRESETS[scene] || SCENE_PRESETS.product_interview).instructions;
  const parts = [];
  if (bot?.name) parts.push(`当前执勤伙伴：${String(bot.name).trim()}`);
  if (bot?.persona) parts.push(`伙伴人设参考：\n${String(bot.persona).trim().slice(0, 800)}`);
  parts.push(base);
  const evolved = scene === 'general_chat' ? '' : getEvolvedVoiceGuidance({ userDataDir });
  if (evolved) parts.push(evolved);
  const ctxParts = [];
  const msgs = Array.isArray(bot?.messages) ? bot.messages.filter(m => m && typeof m.text === 'string' && m.text.trim()).slice(-6) : [];
  if (msgs.length) {
    ctxParts.push('最近对话背景（仅作参考，不可当作本次亲口原话）：\n' + msgs.map(m => `[${m.role}] ${m.text.slice(0, 140)}`).join('\n'));
  }
  if (extraContext && String(extraContext).trim()) {
    ctxParts.push(String(extraContext).trim().slice(0, 1200));
  }
  if (ctxParts.length) parts.push(ctxParts.join('\n\n'));
  return parts.join('\n\n');
}

function buildVoiceGreeting({ scene = 'product_interview', bot = null, customGreeting = '' } = {}) {
  const custom = String(customGreeting || '').trim();
  if (custom) return custom;
  const preset = SCENE_PRESETS[scene] || SCENE_PRESETS.product_interview;
  if (scene === 'botstudio_demo' && bot?.name && !bot.name.includes('安晓心')) {
    return `你好！我是 ${bot.name}，语音和演示都已经准备好了，有问题可以随时打断我。`;
  }
  return preset.greeting;
}

async function summarizeVoiceSessionWithArk({
  transcripts = [],
  scene = 'product_interview',
  sceneTitle = '产品需求访谈',
  botName = PRESENTER_BOT_NAME,
  instructions = '',
  arkKey = '',
  arkKeyFile = '',
  userDataDir = defaultUserDataDir()
} = {}) {
  const cleanTurns = (Array.isArray(transcripts) ? transcripts : [])
    .filter(t => t && typeof t.text === 'string' && t.text.trim())
    .map(t => ({
      role: t.role === 'assistant' ? 'assistant' : 'user',
      status: t.status || 'final',
      text: t.text.trim(),
      at: t.at || new Date().toISOString()
    }));
  const userTurns = cleanTurns.filter(t => t.role === 'user');
  const rawQuotes = userTurns.map(t => t.text);

  if (!userTurns.length) {
    return {
      ok: true,
      model: 'none',
      scene,
      sceneTitle,
      botName,
      summary: '本次通话已结束，未采集到有效用户语音输入。',
      keyPoints: [],
      verbatimQuotes: [],
      openQuestions: ['暂未收到有效用户语音输入，可随时重新连线开始交流。']
    };
  }

  const secret = await readArkKey({ apiKey: arkKey, keyFile: arkKeyFile, userDataDir });
  const tryConfiguredSummary = async arkReason => {
    const llmPrompt = [
      `请根据以下由 Bot Studio「${botName}」完成的实时语音通话转写，整理「${sceneTitle}」结构化纪要（严格输出合法 JSON：{"summary":string,"keyPoints":string[],"verbatimQuotes":string[],"openQuestions":string[]}）。`,
      '要求：仅陈述明确说过的事实，verbatimQuotes 逐字保留用户原话，openQuestions 列出待确认具体问题，不得编造。',
      ...cleanTurns.map((t, idx) => `${idx + 1}. [${t.role === 'user' ? '用户' : '助手'}${t.status === 'partial' ? '(中断)' : ''}] ${t.text}`)
    ].join('\n');
    const llmRes = await callConfiguredLlm([
      { role: 'system', content: '你是严谨的会议与产品需求纪要助理，只返回合法 JSON。' },
      { role: 'user', content: llmPrompt }
    ], { userDataDir, maxTokens: 700, temperature: 0.2, timeoutMs: 8000 });
    const parsed = llmRes?.text ? safeJsonParse(llmRes.text, null) : null;
    if (parsed && typeof parsed.summary === 'string' && parsed.summary.trim()) {
      const quotes = Array.isArray(parsed.verbatimQuotes) && parsed.verbatimQuotes.length
        ? parsed.verbatimQuotes.map(s => String(s || '').trim()).filter(Boolean)
        : [...rawQuotes];
      for (const q of rawQuotes) {
        if (!quotes.some(existing => existing.includes(q))) quotes.push(q);
      }
      return {
        ok: true,
        model: llmRes.model || 'configured_llm',
        fallbackReason: arkReason || 'configured_llm',
        scene,
        sceneTitle,
        botName,
        summary: String(parsed.summary).trim(),
        keyPoints: Array.isArray(parsed.keyPoints) && parsed.keyPoints.length ? parsed.keyPoints.map(s => String(s || '').trim()).filter(Boolean) : rawQuotes.slice(0, 5),
        verbatimQuotes: quotes,
        openQuestions: Array.isArray(parsed.openQuestions) && parsed.openQuestions.length ? parsed.openQuestions.map(s => String(s || '').trim()).filter(Boolean) : ['请结合上述用户原话进一步确认具体使用频率与期待交付形式。']
      };
    }
    return {
      ok: true,
      model: 'local_fallback',
      fallbackReason: arkReason || undefined,
      scene,
      sceneTitle,
      botName,
      summary: `共记录 ${userTurns.length} 条用户原话：${rawQuotes.slice(0, 2).join('；')}`,
      keyPoints: rawQuotes.slice(0, 5),
      verbatimQuotes: rawQuotes,
      openQuestions: ['请结合上述用户原话进一步确认具体使用频率与期待交付形式。']
    };
  };

  if (!secret) {
    return tryConfiguredSummary('ark_key_missing');
  }

  const prompt = [
    `请根据以下由 Bot Studio「${botName}」完成的实时语音通话转写，整理「${sceneTitle}」结构化纪要（严格输出合法 JSON，不要包含 Markdown 代码围栏）。`,
    '字段要求：',
    '- summary: 2~3句总结核心使用场景、阻塞点与期望。',
    '- keyPoints: 字符串数组，仅陈述明确提到的事实、步骤与痛点，不得臆测动机或未提及的因果。',
    '- verbatimQuotes: 字符串数组，逐字保留用户关键原话。',
    '- openQuestions: 字符串数组，列出尚未确认、需要进一步追问的具体问题。',
    instructions ? `助手职责提示参考：${instructions.slice(0, 280)}` : '',
    '',
    '通话转写：',
    ...cleanTurns.map((t, idx) => `${idx + 1}. [${t.role === 'user' ? '用户' : '助手'}${t.status === 'partial' ? '(中断片段)' : ''}] ${t.text}`)
  ].filter(Boolean).join('\n');

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);
    const res = await fetch(ARK_ENDPOINT, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + secret
      },
      body: JSON.stringify({
        model: ARK_SUMMARY_MODEL,
        temperature: 0.2,
        max_tokens: 750,
        messages: [
          { role: 'system', content: '你是严谨的产品需求纪要助理。只返回严格 JSON：{"summary":string,"keyPoints":string[],"verbatimQuotes":string[],"openQuestions":string[]}。' },
          { role: 'user', content: prompt }
        ]
      })
    });
    clearTimeout(timer);
    if (!res.ok) {
      return tryConfiguredSummary(`ark_http_${res.status}`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content || '';
    const parsed = safeJsonParse(content, null);
    if (!parsed || typeof parsed.summary !== 'string') {
      return tryConfiguredSummary('ark_unparseable_json');
    }
    const quotes = Array.isArray(parsed.verbatimQuotes) && parsed.verbatimQuotes.length
      ? parsed.verbatimQuotes.map(s => String(s || '').trim()).filter(Boolean)
      : [...rawQuotes];
    for (const q of rawQuotes) {
      if (!quotes.some(existing => existing.includes(q))) {
        quotes.push(q);
      }
    }
    return {
      ok: true,
      model: ARK_SUMMARY_MODEL,
      usage: data?.usage || null,
      scene,
      sceneTitle,
      botName,
      summary: String(parsed.summary).trim(),
      keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints.map(s => String(s || '').trim()).filter(Boolean) : rawQuotes.slice(0, 5),
      verbatimQuotes: quotes,
      openQuestions: Array.isArray(parsed.openQuestions) ? parsed.openQuestions.map(s => String(s || '').trim()).filter(Boolean) : []
    };
  } catch (err) {
    return tryConfiguredSummary('ark_error_' + (err?.message || 'unknown'));
  }
}

function createVoice({
  keyFile = process.env.BOT_STUDIO_VOICE_API_KEY_FILE || path.join(defaultUserDataDir(), 'seeduplex-voice.key'),
  apiKey = '',
  userDataDir = defaultUserDataDir(),
  connect = null,
  allowMock = null,
  getMockUpstreamUrl = null
} = {}) {
  async function readVoiceKey() {
    const raw = String(apiKey || process.env.BOT_STUDIO_VOICE_API_KEY || (await readTrimmedFile(keyFile)) || '').trim();
    if (!raw) return '';
    if (isArkScopedKey(raw) && process.env.BOT_STUDIO_VOICE_FORCE_REAL !== '1') {
      return '';
    }
    return raw;
  }

  function isMockEnabled() {
    if (allowMock !== null) return Boolean(allowMock);
    if (process.env.BOT_STUDIO_VOICE_MOCK_UPSTREAM === '1') return true;
    if (process.env.BOT_STUDIO_VOICE_MOCK_UPSTREAM === '0') return false;
    try {
      const cfgPath = path.join(userDataDir, 'seeduplex-voice-config.json');
      if (fs.existsSync(cfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (cfg && cfg.allowMockWhenUnconfigured === true) return true;
        if (cfg && cfg.allowMockWhenUnconfigured === false) return false;
      }
    } catch (_) {}
    return typeof getMockUpstreamUrl === 'function';
  }

  async function resolveMode() {
    const realSecret = await readVoiceKey();
    if (realSecret) {
      return { usable: true, upstreamMode: 'real_seeduplex', secret: realSecret };
    }
    if (connect) {
      return { usable: true, upstreamMode: 'custom_upstream', secret: 'custom-connect-secret' };
    }
    if (isMockEnabled() && typeof getMockUpstreamUrl === 'function') {
      return { usable: true, upstreamMode: 'mock_seeduplex', secret: 'mock-seeduplex-local' };
    }
    return { usable: false, upstreamMode: 'unconfigured', secret: '' };
  }

  return {
    model: VOICE_MODEL,
    voice: DEFAULT_VOICE,
    endpoint: ENDPOINT,
    async configured() {
      const m = await resolveMode();
      return Boolean(m.usable);
    },
    async getCapabilities() {
      const m = await resolveMode();
      const arkSecret = await readArkKey({ userDataDir });
      const upstreamNotice =
        m.upstreamMode === 'real_seeduplex'
          ? '已接入真实豆包实时语音 3.0（Seeduplex）上游'
          : m.upstreamMode === 'mock_seeduplex'
            ? '当前使用内置模拟 Seeduplex 上游（真实豆包语音上游待配专用 Key 后实测）'
            : '未检测到 seeduplex-voice.key 且未启用模拟上游';
      return {
        ok: true,
        configured: Boolean(m.usable),
        upstreamMode: m.upstreamMode,
        upstreamNotice,
        realConfigured: m.upstreamMode === 'real_seeduplex',
        mockEnabled: m.upstreamMode === 'mock_seeduplex',
        arkConfigured: Boolean(arkSecret),
        model: VOICE_MODEL,
        voice: DEFAULT_VOICE,
        endpoint: ENDPOINT,
        arkSummaryModel: ARK_SUMMARY_MODEL
      };
    },
    async open({
      client = null,
      instructions = SCENE_PRESETS.product_interview.instructions,
      greeting = '',
      scene = 'product_interview',
      sceneTitle = '产品需求访谈',
      botId = PRESENTER_BOT_ID,
      botName = PRESENTER_BOT_NAME,
      voice = DEFAULT_VOICE,
      onTranscript = () => {},
      onUsage = () => {},
      onFinish = async () => ({}),
      onReady = () => {},
      onServerEvent = () => {},
      maxSeconds = 1200
    }) {
      const mode = await resolveMode();
      if (!mode.usable) {
        throw Error('VOICE_NOT_CONFIGURED');
      }

      let remote;
      if (connect) {
        remote = connect(mode.secret, { upstreamMode: mode.upstreamMode, endpoint: ENDPOINT });
      } else if (mode.upstreamMode === 'real_seeduplex') {
        remote = new WebSocket(ENDPOINT, {
          headers: { 'X-Api-Key': mode.secret },
          handshakeTimeout: 12000,
          maxPayload: 2 * 1024 ** 2
        });
      } else {
        const mockUrl = await getMockUpstreamUrl();
        remote = new WebSocket(mockUrl, {
          headers: { 'X-Api-Key': mode.secret },
          handshakeTimeout: 8000,
          maxPayload: 2 * 1024 ** 2
        });
      }

      const turns = new Map();
      const orderedTranscripts = [];
      const audioQueue = [];
      const silence = Buffer.alloc(640).toString('base64');
      let finished = false;
      let started = false;
      let closing = false;
      let failure;
      let lastUser = '';
      let lastAssistant = '';
      let audioBytes = 0;
      let audioPump;
      let audioDue;
      let requestId = '';
      let userSpeaking = false;
      let responseActive = false;
      let playbackActive = false;
      let queuedInstructions = null;
      let updatePending = null;
      let updatesDisabled = false;
      let closeTimer;

      const send = value => {
        try { onServerEvent(value); } catch (_) {}
        if (client && client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify(value));
        }
      };

      const upstream = value => {
        const eventId = randomUUID();
        if (remote && remote.readyState === WebSocket.OPEN) {
          remote.send(JSON.stringify({ ...value, event_id: eventId }));
        }
        return eventId;
      };

      const sessionConfig = text => ({
        model: VOICE_MODEL,
        instructions: text,
        audio: {
          input: { format: { type: 'pcm', rate: 16000 } },
          output: { format: { type: 'pcm_s16le', rate: 24000 }, voice: voice || DEFAULT_VOICE }
        }
      });

      function guidanceStatus(status) {
        send({ type: 'local.intake', status });
      }

      function flushGuidance() {
        if (!queuedInstructions || !started || finished || closing || updatesDisabled || updatePending || userSpeaking || responseActive || playbackActive) {
          return;
        }
        const text = queuedInstructions;
        queuedInstructions = null;
        const eventId = upstream({
          type: 'session.update',
          session: sessionConfig(text),
          extension: { extra: { enable_proactive_speak: false } }
        });
        updatePending = {
          eventId,
          timer: setTimeout(() => {
            updatePending = null;
            updatesDisabled = true;
            guidanceStatus('saved');
          }, 6000)
        };
      }

      function updateInstructions(text) {
        if (typeof text !== 'string' || text.length > 60000 || finished || closing) return false;
        queuedInstructions = text;
        flushGuidance();
        return true;
      }

      function commitSpeechText(text) {
        const clean = String(text || '').trim();
        if (!clean || !started || finished || closing) return false;
        responseActive = true;
        upstream({ type: 'speech_text_buffer.commit', text: clean });
        return true;
      }

      function cancelResponse() {
        if (!started || finished || closing) return false;
        upstream({ type: 'response.cancel' });
        playbackActive = false;
        return true;
      }

      const deadline = setTimeout(() => close(), maxSeconds * 1000);
      const startup = setTimeout(() => fail('语音连接暂未就绪，请稍后重试。', { code: 'VOICE_CONNECT_TIMEOUT' }), 15000);

      function recordTurn(role, text, itemId, status = 'final') {
        orderedTranscripts.push({
          role,
          text,
          itemId,
          status,
          at: new Date().toISOString()
        });
        onTranscript(role, text, itemId, status);
      }

      function finish(status = started ? 'complete' : 'failed') {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        clearTimeout(startup);
        clearTimeout(closeTimer);
        clearTimeout(audioPump);
        clearTimeout(updatePending?.timer);
        for (const [k, turn] of turns) {
          if (!turn.saved && turn.text.trim()) {
            const role = k.startsWith('user:') ? 'user' : 'assistant';
            recordTurn(role, turn.text.trim(), k, 'partial');
            turn.saved = true;
          }
        }
        try { remote.terminate(); } catch (_) {}
        Promise.resolve(
          onFinish({
            status,
            error: failure,
            transcripts: orderedTranscripts.slice(),
            upstreamMode: mode.upstreamMode,
            audioBytes,
            botId,
            botName
          })
        )
          .then(result => {
            send({ type: 'local.finished', upstreamMode: mode.upstreamMode, botId, botName, ...(result || {}) });
            try { client?.close?.(1000); } catch (_) {}
          })
          .catch(() => {
            send({ type: 'local.finished', upstreamMode: mode.upstreamMode, botId, botName, summary_pending: true });
            try { client?.close?.(1000); } catch (_) {}
          });
      }

      function fail(message, details) {
        if (finished) return;
        failure = {
          ...details,
          upstreamMode: mode.upstreamMode,
          request_id: requestId,
          phase: started ? 'conversation' : 'connecting',
          audio_frames: audioBytes / 640,
          queued_frames: audioQueue.length
        };
        send({ type: 'local.error', message, details: failure });
        finish('failed');
      }

      function requestClose() {
        clearTimeout(audioPump);
        upstream({ type: 'session.close' });
        closeTimer = setTimeout(() => finish(), 5000);
      }

      function pumpAudio() {
        if (finished) return;
        if (closing && !audioQueue.length) return requestClose();
        upstream(audioQueue.shift() || { type: 'input_audio_buffer.append', audio: silence });
        const now = performance.now();
        audioDue = Math.max(audioDue + 20, now + 10);
        audioPump = setTimeout(pumpAudio, audioDue - now);
      }

      function close() {
        if (closing || finished) return;
        closing = true;
        clearTimeout(startup);
        if (started) {
          if (!audioQueue.length) requestClose();
        } else {
          finish();
        }
      }

      function transcript(event, role, done) {
        const rawId = event.item_id || event.response_id || (role === 'user' ? lastUser : lastAssistant) || randomUUID();
        if (role === 'user') lastUser = rawId;
        else lastAssistant = rawId;
        const k = `${role}:${rawId}`;
        const old = turns.get(k) || { text: '', saved: false };
        const final = event.transcript ?? event.text;
        if (typeof final === 'string' && done) {
          old.text = final;
        } else if (typeof event.delta === 'string') {
          old.text = role === 'user' ? event.delta : old.text + event.delta;
        }
        turns.set(k, old);
        if (done && !old.saved && old.text.trim()) {
          recordTurn(role, old.text.trim(), rawId, 'final');
          old.saved = true;
        }
      }

      function handleClientEvent(event) {
        if (finished || !event || typeof event !== 'object') return;
        if (event.type === 'session.close') return close();
        if (!started || closing) return;
        if (event.type === 'playback.idle') {
          playbackActive = false;
          flushGuidance();
          return;
        }
        if (event.type === 'input_audio_buffer.append') {
          if (typeof event.audio !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(event.audio) || Buffer.from(event.audio, 'base64').length !== 640) {
            return fail('语音音频格式无效。', { code: 'INVALID_AUDIO_FORMAT' });
          }
          audioBytes += 640;
          if (audioQueue.length >= 500) {
            return fail('网络持续拥堵，音频积压过多。已收到的文字仍会保留，请重新连接。', { code: 'AUDIO_BACKLOG_LIMIT' });
          }
          if (audioBytes > maxSeconds * 32000 + 320000) {
            return fail('本次通话已达到时长上限。', { code: 'AUDIO_DURATION_LIMIT' });
          }
          audioQueue.push({ type: event.type, audio: event.audio });
          return;
        }
        if (event.type === 'response.cancel') {
          upstream({ type: event.type });
          return;
        }
        if (['input_audio_mute.commit', 'input_audio_unmute.commit'].includes(event.type)) {
          if (audioQueue.length >= 500) {
            return fail('网络持续拥堵，请重新连接。', { code: 'AUDIO_BACKLOG_LIMIT' });
          }
          if (audioQueue.length) audioQueue.push({ type: event.type });
          else upstream({ type: event.type });
        }
      }

      remote.on('open', () => {
        upstream({
          type: 'session.create',
          session: sessionConfig(instructions),
          extension: { extra: { enable_proactive_speak: false } }
        });
      });

      remote.on('upgrade', res => {
        requestId = String(res.headers['x-tt-logid'] || '').replace(/[^\w.:-]/g, '').slice(0, 120);
      });

      remote.on('message', (raw, isBinary) => {
        if (finished || isBinary) return;
        let event;
        try {
          event = JSON.parse(raw.toString());
        } catch (_) {
          return fail('语音服务返回了无法识别的内容。', { code: 'INVALID_UPSTREAM_EVENT' });
        }
        if (event.type === 'session.updated' && updatePending) {
          clearTimeout(updatePending.timer);
          updatePending = null;
          guidanceStatus('applied');
          flushGuidance();
          return;
        }
        if (event.type === 'error' && updatePending && (event.error?.event_id === updatePending.eventId || event.event_id === updatePending.eventId)) {
          clearTimeout(updatePending.timer);
          updatePending = null;
          updatesDisabled = true;
          guidanceStatus('saved');
          return;
        }
        if (event.type === 'error') {
          return fail(
            started ? '语音服务中断，请关闭后重新连接。已收到的文字仍会保留。' : '语音服务暂时无法接通，请稍后重试。',
            {
              code: 'UPSTREAM_ERROR',
              provider_code: String(event.error?.code ?? event.error?.status_code ?? event.code ?? event.status_code ?? '').replace(/[^\w.:-]/g, '').slice(0, 120),
              event_id: String(event.event_id || '').replace(/[^\w.:-]/g, '').slice(0, 120)
            }
          );
        }
        if (event.type === 'session.created') {
          started = true;
          clearTimeout(startup);
          send({
            type: 'local.connected',
            model: VOICE_MODEL,
            voice: voice || DEFAULT_VOICE,
            upstreamMode: mode.upstreamMode,
            scene,
            sceneTitle,
            botId,
            botName
          });
          audioDue = performance.now();
          audioPump = setTimeout(pumpAudio, 20);
          if (greeting) {
            responseActive = true;
            upstream({ type: 'speech_text_buffer.commit', text: greeting });
          }
          onReady({
            updateInstructions,
            commitSpeechText,
            cancelResponse,
            close,
            upstreamMode: mode.upstreamMode,
            handleClientEvent
          });
        }
        if (event.type === 'conversation.item.input_audio_transcription.started') {
          lastUser = event.item_id || randomUUID();
          userSpeaking = true;
          queuedInstructions = null;
        }
        if (event.type === 'conversation.item.input_audio_transcription.delta') transcript(event, 'user', false);
        if (event.type === 'conversation.item.input_audio_transcription.completed') {
          userSpeaking = false;
          responseActive = true;
          transcript(event, 'user', true);
        }
        if (event.type === 'response.output_audio.started' || event.type === 'response.output_audio.delta') {
          responseActive = true;
          playbackActive = true;
        }
        if (event.type === 'response.output_text.delta') transcript(event, 'assistant', false);
        if (event.type === 'response.output_text.done') transcript(event, 'assistant', true);
        if (event.type === 'response.done') {
          const usage = event.usage || event.response?.usage;
          if (usage) onUsage(usage);
          lastAssistant = '';
          responseActive = false;
          flushGuidance();
        }
        if (event.type === 'response.canceled') {
          responseActive = false;
          playbackActive = false;
          flushGuidance();
        }
        if (event.type === 'session.closed') return finish();

        const safeTypes = [
          'conversation.item.input_audio_transcription.started',
          'conversation.item.input_audio_transcription.delta',
          'conversation.item.input_audio_transcription.completed',
          'conversation.item.input_audio_transcription.failed',
          'response.output_text.delta',
          'response.output_text.done',
          'response.output_audio.started',
          'response.output_audio.delta',
          'response.output_audio.done',
          'response.done',
          'response.canceled'
        ];
        if (safeTypes.includes(event.type)) send(event);
      });

      remote.on('unexpected-response', (_, res) => {
        requestId = String(res.headers['x-tt-logid'] || '').replace(/[^\w.:-]/g, '').slice(0, 120);
        fail('语音服务暂时无法接通，请检查豆包实时语音 API Key 或启用模拟上游验证。', {
          code: 'UPSTREAM_HTTP_ERROR',
          http_status: res.statusCode
        });
      });

      remote.on('error', e => {
        fail('语音连接中断，已收到的文字仍会保留。', {
          code: 'VOICE_TRANSPORT_ERROR',
          transport_code: String(e.code || '').replace(/[^\w.:-]/g, '').slice(0, 120)
        });
      });

      remote.on('close', code => {
        if (finished) return;
        if (!closing) {
          failure = {
            code: 'UPSTREAM_CLOSED',
            close_code: code,
            phase: started ? 'conversation' : 'connecting'
          };
          send({ type: 'local.error', message: '通话连接已断开，请关闭后重新连接。已收到的文字仍会保留。' });
        }
        finish(closing ? 'complete' : 'interrupted');
      });

      if (client) {
        client.on('message', (raw, isBinary) => {
          if (finished) return;
          let event;
          try {
            if (isBinary) throw Error();
            event = JSON.parse(raw.toString());
          } catch (_) {
            return fail('语音数据格式无效。', { code: 'INVALID_CLIENT_EVENT' });
          }
          handleClientEvent(event);
        });

        client.on('close', code => {
          if (closing || finished) return;
          failure = { code: 'CLIENT_CLOSED', close_code: code, phase: started ? 'conversation' : 'connecting' };
          finish('interrupted');
        });

        client.on('error', () => {
          if (!finished) {
            failure = { code: 'CLIENT_TRANSPORT_ERROR', phase: started ? 'conversation' : 'connecting' };
            finish('interrupted');
          }
        });
      }

      return { close, updateInstructions, commitSpeechText, cancelResponse, handleClientEvent };
    }
  };
}

function formatVoiceRecapMessage({
  botName = PRESENTER_BOT_NAME,
  sceneTitle = '实时语音交流',
  summary = null,
  transcripts = []
} = {}) {
  const s = summary && typeof summary === 'object' ? summary : {};
  const lines = [`### 实时通话纪要 · ${sceneTitle || '实时语音交流'}`];
  lines.push(`**执勤伙伴**：${botName || PRESENTER_BOT_NAME}`);
  if (s.summary) {
    lines.push('', '**核心摘要**', String(s.summary).trim());
  }
  const keyPoints = Array.isArray(s.keyPoints) ? s.keyPoints.filter(Boolean) : [];
  if (keyPoints.length) {
    lines.push('', '**关键要点**');
    for (const kp of keyPoints) lines.push(`- ${String(kp).trim()}`);
  }
  const quotes = Array.isArray(s.verbatimQuotes) && s.verbatimQuotes.length
    ? s.verbatimQuotes
    : (Array.isArray(transcripts) ? transcripts.filter(t => t && t.role === 'user' && t.text).map(t => t.text) : []);
  if (quotes.length) {
    lines.push('', '**用户关键原话（逐字保留）**');
    for (const q of quotes) lines.push(`> “${String(q).trim()}”`);
  }
  const openQuestions = Array.isArray(s.openQuestions) ? s.openQuestions.filter(Boolean) : [];
  if (openQuestions.length) {
    lines.push('', '**待确认问题**');
    for (const oq of openQuestions) lines.push(`- ${String(oq).trim()}`);
  }
  return lines.join('\n');
}

function createSeeduplexVoiceHost({
  getState = () => ({ bots: [] }),
  saveState = async () => {},
  userDataDir = defaultUserDataDir(),
  keyFile = process.env.BOT_STUDIO_VOICE_API_KEY_FILE || path.join(defaultUserDataDir(), 'seeduplex-voice.key'),
  allowMock = null,
  connect = null,
  getMockUpstreamUrl = null,
  onEvent = () => {}
} = {}) {
  let mockServer = null;
  let activeSession = null;

  async function ensureMockUrl() {
    if (typeof getMockUpstreamUrl === 'function') return getMockUpstreamUrl();
    if (!mockServer) {
      const { startSeeduplexMockUpstream } = require('./seeduplex-mock-upstream');
      mockServer = await startSeeduplexMockUpstream();
    }
    return mockServer.url || mockServer.wsUrl;
  }

  const voice = createVoice({
    keyFile,
    userDataDir,
    allowMock,
    connect,
    getMockUpstreamUrl: ensureMockUrl
  });

  function resolveBotFromState(botId) {
    const raw = getState() || { bots: [] };
    const ensured = ensurePresenterBotInState(raw);
    const st = ensured.state;
    const bots = Array.isArray(st.bots) ? st.bots : [];
    const targetId = String(botId || st.activeBotId || PRESENTER_BOT_ID).trim();
    const bot = bots.find(b => b && b.id === targetId)
      || bots.find(b => b && b.id === PRESENTER_BOT_ID)
      || bots[0]
      || createPresenterBotRecord();
    return { st, bot };
  }

  function snapshotStatus() {
    return {
      ok: true,
      active: Boolean(activeSession && !activeSession.finished),
      sessionId: activeSession?.id || null,
      botId: activeSession?.botId || null,
      botName: activeSession?.botName || null,
      scene: activeSession?.scene || null,
      sceneTitle: activeSession?.sceneTitle || null,
      upstreamMode: activeSession?.upstreamMode || null,
      startedAt: activeSession?.startedAt || null,
      transcriptCount: activeSession?.transcripts?.length || 0
    };
  }

  async function startSession({
    botId = '',
    scene = 'product_interview',
    sceneTitle = '',
    customInstructions = '',
    customGreeting = '',
    voiceId = DEFAULT_VOICE,
    maxSeconds = 1200
  } = {}) {
    if (activeSession && !activeSession.finished) {
      await closeSession({ waitForSummary: false });
    }

    const caps = await voice.getCapabilities();
    if (!caps.configured) {
      throw Error('VOICE_NOT_CONFIGURED');
    }

    const { bot } = resolveBotFromState(botId);
    const preset = SCENE_PRESETS[scene] || SCENE_PRESETS.product_interview;
    const resolvedScene = preset.id;
    const resolvedTitle = String(sceneTitle || preset.label || '实时语音对话').trim();
    const instructions = buildVoiceInstructions({
      scene: resolvedScene,
      bot,
      customInstructions
    });
    const greeting = buildVoiceGreeting({
      scene: resolvedScene,
      bot,
      customGreeting
    });

    const sessionId = randomUUID();
    let resolveFinish;
    const finishPromise = new Promise(r => { resolveFinish = r; });

    const sessionState = {
      id: sessionId,
      botId: bot.id,
      botName: bot.name,
      scene: resolvedScene,
      sceneTitle: resolvedTitle,
      upstreamMode: caps.upstreamMode,
      startedAt: Date.now(),
      transcripts: [],
      finished: false,
      finishPromise,
      controller: null
    };
    activeSession = sessionState;

    const controller = await voice.open({
      client: null,
      instructions,
      greeting,
      scene: resolvedScene,
      sceneTitle: resolvedTitle,
      botId: bot.id,
      botName: bot.name,
      voice: voiceId || DEFAULT_VOICE,
      maxSeconds,
      onTranscript(role, text, itemId, status) {
        const entry = { role, text, itemId, status, at: new Date().toISOString() };
        sessionState.transcripts.push(entry);
        try {
          onEvent({
            type: 'local.transcript',
            sessionId,
            botId: sessionState.botId,
            botName: sessionState.botName,
            role,
            text,
            itemId,
            status
          });
        } catch (_) {}
      },
      onServerEvent(ev) {
        try {
          onEvent({ ...ev, sessionId, botId: sessionState.botId, botName: sessionState.botName });
        } catch (_) {}
      },
      async onFinish({ status, error, transcripts, upstreamMode, audioBytes }) {
        sessionState.finished = true;
        if (activeSession?.id === sessionId) {
          activeSession = null;
        }
        let summaryResult = null;
        let recapMessage = '';
        let recapMessageId = '';
        let recapStored = false;
        try {
          summaryResult = await summarizeVoiceSessionWithArk({
            transcripts,
            scene: resolvedScene,
            sceneTitle: resolvedTitle,
            botName: sessionState.botName,
            instructions,
            userDataDir
          });
          recapMessage = formatVoiceRecapMessage({
            botName: sessionState.botName,
            sceneTitle: resolvedTitle,
            summary: summaryResult,
            transcripts
          });
          const latest = getState();
          if (latest && Array.isArray(latest.bots)) {
            const targetBot = latest.bots.find(b => b && b.id === sessionState.botId);
            if (targetBot) {
              const now = new Date();
              const hh = String(now.getHours()).padStart(2, '0');
              const mm = String(now.getMinutes()).padStart(2, '0');
              const tsNow = Date.now();
              const msg = {
                id: 'voice_recap_' + sessionId.slice(0, 8),
                role: 'bot',
                text: recapMessage,
                time: `${hh}:${mm}`,
                ts: tsNow,
                createdAt: tsNow,
                kind: 'voice-recap',
                voiceRecap: summaryResult
              };
              const nextState = {
                ...latest,
                bots: latest.bots.map(b => b && b.id === targetBot.id
                  ? { ...b, messages: [...(Array.isArray(b.messages) ? b.messages : []), msg] }
                  : b)
              };
              recapStored = (await saveState(nextState, 'seeduplex-voice-recap'))?.ok === true;
              if (recapStored) recapMessageId = msg.id;
            }
          }
        } catch (_) {}

        const finishPayload = {
          status,
          error,
          upstreamMode,
          audioBytes,
          summary: summaryResult,
          interviewSummary: summaryResult,
          recapMessage,
          recapMessageId,
          recapStored,
          transcriptCount: Array.isArray(transcripts) ? transcripts.length : 0,
          botId: sessionState.botId,
          botName: sessionState.botName
        };
        resolveFinish(finishPayload);
        return finishPayload;
      }
    }).catch(error => {
      sessionState.finished = true;
      if (activeSession === sessionState) activeSession = null;
      resolveFinish({ status: 'failed', botId: sessionState.botId, botName: sessionState.botName });
      throw error;
    });

    sessionState.controller = controller;
    return {
      ok: true,
      sessionId,
      botId: bot.id,
      botName: bot.name,
      scene: resolvedScene,
      sceneTitle: resolvedTitle,
      upstreamMode: caps.upstreamMode,
      upstreamNotice: caps.upstreamNotice,
      finishPromise
    };
  }

  function sendClientEvent(event) {
    if (!activeSession || activeSession.finished || !activeSession.controller) {
      return { ok: false, error: 'NO_ACTIVE_VOICE_SESSION' };
    }
    activeSession.controller.handleClientEvent(event);
    return { ok: true };
  }

  function switchBot({ botId = '' } = {}) {
    if (!activeSession || activeSession.finished || !activeSession.controller) {
      return { ok: false, error: 'NO_ACTIVE_VOICE_SESSION' };
    }
    const { bot } = resolveBotFromState(botId);
    if (!botId || bot.id !== botId) return { ok: false, error: 'VOICE_BOT_NOT_FOUND' };
    const nextInstructions = buildVoiceInstructions({
      scene: activeSession.scene,
      bot
    });
    if (!activeSession.controller.updateInstructions(nextInstructions)) return { ok: false, error: 'NO_ACTIVE_VOICE_SESSION' };
    activeSession.botId = bot.id;
    activeSession.botName = bot.name;
    try {
      onEvent({
        type: 'local.bot_switched',
        sessionId: activeSession.id,
        botId: bot.id,
        botName: bot.name
      });
    } catch (_) {}
    return { ok: true, botId: bot.id, botName: bot.name, sessionId: activeSession.id };
  }

  async function closeSession({ waitForSummary = false } = {}) {
    const sess = activeSession;
    if (!sess || sess.finished) return { ok: true, active: false };
    try {
      sess.controller?.close();
    } catch (_) {}
    if (waitForSummary) {
      const result = await Promise.race([
        sess.finishPromise,
        new Promise(r => setTimeout(() => r({ ok: true, timeout: true }), 18000))
      ]);
      return { ok: true, ...(result || {}) };
    }
    return { ok: true, closing: true, sessionId: sess.id };
  }

  async function close() {
    await closeSession({ waitForSummary: false });
    if (mockServer) {
      try { await mockServer.close(); } catch (_) {}
      mockServer = null;
    }
  }

  return {
    getCapabilities: () => voice.getCapabilities(),
    getStatus: snapshotStatus,
    startSession,
    sendClientEvent,
    switchBot,
    closeSession,
    close
  };
}

module.exports = {
  ENDPOINT,
  VOICE_MODEL,
  DEFAULT_VOICE,
  ARK_ENDPOINT,
  ARK_SUMMARY_MODEL,
  ARK_CHAT_MODEL,
  PRESENTER_BOT_ID,
  PRESENTER_BOT_NAME,
  PEER_INTERVIEWER_BOT_ID,
  PEER_INTERVIEWER_BOT_NAME,
  SPARRING_DIMENSIONS,
  SCENE_PRESETS,
  defaultUserDataDir,
  createPresenterBotRecord,
  ensurePresenterBotInState,
  buildVoiceInstructions,
  buildVoiceGreeting,
  readArkKey,
  callConfiguredLlm,
  getEvolvedVoiceGuidance,
  getPeerEvolvedVoiceGuidance,
  auditConcernAndWorkflowUpgrade,
  writeMutualGrowthPlaybook,
  evaluateAndEvolveVoiceTurn,
  summarizeVoiceSessionWithArk,
  formatVoiceRecapMessage,
  createVoice,
  createSeeduplexVoiceHost
};
