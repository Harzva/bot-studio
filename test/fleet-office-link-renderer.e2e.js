#!/usr/bin/env node
'use strict';

// Production office renderer + projections. All Bots, tasks and usage here are synthetic.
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
const output = fs.mkdtempSync(path.join(evidenceRoot, 'fleet-office-link-'));
const temp = fs.mkdtempSync(path.join(tmpRoot, 'fleet-office-link-'));
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const { buildFleetOverview } = require('../src/fleet-overview');
const checks = [];
const screenshots = [];
let browser;

function record(name) { checks.push({ name, ok: true }); console.log('PASS ' + name); }

function fleetFixture() {
  const at = value => Date.parse(value);
  const base = { hostId: 'host-synthetic', source: 'task', kind: 'invocation', selection: 'unknown' };
  const done = { status: 'done' };
  const failed = { status: 'failed' };
  const records = [];
  const add = (id, botId, startedAt, extra = {}) => records.push({
    ...base, ...done, id, botId, startedAt: at(startedAt), endedAt: at(startedAt) + 2000, ...extra
  });
  add('brain-1', 'brain', '2026-11-05T01:00:00Z', { source: 'chat' });
  add('brain-2', 'brain', '2026-11-05T01:10:00Z', { source: 'chat' });
  add('brain-3', 'brain', '2026-11-05T01:20:00Z', { source: 'chat' });
  add('brain-4', 'brain', '2026-11-05T01:30:00Z', { source: 'chat' });
  add('brain-5', 'brain', '2026-11-05T01:40:00Z', { source: 'chat' });
  add('brain-6', 'brain', '2026-11-05T01:50:00Z', { source: 'chat' });
  add('brain-7', 'brain', '2026-11-05T02:00:00Z', { source: 'chat' });
  add('brain-8', 'brain', '2026-11-05T02:10:00Z', { source: 'chat' });
  add('research-1', 'research', '2026-11-06T01:00:00Z', { delegatorBotId: 'brain', taskId: 'research-1' });
  add('research-2', 'research', '2026-11-06T02:00:00Z', { delegatorBotId: 'brain', taskId: 'research-2' });
  add('research-3', 'research', '2026-11-06T03:00:00Z', { delegatorBotId: 'brain', taskId: 'research-3' });
  add('review-1', 'review', '2026-11-07T01:00:00Z', { ...failed, delegatorBotId: 'brain', taskId: 'review-1' });
  add('review-2', 'review', '2026-11-07T02:00:00Z', { ...failed, delegatorBotId: 'brain', taskId: 'review-2' });
  add('review-3', 'review', '2026-11-07T03:00:00Z', { ...failed, delegatorBotId: 'brain', taskId: 'review-3' });
  add('review-4', 'brain', '2026-11-07T04:00:00Z', { delegatorBotId: 'review', taskId: 'review-4' });
  add('review-5', 'brain', '2026-11-07T05:00:00Z', { delegatorBotId: 'review', taskId: 'review-5' });
  add('solo-1', 'solo', '2026-11-08T01:00:00Z');
  for (let i = 0; i < 6; i++) {
    records.push({ id: 'solo-model-' + i, hostId: 'host-synthetic', source: 'game-model', kind: 'model-request',
      botId: 'solo', startedAt: at('2026-11-08T02:00:00Z') + i });
  }
  return buildFleetOverview(records, new Set(['brain', 'research', 'review', 'solo', 'idle']));
}

