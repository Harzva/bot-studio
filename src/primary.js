/**
 * 主 bot 的三条语义（A1）。
 *
 * 产品上「主 bot」不是一个装饰性的头衔，它在三个具体时刻替用户做决定：
 *
 *   1. 启动默认选中 —— 打开应用先落在哪
 *   2. 派单默认调度者 —— 没说派给谁时，这份活归谁
 *   3. 渠道消息兜底接收者 —— 某个渠道失去了它的主人时，谁接着应答
 *
 * 这个文件只回答「该是谁」，不做任何写盘、发消息或迁移。真正的动作在
 * channel-hub（接管/释放）与 main.js（落盘、开渠道），这样规则能被单测穷举，
 * 而副作用只有一处发生。
 *
 * 三条硬口径：
 *   - 指定了一个不存在的机器人时**不改派**给主 bot。悄悄换人比报错更糟：
 *     用户以为活派给了 A，实际跑在 B 的工作目录里。
 *   - 多机器人但没有主 bot 时按第一个算，但必须报 'first-bot'（降级，不是正常态）。
 *   - 零机器人时返回空，不编一个「默认机器人」出来。
 */
'use strict';

const REASON_TEXT = {
  explicit: '用户显式设置的主 bot',
  'only-bot': '只有一个机器人，它就是主 bot',
  'first-bot': '没有设置主 bot，先按第一个机器人算',
  none: '还没有机器人'
};

function botList(state) {
  const st = state || {};
  return Array.isArray(st.bots) ? st.bots.filter((b) => b && typeof b.id === 'string' && b.id) : [];
}

/** 解析当前主 bot。返回 { botId, reason, text }，botId 为 null 表示没有可用对象。 */
function resolve(state) {
  const bots = botList(state);
  if (!bots.length) return { botId: null, reason: 'none', text: REASON_TEXT.none };
  const want = String((state && state.primaryBotId) || '');
  const hit = bots.find((b) => b.id === want);
  if (hit) return { botId: hit.id, reason: 'explicit', text: REASON_TEXT.explicit };
  if (bots.length === 1) return { botId: bots[0].id, reason: 'only-bot', text: REASON_TEXT['only-bot'] };
  return { botId: bots[0].id, reason: 'first-bot', text: REASON_TEXT['first-bot'] };
}

/**
 * 启动默认选中：存着的 activeId 还有效就用它（用户上次在哪就在哪），
 * 否则落到主 bot —— 而不是落到 bots[0]（那会在多机器人时打开一个不是主角的会话）。
 */
function session(state) {
  const bots = botList(state);
  if (!bots.length) return { activeId: null, source: 'none', text: '还没有机器人' };
  const want = String((state && state.activeId) || '');
  if (bots.some((b) => b.id === want)) return { activeId: want, source: 'stored', text: '上次打开的会话' };
  const p = resolve(state);
  return { activeId: p.botId, source: 'primary', text: '打开主 bot：' + p.text };
}

/**
 * 派单默认调度者。requestedId 为空 = 调用方没指定（界面没选、模型没填）。
 * @returns {{ok:boolean, botId?:string, fallback?:boolean, origin?:string, reason?:string, message?:string, code?:string}}
 */
function dispatchTarget(state, requestedId) {
  const want = String(requestedId == null ? '' : requestedId).trim();
  const bots = botList(state);
  if (want) {
    const hit = bots.find((b) => b.id === want);
    if (!hit) return { ok: false, code: 'NOT_FOUND', message: '找不到这个机器人' };
    return { ok: true, botId: hit.id, fallback: false, origin: 'human', message: '' };
  }
  const p = resolve(state);
  if (!p.botId) return { ok: false, code: 'NO_BOT', message: '还没有机器人；先建一个，它会成为主 bot' };
  return {
    ok: true,
    botId: p.botId,
    fallback: true,
    origin: 'primary-fallback',
    reason: p.reason,
    message: '没指定机器人，这份活按主 bot 派（' + p.text + '）'
  };
}

/**
 * 渠道消息的归属：消息带着一个主人 id 进来，但那个机器人可能已经不在了
 * （被删除、或从别的设备同步过来时缺失）。这时交给主 bot，而不是丢掉消息。
 */
function receiver(state, ownerId) {
  const want = String(ownerId == null ? '' : ownerId).trim();
  const bots = botList(state);
  if (want && bots.some((b) => b.id === want)) return { botId: want, adopted: false, reason: 'owner' };
  const p = resolve(state);
  if (!p.botId) return { botId: null, adopted: false, reason: 'none' };
  return { botId: p.botId, adopted: true, reason: want ? 'owner-gone' : 'no-owner' };
}

/**
 * 删除机器人后的渠道清算计划。
 *
 * 只连过 Telegram 的机器人需要「接管」判断：群机器人是发出去的方向，主人没了就没有
 * 接收者问题（地址只会变成死凭据，交给 release 清掉）。所以这里只把「有入站绑定」的
 * 标成 adopt 候选，其余交给 release —— 由调用方执行，执行失败也要退化成 release。
 *
 * @returns {Array<{botId:string,name:string,action:'adopt'|'release',to:string|null}>}
 */
function planOrphans(previousBots, nextBots) {
  const prev = Array.isArray(previousBots) ? previousBots.filter((b) => b && b.id) : [];
  const next = Array.isArray(nextBots) ? nextBots.filter((b) => b && b.id) : [];
  const alive = new Set(next.map((b) => b.id));
  const target = resolve({ bots: next }).botId;
  const out = [];
  prev.forEach((b) => {
    if (alive.has(b.id)) return;
    const tg = (b.channels && b.channels.telegram) || {};
    const canAdopt = tg.connected === true && target && target !== b.id;
    out.push({
      botId: b.id,
      name: String(b.name || ''),
      action: canAdopt ? 'adopt' : 'release',
      to: canAdopt ? target : null
    });
  });
  return out;
}

module.exports = { resolve, session, dispatchTarget, receiver, planOrphans, REASON_TEXT };
