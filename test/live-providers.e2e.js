#!/usr/bin/env node
'use strict';
// Opt-in only: uses real provider quota. Credentials must live outside the repo.
// OPENBOT_LIVE_PROVIDERS_FILE is a private JSON array: id/name/baseUrl/apiKey/model.
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const assert = require('assert/strict');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const root = path.resolve(__dirname, '..');
const file = process.env.OPENBOT_LIVE_PROVIDERS_FILE;
if (!file) throw new Error('Set OPENBOT_LIVE_PROVIDERS_FILE to an external private credential file; this test spends real quota.');
assert(!fs.realpathSync(file).startsWith(root + path.sep), 'Real credentials must be stored outside the source repository');
const providers = JSON.parse(fs.readFileSync(file, 'utf8'));
assert.equal(providers.length, 2, 'This bounded acceptance expects exactly two providers');
if (process.env.OPENBOT_LIVE_ONLY) assert(providers.some(p => p.id === process.env.OPENBOT_LIVE_ONLY), 'OPENBOT_LIVE_ONLY must match a configured provider');
const output = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-live-evidence-'));
fs.mkdirSync(output, { recursive: true });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-live-user-'));
const nonce = 'OPENBOT_' + require('crypto').randomBytes(5).toString('hex').toUpperCase();
const results = [];
let app, origin, agentDriver, testedBuild = null, diagnostics = [];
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
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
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
  const executable = process.env.OPENBOT_E2E_APP;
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
  await app.evaluate(({ app, BrowserWindow }, { origin, output }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const gateway = load(app.getAppPath() + '/src/llm');
    const original = gateway.chatOnce;
    const fs = load('fs'), path = load('path'), crypto = load('crypto');
    globalThis.__openbotLiveDiagnostics = [];
    globalThis.__openbotLiveModelRequests = 0;
    gateway.chatOnce = async options => {
      // At most two probes + sixteen file turns + sixteen vision turns.
      // The two streaming chats below are separate fixed calls: 36 total max.
      if (++globalThis.__openbotLiveModelRequests > 34) throw new Error('Bounded live model request allowance exhausted');
      const fixture = BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === origin + '/vision');
      let observation;
      if (fixture) {
        const frames = options.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'image_url').map(c => c.image_url.url) : []);
        observation = { model: options.model, state: await fixture.webContents.executeJavaScript('({target:Number(document.querySelector("#target").dataset.count||0),result:document.querySelector("#result").textContent})'),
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
  }, { origin, output });
  const view = await page.evaluate(() => window.grokbot.getConfig());
  assert(providers.every(p => !JSON.stringify(view).includes(p.apiKey)), 'keys must not cross the renderer bridge');
  await page.evaluate(({ origin, nonce }) => {
    window.__liveEvents = []; window.__liveErrors = [];
    window.grokbot.onToolEvent(e => window.__liveEvents.push(e));
    window.grokbot.onError(e => window.__liveErrors.push(e));
    window.grokbot.onToolApproval(r => {
      const a = r.args || {};
      const allow = (r.name === 'files_write' && a.name === 'live-acceptance.txt' && a.content === nonce) ||
        (r.name === 'screen_open' && a.url === origin + '/vision') || r.name === 'screen_click';
      window.grokbot.toolApprove({ id: r.id, allow });
    });
  }, { origin, nonce });
  const send = async (id, text) => {
    await page.locator('.bot-item[data-id="' + id + '"]').click();
    await page.locator('#chat-input').fill(text); await page.locator('#btn-send').click();
  };
  for (let i = 0; i < providers.length; i++) {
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
    if (!await page.locator('#cfg-tools-enabled').isVisible()) {
      await page.locator('#btn-more').click();
      await page.locator('#toggle-config').click();
    }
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
  await page.screenshot({ path: path.join(output, 'live-providers-desktop.png') });
  diagnostics = await app.evaluate(() => globalThis.__openbotLiveDiagnostics);
})().catch(e => { console.error(clean(e.stack || e.message)); results.push({ test: 'acceptance harness', ok: false, error: clean(e.message) }); process.exitCode = 1; })
  .finally(async () => {
    if (app) await app.close().catch(() => {});
    server.close();
    const receipt = { version: testedBuild && testedBuild.version || null, expectedSourceVersion: require('../package.json').version, testedBuild,
      agentDriver, realProviders: true, maxModelRequests: 36, generatedAt: new Date().toISOString(), diagnostics,
      results, passed: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length };
    fs.writeFileSync(path.join(output, 'live-providers-receipt.json'), JSON.stringify(receipt, null, 2));
    fs.rmSync(dir, { recursive: true, force: true });
    if (receipt.failed) process.exitCode = 1;
  });
