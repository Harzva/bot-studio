'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { validBotId } = require('./persistence');
const SCHEME = 'openbot-dsh';
const FILES = Object.freeze({
  '/index.html': 'text/html; charset=utf-8', '/hub-shell.css': 'text/css; charset=utf-8',
  '/hub-bootstrap.js': 'text/javascript; charset=utf-8', '/hub-client.js': 'text/javascript; charset=utf-8',
  '/react-runtime.js': 'text/javascript; charset=utf-8'
});
const fail = (code, message) => Object.assign(new Error(message), { code });
const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin' };
function json(value, status = 200) { return Response.json(value, { status, headers: HEADERS }); }

// Opaque view capabilities bind the native upstream UI to one host-owned Bot.
// Neither request payloads nor the upstream installer select a profile/home.
function createDshHubProtocol({ service, assetsDir = path.join(__dirname, '..', 'renderer', 'dsh-hub'),
  assertOpen = () => {}, now = Date.now, lifetimeMs = 30 * 60 * 1000 } = {}) {
  if (!service || typeof service.request !== 'function' || !path.isAbsolute(assetsDir) ||
      typeof assertOpen !== 'function') throw fail('DSH_HUB_HOST', 'DSH Hub protocol needs a bound host.');
  const views = new Map();
  function drop(token) { const item = views.get(token); if (!item) return false; views.delete(token); item.controller.abort(); return true; }
  function current(token) {
    assertOpen();
    const item = views.get(token);
    if (!item || now() >= item.expires || item.controller.signal.aborted || item.isCurrent() !== true) {
      drop(token); throw fail('DSH_HUB_VIEW_EXPIRED', '插件视图已关闭或目标已变化，请重新打开。');
    }
    return item;
  }
  async function body(request) {
    if (!String(request.headers.get('content-type') || '').startsWith('application/json') ||
        Number(request.headers.get('content-length')) > 16384) throw fail('DSH_HUB_INVALID', '插件请求格式无效。');
    const chunks = []; let length = 0;
    if (request.body) for await (const chunk of request.body) {
      length += chunk.byteLength;
      if (length > 16384) throw fail('DSH_HUB_INVALID', '插件请求超过大小限制。');
      chunks.push(Buffer.from(chunk));
    }
    let value;
    try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {}
    if (!value || Object.getPrototypeOf(value) !== Object.prototype) throw fail('DSH_HUB_INVALID', '插件请求格式无效。');
    return value;
  }
  const allowed = (value, keys) => {
    if (Object.keys(value).some(key => !keys.includes(key))) throw fail('DSH_HUB_INVALID', '插件请求包含未知字段。');
    return value;
  };
  return Object.freeze({
    open({ botId, ownerId, isCurrent, approve, guard } = {}) {
      assertOpen();
      if (!validBotId(botId) || !Number.isSafeInteger(ownerId) || typeof isCurrent !== 'function' || isCurrent() !== true) {
        throw fail('DSH_HUB_SCOPE', '插件视图缺少可信 Bot 身份。');
      }
      for (const [key, item] of views) if (item.ownerId === ownerId || now() >= item.expires) drop(key);
      const token = randomBytes(24).toString('hex');
      views.set(token, { botId, ownerId, isCurrent, approve, guard, controller: new AbortController(), expires: now() + lifetimeMs });
      return { botId, url: `${SCHEME}://${token}/index.html` };
    },
    close(ownerId, url) {
      let token; try { const u = new URL(url); if (u.protocol !== SCHEME + ':') return false; token = u.hostname; } catch (_) { return false; }
      return views.get(token)?.ownerId === ownerId ? drop(token) : false;
    },
    closeOwner(ownerId) { for (const [key, item] of views) if (item.ownerId === ownerId) drop(key); },
    dispose() { for (const key of views.keys()) drop(key); },
    async handle(request) {
      try {
        const url = new URL(request.url);
        if (url.protocol !== SCHEME + ':' || !/^[a-f0-9]{48}$/.test(url.hostname) || url.username || url.password || url.port || url.hash) {
          return json({ error: 'Unknown plugin view' }, 404);
        }
        const item = current(url.hostname);
        const expectedOrigin = `${SCHEME}://${url.hostname}`;
        const origin = request.headers.get('origin'), site = request.headers.get('sec-fetch-site');
        if (origin && origin !== expectedOrigin || site === 'cross-site') return json({ error: 'Cross-origin request denied' }, 403);
        const pathname = url.pathname === '/' ? '/index.html' : url.pathname;
        if (FILES[pathname] && request.method === 'GET') {
          if ([...url.searchParams.keys()].some(key => key !== 'lang')) return json({ error: 'Invalid view arguments' }, 400);
          const bytes = fs.readFileSync(path.join(assetsDir, pathname.slice(1)));
          current(url.hostname);
          return new Response(bytes, { headers: { ...HEADERS, 'content-type': FILES[pathname] } });
        }
        if (!pathname.startsWith('/api/dsh-fish/')) return json({ error: 'Unknown route' }, 404);
        let method, args = {};
        const query = Object.fromEntries(url.searchParams);
        if (url.searchParams.size !== Object.keys(query).length) throw fail('DSH_HUB_INVALID', '插件请求含重复字段。');
        if (request.method === 'GET') {
          if (pathname === '/api/dsh-fish/state') { allowed(query, []); method = 'state'; }
          else if (pathname === '/api/dsh-fish/catalog') { allowed(query, ['q', 'kind', 'locale']); method = 'catalog'; args = { ...query }; }
          else if (pathname === '/api/dsh-fish/detail') { allowed(query, ['artifactId', 'locale']); method = 'detail'; args = query; }
          else return json({ error: 'Unknown route' }, 404);
        } else if (request.method === 'POST') {
          allowed(query, []);
          const input = await body(request);
          if (pathname === '/api/dsh-fish/install') {
            allowed(input, ['artifactId', 'allowBuildScripts']);
            // The native UI sends true unconditionally. It is never an approval.
            method = 'install'; args = { artifactId: input.artifactId };
          } else if (pathname === '/api/dsh-fish/remove') {
            allowed(input, ['artifactId']); method = 'remove'; args = input;
          } else if (pathname.startsWith('/api/dsh-fish/account/')) {
            return json({ code: 'DSH_HUB_ACCOUNT_UNAVAILABLE', error: '当前使用匿名插件目录，无需登录；账户操作尚未接入。' }, 409);
          } else return json({ error: 'Unknown route' }, 404);
        } else return json({ error: 'Method not allowed' }, 405);
        const response = await service.request(item.botId, method, args, {
          signal: AbortSignal.any([item.controller.signal, request.signal]),
          guard: async () => { current(url.hostname); await item.guard?.(); current(url.hostname); },
          approve: item.approve
        });
        current(url.hostname);
        return json(response);
      } catch (error) {
        const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,80}$/.test(error.code) ? error.code : 'DSH_HUB_FAILED';
        const status = /SCOPE|EXPIRED|DENIED|APPROVAL/.test(code) ? 403 : /BUSY|STALE/.test(code) ? 409 : /INVALID/.test(code) ? 400 : 500;
        return json({ error: /^DSH_HUB_|^PLUGIN_|^STALE_REVISION$/.test(code) ? String(error.message).slice(0, 500) : '插件操作未完成，请核对后重试。', code }, status);
      }
    }
  });
}

module.exports = { SCHEME, createDshHubProtocol };
