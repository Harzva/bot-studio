/**
 * 模型工具循环（tool loop）—— 「贾维斯形态」的地基。
 *
 * 为什么先做这个：主 bot 要「万能」，靠的不是界面多几个按钮，而是它能自己
 * 调工具去改状态。界面只是它的显示器。所以这里先把「模型 → 调工具 → 看结果
 * → 再决定」这个循环做对，接不接界面都能单测。
 *
 * 三条硬性约束（别改坏）：
 *   1. 危险动作**必须**经过授权回调；没有授权通道时一律拒绝，绝不静默执行。
 *   2. 工具失败不等于程序失败：错误作为工具结果回给模型，让它自己纠正；
 *      但连续失败 / 重复同一调用要有闸门，避免死循环烧钱。
 *   3. 这个文件不碰 fs、不碰 Electron、不碰任何具体业务对象 —— 全部通过 deps
 *      注入，所以 Node 单测里可以用假依赖跑完整条链路。
 *
 * 用法：
 *   const { runToolLoop, TOOLS } = require('./tools');
 *   const res = await runToolLoop({
 *     messages, callModel, deps, approve, onEvent
 *   });
 */
'use strict';

const LIMITS = {
  maxSteps: 8,          // 一轮对话最多几个「模型 → 工具」往返
  maxErrors: 3,         // 连续工具出错上限，超了就停（模型在瞎试）
  repeatLimit: 3,       // 同一个调用连续重复上限（模型在原地打转）
  maxResultChars: 4000, // 单条工具结果回灌上限，防上下文爆炸
  toolTimeoutMs: 60000  // 单个工具执行上限
};

/** 风险分级：safe 直接跑；confirm 要一次授权；danger 必须显式确认且默认拒绝 */
const RISK = { safe: 'safe', confirm: 'confirm', danger: 'danger' };

const RISK_TEXT = {
  safe: '只读',
  confirm: '会改状态',
  danger: '危险'
};

function failure(message, code) {
  const err = new Error(message);
  err.code = code || 'TOOL_ERROR';
  return err;
}

function clip(s, n) {
  const str = String(s == null ? '' : s);
  const cap = n || 200;
  return str.length > cap ? str.slice(0, cap) + '…（已截断）' : str;
}

function oneLine(s, n) {
  return clip(String(s == null ? '' : s).replace(/\s+/g, ' ').trim(), n || 80);
}

/** 敏感字段脱敏：工具结果可能带回渠道 Token，不能一路回灌进模型上下文 */
const SECRET_KEY = /(^|_)(token|secret|password|apikey|api_key|authorization|credential)($|_)/i;
function redact(value, depth) {
  const d = depth || 0;
  if (d > 4) return '[过深]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, d + 1));
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value).forEach((k) => {
      out[k] = SECRET_KEY.test(k) ? '[已隐藏]' : redact(value[k], d + 1);
    });
    return out;
  }
  return value;
}

/* ---------------------------- 工具目录 ---------------------------- */

/**
 * 每个工具：name / title / risk / desc / params(JSON Schema) / run(args, deps)
 * run 返回任意可 JSON 化的数据；抛错就当成「工具失败」，由循环包成错误结果。
 */
