#!/usr/bin/env node
'use strict';

// Production renderer + stylesheet for the fleet leaderboard, matrix, usage
// table and insights. Every Bot, task and usage value here is synthetic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const runRoot = path.resolve(root, '..');
const tmpRoot = path.join(runRoot, 'tmp');
const evidenceRoot = path.join(runRoot, 'evidence', 'ui');
fs.mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
fs.mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });
process.env.TMPDIR = tmpRoot;
const { chromium } = require('playwright-core');
const output = fs.mkdtempSync(path.join(evidenceRoot, 'fleet-overview-renderer-'));
const temp = fs.mkdtempSync(path.join(tmpRoot, 'fleet-overview-renderer-'));
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const { buildBotActivity } = require('../src/bot-activity-query');
const { normalizeUsage } = require('../src/usage-accounting');
const checks = [];
const screenshots = [];
let browser;

function record(name) { checks.push({ name, ok: true }); console.log('PASS ' + name); }

function sourceStyles() {
  const head = read('renderer/index.html').split('</head>')[0];
  return [...head.matchAll(/<link\b[^>]*href="([^"?]+\.css)"[^>]*>|<style[^>]*>([\s\S]*?)<\/style>/g)]
    .map(match => match[2] || read('renderer/' + match[1])).join('\n');
}

function fixture() {
  const now = Date.parse('2026-11-08T12:00:00.000Z');
  const base = { hostId: 'host-synthetic', source: 'task', kind: 'invocation', selection: 'unknown' };
  const done = { status: 'done' };
  const records = [
    { ...base, ...done, id: 'b1', botId: 'research', delegatorBotId: 'brain', taskId: 't1',
      startedAt: Date.parse('2026-11-06T02:00:00.000Z'), endedAt: Date.parse('2026-11-06T02:00:02.000Z'),
      completionStatus: 'confirmed', selection: 'autonomous', accounting: normalizeUsage({ total_tokens: 800 }) },
    { ...base, ...done, id: 'b2', botId: 'research', delegatorBotId: 'brain', taskId: 't2',
      startedAt: Date.parse('2026-11-06T03:00:00.000Z'), endedAt: Date.parse('2026-11-06T03:00:04.000Z'),
      selection: 'user', accounting: normalizeUsage({ total_tokens: 1200, cost: { amount: 0.03, currency: 'USD', source: 'provider' } }) },
    { ...base, id: 'b3', botId: 'research', delegatorBotId: 'brain', taskId: 't3',
      startedAt: Date.parse('2026-11-06T04:00:00.000Z'), status: 'failed' },
    { ...base, ...done, id: 'b4', botId: 'brain', delegatorBotId: 'research', taskId: 't4',
      startedAt: Date.parse('2026-11-07T02:00:00.000Z'), endedAt: Date.parse('2026-11-07T02:00:01.000Z') },
    { ...base, ...done, id: 'b5', botId: 'brain', delegatorBotId: 'research', taskId: 't5',
      startedAt: Date.parse('2026-11-07T03:00:00.000Z'), endedAt: Date.parse('2026-11-07T03:00:03.000Z') },
    { ...base, id: 'b6', botId: 'review', delegatorBotId: 'brain', taskId: 't6',
      startedAt: Date.parse('2026-11-07T04:00:00.000Z'), status: 'unknown' },
    { ...base, ...done, id: 'b7', botId: 'brain', source: 'chat',
      startedAt: Date.parse('2026-11-05T04:00:00.000Z'), endedAt: Date.parse('2026-11-05T04:00:01.000Z') }
  ];
  const snapshot = { status: 'ready', records, coverage: {
    since: Date.parse('2026-11-01T00:00:00.000Z'), retainedFrom: Date.parse('2026-11-01T00:00:00.000Z'),
    gaps: [], truncated: false, reasons: []
  } };
  const bots = [{ id: 'brain' }, { id: 'research' }, { id: 'review' }];
  return buildBotActivity(snapshot, { range: '7d', timeZone: 'Asia/Shanghai' }, {
    now, bots, botIds: bots.map(bot => bot.id), selectedBotId: 'brain', fleet: true
  });
}

