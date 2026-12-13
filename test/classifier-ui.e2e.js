'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store'), { Config } = require('../src/config');
const { appAction } = require('./ui-helpers');
const { gracefulClose } = require('./org-chart-fixtures');
const { fingerprint } = require('../src/build-fingerprint');
const root = path.resolve(__dirname, '..');
const out = path.resolve(process.env.OPENBOT_CLASSIFIER_EVIDENCE || path.join(root, 'verification', 'classifier-ui'));
const selectedApp = process.env.OPENBOT_JEV_APP;
const officePage = require('./office-page-harness'), officeMode = officePage.isOffice(selectedApp);
if(process.env.OPENBOT_OFFICE_FORMAL_ACCEPTANCE==='1')assert(officeMode,'Office regression requires the exact literal Office candidate');
if(officeMode){assert.equal(process.env.OPENBOT_OFFICE_FORMAL_ACCEPTANCE,'1','Explicit Office package mode required');officePage.admit(selectedApp,out,root,selectedApp);assert(!process.argv.includes('--live-key-stdin'),'Office regression uses disclosed local fixtures, not live JEV credentials');}
const appPath = selectedApp ? fs.realpathSync(selectedApp) : null;
const executable = appPath ? path.join(appPath, 'Contents/MacOS/OpenBot') : process.env.OPENBOT_JEV_ELECTRON || require('electron');
function candidate() {
  if (!appPath) {
    assert(executable.endsWith('/Electron.app/Contents/MacOS/Electron'), 'Use development Electron or a verified temporary candidate, never the installed App.');
    return null;
  }
  const full = require('./full-integration-candidate-helper').validateFullIntegrationCandidate(selectedApp, out, root);
  if (full) return full;
  const temporary = fs.realpathSync(os.tmpdir()), relative = path.relative(temporary, appPath);
  assert.match(relative, /^openbot-build\.[A-Za-z0-9]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/);
  let cursor = temporary;
  for (const part of relative.split(path.sep)) {
    cursor = path.join(cursor, part); const stat = fs.lstatSync(cursor);
    assert(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid());
  }
  assert.equal(fs.realpathSync(fs.readFileSync(path.join(root, 'dist/.last-app-path'), 'utf8').trim()), appPath);
  const archive = path.join(appPath, 'Contents/Resources/app.asar'), asar = require('@electron/asar');
  const digest = require('node:crypto').createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  assert.match(process.env.OPENBOT_EXPECTED_ASAR_SHA256 || '', /^[a-f0-9]{64}$/);
  assert.equal(digest, process.env.OPENBOT_EXPECTED_ASAR_SHA256);
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json'));
  assert.deepEqual(build.files, fingerprint().files);
  assert.deepEqual(build.uiBaseline, require('../scripts/check-ui-baseline').checkUiBaseline(root));
  require('../scripts/release-check').verifyPackagedApp(asar, archive, build, require('../package.json'), require('../package-lock.json'));
  return { app: appPath, sourceSha256: build.sourceSha256, version: build.version, asarSha256: digest };
}
const candidateBuild = candidate();
const owned = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owned-jev-ui-')));
const home = path.join(owned, 'data'), userHome = path.join(owned, 'user');
fs.mkdirSync(home, { mode: 0o700 }); fs.mkdirSync(userHome, { mode: 0o700 }); fs.mkdirSync(out, { recursive: true });
const liveKey = process.argv.includes('--live-key-stdin') ? fs.readFileSync(0, 'utf8').trim() : '';
const report = { ok: false, source: fingerprint().sourceSha256, packaged: !!appPath, candidateBuild, liveJev: !!liveKey, checks: [], screenshots: [], errors: [], exits: [] };
const env = officeMode ? officePage.environment({owned,home,userHome}) : { ...process.env };
if(!officeMode){
for (const key of Object.keys(env)) if (/^(OPENBOT_|GROKBOT_)|API_KEY|TOKEN|SECRET|PASSWORD/.test(key) || ['NODE_OPTIONS','ELECTRON_RUN_AS_NODE','CODEX_HOME','CLAUDE_CONFIG_DIR','KIMI_HOME'].includes(key)) delete env[key];
Object.assign(env, { HOME: userHome, OPENBOT_USERDATA: home, CODEX_HOME: path.join(userHome, '.codex'), PATH: '/usr/bin:/bin' });
}
let app, page, failure, localModelCalls = 0;
const server = http.createServer(async (req, res) => {
  let body = ''; for await (const chunk of req) body += chunk;
  const request = JSON.parse(body);
  if (req.url === '/classify') {
    const { criteria } = require('../src/jev-client');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ contract: 'openbot-classifier/1', model: request.model, answers: Object.fromEntries(Object.keys(request.questions).map(kind => {
      const keys = Object.keys(criteria[kind]); return [kind, { choice: keys[0], confidence: 1, probabilities: Object.fromEntries(keys.map((k, i) => [k, i === 0 ? 1 : 0])) }];
    })) })); return;
  }
  localModelCalls++;
  if (request.stream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '收到，这是一条隔离测试回复。' }, finish_reason: null }] }) + '\n\ndata: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  } else { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '收到。' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } })); }
});
function writeReport() {
  report.ownedDirectory = owned; report.privateProfile = home;
  report.privateProfileRemoved = !fs.existsSync(home);
  fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
}
function recordFailure(error, phase) {
  failure ||= error;
  report.failure ||= { message: error.message, stack: error.stack };
  report.errors.push(phase + ': ' + error.message);
  report.ok = false;
  writeReport();
}
async function failureDiagnostics() {
  if (!page || page.isClosed()) return;
  report.failureDiagnostics ||= {};
  try {
    const filename = 'failure-masked.png';
    await page.screenshot({ path: path.join(out, filename), timeout: 5000,
      mask: [page.locator('input, textarea, [contenteditable="true"]')] });
    report.failureDiagnostics.screenshot = filename;
  } catch (error) { report.failureDiagnostics.screenshotError = error.message; }
  // Structure only: never serialize DOM text, input values, credentials or chat.
  let timer;
  try {
    const diagnostic = await Promise.race([page.evaluate(() => ({
      readyState: document.readyState, language: document.documentElement.lang,
      mounts: Object.fromEntries(['btn-settings', 'set-tab-apps', 'jev-settings', 'jev-model', 'chat-input'].map(id => {
        const element = document.getElementById(id);
        return [id, element ? { tag: element.tagName, connected: element.isConnected, hidden: element.hidden, children: element.childElementCount } : null];
      }))
    })), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Structural DOM diagnostic timed out')), 5000); })]);
    const filename = 'failure-dom-structure.json';
    fs.writeFileSync(path.join(out, filename), JSON.stringify(diagnostic, null, 2) + '\n', { mode: 0o600 });
    report.failureDiagnostics.dom = filename;
  } catch (error) { report.failureDiagnostics.domError = error.message; }
  finally { clearTimeout(timer); }
  writeReport();
}
function check(name, value) { assert(value, name); report.checks.push(name); console.log('PASS ' + name); }
async function until(fn, message) { for (let i = 0; i < 180; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 100)); } throw Error('Timeout: ' + message); }
const status = () => page.evaluate(() => window.grokbot.jevStatus());
async function screenshot(name) {
  const filename = name + '.png'; await page.locator('#jev-settings').screenshot({ path: path.join(out, filename) }); report.screenshots.push(filename);
}
async function close() {
  if (!app) return;
  const closing = app, pid = closing.process().pid;
  try {
    const proof = await gracefulClose(closing, out, { timeoutMs: 60000 });
    report.exits.push({ code: proof.exitCode, signal: proof.signalCode, ...proof });
    assert.equal(proof.graceful, true);
  } catch (error) { report.quitFailure = error.quitProof; throw error; }
  app = null; page = null;
  writeReport();
  // Quit starts an asynchronous archive worker. Do not race it with rmSync.
  try {
    const receipt = await require('./unified-ui-archive-helper').preserveProfileArchive({ home, output: out, pid });
    assert.equal(receipt.ok, true);
    if(officeMode)officePage.assertArchive(receipt,pid,home);
    else assert(['complete', 'unused'].includes(receipt.status.status), 'Shutdown archive must be confirmed');
    if (receipt.status.status === 'complete') assert.equal(receipt.copiedVerification.valid, true);
    (report.profileArchives ||= []).push(receipt);
    writeReport();
  } catch (error) { report.archiveFailure = { pid, message: error.message, code: error.code }; throw error; }
}
async function launch(language = 'zh-CN') {
  fs.writeFileSync(path.join(home, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language }), { mode: 0o600 });
  if(officeMode)officePage.admit(selectedApp,out,root,selectedApp);
  assert.deepEqual(candidate(), candidateBuild);
  app = await _electron.launch({ executablePath: executable, args: appPath ? [] : [root], cwd: root, env, timeout: 45000 });
  page = await app.firstWindow(); page.setDefaultTimeout(12000); page.on('pageerror', e => report.errors.push(e.message));
  const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), home: app.getPath('userData'), packaged: app.isPackaged }));
  assert.equal(identity.path, appPath ? path.join(appPath, 'Contents/Resources/app.asar') : root); assert.equal(identity.home, home); assert.equal(identity.packaged, !!appPath);
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  await page.locator('#chat-input').waitFor(); await appAction(page, '#btn-settings'); await page.locator('#set-tab-apps').click();
  await page.locator('#jev-model').filter({ hasText: 'jev-1.13.0' }).waitFor();
}
async function fakeProvider() {
  await app.evaluate(({ app }) => {
    const req = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/main.js');
    const sdk = req('@typesafe-ai/sdk'), core = req('./src/jev-client');
    globalThis.__jevFixture = { calls: 0, fail: false };
    sdk.TypeSafeClient.prototype.systemOne = async function (request) {
      globalThis.__jevFixture.calls++;
      if (globalThis.__jevFixture.fail) throw Object.assign(Error('DO_NOT_EXPOSE_FIXTURE_SECRET'), { status: 401 });
      return { model: core.MODEL, answers: Object.fromEntries(Object.keys(request.questions).map(kind => {
        const choice = { memory: 'keep', routing: 'coding', quality: 'unknown' }[kind];
        return [kind, { type: 'choice', choice, confidence: 1, probabilities: Object.fromEntries(Object.keys(core.criteria[kind]).map(key => [key, key === choice ? 1 : 0])) }];
      })), usage: { input_tokens: 250, output_tokens: 8 } };
    };
  });
}
(async () => {
  try {
    const port = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
    new Config(home).upsertProfile({ id: 'fixture', name: 'Owned local fixture', baseUrl: 'http://127.0.0.1:' + port + '/v1', model: 'fixture', apiKey: 'local-fixture-only' });
    const bots = ['brain', 'coder'].map(id => ({ id, name: id === 'brain' ? '主 BOT' : '工程助手与长期项目资料整理伙伴（长名称测试）',
      providerId: 'fixture', model: 'fixture', harness: 'legacy', agent: null, toolsEnabled: false, executionLocation: 'local',
      avatar: 'pal-sprout', color: '#5b8cff', persona: '你是助手。', messages: [], files: [], skills: [], channels: {}, memory: { profile: '我偏好简体中文。', journal: [] } }));
    assert(new Store(home).save({ bots, primaryBotId: 'brain', activeId: 'brain', view: 'chat', configOpen: false, shared: { files: [], skills: [] } }).ok);
    await launch(); if (!liveKey) await fakeProvider();
    check('JEV is disabled by default and opening settings makes no provider request', !(await status()).settings.enabled && (await status()).recent.length === 0);
    await page.screenshot({ path: path.join(out, 'full-settings-connections.png') }); report.screenshots.push('full-settings-connections.png');
    await screenshot('zh-light-global-disabled');
    await page.locator('#jev-key').fill(liveKey || 'fixture-key-private'); await page.locator('#jev-enabled').check(); await page.locator('#jev-save').click();
    await until(async () => (await status()).hasKey, 'saved key');
    check('Key disappears after save and status never returns it', await page.locator('#jev-key').inputValue() === '' && !JSON.stringify(await status()).includes(liveKey || 'fixture-key-private'));
    await page.locator('#jev-probe').click(); await until(async () => /连接成功/.test(await page.locator('#jev-status').innerText()), 'probe');
    check('Connection check uses the pinned model through IPC', /jev-1.13.0/.test(await page.locator('#jev-status').innerText()));
    await page.locator('#jev-scope').selectOption('brain');
    check('BOT inherits defaults with disabled inherited controls', await page.locator('#jev-mode').inputValue() === 'inherit' && await page.locator('#jev-memory').isDisabled());
    await page.locator('#jev-preview > summary').click(); await page.locator('#jev-text').fill('请修复设置页保存失败时丢失草稿的问题，并补回归测试。');
    await page.locator('#jev-try').click(); await until(async () => (await status()).recent.some(r => r.ok), 'advice');
    const receipt = (await status()).recent[0]; report.firstAdvice = receipt;
    check('Renderer to IPC to provider to receipt round trip completes', receipt.ok && receipt.advice.memory && receipt.advice.routing && receipt.model === 'jev-1.13.0');
    check('Advice does not write memory', JSON.stringify(new Store(home).load().bots.map(b => b.memory)) === JSON.stringify(bots.map(b => b.memory)));
    await fakeProvider(); // Remaining failure cases never call a live provider.
    await app.evaluate(() => { globalThis.__jevFixture.fail = true; });
    await page.locator('#jev-try').click();
    await until(async () => /密钥验证失败/.test(await page.locator('#jev-status').innerText()), 'authentication error');
    check('Provider errors show safe feedback and preserve unknown usage', (await status()).recent[0].code === 'JEV_AUTH_FAILED' && (await status()).recent[0].usage === null && !(await page.locator('#jev-settings').innerText()).includes('DO_NOT_EXPOSE_FIXTURE_SECRET'));
    await fakeProvider();
    await page.locator('#jev-settings details:has(#jev-records) > summary').click();
    await until(async () => /用量与费用未知/.test(await page.locator('#jev-records').innerText()), 'failed receipt rendered');
    check('Recent advice displays the result, latency, estimated cost and unknown failed usage', /任务分流/.test(await page.locator('#jev-records').innerText()) && /ms/.test(await page.locator('#jev-records').innerText()) && /用量与费用未知/.test(await page.locator('#jev-records').innerText()));
    await screenshot('zh-light-advice-and-error');
    if (!await page.locator('.apps-other-connections[open]').count()) await page.locator('#apps-other-summary').press('Enter');
    await page.locator('#apps-path-jev').focus(); await page.keyboard.press('Enter');
    check('Connection navigation works with the keyboard', await page.evaluate(() => document.activeElement.id === 'jev-settings'));
    await page.locator('#jev-settings details:has(#jev-records) > summary').click();
    await page.locator('#jev-mode').selectOption('custom'); await page.locator('#jev-quality').uncheck();
    await page.locator('#jev-scope').selectOption('coder');
    check('Changing target preserves unsaved edits', await page.locator('#jev-scope').inputValue() === 'brain' && !(await page.locator('#jev-quality').isChecked()));
    await page.locator('#jev-save').click(); await until(async () => (await status()).settings.bots.brain?.mode === 'custom', 'custom');
    await page.locator('#jev-mode').selectOption('off'); await page.locator('#jev-save').click();
    await until(async () => (await status()).settings.bots.brain?.mode === 'off', 'off');
    await page.locator('#jev-try').click(); await until(async () => /未启用/.test(await page.locator('#jev-status').innerText()), 'disabled preview');
    check('Per-BOT off blocks calls while other BOT inherits global on', (await status()).bots.find(b => b.id === 'coder').effective.enabled);
    await page.locator('#jev-mode').selectOption('inherit'); await page.locator('#jev-save').click(); await until(async () => !(await status()).settings.bots.brain, 'inherit restored');
    await page.locator('#jev-scope').selectOption('global'); await page.locator('#jev-routing').uncheck();
    await page.evaluate(async () => { const s = await window.grokbot.jevStatus(); await window.grokbot.jevSave({ revision: s.settings.revision, target: 'global', enabled: true, features: s.settings.features }); });
    await page.locator('#jev-save').click(); await until(async () => /别处更改/.test(await page.locator('#jev-status').innerText()), 'stale save');
    check('Conflicting save keeps editable draft and reports failure', !(await page.locator('#jev-routing').isChecked()) && await page.locator('#jev-save').isEnabled());
    await page.locator('#jev-discard').click(); await until(async () => await page.locator('#jev-routing').isChecked(), 'refresh');
    await page.locator('#jev-probe').click(); await until(async () => /连接成功/.test(await page.locator('#jev-status').innerText()), 'fixture probe');
    await screenshot('zh-light-global-enabled');
    await page.emulateMedia({ colorScheme: 'dark' });
    const appearance = await page.evaluate(() => window.grokbot.setAppearance('dark'));
    assert(appearance.ok); await until(() => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), 'dark media');
    await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 800));
    await page.locator('#jev-scope').selectOption('coder'); await screenshot('zh-dark-980-long-name');
    check('Switching BOT clears the previous BOT trial text', await page.locator('#jev-text').inputValue() === '');
    check('Narrow settings have no horizontal overflow', await page.locator('#jev-settings').evaluate(e => e.scrollWidth <= e.clientWidth + 1));
    await page.locator('#set-close').click();
    await page.locator('#chat-input').fill('请写一个计算两个数之和的 JavaScript 函数。'); await page.locator('#btn-send').click();
    await until(async () => (await status()).recent.some(r => r.eventDigest && r.features.includes('routing')), 'automatic chat advice');
    check('Actual chat emits advice alongside unchanged conversation execution', localModelCalls > 0);
    await close(); await launch('en'); await fakeProvider();
    check('Restart preserves settings and receipts without replay', (await status()).settings.enabled && (await status()).recent.length >= 2);
    check('English interface is localized', await page.locator('#jev-title').innerText() === 'Classifier assistance');
    await screenshot('en-light-global');
    await page.locator('#jev-scope').selectOption('brain'); await page.locator('#jev-mode').selectOption('custom');
    await screenshot('en-light-bot-custom'); await page.locator('#jev-discard').click();
    await page.locator('#jev-scope').selectOption('global');
    await page.locator('#jev-settings details:has(#jev-profile-new) > summary').click();
    await page.locator('#jev-profile-new').click();
    await page.locator('#jev-provider').selectOption('custom');
    await page.locator('#jev-profile-name-input').fill('自定义任务分类器 <text>');
    await page.locator('#jev-endpoint').fill('http://127.0.0.1:' + port + '/classify');
    await page.locator('#jev-profile-model').fill('owned-classifier-v1');
    await page.locator('#jev-profile-key').fill('owned-custom-secret');
    await screenshot('en-new-custom-classifier');
    await page.locator('#jev-profile-save').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(out, 'en-new-custom-classifier-lower.png') }); report.screenshots.push('en-new-custom-classifier-lower.png');
    await page.locator('#jev-profile-save').click();
    await until(async () => (await status()).classifiers.length === 2, 'custom profile created');
    const customId = (await status()).classifiers.find(p => p.provider === 'custom').id;
    check('Creating a classifier through UI persists metadata and keeps credentials out of renderer snapshots', !JSON.stringify(await status()).includes('owned-custom-secret'));
    await page.locator('#jev-classifier').selectOption(customId); await page.locator('#jev-save').click();
    await until(async () => (await status()).settings.classifierId === customId, 'global selects custom');
    await page.locator('#jev-probe').click(); await until(async () => /Connected/.test(await page.locator('#jev-status').innerText()), 'custom probe');
    await page.locator('#jev-scope').selectOption('coder');
    if ((await page.locator('#jev-preview').getAttribute('open')) === null) await page.locator('#jev-preview > summary').click();
    await page.locator('#jev-text').fill('Implement CSV export');await page.locator('#jev-try').click();
    await until(async () => (await status()).recent.some(r => r.classifierId === customId), 'custom receipt');
    check('UI → IPC → real local HTTP classifier → receipt completes', (await status()).recent.find(r => r.classifierId === customId).advice.routing.choice === 'coding');
    await page.locator('#jev-scope').selectOption('global');
    await page.locator('#jev-manage-classifier').selectOption(customId);
    check('In-use classifier cannot be removed in the interface', await page.locator('#jev-profile-delete').isDisabled());
    await screenshot('en-custom-profile');
    await page.locator('#jev-profile-new').click(); await page.locator('#jev-provider').selectOption('tierflow');
    await page.locator('#jev-profile-name-input').fill('TierFlow 决策'); await page.locator('#jev-profile-key').fill('fixture-tiersense');
    await page.locator('#jev-profile-save').click(); await until(async () => (await status()).classifiers.length === 3, 'tierflow profile');
    const tierId = (await status()).classifiers.find(p => p.provider === 'tierflow').id;
    await page.locator('#jev-classifier').selectOption(tierId);
    check('TierSense capability form distinguishes difficulty and memory decisions and disables quality', await page.locator('#jev-quality').isDisabled() && /Difficulty|difficulty/.test(await page.locator('#jev-form').innerText()));
    await page.locator('#jev-save').click();await until(async () => (await status()).settings.classifierId === tierId, 'tierflow selected');
    check('Official provider logo loads from bundled file', await page.locator('#jev-profile-logo').evaluate(img => img.complete && img.naturalWidth > 0 && img.src.includes('tierflow.svg')));
    await app.evaluate(({ net }) => {
      const original = net.fetch.bind(net);
      globalThis.__tierFixture = { calls: 0 };
      net.fetch = async (url, init) => {
        if (!String(url).startsWith('https://tierflow.cn/tiersense/v1/')) return original(url, init);
        globalThis.__tierFixture.calls++;
        return new Response(JSON.stringify(String(url).endsWith('/score') ? { score: 3.2, feature_scores: {domain1:1,domain2:1,domain3:0.5,domain4:0.5,domain5:0} }
          : {compression:{predicted:false,confidence:0.8},recall:{predicted:true,confidence:0.6},confidence_type:'ensemble_agreement'}), {status:200,headers:{'content-type':'application/json'}});
      };
    });
    await page.locator('#jev-scope').selectOption('coder');
    if ((await page.locator('#jev-preview').getAttribute('open')) === null) await page.locator('#jev-preview > summary').click();
    await page.locator('#jev-text').fill('Inspect an export task');await page.locator('#jev-try').click();
    await until(async () => (await status()).recent.some(r => r.classifierId === tierId), 'tiersense receipt');
    const tierReceipt = (await status()).recent.find(r=>r.classifierId===tierId);
    check('TierSense transport fixture completes through host with score and boolean decisions preserved', tierReceipt.advice.routing.score===3.2 && tierReceipt.advice.memory.compression.predicted===false && !tierReceipt.advice.quality);
    await page.locator('#jev-scope').selectOption('global');
    await screenshot('en-tierflow-profile');
    await page.emulateMedia({colorScheme:'dark'});await page.evaluate(()=>window.grokbot.setAppearance('dark'));
    await (await app.browserWindow(page)).evaluate(win => win.setSize(980,800));await screenshot('en-dark-980-tierflow');
    await page.locator('#jev-classifier').selectOption('jev');await page.locator('#jev-save').click();
    await until(async () => (await status()).settings.classifierId === 'jev', 'back to jev');
    await page.locator('#jev-manage-classifier').selectOption(customId);page.once('dialog', d => d.accept());await page.locator('#jev-profile-delete').click();
    await until(async () => !(await status()).classifiers.some(p=>p.id===customId), 'unused custom deleted');
    check('Unbound custom profile can be removed without deleting other classifiers', (await status()).classifiers.some(p=>p.id===tierId));
    await page.locator('#jev-scope').selectOption('global'); await page.locator('#jev-clear-key').check(); await page.locator('#jev-save').click();
    await until(async () => !(await status()).hasKey, 'key removed');
    check('Removing key disables connection check and clears stored credential and backup', await page.locator('#jev-probe').isDisabled() && !fs.existsSync(path.join(home, 'jev-advisor', 'settings.json.bak')));
    check('No renderer errors', report.errors.length === 0);
  } catch (error) {
    recordFailure(error, 'test'); console.error(error.stack);
    await failureDiagnostics();
  } finally {
    // Persist the result before quit, archival, verification or cleanup can fail.
    writeReport();
    try { await close(); } catch (error) {
      recordFailure(error, 'close/archive'); await failureDiagnostics();
    }
    try {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } catch (error) { recordFailure(error, 'fixture server close'); }
    try {
      report.sourceAfter = fingerprint().sourceSha256;
      assert.equal(report.sourceAfter, report.source, 'Source must stay frozen');
      assert.deepEqual(candidate(), candidateBuild);
    } catch (error) { recordFailure(error, 'final source/candidate verification'); }
    report.ok = !failure;
    report.profileRetained = true;
    writeReport();
    if (report.ok && !app && report.profileArchives?.length && report.profileArchives.every(receipt => receipt.ok)) {
      try {
        if(officeMode){assert.equal(report.exits.length,2);assert.equal(report.profileArchives.length,2);report.profileArchives.forEach((a,i)=>officePage.assertArchive(a,report.exits[i].pid,home));}
        fs.rmSync(owned, { recursive: true, force: true });
        report.profileRetained = false;
      } catch (error) { recordFailure(error, 'owned profile cleanup'); }
    }
    writeReport();
    console.log(JSON.stringify({ ok: report.ok, checks: report.checks.length, out, profileRetained: report.profileRetained }));
    if (!report.ok) process.exitCode = 1;
  }
})();
