'use strict';

// Source Electron publishes a synthetic transcript to a real loopback authority.
// A fresh Chromium mobile viewport reads it. No external services or live profiles.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron, chromium } = require('playwright-core');
const { Store } = require('../src/store');
const { prepareUnifiedProfile, preflightUnifiedProfileWhenReady } = require('../src/unified-workspace-profile');
const { createPlatformAccountServer } = require('../src/platform-account-server');
const { fingerprint } = require('../src/build-fingerprint');
const { gracefulClose, until } = require('./org-chart-fixtures');

const checkout = path.resolve(__dirname, '..');
const releaseApp = process.env.OPENBOT_TEST_RELEASE_APP;
if (releaseApp) assert(releaseApp.startsWith('/Volumes/SanDisk/OpenBot/build-runs/') &&
  releaseApp.endsWith('/Bot Studio.app') && fs.realpathSync(releaseApp) === releaseApp);
const evidence = process.env.OPENBOT_TRANSCRIPT_SHARE_EVIDENCE;
assert(evidence && path.isAbsolute(evidence) && fs.realpathSync(evidence) === evidence);
assert.equal(fs.readdirSync(evidence).length, 0, 'Use a fresh owned evidence directory');
const chromeExecutable = process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const output = path.join(evidence, 'acceptance.json');
const day = 86_400_000;
const fixtureBotName = '资料审阅 Bot · 共享对话验收';
const privateText = /OUT_OF_RANGE|RAW_PAGE_CONTEXT|OTHER_BOT_CANARY|TOOL_OUTPUT_CANARY|TOOL_ARGUMENT_CANARY|FILE_NAME_CANARY|HIDDEN_CARD_CANARY|STREAMING_CANARY|STOPPED_CANARY|localsecret12345|PRIVATE_MEMORY_CANARY/;
const guestViewport = { width: 390, height: 844 };
const report = { ok: false, checks: [], pageErrors: [], sourceStart: fingerprint(checkout).sourceSha256,
  evidenceType: 'source-electron-and-loopback-authority', guest: { evidenceType: 'Chromium mobile emulation', viewport: guestViewport } };
let app, page, browser, authority;

const record = check => { report.checks.push(check); console.log('PASS ' + check); };
const sanitize = value => String(value).replace(/#token=[A-Za-z0-9_-]+/g, '#token=[redacted]');
const observe = target => target.on('pageerror', error => report.pageErrors.push(sanitize(error.message)));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });

function bot(id, name, messages) {
  return { id, name, avatar: 'orbit', color: '#075bff', model: 'owned-fixture', providerId: '',
    persona: 'Synthetic acceptance fixture', harness: 'dsh', toolsEnabled: false, containerEnabled: false,
    agent: null, channels: {}, messages, files: [], skills: [], memory: { profile: 'PRIVATE_MEMORY_CANARY', journal: [] } };
}

async function seed() {
  const owner = path.join(evidence, 'owner');
  const data = path.join(owner, 'data'), home = path.join(owner, 'home'), temp = path.join(owner, 'tmp');
  for (const dir of [owner, data, home, temp]) fs.mkdirSync(dir, { mode: 0o700 });
  const timestamp = Date.now() - 60000;
  let serial = 0;
  const msg = (role, text, fields = {}) => ({ id: 'synthetic-message-' + ++serial, role, text,
    ts: timestamp + 1000 * serial, ...fields });
  const outside = [msg('user', 'OUT_OF_RANGE_最早合成提问'), msg('bot', 'OUT_OF_RANGE_最早合成回复')];
  const ordinary = Array.from({ length: 4 }, (_, index) => [
    msg('user', `第 ${index + 1} 轮合成提问`), msg('bot', `第 ${index + 1} 轮合成回复`),
  ]).flat();
  const finalQuestion = '只分享界面显示的这条合成问题。';
  const finalReply = '这是合成回复，保留 <b>字面文本</b> 与换行。\n局部凭据样例 api_key=localsecret12345';
  const rendered = [
    msg('user', 'RAW_PAGE_CONTEXT_CANARY', { pageInstruction: finalQuestion, attachments: [{ name: 'FILE_NAME_CANARY' }] }),
    msg('tool', 'TOOL_OUTPUT_CANARY'),
    msg('bot', 'STREAMING_CANARY', { streaming: true }),
    msg('bot', 'STOPPED_CANARY', { stopped: true }),
    msg('bot', finalReply, { toolCalls: [{ name: 'fixture', arguments: 'TOOL_ARGUMENT_CANARY' }],
      file: { name: 'FILE_NAME_CANARY' }, card: { text: 'HIDDEN_CARD_CANARY' } }),
  ];
  const publisher = bot('share_owner', fixtureBotName, [...outside, ...ordinary, ...rendered]);
  const otherBot = bot('other_bot', '另一个独立验收 Bot', [msg('user', 'OTHER_BOT_CANARY')]);
  const state = { version: 7, bots: [publisher, otherBot], primaryBotId: publisher.id, activeId: publisher.id,
    shared: { files: [], skills: [] }, view: 'chat', workspacePerspectiveExperiment: true };
  assert.equal(new Store(data).save(state).ok, true);
  write(path.join(data, 'config.json'), {});
  write(path.join(data, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });
  const boundary = { home: data, isBoundaryHeld: () => true };
  await prepareUnifiedProfile({ ...boundary, upgradeOwnerStores: true });
  await preflightUnifiedProfileWhenReady(boundary);
  return { data, home, temp, expected: [...ordinary.map(({ role, text }) => ({ role, text })),
    { role: 'user', text: finalQuestion }, { role: 'bot', text: finalReply.replace('api_key=localsecret12345', 'api_key = [REDACTED]') }] };
}

