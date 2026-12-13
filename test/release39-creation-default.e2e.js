'use strict';

// Real renderer and event listeners. In-memory account projections only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');

async function run(browser, width, language, colorScheme) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme });
  page.setDefaultTimeout(5000);
  const errors = [];
  try {
    await seed(page, { language, errors });
    assert.equal(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), colorScheme === 'dark');
    await page.evaluate(() => {
      const fx = window.__fixture;
      fx.homes = [];
      fx.catalogDefault = 'dsh';
      fx.codex = true;
      fx.bound = { mode: 'bound', key: 'id:abcdef123456', homeId: 'abcdef123456', source: 'registered',
        label: 'Work', shortTag: 'Work', accountReadVerified: true, authState: 'authenticated', available: true,
        probeStatus: 'ready', creationDefaultUntil: Date.now() + 90000 };
      fx.show = async (kind, extra = {}) => {
        const base = kind === 'bound' ? fx.bound : { ...fx.bound, source: 'default', key: 'default', mode: 'default', homeId: null };
        fx.homes = kind === 'none' ? [] : [{ ...base, ...extra }];
        await window.__openbotRefreshCodexBotHomes({ forceProbe: true });
      };
      window.grokbot.codexBotHomeAction = async () => ({ ok: true, homes: fx.homes });
      window.grokbot.listCreationExecutors = async () => ({ ok: true, defaultExecutorId: fx.catalogDefault, executors: [
        { id: 'dsh', name: 'DSH', kind: 'api', available: true },
        { id: 'pi', name: 'Pi Agent Core', kind: 'api', available: true },
        { id: 'agent:codex', name: 'Codex', kind: 'native', transport: 'appserver', available: fx.codex },
      ] });
    });
    const pick = page.locator('#m-executor'), home = page.locator('#m-codex-home');
    const open = async () => {
      await page.locator('#btn-sidebar-create').click();
      await page.locator('#btn-new-bot').click();
      await page.waitForFunction(() => document.querySelector('#m-executor')?.disabled === false);
    };
    const close = () => page.locator('#m-cancel').click();
    const project = (kind, extra) => page.evaluate(([k, x]) => window.__fixture.show(k, x), [kind, extra]);
    const screenshot = async name => {
      const dir = process.env.OPENBOT_UI_EVIDENCE;
      if (dir) {
        assert(path.isAbsolute(dir));
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        await page.screenshot({ path: path.join(dir, [name, language, colorScheme, width].join('-') + '.png') });
      }
    };
    await project('none');
    await open();
    assert.equal(await pick.inputValue(), 'dsh');
    await screenshot('default-dsh');
    await project('default');
    assert.equal(await pick.inputValue(), 'agent:codex');
    assert.equal(await home.inputValue(), 'default');
    const statusLabel = home.locator('option:checked');
    assert.match(await statusLabel.textContent(), language === 'en' ? /Signed in/ : /已登录/);
    await screenshot('verified-codex');
    await project('default', { quota: { primaryRemainingPercent: 64 }, shortQuotaText: '剩余 64%' });
    assert.match(await statusLabel.textContent(), language === 'en' ? /64% left/ : /剩余 64%/);
    await close();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-sidebar-create');
    for (const extra of [
      { accountReadVerified: false }, { authState: 'expired' }, { creationDefaultUntil: 1 },
      { authKind: 'chatgpt-plan' }, { isIsolated: true }, { available: false },
    ]) {
      await project('default', extra);
      await open();
      assert.equal(await pick.inputValue(), 'dsh');
      await close();
    }
    await project('none');
    await open();
    await page.locator('#m-executor-trigger').click();
    await page.locator('#m-executor-popover [data-executor-id="pi"]').click();
    await project('default');
    assert.equal(await pick.inputValue(), 'pi');
    await screenshot('manual-pi');
    await close();
    await project('bound');
    await open();
    assert.equal(await pick.inputValue(), 'agent:codex');
    assert.equal(await home.inputValue(), 'id:abcdef123456');
    await project('none');
    assert(await page.locator('#m-create').isDisabled());
    await close();
    // Lost, stale and out-of-order account projections must not change the identity on submit.
    await project('bound');
    await open();
    await project('bound', { accountReadVerified: false, creationDefaultUntil: null });
    assert(await page.locator('#m-create').isDisabled(), 'stale verification cannot be used to create a Bot');
    await project('bound');
    assert(!await page.locator('#m-create').isDisabled());
    await home.selectOption('id:abcdef123456');
    await project('default');
    assert(await page.locator('#m-create').isDisabled(), 'a lost manual binding must not fall back to the default account');
    assert.notEqual(await home.inputValue(), 'default');
    await home.selectOption('default');
    assert(!await page.locator('#m-create').isDisabled());
    await close();
    await project('none');
    await open();
    await page.evaluate(async () => {
      const fx = window.__fixture, bridge = window.grokbot, original = bridge.codexBotHomeAction;
      let release;
      bridge.codexBotHomeAction = () => new Promise(resolve => { release = resolve; });
      const earlier = window.__openbotRefreshCodexBotHomes({ forceProbe: true });
      bridge.codexBotHomeAction = original;
      await fx.show('none');
      release({ ok: true, homes: [fx.bound] });
      await earlier;
    });
    assert.equal(await pick.inputValue(), 'dsh', 'stale refresh discarded');
    await close();
    await project('bound', { source: 'scanned', homeId: null, key: 'path:/fixture', path: '/fixture', hasAuth: true });
    await open();
    await page.locator('#m-executor-trigger').click();
    await page.locator('#m-executor-popover [data-executor-id="agent:codex"]').click();
    assert.notEqual(await home.inputValue(), 'path:/fixture', 'require explicit choice before importing a detected account');
    await close();
    await page.evaluate(() => { window.__fixture.codex = false; window.__fixture.catalogDefault = 'agent:codex'; });
    await project('default');
    await open();
    assert.equal(await pick.inputValue(), 'dsh');
    await close();
    assert.deepEqual(errors, []);
    console.log('PASS', width, language, colorScheme, 'login, manual choice, missing Home, unavailable binary and isolated account');
  } catch (error) {
    console.error('Fixture diagnostic', JSON.stringify({ errors: errors.map(String).slice(0, 3),
      form: await page.evaluate(() => ({ open: !document.querySelector('#modal-mask').classList.contains('hidden'),
        reason: document.querySelector('#m-executor-note')?.textContent?.slice(0, 220),
        count: document.querySelector('#m-executor')?.options?.length, inventory: typeof window.grokbot.listCreationExecutors })) }));
    throw error;
  } finally { await page.close(); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.OPENBOT_TEST_BROWSER_EXECUTABLE || undefined });
  try {
    for (const language of ['zh-CN', 'en']) {
      for (const mode of ['light', 'dark']) {
        for (const width of [1440, 980]) await run(browser, width, language, mode);
      }
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
