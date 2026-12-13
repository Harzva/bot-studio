/**
 * 自托管节点的客户端：桌面 App / CLI 都用它跟云上的 OpenBot Node 说话。
 *
 * 约定：
 * - 所有方法都不抛异常，统一返回 { ok, ... } 或 { ok:false, message }。界面只要看 message。
 * - 令牌走 Authorization: Bearer，不进 URL，也不进日志。
 * - 默认 8 秒超时：节点在内网 / Tailscale 上，超时应该短，让用户立刻知道连不上。
 */
'use strict';

const { fetchNetwork } = require('./network');

const DEFAULT_TIMEOUT = 8000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function redact(text, tokens) {
  let result = String(text);
  for (const token of tokens.filter(Boolean).sort((a, b) => b.length - a.length)) {
    if (!token) continue;
    result = result.split(token).join('[redacted]');
    let encoded = token;
    try { encoded = encodeURIComponent(token); } catch (_) {}
    if (encoded !== token) result = result.split(encoded).join('[redacted]');
  }
  return result;
}

// A node may accidentally echo Authorization in its diagnostic JSON. Keep the
// request credentials out of every response field, including successful ones.
function redactPayload(payload, tokens) {
  if (typeof payload === 'string') return redact(payload, tokens);
  if (Array.isArray(payload)) return payload.map((value) => redactPayload(value, tokens));
  if (payload && typeof payload === 'object') {
    return Object.fromEntries(Object.entries(payload).map(([key, value]) => [redact(key, tokens), redactPayload(value, tokens)]));
  }
  return payload;
}

function describeNetworkError(error) {
  const message = String(error && error.message || error);
  const cause = error && error.cause || {};
  const detail = message + ' ' + String(cause.message || '') + ' ' + String(cause.code || error && error.code || '');
  if (/redirect/i.test(detail)) return '节点返回了重定向，请直接填写最终节点地址';
  if (/ECONNREFUSED/.test(detail)) return '连接被拒绝，检查节点是否已启动及端口是否正确';
  if (/ENOTFOUND|EAI_AGAIN/.test(detail)) return '域名解析失败，检查节点地址或网络';
  if (/CERT|SELF_SIGNED/.test(detail)) return 'TLS 证书校验失败，检查节点证书或代理';
  if (/bad port/i.test(detail)) return '端口被浏览器安全策略拒绝，请换一个端口';
  if (/terminated|UND_ERR_SOCKET|ECONNRESET/.test(detail)) return '节点连接中断，未收到完整响应';
  return message;
}

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return { ok: false, message: '先填节点地址，例如 http://100.64.0.5:4718' };
  let u;
  try { u = new URL(s); } catch (e) { return { ok: false, message: '地址格式不对，需要 http:// 或 https:// 开头' }; }
  if (!['http:', 'https:'].includes(u.protocol)) return { ok: false, message: '只支持 http/https 地址' };
  if (u.username || u.password) return { ok: false, message: '地址里不要带账号密码' };
  if (u.search || u.hash) return { ok: false, message: '地址里不要带查询参数或锚点' };
  const pathname = u.pathname.replace(/\/+$/, '');
  return { ok: true, url: u.origin + pathname };
}

function joinUrl(base, p) {
  return String(base).replace(/\/+$/, '') + p;
}

class NodeClient {
  constructor(opts) {
    const o = opts || {};
    const norm = normalizeUrl(o.url);
    this.url = norm.ok ? norm.url : '';
    this.urlError = norm.ok ? '' : norm.message;
    this.token = String(o.token || '');
    this.timeout = Number.isFinite(Number(o.timeout)) && Number(o.timeout) > 0 ? Number(o.timeout) : DEFAULT_TIMEOUT;
    this.launchTimeout = Number.isFinite(Number(o.launchTimeout)) && Number(o.launchTimeout) > 0
      ? Math.min(60000, Number(o.launchTimeout)) : 40000;
    this.closeTimeout = Number.isFinite(Number(o.closeTimeout)) && Number(o.closeTimeout) > 0
      ? Math.min(60000, Number(o.closeTimeout)) : 25000;
    this.fetchImpl = o.fetch || fetchNetwork;
  }

