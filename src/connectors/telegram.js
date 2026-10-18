'use strict';

/**
 * Telegram 连接器：把「长轮询收消息 + 按会话发消息」收进 connectors 契约。
 *
 * 为什么值得单独抽出来：
 * - 之前 Telegram 是唯一一个「能收」的渠道，轮询循环长在 channel-hub 里，
 *   于是「加一个能收的渠道」等于「再复制一遍轮询」。抽出来之后，hub 只认
 *   `start({ onMessage })`，企业微信应用/钉钉/飞书日后接上时不用再动调度层。
 * - 边界也说清楚了：**这个连接器只管传输**（getUpdates / sendMessage / 正在输入），
 *   收件回执（防重放）、会话隔离、待发队列、摘要，全部留在 channel-hub。
 *   它是「一层很薄的适配」，不是「另一套调度」。
 *
 * 轮询口径沿用迁移前的实现（别改坏）：
 * - 401/404 是致命错误：Token 失效或地址错，继续轮询只会无限报错，直接停。
 * - 其余错误退避重试 1.5s → ×1.8 → 上限 30s；429 尊重 retry_after。
 * - update_id 不是安全整数 → 致命（继续跑会把 offset 写坏）。
 * - offset 由调用方给（`getOffset`），推进也由调用方做（在 `onMessage` 里落盘），
 *   保证「先记账再执行」的顺序不被拆开。
 */

const tg = require('../telegram');

const POLL_WAIT = 25;              // 长轮询挂起秒数
const BACKOFF_START = 1500;
const BACKOFF_MAX = 30000;
const MAX_SENT_PARTS = 40;         // 一条消息最多切多少段，防呆

const TOKEN_RE = /^\d{5,}:[A-Za-z0-9_-]{20,}$/;

function define() {
  return {
    id: 'telegram',
    label: 'Telegram',
    capabilities: { inbound: true, outbound: true, media: false },
    fields: [{ key: 'token', label: 'Bot Token', required: true, secret: true,
      hint: 'BotFather 给的整串，形如 123456789:AA…' }],
  };
}

function validate(config) {
  const token = String((config && config.token) || '').trim();
  if (!token) return { ok: false, errors: { token: 'Token 是空的' } };
  if (!TOKEN_RE.test(token)) {
    return { ok: false, errors: { token: 'Token 格式不对，应该像 123456789:AA....（BotFather 给的整串）' } };
  }
  return { ok: true, errors: {} };
}

function failure(code, message, extra) {
  return { ok: false, code, message, ...(extra || {}) };
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const finish = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, Math.max(0, ms));
    if (signal) { if (signal.aborted) finish(); else signal.addEventListener('abort', finish, { once: true }); }
  });
}

/**
 * @param {{token:string}} config 只在这里出现凭据
 * @param {{apiBase?:string, pollWait?:number, sleep?:Function, log?:Function}} options
 */
