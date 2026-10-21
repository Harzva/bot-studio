'use strict';
// Real Electron owner UI -> IPC -> publication module -> ExternalGateway ->
// ExternalExecutor -> owned loopback model. No installed profile or live key.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');
const { appAction } = require('./ui-helpers');
const root = path.resolve(__dirname, '..');

// Only the frozen unified candidate is added here; canonical authorization is unchanged.
const unifiedEvidenceRoot = path.resolve(root, '..', 'native-mainline-evidence', '20261021-unified-workspace');
const unifiedCandidate = path.join(unifiedEvidenceRoot, 'package/frozen09/output/OpenBot-darwin-arm64/OpenBot.app');
function validateUnifiedCandidate(candidate, evidenceOutput) {
  if (candidate !== unifiedCandidate) return false;
  const regular = (file, directory) => {
    const stat = fs.lstatSync(file);
    assert(!stat.isSymbolicLink() && fs.realpathSync(file) === file, 'candidate paths cannot follow symlinks');
    assert(directory ? stat.isDirectory() : stat.isFile(), 'candidate path type');
  };
  regular(candidate, true);
  const archive = path.join(candidate, 'Contents/Resources/app.asar');
  const executable = path.join(candidate, 'Contents/MacOS/OpenBot');
  regular(archive, false); regular(executable, false); fs.accessSync(executable, fs.constants.X_OK);
  assert(evidenceOutput.startsWith(unifiedEvidenceRoot + path.sep), 'candidate output must stay in unified evidence');
  const asar = require('@electron/asar'), crypto = require('node:crypto');
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
  const pkg = JSON.parse(asar.extractFile(archive, 'package.json').toString());
  const source = fingerprint(root);
  assert.equal(build.sourceSha256, source.sourceSha256); assert.equal(build.version, require('../package.json').version);
  assert.equal(pkg.version, build.version);
  // Match release-check: packager removes only these development metadata keys
  // and the root lockfile; bind their original input bytes through build.files.
  assert.deepEqual(build.files, source.files, 'candidate original source inputs');
  const normalizePackage = value => {
    const normalized = { ...value };
    for (const key of ['private', 'scripts', 'devDependencies']) delete normalized[key];
    return normalized;
  };
  assert.deepEqual(pkg, normalizePackage(require('../package.json')), 'candidate normalized package identity');
  const frozenFile = path.join(unifiedEvidenceRoot, 'package/frozen09/frozen-release-input.json');
  regular(frozenFile, false);
  const frozen = JSON.parse(fs.readFileSync(frozenFile, 'utf8'));
  assert.equal(frozen.sourceRoot, root); assert.equal(frozen.candidateApp, candidate);
  assert.equal(frozen.sourceSha256, source.sourceSha256);
  assert.match(frozen.asarSha256, /^[a-f0-9]{64}$/);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex'), frozen.asarSha256, 'B-verified frozen ASAR');
  for (const [file, expected] of Object.entries(source.files)) {
    if (file === 'package.json' || file === 'package-lock.json') continue;
    assert.equal(crypto.createHash('sha256').update(asar.extractFile(archive, file)).digest('hex'), expected, 'candidate ASAR bytes: ' + file);
  }
  return true;
}

