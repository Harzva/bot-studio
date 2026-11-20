'use strict';

// Headless visual fixture for the native SuperTerminal renderer. It loads the
// real renderer/styles/xterm assets and mocks only the privileged host bridge.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const evidenceRoot = process.env.OPENBOT_TERMINAL_HISTORY_UI_EVIDENCE ||
  fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-superterminal-history-ui-'));
const runLogs = [];
const layoutEvidence = [];
const records = [
  { id: 'ok', command: 'pwd', output: '/workspace/visual-bot', status: 'succeeded', exitCode: 0, startedAt: Date.now() - 42000, durationMs: 12 },
  { id: 'failed', command: 'ls definitely_missing', output: 'No such file or directory', status: 'failed', exitCode: 2, startedAt: Date.now() - 33000, durationMs: 21 },
  { id: 'multiline', command: 'git status\npwd', output: 'branch main', status: 'succeeded', exitCode: 0, startedAt: Date.now() - 25000, durationMs: 14 },
  { id: 'tabbed', command: 'printf\tfoo', output: 'foo', status: 'succeeded', exitCode: 0, startedAt: Date.now() - 21000, durationMs: 4 },
  { id: 'running', command: 'npm run dev', output: 'Starting server…', status: 'running', startedAt: Date.now() - 9000 },
  { id: 'interrupted', command: 'sleep 30', output: '^C', status: 'interrupted', startedAt: Date.now() - 6000 },
  { id: 'output-truncated', command: 'git diff --stat', output: '… retained preview …', outputTruncated: true, status: 'failed', exitCode: 1, startedAt: Date.now() - 3000, durationMs: 31 }
];

function progress(step, detail) {
  const line = '[history-ui] ' + step + (detail ? ': ' + detail : '');
  runLogs.push(line);
  process.stdout.write(line + '\n');
}

