'use strict';

// Hub 预览的文件只读面：设备会话鉴权，服务端持 Node 令牌代理列表与内容流。
// 手机端永远拿不到 Node 凭据；Range 头透传，音频/视频在手机上可以拖动。
// 内容不落盘、不改写——Hub 只是带鉴权的管道，格式与路径守卫都在 Node 侧。
const { Readable } = require('stream');

const PREFIX = '/api/hub/files';
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const digest = value => require('crypto').createHash('sha256').update(String(value)).digest();
const equal = (left, right) => require('crypto').timingSafeEqual(digest(left), digest(right));
const fail = (message, code, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
function send(res, status, value) {
  if (res.destroyed) return;
  const body = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  res.end(body);
}

function createHubFilesPreview({ store, gateway, fetchImpl } = {}) {
  if (!store || !gateway) throw Error('Hub files requires the existing HubStore and ExternalGateway.');
  store.assertReady();
  const issuer = new URL(store.data.issuer).origin;
  const cookieName = issuer.startsWith('https:') ? '__Host-openbot_hub' : 'openbot_hub';
  const doGet = fetchImpl || ((url, options) => fetch(url, options));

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
    return store.authenticate(token);
  }
  function allowed(principal, botId) {
    if (!principal.bots.includes(botId)) fail('没有这个 Bot 的访问权限', 'HUB_FORBIDDEN', 403);
  }
  function nodeTarget() {
    const node = store.data && store.data.node;
    if (!node || typeof node.url !== 'string' || typeof node.token !== 'string') {
      fail('节点连接尚未配置', 'HUB_FILES_NODE_MISSING', 503);
    }
    return node;
  }
  async function nodeList(node, botId) {
    const res = await doGet(node.url + '/api/v1/bots/' + encodeURIComponent(botId) + '/files',
      { headers: { Authorization: 'Bearer ' + node.token } });
    if (!res.ok) fail('节点文件列表没有取到（' + res.status + '）', 'HUB_FILES_UPSTREAM', 502);
    const body = await res.json();
    if (!plain(body) || body.ok !== true || !Array.isArray(body.files)) fail('节点文件列表格式不对', 'HUB_FILES_UPSTREAM', 502);
    return body;
  }
  function field(value, label, max) {
    if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/u.test(value)) {
      fail('文件参数无效：' + label, 'HUB_FILES_INVALID');
    }
    return value;
  }

  return async function handle(req, res) {
    let url;
    try { url = new URL(req.url || '/', issuer); } catch (_) { return false; }
    if (url.pathname !== PREFIX && !url.pathname.startsWith(PREFIX + '/')) return false;
    try {
      if (req.method !== 'GET') fail('文件接口只读', 'HUB_FILES_METHOD', 405);
      const principal = authenticate(req);
      gateway.ready();
      const route = url.pathname.slice(PREFIX.length);

      if (route === '' || route === '/') {
        if ([...url.searchParams.keys()].length) fail('文件列表不接受查询参数', 'HUB_FILES_INVALID');
        const state = gateway.runtime.state;
        const node = nodeTarget();
        // 各 bot 并行取；单个 bot 的上游错误只记到它自己名下，不拖垮整份列表。
        const bots = await Promise.all(principal.bots.map(async (botId) => {
          const bot = state.bots.find(b => b && b.id === botId);
          if (!bot) return null;
          try {
            const listed = await nodeList(node, botId);
            return { id: botId, name: bot.name, files: listed.files };
          } catch (error) {
            return { id: botId, name: bot.name, files: [],
              error: /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code || '') ? error.code : 'HUB_FILES_UPSTREAM' };
          }
        }));
        send(res, 200, { ok: true, bots: bots.filter(Boolean) });
        return true;
      }

      if (route === '/content') {
        const keys = [...url.searchParams.keys()].sort();
        if (keys.join(',') !== 'botId,name') fail('文件内容查询参数无效', 'HUB_FILES_INVALID');
        const botId = field(url.searchParams.get('botId'), 'botId', 64);
        const name = field(url.searchParams.get('name'), 'name', 200);
        allowed(principal, botId);
        const node = nodeTarget();
        const upstreamHeaders = { Authorization: 'Bearer ' + node.token };
        if (req.headers.range) upstreamHeaders.Range = String(req.headers.range).slice(0, 200);
        const upstream = await doGet(node.url + '/api/v1/bots/' + encodeURIComponent(botId) + '/files/' + encodeURIComponent(name),
          { headers: upstreamHeaders });
        if (upstream.status !== 200 && upstream.status !== 206) {
          if (upstream.status === 404) fail('空间里没有这个文件', 'HUB_FILES_NOT_FOUND', 404);
          if (upstream.status === 416) fail('请求的范围不对', 'HUB_FILES_RANGE', 416);
          fail('节点文件内容没有取到（' + upstream.status + '）', 'HUB_FILES_UPSTREAM', 502);
        }
        const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
        for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-security-policy']) {
          const value = upstream.headers.get(key);
          if (value) headers[key] = value;
        }
        // 双保险：即使 Node 侧漏发，Hub 也不给 HTML/SVG 内容脚本执行权。
        if ((headers['content-type'] || '').startsWith('text/html') || headers['content-type'] === 'image/svg+xml') {
          headers['content-security-policy'] = headers['content-security-policy'] || "default-src 'none'; style-src 'unsafe-inline'";
        }
        res.writeHead(upstream.status, headers);
        if (!upstream.body) { res.end(); return true; }
        Readable.fromWeb(upstream.body).on('error', () => res.destroy()).pipe(res);
        return true;
      }

      fail('没有这个文件接口', 'HUB_FILES_NOT_FOUND', 404);
    } catch (error) {
      const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
      send(res, status, { ok: false, code: /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code || '') ? error.code : 'HUB_FILES_ERROR',
        message: status === 500 ? '文件服务暂不可用，请稍后再试。' : error.message });
      return true;
    }
  };
}

module.exports = { createHubFilesPreview };
