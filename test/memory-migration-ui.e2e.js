'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const app = path.resolve(__dirname, '../renderer');
const markup = fs.readFileSync(path.join(app, 'index.html'), 'utf8');
const start = markup.indexOf('<p class="mem-migrate-magpie" id="mem-migrate-magpie"');
const panel = markup.slice(start, markup.indexOf('</section>', start));
const renderer = process.env.OPENBOT_MEMORY_UI_RENDERER || path.join(app, 'openbot-memory-migration.js');
const styles = process.env.OPENBOT_MEMORY_UI_STYLES || path.join(app, 'openbot-memory-migration.css');
const evidence = process.env.OPENBOT_MEMORY_UI_EVIDENCE;
const results = [];

async function run() {
  const browser = await chromium.launch({
    executablePath: process.env.OPENBOT_MEMORY_UI_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  });
  const cases = [
    ['source-switch-selection', async (page, el) => {
      await scan(page, el);
      await page.evaluate(() => { window.fixture.holdSessions = true; });
      await el('source').selectOption('beta');
      await page.waitForFunction(() => window.fixture.sessionReads === 2);
      assert.equal(await el('status').innerText(), 'Reading conversations…');
      assert.equal(await el('status').evaluate(node => node.classList.contains('is-sr-only')), false);
      const old = page.getByRole('checkbox', { name: 'Alpha 1', exact: true });
      if (await old.count() && await old.isEnabled()) await old.check();
      await page.evaluate(() => window.fixture.releaseSessions());
      await page.getByRole('checkbox', { name: 'Beta 1', exact: true }).waitFor();
      assert.equal(await el('apply').isEnabled(), false);
      assert.match(await el('count').innerText(), /0 selected/);
    }],
    ['preview-supersession', async (page, el) => {
      await scan(page, el);
      await page.evaluate(() => { window.fixture.holdPreview = true; });
      const preview = page.locator('.mem-session').first().locator('button');
      await preview.click();
      await preview.click();
      await preview.click();
      await page.waitForFunction(() => window.fixture.previewReads.length === 2);
      await page.evaluate(() => window.fixture.previewReads[1]('Current preview'));
      await el('preview').getByText('Current preview').waitFor();
      await page.evaluate(async () => {
        window.fixture.previewReads[0]('Obsolete preview');
        await Promise.resolve();
      });
      assert.equal(await el('preview').getByText('Obsolete preview').count(), 0);
      await el('preview').getByText('Current preview').waitFor();
    }],
    ['preview-keyboard-focus', async (page, el) => {
      await scan(page, el);
      const preview = page.locator('.mem-session').first().locator('button');
      await preview.press('Enter');
      const close = el('preview').getByRole('button', { name: 'Close preview', exact: true });
      await close.waitFor();
      if (evidence) await page.screenshot({ path: path.join(evidence, 'preview-open.png'), fullPage: true });
      assert.equal(await preview.evaluate(button => document.activeElement === button), true);
      assert.equal(await preview.getAttribute('aria-expanded'), 'true');
      assert.equal(await preview.getAttribute('aria-controls'), 'mem-migrate-preview');
      await close.press('Enter');
      assert.equal(await el('preview').isVisible(), false);
      assert.equal(await preview.evaluate(button => document.activeElement === button), true);
      assert.equal(await preview.getAttribute('aria-expanded'), 'false');
      await page.evaluate(() => { window.fixture.previewFailure = true; });
      await preview.press('Enter');
      await el('preview').getByRole('alert').getByText('Preview temporarily unavailable').waitFor();
      if (evidence) await page.screenshot({ path: path.join(evidence, 'preview-failed.png'), fullPage: true });
      await close.press('Enter');
      assert.equal(await preview.evaluate(button => document.activeElement === button), true);
      assert.equal(await el('preview').isVisible(), false);
    }],
    ['bulk-limit-selection', async (page, el) => {
      await page.evaluate(() => { window.fixture.alphaCount = 22; });
      await scan(page, el);
      const bulk = page.locator('.mem-session-all input');
      await bulk.press('Space');
      assert.equal(await bulk.isChecked(), true);
      assert.equal(await bulk.evaluate(box => document.activeElement === box), true);
      assert.match(await el('count').innerText(), /20 selected/);
      assert.match(await page.locator('.mem-migrate-selection-announcement').innerText(), /20 selected/);
      assert.match(await page.locator('.mem-session-all').innerText(), /20 most recent/i);
      await bulk.press('Space');
      assert.match(await el('count').innerText(), /0 selected/);
      assert.equal(await page.locator('.mem-migrate-selection-announcement').innerText(), 'Selection cleared.');
      await page.getByRole('checkbox', { name: 'Alpha 1', exact: true }).check();
      assert.equal(await bulk.evaluate(box => box.indeterminate), true);
      assert.match(await page.locator('.mem-migrate-selection-announcement').innerText(), /Selected "Alpha 1"\. 1 selected\./);
    }],
    ['merge-target-retargeting', async (page, el) => {
      await scan(page, el);
      await el('mode').selectOption('existing');
      await el('existing').selectOption('member-b');
      await el('scan').click();
      await el('scan').waitFor();
      assert.equal(await el('existing').inputValue(), 'member-b');
      await page.evaluate(() => {
        window.fixture.bots = window.fixture.bots.filter(bot => bot.id !== 'member-b');
      });
      await el('scan').click();
      await page.waitForFunction(() => window.fixture.sourceReads === 3 && document.querySelector('#mem-migrate-root').dataset.busy === 'false');
      assert.equal(await el('existing').inputValue(), '');
      await page.getByRole('checkbox', { name: 'Alpha 1', exact: true }).check();
      assert.equal(await el('apply').isEnabled(), false);
    }],
    ['readable-source-choice', async (page, el) => {
      await page.evaluate(() => {
        window.fixture.sources = [
          { id: 'missing', kind: 'grok-bot', label: 'Missing source', status: 'missing', sessionCount: 0 },
          { id: 'beta', kind: 'agent', label: 'Readable source', status: 'partial', sessionCount: null }
        ];
      });
      await el('scan').click();
      await page.waitForFunction(() => document.querySelector('#mem-migrate-root').dataset.busy === 'false');
      assert.equal(await el('source').inputValue(), 'beta');
      await page.getByRole('checkbox', { name: 'Beta 1', exact: true }).waitFor();
      await page.evaluate(() => { window.fixture.sources = window.fixture.sources.slice(0, 1); });
      await el('scan').click();
      await el('status').getByText('No readable conversation sources were found.').waitFor();
      assert.equal(await el('source').inputValue(), '');
      assert.equal(await el('source').isEnabled(), false);
      assert.equal(await el('list').isVisible(), false);
      assert.equal(await page.evaluate(() => window.fixture.sessionReads), 1);
    }],
    ['uncertain-import-receipt', async (page, el) => {
      await scan(page, el);
      await page.getByRole('checkbox', { name: 'Alpha 1', exact: true }).check();
      await page.evaluate(() => { window.fixture.confirm = false; });
      await el('apply').click();
      assert.match(await el('count').innerText(), /1 selected/);
      assert.equal(await page.evaluate(() => window.fixture.applies.length), 0);
      await page.evaluate(() => { window.fixture.confirm = true; });
      await el('apply').click();
      await page.waitForFunction(() => document.querySelector('#mem-migrate-status').classList.contains('is-error'));
      const message = await el('status').innerText();
      assert.match(message, /could not confirm.*import/i);
      assert.match(message, /check.*before retrying/i);
      assert.equal(await el('status').isVisible(), true);
      assert.equal(await el('status').evaluate(node => node.classList.contains('is-sr-only')), false);
      assert.match(await el('count').innerText(), /1 selected/);
      assert.equal(await page.evaluate(() => window.fixture.applies.length), 1);
    }],
    ['successful-import-visible', async (page, el) => {
      await scan(page, el);
      await page.getByRole('checkbox', { name: 'Alpha 1', exact: true }).check();
      await page.evaluate(() => { window.fixture.confirm = true; window.fixture.applyResult = { ok: true, created: [{ name: 'Alpha Bot' }] }; });
      await el('apply').click();
      await el('status').getByText('Created 1 Bot: Alpha Bot').waitFor();
      assert.equal(await el('status').isVisible(), true);
      assert.equal(await el('status').evaluate(node => node.classList.contains('is-sr-only')), false);
      assert.equal(await el('status').getAttribute('role'), 'status');
      assert.match(await el('count').innerText(), /0 selected/);
    }],
    ['singular-count-copy', async (page, el) => {
      await scan(page, el);
      assert.equal(await el('source').locator('option:checked').innerText(), 'alpha · 1 conversation');
      assert.match(await page.locator('.mem-session-meta').innerText(), /1 message$/);
      assert.equal(await el('count').innerText(), '1 conversation · 0 selected');
      assert.equal(await el('status').innerText(), 'Loaded 1 conversation.');
      assert.equal(await el('status').getAttribute('role'), 'status');
      assert.equal(await el('status').getAttribute('aria-live'), 'polite');
      assert.equal(await el('status').getAttribute('aria-atomic'), 'true');
      assert.equal(await el('count').getAttribute('role'), null);
      assert.equal(await el('count').getAttribute('aria-live'), 'off');
      assert.equal(await el('status').evaluate(node => node.classList.contains('is-sr-only')), true);
      const englishSnapshot = await page.locator('#mem-migrate-root').ariaSnapshot();
      assert.match(englishSnapshot, /status.*Loaded 1 conversation\./);
      assert.doesNotMatch(englishSnapshot, /status.*1 conversation · 0 selected/);
      if (evidence) await page.screenshot({ path: path.join(evidence, 'completion-english.png'), fullPage: true });

      await page.evaluate(() => { window.fixture.alphaCount = 2; });
      await el('scan').click();
      await page.getByRole('checkbox', { name: 'Alpha 2', exact: true }).waitFor();
      assert.equal(await el('count').innerText(), '2 conversations · 0 selected');
      assert.equal(await el('status').innerText(), 'Loaded 2 conversations.');

      await page.evaluate(() => {
        document.documentElement.lang = 'zh-CN';
        window.fixture.locale = 'zh';
        window.fixture.alphaCount = 1;
      });
      await el('scan').click();
      await page.getByRole('checkbox', { name: 'Alpha 1', exact: true }).waitFor();
      assert.equal(await el('count').innerText(), '共 1 个会话，已选 0 个');
      assert.equal(await el('status').innerText(), '已读取 1 个会话。');
      const chineseSnapshot = await page.locator('#mem-migrate-root').ariaSnapshot();
      assert.match(chineseSnapshot, /status.*已读取 1 个会话。/);
      await page.getByRole('checkbox', { name: 'Alpha 1', exact: true }).check();
      assert.equal(await el('status').innerText(), '已读取 1 个会话。');
      assert.equal(await page.locator('.mem-migrate-selection-announcement').innerText(), '已选择“Alpha 1”。当前已选 1 个会话。');
      assert.equal(await el('status').evaluate(node => node.classList.contains('is-sr-only')), true);
      if (evidence) await page.screenshot({ path: path.join(evidence, 'completion-chinese.png'), fullPage: true });
    }],
    ['warning-recovers-to-success', async (page, el) => {
      await page.evaluate(() => { window.fixture.sessionWarnings = true; });
      await scan(page, el);
      assert.equal(await el('status').innerText(), 'Loaded 1 conversation (some content may be unreadable).');
      assert.equal(await el('status').isVisible(), true);
      assert.equal(await el('status').evaluate(node => node.classList.contains('is-warning')), true);
      if (evidence) await page.screenshot({ path: path.join(evidence, 'warning-visible.png'), fullPage: true });
      await page.evaluate(() => { window.fixture.sessionWarnings = false; window.fixture.alphaCount = 2; });
      await el('scan').click();
      await page.getByRole('checkbox', { name: 'Alpha 2', exact: true }).waitFor();
      assert.equal(await el('status').innerText(), 'Loaded 2 conversations.');
      assert.equal(await el('status').evaluate(node => node.classList.contains('is-warning')), false);
      assert.equal(await el('status').evaluate(node => node.classList.contains('is-sr-only')), true);
    }]
  ];

  try {
    for (const [name, test] of cases) {
      const page = await browser.newPage({ viewport: { width: name === 'preview-keyboard-focus' ? 420 : 860, height: 780 } });
      page.setDefaultTimeout(3500);
      await page.route('**/*', route => route.abort());
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      try {
        await page.setContent('<!doctype html><html lang="en"><main>' + panel + '</main></html>');
        await page.addStyleTag({ content: ':root{--bg:#fff;--bg-hover:#f3f4f7;--bg-side:#e9eef4;--text:#192034;--text-3:#48566c;--border-soft:#dce2ec;--accent:#225bc6;--danger:#b72732;font-family:system-ui}' });
        await page.addStyleTag({ path: styles });
        await page.addScriptTag({ path: renderer });
        await page.evaluate(() => {
          const fixture = window.fixture = {
            sources: ['alpha', 'beta'].map(id => ({ id, kind: id === 'alpha' ? 'grok-bot' : 'agent', label: id, status: 'available', sessionCount: 1 })),
            bots: [{ id: 'member-a', name: 'Alpha Bot' }, { id: 'member-b', name: 'Beta Bot' }],
            alphaCount: 1, sourceReads: 0, sessionReads: 0, previewReads: [], applies: [], confirm: false, locale: 'en'
          };
          window.OpenBotI18n = { t: (zh, en) => fixture.locale === 'zh' ? zh : en };
          document.querySelectorAll('[data-i18n-en]').forEach(element => { element.textContent = element.dataset.i18nEn; });
          window.confirm = () => fixture.confirm;
          const bridge = {
            async memoryMigrationSources() {
              fixture.sourceReads++;
              return { ok: true, sources: fixture.sources, providers: [{ id: 'local', name: 'Local fixture', model: 'fixture-model' }] };
            },
            async memoryMigrationSessions({ sourceId }) {
              fixture.sessionReads++;
              const count = sourceId === 'alpha' ? fixture.alphaCount : sourceId === 'beta' ? 1 : 0;
              const label = sourceId === 'alpha' ? 'Alpha' : 'Beta';
              const result = { ok: true, sessions: Array.from({ length: count }, (_, i) => ({ id: sourceId + '-' + i, title: label + ' ' + (i + 1), messageCount: 1 })) };
              if (fixture.sessionWarnings) result.warnings = ['Synthetic source warning'];
              if (fixture.holdSessions) return new Promise(resolve => { fixture.releaseSessions = () => resolve(result); });
              return result;
            },
            async memoryMigrationPreview() {
              if (fixture.previewFailure) return { ok: false, message: 'Preview temporarily unavailable' };
              const preview = text => ({ ok: true, session: { title: 'Alpha 1' }, messages: [{ role: 'user', text }], total: 1 });
              if (fixture.holdPreview) return new Promise(resolve => { fixture.previewReads.push(text => resolve(preview(text))); });
              return preview('Synthetic preview');
            },
            async memoryMigrationApply(payload) {
              fixture.applies.push(payload);
              if (fixture.applyResult) return fixture.applyResult;
              throw new Error('Synthetic bridge disconnected after the request');
            }
          };
          window.OpenBotMemoryMigration.create({ bridge, getBots: () => fixture.bots });
        });
        const el = id => page.locator('#mem-migrate-' + id);
        await test(page, el);
        assert.deepEqual(errors, []);
        results.push({ name, ok: true });
      } catch (error) {
        results.push({ name, ok: false, error: error.message });
      } finally {
        if (evidence) await page.screenshot({ path: path.join(evidence, name + '.png'), fullPage: true });
        await page.close();
      }
    }
  } finally { await browser.close(); }
  const report = JSON.stringify(results, null, 2) + '\n';
  if (evidence) fs.writeFileSync(path.join(evidence, 'report.json'), report);
  process.stdout.write(report);
  if (results.some(result => !result.ok)) process.exitCode = 1;
}

async function scan(page, el) {
  await el('scan').click();
  await page.getByRole('checkbox', { name: 'Alpha 1', exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('#mem-migrate-root').dataset.busy === 'false');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
