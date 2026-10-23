// 连接器的真探针：市场这边唯一一处「会把用户凭据发出去」的代码。
//
// 三条不可退让：
//   1. **凭据不落盘、不进日志、不回显**。它只活在这一个请求的局部变量里。
//      App Secret只用于交换请求；访问令牌由服务内存仓按期限复用。
//      页面重渲染时值一律清空（能再看一遍的只有「填错了哪个字段」，不是「你填了什么」）。
//   2. **缺字段就不发**。发出去也只会拿一个 401，还白白把半个凭据送给对方（见 src/connector.mjs）。
//   3. **失败要说清发生在哪一步**：凭据没填全 / 网络没通 / 对方回了 4xx / 对方把请求转走了。
//      混成一句「连接失败」，用户只能一遍遍换令牌 —— 而问题可能在 IP 白名单或地址上。
//
// 只支持声明了 `probe` 的连接器。`protocol`（IMAP/SMTP）与 `no-public-api` 两档在格式层
// 就不允许有 probe，所以这里也永远不会给它们发请求 —— 它们由页面上的手动步骤承接。
import { buildProbeRequest, missingFields, tokenProbeProfile } from '../src/connector.mjs';
import { requestOAuthJson, providerCode, oauthFailure } from './oauth-tokens.mjs';

export const PROBE_TIMEOUT_MS = 8000;
// 响应体只读这么多：探针要的是「通不通 + 也许一个名字」，不是把对方的数据抓回来。
export const MAX_PROBE_BODY = 64 * 1024;

/** 把响应读到上限为止；超了就停，不因为对方给了一个大 JSON 而把内存吃掉。 */
async function readLimited(res, limit = MAX_PROBE_BODY) {
  if (!res.body || typeof res.body.getReader !== 'function') return '';
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        chunks.push(value.subarray(0, Math.max(0, value.length - (size - limit))));
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

/** 从 `a.b[0].c` 这种路径取值；取不到就 null —— 「不知道叫啥」不该算失败。 */
export function pickPath(value, path) {
  if (!path) return null;
  let cursor = value;
  for (const raw of String(path).split('.')) {
    if (cursor === null || cursor === undefined) return null;
    const key = raw.trim();
    const index = /^(.+)\[(\d+)\]$/.exec(key);
    if (index) {
      cursor = cursor[index[1]];
      if (!Array.isArray(cursor)) return null;
      cursor = cursor[Number(index[2])];
      continue;
    }
    if (typeof cursor !== 'object') return null;
    cursor = cursor[key];
  }
  return cursor === undefined ? null : cursor;
}

/**
 * 跑一次探针。
 *
 * @returns {Promise<{
 *   ok: boolean, stage: 'credentials'|'manifest'|'token'|'network'|'http'|'response'|'done',
 *   status: number|null, label: string|null, detail: string
 * }>}
 * `stage` 是给人看的那句话的依据：ui 不该自己从 detail 里正则捞阶段。
 */
export async function runProbe(connector, credentials = {}, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : PROBE_TIMEOUT_MS;

  const missing = missingFields(connector, credentials);
  if (missing.length) {
    return {
      ok: false,
      stage: 'credentials',
      status: null,
      label: null,
      detail: `还没填：${missing.join('、')}。缺字段不发请求 —— 发出去只会得到一个 401`,
      missing
    };
  }

  if (connector?.auth?.type === 'oauth2') return runTokenProbe(connector, credentials, options);

  const request = buildProbeRequest(connector, credentials);
  if (!request) {
    return { ok: false, stage: 'manifest', status: null, label: null, detail: '这个连接器没有探针（不是 HTTP 接口），不能在这里测' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      // 不跟随跳转：3xx 通常意味着地址变了，或者中间有人接了一把 ——
      // 跟着走会把凭据送到另一个域名，而用户同意的是清单里写的那个域名。
      redirect: 'manual',
      signal: controller.signal
    });
  } catch (error) {
    const aborted = error && (error.name === 'AbortError' || error.name === 'TimeoutError');
    return {
      ok: false,
      stage: 'network',
      status: null,
      label: null,
      detail: aborted
        ? `${Math.round(timeoutMs / 100) / 10} 秒内没有回应（对方太慢或本机出不去网）`
        : '请求没发出去或没回来：请检查网络和服务地址'
    };
  } finally {
    clearTimeout(timer);
  }

  const status = response.status;
  if (status >= 300 && status < 400) {
    return {
      ok: false,
      stage: 'http',
      status,
      label: null,
      // 明说「我们没有跟过去」：跟过去就等于把凭据发给了清单里没写的域名
      detail: `对方回了 ${status}，请求被转到了另一个地址。没有跟过去 —— 凭据只会发到清单里写的那个域名`
    };
  }

  let text = '';
  try {
    text = await readLimited(response);
  } catch {
    text = '';
  }

  if (!response.ok) {
    return { ok: false, stage: 'http', status, label: null, detail: describeHttpFailure(status, text) };
  }

  // 成功之后才去取名字：取不到不算失败（连上了就是连上了，只是不知道叫啥）
  let label = null;
  if (request.labelPath && text) {
    try {
      const parsed = JSON.parse(text);
      const found = pickPath(parsed, request.labelPath);
      if (typeof found === 'string' && found.trim() && !containsCredential(found, credentials)) label = found.trim().slice(0, 80);
    } catch {
      label = null;
    }
  }
  return { ok: true, stage: 'done', status, label, detail: label ? `已连接：${label}` : '已连接（对方没给名字）' };
}

