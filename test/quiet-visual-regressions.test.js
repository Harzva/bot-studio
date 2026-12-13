'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const runRoot = '/Volumes/SanDisk/OpenBot/goal-1.0.39-20261212.cbAPh1wB';
const defaultOutput = path.join(runRoot, 'acceptance-13.6kPHf8rf', 'visual-app', 'quiet-regressions');
const output = path.resolve(process.env.OPENBOT_E2E_OUT || defaultOutput);
const temp = path.resolve(process.env.TMPDIR || path.join(runRoot, 'tmp'));
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
fs.mkdirSync(temp, { recursive: true, mode: 0o700 });
process.env.TMPDIR = temp;

function read(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}

function readHead(relative) {
  return execFileSync('git', ['show', `HEAD:${relative}`], { cwd: root, encoding: 'utf8' });
}

function summaryFixture() {
  return {
    ok: true,
    view: 'ceo',
    profile: { id: 'jarvis-fixture', name: '贾维斯', model: 'Qwen fixture', harness: 'API', executionLocation: 'local', isPrimary: true },
    summary: {
      botCount: 3,
      spaceCount: 2,
      invocations: 18,
      taskCount: 5,
      activeTasks: 2,
      doneTasks: 11,
    },
  };
}

test('quiet visual fixes preserve a single empty state, flat metrics, and modal backdrop', async t => {
  const candidates = [process.env.OPENBOT_TEST_CHROMIUM, chromium.executablePath(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  const executablePath = candidates.find(candidate => candidate && fs.existsSync(candidate));
  assert(fs.existsSync(executablePath), 'Installed Chromium must be available');
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(async () => browser.close());

  const before = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  await before.setContent('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><div id="org-workspaces-dialog"><div class="org-workspaces-window"><div class="org-workspaces-layout is-dashboard"><main id="dashboard-host" class="org-bot-dashboard-host"></main></div></div></div><button id="btn-skill-center">Skill center</button></body></html>');
  await before.addStyleTag({ content: ':root{--mac-scrim:rgb(25 25 30 / 24%);--bg-panel:#fff;--bg-hover:#f1f1f3;--text:#222226;--text-2:#51515a;--text-3:#686871;--border:#d3d3d9;--border-soft:#e0e0e5;--accent:#0866d5;}' });
  await before.addStyleTag({ path: path.join(root, 'renderer/openbot-org-workspaces.css') });
  await before.addStyleTag({ content: readHead('renderer/openbot-bot-dashboard.css') });
  await before.addStyleTag({ content: readHead('renderer/openbot-skill-center.css') });
  await before.addStyleTag({ content: readHead('renderer/openbot-quiet-ui.css') });
  await before.addStyleTag({ content: '#modal-mask:not(.hidden){position:fixed;inset:0;display:flex;align-items:center;justify-content:center;z-index:300}#modal-mask .modal{padding:24px;background:#fff;color:#222;border-radius:12px}' });
  await before.addScriptTag({ path: path.join(root, 'renderer/openbot-bot-dashboard.js') });
  await before.addScriptTag({ content: `
    window.OpenBotBotDashboard.mount(document.querySelector('#dashboard-host'), { snapshot: ${JSON.stringify(summaryFixture())} });
    window.grokbot = { skillCenter: async () => ({ ok: true, skills: [], links: [] }), n8nWorkflows: async () => ({ ok: true, instances: [] }) };
  ` });
  await before.addScriptTag({ content: readHead('renderer/openbot-skill-center.js') });
  await before.screenshot({ path: path.join(output, 'dashboard-gray-tiles-before-zh-light-1440.png') });
  await before.setViewportSize({ width: 980, height: 820 });
  await before.locator('#btn-skill-center').focus();
  await before.evaluate(() => window.OpenBotSkillCenter.open({ view: 'skills' }));
  await before.locator('#ob-skill-center-dialog .ob-skill-center-split').waitFor();
  assert.equal(await before.locator('#ob-skill-center-dialog .ob-skill-center-empty').count(), 2,
    'baseline source confirms the repeated empty state before the fix');
  await before.screenshot({ path: path.join(output, 'skill-center-duplicate-empty-before-zh-light-980.png') });
  await before.evaluate(() => {
    const stage = document.createElement('section');
    stage.innerHTML = '<p>Existing data management remains visible behind this dialog.</p><div id="modal-mask"><section class="modal">New Bot</section></div>';
    document.body.appendChild(stage);
  });
  assert.equal(await before.locator('#modal-mask').evaluate(node => getComputedStyle(node).backdropFilter), 'none',
    'baseline quiet UI disables backdrop blur');
  await before.screenshot({ path: path.join(output, 'new-bot-unblurred-backdrop-before-zh-light-980.png') });
  await before.close();

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  await page.setContent('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><div id="org-workspaces-dialog"><div class="org-workspaces-window"><div class="org-workspaces-layout is-dashboard"><main id="dashboard-host" class="org-bot-dashboard-host"></main></div></div></div><button id="btn-skill-center">Skill center</button></body></html>');
  await page.addStyleTag({ content: ':root{--mac-scrim:rgb(25 25 30 / 24%);--bg-panel:#fff;--bg-hover:#f1f1f3;--text:#222226;--text-2:#51515a;--text-3:#686871;--border:#d3d3d9;--border-soft:#e0e0e5;--accent:#0866d5;}' });
  await page.addStyleTag({ path: path.join(root, 'renderer/openbot-org-workspaces.css') });
  await page.addStyleTag({ path: path.join(root, 'renderer/openbot-bot-dashboard.css') });
  await page.addStyleTag({ path: path.join(root, 'renderer/openbot-skill-center.css') });
  await page.addStyleTag({ path: path.join(root, 'renderer/openbot-quiet-ui.css') });
  await page.addStyleTag({ content: '#modal-mask:not(.hidden){position:fixed;inset:0;display:flex;align-items:center;justify-content:center;z-index:300}#modal-mask .modal{padding:24px;background:#fff;color:#222;border-radius:12px}' });
  await page.addScriptTag({ path: path.join(root, 'renderer/openbot-bot-dashboard.js') });
  await page.addScriptTag({ content: `
    window.OpenBotBotDashboard.mount(document.querySelector('#dashboard-host'), { snapshot: ${JSON.stringify(summaryFixture())} });
    window.grokbot = {
      skillCenter: async () => ({ ok: true, skills: [], links: [] }),
      n8nWorkflows: async () => ({ ok: true, instances: [] })
    };
  ` });
  await page.addScriptTag({ path: path.join(root, 'renderer/openbot-skill-center.js') });

  const metricCount = await page.locator('#org-bot-dashboard-summary .org-bot-dashboard-metric').count();
  assert.equal(metricCount, 6, 'the primary summary still presents all six counts');
  for (const [width, expectedColumns] of [[1440, 3], [980, 3], [680, 2], [420, 1]]) {
    await page.setViewportSize({ width, height: width < 600 ? 850 : 900 });
    const layout = await page.locator('#org-bot-dashboard-summary .org-bot-dashboard-metrics').evaluate(node => {
      const grid = getComputedStyle(node);
      const metric = getComputedStyle(node.firstElementChild);
      return {
        columns: grid.gridTemplateColumns.split(' ').length,
        background: metric.backgroundColor,
        border: metric.borderTopWidth,
        direction: metric.flexDirection,
      };
    });
    assert.equal(layout.columns, expectedColumns, `summary grid at ${width}px`);
    assert.equal(layout.background, 'rgba(0, 0, 0, 0)', 'metrics have no gray tile fill');
    assert.equal(layout.border, '0px', 'metrics have no card border');
    assert.equal(layout.direction, 'row', 'each label stays beside its value');
    if (width === 1440 || width === 980) {
      await page.screenshot({ path: path.join(output, `dashboard-flat-zh-light-${width}.png`) });
    }
  }

  await page.setViewportSize({ width: 980, height: 820 });
  await page.locator('#btn-skill-center').focus();
  await page.evaluate(() => window.OpenBotSkillCenter.open({ view: 'skills' }));
  await page.locator('#ob-skill-center-dialog .ob-skill-center-split.is-empty').waitFor();
  assert.equal(await page.locator('#ob-skill-center-dialog .ob-skill-center-empty').count(), 1,
    'an empty catalog has one informative empty state');
  assert.equal(await page.locator('#ob-skill-center-dialog .ob-skill-center-detail-pane').count(), 0,
    'an empty catalog does not render a second empty detail panel');
  assert.equal(await page.locator('#ob-skill-center-dialog .ob-skill-center-list-pane').evaluate(node => getComputedStyle(node).borderTopWidth), '0px');
  await page.screenshot({ path: path.join(output, 'skill-center-single-empty-zh-light-980.png') });
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#ob-skill-center-dialog').evaluate(node => node.hidden), true,
    'Escape still closes the skill center');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-skill-center',
    'closing the skill center restores focus to its opener');

  await page.evaluate(() => {
    const stage = document.createElement('section');
    stage.id = 'modal-fixture';
    stage.innerHTML = '<p id="background-copy">Existing data management remains visible behind this dialog.</p><div id="modal-mask"><section class="modal">New Bot</section></div>';
    document.body.appendChild(stage);
  });
  const backdrop = await page.locator('#modal-mask').evaluate(node => ({
    filter: getComputedStyle(node).backdropFilter,
    webkitFilter: getComputedStyle(node).webkitBackdropFilter,
    background: getComputedStyle(node).backgroundColor,
  }));
  assert.match(backdrop.filter, /blur\(6px\)/, 'modal scrim blurs competing page text');
  await page.screenshot({ path: path.join(output, 'new-bot-blurred-backdrop-zh-light-980.png') });

  await page.close();
});
