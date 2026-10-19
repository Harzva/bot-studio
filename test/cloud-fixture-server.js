#!/usr/bin/env node
'use strict';
// Owned acceptance pages/model protocol only. This service has no model keys,
// shell, JavaScript-evaluation endpoint, or access to OpenBot's private home.
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const assert = require('assert/strict');
const KEYS = { alpha: 'OWNED_CLOUD_ALPHA', beta: 'OWNED_CLOUD_BETA' };
const IDS = { alpha: 'wave_scout', beta: 'wave_verify' };
const json = (res, body, status = 200) => {
  if (!res.destroyed) { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); }
};
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
function reply(res, body, text, calls) {
  json(res, { model: body.model, choices: [{ message: { role: 'assistant', content: text || null,
    ...(calls ? { tool_calls: calls } : {}) }, finish_reason: calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
}
function toolResults(body, name) {
  const names = new Map(body.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls || []).map(c => [c.id, c.function.name]));
  return body.messages.filter(m => m.role === 'tool' && names.get(m.tool_call_id) === name).map(m => JSON.parse(m.content));
}
async function bodyOf(req) {
  let raw = '', size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 4 * 1024 * 1024) throw Error('Fixture body limit'); raw += chunk; }
  return JSON.parse(raw || '{}');
}
function equalSecret(given, expected) {
  return crypto.timingSafeEqual(crypto.createHash('sha256').update(String(given)).digest(), crypto.createHash('sha256').update(expected).digest());
}
function createCloudFixture(options = {}) {
  const token = String(options.controlToken || '');
  if (token.length < 24) throw Error('Fixture requires an independent private control token');
  const pageOrigin = String(options.pageOrigin || 'http://127.0.0.1:4720').replace(/\/$/, '');
  const state = { run: '', requests: [], pages: [], effects: [], errors: [], startedAt: Date.now() };
  const held = new Set();
  const allowedRun = run => /^[a-z0-9]{10,40}$/.test(run || '') && run === state.run;
  const server = http.createServer(async (req, res) => {
    let entry;
    try {
      const url = new URL(req.url, 'http://fixture');
      if (url.pathname === '/health' && req.method === 'GET') return json(res, { ok: true, fixture: 'owned-cloud-acceptance' });
      if (url.pathname === '/state' || url.pathname === '/reset') {
        if (!equalSecret(req.headers.authorization || '', 'Bearer ' + token)) return json(res, { ok: false, message: 'Unauthorized' }, 401);
        if (url.pathname === '/state' && req.method === 'GET') return json(res, { ok: true, ...state });
        if (url.pathname === '/reset' && req.method === 'POST') {
          if ([...held].some(item => !item.closed)) return json(res, { ok: false, message: 'Owned model request still active' }, 409);
          const body = await bodyOf(req);
          if (!/^[a-z0-9]{10,40}$/.test(body.run || '')) return json(res, { ok: false, message: 'Invalid run' }, 400);
          Object.assign(state, { run: body.run, requests: [], pages: [], effects: [], errors: [], startedAt: Date.now() });
          held.clear(); return json(res, { ok: true, run: state.run });
        }
        return json(res, { ok: false }, 405);
      }
      const page = url.pathname.match(/^\/page\/(alpha|beta)$/);
      if (page && req.method === 'GET') {
        const role = page[1], run = url.searchParams.get('run');
        if (!allowedRun(run)) return json(res, { ok: false, message: 'Unknown owned run' }, 404);
        state.pages.push({ role, run, at: Date.now() });
        const title = 'CLOUD_' + role.toUpperCase() + '_ACTUAL_TITLE_' + run;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
          'Set-Cookie': 'OpenBotCloudRole=' + role + '; Path=/; SameSite=Strict' });
        res.end('<!doctype html><meta charset="utf-8"><title>' + title + '</title><link rel="icon" href="data:,">' +
          '<style>body{margin:0;font:20px system-ui;background:#fafafa;color:#151515}button{position:absolute;left:20px;top:20px;width:180px;height:50px}main{position:absolute;top:100px;left:20px}h1{font-size:23px}p{font-size:19px}</style>' +
          '<button id="owned">Owned manual action</button><main><h1>' + title + '</h1><p id="count">Count: 0</p><p>Only this owned acceptance page may be changed.</p></main>' +
          '<script>document.querySelector("button").onclick=async()=>{const r=await fetch("/effect/' + role + '?run=' + run + '",{method:"POST"});const b=await r.json();if(b.ok)document.querySelector("#count").textContent="Count: "+b.count}</script>');
        return;
      }
      const effect = url.pathname.match(/^\/effect\/(alpha|beta)$/);
      if (effect && req.method === 'POST') {
        const role = effect[1], run = url.searchParams.get('run');
        if (!allowedRun(run)) return json(res, { ok: false }, 404);
        const cookieRole = String(req.headers.cookie || '').match(/(?:^|;\s*)OpenBotCloudRole=(alpha|beta)(?:;|$)/)?.[1] || '';
        state.effects.push({ role, run, cookieRole, at: Date.now() });
        return json(res, { ok: true, count: state.effects.filter(e => e.role === role).length });
      }
      const match = url.pathname.match(/^\/api\/(alpha|beta)\/v1\/chat\/completions$/);
      if (!match || req.method !== 'POST') return json(res, { ok: false, message: 'Not found' }, 404);
      const role = match[1];
      assert.equal(req.headers.authorization, 'Bearer ' + KEYS[role], 'Owned model credential mismatch');
      const body = await bodyOf(req);
      assert.equal(body.model, 'owned-cloud-' + role, 'Owned model name mismatch');
      assert(!body.stream, 'Owned model uses non-streaming tools protocol');
      const text = body.messages.filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
      const marker = text.match(/CLOUD_(HAPPY|CANCEL)_([a-z0-9]{10,40})_(ALPHA|BETA)/);
      assert(marker && allowedRun(marker[2]) && marker[3].toLowerCase() === role, 'Owned task/run mismatch');
      assert(state.requests.length < 20, 'Owned cloud request cap');
      entry = { role, run: marker[2], scenario: marker[1], at: Date.now(), model: body.model };
      state.requests.push(entry); res.on('close', () => { entry.closed = true; });
      assert(body.tools?.length && body.tools.every(t => t.function.name.startsWith('screen_')), 'Only browser tools are allowed');
      if (marker[1] === 'CANCEL') { entry.held = true; held.add(entry); return; }
      const opened = toolResults(body, 'screen_open');
      if (!opened.length) {
        entry.phase = 'open';
        return reply(res, body, null, [call('cloud_open_' + role, 'screen_open', { botId: IDS[role], url: pageOrigin + '/page/' + role + '?run=' + state.run })]);
      }
      assert.equal(opened.length, 1); assert(opened[0].ok, 'Node browser open must succeed');
      const frames = body.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'image_url') : []);
      assert(frames.length && frames.at(-1).image_url.url.startsWith('data:image/png;base64,') && frames.at(-1).image_url.url.length > 1000, 'Actual cloud Chromium screenshot must reach model');
      entry.phase = 'observed'; entry.sawActualImage = true;
      return reply(res, body, 'CLOUD_' + role.toUpperCase() + '_ACTUAL_TITLE_' + state.run);
    } catch (error) {
      const message = error.code === 'ERR_ASSERTION' ? String(error.message).split('\n')[0] : String(error.message || error);
      if (entry) entry.fixtureError = message;
      state.errors.push({ message, at: Date.now() }); json(res, { error: { message: 'Owned fixture rejected request: ' + message } }, 503);
    }
  });
  return { server, state };
}
module.exports = { createCloudFixture };
if (require.main === module) {
  const token = process.env.OPENBOT_FIXTURE_CONTROL_TOKEN_FILE
    ? fs.readFileSync(process.env.OPENBOT_FIXTURE_CONTROL_TOKEN_FILE, 'utf8').trim() : process.env.OPENBOT_FIXTURE_CONTROL_TOKEN;
  const fixture = createCloudFixture({ controlToken: token, pageOrigin: process.env.OPENBOT_FIXTURE_PAGE_ORIGIN });
  fixture.server.listen(Number(process.env.OPENBOT_FIXTURE_PORT || 4720), process.env.OPENBOT_FIXTURE_HOST || '0.0.0.0', () => console.log('Owned cloud acceptance fixture ready'));
  const stop = () => { fixture.server.closeAllConnections(); fixture.server.close(() => process.exit(0)); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
