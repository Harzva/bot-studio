'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const source = process.env.OPENBOT_ORG_CHART_RECOVERY_RENDERER
  ? fs.readFileSync(process.env.OPENBOT_ORG_CHART_RECOVERY_RENDERER, 'utf8')
  : read('renderer/openbot-org-chart.js');
const targetCss = process.env.OPENBOT_ORG_CHART_RECOVERY_CSS
  ? fs.readFileSync(process.env.OPENBOT_ORG_CHART_RECOVERY_CSS, 'utf8')
  : read('renderer/openbot-org-chart.css');
const styles = ['macos', 'quiet-ui', 'org-workspaces'].map(name => read('renderer/openbot-' + name + '.css')).concat(targetCss).join('\n');
const executablePath = process.env.OPENBOT_TEST_CHROMIUM ||
  '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const evidence = process.env.OPENBOT_ORG_CHART_RECOVERY_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'org-chart-recovery-ui-'));
fs.mkdirSync(evidence, { recursive: true });

async function mount(browser, { missingPrimary = false, width = 980, colorScheme = 'light' } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 740 }, colorScheme });
  page.setDefaultTimeout(2000);
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.setContent('<!doctype html><html lang="en"><meta charset="utf-8"><div id="org-workspaces-dialog"><section class="org-workspaces-window">' +
    '<header class="org-workspaces-header">Spaces</header><div id="chart-host" class="org-chart-host"></div></section></div></html>');
  await page.addStyleTag({ content: '* { box-sizing: border-box; } :root { font: 14px system-ui; }\n' + styles });
  await page.evaluate(() => { window.OpenBotI18n = { locale: 'en', t: (_zh, en) => en }; });
  await page.addScriptTag({ content: read('renderer/org-chart-model.js') });
  await page.addScriptTag({ content: source });
  await page.evaluate(missingPrimary => {
    const state = window.fixture = { failures: false, opened: [], snapshot: {
      primaryBotId: missingPrimary ? '' : 'primary',
      bots: [
        { id: 'primary', name: 'Fixture Main Bot' },
        { id: 'chief', name: 'Fixture Lead', unsupportedReason: 'This workspace conversation is unavailable in the current execution environment. Select a supported API Bot that uses the organization workspace conversation backend before reopening this private conversation.' },
        { id: 'shared', name: 'Shared fixture Bot' },
        { id: 'other', name: 'Another fixture Bot' },
      ],
      spaces: Array.from({ length: 10 }, (_, index) => ({
        id: 'space-' + index, name: 'Fixture Space ' + index, leaderBotId: 'chief',
        memberBotIds: ['chief', 'shared', 'other'],
      })),
    } };
    const build = window.OpenBotOrgChartModel.build;
    window.OpenBotOrgChartModel = { build(snapshot) {
      if (state.failures) throw new Error('Fixture projection unavailable');
      return build(snapshot);
    } };
    window.controller = window.OpenBotOrgChart.mount(document.getElementById('chart-host'), {
      snapshot: state.snapshot, onOpenSpace: () => state.opened.push('space'), onOpenBot: () => state.opened.push('bot'),
      onOpenDashboard: () => state.opened.push('dashboard'),
    });
  }, missingPrimary);
  const chart = page.locator('#org-chart-view');
  await chart.waitFor();
  return { page, chart, errors };
}

const chartNode = (page, botId, spaceId) => page.locator('[data-node-id][data-bot-id="' + botId + '"][data-space-id="' + spaceId + '"]');
const focusedId = page => page.evaluate(() => document.activeElement.id);

const cases = [
  {
    name: 'snapshot-refresh-keeps-chart-control-focus',
    async run(page, screenshot) {
      const lost = [];
      await page.locator('#org-chart-fit').focus();
      await page.evaluate(() => controller.update(fixture.snapshot));
      if (await focusedId(page) !== 'org-chart-fit') lost.push('toolbar');
      await chartNode(page, 'shared', 'space-0').click();
      await page.locator('#org-chart-view-data').focus();
      await page.evaluate(() => controller.update(fixture.snapshot));
      await screenshot();
      if (await focusedId(page) !== 'org-chart-view-data') lost.push('details');
      assert.deepEqual(lost, []);
    },
  },
  {
    name: 'projection-retry-restores-selection-and-view',
    async run(page, screenshot) {
      const member = chartNode(page, 'shared', 'space-0');
      await member.press('Enter');
      const oldScroll = await page.locator('#org-chart-stage').evaluate(scroll => { scroll.scrollTop = 130; return scroll.scrollTop; });
      assert.ok(oldScroll > 0);
      await page.evaluate(() => { fixture.failures = true; controller.update(fixture.snapshot); });
      await page.locator('#org-chart-retry').waitFor();
      assert.equal(await page.locator('#org-chart-enter').count(), 0);
      await page.evaluate(() => { fixture.failures = false; });
      await page.locator('#org-chart-retry').press('Enter');
      await screenshot();
      assert.equal(await member.getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('#org-chart-stage').evaluate(scroll => scroll.scrollTop), oldScroll);
      assert.ok(await member.evaluate(node => node === document.activeElement));
    },
  },
  {
    name: 'linked-nodes-update-accessible-labels',
    async run(page, screenshot) {
      const first = chartNode(page, 'shared', 'space-0');
      const other = chartNode(page, 'shared', 'space-1');
      await first.press('Enter');
      await screenshot();
      assert.equal(await other.getAttribute('data-linked-bot'), 'true');
      assert.match(await other.getAttribute('aria-label'), /also appears in other spaces/);
      await chartNode(page, 'primary', '').press('Enter');
      assert.equal(await other.getAttribute('data-linked-bot'), null);
      assert.doesNotMatch(await other.getAttribute('aria-label'), /also appears in other spaces/);
    },
  },
  {
    name: 'missing-primary-has-no-locate-action',
    options: { missingPrimary: true },
    async run(page, screenshot) {
      await screenshot();
      assert.equal(await page.locator('#org-chart-fit').isVisible(), false);
      assert.equal(await page.locator('.org-chart-missing-ceo').isVisible(), true);
    },
  },
  {
    name: 'full-unavailable-reason-readable-in-narrow-chart',
    options: { width: 510, colorScheme: 'dark' },
    async run(page, screenshot) {
      await chartNode(page, 'chief', 'space-0').press('Enter');
      await screenshot();
      assert.equal(await page.locator('#org-chart-enter').isDisabled(), true);
      const warning = await page.locator('.org-chart-detail-warning').evaluate(node => ({
        width: node.clientWidth, scrollWidth: node.scrollWidth, height: node.clientHeight, lineHeight: parseFloat(getComputedStyle(node).lineHeight),
      }));
      assert.ok(warning.scrollWidth <= warning.width + 1 && warning.height >= warning.lineHeight * 2, JSON.stringify(warning));
    },
  },
];

(async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  const results = [];
  try {
    for (const item of cases) {
      const { page, chart, errors } = await mount(browser, item.options);
      try {
        await item.run(page, () => chart.screenshot({ path: path.join(evidence, item.name + '.png') }));
        assert.deepEqual(errors, []);
        assert.deepEqual(await page.evaluate(() => fixture.opened), []);
        results.push({ name: item.name, passed: true });
        console.log('PASS ' + item.name);
      } catch (error) {
        results.push({ name: item.name, passed: false, message: error.message, pageErrors: errors });
        console.error('FAIL ' + item.name + ': ' + error.message);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
  fs.writeFileSync(path.join(evidence, 'results.json'), JSON.stringify(results, null, 2) + '\n');
  if (results.some(result => !result.passed)) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
