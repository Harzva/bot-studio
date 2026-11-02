#!/usr/bin/env node
'use strict';

// Exercises the production dashboard renderer and stylesheet in an isolated
// Chromium page. All Bot, task, activity, and coverage values are synthetic.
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
const output = fs.mkdtempSync(path.join(evidenceRoot, 'bot-activity-renderer-'));
const temp = fs.mkdtempSync(path.join(tmpRoot, 'bot-activity-renderer-'));
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const { buildBotActivity } = require('../src/bot-activity-query');
const checks = [];
const screenshots = [];
let browser;

function record(name) { checks.push({ name, ok: true }); console.log('PASS ' + name); }
function makeRequest(query) {
  const result = { range: query.range, timeZone: query.timeZone, scope: query.scope || 'class' };
  if (query.range === 'custom') { result.from = query.from; result.to = query.to; }
  if (result.scope === 'instance') result.instanceId = query.instanceId;
  return result;
}
function makeActivity(query, overrides) {
  const baseFrom = query.range === 'custom' ? query.from : query.range === 'today' ? '2026-10-30' : query.range === '30d' ? '2026-10-01' : '2026-10-24';
  const baseTo = query.range === 'custom' ? query.to : '2026-10-30';
  const days = query.range === 'today' ? ['2026-10-30'] : query.range === 'custom' ? [query.from, query.to].filter((value, index, all) => all.indexOf(value) === index) :
    query.range === '30d' ? ['2026-10-01', '2026-10-07', '2026-10-14', '2026-10-21', '2026-10-30'] :
      ['2026-10-24', '2026-10-25', '2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30'];
  const activity = {
    status: 'ready',
    request: makeRequest(query),
    range: { preset: query.range, from: baseFrom, to: baseTo, timeZone: query.timeZone, start: '2026-10-23T16:00:00.000Z', end: '2026-10-30T16:00:00.000Z' },
    coverage: { since: '2026-10-22T08:10:00.000Z', retainedFrom: '2026-10-22T08:10:00.000Z', gaps: [], truncated: false, partialDay: true, reasons: [] },
    summary: { invocations: 18, modelRequests: 26, completed: 11, failed: 3, canceled: 1, interrupted: 0, active: 2, activeDays: 6, dailyAverage: 3, dailyAverageDays: 6, measuredDurationCount: 9, averageDurationMs: 1823, knownUsageRuns: 7, missingUsageRuns: 2, accounting: {} },
    trend: days.map((date, index) => ({ date, invocations: [1, 4, 0, 2, 5, 3, 3][index % 7], modelRequests: index % 4, coverage: index === days.length - 1 ? 'partial' : 'full' })),
    bots: [
      { botId: 'brain', invocations: 12, share: 0.67 },
      { botId: 'research', invocations: 4, share: 0.22 },
      { botId: 'review', invocations: 2, share: 0.11 }
    ],
    partners: [
      { botId: 'research', incoming: 0, outgoing: 4, taskCount: 4, completed: 2, failed: 1, unknownResults: 1, latencyCount: 2, averageDurationMs: 2500, selection: { unknown: 4, autonomous: 0, user: 0, fixed: 0 } },
      { botId: 'review', incoming: 2, outgoing: 0, taskCount: 2, completed: 1, failed: 0, unknownResults: 1, latencyCount: 1, averageDurationMs: 1400, selection: { unknown: 2, autonomous: 0, user: 0, fixed: 0 } }
    ],
    instances: [
      { id: 'instance-brain-4', botId: 'brain', spaceId: 'space-dev', revision: 4 },
      { id: 'instance-research-2', botId: 'research', spaceId: 'space-dev', revision: 2 }
    ]
  };
  return Object.assign(activity, overrides || {});
}
function makeSnapshot(query, overrides) {
  const bots = [
    { id: 'brain', name: '主 Bot', avatar: 'pal-capsule', color: '#8cc6e3', isPrimary: true, managedSpaceCount: 1 },
    { id: 'research', name: '资料伙伴', avatar: 'pal-sprout', color: '#a1c756', managedSpaceCount: 0 },
    { id: 'review', name: '审核伙伴', avatar: 'pal-mochi', color: '#c3b4df', managedSpaceCount: 0 }
  ];
  const selectedBotId = overrides && overrides.selectedBotId || query.botId || 'brain';
  const profile = bots.find(bot => bot.id === selectedBotId);
  const snapshot = {
    ok: true, view: 'ceo', at: '2026-10-30T08:30:00.000Z', selectedBotId, profile,
    bots, subjects: bots, spaces: [{ id: 'space-dev', name: '研发空间', leaderBotId: 'brain', memberCount: 3 }],
    summary: { botCount: 3, spaceCount: 1, managedSpaceCount: 1, memberSpaceCount: 1, invocations: 45, taskCount: 9, activeTasks: 2, startedTasks: 7, doneTasks: 5, failedTasks: 1, canceledTasks: 1, interruptedTasks: 0, incomingDelegations: 4, outgoingDelegations: 4 },
    coverage: { callsSince: '2026-10-22T08:10:00.000Z', callsStatus: 'recorded', taskNote: true, callsNote: true, errors: [] },
    activity: makeActivity(query)
  };
  if (overrides) Object.keys(overrides).forEach(key => { if (key !== 'selectedBotId') snapshot[key] = overrides[key]; });
  return snapshot;
}
function projectSyntheticLedger(query, selectedBotId) {
  const now = Date.parse('2026-10-30T12:00:00.000Z');
  const base = {
    hostId: 'host-synthetic', source: 'task', kind: 'invocation', selection: 'unknown',
    spaceId: 'space-dev', workspaceInstanceRevision: 4, workspaceInstanceId: 'instance-brain-4'
  };
  const records = [
    { ...base, id: 'attempt-brain-1', botId: 'brain', source: 'chat', taskId: undefined, startedAt: Date.parse('2026-10-28T02:00:00.000Z'), status: 'done', endedAt: Date.parse('2026-10-28T02:00:01.200Z') },
    { ...base, id: 'attempt-incoming-1', botId: 'brain', delegatorBotId: 'research', taskId: 'task-alpha', startedAt: Date.parse('2026-10-25T02:00:00.000Z'), status: 'done', endedAt: Date.parse('2026-10-25T02:00:03.000Z'), completionStatus: 'confirmed' },
    { ...base, id: 'attempt-incoming-2', botId: 'brain', delegatorBotId: 'research', taskId: 'task-alpha', startedAt: Date.parse('2026-10-25T02:05:00.000Z'), status: 'failed', endedAt: Date.parse('2026-10-25T02:05:02.000Z'), completionStatus: 'unknown' },
    { ...base, id: 'attempt-outgoing-1', botId: 'review', delegatorBotId: 'brain', workspaceInstanceId: 'instance-review-1', workspaceInstanceRevision: 1, taskId: 'task-beta', startedAt: Date.parse('2026-10-26T02:00:00.000Z'), status: 'done', endedAt: Date.parse('2026-10-26T02:00:04.000Z'), completionStatus: 'unmet' },
    { ...base, id: 'attempt-outgoing-2', botId: 'research', delegatorBotId: 'brain', workspaceInstanceId: 'instance-research-2', workspaceInstanceRevision: 2, taskId: 'task-gamma', startedAt: Date.parse('2026-10-29T02:00:00.000Z') },
    { ...base, id: 'model-request-1', botId: 'brain', source: 'game-model', kind: 'model-request', taskId: undefined, startedAt: Date.parse('2026-10-30T02:00:00.000Z'), workspaceInstanceId: undefined, workspaceInstanceRevision: undefined, spaceId: undefined }
  ];
  const bots = [{ id: 'brain' }, { id: 'research' }, { id: 'review' }];
  const snapshot = { status: 'ready', coverage: { since: Date.parse('2026-10-24T16:00:00.000Z'), retainedFrom: Date.parse('2026-10-24T16:00:00.000Z'), gaps: [], truncated: false, reasons: [] }, records };
  return buildBotActivity(snapshot, query, { now, bots, botIds: bots.map(bot => bot.id), selectedBotId: selectedBotId || 'brain', view: 'ceo' });
}