async function startAuthority() {
  let displacement = 0;
  const provider = {
    async beginDevice() { return { deviceCode: 'owned-device', userCode: 'OWND-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 1 }; },
    async pollDevice() { return { status: 'authorized', accessToken: 'owned-provider-result', scopes: ['read:user'], tokenType: 'bearer', expiresIn: null }; },
    async identify() { return { id: '12345678', login: 'owned-publisher', displayName: 'Owned publisher' }; },
  };
  const server = await createPlatformAccountServer({ directory: path.join(evidence, 'authority'), provider,
    transcriptSharing: true, now: () => Date.now() + displacement });
  return { ...server, advance(ms) { displacement += ms; } };
}

function ownedEnv(owned) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/OPENBOT|GROKBOT|API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|MOONSHOT|KIMI|CLAUDE|CODEX_HOME|NODE_OPTIONS|ELECTRON_RUN_AS_NODE|CFFIXED_USER_HOME|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY/i.test(key)));
  return { ...env, HOME: owned.home, USERPROFILE: owned.home, TMPDIR: owned.temp, PATH: '/usr/bin:/bin',
    OPENBOT_USERDATA: owned.data, OPENBOT_ACCOUNT_URL: authority.url, OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]',
    OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]' };
}

async function openShare() {
  await page.locator('#btn-more').press('Enter');
  await page.locator('#btn-transcript-share').press('Enter');
  await page.locator('#transcript-share-dialog').waitFor({ state: 'visible' });
}

async function signIn() {
  const action = (name, input) => page.evaluate(({ action, input }) => window.grokbot.platformAccountAction({ action, input }), { action: name, input });
  const start = await action('start', { deviceName: 'Owned transcript QA' });
  assert.equal(start.ok, true, start.code);
  await until(async () => (await action('poll', { flowId: start.status.flow.id })).status?.connected === true,
    'synthetic sign-in at actual account authority', 15000);
}

async function snapshotImage(target, filename) {
  await target.screenshot({ path: path.join(evidence, filename + '.png'),
    mask: [target.locator('#transcript-share-url')], maskColor: '#777781' });
}

