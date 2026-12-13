#!/usr/bin/env node
'use strict';

// Real isolated Electron workbench/preload/host/runtime execution. Only the
// external CLI programs are local protocol fixtures; no bridge is substituted.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { appAction } = require('./ui-helpers');
const { fingerprint } = require('../src/build-fingerprint');
const { exportProfile } = require('../src/meta-profile');

const root = path.resolve(__dirname, '..');
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-workspace-evidence-')));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-workspace-owned-'));
const home = path.join(owned, 'data');
const userHome = path.join(owned, 'user');
const binDir = path.join(owned, 'bin');
const markerFile = path.join(owned, 'protocol.jsonl');
const quotaFile = path.join(owned, 'quota.json');
const originalId = 'workspace_existing_primary';
const modelId = 'workspace-test-model';
const checks = [], screenshots = [], identities = [], errors = [], requests = [], teardown = [], logs = [];
let app, page, failure, originalBot, originalSecrets, originalConfig, codexId, grokId, initialCount;
fs.mkdirSync(output, { recursive: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}
function record(name, detail) {
  checks.push({ name, ok: true, ...(detail ? { detail } : {}) });
  console.log('PASS ' + name);
}
async function until(fn, label, timeout = 16000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(60);
  }
  throw new Error('Timeout: ' + label);
}
function protocol() {
  return fs.existsSync(markerFile) ? fs.readFileSync(markerFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
}
const runs = () => protocol().filter(item => item.event === 'exec-start');
function setQuota(usedPercent, options = {}) { write(quotaFile, { usedPercent, ...options }); }
const current = () => page.evaluate(() => window.grokbot.loadState());
const snapshot = () => page.evaluate(() => window.grokbot.agentWorkspaceSnapshot());
const card = id => page.locator('[data-aw-bot="' + id + '"]');
async function capture(name) {
  await page.waitForTimeout(150);
  const file = name + '.png';
  await page.screenshot({ path: path.join(output, file) }); screenshots.push(file);
}
async function showWorkspace() {
  if (!await page.locator('#agent-mask').isVisible()) await appAction(page, '#btn-agents');
  await page.locator('#aw-onboard').waitFor({ state: 'visible' });
  await until(async () => !await page.locator('#aw-onboard').isDisabled(), 'workspace loads');
}
async function showDetails(id) {
  const details = card(id).locator('[data-aw-details]');
  if (!await details.evaluate(node => node.open)) await details.locator('summary').click();
  await card(id).locator('[data-aw-model]').waitFor({ state: 'visible' });
}
async function taskStatus(id, expected) {
  return until(async () => {
    const result = await page.evaluate(botId => window.grokbot.listTasks(botId), codexId);
    const task = result.tasks.find(task => task.id === id);
    if (task?.status === expected) return task;
    if (task && ['done', 'failed', 'canceled', 'interrupted'].includes(task.status) && task.status !== expected) {
      throw new Error('Unexpected task state ' + JSON.stringify(task));
    }
    return false;
  }, 'task ' + id + ' → ' + expected);
}
async function invoke(method, value) {
  return page.evaluate(async ({ method, value }) => {
    try { return await window.grokbot[method](value); }
    catch (error) { return { ok: false, message: error.message, rejected: true }; }
  }, { method, value });
}

function seed() {
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(userHome, { recursive: true, mode: 0o700 });
  const fixture = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
const kind = require('node:path').basename(process.argv[1]);
const marker = process.env.AW_E2E_MARKER;
const record = value => fs.appendFileSync(marker, JSON.stringify({ ...value, pid: process.pid, agent: kind }) + '\\n');
if (args.includes('--version')) { console.log(kind + ' fixture 1.2.3'); process.exit(0); }
if (args[0] === 'app-server') {
 const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
 readline.createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line); record({ event: 'inspect', method: r.method });
  if (r.id == null) return;
  if (r.method === 'initialize') send({ id: r.id, result: { userAgent: 'owned-fixture' } });
  else if (r.method === 'model/list') send({ id: r.id, result: { data: [{ id: '${modelId}', model: '${modelId}', displayName: '本地验收模型', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }], defaultReasoningEffort: 'low', hidden: false }], nextCursor: null } });
  else if (r.method === 'account/rateLimits/read') {
   const state = JSON.parse(fs.readFileSync(process.env.AW_E2E_QUOTA, 'utf8'));
   if (state.hold) {
    record({ event: 'inspect-held' });
    const interval = setInterval(() => {}, 100);
    process.once('SIGTERM', () => { record({ event: 'inspect-cancel' }); clearInterval(interval); process.exit(0); });
    return;
   }
   if (state.readError) { send({ id: r.id, error: { code: -32000, message: 'OWNED_PRIVATE_ACCOUNT_ERROR' } }); return; }
   send({ id: r.id, result: { rateLimits: { limitId: 'codex', primary: { usedPercent: state.usedPercent, windowDurationMins: 300, resetsAt: Math.floor(Date.now()/1000)+3600 }, secondary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: Math.floor(Date.now()/1000)+86400 } } } });
  } else send({ id: r.id, error: { code: -32601, message: 'Fixture only permits read-only inspection' } });
 });
} else {
 let input = ''; process.stdin.on('data', chunk => input += chunk);
 const finish = () => {
  if (kind !== 'codex') { const index=args.indexOf('-p'); input=index>=0 ? args[index+1] : input; }
  const label = input.includes('[AW_WAIT]') ? 'WAIT' : input.includes('[AW_TASK]') ? 'TASK' : input.includes('[AW_CHAT]') ? 'CHAT' : 'OTHER';
  record({ event: 'exec-start', args, cwd: process.cwd(), label });
  const emit = text => console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
  emit('WORKSPACE_FIXTURE_' + label);
  if (label === 'WAIT') { const interval=setInterval(()=>{},100); process.on('SIGTERM',()=>{record({event:'exec-cancel'});clearInterval(interval);process.exit(0);}); }
  else record({ event: 'exec-done', label });
 };
 if (kind === 'codex') process.stdin.on('end', finish); else finish();
}
`;
  for (const name of ['codex', 'grok']) fs.writeFileSync(path.join(binDir, name), fixture, { mode: 0o700 });
  setQuota(20);
  write(path.join(home, 'bots.json'), {
    version: 3, primaryBotId: originalId, activeId: originalId, orgMinimal: false,
    showProgress: true, showToolDetails: false, showBotInteractions: false,
    chatHistorySide: 'right', companionMode: 'quiet', configOpen: false,
    view: 'chat', boardLayout: 'grid', boardDrafts: {}, shared: { skills: [], files: [] },
    bots: [{ id: originalId, name: '原有主 Bot', color: '#5b8cff', avatar: 'orbit',
      persona: '这是现有 Bot，工作空间接入应保留我的身份、会话和权限。', model: 'existing-owned-model',
      providerId: '', harness: 'legacy', temperature: 0.6, toolsEnabled: false, containerEnabled: false,
      executionLocation: 'local', permissionRevision: 3, agent: null, createdAt: 100,
      messages: [{ role: 'user', text: 'OWNED_EXISTING_CHAT', ts: 100 }, { role: 'bot', text: '原有记录保留', ts: 101 }],
      files: [{ id: 'owned_existing_file', name: 'keep.txt', size: 17, ts: 102 }],
      skills: [{ id: 'existing_skill', name: '保留技能', desc: '不改动' }],
      channels: { telegram: { connected: false } }, memory: { profile: 'OWNED_EXISTING_MEMORY', journal: [] }, summary: null }]
  });
  write(path.join(home, 'config.json'), { apiKey: 'OWNED_EXISTING_KEY', baseUrl: 'http://127.0.0.1:9/v1', model: 'existing-owned-model', activeProfileId: '', profiles: [] });
  write(path.join(home, 'secrets.json'), { existing_unused: { telegram: 'OWNED_EXISTING_CHANNEL' } });
  const file = path.join(home, 'spaces', originalId, 'files', 'keep.txt');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, 'OWNED_KEEP_FILE');
}

async function launch(label) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME'].includes(key)) delete env[key];
  }
  Object.assign(env, { OPENBOT_USERDATA: home, HOME: userHome,
    CODEX_HOME: path.join(userHome, '.codex'), PATH: binDir + path.delimiter + '/usr/bin:/bin',
    AW_E2E_MARKER: markerFile, AW_E2E_QUOTA: quotaFile });
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 35000 });
  app.process().stdout?.on('data', bytes => logs.push({ label, stream: 'stdout', text: bytes.toString() }));
  app.process().stderr?.on('data', bytes => logs.push({ label, stream: 'stderr', text: bytes.toString() }));
  page = await app.firstWindow(); page.setDefaultTimeout(9000);
  page.on('pageerror', error => errors.push({ label, message: error.message }));
  page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
  await page.locator('#chat-input').waitFor();
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  await page.emulateMedia({ colorScheme: 'light' });
  const identity = await app.evaluate(({ app, BrowserWindow, session }) => {
    global.__workspaceE2ENetwork = [];
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, done) => {
      global.__workspaceE2ENetwork.push(details.url); done({ cancel: true });
    });
    return { version: app.getVersion(), packaged: app.isPackaged, executable: process.execPath, appPath: app.getAppPath(),
      userData: app.getPath('userData'), windowCount: BrowserWindow.getAllWindows().length };
  });
  assert.equal(identity.userData, home); assert.equal(identity.packaged, Boolean(executable)); assert.equal(identity.windowCount, 1);
  const info = await page.evaluate(() => window.grokbot.info());
  identity.sourceSha256 = info.runtime.build.sourceSha256; identity.label = label;
  if (executable) {
    assert.equal(identity.version, read(path.join(root, 'package.json')).version);
    assert.equal(identity.sourceSha256, fingerprint().sourceSha256, 'actual package must match tested source');
  }
  identities.push(identity);
  await page.evaluate(() => {
    window.__workspaceE2E = { done: [], errors: [], status: [] };
    window.grokbot.onDone(value => window.__workspaceE2E.done.push(value));
    window.grokbot.onError(value => window.__workspaceE2E.errors.push(value));
    window.grokbot.onStatus(value => window.__workspaceE2E.status.push(value));
  });
  await sleep(650);
}
async function close() {
  if (!app) return;
  const closing = app, child = closing.process(); app = null; page = null;
  const startedAt = Date.now();
  const lifecycleFile = path.join(output, 'quit-' + child.pid + '.jsonl');
  const entry = { pid: child.pid, graceful: false, method: 'scheduled-app-quit-and-detached-test-debuggers',
    lifecycleFile: path.basename(lifecycleFile), processSignalSent: false };
  teardown.push(entry);
  const exited = new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode });
    else child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  let timer;
  try {
    // Playwright 1.62.1 waits for its Runtime.evaluate(app.quit()) reply before
    // closing the Node debugger and leaves Chromium's debugger attached. With
    // Electron 44 the App can emit quit yet the owned process stays alive at
    // "Debugger ending". After ACK, detach the test Node client, close its
    // inspector server from the scheduled callback, and request normal quit.
    // Detach Chromium only after the real quit event. Never signal/app.exit.
    // This private compatibility seam is deliberately pinned and shape-checked.
    const playwrightVersion = require('playwright-core/package.json').version;
    const implementation = closing._connection?.toImpl?.(closing);
    const nodeSocket = implementation?._nodeConnection?._transport?._ws;
    const browserSocket = implementation?._browserContext?._browser?._connection?._transport?._ws;
    if (playwrightVersion !== '1.62.1' || typeof nodeSocket?.terminate !== 'function' || typeof browserSocket?.terminate !== 'function') {
      throw new Error('Playwright teardown transport changed; review the pinned Electron debugger detach adapter');
    }
    entry.playwrightVersion = playwrightVersion;
    entry.quitRequest = await closing.evaluate(({ app }, file) => {
      const fs = process.getBuiltinModule('node:fs');
      const inspector = process.getBuiltinModule('node:inspector');
      const record = (event, code) => fs.appendFileSync(file, JSON.stringify({ event, at: Date.now(), ...(code == null ? {} : { code }) }) + '\n');
      for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, (_event, code) => record(event, code));
      setTimeout(() => {
        // Closing inspector with its own live client can block. The parent
        // detaches that client after this evaluation's ACK and before this timer.
        record('node-inspector-server-close-start');
        inspector.close();
        if (inspector.url() !== undefined) throw new Error('Owned inspector server did not close');
        record('node-inspector-server-closed');
        record('scheduled-app-quit'); app.quit();
      }, 500);
      return { scheduled: true, delayMs: 500, closesTestInspectorServer: true };
    }, lifecycleFile);
    assert.equal(entry.quitRequest.scheduled, true);
    nodeSocket.terminate();
    entry.testDebuggerSocketsDetached = ['node'];
    // Chromium must stay attached until the normal product quit event: dropping
    // both sockets before before-quit runs can race Electron's own teardown.
    // The file is written by the actual App lifecycle, not a fabricated flag.
    await until(() => {
      if (!fs.existsSync(lifecycleFile)) return false;
      return fs.readFileSync(lifecycleFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(event => event.event === 'quit');
    }, 'normal App quit before Chromium debugger detach', 45000);
    entry.appQuitObservedBeforeChromiumDetach = true;
    browserSocket.terminate();
    entry.testDebuggerSocketsDetached.push('chromium');
    const outcome = await Promise.race([exited, new Promise(resolve => {
      timer = setTimeout(() => resolve(null), 45000); timer.unref();
    })]).finally(() => clearTimeout(timer));
    entry.exitCode = child.exitCode; entry.signalCode = child.signalCode;
    entry.durationMs = Date.now() - startedAt;
    entry.lifecycle = fs.existsSync(lifecycleFile) ? fs.readFileSync(lifecycleFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    if (!outcome) throw new Error('Owned isolated Electron failed graceful shutdown after debugger detach');
    assert.equal(outcome.code, 0, 'owned App must actually exit successfully');
    assert.equal(outcome.signal, null, 'owned App exit must not be caused by a process signal');
    assert(entry.lifecycle.some(event => event.event === 'node-inspector-server-closed'), 'the owned Node inspector server must be closed before quit');
    assert(entry.lifecycle.some(event => event.event === 'before-quit'), 'normal product before-quit cleanup must run');
    assert(entry.lifecycle.some(event => event.event === 'will-quit'), 'normal product cleanup must reach will-quit');
    assert(entry.lifecycle.some(event => event.event === 'quit'), 'normal product cleanup must reach quit');
    // Process exit is already proved. Public cleanup now only releases the
    // collocated Playwright context; it cannot be mistaken for exit evidence.
    await closing.close();
    entry.playwrightContextClosedAfterExit = true;
    entry.graceful = true;
  } catch (error) {
    entry.error = error.message;
    entry.exitCode = child.exitCode; entry.signalCode = child.signalCode;
    entry.durationMs = Date.now() - startedAt;
    entry.lifecycle = fs.existsSync(lifecycleFile) ? fs.readFileSync(lifecycleFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    // Failure cleanup is limited to this launch's owned fixture process. It is
    // always recorded as failed, never converted to a successful graceful quit.
    if (child.exitCode === null && child.signalCode === null) {
      entry.forcedFailureCleanup = true; entry.processSignalSent = true; child.kill('SIGKILL');
      await exited;
      entry.failureCleanupExitCode = child.exitCode; entry.failureCleanupSignalCode = child.signalCode;
    }
    throw error;
  }
}
async function sendVisible(text) {
  await page.locator('#chat-input').fill(text); await page.locator('#btn-send').click();
}
async function assertOriginalPreserved() {
  const state = await current();
  assert.deepEqual(state.bots.find(bot => bot.id === originalId), originalBot);
  assert.equal(state.primaryBotId, originalId);
  assert.equal(state.showBotInteractions, false);
  assert.equal(state.chatHistorySide, 'right');
  assert.deepEqual(fs.readFileSync(path.join(home, 'config.json')), originalConfig);
  assert.deepEqual(fs.readFileSync(path.join(home, 'secrets.json')), originalSecrets);
  assert.equal(fs.readFileSync(path.join(home, 'spaces', originalId, 'files', 'keep.txt'), 'utf8'), 'OWNED_KEEP_FILE');
}

(async () => {
  seed(); await launch('initial');
  const initial = await current(); originalBot = initial.bots.find(bot => bot.id === originalId);
  initialCount = initial.bots.length;
  originalConfig = fs.readFileSync(path.join(home, 'config.json'));
  originalSecrets = fs.readFileSync(path.join(home, 'secrets.json'));
  await showWorkspace();
  assert.match(await page.locator('#agent-mask').innerText(), /智能体工作空间/);
  const detected = await snapshot(); assert.equal(detected.ok, true);
  assert(detected.agents.find(agent => agent.id === 'codex' && agent.installed));
  assert(detected.agents.find(agent => agent.id === 'grok' && agent.installed));
  assert.equal(runs().length, 0);
  await capture('01-workspace-before-onboard');
  record('Existing native entry opens the intelligent agent workspace and detects owned local CLI installations without executing a task');

  await page.locator('#aw-onboard').click();
  await until(async () => (await snapshot()).bots.some(bot => bot.agentId === 'codex'), 'visible one-click onboarding');
  await until(async () => !await page.locator('#aw-onboard').isDisabled(), 'onboard finishes');
  const onboarded = await snapshot();
  codexId = onboarded.bots.find(bot => bot.agentId === 'codex').id;
  grokId = onboarded.bots.find(bot => bot.agentId === 'grok').id;
  const firstCodex = onboarded.bots.find(bot => bot.id === codexId);
  assert.equal(firstCodex.modelStatus, 'live', 'first onboarding must discover models without a second click');
  assert.equal(firstCodex.quotaSummary.state, 'available', 'first onboarding must read actual fixture quota');
  assert(firstCodex.models.some(model => model.id === modelId));
  const onboardCount = (await current()).bots.length;
  assert(onboardCount >= initialCount + 2);
  await page.locator('#aw-onboard').click();
  await until(async () => !await page.locator('#aw-onboard').isDisabled(), 'idempotent onboarding finishes');
  assert.equal((await current()).bots.length, onboardCount);
  assert.equal((await snapshot()).bots.find(bot => bot.agentId === 'codex').id, codexId);
  await assertOriginalPreserved();
  await capture('02-workspace-bound');
  record('Visible one-click onboarding durably creates corresponding Bots with live Codex models/quota, repeats without duplicates and preserves the pre-existing primary, private data and settings', { boundCount: onboarded.bots.length });

  await card(codexId).locator('[data-aw-inspect]').click();
  await until(async () => (await snapshot()).bots.find(bot => bot.id === codexId).modelStatus === 'live', 'live fixture model discovery');
  await showDetails(codexId);
  await card(codexId).locator('[data-aw-model]').selectOption(modelId);
  await card(codexId).locator('[data-aw-effort]').selectOption('high');
  await card(codexId).locator('[data-aw-specialties]').fill('代码审查\n工作空间验收');
  await card(codexId).locator('[data-aw-save]').click();
  await until(async () => {
    const bot = (await snapshot()).bots.find(bot => bot.id === codexId);
    return bot.model === modelId && bot.reasoningEffort === 'high' && bot.specialties.includes('工作空间验收');
  }, 'visible settings persist');
  const configured = (await snapshot()).bots.find(bot => bot.id === codexId);
  assert.equal(configured.quotaSummary.state, 'available');
  assert.equal(configured.quota.source, 'codex:account/rateLimits/read');
  assert(configured.quota.observedAt && configured.quota.buckets.length === 2);
  assert.deepEqual(configured.models.find(model => model.id === modelId).reasoningEfforts, ['low', 'high']);
  assert.equal((await snapshot()).bots.find(bot => bot.id === grokId).quotaSummary.state, 'unknown');
  await showDetails(grokId); assert.match(await card(grokId).innerText(), /额度未知/);
  await capture('03-workspace-configured-light');
  record('Visible model, per-model reasoning and specialties controls save actual discovered values; quota shows authoritative source/windows while unsupported CLI quota remains unknown');

  const draftText = '代码审查\n工作空间验收\n未保存职责草稿';
  await card(codexId).locator('[data-aw-specialties]').fill(draftText);
  const background = await invoke('configureAgentWorkspace', { botId: codexId, model: null, reasoningEffort: null });
  assert.equal(background.ok, true);
  await page.locator('#aw-refresh').click();
  await until(async () => !await page.locator('#aw-refresh').isDisabled(), 'refresh with unsaved draft finishes');
  await showDetails(codexId);
  assert.equal(await card(codexId).locator('[data-aw-specialties]').inputValue(), draftText);
  assert.equal(await card(codexId).locator('[data-aw-model]').inputValue(), '', 'untouched model follows authoritative configuration');
  assert.equal(await card(codexId).locator('[data-aw-effort]').inputValue(), '', 'untouched effort follows authoritative configuration');
  assert(!(await snapshot()).bots.find(bot => bot.id === codexId).specialties.includes('未保存职责草稿'));
  await capture('10-workspace-draft-preserved');
  await card(codexId).locator('[data-aw-save]').click();
  await until(async () => (await snapshot()).bots.find(bot => bot.id === codexId).specialties.includes('未保存职责草稿'), 'draft is explicitly saved');
  await until(async () => !await page.locator('#aw-refresh').isDisabled(), 'draft save finishes');
  await page.keyboard.press('Escape'); await showWorkspace(); await showDetails(codexId);
  assert.equal(await card(codexId).locator('[data-aw-specialties]').inputValue(), draftText);
  await card(codexId).locator('[data-aw-model]').selectOption(modelId);
  await card(codexId).locator('[data-aw-effort]').selectOption('high');
  await card(codexId).locator('[data-aw-specialties]').fill('代码审查\n工作空间验收');
  await card(codexId).locator('[data-aw-save]').click();
  await until(async () => {
    const bot = (await snapshot()).bots.find(bot => bot.id === codexId);
    return bot.model === modelId && bot.reasoningEffort === 'high' && !bot.specialties.includes('未保存职责草稿');
  }, 'restored visible settings save');
  await until(async () => !await page.locator('#aw-refresh').isDisabled(), 'restored save finishes');
  record('Refresh preserves unsaved responsibilities while synchronizing untouched model/reasoning fields, and explicit Save survives closing and reopening');

  await card(codexId).locator('[data-aw-chat]').click();
  await until(async () => !await page.locator('#agent-mask').isVisible(), 'workspace opens native Bot conversation');
  await sendVisible('[AW_CHAT] 使用绑定智能体完成这次本地验收。');
  await until(async () => (await current()).bots.find(bot => bot.id === codexId).messages.some(message => message.role === 'bot' && message.text.includes('WORKSPACE_FIXTURE_CHAT')), 'native chat result persisted');
  const chatRun = runs().find(run => run.label === 'CHAT');
  assert(chatRun); assert(chatRun.args.includes(modelId)); assert(chatRun.args.includes('model_reasoning_effort="high"'));
  assert.equal(chatRun.cwd, fs.realpathSync(path.join(home, 'spaces', codexId, 'files')));
  assert.equal(chatRun.agent, 'codex');
  await capture('04-bound-native-chat');
  record('Opening the bound Bot and sending through the real composer runs its pinned local Codex process with selected model/reasoning and the Bot files directory');

  const dispatched = await invoke('dispatchTask', { botId: codexId, title: '绑定派单验收', instruction: '[AW_TASK] 完成本地派单验收。', agentId: 'codex', transport: 'cli' });
  assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
  await taskStatus(dispatched.task.id, 'done');
  const taskRun = runs().find(run => run.label === 'TASK');
  assert(taskRun); assert.equal(taskRun.agent, 'codex'); assert.equal(taskRun.cwd, fs.realpathSync(path.join(home, 'spaces', codexId, 'work')));
  assert(taskRun.args.includes(modelId)); assert(taskRun.args.includes('model_reasoning_effort="high"'));
  assert((await current()).bots.find(bot => bot.id === codexId).messages.some(message => message.taskId === dispatched.task.id));
  const beforeWrong = runs().length;
  const wrong = await invoke('dispatchTask', { botId: codexId, title: '拒绝改执行器', instruction: 'MUST_NOT_RUN', agentId: 'grok', transport: 'cli' });
  assert.equal(wrong.ok, false); assert.match([wrong.message, wrong.code].filter(Boolean).join(' '), /绑定|执行器|固定使用|agent|AGENT/i);
  assert.equal(runs().length, beforeWrong);
  record('TaskBoard dispatch preserves the bound executor and work directory, writes back into the same Bot conversation, and rejects a mismatched agent before execution');

  await sendVisible('[AW_WAIT] 等待取消，不要自动结束。');
  await until(() => runs().some(run => run.label === 'WAIT'), 'owned cancellable CLI starts');
  await until(async () => await page.locator('#btn-send').getAttribute('aria-label') === '停止生成', 'native stop control');
  await page.locator('#btn-send').click();
  await until(() => protocol().some(entry => entry.event === 'exec-cancel'), 'owned CLI receives cancellation');
  await until(async () => !await page.locator('#btn-send.stop').count(), 'composer leaves running state');
  record('The existing visible Stop action cancels the actual bound child process and releases the composer');

  const canceledRun = protocol().find(entry => entry.event === 'exec-start' && entry.label === 'WAIT');
  await until(() => { try { process.kill(canceledRun.pid, 0); return false; } catch (error) { if (error.code === 'ESRCH') return true; throw error; } }, 'owned canceled process gone');
  const unknownExecutor = await invoke('inspectExecutor', codexId);
  assert.equal(unknownExecutor.state.status, 'unknown');
  const blockedRunCount = runs().length;
  await sendVisible('[AW_CHAT] 未核对取消结果前禁止重试。');
  await until(async () => await page.evaluate(() => window.__workspaceE2E.errors.some(error => error.code === 'EXECUTOR_OUTCOME_UNKNOWN')), 'unknown outcome blocks retry');
  assert.equal(runs().length, blockedRunCount);
  const acknowledged = await invoke('resolveExecutor', { botId: codexId, runId: unknownExecutor.state.runId,
    expectedRevision: unknownExecutor.binding.revision, confirmed: true,
    note: 'Owned acceptance fixture only: WAIT executable writes its marker and waits; exec-cancel recorded and specific child PID confirmed gone, with no user files or external side effects.' });
  assert.equal(acknowledged.state.status, 'idle', JSON.stringify(acknowledged));
  record('Canceled owned fixture is blocked by the unknown-outcome fence until a specific verified review is recorded through the existing executor IPC');

  setQuota(20, { hold: true }); const beforeInspectionCancel = runs().length;
  const heldBefore = protocol().filter(entry => entry.event === 'inspect-held').length;
  const canceledBefore = protocol().filter(entry => entry.event === 'inspect-cancel').length;
  await sendVisible('[AW_CHAT] 在额度读取期间停止，不应启动模型任务。');
  await until(() => protocol().filter(entry => entry.event === 'inspect-held').length > heldBefore, 'quota inspection reaches owned held fixture');
  assert.equal(runs().length, beforeInspectionCancel);
  const stopStarted = Date.now();
  await page.locator('#btn-send').click();
  await until(() => protocol().filter(entry => entry.event === 'inspect-cancel').length > canceledBefore, 'Stop reaches owned quota inspector', 3000);
  await until(async () => !await page.locator('#btn-send.stop').count(), 'quota cancellation releases composer promptly', 3000);
  const quotaStopMs = Date.now() - stopStarted;
  assert(quotaStopMs < 3000, 'quota cancellation must not wait for the 12-second inspection timeout');
  assert.equal(runs().length, beforeInspectionCancel, 'canceling inspection must never start the task process');
  const canceledInspector = protocol().filter(entry => entry.event === 'inspect-cancel').at(-1);
  await until(() => { try { process.kill(canceledInspector.pid, 0); return false; } catch (error) { if (error.code === 'ESRCH') return true; throw error; } }, 'owned canceled inspector gone');
  const unknownInspection = await invoke('inspectExecutor', codexId);
  assert.equal(unknownInspection.state.status, 'unknown');
  const reviewedInspection = await invoke('resolveExecutor', { botId: codexId, runId: unknownInspection.state.runId,
    expectedRevision: unknownInspection.binding.revision, confirmed: true,
    note: 'Owned read-only quota fixture only: inspect-cancel recorded, inspector PID gone and execution count unchanged; no task process or external side effects occurred.' });
  assert.equal(reviewedInspection.state.status, 'idle', JSON.stringify(reviewedInspection));
  setQuota(20);
  record('Visible Stop cancels a held read-only quota inspection promptly, releases the composer and never spawns or retries the native task', { quotaStopMs });

  setQuota(100); const beforeExhausted = runs().length;
  await showWorkspace(); await card(codexId).locator('[data-aw-inspect]').click();
  await until(async () => (await snapshot()).bots.find(bot => bot.id === codexId).quotaSummary.state === 'exhausted', 'exhausted quota read');
  await showDetails(codexId); assert.match(await card(codexId).innerText(), /额度已耗尽/);
  await capture('05-quota-exhausted');
  setQuota(100, { readError: true });
  await page.locator('#aw-refresh').click();
  await until(async () => !await page.locator('#aw-refresh').isDisabled(), 'partial quota refresh finishes');
  assert.equal(await page.locator('#aw-status').getAttribute('data-tone'), 'warn');
  assert.match(await page.locator('#aw-status').innerText(), /额度|读取|更新|失败/);
  assert.doesNotMatch(await page.locator('#agent-mask').innerText(), /OWNED_PRIVATE_ACCOUNT_ERROR/);
  assert.equal((await snapshot()).bots.find(bot => bot.id === codexId).quotaSummary.state, 'exhausted');
  await showDetails(codexId); await capture('11-workspace-partial-refresh-warning');
  record('Partial refresh failure is visibly marked as a warning, hides raw account errors and retains unexpired known exhaustion');
  await card(codexId).locator('[data-aw-chat]').click();
  await sendVisible('[AW_CHAT] 此任务必须被额度检查拦截。');
  await until(async () => (await page.evaluate(() => window.__workspaceE2E.errors)).some(event => /额度/.test(event.message || '')), 'quota rejection reaches native chat error channel');
  assert.equal(runs().length, beforeExhausted);
  record('A fresh exhausted account quota is visible and blocks actual native task spawning before any model process executes');

  setQuota(20);
  await page.reload(); await page.locator('#chat-input').waitFor(); await showWorkspace();
  const reloaded = (await snapshot()).bots.find(bot => bot.id === codexId);
  assert.equal(reloaded.model, modelId); assert.equal(reloaded.reasoningEffort, 'high');
  assert(reloaded.specialties.includes('工作空间验收'));
  assert.equal((await current()).bots.length, onboardCount);
  await assertOriginalPreserved();
  await card(codexId).locator('[data-aw-inspect]').click(); await showDetails(codexId);
  await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 760));
  await page.emulateMedia({ colorScheme: 'dark' }); await capture('06-workspace-dark-compact');
  const layout = await page.locator('#agent-mask .aw-dialog').evaluate(node => {
    const rect = node.getBoundingClientRect(); return { x: rect.x, right: rect.right, width: innerWidth, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth };
  });
  assert(layout.x >= -1 && layout.right <= layout.width + 1);
  assert(layout.scrollWidth <= layout.clientWidth + 1);
  await page.keyboard.press('Escape');
  await until(async () => !await page.locator('#agent-mask').isVisible(), 'keyboard dismisses workspace');
  record('Renderer reload retains bound settings and identities; compact dark workspace fits the shipped minimum width and Escape dismisses it');

  await appAction(page, '#btn-settings');
  await page.locator('#set-tab-data').click(); await page.locator('#set-fleet-export').waitFor({ state: 'visible' });
  const scopedExport = await page.evaluate(() => typeof window.grokbot.profilePackage === 'function');
  assert.equal(await page.locator('#set-fleet-export').getAttribute('aria-label'), scopedExport ? '导出 Profile' : '导出 Meta Profile');
  await page.locator('#set-tab-general').click();
  await page.locator('#set-show-bot-interactions').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#set-show-bot-interactions').isChecked(), false);
  await capture('07-existing-settings-retained');
  record('Existing Meta Profile configuration migration and saved directional interaction preference remain available');

  await close(); await launch('restarted');
  const restarted = await snapshot();
  assert.equal(restarted.bots.find(bot => bot.id === codexId).model, modelId);
  assert.equal(restarted.bots.find(bot => bot.id === codexId).reasoningEffort, 'high');
  assert.equal((await current()).bots.length, onboardCount); await assertOriginalPreserved();
  assert.deepEqual(await page.evaluate(() => window.grokbot.screenList()), []);
  record('Full isolated App restart preserves workspace bindings, selected model/reasoning, prior Bot data and credentials without opening screens or rerunning tasks');

  // Exercise the actual Meta Profile import IPC. Only native file/confirmation
  // dialog answers are owned fixtures; the importer and workspace remain real.
  const migrationState = await current();
  const sourceBot = migrationState.bots.find(bot => bot.id === codexId);
  const profile = exportProfile({ ...migrationState, bots: [sourceBot], primaryBotId: sourceBot.id,
    shared: { skills: [], files: [] } }, read(path.join(home, 'config.json')));
  assert(profile.bots[0].agentWorkspaceProfile);
  assert(!JSON.stringify(profile).includes('workspaceBinding'));
  const profileFile = path.join(owned, 'portable-workspace.json'); write(profileFile, profile);
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  }, profileFile);
  const imported = await page.evaluate(() => window.grokbot.importMetaProfile());
  assert.equal(imported.ok, true, imported.message);
  const importedId = imported.report.botIdMap[codexId];
  assert.notEqual(importedId, codexId);
  const pendingBot = (await current()).bots.find(bot => bot.id === importedId);
  assert.equal(pendingBot.agentWorkspaceNeedsSetup, true); assert.equal(pendingBot.workspaceBinding, undefined);
  const refused = await page.evaluate(id => window.grokbot.dispatchTask({ botId: id, instruction: 'must stay inactive' }), importedId);
  assert.equal(refused.ok, false); assert.equal(refused.code, 'AGENT_WORKSPACE_REBIND_REQUIRED');
  // Free the original installation explicitly, so rebind cannot steal another
  // existing Bot's native configuration or quietly share its model settings.
  const removeOriginal = await current(); removeOriginal.bots = removeOriginal.bots.filter(bot => bot.id !== codexId);
  assert.equal((await page.evaluate(value => window.grokbot.saveState(value), removeOriginal)).ok, true);
  await showWorkspace(); await capture('08-import-needs-rebind');
  await card(importedId).locator('[data-aw-rebind]').click();
  await until(async () => (await snapshot()).bots.find(bot => bot.id === importedId)?.needsSetup !== true, 'explicit native rebind');
  const rebound = (await current()).bots.find(bot => bot.id === importedId);
  assert.equal(rebound.id, importedId); assert.equal(rebound.name, pendingBot.name);
  assert.equal(rebound.persona, pendingBot.persona); assert.deepEqual(rebound.messages, pendingBot.messages);
  assert.equal(rebound.agentWorkspaceNeedsSetup, false); assert(rebound.workspaceBinding);
  assert.equal(rebound.agent.model, modelId); assert.equal(rebound.agentWorkspaceProfile.reasoningEffort, 'high');
  assert.deepEqual(rebound.agentWorkspaceProfile.specialties, pendingBot.agentWorkspaceProfile.specialties);
  assert.equal((await current()).primaryBotId, originalId);
  await capture('09-explicit-rebind-complete');
  record('Actual Meta Profile import preserves portable expectations, blocks execution until visible explicit rebind, and restores the imported Bot identity/configuration without stealing another binding');

  const allowedMethods = new Set(['initialize', 'initialized', 'model/list', 'account/rateLimits/read']);
  assert(protocol().filter(entry => entry.event === 'inspect').every(entry => allowedMethods.has(entry.method)));
  assert.deepEqual(await app.evaluate(() => global.__workspaceE2ENetwork), []);
  assert.deepEqual(requests, []); assert.deepEqual(errors, []);
  record('Quota/model inspection uses only read-only protocol methods; all execution is owned local fixtures with zero external HTTP(S), zero inference requests and zero renderer exceptions');
})().catch(error => { failure = { message: error.message, stack: error.stack }; console.error(error.stack); }).finally(async () => {
  if (page && failure) {
    await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
    failure.ui = await page.evaluate(() => ({ title: document.title, workspace: document.querySelector('#agent-mask')?.innerText,
      activeBot: document.querySelector('#chat-title')?.textContent, errors: window.__workspaceE2E?.errors })).catch(() => null);
  }
  const capturedProtocol = protocol();
  await close().catch(error => { if (!failure) failure = { message: error.message, stack: error.stack }; });
  if (!failure) fs.rmSync(owned, { recursive: true, force: true });
  const report = { ok: !failure, passed: checks.length, checks, screenshots, identities, errors, requests, teardown, logs,
    originalDataHashes: { config: originalConfig && digest(originalConfig), secrets: originalSecrets && digest(originalSecrets) },
    protocol: capturedProtocol, externalInferenceRequests: 0, temporaryProfilesRemoved: !fs.existsSync(owned),
    retainedFailureFixtures: failure ? owned : null, failure,
    fixture: 'Actual isolated Electron UI/preload/AgentWorkspaceService/LocalExecutionHost/AgentRuntime. Local executable fixtures answer Codex read-only model/quota JSONL and task stdout; quota percentage is controlled through an owned file. Existing user homes, installed canonical App, external models and network are untouched.' };
  fs.writeFileSync(path.join(output, 'agent-workspace-verification.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(checks.length + ' checks; evidence ' + output); process.exitCode = failure ? 1 : 0;
});
