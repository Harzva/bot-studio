#!/usr/bin/env node
'use strict';
// 市场面板视觉验收截图：中文浅色/深色、980×720 与 390 窄宽，真实源 Electron + 隔离资料。
// 预置：本地 HTTPS 源 + 已安装监督者（复用 closed-loop 的安装路径语义，走真实 IPC）。
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), https = require('https');
const { _electron } = require('playwright-core');
const root = path.resolve(__dirname, '..');
const OUT = process.env.OPENBOT_E2E_OUT || path.join(root, '..', 'native-mainline-evidence', '20261021-supervisor-market', 'visual');
const AWESOME = process.env.AWESOME_REPO || require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "awesome-bot");
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-visual-'));
const home = path.join(owned, 'home');
fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(OUT, { recursive: true });
let app, page, failure;
const shots = [];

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

async function launch(env) {
  app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env, timeout: 30000 });
  page = await app.firstWindow(); await page.waitForFunction(() => !!window.grokbot);
  await page.setViewportSize({ width: 980, height: 720 });
}
async function quit() { const c = app.process(); await app.evaluate(({ app }) => app.quit()); await new Promise(r => { const t = setInterval(() => { if (c.exitCode !== null) { clearInterval(t); r(); } }, 200); }); app = null; }
const shot = async name => { await page.screenshot({ path: path.join(OUT, name + '.png') }); shots.push(name + '.png'); };

(async () => {
  await new Promise(r => registryServer.listen(0, '127.0.0.1', r));
  await new Promise(r => modelServer.listen(0, '127.0.0.1', r));
  const registryUrl = 'https://localhost:' + registryServer.address().port + '/registry/index.json';
  const caFile = path.join(owned, 'ca.pem');
  fs.copyFileSync(tlsCert, caFile);
  const baseEnv = { ...process.env, OPENBOT_USERDATA: home, NODE_EXTRA_CA_CERTS: caFile };
  delete baseEnv.NODE_OPTIONS; delete baseEnv.ELECTRON_RUN_AS_NODE;

  // 预置：添加源 + 安装监督者（真实 IPC 语义，与用户操作一致）。
  await launch(baseEnv);
  await page.evaluate(async url => {
    const add = await window.grokbot.marketAddSource({ url, label: '本地验收源' });
    if (!add.ok) throw new Error(add.message);
    const plan = await window.grokbot.marketPlanTemplate({ entryId: 'awesome/supervisor' });
    if (!plan.ok) throw new Error((plan.errors || []).join(';'));
    const installed = await window.grokbot.marketInstallTemplate({ entryId: 'awesome/supervisor' });
    if (!installed.ok) throw new Error(installed.message);
    return installed.data.botId;
  }, registryUrl);
  await quit();

  for (const theme of ['light', 'dark']) {
    // 与既有 e2e 相同的机制：emulateMedia 驱动渲染层 prefers-color-scheme。
    await launch({ ...baseEnv });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.waitForTimeout(400);
    await page.waitForFunction(() => !!window.grokbot);
    await page.click('#btn-more'); await page.click('#btn-market');
    await page.waitForSelector('dialog#ob-market[open]');
    await page.waitForFunction(() => document.querySelectorAll('#ob-market .ob-market-row').length > 0, null, { timeout: 60000 });
    await shot(theme + '-01-templates-980');
    await page.fill('#ob-market .ob-market-toolbar input[type=search]', '监督');
    await page.waitForTimeout(300);
    await page.evaluate(() => { const row = [...document.querySelectorAll('#ob-market .ob-market-row')].find(r => r.textContent.includes('任务监督 BOT')); if (row) row.click(); });
    await page.waitForTimeout(1200);
    await shot(theme + '-02-supervisor-detail-980');
    await page.click('#ob-market [data-tab="installed"]');
    await page.waitForTimeout(600);
    await shot(theme + '-03-installed-980');
    // 390 窄宽
    await page.setViewportSize({ width: 390, height: 720 });
    await page.click('#ob-market [data-tab="templates"]');
    await page.fill('#ob-market .ob-market-toolbar input[type=search]', '监督');
    await page.waitForTimeout(400);
    await shot(theme + '-04-narrow-390');
    await page.setViewportSize({ width: 980, height: 720 });
    // 安装计划对话框
    await page.fill('#ob-market .ob-market-toolbar input[type=search]', '');
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('#ob-market .ob-market-row')].find(r => r.textContent.includes('云'));
      if (row) row.click();
    });
    await page.waitForTimeout(800);
    await page.evaluate(() => { const b = document.querySelector('#ob-market-install'); if (b) b.click(); });
    await page.waitForSelector('#ob-market-plan[open]', { timeout: 30000 });
    await page.waitForTimeout(400);
    await shot(theme + '-05-plan-dialog');
    await page.keyboard.press('Escape');
    await quit();
  }
  console.log(JSON.stringify({ ok: true, shots, output: OUT }));
})().catch(e => { failure = e; console.error(e); process.exitCode = 1; }).finally(async () => {
  if (app) try { await app.close(); } catch (_) {}
  await new Promise(r => registryServer.close(r));
  await new Promise(r => modelServer.close(r));
  fs.writeFileSync(path.join(OUT, 'receipt.json'), JSON.stringify({ ok: !failure, shots, error: failure && failure.message || null }, null, 2));
});
