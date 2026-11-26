'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright-core');

const renderer = path.join(__dirname, '../renderer');
const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
const chrome = process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const evidence = process.env.OPENBOT_TOOLTIP_EVIDENCE;
const rail = html.match(/<nav id="app-rail"[\s\S]*?<\/nav>/)[0];
const tooltip = html.match(/<div id="sidebar-entry-tooltip"[\s\S]*?<\/div>/)[0];
const hiddenBots = html.match(/<button[^>]*id="btn-hidden-bots"[\s\S]*?<\/button>/)[0];

async function openRail(browser, { fallback = false } = {}) {
  const page = await browser.newPage({ viewport: { width: 980, height: 750 } });
  page.setDefaultTimeout(6000);
  await page.setContent(
    '<div id="app" style="display:flex;height:100vh">' + rail + tooltip +
    '<aside id="sidebar"><div class="side-navigation">' + hiddenBots +
    '</div><button type="button" id="outside">Outside</button><span id="prior-desc" hidden>Vault owner</span></aside></div>'
  );
  for (const name of ['openbot-macos.css', 'openbot-unified-workspace.css', 'openbot-dark-theme.css', 'openbot-rail-shortcuts.css']) {
    await page.addStyleTag({ path: path.join(renderer, name) });
  }
  await page.evaluate(forceFallback => {
    window.OpenBotI18n = { t: (zh, en) => document.documentElement.lang === 'en' ? en : zh };
    document.documentElement.lang = 'zh';
    document.documentElement.dataset.theme = 'light';
    const tip = document.querySelector('#sidebar-entry-tooltip');
    if (forceFallback) Object.defineProperty(tip, 'popover', { value: 'manual' });
    const vault = document.querySelector('#btn-studio-vault-rail');
    vault.hidden = false;
    vault.title = '切换资料库 · 工程资料库 (⌥⇧V)';
    vault.setAttribute('aria-label', '切换资料库 · 工程资料库');
    vault.setAttribute('aria-describedby', 'prior-desc');
    const hidden = document.querySelector('#btn-hidden-bots');
    hidden.hidden = false;
    hidden.title = '查看已隐藏的 2 个 Bot';
    hidden.setAttribute('aria-label', '打开隐藏空间，2 个 Bot');
    window.railClicks = 0;
    vault.addEventListener('click', () => window.railClicks++);
  }, fallback);
  await page.addScriptTag({ path: path.join(renderer, 'openbot-rail-shortcuts.js') });
  await page.evaluate(() => {
    const preferences = new Map();
    window.OpenBotRailShortcuts.init({ storage: {
      getItem: key => preferences.get(key),
      setItem: (key, value) => preferences.set(key, value)
    } });
  });
  return page;
}

