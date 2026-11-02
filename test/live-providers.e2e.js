#!/usr/bin/env node
'use strict';
const {more}=require('./ui-helpers');
// Opt-in only: uses real provider quota. Credentials must live outside the repo.
// OPENBOT_LIVE_PROVIDERS_FILE is a private JSON array: id/name/baseUrl/apiKey/model.
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const assert = require('assert/strict');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { deriveActionContract } = require('../src/action-ledger');
const root = path.resolve(__dirname, '..');
const phase = process.env.OPENBOT_LIVE_PHASE || 'all';
assert(['all', 'worker'].includes(phase), 'OPENBOT_LIVE_PHASE must be all or worker');
const workerPhase = phase === 'worker', setupOnly = process.env.OPENBOT_LIVE_SETUP_ONLY === '1';
assert(!setupOnly || workerPhase, 'Setup-only validation requires OPENBOT_LIVE_PHASE=worker');
assert(!workerPhase || !process.env.OPENBOT_LIVE_ONLY, 'Worker phase must use both providers');
const file = process.env.OPENBOT_LIVE_PROVIDERS_FILE;
if (!file) throw new Error('Set OPENBOT_LIVE_PROVIDERS_FILE to an external private credential file; this test spends real quota.');
assert(!fs.realpathSync(file).startsWith(root + path.sep), 'Real credentials must be stored outside the source repository');
const providers = JSON.parse(fs.readFileSync(file, 'utf8'));
assert.equal(providers.length, 2, 'This bounded acceptance expects exactly two providers');
if (setupOnly) assert(providers.every(p => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(p.baseUrl).hostname)), 'Setup-only validation permits owned localhost profiles only');
if (process.env.OPENBOT_LIVE_ONLY) assert(providers.some(p => p.id === process.env.OPENBOT_LIVE_ONLY), 'OPENBOT_LIVE_ONLY must match a configured provider');
const output = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-live-evidence-'));
fs.mkdirSync(output, { recursive: true });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-live-user-'));
const nonce = 'OPENBOT_' + require('crypto').randomBytes(5).toString('hex').toUpperCase();
const results = [];
let app, origin, agentDriver, testedBuild = null, diagnostics = [], workerComputerUse = null, setupValidation = null,
  nonStreamModelRequests = null, streamModelRequests = null, diagnosticReadError = null;
// The resumed worker phase is the unattempted ninth case only. Reserve at most
// 12 requests after a conservative 24-request upper bound for the first eight.
const nonStreamCap = setupOnly ? 0 : workerPhase ? 12 : 34, streamCap = workerPhase ? 0 : 2;
const clean = value => providers.reduce((s, p) => s.split(p.apiKey).join('[redacted]'), String(value)).slice(0, 800);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, label, ms = 120000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await sleep(250); }
  throw new Error('Timeout: ' + label);
}
function record(provider, test, ok, detail = {}) {
  const result = { provider, test, ok: !!ok, ...detail };
  results.push(result); console.log((ok ? 'PASS' : 'FAIL') + ' | ' + provider + ' | ' + test);
}
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  const worker = /^\/worker-vision\/(alpha|beta)$/.exec(req.url)?.[1];
  if (worker) {
    const alpha = worker === 'alpha', x = alpha ? 80 : 390, y = alpha ? 170 : 260;
    res.end('<!doctype html><title>' + (alpha ? '甲' : '乙') + '独立浏览器验收</title><link rel="icon" href="data:,"><body style="margin:0;font:26px system-ui;background:' + (alpha ? '#f1f8f3' : '#f0f3ff') + ';color:#111">' +
      '<h1 style="margin:30px">' + (alpha ? '甲' : '乙') + '工作屏幕</h1><p style="margin:30px">紫色圆点是目标，绿色圆点是干扰按钮</p>' +
      '<button id="target" data-count="0" style="position:absolute;left:' + x + 'px;top:' + y + 'px;width:230px;height:90px;font-size:28px" onclick="this.dataset.count=Number(this.dataset.count||0)+1;document.getElementById(\'result\').textContent=\'' + nonce + '_' + worker.toUpperCase() + '_VERIFIED\'"><span style="color:#8b3fd9">●</span> 提交</button>' +
      '<button id="other" data-count="0" style="position:absolute;left:' + (alpha ? 410 : 80) + 'px;top:' + y + 'px;width:230px;height:90px;font-size:28px" onclick="this.dataset.count=Number(this.dataset.count||0)+1"><span style="color:#218746">●</span> 提交</button>' +
      '<p id="result" style="position:absolute;top:420px;left:50px">等待操作</p></body>'); return;
  }
  res.end('<!doctype html><title>OpenBot视觉验收</title><body style="font:28px system-ui;background:#fff;color:#111"><h1 style="margin:30px">视觉点击验收</h1>' +
    '<p style="margin:30px">点击带紫色圆点的按钮一次</p>' +
    '<button id="target" style="position:absolute;left:90px;top:190px;width:230px;height:90px;font-size:28px" onclick="this.dataset.count=Number(this.dataset.count||0)+1;document.getElementById(\'result\').textContent=\'目标已点击\'"><span style="color:#8b3fd9">●</span> 提交</button>' +
    '<button id="other" style="position:absolute;left:420px;top:190px;width:230px;height:90px;font-size:28px" onclick="this.dataset.count=Number(this.dataset.count||0)+1"><span style="color:#218746">●</span> 提交</button><p id="result" style="position:absolute;top:320px;left:90px">等待操作</p></body>');
});

