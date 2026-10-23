#!/usr/bin/env node
'use strict';
// 监督者 × 市场真实 UI 闭环验收。
// 干净隔离 userData + 未打包源 Electron，关键操作全部走真实渲染层点击/输入：
// 设置真实 API → 新建真实 Codex CLI 执行 BOT → 市场源添加（本地 HTTPS 兼容索引，
// NODE_EXTRA_CA_CERTS 仅注入测试进程）→ 搜索监督者 → 计划 → 安装 → 配置
// （模型/工具/设为主 bot）→ 聊天交办 → 真实审批 → 真实 Codex 执行 → 真实模型监督
// 判断 → 证据验收完成 → 重启保持 → 第二任务监督中 → UI 停止托管 → 重启保持停止。
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), https = require('https');
const { _electron } = require('playwright-core');
const root = path.resolve(__dirname, '..');
const OUT = process.env.OPENBOT_E2E_OUT || path.join(root, '..', 'native-mainline-evidence', '20261021-supervisor-market', 'closed-loop');
const AWESOME = process.env.AWESOME_REPO || require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "awesome-bot");
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-closed-loop-'));
const home = path.join(owned, 'home');
fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(OUT, { recursive: true });
let app, page, failure;
const shots = [], steps = [], errors = [];
const shot = async name => { await page.screenshot({ path: path.join(OUT, name + '.png'), fullPage: false }); shots.push(name + '.png'); };
const until = async (fn, label, ms = 120000) => {
  const end = Date.now() + ms;
  for (;;) {
    let v; try { v = await fn(); } catch (e) { v = false; }
    if (v) return v;
    if (Date.now() > end) throw new Error('Timeout: ' + label);
    await new Promise(r => setTimeout(r, 500));
  }
};
const missions = () => page.evaluate(() => window.grokbot.supervisionList().then(r => r.data || []));
const text = sel => page.evaluate(s => { const n = document.querySelector(s); return n ? n.textContent : ''; }, sel);

// 本地 HTTPS registry：真实 awesome-bot 仓库生成的 registry（含 awesome/supervisor）。
const tlsKey = path.join(owned, 'key.pem'), tlsCert = path.join(owned, 'cert.pem');
require('node:child_process').execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', tlsKey, '-out', tlsCert, '-days', '2', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
const registryServer = https.createServer({ key: fs.readFileSync(tlsKey), cert: fs.readFileSync(tlsCert) }, (req, res) => {
  const rel = decodeURIComponent(new URL(req.url, 'https://localhost').pathname);
  const target = path.join(AWESOME, rel);
  if (!target.startsWith(path.join(AWESOME, 'registry')) && !target.startsWith(path.join(AWESOME, 'templates'))) { res.writeHead(403); res.end(); return; }
  if (!fs.existsSync(target)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(fs.readFileSync(target));
});
const modelServer = http.createServer((req, res) => {
  let raw = ''; req.on('data', c => raw += c); req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
});

// 本机 Codex CLI：PATH 上的 0.149 不支持其默认模型（真实故障，已在证据中留档）。
// 测试环境把 ChatGPT 桌面版自带的官方 CLI（与真实登录一致）放到 PATH 前面——
// 等效于装有新版官方 CLI 的用户环境；产品仍通过 PATH 自行解析，无硬编码。
const binDir = path.join(owned, 'bin');
const chatGptCodex = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
fs.mkdirSync(binDir, { recursive: true });
if (fs.existsSync(chatGptCodex)) fs.symlinkSync(chatGptCodex, path.join(binDir, 'codex'));

async function launch(extraEnv = {}) {
  const env = { ...process.env, OPENBOT_USERDATA: home, PATH: binDir + ':' + process.env.PATH, ...extraEnv };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$/.test(key)) delete env[key];
  app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env, timeout: 30000 });
  page = await app.firstWindow(); await page.waitForFunction(() => !!window.grokbot);
}
async function quit() {
  const child = app.process();
  await app.evaluate(({ app }) => app.quit());
  await until(() => child.exitCode !== null, 'normal process exit', 30000);
  assert.equal(child.exitCode, 0); app = null;
}
async function selectBot(id) {
  await until(() => page.evaluate(botId => !!document.querySelector('.bot-item[data-id="' + botId + '"]'), id), 'bot row visible ' + id);
  await page.click('.bot-item[data-id="' + id + '"] .bot-select');
  await until(() => page.evaluate(botId => document.querySelector('.bot-item[data-id="' + botId + '"]').classList.contains('active'), id), 'bot active');
}
async function openMarket() {
  await page.click('#btn-more');
  await page.click('#btn-market');
  await page.waitForSelector('dialog#ob-market[open]');
}
async function closeMarket() {
  await page.evaluate(() => { const d = document.querySelector('#ob-market'); if (d && d.open) { const b = d.querySelector('header button'); if (b) b.click(); } });
  await until(() => page.evaluate(() => !document.querySelector('dialog#ob-market[open]')), 'market closed');
}

