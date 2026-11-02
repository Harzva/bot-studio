'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { validBotId } = require('./persistence');

const fail = (message, code, extra) => Object.assign(new Error(message), { code, ...extra });
const ENDPOINTS = new Map([
  ['/health', 'GET'], ['/open', 'POST'], ['/capture', 'POST'], ['/act', 'POST'],
  ['/launch', 'POST'], ['/reset-input', 'POST'], ['/close', 'POST'],
  ['/files', 'POST'], ['/file/read', 'POST'], ['/file/write', 'POST']
]);

// Only an operator configured Unix socket is accepted. This module never takes
// an address from a tool call, browser page or remotely supplied request.
class DesktopRuntimeClient {
  constructor({ socketPath, botId, timeoutMs = 12000, launchTimeoutMs = 30000, closeTimeoutMs = 20000, maxBytes = 4 * 1024 * 1024 } = {}) {
    if (!validBotId(botId) || typeof socketPath !== 'string' || !path.isAbsolute(socketPath) || socketPath.includes('\0')) {
      throw fail('桌面运行时配置无效', 'BAD_DESKTOP_RUNTIME');
    }
    this.socketPath = path.resolve(socketPath);
    this.botId = botId;
    this.timeoutMs = Math.max(100, Math.min(30000, timeoutMs));
    // A cold Chromium window can take longer than an ordinary desktop action.
    // Keep a bounded deadline without making capture, input or health wait longer.
    this.launchTimeoutMs = Math.max(100, Math.min(30000, launchTimeoutMs));
    this.closeTimeoutMs = Math.max(100, Math.min(30000, closeTimeoutMs));
    this.maxBytes = maxBytes;
    this.pending = new Set();
    this.closed = false;
  }
  identity() {
    const stat = fs.lstatSync(this.socketPath);
    if (!stat.isSocket() || stat.isSymbolicLink()) throw fail('桌面通道必须是独立 Unix socket', 'BAD_DESKTOP_SOCKET');
    return { path: fs.realpathSync(this.socketPath), key: `${stat.dev}:${stat.ino}` };
  }
  request(endpoint, data = {}) {
    if (this.closed) return Promise.reject(fail('桌面通道已关闭', 'DESKTOP_CHANNEL_CLOSED'));
    if (!ENDPOINTS.has(endpoint)) return Promise.reject(fail('桌面接口未开放', 'BAD_DESKTOP_ENDPOINT'));
    let identity;
    try { identity = this.identity(); } catch (error) { return Promise.reject(error); }
    const method = ENDPOINTS.get(endpoint);
    const body = method === 'POST' ? Buffer.from(JSON.stringify({ ...data, botId: this.botId })) : null;
    if (body && body.length > this.maxBytes) return Promise.reject(fail('桌面请求过大', 'DESKTOP_REQUEST_TOO_LARGE'));
    const pending = new Promise((resolve, reject) => {
      let settled = false;
      let timer;
      const finish = (error, value) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        error ? reject(error) : resolve(value);
      };
      const req = http.request({ socketPath: identity.path, path: endpoint, method, agent: false,
        headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}) } }, res => {
        const chunks = []; let bytes = 0;
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > this.maxBytes) {
            const error = fail('桌面响应过大', 'DESKTOP_RESPONSE_TOO_LARGE'); finish(error); res.destroy(error); req.destroy(error); return;
          }
          chunks.push(chunk);
        });
        res.on('error', error => finish(fail('桌面响应中断', 'DESKTOP_TRANSPORT_ERROR', { cause: error })));
        res.on('end', () => {
          try {
            const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('shape');
            if (res.statusCode < 200 || res.statusCode >= 300) {
              finish(null, { ...result, ok: false, code: result.code || 'DESKTOP_RUNTIME_ERROR', message: result.message || '桌面运行时拒绝请求' });
            } else finish(null, result);
          } catch (_) { finish(fail('桌面响应格式无效', 'BAD_DESKTOP_RESPONSE')); }
        });
      });
      req.on('error', error => finish(error.code?.startsWith('DESKTOP_') ? error : fail('桌面通道连接失败', 'DESKTOP_TRANSPORT_ERROR', { cause: error })));
      timer = setTimeout(() => {
        const error = fail('桌面通道响应超时，已发送的动作结果需重新观察', 'DESKTOP_TIMEOUT');
        finish(error); req.destroy(error);
      }, endpoint === '/launch' ? this.launchTimeoutMs : endpoint === '/close' ? this.closeTimeoutMs : this.timeoutMs);
      if (body) req.end(body); else req.end();
    });
    this.pending.add(pending);
    pending.then(() => this.pending.delete(pending), () => this.pending.delete(pending));
    return pending;
  }
  async drain() { await Promise.allSettled([...this.pending]); }
  async shutdown() { this.closed = true; await this.drain(); }
}

module.exports = { DesktopRuntimeClient };
