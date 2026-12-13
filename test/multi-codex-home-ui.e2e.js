#!/usr/bin/env node
'use strict';

// Production renderer component in an isolated Chromium fixture. All Homes,
// account details, login codes and actions below are synthetic local fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const repo = path.resolve(__dirname, '..');
const evidence = path.resolve(process.env.OPENBOT_UI_EVIDENCE || '/Volumes/酷狼/Benchmark/OpenBot/runs/multi-codex-home-20261023/ui-component');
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

function serialize(value) { return JSON.stringify(value); }

async function waitFor(page, predicate, message) {
  await page.waitForFunction(predicate, null, { timeout: 7000 }).catch(error => {
    throw new Error(message + ': ' + error.message);
  });
}

async function shot(page, name) {
  await page.screenshot({ path: path.join(evidence, name + '.png'), fullPage: true });
  screenshots.push(name + '.png');
}

function fixturePageHtml() {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>' + read('renderer/openbot-macos.css') + read('renderer/openbot-multi-codex-home.css') +
    'body{display:block;min-width:0;margin:0;padding:28px 18px;height:auto;overflow:auto;background:var(--bg);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif}' +
    '#set-panel-apps{display:block!important;box-sizing:border-box;width:min(820px,100%);margin:0 auto;padding:0;overflow:visible}' +
    '#set-mask{position:absolute;width:0;height:0;overflow:hidden}' +
    '</style></head><body><div id="set-mask"></div><main id="set-panel-apps"><article id="multi-codex-home-section" class="apps-card"><div id="multi-codex-home-root"></div></article></main></body></html>';
}

