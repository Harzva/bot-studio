'use strict';
// Owned Electron process only: real renderer/IPC/manager/gateway/executor, SDK module boundary fake.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { appAction } = require('./ui-helpers');
const root = path.resolve(__dirname, '..');
const { validateProjectCollaborationCandidate } = require('./project-collaboration-candidate-helper');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');
const candidate = '/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-feishu-interconnect/candidate/OpenBot.app';
const appPath = process.env.OPENBOT_E2E_APP;
const out = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-feishu-ui-'));
if (appPath && !validateProjectCollaborationCandidate(appPath, path.resolve(out), root) && (path.resolve(appPath) !== candidate || fs.realpathSync(appPath) !== candidate)) {
  throw new Error('Refusing unowned app: only source or exact task evidence candidates may run. Canonical OpenBot.app is forbidden.');
}
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-feishu-ui-'));
const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-feishu-home-'));
const sourceSha256 = fingerprint().sourceSha256;
const evidence = { ok: false, packaged: Boolean(appPath), candidateApp: appPath || null, sourceSha256,
  checks: [], screenshots: [], identities: [], exits: [], teardown: [], errors: [], liveProvider: false, sdkBoundaryFake: true };
const secret = 'OWNED_FEISHU_FIXTURE_SECRET_NEVER_DISPLAY';
const calls = [];
const fullReply = '飞书测试回复：OWNED_FEISHU_HELLO\n' + '完整结果'.repeat(620);
let app, page, failure;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, maximum = 15000) { const end = Date.now() + maximum;
  do { const result = await fn(); if (result) return result; await wait(60); } while (Date.now() < end);
  throw Error('Timeout: ' + label);
}
function check(name, result) { assert.ok(result, name); evidence.checks.push(name); console.log('PASS ' + name); }
const provider = http.createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    let text = ''; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text); calls.push(body);
    const input = body.messages.filter(m => m.role === 'user').at(-1).content;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: fullReply }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } }));
  } catch (error) { evidence.errors.push(error.message); res.writeHead(500); res.end(); }
});
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(OPENBOT_|GROKBOT_|ELECTRON_RUN_AS_NODE|NODE_OPTIONS)/.test(key) || /(?:API_KEY|TOKEN|SECRET|PASSWORD)$/.test(key)) delete env[key];
env.OPENBOT_USERDATA = home; env.HOME = userHome;
for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME']) delete env[key];
const status = () => page.evaluate(() => window.grokbot.feishuStatus());
async function fakeState() { return app.evaluate(() => ({ sockets: globalThis.__ownedFeishu.sockets.length,
  replies: globalThis.__ownedFeishu.replies, probes: globalThis.__ownedFeishu.probes, closes: globalThis.__ownedFeishu.closes })); }
