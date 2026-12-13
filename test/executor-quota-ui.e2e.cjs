'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { Store } = require('../src/store');
const { createIsolatedUiHome, removeOwnedUiHome } = require('./full-integration-candidate-helper');

const repo = path.resolve(__dirname, '..');
const bundle = process.argv[2] ? fs.realpathSync(process.argv[2]) : null;
const out = process.env.OPENBOT_UI_EVIDENCE;
assert(out && path.isAbsolute(out), 'Set OPENBOT_UI_EVIDENCE to an isolated evidence directory.');
fs.mkdirSync(out, { recursive: true, mode: 0o700 });
const owned = createIsolatedUiHome('executor-quota-ui-');
const folder = path.join(owned.owned, 'project');
fs.mkdirSync(folder);
const liveInput = process.env.OPENBOT_QUOTA_LIVE_RECEIPT;
const liveAccount = liveInput && JSON.parse(fs.readFileSync(liveInput, 'utf8')).account;
const bots = ['任务所有者', '额度验收 Bot'].map((name, i) => ({
  id: 'executorquotabot' + i, name, model: 'fixture', avatar: 'sprout', color: '#52765f', harness: 'legacy',
  messages: [], files: [], skills: [], toolsEnabled: false, channels: {}, memory: { profile: '', journal: [] },
}));
assert(new Store(owned.profile).save({ version: 6, bots, primaryBotId: bots[0].id, activeId: bots[0].id, view: 'chat',
  botMode: 'all', shared: { files: [], skills: [] } }).ok);
const config = new Config(owned.profile);
assert(config.upsertProfile({ id: 'quota-fixture', name: 'Quota fixture', baseUrl: 'http://127.0.0.1:1/v1',
  apiKey: 'isolated-not-a-credential', model: 'fixture' }).ok);
assert(config.selectProfile('quota-fixture').ok);
fs.writeFileSync(path.join(owned.profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }));

const alpha = 'codex-home:aaaaaaaaaaaa';
const beta = 'codex-home:bbbbbbbbbbbb';
const choices = [
  { id: alpha, label: 'Codex · Alpha' }, { id: beta, label: 'Codex · Beta' },
  { id: 'codex-appserver', label: 'Codex App Server' },
  { id: 'agent:kimi', label: 'Kimi Code' },
  { id: 'agent:agy', label: 'Antigravity' },
  { id: 'agent:claude', label: 'Claude Code' },
].map(choice => ({ ...choice, kind: 'native', hostId: 'local', available: true,
  adapterId: choice.id.startsWith('agent:') ? choice.id.slice(6) : 'codex' }));
const iso = timestamp => new Date(timestamp).toISOString();
function account(label, remaining, observed = Date.now()) {
  return { mode: 'bound', label, planLabel: 'Fixture', authState: 'authenticated', subscriptionQuota: {
    observedAt: iso(observed), freshUntil: observed + 90000,
    buckets: [
      { id: 'codex:primary', windowMinutes: 300, remainingPercent: remaining, resetAt: iso(observed + 3600000) },
      { id: 'codex:secondary', windowMinutes: 10080, remainingPercent: 65, resetAt: iso(observed + 86400000) },
    ],
  } };
}
const report = { ok: false, profile: 'isolated', quotaSource: liveAccount ? 'recorded real read and synthetic choices' : 'synthetic choices', checks: [], pageErrors: [], screenshots: [] };
const botQuota = liveAccount || account('Bot fixture account', 47);

