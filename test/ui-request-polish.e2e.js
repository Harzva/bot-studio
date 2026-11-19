#!/usr/bin/env node
'use strict';
// Real isolated Electron + owned localhost model fixture. No account, paid model,
// canonical app, or user profile is used. OPENBOT_E2E_APP optionally selects a
// review candidate; screenshots and the receipt are written under OPENBOT_E2E_OUT.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { gracefulClose } = require('./org-chart-fixtures');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');

const root = path.resolve(__dirname, '..');
const tempRoot = fs.realpathSync(os.tmpdir());
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(tempRoot, 'openbot-ui-request-polish-')));
const owned = fs.realpathSync(fs.mkdtempSync(path.join(tempRoot, 'openbot-ui-request-polish-profile-')));
const data = path.join(owned, 'data'), home = path.join(owned, 'home');
for (const dir of [output, data, home, path.join(owned, 'config'), path.join(owned, 'cache'), path.join(owned, 'state'), path.join(owned, 'tmp')]) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}
const apiKey = 'OWNED_UI_POLISH_FIXTURE_KEY';
const replyText = 'LOOPBACK_OPENBOT_REPLY: exact-copy-value\nsecond line';
const modelRequests = [];
const fixtureRequests = [];
const results = [];
const shots = [];
const exits = [], archives = [], pageErrors = [], consoleErrors = [], requestFailures = [];
let server, app, page, processExit, failed, narrowAvatarGeometry = null;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(50); }
  throw new Error('Timeout: ' + label);
}
function record(name, evidence) { results.push({ name, ok: true, evidence }); console.log('PASS | ' + name); }
async function shot(name) {
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(output, name + '.png') });
  shots.push(name + '.png');
}
async function replaceComposer(value) {
  const input = page.locator('#chat-input');
  await input.click(); await input.press('Meta+A'); await input.press('Backspace');
  if (value) await page.keyboard.insertText(value);
  assert.equal(await input.inputValue(), value, 'native keyboard input must update the real composer');
}
function makeBot() {
  return { id: 'ui_trace', name: 'Primary UI Trace', avatar: 'orbit', color: '#5b8cff', model: 'owned-ui-model',
    executionLocation: 'local', toolsEnabled: false, temperature: 0, persona: '本地 UI 验收', messages: [
      { role: 'bot', text: 'OLD_MESSAGE_WITHOUT_A_REQUEST_ID', ts: Date.now() - 10000 }
    ], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } };
}
function launchEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(OPENBOT_|GROKBOT_)/.test(key) || /(?:API_KEY|TOKEN|SECRET|PASSWORD)$/.test(key) ||
        ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE'].includes(key)) delete env[key];
  }
  Object.assign(env, { HOME: home, OPENBOT_USERDATA: data, XDG_CONFIG_HOME: path.join(owned, 'config'),
    XDG_CACHE_HOME: path.join(owned, 'cache'), XDG_STATE_HOME: path.join(owned, 'state'), TMPDIR: path.join(owned, 'tmp'),
    PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', TZ: 'UTC' });
  return env;
}
async function launch() {
  const candidate = process.env.OPENBOT_E2E_APP ? path.resolve(process.env.OPENBOT_E2E_APP) : '';
  app = await _electron.launch({ executablePath: candidate ? path.join(candidate, 'Contents/MacOS/OpenBot') : require('electron'),
    args: candidate ? [] : [root], cwd: root, env: launchEnv(), timeout: 45000 });
  processExit = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
  page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  page.on('requestfailed', request => requestFailures.push({ url: request.url(), error: request.failure()?.errorText || '' }));
  await page.waitForSelector('#chat-input');
  await page.waitForSelector('#sidebar-resize-handle');
  const identity = await app.evaluate(({ app }) => ({ appPath: app.getAppPath(), userData: app.getPath('userData'), version: app.getVersion(), packaged: app.isPackaged }));
  assert.equal(identity.userData, data, 'Electron uses only the owned temporary profile');
  assert.equal(identity.packaged, !!candidate, 'the selected executable matches the run mode');
  return identity;
}
async function closeApp() {
  if (!app) return;
  const closing = app;
  const proof = await gracefulClose(closing, output, { timeoutMs: 60000 });
  const exit = await processExit;
  assert.deepEqual(exit, { code: 0, signal: null }, 'Electron must exit through its normal quit path');
  assert.equal(proof.exitCode, 0); assert.equal(proof.signalCode, null); assert.equal(proof.processSignalSent, false);
  exits.push({ ...proof, exitCode: exit.code, signalCode: exit.signal, processSignalSent: false });
  const archive = await waitForProfileArchive({ home: data, timeoutMs: 120000 });
  assert(['complete', 'unused'].includes(archive.status), 'isolated profile shutdown archive must reach a terminal status');
  archives.push({ status: archive.status, archiveDirectory: archive.archiveDirectory || archive.destination || null });
  app = null; page = null; processExit = null;
}
function savedBot() { return new Store(data).load().bots.find(bot => bot.id === 'ui_trace'); }
async function runtimeDiagnostics() {
  let browser = null;
  if (page) {
    try { browser = await page.evaluate(async () => ({
      bodyText: document.body.innerText.slice(-5000),
      input: document.querySelector('#chat-input')?.value,
      inputDisabled: document.querySelector('#chat-input')?.disabled,
      send: document.querySelector('#btn-send') && { disabled: document.querySelector('#btn-send').disabled,
        title: document.querySelector('#btn-send').title, classes: document.querySelector('#btn-send').className },
      state: window.grokbot?.loadState ? await window.grokbot.loadState() : null,
      messageActionHits: Array.from(document.querySelectorAll('#messages .chat-message-more')).map(node => {
        const rect = node.getBoundingClientRect(), style = getComputedStyle(node), parentStyle = getComputedStyle(node.parentElement);
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return { label: node.getAttribute('aria-label'), rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          pointerEvents: style.pointerEvents, parentPointerEvents: parentStyle.pointerEvents, parentHovered: node.parentElement.matches(':hover'),
          hit: hit ? { tag: hit.tagName, className: hit.className, action: hit.dataset.chatAction || null } : null };
      }),
      bridgeMethods: Object.keys(window.grokbot || {}).filter(key => /chat|config|state|executor/i.test(key)),
      pendingUi: document.querySelector('#messages')?.innerText.slice(-2500)
    })); } catch (error) { browser = { error: error.message }; }
    try { await page.screenshot({ path: path.join(output, 'failure.png') }); } catch (_) {}
  }
  return { browser, narrowAvatarGeometry, fixtureRequests, modelRequests, pageErrors, consoleErrors, requestFailures,
    savedMessages: savedBot()?.messages?.map(message => ({ id: message.id || null, role: message.role, text: String(message.text || '').slice(0, 160), requestId: message.requestId || null, runId: message.runId || null })) || [] };
}

(async () => {
  server = http.createServer(async (req, res) => {
    const fixtureRequest = { method: req.method, path: req.url, authorizationPresent: !!req.headers.authorization };
    fixtureRequests.push(fixtureRequest);
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer ' + apiKey);
      let raw = ''; for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      fixtureRequest.model = body.model; fixtureRequest.stream = body.stream === true;
      assert.equal(body.model, 'owned-ui-model');
      modelRequests.push({ method: req.method, path: req.url, model: body.model, stream: body.stream === true });
      if (body.stream === true) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        const event = value => res.write('data: ' + JSON.stringify(value) + '\n\n');
        event({ model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }] });
        event({ model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } }));
      }
    } catch (error) {
      fixtureRequest.error = error.message;
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ apiKey, baseUrl: origin + '/v1', model: 'owned-ui-model' }), { mode: 0o600 });
  const store = new Store(data);
  assert.equal(store.save({ bots: [makeBot()], activeId: 'ui_trace', primaryBotId: 'ui_trace', orgMinimal: false,
    configOpen: false, view: 'chat', companionMode: 'quiet', shared: { files: [], skills: [] } }).ok, true);

  await launch();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1024, height: 900 });
  assert.equal(await page.locator('#sidebar').getAttribute('data-compact'), null,
    'a responsive viewport change does not enter manual compact mode');
  assert.equal(await page.evaluate(() => localStorage.getItem('openbot.sidebar.width.v1')), null,
    'initialization does not persist a default width');
  await page.setViewportSize({ width: 1280, height: 900 });
  await until(async () => (await page.locator('#messages .msg.bot').count()) >= 1, 'legacy message rendered');
  const legacy = page.locator('#messages .msg.bot[data-chat-index="0"]');
  await legacy.hover();
  assert.equal(await legacy.locator('[data-chat-action="copy-request-id"]').count(), 0,
    'old saved messages without a trace ID do not get an ID copy action');
  record('legacy saved message exposes Copy only; no request ID is fabricated');
  await shot('01-before');

  await page.evaluate(() => {
    window.__uiPolishClipboard = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async value => { window.__uiPolishClipboard.push(String(value)); }
    } });
    window.__uiPolishDone = [];
    window.grokbot.onDone(payload => window.__uiPolishDone.push(payload));
  });
  const initialRuntime = await page.evaluate(async () => ({
    state: await window.grokbot.loadState(),
    inputDisabled: document.querySelector('#chat-input').disabled,
    sendDisabled: document.querySelector('#btn-send').disabled,
    engineeringOpen: document.body.classList.contains('opc-native-engineering-open')
  }));
  assert.equal(initialRuntime.state.botMode, 'all');
  assert.equal(initialRuntime.inputDisabled, false);
  assert.equal(initialRuntime.sendDisabled, false);
  assert.equal(initialRuntime.engineeringOpen, false);
  await replaceComposer('OWNED_LOOPBACK_REQUEST_FOR_UI_POLISH');
  await page.locator('#btn-send').click();
  await until(async () => fixtureRequests.length > 0, 'owned model request reached the localhost fixture');
  await until(async () => await page.locator('#messages .msg.bot').evaluateAll(nodes => nodes.some(node => node.textContent.includes('LOOPBACK_OPENBOT_REPLY: exact-copy-value'))), 'owned model reply rendered');
  await until(async () => (await page.evaluate(() => window.__uiPolishDone || [])).length > 0, 'actual renderer done receipt received');
  const done = await page.evaluate(() => window.__uiPolishDone[0]);
  const messageId = done && done.messageId;
  const replyIndex = savedBot().messages.findIndex(message => message.id === messageId);
  const persisted = savedBot().messages[replyIndex];
  assert.equal(modelRequests.length, 1, 'one owned localhost model call completed');
  assert.equal(modelRequests[0].stream, false, 'the local executor call uses the real non-streaming model API');
  assert.ok(replyIndex > 0 && persisted, 'the actual completed reply is persisted');
  assert.equal(persisted.text, replyText);
  assert.ok(typeof persisted.requestId === 'string' && persisted.requestId.length > 0, 'the persisted reply has its real request ID');
  assert.equal(done.message.id, messageId, 'the visible renderer receipt and persisted message share the same message ID');
  assert.equal(done.message.requestId || done.message.runId, persisted.requestId,
    'the renderer ID is exactly the main-process message trace ID');
  record('isolated Electron completed one loopback model request and persisted the same true request ID delivered to the renderer', {
    messageId, requestId: persisted.requestId, modelRequests: modelRequests.length
  });

  const reply = page.locator('#messages .msg.bot[data-chat-index="' + replyIndex + '"]');
  await reply.hover();
  await reply.locator('[data-chat-action="toggle"]').click();
  assert.equal(await reply.locator('[role="menu"] [data-chat-action="copy-request-id"]').count(), 1);
  await shot('02-request-id-menu');
  await reply.locator('[data-chat-action="copy-request-id"]').click();
  assert.deepEqual(await page.evaluate(() => window.__uiPolishClipboard), [persisted.requestId], 'clipboard receives only the exact backend ID');
  await reply.hover();
  await reply.locator('[data-chat-action="toggle"]').click();
  await reply.locator('[data-chat-action="copy"]').click();
  assert.deepEqual(await page.evaluate(() => window.__uiPolishClipboard), [persisted.requestId, replyText], 'message copy preserves the exact stored text');
  record('both menu copy actions write exact persisted strings through an isolated clipboard spy');
  await page.waitForFunction(() => !document.querySelector('#toast')?.classList.contains('show'), null, { timeout: 6000 });

  const handle = page.locator('#sidebar-resize-handle');
  const bounds = await handle.boundingBox();
  const startX = bounds.x + bounds.width / 2;
  const startWidth = await page.locator('#sidebar').evaluate(node => node.getBoundingClientRect().width);
  await page.mouse.move(startX, Math.min(260, bounds.y + 180));
  await page.mouse.down();
  await page.mouse.move(startX + 68 - startWidth, Math.min(260, bounds.y + 180), { steps: 8 });
  await page.mouse.up();
  await until(async () => await page.locator('#sidebar').getAttribute('data-compact') === 'true', 'manual narrow rail active');
  assert.equal(await page.locator('#sidebar').evaluate(node => Math.round(node.getBoundingClientRect().width)), 68);
  assert.equal(await page.evaluate(() => localStorage.getItem('openbot.sidebar.width.v1')), '68',
    'the explicit drag saves only the user-selected narrow width');
  const renderedAvatar = page.locator('#sidebar[data-compact="true"] .bot-item.active .bot-avatar-stack > .ob-avatar');
  assert.equal(await renderedAvatar.count(), 1, 'measure the selected Bot rendered avatar, not its layout container');
  assert.equal(await renderedAvatar.isVisible(), true);
  const avatarGeometry = narrowAvatarGeometry = await renderedAvatar.evaluate(node => {
    const rect = element => { const r = element.getBoundingClientRect(); return { left:r.left, top:r.top, right:r.right, bottom:r.bottom, width:r.width, height:r.height }; };
    const avatar = rect(node), sidebar = rect(document.querySelector('#sidebar'));
    const clippingAncestors = [];
    for(let parent = node.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if(/hidden|clip|scroll|auto/.test(style.overflowX + ' ' + style.overflowY)) clippingAncestors.push({ selector:parent.id || parent.className, rect:rect(parent), clipsX:/hidden|clip|scroll|auto/.test(style.overflowX), clipsY:/hidden|clip|scroll|auto/.test(style.overflowY) });
    }
    const selection = node.closest('.bot-item');
    const points = [[avatar.left+1,avatar.top+1],[avatar.right-1,avatar.top+1],[avatar.left+1,avatar.bottom-1],[avatar.right-1,avatar.bottom-1]];
    return { avatar, sidebar, viewport:{left:0,top:0,right:innerWidth,bottom:innerHeight}, clippingAncestors,
      cornerHits:points.map(([x,y]) => { const hit=document.elementFromPoint(x,y); return node.contains(hit) || hit===selection.querySelector('.bot-select'); }) };
  });
  const a = avatarGeometry.avatar;
  assert(a.width >= 16 && a.height >= 16, 'selected Bot avatar retains usable rendered size');
  for(const [name,bounds] of [['sidebar',avatarGeometry.sidebar],['window',avatarGeometry.viewport]]) {
    assert(a.left >= bounds.left && a.right <= bounds.right && a.top >= bounds.top && a.bottom <= bounds.bottom, 'entire selected avatar fits inside ' + name);
  }
  for(const ancestor of avatarGeometry.clippingAncestors) {
    if(ancestor.clipsX) assert(a.left >= ancestor.rect.left && a.right <= ancestor.rect.right, 'avatar is not horizontally clipped by ' + ancestor.selector);
    if(ancestor.clipsY) assert(a.top >= ancestor.rect.top && a.bottom <= ancestor.rect.bottom, 'avatar is not vertically clipped by ' + ancestor.selector);
  }
  assert(avatarGeometry.cornerHits.every(Boolean), 'selected avatar corners remain reachable inside its Bot row');
  record('selected rendered Bot avatar fits the narrow sidebar and viewport without clipping', avatarGeometry);
  const relationTrigger = page.locator('[data-ouw-bot-relations-menu-id="ui_trace"]');
  assert.equal(await relationTrigger.isVisible(), true, 'compact mode retains the Bot relations trigger');
  const triggerRect = await relationTrigger.boundingBox();
  narrowAvatarGeometry.relationTrigger = triggerRect;
  assert(triggerRect.width >= 20 && triggerRect.height >= 20, 'relation trigger retains a usable pointer target');
  assert(triggerRect.x >= avatarGeometry.sidebar.left && triggerRect.x + triggerRect.width <= avatarGeometry.sidebar.right && triggerRect.y >= 0 && triggerRect.y + triggerRect.height <= avatarGeometry.viewport.bottom, 'relation trigger fits sidebar and window');
  assert(triggerRect.x + triggerRect.width <= a.left || triggerRect.x >= a.right || triggerRect.y + triggerRect.height <= a.top || triggerRect.y >= a.bottom, 'relation trigger does not overlap the rendered avatar');
  await relationTrigger.click();
  const relationAction = page.locator('[data-ouw-bot-relations="ui_trace"]');
  await relationAction.waitFor({state:'visible'});
  const menuGeometry = await relationAction.evaluate(node => { const r=node.getBoundingClientRect(); const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height,viewportWidth:innerWidth,viewportHeight:innerHeight,hit:node.contains(hit)}; });
  assert(menuGeometry.width > 0 && menuGeometry.height > 0 && menuGeometry.left >= 0 && menuGeometry.top >= 0 && menuGeometry.right <= menuGeometry.viewportWidth && menuGeometry.bottom <= menuGeometry.viewportHeight && menuGeometry.hit, 'compact relation menu remains visibly reachable outside the rail clipping region');
  await shot('03-narrow-bot-relations-menu');
  record('narrow avatar and Bot relations menu remain separate and pointer reachable', {triggerRect,menuGeometry});
  await page.keyboard.press('Escape');
  await relationAction.waitFor({state:'hidden'});
  assert.equal(await relationTrigger.getAttribute('aria-expanded'),'false');
  assert.equal(await relationTrigger.evaluate(node=>node===document.activeElement),true,'Escape closes compact relations menu and restores trigger focus');
  const avatar = page.locator('#bot-list .bot-select').first();
  assert.equal(await avatar.getAttribute('title'), 'Primary UI Trace');
  assert.ok((await avatar.getAttribute('aria-label')).startsWith('切换到 Primary UI Trace'));
  await page.locator('#sidebar .ouw-switcher-tab').first().focus();
  for (let step = 0; step < 8 && !(await avatar.evaluate(node => node === document.activeElement)); step++) await page.keyboard.press('Tab');
  assert.equal(await avatar.evaluate(node => node === document.activeElement), true,
    'avatar selection stays in keyboard tab order in compact mode');
  for (const id of ['btn-cloud', 'btn-agents', 'btn-settings']) {
    assert.equal(await page.locator('#' + id + ' .ob-icon').count(), 1, id + ' retains its icon');
    assert.ok(await page.locator('#' + id).getAttribute('title'), id + ' retains its tooltip');
  }
  assert.equal(await page.locator('#sidebar .ouw-switcher').count(), 1, 'BOT / Projects / Files switching stays visible');
  assert.equal(await page.locator('#sidebar .ouw-switcher-tab').count(), 3, 'each workspace view remains reachable');
  await shot('03-narrow-avatar-rail');
  record('manual narrow mode shows avatar rail; BOT switching, tooltips, settings, and keyboard focus remain available');

  await page.locator('#btn-settings').click();
  await page.locator('#set-mask:not(.hidden)').waitFor();
  assert.equal(await page.locator('#set-back .ob-icon[data-ob-icon="arrowLeft"]').count(), 1);
  assert.equal(await page.locator('#set-close').count(), 1, 'existing close control remains available');
  await shot('04-settings-back-arrow');
  await page.locator('#set-back').click();
  await until(async () => await page.locator('#set-mask').isHidden(), 'settings arrow returns to the chat');
  assert.equal(await page.locator('#btn-settings').evaluate(node => node === document.activeElement), true,
    'back arrow uses the same focus restoration as the existing close action');
  record('settings back arrow and existing close share the same return path');

  const compactWidth = await page.locator('#sidebar').evaluate(node => Math.round(node.getBoundingClientRect().width));
  await page.mouse.move((await handle.boundingBox()).x + 4, 260);
  await page.mouse.down(); await page.mouse.move(276, 260, { steps: 8 }); await page.mouse.up();
  await until(async () => (await page.locator('#sidebar').evaluate(node => Math.round(node.getBoundingClientRect().width))) >= 270, 'sidebar expands by drag');
  assert.equal(await page.locator('#sidebar').getAttribute('data-compact'), 'false');
  assert.ok(compactWidth < 112);
  const expandedWidth = await page.locator('#sidebar').evaluate(node => Math.round(node.getBoundingClientRect().width));
  assert.equal(await page.evaluate(() => localStorage.getItem('openbot.sidebar.width.v1')), String(expandedWidth));
  await shot('05-expanded-sidebar');
  record('dragging out of the avatar rail restores names and the saved width', { compactWidth, expandedWidth });

  await closeApp();
  await launch();
  const restartWidth = await page.locator('#sidebar').evaluate(node => Math.round(node.getBoundingClientRect().width));
  assert.equal(restartWidth, expandedWidth, 'manually selected sidebar width survives Electron restart');
  assert.equal(await page.locator('#sidebar').getAttribute('data-compact'), 'false');
  await until(async () => await page.locator('#messages .msg.bot').evaluateAll(nodes => nodes.some(node => node.textContent.includes('LOOPBACK_OPENBOT_REPLY: exact-copy-value'))), 'persisted reply restored after restart');
  const persistedAfterRestart = savedBot().messages.find(message => message.id === messageId);
  assert.equal(persistedAfterRestart.requestId, persisted.requestId);
  const restartedReply = page.locator('#messages .msg.bot[data-chat-index="' + replyIndex + '"]');
  assert.equal(await restartedReply.locator('[data-chat-action="copy-request-id"]').count(), 1,
    'a persisted true request ID still appears after restart');
  const restartedLegacy = page.locator('#messages .msg.bot[data-chat-index="0"]');
  assert.equal(await restartedLegacy.locator('[data-chat-action="copy-request-id"]').count(), 0,
    'legacy history still has no request-ID action after restart');
  record('restart preserves manually selected width, reply ID, and the legacy no-ID state', { restartWidth, requestId: persisted.requestId });
  const version = await app.evaluate(({ app }) => app.getVersion());
  await closeApp();
  fs.writeFileSync(path.join(output, 'ui-request-polish-verification.json'), JSON.stringify({ ok: true,
    app: process.env.OPENBOT_E2E_APP || 'source Electron', version,
    modelRequests, checks: results, screenshots: shots, exits, archives,
    profile: 'isolated temporary userData and HOME', clipboard: 'renderer bridge spy; system clipboard untouched' }, null, 2) + '\n');
})().catch(async error => {
  failed = error; console.error(error.stack || error); process.exitCode = 1;
  const diagnostics = await runtimeDiagnostics();
  fs.writeFileSync(path.join(output, 'ui-request-polish-failure.json'), JSON.stringify({ error: failed.stack || failed,
    checks: results, diagnostics, exits, archives }, null, 2) + '\n');
}).finally(async () => {
  if (app) {
    try { await closeApp(); }
    catch (error) { failed ||= error; process.exitCode = 1; }
  }
  if (server) await new Promise(resolve => server.close(resolve));
  if (!failed) fs.rmSync(owned, { recursive: true, force: true });
  else {
    const file = path.join(output, 'ui-request-polish-failure.json');
    let receipt = {};
    try { receipt = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
    receipt.ok = false; receipt.exits = exits; receipt.archives = archives;
    if (failed && !receipt.finalError) receipt.finalError = failed.stack || failed.message;
    fs.writeFileSync(file, JSON.stringify(receipt, null, 2) + '\n');
  }
});
