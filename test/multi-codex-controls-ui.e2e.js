#!/usr/bin/env node
'use strict';

// Isolated Chromium fixture for the App Server controls. All executor state,
// account identifiers and UI actions are synthetic; this does not launch Electron.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const repo = path.resolve(__dirname, '..');
const evidence = path.resolve(process.env.OPENBOT_UI_EVIDENCE ||
  '/Volumes/酷狼/Benchmark/OpenBot/runs/multi-codex-home-20261023/ui-controls');
const { chromium } = require('playwright-core');
const read = file => fs.readFileSync(path.join(repo, file), 'utf8');
const checks = [];
const screenshots = [];
const pageErrors = [];
fs.mkdirSync(evidence, { recursive: true });

function check(name, value) {
  assert.ok(value, name);
  checks.push(name);
  console.log('PASS ' + name);
}

function fixtureHtml() {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<base href="http://fixture.local/renderer/">' +
    '<style>' + read('renderer/openbot-macos.css') + read('renderer/openbot-executor-switch.css') +
    'body{display:block;min-width:0;margin:0;padding:48px 28px;height:auto;overflow:auto;background:var(--bg);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif}' +
    '#bot-header{display:flex;justify-content:center;min-height:48px}.header-identity{display:flex;align-items:center;gap:12px}' +
    '</style></head><body><header id="bot-header"><div class="header-identity"><span>Codex fixture Bot</span></div></header><span id="composer-executor-mount"></span></body></html>';
}

async function screenshot(page, name) {
  await page.screenshot({ path: path.join(evidence, name), fullPage: true, animations: 'disabled' });
  screenshots.push(name);
}

async function waitFor(page, predicate, message) {
  await page.waitForFunction(predicate, null, { timeout: 7000 }).catch(error => {
    throw new Error(message + ': ' + error.message);
  });
}