async function createFixture(browser, variant) {
  const page = await browser.newPage({
    viewport: variant.width === 520 ? { width: 520, height: 720 } : { width: 980, height: 780 },
    colorScheme: variant.theme
  });
  page.setDefaultTimeout(3500);
  const browserErrors = [];
  page.on('console', message => {
    if (message.type() === 'error') browserErrors.push('console: ' + message.text());
  });
  page.on('pageerror', error => browserErrors.push('pageerror: ' + error.message));
  await page.setContent(`<!doctype html><html lang="${variant.language}"><head><meta charset="utf-8"></head><body>
    <div id="set-mask"></div>
    <main id="set-panel-apps"><section id="superterminal-section"><div id="superterminal-root"></div></section></main>
  </body></html>`, { waitUntil: 'domcontentloaded' });
  for (const filename of [
    'renderer/openbot-macos.css',
    'renderer/openbot-settings.css',
    'plugins/superterminal/renderer/xterm.css',
    'plugins/superterminal/renderer/openbot-superterminal.css',
    'renderer/openbot-dark-theme.css'
  ]) await page.addStyleTag({ path: path.join(root, filename) });
  await page.evaluate(({ language, historyRecords, startingFirst, endedShell }) => {
    window.fixtureLanguage = language;
    window.OpenBotI18n = {
      ready: Promise.resolve(),
      t: (zh, en, params) => {
        let value = language === 'zh' ? zh : en;
        for (const [key, replacement] of Object.entries(params || {})) value = value.replaceAll('{' + key + '}', String(replacement));
        return value;
      }
    };
    window.fixtureCalls = [];
    window.fixtureInitialReadCalls = 0;
    window.fixtureHistoryRecords = historyRecords;
    window.fixtureStartingFirst = startingFirst;
    window.fixtureEnded = false;
    window.fixtureCommandCalls = 0;
    window.fixtureRerunRejected = false;
    window.fixtureHistoryRejected = false;
    window.fixtureCopied = '';
    window.fixtureEndedShell = endedShell;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async text => { window.fixtureCopied = text; } }
    });
    window.grokbot = {
      loadState: async () => ({ bots: [{ id: 'visual-bot', name: 'Visual Bot', executionLocation: 'local' }] }),
      superterminalStatus: async () => ({ status: {
        installed: true,
        enabled: true,
        version: 'fixture',
        backend: 'headless PTY fixture',
        activeTerminals: 0,
        settings: { rows: 24, cols: 80, defaultLauncher: 'shell' },
        launchers: [{ id: 'shell', label: 'Shell', available: true }]
      } }),
      superterminalInvoke: async request => {
        fixtureCalls.push(request);
        const { operation, args } = request;
        if (operation === 'settings') return { revision: 1, settings: { rows: 36, cols: 110, defaultLauncher: 'shell' } };
        if (operation === 'list') return { cwd: '/workspace/visual-bot', terminals: [], launchers: [{ id: 'shell', label: 'Shell', available: true }] };
        if (operation === 'open') return { id: 'visual-terminal', launcher: 'shell', state: 'running', rows: 36, cols: 110 };
        if (operation === 'claim') return { lease: 'fixture-lease', nextSequence: 42 };
        if (operation === 'read') {
          const data = args.offset === 0 && fixtureInitialReadCalls++ < 2 ? '$ echo visual fixture\r\nvisual fixture\r\n$ ' : '';
          return { state: fixtureEnded ? 'exited' : 'running', data, nextOffset: args.offset + data.length, exitCode: fixtureEnded ? 0 : null };
        }
        if (operation === 'resize') return { rows: args.rows, cols: args.cols };
        if (operation === 'commands') {
          fixtureCommandCalls += 1;
          if (fixtureHistoryRejected) throw new Error('fixture history refresh failed');
          if (fixtureEndedShell) return { terminalId: args.terminalId, status: 'ended', records: fixtureHistoryRecords, total: 72, truncated: true };
          if (fixtureStartingFirst && fixtureCommandCalls === 1) return { terminalId: args.terminalId, status: 'starting', reason: 'Waiting for shell integration', records: [], total: 0, truncated: false };
          return { terminalId: args.terminalId, status: 'ready', records: fixtureHistoryRecords, total: 72, truncated: true };
        }
        if (operation === 'rerun') {
          if (fixtureRerunRejected) throw new Error('fixture transport disconnected');
          return { nextSequence: args.sequence + 1 };
        }
        return { ok: false, code: 'UNEXPECTED_OPERATION', message: 'Unexpected operation: ' + operation };
      },
      subscribeSuperterminalChanges: () => () => {}
    };
  }, { language: variant.language, historyRecords: records, startingFirst: !!variant.startingFirst, endedShell: !!variant.endedShell });
  await page.addScriptTag({ path: path.join(root, 'plugins/superterminal/renderer/xterm.js') });
  await page.addScriptTag({ path: path.join(root, 'plugins/superterminal/renderer/addon-fit.js') });
  await page.addScriptTag({ path: path.join(root, 'plugins/superterminal/renderer/openbot-superterminal.js') });
  await page.evaluate(() => {
    if (document.querySelector('#superterminal-dialog')) throw new Error('Asset execution mounted the optional surface early');
    if (!window.OpenBotSuperterminal.mount()) throw new Error('Could not activate the terminal surface');
  });
  return { page, browserErrors };
}