async function init(page, locale = 'zh') {
  await page.setContent(fixturePageHtml());
  await page.evaluate(language => {
    window.fixture = {
      locale: language,
      calls: [],
      failNext: '',
      status: { available: false, version: '', registryPath: '/tmp/openbot-test/codex-homes.json',
        runtime: { available: true, path: '/tmp/openbot-test/bin/codex', source: 'local-cli' },
        homes: [], servers: [], bots: [] },
      changed: null
    };
    window.OpenBotI18n = {
      locale: language,
      t(zh, en, params) {
        let value = window.fixture.locale === 'en' ? en : zh;
        for (const [key, replacement] of Object.entries(params || {})) value = value.replaceAll('{' + key + '}', String(replacement));
        return value;
      }
    };
    const clone = value => JSON.parse(JSON.stringify(value));
    const serverFor = homeId => window.fixture.status.servers.find(server => server.id === homeId);
    window.grokbot = {
      async multiCodexHomeAction(request) {
        const call = clone(request);
        window.fixture.calls.push(call);
        const status = window.fixture.status;
        if (request.action === 'status') return { ok: true, status: clone(status) };
        if (request.action === 'plan') {
          const input = request.input;
          return { ok: true, plan: {
            id: 'plan_fixture_01', kind: input.kind, alias: input.alias, label: input.label,
            path: input.kind === 'create' ? '/tmp/openbot-test/managed-homes/' + input.alias : input.path,
            actions: input.kind === 'create' ? ['Create empty Home directory', 'Register Home alias'] : ['Validate selected Home', 'Import its existing config and auth files'],
            warnings: input.kind === 'import' ? ['Existing settings and authentication remain attached to this Home.'] : []
          } };
        }
        if (request.action === 'scan') return { ok: true, candidates: [{
          id: 'candidate_02', label: 'Legacy Integration Home with a long display name for wrapping',
          path: '/Users/fixture/Library/Application Support/Codex Homes/Long Folder Name/Legacy Integration Home', hasAuth: true
        }] };
        if (request.action === 'chooseImport') return { ok: true, path: '/Users/fixture/Library/Application Support/Codex Homes/Picked Folder', label: 'Picked Home' };
        if (request.action === 'apply') {
          const lastPlan = window.fixture.calls.filter(item => item.action === 'plan').at(-1);
          const input = lastPlan.input;
          const home = { id: input.kind === 'create' ? 'home_created' : 'home_imported', alias: input.alias, label: input.label,
            path: input.kind === 'create' ? '/tmp/openbot-test/managed-homes/' + input.alias : input.path,
            available: true, hasAuth: input.kind === 'import', hasConfig: input.kind === 'import', origin: input.kind };
          status.homes.push(home);
          status.servers.push({ id: home.id, state: 'stopped', pid: null, account: null, login: { status: 'idle' } });
          window.fixture.changed && window.fixture.changed({ ok: true, status: clone(status) });
          return { ok: true, home };
        }
        if (request.action === 'start') {
          const server = serverFor(request.input.homeId);
          if (window.fixture.failNext === 'start') {
            window.fixture.failNext = '';
            return { ok: false, code: 'CODEX_HOME_START_FAILED', message: 'The fixture could not start this Home server.' };
          }
          server.state = 'starting';
          window.fixture.changed && window.fixture.changed({ ok: true, status: clone(status) });
          return { ok: true, server: clone(server) };
        }
        if (request.action === 'stop') {
          const server = serverFor(request.input.homeId);
          server.state = 'stopped'; server.pid = null;
          window.fixture.changed && window.fixture.changed({ ok: true, status: clone(status) });
          return { ok: true, server: clone(server) };
        }
        if (request.action === 'refreshAccount') {
          const server = serverFor(request.input.homeId);
          server.account = { type: 'chatgpt', email: 'synthetic@example.invalid', planType: 'Plus' };
          return { ok: true, account: clone(server.account) };
        }
        if (request.action === 'login') {
          const server = serverFor(request.input.homeId);
          if (window.fixture.failNext === 'loginBrowser') {
            window.fixture.failNext = '';
            return { ok: false, code: 'CODEX_LOGIN_BROWSER_FAILED', message: '浏览器未能打开登录页，登录已取消。' };
          }
          server.login = { status: 'pending' };
          return { ok: true, login: { type: request.input.type, loginId: 'login_fixture', userCode: 'ABCD-EFGH',
            verificationUrl: 'https://verify.example.invalid/device', authUrl: 'https://auth.example.invalid/login' } };
        }
        if (request.action === 'cancelLogin') {
          const server = serverFor(request.input.homeId);
          server.login = { status: 'canceled' };
          return { ok: true, login: { status: 'canceled' } };
        }
        if (request.action === 'bind') {
          const bot = status.bots.find(item => item.id === request.input.botId);
          bot.binding.codexHomeId = request.input.homeId;
          bot.binding.transport = 'appserver';
          bot.binding.model = request.input.model || '';
          bot.binding.revision++;
          return { ok: true, bot: clone(bot) };
        }
        return { ok: false, code: 'UNKNOWN_FIXTURE_ACTION' };
      },
      onMultiCodexHomeChanged(callback) { window.fixture.changed = callback; return () => { window.fixture.changed = null; }; }
    };
    window.emitCodexHomeStatus = status => {
      window.fixture.status = clone(status);
      if (window.fixture.changed) window.fixture.changed({ ok: true, status: clone(status) });
    };
  }, locale);
  await page.addScriptTag({ content: read('renderer/openbot-multi-codex-home.js') });
  await waitFor(page, () => document.querySelector('#multi-codex-home-status')?.textContent.includes(
    window.fixture.locale === 'en' ? 'Unavailable' : '不可用'), 'initial status');
  assert.equal(await page.locator('#multi-codex-home-status').getAttribute('data-state'),'error');
  assert.equal(await page.locator('#multi-codex-home-manager-info').isVisible(),false);
  await page.locator('#multi-codex-home-connection-details-summary').click();
  await page.locator('#multi-codex-home-manager-info').waitFor({state:'visible'});
}

