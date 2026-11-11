'use strict';
// End-to-end check of the fleet health center against a local fake provider.
// No real credential, paid request or external network is used.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { _electron: electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const out = process.env.OPENBOT_HEALTH_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-health-evidence-'));
const DATA_ROOT = process.env.OPENBOT_HEALTH_DATA_ROOT || path.join(out, 'data');
fs.mkdirSync(DATA_ROOT, { recursive: true });
const data = fs.mkdtempSync(path.join(DATA_ROOT, 'openbot-health-data-'));
fs.mkdirSync(out, { recursive: true });

const GOOD_KEY = 'sk-health-good-1234567890';
const GOOD_TWIN_KEY = 'sk-health-good-1234567890';
const BAD_KEY = 'sk-health-bad-1234567890';
const RATE_KEY = 'sk-health-rate-1234567890';
const providerCalls = new Map();
const checks = [];
const errors = [];
let app;
let page;
let server;
let port = 0;

function check(name, value) {
  assert.ok(value, name);
  checks.push(name);
  console.log('PASS ' + name);
}

function startProvider() {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const auth = String(req.headers.authorization || '');
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        providerCalls.set(auth, (providerCalls.get(auth) || 0) + 1);
        if (auth === 'Bearer ' + RATE_KEY) {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'rate limited' } }));
          return;
        }
        if (auth !== 'Bearer ' + GOOD_KEY) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
          return;
        }
        let payload = {};
        try { payload = JSON.parse(body || '{}'); } catch (_) {}
        const hasTools = Array.isArray(payload.tools) && payload.tools.length > 0;
        const message = hasTools
          ? { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function',
            function: { name: 'health_ping', arguments: '{"ok":true}' } }] }
          : { role: 'assistant', content: '你好！我是本地测试助手，一切正常。' };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'chatcmpl-local', object: 'chat.completion', model: 'health-test',
          choices: [{ index: 0, message, finish_reason: hasTools ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); });
  });
}

function bot(id, name, extra) {
  return {
    id, name, avatar: 'pal-peek', color: '#5b8cff', model: '', temperature: 0.7, toolsEnabled: true,
    messages: [], files: [], skills: [], persona: '', channels: {}, memory: { profile: '', journal: [] },
    harness: 'dsh', ...extra,
  };
}

function writeState() {
  const base = 'http://127.0.0.1:' + port + '/v1';
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
    activeProfileId: 'good',
    profiles: [
      { id: 'good', name: 'Local good', baseUrl: base, apiKey: GOOD_KEY, model: 'health-test' },
      { id: 'bad', name: 'Local bad', baseUrl: base, apiKey: BAD_KEY, model: 'health-test' },
      { id: 'rate', name: 'Local rate limited', baseUrl: base, apiKey: RATE_KEY, model: 'health-test' },
      { id: 'blank', name: 'Unconfigured', baseUrl: '', apiKey: '', model: '' },
    ],
  }, null, 2));
  const bots = [
    bot('health_ok', '健康样例', { providerId: 'good', model: 'health-test' }),
    bot('health_twin', '共享样例', { providerId: 'good', model: 'health-test' }),
    bot('health_bad', '坏凭据样例', { providerId: 'bad', model: 'health-test' }),
    bot('health_rate', '限流样例', { providerId: 'rate', model: 'health-test' }),
    bot('health_empty', '未配置样例', { providerId: 'blank' }),
      bot('health_cli', 'CLI 样例', {
      agent: { id: 'codex', transport: 'cli' }, model: 'codex', toolsEnabled: false, avatar: 'agent-openai',
    }),
    bot('health_remote', 'ScoutBot', {
      executionLocation: 'node', nodeHostId: 'aliyun-ts', agent: { id: 'codex', transport: 'cli' }, model: 'codex', toolsEnabled: false, avatar: 'pal-whale',
    }),
  ];
  fs.writeFileSync(path.join(data, 'bots.json'), JSON.stringify({ version: 6, bots,
    activeId: bots[0].id, primaryBotId: bots[0].id, configOpen: false, view: 'chat', companionMode: 'natural',
    shared: { files: [], skills: [] } }));
}

async function launch() {
  const env = { ...process.env, OPENBOT_USERDATA: data };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  app = await electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env, timeout: 45000 });
  for (let index = 0; index < 240 && !page; index += 1) {
    page = app.windows().find((candidate) => /\/index\.html$/.test(candidate.url()));
    if (!page) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!page) throw new Error('main window did not appear');
  page.on('pageerror', (error) => errors.push(error.message));
  await page.waitForSelector('#bot-header .hd-name', { timeout: 180000 });
  const win = await app.browserWindow(page);
  await win.evaluate((handle) => handle.setSize(1440, 940));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
}