function healthFixture() {
  return {
    ok: true, at: Date.parse('2026-11-08T12:00:00Z'), rows: [
      { id: 'brain', status: 'healthy', overall: 'healthy', checkedAt: Date.parse('2026-11-08T11:58:00Z'),
        layers: { bot: { status: 'healthy', score: 100 }, harness: { status: 'healthy', score: 100 }, model: { status: 'healthy', score: 100 } } },
      { id: 'research', status: 'degraded', overall: 'degraded', checkedAt: Date.parse('2026-11-08T11:57:00Z'),
        layers: { bot: { status: 'healthy', score: 100 }, harness: { status: 'healthy', score: 100 }, model: { status: 'degraded', score: 80 } } },
      { id: 'review', status: 'stale', overall: 'healthy', stale: true, checkedAt: Date.parse('2026-11-07T11:00:00Z'),
        layers: { bot: { status: 'healthy', score: 100 }, harness: { status: 'unverified', score: null }, model: { status: 'healthy', score: 100 } } },
      { id: 'solo', status: 'unhealthy', overall: 'unhealthy', checkedAt: Date.parse('2026-11-08T11:56:00Z'),
        layers: { bot: { status: 'healthy', score: 100 }, harness: { status: 'unhealthy', score: 0 }, model: { status: 'healthy', score: 100 } } }
    ]
  };
}

const bots = [
  { id: 'brain', name: '主脑', harness: 'dsh', avatar: 'orbit', color: '#8cc6e3' },
  { id: 'research', name: '资料伙伴', harness: 'dsh', avatar: 'sprout', color: '#a1c756' },
  { id: 'review', name: '审核伙伴', harness: 'pi', avatar: 'mochi', color: '#c3b4df' },
  { id: 'solo', name: '独行伙伴', harness: 'pi', avatar: 'pebble', color: '#e7a35d' },
  { id: 'idle', name: '待命伙伴', harness: 'dsh', avatar: 'peek', color: '#7f9cf5' }
];

function shell(locale, theme) {
  const vars = theme === 'dark'
    ? '--bg:#0a0a0b;--bg-side:#08080a;--bg-panel:#111113;--bg-hover:#191919;--bg-active:#232325;--border:#232326;--border-soft:rgba(255,255,255,.12);--text:#f4f4f5;--text-2:#b2b2ba;--text-3:#9b9ba3;--accent:#d3d3d8;--danger:#f17770'
    : '--bg:#ffffff;--bg-side:#f7f7f8;--bg-panel:#ffffff;--bg-hover:#f0f1f2;--bg-active:#eceef0;--border:#d7d8db;--border-soft:#e7e8ea;--text:#202124;--text-2:#4e5054;--text-3:#66696e;--accent:#0866d5;--danger:#a52d28';
  return '<!doctype html><html lang="' + (locale.startsWith('zh') ? 'zh-CN' : 'en') + '"><head><meta charset="utf-8"><style>' +
    read('plugins/virtual-office/renderer/openbot-habblaud-office.css') + '</style><style>:root{' + vars + '}' +
    'html,body{height:100%;margin:0;background:var(--bg);color:var(--text);font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}' +
    '#org-drawer{position:static;display:flex;flex-direction:column;box-sizing:border-box;width:min(780px,calc(100vw - 24px));height:100vh;padding:0 12px;background:var(--bg);color:var(--text);border:0}' +
    '#org-drawer .org-body{display:flex;flex:1;min-height:0;overflow:hidden;padding:10px 0 12px}' +
    '#office-host{display:flex;width:100%;min-width:0;min-height:0}' +
    '.ob-habblaud-avatar{display:grid;place-items:center;background:var(--bg-hover);color:var(--text-2)}' +
    '</style></head><body><aside id="org-drawer" data-work-tab="office"><div class="org-body"><div id="office-host"></div></div></aside></body></html>';
}

