#!/usr/bin/env node
'use strict';
// Real Electron windows and IPC, with a deterministic local model provider.
// No account, external website or paid model is used.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { _electron } = require('playwright-core');
const { fingerprint } = require('../scripts/build-manifest');
const root = path.resolve(__dirname, '..');
const expectedPackage = require('../package.json');
const executable = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const alphaName = '环环 · Alpha';
const output = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cu-evidence-'));
fs.mkdirSync(output, { recursive: true });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cu-user-'));
let app, origin, gated, scopeGated, counts = {}, requests = [], firstFrame = '', managedBot, managedTask, manualTask, actualBuild;
const results = [];
const record = (name, ok) => { assert(ok, name); results.push({ name, ok: true }); console.log('PASS | ' + name); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, label, timeout = 18000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return; await sleep(80); }
  throw new Error('Timeout: ' + label);
}
const call = (name, args) => ({ id: 'call_' + Math.random().toString(36).slice(2), type: 'function', function: { name, arguments: JSON.stringify(args) } });
function reply(res, calls, text) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ model: 'fixture-vision', choices: [{ message: { role: 'assistant', content: text || null, ...(calls ? { tool_calls: calls } : {}) }, finish_reason: calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }));
}
async function inspectBuild(sourceIdentity) {
  const actual = await app.evaluate(({ app }) => {
    const load = process.mainModule ? process.mainModule.require.bind(process.mainModule) : process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path'), crypto = load('crypto'), files = {};
    const hash = value => crypto.createHash('sha256').update(value).digest('hex');
    const visit = name => {
      const file = path.join(app.getAppPath(), name);
      if (fs.statSync(file).isDirectory()) fs.readdirSync(file).sort().forEach(child => visit(name + '/' + child));
      else files[name] = hash(fs.readFileSync(file));
    };
    ['main.js', 'preload.js', 'LICENSE', 'THIRD_PARTY_LICENSES.txt', 'src', 'renderer'].forEach(visit);
    const buildFile = path.join(app.getAppPath(), 'build-info.json');
    const build = fs.existsSync(buildFile) ? JSON.parse(fs.readFileSync(buildFile, 'utf8')) : null;
    const pkg = load(app.getAppPath() + '/package.json');
    return { version: app.getVersion(), packaged: app.isPackaged, appPath: app.getAppPath(), userData: app.getPath('userData'),
      executablePath: process.execPath, runtimeSha256: hash(JSON.stringify(files)),
      packageIdentity: { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies },
      buildInfoVersion: build && build.version || null, embeddedSourceSha256: build && build.sourceSha256 || null };
  });
  assert.equal(actual.version, expectedPackage.version, 'actual runtime version must match the current source package');
  assert.equal(actual.userData, dir, 'the native test must use only its isolated owned userData');
  assert.deepEqual(actual.packageIdentity, { name: expectedPackage.name, version: expectedPackage.version,
    main: expectedPackage.main, dependencies: expectedPackage.dependencies });
  const runtimeFiles = Object.fromEntries(Object.entries(sourceIdentity.files).filter(([name]) => !['package.json', 'package-lock.json'].includes(name)));
  assert.equal(actual.runtimeSha256, crypto.createHash('sha256').update(JSON.stringify(runtimeFiles)).digest('hex'), 'actual runtime source must match this candidate');
  if (executable) {
    assert.equal(actual.packaged, true, 'OPENBOT_E2E_APP requires an actual packaged App');
    assert.equal(fs.realpathSync(actual.executablePath), fs.realpathSync(executable));
    assert.equal(actual.buildInfoVersion, expectedPackage.version);
    assert.equal(actual.embeddedSourceSha256, sourceIdentity.sourceSha256, 'packaged build fingerprint must match current source');
  } else {
    assert.equal(actual.packaged, false);
    assert.equal(path.resolve(actual.appPath), root);
  }
  return { ...actual, sourceSha256: sourceIdentity.sourceSha256, candidateSource: !actual.packaged,
    versionMeaning: actual.packaged ? 'Actual packaged App ' + actual.version + '; runtime source fingerprint verified' :
      'Candidate source package ' + actual.version + '; unpackaged Electron acceptance only; no claim about the previously delivered App' };
}
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    const name = req.url === '/beta' ? 'Beta' : 'Alpha';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>' + name + ' 工作屏幕</title><body style="font:20px system-ui;background:#f4f5f7;color:#15171c"><h1 style="margin:24px">' + name + ' 本地验收</h1>' +
      '<button id="counter" style="position:absolute;left:60px;top:80px;width:180px;height:50px" onclick="this.textContent=++window.count">0</button>' +
      '<input id="note" aria-label="人工交接内容" style="position:absolute;left:60px;top:160px;width:300px;height:40px"><script>window.count=0</script></body>');
    return;
  }
  try {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); const model = body.model;
    const healthPrompt = body.messages.find(m => m.role === 'user')?.content;
    if (typeof healthPrompt === 'string' && healthPrompt.startsWith('连接自检') && /OB_HEALTH_[a-f0-9]{12}/.test(healthPrompt)) {
      assert.equal((body.tools || []).length, 0, 'health probe cannot expose tools');
      return reply(res, null, healthPrompt.match(/OB_HEALTH_[a-f0-9]{12}/)[0]);
    }
    const n = counts[model] = (counts[model] || 0) + 1;
    const frames = body.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'image_url') : []);
    requests.push({ model, step: n, images: frames.length, tools: (body.tools || []).length });
    if (model === 'fixture-a') {
      if (n === 1) return reply(res, [call('screen_open', { botId: 'alpha', url: origin + '/alpha' })]);
      if (n === 2) { firstFrame = frames.at(-1)?.image_url?.url || ''; gated = res; return; }
      if (n === 3) {
        assert(frames.length && frames.at(-1).image_url.url !== firstFrame, 'fresh hand-back image');
        assert(body.messages.some(m => Array.isArray(m.content) && m.content.some(c => c.type === 'text' && c.text.includes('控制权已变化'))));
        // Different coordinates on the same button isolate the per-screen
        // observation gate from the separately tested exact-repeat limit.
        return reply(res, [call('screen_click', { botId: 'alpha', x: 150, y: 105 }), call('screen_click', { botId: 'alpha', x: 151, y: 105 })]);
      }
      return reply(res, null, 'Alpha 完成：根据交还后的新画面继续工作。');
    }
    if (model === 'fixture-b') {
      if (n === 1) return reply(res, [call('screen_open', { botId: 'beta', url: origin + '/beta' })]);
      if (n === 2) { assert(frames.length, 'image block present'); return reply(res, [call('screen_click', { botId: 'beta', x: 150, y: 105 }), call('screen_click', { botId: 'beta', x: 150, y: 105 })]); }
      return reply(res, null, 'Beta 完成：独立屏幕点击一次。');
    }
    if (model === 'fixture-deny') {
      if (n <= 2) return reply(res, [call('screen_open', { botId: 'denied', url: origin + '/alpha' })]);
      return reply(res, null, '用户拒绝，未打开网页。');
    }
    if (model === 'fixture-manage') {
      const last = body.messages.filter(m => m.role === 'tool').at(-1);
      const data = last ? JSON.parse(last.content).data : null;
      if (last && !JSON.parse(last.content).ok) throw new Error('管理工具失败：' + JSON.parse(last.content).error);
      if (n === 1) return reply(res, [call('agents_list', {})]);
      if (n === 2) return reply(res, [call('bots_create', { name: '验收资料员', persona: '完成本地测试任务', agentId: 'fixture-worker', transport: 'cli' })]);
      if (n === 3) { managedBot = data.id; return reply(res, [call('tasks_dispatch', { botId: managedBot, title: '组织验收', instruction: '完成本地测试并回报结论' })]); }
      if (n === 4) { managedTask = data.id; return reply(res, [call('tasks_wait', { taskId: managedTask, timeoutMs: 10000 })]); }
      assert.equal(data.status, 'done'); assert(data.conclusion.includes('FIXTURE_TASK_FINISHED'));
      return reply(res, null, '已新建资料员、派单并读回结论：FIXTURE_TASK_FINISHED。');
    }
    if (model === 'fixture-scope') {
      if (n === 1) return reply(res, [call('screen_open', { botId: 'beta', url: origin + '/beta' })]);
      if (n === 2) { assert(frames.length, 'cross-bot screen observation'); scopeGated = res; return; }
      throw new Error('主角色撤销后，旧轮次不应再次请求模型或传入屏幕截图');
    }
    reply(res, null, '本地验收服务');
  } catch (e) { console.error('FIXTURE_PROVIDER_ERROR ' + e.message); res.writeHead(500); res.end(JSON.stringify({ error: { message: e.message } })); }
});

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r)); origin = 'http://127.0.0.1:' + server.address().port;
  const make = (id, model, name) => ({ id, name, model, toolsEnabled: true, persona: '本地集成验收', color: '#7aa2f7', avatar: id === 'alpha' ? 'orbit' : 'sprout',
    temperature: 0, messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, channels: {} });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ apiKey: 'fixture-key', baseUrl: origin + '/v1' }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify({ version: 3, primaryBotId: 'alpha', activeId: 'alpha', bots: [make('alpha', 'fixture-a', alphaName),
    make('beta', 'fixture-b', '芽芽 · Beta'), make('denied', 'fixture-deny', '权限验证')], shared: { files: [], skills: [] } }));
  const env = { ...process.env, OPENBOT_USERDATA: dir, OPENBOT_AGENT_ENGINE: 'pi' }; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const launch = () => _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 20000 });
  try {
    const sourceIdentity = fingerprint();
    app = await launch(); let page = await app.firstWindow(); await page.waitForSelector('.bot-item');
    actualBuild = await inspectBuild(sourceIdentity);
    const driver = (await page.evaluate(() => window.grokbot.info())).agentDriver;
    record('默认工具执行内核为固定版本 Pi Agent', driver.id === 'pi' && driver.version === require('../package.json').dependencies['@earendil-works/pi-agent-core']);
    await page.locator('#btn-settings').click();
    record('桌面聊天默认显示进度、隐藏工具细节', await page.locator('#set-show-progress').isChecked() && !await page.locator('#set-show-tool-details').isChecked());
    await page.locator('#set-close').click();
    const healthBefore = await page.evaluate(() => window.grokbot.runtimeHealth('alpha'));
    const health = await page.evaluate(() => window.grokbot.checkRuntimeHealth('alpha'));
    record('模型与Harness实际最小自检后才标为健康', healthBefore.health.status === 'unknown' && health.ok && health.health.status === 'healthy');
    await page.locator('.bot-item[data-id="beta"]').click();
    await page.locator('#btn-more').click();
    await page.locator('#toggle-config').click();
    await require('./ui-helpers').revealInspector(page, '#cfg-harness');
    await page.selectOption('#cfg-harness', 'legacy');
    await page.evaluate(() => {
      window.__cuEvents = []; window.__approvals = [];
      window.grokbot.onToolApproval(r => { window.__approvals.push(r); window.grokbot.toolApprove({ id: r.id, allow: r.botId !== 'denied' }); });
      window.grokbot.onToolEvent(e => window.__cuEvents.push(e));
    });
    const chat = async id => {
      await page.locator('.bot-item[data-id="' + id + '"]').click();
      await page.locator('#chat-input').fill('完成本地页面点击验收');
      await page.locator('#btn-send').click();
    };
    await chat('alpha'); await chat('beta');
    await until(() => !!gated, 'Alpha image observation');
    record('模型收到真实截图的图像内容块和工具目录', firstFrame.startsWith('data:image/') && firstFrame.length > 5000 && requests.every(r => r.tools > 0));
    const take = await page.evaluate(() => window.grokbot.screenControl('alpha', 'takeover')); assert(take.ok);
    reply(gated, [call('screen_click', { botId: 'alpha', x: 150, y: 105 })]); gated = null;
    await until(() => page.evaluate(() => window.__cuEvents.some(e => e.botId === 'alpha' && e.type === 'paused')), 'Alpha paused');
    await until(() => page.evaluate(async () => (await window.grokbot.auditList()).runs.some(r => r.botId === 'beta' && r.status === 'done')), 'Beta completed while Alpha paused');
    const aPage = app.windows().find(p => p.url().includes('/alpha'));
    const bPage = app.windows().find(p => p.url().includes('/beta'));
    assert(aPage && bPage);
    record('接管废弃旧AI点击，同时另一Bot继续完成', await aPage.locator('#counter').innerText() === '0' && await bPage.locator('#counter').innerText() === '1' && counts['fixture-a'] === 2);
    await aPage.evaluate(() => localStorage.setItem('isolation', 'alpha-only'));
    record('真实Chromium分区的登录存储互不串台', await bPage.evaluate(() => localStorage.getItem('isolation')) === null);
    assert((await page.evaluate(() => window.grokbot.screenShow('alpha', true))).ok);
    await aPage.locator('#note').fill('人工接管后的新内容'); await aPage.locator('#counter').click();
    assert((await page.evaluate(() => window.grokbot.screenControl('alpha', 'release'))).ok);
    await until(() => page.evaluate(async () => (await window.grokbot.auditList()).runs.some(r => r.botId === 'alpha' && r.status === 'done')), 'Alpha handback completed');
    record('交还后重新观察，再执行新决定，未重放旧动作', await aPage.locator('#counter').innerText() === '2' && await aPage.locator('#note').inputValue() === '人工接管后的新内容');
    await chat('denied');
    await until(() => page.evaluate(async () => (await window.grokbot.auditList()).runs.some(r => r.botId === 'denied' && r.status === 'done')), 'denial completed');
    const list = await page.evaluate(() => window.grokbot.screenList());
    record('拒绝后不执行副作用，也不重复弹授权', !list.some(s => s.botId === 'denied') && await page.evaluate(() => window.__approvals.filter(a => a.botId === 'denied').length) === 1);
    const audit = await page.evaluate(() => window.grokbot.auditList({ limit: 200 }));
    record('两个Bot分别使用Pi与OpenBot循环，模型与内核不串台', audit.runs.some(r => r.botId === 'alpha' && r.engine === 'pi') && audit.runs.some(r => r.botId === 'beta' && r.engine === 'legacy'));
    record('Pi与原有循环均拦截同批重复输入，第二次不请求授权或执行', ['alpha','beta'].every(id => audit.events.some(e => e.botId === id && e.code === 'OBSERVATION_REQUIRED')) &&
      await page.evaluate(() => window.__approvals.filter(a => a.botId === 'beta' && a.name === 'screen_click').length) === 1);
    record('授权与拒绝已持久化，真实多步token累计', audit.events.some(e => e.decision === 'denied') && audit.usage.total_tokens >= 200 && audit.usage.cost === null);
    // A test-only execution adapter is injected into this isolated process.
    // It writes one fixture file; it never invokes a model or a real account.
    const fake = path.join(dir, 'fixture-worker');
    fs.writeFileSync(fake, '#!/usr/bin/env node\nif(process.argv.includes("--version")){console.log("fixture 1.0")}else{process.stdin.resume();process.stdin.on("end",()=>{require("fs").writeFileSync("fixture-result.txt","FIXTURE_TASK_FINISHED");console.log("## 结论\\nFIXTURE_TASK_FINISHED")})}\n', { mode: 0o700 });
    await app.evaluate(({ app }, fake) => {
      const load = process.mainModule ? process.mainModule.require.bind(process.mainModule) : process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
      const catalog = load(app.getAppPath() + '/src/agents').CATALOG;
      catalog.splice(0, catalog.length, { id: 'fixture-worker', name: '本机测试执行器', bin: fake, cli: { args: [], stdin: true } });
    }, fake);
    await page.locator('.bot-item[data-id="alpha"]').click();
    await page.locator('#cfg-model-custom').fill('fixture-manage'); await sleep(500);
    await chat('alpha');
    await until(() => page.evaluate(async () => (await window.grokbot.auditList()).runs.some(r => r.model === 'fixture-manage' && r.status === 'done')), 'one-message delegation', 30000);
    const managed = await page.evaluate(id => window.grokbot.listTasks(id), managedBot);
    const managedState = await page.evaluate(() => window.grokbot.loadState());
    record('一句话新建Bot、启动真实本机测试进程并读回结论', managed.tasks.some(t => t.id === managedTask && t.status === 'done') && managedState.bots.some(b => b.id === managedBot && b.messages.some(m => m.kind === 'task')));
    const delegationAudit = await page.evaluate(() => window.grokbot.auditList({ limit: 200 }));
    const parentRun = delegationAudit.runs.find(r => r.model === 'fixture-manage' && r.status === 'done');
    const parentTask = delegationAudit.actionTasks.find(t => t.id === parentRun.actionTaskId);
    const childTask = managed.tasks.find(t => t.id === managedTask);
    assert.equal(childTask.dispatchSource, 'bot'); assert.equal(childTask.delegatorBotId, 'alpha');
    assert.equal(childTask.delegatorBotName, alphaName);
    const childRun = delegationAudit.runs.find(r => r.taskId === childTask.id);
    const dispatchApproval = delegationAudit.events.find(e => e.type === 'approval' && e.name === 'tasks_dispatch' &&
      e.decision === 'allowed' && e.approvalId === childTask.dispatchApprovalId);
    assert(parentTask && childRun && dispatchApproval, 'child execution must retain its parent task and actual dispatch approval');
    for (const record of [childTask, childRun]) {
      assert.equal(record.parentRunId, parentRun.id); assert.equal(record.parentTaskId, parentTask.id);
      assert.equal(record.dispatchApprovalId, dispatchApproval.approvalId); assert.equal(record.hostId, parentRun.hostId);
      assert(!Object.hasOwn(record, 'screenDriverId'), 'a CLI child must not invent a Chromium screen association');
    }
    assert.equal(childRun.id, childTask.runId); assert.equal(childRun.botId, managedBot); assert.equal(childRun.status, 'done');
    assert.equal(childRun.engine, 'fixture-worker:cli'); assert.equal(dispatchApproval.runId, parentRun.id);
    assert.equal(dispatchApproval.taskId, parentTask.id); assert.equal(dispatchApproval.actionTaskId, parentTask.id);
    record('原生CLI子任务可追溯父任务和派单批准，未虚构浏览器屏幕归属', true);

    // Exercise the human dispatch path through the actual task modal using
    // the same owned CLI adapter. Selecting its receiver does not change primary.
    const manualTitle = '手动派单来源验收';
    const countsBeforeManual = { ...counts };
    await page.locator('.bot-item[data-id="' + managedBot + '"]').click();
    await page.locator('#btn-more').click(); await page.locator('#btn-task').click();
    await page.locator('#task-agent option[value="fixture-worker"]').waitFor({ state: 'attached' });
    await page.selectOption('#task-agent', 'fixture-worker');
    await page.locator('#task-title').fill(manualTitle);
    await page.locator('#task-instruction').fill('完成本地手动派单测试并回报真实执行结论');
    await page.locator('#task-start').click();
    await page.locator('#task-mask').waitFor({ state: 'hidden' });
    await until(async () => {
      const listed = await page.evaluate(id => window.grokbot.listTasks(id), managedBot);
      manualTask = listed.tasks.find(task => task.title === manualTitle && task.status === 'done');
      return !!manualTask;
    }, 'manual UI dispatch result', 30000);
    assert.equal(manualTask.dispatchSource, 'user'); assert.equal(manualTask.botId, managedBot);
    assert(manualTask.preview.includes('FIXTURE_TASK_FINISHED'));
    const manualAudit = await page.evaluate(() => window.grokbot.auditList({ limit: 200 }));
    const manualRun = manualAudit.runs.find(run => run.taskId === manualTask.id);
    assert(manualRun && manualRun.status === 'done' && manualRun.engine === 'fixture-worker:cli');
    assert.equal(manualRun.id, manualTask.runId);
    for (const key of ['delegatorBotId', 'delegatorBotName', 'parentRunId', 'parentTaskId', 'dispatchApprovalId']) {
      assert(!Object.hasOwn(manualTask, key), 'manual UI dispatch must not invent ' + key);
      assert(!Object.hasOwn(manualRun, key), 'manual UI execution must not invent ' + key);
    }
    assert.deepEqual(counts, countsBeforeManual, 'manual owned CLI dispatch does not request a model');
    assert.equal((await page.evaluate(() => window.grokbot.loadState())).primaryBotId, 'alpha');
    record('手动UI派单真实执行并记录你为来源，不继承Bot父轮次或派单批准', true);
    await page.locator('.bot-item[data-id="alpha"]').click();

    const graphEvidence = [];
    let canonicalGraph;
    const graphSnapshot = () => page.evaluate(async () => {
      const probe = window.__nativeBotGraphProbe;
      if (!probe || !probe.calls || !probe.latest) throw new Error('The native graph did not call buildBotGraph');
      const state = await window.grokbot.loadState();
      const canvas = document.querySelector('.delegation-graph-canvas');
      if (!canvas) throw new Error('The native Bot graph canvas is missing');
      const avatars = window.OpenBotAvatars;
      if (!avatars || typeof avatars.markup !== 'function') throw new Error('OpenBotAvatars is unavailable in the native renderer');
      const nodes = Array.from(canvas.querySelectorAll('[data-graph-node]')).map(element => {
        const botId = element.getAttribute('data-graph-bot') || '';
        const bot = state.bots.find(candidate => candidate.id === botId);
        const avatar = element.querySelector('.ob-avatar');
        const sidebar = Array.from(document.querySelectorAll('.bot-item[data-id]')).find(candidate => candidate.dataset.id === botId);
        const sidebarAvatar = sidebar && sidebar.querySelector('.ob-avatar');
        const accent = avatar && avatar.style.getPropertyValue('--ob-accent').trim() || '';
        const sidebarAccent = sidebarAvatar && sidebarAvatar.style.getPropertyValue('--ob-accent').trim() || '';
        const effectiveAvatar = bot ? avatars.normalize(bot.avatar || avatars.defaultForId(bot.id)) : '';
        const expected = document.createElement('div');
        if (bot) expected.innerHTML = avatars.markup(effectiveAvatar, sidebarAccent, { size: 'list' });
        const svg = avatar && avatar.querySelector('svg');
        const sidebarSvg = sidebarAvatar && sidebarAvatar.querySelector('svg');
        const expectedSvg = expected.querySelector('svg');
        return { id: element.dataset.graphNode, botId, avatarId: avatar && avatar.dataset.avatar || '', accent,
          svg: svg && svg.outerHTML || '', sidebarAvatarId: sidebarAvatar && sidebarAvatar.dataset.avatar || '', sidebarAccent,
          sidebarSvg: sidebarSvg && sidebarSvg.outerHTML || '', expectedAvatarId: effectiveAvatar,
          expectedSvg: expectedSvg && expectedSvg.outerHTML || '' };
      });
      const relations = Array.from(canvas.querySelectorAll('[data-graph-relation]')).map(element => {
        const arrow = element.matches('path[marker-end]') ? element : element.querySelector('path[marker-end]');
        const svgArrow = !!(arrow && arrow.namespaceURI === 'http://www.w3.org/2000/svg' && typeof arrow.getTotalLength === 'function');
        const markerEnd = arrow && arrow.getAttribute('marker-end') || '';
        const markerId = markerEnd.replace(/^url\(["']?#/, '').replace(/["']?\)$/, '');
        return { id: element.dataset.graphRelation, sourceId: element.dataset.graphSource, targetId: element.dataset.graphTarget,
          known: element.dataset.edgeKnown, svgArrow, length: svgArrow ? arrow.getTotalLength() : 0, markerEnd,
          markerPresent: svgArrow && Array.from(canvas.querySelectorAll('marker[id]')).some(marker => marker.id === markerId &&
            marker.namespaceURI === 'http://www.w3.org/2000/svg' && marker.ownerSVGElement === arrow.ownerSVGElement),
          path: arrow && arrow.getAttribute('d') || '' };
      });
      return { api: 'buildBotGraph', calls: probe.calls, input: probe.latest.input, projection: probe.latest.projection,
        primaryBotId: state.primaryBotId, bots: state.bots.map(bot => ({ id: bot.id, name: bot.name, avatar: bot.avatar,
          effectiveAvatar: avatars.normalize(bot.avatar || avatars.defaultForId(bot.id)), color: bot.color })),
        dom: { nodes, relations, canvasTaskCount: canvas.querySelectorAll('[data-graph-task]').length } };
    });
    const inspectGraph = async screenshots => {
      const countsBeforeGraph = { ...counts };
      // Observe the new API being used by the actual native renderer. The
      // acceptance does not build a separate fixture graph and inspect itself.
      await page.evaluate(() => {
        const api = window.OpenBotDelegationGraph;
        if (!api || typeof api.buildBotGraph !== 'function') throw new Error('The tested runtime must expose buildBotGraph');
        const probe = window.__nativeBotGraphProbe = { calls: 0, latest: null, original: api.buildBotGraph };
        api.buildBotGraph = function (input) {
          const projection = probe.original.apply(this, arguments);
          probe.calls++;
          probe.latest = JSON.parse(JSON.stringify({ input: { bots: input.bots.map(bot => ({ id: bot.id, avatar: bot.avatar, color: bot.color })),
            taskIds: input.tasks.map(task => task.id), runIds: input.runs.map(run => run.id), maxTasks: input.maxTasks }, projection }));
          return projection;
        };
      });
      await page.locator('#btn-organize').click();
      await page.locator('[data-org-tab="tasks"]').click();
      await page.locator('[data-task-view="list"]').click();
      await page.locator('.org-task-row[data-task-id="' + childTask.id + '"]').waitFor();
      await page.locator('[data-task-view="graph"]').click();
      await until(() => page.evaluate(() => window.__nativeBotGraphProbe.calls > 0), 'native renderer buildBotGraph call');
      await page.locator('[data-graph-bot="' + managedBot + '"]').waitFor();
      await until(() => page.evaluate(() => !!document.querySelector('.delegation-graph-canvas path[marker-end]')), 'native Bot relation arrows');
      const snapshot = await graphSnapshot();
      const projection = snapshot.projection;
      assert.equal(snapshot.input.maxTasks, 60, 'the native renderer uses the bounded public projection');
      assert(snapshot.input.taskIds.includes(childTask.id) && snapshot.input.taskIds.includes(manualTask.id));
      assert(snapshot.input.runIds.includes(childRun.id) && snapshot.input.runIds.includes(manualRun.id));
      assert(projection.nodes.every(node => ['bot', 'user', 'unknown'].includes(node.kind)), 'tasks never become graph vertices');
      assert.equal(new Set(projection.nodes.map(node => node.id)).size, projection.nodes.length, 'entity projection node identities are unique');
      assert.equal(new Set(snapshot.dom.nodes.map(node => node.id)).size, snapshot.dom.nodes.length, 'the native canvas has one node per entity');
      assert.deepEqual(snapshot.dom.nodes.map(node => node.id).sort(), projection.nodes.map(node => node.id).sort());
      assert.equal(snapshot.dom.canvasTaskCount, 0, 'task detail rows are outside the Bot graph canvas');
      const botNodes = projection.nodes.filter(node => node.kind === 'bot');
      assert.equal(new Set(botNodes.map(node => node.botId)).size, botNodes.length, 'a Bot is shared by incoming and outgoing relations');
      for (const node of botNodes) {
        assert.equal(node.id, 'bot:' + encodeURIComponent(node.botId));
        const dom = snapshot.dom.nodes.find(candidate => candidate.id === node.id);
        assert.equal(dom.botId, node.botId);
        const bot = snapshot.bots.find(candidate => candidate.id === node.botId);
        if (bot) {
          const inputBot = snapshot.input.bots.find(candidate => candidate.id === bot.id);
          assert(inputBot, 'the native graph uses the real current Bot');
          assert.equal(inputBot.avatar, bot.effectiveAvatar); assert.equal(inputBot.color, bot.color);
          assert.equal(node.avatar, bot.effectiveAvatar);
          assert.equal(node.color, typeof bot.color === 'string' && /^#[0-9a-f]{6}$/i.test(bot.color) ? bot.color : null);
          assert.equal(node.missing, false);
          assert(dom.svg, 'the current Bot renders its actual OpenBotAvatars SVG');
          assert.equal(dom.avatarId, dom.expectedAvatarId); assert.equal(dom.avatarId, dom.sidebarAvatarId);
          assert.equal(dom.svg, dom.expectedSvg); assert.equal(dom.svg, dom.sidebarSvg);
          assert.equal(dom.accent, dom.sidebarAccent, 'graph and sidebar apply the same real Bot color rules');
        } else {
          assert.equal(node.missing, true); assert.equal(node.avatar, ''); assert.equal(node.color, null);
          assert.equal(dom.avatarId, '', 'a historic missing Bot must not receive an invented current avatar');
        }
      }
      assert.equal(botNodes.filter(node => node.botId === managedBot).length, 1, 'both real dispatched tasks share one receiver Bot icon');
      assert.deepEqual(snapshot.dom.relations.map(edge => edge.id).sort(), projection.edges.map(edge => edge.id).sort());
      for (const edge of projection.edges) {
        const dom = snapshot.dom.relations.find(candidate => candidate.id === edge.id);
        assert.equal(dom.sourceId, edge.source); assert.equal(dom.targetId, edge.target);
        assert.equal(dom.known, String(edge.known));
        assert(projection.nodes.some(node => node.id === edge.source) && projection.nodes.some(node => node.id === edge.target));
        assert(edge.taskCount > 0 && edge.taskCount === edge.taskIds.length);
        assert(dom.svgArrow && dom.length > 0 && dom.path && dom.markerEnd.startsWith('url(') && dom.markerPresent,
          'the direct relation is an actual SVG path with a defined marker in the same SVG');
      }
      const canonical = {
        bots: botNodes.map(node => {
          const dom = snapshot.dom.nodes.find(candidate => candidate.id === node.id);
          return { id: node.botId, nodeId: node.id, avatar: node.avatar, color: node.color,
            avatarId: dom.avatarId, accent: dom.accent, missing: node.missing };
        }).sort((a, b) => a.id.localeCompare(b.id)),
        relations: projection.edges.map(edge => ({ sourceId: edge.source, targetId: edge.target, known: edge.known,
          taskIds: edge.taskIds.slice().sort() })).sort((a, b) => (a.sourceId + '>' + a.targetId).localeCompare(b.sourceId + '>' + b.targetId))
      };
      if (canonicalGraph) assert.deepEqual(canonical, canonicalGraph, 'primary switch and cold restart preserve Bot icons and exact directed relationships');
      else canonicalGraph = canonical;
      const evidence = [];
      for (const [task, sourceId, sourceName] of [[childTask, 'bot:alpha', alphaName], [manualTask, 'source:user', '你']]) {
        const targetId = 'bot:' + encodeURIComponent(managedBot);
        const projectedTask = projection.tasks.find(candidate => candidate.taskId === task.id);
        assert(projectedTask, 'the real completed task is available as public relation detail');
        assert.equal(projectedTask.sourceNodeId, sourceId); assert.equal(projectedTask.targetNodeId, targetId);
        const relation = projection.edges.find(edge => edge.source === sourceId && edge.target === targetId && edge.taskIds.includes(task.id));
        assert(relation && relation.known, 'the recorded source directly connects to the actual receiving Bot');
        await page.locator('[data-graph-bot="' + managedBot + '"]').click();
        const receiver = projection.nodes.find(node => node.id === targetId);
        await until(async () => await page.locator('[data-graph-task]').count() === receiver.taskIds.length, 'receiver Bot related tasks');
        const relationElement = page.locator('[data-graph-relation="' + relation.id + '"]');
        await relationElement.scrollIntoViewIfNeeded();
        const point = await relationElement.evaluate(element => {
          const arrow = element.matches('path[marker-end]') ? element : element.querySelector('path[marker-end]');
          const point = arrow.getPointAtLength(arrow.getTotalLength() * 0.37).matrixTransform(arrow.getScreenCTM());
          return { x: point.x, y: point.y };
        });
        await page.mouse.click(point.x, point.y);
        await until(async () => await page.locator('[data-graph-task]').count() === relation.taskIds.length, 'actual SVG arrow selects its related tasks');
        const taskRow = page.locator('[data-graph-task="' + task.id + '"]');
        await taskRow.waitFor();
        assert((await taskRow.innerText()).includes(task.title));
        await taskRow.click();
        const detail = await page.locator('#delegation-task-detail').innerText();
        assert(detail.includes(task.title) && detail.includes(sourceName) && detail.includes('验收资料员') && detail.includes('FIXTURE_TASK_FINISHED'));
        await page.locator('#delegation-task-detail [data-graph-open="' + managedBot + '"]').waitFor();
        evidence.push({ taskId: task.id, relationId: relation.id, sourceId, targetId, sourceName,
          actualSvgArrowClicked: true, relatedTaskCount: relation.taskIds.length, detail });
      }
      assert.equal(projection.edges.filter(edge => edge.source === 'bot:beta').length, 0, 'current primary does not become a dispatch source');
      if (screenshots) {
        await page.screenshot({ path: path.join(output, 'bot-icon-graph-native.png') });
        const window = await app.browserWindow(page);
        const originalBounds = await window.evaluate(win => win.getBounds());
        try {
          // 980 is the real application's supported native minimum width.
          await window.evaluate(win => win.setBounds({ width: 980, height: 820 }));
          await until(() => page.evaluate(() => innerWidth <= 1000), 'native graph narrow width');
          await page.locator('[data-graph-task="' + manualTask.id + '"]').click();
          await page.screenshot({ path: path.join(output, 'bot-icon-graph-native-narrow.png') });
        } finally { await window.evaluate((win, bounds) => win.setBounds(bounds), originalBounds); }
      }
      await page.locator('#delegation-task-detail [data-graph-open="' + managedBot + '"]').click();
      await page.locator('#org-drawer').waitFor({ state: 'hidden' });
      assert(await page.locator('.bot-item[data-id="' + managedBot + '"]').evaluate(element => element.classList.contains('active')));
      assert((await page.locator('#messages').innerText()).includes('FIXTURE_TASK_FINISHED'));
      // Close the reopened drawer explicitly before the pre-existing controls.
      await page.locator('#btn-organize').click(); await page.locator('#org-close').click();
      await page.locator('.bot-item[data-id="alpha"]').click();
      await page.evaluate(() => { window.OpenBotDelegationGraph.buildBotGraph = window.__nativeBotGraphProbe.original; delete window.__nativeBotGraphProbe; });
      assert.deepEqual(counts, countsBeforeGraph, 'read-only graph and opening an existing session make no model requests');
      graphEvidence.push({ api: snapshot.api, nativeBuildCalls: snapshot.calls, primaryBotId: snapshot.primaryBotId,
        canonical, details: evidence });
    };
    await inspectGraph(true);
    record('原生委派图显示Alpha与人与真实接收Bot和结果，详情及窄窗口可用且只读', true);
    record('原生画布每个Bot只有一个头像节点，真实来源之间直接连有向SVG箭头且无任务节点', true);
    record('原生图头像来自真实Bot状态，与OpenBotAvatars实际SVG及侧栏头像颜色一致', true);
    // Alpha may inspect Beta only while Alpha is the primary Bot. Revoke that
    // role while its loop is paused on Beta's human takeover, then hand back.
    await page.locator('#cfg-model-custom').fill('fixture-scope'); await sleep(500);
    await chat('alpha');
    await until(() => !!scopeGated, 'cross-bot scope observation');
    const scopeRun = (await page.evaluate(() => window.grokbot.auditList({ limit: 200 }))).runs.find(r => r.model === 'fixture-scope');
    assert(scopeRun);
    const betaCountBeforeRevocation = await bPage.locator('#counter').innerText();
    assert((await page.evaluate(() => window.grokbot.screenControl('beta', 'takeover'))).ok);
    reply(scopeGated, [call('screen_click', { botId: 'beta', x: 150, y: 105 })]); scopeGated = null;
    await until(() => page.evaluate(runId => window.__cuEvents.some(e => e.runId === runId && e.type === 'paused' && e.screenBotId === 'beta'), scopeRun.id), 'cross-bot run paused');
    assert((await page.evaluate(() => window.grokbot.primarySet('beta'))).ok);
    await until(() => page.evaluate(async runId => (await window.grokbot.auditList({ limit: 200 })).runs.some(r => r.id === runId && ['canceled', 'failed'].includes(r.status)), scopeRun.id), 'revoked primary run stopped');
    assert((await page.evaluate(() => window.grokbot.screenControl('beta', 'release'))).ok);
    await sleep(500);
    const scopeAfterHandback = (await page.evaluate(() => window.grokbot.auditList({ limit: 200 }))).runs.find(r => r.id === scopeRun.id);
    record('撤销主角色立即停止跨Bot屏幕任务，交还后不再读图或点击',
      ['canceled', 'failed'].includes(scopeAfterHandback.status) && counts['fixture-scope'] === 2 &&
      await bPage.locator('#counter').innerText() === betaCountBeforeRevocation &&
      (await page.evaluate(() => window.grokbot.loadState())).primaryBotId === 'beta');
    await page.screenshot({ path: path.join(output, 'computer-use-desktop.png') });
    await page.locator('#btn-settings').click();
    await page.locator('#set-show-progress').uncheck();
    await page.locator('#set-show-tool-details').check();
    await page.locator('#set-close').click();
    await until(() => page.evaluate(async () => { const s = await window.grokbot.loadState(); return s.showProgress === false && s.showToolDetails === true; }), 'display preferences saved');
    const beforeRestart = await page.evaluate(async () => ({ audit: await window.grokbot.auditList({ limit: 200 }),
      tasks: (await window.grokbot.listTasks()).tasks, host: (await window.grokbot.info()).executionHost }));
    const beforeRestartCounts = { ...counts };
    // API tool runs and both genuine CLI dispatches keep exact persisted
    // identities; the acceptance does not depend on a fixed run count.
    const runIdsBeforeRestart = beforeRestart.audit.runs.map(r => r.id).sort();
    const actionTaskIdsBeforeRestart = beforeRestart.audit.actionTasks.map(t => t.id).sort();
    const dispatchedTaskIdsBeforeRestart = beforeRestart.tasks.map(t => t.id).sort();
    assert(runIdsBeforeRestart.includes(childRun.id), 'the actual CLI child is part of the preserved audit set');
    assert(runIdsBeforeRestart.includes(manualRun.id), 'the manual CLI execution is part of the preserved audit set');
    assert(dispatchedTaskIdsBeforeRestart.includes(childTask.id), 'the actual dispatched task is part of the preserved task set');
    assert(dispatchedTaskIdsBeforeRestart.includes(manualTask.id), 'the manual dispatched task is part of the preserved task set');
    assert.equal(beforeRestart.host.available, true);
    await app.close(); app = null;
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'bots.json')));
    record('最终工具结论持久化且每轮只保存一次', saved.bots.find(b => b.id === 'alpha').messages.filter(m => m.kind === 'tool-run' && m.text.includes('Alpha 完成')).length === 1);
    app = await launch(); page = await app.firstWindow(); await page.waitForSelector('.bot-item');
    assert.deepEqual(await inspectBuild(sourceIdentity), actualBuild, 'cold restart keeps the exact tested build identity');
    const restored = await page.evaluate(() => window.grokbot.auditList({ limit: 200 }));
    const reloaded = await page.evaluate(() => window.grokbot.loadState());
    const restoredTasks = await page.evaluate(async () => (await window.grokbot.listTasks()).tasks);
    assert.deepEqual(restored.runs.map(r => r.id).sort(), runIdsBeforeRestart, 'restart preserves every API and CLI run without adding or losing one');
    assert.deepEqual(restored.actionTasks.map(t => t.id).sort(), actionTaskIdsBeforeRestart, 'restart preserves the same action tasks');
    assert.deepEqual(restoredTasks.map(t => t.id).sort(), dispatchedTaskIdsBeforeRestart, 'restart preserves the same dispatched tasks');
    assert.deepEqual(counts, beforeRestartCounts, 'restart makes no additional model requests');
    const restoredChild = restoredTasks.find(task => task.id === childTask.id);
    const restoredManual = restoredTasks.find(task => task.id === manualTask.id);
    assert.equal(restoredChild.dispatchSource, 'bot'); assert.equal(restoredChild.delegatorBotId, 'alpha');
    assert.equal(restoredChild.delegatorBotName, alphaName); assert.equal(restoredChild.parentRunId, parentRun.id);
    assert.equal(restoredManual.dispatchSource, 'user');
    for (const key of ['delegatorBotId', 'delegatorBotName', 'parentRunId', 'parentTaskId', 'dispatchApprovalId']) assert(!Object.hasOwn(restoredManual, key));
    await inspectGraph(false);
    assert.deepEqual(counts, beforeRestartCounts, 'cold-start graph inspection makes no additional model requests');
    assert.equal((await page.evaluate(() => window.grokbot.loadState())).primaryBotId, 'beta');
    record('更换主Bot并冷启动后仍保留Alpha与手动来源，图关系未改写且不重跑模型', true);
    record('冷启动恢复主Bot、执行结论和审计，未自动重跑', reloaded.primaryBotId === 'beta' && counts['fixture-a'] === 4 && counts['fixture-scope'] === 2 && reloaded.bots.find(b => b.id === 'beta').harness === 'legacy');
    const restoredHost = await page.evaluate(async () => (await window.grokbot.info()).executionHost);
    record('冷启动保留同一本机执行身份与可用性，未重新生成主机归属',
      restoredHost.id === beforeRestart.host.id && restoredHost.available === beforeRestart.host.available &&
      restored.runs.every(run => run.hostId === beforeRestart.audit.runs.find(old => old.id === run.id).hostId));
    await page.locator('#btn-settings').click();
    record('显示偏好经真实IPC落盘并在冷启动后恢复', !await page.locator('#set-show-progress').isChecked() && await page.locator('#set-show-tool-details').isChecked());
    fs.writeFileSync(path.join(output, 'computer-use-receipt.json'), JSON.stringify({ ok: true, version: actualBuild.version,
      versionMeaning: actualBuild.versionMeaning, actualBuild, candidateSource: actualBuild.candidateSource, selectedExecutable: executable || null,
      sourceRoot: root, sourceSha256: actualBuild.sourceSha256,
      environment: 'real isolated ' + (actualBuild.packaged ? 'packaged App' : 'candidate source Electron') + '/Chromium with owned local model and CLI fixtures; no paid provider verification',
      delegationEvidence: { botTaskId: childTask.id, manualTaskId: manualTask.id, parentRunId: parentRun.id,
        parentTaskId: parentTask.id, graphReadOnly: true, nativeMinimumWidth: 980, graphs: graphEvidence },
      restartEvidence: { hostId: restoredHost.id, hostAvailable: restoredHost.available, runIds: runIdsBeforeRestart,
        actionTaskIds: actionTaskIdsBeforeRestart, dispatchedTaskIds: dispatchedTaskIdsBeforeRestart, modelCountsUnchanged: true }, results, requests }, null, 2));
    console.log(results.length + '/' + results.length + ' passed');
  } finally { if (app) await app.close().catch(() => {}); server.close(); }
})().catch(e => { console.error(e.stack); process.exitCode = 1; server.close(); });