async function openHealth() {
  await page.click('#btn-more');
  await page.click('#btn-bot-health');
  await page.waitForSelector('#ob-health-dialog:not([hidden])');
  await page.waitForSelector('.ob-health-card');
}

function rowOf(botId) {
  return page.locator('.ob-health-card[data-bot-id="' + botId + '"]');
}

async function layerScore(botId, id) {
  return (await rowOf(botId).locator('.ob-health-layer[data-layer="' + id + '"] .ob-health-layer-score').textContent()).trim();
}

async function waitForSettled() {
  await page.waitForFunction(() => {
    const cards = [...document.querySelectorAll('.ob-health-card')];
    return cards.length > 0 && cards.every((card) => card.dataset.status !== 'checking') &&
      cards.some((card) => card.dataset.overall === 'healthy' || card.dataset.overall === 'unhealthy');
  }, null, { timeout: 120000 });
}

(async () => {
  assert.equal(GOOD_KEY, GOOD_TWIN_KEY);
  await startProvider();
  writeState();
  await launch();

  // Verify remote node Bot passive status poll does NOT trigger unsolicited "录制暂不可用" banner
  await page.click('.bot-item[data-id="health_remote"] .bot-select');
  await page.waitForTimeout(1600);
  check('远端节点 Bot 被动轮询不弹出录制暂不可用横幅',
    await page.locator('#app-recording-status').evaluate((node) => node.hidden === true));
  await page.click('.bot-item[data-id="health_ok"] .bot-select');

  // Verify leftmost #app-rail buttons for Health Center & Skin Market
  check('最左小侧边栏包含健康中心与皮肤按钮',
    await page.locator('#app-rail #btn-rail-health').isVisible()
    && await page.locator('#app-rail #btn-rail-skin').isVisible());

  await page.click('#app-rail #btn-rail-skin');
  await page.waitForSelector('#ob-skin-dialog:not([hidden])');
  check('点击最左侧栏皮肤按钮打开主题皮肤与桌宠工坊且无重复 DOM ID',
    await page.locator('#ob-skin-dialog .skin-card').count() > 0
    && await page.evaluate(() => {
      const ids = [...document.querySelectorAll('[id]')].map((el) => el.id).filter(Boolean);
      return ids.length === new Set(ids).size;
    }));
  await page.keyboard.press('Escape');
  check('Escape 关闭皮肤工坊并恢复最左侧栏按钮焦点',
    await page.locator('#ob-skin-dialog').isHidden()
    && await page.evaluate(() => document.activeElement && document.activeElement.id === 'btn-rail-skin'));

  await page.click('#app-rail #btn-rail-health');
  await page.waitForSelector('#ob-health-dialog:not([hidden])');
  await page.waitForSelector('.ob-health-card');
  check('最左侧栏一键打开健康中心并列出全部 Bot', await page.locator('.ob-health-card').count() === 7);
  check('健康中心每张卡片均显示 Bot 头像且尺寸正常', await page.locator('.ob-health-card').evaluateAll((cards) =>
    cards.length === 7 && cards.every((card) => {
      const av = card.querySelector('.ob-health-avatar .ob-avatar');
      if (!av) return false;
      const rect = av.getBoundingClientRect();
      return rect.width >= 30 && rect.height >= 30;
    })));
  await page.keyboard.press('Escape');
  check('Escape 关闭从侧栏打开的健康中心并恢复侧栏焦点',
    await page.locator('#ob-health-dialog').isHidden()
    && await page.evaluate(() => document.activeElement && document.activeElement.id === 'btn-rail-health'));

  await openHealth();
  check('菜单打开健康中心并列出全部 Bot', await page.locator('.ob-health-card').count() === 7);
  await page.evaluate(() => window.OpenBotHealthCenter.open({ botId: 'health_bad' }));
  await page.waitForFunction(() => document.querySelectorAll('.ob-health-card').length === 1);
  check('从总控台按 Bot 深链时只显示目标 Bot', await page.locator('.ob-health-card').getAttribute('data-bot-id') === 'health_bad'
    && (await page.locator('.ob-health-chip-focus').innerText()).includes('坏凭据样例'));
  await page.click('.ob-health-chip-focus');
  check('清除深链筛选后恢复全部 Bot', await page.locator('.ob-health-card').count() === 7);
  check('未检测时模型分数为空且不预约付费请求',
    await page.locator('.ob-health-layer[data-layer="model"] .ob-health-layer-score')
      .evaluateAll((nodes) => nodes.every((node) => node.textContent.trim() === '—')) && providerCalls.size === 0);
  check('1440 宽度使用三列网格', await page.locator('.ob-health-grid').evaluate((node) =>
    getComputedStyle(node).gridTemplateColumns.split(' ').length >= 3));
  await page.screenshot({ path: path.join(out, 'health-unchecked.png') });

  await page.click('#ob-health-run-all');
  await waitForSettled();
  check('健康 Bot 的 Bot 层是 100', await layerScore('health_ok', 'bot') === '100');
  check('健康 Bot 的 Harness 层是 100', await layerScore('health_ok', 'harness') === '100');
  check('健康 Bot 的模型层是 100', await layerScore('health_ok', 'model') === '100');
  check('坏凭据只把模型层降到 20', await layerScore('health_bad', 'model') === '20'
    && await layerScore('health_bad', 'harness') === '100' && await layerScore('health_bad', 'bot') === '100');
  check('限流只把模型层降到 20', await layerScore('health_rate', 'model') === '20'
    && await layerScore('health_rate', 'harness') === '100');
  check('未配置凭据把模型层降到 0', await layerScore('health_empty', 'model') === '0');
  check('CLI 执行器是未验证而不是 0 分', await layerScore('health_cli', 'harness') === '—'
    && (await rowOf('health_cli').locator('.ob-health-status').textContent()).trim() === '未验证');
  check('坏凭据显示 HTTP 401 原因', (await rowOf('health_bad').locator('.ob-health-issue').innerText())
    .includes('凭据被拒绝，请更新 API Key（HTTP 401）'));
  check('限流 Bot 显示 HTTP 429 与冷却', (await rowOf('health_rate').locator('.ob-health-issue').innerText())
    .includes('请求受限或额度不足（HTTP 429）')
    && (await rowOf('health_rate').locator('.ob-health-card-foot').innerText()).includes('冷却'));
  check('共享模型只显示共享标记', (await rowOf('health_ok').locator('.ob-health-card-foot').innerText()).includes('共享 ×2'));
  check('汇总分别显示 Bot、Harness 和模型', (await page.locator('.ob-health-summary').innerText()).includes('Bot ')
    && (await page.locator('.ob-health-summary').innerText()).includes('Harness ')
    && (await page.locator('.ob-health-summary').innerText()).includes('模型 '));

  await rowOf('health_ok').locator('.ob-health-expand').click();
  check('详情按钮展开无障碍状态', (await rowOf('health_ok').locator('.ob-health-expand').getAttribute('aria-expanded')) === 'true');
  const detail = rowOf('health_ok').locator('.ob-health-detail');
  check('展开详情显示三层检查项', (await detail.innerText()).includes('Bot 绑定')
    && (await detail.innerText()).includes('模型配置') && (await detail.innerText()).includes('工具调用'));
  check('展开详情展示“你好”的真实回复', (await detail.locator('.ob-health-sample').textContent()).includes('你好'));

  await page.click('.ob-health-filter[data-filter="model"]');
  check('模型异常筛选只留下模型层异常', await page.locator('.ob-health-card').count() === 3);
  await page.click('.ob-health-filter[data-filter="harness"]');
  check('Harness 异常筛选当前没有红色项', await page.locator('.ob-health-card').count() === 0);
  await page.click('.ob-health-filter[data-filter="cooling"]');
  check('冷却筛选只留下限流配置', await page.locator('.ob-health-card').count() === 1
    && await page.locator('.ob-health-card').first().getAttribute('data-bot-id') === 'health_rate');
  await page.click('.ob-health-filter[data-filter="all"]');
  await page.fill('#ob-health-search', 'CLI');
  check('搜索按 Bot 名称筛选', await page.locator('.ob-health-card').count() === 1);
  await page.fill('#ob-health-search', '');

  const rateCalls = providerCalls.get('Bearer ' + RATE_KEY) || 0;
  const goodCalls = providerCalls.get('Bearer ' + GOOD_KEY) || 0;
  check('共享配置只发一轮模型请求', goodCalls === 2);
  check('限流 Bot 本轮只发 2 次请求', rateCalls === 2);
  await page.click('#ob-health-run-all');
  await page.waitForTimeout(1500);
  check('批量检测跳过冷却中的配置', (providerCalls.get('Bearer ' + RATE_KEY) || 0) === rateCalls);
  await rowOf('health_rate').locator('.ob-health-card-run').click();
  await page.waitForTimeout(900);
  check('单个 Bot 可强制重试', (providerCalls.get('Bearer ' + RATE_KEY) || 0) === rateCalls + 2);

  await page.mouse.move(200, 300);
  await page.screenshot({ path: path.join(out, 'health-light.png') });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.screenshot({ path: path.join(out, 'health-dark.png') });
  await page.keyboard.press('Escape');
  check('Escape 关闭面板', await page.locator('#ob-health-dialog').isHidden());
  check('页面无脚本错误', errors.length === 0);
  console.log('EVIDENCE ' + out);
  await app.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
})().catch(async (error) => {
  console.error(error);
  if (page) { try { await page.screenshot({ path: path.join(out, 'failure.png') }); } catch (_) {} }
  if (app) { try { await app.close(); } catch (_) {} }
  if (server) { try { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } catch (_) {} }
  process.exitCode = 1;
});
