// 服务拥有的内存令牌仓。无文件、日志或公共序列化接口；Secret只活在交换请求里。
import { createHmac, randomBytes } from 'node:crypto';
import { tokenProbeProfile } from '../src/connector.mjs';

const MAX_BODY = 64 * 1024;
const failure = (stage, detail, status = null) => ({ ok: false, stage, status, label: null, detail });

// 超时覆盖响应头和响应体；所有异常都转换成静态文案，绝不回显URL/请求/响应原文。
export async function requestOAuthJson(url, init, { fetchImpl = globalThis.fetch, timeoutMs = 8000, onController } = {}) {
  const controller = new AbortController();
  const unregister = onController?.(controller);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, redirect: 'manual', signal: controller.signal });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => {});
      return failure('http', `对方回了 ${response.status} 跳转，没有跟过去；凭据不会转发到其他地址`, response.status);
    }
    const reader = response.body?.getReader?.();
    if (!reader) return failure('response', '对方没有返回可读取的 JSON 响应', response.status);
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_BODY) {
          await reader.cancel().catch(() => {});
          return failure('response', '对方响应超过大小上限，已停止读取', response.status);
        }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock?.(); }
    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch {
      if (!response.ok) return { ok: true, status: response.status, httpOk: false, data: {} };
      return failure('response', '对方没有返回合法 JSON', response.status);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return failure('response', '对方 JSON 结构不合预期', response.status);
    return { ok: true, status: response.status, httpOk: response.ok, data };
  } catch {
    return failure('network', controller.signal.aborted ? '请求超时或服务已关闭，请重试' : '请求没发出去或没回来，请检查网络和服务地址');
  } finally { clearTimeout(timer); unregister?.(); }
}

export function providerCode(data) {
  const value = data?.errcode ?? data?.code;
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

export function oauthFailure(status, data, phase = '探针') {
  const code = providerCode(data);
  const hint = code === 40164 ? '调用方 IP 不在白名单里，请在公众号后台加入服务器公网 IP'
    : status === 401 || code === 40014 ? '访问令牌未被接受，可能已失效'
      : [40001, 40013, 40125, 10003, 10014].includes(code) ? '应用凭据未被接受，请核对 App ID / App Secret'
        : status === 403 || [99991672, 99991676].includes(code) ? '应用没有接口权限，请检查权限配置和发布状态'
          : status === 429 ? '请求被限流，请稍后重试'
            : status >= 500 ? '对方服务暂时出错，请稍后重试'
              : '对方拒绝或未完成请求，请检查应用能力、权限和发布状态';
  return failure(phase === '换取令牌' ? 'token' : 'http', `${phase}失败：${hint}${code === null ? '' : `（错误码 ${code}）`}`, status);
}

export function createOAuthTokenCache({ now = () => Date.now(), maxEntries = 256 } = {}) {
  const records = new Map();
  const digestKey = randomBytes(32);
  let closed = false;
  const discard = (key, record) => {
    if (records.get(key) === record) records.delete(key);
    clearTimeout(record.timer);
    for (const controller of record.controllers) controller.abort();
    record.token = null;
  };
  function keyFor(connector, credentials, scope) {
    return createHmac('sha256', digestKey).update(JSON.stringify([
      scope, connector.id, connector.tokenProbe.provider, credentials.appId, credentials.appSecret
    ])).digest('hex');
  }
  return Object.freeze({
    async acquire({ connector, credentials, scope, fetchImpl, timeoutMs, rejectedToken = null } = {}) {
      if (closed) return failure('token', '令牌服务已关闭');
      const profile = tokenProbeProfile(connector);
      if (!profile || typeof scope !== 'string' || !scope) return failure('manifest', '缺少受控 OAuth 探针或账号范围');
      if (['appId', 'appSecret'].some((key) => typeof credentials?.[key] !== 'string' || !credentials[key].trim())) {
        return failure('credentials', '应用凭据没有填全，未发送请求');
      }
      const key = keyFor(connector, credentials, scope);
      for (const [oldKey, record] of records) if (!record.promise && record.expiresAt <= now()) discard(oldKey, record);
      let record = records.get(key);
      // 并发401只能淘汰自己用过的那一代；晚到的401不能踢掉刚刷新的令牌。
      if (record?.token && rejectedToken && record.token === rejectedToken) { discard(key, record); record = null; }
      if (record?.promise) return record.promise;
      if (record?.token && record.expiresAt > now()) return { ok: true, token: record.token };
      if (records.size >= maxEntries) return failure('token', '令牌缓存已满，请稍后重试');
      record = { scope, token: null, expiresAt: 0, controllers: new Set(), promise: null, timer: null };
      records.set(key, record);
      record.promise = (async () => {
        const url = new URL(profile.tokenUrl);
        const init = { method: 'GET', headers: { accept: 'application/json' } };
        if (profile.transport === 'bearer') {
          init.method = 'POST';
          init.headers['content-type'] = 'application/json; charset=utf-8';
          init.body = JSON.stringify({ app_id: credentials.appId, app_secret: credentials.appSecret });
        } else {
          url.searchParams.set('grant_type', 'client_credential');
          url.searchParams.set('appid', credentials.appId);
          url.searchParams.set('secret', credentials.appSecret);
        }
        const response = await requestOAuthJson(url.toString(), init, {
          fetchImpl, timeoutMs,
          onController(controller) { record.controllers.add(controller); return () => record.controllers.delete(controller); }
        });
        if (closed || records.get(key) !== record) return failure('token', '令牌请求已取消，未保存结果');
        if (!response.ok) { discard(key, record); return { ...response, stage: 'token', detail: `换取令牌失败：${response.detail}` }; }
        const { data, status, httpOk } = response;
        const code = providerCode(data);
        if (!httpOk || (code !== null && code !== 0)) { discard(key, record); return oauthFailure(status, data, '换取令牌'); }
        const token = data[profile.tokenField];
        const expires = data[profile.expiresField];
        if (typeof token !== 'string' || !token || token.length > 16384 || /\s/.test(token)
          || typeof expires !== 'number' || !Number.isFinite(expires) || expires <= 0 || expires > 86400) {
          discard(key, record); return failure('token', '换取令牌失败：响应缺少合法令牌或有效期', status);
        }
        // 使用供应商返回期限，留最多一分钟余量；不假定每次都是两小时。
        const ttl = expires * 1000 - Math.min(60_000, expires * 100);
        record.token = token;
        record.expiresAt = now() + ttl;
        record.timer = setTimeout(() => discard(key, record), ttl);
        record.timer.unref?.();
        return { ok: true, token };
      })();
      try { return await record.promise; }
      finally { record.promise = null; }
    },
    clearScope(scope) { for (const [key, record] of records) if (record.scope === scope) discard(key, record); },
    close() { closed = true; for (const [key, record] of records) discard(key, record); digestKey.fill(0); }
  });
}