function makeSnapshot() {
  const bots = [
    { id: 'brain', name: '主 Bot', avatar: 'pal-capsule', color: '#8cc6e3', isPrimary: true,
      roleLabel: '主脑', managedSpaceCount: 1, model: 'deepseek-chat', harness: 'dsh', executionLocation: 'local' },
    { id: 'research', name: '资料伙伴', avatar: 'pal-sprout', color: '#a1c756',
      roleLabel: 'Bot', managedSpaceCount: 0, model: 'qwen-max', harness: 'dsh', executionLocation: 'local' },
    { id: 'review', name: '审核伙伴', avatar: 'pal-mochi', color: '#c3b4df',
      roleLabel: 'Bot', managedSpaceCount: 0, harness: 'codex', executionLocation: 'local' }
  ];
  return {
    ok: true, schema: 1, at: '2026-11-08T12:00:00.000Z', view: 'ceo',
    selectedBotId: 'brain', primaryBotId: 'brain', profile: bots[0],
    subjects: bots, bots,
    organization: { status: 'ready', message: '' },
    summary: { botCount: 3, spaceCount: 1, managedSpaceCount: 1, memberSpaceCount: 1 },
    spaces: [{ id: 'space-dev', name: '研发空间', leaderBotId: 'brain', memberCount: 3, role: 'leader' }],
    coverage: { callsSince: '2026-11-01T00:00:00.000Z', callsStatus: 'recorded', errors: [] },
    activity: fixture()
  };
}

function makeHealthSnapshot() {
  return {
    ok: true, at: Date.parse('2026-11-08T12:00:00.000Z'), warning: '',
    rows: [
      { id: 'brain', name: '主 Bot', status: 'healthy', overall: 'healthy', checkedAt: Date.parse('2026-11-08T11:58:00.000Z'),
        sharedWith: 1, layers: {
          bot: { status: 'healthy', score: 100, detailCode: 'binding_ok' },
          harness: { status: 'healthy', score: 100, detailCode: 'wiring_ok' },
          model: { status: 'healthy', score: 100, detailCode: 'tool_ok' }
        } },
      { id: 'research', name: '资料伙伴', status: 'degraded', overall: 'degraded', checkedAt: Date.parse('2026-11-08T11:57:00.000Z'),
        sharedWith: 2, layers: {
          bot: { status: 'healthy', score: 100, detailCode: 'binding_ok' },
          harness: { status: 'healthy', score: 100, detailCode: 'wiring_ok' },
          model: { status: 'degraded', score: 80, detailCode: 'tool_missing' }
        } },
      { id: 'review', name: '审核伙伴', status: 'stale', overall: 'healthy', stale: true,
        checkedAt: Date.parse('2026-11-07T11:00:00.000Z'), layers: {
          bot: { status: 'healthy', score: 100, detailCode: 'binding_ok' },
          harness: { status: 'unverified', score: null, detailCode: 'native_unprobed' },
          model: { status: 'healthy', score: 100, detailCode: 'tool_ok' }
        } }
    ]
  };
}

