'use strict';

// Actual renderer and input, with one synthetic node-status IPC event. No
// desktop App, models, real account, external requests or system input.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright-core');

const source = path.resolve(__dirname, '..');
const run = process.argv[2];
assert.match(run || '', /^run\d{2}$/);
const r6Evidence = process.env.OPENBOT_SIDEBAR_HOME_R6_EVIDENCE;
assert(r6Evidence === undefined || r6Evidence === '1');
const evidence = path.join(path.dirname(source), r6Evidence ? 'evidence/sidebar-home-r6' : 'evidence/menu-close-fix');
const ownedTmp = path.join(evidence, r6Evidence ? 'tmp-' + run : 'tmp');
assert.equal(process.env.TMPDIR, ownedTmp);
const output = path.join(evidence, run);
fs.mkdirSync(output, { mode: 0o700 });
const base = path.join(__dirname, 'cua-computer-ui.e2e.js');
const boundary = '\n(async () => {\n  const browser = await chromium.launch';
const parts = fs.readFileSync(base, 'utf8').split(boundary);
assert.equal(parts.length, 2);
const { openFixture, chromiumPath } = vm.runInNewContext(parts[0] + '\n({openFixture,chromiumPath})', {
  require, __dirname, process: { env: { ...process.env, OPENBOT_CUA_UI_EVIDENCE: output } }, URL, console
}, { filename: base });

function addFixture() {
  const { state } = window.__cuaFixture;
  const a = state.bots[0], b = { ...structuredClone(a), id: 'owned_other', name: 'Other fixture Bot' };
  state.botMode = 'all';
  state.bots.push(b);
  const spaces = ['alpha', 'beta'].map(id => ({
    id, name: 'Fixture space ' + id, leaderBotId: a.id, memberBotIds: [a.id, b.id]
  }));
  const bridge = window.grokbot;
  bridge.orgWorkspaceState = async () => ({ ok: true, revision: 1, organizationRevision: 1, primaryBotId: a.id,
    bots: state.bots, spaces, organization: { primaryBotId: a.id, botIds: [a.id, b.id], spaces } });
  bridge.onNodeExecutionStatus = cb => { window.__menuTestStatus = cb; return () => {}; };
  bridge.onStateChanged = cb => { window.__menuTestState = cb; return () => {}; };
}

