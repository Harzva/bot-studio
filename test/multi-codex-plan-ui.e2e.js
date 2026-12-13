#!/usr/bin/env node
'use strict';

// Production renderer modules in isolated Chromium. All Homes, accounts,
// responses, login outcomes and model lists are synthetic local fixtures.
// This test never launches Electron, opens a browser, or contacts OpenAI.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const repo = path.resolve(__dirname, '..');
const evidence = path.resolve(process.env.OPENBOT_UI_EVIDENCE ||
  '/Volumes/酷狼/Benchmark/OpenBot/runs/multi-codex-home-20261023/ui-component/plan-ui');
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

async function waitFor(page, predicate, message) {
  await page.waitForFunction(predicate, null, { timeout: 8000 }).catch(error => {
    throw new Error(message + ': ' + error.message);
  });
}

async function shot(page, name) {
  await page.screenshot({ path: path.join(evidence, name), fullPage: true, animations: 'disabled' });
  screenshots.push(name);
}

async function refreshAndVerify(page, description) {
  const before = await page.evaluate(()=>fixture.calls.filter(c=>c.action==='status').length);
  await page.locator('[data-mc-action="refresh"]').click();
  await page.waitForFunction(n =>
    fixture.calls.filter(c=>c.action==='status').length>n &&
    document.querySelector('#multi-codex-home-status')?.dataset.state==='ready' &&
    document.querySelector('#multi-codex-home-message')?.dataset.state==='idle' &&
    document.querySelector('#multi-codex-home-message')?.textContent==='' &&
    !document.querySelector('[data-mc-action="refresh"]').disabled,before,{timeout:8000})
    .catch(error=>{throw new Error(description+': '+error.message);});
}

function fixtureHtml() {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<base href="http://fixture.local/renderer/">' +
    '<style>' + read('renderer/openbot-macos.css') + read('renderer/openbot-multi-codex-home.css') + read('renderer/openbot-executor-switch.css') +
    'body{display:block;min-width:0;margin:0;padding:28px 18px 42px;height:auto;overflow:auto;background:var(--bg);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif}' +
    '#bot-header{display:flex;justify-content:center;min-height:48px;margin-bottom:20px}.header-identity{display:flex;align-items:center;gap:12px}' +
    '#set-panel-apps{display:block!important;box-sizing:border-box;width:min(820px,100%);margin:0 auto;padding:0;overflow:visible}' +
    '#set-mask{position:absolute;width:0;height:0;overflow:hidden}' +
    '.chat-input-bar{width:min(820px,100%);margin:18px auto 0;padding:12px;border:1px solid var(--border-soft,var(--border));border-radius:10px;background:var(--bg-card,var(--bg))}' +
    '.composer{min-height:32px}.composer textarea{width:100%;min-height:48px;background:var(--bg);color:var(--text)}' +
    '</style></head><body>' +
    '<header id="bot-header"><div class="header-identity"><span>Plan fixture Bot</span></div></header><span id="composer-executor-mount"></span>' +
    '<main id="set-panel-apps"><article id="multi-codex-home-section" class="apps-card"><div id="multi-codex-home-root"></div></article></main>' +
    '<div class="chat-input-bar"><div class="chat-plan-usage" id="chat-plan-usage" role="status" aria-live="polite" aria-atomic="true" hidden>' +
    '<span id="chat-plan-usage-label"></span><div class="chat-plan-usage-actions">' +
    '<button type="button" id="chat-plan-usage-manage" data-chat-plan-action="usage"></button>' +
    '<button type="button" id="chat-plan-usage-cancel" data-chat-plan-action="cancel" hidden></button></div></div>' +
    '<div class="composer"><textarea aria-label="Message composer"></textarea></div></div></body></html>';
}

