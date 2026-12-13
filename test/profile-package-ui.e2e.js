'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(process.env.OPENBOT_PROFILE_UI_RENDERER || path.join(root, 'renderer/index.html'), 'utf8');
const markup = source.match(/<dialog id="profile-package-dialog"[\s\S]+?<\/dialog>/)[0];
const script = source.slice(source.indexOf('var profileBusy = false;'), source.indexOf('var transcriptShareView = null;'));
const styles = [source.match(/<style>([\s\S]+?)<\/style>/)[1], ...['macos', 'quiet-ui', 'settings'].map(name =>
  fs.readFileSync(path.join(root, 'renderer/openbot-' + name + '.css'), 'utf8'))].join('\n');
const executablePath = process.env.OPENBOT_TEST_CHROMIUM ||
  '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const evidence = process.env.OPENBOT_PROFILE_UI_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'profile-package-ui-'));
fs.mkdirSync(evidence, { recursive: true });

async function boot(browser, caseName, context, { delayedCatalog = false, width = 760, colorScheme = 'light' } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 810 }, colorScheme });
  page.setDefaultTimeout(3500);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  // Fulfill the only document request locally. Every other request is blocked.
  const url = 'https://profile-ui.test/';
  await page.route('**/*', route => route.request().url() === url ? route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><meta charset="utf-8"><button id="fixture-open">Open</button>' +
      '<button id="studio-vault-export" hidden></button><button id="set-fleet-export" hidden></button>' + markup,
  }) : route.abort());
  await page.goto(url);
  await page.addStyleTag({ content: styles });
  await page.evaluate(({ context, delayedCatalog }) => {
    document.documentElement.lang = 'en';
    document.querySelectorAll('[data-i18n-en]').forEach(node => { node.textContent = node.dataset.i18nEn; });
    document.querySelectorAll('[data-i18n-aria-label-en]').forEach(node => node.setAttribute('aria-label', node.dataset.i18nAriaLabelEn));
    window.$ = selector => document.querySelector(selector);
    window.tr = (_zh, en, values) => en.replace(/\{(\w+)\}/g, (text, key) => values?.[key] ?? text);
    const fixture = window.fixture = { calls: [], exports: [], previews: [], shareCreates: [], shares: [], previewAttempt: 0, context };
    fixture.catalog = delayedCatalog ? new Promise(resolve => { fixture.releaseCatalog = resolve; }) : Promise.resolve();
    window.bridge = {
      async profilePackage(action, input) {
        fixture.calls.push({ action, input });
        if (action === 'catalog') {
          await fixture.catalog;
          return { ok: true, bots: [{ id: 'author', name: 'Writer' }, { id: 'reviewer', name: 'Reviewer' }, { id: 'outside', name: 'Outside member' }],
            workspaces: [{ id: 'research', name: 'Research', memberBotIds: ['author', 'reviewer'] },
              { id: 'editing', name: 'Editing', memberBotIds: ['outside'] }] };
        }
        if (action === 'preview') {
          const configured = fixture.previews.shift();
          if (configured) return configured;
          const scope = input.selection.scope;
          return { ok: true, digest: scope + '-' + ++fixture.previewAttempt,
            summary: { workspaces: scope === 'vault' ? 2 : input.selection.spaceIds.length,
              bots: scope === 'vault' ? 3 : input.selection.spaceIds.length ? 2 : input.selection.botIds.length,
              models: 1, requirements: 0, unboundRoles: 0 } };
        }
        return fixture.exports.shift() || { ok: true };
      },
      async profileShare(action, input) {
        fixture.calls.push({ action: 'share-' + action, input });
        if (action === 'capability') return { ok: true, available: true, signedIn: true };
        if (action === 'create') {
          const configured = fixture.shareCreates.shift();
          if (configured) return configured;
          const share = { id: input.attemptId, botNames: ['Writer'], expiresAt: Date.UTC(2034, 0, 1) };
          fixture.shares.push(share);
          return { ok: true, share, link: 'https://fixture.test/s/sample' };
        }
        if (action === 'list') return { ok: true, shares: fixture.shares };
        if (action === 'revoke') {
          fixture.shares = fixture.shares.filter(share => share.id !== input.id);
          return { ok: true };
        }
        throw new Error('Unexpected fixture action ' + action);
      }
    };
  }, { context, delayedCatalog });
  await page.addScriptTag({ content: script + '\nbindProfilePackageExport(); $(\'#fixture-open\').addEventListener(\'click\', e => openProfilePackageExport(fixture.context, e.currentTarget));' });
  await page.locator('#fixture-open').click();
  return { page, errors, screenshot: () => page.locator('#profile-package-dialog').screenshot({
    path: path.join(evidence, caseName + '.png'),
  }) };
}

const previewReady = page => page.waitForFunction(() => !document.querySelector('#profile-package-save').disabled);
const shareReady = page => page.waitForFunction(() => !document.querySelector('#profile-share-create').disabled);