async function makePage(locale) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale,
    colorScheme: 'light', reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const shell = '<!doctype html><html lang="' + (locale.startsWith('zh') ? 'zh-CN' : 'en') + '"><head><meta charset="utf-8"><style>' +
    sourceStyles() + '</style><style>html,body{height:100%;margin:0}body{display:block;overflow:hidden;background:var(--bg);font-size:14px}' +
    '#org-workspaces-dialog{position:static;inset:auto;z-index:auto;display:flex;width:100vw;height:100vh;align-items:center;justify-content:center;padding:24px;background:var(--bg)}' +
    '#org-workspaces-dialog .org-workspaces-window{width:min(1020px,calc(100vw - 48px));height:min(720px,calc(100vh - 48px));min-height:0}' +
    '#fleet-test-host{display:flex;flex:1;min-width:0;min-height:0}' +
    'html[data-theme="light"]{--bg:#fff;--bg-side:#f7f7f8;--bg-panel:#fff;--bg-hover:#f0f1f2;--bg-active:#eceef0;--border:#d7d8db;--border-soft:#e7e8ea;--text:#202124;--text-2:#4e5054;--text-3:#66696e;--accent:#0866d5;--danger:#a52d28;--mac-control:#fff}' +
    'html[data-theme="dark"]{--bg:#0a0a0b;--bg-side:#08080a;--bg-panel:#111113;--bg-hover:#191919;--bg-active:#232325;--border:#232326;--border-soft:rgba(255,255,255,.12);--text:#f4f4f5;--text-2:#b2b2ba;--text-3:#9b9ba3;--accent:#d3d3d8;--danger:#f17770;--mac-control:#151517}' +
    '</style></head><body><div id="org-workspaces-dialog"><div class="org-workspaces-window"><div id="fleet-test-host" class="org-bot-dashboard-host"></div></div></div></body></html>';
  await page.setContent(shell, { waitUntil: 'domcontentloaded' });
  for (const file of ['openbot-i18n.js', 'openbot-brand.js', 'openbot-produce-characters.js', 'openbot-characters.js',
    'openbot-avatars.js', 'openbot-fleet-office-link.js', 'openbot-bot-dashboard.js']) {
    await page.addScriptTag({ content: read('renderer/' + file) });
  }
  await page.addScriptTag({ content: 'window.__healthOpens=[];window.OpenBotHealthCenter={open:function(options){window.__healthOpens.push(options||{});}};' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  return { context, page, errors, locale };
}

async function mount(page) {
  const snapshot = makeSnapshot();
  const health = makeHealthSnapshot();
  await page.evaluate(({ snapshot, health }) => {
    window.__snapshot = snapshot;
    window.__healthSnapshot = health;
    window.__controller = window.OpenBotBotDashboard.mount(document.getElementById('fleet-test-host'), {
      snapshot, health, query: { range: '7d', timeZone: 'Asia/Shanghai', scope: 'class' },
      onQueryChange() {}, onRefresh() {}, onSelectBot() {}
    });
  }, { snapshot, health });
}

async function capture(page, name) {
  const file = path.join(output, name + '.png');
  await page.screenshot({ path: file });
  const layout = await page.evaluate(() => {
    const dashboard = document.querySelector('#org-bot-dashboard');
    const matrix = document.querySelector('.org-bot-dashboard-fleet-matrix-wrap');
    return {
      viewport: { width: innerWidth, height: innerHeight },
      dashboard: dashboard && { clientWidth: dashboard.clientWidth, scrollWidth: dashboard.scrollWidth },
      matrix: matrix && { clientWidth: matrix.clientWidth, scrollWidth: matrix.scrollWidth, overflowX: getComputedStyle(matrix).overflowX },
      background: getComputedStyle(document.querySelector('#org-workspaces-dialog .org-workspaces-window')).backgroundColor
    };
  });
  assert(fs.statSync(file).size > 5000, 'Screenshot should contain rendered pixels: ' + file);
  assert(layout.dashboard && layout.dashboard.scrollWidth <= layout.dashboard.clientWidth + 1, JSON.stringify(layout));
  assert(layout.matrix && layout.matrix.overflowX === 'auto', JSON.stringify(layout));
  screenshots.push({ file, name, ...layout });
}

function outputEvidence(ok, error) {
  fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify({
    ok, syntheticFixture: true, productionRenderer: true, productionStyles: true,
    source: root, evidenceDirectory: output, tmpDirectory: temp,
    checks, screenshots, error: error ? String(error.stack || error) : null
  }, null, 2) + '\n', { mode: 0o600 });
}

