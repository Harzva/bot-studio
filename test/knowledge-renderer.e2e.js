'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const renderer = fs.readFileSync(process.env.OPENBOT_KNOWLEDGE_UI_RENDERER || path.join(root, 'renderer/openbot-knowledge.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'renderer/openbot-knowledge.css'), 'utf8');
const appearanceCss = ['macos', 'quiet-ui'].map(name =>
  fs.readFileSync(path.join(root, 'renderer/openbot-' + name + '.css'), 'utf8')).join('\n');
const executablePath = process.env.OPENBOT_TEST_CHROMIUM ||
  '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const evidence = process.env.OPENBOT_KNOWLEDGE_UI_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-renderer-'));
fs.mkdirSync(evidence, { recursive: true });

async function mount(browser, { width = 720, colorScheme = 'light' } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 680 }, colorScheme });
  page.setDefaultTimeout(1700);
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.setContent('<!doctype html><html lang="en"><meta charset="utf-8"><main id="bot-knowledge-panel"></main></html>');
  await page.addStyleTag({ content: css + '\n' + appearanceCss + '\n' +
    ':root { font: 14px system-ui; color-scheme: light dark; }\n' +
    '#bot-knowledge-panel { max-width: 540px; margin: 12px auto; }' });
  await page.addScriptTag({ content: renderer });
  await page.evaluate(() => {
    const makeEntry = (id, title, library, extra = {}) => ({
      id, title, library, kind: 'knowledge', status: 'draft', body: 'Fixture content', source: '', external: false, revision: 1, ...extra,
    });
    const fixture = window.fixture = {
      files: [makeEntry('refund', 'Refund policy', 'shared'), makeEntry('delivery', 'Delivery guide', 'shared'),
        makeEntry('document', 'Private imported guide', 'bot', { imported: true })],
      calls: [], packs: [{ id: 'vendor/refund', title: 'Refund pack', version: '1.0.0', digest: 'fixture' }], blockSave: false,
    };
    const api = window.OpenBotKnowledge.mount({
      root: document.querySelector('#bot-knowledge-panel'),
      tr: (_zh, en) => en,
      getScope: () => ({ spaceId: 'personal', botId: 'fixture-bot', scopeRevision: 1 }),
      openMarketplace() {},
      bridge: {
        async botKnowledge(input) {
          fixture.calls.push(input);
          if (input.action === 'list') {
            const query = (input.query || '').toLowerCase();
            return { ok: true, entries: fixture.files.filter(entry => entry.library === input.library &&
              entry.kind === input.kind && (entry.title.toLowerCase().includes(query) || entry.body.toLowerCase().includes(query))) };
          }
          if (input.action === 'withdraw') {
            await new Promise(resolve => { fixture.releaseWithdraw = resolve; });
            return { ok: true };
          }
          if (input.action === 'save') {
            if (fixture.blockSave) await new Promise(resolve => { fixture.releaseSave = resolve; });
            const entry = fixture.files.find(row => row.id === input.id);
            if (entry.imported && input.external) return { ok: false, message: 'Imported documents are private to this Bot.' };
            Object.assign(entry, { title: input.title, body: input.body, external: input.external, revision: entry.revision + 1 });
            return { ok: true, entry };
          }
          throw new Error('Unexpected knowledge request');
        },
        async knowledgeMarket(input) {
          fixture.calls.push(input);
          if (input.action === 'bindings') return { ok: true, bindings: fixture.packs };
          if (input.action === 'unbind') {
            fixture.packs = fixture.packs.filter(pack => pack.id !== input.id);
            return { ok: true };
          }
          throw new Error('Unexpected marketplace request');
        },
      },
    });
    api.render(true);
  });
  await page.locator('[data-knowledge-entry="refund"]').waitFor();
  return { page, errors };
}

async function filter(page) {
  await page.locator('[name="query"]').fill('Refund');
  await page.locator('[name="query"]').press('Enter');
  await page.locator('[data-knowledge-entry="delivery"]').waitFor({ state: 'hidden' });
}

const cases = [
  {
    name: 'edit-preserves-filter',
    async run(page, screenshot) {
      await filter(page);
      await page.locator('[data-knowledge-entry="refund"]').click();
      await page.locator('[name="body"]').fill('Edited fixture content');
      await page.locator('[data-knowledge-action="save"]').click();
      await page.locator('#ob-knowledge-edit').waitFor({ state: 'hidden' });
      await page.locator('[data-knowledge-entry="refund"]').waitFor();
      await screenshot();
      assert.equal(await page.locator('[name="query"]').inputValue(), 'Refund');
      assert.equal(await page.locator('[data-knowledge-entry="delivery"]').count(), 0);
    },
  },
  {
    name: 'clearing-search-restores-results',
    async run(page, screenshot) {
      await filter(page);
      await page.locator('[name="query"]').fill('');
      try {
        await page.locator('[data-knowledge-entry="delivery"]').waitFor({ timeout: 750 });
      } finally { await screenshot(); }
      assert.equal(await page.evaluate(() => fixture.calls.filter(request => request.action === 'list').at(-1).query), '');
    },
  },
  {
    name: 'entry-save-blocks-conflicting-withdraw',
    async run(page, screenshot) {
      await page.evaluate(() => { fixture.blockSave = true; });
      await page.locator('[data-knowledge-entry="refund"]').click();
      await page.locator('[data-knowledge-action="save"]').click();
      await page.waitForFunction(() => typeof fixture.releaseSave === 'function');
      const withdraw = page.locator('[data-knowledge-action="withdraw"]');
      if (await withdraw.isEnabled()) await withdraw.click();
      await screenshot();
      const requested = await page.evaluate(() => {
        fixture.releaseSave();
        fixture.releaseWithdraw?.();
        return fixture.calls.filter(request => request.action === 'withdraw').length;
      });
      assert.equal(requested, 0);
      await page.locator('#ob-knowledge-edit').waitFor({ state: 'hidden' });
    },
  },
  {
    name: 'imported-entry-cannot-be-external',
    options: { width: 420, colorScheme: 'dark' },
    async run(page, screenshot) {
      await page.locator('[data-knowledge-library="bot"]').click();
      await page.locator('[data-knowledge-entry="document"]').click();
      const external = page.locator('[name="external"]');
      if (await external.count()) await external.check();
      await screenshot();
      assert.equal(await external.count(), 0);
      assert.match(await page.locator('#ob-knowledge-edit .ob-knowledge-hint').textContent(), /stay private/);
      await page.locator('[data-knowledge-action="save"]').click();
      await page.locator('#ob-knowledge-edit').waitFor({ state: 'hidden' });
      assert.equal(await page.evaluate(() => fixture.calls.find(input => input.action === 'save')?.external), false);
    },
  },
  {
    name: 'detach-pack-restores-keyboard-focus',
    async run(page, screenshot) {
      await page.locator('[data-knowledge-library="bot"]').click();
      await page.locator('[data-knowledge-pack-action="unbind"]').press('Enter');
      await page.locator('[data-knowledge-pack-id]').waitFor({ state: 'hidden' });
      const browse = page.locator('[data-knowledge-pack-action="browse"]');
      await page.waitForFunction(() => !document.querySelector('[data-knowledge-pack-action="browse"]').disabled);
      await screenshot();
      assert.equal(await browse.evaluate(button => button === document.activeElement), true);
    },
  },
];

(async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  const results = [];
  try {
    for (const item of cases) {
      const { page, errors } = await mount(browser, item.options);
      try {
        await item.run(page, () => page.screenshot({ path: path.join(evidence, item.name + '.png') }));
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
