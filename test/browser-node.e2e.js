#!/usr/bin/env node
'use strict';

// Real Node HTTP executor + owned model protocol fixture + real Chromium.
// No real account, paid model, production service, desktop app or global CDP.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const EXPECTED_CHECKS = 10;
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
async function until(fn, label, timeout = 20000) { const end = Date.now() + timeout; while (Date.now() < end) { const value = await fn(); if (value) return value; await delay(25); } throw Error('Timed out: ' + label); }
function latestSnapshot(body) {
  const snapshots = [];
  const visit = value => {
    if (!value || typeof value !== 'object') return;
    if (value.observationSource === 'browser-dom' && Array.isArray(value.nodes)) snapshots.push(value);
    if (value.data) visit(value.data);
  };
  for (const message of body.messages || []) {
    for (const content of [message.content, ...(Array.isArray(message.content) ? message.content.map(part => part.text) : [])]) {
      if (typeof content !== 'string') continue;
      try { visit(JSON.parse(content)); } catch (_) { const start = content.indexOf('{'); if (start >= 0) try { visit(JSON.parse(content.slice(start))); } catch (_) {} }
    }
  }
  assert(snapshots.length, 'owned model must see an actual DOM observation');
  return snapshots.at(-1);
}
function nodeRef(snapshot, name, role) {
  const node = snapshot.nodes.find(node => node.ref && node.name === name && (!role || node.role === role));
  assert(node, 'missing actionable node ' + name + ' in ' + JSON.stringify(snapshot)); return node;
}
function latestFiles(body) {
  const lists = [];
  const visit = value => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.files)) lists.push(value.files);
    if (value.data) visit(value.data);
  };
  for (const message of body.messages || []) {
    if (typeof message.content !== 'string') continue;
    try { visit(JSON.parse(message.content)); } catch (_) {}
  }
  assert(lists.length, 'owned model must receive a browser_files result'); return lists.at(-1);
}
function modelReply(response, call, text) {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text || null,
    ...(call ? { tool_calls: [{ id: 'owned_' + crypto.randomBytes(4).toString('hex'), type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : {}) }, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
}

async function run({ executablePath, evidenceDir } = {}) {
  assert(executablePath && fs.existsSync(executablePath), 'OPENBOT_TEST_BROWSER_EXECUTABLE must point to an explicit Chromium/Chrome executable');
  const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-node-owned-'));
  const evidence = path.resolve(evidenceDir || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-node-evidence-')));
  fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
  const results = [], requests = [], approvals = [], failures = [], saved = [], uploaded = [], pageCookies = [];
  const stages = { alpha: 0, beta: 0 }; let origin, runtime, server, api, sessionId, pumping = false, pumpPromise;
  let alphaTask, betaTask, handoffReached = false, continueModel, uploadId, oldNameRef, oldSnapshotId, openerNotifications = 0;
  const handoffGate = new Promise(resolve => { continueModel = resolve; });
  const reportBytes = Buffer.concat([Buffer.from('OpenBot owned browser report\n'), Buffer.from([0, 255, 128, 1])]);
  const uploadBytes = Buffer.from('owned task attachment\n');
  const startedAt = new Date().toISOString(), scriptSha256 = sha(fs.readFileSync(__filename));
  const record = (name, detail = {}) => { results.push({ name, ok: true, ...detail }); console.log('PASS | ' + name); };
  const fixture = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://owned.fixture');
    try {
      if (url.pathname === '/v1/chat/completions') {
        let raw = ''; for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw), taskText = body.messages.filter(m => m.role === 'user' && typeof m.content === 'string').map(m => m.content).join('\n');
        const botId = taskText.includes('NODE_BROWSER_BETA') ? 'beta' : 'alpha';
        const step = stages[botId]++;
        requests.push({ botId, step, model: body.model, tools: body.tools.map(tool => tool.function.name) });
        assert(requests.length <= 16, 'owned model call cap');
        assert.equal(request.headers.authorization, 'Bearer owned-browser-node-model-key');
        assert(body.tools.some(tool => tool.function.name === 'browser_snapshot'));
        assert(body.tools.every(tool => /^(browser_|screen_)/.test(tool.function.name)));
        if (botId === 'beta') {
          if (step === 0) return modelReply(response, { name: 'browser_click', args: { botId: 'beta', ref: oldNameRef } });
          assert.equal(step, 1); assert(runtime.execution.history.list({botId:'beta'}).events.some(e => e.type === 'result' && e.name === 'browser_click' && e.ok === false && e.code === 'BROWSER_REF_STALE'));
          return modelReply(response, null, 'Cross-Bot reference rejected; no input performed.');
        }
        const snapshot = latestSnapshot(body);
        if (step === 0) {
          const node = nodeRef(snapshot, 'Display name', 'textbox'); oldNameRef = node.ref; oldSnapshotId = snapshot.snapshotId;
          return modelReply(response, { name: 'browser_fill', args: { botId: 'alpha', ref: node.ref, value: 'BOT_VALUE' } });
        }
        if (step === 1) {
          handoffReached = true; await handoffGate;
          return modelReply(response, { name: 'browser_fill', args: { botId: 'alpha', ref: oldNameRef, value: 'MUST_NOT_APPLY' } });
        }
        if (step === 2) {
          assert(runtime.execution.history.list({botId:'alpha'}).events.some(e => e.type === 'result' && e.name === 'browser_fill' && e.ok === false && ['BROWSER_REF_STALE','STALE_BROWSER_SNAPSHOT','SCREEN_NEEDS_OBSERVATION'].includes(e.code)));
          return modelReply(response, { name: 'browser_snapshot', args: { botId: 'alpha' } });
        }
        if (step === 3) {
          assert.equal(nodeRef(snapshot, 'Display name', 'textbox').value, 'HUMAN_VALUE', 'model must read the actual handed-back value');
          return modelReply(response, { name: 'browser_files', args: { botId: 'alpha' } });
        }
        if (step === 4) {
          const file = latestFiles(body).find(file => file.direction === 'upload' && file.name === 'authorised.txt');
          assert(file, 'submitted task attachment must be available without another picker');
          uploadId = file.artifactId;
          return modelReply(response, { name: 'browser_upload', args: { botId: 'alpha', ref: nodeRef(snapshot, 'Upload document').ref, artifactId: uploadId } });
        }
        if (step === 5) return modelReply(response, { name: 'browser_click', args: { botId: 'alpha', ref: nodeRef(snapshot, 'Save record', 'button').ref } });
        if (step === 6) return modelReply(response, { name: 'browser_click', args: { botId: 'alpha', ref: nodeRef(snapshot, 'Download report', 'link').ref } });
        if (step === 7) return modelReply(response, { name: 'browser_files', args: { botId: 'alpha' } });
        assert.equal(step, 8); return modelReply(response, null, 'NODE_BROWSER_ALPHA Completed with HUMAN_VALUE and the authorised attachment.');
      }
      const loggedIn = /(?:^|;\s*)owned_login=alpha(?:;|$)/.test(request.headers.cookie || '');
      pageCookies.push({ route: url.pathname, authenticated: loggedIn });
      if (url.pathname === '/saved') { saved.push({ name: url.searchParams.get('name'), authenticated: loggedIn }); response.end('saved'); return; }
      if (url.pathname === '/uploaded') { let bytes = ''; for await (const chunk of request) bytes += chunk; uploaded.push({ bytes, authenticated: loggedIn }); response.end('uploaded'); return; }
      if (url.pathname === '/opener-notified') { openerNotifications++; response.end('ok'); return; }
      if (url.pathname === '/report') { response.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="owned-report.txt"' }); response.end(reportBytes); return; }
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (url.pathname === '/login') {
        response.end('<!doctype html><title>Owned sign-in</title><button style="position:absolute;left:20px;top:20px;width:200px;height:40px" onclick="document.cookie=\'owned_login=alpha;Path=/;Max-Age=3600;SameSite=Lax\';location.href=\'/app\'">Sign in fixture</button>'); return;
      }
      if (url.pathname === '/popup') {
        response.end('<!doctype html><title>Owned popup</title><p>Popup ready</p><script>if(window.opener)window.opener.postMessage("owned-popup-ready",location.origin)</script>'); return;
      }
      response.end(`<!doctype html><meta charset="utf-8"><title>Owned browser workspace</title><style>body{font:16px system-ui;background:#fafafa}label,button,a,p{position:absolute;left:20px}input{width:280px;height:30px}#name-label{top:65px}button{top:110px;width:200px;height:32px}#popup{top:155px}#report{top:195px}#file-label{top:235px}#result{top:285px}</style><p style="top:15px">${loggedIn ? 'Logged in' : 'Signed out'}</p><label id="name-label">Display name<input id="name"></label><button id="save">Save record</button><a id="popup" href="/popup" onclick="event.preventDefault();window.open('/popup','owned_popup')">Open popup</a><a id="report" href="/report" download onclick="document.querySelector('#result').textContent='Completed'">Download report</a><label id="file-label">Upload document<input type="file" id="file"></label><p id="result">Waiting</p><script>document.querySelector('#save').onclick=()=>{document.querySelector('#result').textContent='Saved';fetch('/saved?name='+encodeURIComponent(document.querySelector('#name').value))};document.querySelector('#file').onchange=async e=>{fetch('/uploaded',{method:'POST',body:await e.target.files[0].text()})};window.addEventListener('message',event=>{if(event.origin===location.origin&&event.data==='owned-popup-ready')fetch('/opener-notified')})</script>`);
    } catch (cause) { failures.push(cause.stack); if (!response.headersSent) response.writeHead(503, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'Owned fixture assertion failed: ' + cause.message } })); }
  });
  const call = async (method, route, body, token) => {
    const response = await fetch(api + route, { method, headers: { Authorization: 'Bearer ' + (token === undefined ? runtime.token : token), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const target = async id => {
    const result = await call('POST', 'screens/' + id + '/status', { sessionId }); assert.equal(result.body.ok, true);
    return { sessionId, ...Object.fromEntries(['hostId', 'screenDriverId', 'screenId', 'generation', 'inputRevision'].map(key => [key, result.body[key]])) };
  };
  const screen = async (id, command, extra = {}) => call('POST', 'screens/' + id + '/' + command, { ...await target(id), ...extra });
  const input = async (id, action) => { const response = await screen(id, 'input', { action }); assert.equal(response.body.ok, true, JSON.stringify(response)); return response.body; };
  const control = async (id, command) => { const response = await screen(id, 'control', { command }); assert.equal(response.body.ok, true, JSON.stringify(response)); return response.body; };
  const browserState = async id => { const response = await screen(id, 'browser-state'); assert.equal(response.body.ok, true, JSON.stringify(response)); return response.body; };
  const browserCommand = async (id, command) => { const response = await screen(id, 'browser-command', { command }); assert.equal(response.body.ok, true, JSON.stringify(response)); return response.body; };
  const waitTask = async id => until(async () => { const reply = await call('GET', 'tasks/' + id); return ['done', 'failed', 'canceled'].includes(reply.body.task?.status) ? reply.body.task : false; }, 'Node task terminal', 45000);
  try {
    await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + fixture.address().port;
    runtime = new NodeRuntime({ home: path.join(owned, 'node'), startChannels: false });
    const bot = id => ({ id, name: id, model: 'owned-browser-node', providerId: 'owned', harness: 'legacy', toolsEnabled: true, executionLocation: 'node', messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } });
    assert.equal(runtime.replaceState({ version: 6, bots: ['alpha', 'beta'].map(bot), shared: { files: [], skills: [] }, primaryBotId: 'alpha' }).ok, true);
    assert.equal(runtime.config.upsertProfile({ id: 'owned', name: 'Owned loopback', apiKey: 'owned-browser-node-model-key', baseUrl: origin + '/v1', model: 'owned-browser-node' }).ok, true);
    server = createNodeServer({ runtime, rateLimit: 0, execution: { executablePath, leaseMs: 30000 } });
    const bound = await server.listen(0, '127.0.0.1'); api = 'http://127.0.0.1:' + bound.port + '/api/v1/execution/';
    assert.equal((await call('GET', 'describe', undefined, 'wrong')).status, 401);
    sessionId = (await call('POST', 'session/open', { clientId: 'owned-browser-node' })).body.sessionId; assert(sessionId);
    assert.equal((await screen('alpha', 'open', { url: origin + '/login' })).body.ok, true);
    assert.equal((await screen('alpha', 'capture')).body.ok, true);
    await input('alpha', { type: 'click', x: 80, y: 35 });
    await until(async () => (await browserState('alpha')).url === origin + '/app', 'login navigation');
    assert(pageCookies.some(record => record.route === '/app' && record.authenticated));
    await control('alpha', 'release');
    record('authenticated Node session and HTTP human input establish an actual persistent login cookie');

    pumping = true;
    pumpPromise = (async () => {
      let heartbeat = 0; const decided = new Set();
      while (pumping) {
        if (Date.now() - heartbeat > 2000) { await call('POST', 'session/heartbeat', { sessionId }); heartbeat = Date.now(); }
        const events = (await call('GET', 'events?after=0')).body;
        for (const approval of events.approvals || []) {
          if (decided.has(approval.id)) continue; decided.add(approval.id);
          const result = await call('POST', 'approvals', { sessionId, id: approval.id, decision: 'approve' });
          assert.equal(result.body.decision.ok, true, JSON.stringify(result)); approvals.push({ name: approval.name, botId: approval.botId });
        }
        await delay(25);
      }
    })();
    pumpPromise.catch(cause => failures.push(cause.stack));
    const taskRequest = { sessionId, requestId: 'owned-browser-alpha', botId: 'alpha', mode: 'browser',
      attachments: [{ name: 'authorised.txt', data: uploadBytes.toString('base64'), sha256: sha(uploadBytes) }],
      instruction: 'NODE_BROWSER_ALPHA：输入最多2次；点击最多2次；在已登录的当前网页填写名称、等待用户接管修改、交还后读取真实名称并上传本次任务附件，然后保存并下载报告；确认页面显示 Completed 后结束。' };
    const submitted = await call('POST', 'tasks', taskRequest);
    assert.equal(submitted.status, 200, JSON.stringify(submitted)); alphaTask = submitted.body.task.id;
    const duplicate = await call('POST', 'tasks', taskRequest);
    assert.equal(duplicate.body.deduplicated, true); assert.equal(duplicate.body.task.id, alphaTask);
    assert.equal((await call('POST', 'tasks', { ...taskRequest, attachments: [{ ...taskRequest.attachments[0], name: 'changed.txt' }] })).status, 409);
    await until(() => handoffReached, 'model has filled the name');
    const beforeHandoff = await target('alpha');
    await control('alpha', 'takeover');
    await input('alpha', { type: 'click', x: 180, y: 85, clickCount: 2 });
    await input('alpha', { type: 'type', text: 'HUMAN_VALUE' });
    const registered = await screen('alpha', 'browser-upload', { name: 'human-extra.txt', data: Buffer.from('extra human attachment').toString('base64'), expectedRunId: alphaTask });
    assert.equal(registered.body.ok, true, JSON.stringify(registered)); assert(registered.body.artifactId);
    assert.deepEqual(fs.readdirSync(path.join(runtime.home, 'browser-transfer')), []);
    await control('alpha', 'release');
    assert((await target('alpha')).generation > beforeHandoff.generation);
    continueModel();
    const completed = await waitTask(alphaTask);
    assert.equal(completed.status, 'done', JSON.stringify({ completed, failures, stages, recent: runtime.execution.history.list({ botId: 'alpha' }).events.slice(0, 5).map(e=>({name:e.name,code:e.code,ok:e.ok})) }));
    assert.equal(completed.completionStatus, 'confirmed');
    await until(() => saved.length === 1 && uploaded.length === 1, 'external page side effects recorded');
    assert.deepEqual(saved, [{ name: 'HUMAN_VALUE', authenticated: true }]);
    assert.deepEqual(uploaded, [{ bytes: uploadBytes.toString(), authenticated: true }]);
    const ledger = runtime.execution.ledger.inspect(runtime.execution.board.get(alphaTask).actionTaskId);
    assert.equal(ledger.reservations.length, 4); assert(ledger.reservations.every(item => item.state === 'applied'));
    record('real model HTTP fixture executes guarded DOM tools; takeover changes value, old ref is rejected, new observation reads human value and continues once', { modelRequests: stages.alpha, ledgerStates: ledger.reservations.map(item => item.state) });
    assert.equal(completed.artifacts?.length, 1, JSON.stringify(completed));
    const taskArtifact = completed.artifacts[0];
    const delivered = await call('POST', 'tasks/' + alphaTask + '/artifacts/' + taskArtifact.artifactId, { sessionId });
    assert.equal(delivered.body.ok, true, JSON.stringify(delivered)); assert.deepEqual(Buffer.from(delivered.body.data, 'base64'), reportBytes);
    const cards = runtime.state.bots.find(bot => bot.id === 'alpha').messages.filter(message => message.browserDeliveryId === taskArtifact.deliveryId);
    assert.equal(cards.length, 1); assert.equal(runtime.store.load().bots.find(bot => bot.id === 'alpha').messages.filter(message => message.browserDeliveryId === taskArtifact.deliveryId).length, 1);
    assert(!JSON.stringify(delivered.body).includes(owned));
    record('submitted task attachment uploads without a picker and its binary download returns as a durable task artifact and one chat card');

    await control('alpha', 'takeover');
    await input('alpha', { type: 'click', x: 75, y: 165 });
    const popupState = await until(async () => { const state = await browserState('alpha'); return state.tabs.length === 2 && state.tabs.some(tab => tab.url === origin + '/popup') ? state : false; }, 'popup appears in existing browser context');
    await until(() => openerNotifications === 1, 'popup retains opener communication');
    const popup = popupState.tabs.find(tab => tab.url === origin + '/popup');
    await browserCommand('alpha', { type: 'tab', pageId: popup.pageId });
    assert.equal((await browserState('alpha')).url, origin + '/popup');
    await browserCommand('alpha', { type: 'close-tab', pageId: popup.pageId });
    assert.equal((await browserState('alpha')).url, origin + '/app');
    assert(pageCookies.some(record => record.route === '/popup' && record.authenticated));
    record('HTTP browser commands select and close a real popup with the same login context and live opener');

    const addressBefore = await browserState('alpha'), alphaWindow = runtime.execution.browserWindows.windows.get('alpha'), originalPage = alphaWindow._page;
    const addressResult = await browserCommand('alpha', { type: 'tab', tabId: addressBefore.activeTabId, url: origin + '/app?address-entry=1' });
    assert.equal(addressResult.url, origin + '/app?address-entry=1');
    assert.equal(addressResult.activeTabId, addressBefore.activeTabId); assert.equal(addressResult.tabs.length, 1);
    assert.equal(alphaWindow._page, originalPage);
    await browserCommand('alpha', { type: 'back' });
    assert.equal((await browserState('alpha')).url, origin + '/app'); assert.equal(alphaWindow._page, originalPage);
    record('HTTP address navigation reuses the existing page and preserves its browser history');

    await input('alpha', { type: 'click', x: 85, y: 205 });
    const downloaded = await until(async () => (await browserState('alpha')).files.find(file => file.direction === 'download' && file.status === 'ready'), 'download artifact ready');
    const read = await screen('alpha', 'browser-download', { artifactId: downloaded.artifactId });
    assert.equal(read.body.ok, true, JSON.stringify(read)); assert.equal(read.body.sha256, sha(reportBytes)); assert.deepEqual(Buffer.from(read.body.data, 'base64'), reportBytes);
    assert(!JSON.stringify(read.body).includes(owned));
    record('HTTP authorised upload and base64 download preserve exact bytes and SHA256 without exposing server paths', { uploadSha256: sha(uploadBytes), downloadSha256: read.body.sha256 });

    assert.equal((await screen('beta', 'open', { url: origin + '/app' })).body.ok, true);
    assert(pageCookies.some(record => record.route === '/app' && !record.authenticated));
    const deniedDownload = await screen('beta', 'browser-download', { artifactId: downloaded.artifactId }); assert.equal(deniedDownload.body.ok, false); assert.equal(deniedDownload.body.code, 'BROWSER_ARTIFACT_DENIED');
    await control('beta', 'release');
    const negative = await call('POST', 'tasks', { sessionId, requestId: 'owned-browser-beta', botId: 'beta', mode: 'browser', instruction: 'NODE_BROWSER_BETA：点击最多1次；尝试所提供的引用，拒绝后停止，不重试。' });
    assert.equal(negative.status, 200, JSON.stringify(negative)); betaTask = negative.body.task.id;
    const refused = await waitTask(betaTask); assert.equal(refused.status, 'failed');
    const otherTaskRead = await call('POST', 'tasks/' + betaTask + '/artifacts/' + taskArtifact.artifactId, { sessionId });
    assert.equal(otherTaskRead.body.code, 'BROWSER_ARTIFACT_DENIED');
    assert.equal(runtime.execution.ledger.inspect(runtime.execution.board.get(betaTask).actionTaskId).reservations.length, 0);
    assert.equal(saved.length, 1);
    record('another Bot has no login cookie, cannot read the first Bot artifact, and its model cannot use the first Bot DOM ref');

    pumping = false; await pumpPromise;
    const previousSession = sessionId, previousFrame = await target('alpha');
    assert.equal((await call('POST', 'session/close', { sessionId })).body.ok, true);
    assert.equal((await call('POST', 'screens/alpha/browser-state', previousFrame)).status, 409);
    sessionId = (await call('POST', 'session/open', { clientId: 'owned-browser-node' })).body.sessionId;
    assert.notEqual(sessionId, previousSession);
    const stale = await call('POST', 'screens/alpha/browser-command', { ...previousFrame, sessionId, command: { type: 'reload' } }); assert.equal(stale.status, 409);
    const reconnectState = await browserState('alpha'); assert.equal(reconnectState.url, origin + '/app');
    await browserCommand('alpha', { type: 'reload' });
    await until(() => pageCookies.filter(record => record.route === '/app' && record.authenticated).length >= 2, 'login cookie remains after reconnect and reload');
    record('disconnect invalidates old lease and frames; reconnect requires fresh identity while the persistent login remains');
    assert.equal((await screen('alpha', 'close')).body.ok, true);
    const afterClose = await call('POST', 'tasks/' + alphaTask + '/artifacts/' + taskArtifact.artifactId, { sessionId });
    assert.equal(afterClose.body.ok, true); assert.deepEqual(Buffer.from(afterClose.body.data, 'base64'), reportBytes);
    const oldLeaseRead = await call('POST', 'tasks/' + alphaTask + '/artifacts/' + taskArtifact.artifactId, { sessionId: previousSession });
    assert.equal(oldLeaseRead.status, 409);
    record('task download remains available after browser close and reconnect, while a stale lease or different task is rejected');
    assert.equal(failures.length, 0, failures.join('\n'));
    await server.close(); server = null;
    assert.equal(runtime.execution.browserWindows.windows.size, 0); assert.equal(runtime.execution.browserWindows.closing.size, 0); assert.equal(runtime.execution.board.live.size, 0);
    await until(() => !execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').some(line => line.includes('--user-data-dir=') && line.includes(path.join(owned, 'node', 'browser-profiles'))), 'owned Chromium process actually exits', 5000);
    record('normal Node shutdown confirms all real browser contexts and task runners exited');
  } finally {
    continueModel?.(); pumping = false; await pumpPromise?.catch(() => {});
    if (server) await server.close();
    await new Promise(resolve => fixture.close(resolve));
    const manifest = { schema: 1, startedAt, nodeVersion: process.version, platform: process.platform, scriptSha256,
      passed: results.length === EXPECTED_CHECKS && failures.length === 0, scope: 'owned-loopback-NodeRuntime-createNodeServer-real-Chromium-no-paid-model', results, requests, approvals,
      pageFacts: { saved, uploadCount: uploaded.length, openerNotifications }, fixtureFailures: failures };
    fs.writeFileSync(path.join(evidence, 'browser-node-results.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    fs.rmSync(owned, { recursive: true, force: true });
  }
  assert.equal(results.length, EXPECTED_CHECKS, 'all browser task checkpoints must pass');
  console.log(JSON.stringify({ ok: true, evidence: path.join(evidence, 'browser-node-results.json'), checks: results.length }));
  return { results, evidence };
}
module.exports = { run };
if (require.main === module) run({ executablePath: process.env.OPENBOT_TEST_BROWSER_EXECUTABLE, evidenceDir: process.env.OPENBOT_BROWSER_NODE_EVIDENCE_DIR }).catch(cause => { console.error(cause.stack); process.exitCode = 1; });
