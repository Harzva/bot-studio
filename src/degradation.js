'use strict';
/**
 * 诚实降级：缺模型 / 缺执行器 / 缺渠道时，主 bot 该怎么说。
 *
 * 三条规矩，写在代码里也写在测试里：
 *   1. 说清**缺的是哪一样**，点名（哪个机器人、哪个模型配置、哪个执行器、哪个渠道）；
 *   2. 只给**一步**能立刻做的动作，不做流程图式的教程；
 *   3. 不出现「已派单 / 已完成 / 已接入 / 已发送」这类假成功措辞 —— 事情没发生就直说没发生。
 *
 * 纯函数，不 require electron、不读磁盘：主进程把观察到的事实传进来，这里只负责措辞。
 * 事实拿不准时（比如没传 installedAgents）按「不知道」处理，绝不替它补一个乐观值。
 */

const KINDS = Object.freeze({ MODEL: 'model', EXECUTOR: 'executor', CHANNEL: 'channel' });

/** 出现其中任何一个，就说明这段话说得像「事情已经办成了」。测试逐条断言。 */
const FORBIDDEN = Object.freeze([
  '已派单', '已完成', '已接入', '已发送', '已连接', '已通知', '已交付', '已成功'
]);

const PLACEHOLDER = '这个机器人';

