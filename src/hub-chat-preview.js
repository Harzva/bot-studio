'use strict';

// A thin device-authorized adapter. The gateway remains the only task/history
// store and the existing executor owns all model calls and interruption state.
const crypto = require('crypto');
const { performance } = require('perf_hooks');
const { primaryIdentity } = require('./primary-identity');

const PREFIX = '/api/hub/chat';
const terminal = value => ['done', 'failed', 'canceled', 'interrupted'].includes(value);
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const digest = value => crypto.createHash('sha256').update(String(value)).digest();
const equal = (left, right) => crypto.timingSafeEqual(digest(left), digest(right));
const fail = (message, code, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
function exact(value, fields) {
  if (!plain(value) || Object.keys(value).some(key => !fields.includes(key))) fail('聊天参数无效或含未允许字段', 'HUB_CHAT_INVALID');
}
function identifier(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > 160 || /[\u0000-\u001f]/u.test(value)) {
    fail('聊天字段无效：' + field, 'HUB_CHAT_INVALID');
  }
  return value;
}
function send(res, status, value) {
  if (res.destroyed) return;
  const body = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  res.end(body);
}
async function body(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) fail('请求必须使用 JSON', 'HUB_CONTENT_TYPE', 415);
  const raw = await new Promise((resolve, reject) => {
    const chunks = []; let size = 0, done = false;
    const failed = error => { if (!done) { done = true; chunks.length = 0; reject(error); } };
    req.on('data', chunk => {
      if (done) return;
      size += chunk.length;
      if (size > 65536) {
        failed(Object.assign(new Error('聊天请求过大'), { code: 'HUB_BODY_LIMIT', status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('aborted', () => failed(Object.assign(new Error('请求已中断，请核对原任务状态。'), { code: 'HUB_CHAT_UPLOAD_ABORTED', status: 400 })));
    req.on('error', failed);
  });
  let value;
  try { value = JSON.parse(raw.toString('utf8') || '{}'); }
  catch (_) { fail('JSON 格式不正确', 'HUB_CHAT_INVALID'); }
  if (!plain(value)) fail('请求必须是对象', 'HUB_CHAT_INVALID');
  return value;
}

function createHubChatPreview({ store, gateway } = {}) {
  if (!store || !gateway) throw Error('Hub chat requires the existing HubStore and ExternalGateway.');
  store.assertReady();
  const issuer = new URL(store.data.issuer).origin;
  const cookieName = issuer.startsWith('https:') ? '__Host-openbot_hub' : 'openbot_hub';
  const rates = new Map();

  function authenticate(req) {
    if (req.headers.origin !== undefined && req.headers.origin !== issuer) fail('请求来源不符', 'HUB_ORIGIN', 403);
    const authorization = req.headers.authorization;
    let token = '', cookie = true;
    if (authorization !== undefined) {
      if (typeof authorization !== 'string' || !/^Bearer [^\s]+$/.test(authorization)) fail('请登录 Hub', 'HUB_UNAUTHORIZED', 401);
      token = authorization.slice(7); cookie = false;
    } else {
      const values = String(req.headers.cookie || '').split(';').map(value => value.trim())
        .filter(value => value.startsWith(cookieName + '='));
      if (values.length !== 1) fail('请登录 Hub', 'HUB_UNAUTHORIZED', 401);
      token = values[0].slice(cookieName.length + 1);
    }
    const principal = store.authenticate(token);
    if (cookie && !['GET', 'HEAD'].includes(req.method) &&
        (req.headers.origin !== issuer || typeof req.headers['x-openbot-csrf'] !== 'string' ||
          !equal(req.headers['x-openbot-csrf'], store.csrf(token)))) {
      fail('请求来源或会话校验失败', 'HUB_CSRF', 403);
    }
    return principal;
  }
  function allowed(principal, botId) {
    if (!principal.bots.includes(botId)) fail('没有这个 Bot 的访问权限', 'HUB_FORBIDDEN', 403);
  }
  function primary(principal, required = true) {
    const value = primaryIdentity(gateway.runtime.state);
    if (!value.primaryBotId) {
      if (required) fail('请先设置可用的主 Bot', 'BOT_NOT_FOUND', 409);
      return value;
    }
    allowed(principal, value.primaryBotId);
    return value;
  }
  function availability(bot) {
    try {
      gateway.executor.ready?.();
      if (typeof gateway.executor.current !== 'function') throw Error('No existing model preflight.');
      gateway.executor.current(bot);
      return { available: true };
    } catch (_) {
      return { available: false, code: 'HUB_CHAT_MODEL_UNAVAILABLE', warning: '主 Bot 尚未配置可用的模型与 Harness，未启动任务。' };
    }
  }
  function requireAvailable(bot) {
    const value = availability(bot);
    if (!value.available) fail(value.warning, value.code, 409);
  }
  function bindingFor(principal, create = false) {
    const id = 'hub_' + digest(principal.user.id).toString('hex').slice(0, 48);
    const existing = gateway.bindings().find(binding => binding.id === id);
    if (!existing) {
      if (!create) return null;
      gateway.createBinding({ id, name: 'Hub account chat', channel: 'hub', allowedUsers: [principal.user.id],
        allowTextDelegation: false, allowBrowserDelegation: false });
    }
    const binding = gateway.binding(id);
    if (binding.channel !== 'hub' || binding.target.mode !== 'primary' || binding.allowedUsers.length !== 1 ||
        binding.allowedUsers[0] !== principal.user.id || binding.allowTextDelegation !== false || binding.allowBrowserDelegation !== false) {
      fail('聊天入口配置需要核查', 'HUB_CHAT_BINDING_UNSAFE', 503);
    }
    return binding;
  }
  function quota(principal, binding) {
    const busy = gateway.data.jobs.filter(job => job.bindingId === binding.id && job.userId === principal.user.id && !terminal(job.status));
    if (busy.length >= 3) fail('已有三项任务等待或执行，请先等待结果或停止原任务。', 'HUB_CHAT_BUSY', 429);
    const now = performance.now(), current = rates.get(principal.user.id);
    if (current && now - current.start < 60000 && current.count >= 10) fail('本分钟交办次数已达上限，请稍后再试。', 'HUB_CHAT_RATE_LIMIT', 429);
    if (!current || now - current.start >= 60000) rates.set(principal.user.id, { start: now, count: 1 });
    else current.count++;
    if (rates.size > 2000) for (const [id, value] of rates) if (now - value.start >= 60000) rates.delete(id);
  }
  function checkedRequest(binding, id, principal) {
    const result = gateway.get(binding, id, { userId: principal.user.id });
    allowed(principal, result.request.botId);
    return result;
  }

  return async function handle(req, res) {
    let url;
    try { url = new URL(req.url || '/', issuer); } catch (_) { return false; }
    if (url.pathname !== PREFIX && !url.pathname.startsWith(PREFIX + '/')) return false;
    try {
      let principal = authenticate(req);
      gateway.ready();
      const route = url.pathname.slice(PREFIX.length);
      const query = [...url.searchParams.keys()];
      if (query.some(key => key !== 'conversationId') || query.length > 1 || (query.length && route !== '/history')) {
        fail('聊天查询参数无效', 'HUB_CHAT_INVALID');
      }
      if (req.method === 'GET' && route === '/identity') {
        const value = primary(principal, false);
        const available = value.primaryBotId ? availability(gateway.runtime.state.bots.find(bot => bot.id === value.primaryBotId)) :
          { available: false, code: 'BOT_NOT_FOUND', warning: '请先设置可用的主 Bot' };
        send(res, 200, { ok: true, ...value, ...available }); return true;
      }
      if (req.method === 'GET' && route === '/history') {
        const conversationId = identifier(url.searchParams.get('conversationId') || 'main', 'conversationId');
        const value = primary(principal), binding = bindingFor(principal);
        send(res, 200, binding ? gateway.conversation(binding, { userId: principal.user.id, conversationId }) :
          { ok: true, conversationId, bot: value.primaryBot, turns: [] }); return true;
      }
      if (req.method === 'POST' && route === '/requests') {
        const input = await body(req);
        exact(input, ['requestId', 'conversationId', 'text']);
        identifier(input.requestId, 'requestId'); identifier(input.conversationId, 'conversationId');
        if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 6000 || input.text.includes('\u0000')) {
          fail('消息应为 1–6000 字符的文本', 'HUB_CHAT_INVALID');
        }
        // Authentication and scope can change while an upload is in progress.
        principal = authenticate(req);
        const value = primary(principal);
        let binding = bindingFor(principal);
        if (!binding) {
          requireAvailable(gateway.runtime.state.bots.find(bot => bot.id === value.primaryBotId));
          binding = bindingFor(principal, true);
        }
        const result = gateway.submit(binding, { ...input, userId: principal.user.id }, {
          beforeReceipt: job => {
            if (job.userId !== principal.user.id) fail('没有这个账号的任务', 'REQUEST_NOT_FOUND', 404);
            allowed(principal, job.botId);
          },
          beforeEnqueue: bot => { allowed(principal, bot.id); requireAvailable(bot); quota(principal, binding); }
        });
        allowed(principal, result.request.botId);
        send(res, 200, result); return true;
      }
      const match = route.match(/^\/requests\/([A-Za-z0-9_.:-]{1,160})(\/cancel)?$/);
      if (match && ((!match[2] && req.method === 'GET') || (match[2] && req.method === 'POST'))) {
        if (match[2]) { exact(await body(req), []); principal = authenticate(req); }
        const binding = bindingFor(principal);
        if (!binding) fail('没有这个账号的任务', 'REQUEST_NOT_FOUND', 404);
        const result = checkedRequest(binding, match[1], principal);
        send(res, 200, match[2] ? gateway.cancel(binding, match[1], { userId: principal.user.id }) : result); return true;
      }
      fail('没有这个聊天接口', 'HUB_CHAT_NOT_FOUND', 404);
    } catch (error) {
      const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
      send(res, status, { ok: false, code: /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code || '') ? error.code : 'HUB_CHAT_ERROR',
        message: status === 500 ? '聊天服务暂不可用，请核对原任务后再决定下一步。' : error.message });
      return true;
    }
  };
}

module.exports = { createHubChatPreview };
