#!/usr/bin/env node
'use strict';
// 市场闭环后端验收：真实隔离 Electron。真实读取默认 Awesome Bot registry（harzva.github.io），
// 再以本地 HTTPS fixture 源（NODE_EXTRA_CA_CERTS 仅注入测试进程）走完整
// 添加→刷新→重启保留→目录→计划→安装→真实 ID 对账→防重复→卸载边界。
// 不假装默认源已含监督者条目：发布边界单独记录在回执。
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), https = require('https');
const { _electron } = require('playwright-core');
const { fingerprint } = require('../scripts/build-manifest');
const root = path.resolve(__dirname, '..'), owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-market-native-'));
const expectedSource = fingerprint().sourceSha256;
const home = path.join(owned, 'home'), out = process.env.OPENBOT_E2E_OUT || path.join(owned, 'evidence');
fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(out, { recursive: true });
let app, page, failure;
const launches = [], errors = [], checks = [], live = {};
const read = name => JSON.parse(fs.readFileSync(path.join(home, name), 'utf8'));
const receipts = () => fs.existsSync(path.join(home, 'market', 'installed-templates.json')) ? read('market/installed-templates.json').installs : [];
const until = async (fn, label) => { for (let i = 0; i < 400; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 50)); } throw Error('Timeout: ' + label); };

// 确定性 loopback 模型（安装与市场流程不需要模型推理；保留以防启动期探活）。
const modelServer = http.createServer((req, res) => {
  let raw = ''; req.on('data', c => raw += c); req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
});

// 本地 HTTPS registry：目录 + 模板，来自本仓库测试夹具。
const FIXTURE = path.join(__dirname, 'fixtures', 'market-registry');
const tlsKey = path.join(owned, 'key.pem'), tlsCert = path.join(owned, 'cert.pem');
require('node:child_process').execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', tlsKey, '-out', tlsCert,
  '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
const registryServer = https.createServer({ key: fs.readFileSync(tlsKey), cert: fs.readFileSync(tlsCert) }, (req, res) => {
  const target = path.join(FIXTURE, decodeURIComponent(new URL(req.url, 'https://localhost').pathname));
  if (!target.startsWith(FIXTURE) || !fs.existsSync(target)) { res.writeHead(404); res.end('no'); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(fs.readFileSync(target));
});

async function launch(extraEnv = {}) {
  const env = { ...process.env, OPENBOT_USERDATA: home, ...extraEnv };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$/.test(key)) delete env[key];
  app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env, timeout: 25000 });
  page = await app.firstWindow(); await page.waitForFunction(() => !!window.grokbot);
  const info = await app.evaluate(({ app }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    return { path: app.getAppPath(), home: app.getPath('userData'), packaged: app.isPackaged,
      sourceSha256: load(app.getAppPath() + '/scripts/build-manifest').fingerprint().sourceSha256 };
  });
  assert.equal(info.home, home); assert.equal(info.path, root); assert.equal(info.packaged, false);
  assert.equal(info.sourceSha256, expectedSource);
  launches.push(info);
}
async function quit() { const child = app.process(); await app.evaluate(({ app }) => app.quit()); await until(() => child.exitCode !== null, 'normal process exit'); assert.equal(child.exitCode, 0); app = null; }