const TOOLS = [
  {
    name: 'bots_list',
    title: '查机器人列表',
    risk: RISK.safe,
    desc: '列出这台机器上的所有机器人（主 bot 排在最前）。管理之前先看一眼现状。',
    params: { type: 'object', properties: {}, additionalProperties: false },
    run: async (args, deps) => {
      const bots = await call(deps, 'listBots', []) || [];
      return bots.map((b) => ({
        id: b.id,
        name: b.name,
        primary: !!b.primary,
        group: b.groupId || '',
        agent: b.agent ? (b.agent.id || '') : '',
        unread: b.unread || 0,
        note: oneLine(b.persona, 60)
      }));
    }
  },
  {
    name: 'bots_get',
    title: '看一个机器人的配置',
    risk: RISK.safe,
    desc: '读某个机器人的完整配置：人设、模型、绑定的执行器、技能、记忆摘要。',
    params: {
      type: 'object',
      properties: { botId: { type: 'string', description: '机器人 id' } },
      required: ['botId'],
      additionalProperties: false
    },
    run: async (args, deps) => {
      const bot = await call(deps, 'getBot', [args.botId]);
      if (!bot) throw failure('没有这个机器人：' + args.botId, 'NOT_FOUND');
      return bot;
    }
  },
  {
    name: 'bots_create',
    title: '新建机器人',
    risk: RISK.confirm,
    desc: '新建一个机器人。人设要写清「它是谁、负责什么、怎么说话」，这是它后续所有对话的依据。',
    params: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '名字，2-12 字' },
        persona: { type: 'string', description: '人设 / 职责说明（系统提示词）' },
        model: { type: 'string', description: '可选，模型名' }
      },
      required: ['name'],
      additionalProperties: false
    },
    run: async (args, deps) => {
      const name = String(args.name || '').trim();
      if (!name) throw failure('名字不能为空', 'BAD_ARGS');
      return call(deps, 'createBot', [{ name: clip(name, 24), persona: String(args.persona || ''), model: args.model || '' }]);
    }
  },
  {
    name: 'bots_update',
    title: '改机器人配置',
    risk: RISK.confirm,
    desc: '改某个机器人的配置（人设 / 名字 / 模型）。只传要改的字段。',
    params: {
      type: 'object',
      properties: {
        botId: { type: 'string' },
        name: { type: 'string' },
        persona: { type: 'string' },
        model: { type: 'string' }
      },
      required: ['botId'],
      additionalProperties: false
    },
    run: async (args, deps) => {
      const patch = {};
      ['name', 'persona', 'model'].forEach((k) => {
        if (typeof args[k] === 'string') patch[k] = args[k];
      });
      if (!Object.keys(patch).length) throw failure('没有要改的字段', 'BAD_ARGS');
      return call(deps, 'updateBot', [args.botId, patch]);
    }
  },
  {
    name: 'bots_remove',
    title: '删除机器人',
    risk: RISK.danger,
    desc: '删除一个机器人（它的会话、空间文件会一起没）。不可撤销，必须用户明确同意。',
    params: {
      type: 'object',
      properties: { botId: { type: 'string' } },
      required: ['botId'],
      additionalProperties: false
    },
    run: async (args, deps) => call(deps, 'removeBot', [args.botId])
  },
  {
    name: 'primary_get',
    title: '看主 bot 是谁',
    risk: RISK.safe,
    desc: '读当前的主 bot（唯一主角，负责兜底与调度）。',
    params: { type: 'object', properties: {}, additionalProperties: false },
    run: async (args, deps) => ({ primaryBotId: await call(deps, 'getPrimary', []) || '' })
  },
  {
    name: 'primary_set',
    title: '换主 bot',
    risk: RISK.confirm,
    desc: '把某个机器人设为主 bot。全局只有一个，换了旧的就不再是主角。',
    params: {
      type: 'object',
      properties: { botId: { type: 'string' } },
      required: ['botId'],
      additionalProperties: false
    },
    run: async (args, deps) => call(deps, 'setPrimary', [args.botId])
  },
  {
    name: 'tasks_dispatch',
    title: '派单给执行器',
    risk: RISK.confirm,
    desc: '把一件重活派给执行层（Codex / Claude 这类智能体）去做，结果会回写到那个机器人的会话与记忆。只给任务指令，不用搬整段对话。',
    params: {
      type: 'object',
      properties: {
        botId: { type: 'string', description: '以哪个机器人的身份派单' },
        title: { type: 'string', description: '任务名，一句话' },
        instruction: { type: 'string', description: '要它做什么，写清楚产出要求' }
      },
      required: ['botId', 'title', 'instruction'],
      additionalProperties: false
    },
    run: async (args, deps) => {
      const instruction = String(args.instruction || '').trim();
      if (instruction.length < 4) throw failure('任务指令太短，执行器没法动手', 'BAD_ARGS');
      return call(deps, 'dispatch', [{ botId: args.botId, title: String(args.title || ''), instruction }]);
    }
  },
  {
    name: 'tasks_list',
    title: '查任务状态',
    risk: RISK.safe,
    desc: '查派单任务的状态（排队 / 执行中 / 完成 / 失败），能看到结论预览。',
    params: {
      type: 'object',
      properties: {
        botId: { type: 'string', description: '可选，只看某个机器人的' },
        limit: { type: 'number', description: '最多几条，默认 10' }
      },
      additionalProperties: false
    },
    run: async (args, deps) => {
      const list = await call(deps, 'listTasks', [{ botId: args.botId || '', limit: Math.min(Number(args.limit) || 10, 30) }]) || [];
      return list.map((t) => ({
        id: t.id,
        bot: t.botName || t.botId,
        title: t.title,
        status: t.status,
        agent: t.agentName || t.agentId || '',
        preview: oneLine(t.output || t.preview || t.error || '', 160)
      }));
    }
  },
  {
    name: 'tasks_cancel',
    title: '停掉一个任务',
    risk: RISK.confirm,
    desc: '取消排队中或执行中的任务。',
    params: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
      additionalProperties: false
    },
    run: async (args, deps) => call(deps, 'cancelTask', [args.taskId])
  },
  {
    name: 'channels_status',
    title: '查渠道状态',
    risk: RISK.safe,
    desc: '查各机器人的渠道（如 Telegram）是否在线、几个会话、最近错误。',
    params: {
      type: 'object',
      properties: { botId: { type: 'string', description: '可选，只看某个机器人' } },
      additionalProperties: false
    },
    run: async (args, deps) => call(deps, 'channelStatus', [args.botId || ''])
  },
  {
    name: 'channels_bind',
    title: '绑渠道',
    risk: RISK.confirm,
    desc: '给机器人绑一个渠道 Token（如 Telegram）。Token 由用户提供，不要自己编。',
    params: {
      type: 'object',
      properties: {
        botId: { type: 'string' },
        token: { type: 'string', description: '渠道 Token，原样传给主进程，不要在回复里复述' }
      },
      required: ['botId', 'token'],
      additionalProperties: false
    },
    run: async (args, deps) => {
      const res = await call(deps, 'bindChannel', [{ botId: args.botId, token: args.token }]);
      return redact(res);
    }
  },
  {
    name: 'channels_unbind',
    title: '解绑渠道',
    risk: RISK.danger,
    desc: '解绑机器人的渠道，它会立刻停止收发。',
    params: {
      type: 'object',
      properties: { botId: { type: 'string' } },
      required: ['botId'],
      additionalProperties: false
    },
    run: async (args, deps) => call(deps, 'unbindChannel', [args.botId])
  },
  {
    name: 'screen_open',
    title: '替机器人开网页',
    risk: RISK.confirm,
    desc: '在那个机器人的虚拟屏幕里打开一个网址（只允许 http/https）。',
    params: {
      type: 'object',
      properties: { botId: { type: 'string' }, url: { type: 'string' } },
      required: ['botId', 'url'],
      additionalProperties: false
    },
    run: async (args, deps) => call(deps, 'screenOpen', [args.botId, args.url])
  },
  {
    name: 'screen_capture',
    title: '看一眼屏幕',
    risk: RISK.safe,
    desc: '截一张虚拟屏幕的图，用来看页面现在长什么样。',
    params: {
      type: 'object',
      properties: { botId: { type: 'string' } },
      required: ['botId'],
      additionalProperties: false
    },
    run: async (args, deps) => call(deps, 'screenCapture', [args.botId])
  },
  {
    name: 'memory_read',
    title: '读记忆',
    risk: RISK.safe,
    desc: '读某个机器人的长期记忆（用户画像 + 事件记录）。',
    params: {
      type: 'object',
      properties: { botId: { type: 'string' } },
      required: ['botId'],
      additionalProperties: false
    },
    run: async (args, deps) => call(deps, 'readMemory', [args.botId])
  },
  {
    name: 'memory_write',
    title: '写记忆',
    risk: RISK.confirm,
    desc: '往某个机器人的长期记忆里写一条事件，或更新用户画像。只写值得跨会话记住的事。',
    params: {
      type: 'object',
      properties: {
        botId: { type: 'string' },
        journal: { type: 'string', description: '一条事件记录（一句话）' },
        profile: { type: 'string', description: '可选，整段替换用户画像' }
      },
      required: ['botId'],
      additionalProperties: false
    },
    run: async (args, deps) => {
      const patch = {};
      if (typeof args.journal === 'string' && args.journal.trim()) patch.journal = clip(args.journal.trim(), 400);
      if (typeof args.profile === 'string' && args.profile.trim()) patch.profile = clip(args.profile.trim(), 2000);
      if (!Object.keys(patch).length) throw failure('没写要记住什么', 'BAD_ARGS');
      return call(deps, 'writeMemory', [args.botId, patch]);
    }
  },
  {
    name: 'files_list',
    title: '列文件',
    risk: RISK.safe,
    desc: '列某个机器人空间里的文件。',
    params: {
      type: 'object',
      properties: { botId: { type: 'string' } },
      required: ['botId'],
      additionalProperties: false
    },
    run: async (args, deps) => call(deps, 'listFiles', [args.botId])
  },
  {
    name: 'files_read',
    title: '读文件',
    risk: RISK.safe,
    desc: '按文件名读某个机器人空间里的文件内容。',
    params: {
      type: 'object',
      properties: { botId: { type: 'string' }, name: { type: 'string' } },
      required: ['botId', 'name'],
      additionalProperties: false
    },
    run: async (args, deps) => call(deps, 'readFile', [args.botId, args.name])
  },
  {
    name: 'files_write',
    title: '写文件',
    risk: RISK.confirm,
    desc: '往某个机器人空间里写一个文件（会覆盖同名文件）。',
    params: {
      type: 'object',
      properties: {
        botId: { type: 'string' },
        name: { type: 'string' },
        content: { type: 'string' }
      },
      required: ['botId', 'name', 'content'],
      additionalProperties: false
    },
    run: async (args, deps) => call(deps, 'writeFile', [{ botId: args.botId, name: args.name, content: args.content }])
  }
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** 允许模型写 bots.list 这种点号形式，内部统一成下划线 */
function normalizeName(name) {
  return String(name || '').trim().replace(/[.\s/]+/g, '_').toLowerCase();
}