function sourceStyles() {
  const head = read('renderer/index.html').split('</head>')[0];
  return [...head.matchAll(/<link\b[^>]*href="([^"?]+\.css)"[^>]*>|<style[^>]*>([\s\S]*?)<\/style>/g)]
    .map(match => match[2] || read('renderer/' + match[1])).join('\n');
}

async function makePage(locale) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale, colorScheme: 'light', reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const css = sourceStyles();
  const shell = '<!doctype html><html lang="' + (locale.startsWith('zh') ? 'zh-CN' : 'en') + '"><head><meta charset="utf-8"><style>' + css + '</style>' +
    '<style>html,body{height:100%;margin:0}body{display:block;overflow:hidden;background:var(--bg);font-size:14px}' +
    '#org-workspaces-dialog{position:static;inset:auto;z-index:auto;display:flex;width:100vw;height:100vh;align-items:center;justify-content:center;padding:24px;background:var(--bg)}' +
    '#org-workspaces-dialog .org-workspaces-window{width:min(1020px,calc(100vw - 48px));height:min(720px,calc(100vh - 48px));min-height:0}' +
    '#activity-test-host{display:flex;flex:1;min-width:0;min-height:0}' +
    'html[data-theme="light"]{--bg:#fff;--bg-side:#f7f7f8;--bg-panel:#fff;--bg-hover:#f0f1f2;--bg-active:#eceef0;--border:#d7d8db;--border-soft:#e7e8ea;--text:#202124;--text-2:#4e5054;--text-3:#66696e;--accent:#0866d5;--danger:#a52d28;--mac-control:#fff}' +
    'html[data-theme="dark"]{--bg:#0a0a0b;--bg-side:#08080a;--bg-panel:#111113;--bg-hover:#191919;--bg-active:#232325;--border:#232326;--border-soft:rgba(255,255,255,.12);--text:#f4f4f5;--text-2:#b2b2ba;--text-3:#9b9ba3;--accent:#d3d3d8;--danger:#f17770;--mac-control:#151517}' +
    '</style></head><body><div id="org-workspaces-dialog"><div class="org-workspaces-window"><div id="activity-test-host" class="org-bot-dashboard-host"></div></div></div></body></html>';
  await page.setContent(shell, { waitUntil: 'domcontentloaded' });
  for (const file of ['openbot-i18n.js', 'openbot-brand.js', 'openbot-produce-characters.js', 'openbot-characters.js', 'openbot-avatars.js', 'openbot-bot-dashboard.js']) {
    await page.addScriptTag({ content: read('renderer/' + file) });
  }
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  return { context, page, errors };
}