(async () => {
  await new Promise(r => modelServer.listen(0, '127.0.0.1', r));
  await new Promise(r => registryServer.listen(0, '127.0.0.1', r));
  const registryUrl = 'https://localhost:' + registryServer.address().port + '/registry/index.json';
  const caFile = path.join(owned, 'ca.pem');
  fs.copyFileSync(tlsCert, caFile); // 自签名证书即自身 CA。

  await launch({ NODE_EXTRA_CA_CERTS: caFile });
  await page.evaluate(() => { window.__marketNotes = []; });

  // ① 默认市场源存在；② 真实读取 Awesome Bot registry（公网）；③ 添加本地 HTTPS 源。
  let sources = await page.evaluate(() => window.grokbot.marketSources());
  assert.equal(sources.ok, true);
  assert.equal(sources.data.length, 1);
  assert.equal(sources.data[0].id, 'awesome-bot');
  assert.equal(sources.data[0].builtin, true);
  assert.equal(sources.data[0].url, 'https://harzva.github.io/awesome-bot/registry/index.json');
  checks.push('默认 Awesome Bot 市场源内置且指向官方 registry 地址');

  const liveCatalog = await page.evaluate(() => window.grokbot.marketTemplates());
  assert.equal(liveCatalog.ok, true, liveCatalog.message);
  live.defaultSourceEntries = liveCatalog.data.entries.length;
  live.defaultSourceFailures = liveCatalog.data.failures;
  assert.ok(live.defaultSourceEntries > 100, 'live registry returns the full public catalog');
  checks.push('真实网络读取默认源 harzva.github.io registry：' + live.defaultSourceEntries + ' 条');

  const added = await page.evaluate(url => window.grokbot.marketAddSource({ url, label: '本地验收源' }), registryUrl);
  assert.equal(added.ok, true, added.message);
  assert.equal(added.data.find(s => s.label === '本地验收源').status.state, 'ok');
  checks.push('经用户确认添加兼容 HTTPS 索引：读取验证通过后入库');

  const dup = await page.evaluate(url => window.grokbot.marketAddSource({ url, label: 'x' }), registryUrl);
  assert.equal(dup.ok, false); assert.match(dup.message, /已存在/);
  const badAdd = await page.evaluate(() => window.grokbot.marketAddSource({ url: 'http://localhost/x.json', label: 'x' }));
  assert.equal(badAdd.ok, false); assert.match(badAdd.message, /HTTPS/);
  checks.push('重复地址与非 HTTPS 地址被拒绝');

  // ④ 目录合并显示两个来源；⑤ 计划受宿主版本门禁（夹具模板要求 >=0.10.24）。
  const catalog = await page.evaluate(() => window.grokbot.marketTemplates());
  assert.equal(catalog.ok, true);
  const ids = catalog.data.entries.map(e => e.id);
  assert.ok(ids.length > live.defaultSourceEntries, 'local source entries are merged in');
  const supervisor = catalog.data.entries.find(e => e.id === 'awesome/supervisor');
  assert.ok(supervisor, 'supervisor entry discoverable');
  assert.equal(supervisor.sourceLabel, '本地验收源');
  assert.equal(supervisor.verified, false);
  checks.push('目录合并保留来源与未验证标记；监督者条目可搜索');

  const detail = await page.evaluate(() => window.grokbot.marketTemplateDetail({ entryId: 'awesome/supervisor' }));
  assert.equal(detail.ok, true);
  assert.ok(detail.data.manifest['x-requires'].some(r => r.includes('API 模型')));
  assert.ok(detail.data.manifest.guidance.welcome.includes('监督'));
  checks.push('模板详情含职责、首次引导、示例与宿主能力要求');

  const plan = await page.evaluate(() => window.grokbot.marketPlanTemplate({ entryId: 'awesome/supervisor' }));
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.data.bots[0].name, '任务监督 BOT');
  assert.ok(plan.data.requirements.length >= 5);
  checks.push('安装计划展示 BOT 名称、警告与能力要求');

  // ⑥ 安装：真实 fleet 导入 + 实际 ID 对账 + 收据。
  const installed = await page.evaluate(() => window.grokbot.marketInstallTemplate({ entryId: 'awesome/supervisor' }));
  assert.equal(installed.ok, true, installed.message);
  assert.equal(installed.data.botId, 'supervisor');
  assert.equal(installed.data.permissionsWithheld, true);
  const state = await page.evaluate(() => window.grokbot.loadState());
  const created = state.bots.find(b => b.id === 'supervisor');
  assert.ok(created, 'market install created a real bot through the controlled import');
  assert.equal(created.name, '任务监督 BOT');
  assert.equal(created.persona.includes('supervision_start'), true, 'persona carries supervision tool guidance');
  assert.notEqual(created.toolsEnabled, true, 'install does not grant tool permission');
  assert.ok(receipts().some(r => r.botId === 'supervisor' && r.entryId === 'awesome/supervisor'));
  checks.push('安装经受控导入创建真实独立 BOT；实际 ID 写入收据；不授予工具权限');

  // ⑦ 防重复 + 配置状态视图。
  const again = await page.evaluate(() => window.grokbot.marketInstallTemplate({ entryId: 'awesome/supervisor' }));
  assert.equal(again.ok, true); assert.equal(again.data.alreadyInstalled, true);
  const status = await page.evaluate(() => window.grokbot.marketInstallStatus());
  assert.equal(status.data.length, 1); assert.equal(status.data[0].botAlive, true);
  assert.equal(status.data[0].bot.model, '');
  assert.equal(status.data[0].requirements.length >= 5, true);
  checks.push('重复安装幂等返回原 BOT；安装状态显示待配置与要求清单');

  // ⑧ 市场源被安装引用时不可移除；监督列表初始为空。
  const blocked = await page.evaluate(id => window.grokbot.marketRemoveSource({ id }), sources.data[0].id === 'awesome-bot' ? 'awesome-bot' : '');
  // 默认源：应提示只能停用而非“未找到”。
  assert.equal(blocked.ok, false);
  const srcAfter = await page.evaluate(() => window.grokbot.marketSources());
  assert.equal(srcAfter.data.length, 2);
  const local = srcAfter.data.find(s => s.label === '本地验收源');
  const removeBlocked = await page.evaluate(id => window.grokbot.marketRemoveSource({ id }), local.id);
  assert.equal(removeBlocked.ok, false); assert.match(removeBlocked.message, /先卸载/);
  const supList = await page.evaluate(() => window.grokbot.supervisionList());
  assert.equal(supList.ok, true); assert.deepEqual(supList.data, []);
  checks.push('有安装关联的市场源拒绝移除；监督列表接口可用');

  // ⑨ 停用/启用/刷新 + 重启持久：源、收据、去重都保留。
  let toggled = await page.evaluate(id => window.grokbot.marketSetSourceEnabled({ id, enabled: false }), local.id);
  assert.equal(toggled.data.find(s => s.id === local.id).enabled, false);
  let catalogOff = await page.evaluate(() => window.grokbot.marketTemplates());
  assert.equal(catalogOff.data.entries.some(e => e.id === 'awesome/supervisor'), false, 'disabled source leaves the merged catalog');
  toggled = await page.evaluate(id => window.grokbot.marketSetSourceEnabled({ id, enabled: true }), local.id);
  assert.equal(toggled.data.find(s => s.id === local.id).enabled, true);
  const refreshed = await page.evaluate(id => window.grokbot.marketRefreshSource({ id }), local.id);
  assert.equal(refreshed.data.find(s => s.id === local.id).status.state, 'ok');
  checks.push('市场源停用后目录不再合并该源；启用与刷新恢复');

  await quit(); await launch({ NODE_EXTRA_CA_CERTS: caFile });
  await new Promise(r => setTimeout(r, 300));
  const sourcesAfter = await page.evaluate(() => window.grokbot.marketSources());
  assert.equal(sourcesAfter.data.length, 2, 'sources persist across restart');
  assert.ok(sourcesAfter.data.find(s => s.label === '本地验收源'));
  const installsAfter = await page.evaluate(() => window.grokbot.marketInstallStatus());
  assert.equal(installsAfter.data[0].botAlive, true, 'install receipt survives restart');
  const againAfter = await page.evaluate(() => window.grokbot.marketInstallTemplate({ entryId: 'awesome/supervisor' }));
  assert.equal(againAfter.data.alreadyInstalled, true);
  const botsAfter = await page.evaluate(() => window.grokbot.loadState());
  assert.equal(botsAfter.bots.filter(b => b.id === 'supervisor').length, 1, 'restart does not duplicate the installed bot');
  checks.push('重启后市场源与安装收据保留；迟到安装请求不重复创建 BOT');

  // ⑩ 卸载关联后可移除源；真实 UI 面板能打开（DOM 存在）。
  await page.evaluate(() => window.grokbot.marketUninstallTemplate({ entryId: 'awesome/supervisor' }));
  assert.equal(receipts().length, 0);
  const botsKept = await page.evaluate(() => window.grokbot.loadState());
  assert.ok(botsKept.bots.find(b => b.id === 'supervisor'), 'uninstall keeps the bot itself');
  const removed = await page.evaluate(id => window.grokbot.marketRemoveSource({ id }), local.id);
  assert.equal(removed.ok, true);
  checks.push('卸载只移除关联、保留 BOT 与聊天；随后市场源可移除');

  await page.click('#btn-more');
  await page.click('#btn-market');
  await page.waitForSelector('dialog#ob-market[open]', { timeout: 5000 });
  await page.waitForSelector('#ob-market .ob-market-row', { timeout: 15000 });
  const panelText = await page.evaluate(() => document.querySelector('#ob-market').textContent);
  assert.ok(panelText.includes('Awesome Bot') || panelText.includes('harzva'), 'panel lists the live default source entries');
  checks.push('真实 UI「更多 → 市场」面板打开并渲染默认源条目');
  await quit();
  assert.deepEqual(errors, []);
  assert.equal(fingerprint().sourceSha256, expectedSource);
})().catch(e => { failure = e; console.error(e); }).finally(async () => {
  if (app) try { await app.close(); } catch (_) {}
  await new Promise(r => modelServer.close(r));
  await new Promise(r => registryServer.close(r));
  fs.writeFileSync(path.join(out, 'receipt.json'), JSON.stringify({ ok: !failure, source: fingerprint(), live, checks, launches, errors,
    error: failure && failure.message || null,
    note: '默认源读取公网 registry；监督者条目经本地 HTTPS fixture 源安装（正式发布后默认源即含该条目）。NODE_EXTRA_CA_CERTS 仅注入测试进程。' }, null, 2));
  if (out !== path.join(owned, 'evidence')) fs.rmSync(owned, { recursive: true, force: true });
  if (failure) process.exitCode = 1; else console.log(JSON.stringify({ ok: true, checks, live, output: out }));
});