async function run() {
  const executablePath = bundle ? path.join(bundle, 'Contents/MacOS/Bot Studio') : require('electron');
  const app = await _electron.launch({ cwd: repo, executablePath,
    args: [...(bundle ? [] : [repo]), '--use-mock-keychain', '--user-data-dir=' + owned.profile], timeout: 60000,
    env: { ...owned.env, OPENBOT_NO_FOREGROUND: '1', OPENBOT_DISABLE_BG_DISCOVERY: '1', OPENBOT_CODEX_HISTORY_SOURCES: '[]' } });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(16000);
    page.on('pageerror', error => report.pageErrors.push(error.message));
    await page.waitForFunction(() => document.readyState !== 'loading' && typeof window.grokbot?.unifiedWorkspaceExecutorQuota === 'function');
    const runtime = await app.evaluate(({ app }) => ({
      profile: app.getPath('userData'), appPath: app.getAppPath(), packaged: app.isPackaged
    }));
    assert.equal(runtime.profile, owned.profile);
    assert.equal(runtime.packaged, Boolean(bundle));
    assert.equal(runtime.appPath, bundle ? path.join(bundle, 'Contents/Resources/app.asar') : repo);
    report.packaged = runtime.packaged;
    const win = await app.browserWindow(page);
    await win.evaluate(w => w.setSize(1440, 900));

    // The workspace, form, preload and IPC transport are real. Only the directory
    // picker and quota/catalog responses are replaced so no account is probed here.
    await app.evaluate(({ ipcMain, dialog, session }, { folder, choices, alpha, beta }) => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, done) => done({ cancel: true }));
      const handlers = ipcMain._invokeHandlers;
      for (const channel of ['unified-workspace:bind-root', 'unified-workspace:thread-executors', 'unified-workspace:executor-quota']) {
        if (typeof handlers.get(channel) !== 'function') throw new Error('Expected a production IPC handler: ' + channel);
      }
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [folder] });
      const envelope = input => ({ ok: true, spaceId: input.spaceId, scopeRevision: input.scopeRevision });
      handlers.set('unified-workspace:thread-executors', (_event, input) => ({ ...envelope(input), choices, defaultChoiceId: 'default' }));
      const fixture = { calls: [], pending: {}, botRef: '', botAccount: null, alpha, beta };
      const iso = timestamp => new Date(timestamp).toISOString();
      globalThis.executorQuotaUiFixture = fixture;
      handlers.set('unified-workspace:executor-quota', (_event, input) => {
        const target = input.executionChoice || input.botRef?.id;
        fixture.calls.push({ target, force: input.force === true });
        if (target === 'codex-appserver') return { ...envelope(input), account: { authState: 'unverified' } };
        if (target === 'agent:kimi') {
          const observed = Date.now();
          return { ...envelope(input), account: {
            providerId: 'agent:kimi', providerLabel: 'Kimi Code', mode: 'native',
            label: 'Kimi Code (~/.kimi-code)', subscriptionTag: 'Kimi Code 订阅',
            modelSource: 'native-subscription', authState: 'authenticated',
            expiresAt: new Date(observed + 10 * 86400000).toISOString(), expiresAtSource: 'manual',
            subscriptionQuota: { observedAt: iso(observed), freshUntil: observed + 90000, restricted: false,
              buckets: [
                { id: 'kimi:5h', windowMinutes: 300, remainingPercent: 96, resetAt: iso(observed + 3600000) },
                { id: 'kimi:7d', windowMinutes: 10080, remainingPercent: 92, resetAt: iso(observed + 86400000) }
              ] }
          } };
        }
        if (target === 'agent:agy') {
          const observed = Date.now();
          return { ...envelope(input), account: {
            providerId: 'agent:agy', providerLabel: 'Antigravity', mode: 'native',
            label: 'user@example.com', subscriptionTag: 'Google AI 订阅',
            modelSource: 'native-subscription', authState: 'authenticated',
            subscriptionQuota: { observedAt: iso(observed), freshUntil: observed + 90000, restricted: false,
              buckets: [
                { id: 'gemini-weekly', groupLabel: 'Gemini 模型', windowMinutes: 10080, remainingPercent: 88, resetAt: iso(observed + 86400000) }
              ] }
          } };
        }
        if (target === fixture.alpha || target === fixture.beta) {
          return new Promise(resolve => { fixture.pending[target] = account => resolve({ ...envelope(input), account }); });
        }
        return { ...envelope(input), account: target === fixture.botRef ? fixture.botAccount : null };
      });
    }, { folder, choices, alpha, beta });

    const scope = { spaceId: 'personal', scopeRevision: 1 };
    const bridge = async (method, input = {}) => {
      const result = await page.evaluate(({ method, input }) => window.grokbot[method](input), { method, input: { ...scope, ...input } });
      assert.equal(result?.ok, true, `Workspace fixture operation ${method} failed (${result?.code || 'unknown'})`);
      return result;
    };
    const command = (action, input) => bridge('unifiedWorkspaceCommand', { action, operationId: randomUUID(), ...input });
    const state = await bridge('unifiedWorkspaceState');
    const botRef = i => ({ type: 'BotInstanceRef', id: state.bots.find(bot => bot.botId === bots[i].id).id });
    await app.evaluate((_electron, { id, account }) => {
      Object.assign(globalThis.executorQuotaUiFixture, { botRef: id, botAccount: account });
    }, { id: botRef(1).id, account: botQuota });
    const project = (await command('createProject', { name: '额度委派验收' })).entity;
    await command('relate', { subjectRef: botRef(0), predicate: 'bot_owns_project', objectRef: { type: 'Project', id: project.id } });
    await bridge('unifiedWorkspaceBindRoot', { projectId: project.id, operationId: randomUUID() });
    const task = (await command('createTask', { goal: '检查委派额度', primaryProjectId: project.id, ownerBotRef: botRef(0) })).entity;
    const thread = (await command('createThread', { title: '额度验收任务会话', primaryProjectId: project.id,
      participatingBotRef: botRef(0), taskId: task.id })).entity;
    await page.reload();
    const sessionRow = page.locator([
      `[data-bot-related-thread="${thread.id}"]:visible`, `[data-ouw-experiment-task-thread="${thread.id}"]:visible`,
      `[data-ouw-thread-id="${thread.id}"]:visible`,
    ].join(',')).first();
    await page.locator('#btn-workspace-perspective').waitFor();
    if (!(await sessionRow.isVisible()) && await page.locator('#btn-workspace-perspective').getAttribute('data-next-perspective') === 'projects') {
      await page.locator('#btn-workspace-perspective').click();
    }
    await sessionRow.click();
    await page.locator(`[data-ouw-project-collaboration-task="${task.id}"]`).click();
    await page.getByRole('button', { name: /^(?:委派|Delegate)…$/ }).click();

    const form = page.locator('[data-ouw-delegate-form]');
    const quota = form.locator('[data-ouw-delegate-quota]');
    const status = quota.getByRole('status');
    const expectText = text => status.getByText(text, { exact: false }).first().waitFor();
    const bot = form.locator('select[name="delegate-bot"]');
    const mode = form.locator('[data-ouw-delegate-mode]');
    const executor = form.locator('[data-ouw-delegate-executor]');
    const check = label => { report.checks.push(label); console.log('PASS ' + label); };
    const pending = target => app.evaluate((_electron, target) => Boolean(globalThis.executorQuotaUiFixture.pending[target]), target);
    const resolve = (target, fixtureAccount) => app.evaluate((_electron, { target, fixtureAccount }) => {
      const queue = globalThis.executorQuotaUiFixture.pending;
      queue[target](fixtureAccount);
      delete queue[target];
    }, { target, fixtureAccount });
    const waitForPending = async target => {
      for (let i = 0; i < 50; i++) {
        if (await pending(target)) return;
        await new Promise(done => setTimeout(done, 20));
      }
      throw new Error('Quota IPC did not reach the isolated host fixture.');
    };

    await bot.selectOption(botRef(1).id);
    await status.waitFor();
    await page.waitForFunction(() => /(?:上次核对|核对于|Last checked|Checked )/.test(document.querySelector('[data-ouw-delegate-quota] [role=status]')?.textContent || ''));
    const botQuotaMatches = await status.evaluate((node, source) => {
      const text = node.textContent;
      const expected = window.OpenBotCodexQuota.format(source, (zh, en) => /(?:上次核对|核对于)/.test(text) ? zh : en);
      return expected.every(row => text.includes(row)) && expected.some(row => /核对|[Cc]hecked/.test(row));
    }, botQuota);
    assert(botQuotaMatches, 'Recorded quota and check time did not reach the selected Bot.');
    check(liveAccount ? 'Selected Bot renders the recorded authenticated Codex quota/reset/check time' : 'Selected Bot renders the fixture quota/reset/check time');
    await bot.selectOption(botRef(0).id);
    await quota.waitFor({ state: 'hidden' });
    check('Selecting a Bot without Codex quota clears the previous account');

    await mode.selectOption('direct');
    await executor.locator(`option[value="${alpha}"]`).waitFor({ state: 'attached' });
    await executor.selectOption(alpha);
    await expectText(/正在核对订阅额度|Checking subscription quota/);
    await waitForPending(alpha);
    await executor.selectOption(beta);
    await waitForPending(beta);
    await resolve(beta, account('Beta account', 26));
    await expectText('Beta account');
    await expectText(/(?:剩余 |Left )26%/);
    await expectText(/重置于|Resets /);
    await expectText(/核对于|Checked /);
    await resolve(alpha, account('Alpha account', 81));
    // Drain Electron IPC and the browser microtask queue before checking the repaint.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await status.getByText('Alpha account', { exact: false }).count(), 0);
    assert(await status.getByText('Beta account', { exact: false }).isVisible());
    check('Out-of-order account replies preserve the latest selected direct executor');

    const image = 'direct-beta-light.png';
    await page.screenshot({ path: path.join(out, image), animations: 'disabled' });
    report.screenshots.push(image);
    await quota.getByRole('button', { name: /^(?:刷新额度|Refresh quota)$/ }).click();
    await waitForPending(beta);
    const forced = await app.evaluate(() => globalThis.executorQuotaUiFixture.calls.at(-1));
    assert.deepEqual(forced, { target: beta, force: true });
    await resolve(beta, account('Beta account', 47, Date.now() - 180000));
    await expectText(/上次核对|Last checked/);
    await expectText(/数据已过期|Stale data/);
    check('Refresh stays on the selected account and stale data is visibly labelled');

    await quota.getByRole('button', { name: /^(?:刷新额度|Refresh quota)$/ }).click();
    await waitForPending(beta);
    const shortLived = account('Beta account', 52);
    shortLived.subscriptionQuota.freshUntil = Date.now() + 1500;
    await resolve(beta, shortLived);
    await expectText(/· (?:剩余 |Left )52%/);
    const reads = () => app.evaluate(() => globalThis.executorQuotaUiFixture.calls.length);
    const beforeExpiry = await reads();
    await expectText(/· (?:上次剩余 |Last observed )52%/);
    await expectText(/数据已过期|Stale data/);
    assert.equal(await executor.inputValue(), beta);
    assert.equal(await reads(), beforeExpiry);
    check('An open selector marks expiring quota stale without another IPC read');

    await win.evaluate(w => w.setSize(980, 720));
    assert((await page.evaluate(() => window.grokbot.setAppearance('dark'))).ok);
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark' && window.innerWidth <= 980);
    assert(await quota.evaluate(node => node.scrollWidth <= node.clientWidth));
    const narrowImage = 'direct-beta-stale-dark-980.png';
    await page.screenshot({ path: path.join(out, narrowImage), animations: 'disabled' });
    report.screenshots.push(narrowImage);
    check('Quota remains readable without horizontal overflow at 980px in dark mode');

    await executor.selectOption('codex-appserver');
    await expectText(/此执行器的账号额度待核对|Account quota unverified for this executor/);
    assert(!/%/.test(await status.innerText()));
    await executor.selectOption('agent:kimi');
    await expectText('Kimi Code 订阅');
    await expectText(/5 小时.*96%/);
    await expectText(/7 天.*92%/);
    await expectText(/订阅到期|Expires /);
    const kimiImage = 'direct-kimi-dark-980.png';
    await page.screenshot({ path: path.join(out, kimiImage), animations: 'disabled' });
    report.screenshots.push(kimiImage);
    await executor.selectOption('agent:agy');
    await expectText('Google AI 订阅');
    await expectText(/Gemini 模型.*88%/);
    await executor.selectOption('agent:claude');
    await quota.waitFor({ state: 'hidden' });
    check('Direct Kimi and Antigravity executors show subscription tag, quota, and expiry; unrelated executors hide the row');
    assert.deepEqual(report.pageErrors, []);
    report.ok = true;
  } finally {
    await app.close();
    removeOwnedUiHome(owned.owned);
  }
}

run().catch(error => {
  report.error = error.message;
  console.error(error.stack || error);
  process.exitCode = 1;
}).finally(() => {
  fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
});
