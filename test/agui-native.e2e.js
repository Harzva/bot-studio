'use strict';
// Owned Electron/profile, real IPC + SSE + safeStorage (mock-keychain backend).
// This runner never targets the canonical App or an existing user profile.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), http = require('node:http');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { appAction } = require('./ui-helpers');
const { gracefulClose } = require('./org-chart-fixtures');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');
const R = path.resolve(__dirname, '..');
const E = process.env.OPENBOT_AGUI_NATIVE_OUTPUT;
assert(E && path.isAbsolute(E) && E.startsWith(require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "research/external-agui-20261025/")));
const lock = JSON.parse(fs.readFileSync('/Users/mac/Applications/.OpenBot.canonical-install.lock/owner.json'));
assert.equal(lock.owner, 'EXTERNAL-AGUI-20261025'); assert.equal(lock.nonce, process.env.OPENBOT_AGUI_LOCK_NONCE);
fs.mkdirSync(E, { recursive: true }); assert(!fs.existsSync(path.join(E, 'result.json')), 'Keep prior evidence');
const isolated = require('./full-integration-candidate-helper').createIsolatedUiHome('ob-agui-native-');
const profile = isolated.profile;
const target = process.argv[2] ? path.resolve(process.argv[2]) : null;
const uiOnly = process.env.OPENBOT_AGUI_UI_MATRIX_ONLY === '1';
const packageSmoke = process.env.OPENBOT_AGUI_PACKAGE_SMOKE === '1';
const initialLocale = process.env.OPENBOT_AGUI_UI_LANGUAGE === 'en' ? 'en' : 'zh-CN';
let expectedLocale = initialLocale;
if (target) assert(target !== path.join(os.homedir(), 'Applications', 'OpenBot.app') && target !== '/Applications/OpenBot.app');
const report = { fixture: 'Synthetic Bots and local SSE; real Electron/IPC/store; mock keychain; no model', checks: [], errors: [], exits: [] };
const source = fingerprint(R), requests = [], held = [], sockets = new Set();
let app, page, server, connectionId, failure;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, label, ms = 20000) { const end = Date.now() + ms; while (Date.now() < end) { if (await read()) return; await pause(40); } throw Error('Timeout: ' + label); }
const pass = text => { report.checks.push(text); fs.appendFileSync(path.join(E, 'steps.jsonl'), JSON.stringify({ at: new Date().toISOString(), text }) + '\n'); };
const state = () => page.evaluate(() => window.grokbot.loadState());
const botState = async (id = 'alpha') => (await state()).bots.find(bot => bot.id === id);
const shot = name => page.screenshot({ path: path.join(E, (initialLocale === 'en' ? name.replace('-zh-', '-en-') : name) + '.png'), animations: 'disabled' });
async function launch() {
  const env = { ...isolated.env, OPENBOT_USERDATA: profile };
  app = await _electron.launch({ executablePath: target ? path.join(target, 'Contents/MacOS/OpenBot') : require('electron'),
    args: target ? ['--use-mock-keychain'] : ['--use-mock-keychain', R], cwd: R, env, timeout: 45000 });
  app.process().stderr.on('data', chunk => fs.appendFileSync(path.join(E, 'electron.stderr'), chunk));
  await until(() => app.windows().some(w => w.url().includes('/renderer/index.html')), 'workbench');
  page = app.windows().find(w => w.url().includes('/renderer/index.html')); page.setDefaultTimeout(15000);
  page.on('pageerror', error => report.errors.push(error.message)); await page.emulateMedia({ colorScheme: null });
  await page.locator('#btn-more').waitFor();
  await page.waitForFunction(locale => document.documentElement.lang === locale, expectedLocale);
  const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), data: app.getPath('userData'), version: app.getVersion(), pid: process.pid }));
  assert.equal(identity.path, target ? path.join(target, 'Contents/Resources/app.asar') : R); assert.equal(identity.data, profile);
  const info = await page.evaluate(() => window.grokbot.info()); assert.equal(info.runtime.build.sourceSha256, source.sourceSha256);
  report.identity = identity; report.sourceSha256 = source.sourceSha256; report.profile = profile;
  await app.evaluate(({ BrowserWindow, app }) => { const w = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('/renderer/index.html')); w.setSize(1440, 940); w.show(); app.focus({ steal: true }); w.focus(); });
}
async function close() {
  if (!app) return; const closing = app, pid = closing.process().pid; app = null;
  const proof = await gracefulClose(closing, E, { timeoutMs: 60000 }); report.exits.push(proof); assert(proof.graceful);
  const archive = await preserveProfileArchive({ home: profile, output: E, pid });
  assert.equal(archive.status.status, 'complete');
}
async function settings() { await appAction(page, '#btn-settings'); await page.locator('#set-tab-apps').click(); await page.locator('#agui-connections-add').scrollIntoViewIfNeeded(); }
async function matrix(label, theme, width) {
  await page.locator('#set-tab-general').click(); await page.locator('#set-theme').selectOption(theme);
  await page.waitForFunction(theme => matchMedia('(prefers-color-scheme: dark)').matches === (theme === 'dark') && !document.querySelector('#set-theme').disabled, theme);
  await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('/renderer/index.html')).setSize(width, width === 980 ? 850 : 940), width);
  await page.locator('#set-tab-apps').click(); await page.locator('#agui-connections').scrollIntoViewIfNeeded();
  await page.waitForFunction(() => !document.querySelector('#toast').classList.contains('show'));
  await shot(label + '-settings'); await page.locator('#set-close').click(); await shot(label + '-chat');
  await page.locator('[data-executor-switch-trigger]').click();
  await page.waitForFunction(() => document.querySelector('[data-executor-switch-note]') && !document.querySelector('[data-executor-switch-note]').disabled);
  await shot(label + '-review'); await page.locator('[data-executor-switch-close]').click(); await settings();
}
async function switchToConnection() {
  await page.locator('[data-executor-switch-trigger]').click();
  const row = page.locator('[data-executor-switch-options] [data-executor-id="agui:' + connectionId + '"]');
  await row.click();
  assert.equal(await page.locator('[data-executor-switch-model]').isVisible(), false);
  await shot('executor-selected-light-zh-1440');
  await page.locator('[data-executor-switch-submit]').click();
  await until(async () => (await page.evaluate(() => window.grokbot.inspectExecutor('alpha'))).binding.executorId === 'agui:' + connectionId, 'saved executor binding');
  await page.locator('[data-executor-switch-close]').click();
  await page.locator('[data-executor-switch-overlay]').waitFor({ state: 'hidden' });
}
async function send(text, number) {
  await page.locator('#chat-input').fill(text); await page.locator('#btn-send').click();
  await until(() => requests.length === number, 'request ' + number);
}
function emit(res, event) { res.write('data: ' + JSON.stringify(event) + '\n\n'); }
(async () => {
  try {
    server = http.createServer(async (req, res) => {
      try {
        const chunks = []; for await (const chunk of req) chunks.push(chunk); const input = JSON.parse(Buffer.concat(chunks));
        requests.push(input); assert.equal(req.headers.authorization, 'Bearer OWNED-AGUI-FIXTURE');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        emit(res, { type: 'RUN_STARTED', threadId: input.threadId, runId: input.runId });
        if (input.messages.at(-1).content === 'hold this run') { held.push(res); return; }
        const messageId = 'reply-' + input.runId, text = '已确认：' + input.messages.at(-1).content;
        emit(res, { type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' }); emit(res, { type: 'TEXT_MESSAGE_CONTENT', messageId, delta: text });
        emit(res, { type: 'TEXT_MESSAGE_END', messageId }); emit(res, { type: 'RUN_FINISHED', threadId: input.threadId, runId: input.runId }); res.end();
      } catch (error) { report.serverError = error.message; res.end(); }
    });
    server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const bots = ['alpha', 'beta'].map(id => ({ id, name: id === 'alpha' ? '外部 Agent 验收伙伴' : '保留的 Beta', avatar: 'orbit', color: '#075bff',
      model: 'unused', harness: 'legacy', toolsEnabled: false, containerEnabled: false, persona: 'PRIVATE PERSONA ' + id,
      memory: { profile: 'PRIVATE MEMORY ' + id, journal: [] }, messages: [{ id: id + '-old', role: 'bot', text: 'PRIVATE OLD CHAT ' + id, ts: 1 }], skills: [], files: [] }));
    assert(new Store(profile).save({ bots, activeId: 'alpha', primaryBotId: 'alpha', configOpen: false, botMode: 'all', view: 'chat' }).ok);
    fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: initialLocale }));
    await launch(); await settings();
    await page.locator('#agui-connections-add').click();
    await page.locator('#agui-connection-name').fill('本机 AG-UI 验收服务');
    await page.locator('#agui-connection-endpoint').fill('http://127.0.0.1:' + server.address().port + '/agent');
    await page.locator('#agui-connection-token').fill('OWNED-AGUI-FIXTURE');
    await page.locator('#agui-connection-save').click();
    await page.locator('.agui-connection-row').waitFor();
    const status = await page.evaluate(() => window.grokbot.aguiConnectionsStatus());
    assert(status.ok && status.disclosure && status.connections.length === 1); connectionId = status.connections[0].id;
    assert(status.connections[0].hasCredential); assert(!JSON.stringify(status).includes('OWNED-AGUI-FIXTURE')); assert.equal(requests.length, 0);
    await shot('connections-saved-light-zh-1440'); pass('Native settings saves encrypted connection without a model request or credential echo');
    await page.locator('#set-close').click();
    await page.locator('#btn-new-bot').click(); await page.locator('#m-executor-trigger:not([disabled])').click();
    await page.locator('#m-executor-search').fill('AG-UI');
    await page.locator('#m-executor-options [data-executor-id="agui:' + connectionId + '"]').click();
    assert.equal(await page.locator('#m-model-row').isVisible(), false);
    await page.locator('#m-name').fill('外部研究伙伴与项目进度记录助手'); await shot('new-bot-selection-light-zh-1440');
    await page.locator('#m-create').click(); await page.locator('#modal-mask').waitFor({ state: 'hidden' });
    const created = (await state()).bots.find(bot => !['alpha', 'beta'].includes(bot.id));
    assert.equal(created.executorBinding.executorId, 'agui:' + connectionId); assert.equal(created.toolsEnabled, false);
    await shot('new-bot-created-light-zh-1440');
    await page.locator('#btn-new-bot').focus(); await page.keyboard.press('Enter');
    await page.locator('#modal-mask').waitFor({ state: 'visible' }); await page.keyboard.press('Escape');
    await page.locator('#modal-mask').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-new-bot');
    await page.locator('#bot-list [data-id="alpha"] .bot-select').click(); await switchToConnection();
    pass('Native mouse creation selects the saved Agent without model controls and leaves host tools disabled');
    if (uiOnly) {
      await send('hold this run', 1); await page.locator('[data-executor-switch-trigger]').click();
      await page.locator('[data-executor-switch-stop]').waitFor();
      assert.match(await page.locator('[data-executor-switch-stop]').innerText(), /停止等待|Stop waiting/);
      await shot('waiting-stop-light-zh-1440'); await page.locator('[data-executor-switch-stop]').click();
      await until(async () => (await page.evaluate(() => window.grokbot.inspectExecutor('alpha'))).state.status === 'unknown', 'unknown for native UI matrix');
      await page.locator('[data-executor-switch-close]').click(); await settings();
      await matrix('target-light-' + initialLocale + '-1440', 'light', 1440);
      await matrix('target-dark-' + initialLocale + '-980', 'dark', 980);
      assert.deepEqual(report.errors, []); assert.equal(requests.length, 1);
      pass('Native UI matrix and Enter/Escape focus return verified in locale ' + initialLocale);
      await close(); report.ok = true; return;
    }
    await send('第一轮', 1); await until(async () => (await botState()).aguiConversation?.messages.length === 2, 'first confirmed pair');
    await send('第二轮', 2); await until(async () => (await botState()).aguiConversation?.messages.length === 4, 'second confirmed pair');
    assert.deepEqual(requests[1].messages.map(m => m.content), ['第一轮', '已确认：第一轮', '第二轮']);
    assert.equal(requests[0].threadId, requests[1].threadId); assert(!JSON.stringify(requests).includes('PRIVATE'));
    await shot('two-turn-chat-light-zh-1440'); pass('Two actual desktop sends stream and commit only confirmed scoped history; private Bot data stays local');
    const taskResult = await page.evaluate(() => window.grokbot.dispatchTask({ botId: 'alpha', instruction: '独立文字任务', mode: 'text' }));
    assert(taskResult.ok, JSON.stringify(taskResult));
    await until(async () => { const result = await page.evaluate(() => window.grokbot.listTasks('alpha')); return result.tasks.some(t => t.id === taskResult.task.id && t.status === 'done'); }, 'task receipt');
    assert.equal(requests.length, 3); assert.equal(requests[2].messages.length, 1); assert.match(requests[2].threadId, /^agui-task-/);
    assert.equal((await botState()).aguiConversation.messages.length, 4); pass('Actual TaskBoard IPC and runner use an independent thread and preserve chat projection');
    if (packageSmoke) {
      assert(target, 'Package smoke requires an explicit candidate App');
      await send('hold this run', 4); await page.locator('[data-executor-switch-trigger]').click();
      await page.locator('[data-executor-switch-stop]').waitFor(); await shot('waiting-stop-light-zh-1440');
      await page.locator('[data-executor-switch-stop]').click();
      await until(async () => (await page.evaluate(() => window.grokbot.inspectExecutor('alpha'))).state.status === 'unknown', 'packaged stop unknown');
      assert.equal((await botState()).aguiConversation.messages.length, 4);
      await shot('unknown-review-light-zh-1440'); await page.locator('[data-executor-switch-close]').click();
      await settings(); await matrix('package-dark-' + initialLocale + '-980', 'dark', 980);
      const beta = await botState('beta');
      for (const [key, value] of Object.entries(bots[1])) assert.deepEqual(beta[key], value, 'Preserve Beta ' + key);
      assert.equal(requests.length, 4); assert.deepEqual(report.errors, []); assert(!report.serverError);
      pass('Signed package preserves history and unrelated Bot data; local stop remains unknown');
      await close(); report.ok = true; return;
    }
    await close(); await launch(); assert.equal(requests.length, 3);
    await send('重启后续聊', 4); await until(async () => (await botState()).aguiConversation?.messages.length === 6, 'restart confirmed pair');
    assert.equal(requests[3].messages.length, 5); pass('Normal quit/archive/reopen restores encrypted connection and confirmed history without replay');
    await send('hold this run', 5); await page.locator('[data-executor-switch-trigger]').click();
    await page.locator('[data-executor-switch-stop]').waitFor(); assert.match(await page.locator('[data-executor-switch-stop]').innerText(), /停止等待/);
    await shot('waiting-stop-light-zh-1440'); await page.locator('[data-executor-switch-stop]').click();
    await until(async () => (await page.evaluate(() => window.grokbot.inspectExecutor('alpha'))).state.status === 'unknown', 'unknown after local stop');
    assert.equal((await botState()).aguiConversation.messages.length, 6); await shot('unknown-review-light-zh-1440');
    await page.locator('[data-executor-switch-close]').click(); pass('Stop waiting aborts locally and exposes unknown outcome review without promoting partial history');
    await settings(); await page.locator('.agui-connection-toggle').click();
    await until(async () => !(await page.evaluate(() => window.grokbot.aguiConnectionsStatus())).connections[0].enabled, 'disabled connection');
    await matrix('target-dark-zh-980', 'dark', 980);
    await page.locator('#set-tab-general').click(); await page.locator('#set-language').selectOption('en');
    await page.waitForFunction(() => !document.querySelector('#set-language').disabled);
    expectedLocale = 'en';
    await close(); await launch();
    await page.waitForFunction(() => document.documentElement.lang === 'en'); await settings();
    await matrix('target-dark-en-980', 'dark', 980); await matrix('target-light-en-1440', 'light', 1440);
    pass('Target settings/chat/review cover native themes, 1440/980 widths and actual English after restart');
    const beta = (await state()).bots.find(bot => bot.id === 'beta');
    for (const [key, value] of Object.entries(bots[1])) assert.deepEqual(beta[key], value, 'Preserve Beta ' + key);
    assert.equal(requests.length, 5); assert.deepEqual(report.errors, []); assert(!report.serverError);
    await close(); report.ok = true;
  } catch (error) { failure = error; report.ok = false; report.error = error.stack;
    fs.writeFileSync(path.join(E, 'failure.json'), JSON.stringify(report, null, 2) + '\n');
    if (page) await shot('failure').catch(() => {}); }
  finally {
    await close().catch(error => { report.closeError = error.message; report.ok = false; });
    held.forEach(res => res.end()); for (const socket of sockets) socket.destroy();
    if (server) await new Promise(resolve => server.close(resolve));
    report.requests = requests.map(r => ({ threadId: r.threadId, runId: r.runId, messageCount: r.messages.length })); report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(E, 'result.json'), JSON.stringify(report, null, 2) + '\n');
    process.stdout.write(JSON.stringify({ ok: report.ok, checks: report.checks.length, error: report.error, evidence: E }) + '\n');
    if (failure || !report.ok) process.exitCode = 1;
  }
})();