function initialStatus() {
  return {
    available: true,
    version: '0.3.0-fixture',
    registryPath: '/tmp/openbot-plan-ui/codex-homes.json',
    runtime: { available: true, path: '/tmp/openbot-plan-ui/bin/codex', source: 'local-cli' },
    plan: { available: true },
    homes: [{ id: 'home_plan_01', alias: 'planhome', label: 'ChatGPT Plan Home',
      path: '/tmp/openbot-plan-ui/managed/planhome', available: true, hasAuth: false, hasConfig: false,
      origin: 'create', authKind: 'native-codex', planEligible: true }],
    servers: [{ id: 'home_plan_01', state: 'stopped', pid: null, account: null, login: { status: 'idle' } }],
    bots: [{ id: 'bot_plan_fixture', name: 'Plan fixture Bot', busy: false,
      binding: { executorId: 'agent:codex', transport: 'appserver', model: '', codexHomeId: 'home_plan_01', revision: 8 } }],
    runs: []
  };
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
    page = await browser.newPage({ viewport: { width: 1100, height: 860 }, colorScheme: 'light', reducedMotion: 'reduce' });
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => pageErrors.push(String(error)));
    await page.route('**/*', route => {
      const url = route.request().url();
      if (url === 'http://fixture.local/renderer/assets/agent-logos/codex.svg') {
        return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: read('renderer/assets/agent-logos/codex.svg') });
      }
      if (url === 'http://fixture.local/renderer/assets/agent-logos/generic.svg') {
        return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: read('renderer/assets/agent-logos/generic.svg') });
      }
      return route.abort();
    });
    await page.setContent(fixtureHtml());
    await page.evaluate(initial => {
      const clone = value => JSON.parse(JSON.stringify(value));
      const alphaModels = [
        { id: 'gpt-plan-2', name: 'Plan Two' },
        { id: 'gpt-plan-1', name: 'Plan One' }
      ];
      const betaModels = [
        { id: 'gpt-plan-beta-b', name: 'Beta B' },
        { id: 'gpt-plan-beta-a', name: 'Beta A' }
      ];
      const codex = {
        id: 'agent:codex', name: 'Codex', kind: 'native', available: true, transport: 'appserver',
        transports: { cli: true, appserver: true },
        transportCapabilities: { cli: { modelSelectionSupported: true }, appserver: { modelSelectionSupported: true } },
        description: 'Codex fixture'
      };
      window.fixture = {
        locale: 'en',
        status: clone(initial),
        calls: [],
        listeners: [],
        stateListeners: [],
        failNext: '',
        bot: {
          id: 'bot_plan_fixture', name: 'Plan fixture Bot', harness: '',
          agent: { id: 'codex', name: 'Codex', transport: 'appserver', codexHomeId: 'home_plan_01' },
          executorBinding: { executorId: 'agent:codex', transport: 'appserver', codexHomeId: 'home_plan_01', model: '' }
        },
        executorSnapshot: {
          ok: true,
          binding: { executorId: 'agent:codex', transport: 'appserver', model: '', codexHomeId: 'home_plan_01', revision: 8, generation: 3 },
          state: { status: 'idle', busy: false, runId: null, reason: '' }, busy: false
        },
        emit(status) {
          this.status = clone(status);
          for (const listener of this.listeners.slice()) listener({ ok: true, status: clone(this.status) });
          for (const listener of this.stateListeners.slice()) listener();
        },
        replaceHome(update) {
          Object.assign(this.status.homes[0], clone(update));
          this.emit(this.status);
        }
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
        async multiCodexHomeAction(request) {
          const call = clone(request);
          window.fixture.calls.push(call);
          const status = window.fixture.status;
          const home = status.homes.find(item => item.id === (request.input && request.input.homeId) || item.id === 'home_plan_01');
          if (request.action === 'status') return { ok: true, status: clone(status) };
          if (request.action === 'planSignIn') {
            home.planLogin = { status: 'awaiting-browser', attemptId: 'attempt_fixture_01' };
            if (home.authKind === 'chatgpt-plan' && request.input.consent === true && home.planAccount) {
              home.planAccount.planEnabled = false;
            }
            window.fixture.emit(status);
            return { ok: true, plan: { login: clone(home.planLogin) } };
          }
          if (request.action === 'planCancelSignIn') {
            home.planLogin = { status: 'canceled', attemptId: 'attempt_fixture_01', error: 'CHATGPT_CONSENT_DECLINED' };
            if (!home.planAccount) { home.authKind = 'native-codex'; home.planEligible = true; }
            window.fixture.emit(status);
            return { ok: true, plan: { login: clone(home.planLogin) } };
          }
          if (request.action === 'planAcknowledge') {
            if (home.planAccount) home.planAccount.welcomeSeen = true;
            window.fixture.emit(status);
            return { ok: true, plan: {} };
          }
          if (request.action === 'planModels') {
            if (!home.planAccount || home.planAccount.status !== 'connected' || home.planAccount.planEnabled !== true) {
              return { ok: false, code: 'CHATGPT_PLAN_NOT_ENABLED' };
            }
            return { ok: true, models: clone(home.planAccount.id === 'acct_beta' ? betaModels : alphaModels) };
          }
          if (request.action === 'planUsage') return { ok: true };
          if (request.action === 'planSignOut') {
            if (home.planAccount) {
              home.planAccount.status = 'signed-out';
              home.planAccount.planEnabled = false;
              home.planAccount.remoteRevocationConfirmed = false;
            }
            window.fixture.emit(status);
            return { ok: true, plan: {} };
          }
          if (request.action === 'start' || request.action === 'stop' || request.action === 'refreshAccount') return { ok: true };
          return { ok: false, code: 'UNKNOWN_FIXTURE_ACTION' };
        },
        onMultiCodexHomeChanged(callback) {
          window.fixture.listeners.push(callback);
          return () => { window.fixture.listeners = window.fixture.listeners.filter(item => item !== callback); };
        },
        async listExecutors() { return { ok: true, defaultExecutorId: 'dsh', executors: [clone(codex)] }; },
        async inspectExecutor() { return clone(window.fixture.executorSnapshot); },
        async switchExecutor(request) {
          window.fixture.calls.push({ action: 'switchExecutor', request: clone(request) });
          const prior = window.fixture.executorSnapshot.binding;
          window.fixture.executorSnapshot = {
            ok: true,
            binding: { ...prior, model: request.model || '', revision: prior.revision + 1, generation: prior.generation + 1 },
            state: { status: 'idle', busy: false, runId: null, reason: '' }, busy: false
          };
          window.fixture.bot.executorBinding = { ...window.fixture.executorSnapshot.binding };
          window.fixture.bot.agent = { ...window.fixture.bot.agent, transport: request.transport, codexHomeId: request.codexHomeId };
          return clone(window.fixture.executorSnapshot);
        },
        onStateChanged(callback) {
          window.fixture.stateListeners.push(callback);
          return () => { window.fixture.stateListeners = window.fixture.stateListeners.filter(item => item !== callback); };
        }
      };
    }, initialStatus());
    await page.addScriptTag({ content: read('renderer/openbot-multi-codex-home.js') });
    await waitFor(page, () => document.querySelector('#multi-codex-home-status')?.dataset.state==='ready' &&
      document.querySelector('#multi-codex-home-manager-info')?.textContent.includes('CodexHome Manager 0.3.0-fixture'), 'initial Home status');
    const home = page.locator('#multi-codex-home-list .multi-home-row');
    await home.waitFor({ state: 'visible' });
    check('English/light UI shows one empty plan-eligible Home and a separate ChatGPT continue action',
      await home.locator('[data-mc-action="plan-sign-in"]').isVisible() &&
      await home.locator('[data-mc-login-type]').isVisible() &&
      !(await page.locator('#multi-codex-home-section').innerText()).includes('authorized to use ChatGPT plan'));
    await shot(page, '01-empty-eligible-en-light-1100x860.png');

    await home.locator('[data-mc-action="plan-sign-in"]').click();
    await waitFor(page, () => document.querySelector('.multi-home-plan-pending')?.textContent.includes('Waiting for ChatGPT sign-in'), 'pending plan login');
    check('Pending ChatGPT sign-in is cancellable and suppresses native account controls',
      await home.locator('[data-mc-action="plan-cancel-sign-in"]').isVisible() &&
      await home.locator('[data-mc-action="login"]').count() === 0 &&
      await home.locator('[data-mc-action="start"]').count() === 0 &&
      (await home.locator('.multi-home-facts').innerText()).includes('ChatGPT plan (sign-in pending)') &&
      (await home.locator('.multi-home-server').innerText()).includes('BOT tasks stay paused'));
    await page.evaluate(() => { fixture.locale = 'zh'; OpenBotI18n.locale = 'zh'; fixture.emit(fixture.status); });
    await waitFor(page, () => document.querySelector('.multi-home-plan-pending')?.textContent.includes('等待在浏览器'), 'Chinese pending copy');
    await page.setViewportSize({ width: 980, height: 720 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await shot(page, '02-pending-plan-dark-980x720.png');
    await home.locator('[data-mc-action="plan-cancel-sign-in"]').click();
    await page.evaluate(() => { fixture.locale = 'en'; OpenBotI18n.locale = 'en'; fixture.emit(fixture.status); });
    await waitFor(page, () => document.querySelector('.multi-home-plan-login-outcome')?.textContent.includes('was canceled'), 'canceled plan login outcome');
    check('Canceled first sign-in remains visible after the auth kind returns to native',
      await home.locator('.multi-home-plan-login-outcome').getAttribute('data-state') === 'idle' &&
      await home.locator('[data-mc-action="plan-sign-in"]').isVisible());

    await page.evaluate(() => fixture.replaceHome({ planLogin: { status: 'failed', attemptId: 'attempt_fixture_02', error: 'CHATGPT_BROWSER_FAILED' } }));
    await waitFor(page, () => document.querySelector('.multi-home-plan-login-outcome')?.textContent.includes('CHATGPT_BROWSER_FAILED'), 'failed plan login outcome');
    check('Failed sign-in displays a structured error without an authorized account',
      await home.locator('.multi-home-plan-login-outcome').getAttribute('data-state') === 'error' &&
      await home.locator('.multi-home-plan-account').count() === 0 &&
      await page.evaluate(() => !fixture.status.homes[0].planAccount));

    await page.evaluate(() => fixture.replaceHome({ planLogin: { status: 'idle' } }));
    await refreshAndVerify(page,'clear prior login result before config error');
    await page.evaluate(code => {
      fixture.locale = 'en'; OpenBotI18n.locale = 'en';
      const status = structuredClone(fixture.status);
      status.error = { code };
      fixture.emit(status);
    }, 'CHATGPT_CONFIG_UNSAFE');
    await waitFor(page, () => document.querySelector('#multi-codex-home-meta')?.textContent.includes('does not meet ChatGPT plan execution requirements'), 'unsafe plan config error in English');
    await page.locator('#multi-codex-home-connection-details-summary').click();
    await page.locator('#multi-codex-home-meta').waitFor({state:'visible'});
    const unsafeEnglish = await page.locator('#multi-codex-home-meta').innerText();
    await shot(page, 'preflight-config-unsafe-en-dark-980x720.png');
    await page.evaluate(() => {
      fixture.locale = 'zh'; OpenBotI18n.locale = 'zh';
      fixture.emit(fixture.status);
    });
    await waitFor(page, () => document.querySelector('#multi-codex-home-meta')?.textContent.includes('任务未发送'), 'unsafe plan config error in Chinese');
    const unsafeChinese = await page.locator('#multi-codex-home-meta').innerText();
    await page.evaluate(() => {
      const status = structuredClone(fixture.status);
      status.error = { code: 'CHATGPT_CONFIG_CHANGED' };
      fixture.emit(status);
    });
    await waitFor(page, () => document.querySelector('#multi-codex-home-meta')?.textContent.includes('检查后'), 'changed plan config error in Chinese');
    const changedChinese = await page.locator('#multi-codex-home-meta').innerText();
    await page.evaluate(() => {
      fixture.locale = 'en'; OpenBotI18n.locale = 'en';
      fixture.emit(fixture.status);
    });
    await waitFor(page, () => document.querySelector('#multi-codex-home-meta')?.textContent.includes('configuration changed after the check'), 'changed plan config error in English');
    const changedEnglish = await page.locator('#multi-codex-home-meta').innerText();
    check('Plan configuration preflight errors give bilingual retry guidance and state that no task was sent',
      unsafeEnglish.includes('does not meet ChatGPT plan execution requirements') &&
      unsafeEnglish.includes('task was not sent') &&
      unsafeChinese.includes('检查 Home 和项目配置后重试') && unsafeChinese.includes('任务未发送') &&
      changedEnglish.includes('configuration changed after the check') && changedEnglish.includes('task was not sent') &&
      changedChinese.includes('检查 Home 和项目配置后重试') && changedChinese.includes('任务未发送') &&
      !unsafeEnglish.includes('CHATGPT_CONFIG_UNSAFE') && !changedEnglish.includes('CHATGPT_CONFIG_CHANGED'));
    await page.evaluate(() => {
      const status = structuredClone(fixture.status);
      delete status.error;
      fixture.emit(status);
    });
    await waitFor(page, () => document.querySelector('#multi-codex-home-status')?.dataset.state==='ready' &&
      document.querySelector('#multi-codex-home-manager-info')?.textContent.includes('CodexHome Manager'), 'clear synthetic configuration error');

    await page.evaluate(() => fixture.replaceHome({ hasAuth: true, authKind: 'native-codex', planEligible: true,
      planLogin: { status: 'idle' }, planAccount: undefined }));
    check('A Home with native auth cannot start ChatGPT plan sign-in',
      await home.locator('[data-mc-action="plan-sign-in"]').count() === 0 &&
      (await home.innerText()).includes('already has native credentials'));

    await page.evaluate(() => fixture.replaceHome({ hasAuth: false, authKind: 'chatgpt-plan', planEligible: false,
      planLogin: { status: 'completed', attemptId: 'attempt_fixture_03' },
      planAccount: { id: 'acct_alpha', label: 'Plan Alpha · 00a001', email: 'alpha@example.invalid', status: 'connected',
        requiresSignIn: true, planEnabled: false, welcomeSeen: false, remoteRevocationConfirmed: null } }));
    await waitFor(page, () => document.querySelector('[data-mc-action="plan-enable-use"]'), 'missing-scope consent control');
    const modelCallsBeforeConsent = await page.evaluate(() => fixture.calls.filter(item => item.action === 'planModels').length);
    const planSignInCallsBeforeConsent = await page.evaluate(() => fixture.calls.filter(item => item.action === 'planSignIn').length);
    check('Missing plan scope keeps the explicit consent control and blocks model reads',
      await home.locator('[data-mc-action="plan-enable-use"]').isVisible() &&
      await home.locator('[data-mc-action="plan-sign-in"]').count() === 0 &&
      (await home.locator('.multi-home-plan-account').innerText()).includes('ChatGPT plan permission is required') &&
      await home.locator('[data-mc-action="plan-models"]').count() === 0 &&
      modelCallsBeforeConsent === 0);
    await refreshAndVerify(page,'refresh missing-scope snapshot');
    await shot(page, '03-missing-scope-consent-en-dark-980x720.png');
    await home.locator('[data-mc-action="plan-enable-use"]').click();
    await waitFor(page, () => document.querySelector('.multi-home-plan-pending'), 'consent reauthorization pending');
    const consentRequest = await page.evaluate((beforeCount) => {
      const requests = fixture.calls.filter(item => item.action === 'planSignIn');
      return requests.length === beforeCount + 1 ? requests[requests.length - 1] : null;
    }, planSignInCallsBeforeConsent);
    check('Missing-scope consent sends only the explicit consent request',
      !!consentRequest && consentRequest.input.homeId === 'home_plan_01' && consentRequest.input.consent === true &&
      Object.keys(consentRequest.input).sort().join(',') === 'consent,homeId');
    await page.evaluate(() => fixture.replaceHome({ planLogin: { status: 'completed', attemptId: 'attempt_fixture_03' },
      planAccount: { ...fixture.status.homes[0].planAccount, requiresSignIn: false, planEnabled: true, welcomeSeen: false } }));
    await waitFor(page, () => document.querySelector('.multi-home-plan-welcome'), 'first-use welcome');
    check('Successful explicit consent shows one-time use disclosure before verified use',
      (await home.locator('.multi-home-plan-welcome').innerText()).includes('only a completed task does') &&
      (await home.locator('.multi-home-plan-account').innerText()).includes('No completed use has been verified'));
    await home.locator('[data-mc-action="plan-acknowledge"]').click();
    await waitFor(page, () => fixture.status.homes[0].planAccount.welcomeSeen === true, 'welcome acknowledgment');
    check('The use disclosure acknowledgment is explicit and does not mark a call verified',
      await page.evaluate(() => fixture.status.homes[0].planAccount.verifiedUseAt == null));

    await page.setViewportSize({ width: 980, height: 720 });
    await page.emulateMedia({ colorScheme: 'light' });
    await home.locator('[data-mc-action="plan-models"]').click();
    await waitFor(page, () => document.querySelector('.multi-home-plan-model-state')?.textContent.includes('2 models loaded'), 'alpha plan models');
    check('Account model refresh keeps server-returned order and records no usage verification',
      await home.locator('[data-mc-plan-model-select] option').evaluateAll(options => options.map(item => item.value).filter(Boolean).join(',') === 'gpt-plan-2,gpt-plan-1') &&
      await page.evaluate(() => fixture.status.homes[0].planAccount.verifiedUseAt == null));
    await shot(page, '03-authorized-models-en-light-980x720.png');

    await page.evaluate(() => fixture.replaceHome({ planAccount: { ...fixture.status.homes[0].planAccount,
      id: 'acct_beta', label: 'Plan Beta · 00b002', email: 'beta@example.invalid', welcomeSeen: true } }));
    await waitFor(page, () => document.querySelector('.multi-home-plan-model-state')?.textContent.includes('Models have not been loaded for this account.'), 'model list account isolation');
    check('Changing account identity clears the visible Home model list until that account is explicitly refreshed',
      await home.locator('[data-mc-plan-model-select] option').evaluateAll(options => options.every(item => !item.value.startsWith('gpt-plan-2'))));
    await home.locator('[data-mc-action="plan-models"]').click();
    await waitFor(page, () => document.querySelector('.multi-home-plan-model-state')?.textContent.includes('2 models loaded'), 'beta plan models');
    check('The switched account has an isolated, service-ordered model list',
      await home.locator('[data-mc-plan-model-select] option').evaluateAll(options => options.map(item => item.value).filter(Boolean).join(',') === 'gpt-plan-beta-b,gpt-plan-beta-a'));

    await home.locator('[data-mc-action="plan-sign-out"]').click();
    check('ChatGPT sign-out requires a separate confirmation',
      await home.locator('.multi-home-plan-signout-confirm').isVisible() &&
      (await home.locator('.multi-home-plan-signout-confirm').innerText()).includes('attempts to revoke remote authorization') &&
      await page.evaluate(() => !fixture.calls.some(item => item.action === 'planSignOut')));
    await home.locator('[data-mc-action="plan-sign-out-cancel"]').click();
    await home.locator('[data-mc-action="plan-sign-out"]').click();
    await home.locator('[data-mc-action="plan-sign-out-confirm"]').click();
    await waitFor(page, () => document.querySelector('.multi-home-plan-revocation')?.textContent.includes('Remote revocation was not confirmed'), 'remote revocation disclosure');
    check('Unconfirmed remote revocation is stated and usage settings remain available',
      await home.locator('.multi-home-plan-revocation').isVisible() && await home.locator('[data-mc-action="plan-usage"]').isVisible());
    await home.locator('[data-mc-action="plan-usage"]').click();
    await waitFor(page, () => fixture.calls.some(item => item.action === 'planUsage'), 'manage usage action');
    check('Manage usage uses the fixed action and never infers a quota reset',
      await page.evaluate(() => fixture.calls.filter(item => item.action === 'planUsage').every(item => Object.keys(item.input).length === 0)) &&
      !/(quota resets|resets at|配额重置)/i.test(await home.innerText()));

    await page.evaluate(() => fixture.replaceHome({ authKind: 'unavailable', planEligible: false,
      planLogin: { status: 'failed', error: 'CHATGPT_STORE_UNAVAILABLE' } }));
    await waitFor(page, () => document.querySelector('.multi-home-inline-error')?.textContent.includes('Authentication is unavailable'), 'unavailable auth state');
    check('Unavailable plan auth disables native login and BOT binding instead of falling back',
      await home.locator('[data-mc-action="login"]').count() === 0 &&
      await home.locator('[data-mc-action="plan-sign-in"]').count() === 0 &&
      await home.locator('[data-mc-action="start"]').count() === 0 &&
      (await home.locator('.multi-home-server').innerText()).includes('cannot be started') &&
      await home.locator('[data-mc-bind-bot]').isDisabled());

    await page.evaluate(() => fixture.replaceHome({ authKind: 'chatgpt-plan', planEligible: false,
      planLogin: { status: 'awaiting-browser', attemptId: 'attempt_fixture_04' },
      planAccount: { id: 'acct_alpha', label: 'Plan Alpha · 00a001', email: 'alpha@example.invalid', status: 'connected',
        requiresSignIn: false, planEnabled: true, welcomeSeen: true, remoteRevocationConfirmed: null } }));
    await page.addScriptTag({ content: read('renderer/openbot-executor-switch.js') });
    await page.evaluate(() => OpenBotExecutorSwitch.init({
      bridge: window.grokbot,
      getActiveBot: () => window.fixture.bot,
      isChatView: () => true
    }));
    await waitFor(page, () => !document.querySelector('#chat-plan-usage').hidden &&
      document.querySelector('#chat-plan-usage-label').textContent.includes('Waiting for ChatGPT sign-in'), 'composer pending status');
    check('The composer follows the bound BOT Home and exposes a usage entry',
      await page.locator('#chat-plan-usage-manage').isVisible() &&
      await page.locator('#chat-plan-usage-cancel').isVisible());
    await page.locator('#chat-plan-usage-cancel').click();
    await waitFor(page, () => document.querySelector('#chat-plan-usage-label')?.textContent.includes('Using ChatGPT subscription'), 'composer after cancel');
    check('The composer can cancel pending ChatGPT sign-in and returns to the bound account state',
      await page.locator('#chat-plan-usage-cancel').isHidden() &&
      await page.locator('#chat-plan-usage-label').innerText().then(value => value.includes('Plan Alpha')));
    await page.evaluate(() => fixture.replaceHome({ planLogin: { status: 'completed', attemptId: 'attempt_fixture_03' },
      planAccount: { ...fixture.status.homes[0].planAccount, requiresSignIn: true, planEnabled: false } }));
    await waitFor(page, () => document.querySelector('#chat-plan-usage-label')?.textContent.includes('Allow ChatGPT plan use in Codex Accounts'), 'composer missing plan consent');
    const composerMissingScope = await page.locator('#chat-plan-usage-label').innerText();
    await refreshAndVerify(page,'clear prior composer action before missing-scope screenshot');
    await shot(page, 'composer-missing-scope-en-light-980x720.png');
    await page.evaluate(() => fixture.replaceHome({ planAccount: { ...fixture.status.homes[0].planAccount,
      status: 'expired', requiresSignIn: true, planEnabled: false } }));
    await waitFor(page, () => document.querySelector('#chat-plan-usage-label')?.textContent.includes('authorization has expired'), 'composer expired account state');
    const composerExpired = await page.locator('#chat-plan-usage-label').innerText();
    await page.evaluate(() => fixture.replaceHome({ planAccount: { ...fixture.status.homes[0].planAccount,
      status: 'signed-out', requiresSignIn: false, planEnabled: false } }));
    await waitFor(page, () => document.querySelector('#chat-plan-usage-label')?.textContent.includes('account is signed out'), 'composer signed-out account state');
    const composerSignedOut = await page.locator('#chat-plan-usage-label').innerText();
    check('The composer distinguishes missing plan consent from expired and signed-out accounts',
      composerMissingScope.includes('Allow ChatGPT plan use in Codex Accounts') &&
      !composerMissingScope.includes('needs sign-in') &&
      composerExpired.includes('authorization has expired') && composerSignedOut.includes('account is signed out'));
    await page.evaluate(() => fixture.replaceHome({ planAccount: { ...fixture.status.homes[0].planAccount,
      status: 'connected', requiresSignIn: false, planEnabled: true } }));
    await waitFor(page, () => document.querySelector('#chat-plan-usage-label')?.textContent.includes('Using ChatGPT subscription'), 'composer restored authorized state');
    const modelsBeforeGenericPicker = await page.evaluate(() => fixture.calls.filter(item => item.action === 'planModels').length);
    await page.locator('[data-chat-plan-action="usage"]').click();
    await waitFor(page, () => fixture.calls.some(item => item.action === 'planUsage'), 'composer manage usage');
    await page.locator('[data-executor-switch-trigger]').click();
    await page.locator('[data-executor-switch-overlay]').waitFor({ state: 'visible' });
    await waitFor(page, () => !document.querySelector('[data-executor-switch-plan-model]').hidden, 'generic plan model picker');
    await page.evaluate(() => fixture.replaceHome({ planAccount: { ...fixture.status.homes[0].planAccount,
      requiresSignIn: true, planEnabled: false } }));
    await waitFor(page, () => document.querySelector('.ob-executor-switch-plan-model-state')?.textContent.includes('Allow ChatGPT plan use in Codex Accounts first'), 'generic model missing plan consent');
    const modelMissingScope = await page.locator('.ob-executor-switch-plan-model-state').innerText();
    await shot(page, 'model-missing-scope-en-light-980x720.png');
    await page.evaluate(() => fixture.replaceHome({ planAccount: { ...fixture.status.homes[0].planAccount,
      status: 'expired', requiresSignIn: true, planEnabled: false } }));
    await waitFor(page, () => document.querySelector('.ob-executor-switch-plan-model-state')?.textContent.includes('authorization has expired'), 'generic model expired account state');
    const modelExpired = await page.locator('.ob-executor-switch-plan-model-state').innerText();
    await page.evaluate(() => fixture.replaceHome({ planAccount: { ...fixture.status.homes[0].planAccount,
      status: 'signed-out', requiresSignIn: false, planEnabled: false } }));
    await waitFor(page, () => document.querySelector('.ob-executor-switch-plan-model-state')?.textContent.includes('account is signed out'), 'generic model signed-out account state');
    const modelSignedOut = await page.locator('.ob-executor-switch-plan-model-state').innerText();
    check('The generic model explanation distinguishes missing consent from expired and signed-out accounts',
      modelMissingScope.includes('Allow ChatGPT plan use in Codex Accounts first') &&
      !modelMissingScope.includes('Complete ChatGPT sign-in') &&
      modelExpired.includes('authorization has expired') && modelSignedOut.includes('account is signed out'));
    await page.evaluate(() => fixture.replaceHome({ planAccount: { ...fixture.status.homes[0].planAccount,
      status: 'connected', requiresSignIn: false, planEnabled: true } }));
    await waitFor(page, () => document.querySelector('.ob-executor-switch-plan-model-state')?.textContent.includes('Models have not been read. Refresh explicitly.'), 'generic model restored authorized state');
    check('Generic executor switching does not read models automatically and isolates its own Home/account cache',
      await page.evaluate(() => fixture.calls.filter(item => item.action === 'planModels').length) === modelsBeforeGenericPicker &&
      await page.locator('[data-executor-switch-plan-model]').isDisabled());
    await page.locator('[data-executor-switch-plan-model-refresh]').click();
    await waitFor(page, () => document.querySelectorAll('[data-executor-switch-plan-model] option').length === 3, 'generic alpha model refresh');
    check('Generic executor model options keep the server order and only allow listed models',
      await page.locator('[data-executor-switch-plan-model] option').evaluateAll(options => options.map(item => item.value).filter(Boolean).join(',') === 'gpt-plan-2,gpt-plan-1') &&
      await page.locator('[data-executor-switch-submit]').isDisabled());
    await page.locator('[data-executor-switch-plan-model]').selectOption('gpt-plan-1');
    check('Selecting a refreshed plan model enables only the explicit executor switch',
      !await page.locator('[data-executor-switch-submit]').isDisabled() &&
      await page.evaluate(() => !fixture.calls.some(item => item.action === 'switchExecutor')));
    check('The 980-pixel dialog stays within the viewport',
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.emulateMedia({ colorScheme: 'dark' });
    await shot(page, '04-executor-plan-models-en-dark-980x720.png');
    await page.evaluate(() => fixture.replaceHome({ planAccount: { ...fixture.status.homes[0].planAccount,
      id: 'acct_beta', label: 'Plan Beta · 00b002', email: 'beta@example.invalid' } }));
    await waitFor(page, () => document.querySelector('.ob-executor-switch-plan-model-state')?.textContent.includes('Plan Beta'), 'executor account context changed');
    check('Changing accounts while the executor picker is open drops prior-account models and draft selection',
      await page.locator('[data-executor-switch-plan-model] option').evaluateAll(options => options.every(item => !item.value.startsWith('gpt-plan-'))) &&
      await page.locator('[data-executor-switch-submit]').isDisabled());
    await page.locator('[data-executor-switch-plan-model-refresh]').click();
    await waitFor(page, () => document.querySelectorAll('[data-executor-switch-plan-model] option').length === 3, 'generic beta model refresh');
    check('The new account uses its own service-ordered plan model list',
      await page.locator('[data-executor-switch-plan-model] option').evaluateAll(options => options.map(item => item.value).filter(Boolean).join(',') === 'gpt-plan-beta-b,gpt-plan-beta-a'));
    await page.locator('[data-executor-switch-plan-model]').selectOption('gpt-plan-beta-a');
    await page.locator('[data-executor-switch-submit]').click();
    await waitFor(page, () => fixture.calls.some(item => item.action === 'switchExecutor'), 'generic App Server model switch');
    const switchRequest = await page.evaluate(() => fixture.calls.find(item => item.action === 'switchExecutor').request);
    check('A generic plan model change preserves the bound Home and selected model without starting a turn',
      switchRequest.codexHomeId === 'home_plan_01' && switchRequest.model === 'gpt-plan-beta-a' &&
      await page.evaluate(() => fixture.calls.every(item => item.action !== 'turn/start')));

    await page.evaluate(() => {
      const unavailableStatus = structuredClone(fixture.status);
      unavailableStatus.homes[0].authKind = 'unavailable';
      unavailableStatus.homes[0].planEligible = false;
      unavailableStatus.homes[0].planLogin = { status: 'failed', error: 'CHATGPT_STORE_UNAVAILABLE' };
      fixture.emit(unavailableStatus);
    });
    await waitFor(page, () => document.querySelector('#chat-plan-usage')?.dataset.state === 'error' &&
      document.querySelector('#chat-plan-usage-label')?.textContent.includes('native account sign-in is not a fallback'), 'composer unavailable state');
    check('Composer reports unavailable subscription status without offering native account sign-in',
      await page.locator('#chat-plan-usage-manage').isHidden() &&
      await page.locator('[data-mc-action="login"]').count() === 0);
    await shot(page, '05-unavailable-no-fallback-en-dark-980x720.png');

    if (pageErrors.length) throw new Error('Unexpected Chromium page errors:\n' + pageErrors.join('\n'));
    fs.writeFileSync(path.join(evidence, 'verification.json'), JSON.stringify({
      ok: true,
      fixture: 'synthetic local accounts / plan outcomes / ordered models; headless Chromium only',
      checks, screenshots, pageErrors,
      calls: await page.evaluate(() => fixture.calls.map(item => item.action))
    }, null, 2) + '\n');
  } catch (error) {
    if (page) await page.screenshot({ path: path.join(evidence, 'failure.png'), fullPage: true }).catch(() => {});
    fs.writeFileSync(path.join(evidence, 'verification.json'), JSON.stringify({
      ok: false, fixture: 'synthetic local accounts / plan outcomes / ordered models; headless Chromium only',
      checks, screenshots, pageErrors, error: String(error && error.stack || error)
    }, null, 2) + '\n');
    throw error;
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
