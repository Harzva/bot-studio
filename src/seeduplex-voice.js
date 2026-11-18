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

const SCENE_PRESETS = {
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
    model: 'qwen3.7-plus',
    profileId: 'aliyun-token-plan',
    executionLocation: 'local',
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
  const existing = state.bots.find(b => b && b.id === PRESENTER_BOT_ID);
  if (existing) return { changed: false, state, bot: existing };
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

function getEvolvedVoiceGuidance({ userDataDir = defaultUserDataDir() } = {}) {
  try {
    const statePath = path.join(userDataDir, 'voice-coevolution-state.json');
    if (!fs.existsSync(statePath)) return '';
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const rules = Array.isArray(st?.evolvedRules) ? st.evolvedRules.filter(Boolean) : [];
    if (!rules.length) return '';
    return `近期实时对聊自进化约束：\n${rules.slice(-6).map((r, i) => `${i + 1}. ${r}`).join('\n')}`;
  } catch (_) {
    return '';
  }
}

function evaluateAndEvolveVoiceTurn({
  userText = '',
  replyText = '',
  latencyMs = null,
  bargeIn = false,
  asrHeardText = '',
  peerSpokenText = '',
  userDataDir = defaultUserDataDir(),
  botId = PRESENTER_BOT_ID
} = {}) {
  const userClean = String(userText || '').trim();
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

  const score =
    (noEnumeration ? 20 : 0) +
    (noAiSlop ? 20 : 0) +
    (conciseSpokenLength ? 25 : 0) +
    (noBracketRemarks ? 15 : 0) +
    (contextualGrounding ? 20 : 0);
  const grade = score >= 95 ? 'S' : (score >= 80 ? 'A' : (score >= 60 ? 'B' : 'C'));

  const statePath = path.join(userDataDir, 'voice-coevolution-state.json');
  const corpusPath = path.join(userDataDir, 'voice-coevolution-corpus.jsonl');
  let state = {
    schema: 'bot-studio.voice-coevolution/1',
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
    updatedAt: null
  };
  try {
    if (fs.existsSync(statePath)) {
      const existing = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (existing && typeof existing === 'object') state = { ...state, ...existing };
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
    low_topic_grounding: '回答需明确呼应对方提到的具体功能词，避免答非所问'
  };
  const rulesSet = new Set(Array.isArray(state.evolvedRules) ? state.evolvedRules : []);
  for (const iss of issues) {
    if (ruleMap[iss]) rulesSet.add(ruleMap[iss]);
  }
  if (bargeIn) {
    rulesSet.add('遇到随时打断时先用6字内短句接住，再给重点答案');
  }
  if (asrHeardText && peerSpokenText) {
    state.asrTurns = Number(state.asrTurns || 0) + 1;
    const peerChars = [...String(peerSpokenText).replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '')];
    const heardStr = String(asrHeardText);
    const hits = peerChars.filter(c => heardStr.includes(c)).length;
    if (peerChars.length > 0 && hits / peerChars.length >= 0.35) {
      state.asrMatchedTurns = Number(state.asrMatchedTurns || 0) + 1;
    }
  }
  state.evolvedRules = Array.from(rulesSet).slice(-8);
  state.evolvedPrompt = [
    `你是「安晓心 · 会议演示官」，当前已完成 ${state.turnsCount} 轮真实会议语音对聊（均分 ${state.avgScore}/100）。`,
    ...state.evolvedRules.map((r, i) => `${i + 1}. ${r}`)
  ].join('\n');
  state.updatedAt = new Date().toISOString();

  const record = {
    at: state.updatedAt,
    botId,
    userText: userClean,
    replyText: replyClean,
    asrHeardText: String(asrHeardText || ''),
    peerSpokenText: String(peerSpokenText || ''),
    latencyMs,
    bargeIn: Boolean(bargeIn),
    score,
    grade,
    issues,
    metrics: { noEnumeration, noAiSlop, conciseSpokenLength, noBracketRemarks, contextualGrounding }
  };

  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
    fs.appendFileSync(corpusPath, JSON.stringify(record) + '\n');
  } catch (_) {}

  return { ok: true, score, grade, issues, state };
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
  const evolved = getEvolvedVoiceGuidance({ userDataDir });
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
        if (typeof text !== 'string' || text.length > 60000 || finished || closing) return;
        queuedInstructions = text;
        flushGuidance();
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
            const targetBot = latest.bots.find(b => b && b.id === sessionState.botId)
              || latest.bots.find(b => b && b.id === PRESENTER_BOT_ID)
              || latest.bots[0];
            if (targetBot) {
              recapMessageId = 'voice_recap_' + sessionId.slice(0, 8);
              const now = new Date();
              const hh = String(now.getHours()).padStart(2, '0');
              const mm = String(now.getMinutes()).padStart(2, '0');
              const tsNow = Date.now();
              const msg = {
                id: recapMessageId,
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
              await saveState(nextState, 'seeduplex-voice-recap');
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
          transcriptCount: Array.isArray(transcripts) ? transcripts.length : 0,
          botId: sessionState.botId,
          botName: sessionState.botName
        };
        resolveFinish(finishPayload);
        return finishPayload;
      }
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
    activeSession.botId = bot.id;
    activeSession.botName = bot.name;
    const nextInstructions = buildVoiceInstructions({
      scene: activeSession.scene,
      bot
    });
    activeSession.controller.updateInstructions(nextInstructions);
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
  SCENE_PRESETS,
  defaultUserDataDir,
  createPresenterBotRecord,
  ensurePresenterBotInState,
  buildVoiceInstructions,
  buildVoiceGreeting,
  readArkKey,
  callConfiguredLlm,
  getEvolvedVoiceGuidance,
  evaluateAndEvolveVoiceTurn,
  summarizeVoiceSessionWithArk,
  formatVoiceRecapMessage,
  createVoice,
  createSeeduplexVoiceHost
};