async function mount(page, query, snapshot) {
  await page.evaluate(({ query, snapshot }) => {
    window.__activityQueries = [];
    window.__botSelections = [];
    window.__hostQuery = { ...query };
    window.__dashboardController = window.OpenBotBotDashboard.mount(document.getElementById('activity-test-host'), {
      query, snapshot,
      onQueryChange(value) { window.__activityQueries.push(value); },
      onRefresh(value) { window.__activityQueries.push(value); },
      onSelectBot(botId, value) {
        window.__botSelections.push({ botId, query: value });
        const next = { ...value, botId, scope: 'class' };
        delete next.instanceId;
        window.__hostQuery = next;
        window.__dashboardController.setQuery(next);
      }
    });
  }, { query, snapshot });
}

async function update(page, snapshot) {
  await page.evaluate(value => window.__dashboardController.update(value), snapshot);
}

async function capture(page, name) {
  const file = path.join(output, name + '.png');
  await page.screenshot({ path: file });
  const layout = await page.evaluate(() => {
    const dialog = document.querySelector('#org-workspaces-dialog .org-workspaces-window');
    const dashboard = document.querySelector('#org-bot-dashboard');
    const controls = document.querySelector('#org-bot-dashboard-activity-controls');
    const trend = document.querySelector('.org-bot-dashboard-trend');
    return {
      viewport: { width: innerWidth, height: innerHeight },
      dialog: dialog && { x: dialog.getBoundingClientRect().x, y: dialog.getBoundingClientRect().y, width: dialog.getBoundingClientRect().width, height: dialog.getBoundingClientRect().height },
      dashboard: dashboard && { clientWidth: dashboard.clientWidth, scrollWidth: dashboard.scrollWidth },
      controls: controls && { x: controls.getBoundingClientRect().x, width: controls.getBoundingClientRect().width },
      trendRows: trend ? trend.querySelectorAll('tbody tr').length : 0,
      background: getComputedStyle(document.querySelector('#org-workspaces-dialog .org-workspaces-window')).backgroundColor,
      textColor: getComputedStyle(document.querySelector('.org-bot-dashboard-section-title')).color
    };
  });
  assert(fs.statSync(file).size > 5000, 'Screenshot should contain rendered pixels: ' + file);
  assert(layout.dialog && layout.dashboard && layout.dashboard.scrollWidth <= layout.dashboard.clientWidth + 1, JSON.stringify(layout));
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
    const query = { range: '7d', timeZone: 'Asia/Shanghai', scope: 'class' };
    const initial = makeSnapshot(query);
    const pageSet = [];
    for (const locale of ['zh-CN', 'en-US']) pageSet.push({ locale, ...(await makePage(locale)) });
    const zh = pageSet[0].page;
    for (const entry of pageSet) await mount(entry.page, query, initial);
    assert.equal(await zh.locator('#org-bot-dashboard-activity-range').inputValue(), '7d');
    assert.equal(await zh.locator('#org-bot-dashboard-activity-scope').inputValue(), 'class');
    assert.equal(await zh.locator('[data-activity-metric="active"]').innerText().then(text => text.includes('未记录终态')), true);
    assert.equal(await zh.locator('#org-bot-dashboard-activity-legacy').evaluate(node => node.open), false);
    assert.equal(await zh.locator('#org-bot-dashboard-activity-legacy').evaluate(node => node.textContent.includes('旧版已记录累计')), true);
    assert.equal(await zh.locator('.org-bot-dashboard-trend tbody tr').count(), 7);
    assert.equal(await zh.locator('[data-activity-partner="research"]').innerText().then(text => text.includes('结果未知 1')), true);
    record('7-day default shows separate interval measures, deduplicated partner results, coverage, and collapsed legacy totals');

    for (const entry of pageSet) {
      for (const colorScheme of ['light', 'dark']) {
        for (const width of [1440, 980]) {
          await entry.page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
          await entry.page.evaluate(value => { document.documentElement.dataset.theme = value; }, colorScheme);
          await entry.page.setViewportSize({ width, height: width === 1440 ? 900 : 820 });
          await update(entry.page, initial);
          await capture(entry.page, `${entry.locale}-${colorScheme}-${width}`);
        }
      }
    }
    record('production component renders light/dark, Chinese/English, at 1440 and 980 widths without horizontal overflow');

    const legacySummary = zh.locator('#org-bot-dashboard-activity-legacy > summary');
    await legacySummary.focus();
    await legacySummary.press('Enter');
    assert.equal(await zh.locator('#org-bot-dashboard-activity-legacy').evaluate(node => node.open), true);
    await legacySummary.press('Enter');
    assert.equal(await zh.locator('#org-bot-dashboard-activity-legacy').evaluate(node => node.open), false);
    await zh.locator('#org-bot-dashboard-activity-range').focus();
    await zh.locator('#org-bot-dashboard-activity-range').selectOption('custom');
    let requests = await zh.evaluate(() => window.__activityQueries);
    assert.equal(requests.at(-1).range, 'custom');
    assert.equal(requests.at(-1).timeZone, 'Asia/Shanghai');
    assert.equal(await zh.locator('#org-bot-dashboard-activity-from').count(), 1);
    let customQuery = { ...requests.at(-1), scope: 'class' };
    assert.equal(customQuery.from, '2026-10-24');
    assert.equal(customQuery.to, '2026-10-30');
    await zh.locator('#org-bot-dashboard-activity-from').fill('2026-10-03');
    await zh.locator('#org-bot-dashboard-activity-from').dispatchEvent('change');
    requests = await zh.evaluate(() => window.__activityQueries);
    assert.equal(requests.at(-1).from, '2026-10-03');
    await zh.locator('#org-bot-dashboard-activity-to').fill('2026-10-22');
    await zh.locator('#org-bot-dashboard-activity-to').dispatchEvent('change');
    requests = await zh.evaluate(() => window.__activityQueries);
    customQuery = requests.at(-1);
    assert.equal(customQuery.to, '2026-10-22');
    assert.equal(customQuery.timeZone, 'Asia/Shanghai');
    await update(zh, makeSnapshot(customQuery));
    assert.equal(await zh.locator('.org-bot-dashboard-activity-pending').count(), 0);
    record('custom date controls retain IANA time zone and emit inclusive UI date boundaries');

    await zh.locator('#org-bot-dashboard-activity-scope').focus();
    await zh.locator('#org-bot-dashboard-activity-scope').selectOption('instance');
    requests = await zh.evaluate(() => window.__activityQueries);
    let instanceQuery = requests.at(-1);
    assert.equal(instanceQuery.range, 'custom');
    assert.equal(instanceQuery.from, '2026-10-03');
    assert.equal(instanceQuery.to, '2026-10-22');
    assert.equal(instanceQuery.timeZone, 'Asia/Shanghai');
    assert.equal(instanceQuery.scope, 'instance');
    assert.equal(instanceQuery.instanceId, 'instance-brain-4');
    await update(zh, makeSnapshot(customQuery));
    assert.equal(await zh.locator('.org-bot-dashboard-activity-pending').count(), 1, 'old class-scope data must stay hidden after instance selection');
    await update(zh, makeSnapshot(instanceQuery));
    assert.equal(await zh.locator('.org-bot-dashboard-activity-pending').count(), 0);
    await capture(zh, 'zh-CN-dark-980-custom-instance');
    await zh.locator('#org-bot-dashboard-activity-instance').selectOption('instance-research-2');
    requests = await zh.evaluate(() => window.__activityQueries);
    instanceQuery = requests.at(-1);
    assert.equal(instanceQuery.instanceId, 'instance-research-2');
    assert.equal(instanceQuery.range, 'custom');
    await update(zh, makeSnapshot(instanceQuery));
    record('keyboard-accessible scope and instance controls preserve range/date/time zone and reject stale class responses');

    const todayQuery = { ...instanceQuery, range: 'today' };
    delete todayQuery.from; delete todayQuery.to;
    await zh.locator('#org-bot-dashboard-activity-range').selectOption('today');
    requests = await zh.evaluate(() => window.__activityQueries);
    const dispatchedToday = requests.at(-1);
    assert.equal(dispatchedToday.scope, 'instance');
    assert.equal(dispatchedToday.instanceId, 'instance-research-2');
    assert.equal(dispatchedToday.timeZone, 'Asia/Shanghai');
    assert.equal(await zh.locator('.org-bot-dashboard-activity-pending').count(), 1);
    await update(zh, makeSnapshot(instanceQuery));
    assert.equal(await zh.locator('.org-bot-dashboard-activity-pending').count(), 1, 'old custom-range response must not be displayed as today');
    await update(zh, makeSnapshot(dispatchedToday));
    assert.equal(await zh.locator('.org-bot-dashboard-activity-pending').count(), 0);
    record('range race leaves prior interval hidden until a response echoes the requested range and instance');

    await zh.locator('[data-activity-bot="research"]').click();
    const selection = await zh.evaluate(() => window.__botSelections.at(-1));
    assert.equal(selection.botId, 'research');
    assert.equal(selection.query.range, 'today');
    assert.equal(selection.query.scope, 'instance');
    assert.equal(selection.query.instanceId, 'instance-research-2');
    const hostBotQuery = await zh.evaluate(() => window.__hostQuery);
    assert.equal(hostBotQuery.range, 'today');
    assert.equal(hostBotQuery.timeZone, 'Asia/Shanghai');
    assert.equal(hostBotQuery.scope, 'class');
    assert.equal('instanceId' in hostBotQuery, false);
    assert.equal(await zh.locator('.org-bot-dashboard-activity-pending').count(), 1);
    await update(zh, makeSnapshot(dispatchedToday, { selectedBotId: 'research', activity: makeActivity(dispatchedToday, {
      summary: { invocations: 4, modelRequests: 5, completed: 2, failed: 1, active: 1, measuredDurationCount: 1, averageDurationMs: 900 },
      trend: [{ date: '2026-10-30', invocations: 4, modelRequests: 5, coverage: 'full' }]
    }) }));
    assert.equal(await zh.locator('.org-bot-dashboard-activity-pending').count(), 1, 'old Bot instance scope must not be reused for the new Bot');
    await update(zh, makeSnapshot(hostBotQuery, { selectedBotId: 'research', activity: makeActivity(hostBotQuery, {
      summary: { invocations: 4, modelRequests: 5, completed: 2, failed: 1, active: 1, measuredDurationCount: 1, averageDurationMs: 900 },
      trend: [{ date: '2026-10-30', invocations: 4, modelRequests: 5, coverage: 'full' }]
    }) }));
    assert.equal(await zh.locator('.org-bot-dashboard-activity-pending').count(), 0);
    assert.equal(await zh.locator('[data-activity-metric="invocations"] .org-bot-dashboard-activity-value').innerText(), '4');
    record('Bot switching carries the selected interval and instance and suppresses previous Bot data during the response gap');

    const currentQuery = await zh.evaluate(() => window.__hostQuery);
    const empty = makeSnapshot(currentQuery, { activity: makeActivity(currentQuery, {
      status: 'not-started', summary: { invocations: null, completed: null, failed: null, active: null, measuredDurationCount: null, averageDurationMs: null },
      trend: [], bots: [], partners: [], coverage: { since: null, retainedFrom: null, gaps: [], truncated: false, partialDay: false, reasons: [] }
    }) });
    await update(zh, empty);
    assert.equal(await zh.locator('.org-bot-dashboard-activity-empty').count(), 1);
    assert.equal(await zh.locator('[data-activity-metric="invocations"]').count(), 0);
    assert((await zh.locator('.org-bot-dashboard-activity-empty').innerText()).includes('未知'));
    const unavailable = makeSnapshot(currentQuery, { activity: makeActivity(currentQuery, { status: 'unavailable', summary: null, trend: [], bots: [], partners: [] }) });
    await update(zh, unavailable);
    assert.equal(await zh.locator('.org-bot-dashboard-activity-warning[role="alert"]').count(), 1);
    assert((await zh.locator('.org-bot-dashboard-activity-warning').innerText()).includes('不代表零'));
    const degradedActivity = makeActivity(currentQuery, { status: 'degraded', coverage: { since: '2026-10-22T08:10:00.000Z', retainedFrom: '2026-10-28T08:10:00.000Z', gaps: [{ from: '2026-10-26T00:00:00.000Z', to: '2026-10-27T00:00:00.000Z' }], truncated: true, partialDay: true, reasons: ['retention-limit'] }, partners: [{ botId: 'research', incoming: null, outgoing: 2, taskCount: 2, completed: 1, failed: 0 }] });
    await update(zh, makeSnapshot(currentQuery, { activity: degradedActivity }));
    assert.equal(await zh.locator('.org-bot-dashboard-activity-warning').count(), 1);
    assert((await zh.locator('[data-activity-partner="research"]').innerText()).includes('结果未知 未知'));
    assert((await zh.locator('.org-bot-dashboard-activity-coverage').innerText()).includes('较早记录已裁剪'));
    record('not-started, unavailable, partial coverage, null counts, and missing partner outcomes remain explicitly unknown');

    const readyZero = makeSnapshot(currentQuery, { activity: makeActivity(currentQuery, {
      status: 'ready', summary: { invocations: 0, modelRequests: 0, completed: 0, failed: 0, active: 0, measuredDurationCount: 0, averageDurationMs: null },
      trend: [{ date: '2026-10-30', invocations: 0, modelRequests: 0, coverage: 'full' }], bots: [], partners: [], coverage: { since: '2026-10-22T08:10:00.000Z', retainedFrom: '2026-10-22T08:10:00.000Z', gaps: [], truncated: false, partialDay: false, reasons: [] }
    }) });
    await update(zh, readyZero);
    assert.equal(await zh.locator('[data-activity-metric="invocations"] .org-bot-dashboard-activity-value').innerText(), '0');
    assert.equal(await zh.locator('.org-bot-dashboard-trend-value').innerText(), '0');
    record('known complete zero activity is shown as zero, distinct from unknown');

    const legacyQuery = await zh.evaluate(() => window.__hostQuery);
    const legacy = makeSnapshot(legacyQuery);
    delete legacy.activity;
    await update(zh, legacy);
    assert.equal(await zh.locator('#org-bot-dashboard-activity-range').count(), 0);
    assert.equal(await zh.locator('#org-bot-dashboard-summary').count(), 1);
    assert.equal(await zh.locator('#org-bot-dashboard-bots').count(), 1);
    record('snapshots without activity.status keep the existing compatibility view');

    const projected = projectSyntheticLedger(query, 'brain');
    assert.equal(projected.request.range, '7d');
    assert.equal(projected.request.scope, 'class');
    assert.equal(projected.summary.invocations, 5);
    assert.equal(projected.summary.modelRequests, 1);
    assert.equal(projected.summary.completed, 3);
    assert.equal(projected.summary.failed, 1);
    assert.equal(projected.partners.find(partner => partner.botId === 'research').incoming, 1);
    assert.equal(projected.partners.find(partner => partner.botId === 'research').outgoing, 1);
    assert.equal(projected.partners.find(partner => partner.botId === 'research').unknownResults, 1);
    assert.equal(projected.trend.find(point => point.date === '2026-10-24').invocations, null);
    assert.equal(projected.trend.find(point => point.date === '2026-10-24').coverage, 'none');
    assert.equal(projected.trend.find(point => point.date === '2026-10-27').invocations, 0);
    const realQuery = { ...query, botId: 'brain' };
    await zh.evaluate(value => window.__dashboardController.setQuery(value), realQuery);
    await update(zh, makeSnapshot(realQuery, { activity: projected }));
    assert.equal(await zh.locator('[data-activity-metric="invocations"] .org-bot-dashboard-activity-value').innerText(), '5');
    assert.equal(await zh.locator('[data-activity-metric="model-requests"] .org-bot-dashboard-activity-value').innerText(), '1');
    assert.equal(await zh.locator('[data-activity-partner="research"]').innerText().then(text => text.includes('结果未知 1')), true);
    assert.equal(await zh.locator('[data-activity-partner="research"]').innerText().then(text => text.includes('用户验收标记')), true);
    assert.equal(await zh.locator('.org-bot-dashboard-activity-warning').count(), 1, 'builder-reported partial current-day coverage must be visible before the metrics');
    const actualTrendRows = await zh.locator('.org-bot-dashboard-trend tbody tr').evaluateAll(rows => rows.map(row => {
      const track = row.querySelector('.org-bot-dashboard-trend-track');
      const bar = row.querySelector('.org-bot-dashboard-trend-bar');
      return {
        date: row.querySelector('th')?.textContent.trim(),
        value: row.querySelector('.org-bot-dashboard-trend-value')?.textContent.trim(),
        trackWidth: Number.parseFloat(getComputedStyle(track).width),
        barWidth: Number.parseFloat(getComputedStyle(bar).width)
      };
    }));
    const unknownTrendRow = actualTrendRows.find(row => row.date === '2026-10-24');
    const zeroTrendRow = actualTrendRows.find(row => row.date === '2026-10-27');
    const positiveTrendRow = actualTrendRows.find(row => row.date === '2026-10-25');
    assert.equal(unknownTrendRow.value, '未知');
    assert.equal(unknownTrendRow.barWidth, 0, 'unknown actual-query bins must not render a colored bar');
    assert.equal(zeroTrendRow.value, '0');
    assert.equal(zeroTrendRow.barWidth, 0, 'known zero actual-query bins must not render a colored bar');
    assert(positiveTrendRow.barWidth > 0 && positiveTrendRow.barWidth <= positiveTrendRow.trackWidth, 'positive actual-query bins must render a proportional colored bar');
    assert((await zh.locator('.org-bot-dashboard-activity-coverage').innerText()).includes('本视图仅统计当前可见的 Bot；已删除的伙伴不参与合计与排序。'));
    const enPage = pageSet.find(entry => entry.locale === 'en-US').page;
    await enPage.evaluate(value => window.__dashboardController.setQuery(value), realQuery);
    await update(enPage, makeSnapshot(realQuery, { activity: projected }));
    assert((await enPage.locator('.org-bot-dashboard-activity-coverage').innerText()).includes('This view includes currently visible Bots; removed partners are excluded from its totals and rankings.'));
    assert.equal(await enPage.evaluate(() => innerWidth), 980);
    const englishLayout = await enPage.locator('#org-bot-dashboard').evaluate(node => ({ clientWidth: node.clientWidth, scrollWidth: node.scrollWidth }));
    assert(englishLayout.scrollWidth <= englishLayout.clientWidth + 1, 'English coverage note must fit the 980px renderer without horizontal overflow');
    await capture(zh, 'actual-query-builder-activity');
    await zh.locator('[data-activity-partner="research"]').scrollIntoViewIfNeeded();
    await capture(zh, 'actual-query-builder-partners-lower');
    record('component accepts the actual buildBotActivity projection, including request echo, partial-day coverage, de-duplicated outcomes, and separate model requests');

    for (const entry of pageSet) assert.deepEqual(entry.errors, [], 'Renderer should not emit page errors');
  } catch (error) {
    failure = error;
    console.error(error.stack || error);
  } finally {
    if (browser) await browser.close();
    outputEvidence(!failure, failure);
    if (!failure) {
      fs.rmSync(temp, { recursive: true, force: false });
      console.log('Evidence: ' + output);
    } else {
      console.error('Evidence retained: ' + output);
      process.exitCode = 1;
    }
  }
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
