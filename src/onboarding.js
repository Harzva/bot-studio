/**
 * 第一屏（零机器人）的就绪清单 —— 纯逻辑，无 DOM、无 IO，主进程与渲染层共用。
 *
 * 新装打开时界面不该只给一句「还没有机器人」加一个按钮：用户既不知道机器人是什么，
 * 也不知道为什么建完它不说话。这里把「能用」拆成三步，每一步只根据**确实知道的事实**
 * 判定，不做任何猜测：
 *
 *   1. 模型  —— config.effective().apiKey 有没有。有 Key ≠ 能连通，
 *               所以文案只说「已保存」，验证以「测试连接」的结果为准。
 *   2. 机器人 —— bots.length。第一个自动是主 bot（primary.resolve 的 only-bot 规则），
 *               这里只复述这件事，不改写规则本身。
 *   3. 渠道  —— 可选。hub 里有没有活着的 Telegram / 群机器人绑定。
 *
 * 三步之外的判断（这把 Key 有没有额度、模型会不会思考、执行器装没装）一概不做：
 * 那些要么要花钱、要么要联网探测，不该出现在首屏的第一个请求里。
 *
 * 用法（Node）：const onboarding = require('./onboarding')
 * 用法（浏览器）：<script src="../src/onboarding.js"> → window.OpenBotOnboarding
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenBotOnboarding = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 动作 id 是渲染层与这里唯一的契约（渲染层 switch 它，不解析文案）。
  var ACTION_MODEL = 'open-model';
  var ACTION_BOT = 'create-bot';
  var ACTION_AGENTS = 'open-agents';

  var STEP_MODEL = 'model';
  var STEP_BOT = 'bot';
  var STEP_CHANNEL = 'channel';

  function positive(value) {
    var n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  function botList(input) {
    var list = input && Array.isArray(input.bots) ? input.bots : [];
    return list.filter(function (b) { return b && typeof b.id === 'string' && b.id; });
  }

  function nameOf(bot) {
    var name = bot && typeof bot.name === 'string' ? bot.name.trim() : '';
    return name || '（未命名）';
  }

  /** 模型这一步的说明。env 与本地保存要分开说，否则用户会去设置里找一把不存在的 Key。 */
  function modelDetail(model, done) {
    var source = String(model.source || 'none');
    var id = String(model.model || '').trim();
    if (done && source === 'env') {
      return '当前用的是环境变量里的 Key。能不能连通，以「测试连接」的结果为准。';
    }
    if (done) {
      return 'Key 已保存' + (id ? '（' + id + '）' : '') + '。能不能连通，以「测试连接」的结果为准。';
    }
    return '还没有 Key。填一个，或者接入本机执行器（Codex / Claude Code 等）来回答。';
  }

  function botDetail(bots, primaryBotId, done) {
    if (!done) return '起个名字就行，人设稍后再说。';
    var primary = bots.filter(function (b) { return b.id === primaryBotId; })[0];
    if (primary) return '已有 ' + bots.length + ' 个机器人；主机器人是「' + nameOf(primary) + '」。';
    // 解析不出主 bot 属于异常态，但不要在这里替它编一个。
    return '已有 ' + bots.length + ' 个机器人；还没定下主机器人。';
  }

  function channelDetail(telegram, webhook, done) {
    if (!done) return '接 Telegram 或群机器人以后，手机上也能找到它；不接也能在电脑上说。';
    var parts = [];
    if (telegram) parts.push('Telegram');
    if (webhook) parts.push('群机器人');
    return '已接 ' + (telegram + webhook) + ' 个渠道（' + parts.join(' / ') + '），手机上也能找到它。';
  }

  function headline(botDone, modelDone, ready) {
    if (!botDone) return '先把主机器人立起来';
    if (!modelDone) return '机器人建好了，但它还不会说话';
    return ready ? '可以开始了' : '还差一点';
  }

  function subline(botDone, modelDone, ready) {
    if (!botDone) return '第一个机器人就是主机器人：打开应用默认落在它，派单没说派给谁就派给它。';
    if (!modelDone) return '它现在没有模型凭据。缺什么，它会在对话里直说，不会假装回答。';
    if (ready) return '模型和机器人都就位了。渠道、技能、工作屏幕可以边用边加。';
    return '剩下的步骤都在下面，做完就能用。';
  }

  /**
   * @param {object} input
   *   input.model    { hasKey, source:'env'|'profile'|'none', model }
   *   input.bots     [{ id, name }]
   *   input.primaryBotId
   *   input.channels { telegram:n, webhook:n }
   * @returns {{ready, headline, subline, steps, next, remaining, progress}}
   */
  function readiness(input) {
    var src = input && typeof input === 'object' ? input : {};
    var model = src.model && typeof src.model === 'object' ? src.model : {};
    var channels = src.channels && typeof src.channels === 'object' ? src.channels : {};
    var bots = botList(src);

    var hasKey = model.hasKey === true;
    var telegram = positive(channels.telegram);
    var webhook = positive(channels.webhook);
    var botDone = bots.length > 0;
    var channelDone = telegram + webhook > 0;
    var ready = Boolean(hasKey && botDone);

    var steps = [
      {
        id: STEP_MODEL,
        title: '接上模型',
        detail: modelDetail(model, hasKey),
        done: hasKey,
        optional: false,
        // 没 Key 时把行动按钮指向「填 Key」；填了以后指向同一个设置页，只是换个说法。
        action: { id: ACTION_MODEL, label: hasKey ? '查看模型设置' : '填一个 API Key' },
        // 不想用 API Key 的人还有另一条路：本机执行器。这条不是「完成」，只是一个入口。
        alt: hasKey ? null : { id: ACTION_AGENTS, label: '接入本机执行器' }
      },
      {
        id: STEP_BOT,
        title: '建一个机器人',
        detail: botDetail(bots, String(src.primaryBotId || ''), botDone),
        done: botDone,
        optional: false,
        action: { id: ACTION_BOT, label: botDone ? '再建一个' : '建立主机器人' },
        alt: null
      },
      {
        id: STEP_CHANNEL,
        title: '接一个渠道',
        detail: channelDetail(telegram, webhook, channelDone),
        done: channelDone,
        optional: true,
        // 加渠道是进机器人之后的动作（配置面板里），首屏不放按钮，只说明它是可选的。
        action: null,
        alt: null
      }
    ];

    var pending = steps.filter(function (s) { return !s.done && !s.optional; });
    var next = pending.length ? { id: pending[0].id, title: pending[0].title, action: pending[0].action } : null;

    return {
      ok: true,
      ready: ready,
      headline: headline(botDone, hasKey, ready),
      subline: subline(botDone, hasKey, ready),
      steps: steps,
      next: next,
      remaining: pending.length,
      progress: pending.length ? '还差 ' + pending.length + ' 步' : '两步都完成了'
    };
  }

  return {
    readiness: readiness,
    ACTION_MODEL: ACTION_MODEL,
    ACTION_BOT: ACTION_BOT,
    ACTION_AGENTS: ACTION_AGENTS,
    STEP_MODEL: STEP_MODEL,
    STEP_BOT: STEP_BOT,
    STEP_CHANNEL: STEP_CHANNEL
  };
});