const cases = [
  {
    name: 'scope-controls-while-loading', context: {}, options: { delayedCatalog: true },
    async run(page, screenshot) {
      const custom = page.locator('#profile-package-range [value="custom"]');
      if (await custom.isEnabled()) await custom.check();
      await page.evaluate(() => fixture.releaseCatalog());
      await previewReady(page);
      await screenshot();
      assert.equal(await custom.isChecked(), false, 'catalog delay must never show custom while previewing the Vault');
      await custom.check();
      await page.locator('[data-profile-package-bot="author"]').check();
      await previewReady(page);
      assert.equal(await page.evaluate(() => fixture.calls.filter(call => call.action === 'preview').at(-1).input.selection.scope), 'custom');
    },
  },
  {
    name: 'vault-share-review-scope', context: { spaceId: 'research' }, options: { width: 520 },
    async run(page, screenshot) {
      await previewReady(page);
      await page.locator('#profile-package-range [value="vault"]').check();
      await previewReady(page);
      await page.locator('#profile-package-share').click();
      await shareReady(page);
      await screenshot();
      assert.equal(await page.evaluate(() => fixture.calls.filter(call => call.action === 'preview').at(-1).input.selection.scope), 'vault');
      assert.match(await page.locator('#profile-share-summary').textContent(), /2 workspaces.*3 Bots/);
    },
  },
  {
    name: 'save-error-retry', context: { botId: 'author' },
    async run(page, screenshot) {
      await previewReady(page);
      await page.evaluate(() => fixture.exports.push({ ok: false, code: 'EEXIST', message: 'A file with that name exists.' }));
      await page.locator('#profile-package-save').click();
      await page.locator('#profile-package-status[data-state="error"]').waitFor();
      await screenshot();
      assert.equal(await page.locator('#profile-package-save').isEnabled(), true, 'a filename issue must allow immediate retry');
      await page.locator('#profile-package-market').click();
      await page.waitForFunction(() => /draft saved/.test(document.querySelector('#profile-package-status').textContent));
      const calls = await page.evaluate(() => fixture.calls.filter(call => call.action === 'export'));
      assert.deepEqual(calls.map(call => call.input.destination), ['file', 'market']);
      assert.equal(calls[0].input.digest, calls[1].input.digest);
      assert.deepEqual(calls[0].input.selection, calls[1].input.selection);
    },
  },
  {
    name: 'revoked-share-review', context: { botId: 'author' }, options: { colorScheme: 'dark' },
    async run(page, screenshot) {
      await previewReady(page);
      await page.locator('#profile-package-share').click();
      await shareReady(page);
      await page.locator('#profile-share-create').press('Enter');
      await page.locator('#profile-share-copy').waitFor();
      await page.locator('#profile-share-manage').click();
      await page.locator('[data-profile-share-revoke]').click();
      await page.locator('#profile-share-revoke-confirm').click();
      await page.waitForFunction(() => /revoked/.test(document.querySelector('#profile-share-list-status').textContent));
      await page.locator('#profile-share-list-back').click();
      await screenshot();
      assert.match(await page.locator('#profile-share-status').textContent(), /revoked/);
      assert.equal(await page.locator('#profile-share-copy').isVisible(), false);
      assert.equal(await page.locator('#profile-share-create').isEnabled(), true);
    },
  },
  {
    name: 'stale-share-preview-feedback', context: { botId: 'author' },
    async run(page, screenshot) {
      await previewReady(page);
      await page.locator('#profile-package-share').click();
      await shareReady(page);
      await page.evaluate(() => {
        fixture.shareCreates.push({ ok: false, code: 'PROFILE_PREVIEW_STALE', message: 'Settings changed. Review them before sharing.' });
        fixture.previews.push({ ok: false, message: 'The selected Bot is no longer available.' });
      });
      await page.locator('#profile-share-create').press('Enter');
      await page.locator('#profile-package-retry').waitFor();
      await screenshot();
      assert.match(await page.locator('#profile-package-status').textContent(), /selected Bot is no longer available/);
      assert.equal(await page.locator('#profile-package-retry').evaluate(node => node === document.activeElement), true);
    },
  },
];

(async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  const results = [];
  try {
    for (const item of cases) {
      const { page, errors, screenshot } = await boot(browser, item.name, item.context, item.options);
      try {
        await item.run(page, screenshot);
        assert.deepEqual(errors, []);
        results.push({ name: item.name, passed: true });
        console.log('PASS ' + item.name);
      } catch (error) {
        results.push({ name: item.name, passed: false, message: error.message, pageErrors: errors });
        console.error('FAIL ' + item.name + ': ' + error.message);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
  fs.writeFileSync(path.join(evidence, 'results.json'), JSON.stringify(results, null, 2) + '\n');
  if (results.some(result => !result.passed)) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
