'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const app = path.resolve(__dirname, '../renderer');
const renderer = process.env.OPENBOT_TEMPORARY_RECOVERY_RENDERER || path.join(app, 'openbot-temporary-bots.js');
const evidence = process.env.OPENBOT_TEMPORARY_RECOVERY_EVIDENCE;

async function run() {
  const browser = await chromium.launch({
    executablePath: process.env.OPENBOT_TEMPORARY_RECOVERY_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  });
  const results = [];
  const cases = [
    ['idle-chat-does-not-measure-inactive-pages', async page => {
      const idle = await page.evaluate(async () => {
        const block = document.createElement('aside');
        block.dataset.botPageBlock = '30';
        block.hidden = true;
        let reads = 0;
        const measure = block.getClientRects.bind(block);
        block.getClientRects = () => { reads++; return measure(); };
        document.body.appendChild(block);
        const mount = document.getElementById('mount');
        for (let n = 0; n < 5; n++) {
          mount.textContent = 'Chat update ' + n;
          await Promise.resolve();
        }
        window.OpenBotTemporaryBots.sync();
        return { reads, entries: fixture.entries.length };
      });
      assert.deepEqual(idle, { reads: 0, entries: 0 });
      await page.evaluate(() => window.drawTarget({ kind: 'space', id: 'alpha', label: 'Alpha' }));
      await page.waitForFunction(() => fixture.entries.length === 1);
      await page.evaluate(() => document.getElementById('mount').replaceChildren());
      await page.waitForFunction(() => fixture.leaves.length === 1);
      assert.deepEqual(await page.evaluate(() => fixture.leaves), [{token:'fixture-1'}]);
    }],
    ['failed-entry-retry', async (page, el) => {
      await page.evaluate(() => {
        window.fixture.entryFailure = true;
        window.drawTarget({ kind: 'space', id: 'alpha', label: 'Alpha' });
      });
      await page.waitForFunction(() => window.fixture.errors.includes('Page access temporarily unavailable'));
      await page.evaluate(() => { window.fixture.entryFailure = false; });
      await el.invite.press('Enter');
      await page.waitForFunction(() => window.fixture.entries.length === 2 || !!document.querySelector('[data-bot-candidate-id]'));
      assert.equal(await page.evaluate(() => window.fixture.entries.length), 2);
      await el.candidate.waitFor();
    }],
    ['late-candidates-after-navigation', async (page, el) => {
      await page.evaluate(() => {
        window.fixture.holdRead = true;
        window.drawTarget({ kind: 'space', id: 'alpha', label: 'Alpha' });
      });
      await el.invite.click();
      await page.waitForFunction(() => !!window.fixture.releaseRead);
      await page.evaluate(async () => {
        window.drawTarget({ kind: 'space', id: 'beta', label: 'Beta' });
        await Promise.resolve();
        window.fixture.releaseRead();
      });
      await page.waitForFunction(() => !!document.querySelector('[data-bot-candidate-id]') ||
        document.querySelector('.ob-bot-drag__dialog-status').dataset.tone === 'error');
      assert.equal(await el.candidate.count(), 0);
      assert.match(await el.status.innerText(), /current page/i);
    }],
    ['distinct-project-scope-ids', async (page, el) => {
      await page.evaluate(() => window.drawTarget({ kind: 'project', id: 'repo:phase', spaceId: 'team', label: 'Phase project' }));
      await page.waitForFunction(() => window.fixture.entries.length === 1);
      await page.evaluate(() => window.drawTarget({ kind: 'project', id: 'repo', spaceId: 'phase:team', label: 'Repository project' }));
      await el.invite.click();
      assert.deepEqual(await page.evaluate(() => window.fixture.entries.map(({id,spaceId}) => [id,spaceId])),
        [['repo:phase', 'team'], ['repo', 'phase:team']]);
      await el.candidate.waitFor();
    }],
    ['picker-focus-after-render', async (page, el) => {
      await page.evaluate(() => window.drawTarget({ kind: 'space', id: 'alpha', label: 'Alpha' }));
      await el.invite.press('Enter');
      await el.candidate.waitFor();
      await page.evaluate(() => window.drawTarget({ kind: 'space', id: 'alpha', label: 'Alpha' }));
      assert.equal(await page.evaluate(() => window.fixture.entries.length), 1);
      await page.keyboard.press('Escape');
      await el.dialog.waitFor({ state: 'hidden' });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await el.invite.evaluate(button => document.activeElement === button), true);
    }],
    ['accepted-join-with-refresh-error', async (page, el) => {
      await page.evaluate(() => {
        window.fixture.refreshFailure = true;
        window.drawTarget({ kind: 'space', id: 'alpha', label: 'Alpha' });
      });
      await el.invite.click();
      await el.candidate.click();
      await page.waitForFunction(() => window.fixture.refreshes === 1);
      assert.equal(await el.dialog.isVisible(), false);
      assert.equal(await page.evaluate(() => window.fixture.changes), 1);
      assert.equal(await page.evaluate(() => window.fixture.joins.length), 1);
    }]
  ];
  try {
    for (const [name, test] of cases) {
      const page = await browser.newPage({ viewport: { width: 780, height: 680 } });
      page.setDefaultTimeout(3500);
      await page.route('**/*', route => route.abort());
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      try {
        await page.setContent('<!doctype html><html lang="en"><main id="mount"></main></html>');
        for (const css of ['openbot-interactions.css', 'openbot-bot-drag.css']) await page.addStyleTag({ path: path.join(app, css) });
        await page.addScriptTag({ path: path.join(app, 'openbot-bot-drag.js') });
        await page.addScriptTag({ path: renderer });
        await page.evaluate(() => {
          window.OpenBotI18n = { t: (_, en) => en };
          const fixture = window.fixture = { entries: [], leaves: [], joins: [], errors: [], refreshes: 0, changes: 0 };
          const bot = { id: 'fixture-bot', name: 'Local fixture Bot', avatar: 'orbit' };
          const bridge = {
            async temporaryBotEnter(target) {
              fixture.entries.push(target);
              if (fixture.entryFailure) return { ok: false, code: 'TEMP_PAGE_FAILED', message: 'Page access temporarily unavailable' };
              return { ok: true, token: 'fixture-' + fixture.entries.length };
            },
            async temporaryBotLeave(input) { fixture.leaves.push(input); return { ok: true }; },
            async temporaryBotJoin(input) { fixture.joins.push(input); return { ok: true }; },
            async orgWorkspaceState() {
              const state = { bots: [bot], spaces: ['alpha', 'beta', 'team', 'phase:team'].map(id => ({ id, memberBotIds: [] })) };
              if (fixture.holdRead) return new Promise(resolve => { fixture.releaseRead = () => resolve(state); });
              return state;
            }
          };
          window.OpenBotOrgWorkspaces = { async refresh() {
            fixture.refreshes++;
            if (fixture.refreshFailure) throw new Error('Workspace refresh temporarily unavailable');
          } };
          window.addEventListener('openbot-temporary-bots-changed', () => fixture.changes++);
          window.OpenBotTemporaryBots.init({ bridge, getBots: () => [bot], onError: error => fixture.errors.push(error) });
          window.drawTarget = target => {
            const surface = document.createElement('section');
            const header = document.createElement('header');
            surface.append(header);
            window.OpenBotTemporaryBots.decorate(surface, target, header, 30);
            document.querySelector('#mount').replaceChildren(surface);
          };
        });
        await test(page, {
          invite: page.locator('.bot-temporary-invite'),
          candidate: page.locator('[data-bot-candidate-id="fixture-bot"]'),
          dialog: page.locator('.ob-bot-drag__dialog'),
          status: page.locator('.ob-bot-drag__dialog-status')
        });
        assert.deepEqual(errors, []);
        if (name !== 'accepted-join-with-refresh-error') assert.equal(await page.evaluate(() => window.fixture.joins.length), 0);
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

run().catch(error => { console.error(error); process.exitCode = 1; });
