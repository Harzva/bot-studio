'use strict';

// Real renderer styles and synthetic in-memory state only. No Electron,
// provider account, external network, or action click is used.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { prepare } = require('./settings-ui-journey.e2e.cjs');

const root = path.resolve(__dirname, '..');
const out = process.env.OPENBOT_PRIMARY_CONTRAST_EVIDENCE;
assert.ok(out && path.isAbsolute(out), 'Set OPENBOT_PRIMARY_CONTRAST_EVIDENCE to an absolute evidence directory');
fs.mkdirSync(out, { recursive: true, mode: 0o700 });
try { fs.chmodSync(out, 0o700); } catch (_) {}

const report = { ok: false, modes: [], samples: [], pageErrors: [], externalRequests: [], sourceFiles: {} };
const sourcePaths = [
  'renderer/openbot-settings-connections.css',
  'renderer/openbot-plugin-market.css',
  'renderer/openbot-skin-market.css',
  'renderer/openbot-feedback-proposals.css',
  'renderer/openbot-dark-theme.css',
  'renderer/openbot-macos.css',
  'renderer/openbot-buttons.css',
  'renderer/openbot-desktop-bridges.css',
  'renderer/openbot-desktop-plugins.css',
  'renderer/openbot-feedback-proposals.js',
  'renderer/openbot-skin-market.js',
  'test/primary-action-contrast.e2e.cjs',
];
for (const rel of sourcePaths) {
  report.sourceFiles[rel] = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex');
}

function contrastSnapshot(page, locator) {
  return locator.evaluate(el => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    function parse(css) {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const px = ctx.getImageData(0, 0, 1, 1).data;
      return [px[0], px[1], px[2], px[3] / 255];
    }
    function over(foreground, background) {
      const a = foreground[3];
      const outAlpha = a + background[3] * (1 - a);
      if (!outAlpha) return [0, 0, 0, 0];
      return [0, 1, 2].map(i => (foreground[i] * a + background[i] * background[3] * (1 - a)) / outAlpha).concat(outAlpha);
    }
    function luminance(color) {
      const rgb = color.slice(0, 3).map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
    }
    let background = [255, 255, 255, 1];
    const chain = [];
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) chain.unshift(node);
    for (const node of chain) {
      const css = getComputedStyle(node).backgroundColor;
      if (css && css !== 'rgba(0, 0, 0, 0)') background = over(parse(css), background);
    }
    const style = getComputedStyle(el);
    const foreground = parse(style.color);
    const l1 = luminance(foreground), l2 = luminance(background);
    const opacity = Number(style.opacity || 1);
    return {
      label: (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' '),
      color: style.color,
      backgroundColor: style.backgroundColor,
      effectiveBackground: background.slice(0, 3).map(Math.round),
      contrastRatio: Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(3)),
      opacity,
      fontSize: style.fontSize,
      focusVisible: el.matches(':focus-visible'),
      focused: el === document.activeElement,
      outline: style.outline,
      outlineColor: style.outlineColor,
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      outlineOffset: style.outlineOffset,
      bounds: (() => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })(),
    };
  });
}

async function focusUsingKeyboard(page, target) {
  const previous = await target.evaluateHandle(el => {
    const selector = 'button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),summary,[tabindex]:not([tabindex="-1"])';
    const list = Array.from(document.querySelectorAll(selector)).filter(node => {
      const r = node.getBoundingClientRect(), style = getComputedStyle(node);
      return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && node.tabIndex >= 0;
    });
    const index = list.indexOf(el);
    return list[index > 0 ? index - 1 : list.length - 1] || document.body;
  });
  try {
    await previous.asElement()?.focus();
    await page.keyboard.press('Tab');
    if (await target.evaluate(el => el === document.activeElement)) return;
    for (let i = 0; i < 32; i++) {
      await page.keyboard.press('Tab');
      if (await target.evaluate(el => el === document.activeElement)) return;
    }
  } finally { await previous.dispose(); }
  assert.fail('Keyboard Tab could not reach ' + await target.evaluate(el => el.outerHTML.slice(0, 180)));
}