(async () => {
  const executablePath = process.env.OPENBOT_TEST_CHROMIUM || [
    '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].find(fs.existsSync);
  if (!executablePath || !fs.existsSync(executablePath)) throw new Error('No available headless Chromium executable was found.');
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-first-run', '--no-default-browser-check'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' });
    page.setDefaultTimeout(7000);
    page.on('pageerror', error => pageErrors.push(String(error)));
    await page.route('**/*', route => route.abort());
    await init(page);

    check('Unavailable CodexHome Manager is stated without starting a process', await page.locator('#multi-codex-home-manager-info').innerText() === 'CodexHome Manager 不可用' &&
      await page.evaluate(() => fixture.calls.every(item => item.action === 'status')));
    check('Empty Homes state directs to the single create/import editor', (await page.locator('#multi-codex-home-list').innerText()).includes('创建或导入 Home'));
    await shot(page, '01-empty-zh-light-1440');

    // Recreate the fixture in English so statically built copy reflects the
    // product locale chosen before the production module initializes.
    await init(page, 'en');

    const populated = {
      available: true, version: '0.1.0-fixture', registryPath: '/tmp/openbot-test/codex-homes.json',
      runtime: { available: true, path: '/tmp/openbot-test/bin/codex', source: 'local-cli' },
      homes: [{ id: 'home_primary', alias: 'research', label: 'Research Home with a long label to wrap across the narrow content column',
        path: '/Users/fixture/Library/Application Support/OpenBot/Codex Homes/Research Home', available: true,
        hasAuth: true, hasConfig: true, origin: 'import' }],
      servers: [{ id: 'home_primary', state: 'stopped', pid: null, account: null, login: { status: 'idle' } }],
      bots: [{ id: 'bot_research', name: 'Research assistant with an intentionally long local BOT name', busy: false,
        binding: { executorId: 'agent:codex', transport: 'cli', model: 'gpt-5-codex', revision: 4, codexHomeId: undefined } },
      { id: 'bot_busy', name: 'Busy BOT', busy: true,
        binding: { executorId: 'agent:codex', transport: 'cli', model: '', revision: 2 } }],
      runs: []
    };
    await page.evaluate(status => emitCodexHomeStatus(status), populated);
    await waitFor(page, () => document.querySelectorAll('#multi-codex-home-list .multi-home-row').length === 1, 'populated Home row');
    check('Manager version and detected Codex runtime are labeled separately',
      await page.locator('#multi-codex-home-manager-info').innerText() === 'CodexHome Manager 0.1.0-fixture' &&
      (await page.locator('#multi-codex-home-meta').innerText()).includes('Codex runtime detected: local Codex CLI') &&
      (await page.locator('#multi-codex-home-meta').innerText()).includes('/tmp/openbot-test/bin/codex') &&
      !(await page.locator('#multi-codex-home-manager-info').innerText()).includes('Codex CLI 0.1.0-fixture') &&
      !(await page.locator('#multi-codex-home-status').innerText()).includes('Codex CLI 0.1.0-fixture'));
    check('Auth file presence is explicitly not treated as signed-in status', (await page.locator('.multi-home-facts').innerText()).includes('sign-in is not confirmed') &&
      !(await page.locator('#multi-codex-home-section').innerText()).includes('synthetic@example.invalid'));
    check('BOT binding starts unselected and shows the full Home path', await page.locator('[data-mc-bind-bot]').inputValue() === '' &&
      (await page.locator('.multi-home-path').innerText()).includes('Application Support/OpenBot/Codex Homes/Research Home'));
    check('No usage or quota panel is rendered', !/(quota|usage|配额|用量)/i.test(await page.locator('#multi-codex-home-section').innerText()));
    await shot(page, '02-populated-en-light-1440');

    await page.getByRole('button', { name: 'Start server' }).click();
    await waitFor(page, () => document.querySelector('.multi-home-server-state')?.textContent === 'Starting', 'starting state');
    check('Start is an explicit action and exposes a working state', await page.evaluate(() => fixture.calls.some(item => item.action === 'start' && item.input.homeId === 'home_primary')) &&
      (await page.locator('.multi-home-server').innerText()).includes('The server is starting'));

    const working = structuredClone(populated);
    working.servers[0] = { id: 'home_primary', state: 'running', pid: 4312, account: null, login: { status: 'idle' } };
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 980, height: 720 });
    await page.evaluate(status => emitCodexHomeStatus(status), working);
    await waitFor(page, () => document.querySelector('.multi-home-server-state')?.textContent === 'Running', 'running state');
    check('Login is not started without a deliberate login-method choice', await page.getByRole('button', { name: 'Sign in' }).isDisabled());
    await shot(page, '03-working-en-dark-980');
    await page.locator('[data-mc-login-type="home_primary"]').selectOption('chatgptDeviceCode');
    check('Choosing a login method enables the explicit login action', !await page.getByRole('button', { name: 'Sign in' }).isDisabled());
    await page.getByRole('button', { name: 'Sign in' }).click();
    await waitFor(page, () => document.querySelector('.multi-home-login-code')?.textContent.includes('ABCD-EFGH'), 'device login code');
    check('Device login shows its synthetic verification URL as selectable plain text beside the code',
      (await page.locator('.multi-home-login-code').innerText()).includes('ABCD-EFGH') &&
      (await page.locator('.multi-home-login-verification').innerText()).includes('https://verify.example.invalid/device') &&
      await page.locator('.multi-home-login-verification').evaluate(element => element.tagName === 'P' &&
        getComputedStyle(element).userSelect === 'text' && !element.querySelector('a')) &&
      !(await page.locator('#multi-codex-home-section').innerText()).includes('https://auth.example.invalid/login'));
    check('Per-Home App Server PID is shown only for a running server', (await page.locator('.multi-home-server').innerText()).includes('4312'));
    await shot(page, '04-login-code-en-dark-980');

    await page.getByRole('button', { name: 'Cancel sign-in' }).click();
    await waitFor(page, () => document.querySelector('.multi-home-login-copy')?.textContent === 'Sign-in canceled.', 'canceled login');
    check('Cancel login is explicit and reflected in refreshed status', await page.evaluate(() => fixture.calls.some(item => item.action === 'cancelLogin' && item.input.homeId === 'home_primary')));

    await page.evaluate(() => { window.fixture.failNext = 'loginBrowser'; });
    await page.locator('[data-mc-login-type="home_primary"]').selectOption('chatgpt');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await waitFor(page, () => document.querySelector('#multi-codex-home-message')?.textContent.includes('The sign-in page could not be opened'), 'browser failure fallback');
    check('Browser-open failure uses localized fallback copy and confirms sign-in was canceled',
      (await page.locator('#multi-codex-home-message').innerText()).includes('sign-in was canceled'));

    const running = structuredClone(working);
    running.servers[0].login = { status: 'idle' };
    await page.evaluate(status => emitCodexHomeStatus(status), running);
    await waitFor(page, () => document.querySelector('.multi-home-server-state')?.textContent === 'Running', 'running before account read');
    await page.getByRole('button', { name: 'Check account' }).click();
    await waitFor(page, () => document.querySelector('.multi-home-account')?.textContent.includes('synthetic@example.invalid'), 'account read');
    check('Email and plan appear only after an explicit account check', (await page.locator('.multi-home-account').innerText()).includes('Plus') &&
      await page.evaluate(() => fixture.calls.some(item => item.action === 'refreshAccount')));

    await page.locator('[data-mc-bind-bot="home_primary"]').selectOption('bot_research');
    check('Binding preview states executor and session effects and uses Home default for an empty model',
      await page.locator('.multi-home-bind-preview-copy').innerText().then(text => text.includes('resets its current execution session') && text.includes('Home default model')) &&
      !await page.locator('[data-mc-action="bind"]').isDisabled());
    await page.locator('[data-mc-action="bind"]').click();
    await waitFor(page, () => document.querySelector('.multi-home-bound-list')?.textContent.includes('Research assistant with an intentionally long local BOT name'), 'bound BOT');
    const bindCall = await page.evaluate(() => fixture.calls.findLast(item => item.action === 'bind'));
    check('Bind sends the selected BOT and expected revision without inventing a model', bindCall.input.botId === 'bot_research' &&
      bindCall.input.homeId === 'home_primary' && bindCall.input.expectedRevision === 4 && !Object.hasOwn(bindCall.input, 'model'));

    await page.locator('.multi-home-editor > summary').click();
    await page.locator('#multi-codex-home-alias').fill('personal');
    await page.locator('#multi-codex-home-label').fill('Personal work Home');
    await page.getByRole('button', { name: 'Preview changes' }).click();
    await waitFor(page, () => document.querySelector('#multi-codex-home-plan-preview')?.hidden === false, 'create preview');
    check('Create preview shows exact server-generated path and planned actions', (await page.locator('.multi-home-plan-summary').innerText()).includes('/tmp/openbot-test/managed-homes/personal') &&
      (await page.locator('.multi-home-plan-list').innerText()).includes('Register Home alias'));
    check('Create preview requires an explicit apply click', await page.evaluate(() => fixture.calls.every(item => item.action !== 'apply')));
    await shot(page, '05-create-preview-en-dark-980');
    await page.locator('[data-mc-action="apply-plan"]').focus();
    await page.keyboard.press('Enter');
    await waitFor(page, () => document.querySelectorAll('#multi-codex-home-list .multi-home-row').length === 2, 'create applied');
    check('Keyboard activation applies only the previewed create plan', await page.evaluate(() => fixture.calls.some(item => item.action === 'apply' && item.input.planId === 'plan_fixture_01')));

    await page.locator('#multi-codex-home-kind').selectOption('import');
    await page.locator('#multi-codex-home-alias').fill('legacy');
    await page.locator('#multi-codex-home-label').fill('Legacy integration archive');
    await page.getByRole('button', { name: 'Choose folder' }).click();
    await waitFor(page, () => document.querySelector('#multi-codex-home-path')?.value.includes('/Picked Folder'), 'folder chooser');
    check('Folder chooser only fills the import draft', await page.evaluate(() => fixture.calls.some(item => item.action === 'chooseImport')) &&
      await page.evaluate(() => fixture.calls.filter(item => item.action === 'apply').length === 1));
    await page.getByRole('button', { name: 'Find existing Homes' }).click();
    await page.waitForSelector('#multi-codex-home-candidate');
    const beforeChoose = await page.locator('#multi-codex-home-path').inputValue();
    await page.locator('#multi-codex-home-candidate').selectOption('');
    check('空白候选不会把第一条路径填进导入草稿',await page.locator('#multi-codex-home-path').inputValue() === beforeChoose);
    await page.locator('#multi-codex-home-candidate').selectOption('0');
    const candidatePath = '/Users/fixture/Library/Application Support/Codex Homes/Long Folder Name/Legacy Integration Home';
    check('Scan candidate fills an import path but still requires preview', await page.locator('#multi-codex-home-path').inputValue() === candidatePath &&
      await page.evaluate(() => fixture.calls.filter(item => item.action === 'apply').length === 1));
    await page.locator('#multi-codex-home-alias').focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await waitFor(page, () => document.querySelector('#multi-codex-home-plan-preview')?.hidden === false, 'import preview by keyboard');
    check('Keyboard navigation reaches the import preview action', (await page.locator('.multi-home-plan-summary').innerText()).includes(candidatePath));
    await shot(page, '06-import-preview-long-path-en-dark-980');
    await page.locator('[data-mc-action="apply-plan"]').click();
    await waitFor(page, () => document.querySelectorAll('#multi-codex-home-list .multi-home-row').length === 3, 'import applied');
    check('Import applies only after its preview and retains its existing auth/config facts',
      (await page.locator('#multi-codex-home-list').innerText()).includes('Authentication file exists') &&
      (await page.locator('#multi-codex-home-list').innerText()).includes('Codex configuration found'));

    const runtimeMissing = await page.evaluate(() => {
      const status = structuredClone(fixture.status);
      status.runtime = { available: false };
      status.plan = { available: true };
      const planHome = status.homes.find(home => home.id === 'home_created');
      if (planHome) { planHome.hasAuth = false; planHome.planEligible = true; }
      const primary = status.servers.find(server => server.id === 'home_primary');
      if (primary) {
        primary.state = 'running';
        primary.pid = 4312;
        primary.login = { status: 'pending' };
      }
      return status;
    });
    await page.evaluate(status => emitCodexHomeStatus(status), runtimeMissing);
    await waitFor(page, () => document.querySelector('#multi-codex-home-meta')?.textContent.includes('No Codex runtime detected'), 'missing Codex runtime prerequisite');
    check('CodexHome Manager version and missing runtime are reported separately',
      await page.locator('#multi-codex-home-manager-info').innerText() === 'CodexHome Manager 0.1.0-fixture' &&
      (await page.locator('#multi-codex-home-meta').innerText()).includes('Install Codex CLI or Codex desktop') &&
      (await page.locator('#multi-codex-home-meta').innerText()).includes('Home management remains available') &&
      !(await page.locator('#multi-codex-home-manager-info').innerText()).includes('Codex CLI 0.1.0-fixture') &&
      !(await page.locator('#multi-codex-home-status').innerText()).includes('Codex CLI 0.1.0-fixture'));
    check('Missing runtime disables native start and login',
      await page.locator('[data-mc-action="start"]').count() > 0 &&
      await page.locator('[data-mc-action="start"]').evaluateAll(buttons => buttons.every(button => button.disabled)) &&
      await page.locator('[data-mc-action="login"]').count() > 0 &&
      await page.locator('[data-mc-action="login"]').evaluateAll(buttons => buttons.every(button => button.disabled)) &&
      await page.locator('[data-mc-login-type]').evaluateAll(selects => selects.length > 0 && selects.every(select => select.disabled)));
    check('Missing runtime disables native account checks',
      await page.locator('[data-mc-action="refresh-account"]').count() > 0 &&
      await page.locator('[data-mc-action="refresh-account"]').evaluateAll(buttons => buttons.every(button => button.disabled)));
    check('Missing runtime disables BOT binding',
      await page.locator('[data-mc-bind-bot]').evaluateAll(selects => selects.length > 0 && selects.every(select => select.disabled)));
    check('Plan OAuth remains available because it does not require the Codex runtime',
      await page.locator('[data-mc-action="plan-sign-in"]').isEnabled());
    check('A running server can still stop and a pending native login can still be canceled',
      await page.locator('[data-mc-action="stop"]').isEnabled() &&
      await page.locator('[data-mc-action="cancel-login"]').isEnabled());
    await shot(page, '09-runtime-missing-en-dark-980');
    await page.locator('[data-mc-action="cancel-login"]').click();
    await waitFor(page, () => document.querySelector('.multi-home-login-copy')?.textContent === 'Sign-in canceled.', 'cancel pending native login without runtime');
    await page.locator('[data-mc-action="stop"]').click();
    await waitFor(page, () => document.querySelector('.multi-home-server-state')?.textContent === 'Stopped', 'stop running Home without runtime');
    check('Stop and cancel actions remain callable without a Codex runtime',
      await page.evaluate(() => fixture.calls.some(item => item.action === 'stop') && fixture.calls.some(item => item.action === 'cancelLogin')));

    const editor = page.locator('.multi-home-editor');
    if (!await editor.evaluate(element => element.open)) await editor.locator('summary').click();
    await page.locator('#multi-codex-home-kind').selectOption('create');
    await page.locator('#multi-codex-home-alias').fill('offline-create');
    await page.locator('#multi-codex-home-label').fill('Runtime Missing Home');
    await page.getByRole('button', { name: 'Preview changes' }).click();
    await waitFor(page, () => document.querySelector('#multi-codex-home-plan-preview')?.hidden === false, 'create preview without runtime');
    check('Create preview remains available without a Codex runtime',
      await page.evaluate(() => fixture.calls.some(item => item.action === 'plan' && item.input.kind === 'create')) &&
      await page.locator('[data-mc-action="apply-plan"]').isEnabled());
    await page.locator('#multi-codex-home-kind').selectOption('import');
    await page.locator('#multi-codex-home-alias').fill('offline-import');
    await page.locator('#multi-codex-home-label').fill('Runtime Missing Import');
    await page.getByRole('button', { name: 'Find existing Homes' }).click();
    await page.waitForSelector('#multi-codex-home-candidate');
    await page.locator('#multi-codex-home-candidate').selectOption('0');
    await page.getByRole('button', { name: 'Preview changes' }).click();
    await waitFor(page, () => document.querySelector('#multi-codex-home-plan-preview')?.hidden === false, 'import preview without runtime');
    check('Import scan and preview remain available without a Codex runtime',
      await page.evaluate(() => fixture.calls.some(item => item.action === 'scan') &&
        fixture.calls.some(item => item.action === 'plan' && item.input.kind === 'import')) &&
      (await page.locator('.multi-home-plan-summary').innerText()).includes('/Users/fixture/Library/Application Support/Codex Homes/Long Folder Name/Legacy Integration Home'));

    await page.evaluate(() => {
      const status = structuredClone(fixture.status);
      status.runtime = { available: true, path: '/tmp/openbot-test/bin/codex', source: 'local-cli' };
      emitCodexHomeStatus(status);
    });
    const beforeError = await page.evaluate(() => JSON.parse(JSON.stringify(fixture.status)));
    beforeError.error = { code: 'CODEX_HOME_BUSY', message: '此 Home 正在执行任务或使用终端。' };
    await page.evaluate(status => emitCodexHomeStatus(status), beforeError);
    await waitFor(page, () => document.querySelector('#multi-codex-home-meta')?.textContent.includes('A task or terminal is active'), 'localized terminal busy message');
    check('Home busy fallback mentions active tasks and terminals',
      (await page.locator('#multi-codex-home-meta').innerText()).includes('A task or terminal is active'));
    beforeError.error = { code: 'CODEX_LOGIN_BUSY', message: 'CODEX_LOGIN_BUSY' };
    beforeError.servers[1].state = 'failed';
    await page.evaluate(status => emitCodexHomeStatus(status), beforeError);
    await waitFor(page, () => document.querySelector('#multi-codex-home-meta')?.textContent.includes('Another Home is signing in'), 'localized error state');
    check('Unavailable server and manager errors stay visible and explain recovery',
      (await page.locator('#multi-codex-home-list').innerText()).includes('Failed') &&
      (await page.locator('#multi-codex-home-meta').innerText()).includes('Another Home is signing in'));
    await shot(page, '07-error-en-dark-980');

    const chinesePage = await browser.newPage({ viewport: { width: 980, height: 720 }, colorScheme: 'dark', reducedMotion: 'reduce' });
    chinesePage.setDefaultTimeout(7000);
    chinesePage.on('pageerror', error => pageErrors.push(String(error)));
    await chinesePage.route('**/*', route => route.abort());
    await init(chinesePage, 'zh');
    const chineseError = {
      available: false, version: '', error: { code: 'CODEX_LOGIN_BUSY', message: 'CODEX_LOGIN_BUSY' },
      runtime: { available: true, path: '/tmp/openbot-test/bin/codex', source: 'local-cli' },
      homes: [{ id: 'home_error', alias: 'retry', label: '需要检查的 Home', path: '/Users/fixture/Codex Homes/Needs Review', available: true, hasAuth: true, hasConfig: false }],
      servers: [{ id: 'home_error', state: 'failed', pid: null, account: null, login: { status: 'failed' } }], bots: [], runs: []
    };
    await chinesePage.evaluate(status => emitCodexHomeStatus(status), chineseError);
    await waitFor(chinesePage, () => document.querySelector('#multi-codex-home-status')?.textContent.includes('需要处理'), 'Chinese locale error state');
    check('Chinese copy renders in dark theme with no horizontal overflow at 980 px',
      await chinesePage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth) &&
      (await chinesePage.locator('#multi-codex-home-meta').innerText()).includes('另一个 Home 正在登录'));
    await shot(chinesePage, '08-errors-zh-dark-980');

    const chineseRuntimeMissing = structuredClone(chineseError);
    chineseRuntimeMissing.available = true;
    chineseRuntimeMissing.version = '0.1.0-fixture';
    delete chineseRuntimeMissing.error;
    chineseRuntimeMissing.runtime = { available: false };
    chineseRuntimeMissing.homes[0].hasAuth = false;
    chineseRuntimeMissing.servers[0].state = 'stopped';
    await chinesePage.evaluate(status => emitCodexHomeStatus(status), chineseRuntimeMissing);
    await waitFor(chinesePage, () => document.querySelector('#multi-codex-home-meta')?.textContent.includes('未检测到 Codex 运行时'), 'Chinese missing-runtime prerequisite');
    check('Chinese status keeps the manager version separate and states the missing runtime prerequisite',
      await chinesePage.locator('#multi-codex-home-manager-info').innerText() === 'CodexHome Manager 0.1.0-fixture' &&
      (await chinesePage.locator('#multi-codex-home-meta').innerText()).includes('安装 Codex CLI 或 Codex 桌面版') &&
      !(await chinesePage.locator('#multi-codex-home-status').innerText()).includes('Codex CLI 0.1.0-fixture'));
    await shot(chinesePage, '10-runtime-missing-zh-dark-980');

    check('Keyboard focus has a visible outline on controls', await page.locator('#multi-codex-home-kind').evaluate(element => {
      element.focus();
      return getComputedStyle(element).outlineStyle !== 'none' && getComputedStyle(element).outlineWidth !== '0px';
    }));
    check('No renderer exceptions occurred', pageErrors.length === 0);
    await chinesePage.close();

    const summary = { ok: true, evidenceType: 'isolated-chromium-fixture', checks, screenshots, pageErrors,
      note: 'Synthetic local data only; no App, real Codex Home, account, network request or process was used.' };
    fs.rmSync(path.join(evidence, 'failure.txt'), { force: true });
    fs.writeFileSync(path.join(evidence, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await browser.close();
  }
})().catch(error => {
  fs.writeFileSync(path.join(evidence, 'failure.txt'), String(error && error.stack || error) + '\n');
  console.error(error);
  process.exitCode = 1;
});
