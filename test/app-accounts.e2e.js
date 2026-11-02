'use strict';
// Product Electron/IPC with owned offline Feishu records. Mail rows are an
// explicitly labelled rendering fixture, never stored or authorized accounts.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { Config } = require('../src/config');
const { fingerprint } = require('../src/build-fingerprint');
const { appAction } = require('./ui-helpers');
const { gracefulClose } = require('./org-chart-fixtures');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');
const root = path.resolve(__dirname, '..');
const harness = require('./full-integration-candidate-helper');
const candidate = process.env.OPENBOT_E2E_APP || '';
const out = process.env.OPENBOT_ACCOUNT_EVIDENCE;
assert(out && path.isAbsolute(out), 'Fresh explicit evidence path required');
harness.validateFullIntegrationOutput(out);
const candidateIdentity = candidate ? harness.validateFullIntegrationCandidate(candidate, out, root) : null;
if (candidate) assert(candidateIdentity, 'Only the fixed verified candidate may run');
fs.mkdirSync(out, { recursive: false, mode: 0o700 });
const { owned, profile: home, env } = harness.createIsolatedUiHome('ob-account-');
const language = process.env.OPENBOT_ACCOUNT_LANGUAGE === 'en' ? 'en' : 'zh-CN';
fs.writeFileSync(path.join(home, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language }));
const botId = 'account_owned_bot';
assert.equal(new Config(home).upsertProfile({ id: 'account_fixture', name: 'Owned offline profile',
  baseUrl: 'http://127.0.0.1:9/v1', model: 'owned-offline', apiKey: 'owned-offline-never-call' }).ok, true);
new Store(home).save({ bots: [{ id: botId, name: '账号页验收伙伴', avatar: 'pal-sprout', color: '#5b8cff',
  model: 'owned-offline', providerId: 'account_fixture', harness: 'legacy', executionLocation: 'local', agent: null,
  toolsEnabled: false, containerEnabled: false, persona: 'Owned offline fixture',
  messages: [], files: [], skills: [], channels: { telegram: { connected: false, token: '' } }, memory: { profile: '', journal: [] } }],
  primaryBotId: botId, activeId: botId, view: 'chat', configOpen: false, orgMinimal: false });
