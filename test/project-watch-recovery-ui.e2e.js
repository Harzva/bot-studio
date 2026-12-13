'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const source = process.env.OPENBOT_WATCH_RECOVERY_RENDERER
  ? fs.readFileSync(process.env.OPENBOT_WATCH_RECOVERY_RENDERER, 'utf8')
  : read('renderer/openbot-project-watch.js');
const css = ['macos', 'quiet-ui', 'project-watch'].map(name => read('renderer/openbot-' + name + '.css')).join('\n');
const executablePath = process.env.OPENBOT_TEST_CHROMIUM ||
  '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const evidence = process.env.OPENBOT_WATCH_RECOVERY_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'project-watch-recovery-ui-'));
fs.mkdirSync(evidence, { recursive: true });

async function mount(browser, { active = false, colorScheme = 'light', width = 800 } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 850 }, colorScheme });
  page.setDefaultTimeout(1650);
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.setContent('<!doctype html><html lang="en"><meta charset="utf-8"><main id="watch"></main></html>');
  await page.addStyleTag({ content: ':root { font: 14px system-ui; }\n' + css + '\nmain { max-width: 720px; margin: 12px auto; }' });
  await page.evaluate(() => { window.OpenBotI18n = { locale: 'en', t: (_zh, en) => en }; });
  await page.addScriptTag({ content: source });
  await page.evaluate(active => {
    const task = id => ({ id, goal: 'Task ' + id.toUpperCase(), status: 'ready', ownerBotRef: { id: 'ref-owner' } });
    const bot = (id, supervisorEligible) => ({ botId: id, name: 'Bot ' + id, botRef: { id: 'ref-' + id }, available: true, supervisorEligible });
    const fixture = window.fixture = {
      bots: [bot('primary', true), bot('secondary', true), bot('owner', false), bot('member', false)],
      tasks: ['a', 'b', 'c'].map(task), rootBudget: { modelRequests: 10, toolCalls: 10 },
      commands: [], failRead: false, holdRead: false,
    };
    const project = { projectId: 'fixture-project', projectName: 'Fixture project' };
    const bridge = {
      async projectWatchState() {
        if (fixture.failRead) { fixture.failRead = false; return { ok: false, message: 'Read unavailable' }; }
        if (fixture.holdRead) await new Promise(resolve => { fixture.releaseRead = resolve; });
        return { ok: true, value: {
          projectId: project.projectId,
          bots: fixture.bots, tasks: fixture.tasks, rootBudget: fixture.rootBudget,
          watch: active ? { projectId: project.projectId, id: 'fixture-watch', status: 'active', phase: 'observing',
            mode: 'observe', revision: 2 } : null,
        } };
      },
      projectWatchCommand(operation) {
        fixture.commands.push(operation.action);
        throw new Error('Read-only fixture attempted a command');
      },
    };
    const controller = window.controller = window.OpenBotProjectWatch.create({
      bridge, getScope: () => ({ spaceId: 'fixture-space', scopeRevision: 1 }),
    });
    controller.mount(document.getElementById('watch'), project);
  }, active);
  await page.locator(active ? '[data-pw-watch-id]' : '[data-pw-focus="open-watch-form"]').waitFor();
  return { page, errors };
}

const control = (page, key) => page.locator('[data-pw-focus="' + key + '"]');
const submit = page => control(page, 'start-project-watch');
async function openForm(page) {
  await control(page, 'open-watch-form').click();
  await control(page, 'objective').fill('Retain the drafted objective');
}
async function openAdvanced(page) {
  const advanced = page.locator('.pw-advanced');
  if (!(await advanced.evaluate(node => node.open))) await advanced.locator('summary').click();
  return advanced;
}

const cases = [
  {
    name: 'cached-watch-read-error-has-retry',
    options: { active: true },
    async run(page, screenshot) {
      await page.evaluate(() => { fixture.failRead = true; return controller.refresh(); });
      await screenshot();
      const retry = control(page, 'retry-watch-state');
      assert.equal(await retry.isVisible(), true);
      await retry.press('Enter');
      await page.locator('.pw-error').waitFor({ state: 'hidden' });
      assert.equal(await page.locator('[data-pw-watch-id="fixture-watch"]').count(), 1);
    },
  },
  {
    name: 'disappeared-supervisor-must-be-selected-again',
    async run(page, screenshot) {
      await openForm(page);
      await page.evaluate(() => { fixture.bots[0].supervisorEligible = false; return controller.refresh(); });
      await screenshot();
      assert.equal(await control(page, 'supervisorBotId').inputValue(), '');
      assert.equal(await submit(page).isDisabled(), true);
      await control(page, 'supervisorBotId').selectOption('secondary');
      assert.equal(await submit(page).isEnabled(), true);
    },
  },
  {
    name: 'reorder-uses-visible-task-order-after-status-change',
    async run(page, screenshot) {
      await openForm(page);
      await page.locator('input[value="advance"]').check();
      for (const id of ['a', 'b', 'c']) await control(page, 'task-' + id).check();
      await page.evaluate(() => { fixture.tasks[0].status = 'done'; return controller.refresh(); });
      await control(page, 'step-down-b').press('Enter');
      await screenshot();
      assert.deepEqual(await page.locator('.pw-step-title').allTextContents(), ['Task C', 'Task B']);
    },
  },
  {
    name: 'empty-quiet-hour-is-not-midnight',
    async run(page, screenshot) {
      await openForm(page);
      await openAdvanced(page);
      await control(page, 'quietEnabled').check();
      await openAdvanced(page);
      await control(page, 'quietStart').fill('');
      await screenshot();
      assert.equal(await submit(page).isDisabled(), true);
      await control(page, 'quietStart').fill('0');
      assert.equal(await submit(page).isEnabled(), true);
    },
  },
  {
    name: 'status-refresh-preserves-open-draft',
    async run(page, screenshot) {
      await openForm(page);
      const objective = control(page, 'objective');
      await objective.evaluate(input => input.setSelectionRange(7, 7));
      await page.evaluate(() => { fixture.holdRead = true; void controller.refresh(); });
      await page.waitForFunction(() => typeof fixture.releaseRead === 'function');
      await screenshot();
      assert.equal(await objective.isVisible(), true);
      assert.equal(await objective.inputValue(), 'Retain the drafted objective');
      assert.ok(await objective.evaluate(input => document.activeElement === input && input.selectionStart === 7));
      assert.equal(await submit(page).isDisabled(), true);
      await page.evaluate(() => fixture.releaseRead());
      await page.waitForFunction(() => !document.querySelector('[data-pw-focus="start-project-watch"]').disabled);
    },
  },
  {
    name: 'quiet-hours-keeps-advanced-settings-open',
    options: { colorScheme: 'dark', width: 580 },
    async run(page, screenshot) {
      await openForm(page);
      const advanced = await openAdvanced(page);
      await control(page, 'quietEnabled').check();
      await screenshot();
      assert.ok(await advanced.evaluate(node => node.open));
      assert.equal(await control(page, 'quietStart').isVisible(), true);
    },
  },
];

(async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  const results = [];
  try {
    for (const item of cases) {
      const { page, errors } = await mount(browser, item.options);
      try {
        await item.run(page, () => page.screenshot({ path: path.join(evidence, item.name + '.png'), fullPage: true }));
        assert.deepEqual(errors, []);
        assert.deepEqual(await page.evaluate(() => fixture.commands), []);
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