function str(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function listAgents(v) {
  if (!Array.isArray(v)) return [];
  return v
    .filter((a) => a && str(a.name || a.id))
    .map((a) => ({ id: str(a.id), name: str(a.name) || str(a.id) }));
}

function agentNames(agents) {
  if (!agents.length) return '一个都没有';
  return agents.map((a) => a.name).join('、');
}

/**
 * 把主进程观察到的东西整理成一份固定形状。
 * 缺字段视为「没有/不知道」，不做乐观补全。
 */
function normalize(input) {
  const i = input && typeof input === 'object' ? input : {};
  const agent = i.agent && typeof i.agent === 'object' && str(i.agent.id)
    ? {
      id: str(i.agent.id),
      name: str(i.agent.name) || str(i.agent.id),
      bin: str(i.agent.bin),
      // 没给 installed 就是不知道；不知道不算「装好了」
      installed: i.agent.installed === true
    }
    : null;
  const channels = i.channels && typeof i.channels === 'object' ? i.channels : {};
  return {
    botName: str(i.botName) || PLACEHOLDER,
    providerLabel: str(i.providerLabel) || '默认模型',
    model: str(i.model),
    hasModelKey: i.hasModelKey === true,
    agent,
    installedAgents: listAgents(i.installedAgents),
    channels: {
      telegram: channels.telegram === true,
      webhook: channels.webhook === true
    }
  };
}

/** 这个环境现在缺什么（按「挡住对话」的先后排序）。 */
function gaps(input) {
  const f = normalize(input);
  const out = [];

  const canModel = f.hasModelKey;
  const canAgent = !!(f.agent && f.agent.installed);
  if (!canModel && !canAgent) {
    out.push({
      kind: KINDS.MODEL,
      title: '没有可用的模型',
      detail: '「' + f.providerLabel + '」没有 API Key，也没有绑可用的执行器'
    });
  }

  if (f.agent && !f.agent.installed) {
    out.push({
      kind: KINDS.EXECUTOR,
      title: '绑的执行器不在这台机器上',
      detail: '「' + f.agent.name + '」找不到可执行文件' + (f.agent.bin ? '（' + f.agent.bin + '）' : '')
    });
  } else if (!f.agent && f.installedAgents.length === 0) {
    out.push({
      kind: KINDS.EXECUTOR,
      title: '没有可用的执行器',
      detail: '这台机器上没有探测到本机智能体'
    });
  }

  if (!f.channels.telegram && !f.channels.webhook) {
    out.push({
      kind: KINDS.CHANNEL,
      title: '没有绑渠道',
      detail: 'Telegram 没连，群机器人也没绑'
    });
  }

  return out;
}

function modelReply(f) {
  return [
    '这一轮没法开始：' + f.botName + ' 用的「' + f.providerLabel + '」还没有 API Key，也没有绑定可用的本机执行器。',
    '先做一步：打开右上角「设置 → 模型」，把 Base URL 和 API Key 填上并保存；或者在这个机器人的配置里挑一个本机智能体来跑。',
    '在填好之前我不会生成模拟回复，也不会把这轮算成答过了。'
  ].join('\n\n');
}

function executorReply(f) {
  if (f.agent && !f.agent.installed) {
    return [
      '派不出去：' + f.botName + ' 绑的执行器「' + f.agent.name + '」在这台机器上找不到' +
        (f.agent.bin ? '（PATH 里没有 ' + f.agent.bin + '）' : '') + '。',
      '先做一步：装好 ' + f.agent.name + ' 后确认它能在终端里跑起来，或者在配置里换一个装好的执行器（现在探测到：' +
        agentNames(f.installedAgents) + '）。',
      '这一轮没有派单，也没有替它编一个结论。'
    ].join('\n\n');
  }
  return [
    '派不出去：这台机器上没有可用的执行器（' + f.botName + ' 也没绑智能体），Codex / Claude Code 这些都没探测到。',
    '先做一步：在「设置 → 智能体」里接一个本机 CLI；要是只想要个答复，把事直接说给我，我自己来做。',
    '派单没有发生，我也不会拿一段编的结论冒充它跑完了。'
  ].join('\n\n');
}

function channelReply(f) {
  return [
    '消息发不出去：' + f.botName + ' 现在没有绑渠道 —— Telegram 没连，群机器人也没绑。',
    '先做一步：打开这个机器人的配置 →「渠道」，贴一个群机器人 webhook 地址或 Telegram Bot Token；不想接也行，结论就留在会话里。',
    '外面不会有任何人收到这条结论，这点我说清楚。'
  ].join('\n\n');
}

/**
 * 这一种缺失的回复；如果没有这种缺失（环境其实是好的），返回 null。
 * 调用方拿到 null 就不要冒名顶替，该走真正的错误路径。
 */
function reply(kind, input) {
  const f = normalize(input);
  const has = gaps(f).some((g) => g.kind === kind);
  if (!has) return null;
  if (kind === KINDS.MODEL) return modelReply(f);
  if (kind === KINDS.EXECUTOR) return executorReply(f);
  if (kind === KINDS.CHANNEL) return channelReply(f);
  return null;
}

/** 界面/自检用：现在缺哪些、各自一句话。 */
function report(input) {
  const f = normalize(input);
  const list = gaps(f);
  return {
    ok: true,
    ready: list.length === 0,
    facts: f,
    gaps: list,
    // 三条都备好，界面想展示哪条就取哪条；不适用的是 null
    replies: {
      model: reply(KINDS.MODEL, f),
      executor: reply(KINDS.EXECUTOR, f),
      channel: reply(KINDS.CHANNEL, f)
    }
  };
}

/** 一段话里有没有假成功措辞（测试与自检共用，避免两边标准不一致）。 */
function hasFakeSuccess(text) {
  const s = String(text == null ? '' : text);
  return FORBIDDEN.filter((w) => s.indexOf(w) >= 0);
}

/** 取最后一句话（多模态消息只认 text 段）。 */
function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('\n');
    }
    return '';
  }
  return '';
}

// 只认「明确要往外发」的说法。宁可漏，不可乱拦：一个都没匹配上就不介入。
const CHANNEL_ASK = /(发|推|发到|推到|转发|通知|同步|同步到)\s*(到|给|进)?\s*(我|我们)?\s*(群里|群聊|群|企业微信|企微|钉钉|飞书|telegram|电报)/i;

/**
 * 这句话是不是在要求「把东西发到某个群/渠道」。
 * 只在真的没绑渠道时才用来回话；绑了就完全不介入，照常交给模型。
 */
function detectIntent(text) {
  const s = String(text == null ? '' : text);
  return CHANNEL_ASK.test(s) ? KINDS.CHANNEL : null;
}

module.exports = {
  KINDS, FORBIDDEN, normalize, gaps, reply, report, hasFakeSuccess, detectIntent, lastUserText
};
