'use strict';

const { createHash } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');

// A Bot may register a fixed, local service. No URLs, credentials or tool
// parameters come from chat messages or approval cards.
const mediaId = 'grok-wemediabot';
const productionOrigin = 'http://127.0.0.1:3847';
const chatDeadlineMs = 900000;
const failure = () => Object.assign(new Error('媒体工作台未返回结果。请检查本地服务或打开待审页核对原任务，系统不会重复派单。'), { code: 'BOT_SERVICE_UNAVAILABLE' });

function serviceOrigin(value, allowOverride = false) {
  if (!allowOverride || typeof value !== 'string' || !value) return productionOrigin;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(parsed.hostname) ||
        parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash ||
        !parsed.port || Number(parsed.port) > 65535) throw new Error('invalid_origin');
    return parsed.origin;
  } catch { throw failure(); }
}

function localJsonFor(origin) {
  return async (path, body, signal) => {
  const deadline = AbortSignal.timeout(8000);
  const response = await fetch(origin + path, {
    redirect: 'error', method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  if (!response.ok) throw failure();
  return response.json();
  };
}

function createMediaService(call = null, pollMs = 800, options = {}) {
  const origin = serviceOrigin(options.origin, true);
  const request = call || localJsonFor(origin);
  const home = origin + '/#ceo-chat';
  return {
    home,
    async inbox() {
      const data = await request('/api/botstudio/inbox');
      if (data?.botId !== mediaId || !data.ok || !Array.isArray(data.items) || !Number.isSafeInteger(data.total) || data.total < data.items.length) throw failure();
      const items = data.items.slice(0, 24).map(row => {
        const { kind, id } = row;
        if (typeof kind !== 'string' || !/^[a-z_-]{1,32}$/.test(kind) || typeof id !== 'string' || !id || id.length > 256) throw failure();
        if (kind === 'work') {
          if (!/^[\w.-]{1,160}$/.test(id) || !['awaiting_review', 'blocked', 'running'].includes(row.state)) throw failure();
          return { kind, id, title: String(row.title || '').slice(0, 100), brand: String(row.brand || '').slice(0, 60), state: row.state, href: '/#ceo-chat?' + new URLSearchParams({ work: id }) };
        }
        const href = origin + '/#daily-review?' + new URLSearchParams({ kind, id });
        return { kind, id, title: String(row.title || '').slice(0, 100), brand: String(row.brand || '').slice(0, 60), href };
      });
      return { ok: true, available: true, botId: mediaId, home, total: data.total, items };
    },
    async chat({ requestId, text, signal }) {
      const id = 'studio-' + createHash('sha256').update(mediaId + '/' + requestId).digest('hex');
      try {
        const {job} = await request('/api/ceo-chat', { request_id: id, agent_id: 'auto', text }, signal);
        if (!job?.id || !/^[\w-]+$/.test(job.id)) throw failure();
        const deadline = Date.now() + chatDeadlineMs;
        let current = job;
        while (['running', 'queued'].includes(current.status) && Date.now() < deadline) {
          await pause(pollMs, undefined, { signal });
          current = (await request('/api/jobs/' + job.id, undefined, signal)).job;
          if (current?.id !== job.id) throw failure();
        }
        const result = current.result;
        if (current.status !== 'succeeded' || !result?.ok || typeof result.text !== 'string' || !result.text.trim() || result.external_delivery !== false) throw failure();
        return { text: result.text.slice(0, 20000), jobId: job.id, model: typeof result.model === 'string' ? result.model.slice(0, 160) : null };
      } catch { throw failure(); }
    }
  };
}

const path = require("node:path");
const services = new Map([[mediaId, createMediaService()]]);
function serviceFor(botId, governor) {
  const enabled = process.env.BOTSTUDIO_WEB_BOT_SERVICES;
  const main = governor.runtimeRoot && governor.resolvedDataDir === path.join(governor.runtimeRoot, 'profiles', 'web-main');
  if (governor.mode !== 'ISOLATED_PROFILE' || !(enabled === '1' || (!enabled && main))) return null;
  if (botId !== mediaId) return null;
  if (!main && process.env.BUTLER_URL) {
    return createMediaService(null, 800, { origin: process.env.BUTLER_URL });
  }
  return services.get(botId) || null;
}

function registerBotServices({ router, security, governor, contract, facade }) {
  router.on('GET', contract.ENDPOINTS.BOT_INBOX, async ({ res, params }) => {
    const botId = params.id;
    try {
      const service = serviceFor(botId, governor);
      if (!service || !facade.readBotsDocWithHash().state.bots.some(b => b.id === botId)) {
        return security.sendJson(res, 200, { ok: true, available: false, botId });
      }
      return security.sendJson(res, 200, await service.inbox());
    } catch {
      return security.sendError(res, 503, 'BOT_SERVICE_UNAVAILABLE', failure().message);
    }
  });
}
module.exports = { mediaId, registerBotServices, serviceFor, createMediaService, chatDeadlineMs, serviceOrigin };
