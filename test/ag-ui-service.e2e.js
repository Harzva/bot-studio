'use strict';
// Real Electron owner UI -> IPC -> publication module -> ExternalGateway ->
// ExternalExecutor -> owned loopback model. No installed profile or live key.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { _electron, chromium } = require('playwright-core');
const { Config } = require('../src/config');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { validateAgUiCandidate } = require('./ag-ui-candidate-helper');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');
const { appAction } = require('./ui-helpers');
const root = path.resolve(__dirname, '..');
const evidenceRoot = require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "research/agui-m1-20261022");
const evidenceRoots = [evidenceRoot, require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "20261021-unified-executors")];
const selectedApp = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const appPath = selectedApp ? fs.realpathSync(selectedApp) : null;
const out = path.resolve(process.env.OPENBOT_E2E_OUT || path.join(evidenceRoot, appPath ? 'packaged-bot-service' : 'source-bot-service'));
const before = fingerprint().sourceSha256;
const consolidatedCandidate=appPath?validateAgUiCandidate(selectedApp,out,root):null;
function validateCandidate() {
  if (!appPath) return null;
  if(consolidatedCandidate)return consolidatedCandidate;
  const temporary = fs.realpathSync(os.tmpdir()), relative = path.relative(temporary, appPath);
  assert.match(relative, /^openbot-build\.[A-Za-z0-9]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/,
    'Only this task\'s temporary build candidate is permitted; never the installed App');
  assert.ok([path.join(temporary, relative), path.join(path.resolve(os.tmpdir()), relative)].includes(selectedApp), 'Candidate may use only the OS temporary-directory alias');
  let cursor = temporary;
  for (const name of relative.split(path.sep)) {
    cursor = path.join(cursor, name); const stat = fs.lstatSync(cursor);
    assert.ok(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid(), 'Candidate directories must be owned and cannot follow links');
  }
  const archive = path.join(appPath, 'Contents/Resources/app.asar');
  assert.equal(fs.realpathSync(archive), archive, 'Candidate ASAR cannot follow links');
  const asar = require('@electron/asar');
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
  const pkg = JSON.parse(asar.extractFile(archive, 'package.json').toString());
  assert.equal(build.sourceSha256, before, 'Candidate source must match the current checkout');
  assert.equal(build.version, require('../package.json').version); assert.equal(pkg.version, build.version);
  return { app: appPath, sourceSha256: build.sourceSha256, version: build.version };
}
// Source-only runs may write into this checkout's sibling research evidence.
// Packaged candidate/canonical admission remains unchanged.
if (!appPath || consolidatedCandidate) evidenceRoots.push(path.resolve(root, '..', 'research/consolidation-20261022'));
// This round's source checkout or its fully verified candidate may use this fixed root.
const fullIntegrationHelper = require('./full-integration-candidate-helper');
if ((root === fullIntegrationHelper.sourceRoot && !appPath) ||
    (selectedApp === fullIntegrationHelper.candidateApp && consolidatedCandidate?.app === fullIntegrationHelper.candidateApp)) {
  evidenceRoots.push(fullIntegrationHelper.evidenceRoot);
}
function validateOutput() {
  const evidenceRoot = evidenceRoots.find(directory => out.startsWith(directory + path.sep));
  assert.ok(evidenceRoot, 'Output must stay inside this task\'s evidence directory');
  assert.equal(fs.realpathSync(evidenceRoot), evidenceRoot, 'Evidence root cannot follow links');
  let cursor = evidenceRoot;
  for (const name of path.relative(evidenceRoot, out).split(path.sep)) {
    cursor = path.join(cursor, name);
    if (fs.existsSync(cursor)) { const stat = fs.lstatSync(cursor); assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'Output cannot follow links or non-directories'); }
  }
}
validateOutput();
const candidateBuild = validateCandidate();
if (process.argv.includes('--validate-only')) {
  console.log(JSON.stringify({ ok: true, validationOnly: true, launched: false, selectedApp: appPath, output: out, candidateBuild }));
  process.exit(0);
}
const owned = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owned-bot-service-ui-')));
const home = path.join(owned, 'data'), userHome = path.join(owned, 'user'), codexHome = path.join(userHome, '.codex');
for (const directory of [home, userHome, codexHome]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const evidence = { checks: [], screenshots: [], identities: [], errors: [], teardown: [], fixtureCalls: 0, liveProvider: false, candidateBuild };
let app, page, failure, client, browser, reference;
const calls = [], held = [];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, timeout = 10000) { const end = Date.now() + timeout;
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
    if (input === 'UI_SLOW' || input === 'REFERENCE_SLOW') { held.push(res); return; }
    if (input === 'REFERENCE_FAILURE') { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Owned failure fixture' } })); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: '客服测试回复：' + input }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } }));
  } catch (error) { evidence.errors.push(error.message); res.writeHead(500); res.end(); }
});
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) ||
  ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME'].includes(key)) delete env[key];
