'use strict';

// Real Electron renderer/preload/main/CLI/proxy/policy/browser acceptance. Only
// the provider's reasoning is a deterministic local protocol fixture.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict'), http = require('node:http');
const { spawnSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { revealInspector, appAction, more } = require('./ui-helpers');
const { fingerprint } = require('../src/build-fingerprint');
const { checkUiBaseline } = require('../scripts/check-ui-baseline');
const { CATALOG } = require('../src/agents');
const root = path.resolve(__dirname, '..');
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-bridge-evidence-')));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-bridge-owned-'));
// Keep the legal long TMPDIR as a regression case for macOS socket allocation.
const transportTemp = path.join(owned, 'tmp');
const home = path.join(owned, 'data'), userHome = path.join(owned, 'user'), bin = path.join(owned, 'bin');
const protocolFile = path.join(owned, 'protocol.jsonl'), botId = 'owned_native_browser';
const quotaFile = path.join(owned, 'quota.json');
const checks = [], screenshots = [], errors = [], requests = [], hitCounts = { success: 0, stop: 0, bound_success: 0, bound_stop: 0, bound_revoke: 0 };
const durableTerminals = [];
let electron, page, exit, failure, identity, sourceBefore, sourceAfter, uiBaseline, boundId, boundBaseline, teardown;
fs.mkdirSync(output, { recursive: true });
for (const dir of [home, userHome, bin, transportTemp, path.join(userHome, '.codex')]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const shellQuote = value => "'" + value.replace(/'/g, "'\\''") + "'";
// desktopEnvironment deliberately appends normal installation directories.
// Shadow every catalog bin before that scan; none can reach a real user CLI.
for (const spec of CATALOG) fs.writeFileSync(path.join(bin, spec.bin), '#!/bin/sh\nexec ' + shellQuote(process.execPath) + ' ' +
  shellQuote(path.join(__dirname, 'fixtures/native-browser-cli.cjs')) + ' --fixture-agent ' + shellQuote(spec.id) + ' "$@"\n', { mode: 0o700 });
const globalConfig = path.join(userHome, '.codex', 'config.toml');
const originalConfig = '# Owned fixture config must remain byte-identical.\nmodel = "owned-no-model"\n';
fs.writeFileSync(globalConfig, originalConfig);
fs.writeFileSync(quotaFile, JSON.stringify({ usedPercent: 20 }));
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
  const mode = url.searchParams.get('mode');
  if (!Object.hasOwn(hitCounts, mode)) { res.writeHead(404); res.end('unknown owned fixture mode'); return; }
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
  const text = (mode.startsWith('bound_') ? '[WORKSPACE_BOUND] ' : '') +
    (mode.endsWith('stop') ? '[BRIDGE_STOP]' : mode.endsWith('revoke') ? '[BRIDGE_REVOKE]' : '[BRIDGE_SUCCESS]') +
    ' 打开自有验收网页，点击1次按钮“Owned submit”，并读取实际结果。';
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
  const arm = page.locator('#inspector-tools #native-browser-toggle');
  if (!await arm.isVisible()) await more(page, '#menu-native-computer');
  await arm.waitFor({ state: 'visible' });
  await until(() => arm.isEnabled(), 'browser toggle enabled');
  await arm.scrollIntoViewIfNeeded();
  const layout = await arm.evaluate(element => {
    const rectangle = element.getBoundingClientRect(), ancestors = [];
    for (let node = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      ancestors.push({ tag: node.tagName, id: node.id, className: node.className, opacity: style.opacity,
        pointerEvents: style.pointerEvents, display: style.display, visibility: style.visibility });
    }
    const top = document.elementFromPoint(rectangle.x + rectangle.width / 2, rectangle.y + rectangle.height / 2);
    return { rectangle: rectangle.toJSON(), ancestors, topAtCenter: { tag: top?.tagName, id: top?.id, className: top?.className } };
  });
  fs.writeFileSync(path.join(output, 'browser-control-' + mode + '.json'), JSON.stringify(layout, null, 2));
  await arm.click();
  assert.equal(await arm.getAttribute('aria-pressed'), 'true');
  await page.locator('#bot-pane-close').click();
  assert.equal(await arm.isHidden(), true);
  assert.equal(await arm.getAttribute('aria-pressed'), 'true', 'closing the inspector preserves the one-turn choice');
  await page.fill('#chat-input', text);
  await page.locator('#btn-send').click();
}
async function allow(name) {
  const selector = '.tool-approval.pending';
  await until(async () => (await page.locator(selector).count()) && (await page.locator(selector).last().innerText()).includes(name), 'approval ' + name);
  await page.locator(selector).last().locator('[data-approval-allow]').click();
}
async function pendingClick() {
  return until(async () => (await page.locator('.tool-approval.pending').count()) &&
    (await page.locator('.tool-approval.pending').last().innerText()).includes('点击网页元素'), 'pending browser click');
}
async function bridgeCleanup() {
  await until(() => protocol().filter(event => event.event === 'proxy-start').every(event => !fs.existsSync(event.endpoint) && !fs.existsSync(event.proxyFile)) &&
    !fs.readdirSync(transportTemp).some(name => name.startsWith('ob-tool-')), 'all private bridge transport cleanup');
  await until(() => protocol().filter(event => event.event === 'proxy-start').every(event => {
    for (const pid of [event.pid, event.proxyPid]) {
      try { process.kill(pid, 0); return false; } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    return true;
  }), 'actual CLI/proxy processes exit');
  for (const event of protocol().filter(event => event.event === 'proxy-start')) {
    assert.throws(() => process.kill(event.proxyPid, 0), /ESRCH/);
    assert.throws(() => process.kill(event.pid, 0), /ESRCH/);
  }
  assert.deepEqual(fs.readdirSync(transportTemp).filter(name => name.startsWith('ob-tool-')), [], 'even bridges rejected before CLI launch must remove their private directory');
}
const workspaceSnapshot = () => page.evaluate(() => window.grokbot.agentWorkspaceSnapshot());
const state = () => page.evaluate(() => window.grokbot.loadState());
function boundProjection(bot) {
  assert(bot, 'bound host Bot still exists');
  return { workspaceBinding: bot.workspaceBinding, agent: bot.agent, agentWorkspaceProfile: bot.agentWorkspaceProfile,
    agentWorkspaceNeedsSetup: bot.agentWorkspaceNeedsSetup, toolsEnabled: bot.toolsEnabled,
    executionLocation: bot.executionLocation, permissionRevision: bot.permissionRevision, settingsRevision: bot.settingsRevision };
}
async function assertBoundPreserved() {
  assert.deepEqual(boundProjection((await state()).bots.find(bot => bot.id === boundId)), boundBaseline);
  assert.equal(boundBaseline.toolsEnabled, false);
}
async function plain(text, marker, mode) {
  const previous = protocol().filter(event => event.event === 'exec-done' && event.mode === mode).length;
  const terminalStart = await page.evaluate(() => window.__bridgeTerminals.length);
  await until(() => page.locator('#btn-send').getAttribute('aria-label').then(label => !label.includes('停止')), 'previous turn finishes');
  await page.fill('#chat-input', text); await page.locator('#btn-send').click();
  await until(() => protocol().filter(event => event.event === 'exec-done' && event.mode === mode).length > previous, 'ordinary CLI ' + mode);
  await until(async () => (await page.evaluate(start => window.__bridgeTerminals.slice(start), terminalStart)).some(event => event.text?.includes(marker)), 'ordinary terminal ' + mode);
  await latestReply(marker);
}
async function durableReply(id, marker, stale) {
  const terminal = await until(async () => (await page.evaluate(() => window.__bridgeTerminals)).find(event => event.type === 'done' && event.text?.includes(marker)), 'durable browser terminal ' + marker);
  assert.equal(typeof terminal.messageId, 'string'); assert(terminal.messageId.length > 0, 'real browser terminal must identify its committed message');
  const verify = async () => {
    const bot = (await state()).bots.find(bot => bot.id === id);
    const matches = bot.messages.filter(message => message.id === terminal.messageId);
    assert.equal(matches.length, 1, 'one stable browser message must exist in authoritative state');
    assert.equal(matches[0].role, 'bot'); assert.equal(matches[0].text, terminal.text);
    return matches[0];
  };
  await verify();
  assert(!stale.bots.find(bot => bot.id === id).messages.some(message => message.id === terminal.messageId));
  const saved = await page.evaluate(snapshot => window.grokbot.saveState(snapshot), stale);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  // Cross two ordinary 300ms renderer save windows after a deliberately stale
  // normal saveState. The committed result must remain unique and readable.
  await sleep(700); await verify(); await latestReply(marker);
  durableTerminals.push({ botId: id, messageId: terminal.messageId, marker, staleSaveAccepted: saved.ok });
  fs.writeFileSync(path.join(output, 'durable-terminals.json'), JSON.stringify(durableTerminals, null, 2));
}
async function closeElectron() {
  if (!electron) return;
  const closing = electron, child = closing.process();
  const lifecycleFile = path.join(output, 'quit-' + child.pid + '.jsonl');
  teardown = { pid: child.pid, graceful: false, processSignalSent: false, lifecycleFile: path.basename(lifecycleFile) };
  const exited = new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode });
    else child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  try {
    // Same reviewed compatibility seam as agent-workspace.e2e: Electron 44
    // otherwise waits at "Debugger ending" for Playwright 1.62.1's own clients.
    // Product before-quit cleanup runs normally; no app.exit or process signal.
    const version = require('playwright-core/package.json').version;
    const implementation = closing._connection?.toImpl?.(closing);
    const nodeSocket = implementation?._nodeConnection?._transport?._ws;
    const browserSocket = implementation?._browserContext?._browser?._connection?._transport?._ws;
    assert.equal(version, '1.62.1', 'review the pinned test-debugger detach adapter after Playwright updates');
    assert.equal(typeof nodeSocket?.terminate, 'function'); assert.equal(typeof browserSocket?.terminate, 'function');
    teardown.playwrightVersion = version;
    await closing.evaluate(({ app }, file) => {
      const fs = process.getBuiltinModule('node:fs'), inspector = process.getBuiltinModule('node:inspector');
      const record = (event, code) => fs.appendFileSync(file, JSON.stringify({ event, at: Date.now(), ...(code == null ? {} : { code }) }) + '\n');
      for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, (_event, code) => record(event, code));
      setTimeout(() => {
        inspector.close();
        if (inspector.url() !== undefined) throw new Error('Owned inspector server did not close');
        record('node-inspector-server-closed'); app.quit();
      }, 500);
      return { scheduled: true };
    }, lifecycleFile);
    nodeSocket.terminate(); teardown.detached = ['node'];
    await until(() => fs.existsSync(lifecycleFile) && fs.readFileSync(lifecycleFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(event => event.event === 'quit'), 'normal app quit before Chromium debugger detach', 45000);
    browserSocket.terminate(); teardown.detached.push('chromium');
    let timer;
    const outcome = await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => resolve(null), 45000); timer.unref(); })]).finally(() => clearTimeout(timer));
    assert(outcome, 'owned Electron must actually exit after normal quit');
    assert.deepEqual(outcome, { code: 0, signal: null });
    teardown.lifecycle = fs.readFileSync(lifecycleFile, 'utf8').trim().split('\n').map(JSON.parse);
    for (const name of ['node-inspector-server-closed', 'before-quit', 'will-quit', 'quit']) assert(teardown.lifecycle.some(event => event.event === name));
    teardown.graceful = true; await closing.close();
  } catch (error) {
    teardown.error = error.message;
    // Failure cleanup is limited to this exact owned test process and can never
    // be reported as successful normal shutdown.
    if (child.exitCode === null && child.signalCode === null) { teardown.processSignalSent = true; child.kill('SIGKILL'); await exited; }
    throw error;
  }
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
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key)) delete env[key];
  Object.assign(env, { OPENBOT_USERDATA: home, CODEX_HOME: path.dirname(globalConfig), TMPDIR: transportTemp,
    XDG_CONFIG_HOME: path.join(userHome, '.config'), PATH: bin + path.delimiter + '/usr/bin:/bin',
    OPENBOT_FIXTURE_PYTHON: python, OPENBOT_BROWSER_FIXTURE_LOG: protocolFile,
    OPENBOT_BROWSER_FIXTURE_QUOTA: quotaFile, OPENBOT_BROWSER_FIXTURE_ORIGIN: origin });
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  electron = await _electron.launch({ executablePath: executable || require('electron'),
    args: executable ? [] : [root], cwd: root, env, timeout: 30000 });
  electron.process().once('exit', (code, signal) => { exit = { code, signal }; });
  page = await electron.firstWindow();
  await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
  await more(page, '#menu-native-computer');
  await page.waitForSelector('#inspector-tools #native-browser-toggle:not([hidden])');
  identity = await page.evaluate(() => window.grokbot.info());
  assert.equal(identity.packaged, Boolean(executable), 'actual runtime must match the selected source or packaged acceptance');
  assert.equal(identity.userData, home);
  assert.equal(identity.runtime.build.status, executable ? 'manifest-recorded' : 'source-snapshot');
  assert.equal(identity.runtime.build.sourceSha256, sourceBefore.sourceSha256, 'runtime must match the source under acceptance');
  await (await electron.browserWindow(page)).evaluate(window => window.setSize(1440, 940));
  await page.evaluate(() => {
    window.__bridgeTerminals = []; window.__bridgeApprovals = []; window.__bridgePushes = []; window.__bridgeDom = [];
    window.grokbot.onDone(value => window.__bridgeTerminals.push({ type: 'done', at: Date.now(), ...value }));
    window.grokbot.onError(value => window.__bridgeTerminals.push({ type: 'error', at: Date.now(), ...value }));
    window.grokbot.onToolApproval(value => window.__bridgeApprovals.push(value));
    window.grokbot.onStateChanged(next => {
      window.__bridgePushes.push({ at: Date.now(), activeId: next.activeId, bots: next.bots?.map(bot => ({ id: bot.id,
        messages: bot.messages?.slice(-5).map(message => ({ id: message.id, role: message.role, text: message.text?.slice(0, 500) })) })) });
      if (window.__bridgePushes.length > 100) window.__bridgePushes.shift();
    });
    let last = '';
    new MutationObserver(() => {
      const messages = Array.from(document.querySelectorAll('#messages .msg')).slice(-7).map(element => ({ className: element.className, text: element.textContent.slice(0, 600) }));
      const signature = JSON.stringify(messages); if (signature === last) return; last = signature;
      window.__bridgeDom.push({ at: Date.now(), messages }); if (window.__bridgeDom.length > 150) window.__bridgeDom.shift();
    }).observe(document.querySelector('#messages'), { childList: true, subtree: true, characterData: true });
  });
  const caps = await page.evaluate(id => window.grokbot.computerCapabilities(id), botId);
  assert.equal(caps.nativeBrowserSupported, true); assert.equal(caps.browserDom.state, 'ready');
  assert.equal(caps.nativeDesktop.state, 'unsupported'); assert.equal(caps.remoteDesktop.state, 'unsupported');
  assert.equal(await page.locator('#cfg-health-title').innerText(), 'API 运行状态');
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
  const staleLegacy = await state();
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
  if (process.env.OPENBOT_E2E_DIRECT !== '1') await durableReply(botId, 'OWNED_BROWSER_FIXTURE', staleLegacy);
  await capture('05-browser-result-and-audit');
  await submit('stop');
  await allow('替机器人开网页');
  await pendingClick();
  await capture('06-stop-before-input');
  if (process.env.OPENBOT_E2E_DIRECT === '1') {
    const result = await page.evaluate(() => window.grokbot.abort(window.__bridgeApprovals.at(-1).runId));
    assert.equal(result.ok, true);
  } else await page.locator('.tool-approval.pending [data-approval-stop]').click();
  await until(async () => !(await page.evaluate(() => document.querySelector('#btn-send').getAttribute('aria-label'))).includes('停止'), 'stop acknowledged');
  assert.equal(hitCounts.stop, 0);
  await bridgeCleanup();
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
    assert.equal(await page.locator('#cfg-health-title').innerText(), '运行状态');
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

    // Enter the existing trusted workspace UI rather than manufacturing a host
    // binding or stripping it off for the browser route.
    await appAction(page, '#btn-agents');
    await page.locator('#aw-onboard').waitFor({ state: 'visible' });
    await until(() => page.locator('#aw-onboard').isEnabled(), 'workspace inventory ready');
    const detected = await workspaceSnapshot();
    assert.deepEqual(detected.agents.filter(agent => agent.installed).map(agent => agent.id), CATALOG.map(spec => spec.id));
    for (const agent of detected.agents.filter(agent => agent.installed)) assert.equal(agent.path, path.join(bin, CATALOG.find(spec => spec.id === agent.id).bin));
    assert.equal(detected.agents.find(agent => agent.id === 'codex').path, path.join(bin, 'codex'));
    await page.locator('#aw-onboard').click();
    await until(async () => (await workspaceSnapshot()).bots.some(bot => bot.agentId === 'codex'), 'real workspace onboarding');
    await until(() => page.locator('#aw-onboard').isEnabled(), 'workspace onboarding settled');
    const onboarded = (await workspaceSnapshot()).bots.find(bot => bot.agentId === 'codex');
    boundId = onboarded.id;
    assert.equal(onboarded.modelStatus, 'live'); assert.equal(onboarded.quotaSummary.state, 'available');
    assert(onboarded.models.some(model => model.id === 'owned-browser-model'));
    const card = page.locator('[data-aw-bot="' + boundId + '"]');
    if (!await card.locator('[data-aw-details]').evaluate(element => element.open)) await card.locator('[data-aw-details] > summary').click();
    await card.locator('[data-aw-model]').selectOption('owned-browser-model');
    await card.locator('[data-aw-effort]').selectOption('high');
    await card.locator('[data-aw-specialties]').fill('浏览器桥验收\n可信工作空间绑定');
    await card.locator('[data-aw-save]').click();
    await until(async () => {
      const bot = (await workspaceSnapshot()).bots.find(bot => bot.id === boundId);
      return bot.model === 'owned-browser-model' && bot.reasoningEffort === 'high' && bot.specialties.includes('可信工作空间绑定');
    }, 'real workspace configuration saved');
    await capture('09-trusted-workspace-model-and-quota');
    await card.locator('[data-aw-model]').scrollIntoViewIfNeeded();
    assert.equal(await card.locator('[data-aw-model]').inputValue(), 'owned-browser-model');
    assert.equal(await card.locator('[data-aw-effort]').inputValue(), 'high');
    await capture('09a-trusted-workspace-model-high');
    await card.locator('[data-aw-chat]').click();
    await until(async () => (await state()).activeId === boundId, 'bound Bot is active');
    boundBaseline = boundProjection((await state()).bots.find(bot => bot.id === boundId));
    assert.equal(boundBaseline.agent.model, 'owned-browser-model'); assert.equal(boundBaseline.agentWorkspaceProfile.reasoningEffort, 'high');
    assert.equal(boundBaseline.agentWorkspaceNeedsSetup, false); assert.equal(boundBaseline.executionLocation, 'local');
    const workspace = JSON.parse(fs.readFileSync(path.join(home, 'agent-workspace', 'workspace.json'), 'utf8'));
    const workspaceBot = workspace.bots.find(bot => bot.id === boundBaseline.workspaceBinding.botId);
    assert.equal(workspaceBot.binding.executable, fs.realpathSync(path.join(bin, 'codex')));
    assert.equal(workspaceBot.binding.agentInstanceId, boundBaseline.workspaceBinding.agentInstanceId);
    assert(workspace.agents.some(agent => agent.id === workspaceBot.binding.agentInstanceId && agent.scopeKey === workspaceBot.binding.scopeKey));
    const boundCaps = await page.evaluate(id => window.grokbot.computerCapabilities(id), boundId);
    assert.equal(boundCaps.nativeBrowserSupported, true); assert.equal(boundCaps.permissionMode, 'per-turn');
    assert.equal(boundCaps.browserDom.state, 'ready');
    await revealInspector(page, '#cfg-tools-enabled');
    assert.equal(await page.locator('#cfg-tools-enabled').isChecked(), false);
    assert.equal(await page.locator('#cfg-tools-enabled').isDisabled(), true);
    assert.equal(await page.locator('#cfg-health-title').innerText(), '运行状态');
    await until(() => page.locator('#native-browser-toggle').isEnabled(), 'bound tools-false per-turn control available');
    assert.equal(await page.locator('#native-browser-toggle').getAttribute('aria-pressed'), 'false');
    await captureCapabilities('10-bound-per-turn-capabilities-light');
    await page.evaluate(() => window.grokbot.setAppearance('dark'));
    await until(() => page.evaluate(() => matchMedia('(prefers-color-scheme:dark)').matches), 'bound dark appearance');
    await (await electron.browserWindow(page)).evaluate(window => window.setSize(980, 820));
    await captureCapabilities('11-bound-per-turn-980-dark');
    await (await electron.browserWindow(page)).evaluate(window => window.setSize(1440, 940));
    await page.evaluate(() => window.grokbot.setAppearance('light'));
    await until(() => page.evaluate(() => !matchMedia('(prefers-color-scheme:dark)').matches), 'bound light appearance');
    record('real workspace onboarding binds the owned installation/login context and selected model while durable tools stay off', { boundId,
      executable: workspaceBot.binding.executable, model: workspaceBot.model, reasoningEffort: workspaceBot.reasoningEffort, capabilities: boundCaps });

    const proxiesBeforePlain = protocol().filter(event => event.event === 'proxy-start').length;
    await plain('[WORKSPACE_BOUND] [BRIDGE_PLAIN] 保持普通聊天，不使用浏览器。', 'OWNED_BOUND_PLAIN_FIXTURE', 'bound_plain');
    assert.equal(protocol().filter(event => event.event === 'proxy-start').length, proxiesBeforePlain);
    const plainRun = protocol().find(event => event.event === 'exec-start' && event.mode === 'bound_plain');
    assert.equal(plainRun.hasBridge, false); assert.equal(plainRun.model, 'owned-browser-model');
    assert.equal(plainRun.reasoning, 'model_reasoning_effort="high"'); assert.equal(plainRun.codexHome, path.dirname(globalConfig));
    assert.equal(plainRun.cwd, fs.realpathSync(path.join(home, 'spaces', boundId, 'files')));
    await assertBoundPreserved();
    await capture('12-bound-ordinary-chat-no-mcp');
    record('ordinary bound UI chat keeps the trusted installation/model/login context with no MCP injection');

    await submit('bound_success');
    assert.equal(await page.locator('#native-browser-toggle').getAttribute('aria-pressed'), 'false', 'the explicit choice is consumed by exactly one turn');
    await allow('替机器人开网页'); await pendingClick();
    assert.equal(hitCounts.bound_success, 0); await assertBoundPreserved();
    const staleBound = await state();
    await capture('13-bound-click-awaiting-approval');
    await allow('点击网页元素');
    await until(() => protocol().some(event => event.event === 'exec-done' && event.mode === 'bound_success'), 'bound browser CLI completed');
    await durableReply(boundId, 'OWNED_BOUND_BROWSER_FIXTURE', staleBound);
    assert.equal(hitCounts.bound_success, 1);
    const boundRun = protocol().find(event => event.event === 'exec-start' && event.mode === 'bound_success');
    assert.equal(boundRun.hasBridge, true); assert.equal(boundRun.codexHome, plainRun.codexHome);
    assert.equal(boundRun.executable, plainRun.executable); assert.equal(boundRun.cwd, plainRun.cwd);
    assert.equal(boundRun.model, plainRun.model); assert.equal(boundRun.reasoning, plainRun.reasoning);
    const boundAudit = await page.evaluate(id => window.grokbot.auditList({ botId: id }), boundId);
    assert(boundAudit.events.some(event => event.name === 'browser_click' && event.code === 'ACTION_BUDGET_EXCEEDED'));
    assert(boundAudit.events.some(event => event.type === 'approval' && event.decision === 'allowed' && event.name === 'browser_click'));
    assert(boundAudit.actionTasks.some(task => task.reservations.some(reservation => reservation.type === 'click' && reservation.state === 'applied')));
    fs.writeFileSync(path.join(output, 'bound-audit-success.json'), JSON.stringify(boundAudit, null, 2));
    await assertBoundPreserved(); await bridgeCleanup();
    await capture('14-bound-real-result-and-budget');
    record('bound browser UI preserves its trusted workspace route, applies only the approved click and enforces the original action budget');

    // Browser choice must clear back to the same ordinary workspace route.
    const proxiesAfterSuccess = protocol().filter(event => event.event === 'proxy-start').length;
    await plain('[WORKSPACE_BOUND] [BRIDGE_PLAIN] 浏览器本轮结束后继续普通聊天。', 'OWNED_BOUND_PLAIN_FIXTURE', 'bound_plain');
    await until(() => protocol().filter(event => event.event === 'exec-done' && event.mode === 'bound_plain').length === 2, 'second bound ordinary turn completed');
    assert.equal(protocol().filter(event => event.event === 'proxy-start').length, proxiesAfterSuccess);
    await assertBoundPreserved();

    await submit('bound_stop'); await allow('替机器人开网页'); await pendingClick();
    await capture('15-bound-stop-before-input');
    await page.locator('.tool-approval.pending [data-approval-stop]').click();
    await until(() => page.locator('#native-browser-toggle').isEnabled(), 'bound stop acknowledged');
    assert.equal(hitCounts.bound_stop, 0); await assertBoundPreserved(); await bridgeCleanup();
    record('bound stop cancels the real CLI and proxy before the pending browser input');

    // The workspace independently refreshes authoritative quota immediately
    // before native execution; browser use cannot bypass that existing gate.
    fs.writeFileSync(quotaFile, JSON.stringify({ usedPercent: 100 }));
    const execCount = protocol().filter(event => event.event === 'exec-start').length;
    const proxyCount = protocol().filter(event => event.event === 'proxy-start').length;
    const quotaTerminalStart = await page.evaluate(() => window.__bridgeTerminals.length);
    await submit('bound_success');
    await until(async () => (await page.evaluate(start => window.__bridgeTerminals.slice(start), quotaTerminalStart)).some(event => event.code === 'QUOTA_EXHAUSTED'), 'trusted quota exhaustion blocks browser execution');
    await until(() => page.locator('#native-browser-toggle').isEnabled(), 'quota rejection finishes');
    assert.equal(protocol().filter(event => event.event === 'exec-start').length, execCount);
    assert.equal(protocol().filter(event => event.event === 'proxy-start').length, proxyCount);
    assert(protocol().some(event => event.event === 'quota-read' && event.usedPercent === 100));
    assert.equal(hitCounts.bound_success, 1); await assertBoundPreserved(); await bridgeCleanup();
    await capture('16-bound-quota-rejected-before-cli');
    record('independent workspace quota refresh rejects an exhausted bound browser task before launching the provider or MCP proxy');

    // Delete only this fixture-owned Bot through its visible normal lifecycle.
    // A late approval may acknowledge a now-stale card but must never apply input.
    fs.writeFileSync(quotaFile, JSON.stringify({ usedPercent: 20 }));
    await submit('bound_revoke'); await allow('替机器人开网页'); await pendingClick();
    const pending = await page.evaluate(() => window.__bridgeApprovals.at(-1));
    assert.equal(pending.name, 'browser_click');
    await capture('17-bound-revocation-awaiting-input');
    await page.evaluate(id => {
      // Observe the real confirmation lifecycle without replacing product
      // functions, changing DOM, or manufacturing UI events.
      const events = [], add = (type, detail = {}) => events.push({ type, at: Date.now(), ...detail });
      const inspect = () => ({ present: !!document.querySelector('#del-confirm'),
        visible: !!document.querySelector('#del-confirm:not(.hidden)'), focused: document.activeElement?.id || '' });
      let previous = document.querySelector('#del-confirm'), previousVisible = inspect().visible;
      const observer = new MutationObserver(records => {
        const node = document.querySelector('#del-confirm'), now = inspect();
        if (node !== previous || now.visible !== previousVisible) add('confirmation-change', { ...now, replaced: node !== previous,
          mutationTargets: [...new Set(records.map(record => record.target.id || record.target.nodeName))].slice(0, 10) });
        previous = node; previousVisible = now.visible;
      });
      observer.observe(document.querySelector('#config-panel'), { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
      document.addEventListener('click', event => { if (['btn-del', 'del-yes'].includes(event.target.id)) add('click', { id: event.target.id, ...inspect() }); }, true);
      document.addEventListener('keydown', event => { if (['Tab', 'Enter'].includes(event.key)) add('keydown', { key: event.key, ...inspect() }); }, true);
      window.grokbot.onStateChanged(next => add('state-push', { boundPresent: next.bots?.some(bot => bot.id === id) }));
      window.grokbot.onTaskUpdate(value => add('task-update', { id: value.task?.id, status: value.task?.status }));
      window.__deleteLifecycle = { events, observer };
      add('observer-ready', inspect());
    }, boundId);
    await revealInspector(page, '#btn-del'); await page.locator('#btn-del').click();
    await sleep(700);
    assert.equal(await page.locator('#del-confirm').isVisible(), true, 'the real deletion confirmation must survive ordinary state/save windows');
    // Use the original pointer flow after the confirmation has survived two
    // save windows; no forced click, keyboard workaround or DOM mutation.
    await page.locator('#del-yes').click();
    await until(async () => !(await state()).bots.some(bot => bot.id === boundId), 'fixture bound Bot deleted via UI');
    const lateApproval = await page.evaluate(id => window.grokbot.toolApprove({ id, allow: true }), pending.id);
    await bridgeCleanup();
    const deletionLifecycle = await page.evaluate(() => { window.__deleteLifecycle.observer.disconnect(); return window.__deleteLifecycle.events; });
    fs.writeFileSync(path.join(output, 'deletion-lifecycle.json'), JSON.stringify(deletionLifecycle, null, 2));
    assert.equal(hitCounts.bound_revoke, 0);
    const revokedAudit = await page.evaluate(id => window.grokbot.auditList({ botId: id }), boundId);
    const revokedTasks = revokedAudit.actionTasks.filter(task => task.runIds.includes(pending.runId));
    assert.equal(revokedTasks.length, 1);
    assert(!revokedTasks.some(task => task.reservations.some(reservation => reservation.type === 'click' && reservation.state === 'applied')),
      'deleted Bot must not acquire an applied click in its revoked run');
    fs.writeFileSync(path.join(output, 'bound-revocation.json'), JSON.stringify({ pending, lateApproval, audit: revokedAudit }, null, 2));
    await capture('18-bound-revoked-no-late-input');
    record('deleting the owned bound Bot invalidates the pending browser action; a late approval cannot apply input', { lateApproval, clicks: hitCounts.bound_revoke });
  }
  assert.equal(fs.readFileSync(globalConfig, 'utf8'), originalConfig);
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
  if (page) {
    const diagnostic = await page.evaluate(() => ({ at: Date.now(), terminals: window.__bridgeTerminals,
      pushes: window.__bridgePushes, dom: window.__bridgeDom, deletion: window.__deleteLifecycle?.events })).catch(() => null);
    if (diagnostic) fs.writeFileSync(path.join(output, 'renderer-lifecycle.json'), JSON.stringify(diagnostic, null, 2));
  }
  if (failure && fs.existsSync(path.join(home, 'bots.json'))) fs.copyFileSync(path.join(home, 'bots.json'), path.join(output, 'owned-bots-on-failure.json'));
  await closeElectron().catch(error => { failure = (failure || '') + '\nClose: ' + error.message; process.exitCode = 1; });
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  fs.writeFileSync(path.join(output, 'fixture-protocol.jsonl'), fs.existsSync(protocolFile) ? fs.readFileSync(protocolFile) : '');
  const receipt = { ok: !failure, mode: process.env.OPENBOT_E2E_DIRECT === '1' ? 'workbench-ipc-diagnostic' : 'real-ui',
    identity: identity || null, sourceBefore: sourceBefore || null, sourceAfter: sourceAfter || null, uiBaseline: uiBaseline || null,
    checks, screenshots, hitCounts, durableTerminals, errors, requests, exit: exit || null, teardown: teardown || null,
    failure: failure || null, output, at: new Date().toISOString(), fixture: 'Owned local HTTP page and deterministic Codex-shaped CLI; no real provider/model or account.' };
  fs.writeFileSync(path.join(output, 'receipt.json'), JSON.stringify(receipt, null, 2));
  fs.rmSync(owned, { recursive: true, force: true });
  console.log(JSON.stringify(receipt, null, 2));
});
