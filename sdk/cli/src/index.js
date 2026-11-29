'use strict';

// @openbot/cli-sdk — Node client for the Bot Studio owner CLI bridge.
// Standalone: no dependencies, works from any Node >= 18.17 process that can
// read the desktop profile directory (or is given baseUrl + token directly).
// All calls carry the bridge's Bearer token; scope and Bot visibility rules
// are enforced server-side by the bridge, never in this client.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TERMINAL = new Set(['completed', 'failed', 'canceled', 'unknown']);

class OpenBotBridgeUnavailableError extends Error {
  constructor(message) { super(message); this.name = 'OpenBotBridgeUnavailableError'; this.code = 'BRIDGE_UNAVAILABLE'; }
}
class OpenBotAuthError extends Error {
  constructor(message) { super(message); this.name = 'OpenBotAuthError'; this.code = 'UNAUTHENTICATED'; }
}
class OpenBotApiError extends Error {
  constructor(code, message, httpStatus) {
    super(message);
    this.name = 'OpenBotApiError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function defaultHome() {
  return process.env.BOTSTUDIO_USER_DATA ||
    process.env.OPENBOT_USER_DATA ||
    path.join(os.homedir(), 'Library', 'Application Support', 'openbot');
}

function resolveConnection(options = {}) {
  if (options.baseUrl && options.token) {
    return { baseUrl: String(options.baseUrl).replace(/\/$/, ''), token: String(options.token) };
  }
  const home = path.resolve(options.home || defaultHome());
  const endpointFile = path.join(home, 'cli-bridge', 'endpoint.json');
  const tokenFile = path.join(home, 'cli-bridge', 'token');
  let endpoint;
  try { endpoint = JSON.parse(fs.readFileSync(endpointFile, 'utf8')); }
  catch { throw new OpenBotBridgeUnavailableError('桌面端没有正在运行的 CLI 桥或端点文件不可读。'); }
  if (!endpoint || endpoint.version !== 1 || !Number.isInteger(endpoint.port)) {
    throw new OpenBotBridgeUnavailableError('CLI 桥端点无效。');
  }
  let token;
  try { token = fs.readFileSync(tokenFile, 'utf8').trim(); }
  catch { throw new OpenBotBridgeUnavailableError('CLI token 不可读。'); }
  return { baseUrl: `http://127.0.0.1:${endpoint.port}`, token };
}

class OpenBotClient {
  /**
   * @param {{home?: string, baseUrl?: string, token?: number|string}} options
   *   `home` points at the Bot Studio data directory (default auto-detected);
   *   `baseUrl`+`token` connect directly, e.g. from another machine over ssh.
   *   Connection resolution is lazy: constructing never throws, the first
   *   call reports a missing bridge as OpenBotBridgeUnavailableError.
   */
  constructor(options = {}) {
    this.#options = options;
    this.baseUrl = null;
    this.token = null;
  }

  #options;
  #connection;

  #connectionOrThrow() {
    if (!this.#connection) {
      this.#connection = resolveConnection(this.#options);
      this.baseUrl = this.#connection.baseUrl;
      this.token = this.#connection.token;
    }
    return this.#connection;
  }

  async #call(method, route, body, { timeoutMs = 10000 } = {}) {
    const { baseUrl, token } = this.#connectionOrThrow();
    let response;
    try {
      response = await fetch(`${baseUrl}${route}`, { method,
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new OpenBotBridgeUnavailableError(`桌面端不可达：${error?.cause?.code ?? error?.name ?? '未知网络错误'}。`);
    }
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    if (response.status === 401) throw new OpenBotAuthError('CLI token 不匹配。');
    if (!response.ok) throw new OpenBotApiError(payload?.code || `HTTP_${response.status}`, payload?.message || '请求失败', response.status);
    return payload;
  }

  /** List bots with availability. */
  async bots() {
    const { bots } = await this.#call('GET', '/v1/bots');
    return bots;
  }

  /** One bot's detail (harness/model/binding visibility). */
  async bot(reference) {
    const { bot } = await this.#call('GET', `/v1/bots/${encodeURIComponent(reference)}`);
    return bot;
  }

  /**
   * Dispatch a text task to a bot. With `wait: true` (default) resolves at
   * terminal state; `waitSeconds` bounds that wait (default 600).
   * A timed-out wait returns the task with status 'wait-timeout' — the real
   * task keeps running; poll `task(id)` with the same id, never re-dispatch.
   */
  async dispatch({ bot, text, wait = true, waitSeconds = 600 }) {
    const { task } = await this.#call('POST', '/v1/tasks', { bot, text });
    if (!wait) return task;
    return this.waitForTerminal(task.id, waitSeconds);
  }

  async waitForTerminal(id, timeoutSeconds = 600) {
    const deadline = Date.now() + timeoutSeconds * 1000;
    for (;;) {
      const task = await this.task(id);
      if (TERMINAL.has(task.status)) return task;
      if (Date.now() > deadline) return { ...task, status: 'wait-timeout', note: `等待超时（${timeoutSeconds}s）；任务仍在执行，用 task('${id}') 回查，不要重复派发。` };
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }

  async task(id) {
    const { task } = await this.#call('GET', `/v1/tasks/${encodeURIComponent(id)}`);
    return task;
  }

  async tasks({ bot, status, limit } = {}) {
    const params = new URLSearchParams();
    if (bot !== undefined) params.set('bot', bot);
    if (status !== undefined) params.set('status', status);
    if (limit !== undefined) params.set('limit', String(limit));
    const query = params.toString();
    const { tasks } = await this.#call('GET', '/v1/tasks' + (query ? `?${query}` : ''));
    return tasks;
  }

  async cancel(id) {
    const { task } = await this.#call('POST', `/v1/tasks/${encodeURIComponent(id)}/cancel`);
    return task;
  }

  async status() {
    return this.#call('GET', '/v1/status');
  }
}

module.exports = { OpenBotClient, OpenBotBridgeUnavailableError, OpenBotAuthError, OpenBotApiError };