const appPath = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const out = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-bot-service-ui-'));
if (appPath) assert(validateUnifiedCandidate(appPath, path.resolve(out)), 'Only the exact frozen unified candidate is allowed; canonical is forbidden');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-bot-service-ui-'));
const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-bot-service-home-'));
const evidence = { checks: [], teardown: [], screenshots: [], identities: [], errors: [], fixtureCalls: 0, liveProvider: false };
const before = fingerprint().sourceSha256;
let app, page, failure, client;
const calls = [], held = [];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, maximum = 10000) { const end = Date.now() + maximum;
  do { const result = await fn(); if (result) return result; await wait(40); } while (Date.now() < end);
  throw Error('Timeout: ' + label);
}
function check(name, result) { assert.ok(result, name); evidence.checks.push(name); console.log('PASS ' + name); }
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const provider = http.createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    let text = ''; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text); calls.push(body);
    const input = body.messages.filter(m => m.role === 'user').at(-1).content;
    if (input === 'UI_SLOW') { held.push(res); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: '客服测试回复：' + input }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } }));
  } catch (error) { evidence.errors.push(error.message); res.writeHead(500); res.end(); }
});
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(OPENBOT_|GROKBOT_|ELECTRON_RUN_AS_NODE|NODE_OPTIONS)/.test(key) || /(?:API_KEY|TOKEN|SECRET|PASSWORD)$/.test(key)) delete env[key];
env.OPENBOT_USERDATA = home; env.HOME = userHome;
for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME']) delete env[key];
async function launch() {
  app = await _electron.launch({ executablePath: appPath ? path.join(appPath, 'Contents/MacOS/OpenBot') : require('electron'),
    args: appPath ? [] : [root], cwd: root, env, timeout: 45000 });
  page = await app.firstWindow(); page.setDefaultTimeout(10000);
  page.on('pageerror', e => evidence.errors.push(e.message));
  await page.locator('#btn-settings').waitFor();
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), home: app.getPath('userData'), packaged: app.isPackaged, version: app.getVersion(), executable: process.execPath, userHome: process.env.HOME }));
  assert.equal(identity.home, home); assert.equal(identity.packaged, Boolean(appPath));
  assert.equal(identity.userHome, userHome); assert.equal(identity.version, require('../package.json').version);
  assert.equal(identity.path, appPath ? path.join(appPath, 'Contents/Resources/app.asar') : root);
  if (appPath) assert.equal(fs.realpathSync(identity.executable), fs.realpathSync(path.join(appPath, 'Contents/MacOS/OpenBot')));
  identity.runtime = (await page.evaluate(() => window.grokbot.info())).runtime;
  assert.equal(identity.runtime.build.sourceSha256, before);
  evidence.identities.push(identity);
  await appAction(page, '#btn-settings'); await page.locator('#set-tab-apps').click();
  await until(async () => /已停止|Stopped/.test(await page.locator('#bot-service-state').innerText()), 'read initial service status');
}
async function shot(name) {
  assert.equal(await page.locator('#bot-service-token-dialog').evaluate(el => el.open), false);
  await page.screenshot({ path: path.join(out, name + '.png') }); evidence.screenshots.push(name + '.png');
}
const status = () => page.evaluate(() => window.grokbot.botServiceStatus());
async function grant(publicationId, name) {
  const form = page.locator('form[data-action="grant"][data-publication-id="' + publicationId + '"]');
  await form.locator('[name="name"]').fill(name);
  await form.locator('[name="readOnly"]').uncheck();
  await form.locator('[type="submit"]').click();
  await page.locator('#bot-service-token-dialog').waitFor({ state: 'visible' });
  const token = await page.locator('#bot-service-token-value').inputValue(); assert.match(token, /^obs_/);
  await page.locator('#bot-service-token-close').click();
  await until(async () => await page.locator('#bot-service-token-value').inputValue() === '', 'cleared token');
  await until(async () => form.locator('[type="submit"]').evaluate(el => document.activeElement === el), 'restored caller button focus');
  return token;
}
async function api(url, token, method = 'GET', body) {
  const r = await fetch(url, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, data: await r.json() };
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
(async () => {
  try {
    fs.mkdirSync(out, { recursive: true });
    const modelPort = await listen(provider);
    const reservation = http.createServer(); const port = await listen(reservation); await new Promise(resolve => reservation.close(resolve));
    const config = new Config(home); assert.equal(config.upsertProfile({ id: 'fixture', name: 'Owned model fixture',
      baseUrl: 'http://127.0.0.1:' + modelPort + '/v1', model: 'fixture', apiKey: 'fixture-only-key' }).ok, true);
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
    check('Settings exposes a real service panel without starting a listener or model call', !(await status()).running && calls.length === 0);
    check('CLI Bot remains visible with a disabled publication option', await page.locator('#bot-service-bot-select option[value="cli"]').isDisabled());
    await page.locator('#bot-service-port').fill(String(port)); await page.locator('#bot-service-configure').click();
    await until(async () => (await status()).port === port, 'saved port');
    await page.locator('#bot-service-bot-select').selectOption('support'); await page.locator('#bot-service-publish-button').click();
    const publication = await until(async () => (await status()).publications[0], 'publication');
    const alice = await grant(publication.id, '小程序后端');
    const bob = await grant(publication.id, '外部智能体');
    const publicView = JSON.stringify(await status());
    check('UI-created caller secrets are one-time and absent from the management snapshot', !publicView.includes(alice) && !publicView.includes(bob) && !publicView.includes('tokenHash'));
    await page.locator('#bot-service-start').click();
    const running = await until(async () => { const s = await status(); return s.running && s; }, 'started');
    const endpoint = running.publications[0].apiUrl, mcp = running.publications[0].mcpUrl;
    check('Displayed endpoints belong to the actual loopback listener', endpoint.startsWith('http://127.0.0.1:' + port + '/') &&
      await page.locator('[data-endpoint-value="api"]').innerText() === endpoint);
    const body = { requestId: 'ui-first', conversationId: 'customer-1', text: 'UI_HELLO' };
    const submitted = await api(endpoint + '/requests', alice, 'POST', body); assert.equal(submitted.data.ok, true);
    const taskId = submitted.data.request.id;
    const done = await until(async () => { const r = await api(endpoint + '/requests/' + taskId, alice); return r.data.request?.status === 'done' && r; }, 'model result');
    check('Real desktop Bot produces an API result through the existing executor', done.data.request.text.includes('UI_HELLO') && calls.length === 1);
    const moduleRequire = createRequire(require.resolve('@openbot/bot-service'));
    const { Client } = await import(pathToFileURL(moduleRequire.resolve('@modelcontextprotocol/sdk/client/index.js')).href);
    const { StreamableHTTPClientTransport } = await import(pathToFileURL(moduleRequire.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js')).href);
    client = new Client({ name: 'owned-desktop-ui-verifier', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcp), { requestInit: { headers: { Authorization: 'Bearer ' + alice } } }));
    const duplicate = (await client.callTool({ name: 'openbot_submit', arguments: { request_id: body.requestId, conversation_id: body.conversationId, text: body.text } })).structuredContent;
    check('Official MCP client reuses the HTTP receipt without a second model call', duplicate.duplicate && duplicate.request.id === taskId && calls.length === 1);
    check('Another UI-created caller cannot read the first caller receipt', (await api(endpoint + '/requests/' + taskId, bob)).status === 404);
    const serialized = JSON.stringify(calls);
    check('External context has no desktop memory, history, other Bot or tools', !/PRIVATE_DESKTOP_|"id":"brain"/.test(serialized) && calls.every(body => !body.tools?.length));
    await page.locator('#bot-service-refresh').click();
    await until(async () => Number(await page.locator('#bot-service-requests').innerText()) > 0, 'metrics');
    await page.locator('#bot-service-settings').scrollIntoViewIfNeeded(); await shot('service-zh-light');
    const aliceGrant = (await status()).publications[0].grants.find(g => g.name === '小程序后端');
    await page.locator('button[data-action="arm-revoke"][data-grant-id="' + aliceGrant.id + '"]').click();
    await page.locator('button[data-action="revoke"][data-grant-id="' + aliceGrant.id + '"]').click();
    await until(async () => !(await status()).publications[0].grants.some(g => g.id === aliceGrant.id), 'revoke');
    check('UI revocation takes effect on the live HTTP listener', (await api(endpoint, alice)).status === 401);
    const slow = await api(endpoint + '/requests', bob, 'POST', { requestId: 'ui-slow', conversationId: 'customer-2', text: 'UI_SLOW' });
    await until(() => held.length > 0, 'slow model entered');
    await page.locator('#bot-service-stop').click(); await until(async () => !(await status()).running, 'stop');
    await page.locator('#bot-service-start').click(); await until(async () => (await status()).running, 'restart');
    const interrupted = await api(endpoint + '/requests/' + slow.data.request.id, bob);
    check('Stop cancels in-flight execution; restart retains its interrupted receipt', interrupted.data.request.status === 'interrupted' && calls.length === 2);
    await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 720));
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => window.grokbot.setAppearance('dark'));
    await page.locator('#bot-service-settings').scrollIntoViewIfNeeded(); await shot('service-zh-dark-980');
    await page.locator('.bot-service-guide > summary').click();
    await page.locator('.bot-service-guide').scrollIntoViewIfNeeded(); await shot('service-zh-dark-980-bottom');
    await client.close(); client = null;
    await closeApp();
    check('Normal app exit releases the listening port', await fetch(running.url + '/healthz').then(() => false, () => true));
    fs.writeFileSync(path.join(home, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'en' }));
    await launch();
    const restarted = await status();
    check('App restart preserves publications and revocation, without automatic listening', !restarted.running && restarted.publications.length === 1 && restarted.publications[0].grants.length === 1);
    await page.locator('#bot-service-settings').scrollIntoViewIfNeeded(); await shot('service-en-light');
    check('English service page renders its localized heading', /BOT API and MCP service/.test(await page.locator('#bot-service-title').innerText()));
    await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 720));
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => window.grokbot.setAppearance('dark'));
    await until(() => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), 'English dark media');
    await page.locator('.bot-service-guide > summary').click();
    await page.locator('.bot-service-guide').scrollIntoViewIfNeeded(); await shot('service-en-dark-980-bottom');
    check('Compact service controls fit the settings content width', await page.locator('#bot-service-settings').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    check('Model configuration remains byte-identical', fs.readFileSync(path.join(home, 'config.json'), 'utf8') === configBefore);
    check('Source and live runtime identities match', evidence.identities.every(i => i.runtime.build.sourceSha256 === before));
    check('No renderer errors were observed', evidence.errors.length === 0);
  } catch (error) { failure = error; evidence.failure = { message: error.message, stack: error.stack }; console.error(error.stack); }
  finally {
    await client?.close().catch(() => {}); await closeApp().catch(e => { evidence.errors.push(e.message); failure ||= e; });
    provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve));
    evidence.fixtureCalls = calls.length; evidence.sourceBefore = before; evidence.sourceAfter = fingerprint().sourceSha256;
    evidence.passed = !failure && evidence.sourceBefore === evidence.sourceAfter;
    evidence.profileRemoved = false;
    if (evidence.passed && evidence.teardown.length && evidence.teardown.every(entry => entry.graceful && entry.profileArchive?.ok)) {
      try {
        fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(userHome, { recursive: true, force: true });
        evidence.profileRemoved = !fs.existsSync(home) && !fs.existsSync(userHome);
      } catch (error) { failure ||= error; evidence.passed = false; evidence.errors.push(error.message); }
    }
    if (failure) evidence.failure = { message: failure.message, stack: failure.stack };
    evidence.retainedFailureFixtures = evidence.profileRemoved ? null : { home, userHome };
    fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify(evidence, null, 2) + '\n');
    console.log(JSON.stringify({ passed: evidence.passed, checks: evidence.checks.length, output: out }));
    if (!evidence.passed) process.exitCode = 1;
  }
})();
