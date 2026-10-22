'use strict';
// Actual Electron chat → owned HTTP model → settings_manage → host persistence.
// The model is scripted; no vendor account, user profile or real credentials are used.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const root = path.resolve(__dirname, '..');
const evidence = path.resolve(process.env.OPENBOT_SETTINGS_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'settings-evidence-')));
const selectedApp = process.argv[2];
const fullHelper = require('./full-integration-candidate-helper');
if(!selectedApp||selectedApp===fullHelper.candidateApp)fullHelper.validateFullIntegrationOutput(evidence);
const fullCandidate = fullHelper.validateFullIntegrationCandidate(selectedApp, evidence, root);
const target = selectedApp && fs.realpathSync(selectedApp);
if (target && !fullCandidate) assert(target.startsWith(path.resolve(root, '../../research/agent-settings-parity-20261022/installation') + '/'), 'Only this task’s candidate may run');
fs.mkdirSync(evidence, { recursive: true });
const {owned,profile,env}=fullHelper.createIsolatedUiHome('owned-settings-package-');
const userHome=env.HOME;
const source = fingerprint(root).sourceSha256;
const report = { ok: false, sourceSha256: source, packaged: Boolean(target), checks: [], errors: [], exits: [], liveProvider: false };
let app, page, exit, turn = 0, step = 0;
const seen = [];
const operations = [
  ['settings.describe', { query: '主题' }],
  ['settings.describe', { actionId: 'appearance.theme' }],
  ['appearance.theme', { theme: 'light' }],
  ['appearance.read', {}],
  ['appearance.theme', { theme: 'invalid-theme' }],
  ['appearance.language', { language: 'en' }],
  ['settings.describe', { actionId: 'state.reset' }]
];
const provider = http.createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    let text = ''; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    assert(body.tools.some(tool => tool.function.name === 'settings_manage'));
    const last = body.messages.filter(message => message.role === 'tool').at(-1);
    if (last) seen.push(JSON.parse(last.content));
    const action = turn === 0 ? operations[step++] : step++ === 0 ? ['appearance.theme', { theme: 'dark' }] : null;
    const message = action ? { role: 'assistant', content: '', tool_calls: [{ id: 'owned-' + turn + '-' + step, type: 'function',
      function: { name: 'settings_manage', arguments: JSON.stringify({ actionId: action[0], json: JSON.stringify(action[1]) }) } }] }
      : { role: 'assistant', content: turn === 0 ? 'OWNED_SETTINGS_VERIFIED' : 'OWNED_PERMISSION_VERIFIED' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model: body.model, choices: [{ message, finish_reason: action ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  } catch (error) { report.errors.push(error.message); res.writeHead(500); res.end(); }
});
function check(message) { report.checks.push(message); console.log('PASS ' + message); }
async function waitForReply(botId, text, timeout) {
  // renderChat appends model metadata and message actions inside the bubble.
  // Match the exact reply text nodes, without treating those controls as reply text.
  await page.waitForFunction(({ botId, text }) => Array.from(document.querySelectorAll('#messages .msg.bot')).some(node =>
    node.dataset.chatBotId === botId && node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden' &&
    Array.from(node.childNodes).filter(child => child.nodeType === Node.TEXT_NODE).map(child => child.textContent).join('').trim() === text
  ), { botId, text }, { timeout });
  const state = await page.evaluate(() => window.grokbot.loadState());
  assert(state.bots.find(bot => bot.id === botId)?.messages.some(message => message.role === 'bot' && message.text === text),
    'The exact visible reply must also be committed to the intended Bot');
}
async function launch() {
  if (fullCandidate) assert.deepEqual(fullHelper.validateFullIntegrationCandidate(selectedApp, evidence, root), fullCandidate);
  app = await _electron.launch({ executablePath: target ? path.join(target, 'Contents/MacOS/OpenBot') : require('electron'), args: target ? [] : [root], cwd: root, env, timeout: 45000 });
  exit = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
  page = await app.firstWindow(); page.setDefaultTimeout(15000);
  page.on('pageerror', error => report.errors.push(error.message));
  await page.locator('#chat-input').waitFor();
  const identity = await app.evaluate(({ app }) => ({ data: app.getPath('userData'), packaged: app.isPackaged, path: app.getAppPath() }));
  assert.equal(identity.data, profile); assert.equal(identity.packaged, Boolean(target));
  assert.equal(identity.path, target ? path.join(target, 'Contents/Resources/app.asar') : root);
  assert.equal((await page.evaluate(() => window.grokbot.info())).runtime.build.sourceSha256, source);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 940));
}
async function close() {
  if (!app) return;
  const closing = app, child = closing.process();
  const impl = closing._connection.toImpl(closing);
  const nodeSocket = impl._nodeConnection._transport._ws;
  const browserSocket = impl._browserContext._browser._connection._transport._ws;
  const quitFile = path.join(evidence, 'quit-' + child.pid + '.json');
  await closing.evaluate(({ app }, file) => {
    const fs = process.getBuiltinModule('node:fs'), inspector = process.getBuiltinModule('node:inspector');
    app.once('quit', (_, code) => fs.writeFileSync(file, JSON.stringify({ code })));
    setTimeout(() => { inspector.close(); app.quit(); }, 300);
  }, quitFile);
  nodeSocket.terminate();
  const deadline = Date.now() + 45000;
  while (!fs.existsSync(quitFile) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
  assert(fs.existsSync(quitFile), 'Normal quit event required');
  browserSocket.terminate();
  const result = await Promise.race([exit, new Promise((_, reject) => { const timer = setTimeout(() => reject(Error('Normal exit timed out')), 45000); timer.unref(); })]);
  assert.deepEqual(result, { code: 0, signal: null }); report.exits.push(result);
  const archive=await require('./unified-ui-archive-helper').preserveProfileArchive({ home: profile, output: evidence, pid: child.pid });
  (report.profileArchives ||= []).push(archive);
  await closing.close(); app = null;
}

(async () => {
  try {
    await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
    const config = new Config(profile);
    assert(config.upsertProfile({ id: 'owned', name: 'Owned model', baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1', apiKey: 'owned-fixture-only', model: 'owned-settings' }).ok);
    assert(config.selectProfile('owned').ok);
    const bots = ['primary', 'member'].map(id => ({ id, name: id === 'primary' ? 'Primary BOT' : 'Member', model: '', providerId: 'owned', harness: 'legacy',
      toolsEnabled: false, containerEnabled: false, avatar: 'orbit', color: '#075bff', messages: [], files: [], skills: [], channels: {}, memory: { profile: 'KEEP_MEMORY', journal: [] } }));
    assert(new Store(profile).save({ bots, activeId: 'primary', primaryBotId: 'primary', view: 'chat', botMode: 'all', configOpen: false }).ok);
    fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'dark', language: 'zh-CN' }));
    await launch();
    await page.fill('#chat-input', '请查询主题设置，改为浅色，并把界面语言保存为英文。');
    await page.click('#btn-send');
    await waitForReply('primary', 'OWNED_SETTINGS_VERIFIED', 60000);
    assert.equal(seen.length, operations.length);
    assert(seen[0].data.items.some(item => item.id === 'appearance.theme'));
    assert.deepEqual(seen[1].data.items[0].argsSchema.properties.theme.enum, ['system', 'light', 'dark']);
    assert.equal(seen[2].ok, true); assert.equal(seen[3].data.effective, 'light');
    assert.equal(seen[4].ok, false); assert.equal(seen[5].data.requiresRestart, true);
    assert.equal(seen[6].data.items[0].status, 'unsupported');
    assert.equal((await page.evaluate(() => window.grokbot.getAppearance())).effective, 'light');
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
    check('Actual primary chat discovers schema, writes theme/language, reads back, rejects invalid input and reports unsupported action');
    await page.screenshot({ path: path.join(evidence, 'zh-light-after-agent.png') });
    await close(); await launch();
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    assert.equal((await page.evaluate(() => window.grokbot.getAppearance())).effective, 'light');
    const state = await page.evaluate(() => window.grokbot.loadState());
    assert(state.bots.every(bot => bot.memory.profile === 'KEEP_MEMORY'));
    assert(state.bots.find(bot => bot.id === 'primary').messages.some(message => message.text === 'OWNED_SETTINGS_VERIFIED'));
    check('Normal restart preserves Agent settings, chat and both BOT memories');
    await page.click('#btn-settings'); await page.click('#set-tab-general');
    assert.equal(await page.evaluate(() => window.OpenBotRoleLabels.DEFAULT_ROLE_LABELS.primary.en), 'Primary BOT');
    assert.equal(await page.locator('#role-label-global-panel .role-label-role').first().innerText(), 'Primary BOT');
    await page.locator('#role-label-global-panel').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(evidence, 'en-primary-label.png') });
    check('English role settings consistently show Primary BOT and preserve the existing design');
    await page.click('#set-close'); turn = 1; step = 0;
    await page.click('#bot-list .bot-item[data-id="member"] .bot-select');
    await page.fill('#chat-input', 'Change the app theme.'); await page.click('#btn-send');
    await waitForReply('member', 'OWNED_PERMISSION_VERIFIED', 30000);
    assert.equal(seen.at(-1).ok, false);
    assert.equal((await page.evaluate(() => window.grokbot.getAppearance())).effective, 'light');
    check('A non-primary BOT cannot change global appearance through the same entrypoint');
    assert.deepEqual(report.errors, []); assert.equal(fingerprint(root).sourceSha256, source);
    await close(); report.ok = true;
  } catch (error) { report.error = error.stack; process.exitCode = 1; if (page) await page.screenshot({ path: path.join(evidence, 'failure.png') }).catch(() => {}); }
  finally {
    fs.writeFileSync(path.join(evidence,'settings-lifecycle.json'),JSON.stringify({owned,profile,report},null,2));
    await close().catch(error => { report.closeError = error.message;report.ok=false; process.exitCode = 1; });
    await new Promise(resolve => provider.close(resolve));
    if(report.ok&&!app&&!report.closeError&&report.profileArchives?.length&&report.profileArchives.every(r=>r.ok))try{fullHelper.removeOwnedUiHome(owned);}catch(error){report.ok=false;report.cleanupError=error.message;process.exitCode=1;}
    report.profileRemoved = !fs.existsSync(owned); report.toolResults = seen;
    fs.writeFileSync(path.join(evidence, 'verification.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ ok: report.ok, checks: report.checks.length, error: report.error, evidence }));
  }
})();