async function exercise(page, mode, component, selector, cropSelector) {
  const target = page.locator(selector).first();
  await target.waitFor({ state: 'visible' });
  assert(await target.isEnabled(), mode + ' ' + component + ' action should be enabled in its synthetic ready state');
  await target.scrollIntoViewIfNeeded();
  const crop = page.locator(cropSelector).first();
  const states = [];
  const capture = async state => {
    const value = await contrastSnapshot(page, target);
    value.component = component;
    value.state = state;
    value.mode = mode;
    states.push(value);
    report.samples.push(value);
    assert(value.contrastRatio >= 4.5, `${mode}/${component}/${state} text contrast is ${value.contrastRatio}:1; expected at least 4.5:1`);
    if (state === 'focus') {
      assert.equal(value.focused, true, `${mode}/${component} keyboard focus should reach the action`);
      assert.equal(value.focusVisible, true, `${mode}/${component} action should expose its keyboard focus ring`);
      assert.notEqual(value.outlineStyle, 'none');
      assert.notEqual(value.outlineWidth, '0px');
    }
    const filename = `${mode}-${component}-${state}.png`;
    await crop.screenshot({ path: path.join(out, filename), animations: 'disabled', caret: 'hide' });
    value.screenshot = filename;
  };

  await page.mouse.move(0, 0);
  await capture('default');
  await target.hover();
  await capture('hover');
  await page.mouse.move(0, 0);
  await focusUsingKeyboard(page, target);
  await capture('focus');
  return states;
}

async function mountFeedbackFixture(page) {
  await page.waitForFunction(() => !!window.OpenBotFeedbackProposals);
  await page.evaluate(() => {
    window.__OPENBOT_FEEDBACK_PROPOSALS_NO_AUTO__ = true;
    const proposal = {
      id: 'contrast-visual-fixture', revision: 1, externalId: 'contrast-only',
      source: 'synthetic-fixture', appId: 'BotStudio', channel: 'test', category: 'ui',
      title: 'Primary action contrast fixture',
      description: 'Synthetic copy used only to verify rendered color contrast.',
      reporterName: 'Synthetic QA', allowedPaths: ['renderer/**'], status: 'pending_review',
      updatedAt: Date.now(), events: []
    };
    Object.assign(window.grokbot, {
      feedbackProposalsList: async () => ({ ok: true, proposals: [proposal],
        counts: { total: 1, pending: 1, pendingReview: 1, awaitingAcceptance: 0, needsUser: 0,
          active: 0, accepted: 0, rejected: 0, failed: 0, unknown: 0 },
        projects: [{ id: 'contrast-fixture-project', name: 'Contrast fixture project' }],
        goalWorkers: [{ id: 'contrast-fixture-worker', name: 'Codex fixture', kind: 'codex' }], goalSupervisors: [] }),
      feedbackProposalsDispatchL1: async () => ({ ok: true, proposal: { id: proposal.id, status: 'awaiting_acceptance' } }),
      feedbackProposalsAccept: async () => ({ ok: true, proposal: { id: proposal.id, status: 'accepted' } }),
      feedbackProposalsReject: async () => ({ ok: true, proposal: { id: proposal.id, status: 'rejected' } }),
      onFeedbackProposalsChanged: () => () => {}
    });
    window.__feedbackContrastController = window.OpenBotFeedbackProposals.init({ bridge: window.grokbot });
  });
  await page.locator('#btn-rail-feedback-proposals').waitFor({ state: 'visible' });
  await page.locator('#btn-rail-feedback-proposals').click();
  await page.locator('#feedback-proposals-dialog[open]').waitFor({ state: 'visible' });
}