function getTool(name) {
  return BY_NAME.get(normalizeName(name)) || null;
}

/** 发给模型的 tools 定义（OpenAI 兼容 function calling） */
function toolSchemas(list) {
  return (list || TOOLS).map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: '[' + RISK_TEXT[t.risk] + '] ' + t.desc,
      parameters: t.params
    }
  }));
}

/** 界面状态行的中文描述：不暴露工具名，说人话 */
function summarizeCall(name, args) {
  const tool = getTool(name);
  const a = args || {};
  switch (tool ? tool.name : normalizeName(name)) {
    case 'bots_list': return '正在查机器人列表';
    case 'bots_get': return '正在看机器人 ' + oneLine(a.botId, 20) + ' 的配置';
    case 'bots_create': return '正在新建机器人「' + oneLine(a.name, 20) + '」';
    case 'bots_update': return '正在改机器人 ' + oneLine(a.botId, 20) + ' 的配置';
    case 'bots_remove': return '正在删除机器人 ' + oneLine(a.botId, 20);
    case 'primary_get': return '正在确认主 bot';
    case 'primary_set': return '正在把 ' + oneLine(a.botId, 20) + ' 设为主 bot';
    case 'tasks_dispatch': return '正在派单：' + oneLine(a.title || a.instruction, 30);
    case 'tasks_list': return '正在查任务状态';
    case 'tasks_cancel': return '正在停任务 ' + oneLine(a.taskId, 20);
    case 'channels_status': return '正在查渠道状态';
    case 'channels_bind': return '正在绑渠道';
    case 'channels_unbind': return '正在解绑渠道';
    case 'screen_open': return '正在开网页 ' + oneLine(a.url, 40);
    case 'screen_capture': return '正在看一眼屏幕';
    case 'memory_read': return '正在读记忆';
    case 'memory_write': return '正在写记忆';
    case 'files_list': return '正在列文件';
    case 'files_read': return '正在读文件 ' + oneLine(a.name, 30);
    case 'files_write': return '正在写文件 ' + oneLine(a.name, 30);
    default: return '正在调用 ' + oneLine(name, 40);
  }
}