async function makePage(locale, theme, viewport) {
  const context = await browser.newContext({ viewport, locale, colorScheme: theme, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent(shell(locale, theme), { waitUntil: 'domcontentloaded' });
  for (const file of ['plugins/virtual-office/renderer/openbot-habblaud-projection.js',
    'renderer/openbot-fleet-office-link.js', 'plugins/virtual-office/renderer/openbot-habblaud-office.js']) {
    await page.addScriptTag({ content: read(file) });
  }
  await page.addScriptTag({ content: `
    window.__focusEvents = [];
    window.__dashboardOpens = 0;
    window.__healthOpens = 0;
    window.__refreshOpens = 0;
    window.__selectOpens = 0;
    window.OpenBotHabblaudRuntime = {
      initializeLocale() {},
      createWorld(canvas, store) {
        const world = {
          setOptions() {}, onSelect() { return () => {}; },
          select(selection) { window.__focusEvents.push({ type: 'select', selection }); },
          focusRoom(id) { window.__focusEvents.push({ type: 'room', id }); },
          focusAgent(id) { window.__focusEvents.push({ type: 'agent', id }); },
          zoomBy() {}, overview() {}, setSuspended() {}, destroy() {}
        };
        window.__world = world;
        return world;
      }
    };
  ` });
  return { context, page, errors };
}

async function mount(page) {
  await page.evaluate(({ bots, fleet, health }) => {
    window.__healthFixture = health;
    const project = window.OpenBotHabblaudProjection.create();
    const snapshot = project({ bots, activeId: 'brain', presence: id => ({ status: id === 'idle' ? 'idle' : 'working', label: '执行中' }) });
    const visible = new Set(snapshot.agents.map(agent => agent.id));
    const healthProjection = window.OpenBotFleetOfficeLink.projectHealth(window.__healthFixture, visible);
    window.__officeSnapshot = snapshot;
    window.__fleet = fleet;
    window.__officeOptions = {
      locale: document.documentElement.lang === 'en' ? 'en' : 'zh-CN',
      scopeKey: 'global', reducedMotion: true,
      fleet: window.OpenBotFleetOfficeLink.project(fleet, visible),
      fleetStatus: 'ready', fleetAt: Date.parse('2026-11-08T12:00:00Z'),
      health: healthProjection, healthStatus: 'ready', healthAt: Date.parse('2026-11-08T12:00:00Z'),
      onOpenDashboard() { window.__dashboardOpens++; },
      onOpenHealth() { window.__healthOpens++; },
      onRefreshFleet() { window.__refreshOpens++; },
      onSelectBot() { window.__selectOpens++; },
      avatarMarkup(agent) {
        return '<span class="ob-avatar" style="background:' + agent.openbot.color + '"></span>';
      }
    };
    window.OpenBotHabblaudOffice.mount(document.getElementById('office-host'), snapshot, window.__officeOptions);
  }, { bots, fleet: fleetFixture(), health: healthFixture() });
  await page.waitForTimeout(220);
  await page.evaluate(() => { window.__focusEvents = []; });
}

async function capture(page, name) {
  const file = path.join(output, name + '.png');
  await page.screenshot({ path: file, fullPage: true });
  assert(fs.statSync(file).size > 5000, 'Screenshot should contain rendered pixels: ' + file);
  const layout = await page.evaluate(() => {
    const office = document.querySelector('.ob-habblaud-office');
    const signals = document.querySelector('.ob-habblaud-fleet-signals');
    return {
      viewport: { width: innerWidth, height: innerHeight },
      office: { clientWidth: office.clientWidth, scrollWidth: office.scrollWidth, clientHeight: office.clientHeight },
      signals: { clientWidth: signals.clientWidth, scrollWidth: signals.scrollWidth, overflowX: getComputedStyle(signals).overflowX }
    };
  });
  assert(layout.office.scrollWidth <= layout.office.clientWidth + 1, JSON.stringify(layout));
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
    browser = await chromium.launch({ headless: true });
    const zh = await makePage('zh-CN', 'light', { width: 1440, height: 900 });
    await mount(zh.page);

    const panel = await zh.page.locator('[data-office-fleet]').evaluate(node => ({
      hidden: node.hidden, state: node.dataset.fleetState, text: node.innerText
    }));
    assert.equal(panel.hidden, false);
    assert.equal(panel.state, 'ready');
    assert.match(panel.text, /4\/5 个有记录/);
    assert.match(panel.text, /17 次调用/);
    assert.match(panel.text, /8 次派单/);
    assert.match(panel.text, /调度枢纽/);
    assert.match(panel.text, /交付瓶颈/);
    assert.match(panel.text, /资源热点/);
    assert.match(panel.text, /双向协作/);
    assert.match(panel.text, /协作孤岛/);
    record('ready fleet strip summarizes activity and all five signals');

    const rows = await zh.page.evaluate(() => Array.from(document.querySelectorAll('.ob-habblaud-agent-item')).map(item => {
      const button = item.querySelector('.ob-habblaud-agent');
      const rank = item.querySelector('.ob-habblaud-rank');
      const fleet = item.querySelector('.ob-habblaud-agent-fleet');
      return { id: button.getAttribute('data-office-actor'), rank: rank.hidden ? '' : rank.textContent,
        fleet: fleet.hidden ? '' : fleet.textContent, title: fleet.title, aria: button.getAttribute('aria-label') };
    }));
    assert.equal(rows.find(row => row.id === 'brain').rank, '#1');
    assert.equal(rows.find(row => row.id === 'research').rank, '#2');
    assert.equal(rows.find(row => row.id === 'review').rank, '#3');
    assert.equal(rows.find(row => row.id === 'idle').rank, '');
    assert.match(rows.find(row => row.id === 'brain').fleet, /10 次调用/);
    assert.match(rows.find(row => row.id === 'brain').fleet, /常找 资料伙伴 3/);
    assert.equal(rows.find(row => row.id === 'idle').fleet, '近 7 天无记录');
    assert.match(rows.find(row => row.id === 'brain').title, /未完成 3\/6/);
    assert.match(rows.find(row => row.id === 'brain').aria, /舰队：/);
    record('rows show rank badges, partner labels and explicit no-record state');

    const healthLine = await zh.page.locator('[data-office-health-line]').evaluate(node => ({
      hidden: node.hidden, state: node.dataset.healthState, text: node.innerText
    }));
    assert.equal(healthLine.hidden, false);
    assert.equal(healthLine.state, 'ready');
    assert.match(healthLine.text, /Bot 4\/4/);
    assert.match(healthLine.text, /Harness 2\/4/);
    assert.match(healthLine.text, /模型 3\/4/);
    const rowHealth = await zh.page.evaluate(() => Array.from(document.querySelectorAll('.ob-habblaud-agent-item')).map(item => {
      const health = item.querySelector('.ob-habblaud-agent-health');
      return { id: item.querySelector('[data-office-actor]').getAttribute('data-office-actor'),
        text: health.hidden ? '' : health.textContent, title: health.title,
        aria: item.querySelector('[data-office-actor]').getAttribute('aria-label') };
    }));
    assert.match(rowHealth.find(row => row.id === 'brain').text, /健康 B100 · H100 · M100/);
    assert.match(rowHealth.find(row => row.id === 'research').text, /M80/);
    assert.match(rowHealth.find(row => row.id === 'solo').text, /H0/);
    assert.match(rowHealth.find(row => row.id === 'solo').title, /Harness: 异常 0/);
    assert.match(rowHealth.find(row => row.id === 'research').aria, /健康：/);
    record('office rows show compact Bot/Harness/model health with accessible detail');

    const signals = await zh.page.evaluate(() => Array.from(document.querySelectorAll('[data-office-fleet-signal]:not([hidden])')).map(node => ({
      key: node.getAttribute('data-office-fleet-signal'), bot: node.getAttribute('data-office-fleet-bot'),
      text: node.innerText, aria: node.getAttribute('aria-label')
    })));
    assert.deepEqual(signals.map(item => item.key), ['hub', 'bottleneck', 'hotspot', 'reciprocal', 'isolated']);
    assert.match(signals.find(item => item.key === 'hub').text, /主脑 · 6 发出 \/ 2 个伙伴/);
    assert.match(signals.find(item => item.key === 'bottleneck').text, /主脑 · 3\/6 未完成/);
    assert.match(signals.find(item => item.key === 'hotspot').text, /独行伙伴 · 6 次模型请求/);
    assert.match(signals.find(item => item.key === 'reciprocal').text, /主脑 ⇄ 审核伙伴 · 5 次调用/);
    assert.match(signals.find(item => item.key === 'isolated').text, /1 个 · 独行伙伴/);
    assert.ok(signals.every(item => /在地图定位/.test(item.aria)));
    record('signals expose IDs, exact numbers and accessible locate labels');

    await zh.page.locator('[data-office-fleet-signal="hotspot"]').click();
    const focusEvents = await zh.page.evaluate(() => window.__focusEvents);
    assert(focusEvents.some(event => event.type === 'select' && event.selection.id === 'solo'));
    assert(focusEvents.some(event => event.type === 'room' && /harness:/.test(event.id)));
    assert.equal(await zh.page.evaluate(() => window.__selectOpens), 0);
    record('signal click locates the Bot without opening its chat');

    await zh.page.locator('[data-office-fleet-open]').click();
    assert.equal(await zh.page.evaluate(() => window.__dashboardOpens), 1);
    record('dashboard button opens the control center');

    await zh.page.locator('[data-office-health-open]').click();
    assert.equal(await zh.page.evaluate(() => window.__healthOpens), 1);
    record('health button opens the same health center without leaving the office context silently');

    await capture(zh.page, 'fleet-office-zh-light-1440');

    await zh.page.evaluate(() => {
      window.OpenBotHabblaudOffice.update(document.getElementById('office-host'), window.__officeSnapshot,
        { ...window.__officeOptions, fleet: null, fleetStatus: 'unavailable', fleetAt: null });
    });
    const unavailable = await zh.page.locator('[data-office-fleet]').evaluate(node => ({
      state: node.dataset.fleetState, text: node.innerText,
      retry: !node.querySelector('[data-office-fleet-retry]').hidden
    }));
    assert.equal(unavailable.state, 'unavailable');
    assert.match(unavailable.text, /舰队数据暂不可用/);
    assert.equal(unavailable.retry, true);
    await zh.page.locator('[data-office-fleet-retry]').click();
    assert.equal(await zh.page.evaluate(() => window.__refreshOpens), 1);
    record('unavailable fleet keeps a visible retry path');

    await zh.page.evaluate(() => window.OpenBotHabblaudOffice.update(document.getElementById('office-host'),
      window.__officeSnapshot, window.__officeOptions));
    await zh.page.setViewportSize({ width: 980, height: 760 });
    await zh.page.waitForTimeout(120);
    await capture(zh.page, 'fleet-office-zh-light-980');

    const en = await makePage('en', 'dark', { width: 980, height: 760 });
    await mount(en.page);
    const english = await en.page.locator('[data-office-fleet]').innerText();
    assert.match(english, /Bot fleet · Last 7 days/);
    assert.match(english, /with activity/);
    assert.match(english, /Dispatch hub/);
    assert.match(await en.page.locator('[data-office-actor="idle"] .ob-habblaud-agent-fleet').innerText(),
      /No records in 7 days/);
    await capture(en.page, 'fleet-office-en-dark-980');
    record('English and dark theme preserve labels and layout');

    const narrow = await makePage('zh-CN', 'light', { width: 430, height: 760 });
    await mount(narrow.page);
    const narrowLayout = await narrow.page.evaluate(() => {
      const office = document.querySelector('.ob-habblaud-office');
      const signals = document.querySelector('.ob-habblaud-fleet-signals');
      return { office: office.scrollWidth <= office.clientWidth + 1,
        signals: { clientWidth: signals.clientWidth, scrollWidth: signals.scrollWidth,
          overflowX: getComputedStyle(signals).overflowX } };
    });
    assert.equal(narrowLayout.office, true);
    assert.equal(narrowLayout.signals.overflowX, 'auto');
    assert(narrowLayout.signals.scrollWidth >= narrowLayout.signals.clientWidth);
    await capture(narrow.page, 'fleet-office-zh-light-640');
    record('narrow office keeps the page inside its width and scrolls signals');

    for (const session of [zh, en, narrow]) {
      assert.deepEqual(session.errors, []);
      await session.context.close();
    }
    record('no renderer errors');
  } catch (error) {
    failure = error;
  } finally {
    if (browser) await browser.close().catch(() => {});
    outputEvidence(!failure, failure);
    if (failure) {
      console.error(failure.stack || failure);
      console.error('EVIDENCE ' + output);
      process.exitCode = 1;
    } else {
      console.log('EVIDENCE ' + output);
    }
  }
})();
