'use strict';

// Real Electron renderer/preload/main/CLI/proxy/policy/browser acceptance. Only
// the provider's reasoning is a deterministic local protocol fixture.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict'), http = require('node:http');
const { spawnSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { revealInspector } = require('./ui-helpers');
const { fingerprint } = require('../src/build-fingerprint');
const { checkUiBaseline } = require('../scripts/check-ui-baseline');
const root = path.resolve(__dirname, '..');
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-bridge-evidence-')));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-bridge-owned-'));
const home = path.join(owned, 'data'), userHome = path.join(owned, 'user'), bin = path.join(owned, 'bin');
const protocolFile = path.join(owned, 'protocol.jsonl'), botId = 'owned_native_browser';
const checks = [], screenshots = [], errors = [], requests = [], hitCounts = { success: 0, stop: 0 };
let electron, page, exit, failure, identity, sourceBefore, sourceAfter, uiBaseline;
fs.mkdirSync(output, { recursive: true });
for (const dir of [home, userHome, bin, path.join(userHome, '.codex')]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const shellQuote = value => "'" + value.replace(/'/g, "'\\''") + "'";
fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(__dirname, 'fixtures/native-browser-cli.cjs')) + ' "$@"\n', { mode: 0o700 });
const globalConfig = path.join(userHome, '.codex', 'config.toml');
const originalConfig = '# Owned fixture config must remain byte-identical.\nmodel = "owned-no-model"\n';
fs.writeFileSync(globalConfig, originalConfig);
fs.writeFileSync(path.join(home, 'bots.json'), JSON.stringify({ version: 3, activeId: botId, primaryBotId: botId,
  botMode: 'normal', orgMinimal: false, configOpen: true, view: 'chat', showProgress: true, showToolDetails: false,
  showBotInteractions: false, companionMode: 'quiet', shared: { files: [], skills: [] },
  bots: [{ id: botId, name: '浏览器桥验收', avatar: 'pal-ink', color: '#5b8cff', model: '', providerId: '',
    persona: 'Owned acceptance identity.', temperature: .2, toolsEnabled: true, containerEnabled: false,
    executionLocation: 'local', permissionRevision: 0, agent: { id: 'codex', name: 'Codex', transport: 'cli', model: '' },
    messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] }, createdAt: 1 }] }));
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://owned.invalid');
  if (url.pathname === '/clicked') { const mode = url.searchParams.get('mode'); if (Object.hasOwn(hitCounts, mode)) hitCounts[mode]++; res.writeHead(200); res.end('recorded'); return; }
  const mode = url.searchParams.get('mode') === 'stop' ? 'stop' : 'success';
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><title>Owned bridge acceptance</title><body style="font:20px sans-serif;padding:40px"><h1>Owned bridge acceptance</h1><button id="submit" onclick="window.clicks++;document.querySelector(\'#count\').textContent=\'count: \'+window.clicks;fetch(\'/clicked?mode=' + mode + '\')">Owned submit</button><p id="count">count: 0</p><script>window.clicks=0;</script></body>');
});
const protocol = () => fs.existsSync(protocolFile) ? fs.readFileSync(protocolFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, name, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(60); }
  throw new Error('Timeout: ' + name);
}
function record(name, detail) { checks.push({ name, ok: true, ...(detail === undefined ? {} : { detail }) }); console.log('PASS ' + name); }
async function capture(name) { const file = name + '.png'; await page.screenshot({ path: path.join(output, file) }); screenshots.push(file); }
async function captureCapabilities(name) {
  await revealInspector(page, '#computer-capabilities');
  if (!await page.locator('#computer-capabilities details').evaluate(element => element.open)) await page.locator('#computer-capabilities details summary').click();
  await page.locator('#computer-capabilities').scrollIntoViewIfNeeded();
  await capture(name);
}
async function latestReply(marker) {
  const reply = page.locator('#messages .msg.bot').filter({ hasText: marker }).last();
  await reply.waitFor({ state: 'visible' });
  if (await page.locator('#chat-history-latest').isVisible()) await page.locator('#chat-history-latest').click();
  else { await page.locator('#messages').hover(); await page.mouse.wheel(0, 10000); }
  await until(() => reply.evaluate(element => {
    const content = element.getBoundingClientRect(), viewport = document.querySelector('#messages').getBoundingClientRect();
    return content.top >= viewport.top && content.bottom <= viewport.bottom;
  }), 'latest actual reply is inside the reading viewport');
}
async function submit(mode) {
  const text = (mode === 'stop' ? '[BRIDGE_STOP]' : '[BRIDGE_SUCCESS]') + ' 打开自有验收网页，点击1次按钮“Owned submit”，并读取实际结果。';
  if (process.env.OPENBOT_E2E_DIRECT === '1') {
    const result = await page.evaluate(async ({ botId, text }) => {
      const state = await window.grokbot.loadState(), bot = state.bots.find(value => value.id === botId);
      const source = { id: 'owned_' + Date.now(), role: 'user', text, ts: Date.now() };
      bot.messages.push(source);
      const saved = await window.grokbot.saveState(state);
      if (!saved.ok) return saved;
      return window.grokbot.chat({ botId, streamId: 'owned_stream_' + Date.now(), sourceMessageId: source.id,
        computerUse: 'browser', agent: bot.agent, toolsEnabled: true, messages: [{ role: 'user', content: text }] });
    }, { botId, text });
    assert.equal(result.ok, true, JSON.stringify(result));
    return;
  }
  await until(() => page.locator('#native-browser-toggle').isEnabled(), 'browser toggle enabled');
  await page.locator('#chat-input').focus();
  await page.locator('.chat-input-bar').hover();
  const layout = await page.locator('#native-browser-toggle').evaluate(element => {
    const rectangle = element.getBoundingClientRect(), ancestors = [];
    for (let node = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      ancestors.push({ tag: node.tagName, id: node.id, className: node.className, opacity: style.opacity,
        pointerEvents: style.pointerEvents, display: style.display, visibility: style.visibility });
    }
    const top = document.elementFromPoint(rectangle.x + rectangle.width / 2, rectangle.y + rectangle.height / 2);
    return { rectangle: rectangle.toJSON(), ancestors, topAtCenter: { tag: top?.tagName, id: top?.id, className: top?.className } };
  });
  fs.writeFileSync(path.join(output, 'composer-' + mode + '.json'), JSON.stringify(layout, null, 2));
  await page.locator('#native-browser-toggle').click();
  assert.equal(await page.locator('#native-browser-toggle').getAttribute('aria-pressed'), 'true');
  await page.fill('#chat-input', text);
  await page.locator('#btn-send').click();
}
async function allow(name) {
  const selector = '.tool-approval.pending';
  await until(async () => (await page.locator(selector).count()) && (await page.locator(selector).last().innerText()).includes(name), 'approval ' + name);
  await page.locator(selector).last().locator('[data-approval-allow]').click();
}
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const python = process.env.OPENBOT_FIXTURE_PYTHON || 'python3';
  const pythonProbe = spawnSync(python, ['-c', 'import sys,tomllib; assert sys.version_info >= (3,11)'], { encoding: 'utf8' });
  assert.equal(pythonProbe.status, 0, 'Python 3.11+ with tomllib is required; set OPENBOT_FIXTURE_PYTHON to its executable');
  uiBaseline = checkUiBaseline(root);
  const before = fingerprint(root, 'desktop');
  sourceBefore = { sourceSha256: before.sourceSha256, files: Object.keys(before.files).length };
  const env = { ...process.env, OPENBOT_USERDATA: home, CODEX_HOME: path.dirname(globalConfig),
    XDG_CONFIG_HOME: path.join(userHome, '.config'), PATH: bin + path.delimiter + process.env.PATH,
    OPENBOT_FIXTURE_PYTHON: python, OPENBOT_BROWSER_FIXTURE_LOG: protocolFile, OPENBOT_BROWSER_FIXTURE_ORIGIN: origin };
  for (const key of Object.keys(env)) if (/^(OPENAI|ANTHROPIC|XAI|GROK|DEEPSEEK|GEMINI|MOONSHOT|KIMI)_.*(?:KEY|TOKEN)$/.test(key)) delete env[key];
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  electron = await _electron.launch({ executablePath: process.env.OPENBOT_E2E_APP || require('electron'),
    args: process.env.OPENBOT_E2E_APP ? [] : [root], cwd: root, env, timeout: 30000 });
  electron.process().once('exit', (code, signal) => { exit = { code, signal }; });
  page = await electron.firstWindow();
  await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
  await page.waitForSelector('#native-browser-toggle:not([hidden])');
  identity = await page.evaluate(() => window.grokbot.info());
  assert.equal(identity.packaged, false, 'this acceptance verifies a source Electron runtime');
  assert.equal(identity.userData, home);
  assert.equal(identity.runtime.build.status, 'source-snapshot');
  assert.equal(identity.runtime.build.sourceSha256, sourceBefore.sourceSha256, 'runtime must match the source under acceptance');
  await (await electron.browserWindow(page)).evaluate(window => window.setSize(1440, 940));
  await page.evaluate(() => { window.__bridgeTerminals = []; window.__bridgeApprovals = []; window.grokbot.onDone(value => window.__bridgeTerminals.push({ type: 'done', ...value })); window.grokbot.onError(value => window.__bridgeTerminals.push({ type: 'error', ...value })); window.grokbot.onToolApproval(value => window.__bridgeApprovals.push(value)); });
  const caps = await page.evaluate(id => window.grokbot.computerCapabilities(id), botId);
  assert.equal(caps.nativeBrowserSupported, true); assert.equal(caps.browserDom.state, 'ready');
  assert.equal(caps.nativeDesktop.state, 'unsupported'); assert.equal(caps.remoteDesktop.state, 'unsupported');
  await revealInspector(page, '#computer-capabilities');
  if (!await page.locator('#computer-capabilities details').evaluate(element => element.open)) await page.locator('#computer-capabilities details summary').click();
  assert.equal((await page.evaluate(() => window.grokbot.setAppearance('dark'))).effective, 'dark');
  await until(() => page.evaluate(() => matchMedia('(prefers-color-scheme:dark)').matches), 'native dark theme'); await captureCapabilities('01-capabilities-dark');
  assert.equal((await page.evaluate(() => window.grokbot.setAppearance('light'))).effective, 'light');
  await until(() => page.evaluate(() => !matchMedia('(prefers-color-scheme:dark)').matches), 'native light theme'); await captureCapabilities('02-capabilities-light');
  await (await electron.browserWindow(page)).evaluate(window => window.setSize(980, 820)); await sleep(120); await captureCapabilities('03-capabilities-980');
  assert(await page.locator('#native-browser-toggle').isVisible());
  await (await electron.browserWindow(page)).evaluate(window => window.setSize(1440, 940));
  record('read-only capability details and per-turn browser control are real renderer UI', caps);
  await submit('success');
  await allow('替机器人开网页');
  await until(() => page.locator('.tool-approval.pending [data-approval-allow]').isVisible(), 'click approval visible');
  assert.equal(hitCounts.success, 0);
  await capture('04-browser-click-awaiting-approval');
  await allow('点击网页元素');
  await until(() => protocol().some(event => event.event === 'exec-done' && event.mode === 'success'), 'CLI fixture completed');
  await until(async () => (await page.evaluate(() => window.__bridgeTerminals)).some(event => event.type === 'done'), 'main terminal completion');
  assert.equal(hitCounts.success, 1);
  const observed = await electron.evaluate(async ({ webContents }, origin) => {
    const target = webContents.getAllWebContents().find(contents => contents.getURL().startsWith(origin));
    if (!target) throw new Error('owned browser WebContents missing');
    return { url: target.getURL(), clicks: await target.executeJavaScript('window.clicks'), text: await target.executeJavaScript('document.querySelector("#count").textContent') };
  }, origin);
  assert.equal(observed.clicks, 1); assert.equal(observed.text, 'count: 1');
  const audit = await page.evaluate(id => window.grokbot.auditList({ botId: id }), botId);
  fs.writeFileSync(path.join(output, 'audit-after-success.json'), JSON.stringify(audit, null, 2));
  assert(audit.events.some(event => event.name === 'browser_click' && event.code === 'ACTION_BUDGET_EXCEEDED'));
  assert(audit.events.some(event => event.type === 'approval' && event.decision === 'allowed' && event.name === 'browser_click'));
  assert(audit.actionTasks.some(task => task.reservations.some(reservation => reservation.type === 'click' && reservation.state === 'applied')));
  record('real CLI → actual proxy → host policy → real browser applies one click and rejects the second', observed);
  if (process.env.OPENBOT_E2E_DIRECT !== '1') await latestReply('OWNED_BROWSER_FIXTURE');
  await capture('05-browser-result-and-audit');
  await submit('stop');
  await allow('替机器人开网页');
  await until(async () => (await page.locator('.tool-approval.pending').last().innerText()).includes('点击网页元素'), 'second run click approval');
  await capture('06-stop-before-input');
  if (process.env.OPENBOT_E2E_DIRECT === '1') {
    const result = await page.evaluate(() => window.grokbot.abort(window.__bridgeApprovals.at(-1).runId));
    assert.equal(result.ok, true);
  } else await page.locator('.tool-approval.pending [data-approval-stop]').click();
  await until(async () => !(await page.evaluate(() => document.querySelector('#btn-send').getAttribute('aria-label'))).includes('停止'), 'stop acknowledged');
  assert.equal(hitCounts.stop, 0);
  await until(() => protocol().filter(event => event.event === 'proxy-start').every(event => !fs.existsSync(event.endpoint) && !fs.existsSync(event.proxyFile)), 'private bridge transport cleanup');
  for (const event of protocol().filter(event => event.event === 'proxy-start')) {
    assert.throws(() => process.kill(event.proxyPid, 0), /ESRCH/);
    assert.throws(() => process.kill(event.pid, 0), /ESRCH/);
  }
  assert.equal(fs.readFileSync(globalConfig, 'utf8'), originalConfig);
  record('stop prevents pending input; actual CLI/proxy processes and private transport are cleaned up');
  const finalAudit = await page.evaluate(id => window.grokbot.auditList({ botId: id }), botId);
  assert(finalAudit.runs.some(run => run.status === 'canceled'));
  fs.writeFileSync(path.join(output, 'audit-final.json'), JSON.stringify(finalAudit, null, 2));
  if (process.env.OPENBOT_E2E_DIRECT !== '1') {
    await revealInspector(page, '#cfg-tools-enabled');
    await page.locator('#cfg-tools-enabled').uncheck();
    await until(() => page.locator('#native-browser-toggle').isDisabled(), 'browser control disabled with tools off');
    assert.equal(await page.locator('#native-browser-toggle').getAttribute('aria-pressed'), 'false');
    const disabled = await page.evaluate(id => window.grokbot.computerCapabilities(id), botId);
    assert.equal(disabled.browserDom.state, 'disabled');
    await captureCapabilities('07-tools-disabled');
    await page.fill('#chat-input', '[BRIDGE_PLAIN] 只回复当前文字，不使用浏览器。');
    await page.locator('#btn-send').click();
    await until(() => protocol().some(event => event.event === 'exec-done' && event.mode === 'plain'), 'ordinary CLI reply');
    await until(async () => (await page.evaluate(() => window.__bridgeTerminals)).some(event => event.text?.includes('OWNED_PLAIN_FIXTURE')), 'ordinary chat terminal');
    assert.equal(protocol().filter(event => event.event === 'proxy-start').length, 2);
    assert.equal(hitCounts.success, 1); assert.equal(hitCounts.stop, 0);
    await latestReply('OWNED_PLAIN_FIXTURE');
    await capture('08-ordinary-chat-without-browser-tools');
    record('turn choice clears; tools off disables browser control; ordinary UI chat preserves the CLI path without MCP');
  }
  assert.deepEqual(errors, []); assert(!requests.some(url => !url.startsWith(origin)));
  const after = fingerprint(root, 'desktop');
  sourceAfter = { sourceSha256: after.sourceSha256, files: Object.keys(after.files).length };
  assert.deepEqual(sourceAfter, sourceBefore, 'source must stay frozen throughout the acceptance run');
  assert.deepEqual(checkUiBaseline(root), uiBaseline);
  record('isolated global Codex configuration stays byte-identical; no external model requests or renderer errors');
})().catch(async error => {
  failure = error.stack || error.message; process.exitCode = 1;
  if (page) await capture('failure').catch(() => {});
}).finally(async () => {
  if (electron) await electron.close().catch(error => { failure = (failure || '') + '\nClose: ' + error.message; process.exitCode = 1; });
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  fs.writeFileSync(path.join(output, 'fixture-protocol.jsonl'), fs.existsSync(protocolFile) ? fs.readFileSync(protocolFile) : '');
  const receipt = { ok: !failure, mode: process.env.OPENBOT_E2E_DIRECT === '1' ? 'workbench-ipc-diagnostic' : 'real-ui',
    identity: identity || null, sourceBefore: sourceBefore || null, sourceAfter: sourceAfter || null, uiBaseline: uiBaseline || null,
    checks, screenshots, hitCounts, errors, requests, exit: exit || null,
    failure: failure || null, output, at: new Date().toISOString(), fixture: 'Owned local HTTP page and deterministic Codex-shaped CLI; no real provider/model or account.' };
  fs.writeFileSync(path.join(output, 'receipt.json'), JSON.stringify(receipt, null, 2));
  fs.rmSync(owned, { recursive: true, force: true });
  console.log(JSON.stringify(receipt, null, 2));
});
