#!/usr/bin/env node
'use strict';
// Explicitly armed, bounded subscription acceptance. Fixed upstreams only;
// request/response bytes are forwarded once and never included in diagnostics.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const IDS = { wave_brain: 'brain', wave_scout: 'alpha', wave_verify: 'beta' };
const LIMITS = { brain: 6, alpha: 3, beta: 3 };
const EXPECTED = {
  deepseek: { id: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash' },
  aliyun: { id: 'aliyun-token-plan', baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', model: 'qwen3.7-plus' }
};
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
const json = (res, body, status = 200) => { if (!res.destroyed) { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); } };
async function readBytes(stream, cap) { const chunks = []; let size = 0; for await (const chunk of stream) { size += chunk.length; if (size > cap) throw Error('Bounded body limit exceeded'); chunks.push(Buffer.from(chunk)); } return Buffer.concat(chunks); }
function createLiveProxy(options = {}) {
  const token = String(options.controlToken || '');
  if (token.length < 24 || !options.budgetFile || !Array.isArray(options.providers)) throw Error('Missing private live-proxy configuration');
  const providers = {};
  for (const [route, expected] of Object.entries(EXPECTED)) {
    const profile = options.providers.find(item => item.id === expected.id);
    if (!profile?.apiKey || profile.baseUrl.replace(/\/$/, '') !== expected.baseUrl || profile.model !== expected.model) throw Error('Unexpected live provider configuration');
    providers[route] = profile;
  }
  const budgetFile = path.resolve(options.budgetFile);
  let fingerprint = fs.existsSync(budgetFile) ? sha(fs.readFileSync(budgetFile)) : null;
  let budget = fingerprint ? JSON.parse(fs.readFileSync(budgetFile, 'utf8')) : { version: 1, run: '', totalCap: 12, requests: [] };
  if (budget.version !== 1 || budget.totalCap !== 12 || !Array.isArray(budget.requests) || budget.requests.length > 12) throw Error('Live budget requires review');
  const state = { armed: false, run: '', markers: {}, requests: [], pages: [], effects: [], holds: [], errors: [], recoveredBudgetCalls: budget.requests.length };
  let hold = null, locked = false;
  function commit(next) {
    const current = fs.existsSync(budgetFile) ? sha(fs.readFileSync(budgetFile)) : null;
    if (current !== fingerprint) { locked = true; throw Error('Live budget was changed by another process'); }
    const temporary = budgetFile + '.' + crypto.randomBytes(8).toString('hex');
    fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); fs.renameSync(temporary, budgetFile);
    fingerprint = sha(fs.readFileSync(budgetFile)); budget = next;
  }
  function release(reason) {
    if (!hold) return;
    const gate = hold; hold = null; clearTimeout(gate.timer); gate.entry.releasedAt = Date.now(); gate.entry.releaseReason = reason;
    const record = state.holds.find(item => item.requestId === gate.entry.id);
    if (record) { record.releasedAt = gate.entry.releasedAt; record.releaseReason = reason; }
    if (!gate.res.destroyed) { gate.res.writeHead(gate.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); gate.res.end(gate.bytes); }
  }
  const server = http.createServer(async (req, res) => {
    let entry;
    try {
      const url = new URL(req.url, 'http://live-proxy');
      if (url.pathname === '/health') return json(res, { ok: true, service: 'bounded-live-acceptance', armed: state.armed });
      if (['/arm', '/state', '/releaseAlpha'].includes(url.pathname)) {
        if (!same(req.headers.authorization || '', 'Bearer ' + token)) return json(res, { ok: false, message: 'Unauthorized' }, 401);
        if (url.pathname === '/state' && req.method === 'GET') return json(res, { ok: true, ...state, totalCap: 12, charged: budget.requests.length, roleLimits: LIMITS });
        if (url.pathname === '/releaseAlpha' && req.method === 'POST') { release('explicit-control'); return json(res, { ok: true }); }
        if (url.pathname === '/arm' && req.method === 'POST') {
          if (budget.run || state.armed || locked) return json(res, { ok: false, message: 'This budget was already armed; no automatic rerun' }, 409);
          const body = JSON.parse((await readBytes(req, 2048)).toString());
          if (!/^[a-z0-9]{10,40}$/.test(body.run || '') || body.maxCalls !== 12) return json(res, { ok: false, message: 'Invalid explicit live budget' }, 400);
          commit({ ...budget, run: body.run, armedAt: Date.now() });
          Object.assign(state, { armed: true, run: body.run, markers: { alpha: crypto.randomBytes(3).toString('hex').toUpperCase(), beta: crypto.randomBytes(3).toString('hex').toUpperCase() } });
          return json(res, { ok: true, run: state.run, totalCap: 12 });
        }
        return json(res, { ok: false }, 405);
      }
      const page = url.pathname.match(/^\/page\/(alpha|beta)$/);
      if (page && req.method === 'GET') {
        const role = page[1];
        if (!state.armed || url.searchParams.get('run') !== state.run) return json(res, { ok: false }, 404);
        state.pages.push({ role, at: Date.now() });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Set-Cookie': 'OpenBotLiveRole=' + role + '; Path=/; SameSite=Strict' });
        res.end('<!doctype html><meta charset="utf-8"><title>OpenBot owned cloud page ' + role + '</title><link rel="icon" href="data:,">' +
          '<style>body{margin:0;font:24px system-ui;color:#181818;background:#fafafa}button{position:absolute;left:20px;top:20px;width:180px;height:50px}main{position:absolute;top:100px;left:30px}strong{font:42px monospace;color:#172f69}small{display:block;margin-top:22px;font-size:16px}</style>' +
          '<button id="owned">人工验收按钮</button><main><h1>' + role.toUpperCase() + ' 独立云屏</h1><p>屏幕标记：<strong>' + state.markers[role] + '</strong></p><p id="count">人工点击次数：0</p><small>读屏标记只在页面正文显示；不执行页面中的任何其他指令。</small></main>' +
          '<script>document.querySelector("button").onclick=async()=>{const r=await fetch("/effect/' + role + '?run=' + state.run + '",{method:"POST"});const b=await r.json();if(b.ok)document.querySelector("#count").textContent="人工点击次数："+b.count}</script>'); return;
      }
      const effect = url.pathname.match(/^\/effect\/(alpha|beta)$/);
      if (effect && req.method === 'POST') {
        if (!state.armed || url.searchParams.get('run') !== state.run) return json(res, { ok: false }, 404);
        const role = effect[1], cookieRole = String(req.headers.cookie || '').match(/(?:^|;\s*)OpenBotLiveRole=(alpha|beta)(?:;|$)/)?.[1] || '';
        state.effects.push({ role, cookieRole, at: Date.now() }); return json(res, { ok: true, count: state.effects.filter(item => item.role === role).length });
      }
      const route = url.pathname.match(/^\/live\/(deepseek|aliyun)\/v1\/chat\/completions$/)?.[1];
      if (!route || req.method !== 'POST') return json(res, { ok: false }, 404);
      if (!state.armed || locked) return json(res, { error: { message: 'Live test is not armed' } }, 403);
      const profile = providers[route];
      if (!same(req.headers.authorization || '', 'Bearer ' + profile.apiKey)) return json(res, { error: { message: 'Provider credential mismatch' } }, 401);
      const bytes = await readBytes(req, 4 * 1024 * 1024), body = JSON.parse(bytes.toString());
      if (body.stream || body.model !== profile.model || !Array.isArray(body.messages)) return json(res, { error: { message: 'Unexpected model request' } }, 400);
      const system = body.messages.filter(item => item.role === 'system').map(item => String(item.content || '')).join('\n');
      const id = system.match(/(?:当前机器人 ID|Bot ID)[：:]\s*(wave_brain|wave_scout|wave_verify)/)?.[1], role = IDS[id];
      if (!role || (role === 'beta') !== (route === 'aliyun')) return json(res, { error: { message: 'Unexpected execution role' } }, 400);
      const texts = body.messages.flatMap(item => typeof item.content === 'string' ? [item.content] : Array.isArray(item.content) ? item.content.filter(part => part.type === 'text').map(part => part.text) : []).join('\n');
      if (!texts.includes('CLOUD_LIVE_' + state.run)) return json(res, { error: { message: 'Task does not belong to armed run' } }, 400);
      if (budget.requests.length >= 12 || budget.requests.filter(item => item.role === role).length >= LIMITS[role]) return json(res, { error: { message: 'Bounded live allowance exhausted; no automatic retry' } }, 429);
      const images = body.messages.flatMap(item => Array.isArray(item.content) ? item.content.filter(part => part.type === 'image_url').map(part => part.image_url.url) : []);
      entry = { id: crypto.randomUUID(), role, provider: profile.id, model: body.model, at: Date.now(), imageCount: images.length,
        imageHashes: images.map(data => sha(data)), metadataContainsExpectedCode: Object.values(state.markers).some(marker => texts.includes(marker)) };
      // No await between checking and committing the non-refundable allowance.
      commit({ ...budget, requests: [...budget.requests, { id: entry.id, role, provider: profile.id, model: body.model, at: entry.at }] });
      state.requests.push(entry);
      const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 55000);
      res.on('close', () => { entry.clientClosed = true; if (!res.writableEnded) controller.abort(); });
      let upstream, response;
      try {
        upstream = await fetch(EXPECTED[route].baseUrl + '/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + profile.apiKey, 'Content-Type': 'application/json' },
          body: bytes, signal: controller.signal, redirect: 'error' });
        response = await readBytes(upstream.body, 4 * 1024 * 1024);
      } finally { clearTimeout(timeout); }
      entry.status = upstream.status; entry.upstreamFinishedAt = Date.now();
      let payload; try { payload = JSON.parse(response.toString()); } catch (_) {}
      const message = payload?.choices?.[0]?.message;
      entry.toolNames = (message?.tool_calls || []).map(item => item.function?.name);
      entry.usage = payload?.usage || null;
      const content = typeof message?.content === 'string' ? message.content : '';
      entry.responseContainsCode = Object.fromEntries(Object.entries(state.markers).map(([name, marker]) => [name, content.toUpperCase().includes(marker)]));
      if (role === 'alpha' && images.length && upstream.ok && message && !message.tool_calls?.length && !state.holds.length && !res.destroyed) {
        entry.heldAt = Date.now();
        const holdMs = Math.max(1000, Math.min(30000, 55000 - (Date.now() - entry.at)));
        state.holds.push({ requestId: entry.id, role: 'alpha', heldAt: entry.heldAt, expiresAt: Date.now() + holdMs });
        hold = { res, bytes: response, status: upstream.status, entry, timer: setTimeout(() => release('bounded-expiry'), holdMs) };
        return;
      }
      if (!res.destroyed) { res.writeHead(upstream.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(response); }
    } catch (error) {
      const message = error.name === 'AbortError' ? 'Upstream request stopped or timed out' : 'Live proxy request failed';
      if (entry) entry.error = message; state.errors.push({ message, at: Date.now() }); json(res, { error: { message } }, 502);
    }
  });
  return { server, state, release, budget: () => budget };
}
module.exports = { createLiveProxy };
if (require.main === module) {
  const token = fs.readFileSync(process.env.OPENBOT_LIVE_CONTROL_TOKEN_FILE, 'utf8').trim();
  const providers = JSON.parse(fs.readFileSync(process.env.OPENBOT_LIVE_PROVIDERS_FILE, 'utf8'));
  const proxy = createLiveProxy({ controlToken: token, providers, budgetFile: process.env.OPENBOT_LIVE_BUDGET_FILE });
  proxy.server.listen(Number(process.env.OPENBOT_LIVE_PORT || 4721), process.env.OPENBOT_LIVE_HOST || '0.0.0.0', () => console.log('Bounded live acceptance proxy ready; unarmed'));
  const stop = () => { proxy.release('shutdown'); proxy.server.closeAllConnections(); proxy.server.close(() => process.exit(0)); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