/** 这个调用要不要授权。safe 直接跑，其余一律要。 */
function needsApproval(name) {
  const tool = getTool(name);
  if (!tool) return true;
  return tool.risk !== RISK.safe;
}

/* ---------------------------- 依赖调用 ---------------------------- */

/** 依赖没接上时如实报「缺什么」，而不是假装成功 —— 这是产品底线 */
async function call(deps, key, args) {
  const fn = deps && deps[key];
  if (typeof fn !== 'function') {
    throw failure('这个能力还没接到主进程（' + key + '），现在做不了', 'NOT_WIRED');
  }
  return fn.apply(deps, args || []);
}

function checkAbort(signal) {
  if (signal && signal.aborted) throw failure('已取消', 'ABORTED');
}

function withTimeout(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(failure(label + ' 超时（' + Math.round(ms / 1000) + 's）', 'TIMEOUT')), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/* ---------------------------- 循环本体 ---------------------------- */

/** 模型回来的东西可能是 {message} / {content, tool_calls} / 裸字符串，统一成一条 assistant 消息 */
function normalizeReply(res) {
  if (res == null) return { content: '', tool_calls: [], usage: null };
  if (typeof res === 'string') return { content: res, tool_calls: [], usage: null };
  const msg = res.message && typeof res.message === 'object' ? res.message : res;
  const content = typeof msg.content === 'string' ? msg.content : '';
  const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : (Array.isArray(res.tool_calls) ? res.tool_calls : []);
  return { content, tool_calls: calls, usage: res.usage || null };
}

function parseArgs(raw) {
  if (raw == null || raw === '') return { ok: true, args: {} };
  if (typeof raw === 'object') return { ok: true, args: raw };
  try {
    const value = JSON.parse(String(raw));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, args: {} };
    return { ok: true, args: value };
  } catch (e) {
    return { ok: false, args: {} };
  }
}