async function chooseRange() {
  const preview = page.locator('#transcript-share-preview');
  await page.locator('#transcript-share-range').selectOption('10');
  await page.locator('#transcript-share-days').selectOption('1');
  await preview.getByText('只分享界面显示的这条合成问题。', { exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector('#transcript-share-submit')?.disabled &&
    document.querySelectorAll('#transcript-share-preview li').length === 10);
  return preview;
}

async function createLink() {
  await page.locator('#transcript-share-submit').press('Enter');
  const url = page.locator('#transcript-share-url');
  await url.waitFor({ state: 'visible' });
  const link = await url.inputValue();
  const parsed = new URL(link);
  assert.ok(parsed.origin === authority.url && /^\/t\/[0-9a-f-]{36}$/.test(parsed.pathname) &&
    /^#token=[A-Za-z0-9_-]{43}$/.test(parsed.hash), 'share link uses the fixture authority and keeps its token in the fragment');
  assert.match(await page.locator('#transcript-share-expiry').textContent(), /到期|有效至/);
  return link;
}

async function assertUnavailable(guest, context, link, file) {
  assert.ok(guest.url() === link, 'guest is viewing the intended share');
  const [read] = await Promise.all([
    guest.waitForResponse(response => new URL(response.url()).pathname === '/v1/transcript/shares/read'),
    guest.reload({ waitUntil: 'domcontentloaded' }),
  ]);
  assert.equal(read.status(), 404);
  await guest.getByRole('status').filter({ hasText: /过期|撤销|无法使用/ }).waitFor();
  assert.equal(await guest.locator('#transcript-messages li').count(), 0);
  assert.deepEqual(await context.cookies(authority.url), []);
  await guest.screenshot({ path: path.join(evidence, file + '.png') });
}

async function verify() {
  const owned = await seed();
  authority = await startAuthority();
  app = await _electron.launch({ executablePath: releaseApp ? path.join(releaseApp, 'Contents/MacOS/Bot Studio') : require('electron'),
    args: [...(releaseApp ? [] : [checkout]),
    '--use-mock-keychain', '--disable-features=DeclarativePerformanceObserver'], cwd: checkout,
    env: ownedEnv(owned), timeout: 45000 });
  page = await until(() => app.windows().find(window => window.url().endsWith('/renderer/index.html')), 'owned Electron renderer');
  if (releaseApp) {
    report.packagedPath = await app.evaluate(({ app }) => app.isPackaged && app.getAppPath());
    assert.equal(report.packagedPath, path.join(releaseApp, 'Contents/Resources/app.asar'));
  }
  page.setDefaultTimeout(15000);
  observe(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await app.evaluate(({ app: electron, BrowserWindow }, data) => {
    if (electron.getPath('userData') !== data) throw new Error('Publisher home mismatch');
    const host = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('/renderer/index.html'));
    host.setSize(1180, 820);
    host.show();
  }, owned.data);
  await page.locator('#messages').getByText('只分享界面显示的这条合成问题。', { exact: true }).waitFor();
  const snapshot = () => page.evaluate(async () => (await window.grokbot.loadState()).bots
    .filter(entry => ['share_owner', 'other_bot'].includes(entry.id)).map(({ id, messages, memory }) => ({ id, messages, memory })));
  const before = await snapshot();
  assert.ok(privateText.test(JSON.stringify(before)), 'privacy canaries are actually present in publisher state');

  await openShare();
  await page.locator('#transcript-share-signin').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#transcript-share-submit').isVisible(), false);
  await page.keyboard.press('Escape');
  await page.locator('#transcript-share-dialog').waitFor({ state: 'hidden' });
  record('A signed-out owner is prompted to sign in before publishing');
  await signIn();
  await openShare();
  const preview = await chooseRange();
  const reviewed = await preview.textContent();
  assert.doesNotMatch(reviewed, privateText);
  assert.match(reviewed, /\[REDACTED\]/);
  await snapshotImage(page, 'transcript-review-light');
  record('Keyboard opens the share dialog and the selected text preview redacts private material');

  const link = await createLink();
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true,
    value: { writeText: async text => { window.ownedCopiedTranscript = text; } } }));
  await page.locator('#transcript-share-submit').press('Enter');
  assert.ok(await page.evaluate(expected => window.ownedCopiedTranscript === expected, link), 'clipboard control forwards exactly the generated link');
  await snapshotImage(page, 'transcript-link-light');
  record('Desktop owner publishes at the real authority and copies the access link');

  const guestHome = path.join(evidence, 'guest-home');
  fs.mkdirSync(guestHome, { mode: 0o700 });
  browser = await chromium.launch({ executablePath: chromeExecutable, headless: true, env: { ...ownedEnv(owned), HOME: guestHome },
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync'] });
  const context = await browser.newContext({ viewport: guestViewport, isMobile: true, hasTouch: true,
    colorScheme: 'light', reducedMotion: 'reduce', locale: 'zh-CN' });
  const external = [];
  await context.route('**/*', route => {
    const target = new URL(route.request().url());
    if (target.origin !== authority.url) { external.push(target.origin); return route.abort(); }
    return route.continue();
  });
  const guest = await context.newPage();
  guest.setDefaultTimeout(15000);
  observe(guest);
  const requests = [];
  guest.on('request', request => {
    const target = new URL(request.url());
    requests.push({ method: request.method(), path: target.pathname, fragmentSent: Boolean(target.hash),
      cookieSent: Boolean(request.headers().cookie), authorizationSent: Boolean(request.headers().authorization) });
  });
  const landing = await guest.goto(link, { waitUntil: 'domcontentloaded' });
  assert.equal(landing.status(), 200);
  assert.equal(landing.headers()['referrer-policy'], 'no-referrer');
  await guest.locator('#transcript-title').filter({ hasText: fixtureBotName }).waitFor();
  const rows = guest.locator('#transcript-messages li[data-role]');
  await rows.last().waitFor();
  const observed = await rows.evaluateAll(items => items.map(item => ({ role: item.dataset.role, text: item.querySelector('.message-text')?.textContent })));
  assert.deepEqual(observed, owned.expected);
  assert.equal(await guest.locator('.message-text b').count(), 0);
  assert.doesNotMatch(await guest.locator('body').innerText(), privateText);
  assert.deepEqual(await context.cookies(authority.url), []);
  assert.ok(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'guest transcript fits the touch viewport');
  await guest.screenshot({ path: path.join(evidence, 'transcript-guest-mobile-simulation.png'), fullPage: true });
  record('Anonymous simulated mobile Chromium renders exactly ten allowed messages with both speaker roles');

  await guest.evaluate(() => { location.hash = 'token=' + 'A'.repeat(42) + 'B'; });
  await guest.getByText('分享链接不完整', { exact:true }).waitFor();
  assert.equal(await rows.count(), 0);
  assert.equal(await guest.getByRole('button', { name:'重新读取' }).isVisible(), false);
  await guest.evaluate(hash => { location.hash = hash; }, new URL(link).hash);
  await guest.getByRole('heading', { name:fixtureBotName }).waitFor();
  await rows.last().waitFor();
  assert.equal(await rows.count(), owned.expected.length);
  record('Same-tab links replace the previous transcript and treat invalid tokens as incomplete links');

  await page.locator('#transcript-share-manage').click();
  await page.locator('[data-transcript-share-revoke]').first().click();
  await page.locator('#transcript-share-revoke-confirm').click();
  await page.locator('#transcript-share-revoke-confirm').waitFor({ state: 'hidden' });
  await assertUnavailable(guest, context, link, 'transcript-guest-revoked');
  await page.keyboard.press('Escape');
  await page.locator('#transcript-share-dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#btn-more').evaluate(button => document.activeElement === button), true);
  record('Owner revocation blocks a guest reload and Escape returns focus to More');

  assert.equal((await page.evaluate(() => window.grokbot.setAppearance('dark'))).effective, 'dark');
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('/renderer/index.html')).setSize(980, 740);
  });
  await page.waitForFunction(() => innerWidth <= 980 && matchMedia('(prefers-color-scheme: dark)').matches);
  await openShare();
  await chooseRange();
  await snapshotImage(page, 'transcript-review-dark-980');
  const expiring = await createLink();
  assert.ok(expiring !== link, 'second publish allocates a distinct link');
  await guest.goto(expiring, { waitUntil: 'domcontentloaded' });
  await guest.locator('#transcript-title').filter({ hasText: fixtureBotName }).waitFor();
  authority.advance(day + 1000);
  await assertUnavailable(guest, context, expiring, 'transcript-guest-expired');
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(external, []);
  assert.ok(requests.some(request => request.method === 'POST' && request.path === '/v1/transcript/shares/read'));
  assert.ok(requests.every(request => !request.fragmentSent && !request.cookieSent && !request.authorizationSent));
  report.guest.requests = requests;
  record('Expiry stops future reads, and sharing leaves the owner and unrelated Bot histories intact');
  assert.deepEqual(report.pageErrors, []);
  await context.close();
}

(async () => {
  try { await verify(); report.ok = true; }
  catch (error) {
    report.error = sanitize(error.stack || error.message);
    if (page) await snapshotImage(page, 'failure-publisher').catch(() => {});
  } finally {
    try { await browser?.close(); } catch (error) { report.ok = false; report.browserCloseError = sanitize(error.message); }
    if (app) {
      try { report.close = await gracefulClose(app, evidence, { timeoutMs: 60000 }); }
      catch (error) { report.ok = false; report.closeError = sanitize(error.message); }
    }
    try { await authority?.close(); } catch (error) { report.ok = false; report.authorityCloseError = sanitize(error.message); }
    report.sourceEnd = fingerprint(checkout).sourceSha256;
    if (report.sourceStart !== report.sourceEnd) report.ok = false;
    write(output, report);
    if (!report.ok) {
      console.error(report.error || report.closeError || report.browserCloseError || report.authorityCloseError || 'Source changed during verification');
      process.exitCode = 1;
    } else console.log('TRANSCRIPT SHARE ACCEPTANCE PASS ' + evidence);
  }
})();