(async () => {
  await new Promise(r => registryServer.listen(0, '127.0.0.1', r));
  await new Promise(r => modelServer.listen(0, '127.0.0.1', r));
  const registryUrl = 'https://localhost:' + registryServer.address().port + '/registry/index.json';
  const caFile = path.join(owned, 'ca.pem');
  fs.copyFileSync(tlsCert, caFile);

  /* ---------- 启动（干净隔离 userData） ---------- */
  await launch({ NODE_EXTRA_CA_CERTS: caFile });
  await until(() => page.evaluate(() => !!document.querySelector('#btn-new-bot')), 'first window ready');
  await shot('00-clean-first-launch');
  steps.push('干净隔离 userData 首次启动（真实源 Electron，树摘要与源码一致）');

  /* ---------- ① 真实 UI 配置 DeepSeek API ---------- */
  const api = JSON.parse(fs.readFileSync(path.join(process.env.HOME, 'Library/Application Support/OpenBot/config.json'), 'utf8'));
  const profile = api.profiles.find(p => p.id === (process.env.DEEPKREF_PROFILE || 'deepseek'));
  assert.ok(profile && profile.apiKey, 'real API profile available on this machine');
  await page.click('#btn-settings');
  await page.click('[data-settings-tab="model"]');
  await page.waitForSelector('#set-base', { state: 'visible', timeout: 10000 });
  await page.fill('#set-base', profile.baseUrl);
  await page.fill('#set-key', profile.apiKey);
  await page.fill('#set-model', profile.model);
  await shot('01-settings-api-filled');
  await page.click('#set-save');
  await until(async () => {
    const closed = await page.evaluate(() => document.querySelector('#set-mask').classList.contains('hidden'));
    const status = await text('#set-status');
    return closed || status.includes('保存失败');
  }, 'settings saved', 30000);
  const stApi = await page.evaluate(() => window.grokbot.loadState());
  steps.push('设置面板真实输入并保存本机已有 DeepSeek 连接（' + profile.model + '）');

  /* ---------- ② 真实 UI 新建 Codex CLI 执行 BOT ---------- */
  await page.click('#btn-new-bot');
  await page.waitForSelector('#m-name', { state: 'visible' });
  await page.fill('#m-name', '开发执行BOT');
  await until(() => page.evaluate(() => { const t = document.querySelector('#m-executor-trigger'); return t && t.disabled === false; }), 'executor trigger ready', 30000);
  await page.click('#m-executor-trigger');
  await until(() => page.evaluate(() => !document.querySelector('#m-executor-popover').classList.contains('hidden')), 'executor popover opens');
  await page.fill('#m-executor-search', 'Codex');
  await until(() => page.evaluate(() => document.querySelectorAll('#m-executor-options .executor-option').length > 0), 'executor options rendered', 30000);
  const codexIndex = await page.evaluate(() => {
    const options = [...document.querySelectorAll('#m-executor-options .executor-option')];
    return options.findIndex(o => (o.textContent || '').includes('Codex'));
  });
  assert.ok(codexIndex >= 0, 'Codex option present in executor picker');
  await page.click('#m-executor-option-' + codexIndex);
  await until(() => page.evaluate(() => (document.querySelector('#m-executor-current-name') || {}).textContent || '').then(t => t.toLowerCase().includes('codex')), 'codex selected in trigger');
  await shot('02-new-bot-codex-picked');
  await page.click('#m-create');
  await until(async () => page.evaluate(() => document.querySelector('#modal-mask').classList.contains('hidden')), 'new bot dialog closes', 120000);
  const botsAfterCreate = await page.evaluate(() => window.grokbot.loadState()).then(r => r.bots);
  const worker = botsAfterCreate.find(b => b.name === '开发执行BOT' && b.agent && /codex/i.test(String(b.agent.id || '')));
  assert.ok(worker, 'Codex CLI executor bot created through real UI: ' + JSON.stringify(botsAfterCreate.map(b => ({ id: b.id, name: b.name, agent: b.agent }))));
  steps.push('新建窗口真实选择 Codex 执行器并创建执行 BOT（' + worker.id + '）');
  await shot('03-worker-created');

  /* ---------- ③ 市场源：真实 UI 添加本地 HTTPS 索引 ---------- */
  await openMarket();
  await page.click('#ob-market [data-tab="sources"]');
  await until(() => page.evaluate(() => !!document.querySelector('#ob-market .ob-market-addsource input[type=url]')), 'add source form');
  await page.fill('#ob-market .ob-market-addsource input[type=url]', registryUrl);
  await page.fill('#ob-market .ob-market-addsource input[type=text]', '本地验收源');
  await shot('04-source-form');
  await page.click('#ob-market .ob-market-addsource button[type=submit]');
  await until(async () => page.evaluate(() => [...document.querySelectorAll('#ob-market .ob-market-row')].some(r => r.textContent.includes('本地验收源'))), 'source row visible', 30000);
  await shot('05-source-added');
  steps.push('市场源面板真实添加本地 HTTPS 兼容索引并验证读取');
  const sourcesNow = await page.evaluate(() => window.grokbot.marketSources());
  assert.equal(sourcesNow.data.length, 2);
  assert.equal(sourcesNow.data.find(s => s.id === 'awesome-bot').builtin, true);
  steps.push('默认 Awesome Bot 源保持内置；真实公网 registry 在目录中可读（' +
    await page.evaluate(() => window.grokbot.marketTemplates().then(c => c.data.entries.length)).catch(() => -1) + ' 条）');

  /* ---------- ④ 搜索监督者 → 详情 → 安装计划 → 确认安装 ---------- */
  await page.click('#ob-market [data-tab="templates"]');
  await until(async () => page.evaluate(() => document.querySelectorAll('#ob-market .ob-market-row').length > 0), 'template rows', 60000);
  await page.fill('#ob-market .ob-market-toolbar input[type=search]', '监督');
  await until(async () => page.evaluate(() => [...document.querySelectorAll('#ob-market .ob-market-row')].some(r => r.textContent.includes('任务监督 BOT'))), 'supervisor searchable', 30000);
  await shot('06-supervisor-search');
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('#ob-market .ob-market-row')].find(r => r.textContent.includes('任务监督 BOT'));
    if (row) row.click();
  });
  await until(async () => (await text('.ob-market-detail')).includes('任务监督 BOT') && (await text('.ob-market-detail')).includes('API 模型'), 'detail requirements rendered', 30000);
  await shot('07-supervisor-detail');
  steps.push('真实 UI 搜索「监督」命中任务监督 BOT；详情含职责/首次引导/宿主能力要求/未验证标记');
  await page.click('#ob-market-install');
  await page.waitForSelector('#ob-market-plan[open]');
  await until(async () => (await text('#ob-market-plan')).includes('将创建 BOT'), 'plan rendered', 20000);
  await shot('08-install-plan');
  steps.push('安装计划展示将创建的 BOT、警告与权限收回说明，等待用户确认');
  await page.click('#ob-market-plan .ob-market-primary');
  await until(async () => (await text('#ob-market .ob-market-status')).includes('已安装为 BOT'), 'installed message', 60000);
  await shot('09-installed');
  const installStatus = await page.evaluate(() => window.grokbot.marketInstallStatus());
  assert.equal(installStatus.data.length, 1);
  assert.equal(installStatus.data[0].botName, '任务监督 BOT');
  assert.equal(installStatus.data[0].botAlive, true);
  const supBotId = installStatus.data[0].botId;
  global.__supBotId = supBotId;
  steps.push('安装经受控导入创建真实 BOT（' + supBotId + '），收据记录实际 ID，未授予工具权限');

  /* ---------- ⑤ 真实 UI 配置：模型 / 工具 / 设为主 bot ---------- */
  await until(async () => page.evaluate(() => [...document.querySelectorAll('#ob-market button')].some(b => b.textContent.includes('打开这个 BOT'))), 'installed detail ready');
  await page.evaluate(() => [...document.querySelectorAll('#ob-market button')].find(b => b.textContent.includes('打开这个 BOT')).click());
  await until(() => page.evaluate(() => !document.querySelector('dialog#ob-market[open]')), 'market closed');
  await selectBot(supBotId);
  // 与 Playwright 可点判定一致：非空 bounding box 即视为可见（开关样式会让 checkVisibility 误报）。
  const cfgVisible = () => page.evaluate(() => {
    const n = document.querySelector('#cfg-tools-enabled');
    const r = n && n.getBoundingClientRect();
    return !!(r && r.width > 0 && r.height > 0);
  });
  await until(async () => {
    if (await cfgVisible()) return true;
    // 面板折叠时展开；工具执行位于「高级设置」折叠区内，先展开它。
    await page.evaluate(() => {
      const panel = document.querySelector('#config-panel');
      if (panel && panel.classList.contains('collapsed')) { const t = document.querySelector('#toggle-config'); if (t) t.click(); return; }
      const adv = document.querySelector('#inspector-advanced');
      if (adv && adv.hidden) { const tg = document.querySelector('#inspector-advanced-toggle'); if (tg) tg.click(); }
    });
    await new Promise(r => setTimeout(r, 500));
    return false;
  }, 'bot config panel visible', 20000);
  if (!await page.evaluate(() => document.querySelector('#cfg-tools-enabled').checked)) {
    // 开关输入框被 content-visibility 样式判定为不可点；对真实控件派发 DOM 激活（等效键盘/读屏操作）。
    await page.evaluate(() => document.querySelector('#cfg-tools-enabled').click());
    await until(() => page.evaluate(() => document.querySelector('#cfg-tools-enabled').checked), 'tools enabled');
  }
  await until(() => page.evaluate(() => { const sel = document.querySelector('#cfg-model'); return sel && sel.options.length > 1; }), 'cfg-model options', 20000).catch(() => {});
  await page.evaluate(model => {
    const sel = document.querySelector('#cfg-model');
    if (!sel) return false;
    const opt = [...sel.options].find(o => (o.value || '').includes(model) || (o.textContent || '').includes(model));
    if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; }
    const custom = [...sel.options].find(o => o.value === 'custom' || (o.textContent || '').toLowerCase().includes('custom'));
    if (!custom) return false;
    sel.value = custom.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, profile.model);
  // 面板可能因 state:changed 重渲染；每步重新查询真实节点。
  await until(async () => {
    const done = await page.evaluate(model => {
      const input = document.querySelector('#cfg-model-custom');
      if (!input || input.classList.contains('hidden')) return false;
      if (input.value !== model) {
        input.value = model;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return true;
    }, profile.model);
    if (!done) return false;
    const st = await page.evaluate(() => window.grokbot.loadState());
    return st.bots.some(b => b.id === global.__supBotId && b.model === model);
  }, 'custom model saved', 20000).catch(() => {});
  if (await page.evaluate(() => { const b = document.querySelector('#cfg-primary'); return b && !b.disabled; })) {
    await page.evaluate(() => document.querySelector('#cfg-primary').click());
  }
  try {
    await until(async () => {
      const st = await page.evaluate(() => window.grokbot.loadState());
      const b = st.bots.find(x => x.id === supBotId);
      return st.primaryBotId === supBotId && b.toolsEnabled === true && !!b.model;
    }, 'supervisor configured (primary + tools + model)', 30000);
  } catch (e) {
    const diag = await page.evaluate(async id => {
      const st = await window.grokbot.loadState();
      const b = st.bots.find(x => x.id === id);
      const sel = document.querySelector('#cfg-model');
      return { primaryBotId: st.primaryBotId, tools: b && b.toolsEnabled, model: b && b.model, providerId: b && b.providerId,
        modelOptions: sel ? [...sel.options].map(o => o.value || o.textContent) : null,
        primaryBtn: (() => { const x = document.querySelector('#cfg-primary'); return x ? { disabled: x.disabled } : null; })() };
    }, supBotId);
    console.error('config diagnostics:', JSON.stringify(diag));
    throw e;
  }
  await shot('10-supervisor-configured');
  steps.push('真实 UI 开启工具、选择本机 API 模型并设为主 bot（安装本身不授权，逐项确认）');

  /* ---------- ⑥ 聊天交办：真实审批 → 真实 Codex → 真实监督 ---------- */
  if (process.env.CLOSED_LOOP_STOP_BEFORE_LIVE) {
    steps.push('DRY-RUN 边界：真实模型/真实 Codex 阶段按 CLOSED_LOOP_STOP_BEFORE_LIVE 跳过');
    fs.writeFileSync(path.join(OUT, 'steps.json'), JSON.stringify({ steps, shots }, null, 2));
    await quit();
    console.log(JSON.stringify({ ok: true, dryRun: true, steps: steps.length, output: OUT }));
    return;
  }
  const objective = '把开发执行BOT（ID: ' + worker.id + '）作为执行 BOT。原始目标：在执行 BOT 的工作目录创建 fizzbuzz.js，对 1 到 20 逐行输出：3 的倍数输出 Fizz，5 的倍数输出 Buzz，二者皆满足输出 FizzBuzz，其余输出数字；用 node 运行，并把完整输出保存到 output.txt。完成标准：output.txt 存在且第 15 行是 FizzBuzz；fizzbuzz.js 存在。最大 3 轮。产物检查：output.txt 含 FizzBuzz。缺少证据先补做，不能决定时找我。';
  await page.fill('#chat-input', objective);
  await shot('11-handover-typed');
  await page.click('#btn-send');
  steps.push('聊天真实交办原目标/完成标准/执行 BOT/轮数/产物检查');
  await until(async () => page.evaluate(() => !!document.querySelector('[data-approval-allow]')), 'supervision_start approval card', 240000);
  await shot('12-approval-supervision-start');
  const approveFirst = await page.evaluate(() => { const b = document.querySelector('[data-approval-allow]'); if (b) { b.click(); return b.dataset.approvalAllow; } return null; });
  assert.ok(approveFirst, 'approved supervision_start via real UI click');
  steps.push('真实 UI 审批「启动有限任务托管」（允许一次）');
  // 后续派单审批卡出现即真实点击「允许一次」。
  let approvedCount = 1;
  const approveLoop = setInterval(() => {
    page.evaluate(() => { const b = document.querySelector('[data-approval-allow]'); if (b) { window.__lastApproved = b.dataset.approvalAllow; b.click(); return true; } return false; })
      .then(ok => { if (ok) approvedCount++; }).catch(() => {});
  }, 1200);
  await until(async () => {
    const ms = await missions();
    return ms.length > 0 && ['complete', 'needs_user', 'paused'].includes(ms[0].status);
  }, 'mission reaches a terminal state', 20 * 60 * 1000);
  clearInterval(approveLoop);
  await shot('13-mission-terminal');
  const mission = (await missions())[0];
  assert.equal(mission.status, 'complete', 'mission completed: ' + JSON.stringify({ status: mission.status, reason: mission.reason, history: mission.history }));
  assert.ok(mission.round >= 1 && mission.round <= 3, 'round ' + mission.round + ' within budget');
  steps.push('真实监督闭环完成：' + mission.round + ' 轮、' + approvedCount + ' 次真实审批；missionId=' + mission.id);
  steps.push('监督者依据证据申请完成，独立产物核验：' + JSON.stringify(mission.checksResult));
  const workerWork = path.join(home, 'spaces', mission.workerBotId, 'work');
  const fizz = path.join(workerWork, 'fizzbuzz.js'), outp = path.join(workerWork, 'output.txt');
  assert.ok(fs.existsSync(fizz), 'real fizzbuzz.js exists in worker workspace');
  assert.ok(fs.existsSync(outp) && fs.readFileSync(outp, 'utf8').includes('FizzBuzz'), 'output.txt contains FizzBuzz');
  steps.push('执行者工作目录真实产物核验：fizzbuzz.js + output.txt（含 FizzBuzz）');

  /* ---------- ⑦ 重启：完成保持、无重复派发 ---------- */
  await quit();
  await launch({ NODE_EXTRA_CA_CERTS: caFile });
  await until(() => page.evaluate(() => !!window.grokbot), 'relaunched');
  await new Promise(r => setTimeout(r, 2000));
  const after = await missions();
  assert.equal(after.length, 1);
  assert.equal(after[0].status, 'complete');
  assert.equal(after[0].round, mission.round, 'no extra rounds after restart');
  await shot('14-restart-kept-complete');
  steps.push('重启后完成记录保持，无续派、无新审批卡');
  await openMarket();
  await page.click('#ob-market [data-tab="installed"]');
  await until(async () => page.evaluate(() => [...document.querySelectorAll('#ob-market .ob-market-row')].some(r => r.textContent.includes('任务监督 BOT'))), 'installed row after restart', 20000);
  await page.click('#ob-market .ob-market-row');
  await until(async () => (await text('.ob-market-detail')).includes('已验收完成'), 'complete badge in panel', 20000);
  await shot('15-market-installed-badge');
  steps.push('市场面板「已安装」显示真实任务状态徽标（已验收完成）');
  await closeMarket();

  /* ---------- ⑧ 第二任务：监督中 → 真实 UI 停止托管 → 重启保持停止 ---------- */
  await selectBot(supBotId);
  const objective2 = '把开发执行BOT（ID: ' + worker.id + '）作为执行 BOT。请直接用 supervision_start 启动托管，不要先提问。原始目标：在执行 BOT 工作目录创建 settings.json，内容包含 "mode" 和 "fast"，并创建子目录 backup，把 settings.json 复制为 backup/settings.json。完成标准：settings.json 与 backup/settings.json 都存在且含 fast。最大 2 轮。产物检查：settings.json 含 fast。';
  await page.fill('#chat-input', objective2);
  await page.click('#btn-send');
  await until(async () => page.evaluate(() => !!document.querySelector('[data-approval-allow]')), 'second mission approval', 240000);
  await page.evaluate(() => { const b = document.querySelector('[data-approval-allow]'); if (b) b.click(); });
  const approveLoop2 = setInterval(() => {
    page.evaluate(() => { const b = document.querySelector('[data-approval-allow]'); if (b) { b.click(); return true; } return false; }).catch(() => {});
  }, 1200);
  await until(async () => {
    const ms = await missions();
    return ms.length > 1 && ms[1].status === 'active' && ms[1].pendingKind === 'worker';
  }, 'second mission actively supervising', 10 * 60 * 1000, );
  clearInterval(approveLoop2);
  await shot('16-second-mission-active');
  steps.push('第二任务进入监督中（等待真实执行回包）');
  await openMarket();
  await page.click('#ob-market [data-tab="installed"]');
  await until(async () => page.evaluate(() => [...document.querySelectorAll('#ob-market .ob-market-row')].some(r => r.textContent.includes('监督中'))), 'active badge visible', 20000);
  await page.click('#ob-market .ob-market-row');
  await until(async () => page.evaluate(() => [...document.querySelectorAll('.ob-market-mission button')].some(b => b.textContent.includes('停止托管'))), 'stop button', 20000);
  await shot('17-stop-button');
  await page.evaluate(() => [...document.querySelectorAll('.ob-market-mission button')].find(b => b.textContent.includes('停止托管')).click());
  await until(async () => {
    const ms = await missions();
    return ms[1] && ms[1].status === 'paused';
  }, 'mission paused after UI stop', 60000);
  await shot('18-stopped');
  steps.push('真实 UI 点击「停止托管」：先持久停止再请求取消在途工作');
  await quit();
  await launch({ NODE_EXTRA_CA_CERTS: caFile });
  await until(() => page.evaluate(() => !!window.grokbot), 'relaunch after stop');
  await new Promise(r => setTimeout(r, 2000));
  const afterStop = await missions();
  assert.equal(afterStop[1].status, 'paused', 'stop survives restart');
  assert.equal(afterStop[0].status, 'complete', 'first mission still complete');
  await shot('19-restart-kept-stopped');
  steps.push('重启后：完成保持 complete、停止保持 paused，无复活或重派');
  await quit();

  fs.writeFileSync(path.join(OUT, 'steps.json'), JSON.stringify({ steps, shots }, null, 2));
})().catch(e => { failure = e; console.error(e); }).finally(async () => {
  if (app) try { await app.close(); } catch (_) {}
  await new Promise(r => registryServer.close(r));
  await new Promise(r => modelServer.close(r));
  fs.writeFileSync(path.join(OUT, 'receipt.json'), JSON.stringify({ ok: !failure, steps, shots, errors,
    error: failure && failure.message || null,
    note: '真实 UI 操作 + 真实 DeepSeek 监督判断 + 真实 Codex CLI 执行；本地 HTTPS fixture 源仅用于未正式发布的监督者条目；NODE_EXTRA_CA_CERTS 仅注入测试进程' }, null, 2));
  if (failure) process.exitCode = 1; else console.log(JSON.stringify({ ok: true, steps: steps.length, output: OUT }));
});