/** 必填参数校验：模型漏参数时给明确提示，别让它猜 */
function missingRequired(tool, args) {
  const req = (tool.params && tool.params.required) || [];
  return req.filter((k) => args[k] == null || args[k] === '');
}

function encodeResult(ok, payload) {
  const body = ok ? { ok: true, data: payload === undefined ? null : payload } : { ok: false, error: String(payload || '执行失败') };
  let text;
  try { text = JSON.stringify(redact(body)); } catch (e) { text = JSON.stringify({ ok, error: '工具结果无法序列化' }); }
  return clip(text, LIMITS.maxResultChars);
}

/**
 * 跑一轮带工具调用的对话。
 *
 * @param {object} opts
 * @param {Array}  opts.messages    上下文（四层组装好的 messages）
 * @param {function} opts.callModel ({messages, tools, signal}) => {message|content+tool_calls, usage}
 * @param {object} [opts.deps]      能力注入，见文件头
 * @param {function} [opts.approve] ({name, title, args, risk, summary, desc}) => boolean | {ok:boolean, reason?}
 * @param {function} [opts.onEvent] 事件流：assistant / call / denied / result / final
 * @param {number} [opts.maxSteps]
 * @param {AbortSignal} [opts.signal]
 * @returns {{text:string, stop:string, steps:number, calls:Array, messages:Array, usage:object}}
 */