function create(config = {}, options = {}) {
  const token = String(config.token || '').trim();
  const apiBase = options.apiBase || '';
  const pollWait = Number.isFinite(options.pollWait) && options.pollWait >= 0 ? options.pollWait : POLL_WAIT;
  const wait = options.sleep || sleep;
  const log = options.log || (() => {});
  const apiOpts = () => (apiBase ? { apiBase } : undefined);

  let loop = null;
  let controller = null;
  let stopping = false;
  const state = { state: 'idle', info: null, lastError: '' };

  return {
    id: 'telegram',
    label: 'Telegram',
    capabilities: { inbound: true, outbound: true, media: false },
    fields: define().fields,
    validate: () => validate(config),

    /** 只查身份：拿到 @username 就说明 Token 能用（格式也由服务端说话，本地只挡空值）。 */
    async probe() {
      if (!token) return failure('E_TG_TOKEN', '还没填 Telegram Bot Token');
      try {
        const me = await tg.getMe(token, apiOpts());
        state.info = me;
        return { ok: true, message: '已连上 @' + me.username, name: '@' + me.username, id: me.id, username: me.username };
      } catch (e) {
        state.lastError = e.message;
        return failure(codeOf(e), e.message);
      }
    },

    /**
     * 发一条消息。必须给 `to`（chat id）——Telegram 没有「默认会话」。
     * 超过 4096 字自动分段，分段由 src/telegram.js 负责（按换行切）。
     */
    async send(input) {
      const req = typeof input === 'string' ? { text: input } : (input || {});
      const body = String(req.text == null ? '' : req.text);
      if (!body.trim()) return failure('E_CONNECTOR_EMPTY', '内容为空，没有发送');
      const to = req.to == null ? '' : String(req.to).trim();
      if (!to) return failure('E_CONNECTOR_TARGET', 'Telegram 需要指定发给谁（chat id）');
      const checked = validate(config);
      if (!checked.ok) return failure('E_TG_TOKEN', checked.errors.token);

      const parts = tg.split(body);
      if (parts.length > MAX_SENT_PARTS) {
        return failure('E_CONNECTOR_TOO_LONG', '消息太长（' + parts.length + ' 段），超过单条上限，请分段发');
      }
      try {
        await tg.sendMessage(token, to, body, apiOpts());
        return {
          ok: true,
          parts: parts.length,
          platform: 'telegram',
          message: parts.length > 1 ? '已分段发送（' + parts.length + ' 段）' : '已发送'
        };
      } catch (e) {
        // 分段发送中途失败时无法精确知道第几段成功，如实说「可能已发出部分」而不是「没发出去」
        return failure(codeOf(e), e.message, { totalParts: parts.length, partial: parts.length > 1 });
      }
    },

    /** 「正在输入」：状态类请求失败不打断主流程。 */
    async typing(to) {
      if (!to || stopping) return false;
      return tg.sendChatAction(token, to, 'typing', { ...apiOpts(), signal: controller && controller.signal });
    },

    /**
     * 开始收消息。同步返回 { ok }，循环在后台跑；每条消息 await onMessage(update)。
     *
     * @param {{onMessage:Function, getOffset?:Function, onError?:Function,
     *          onRecover?:Function, onTick?:Function}} hooks
     *   onMessage  收到一条 update（调用方负责回执、offset 推进与业务处理）
     *   getOffset  当前 offset（默认 0）
     *   onError    轮询出错：{ code, message, fatal, retryInMs }
     *   onRecover  出错后第一次成功轮询
     *   onTick     每次轮询前（用于重试待发队列）
     */
    start(hooks = {}) {
      if (loop) return { ok: true, message: '已经在收消息了' };
      // 只要求「有 Token」：格式校验属于用户输入那一关（bind / 界面）；
      // 这里让服务端说话 —— 真 401 比本地正则更权威，也不会把「格式看起来怪但能用」的 Token 挡掉。
      if (!token) {
        state.state = 'error';
        return failure('E_TG_TOKEN', '还没填 Telegram Bot Token');
      }
      const onMessage = typeof hooks.onMessage === 'function' ? hooks.onMessage : null;
      if (!onMessage) return failure('E_CONNECTOR_HOOK', '缺少 onMessage：没有地方接消息，不能开始轮询');
      const getOffset = typeof hooks.getOffset === 'function' ? hooks.getOffset : () => 0;
      const onError = typeof hooks.onError === 'function' ? hooks.onError : () => {};
      const onRecover = typeof hooks.onRecover === 'function' ? hooks.onRecover : () => {};
      const onTick = typeof hooks.onTick === 'function' ? hooks.onTick : null;

      stopping = false;
      controller = new AbortController();
      state.state = 'polling';
      state.lastError = '';

      loop = (async () => {
        let backoff = BACKOFF_START;
        let failing = false;
        while (!stopping) {
          if (onTick) {
            try { await onTick(); } catch (e) { log('tick failed: ' + e.message); }
            if (stopping) break;
          }
          let updates;
          try {
            updates = await tg.getUpdates(token, {
              offset: Number(getOffset()) || 0,
              timeout: pollWait,
              ...apiOpts(),
              signal: controller.signal
            });
          } catch (e) {
            if (stopping || e.code === 'ABORTED') break;
            failing = true;
            state.lastError = e.message;
            const fatal = e.status === 401 || e.status === 404;
            if (fatal) {
              state.state = 'error';
              onError({ code: codeOf(e), message: e.message, fatal: true });
              break;
            }
            const retryInMs = e.retryAfter ? Math.max(backoff, e.retryAfter * 1000) : backoff;
            state.state = 'stalled';
            onError({ code: codeOf(e), message: e.message, fatal: false, retryInMs });
            await wait(retryInMs, controller.signal);
            backoff = Math.min(Math.round(backoff * 1.8), BACKOFF_MAX);
            continue;
          }
          if (stopping) break;
          backoff = BACKOFF_START;
          state.state = 'polling';
          state.lastError = '';
          if (failing) { failing = false; onRecover(); }

          for (let i = 0; i < updates.length; i += 1) {
            if (stopping) break;
            const u = updates[i];
            if (!u || !Number.isSafeInteger(u.update_id) || u.update_id < 0) {
              state.state = 'error';
              state.lastError = 'Telegram 返回了无效的消息编号，渠道已停止';
              onError({ code: 'E_TG_UPDATE_ID', message: state.lastError, fatal: true });
              stopping = true;
              break;
            }
            try {
              await onMessage(u);
            } catch (e) {
              // 单条消息处理失败不打断轮询：调用方已经在自己的回执里记了状态
              log('message failed: ' + e.message);
            }
          }
        }
        state.state = state.state === 'error' ? 'error' : 'idle';
      })().catch((e) => {
        state.state = 'error';
        state.lastError = '轮询异常退出：' + e.message;
        onError({ code: 'E_CONNECTOR_LOOP', message: state.lastError, fatal: true });
      });

      return { ok: true, message: '开始收消息' };
    },

    /** 停轮询。等循环真的退出（最多等当前那次长轮询被 abort 打断）。 */
    async stop() {
      stopping = true;
      if (controller) controller.abort();
      const running = loop;
      loop = null;
      controller = null;
      // 致命错误停下来的，状态保留 error：界面要能说清「上次是被 Token 挡住的」
      if (state.state !== 'error') state.state = 'idle';
      if (running) { try { await running; } catch (_) {} }
    },

    status() {
      return {
        state: state.state,
        inbound: true,
        outbound: true,
        target: state.info && state.info.username ? '@' + state.info.username : '',
        lastError: state.lastError
      };
    },
  };
}

/** 统一成连接器错误码：上层按码做「一步可做的动作」，不用解析中文。 */
function codeOf(error) {
  const e = error || {};
  if (e.code === 'TG_API') {
    if (e.status === 401) return 'E_TG_AUTH';
    if (e.status === 404) return 'E_TG_API_BASE';
    if (e.status === 409) return 'E_TG_CONFLICT';
    if (e.status === 429) return 'E_TG_RATE_LIMIT';
    if (e.status >= 500) return 'E_TG_SERVER';
    return 'E_TG_API';
  }
  if (e.code === 'ABORTED') return 'ABORTED';
  if (e.code === 'TIMEOUT') return 'E_TG_TIMEOUT';
  if (e.code === 'NO_TOKEN') return 'E_TG_TOKEN';
  if (e.code === 'BAD_RESPONSE') return 'E_TG_BODY';
  return 'E_TG_NETWORK';
}

module.exports = { create, validate, define, codeOf, POLL_WAIT };