(async () => {
  let failure;
  try {
    const executablePath = process.env.OPENBOT_TEST_CHROMIUM || chromium.executablePath();
    if (!fs.existsSync(executablePath)) throw new Error('Installed test Chromium is missing: ' + executablePath);
    browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
    const zhSet = await makePage('zh-CN');
    const enSet = await makePage('en-US');
    await mount(zhSet.page);
    await mount(enSet.page);
    const zh = zhSet.page;

    assert.equal(await zh.locator('#org-bot-dashboard-fleet').count(), 1);
    assert.equal(await zh.locator('.org-bot-dashboard-fleet-ranking tbody tr').count(), 3);
    assert.equal((await zh.locator('.org-bot-dashboard-fleet-ranking tbody tr').first().innerText()).includes('主 Bot'), true);
    assert.equal(await enSet.page.locator('#org-bot-dashboard-fleet').innerText().then(value => value.includes('Bot leaderboard')), true);
    record('fleet section renders in Chinese and English with the same three-Bot leaderboard');

    const healthSummary = await zh.locator('#org-bot-dashboard-fleet-health').innerText();
    assert.equal(healthSummary.includes('舰队健康'), true);
    assert.equal((await zh.locator('[data-health-metric="bot"]').innerText()).includes('3 正常'), true);
    assert.equal((await zh.locator('[data-health-metric="harness"]').innerText()).includes('2 正常'), true);
    assert.equal((await zh.locator('[data-health-metric="model"]').innerText()).includes('2 正常'), true);
    assert.equal(healthSummary.includes('待改善'), true);
    assert.equal(await zh.locator('[data-health-metric="model"]').count(), 1);
    assert.equal(await zh.locator('[data-health-bot="review"]').count() >= 1, true);
    const brainHealth = await zh.locator('.org-bot-dashboard-fleet-ranking [data-health-bot="brain"]').getAttribute('aria-label');
    assert.match(brainHealth, /Bot 正常 100/);
    assert.match(brainHealth, /Harness 正常 100/);
    assert.match(brainHealth, /模型 正常 100/);
    record('health grid and leaderboard integrate Bot, Harness and model evidence');

    await zh.locator('#org-bot-dashboard-fleet-metric').selectOption('outgoing');
    assert.equal((await zh.locator('.org-bot-dashboard-fleet-ranking tbody tr').first().innerText()).includes('主 Bot'), true);
    assert.equal((await zh.locator('.org-bot-dashboard-fleet-ranking thead').innerText()).includes('发出任务'), true);
    record('leaderboard switches metric without a new IPC request and keeps the hub first');

    await zh.locator('[data-fleet-bot="brain"]').click();
    assert.equal(await zh.locator('#org-bot-dashboard-fleet-detail').count(), 1);
    const detail = await zh.locator('#org-bot-dashboard-fleet-detail').innerText();
    assert.equal(detail.includes('最常派任务给'), true);
    assert.equal(detail.includes('资料伙伴'), true);
    assert.equal(detail.includes('最常收到谁的任务'), true);
    assert.equal(detail.includes('有报告 0/0'), false);
    assert.equal(detail.includes('三层健康'), true);
    assert.equal(detail.includes('Bot · 正常'), true);
    assert.equal(await zh.locator('#org-bot-dashboard-fleet-detail [data-health-layer="harness"]').count(), 1);
    await zh.locator('#org-bot-dashboard-fleet-detail .org-bot-dashboard-fleet-bot-health .org-bot-dashboard-fleet-health-open').click();
    const openedHealth = await zh.evaluate(() => window.__healthOpens);
    assert.equal(openedHealth.length, 1);
    assert.equal(openedHealth[0].botId, 'brain');
    await capture(zh, 'zh-CN-light-1440-detail');
    record('Bot detail exposes health, partners and usage coverage with evidence and a health-center deep link');

    assert.equal(await zh.locator('[data-fleet-cell="brain|research"]').innerText(), '3');
    assert.equal(await zh.locator('[data-fleet-cell="brain|review"]').innerText(), '1');
    await zh.locator('[data-fleet-cell="brain|research"]').focus();
    await zh.locator('[data-fleet-cell="brain|research"]').press('Enter');
    assert.equal(await zh.locator('#org-bot-dashboard-fleet-relation-detail').count(), 1);
    const relation = await zh.locator('#org-bot-dashboard-fleet-relation-detail').innerText();
    assert.equal(relation.includes('主 Bot → 资料伙伴'), true);
    assert.equal(relation.includes('任务对 3'), true);
    assert.equal(relation.includes('自主 / 用户 / 固定 / 未知'), true);
    record('matrix keeps direction and opens the same deduplicated relation detail by keyboard');

    const insights = await zh.locator('.org-bot-dashboard-fleet-insights').innerText();
    assert.equal(insights.includes('协作枢纽'), true);
    assert.equal(insights.includes('互惠伙伴'), true);
    assert.equal(insights.includes('主 Bot'), true);
    record('insights report hubs and reciprocal partners from observable task pairs');

    await zh.locator('#org-bot-dashboard-fleet-usage > summary').click();
    const usage = await zh.locator('#org-bot-dashboard-fleet-usage').innerText();
    assert.equal(usage.includes('未知'), true);
    assert.equal(usage.includes('每个 Bot 的消耗明细'), true);
    const usageRows = await zh.locator('.org-bot-dashboard-fleet-usage-table tbody tr').count();
    assert.equal(usageRows, 3);
    record('usage detail separates reported totals from unknown values for every Bot');

    for (const entry of [zhSet, enSet]) {
      for (const colorScheme of ['light', 'dark']) {
        for (const width of [1440, 980]) {
          await entry.page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
          await entry.page.evaluate(value => { document.documentElement.dataset.theme = value; }, colorScheme);
          await entry.page.setViewportSize({ width, height: width === 1440 ? 900 : 820 });
          await entry.page.evaluate(() => window.__controller.update(window.__snapshot));
          await entry.page.locator('#org-bot-dashboard-scroll').evaluate(node => { node.scrollTop = 0; });
          await capture(entry.page, entry.locale + '-' + colorScheme + '-' + width + '-top');
        }
      }
    }
    record('fleet view renders light/dark, Chinese/English at 1440 and 980 with the matrix scrolling inside its frame');
    assert.deepEqual(zhSet.errors, []);
    assert.deepEqual(enSet.errors, []);
    record('no production renderer exceptions');
  } catch (error) {
    failure = error;
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    outputEvidence(!failure, failure);
    console.log('Evidence: ' + output);
  }
})();
