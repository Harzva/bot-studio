#!/usr/bin/env node
'use strict';
// 打包产物验收：从构建出的 OpenBot.app（packaged=true）启动，隔离 userData，
// 真实 UI 打开市场面板并走关键链路：默认源读取、本地 HTTPS 源添加、监督者安装、
// 收据与防重复。证明「源码 = 构建产物 = 实际运行实例」。
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), https = require('https');
const { _electron } = require('playwright-core');
const OUT = process.env.OPENBOT_E2E_OUT || path.join(__dirname, '..', '..', 'native-mainline-evidence', '20261021-supervisor-market', 'packaged');
const AWESOME = process.env.AWESOME_REPO || require('node:path').resolve(__dirname, '../../awesome-bot');
let APP = process.env.OPENBOT_PACKAGED_APP || fs.readFileSync(path.join(__dirname, '..', 'dist', '.last-app-path'), 'utf8').trim();
if (!APP.endsWith('OpenBot.app')) APP = path.join(APP, 'OpenBot.app');
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-packaged-'));
const home = path.join(owned, 'home');
fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(OUT, { recursive: true });
let app, page, failure;
const checks = [], shots = [];
const until = async (fn, label, ms = 60000) => { const end = Date.now() + ms; for (;;) { let v; try { v = await fn(); } catch (e) { v = false; } if (v) return v; if (Date.now() > end) throw new Error('Timeout: ' + label); await new Promise(r => setTimeout(r, 400)); } };
const shot = async n => { await page.screenshot({ path: path.join(OUT, n + '.png') }); shots.push(n + '.png'); };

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

(async () => {
  await new Promise(r => registryServer.listen(0, '127.0.0.1', r));
  await new Promise(r => modelServer.listen(0, '127.0.0.1', r));
  const registryUrl = 'https://localhost:' + registryServer.address().port + '/registry/index.json';
  const caFile = path.join(owned, 'ca.pem');
  fs.copyFileSync(tlsCert, caFile);
  const env = { ...process.env, OPENBOT_USERDATA: home, NODE_EXTRA_CA_CERTS: caFile };
  delete env.NODE_OPTIONS; delete env.ELECTRON_RUN_AS_NODE;
  assert.ok(fs.existsSync(APP + '/Contents/MacOS/OpenBot'), 'built app exists: ' + APP);
  app = await _electron.launch({ executablePath: APP + '/Contents/MacOS/OpenBot', args: [], cwd: path.dirname(APP), env, timeout: 30000 });
  page = await app.firstWindow(); await page.waitForFunction(() => !!window.grokbot);
  const info = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, version: app.getVersion(), home: app.getPath('userData') }));
  assert.equal(info.packaged, true); assert.equal(info.version, '0.10.24'); assert.equal(info.home, home);
  checks.push('打包 App 真实启动（packaged=true, v' + info.version + '，隔离 userData）');
  await shot('01-packaged-first-launch');

  await page.click('#btn-more'); await page.click('#btn-market');
  await page.waitForSelector('dialog#ob-market[open]');
  await page.waitForFunction(() => document.querySelectorAll('#ob-market .ob-market-row').length > 0, null, { timeout: 60000 });
  const count = await page.evaluate(() => document.querySelectorAll('#ob-market .ob-market-row').length);
  checks.push('打包 App 真实读取默认 Awesome Bot registry（' + count + ' 条）');
  await shot('02-packaged-templates');

  await page.click('#ob-market [data-tab="sources"]');
  await page.fill('#ob-market .ob-market-addsource input[type=url]', registryUrl);
  await page.fill('#ob-market .ob-market-addsource input[type=text]', '打包验收源');
  await page.click('#ob-market .ob-market-addsource button[type=submit]');
  await until(() => page.evaluate(() => [...document.querySelectorAll('#ob-market .ob-market-row')].some(r => r.textContent.includes('打包验收源'))), 'fixture source added', 30000);
  checks.push('打包 App 添加本地 HTTPS 兼容索引并验证');

  await page.click('#ob-market [data-tab="templates"]');
  await page.fill('#ob-market .ob-market-toolbar input[type=search]', '监督');
  await until(() => page.evaluate(() => [...document.querySelectorAll('#ob-market .ob-market-row')].some(r => r.textContent.includes('任务监督 BOT'))), 'supervisor listed', 30000);
  await page.evaluate(() => { const row = [...document.querySelectorAll('#ob-market .ob-market-row')].find(r => r.textContent.includes('任务监督 BOT')); if (row) row.click(); });
  await until(() => page.evaluate(() => (document.querySelector('.ob-market-detail') || {}).textContent || '').then(t => t.includes('API 模型')), 'detail rendered', 30000);
  await page.click('#ob-market-install');
  await page.waitForSelector('#ob-market-plan[open]');
  await shot('03-packaged-plan');
  await page.click('#ob-market-plan .ob-market-primary');
  await until(() => page.evaluate(() => (document.querySelector('#ob-market .ob-market-status') || {}).textContent || '').then(t => t.includes('已安装为 BOT')), 'installed', 60000);
  const status = await page.evaluate(() => window.grokbot.marketInstallStatus());
  assert.equal(status.data[0].botName, '任务监督 BOT');
  assert.equal(status.data[0].botAlive, true);
  const again = await page.evaluate(() => window.grokbot.marketInstallTemplate({ entryId: 'awesome/supervisor' }));
  assert.equal(again.data.alreadyInstalled, true);
  checks.push('打包 App 安装监督者为真实 BOT（' + status.data[0].botId + '）且重复安装幂等');
  await shot('04-packaged-installed');

  const child = app.process();
  await app.evaluate(({ app }) => app.quit());
  await until(() => child.exitCode !== null, 'packaged app normal exit', 30000);
  assert.equal(child.exitCode, 0);
  checks.push('打包 App 正常退出（exit 0）');
  fs.writeFileSync(path.join(OUT, 'receipt.json'), JSON.stringify({ ok: true, app: APP, checks, shots }, null, 2));
  console.log(JSON.stringify({ ok: true, checks: checks.length, output: OUT }));
})().catch(e => { failure = e; console.error(e); process.exitCode = 1; }).finally(async () => {
  if (app) try { await app.close(); } catch (_) {}
  await new Promise(r => registryServer.close(r));
  await new Promise(r => modelServer.close(r));
  fs.writeFileSync(path.join(OUT, 'receipt.json'), JSON.stringify({ ok: !failure, app: APP, checks, shots, error: failure && failure.message || null }, null, 2));
});