(async () => {
  const executablePath = process.env.OPENBOT_TEST_CHROMIUM || [
    '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].find(fs.existsSync);
  if (!executablePath || !fs.existsSync(executablePath)) throw new Error('No available headless Chromium executable was found.');
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-first-run', '--no-default-browser-check'] });
  let page;
  try {
    page = await browser.newPage({ viewport: { width: 1100, height: 760 }, colorScheme: 'light', reducedMotion: 'reduce' });
    page.setDefaultTimeout(7000);
    page.on('pageerror', error => pageErrors.push(String(error)));
    await page.route('**/*', route => {
      const url = route.request().url();
      if (url === 'http://fixture.local/renderer/assets/agent-logos/codex.svg') {
        return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: read('renderer/assets/agent-logos/codex.svg') });
      }
      return route.abort();
    });
    await page.setContent(fixtureHtml());
    await page.evaluate(() => {
      const clone = value => JSON.parse(JSON.stringify(value));
      const codex = {
        id: 'agent:codex', name: 'Codex', kind: 'native', available: true, transport: 'cli',
        transports: { cli: true, appserver: true },
        transportCapabilities: {
          cli: { modelSelectionSupported: true }, appserver: { modelSelectionSupported: true }
        },
        description: '一次性 exec 调用，使用 Codex workspace-write 沙箱；批准策略沿用本机配置'
      };
      window.fixture = {
        bot: { id: 'bot_codex_fixture', name: 'Codex fixture Bot', harness: '', agent: { id: 'codex', name: 'Codex', transport: 'cli' } },
        snapshot: {
          ok: true,
          binding: { executorId: 'agent:codex', transport: 'cli', model: 'gpt-5-codex', revision: 7, generation: 3 },
          state: { status: 'idle', busy: false, runId: null, reason: '' }, busy: false
        },
        calls: [], changed: null
      };
      window.OpenBotI18n = {
        locale: 'en',
        t(zh, en, params) {
          let value = this.locale === 'en' ? en : zh;
          for (const [key, replacement] of Object.entries(params || {})) value = value.replaceAll('{' + key + '}', String(replacement));
          return value;
        }
      };
      window.grokbot = {
        async listExecutors() {
          return { ok: true, defaultExecutorId: 'dsh', executors: [clone(codex)] };
        },
        async inspectExecutor() { return clone(window.fixture.snapshot); },
        async switchExecutor(request) {
          window.fixture.calls.push({ action: 'switchExecutor', request: clone(request) });
          const binding = window.fixture.snapshot.binding;
          window.fixture.snapshot = {
            ok: true,
            binding: { ...binding, model: request.model || '', revision: binding.revision + 1, generation: binding.generation + 1 },
            state: { status: 'idle', busy: false, runId: null, reason: '' }, busy: false
          };
          window.fixture.bot.agent.transport = request.transport;
          return clone(window.fixture.snapshot);
        },
        onStateChanged(callback) { window.fixture.changed = callback; return () => { window.fixture.changed = null; }; }
      };
    });
    await page.addScriptTag({ content: read('renderer/openbot-executor-switch.js') });
    await page.evaluate(() => window.OpenBotExecutorSwitch.init({
      bridge: window.grokbot,
      getActiveBot: () => window.fixture.bot,
      isChatView: () => true
    }));

    const trigger = page.locator('[data-executor-switch-trigger]');
    await trigger.waitFor({ state: 'visible' });
    await trigger.click();
    const overlay = page.locator('[data-executor-switch-overlay]');
    await overlay.waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('[data-executor-switch-options] [data-executor-id="agent:codex"]')?.getAttribute('aria-selected') === 'true');

    const option = page.locator('[data-executor-id="agent:codex"]');
    const description = await option.locator('.ob-executor-switch-option-description').innerText();
    check('Codex catalog copy explains both CLI and Home-bound App Server routes',
      description.includes('App Server: persistent Home session') && description.includes('Codex CLI: one-shot calls') &&
      !description.startsWith('One-shot exec calls in the Codex workspace-write sandbox'));

    const transport = page.locator('[data-executor-switch-transport]');
    check('The protocol control labels the persistent route as App Server', (await transport.locator('option').allInnerTexts()).includes('App Server'));
    await transport.selectOption('appserver');
    const submit = page.locator('[data-executor-switch-submit]');
    await waitFor(page, () => document.querySelector('.ob-executor-switch-footer-note')?.textContent.includes('Bind a Home to this Bot'), 'Home-bound App Server requirement');
    check('A CLI-bound BOT cannot switch to App Server before a Home is bound', await submit.isDisabled() &&
      (await page.locator('.ob-executor-switch-footer-note').innerText()).includes('Codex Accounts') &&
      await page.evaluate(() => fixture.calls.length === 0));
    await screenshot(page, '01-appserver-home-required-en-light-1100x760.png');

    await page.evaluate(() => {
      const binding = window.fixture.snapshot.binding;
      window.fixture.snapshot.binding = { ...binding, transport: 'appserver', model: '', codexHomeId: 'home_fixture_01', revision: 8, generation: 4 };
      window.fixture.bot.agent.transport = 'appserver';
      window.fixture.changed();
    });
    await waitFor(page, () => document.querySelector('.ob-executor-switch-footer-note')?.textContent.includes('persistent Home session'), 'bound Home note');
    check('A bound App Server explains persistent Home session and Home-default model behavior',
      (await page.locator('.ob-executor-switch-footer-note').innerText()).includes('empty model keeps that Home’s default') &&
      (await page.locator('[data-executor-switch-model]').getAttribute('placeholder')).includes('Home default'));

    await page.locator('[data-executor-switch-model]').fill('gpt-5.2-codex');
    check('Changing the App Server model enables only the explicit switch action', !await submit.isDisabled() &&
      await page.evaluate(() => fixture.calls.length === 0));
    await screenshot(page, '02-home-bound-appserver-model-en-light-1100x760.png');
    await submit.click();
    await waitFor(page, () => window.fixture.calls.some(call => call.action === 'switchExecutor'), 'App Server switch request');
    const call = await page.evaluate(() => window.fixture.calls[0]);
    check('The switch preserves the bound Home ID and sends the selected model',
      call.request.codexHomeId === 'home_fixture_01' && call.request.transport === 'appserver' &&
      call.request.model === 'gpt-5.2-codex' && call.request.expectedRevision === 8);
    check('The operation only changes the executor and does not start a run', await page.evaluate(() =>
      fixture.calls.every(item => item.action === 'switchExecutor')));

    if (pageErrors.length) throw new Error('Unexpected Chromium page errors: ' + pageErrors.join('\n'));
    fs.writeFileSync(path.join(evidence, 'verification.json'), JSON.stringify({
      ok: true, fixture: 'synthetic executor-picker / headless Chromium only', checks, screenshots, pageErrors
    }, null, 2) + '\n');
  } catch (error) {
    if (page) await page.screenshot({ path: path.join(evidence, 'failure.png'), fullPage: true }).catch(() => {});
    fs.writeFileSync(path.join(evidence, 'verification.json'), JSON.stringify({
      ok: false, fixture: 'synthetic executor-picker / headless Chromium only', checks, screenshots, pageErrors,
      error: String(error && error.stack || error)
    }, null, 2) + '\n');
    throw error;
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