async function runVariant(browser, variant) {
  const { page, browserErrors } = await createFixture(browser, variant);
  const suffix = variant.language + '-' + variant.theme + '-' + variant.width;
  progress(suffix, 'renderer loaded');
  try {
    await page.waitForFunction(() => {
      const button = document.querySelector('#superterminal-open');
      return button && !button.disabled;
    }, null, { timeout: 4000 });
    await page.locator('#superterminal-open').click();
    await page.waitForFunction(() => document.querySelector('#superterminal-bot-select')?.options.length > 1, null, { timeout: 3000 });
    await page.locator('#superterminal-bot-select').selectOption('visual-bot');
    await page.waitForFunction(() => {
      const button = document.querySelector('#superterminal-new');
      return button && !button.disabled;
    }, null, { timeout: 3000 });
    await page.locator('#superterminal-new').click();
    await page.locator('#superterminal-take-control').waitFor({ state: 'visible', timeout: 3000 });
    await page.locator('#superterminal-take-control').click();
    await page.waitForFunction(() => document.querySelector('#superterminal-terminal-output .xterm'), null, { timeout: 3000 });
    if (variant.endedShell) {
      await page.evaluate(() => { window.fixtureEnded = true; });
      await page.waitForFunction(() => document.querySelector('#superterminal-terminal-state')?.dataset.state === 'exited', null, { timeout: 3000 });
    }
    const before = await page.locator('.superterminal-output-frame').evaluate(element => element.getBoundingClientRect().height);
    await page.locator('#superterminal-command-history > summary').click();
    await page.waitForFunction(() => document.querySelectorAll('#superterminal-history-list li[data-command-id]').length === 7, null, { timeout: 7000 });
    await page.waitForTimeout(300);

    const after = await page.locator('.superterminal-output-frame').evaluate(element => element.getBoundingClientRect().height);
    assert.equal(after, before, 'Expanding history must not collapse the live output viewport.');
    const tabsLayout = await page.locator('.superterminal-tabs').evaluate(element => {
      const container = element.getBoundingClientRect();
      const tab = element.querySelector('.superterminal-tab')?.getBoundingClientRect();
      return {
        containerHeight: container.height,
        tabHeight: tab?.height ?? 0,
        visibleTabHeight: tab ? Math.max(0, Math.min(tab.bottom, container.bottom) - Math.max(tab.top, container.top)) : 0,
        flexShrink: getComputedStyle(element).flexShrink
      };
    });
    assert(tabsLayout.tabHeight >= 26 && tabsLayout.visibleTabHeight >= tabsLayout.tabHeight - 1,
      'The session tab must remain fully visible while history is expanded: ' + JSON.stringify(tabsLayout));
    layoutEvidence.push({ variant: suffix, outputHeightBeforeExpansion: before, outputHeightAfterExpansion: after, tabsLayout });
    assert.equal(await page.locator('#superterminal-history-list li[data-command-id]').count(), 7);
    await page.screenshot({ path: path.join(evidenceRoot, 'native-history-' + suffix + '-expanded.png'), fullPage: false });
    await page.locator('.superterminal-dialog').evaluate(dialog => {
      const history = dialog.querySelector('#superterminal-command-history');
      dialog.scrollTop += history.getBoundingClientRect().top - dialog.getBoundingClientRect().top - 48;
    });
    await page.screenshot({ path: path.join(evidenceRoot, 'native-history-' + suffix + '-records.png'), fullPage: false });

    const argsForOpen = await page.evaluate(() => window.fixtureCalls.find(call => call.operation === 'open')?.args || null);
    assert.deepEqual(Object.keys(argsForOpen || {}).sort(), ['launcher', 'requestId'], 'Opening a terminal must leave dimensions to the selected Bot defaults.');
    assert.equal(await page.locator('[data-history-action="rerun"][data-command-id="multiline"]').isDisabled(), true);
    assert.equal(await page.locator('[data-history-action="rerun"][data-command-id="tabbed"]').isDisabled(), true);
    assert.equal(await page.locator('[data-history-action="rerun"][data-command-id="running"]').isDisabled(), true);
    assert.equal(await page.locator('[data-history-action="rerun"][data-command-id="interrupted"]').isDisabled(), true);
    assert.equal(await page.locator('[data-history-action="rerun"][data-command-id="output-truncated"]').isDisabled(), !!variant.endedShell,
      'Output truncation alone must not block replay; ended sessions still do.');
    assert.equal(await page.locator('[data-history-action="copy"][data-command-id="ok"]').isVisible(), true);
    await page.locator('[data-history-action="copy"][data-command-id="ok"]').click();
    await page.waitForFunction(() => window.fixtureCopied === 'pwd', null, { timeout: 1500 });
    await page.locator('#superterminal-history-list li[data-command-id="ok"] .superterminal-history-output-details > summary').click();
    assert.match(await page.locator('#superterminal-history-list li[data-command-id="ok"] .superterminal-history-output-full').innerText(), /workspace\/visual-bot/);
    await page.locator('#superterminal-history-list').evaluate(element => { element.scrollTop = 80; });
    const preservedScrollTop = await page.locator('#superterminal-history-list').evaluate(element => element.scrollTop);

    await page.evaluate(() => { window.fixtureHistoryRejected = true; });
    await page.locator('#superterminal-history-refresh').click();
    await page.waitForFunction(() => document.querySelector('#superterminal-history-status')?.dataset.state === 'error', null, { timeout: 1500 });
    assert.equal(await page.locator('#superterminal-history-list li[data-command-id]').count(), 7,
      'A history refresh error must preserve the previously loaded records.');
    assert.equal(await page.locator('#superterminal-history-list li[data-command-id="ok"] .superterminal-history-output-details').evaluate(element => element.open), true,
      'Refreshing history must preserve expanded output details by record ID.');
    assert.equal(await page.locator('#superterminal-history-list').evaluate(element => element.scrollTop), preservedScrollTop,
      'Refreshing history must preserve list scroll position.');
    await page.evaluate(() => { window.fixtureHistoryRejected = false; });
    await page.locator('#superterminal-history-refresh').click();
    await page.waitForFunction(() => document.querySelector('#superterminal-history-status')?.dataset.state === 'ready' ||
      /ended|结束/.test(document.querySelector('#superterminal-history-status')?.textContent || ''), null, { timeout: 1500 });

    await page.locator('#superterminal-history-search').fill('No Such File');
    await page.waitForFunction(() => document.querySelectorAll('#superterminal-history-list li[data-command-id]').length === 1);
    assert.equal(await page.locator('#superterminal-history-list li[data-command-id]').getAttribute('data-command-id'), 'failed');
    await page.locator('#superterminal-history-search').fill('');
    await page.locator('#superterminal-history-filter').selectOption('failed');
    await page.waitForFunction(() => document.querySelectorAll('#superterminal-history-list li[data-command-id]').length === 2);
    await page.locator('#superterminal-history-filter').selectOption('all');

    if (variant.endedShell) {
      assert.match(await page.locator('#superterminal-history-status').innerText(), /ended|结束/);
      assert.equal(await page.locator('[data-history-action="rerun"][data-command-id="ok"]').isDisabled(), true);
      const endedHistoryNote = await page.locator('.superterminal-history-note').innerText();
      assert.match(endedHistoryNote, /ended|结束/);
      assert.match(endedHistoryNote, /copy|复制/);
      assert.doesNotMatch(endedHistoryNote, /run again|take control|重跑会|接管输入/i);
      assert.match(await page.locator('#superterminal-command-note').innerText(), /ended|结束/);
      await page.screenshot({ path: path.join(evidenceRoot, 'native-history-' + suffix + '-ended.png'), fullPage: false });
    } else {
      await page.locator('[data-history-action="rerun"][data-command-id="ok"]').click();
      await page.waitForFunction(() => window.fixtureCalls.some(call => call.operation === 'rerun'), null, { timeout: 2500 });
      const rerun = await page.evaluate(() => window.fixtureCalls.find(call => call.operation === 'rerun'));
      assert.equal(rerun.args.commandId, 'ok');
      assert.equal(rerun.args.sequence, 42);
      await page.waitForFunction(() => document.querySelector('#superterminal-dialog-message')?.textContent.includes('sent') ||
        document.querySelector('#superterminal-dialog-message')?.textContent.includes('发送'), null, { timeout: 2500 });
      await page.screenshot({ path: path.join(evidenceRoot, 'native-history-' + suffix + '-rerun.png'), fullPage: false });

      await page.evaluate(() => { window.fixtureRerunRejected = true; });
      await page.locator('[data-history-action="rerun"][data-command-id="failed"]').click();
      await page.waitForFunction(() => window.fixtureCalls.filter(call => call.operation === 'rerun').length === 2 &&
        document.querySelector('#superterminal-take-control')?.hidden === false, null, { timeout: 2500 });
      await page.waitForTimeout(500);
      assert.equal(await page.evaluate(() => window.fixtureCalls.filter(call => call.operation === 'rerun').length), 2,
        'An uncertain rerun transport failure must not be retried.');
      assert.equal(await page.locator('#superterminal-command-input').isDisabled(), true,
        'Input must remain fenced until the user explicitly takes control again.');
    }

    const calls = await page.evaluate(() => window.fixtureCalls.map(call => ({ operation: call.operation, args: call.args })));
    assert(calls.some(call => call.operation === 'settings' && call.args && Object.keys(call.args).length === 0));
    assert(calls.some(call => call.operation === 'commands' && call.args && call.args.lastN === 50));
    await page.evaluate(() => window.OpenBotSuperterminal.dispose());
    assert.equal(await page.locator('#superterminal-dialog').count(), 0);
    assert.equal(await page.evaluate(() => window.OpenBotSuperterminal.mount()), true);
    assert.equal(await page.locator('#superterminal-dialog').count(), 1);
    assert.deepEqual(browserErrors, [], 'Browser console/page errors: ' + browserErrors.join('\n'));
    progress(suffix, '7 records, expandable output, filters, safe rerun gates, Bot defaults, no console errors');
  } catch (error) {
    const dom = await page.locator('body').innerText().catch(() => '<body unavailable>');
    const calls = await page.evaluate(() => window.fixtureCalls || []).catch(() => []);
    process.stderr.write('[history-ui] failure at ' + suffix + '\nDOM:\n' + dom + '\nAPI calls:\n' + JSON.stringify(calls, null, 2) + '\nBrowser errors:\n' + browserErrors.join('\n') + '\n');
    throw error;
  } finally {
    await page.close();
  }
}