Object.assign(env, { OPENBOT_USERDATA: home, HOME: userHome, CODEX_HOME: codexHome, PATH: '/usr/bin:/bin' });
async function setTheme(theme) {
  await page.emulateMedia({ colorScheme: theme });
  const result = await page.evaluate(value => window.grokbot.setAppearance(value), theme);
  assert.equal(result.ok, true, 'appearance IPC must succeed');
  assert.equal(result.effective, theme, 'native effective appearance must match');
  await until(() => page.evaluate(value => matchMedia('(prefers-color-scheme: ' + value + ')').matches, theme), theme + ' renderer media');
}
async function launch() {
  assert.equal(fingerprint().sourceSha256, before, 'Source must remain frozen during acceptance'); validateCandidate();
  app = await _electron.launch({ executablePath: appPath ? path.join(appPath, 'Contents/MacOS/OpenBot') : require('electron'),
    args: appPath ? [] : [root], cwd: root, env, timeout: 45000 });
  page = await app.firstWindow(); page.setDefaultTimeout(10000);
  page.on('pageerror', e => evidence.errors.push(e.message));
  await page.locator('#btn-settings').waitFor();
  await setTheme('light');
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), home: app.getPath('userData'), packaged: app.isPackaged,
    version: app.getVersion(), executable: process.execPath, userHome: process.env.HOME, codexHome: process.env.CODEX_HOME, pid: process.pid }));
  assert.equal(identity.home, home); assert.equal(identity.packaged, Boolean(appPath));
  assert.equal(identity.path, appPath ? path.join(appPath, 'Contents/Resources/app.asar') : root);
  assert.equal(identity.version, require('../package.json').version);
  assert.equal(identity.userHome, userHome); assert.equal(identity.codexHome, codexHome);
  assert.equal(fs.realpathSync(identity.executable), fs.realpathSync(appPath ? path.join(appPath, 'Contents/MacOS/OpenBot') : require('electron')));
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
  const closing = app, child = app.process(); app = null; page = null;
  const lifecycleFile = path.join(out, 'quit-' + child.pid + '.jsonl');
  const entry = { pid: child.pid, graceful: false, processSignalSent: false, lifecycleFile: path.basename(lifecycleFile) };
  evidence.teardown.push(entry);
  const exited = new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode });
    else child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const implementation = closing._connection?.toImpl?.(closing);
  const nodeSocket = implementation?._nodeConnection?._transport?._ws;
  const browserSocket = implementation?._browserContext?._browser?._connection?._transport?._ws;
  assert.equal(require('playwright-core/package.json').version, '1.62.1');
  assert.equal(typeof nodeSocket?.terminate, 'function'); assert.equal(typeof browserSocket?.terminate, 'function');
  await closing.evaluate(({ app }, file) => {
    const fs = process.getBuiltinModule('node:fs'), inspector = process.getBuiltinModule('node:inspector');
    const record = (event, code) => fs.appendFileSync(file, JSON.stringify({ event, ...(code == null ? {} : { code }) }) + '\n');
    for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, (_event, code) => record(event, code));
    setTimeout(() => { inspector.close(); record('inspector-closed'); app.quit(); }, 500);
  }, lifecycleFile);
  nodeSocket.terminate();
  const lifecycle = () => fs.existsSync(lifecycleFile) ? fs.readFileSync(lifecycleFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
  await until(() => lifecycle().some(event => event.event === 'quit'), 'normal App quit before Chromium debugger detach', 45000);
  browserSocket.terminate();
  let timer;
  try {
    const result = await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Owned App did not physically exit')), 45000); })]);
    Object.assign(entry, result, { lifecycle: lifecycle() });
    assert.deepEqual(result, { code: 0, signal: null });
    for (const event of ['inspector-closed', 'before-quit', 'will-quit', 'quit']) assert.ok(entry.lifecycle.some(row => row.event === event));
    entry.graceful = true;
  } finally { clearTimeout(timer); }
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
    check('AG-UI is explicitly opt-in and initially unchecked', (await status()).agUiEnabled === false && !await page.locator('#bot-service-agui-enabled').isChecked());
    check('CLI Bot remains visible with a disabled publication option', await page.locator('#bot-service-bot-select option[value="cli"]').isDisabled());
    await page.locator('#bot-service-port').fill(String(port));
    const settingsFile = path.join(home, 'bot-service/settings.json'), settingsBackup = settingsFile + '.saved';
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true, mode: 0o700 });
    const existed = fs.existsSync(settingsFile); if (existed) fs.renameSync(settingsFile, settingsBackup);
    fs.mkdirSync(settingsFile);
    try {
      await page.locator('#bot-service-agui-enabled').click();
      await until(async () => /STATE_WRITE_FAILED/.test(await page.locator('#bot-service-message').innerText()), 'save failure surfaced');
      check('Failed AG-UI save restores the unchecked value and preserves the port draft', !await page.locator('#bot-service-agui-enabled').isChecked() && await page.locator('#bot-service-port').inputValue() === String(port));
    } finally { fs.rmdirSync(settingsFile); if (existed) fs.renameSync(settingsBackup, settingsFile); }
    await page.locator('#bot-service-agui-enabled').check();
    await until(async () => (await status()).agUiEnabled, 'AG-UI opt-in persisted');
    check('Saving AG-UI does not erase an unsaved port', await page.locator('#bot-service-port').inputValue() === String(port));
    await page.locator('#bot-service-configure').click();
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
    check('Running service disables the AG-UI switch and shows the actual observation address', await page.locator('#bot-service-agui-enabled').isDisabled() && await page.locator('[data-endpoint-value="ag-ui"]').innerText() === running.publications[0].agUiUrl);
    await page.locator('[data-action="copy-ag-ui"]').click();
    await until(async () => await app.evaluate(({ clipboard }) => clipboard.readText()) === running.publications[0].agUiUrl, 'AG-UI clipboard completed');
    check('AG-UI address copies through the existing native control', true);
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
    const { HttpAgent } = await import('@ag-ui/client');
    const observed = [];
    const agent = new HttpAgent({ url: running.publications[0].agUiUrl, headers: { Authorization: 'Bearer ' + alice }, threadId: 'native-ui-observe', initialMessages: [] });
    await agent.runAgent({ runId: 'native-completed', forwardedProps: { openbot: { operation: 'observe', requestHandle: taskId } } }, { onEvent: ({ event }) => observed.push(event) });
    check('Official AG-UI client reads the same real desktop result without another execution', observed.at(-1).outcome.type === 'success' && observed.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.delta).join('') === done.data.request.text && calls.length === 1);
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
    const refRoot = require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "research/agui-m1-20261022/reference-app");
    const { createReferenceApp } = await import(pathToFileURL(path.join(refRoot, 'server.mjs')).href);
    const tokenFile = path.join(owned, 'reference-caller.token'); fs.writeFileSync(tokenFile, bob, { mode: 0o600 });
    reference = await createReferenceApp({ serviceUrl: running.url, publication: publication.id, tokenFile, bundlePath: JSON.parse(fs.readFileSync(path.join(refRoot, 'build.json'))).bundlePath });
    browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
    const web = await browser.newPage({ viewport: { width: 1100, height: 780 } }); web.on('pageerror', e => evidence.errors.push(e.message));
    await web.goto(reference.url + '/ui/client.html?surface=external&protocol=agui'); await web.waitForFunction(() => window.trialClient);
    const webState = () => web.evaluate(() => window.trialState);
    const waitPhase = phase => web.waitForFunction(p => window.trialState.phase === p && (p !== 'done' || window.trialState.text), phase, { timeout: 16000 });
    const webShot = async name => { await web.screenshot({ path: path.join(out, name + '.png'), animations: 'disabled' }); evidence.screenshots.push(name + '.png'); };
    await web.locator('#start').click(); await waitPhase('done');
    check('External Chrome reference app consumes actual service success', (await webState()).text.includes('REFERENCE_SUCCESS'));
    await webShot('external-agui-done');
    await web.locator('#scenario').selectOption('failure'); await web.locator('#start').click(); await waitPhase('failed');
    check('External app distinguishes failed task from successful completion', (await webState()).text === '' && /[\u3400-\u9fff]/.test(await web.locator('#error').innerText()));
    await webShot('external-agui-failed');
    await web.locator('#scenario').selectOption('slow'); await web.locator('#start').click();
    await until(() => calls.length === 5, 'external cancel task entered');
    await web.locator('#cancel').click(); await waitPhase('canceled');
    check('External stop confirms original task cancellation', (await webState()).text === '');
    await webShot('external-agui-canceled');
    await web.locator('#start').click(); await until(() => calls.length === 6, 'external detached task entered');
    await web.locator('#disconnect').click();
    check('External detach changes connection without canceling the task', (await webState()).connection === 'offline' && ['queued', 'running'].includes((await webState()).phase));
    await webShot('external-agui-offline');
    evidence.referenceOffline = await web.evaluate(() => ({ state: window.trialState, controls: Object.fromEntries(['disconnect', 'reconnect'].map(id => {
      const el = document.getElementById(id), style = getComputedStyle(el);
      return [id, { disabled: el.disabled, text: el.textContent, color: style.color, background: style.backgroundColor, border: style.border, opacity: style.opacity }];
    })) }));
    check('Actual candidate offline page enables reconnect and disables detach', !evidence.referenceOffline.controls.reconnect.disabled && evidence.referenceOffline.controls.disconnect.disabled);
    const heldResponse = held.at(-1);
    heldResponse.writeHead(200, { 'Content-Type': 'application/json' }); heldResponse.end(JSON.stringify({ model: 'fixture', choices: [{ message: { role: 'assistant', content: '断线期间真实任务已完成' }, finish_reason: 'stop' }] }));
    await web.locator('#reconnect').click(); await waitPhase('done');
    check('External reconnect recovers the same completed task with no extra model execution', (await webState()).text === '断线期间真实任务已完成' && calls.length === 6 && reference.metrics.submissions === 4);
    await webShot('external-agui-reconnected');
    evidence.reference = { metrics: reference.metrics, states: await webState(), uiErrors: evidence.errors.length };
    check('Reference HTML contains no caller credential', !(await web.content()).includes(bob));
    await browser.close(); browser = null; await reference.close(); reference = null;
    await page.locator('#bot-service-refresh').click();
    await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 720));
    await setTheme('dark');
    await page.locator('#bot-service-settings').scrollIntoViewIfNeeded(); await shot('service-zh-dark-980');
    await page.locator('.bot-service-guide > summary').click();
    await page.locator('.bot-service-guide').scrollIntoViewIfNeeded(); await shot('service-zh-dark-980-bottom');
    await client.close(); client = null;
    await closeApp();
    check('Normal app exit releases the listening port', await fetch(running.url + '/healthz').then(() => false, () => true));
    fs.writeFileSync(path.join(home, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'en' }));
    await launch();
    const restarted = await status();
    check('App restart preserves publications and revocation, without automatic listening', !restarted.running && restarted.publications.length === 1 && restarted.publications[0].grants.length === 1 && restarted.agUiEnabled === true);
    await page.locator('#bot-service-settings').scrollIntoViewIfNeeded(); await shot('service-en-light');
    check('English service page renders its localized heading', (await page.locator('#bot-service-title').innerText()) === 'Provide a BOT service');
    await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 720));
    await setTheme('dark');
    await page.locator('.bot-service-guide > summary').click();
    await page.locator('.bot-service-guide').scrollIntoViewIfNeeded(); await shot('service-en-dark-980-bottom');
    check('Compact service controls fit the settings content width', await page.locator('#bot-service-settings').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    check('Model configuration remains byte-identical', fs.readFileSync(path.join(home, 'config.json'), 'utf8') === configBefore);
    check('Source and live runtime identities match', evidence.identities.every(i => i.runtime.build.sourceSha256 === before));
    check('No renderer errors were observed', evidence.errors.length === 0);
  } catch (error) { failure = error; evidence.failure = { message: error.message, stack: error.stack }; console.error(error.stack); }
  finally {
    await browser?.close().catch(() => {}); await reference?.close().catch(() => {});
    await client?.close().catch(() => {}); await closeApp().catch(e => { evidence.errors.push(e.message); failure ||= e; });
    provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve));
    evidence.fixtureCalls = calls.length; evidence.sourceBefore = before; evidence.sourceAfter = fingerprint().sourceSha256;
    evidence.passed = !failure && evidence.sourceBefore === evidence.sourceAfter && evidence.teardown.length === 2 && evidence.teardown.every(entry => entry.graceful);
    evidence.ownedProfile = owned;
    if (evidence.passed) fs.rmSync(owned, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    evidence.profileRemoved = !fs.existsSync(owned);
    fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify(evidence, null, 2) + '\n');
    console.log(JSON.stringify({ passed: evidence.passed, checks: evidence.checks.length, output: out }));
    if (!evidence.passed) process.exitCode = 1;
  }
})();