async function setTheme(theme) {
  await page.emulateMedia({ colorScheme: theme });
  const result = await page.evaluate(value => window.grokbot.setAppearance(value), theme);
  assert.equal(result.ok, true, 'appearance IPC must succeed');
  assert.equal(result.effective, theme, 'native effective appearance must match');
  await until(() => page.evaluate(value => matchMedia('(prefers-color-scheme: ' + value + ')').matches, theme), theme + ' renderer media');
}
async function launch() {
  app = await _electron.launch({ executablePath: appPath ? path.join(appPath, 'Contents/MacOS/OpenBot') : require('electron'),
    args: appPath ? [] : [root], cwd: root, env, timeout: 45000 });
  const child = app.process(); child.once('exit', (code, signal) => evidence.exits.push({ pid: child.pid, code, signal }));
  page = await app.firstWindow(); page.setDefaultTimeout(12000);
  page.on('pageerror', e => evidence.errors.push(e.message));
  // app.getAppPath() works for both source and packaged resources; require belongs to main, never renderer.
  await app.evaluate(({ app }) => {
    const req = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/main.js');
    const sdkFile = req.resolve('@larksuiteoapi/node-sdk');
    const fixture = globalThis.__ownedFeishu = { sockets: [], replies: [], probes: 0, closes: 0, failAuth: false };
    class Client {
      constructor() {
        this.auth = { v3: { tenantAccessToken: { internal: async () => {
          fixture.probes++; if (fixture.failAuth) throw new Error('OWNED_FEISHU_FIXTURE_SECRET_NEVER_DISPLAY');
          return { code: 0, tenant_access_token: 'owned-never-real-token', expire: 7200 };
        } } } };
        this.im = { message: { reply: async input => { fixture.replies.push(input); return { code: 0, data: { message_id: 'owned-reply' } }; } } };
      }
    }
    class WSClient {
      constructor(options) { this.options = options; fixture.sockets.push(this); }
      async start({ eventDispatcher }) { this.dispatcher = eventDispatcher; this.options.onReady?.(); }
      async close() { this.closed = true; fixture.closes++; }
      getConnectionStatus() { return { state: this.closed ? 'idle' : 'connected' }; }
    }
    class EventDispatcher { register(handlers) { this.handlers = handlers; return this; } }
    const noop = async () => { throw new Error('Unexpected SDK HTTP access'); };
    const fake = { Client, WSClient, EventDispatcher, Domain: { Feishu: 'owned-no-network' },
      defaultHttpInstance: Object.fromEntries(['request', 'get', 'post', 'put', 'patch', 'delete', 'head', 'options'].map(key => [key, noop])) };
    req.cache[sdkFile] = { id: sdkFile, filename: sdkFile, loaded: true, exports: fake };
  });
  await page.locator('#btn-settings').waitFor();
  await setTheme('light');
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), home: app.getPath('userData'), packaged: app.isPackaged, version: app.getVersion(), userHome: process.env.HOME, executable: process.execPath }));
  assert.equal(identity.userHome, userHome);
  assert.equal(identity.path, appPath ? path.join(appPath, 'Contents/Resources/app.asar') : root);
  assert.equal(identity.version, require('../package.json').version);
  if (appPath) assert.equal(fs.realpathSync(identity.executable), fs.realpathSync(path.join(appPath, 'Contents/MacOS/OpenBot')));
  assert.equal(identity.home, home); assert.equal(identity.packaged, Boolean(appPath));
  identity.runtime = (await page.evaluate(() => window.grokbot.info())).runtime;
  assert.equal(identity.runtime.build.sourceSha256, sourceSha256, 'runtime must match reviewed source fingerprint');
  evidence.identities.push(identity);
  await appAction(page, '#btn-settings'); await page.locator('#set-tab-apps').click();
  await page.locator('#feishu-interconnect-section').waitFor();
}
async function shot(name, target = '#feishu-interconnect-section') {
  assert.equal(await page.locator('#feishu-app-secret').inputValue(), '');
  assert(!await page.locator('body').innerText().then(value => value.includes(secret)));
  await page.locator(target).scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(out, name + '.png') }); evidence.screenshots.push(name + '.png');
}
async function closeApp() {
  if (!app) return;
  const closing = app, child = closing.process(); app = null; page = null;
  const file = path.join(out, 'quit-' + child.pid + '.jsonl');
  const entry = { pid: child.pid, signalSent: false, graceful: false }; evidence.teardown.push(entry);
  const exited = new Promise(resolve => child.exitCode !== null || child.signalCode !== null ? resolve({ code: child.exitCode, signal: child.signalCode }) : child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    const impl = closing._connection?.toImpl?.(closing);
    const nodeSocket = impl?._nodeConnection?._transport?._ws, browserSocket = impl?._browserContext?._browser?._connection?._transport?._ws;
    assert.equal(require('playwright-core/package.json').version, '1.62.1');
    assert.equal(typeof nodeSocket?.terminate, 'function'); assert.equal(typeof browserSocket?.terminate, 'function');
    // Match the reviewed Electron44/Playwright teardown in agent-workspace.e2e:
    // normal App quit runs while attached, then the test debuggers detach.
    await closing.evaluate(({ app }, filename) => {
      const fs = process.getBuiltinModule('node:fs'), inspector = process.getBuiltinModule('node:inspector');
      for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, (_event, code) => fs.appendFileSync(filename, JSON.stringify({ event, code }) + '\n'));
      setTimeout(() => { inspector.close(); app.quit(); }, 500);
      return { scheduled: true };
    }, file);
    nodeSocket.terminate();
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(row => row.event === 'quit'), 'normal App quit', 45000);
    browserSocket.terminate();
    let timer;
    const result = await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => resolve(null), 45000); })]).finally(() => clearTimeout(timer));
    assert(result, 'Owned Electron must exit after normal quit'); assert.equal(result.code, 0); assert.equal(result.signal, null);
    entry.lifecycle = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    for (const event of ['before-quit', 'will-quit', 'quit']) assert(entry.lifecycle.some(row => row.event === event));
    Object.assign(entry, { exitCode: result.code, signal: result.signal, graceful: true });
    entry.profileArchive = await preserveProfileArchive({ home: home, output: out, pid: child.pid });
    await closing.close();
  } catch (error) {
    entry.error = error.message;
    if (child.exitCode === null && child.signalCode === null) { entry.signalSent = true; entry.forcedFailureCleanup = true; child.kill('SIGKILL'); await exited; }
    throw error;
  }
}
async function emit(event) { return app.evaluate(async (_electron, input) => {
  const socket = globalThis.__ownedFeishu.sockets.filter(s => !s.closed).at(-1);
  if (!socket) throw Error('No owned socket');
  return socket.dispatcher.handlers['im.message.receive_v1'](input);
}, event); }
function event(id, { sender = 'ou_allowed', group, mention = false } = {}) {
  return { sender: { sender_type: 'user', sender_id: { open_id: sender } }, message: {
    message_id: id, chat_id: group || 'oc_private', chat_type: group ? 'group' : 'p2p', message_type: 'text',
    content: JSON.stringify({ text: 'OWNED_FEISHU_HELLO' }), mentions: mention ? [{ id: { open_id: 'ou_bot' }, key: '@bot' }] : [] } };
}
async function fill(name, appId) {
  await page.locator('#feishu-name').fill(name); await page.locator('#feishu-app-id').fill(appId);
  await page.locator('#feishu-app-secret').fill(secret); await page.locator('#feishu-bot-id').selectOption('support');
  await page.locator('#feishu-bot-open-id').fill('ou_bot'); await page.locator('#feishu-allowed-users').fill('ou_allowed');
  await page.locator('#feishu-allowed-groups').fill('oc_allowed');
}
(async () => {
  try {
    fs.mkdirSync(out, { recursive: true });
    const port = await new Promise(resolve => provider.listen(0, '127.0.0.1', () => resolve(provider.address().port)));
    assert.equal(new Config(home).upsertProfile({ id: 'fixture', name: 'Owned model fixture',
      baseUrl: 'http://127.0.0.1:' + port + '/v1', model: 'fixture', apiKey: 'fixture-only-key' }).ok, true);
    const bots = ['support', 'brain', 'cli'].map(id => ({ id, name: { support: '售后客服', brain: '主 BOT', cli: 'CLI 助手' }[id],
      providerId: 'fixture', model: 'fixture', harness: 'legacy', agent: id === 'cli' ? { id: 'codex' } : null,
      toolsEnabled: id === 'brain', executionLocation: 'local', avatar: 'pal-sprout', color: '#5b8cff', persona: '你是售后助手。',
      messages: [{ role: 'user', text: 'PRIVATE_DESKTOP_CHAT' }], files: [], skills: [], channels: {},
      memory: { profile: 'PRIVATE_DESKTOP_MEMORY', journal: [] } }));
    assert.equal(new Store(home).save({ version: 6, bots, primaryBotId: 'brain', activeId: 'support',
      view: 'chat', configOpen: false, shared: { files: [], skills: [] } }).ok, true);
    fs.writeFileSync(path.join(home, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }));
    const configBefore = fs.readFileSync(path.join(home, 'config.json'), 'utf8');
    await launch();
    check('Opening settings does not connect SDK or call model', (await status()).connections.length === 0 && (await fakeState()).sockets === 0 && calls.length === 0);
    check('BOT API/MCP panel and all 27 catalog cards remain present', await page.locator('#bot-service-settings').count() === 1 && await page.locator('.apps-card[data-app]').count() === 27 && await page.locator('.apps-catalog-card').count() === 24);
    await shot('interconnect-zh-light-overview', '.apps-intro');
    await shot('feishu-zh-light-empty');
    await fill('Owned Feishu', 'cli_0123456789abcdef');
    await page.locator('#feishu-allowed-users').fill(''); await page.locator('#feishu-save').click();
    await wait(150);
    check('Empty sender allowlist cannot save a connection', (await status()).connections.length === 0);
    await page.locator('#feishu-allowed-users').fill('ou_allowed'); await page.locator('#feishu-save').click();
    const first = await until(async () => (await status()).connections[0], 'first save');
    await until(async () => await page.locator('#feishu-app-secret').inputValue() === '', 'secret cleared');
    check('Saved connection exposes presence and no credential', first.hasSecret && !JSON.stringify(await status()).includes(secret));
    await page.locator('#feishu-name').fill('Owned Feishu edited'); await page.locator('#feishu-save').click();
    await until(async () => (await status()).connections[0].name === 'Owned Feishu edited', 'edit without secret');
    await page.locator('#feishu-probe').click();
    await until(async () => (await fakeState()).probes > 0, 'probe');
    check('Probe uses fake official SDK boundary without opening a websocket', (await fakeState()).sockets === 0);
    await page.locator('#feishu-connect').click();
    await until(async () => (await status()).connections[0].state === 'connected', 'connected');
    await shot('feishu-zh-light-connected');
    await emit(event('owned-message-one'));
    await until(async () => (await fakeState()).replies.length === 1, 'end-to-end reply');
    check('Fake SDK event reaches real gateway/executor/model and replies through SDK', calls.length === 1 && JSON.stringify((await fakeState()).replies[0]).includes('OWNED_FEISHU_HELLO'));
    const replyText = JSON.parse((await fakeState()).replies[0].data.content).text;
    check('Feishu reply is bounded while complete model result is retained', Array.from(replyText).length <= 1800 && replyText.length < fullReply.length);
    await page.locator('#feishu-refresh').click();
    await until(async () => await page.locator('#feishu-recent-requests [data-feishu-action="view"]').count() > 0, 'visible recent result');
    await page.locator('#feishu-recent-requests [data-feishu-action="view"]').first().click();
    await until(async () => await page.locator('#feishu-request-full-text').innerText() === fullReply, 'complete result dialog');
    check('Owner can read complete model result through real result-view IPC', await page.locator('#feishu-request-full-text').innerText() === fullReply);
    await page.locator('#feishu-request-close').click();
    await emit(event('owned-message-one')); await emit(event('owned-denied-user', { sender: 'ou_denied' }));
    await emit(event('owned-denied-group', { group: 'oc_denied', mention: true }));
    await emit(event('owned-no-mention', { group: 'oc_allowed' })); await wait(400);
    check('Duplicates, unauthorized senders/groups and absent mention produce no extra model or reply', calls.length === 1 && (await fakeState()).replies.length === 1);
    check('External context excludes desktop history/memory and tools', !/PRIVATE_DESKTOP_/.test(JSON.stringify(calls)) && calls.every(body => !body.tools?.length));
    await page.locator('#feishu-disconnect').click();
    await until(async () => (await status()).connections[0].state === 'disconnected', 'disconnect');
    check('Disconnect closes SDK transport', (await fakeState()).closes >= 1);
    await page.locator('#feishu-add-connection').click(); await fill('Second owned connection', 'cli_fedcba9876543210');
    await page.locator('#feishu-save').click();
    const second = await until(async () => (await status()).connections.find(value => value.appId === 'cli_fedcba9876543210'), 'second save');
    check('Multiple connections preserve their own app IDs', (await status()).connections.length === 2);
    await page.locator('#feishu-connection-list').selectOption(first.id);
    check('Selecting existing connection loads its saved fields with secret empty', await page.locator('#feishu-app-id').inputValue() === 'cli_0123456789abcdef' && await page.locator('#feishu-app-secret').inputValue() === '');
    await app.evaluate(() => { globalThis.__ownedFeishu.failAuth = true; });
    await page.locator('#feishu-probe').click();
    await until(async () => /失败|failed|未成功|错误/i.test(await page.locator('#feishu-message').innerText()), 'sanitized error');
    check('Provider errors do not expose credential in UI/status', !JSON.stringify(await status()).includes(secret) && !await page.locator('body').innerText().then(value => value.includes(secret)));
    await shot('feishu-zh-light-error');
    await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 720));
    await setTheme('dark'); await shot('feishu-zh-dark-980');
    await shot('feishu-zh-dark-980-actions', '.feishu-actions');
    await page.locator('#feishu-guide > summary').click();
    await shot('feishu-zh-dark-980-bottom', '#feishu-guide');
    check('Feishu form fits compact settings width', await page.locator('#feishu-interconnect-section').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await closeApp();
    fs.writeFileSync(path.join(home, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'en' }));
    await launch();
    check('Restart preserves both configurations and never auto-connects', (await status()).connections.length === 2 && (await status()).connections.every(value => value.state === 'disconnected') && (await fakeState()).sockets === 0);
    await shot('feishu-en-light');
    await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 720));
    await setTheme('dark'); await shot('feishu-en-dark-980');
    await shot('feishu-en-dark-980-actions', '.feishu-actions');
    await page.locator('#feishu-guide > summary').click();
    await shot('feishu-en-dark-980-bottom', '#feishu-guide');
    await page.locator('#feishu-connection-list').selectOption(second.id); await page.locator('#feishu-remove').click();
    await until(async () => (await status()).connections.length === 1, 'remove');
    check('Removing one connection preserves another', (await status()).connections[0].id === first.id);
    await page.locator('#apps-open-model-settings').click();
    check('External API setup opens real existing model settings', await page.locator('#set-tab-model').getAttribute('aria-selected') === 'true' && await page.locator('#set-panel-model').isVisible());
    await page.locator('#set-tab-apps').click();
    await page.locator('#apps-create-local-agent').click();
    await page.locator('#m-executor-trigger').waitFor({ state: 'visible' });
    check('Local agent link opens real BOT creation with executor picker', await page.locator('#modal-mask').isVisible() && await page.locator('#m-name').isVisible());
    await page.locator('#m-cancel').click();
    check('Model configuration remains byte-identical', fs.readFileSync(path.join(home, 'config.json'), 'utf8') === configBefore);
    check('No renderer or fixture errors observed', evidence.errors.length === 0);
  } catch (error) { failure = error; evidence.failure = { message: error.message, stack: error.stack }; console.error(error.stack); }
  finally {
    await closeApp().catch(error => { evidence.errors.push(error.message); failure ||= error; });
    provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve));
    evidence.fixtureCalls = calls.length; evidence.sourceAfter = fingerprint().sourceSha256;
    evidence.ok = !failure && evidence.sourceAfter === sourceSha256;
    evidence.profileRemoved = false;
    if (evidence.ok && evidence.teardown.length && evidence.teardown.every(entry => entry.graceful && entry.profileArchive?.ok)) {
      fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(userHome, { recursive: true, force: true });
      evidence.profileRemoved = !fs.existsSync(home) && !fs.existsSync(userHome);
    }
    evidence.retainedFailureFixtures = evidence.profileRemoved ? null : { home, userHome };
    evidence.processesStopped = evidence.exits.length === evidence.identities.length;
    fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify(evidence, null, 2) + '\n');
    console.log(JSON.stringify({ ok: evidence.ok, checks: evidence.checks.length, output: out }));
    if (!evidence.ok) process.exitCode = 1;
  }
})();