async function main() {
  fs.mkdirSync(evidenceRoot, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  try {
    for (const variant of [
      { language: 'zh', theme: 'light', width: 980 },
      { language: 'en', theme: 'dark', width: 980, startingFirst: true },
      { language: 'en', theme: 'dark', width: 520, endedShell: true }
    ]) await runVariant(browser, variant);
    const currentScreenshots = [];
    for (const variant of [
      { language: 'zh', theme: 'light', width: 980 },
      { language: 'en', theme: 'dark', width: 980 },
      { language: 'en', theme: 'dark', width: 520 }
    ]) {
      const suffix = variant.language + '-' + variant.theme + '-' + variant.width;
      currentScreenshots.push('native-history-' + suffix + '-expanded.png', 'native-history-' + suffix + '-records.png');
      currentScreenshots.push('native-history-' + suffix + (variant.width === 520 ? '-ended.png' : '-rerun.png'));
    }
    const result = {
      schemaVersion: 1,
      completedAt: new Date().toISOString(),
      runner: 'node test/superterminal-history-ui.e2e.js',
      mode: 'headless Playwright Chromium; actual native renderer/CSS/xterm assets; mocked privileged Grokbot bridge',
      foregroundElectronLaunched: false,
      viewportVariants: [
        { language: 'zh', theme: 'light', width: 980, height: 780 },
        { language: 'en', theme: 'dark', width: 980, height: 780, firstHistoryStatus: 'starting then ready' },
        { language: 'en', theme: 'dark', width: 520, height: 720, historyStatus: 'ended' }
      ],
      assertions: [
        'Bot-specific settings are read and terminal open omits rows/cols',
        'History requests the latest 50 records and validates selected terminal identity',
        'Starting history refreshes until ready; ended history retains readable blocks',
        'History expansion preserves live output viewport height',
        'Search matches output, status filter narrows records, full retained output expands inline and full command copies',
        'Refresh errors preserve records, expanded output and list scroll position',
        'Multiline, tab/control, running, interrupted, ended and uncertain reruns are fenced',
        'Output truncation alone does not disable a complete command rerun',
        'Uncertain rerun transport failure is not retried and input remains fenced',
        'No browser console or page errors'
      ],
      outputViewportMeasurements: layoutEvidence,
      screenshots: currentScreenshots.map(name => path.join(evidenceRoot, name)),
      log: path.join(evidenceRoot, 'history-ui-run.log')
    };
    progress('result', path.join(evidenceRoot, 'history-ui-result.json'));
    fs.writeFileSync(result.log, runLogs.join('\n') + '\n');
    fs.writeFileSync(path.join(evidenceRoot, 'history-ui-result.json'), JSON.stringify(result, null, 2) + '\n');
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  process.stderr.write(error.stack + '\n');
  process.exitCode = 1;
});