async function runToolLoop(opts) {
  const o = opts || {};
  if (typeof o.callModel !== 'function') throw failure('没有模型调用通道', 'NO_MODEL');
  const deps = o.deps || {};
  const maxSteps = Math.max(1, Number(o.maxSteps) || LIMITS.maxSteps);
  const maxErrors = Math.max(1, Number(o.maxErrors) || LIMITS.maxErrors);
  const repeatLimit = Math.max(2, Number(o.repeatLimit) || LIMITS.repeatLimit);
  const messages = (o.messages || []).slice();
  const schemas = toolSchemas();
  const emit = (ev) => { if (typeof o.onEvent === 'function') { try { o.onEvent(ev); } catch (_) {} } };

  let steps = 0;
  let errors = 0;
  let lastSig = '';
  let repeats = 0;
  let text = '';
  let usage = null;
  let stop = 'done';
  const calls = [];

  for (let step = 0; step < maxSteps; step++) {
    checkAbort(o.signal);
    const reply = normalizeReply(await o.callModel({ messages: messages.slice(), tools: schemas, signal: o.signal }));
    steps = step + 1;
    if (reply.usage) usage = reply.usage;
    if (reply.content) text = reply.content;

    if (!reply.tool_calls.length) {
      if (reply.content) messages.push({ role: 'assistant', content: reply.content });
      stop = 'done';
      break;
    }

    // 有工具调用：先把 assistant 的那条（含 tool_calls）入栈，否则协议不成立
    messages.push({
      role: 'assistant',
      content: reply.content || '',
      tool_calls: reply.tool_calls.map((c, i) => ({
        id: c.id || 'call_' + step + '_' + i,
        type: 'function',
        function: { name: c.function ? c.function.name : (c.name || ''), arguments: c.function ? c.function.arguments : (c.arguments || '{}') }
      }))
    });

    for (let i = 0; i < reply.tool_calls.length; i++) {
      checkAbort(o.signal);
      const raw = reply.tool_calls[i];
      const fn = raw.function || raw;
      const callId = raw.id || 'call_' + step + '_' + i;
      const name = normalizeName(fn.name);
      const tool = getTool(name);
      const parsed = parseArgs(fn.arguments);
      const summary = summarizeCall(name, parsed.args);
      const sig = name + ':' + String(fn.arguments || '');

      emit({ type: 'call', id: callId, name, title: tool ? tool.title : name, risk: tool ? tool.risk : RISK.danger, args: parsed.args, summary });

      // 原地打转闸门：同一个调用连续重复
      if (sig === lastSig) repeats += 1; else { repeats = 0; lastSig = sig; }
      if (repeats >= repeatLimit) {
        const note = '同一个调用已经重复 ' + (repeats + 1) + ' 次，停下来向用户说明卡在哪里。';
        messages.push({ role: 'tool', tool_call_id: callId, content: encodeResult(false, note) });
        emit({ type: 'result', id: callId, name, ok: false, error: note });
        stop = 'loop';
        break;
      }

      let outcome;
      if (!tool) {
        outcome = { ok: false, error: '没有这个工具：' + name + '。可用工具见系统说明。' };
        errors += 1;
      } else if (!parsed.ok) {
        outcome = { ok: false, error: '参数不是合法 JSON，请重新发一次这个调用' };
        errors += 1;
      } else {
        const missing = missingRequired(tool, parsed.args);
        if (missing.length) {
          outcome = { ok: false, error: '缺少必填参数：' + missing.join('、') };
          errors += 1;
        } else if (tool.risk !== RISK.safe) {
          const decision = await requestApproval(o.approve, {
            name: tool.name, title: tool.title, args: parsed.args,
            risk: tool.risk, desc: tool.desc, summary
          });
          if (!decision.ok) {
            emit({ type: 'denied', id: callId, name: tool.name, reason: decision.reason });
            outcome = { ok: false, error: '用户没有同意这次操作（' + decision.reason + '），不要重试同一件事，换别的方式或直接问用户。' };
          } else {
            outcome = await execute(tool, parsed.args, deps, o.signal);
          }
        } else {
          outcome = await execute(tool, parsed.args, deps, o.signal);
        }
      }

      const content = encodeResult(outcome.ok, outcome.ok ? outcome.data : outcome.error);
      messages.push({ role: 'tool', tool_call_id: callId, content });
      calls.push({ id: callId, name, ok: outcome.ok, args: parsed.args, summary });
      emit({ type: 'result', id: callId, name, ok: outcome.ok, error: outcome.ok ? '' : String(outcome.error), data: outcome.ok ? outcome.data : undefined });

      if (outcome.ok) errors = 0; else errors += 1;
      if (errors >= maxErrors) { stop = 'too-many-errors'; break; }
    }

    if (stop === 'loop' || stop === 'too-many-errors') break;
    if (step === maxSteps - 1) stop = 'max-steps';
  }

  const result = { text, stop, steps, calls, messages, usage };
  emit(Object.assign({ type: 'final' }, { stop, steps, calls: calls.length }));
  return result;
}

async function requestApproval(approve, req) {
  if (typeof approve !== 'function') {
    return { ok: false, reason: '当前没有授权通道' };
  }
  let decision;
  try {
    decision = await approve(req);
  } catch (e) {
    return { ok: false, reason: '授权通道出错：' + (e && e.message ? e.message : '未知错误') };
  }
  if (decision && typeof decision === 'object') {
    if (decision.ok === true) return { ok: true, reason: '' };
    return { ok: false, reason: String(decision.reason || '用户拒绝') };
  }
  if (decision === true) return { ok: true, reason: '' };
  return { ok: false, reason: '用户拒绝' };
}

async function execute(tool, args, deps, signal) {
  try {
    checkAbort(signal);
    const data = await withTimeout(Promise.resolve().then(() => tool.run(args, deps)), LIMITS.toolTimeoutMs, tool.title);
    return { ok: true, data };
  } catch (e) {
    if (e && e.code === 'ABORTED') throw e;
    return { ok: false, error: (e && e.message) ? e.message : String(e) };
  }
}

module.exports = {
  LIMITS,
  RISK,
  RISK_TEXT,
  TOOLS,
  getTool,
  toolSchemas,
  needsApproval,
  summarizeCall,
  runToolLoop,
  normalizeReply,
  parseArgs,
  missingRequired,
  encodeResult,
  redact
};