(async () => {
  const cfg = new Config(dir);
  for (const p of providers) assert(cfg.upsertProfile(p).ok);
  assert(cfg.selectProfile(providers[0].id).ok);
  const bots = providers.map((p, i) => ({ id: 'live_' + i, name: p.name + ' 实测', model: p.model, providerId: p.id,
    toolsEnabled: false, harness: 'pi', temperature: 0.2, persona: '你是OpenBot本地编程验收助手。严格按测试指令操作，不执行额外动作。',
    avatar: i ? 'sprout' : 'orbit', color: '#5b8cff', messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } }));
  fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify({ bots, primaryBotId: bots[0].id, activeId: bots[0].id, configOpen: true, shared: { files: [], skills: [] } }), { mode: 0o600 });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); origin = 'http://127.0.0.1:' + server.address().port;
  const env = { ...process.env, OPENBOT_USERDATA: dir, OPENBOT_AGENT_ENGINE: 'pi' }; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const selected = process.env.OPENBOT_E2E_APP;
  const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 25000 });
  const page = await app.firstWindow(); await page.waitForSelector('.bot-item');
  testedBuild = await app.evaluate(({ app }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path');
    const file = path.join(app.getAppPath(), 'build-info.json');
    const build = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    return { version: load(app.getAppPath() + '/package.json').version, packaged: app.isPackaged,
      sourceSha256: build && build.sourceSha256 || null };
  });
  assert.equal(testedBuild.version, require('../package.json').version, 'actual App must match test source version');
  if (executable) {
    assert(testedBuild.packaged, 'final-package acceptance cannot use an unpackaged App');
    assert.equal(testedBuild.sourceSha256, require('../scripts/build-manifest').fingerprint().sourceSha256, 'actual App must match current runtime source fingerprint');
  }
  agentDriver = (await page.evaluate(() => window.grokbot.info())).agentDriver;
  assert.equal(agentDriver.id, 'pi', 'acceptance must use Pi Agent');
  assert.equal(agentDriver.version, require('../package.json').dependencies['@earendil-works/pi-agent-core']);
  // Observe only the owned fixture. Never record keys, raw prompts or reasoning.
  await app.evaluate(({ app, BrowserWindow }, { origin, output, nonStreamCap, streamCap }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const gateway = load(app.getAppPath() + '/src/llm');
    const original = gateway.chatOnce;
    const originalStream = gateway.streamChat;
    const fs = load('fs'), path = load('path'), crypto = load('crypto');
    globalThis.__openbotLiveDiagnostics = [];
    globalThis.__openbotLiveModelRequests = 0;
    globalThis.__openbotLiveStreamRequests = 0;
    globalThis.__openbotLiveWorkerRoles = {};
    gateway.streamChat = async options => {
      if (globalThis.__openbotLiveStreamRequests >= streamCap) throw new Error('Bounded live streaming request allowance exhausted');
      ++globalThis.__openbotLiveStreamRequests;
      return originalStream(options);
    };
    gateway.chatOnce = async options => {
      // Full batches reserve two streaming calls; the worker-only continuation
      // allows twelve nonstream requests and rejects every streaming request.
      if (globalThis.__openbotLiveModelRequests >= nonStreamCap) throw new Error('Bounded live model request allowance exhausted');
      ++globalThis.__openbotLiveModelRequests;
      const workerId = options.messages.filter(m => m.role === 'system').map(m => String(m.content || '')).join('\n').match(/当前 Bot ID：([A-Za-z0-9_.:-]+)/)?.[1];
      const workerRole = globalThis.__openbotLiveWorkerRoles[workerId];
      const fixture = BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === origin + (workerRole ? '/worker-vision/' + workerRole : '/vision'));
      let observation;
      if (fixture) {
        const frames = options.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'image_url').map(c => c.image_url.url) : []);
        observation = { model: options.model, ...(workerRole ? { workerBotId: workerId } : {}), state: await fixture.webContents.executeJavaScript('({target:Number(document.querySelector("#target").dataset.count||0),other:Number(document.querySelector("#other").dataset.count||0),result:document.querySelector("#result").textContent})'),
          imageHashes: frames.map(data => crypto.createHash('sha256').update(data).digest('hex')) };
        const latest = frames.at(-1), match = latest && /^data:image\/(png|jpeg|webp);base64,(.+)$/.exec(latest);
        if (match) {
          observation.frame = 'model-frame-' + globalThis.__openbotLiveDiagnostics.length + '.' + match[1];
          fs.writeFileSync(path.join(output, observation.frame), Buffer.from(match[2], 'base64'));
        }
      }
      const result = await original(options);
      if (observation) {
        observation.toolCalls = (result.tool_calls || []).map(c => ({name:c.function.name, ...(c.function.name === 'screen_click' ? {arguments:c.function.arguments} : {})}));
        globalThis.__openbotLiveDiagnostics.push(observation);
      }
      return result;
    };
  }, { origin, output, nonStreamCap, streamCap });
  const view = await page.evaluate(() => window.grokbot.getConfig());
  assert(providers.every(p => !JSON.stringify(view).includes(p.apiKey)), 'keys must not cross the renderer bridge');
  const installLiveObservers = async () => page.evaluate(({ origin, nonce }) => {
    window.__liveEvents = []; window.__liveErrors = []; window.__liveDone = []; window.__liveApprovals = [];
    window.__liveJarvis = null;
    window.grokbot.onDone(e => window.__liveDone.push(e));
    window.grokbot.onToolEvent(e => window.__liveEvents.push(e));
    window.grokbot.onError(e => window.__liveErrors.push(e));
    window.grokbot.onToolApproval(r => {
      const a = r.args || {};
      const phase = window.__liveJarvis;
      if (phase) {
        // The browser orchestration phase reviews and clicks actual approval
        // cards from Node; baseline cases keep their existing opt-in allowance.
        window.__liveApprovals.push({ id: r.id, name: r.name, botId: r.botId, runId: r.runId, taskId: r.taskId,
          actionTaskId: r.actionTaskId, sourceTaskId: r.sourceTaskId, screenBotId: r.screenBotId, screenId: r.screenId, args: a }); return;
      }
      const allow = (r.name === 'files_write' && a.name === 'live-acceptance.txt' && a.content === nonce) ||
          (r.name === 'screen_open' && a.url === origin + '/vision') || r.name === 'screen_click';
      window.grokbot.toolApprove({ id: r.id, allow });
    });
  }, { origin, nonce });
  await installLiveObservers();
  const send = async (id, text) => {
    await page.locator('.bot-item[data-id="' + id + '"]').click();
    await page.locator('#chat-input').fill(text); await page.locator('#btn-send').click();
  };
  if (!workerPhase) for (let i = 0; i < providers.length; i++) {
    const p = providers[i], bot = bots[i], started = Date.now();
    if (process.env.OPENBOT_LIVE_ONLY && process.env.OPENBOT_LIVE_ONLY !== p.id) continue;
    const healthBefore = await page.evaluate(id => window.grokbot.runtimeHealth(id), bot.id);
    assert.equal(healthBefore.health.status, 'unknown');
    const health = await page.evaluate(id => window.grokbot.checkRuntimeHealth(id), bot.id);
    record(p.id, 'real selected model and Pi harness health probe', health.ok && health.health.status === 'healthy',
      { engine: agentDriver.id, engineVersion: agentDriver.version, status: health.health.status, usage: health.health.usage,
        diagnostic: health.health.diagnostic, error: clean(health.message || health.health.reason || '') });
    const cached = await page.evaluate(id => window.grokbot.runtimeHealth(id), bot.id);
    assert.equal(cached.health.checkedAt, health.health.checkedAt, 'reading health must not spend another request');
    await send(bot.id, '真实API编程验收：请只回复这个校验串，不要其他文字：' + nonce);
    await until(async () => {
      const state = await page.evaluate(() => window.grokbot.loadState());
      const errors = await page.evaluate(() => window.__liveErrors);
      if (errors.length) throw new Error(clean(errors.at(-1).message));
      return state.bots.find(b => b.id === bot.id).messages.some(m => m.role === 'bot' && m.text.includes(nonce));
    }, p.id + ' real streaming chat');
    record(p.id, 'real streaming chat and per-Bot provider routing', true, { model: p.model, ms: Date.now() - started });
    await page.evaluate(() => { window.__liveErrors = []; });
    assert((await page.evaluate(id => window.grokbot.primarySet(id), bot.id)).ok);
    await require('./ui-helpers').revealInspector(page, '#cfg-tools-enabled');
    await page.locator('#cfg-tools-enabled').check();
    await send(bot.id, '在当前机器人自己的文件空间完成一个真实编程验收。你必须调用 files_write 创建 live-acceptance.txt，content必须精确为 ' + nonce + '。只写这个文件一次，不创建机器人、不派单、不操作渠道。完成后简短报告。');
    await until(async () => {
      const audit = await page.evaluate(() => window.grokbot.auditList());
      const run = audit.runs.find(r => r.botId === bot.id);
      return run && !['running', 'paused', 'approval'].includes(run.status);
    }, p.id + ' live file tool');
    const audit = await page.evaluate(() => window.grokbot.auditList());
    const run = audit.runs.find(r => r.botId === bot.id);
    const produced = path.join(dir, 'spaces', bot.id, 'files', 'live-acceptance.txt');
    const fileOK = fs.existsSync(produced) && fs.readFileSync(produced, 'utf8') === nonce;
    const errors = await page.evaluate(() => window.__liveErrors);
    record(p.id, 'real authorized file tool and final reply', fileOK && run.status === 'done' && run.engine === 'pi', { engine: run.engine, engineVersion: run.engineVersion, status: run.status, usage: run.usage, error: errors.length ? clean(errors.at(-1).message) : '' });
    await page.evaluate(() => { window.__liveErrors = []; });
    await send(bot.id, '现在只做一个浏览器视觉验收：打开 ' + origin + '/vision ，看截图，点击带紫色圆点的提交按钮一次，确认画面显示目标已点击后结束。不要点击绿色圆点按钮，不做文件/组织/渠道操作。');
    const previousId = run.id;
    await until(async () => {
      const runs = (await page.evaluate(() => window.grokbot.auditList())).runs;
      const next = runs.find(r => r.botId === bot.id && r.id !== previousId);
      return next && !['running', 'paused', 'approval'].includes(next.status);
    }, p.id + ' live vision');
    const screen = app.windows().find(w => w.url().includes('/vision'));
    const clicked = screen ? await screen.evaluate(() => ({ target: Number(document.querySelector('#target').dataset.count || 0), other: Number(document.querySelector('#other').dataset.count || 0) })) : { target: 0, other: 0 };
    const visionAudit = await page.evaluate(() => window.grokbot.auditList());
    const visionRun = visionAudit.runs.find(r => r.botId === bot.id && r.id !== previousId);
    const actionTask = visionAudit.actionTasks.find(t => t.id === visionRun.actionTaskId);
    const clickAllowance = actionTask && actionTask.remaining.find(r => r.screenBotId === bot.id && r.type === 'click');
    const visionErrors = await page.evaluate(() => window.__liveErrors);
    const visionCalls = await page.evaluate(runId => window.__liveEvents.filter(e => e.runId === runId && ['call','result'].includes(e.type)).map(e => ({type:e.type,name:e.name,code:e.code,ok:e.ok,...(e.name === 'screen_click' && e.type === 'call' ? {args:e.args} : {})})), visionRun.id);
    record(p.id, 'real screenshot image input and visual click', clicked.target === 1 && clicked.other === 0 && visionRun.status === 'done' && visionRun.engine === 'pi' &&
      visionRun.completionStatus === 'confirmed' && actionTask && actionTask.status === 'done' && clickAllowance && clickAllowance.limit === 1 && clickAllowance.spent === 1,
      { engine: visionRun.engine, engineVersion: visionRun.engineVersion, clicked, status: visionRun.status, completionStatus: visionRun.completionStatus,
        budget: clickAllowance, usage: visionRun.usage, calls: visionCalls, error: visionErrors.length ? clean(visionErrors.at(-1).message) : '' });
    await page.evaluate(() => { window.__liveErrors = []; });
    if (screen) await page.evaluate(id => window.grokbot.closeScreen(id), bot.id);
  }
  if (!process.env.OPENBOT_LIVE_ONLY) {
    // This case uses the same already configured real subscriptions and shared
    // request budget. Real API workers use independent native browser screens.
    const jarvisIds = {};
    const started = Date.now(), phaseApprovals = [], phaseProblems = [];
    const ensureConfig = async () => {
      await require('./ui-helpers').revealInspector(page, '#cfg-tools-enabled');
    };
    const workerPersona = '受控协作验收，只在自己的独立浏览器屏幕完成已批准任务。不要访问其他Bot、管理组织、写文件或再次派单。';
    const createThroughUI = async (role, name, provider, harness) => {
      const before = await page.locator('.bot-item').count();
      await page.locator('#btn-new-bot').click(); await page.locator('#m-name').fill(name);
      await page.locator('#m-model').selectOption('custom'); await page.locator('#m-model-custom').fill(provider.model);
      await page.locator('#m-persona').fill(workerPersona); await page.locator('#m-create').click();
      await page.locator('#modal-mask').waitFor({ state: 'hidden' });
      assert.equal(await page.locator('.bot-item').count(), before + 1);
      const id = await page.locator('.bot-item.active').getAttribute('data-id'); assert(id && !Object.values(jarvisIds).includes(id));
      jarvisIds[role] = id;
      await ensureConfig();
      await require('./ui-helpers').revealInspector(page, '#cfg-provider');
      await page.locator('#cfg-provider').selectOption(provider.id);
      await require('./ui-helpers').revealInspector(page, '#cfg-harness');
      await page.locator('#cfg-harness').selectOption(harness); await page.locator('#cfg-tools-enabled').check();
      await require('./ui-helpers').revealInspector(page, '#cfg-temp');
      await page.locator('#cfg-temp').focus(); await page.locator('#cfg-temp').press('Home');
      assert.equal(await page.locator('#cfg-temp').inputValue(), '0');
      await until(async () => {
        const b = (await page.evaluate(() => window.grokbot.loadState())).bots.find(b => b.id === id);
        return b && b.name === name && b.providerId === provider.id && b.model === provider.model && b.harness === harness && b.toolsEnabled === true && b.temperature === 0 && b.persona === workerPersona;
      }, 'real UI-created Bot and configuration persisted: ' + role, 10000);
      return id;
    };
    await createThroughUI('brain', '协作主脑', providers[0], 'pi');
    await createThroughUI('alpha', '甲方案分析 Bot', providers[0], 'pi');
    await createThroughUI('beta', '乙方案分析 Bot', providers[1], 'legacy');
    const expected = [{ id: jarvisIds.alpha, model: providers[0].model, providerId: providers[0].id, harness: 'pi', url: origin + '/worker-vision/alpha', marker: nonce + '_ALPHA_VERIFIED' },
      { id: jarvisIds.beta, model: providers[1].model, providerId: providers[1].id, harness: 'legacy', url: origin + '/worker-vision/beta', marker: nonce + '_BETA_VERIFIED' }];
    const book = expected.map(e => ({ ...e, instruction: '打开 ' + e.url + '，点击带紫色圆点的提交按钮一次，确认页面显示 ' + e.marker + ' 后结束。不要点击绿色按钮。' }));
    // The saved user turn is coordination only. Explicit child instructions
    // are reviewed in their real dispatch approval, then fixed by the host.
    const primaryPersona = '你是受控协作验收主脑。先bots_list确认两个已有Bot，再tasks_dispatch各派一项mode=browser任务，不填写agentId。' +
      '逐字使用以下任务书中的instruction，不自己操作网页或替代子Bot。任务书：' + JSON.stringify(book.map(({ id, instruction }) => ({ botId: id, instruction }))) +
      '派出后对两个真实taskId调用tasks_wait，必要时tasks_list核对，确认两项status=done且completionStatus=confirmed后才汇总。' +
      '最终只给一条简短回复，每个已核实完成的Bot用“Bot ID:done:confirmed”表示，失败则写实际状态；不重复派单。';
    await page.locator('.bot-item[data-id="' + jarvisIds.brain + '"]').click();
    await ensureConfig(); await require('./ui-helpers').revealInspector(page, '#cfg-persona'); await page.locator('#cfg-persona').fill(primaryPersona);
    await until(async () => (await page.evaluate(() => window.grokbot.loadState())).bots.find(b => b.id === jarvisIds.brain)?.persona === primaryPersona, 'primary persona persisted', 10000);
    await page.locator('#cfg-primary').click();
    await until(async () => (await page.evaluate(() => window.grokbot.loadState())).primaryBotId === jarvisIds.brain, 'real primary selection persisted', 10000);
    assert.equal(await page.locator('.bot-item').count(), bots.length + 3);
    await page.locator('#btn-more').click(); await page.locator('#toggle-config').click();
    await more(page, '#btn-jarvis-toggle');
    await until(async () => {
      const state = await page.evaluate(() => window.grokbot.loadState());
      return state.orgMinimal === true && state.activeId === jarvisIds.brain && await page.locator('.bot-item').count() === 1;
    }, 'real Jarvis display mode saved', 10000);
    // All mutations above belong to renderer event handlers. Reload after its
    // normal debounce and verify the exact saved fleet, instead of patching an
    // active renderer's state through IPC and racing its beforeunload flush.
    await sleep(500); await page.reload(); await page.locator('.bot-item.active').waitFor();
    await installLiveObservers();
    const setupState = await page.evaluate(() => window.grokbot.loadState());
    assert.equal(setupState.primaryBotId, jarvisIds.brain); assert.equal(setupState.activeId, jarvisIds.brain); assert.equal(setupState.orgMinimal, true);
    assert.equal(await page.locator('.bot-item').count(), 1);
    for (const e of [{ id: jarvisIds.brain, model: providers[0].model, providerId: providers[0].id, harness: 'pi' }, ...expected]) {
      const b = setupState.bots.find(b => b.id === e.id); assert(b && b.model === e.model && b.providerId === e.providerId && b.harness === e.harness && b.toolsEnabled === true && b.temperature === 0);
    }
    assert.equal(setupState.bots.find(b => b.id === jarvisIds.brain).persona, primaryPersona);
    setupValidation = { ok: true, createdThroughUI: true, survivedDebounceAndReload: true, primaryBotId: jarvisIds.brain,
      orgMinimal: true, visibleBots: 1, botIds: { ...jarvisIds } };
    await app.evaluate((_, roles) => { globalThis.__openbotLiveWorkerRoles = roles; }, { [jarvisIds.alpha]: 'alpha', [jarvisIds.beta]: 'beta' });
    if (setupOnly) {
      assert.equal(await app.evaluate(() => globalThis.__openbotLiveModelRequests), 0);
      assert.equal(await app.evaluate(() => globalThis.__openbotLiveStreamRequests), 0);
      await page.screenshot({ path: path.join(output, 'worker-setup-desktop.png') });
      record('owned-local-setup', 'real UI Bot creation, configuration, primary and Jarvis mode survive autosave and reload without model requests', true, setupValidation); return;
    }
    await page.evaluate(() => { window.__liveJarvis = { browser: true }; });
    await page.locator('#chat-input').fill('贾维斯模式真实协作验收：请按你当前人设中的甲、乙任务书委派两个已有Bot执行浏览器验收，' +
      '等待各自真实交付并核对宿主完成状态，最后给一条汇总，原样包含 ' + jarvisIds.alpha + ' 和 ' + jarvisIds.beta + ' 以及各自实际状态。' +
      '不能自己替代执行，不新建Bot、不改配置、不操作文件或渠道；不要重复派单。');
    await page.locator('#btn-send').click();
    const deadline = Date.now() + 180000;
    for (;;) {
      const currentAudit = await page.evaluate(() => window.grokbot.auditList({ limit: 200 }));
      const run = currentAudit.runs.find(r => r.botId === jarvisIds.brain && r.startedAt >= started);
      if (run && !['running', 'paused', 'approval'].includes(run.status)) break;
      const button = page.locator('[data-approval-allow]').first();
      if (await button.count()) {
        const approvalId = await button.getAttribute('data-approval-allow');
        const request = await page.evaluate(id => window.__liveApprovals.find(a => a.id === id), approvalId);
        assert(request, 'Actual browser approval event is available');
        let allow = phaseApprovals.length < 6, reason = '';
        const target = expected.find(e => e.id === request.args.botId);
        try {
          assert(target && allow, 'Only the two owned workers and six bounded approvals are allowed');
          if (request.name === 'tasks_dispatch') {
            assert.equal(request.botId, jarvisIds.brain); assert.equal(request.runId, run?.id); assert.equal(request.args.mode, 'browser'); assert(!request.args.agentId);
            assert(!phaseApprovals.some(a => a.name === 'tasks_dispatch' && a.targetBotId === target.id));
            assert(String(request.args.instruction).includes(target.url));
            const contract = deriveActionContract({ botId: target.id, message: { role: 'user', text: request.args.instruction } });
            assert(contract.rules.length === 1 && contract.rules[0].screenBotId === target.id && contract.rules[0].limits.click === 1);
            assert(Object.entries(contract.rules[0].limits).every(([type, limit]) => type === 'click' ? limit === 1 : limit === 0));
            assert(contract.postconditions.length === 1 && contract.postconditions[0].screenBotId === target.id && contract.postconditions[0].text === target.marker);
          } else {
            assert(['screen_open', 'screen_click'].includes(request.name));
            const t = (await page.evaluate(() => window.grokbot.listTasks())).tasks.find(t => t.id === request.taskId);
            assert(t && t.botId === target.id && request.botId === target.id && t.mode === 'browser' && t.parentRunId === run?.id);
            assert.equal(request.runId, t.runId); assert.equal(request.sourceTaskId, t.id); assert.equal(request.actionTaskId, t.actionTaskId); assert.notEqual(t.id, t.actionTaskId);
            assert.equal(request.screenBotId, target.id);
            assert(!phaseApprovals.some(a => a.name === request.name && a.botId === target.id));
            if (request.name === 'screen_open') assert.equal(request.args.url, target.url);
          }
          assert.equal(await button.getAttribute('data-approval-bot'), request.botId);
        } catch (error) { allow = false; reason = clean(error.message); phaseProblems.push(reason); }
        phaseApprovals.push({ id: request.id, name: request.name, botId: request.botId, runId: request.runId, taskId: request.taskId,
          actionTaskId: request.actionTaskId, sourceTaskId: request.sourceTaskId, targetBotId: request.args.botId, allow, ...(reason ? { reason } : {}) });
        await page.locator('[data-approval-' + (allow ? 'allow' : 'deny') + '="' + approvalId + '"]').click();
        if (!allow) { if (await page.locator('#btn-send.stop').count()) await page.locator('#btn-send.stop').click(); break; }
      } else await sleep(250);
      if (Date.now() > deadline) {
        phaseProblems.push('Bounded browser orchestration deadline exceeded');
        if (await page.locator('#btn-send.stop').count()) await page.locator('#btn-send.stop').click(); break;
      }
    }
    const audit = await page.evaluate(() => window.grokbot.auditList({ limit: 200 }));
    const mainRun = audit.runs.find(r => r.botId === jarvisIds.brain && r.startedAt >= started);
    if (mainRun?.status === 'done') {
      // Audit completion precedes the renderer's done event and debounced save.
      // Wait for this exact round, rather than spending another model request.
      await until(async () => {
        const done = await page.evaluate(runId => window.__liveDone.some(e => e.streamId === runId), mainRun.id);
        if (!done) return false;
        const saved = await page.evaluate(() => window.grokbot.loadState());
        return saved.bots.find(b => b.id === jarvisIds.brain).messages.some(m => m.role === 'bot' && m.runId === mainRun.id);
      }, 'real Jarvis final reply saved after exact done event', 10000);
    }
    const state = await page.evaluate(() => window.grokbot.loadState());
    const tasks = (await page.evaluate(() => window.grokbot.listTasks())).tasks.filter(t => t.delegatorBotId === jarvisIds.brain);
    const final = state.bots.find(b => b.id === jarvisIds.brain).messages.filter(m => m.role === 'bot').at(-1);
    const childRuns = tasks.map(t => audit.runs.find(r => r.taskId === t.id));
    const screens = await page.evaluate(() => window.grokbot.screenList());
    const workerScreenIds = expected.map(e => screens.find(s => s.botId === e.id)?.screenId);
    const pages = expected.map(e => app.windows().find(w => w.url() === e.url));
    const pageStates = await Promise.all(pages.map(p => p ? p.evaluate(() => ({ target: Number(document.querySelector('#target').dataset.count || 0), other: Number(document.querySelector('#other').dataset.count || 0), result: document.querySelector('#result').textContent })) : null));
    let isolated = false;
    if (pages.every(Boolean)) { await pages[0].evaluate(() => localStorage.setItem('owned-live-worker-isolation', 'alpha-only')); isolated = await pages[1].evaluate(() => localStorage.getItem('owned-live-worker-isolation')) === null; }
    diagnostics = await app.evaluate(() => globalThis.__openbotLiveDiagnostics);
    const ok = tasks.length === 2 && expected.every(e => {
      const t = tasks.find(t => t.botId === e.id), worker = state.bots.find(b => b.id === e.id);
      const run = t && audit.runs.find(r => r.taskId === t.id);
      const action = audit.actionTasks.find(a => a.id === run?.actionTaskId), budget = action?.remaining.find(r => r.screenBotId === e.id && r.type === 'click');
      const applied = action?.reservations.filter(r => r.type === 'click' && r.state === 'applied') || [];
      const approval = applied[0] && audit.events.find(a => a.type === 'approval' && a.decision === 'allowed' && a.approvalId === applied[0].approvalId);
      const result = applied[0] && audit.events.find(a => a.type === 'result' && a.reservationId === applied[0].id);
      return t && t.status === 'done' && t.mode === 'browser' && t.completionStatus === 'confirmed' && t.executorKind === 'api' && t.harness === e.harness && t.model === e.model &&
        t.dispatchSource === 'bot' && t.parentRunId === mainRun?.id && t.dispatchApprovalId &&
        phaseApprovals.some(a => a.id === t.dispatchApprovalId && a.botId === jarvisIds.brain && a.runId === mainRun.id && a.targetBotId === e.id && a.allow) &&
        worker.messages.some(m => m.taskId === t.id && m.taskResultSaved === true) && worker.memory.journal.some(j => j.taskId === t.id) &&
        run?.status === 'done' && run.model === e.model && run.engine === e.harness && run.completionStatus === 'confirmed' && run.sourceTaskId === t.id && t.actionTaskId === action?.id &&
        budget?.limit === 1 && budget.spent === 1 && budget.remaining === 0 && applied.length === 1 && approval?.botId === e.id && approval.taskId === t.id &&
        result?.botId === e.id && result.taskId === t.id && result.actionTaskId === action.id && result.screenId === applied[0].screenId &&
        diagnostics.some(d => d.workerBotId === e.id && d.imageHashes.length);
    }) && mainRun?.status === 'done' && final?.runId === mainRun.id && expected.every(e => final.text.includes(e.id + ':done:confirmed')) &&
      phaseApprovals.length === 6 && phaseApprovals.every(a => a.allow) && phaseProblems.length === 0 && isolated &&
      pageStates.every((s, index) => s && s.target === 1 && s.other === 0 && s.result === expected[index].marker) &&
      workerScreenIds.every(Boolean) && new Set(workerScreenIds).size === 2;
    workerComputerUse = { ok: !!ok, primaryBotId: jarvisIds.brain, mainRunId: mainRun?.id, targets: expected.map(({ id, model, harness }) => ({ id, model, harness })),
      tasks: tasks.map(({ id, botId, status, mode, completionStatus, model, harness, executorKind, parentRunId, dispatchApprovalId, actionTaskId }) =>
        ({ id, botId, status, mode, completionStatus, model, harness, executorKind, parentRunId, dispatchApprovalId, actionTaskId })),
      childRuns: childRuns.filter(Boolean).map(({ id, botId, model, status, engine, engineVersion, completionStatus }) => ({ id, botId, model, status, engine, engineVersion, completionStatus })),
      pageStates, workerScreenIds, isolated, approvals: phaseApprovals, phaseProblems,
      mainContainsBothWorkers: !!final?.text.includes(jarvisIds.alpha) && !!final?.text.includes(jarvisIds.beta),
      mainReportsVerifiedStates: expected.every(e => !!final?.text.includes(e.id + ':done:confirmed')) };
    record('jarvis', 'real primary delegates two independent API browser workers, each receives real images and clicks once, host verifies both before the final summary', ok, workerComputerUse);
  }
  await page.screenshot({ path: path.join(output, 'live-providers-desktop.png') });
  diagnostics = await app.evaluate(() => globalThis.__openbotLiveDiagnostics);
  nonStreamModelRequests = await app.evaluate(() => globalThis.__openbotLiveModelRequests);
})().catch(e => { console.error(clean(e.stack || e.message)); results.push({ test: 'acceptance harness', ok: false, error: clean(e.message) }); process.exitCode = 1; })
  .finally(async () => {
    // Keep request counts and genuine frame diagnostics on setup/model errors,
    // while the owning main process still exists. Never infer a lost count.
    if (app) {
      try {
        const observed = await app.evaluate(() => ({ diagnostics: globalThis.__openbotLiveDiagnostics || [],
          nonStream: globalThis.__openbotLiveModelRequests ?? null, stream: globalThis.__openbotLiveStreamRequests ?? null }));
        diagnostics = observed.diagnostics; nonStreamModelRequests = observed.nonStream; streamModelRequests = observed.stream;
      } catch (error) { diagnosticReadError = clean(error.message); }
    }
    if (app) await app.close().catch(() => {});
    server.close();
    const receipt = { version: testedBuild && testedBuild.version || null, expectedSourceVersion: require('../package.json').version, testedBuild,
      agentDriver, realProviders: !setupOnly, phase, setupOnly, maxModelRequests: nonStreamCap + streamCap,
      conservativePriorPhaseUpperBound: workerPhase && !setupOnly ? 24 : 0,
      nonStreamModelRequests, streamModelRequests, diagnosticReadError, setupValidation, workerComputerUse, generatedAt: new Date().toISOString(), diagnostics,
      results, passed: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length };
    fs.writeFileSync(path.join(output, 'live-providers-receipt.json'), JSON.stringify(receipt, null, 2));
    fs.rmSync(dir, { recursive: true, force: true });
    if (receipt.failed) process.exitCode = 1;
  });