/**
 * 4xx/5xx 的说法。不把响应体原样贴出去：它可能带着对方的内部信息，
 * 也可能把作者填进去的令牌回显出来（有些服务会把错的 key 打回响应里）。
 * 只保留「可能跟用户填的东西有关」的那几句常见含义。
 */
export function describeHttpFailure(status, body = '') {
  const hint = (() => {
    if (status === 401) return '凭据没被接受：令牌可能是错的、过期了，或者没有这个接口的权限';
    if (status === 403) return '身份是认得的，但没有权限做这件事（也可能是 IP 白名单没放行）';
    if (status === 404) return '地址存在但资源不在：可能是集成没有把页面「连接」给它，或者地址版本不对';
    if (status === 429) return '被限流了：等一会儿再试，这不是凭据的问题';
    if (status >= 500) return '对方服务出错了：不是你的凭据问题，过一会儿再试';
    return '对方回了这个状态码，探针认为不算成功';
  })();
  // 能认出的结构化错误码补一句（比如微信的 40164 = IP 不在白名单）
  const code = /"errcode"\s*:\s*(-?\d+)/.exec(body) || /"code"\s*:\s*(-?\d+)/.exec(body);
  const codeHint = code && code[1] === '40164' ? '；errcode 40164：调用方 IP 不在白名单里' : '';
  return `HTTP ${status}：${hint}${codeHint}`;
}

/** 页面上「这一条现在能不能测」的一句话。措辞只在这里写一份。 */
export function probeCapability(connector) {
  if (tokenProbeProfile(connector)) return { testable: true, why: '换取应用令牌后运行只读探针；不代表全部业务权限可用' };
  if (connector?.auth?.type !== 'oauth2' && connector?.probe) return { testable: true, why: '填凭据就能当场测' };
  if (connector && connector.availability === 'protocol') {
    return { testable: false, why: '走的是 IMAP/SMTP 这类标准协议，不是 HTTP 接口，这里测不了' };
  }
  if (connector && connector.availability === 'no-public-api') {
    return { testable: false, why: '没有公开接口，只能按下面的手动步骤做' };
  }
  return { testable: false, why: '这个条目没有声明探针（要先在对方平台登记应用）' };
}

function containsCredential(value, credentials) {
  const secrets = Object.values(credentials).filter((part) => typeof part === 'string' && part.length > 0);
  return secrets.some((secret) => [secret, encodeURIComponent(secret), Buffer.from(secret).toString('base64')].some((part) => value.includes(part)));
}

async function runTokenProbe(connector, credentials, options) {
  const profile = tokenProbeProfile(connector);
  if (!profile) return { ok: false, stage: 'manifest', status: null, label: null, detail: '这个 OAuth 连接器没有受控只读探针，未发送请求' };
  if (!options.oauthTokens || typeof options.scope !== 'string' || !options.scope) {
    return { ok: false, stage: 'token', status: null, label: null, detail: '应用令牌服务未配置，未发送请求' };
  }
  let rejectedToken = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const acquired = await options.oauthTokens.acquire({ connector, credentials, scope: options.scope,
      fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs, rejectedToken });
    if (!acquired.ok) return acquired;
    const url = new URL(profile.probeUrl);
    const headers = { accept: 'application/json' };
    if (profile.transport === 'bearer') headers.authorization = `Bearer ${acquired.token}`;
    else url.searchParams.set('access_token', acquired.token);
    const response = await requestOAuthJson(url.toString(), { method: 'GET', headers }, options);
    if (!response.ok) return { ...response, detail: `探针失败：${response.detail}` };
    const { status, data, httpOk } = response;
    const code = providerCode(data);
    if ((status === 401 || code === 40014) && attempt === 0) {
      rejectedToken = acquired.token;
      continue;
    }
    if (!httpOk || (code !== null && code !== 0)) return oauthFailure(status, data);
    const valid = profile.transport === 'bearer'
      ? data.code === 0 && data.bot && typeof data.bot === 'object' && !Array.isArray(data.bot)
      : (data.errcode === undefined || data.errcode === 0) && Array.isArray(data.ip_list) && data.ip_list.length > 0 && data.ip_list.every((ip) => typeof ip === 'string');
    if (!valid) return { ok: false, stage: 'response', status, label: null, detail: '探针失败：响应缺少预期的业务结果' };
    return { ok: true, stage: 'done', status, label: null,
      detail: profile.transport === 'bearer' ? '已连接：飞书机器人信息接口已验证；其他业务权限需分别配置' : '已连接：微信服务器 IP 接口已验证；发布等业务权限需分别配置' };
  }
}