const source = fingerprint(root);
const evidence = { ok: false, language, sourceSha256: source.sourceSha256, packaged: Boolean(candidate), candidateIdentity, checks: [], screenshots: [], errors: [], requests: [], liveMailAuthorization: false };
let app, page, failure;
function check(name, value) { assert(value, name); evidence.checks.push(name); console.log('PASS ' + name); }
async function shot(name, target) {
  if (target) await page.locator(target).scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(out, name + '.png') }); evidence.screenshots.push(name + '.png');
}
async function theme(value) {
  const result = await page.evaluate(v => window.grokbot.setAppearance(v), value);
  assert.equal(result.ok, true); await page.emulateMedia({ colorScheme: value, reducedMotion: 'reduce' });
}
async function openApps() { await appAction(page, '#btn-settings'); await page.locator('#set-tab-apps').click(); }
async function twoColumnCards(label) {
  const layout = await page.evaluate(() => {
    const grid = document.querySelector('.apps-grid');
    const first = grid.querySelector('[data-app="telegram"]').getBoundingClientRect();
    const feishu = grid.querySelector('[data-app="feishu"]').getBoundingClientRect();
    const next = grid.querySelector('[data-app="dingtalk"]').getBoundingClientRect();
    return { columns: getComputedStyle(grid).gridTemplateColumns.split(' ').length,
      sameWidth: Math.abs(feishu.width - first.width) < 2,
      paired: Math.abs(feishu.top - next.top) < 2 && next.left > feishu.left,
      fits: feishu.width <= grid.clientWidth / 2 + 1 };
  });
  check(label + ' keeps Feishu in the same two-column grid', layout.columns === 2 && layout.sameWidth && layout.paired && layout.fits);
}
(async () => {
  try {
    if (candidate) assert.deepEqual(harness.validateFullIntegrationCandidate(candidate, out, root), candidateIdentity);
    app = await _electron.launch({ executablePath: candidate ? path.join(candidate, 'Contents/MacOS/OpenBot') : require('electron'), args: candidate ? [] : [root], cwd: root, env, timeout: 45000 });
    page = await app.firstWindow(); page.setDefaultTimeout(10000);
    page.on('pageerror', e => evidence.errors.push(e.message));
    page.on('request', r => { if (/^https?:/.test(r.url())) evidence.requests.push(r.url()); });
    await page.locator('#btn-settings').waitFor();
    await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
    evidence.identity = await app.evaluate(({ app }) => ({ appPath: app.getAppPath(), home: app.getPath('userData'), packaged: app.isPackaged, executable: process.execPath }));
    assert.equal(evidence.identity.home, home); assert.equal(evidence.identity.appPath, candidate ? path.join(candidate, 'Contents/Resources/app.asar') : root); assert.equal(evidence.identity.packaged, Boolean(candidate));
    assert.equal((await page.evaluate(() => window.grokbot.info())).runtime.build.sourceSha256, source.sourceSha256);
    await theme('light'); await openApps();
    await page.waitForFunction(() => window.OpenBotFeishuAccounts.snapshot().loaded);
    const cards = page.locator('.apps-grid > .apps-card[data-app]');
    check('every catalog app has a collapsed account list', await cards.count() === await cards.locator('details[data-testid="app-account-list"]').count());
    check('Gmail begins with zero account bubbles', await page.locator('[data-app="gmail"] [data-testid="app-account-bubble"]').count() === 0);
    check('connection editor starts collapsed', await page.locator('#feishu-account-editor').getAttribute('open') === null);
    await twoColumnCards('Desktop empty state');
    const description = page.locator('[data-app="github"] [data-testid="app-account-description"]');
    await description.locator('summary').focus();
    await page.keyboard.press('Enter');
    check('application descriptions expand from the keyboard', await description.getAttribute('open') !== null);
    await page.keyboard.press('Enter');
    check('application descriptions collapse without changing columns', await description.getAttribute('open') === null);
    await shot('01-overview-empty-light', '.apps-grid');
    // Real product save calls, no probe/connect and no provider SDK substitution.
    for (let i = 1; i <= 3; i++) {
      const result = await page.evaluate(({ botId, i }) => window.grokbot.feishuSave({ name: i === 1 ? '日常素材' : i === 2 ? '短剧工作室与长名称账号' : '协作备用',
        appId: 'cli_' + String(i).padStart(16, '0'), appSecret: 'OWNED_OFFLINE_SECRET_' + i, botId,
        botOpenId: '', allowedUsers: ['ou_owned_user'], allowedGroups: [] }), { botId, i });
      assert.equal(result.ok, true, result.code || 'Offline save failed');
    }
    await page.locator('#feishu-refresh').click();
    const feishu = page.locator('[data-app="feishu"]');
    await feishu.locator('[data-testid="app-account-bubble"]').first().waitFor();
    check('three saved connections show two avatar bubbles and overflow', await feishu.locator('[data-testid="app-account-bubble"]').count() === 2 && await feishu.locator('[data-testid="app-account-more"]').count() === 1);
    const circle = await feishu.locator('[data-testid="app-account-avatar"]').first().boundingBox();
    check('avatar bubbles remain small', circle && circle.width >= 16 && circle.width <= 22 && circle.height <= 22);
    await feishu.locator('[data-testid="app-account-bubble"]').nth(1).click();
    check('bubble expands the same app account list', await feishu.locator('details[data-testid="app-account-list"]').getAttribute('open') !== null);
    check('all three accounts stay present', await feishu.locator('[data-testid="app-account-row"]').count() === 3);
    await twoColumnCards('Expanded account list');
    await shot('02-three-accounts-light', '[data-app="feishu"]');
    await page.keyboard.press('Escape');
    check('Escape collapses the list', await feishu.locator('details[data-testid="app-account-list"]').getAttribute('open') === null);
    await feishu.locator('[data-testid="app-account-more"]').click();
    await feishu.locator('[data-testid="app-account-manage"]').nth(1).click();
    check('manage routes to the exact existing connection', await page.locator('#feishu-name').inputValue() === '短剧工作室与长名称账号');
    await twoColumnCards('Open connection settings');
    check('connection fields fit the half-width card', await feishu.evaluate(card => card.scrollWidth <= card.clientWidth + 1));
    await page.locator('#feishu-name').fill('未保存草稿');
    await feishu.locator('[data-testid="app-account-manage"]').first().click();
    check('switching accounts preserves unsaved edits', await page.locator('#feishu-name').inputValue() === '未保存草稿');
    check('blocked switch reports an error', await feishu.locator('.openbot-app-account-feedback').innerText().then(v => /保存|Save/.test(v)));
    await page.locator('#feishu-discard').click();
    await feishu.locator('[data-testid="app-account-manage"]').first().click();
    check('manage succeeds after discarding edits', await page.locator('#feishu-name').inputValue() === '日常素材');
    await page.locator('#feishu-account-editor > summary').click();
    await theme('dark'); await shot('03-three-accounts-dark', '[data-app="feishu"]');
    await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 760));
    await shot('04-three-accounts-compact-dark', '[data-app="feishu"]');
    await twoColumnCards('Compact desktop');
    check('compact account rows have no horizontal overflow', await feishu.evaluate(card => card.scrollWidth <= card.clientWidth + 1));
    await theme('light'); await shot('05-three-accounts-compact-light', '[data-app="feishu"]');
    // Component-only mail fixture: explicit visible title; this is not OAuth.
    await page.evaluate(avatarData => {
      const card = document.querySelector('[data-app="gmail"]'); card.querySelector('h3').textContent = window.OpenBotI18n.t('Gmail · 排版示例', 'Gmail · layout fixture');
      window.__ownedMailView = window.OpenBotAppAccounts.mount(card, { appId: 'gmail', available: true,
        accounts: [{ id: 'owned_a', label: '常用', address: 'primary@example.test', status: 'connected', canSendMail: true, isDefaultSender: true,
          avatarUrl: avatarData },
          { id: 'owned_b', label: '备用', address: 'second.account.with.a.very.long.address@example.test', status: 'saved', avatarUrl: 'https://untrusted.invalid/avatar.png' }] });
    }, 'data:image/png;base64,' + fs.readFileSync(path.join(root, 'renderer/assets/openbot-icon.png')).toString('base64'));
    const gmail = page.locator('[data-app="gmail"]');
    await gmail.locator('[data-testid="app-account-bubble"]').first().click();
    await gmail.locator('[data-testid="app-account-bubble"] [data-testid="app-account-avatar-image"]').first().waitFor({ state: 'visible' });
    check('local account avatar loads and replaces initials', await gmail.locator('[data-testid="app-account-avatar-image"]').first().evaluate(img => img.naturalWidth > 0 && !img.hidden));
    check('full email addresses appear in the expandable list', await gmail.innerText().then(v => v.includes('primary@example.test') && v.includes('second.account.with.a.very.long.address@example.test')));
    check('untrusted remote avatar is not loaded', await gmail.locator('img[src^="https:"]').count() === 0);
    await shot('06-mail-layout-fixture-light', '[data-app="gmail"]');
    const longEntry = gmail.locator('[data-testid="app-account-entry"]').nth(1);
    check('long account text is truncated in the compact list', await longEntry.evaluate(details => {
      const summary = details.querySelector('summary');
      return !details.open && Array.from(summary.querySelectorAll('*')).some(el => getComputedStyle(el).textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth);
    }));
    await longEntry.locator('summary').click();
    check('click reveals the full account address', await longEntry.getAttribute('open') !== null &&
      await longEntry.locator('[data-testid="app-account-entry-details"]').innerText().then(value => value.includes('second.account.with.a.very.long.address@example.test')));
    await page.evaluate(() => window.__ownedMailView.update({ loading: false }));
    check('refresh preserves expanded account details', await gmail.locator('[data-testid="app-account-entry"]').nth(1).getAttribute('open') !== null);
    await shot('07-mail-details-expanded', '[data-app="gmail"]');
    await page.evaluate(() => {
      document.querySelector('[data-app="gmail"] [data-testid="app-account-entry"][open]').open = false;
      window.__ownedMailView.update({ loading: false });
    });
    check('same-turn refresh cannot reopen closed account details', await gmail.locator('[data-testid="app-account-entry"]').nth(1).getAttribute('open') === null);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Enter');
    check('keyboard Enter reopens the account bubble list', await gmail.locator('details[data-testid="app-account-list"]').getAttribute('open') !== null);
    const focusedBefore = await page.evaluate(() => document.activeElement.getAttribute('data-account-id'));
    await page.evaluate(() => window.__ownedMailView.update({ loading: false }));
    check('status refresh keeps expanded state and focused account',
      await gmail.locator('details[data-testid="app-account-list"]').getAttribute('open') !== null &&
      await page.evaluate(() => document.activeElement.getAttribute('data-account-id')) === focusedBefore);
    await page.evaluate(() => window.__ownedMailView.update({ error: 'OWNED_FAILURE' }));
    check('failed refresh hides avatar bubbles and default-sender claims',
      await gmail.locator('[data-testid="app-account-bubble"]').count() === 0 &&
      await gmail.locator('.openbot-app-account-default').count() === 0 &&
      await gmail.locator('.openbot-app-account-status').first().innerText().then(v => /未知|unknown/.test(v)));
    await page.evaluate(() => window.__ownedMailView.update({ error: '', accounts: [{ id: 'broken', label: '头像失败回退',
      address: 'fallback@example.test', status: 'saved', avatarUrl: 'data:image/png;base64,AAAA' }] }));
    await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-app="gmail"] [data-testid="app-account-avatar-image"]')).every(img => !img.hasAttribute('src')));
    check('broken avatar falls back to account initials', await gmail.locator('[data-testid="app-account-avatar-fallback"]').first().isVisible());
    check('no renderer network requests', evidence.requests.length === 0);
    check('no renderer errors', evidence.errors.length === 0);
    assert.deepEqual(fingerprint(root), source, 'source frozen during acceptance');
    evidence.ok = true;
  } catch (error) {
    failure = error; evidence.failure = error.stack;
    if (page) {
      try {
        evidence.startup = await page.evaluate(() => {
          const button = document.querySelector('#btn-settings');
          const rect = button && button.getBoundingClientRect();
          return { url: location.href, readyState: document.readyState, title: document.title,
            button: button && { text: button.innerText, display: getComputedStyle(button).display,
              visibility: getComputedStyle(button).visibility, width: rect.width, height: rect.height },
            bodyText: document.body && document.body.innerText.slice(0, 2000) };
        });
        const name = 'failure-startup.png';
        await page.screenshot({ path: path.join(out, name) }); evidence.screenshots.push(name);
      } catch (captureError) { evidence.captureFailure = captureError.message; }
    }
  }
  finally {
    if (app) {
      const pid = app.process().pid;
      try { evidence.exit = await gracefulClose(app, out); evidence.archive = await preserveProfileArchive({ home, output: out, pid }); }
      catch (error) { evidence.exitFailure = error.stack; failure = failure || error; evidence.ok = false; }
    }
    if (!failure && evidence.archive?.ok) {
      try { harness.removeOwnedUiHome(owned); } catch (error) { failure = error; evidence.ok = false; evidence.cleanupFailure = error.stack; }
    }
    evidence.ownedRemoved = !fs.existsSync(owned);
    fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(evidence, null, 2) + '\n');
  }
  if (failure) throw failure;
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