function withFixture(browser, external) {
  return { async newContext(options) {
    const context = await browser.newContext(options);
    return { close: () => context.close(), async newPage() {
      const page = await context.newPage();
      page.on('request', r => { if (/^https?:/.test(r.url())) external.push(r.url()); });
      return new Proxy(page, { get(target, key) {
        if (key === 'addInitScript') return (init, args) =>
          target.addInitScript('(' + init.toString() + ')(' + JSON.stringify(args) + ');(' + addFixture.toString() + ')();');
        const value = target[key];
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    } };
  } };
}

(async () => {
  const sha = file => crypto.createHash('sha256').update(fs.readFileSync(path.join(source, file))).digest('hex');
  const report = { head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim(),
    rendererSha256: sha('renderer/index.html'), testSha256: sha('test/header-more-refresh.e2e.js'),
    checks: [], external: [], pageErrors: [], pass: false };
  let browser, fixture;
  try {
    browser = await chromium.launch({ executablePath: chromiumPath(), headless: true, chromiumSandbox: true,
      args: ['--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-background-networking'] });
    fixture = await openFixture(withFixture(browser, report.external), { language: 'en', width: 1440 });
    report.pageErrors = fixture.errors;
    const { page } = fixture;
    page.setDefaultTimeout(5000);
    const trigger = page.locator('#btn-more'), menu = page.locator('#more-menu');
    const item = id => menu.locator('#' + id);
    const bot = id => page.locator('#bot-list [data-id="' + id + '"] .bot-select');
    const focusId = () => page.evaluate(() => document.activeElement?.id);
    const visibility = async (open) => {
      assert.equal(await menu.isVisible(), open, 'Actual menu visibility after operation');
      assert.equal(await trigger.getAttribute('aria-expanded'), String(open));
    };
    const open = async () => { await visibility(false); await trigger.click(); await visibility(true); };
    let revision = 0;
    const refresh = async () => {
      assert.equal(await page.evaluate(rev => {
        const before = document.querySelector('#btn-more');
        window.__menuTestStatus({ nodes: [], statusRevision: rev });
        return !!before && !before.isConnected && !!document.querySelector('#btn-more');
      }, ++revision), true, 'Synthetic IPC must actually replace the product header');
    };
    const step = async (name, action) => {
      try { await action(); report.checks.push({ name, pass: true }); console.log('PASS ' + name); }
      catch (error) { report.checks.push({ name, pass: false, error: error.message }); throw error; }
    };
    await page.waitForFunction(() => typeof window.__menuTestStatus === 'function' && typeof window.__menuTestState === 'function');
    await step('same Bot and space: background node status preserves menu, exact item focus and Escape', async () => {
      await open();
      await item('btn-task').press('End');
      assert.equal(await focusId(), 'toggle-config');
      await refresh(); await visibility(true);
      assert.equal(await focusId(), 'toggle-config');
      await page.keyboard.press('Escape'); await visibility(false);
      assert.equal(await focusId(), 'btn-more');
      await refresh(); await visibility(false);
      assert.equal(await focusId(), 'btn-more', 'All Bots preserves the exact closed-menu opener');
    });
    await step('Tab to composer, then refresh and Escape: close More without stealing focus', async () => {
      await trigger.press('Enter'); await visibility(true);
      await page.keyboard.press('End');
      assert.equal(await focusId(), 'toggle-config');
      for (let i = 0; i < 24 && await focusId() !== 'chat-input'; i++) await page.keyboard.press('Tab');
      assert.equal(await focusId(), 'chat-input'); await visibility(true);
      await refresh(); await visibility(true);
      assert.equal(await focusId(), 'chat-input');
      await page.keyboard.press('Escape'); await visibility(false);
      assert.equal(await focusId(), 'chat-input');
      await refresh(); await visibility(false);
      assert.equal(await focusId(), 'chat-input');
    });
    await step('outside pointer and actual Inspector menu choice both close without reopening', async () => {
      await open(); await page.locator('#chat-input').click(); await visibility(false);
      await refresh(); await visibility(false);
      await open(); await item('toggle-config').press('Enter'); await visibility(false);
      await page.locator('#cfg-name').waitFor({ state: 'visible' });
      await refresh(); await visibility(false);
      await page.locator('#inspector-close').click();
    });
    await step('keyboard Bot and content view changes discard open state without relying on outside pointer', async () => {
      await open(); await bot('owned_other').press('Enter'); await visibility(false);
      await page.locator('#bot-header .hd-name').getByText('Other fixture Bot', { exact: true }).waitFor();
      await bot('owned_cua').press('Enter'); await refresh(); await visibility(false);
      await open(); await page.locator('.view-tab[data-view="board"]').press('Enter'); await visibility(false);
      await page.locator('.view-tab[data-view="chat"]').press('Enter'); await refresh(); await visibility(false);
    });
    await step('Space picker handoff closes More; background Space change also clears open intent', async () => {
      const selectSpace = id => page.locator('#space-mode-menu [data-space-mode-select="' + id + '"]').click();
      const spaceTrigger = page.locator('#space-mode-trigger');
      const botName = page.locator('#bot-header .hd-name .bot-name');
      await open(); await item('btn-space-mode').press('Enter');
      assert.equal(await menu.isVisible(), false); // More button is temporarily the Space picker opener.
      await selectSpace('alpha'); await visibility(false);
      const sameBot = await botName.innerText();
      assert.match(await spaceTrigger.innerText(), /Fixture space alpha/);
      await open(); await refresh(); await visibility(true);
      assert.equal(await page.evaluate(() => {
        const old = document.querySelector('#btn-more');
        const state = structuredClone(window.__cuaFixture.state);
        window.__menuTestState({ ...state, botMode: 'space', activeSpaceId: 'beta', activeId: 'owned_cua' });
        return !!old && !old.isConnected;
      }), true, 'Space status event must actually replace the product header');
      await visibility(false);
      assert.match(await spaceTrigger.innerText(), /Fixture space beta/);
      assert.equal(await botName.innerText(), sameBot);
      await refresh(); await visibility(false);
      await open(); await spaceTrigger.press('Enter'); await visibility(false);
      await selectSpace('alpha'); await refresh(); await visibility(false);
      assert.match(await spaceTrigger.innerText(), /Fixture space alpha/);
    });
    await step('Space mode: closed More retains its exact opener; focused Space retains its own opener', async () => {
      const spaceTrigger = page.locator('#space-mode-trigger');
      await spaceTrigger.waitFor({ state: 'visible' });
      await open();
      await item('btn-jarvis-toggle').press('End');
      assert.equal(await focusId(), 'btn-market');
      await page.keyboard.press('Escape'); await visibility(false);
      assert.equal(await focusId(), 'btn-more');
      await refresh(); await visibility(false);
      assert.equal(await focusId(), 'btn-more', 'Space badge must not replace the original More opener');
      await refresh(); await visibility(false);
      assert.equal(await focusId(), 'btn-more', 'A repeated refresh must preserve the same opener');
      await spaceTrigger.focus();
      assert.equal(await focusId(), 'space-mode-trigger');
      await refresh(); await visibility(false);
      assert.equal(await focusId(), 'space-mode-trigger', 'The original Space opener must still be preserved');
    });
    await step('Space mode: a surviving sidebar control keeps focus across refresh and Escape', async () => {
      // Space mode hides the legacy #chat-input. The earlier All Bots group
      // covers real Tab-to-composer; here keep a visible, surviving control.
      await trigger.press('Enter'); await visibility(true);
      await page.locator('#ob-sidebar-account-trigger').focus();
      assert.equal(await focusId(), 'ob-sidebar-account-trigger'); await visibility(true);
      await refresh(); await visibility(true);
      assert.equal(await focusId(), 'ob-sidebar-account-trigger');
      await page.keyboard.press('Escape'); await visibility(false);
      assert.equal(await focusId(), 'ob-sidebar-account-trigger');
      await refresh(); await visibility(false);
      assert.equal(await focusId(), 'ob-sidebar-account-trigger', 'Closed-menu opener recovery must not steal surviving focus');
    });
    await step('Original Space opener disappears: production state refresh retains the existing More fallback', async () => {
      await page.locator('#space-mode-trigger').focus();
      assert.equal(await focusId(), 'space-mode-trigger');
      assert.equal(await page.evaluate(() => {
        const old = document.querySelector('#space-mode-trigger');
        const state = structuredClone(window.__cuaFixture.state);
        window.__menuTestState({ ...state, botMode: 'all', activeSpaceId: '', activeId: 'owned_cua' });
        return !!old && !old.isConnected && !document.querySelector('#space-mode-trigger');
      }), true, 'The original opener must actually be removed by the product render');
      await visibility(false);
      assert.equal(await focusId(), 'btn-more', 'Missing original opener falls back to existing production preference');
      await refresh(); await visibility(false);
      assert.equal(await focusId(), 'btn-more');
    });
    assert.deepEqual(report.external, []);
    assert.equal(report.pageErrors.length, 0);
    assert.equal(sha('renderer/index.html'), report.rendererSha256, 'Renderer changed during test');
    report.pass = true;
  } catch (error) {
    report.error = error.stack;
    console.error(error);
    process.exitCode = 1;
  } finally {
    if (fixture) await fixture.context.close();
    if (browser) await browser.close();
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
})();