  async _req(method, p, body, opts) {
    const o = opts || {};
    const timeout = o.timeout || this.timeout;
    if (!this.url) return { ok: false, message: this.urlError || '节点地址无效' };
    if (!this.fetchImpl) return { ok: false, message: '当前运行环境没有 fetch，无法连接节点' };
    const token = o.token === undefined ? this.token : String(o.token || '');
    const tokens = [token, this.token];
    const headers = {};
    if (o.auth !== false) {
      if (!token) return { ok: false, message: '先填访问令牌（在节点上运行 `node node/index.js token` 查看）' };
      headers.Authorization = 'Bearer ' + token;
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const controller = new AbortController();
    let timer;
    let reader;
    let timedOut = false;
    const stop = () => controller.abort();
    o.signal?.addEventListener('abort', stop, { once: true });
    if (o.signal?.aborted) stop();
    try {
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('节点没有响应（超时 ' + timeout + 'ms）'));
          controller.abort();
        }, timeout);
      });
      const request = async () => {
        const res = await this.fetchImpl(joinUrl(this.url, p), {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
          redirect: 'error'
        });
        let text = '';
        let size = 0;
        if (res.body && typeof res.body.getReader === 'function') {
          reader = res.body.getReader();
          const decoder = new TextDecoder('utf-8');
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            size += part.value.byteLength;
            if (size > MAX_RESPONSE_BYTES) throw new Error('节点响应超过 4 MiB，已停止接收');
            text += decoder.decode(part.value, { stream: true });
          }
          text += decoder.decode();
        } else if (typeof res.text === 'function') {
          text = await res.text();
          if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) throw new Error('节点响应超过 4 MiB，已停止接收');
        }
        let payload = null;
        if (text) {
          try { payload = JSON.parse(text); } catch (_) {}
        }
        if (res.status === 401) return { ok: false, status: 401, message: '令牌不对，或节点上换了令牌' };
        if (res.status === 429) return { ok: false, status: 429, message: '请求太频繁，稍等再试' };
        if (!res.ok) {
          return {
            ok: false,
            status: res.status,
            ...(payload && /^[A-Z][A-Z0-9_]{0,79}$/.test(payload.code) ? { code: payload.code } : {}),
            ...(payload && payload.actionApplied === true ? { actionApplied: true, requiresObservation: true } : {}),
            ...(['applied', 'not-applied', 'unknown'].includes(payload?.actionOutcome) ? { actionOutcome: payload.actionOutcome } : {}),
            ...(payload && payload.requiresObservation === true ? { requiresObservation: true } : {}),
            message: (payload && typeof payload.message === 'string' && payload.message) ? redact(payload.message, tokens) : ('节点返回 ' + res.status + (text ? '：' + redact(text, tokens).slice(0, 160) : ''))
          };
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload) || typeof payload.ok !== 'boolean') {
          return { ok: false, status: res.status, message: '节点返回的内容不是有效的节点 JSON 响应' };
        }
        const result = redactPayload(payload, tokens);
        if (!result.ok && (typeof result.message !== 'string' || !result.message)) result.message = '节点未能完成请求（HTTP ' + res.status + '）';
        return result;
      };
      return await Promise.race([request(), deadline]);
    } catch (e) {
      const aborted = e && (e.name === 'AbortError' || e.code === 'ABORT_ERR');
      return { ok: false, message: redact(timedOut || aborted ? '节点没有响应（超时 ' + timeout + 'ms）' : '连不上节点：' + describeNetworkError(e), tokens) };
    } finally {
      o.signal?.removeEventListener('abort', stop);
      clearTimeout(timer);
      // Do not let a broken server's cancellation delay the timeout result.
      if (reader) { try { Promise.resolve(reader.cancel()).catch(() => {}); } catch (_) {} }
      controller.abort();
    }
  }

  /** 不需要令牌，用来确认「这是个 OpenBot 节点」 */
  async ping() {
    return this._req('GET', '/api/v1/ping', undefined, { auth: false });
  }

  health() {
    return this._req('GET', '/api/v1/health');
  }

  bots() {
    return this._req('GET', '/api/v1/bots');
  }

  executionDescribe() { return this._req('GET', '/api/v1/execution/describe'); }
  executionOpen(clientId) { return this._req('POST', '/api/v1/execution/session/open', { clientId }); }
  executionHeartbeat(sessionId) { return this._req('POST', '/api/v1/execution/session/heartbeat', { sessionId }); }
  executionClose(sessionId) { return this._req('POST', '/api/v1/execution/session/close', { sessionId }); }
  executionGroupChatTurn(input, signal) {
    return this._req('POST', '/api/v1/execution/group-chat/turn', input, { timeout: 125000, signal });
  }
  executionGroupChatCancel(input) { return this._req('POST', '/api/v1/execution/group-chat/cancel', input); }
  executionTasks() { return this._req('GET', '/api/v1/execution/tasks'); }
  executionSubmit(task) { return this._req('POST', '/api/v1/execution/tasks', task); }
  executionTask(id) { return this._req('GET', '/api/v1/execution/tasks/' + encodeURIComponent(id)); }
  executionArtifact(taskId, artifactId, sessionId) {
    return this._req('POST', '/api/v1/execution/tasks/' + encodeURIComponent(taskId) +
      '/artifacts/' + encodeURIComponent(artifactId), { sessionId });
  }
  executionCancel(id, sessionId) { return this._req('POST', '/api/v1/execution/tasks/' + encodeURIComponent(id) + '/cancel', { sessionId }); }
  executionEvents(after) { return this._req('GET', '/api/v1/execution/events?after=' + encodeURIComponent(after || 0)); }
  executionApprove(sessionId, id, allow) { return this._req('POST', '/api/v1/execution/approvals', { sessionId, id, decision: allow ? 'approve' : 'deny' }); }
  executionScreens() { return this._req('GET', '/api/v1/execution/screens'); }
  executionAudit(botId) { return this._req('GET', '/api/v1/execution/audit?botId=' + encodeURIComponent(botId) + '&limit=100'); }
  executionScreen(botId, operation, body) {
    // Cold launch and profile flush on close have separate bounded budgets.
    // Ordinary health, capture and input requests retain the short deadline.
    return this._req('POST', '/api/v1/execution/screens/' + encodeURIComponent(botId) + '/' + operation,
      body, operation === 'launch' ? { timeout: this.launchTimeout } : operation === 'close' ? { timeout: this.closeTimeout } : undefined);
  }

  exportFleet(mode) {
    return this._req('GET', '/api/v1/fleet' + (mode ? '?mode=' + encodeURIComponent(mode) : ''));
  }

  importFleet(bundle, strategy) {
    return this._req('POST', '/api/v1/fleet', { bundle, strategy: strategy || 'merge' });
  }

  vaultList() {
    return this._req('GET', '/api/v1/vault');
  }

  vaultRead(name) {
    return this._req('GET', '/api/v1/vault/' + encodeURIComponent(name));
  }

  vaultWrite(name, content) {
    return this._req('PUT', '/api/v1/vault/' + encodeURIComponent(name), { content });
  }

  vaultRemove(name) {
    return this._req('DELETE', '/api/v1/vault/' + encodeURIComponent(name));
  }

  keys() {
    return this._req('GET', '/api/v1/keys');
  }

  keyValue(name, token) {
    // 智能体用自己的作用域令牌取用：不带主令牌
    return this._req('GET', '/api/v1/keys/' + encodeURIComponent(name) + '/value', undefined, token ? { token: String(token) } : undefined);
  }
}

module.exports = { NodeClient, normalizeUrl, DEFAULT_TIMEOUT, MAX_RESPONSE_BYTES };
