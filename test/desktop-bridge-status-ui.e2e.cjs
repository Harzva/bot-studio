'use strict';

// Saving a Bot profile and checking the desktop connection are separate operations.
// No actual desktop client, credentials, network, or clipboard is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { prepare, settle, errors, unavailable } = require('./settings-ui-journey.e2e.cjs');
const out = process.env.OPENBOT_UI_EVIDENCE;
assert(out && path.isAbsolute(out));
fs.mkdirSync(out, { recursive: true, mode: 0o700 });
const frames = [], failures = [];
async function check(browser, language, width, colorScheme) {
  const page = await browser.newPage({ viewport: { width, height: 880 }, locale: language,
    colorScheme, hasTouch: width < 600, reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(8500);
  try {
    await prepare(page, { language, plan: false, connected: true });
    await page.locator('#set-tab-apps').click();
    const panel = page.locator('#desktop-bridges');
    await panel.waitFor({ state: 'visible' });
    await page.evaluate(async () => {
      const state = window.__testProbe = { mode: 'offline', attempts: [], queries: 0 };
      const ag = ready => ({ provider: 'antigravity', displayName: 'Antigravity Desktop',
        installed: true, configured: true, connected: ready, overallState: ready ? 'ready' : 'degraded',
        checks: [{ stage: 'connected', status: ready ? 'pass' : 'fail', label: 'Agent', detail: ready ? 'OK' : 'Offline' }] });
      const codex = { provider: 'codexhost', displayName: 'Codex Desktop', installed: true, configured: true,
        connected: true, overallState: 'ready', endpoint: { latencyMs: 14 } };
      const bridge = {
        desktopBridgesStatus: async () => {
          state.queries++;
          if (state.mode === 'error') return { ok: false, message: 'Status check unavailable' };
          if (state.mode === 'missing') return { ok: true, items: [codex] };
          if (state.mode === 'contradiction') return { ok: true, items: [{ ...ag(false), overallState: 'ready' }, codex] };
          if (state.mode === 'hold') await new Promise(resolve => { state.release = resolve; });
          return { ok: true, items: [ag(state.mode === 'online'), codex] };
        },
        antigravityMcpConnect: async req => {
          state.attempts.push(req);
          if (state.mode === 'refused') return { ok: false, message: 'Could not save the profile' };
          // A previously live agent can go offline before the next status check.
          return { ok: true, botName: 'Antigravity', status: ag(state.mode !== 'offline'), codexhost: codex };
        },
      };
      state.bridge = bridge;
      await window.OpenBotDesktopBridges.init({ root: document.getElementById('desktop-bridges-root'), bridge });
    });
    const status = page.locator('#desktop-bridges-status');
    const connect = panel.locator('[data-bridge-action="connect"]');
    const refresh = panel.locator('#desktop-bridges-refresh');
    const mode = value => page.evaluate(m => { window.__testProbe.mode = m; }, value);
    const read = () => page.evaluate(() => ({ writes: window.__testProbe.attempts.length,
      reads: window.__testProbe.queries }));
    const frame = async (state, valid, withPicture = true) => {
      await settle(page);
      const item = await panel.evaluate(el => {
        const status = el.querySelector('[role=status]');
        const cols = Array.from(el.querySelectorAll('[data-bridge-provider]'));
        return { state: status.dataset.state, text: status.textContent, overflow: el.scrollWidth - el.clientWidth,
          brands: cols.map(card => card.querySelector('[data-brand]')?.dataset.brand),
          ready: cols.filter(card => card.dataset.overallState === 'ready').map(card => card.dataset.bridgeProvider),
          controls: Array.from(el.querySelectorAll('button')).filter(b => b.getClientRects().length).map(b => {
            const r = b.getBoundingClientRect();
            return { left: r.left, right: r.right, height: r.height };
          }) };
      });
      const name = [language, width, colorScheme, state].join('-');
      const result = { name, ...item, ...await read() };
      frames.push(result);
      if (withPicture) await page.screenshot({ path: path.join(out, name + '.png'), animations: 'disabled' });
      if (!valid(item)) failures.push(name + ': ' + item.state + ' ' + item.text);
      if (item.overflow > 1 || item.controls.some(c => c.left < -1 || c.right > width + 1)) failures.push(name + ': overflow');
      return result;
    };
    const position = () => panel.evaluate(el => el.scrollIntoView({ block: 'center' }));
    const saved = item => item.state !== 'ok' && /已保存|saved/i.test(item.text) &&
      !/可直接开始对话|is connected to Bot Studio/i.test(item.text);
    await position();
    await refresh.focus();
    await frame('keyboard', r => r.brands.includes('agy') && r.brands.includes('codex'));
    await connect.hover();
    await frame('hover', () => true);
    assert.deepEqual(await read(), { writes: 0, reads: 1 });
    for (const state of ['offline', 'contradiction', 'error', 'refused', 'hold', 'online', 'missing']) {
      await mode(state);
      const before = await read();
      await connect.press('Enter');
      if (state === 'hold') {
        await page.waitForFunction(() => typeof window.__testProbe.release === 'function');
        assert(await refresh.isDisabled());
        assert(await connect.isDisabled());
        assert.equal(await page.evaluate(() => window.OpenBotDesktopBridges.connectAntigravity()), false);
        await frame('checking', r => r.state !== 'ok');
        await page.locator('#set-tab-apps').focus();
        await page.evaluate(() => window.__testProbe.release());
      }
      await page.waitForFunction(() => !document.getElementById('desktop-bridges-refresh').disabled);
      assert.deepEqual(await read(), { writes: before.writes + 1, reads: before.reads + Number(state !== 'refused') });
      const expectedFocus = state === 'hold' ? '#set-tab-apps' : state === 'missing'
        ? '#desktop-bridges-refresh' : '#desktop-bridges [data-bridge-action="connect"]';
      assert(await page.locator(expectedFocus).evaluate(el => el === document.activeElement),
        'focus follows the initiating control unless the user moved it during ' + state);
      await position();
      if (state === 'online') {
        await frame(state, r => r.state === 'ok' && r.text.includes('Antigravity'));
      } else if (state === 'refused') {
        await frame(state, r => r.state === 'error' && r.text.includes('Could not save the profile'));
      } else {
        await frame(state, r => saved(r) && !r.ready.includes('antigravity') && (state !== 'error' || r.state === 'error'), state !== 'hold');
      }
    }
    await mode('online');
    const before = await read();
    await refresh.click();
    await connect.waitFor({ state: 'visible' });
    assert.equal(await status.textContent(), '');
    assert.deepEqual(await read(), { writes: before.writes, reads: before.reads + 1 });
    assert(await page.evaluate(() => window.__testProbe.attempts.every(a => a.includeCodex === true)));
    // Older hosts may expose connect but no refresh. Do not wedge the panel busy.
    await page.evaluate(() => { delete window.__testProbe.bridge.desktopBridgesStatus; });
    await connect.press('Enter');
    await page.waitForFunction(() => document.getElementById('desktop-bridges-status').dataset.state === 'error');
    assert(await refresh.isEnabled());
    assert(await connect.isEnabled());
    await frame('unavailable', r => saved(r) && r.ready.length === 0);
    console.log('Checked', language, width, colorScheme, 'saving, live status, unavailable provider, reload and retry');
  } finally { await page.close(); }
}
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.OPENBOT_TEST_CHROMIUM, headless: true,
    args: ['--disable-background-networking', '--no-first-run'] });
  let ok = false;
  try {
    for (const args of [['zh-CN', 1440, 'light'], ['en', 980, 'dark'], ['zh-CN', 420, 'dark']]) await check(browser, ...args);
    assert.deepEqual(errors, []);
    assert.deepEqual(unavailable, []);
    assert.deepEqual(failures, []);
    ok = true;
  } finally {
    await browser.close();
    fs.writeFileSync(path.join(out, 'verification.json'),
      JSON.stringify({ ok, frames, failures, errors, unavailable }, null, 2) + '\n', { mode: 0o600 });
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