async function runMode(browser, mode, colorScheme, explicitTheme) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en',
    colorScheme, hasTouch: false, reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => report.pageErrors.push(`${mode}: ${error.message}`));
  page.on('request', request => { if (/^https?:/.test(request.url())) report.externalRequests.push(`${mode}: ${new URL(request.url()).origin}`); });
  await page.route(/^https?:/, route => route.abort());
  const result = { mode, colorScheme, explicitTheme, accent: null, onAccent: null, accentInk: null, components: [] };
  try {
    await prepare(page, { language: 'en', plan: false, connected: true });
    await page.evaluate(theme => {
      const root = document.documentElement, body = document.body;
      root.removeAttribute('data-theme'); body.removeAttribute('data-theme'); body.classList.remove('dark');
      if (theme) {
        root.setAttribute('data-theme', theme);
        body.setAttribute('data-theme', theme);
        body.classList.toggle('dark', theme === 'dark');
      }
    }, explicitTheme);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    result.accent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
    result.onAccent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--on-accent').trim() || null);
    result.accentInk = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent-ink').trim() || null);

    await page.locator('#set-tab-apps').click();
    await page.locator('#desktop-bridges .desktop-bridge-connect').waitFor({ state: 'visible' });
    const heading = await page.evaluate(() => {
      const title = document.querySelector('#desktop-bridges-title')?.getBoundingClientRect();
      const refresh = document.querySelector('#desktop-bridges-refresh')?.getBoundingClientRect();
      return title && refresh ? { titleY: title.y, refreshY: refresh.y, titleHeight: title.height, refreshHeight: refresh.height } : null;
    });
    assert(heading && Math.abs(heading.titleY - heading.refreshY) < 18, `${mode} desktop bridge title and refresh should share a row`);
    result.bridgeHeading = heading;
    result.components.push(...await exercise(page, mode, 'bridge', '#desktop-bridges .desktop-bridge-connect', '#desktop-bridges'));

    await page.locator('#set-tab-plugins').click();
    const plugin = page.locator('#desktop-plugins-root .desktop-plugin-actions .btn.primary').first();
    await plugin.waitFor({ state: 'visible' });
    result.components.push(...await exercise(page, mode, 'plugin', '#desktop-plugins-root .desktop-plugin-actions .btn.primary', '#desktop-plugins-root'));

    await page.locator('#set-close').click();
    await page.locator('#btn-rail-skin').click();
    await page.locator('#ob-skin-dialog').waitFor({ state: 'visible' });
    await page.locator('#ob-skin-dialog .skin-card-customize > summary').first().click();
    result.components.push(...await exercise(page, mode, 'skin', '#ob-skin-dialog .skin-card-btn-primary', '#ob-skin-dialog'));
    await page.locator('#ob-skin-dialog .ob-skin-dialog-close').click();

    await mountFeedbackFixture(page);
    result.components.push(...await exercise(page, mode, 'feedback', '#feedback-proposals-dialog .ob-fp-btn-primary', '#feedback-proposals-dialog'));
    return result;
  } finally {
    report.modes.push(result);
    await page.close();
  }
}

(async () => {
  let browser;
  let failure = null;
  try {
    browser = await chromium.launch({ executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      headless: true, args: ['--disable-background-networking', '--disable-extensions', '--no-first-run'] });
    for (const mode of [
      ['system-light', 'light', null],
      ['system-dark', 'dark', null],
      ['explicit-light', 'dark', 'light'],
      ['explicit-dark', 'light', 'dark'],
    ]) await runMode(browser, ...mode);
    assert.deepEqual(report.pageErrors, []);
    assert.deepEqual(report.externalRequests, []);
    assert.equal(report.modes.length, 4);
    assert(report.modes.every(item => item.components.length === 12), 'Each theme mode must cover 4 components × default/hover/focus');
    report.ok = true;
  } catch (error) {
    failure = error;
  } finally {
    if (browser) await browser.close();
    report.error = failure ? (failure.stack || String(failure)) : null;
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  }
  if (failure) { console.error(failure); process.exitCode = 1; }
  else console.log(`PASS ${report.modes.length} theme modes; ${report.modes.reduce((sum, item) => sum + item.components.length, 0)} rendered contrast states`);
})().catch(error => { console.error(error); process.exitCode = 1; });
