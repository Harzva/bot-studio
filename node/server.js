/**
 * OpenBot Node 的 HTTP 接口。
 *
 * 设计口径：
 * - 只有 `/api/v1/ping` 不需要令牌（用来确认「这是个 OpenBot 节点」），其余全部要 Bearer 令牌。
 * - 令牌比较用定长摘要 + timingSafeEqual；令牌不写进 URL、不写进响应、不写日志。
 * - 默认只监听 127.0.0.1。要让 Tailscale 上的设备连进来，显式传 `--host 0.0.0.0`，
 *   并配合安全组/防火墙只放行 Tailscale 网段——代码不替用户做这个决定。
 * - 请求体上限 2MB，超了直接 413；读写都是同步的，节点不是高并发服务，胜在简单可审计。
 */
'use strict';

const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const fleet = require('../src/fleet');
const fileViewer = require('../src/file-viewer');
const { NodeRuntime, VERSION } = require('./runtime');
const { primaryIdentity } = require('../src/primary-identity');

const MAX_BODY = 2 * 1024 * 1024;
const PING = '/api/v1/ping';

function digest(s) {
  return crypto.createHash('sha256').update(String(s)).digest();
}

function sameToken(a, b) {
  if (!a || !b) return false;
  try { return crypto.timingSafeEqual(digest(a), digest(b)); } catch (e) { return false; }
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function html(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY) {
        done = true;
        reject(Object.assign(new Error('请求体超过 2MB'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('aborted', () => {
      if (!done) { done = true; reject(Object.assign(new Error('请求已中断'), { status: 400 })); }
    });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

function parseJsonBody(buf) {
  if (!buf || !buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch (e) {
    throw Object.assign(new Error('请求体不是有效的 JSON'), { status: 400 });
  }
}

/** 固定窗口限流：够挡住误用和手滑循环，不假装是抗攻击方案 */
function makeLimiter(perMinute) {
  const hits = new Map();
  return (ip) => {
    if (!perMinute) return true;
    const now = Date.now();
    const rec = hits.get(ip);
    if (!rec || now >= rec.reset) {
      hits.set(ip, { count: 1, reset: now + 60000 });
      if (hits.size > 5000) hits.clear();
      return true;
    }
    rec.count += 1;
    return rec.count <= perMinute;
  };
}

function tokenFrom(req) {
  const auth = String(req.headers.authorization || '');
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  return String(req.headers['x-openbot-token'] || '').trim();
}

function appConnectionError(error) {
  const groups = [
    [403, '应用授权管理需要在可信桌面所有者入口完成', ['BROKER_OWNER_REQUIRED']],
    [503, '应用授权代理暂不可用', ['BROKER_CONFIGURATION', 'BROKER_UNAVAILABLE', 'BROKER_FAULT', 'BROKER_CLOSED', 'BROKER_TIMEOUT']],
    [403, '此 Bot 尚未获准执行应用操作', ['BROKER_DENIED']],
    [503, '应用授权服务暂不可用，请核对节点配置和存储状态', ['AUTH_NOT_CONFIGURED', 'AUTH_STORE_UNAVAILABLE', 'AUTH_STORE_INVALID',
      'AUTH_SERVICE_CLOSED', 'APP_CONNECTIONS_UNAVAILABLE', 'AUDIT_RECORD_MISSING']],
    [403, '此应用操作尚未获得授权', ['APP_ACTION_DENIED', 'PROVIDER_DENIED']],
    [404, '没有找到对应的应用连接或授权记录', ['BOT_NOT_FOUND', 'CONNECTION_NOT_FOUND', 'AUTHORIZATION_NOT_FOUND']],
    [409, '应用授权状态已变化，请重新核对', ['OAUTH_NOT_CONFIGURED', 'AUTH_RECONNECT_REQUIRED', 'AUTHORIZATION_EXPIRED', 'ABORT_ERR']],
    [429, '应用授权记录或并发容量已满，请先核对并处理现有记录', ['AUDIT_CAPACITY', 'CONNECTION_CAPACITY', 'GRANT_CAPACITY', 'AUTHORIZATION_CAPACITY', 'APP_CALL_CAPACITY']],
    [400, '应用授权请求未完成，请核对参数和授权状态', ['INVALID_PROVIDER', 'INVALID_CREDENTIAL', 'INVALID_ACTION', 'INVALID_PARAMS', 'INVALID_AUDIT_RANGE']],
    [502, '应用服务未返回可确认的结果', ['PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE', 'PROVIDER_INVALID_RESPONSE', 'CONNECTION_VERIFY_FAILED',
      'AUTHORIZATION_BEGIN_FAILED', 'AUTHORIZATION_POLL_FAILED', 'APP_CALL_FAILED']]
  ];
  const match = groups.find(group => group[2].includes(error?.code));
  return match ? { status: match[0], body: { ok: false, code: error.code, message: match[1] } }
    : { status: 503, body: { ok: false, code: 'APP_CONNECTIONS_FAILED', message: '应用授权服务未完成本次请求' } };
}

function createNodeServer(opts) {
  const o = opts || {};
  const log = o.log || (() => {});
  const runtime = o.runtime || new NodeRuntime({
    home: o.home,
    log,
    startChannels: o.startChannels,
    device: o.device,
    keysPassphrase: o.keysPassphrase
  });
  const allow = makeLimiter(o.rateLimit === undefined ? 240 : o.rateLimit);
  const token = o.token || runtime.token;
  if (o.execution) runtime.enableExecution(o.execution === true ? {} : o.execution);
  if (o.integrations) runtime.enableIntegrations(o.integrations === true ? {} : o.integrations);
  let closing = false, closePromise;
  const handlers = new Set();
  const requests = new Set();
  async function requestBody(req) {
    const body = await readBody(req);
    // A body may arrive after shutdown began. Never start a new mutation then.
    if (closing) throw Object.assign(new Error('节点正在停止'), { status: 503, code: 'NODE_CLOSING' });
    return body;
  }

  const server = http.createServer((req, res) => {
    const pending = handle(req, res);
    handlers.add(pending); requests.add(req);
    pending.finally(() => { handlers.delete(pending); requests.delete(req); }).catch(() => {});
  });
  async function handle(req, res) {
    if (closing) { json(res, 503, { ok: false, code: 'NODE_CLOSING', message: '节点正在停止' }); return; }
    const ip = (req.socket && req.socket.remoteAddress) || 'local';
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://node').pathname;
    } catch (e) {
      json(res, 400, { ok: false, message: '请求地址不合法' });
      return;
    }

    if (req.method === 'GET' && pathname === '/') {
      html(res, 200,
        '<!doctype html><meta charset="utf-8"><title>Bot Studio Node</title>' +
        '<body style="font:15px/1.7 -apple-system,sans-serif;background:#0b0b0d;color:#e8e8ea;padding:40px">' +
        '<h1 style="font-size:20px">Bot Studio Node 正在运行</h1>' +
        '<p style="color:#9a9aa2">这是一个自托管的 Bot Studio 节点。桌面端在「设置 → 云上节点」里填入地址与访问令牌即可接入。</p>' +
        '<p style="color:#9a9aa2">接口需要令牌；健康检查：<code>GET /api/v1/health</code></p></body>');
      return;
    }

    if (!allow(ip)) {
      json(res, 429, { ok: false, message: '请求太频繁，稍后再试' });
      return;
    }

    if (pathname === PING && req.method === 'GET') {
      json(res, 200, {
        ok: true,
        app: 'OpenBot Node',
        version: VERSION,
        appVersion: typeof runtime.runtimeDescriptor === 'function' ? runtime.runtimeDescriptor().appVersion : require('../package.json').version,
        name: runtime.name,
        auth: 'bearer'
      });
      return;
    }

    if (!pathname.startsWith('/api/v1/')) {
      json(res, 404, { ok: false, message: '没有这个接口' });
      return;
    }

    const given = tokenFrom(req);
    const master = sameToken(given, token);

    try {
      // This is the owner administration surface. Model callers use the
      // executing Bot's trusted tool context, never this act-as API or a key token.
      if (pathname === '/api/v1/app-connections' || pathname.startsWith('/api/v1/app-connections/')) {
        if (!master) { json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '此操作需要节点管理凭据' }); return; }
        const connections = runtime.connections;
        if (!connections) { json(res, 503, { ok: false, code: 'APP_CONNECTIONS_UNAVAILABLE', message: '应用授权服务尚未启用' }); return; }
        const route = pathname.slice('/api/v1/app-connections'.length).replace(/^\//, '');
        try {
          if (req.method === 'GET' && route === '') { json(res, 200, connections.status()); return; }
          if (req.method === 'GET' && route === 'audit') { json(res, 200, connections.audit()); return; }
          const routes = {
            authorize: ['beginAuthorization', ['providerId', 'label']],
            poll: ['pollAuthorization', ['authorizationId']],
            token: ['importConnection', ['providerId', 'accessToken', 'label']],
            grant: ['grant', ['connectionId', 'botId', 'actions']],
            revoke: ['revokeGrant', ['connectionId', 'botId']],
            disconnect: ['disconnect', ['connectionId']],
            cancel: ['cancelAuthorization', ['authorizationId']],
            'audit-prune': ['pruneAudit', ['throughId']],
            call: ['call', ['botId', 'connectionId', 'action', 'params', 'requestId']]
          };
          if (req.method !== 'POST' || !Object.hasOwn(routes, route)) {
            json(res, 404, { ok: false, code: 'NOT_FOUND', message: '没有这个应用授权接口' }); return;
          }
          const [method, fields] = routes[route];
          const body = parseJsonBody(await requestBody(req));
          if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) {
            json(res, 400, { ok: false, code: 'APP_INVALID_REQUEST', message: '应用授权请求包含无效参数' }); return;
          }
          if (typeof connections[method] !== 'function') throw Object.assign(new Error(), { code: 'APP_CONNECTIONS_UNAVAILABLE' });
          json(res, 200, await connections[method](route === 'call' ? { ...body, actor: 'owner' } : body));
        } catch (error) {
          // Do not reflect provider errors, URLs, tokens or unexpected exception
          // text through this credential-handling HTTP surface or the outer log.
          if (error?.status && !error.code) {
            json(res, [400, 413, 503].includes(error.status) ? error.status : 400,
              { ok: false, code: 'APP_INVALID_REQUEST', message: '应用授权请求未被接受' });
          } else {
            const failure = appConnectionError(error); json(res, failure.status, failure.body);
          }
        }
        return;
      }
      // Each external ingress gets a dedicated credential and a Bot target;
      // it cannot use this credential for Node administration or browser control.
      if (pathname.startsWith('/api/v1/integrations/')) {
        const gateway = runtime.integrations;
        if (!gateway) { json(res, 503, { ok: false, code: 'INTEGRATIONS_DISABLED', message: '请显式启用外部接入服务' }); return; }
        const route = pathname.slice('/api/v1/integrations/'.length);
        if (route === 'bindings' || /^bindings\/[^/]+\/revoke$/.test(route)) {
          if (!master) { json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '此操作需要节点管理凭据' }); return; }
          if (route === 'bindings' && req.method === 'GET') { json(res, 200, { ok: true, integrations: gateway.bindings() }); return; }
          if (route === 'bindings' && req.method === 'POST') { json(res, 201, gateway.createBinding(parseJsonBody(await requestBody(req)))); return; }
          if (req.method === 'POST' && route.endsWith('/revoke')) { json(res, 200, gateway.revoke(decodeURIComponent(route.split('/')[1]))); return; }
        } else {
          const binding = gateway.authenticate(given);
          if (route === 'identity' && req.method === 'GET') { json(res, 200, gateway.identity(binding)); return; }
          if (route === 'requests' && req.method === 'POST') { json(res, 200, gateway.submit(binding, parseJsonBody(await requestBody(req)))); return; }
          if (/^requests\/[^/]+$/.test(route) && req.method === 'GET') { json(res, 200, gateway.get(binding, decodeURIComponent(route.split('/')[1]))); return; }
          if (/^requests\/[^/]+\/cancel$/.test(route) && req.method === 'POST') { json(res, 200, gateway.cancel(binding, decodeURIComponent(route.split('/')[1]))); return; }
        }
        json(res, 404, { ok: false, code: 'NOT_FOUND', message: '没有这个接入接口' }); return;
      }
      /* Node-owned model and browser execution. Never accept API credentials. */
      if (pathname.startsWith('/api/v1/execution/')) {
        if (!master) { json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '令牌不对' }); return; }
        if (!runtime.execution) {
          json(res, 503, { ok: false, available: false, code: 'EXECUTION_UNAVAILABLE', message: '节点执行能力尚未显式开启' }); return;
        }
        const execution = runtime.execution;
        const route = pathname.slice('/api/v1/execution/'.length);
        const query = new URL(req.url, 'http://node').searchParams;
        let result;
        if (req.method === 'GET' && route === 'describe') result = execution.describe();
        else if (req.method === 'GET' && route === 'audit') result = execution.audit({ botId: query.get('botId') || '', limit: query.get('limit') });
        else if (req.method === 'GET' && route === 'events') result = execution.poll(query.get('after') || 0);
        else if (req.method === 'GET' && route === 'tasks') result = execution.tasks();
        else if (req.method === 'GET' && /^tasks\/[^/]+$/.test(route)) result = execution.task(decodeURIComponent(route.split('/')[1]));
        else if (req.method === 'GET' && /^delegated-read\/[a-f0-9]{64}$/.test(route)) result = await execution.delegatedReadQuery(route.slice('delegated-read/'.length), { callerAccountId: query.get('accountId') || undefined, callerVaultId: query.get('vaultId') || undefined });
        else if (req.method === 'GET' && route === 'screens') { execution.ready(); result = { ok: true, screens: execution.screenList() }; }
        else if (req.method === 'POST') {
          const body = parseJsonBody(await requestBody(req));
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw Object.assign(new Error('请求体必须为对象'), { status: 400 });
          if (route === 'session/open') result = execution.openSession(body);
          else if (route === 'session/heartbeat') result = execution.heartbeat(body);
          else if (route === 'session/close') result = execution.closeSession(body);
          else if (route === 'group-chat/turn') {
            const controller = new AbortController();
            const abort = () => controller.abort();
            res.once('close', abort);
            try { result = await execution.groupChats.run(body, controller.signal); }
            finally { res.removeListener('close', abort); }
          }
          else if (route === 'group-chat/cancel') result = execution.groupChats.cancel(body);
          else if (route === 'delegated-read') result = await execution.delegatedReadAccept(body);
          else if (route === 'tasks') result = execution.submit(body);
          else if (/^tasks\/[^/]+\/cancel$/.test(route)) result = execution.cancel(decodeURIComponent(route.split('/')[1]), body);
          else if (/^tasks\/[^/]+\/artifacts\/[^/]+$/.test(route)) {
            const parts = route.split('/');
            result = execution.taskArtifact(decodeURIComponent(parts[1]), decodeURIComponent(parts[3]), body);
          }
          else if (route === 'approvals') result = execution.decide(body);
          else if (/^screens\/[^/]+\/(status|capture|preview|control|input|open|close|launch|permission|files|file-read|file-write|browser-state|browser-command|browser-upload|browser-download)$/.test(route)) {
            const parts = route.split('/'); result = await execution.screen(decodeURIComponent(parts[1]), parts[2], body);
          }
        }
        if (result === undefined) { json(res, 404, { ok: false, code: 'NOT_FOUND', message: '没有这个执行接口' }); return; }
        json(res, 200, result); return;
      }
      /* ---------- 健康与机器人（只读） ---------- */
      if (pathname === '/api/v1/health' && req.method === 'GET') {
        if (!master) { json(res, 401, { ok: false, message: '令牌不对' }); return; }
        json(res, 200, { ok: true, ...runtime.info() });
        return;
      }

      if (pathname === '/api/v1/bots' && req.method === 'GET') {
        if (!master) { json(res, 401, { ok: false, message: '令牌不对' }); return; }
        const primary = primaryIdentity(runtime.state);
        const bots = runtime.state.bots.map((b) => ({
          id: b.id,
          name: b.name,
          isPrimary: primary.primaryBotId !== null && b.id === primary.primaryBotId,
          model: b.model || '',
          agent: b.agent ? b.agent.name || b.agent.id : '',
          persona: String(b.persona || '').slice(0, 120),
          messages: Array.isArray(b.messages) ? b.messages.length : 0,
          files: Array.isArray(b.files) ? b.files.length : 0,
          skills: Array.isArray(b.skills) ? b.skills.length : 0,
          channels: Object.keys(b.channels || {}).filter((k) => b.channels[k] && b.channels[k].connected)
        }));
        json(res, 200, { ok: true, ...primary, bots, vault: runtime.vaultInfo() });
        return;
      }

      /* ---------- Bot 空间文件（只读：列表 + 流式内容，供移动端预览） ---------- */
      const botFiles = pathname.match(/^\/api\/v1\/bots\/([^/]+)\/files(\/.*)?$/);
      if (botFiles && (req.method === 'GET' || req.method === 'HEAD')) {
        if (!master) { json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '令牌不对' }); return; }
        const botId = decodeURIComponent(botFiles[1]);
        const bot = runtime.state.bots.find((b) => b && b.id === botId);
        if (!bot) { json(res, 404, { ok: false, code: 'NOT_FOUND', message: '没有这个机器人' }); return; }
        if (!botFiles[2]) {
          const entries = (Array.isArray(bot.files) ? bot.files : []).filter((f) => f && f.name).map((f) => {
            const info = fileViewer.sniffKind(f.name);
            let size = Number.isFinite(f.size) ? f.size : null;
            let onDisk = false;
            try {
              const resolved = fileViewer.resolveSpaceFile(runtime.store, botId, f.name);
              size = resolved.size; onDisk = true;
            } catch (e) { /* 元数据在、盘上没有（如 UI 里新建的空文件） */ }
            return { name: f.name, kind: info.kind, ext: info.ext, mime: info.mime,
              size, onDisk, media: !['markdown', 'html', 'text'].includes(info.kind),
              taskId: f.taskId || null, ts: f.ts || null };
          });
          // 移动端按「新在前」读最顺；没有时间戳的排最后，同类之间保持元数据顺序。
          entries.sort((a, b) => (b.ts || 0) - (a.ts || 0));
          json(res, 200, { ok: true, botId, botName: bot.name, files: entries });
          return;
        }
        const name = decodeURIComponent(botFiles[2].slice(1));
        // openSpaceFile：lstat 校验 + O_NOFOLLOW 打开 + fstat/lstat inode 钉住，
        // stat 与读取之间被换成符号链接/别的文件都会被拒（与桌面查看器同一套守卫）。
        let pinned;
        try { pinned = fileViewer.openSpaceFile(runtime.store, botId, name); }
        catch (e) {
          if (e && e.code === 'ENOENT') { json(res, 404, { ok: false, code: 'NOT_FOUND', message: '空间里没有这个文件' }); return; }
          throw Object.assign(new Error('文件路径不合法'), { status: 400 });
        }
        const resolved = { size: pinned.size, mime: pinned.mime };
        const headers = {
          'Content-Type': pinned.mime,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Accept-Ranges': 'bytes'
        };
        // HTML/SVG 即便是被授权方直接打开也不该拿到脚本执行权（查看器本来就用沙箱/图片方式渲染）。
        if (pinned.mime.startsWith('text/html') || pinned.mime === 'image/svg+xml') {
          headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'";
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { ...headers, 'Content-Length': String(resolved.size) });
          res.end();
          fs.closeSync(pinned.fd);
          return;
        }
        const range = String(req.headers.range || '');
        const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
        if (match && (match[1] !== '' || match[2] !== '')) {
          let start; let end;
          if (match[1] === '') { start = Math.max(0, resolved.size - parseInt(match[2], 10)); end = resolved.size - 1; }
          else { start = parseInt(match[1], 10); end = match[2] === '' ? resolved.size - 1 : parseInt(match[2], 10); }
          if (!Number.isSafeInteger(start) || start < 0 || start >= resolved.size || end < start) {
            fs.closeSync(pinned.fd);
            res.writeHead(416, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Range': 'bytes */' + resolved.size,
              'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
            res.end(JSON.stringify({ ok: false, code: 'RANGE_INVALID', message: '范围不对' }));
            return;
          }
          end = Math.min(end, resolved.size - 1);
          res.writeHead(206, { ...headers, 'Content-Range': 'bytes ' + start + '-' + end + '/' + resolved.size,
            'Content-Length': String(end - start + 1) });
          fs.createReadStream(pinned.filePath, { fd: pinned.fd, start, end, autoClose: true }).on('error', () => res.destroy()).pipe(res);
          return;
        }
        res.writeHead(200, { ...headers, 'Content-Length': String(resolved.size) });
        fs.createReadStream(pinned.filePath, { fd: pinned.fd, autoClose: true }).on('error', () => res.destroy()).pipe(res);
        return;
      }

      /* ---------- 配置包 ---------- */
      if (pathname === '/api/v1/fleet' && req.method === 'GET') {
        if (!master) { json(res, 401, { ok: false, message: '令牌不对' }); return; }
        const mode = new URL(req.url, 'http://node').searchParams.get('mode') === 'full' ? 'full' : 'config';
        const bundle = fleet.exportBundle(runtime.state, {
          mode,
          device: runtime.device,
          appVersion: String(o.appVersion || '')
        });
        json(res, 200, { ok: true, bundle });
        return;
      }

      if (pathname === '/api/v1/fleet' && req.method === 'POST') {
        if (!master) { json(res, 401, { ok: false, message: '令牌不对' }); return; }
        const body = parseJsonBody(await requestBody(req));
        const result = fleet.importBundle(body.bundle, runtime.state, { strategy: body.strategy });
        if (!result.ok) { json(res, 400, { ok: false, message: result.message }); return; }
        const saved = runtime.replaceState(result.state);
        if (!saved.ok) { json(res, 500, { ok: false, message: saved.message }); return; }
        log('fleet import · ' + JSON.stringify(result.report));
        json(res, 200, { ok: true, report: result.report });
        return;
      }

      /* ---------- 共享仓库 ---------- */
      if (pathname === '/api/v1/vault' && req.method === 'GET') {
        if (!master) { json(res, 401, { ok: false, message: '令牌不对' }); return; }
        json(res, 200, { ok: true, info: runtime.vaultInfo(), files: runtime.vault.list() });
        return;
      }

      if (pathname.startsWith('/api/v1/vault/')) {
        if (!master) { json(res, 401, { ok: false, message: '令牌不对' }); return; }
        const name = decodeURIComponent(pathname.slice('/api/v1/vault/'.length));
        if (req.method === 'GET') {
          const file = runtime.vault.read(name);
          if (!file) { json(res, 404, { ok: false, message: '共享仓库里没有这个文件' }); return; }
          json(res, 200, { ok: true, ...file });
          return;
        }
        if (req.method === 'PUT') {
          const body = parseJsonBody(await requestBody(req));
          const written = runtime.vault.write(name, body.content, { device: body.device });
          json(res, written.ok ? 200 : 400, written);
          return;
        }
        if (req.method === 'DELETE') {
          const removed = runtime.vault.remove(name);
          json(res, removed.ok ? 200 : 404, removed);
          return;
        }
      }

      /* ---------- 凭据网关 ---------- */
      if (pathname === '/api/v1/keys' && req.method === 'GET') {
        if (!master) { json(res, 401, { ok: false, message: '令牌不对' }); return; }
        json(res, 200, {
          ok: true,
          unlocked: runtime.keys.ready,
          entries: runtime.keys.list(),
          agents: runtime.keys.listAgents(),
          hint: runtime.keys.ready ? '' : '节点启动时没有设置 BOTSTUDIO_KEYS_PASSPHRASE 或 OPENBOT_KEYS_PASSPHRASE，凭据网关处于关闭状态'
        });
        return;
      }

      if (pathname.startsWith('/api/v1/keys/')) {
        const rest = pathname.slice('/api/v1/keys/'.length);
        const parts = rest.split('/').map((p) => decodeURIComponent(p));
        const name = parts[0];
        if (parts[1] === 'value' && req.method === 'GET') {
          // 主令牌或作用域令牌都能取，但作用域令牌只能取自己 allow 里的名字
          if (!master && !runtime.keys.authorize(given, name)) {
            json(res, 401, { ok: false, message: '这个令牌没有读取「' + name + '」的权限' });
            return;
          }
          const got = runtime.keys.get(name);
          if (!got.ok) { json(res, got.message.indexOf('主口令') >= 0 ? 409 : 404, got); return; }
          const who = master ? 'master' : (runtime.keys.agentLabel(given) || 'agent');
          log('keys read · ' + name + ' · ' + who + ' · ' + ip);
          json(res, 200, got);
          return;
        }
        if (!master) { json(res, 401, { ok: false, message: '令牌不对' }); return; }
        if (req.method === 'PUT') {
          const body = parseJsonBody(await requestBody(req));
          const out = runtime.keys.set(name, body.value, body.note);
          json(res, out.ok ? 200 : 400, out);
          return;
        }
        if (req.method === 'DELETE') {
          const out = runtime.keys.remove(name);
          json(res, out.ok ? 200 : 404, out);
          return;
        }
      }

      if (pathname === '/api/v1/agents') {
        if (!master) { json(res, 401, { ok: false, message: '令牌不对' }); return; }
        if (req.method === 'GET') {
          json(res, 200, { ok: true, agents: runtime.keys.listAgents() });
          return;
        }
        if (req.method === 'POST') {
          const body = parseJsonBody(await requestBody(req));
          const made = runtime.keys.createAgent(body.label, body.allow);
          if (!made.ok) { json(res, 400, made); return; }
          log('agent token created · ' + made.label + ' · ' + made.allow.join(','));
          json(res, 200, made);
          return;
        }
      }

      if (pathname.startsWith('/api/v1/agents/') && req.method === 'DELETE') {
        if (!master) { json(res, 401, { ok: false, message: '令牌不对' }); return; }
        const id = decodeURIComponent(pathname.slice('/api/v1/agents/'.length));
        const out = runtime.keys.removeAgent(id);
        json(res, out.ok ? 200 : 404, out);
        return;
      }

      json(res, 404, { ok: false, message: '没有这个接口' });
    } catch (e) {
      const status = e && e.status ? e.status : 500;
      if (status === 500) log('request error ' + req.method + ' ' + pathname + ' · ' + (e && e.message));
      if (!res.destroyed) json(res, status, { ok: false, ...(e && typeof e.code === 'string' ? { code: e.code } : {}),
        ...(e && e.actionApplied ? { actionApplied: true, requiresObservation: true } : {}),
        ...(['applied', 'not-applied', 'unknown'].includes(e?.actionOutcome) ? { actionOutcome: e.actionOutcome } : {}),
        message: (e && e.status ? e.message : '节点处理失败') });
    }
  }

  function listen(port, host) {
    if (closing) return Promise.reject(Object.assign(new Error('节点正在停止'), { code: 'NODE_CLOSING' }));
    const p = Number(port) || 0;
    const h = host || '127.0.0.1';
    return new Promise((resolve, reject) => {
      const onError = (e) => reject(e);
      server.once('error', onError);
      server.listen(p, h, () => {
        server.removeListener('error', onError);
        const addr = server.address();
        resolve({ port: addr.port, host: addr.address });
      });
    });
  }

  function close() {
    if (closePromise) return closePromise;
    closing = true;
    const httpClosed = new Promise((resolve, reject) => {
      server.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
      server.closeIdleConnections?.();
    });
    // Incomplete uploads cannot be allowed to hold the shutdown open or mutate
    // state after a successor obtains the CLI's single-writer lock.
    for (const req of requests) if (!req.complete) req.destroy();
    closePromise = (async () => {
      const results = await Promise.allSettled([
        Promise.resolve().then(() => runtime.stop()),
        Promise.allSettled([...handlers]), httpClosed
      ]);
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    })();
    return closePromise;
  }

  return { server, runtime, listen, close, token };
}

module.exports = { createNodeServer, MAX_BODY, PING, VERSION };