test('sidebar tooltip follows the pointer and keyboard, describes the current action, and dismisses without moving focus', {
  skip: !fs.existsSync(chrome) && 'Set OPENBOT_TEST_CHROMIUM to a Chromium executable.',
  timeout: 30_000,
}, async t => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await openRail(browser);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const tip = page.locator('#sidebar-entry-tooltip');
  const vault = page.locator('#btn-studio-vault-rail');

  assert.equal(await tip.isHidden(), true);
  await vault.hover();
  await tip.waitFor({ state: 'visible' });
  assert.match(await tip.innerText(), /切换资料库 · 工程资料库 \(⌥⇧V\).*查看、创建或切换工作资料库/s);
  assert.equal(await tip.evaluate(node => node.popover !== 'hint' || node.matches(':popover-open')), true);
  assert.equal(await vault.getAttribute('title'), '');
  assert.equal(await vault.getAttribute('aria-describedby'), 'prior-desc sidebar-entry-tooltip');
  assert.equal(await page.evaluate(() => railClicks), 0);
  if (evidence) await page.screenshot({ path: path.join(evidence, 'sidebar-vault-tooltip-light.png') });

  await tip.hover();
  await page.waitForTimeout(230);
  assert.equal(await tip.isVisible(), true, 'the pointer can move onto the tooltip to read its content');
  await page.keyboard.press('Escape');
  assert.equal(await tip.isHidden(), true);
  assert.equal(await vault.getAttribute('aria-describedby'), 'prior-desc');
  assert.equal(await vault.getAttribute('title'), '切换资料库 · 工程资料库 (⌥⇧V)');
  assert.equal(await vault.getAttribute('aria-expanded'), 'false', 'tooltip visibility does not overwrite the Vault dialog state');

  const customize = page.locator('#btn-rail-customize');
  await customize.focus();
  await page.keyboard.press('Tab');
  await tip.waitFor({ state: 'visible' });
  assert.equal(await vault.evaluate(button => button === document.activeElement), true);
  await vault.evaluate(button => {
    document.documentElement.lang = 'en';
    document.documentElement.dataset.theme = 'dark';
    button.title = 'Switch Vault · Research Vault (Alt+Shift+V)';
    button.setAttribute('aria-label', 'Switch Vault · Research Vault');
  });
  assert.match(await tip.innerText(), /Switch Vault · Research Vault.*View, create, or switch workspace Vaults/s);
  if (evidence) await page.screenshot({ path: path.join(evidence, 'sidebar-vault-tooltip-dark.png') });
  await page.keyboard.press('Escape');
  assert.equal(await tip.isHidden(), true);
  assert.equal(await vault.evaluate(button => button === document.activeElement), true);
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => railClicks), 1);
  assert.equal(await tip.isHidden(), true);

  await page.locator('#btn-hidden-bots').hover();
  await tip.waitFor({ state: 'visible' });
  assert.match(await tip.innerText(), /查看已隐藏的 2 个 Bot.*View hidden Bots/s);
  await page.locator('#outside').hover();
  await tip.waitFor({ state: 'hidden' });
  await page.evaluate(() => {
    const menu = document.createElement('div');
    menu.id = 'open-menu';
    menu.popover = 'auto';
    menu.textContent = 'Open menu';
    document.body.appendChild(menu);
    menu.showPopover();
  });
  await page.evaluate(() => window.OpenBotRailShortcuts.addShortcut('local-agents'));
  await page.locator('#btn-rail-shortcut-local-agents').hover();
  await tip.waitFor({ state: 'visible' });
  assert.match(await tip.innerText(), /Discover and manage local CLI \/ ACP agents/);
  const menu = page.locator('#open-menu');
  assert.equal(await menu.isVisible(), true);
  await page.keyboard.press('Escape');
  assert.equal(await tip.isHidden(), true);
  assert.equal(await menu.isVisible(), true, 'Escape dismisses only the tooltip while it is visible');
  await page.keyboard.press('Escape');
  assert.equal(await menu.isHidden(), true);
  assert.equal(await page.locator('[role="tooltip"]').count(), 1);
  assert.deepEqual(errors, []);
});

test('the same tooltip stays within narrow windows when hint popovers are unavailable', {
  skip: !fs.existsSync(chrome) && 'Set OPENBOT_TEST_CHROMIUM to a Chromium executable.',
  timeout: 25_000,
}, async t => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await openRail(browser, { fallback: true });
  await page.setViewportSize({ width: 340, height: 490 });
  const tip = page.locator('#sidebar-entry-tooltip');
  const vault = page.locator('#btn-studio-vault-rail');
  await vault.evaluate(button => {
    button.title = '切换资料库 · ' + '长名称'.repeat(35) + ' (⌥⇧V)';
  });
  await vault.hover();
  await tip.waitFor({ state: 'visible' });
  const rect = await tip.boundingBox();
  assert(rect.x >= 8 && rect.y >= 8 && rect.x + rect.width <= 332 && rect.y + rect.height <= 482);
  assert.equal(await tip.getAttribute('popover'), null);
  await page.keyboard.press('Escape');
  assert.equal(await tip.isHidden(), true);
});
