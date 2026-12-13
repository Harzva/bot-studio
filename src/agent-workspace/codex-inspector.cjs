'use strict';

const { spawn: spawnChild } = require('node:child_process');
const { unknownQuota, normalizeCodexQuota } = require('./quota.cjs');
const { normalizeCatalogEntry, rememberModelCapabilities, catalogVersion } = require('../model-capabilities');

const token = value => typeof value === 'string' && value.length > 0 && value.length <= 240 && !/[\u0000-\u001f\u007f]/.test(value);

function normalizeModels(response) {
  if (!response || !Array.isArray(response.data)) throw new Error('invalid-model-data');
  return response.data.filter(m => m && m.hidden !== true).map(m => {
    if (!token(m.model) && !token(m.id)) throw new Error('invalid-model-data');
    if (!Array.isArray(m.supportedReasoningEfforts)) throw new Error('invalid-model-data');
    const efforts = m.supportedReasoningEfforts.map(e => e && e.reasoningEffort);
    if (efforts.some(e => !token(e))) throw new Error('invalid-model-data');
    const id = token(m.model) ? m.model : m.id;
    return { ...normalizeCatalogEntry({ ...m, id, name: token(m.displayName) ? m.displayName : (m.model || m.id) }, {
      source: 'codex-catalog', observedAt: new Date().toISOString(),
    }),
      reasoningEfforts: [...new Set(efforts)],
      defaultReasoningEffort: efforts.includes(m.defaultReasoningEffort) ? m.defaultReasoningEffort : null,
      source: 'codex:model/list' };
  });
}

/** Read-only JSONL client. It never starts threads/turns or reads auth files. */
async function inspectCodex({ bin = 'codex', cwd, env = process.env, timeoutMs = 12000, spawn = spawnChild, scopeKey = null, signal } = {}) {
  const inspectedAt = new Date().toISOString();
  const result = { models: [], quota: unknownQuota(), modelStatus: 'unavailable', quotaStatus: 'unavailable', inspectedAt };
  const duration = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 12000;
  let child, buffer = '', nextId = 1, closed = false, failure = null, totalBytes = 0, aborted = false;
  const pending = new Map();
  const fail = () => {
    failure = new Error('inspection-unavailable');
    for (const { reject } of pending.values()) reject(failure);
    pending.clear();
  };
  const onAbort = () => { aborted = true; fail(); };
  let deadline;
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    if (failure || closed) { reject(new Error('inspection-unavailable')); return; }
    const id = nextId++;
    pending.set(id, { resolve, reject });
    try { child.stdin.write(JSON.stringify({ id, method, params }) + '\n'); }
    catch { pending.delete(id); reject(new Error('inspection-unavailable')); }
  });
  const stop = async () => {
    if (!child || closed) return;
    try { child.stdin.end(); } catch {}
    const signal = value => {
      if (closed) return;
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, value);
        else child.kill(value);
      } catch { try { child.kill(value); } catch {} }
    };
    signal('SIGTERM');
    await new Promise(resolve => {
      if (closed) return resolve();
      const finish = () => { clearTimeout(timer); child.removeListener('close', finish); resolve(); };
      const timer = setTimeout(() => { signal('SIGKILL'); finish(); }, 350);
      child.once('close', finish);
    });
  };
  try {
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) { onAbort(); return; }
    child = spawn(bin, ['app-server'], { cwd, env, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    child.on('error', fail);
    child.on('close', () => { closed = true; fail(); });
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stderr.on('error', fail);
    // Drain stderr without retaining or exposing credentials or account details.
    child.stderr.on('data', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (failure) return;
      totalBytes += Buffer.byteLength(chunk);
      if (totalBytes > 4 * 1024 * 1024) { fail(); return; }
      buffer += chunk;
      if (Buffer.byteLength(buffer) > 1024 * 1024) { fail(); return; }
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { fail(); return; }
        if (!message || typeof message !== 'object') { fail(); return; }
        // Server requests are refused: this inspector has no execution/auth authority.
        if (message.method && message.id != null) {
          try { child.stdin.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Read-only inspector' } }) + '\n'); } catch { fail(); }
          continue;
        }
        const slot = pending.get(message.id);
        if (!slot) continue;
        pending.delete(message.id);
        if (message.error || !Object.hasOwn(message, 'result')) slot.reject(new Error('inspection-unavailable'));
        else slot.resolve(message.result);
      }
    });
    deadline = setTimeout(fail, duration);
    await request('initialize', { clientInfo: { name: 'openbot_agent_workspace', title: 'Bot Studio Agent Workspace', version: '0.1.0' } });
    child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
    await Promise.allSettled([
      (async () => {
        let cursor = null; const models = []; const cursors = new Set();
        for (let page = 0; page < 50; page++) {
          const response = await request('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) });
          models.push(...normalizeModels(response));
          if (response.nextCursor == null) {
            result.models = [...new Map(models.map(m => [m.id, m])).values()];
            result.modelStatus = 'live';
            try {
              rememberModelCapabilities({ providerId: 'codex', accountIdentityDigest: String(scopeKey || ''),
                models: result.models, version: catalogVersion(result.models) });
            } catch (_) { /* capability caching must not break model inspection */ }
            return;
          }
          if (!token(response.nextCursor) || cursors.has(response.nextCursor)) throw new Error('invalid-model-pagination');
          cursor = response.nextCursor; cursors.add(cursor);
        }
        throw new Error('model-pagination-limit');
      })(),
      (async () => {
        const response = await request('account/rateLimits/read');
        result.quota = normalizeCodexQuota(response, { observedAt: new Date().toISOString(), scopeKey });
        result.quotaStatus = result.quota.status === 'known' ? 'live' : 'unavailable';
      })()
    ]);
  } catch {
    // Public results contain fixed statuses only; raw server errors stay private.
  } finally {
    clearTimeout(deadline); fail();
    try { await stop(); }
    finally {
      signal?.removeEventListener('abort', onAbort);
      if (aborted) throw Object.assign(new Error('已停止'), { name: 'AbortError', code: 'ABORT_ERR' });
    }
  }
  return result;
}

module.exports = { inspectCodex, normalizeModels };
