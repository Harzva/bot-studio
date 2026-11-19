'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const renderer = process.env.OPENBOT_COLLABORATION_RECOVERY_RENDERER || path.resolve(__dirname, '../renderer/openbot-project-collaboration.js');
const css = path.resolve(__dirname, '../renderer/openbot-project-collaboration.css');
const evidence = process.env.OPENBOT_COLLABORATION_RECOVERY_EVIDENCE;
const results = [];

async function run() {
  const browser = await chromium.launch({
    executablePath: process.env.OPENBOT_COLLABORATION_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  });
  const scenarios = [
    ['enable-failure-feedback', async (page, byKey) => {
      await page.evaluate(() => { window.fixture.enableFailure = true; });
      await byKey('enable-collaboration').click();
      await page.waitForFunction(() => window.fixture.enableCalls === 1);
      assert.match(await page.locator('#engineering').innerText(), /Host temporarily unavailable/);
      await page.evaluate(() => { window.fixture.enableFailure = false; });
      await byKey('enable-collaboration').click();
      await byKey('nav-project-alpha').waitFor();
    }],
    ['conversation-recovery', async (page, byKey, open) => {
      await open();
      const chat = page.locator('.opc-task-chat');
      const reload = byKey('reload-conversation');
      const original = chat.getByText('Existing Host conversation', { exact: true });
      await original.waitFor();
      await byKey('task-message').fill('An unsent follow-up');
      await page.evaluate(() => { window.fixture.conversationFailure = true; });
      await reload.click();
      await chat.getByRole('alert').getByText('Host could not read the conversation').waitFor();
      assert.doesNotMatch(await chat.locator('.opc-message-list').innerText(), /reading.*conversation/i);
      assert.equal(await chat.locator('form button[type="submit"]').isEnabled(), false);
      await page.evaluate(() => { window.fixture.conversationFailure = false; });
      await reload.click();
      await original.waitFor();
      assert.equal(await chat.getByText('Reloading the original host conversation…', { exact: true }).count(), 0);
      assert.equal(await chat.getByRole('button', { name: 'Follow up', exact: true }).isEnabled(), true);
    }],
    ['scoped-form-drafts', async (page, byKey, open) => {
      await open();
      await byKey('task-message').fill('Private draft for Alpha One');
      await byKey('task-row-a2').click();
      assert.equal(await byKey('task-message').inputValue(), '');
      await byKey('task-row-a1').click();
      assert.equal(await byKey('task-message').inputValue(), 'Private draft for Alpha One');
      await byKey('open-create-task').click();
      await byKey('create-task-goal').fill('Alpha create draft');
      await byKey('nav-project-beta').click();
      await byKey('open-create-task').waitFor();
      assert.equal(await byKey('create-task-goal').isVisible(), false);
      await byKey('open-create-task').click();
      assert.equal(await byKey('create-task-goal').inputValue(), '');
      await byKey('nav-project-alpha').click();
      await byKey('open-create-task').waitFor();
      if (!await byKey('create-task-goal').isVisible()) await byKey('open-create-task').click();
      assert.equal(await byKey('create-task-goal').inputValue(), 'Alpha create draft');
      await page.evaluate(() => {
        window.fixture.scopeRevision++;
        window.controller.handleScopeChange();
      });
      await byKey('nav-project-alpha').click();
      await byKey('open-create-task').click();
      assert.equal(await byKey('create-task-goal').inputValue(), '');
    }],
    ['collapse-stays-closed', async (page, byKey, open) => {
      await open();
      await byKey('task-row-a2').click();
      await byKey('collapse-task').press('Enter');
      assert.equal(await page.evaluate(() => document.activeElement.dataset.opcFocus), 'task-row-a2');
      await page.evaluate(() => window.fixture.changed({ type: 'changed' }));
      await page.waitForFunction(() => window.fixture.reads >= 5);
      assert.equal(await page.locator('.opc-task-detail').count(), 0);
      assert.equal(await page.locator('.opc-task-table button[aria-pressed="true"]').count(), 0);
      await byKey('task-row-a1').press('Enter');
      await page.getByRole('heading', { name: 'Alpha One', exact: true }).waitFor();
    }],
    ['delegation-disclosure-refresh', async (page, byKey, open) => {
      await open();
      const toggle = byKey('toggle-delegate-a1');
      await toggle.press('Enter');
      const draft = byKey('delegate-goal');
      await draft.fill('Synthetic delegation draft');
      await page.evaluate(() => window.fixture.changed({ type: 'changed' }));
      await page.waitForFunction(() => window.fixture.reads >= 5);
      assert.equal(await draft.isVisible(), true);
      assert.equal(await draft.inputValue(), 'Synthetic delegation draft');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      assert.equal(await page.evaluate(() => document.activeElement.dataset.opcFocus), 'delegate-goal');
      await byKey('task-row-a2').click();
      await byKey('toggle-delegate-a2').click();
      assert.equal(await draft.inputValue(), '');
    }],
    ['team-empty-selection', async (page, byKey, open) => {
      await open();
      const start = byKey('start-team-a1');
      const member = byKey('team-member-a1-bot-member');
      assert.equal(await start.isEnabled(), true);
      await member.uncheck();
      assert.equal(await start.isEnabled(), false);
      await member.check();
      assert.equal(await start.isEnabled(), true);
    }],
    ['run-selection-refresh', async (page, byKey, open) => {
      await open();
      const select = byKey('cancel-run-a1');
      await select.selectOption('run-1');
      await page.evaluate(() => window.fixture.changed({ type: 'changed' }));
      await page.waitForFunction(() => window.fixture.reads >= 5);
      assert.equal(await select.inputValue(), 'run-1');
      assert.equal(await byKey('cancel-run-action-a1').isEnabled(), true);
      await page.evaluate(() => { window.fixture.runs = []; window.fixture.changed({ type: 'changed' }); });
      await select.waitFor({ state: 'detached' });
    }]
  ];
  try {
    for (const [name, verify] of scenarios) {
      const page = await browser.newPage();
      page.setDefaultTimeout(3500);
      await page.route('**/*', route => route.abort());
      try {
        await page.setContent('<html lang="en"><main id="engineering"></main></html>');
        await page.addStyleTag({ path: css });
        await page.addScriptTag({ path: renderer });
        await page.evaluate(() => {
          const bots = [
            { id: 'bot-owner', nativeBotId: 'native-owner', name: 'Owner' },
            { id: 'bot-member', nativeBotId: 'native-member', name: 'Member' }
          ];
          const ownerBotRef = { type: 'BotInstanceRef', id: 'bot-owner' };
          const projects = ['alpha', 'beta'].map(id => ({ id, name: id === 'alpha' ? 'Alpha project' : 'Beta project', ownerBotRef, botIds: bots.map(bot => bot.id) }));
          const tasks = [['a1', 'alpha', 'Alpha One'], ['a2', 'alpha', 'Alpha Two'], ['b1', 'beta', 'Beta One']].map(([id, projectId, goal]) => ({ id, projectId, goal, ownerBotRef, revision: 2 }));
          const fixture = window.fixture = { scopeRevision: 9, reads: 0, enableCalls: 0, commands: [], runs: ['run-1', 'run-2'] };
          const getScope = () => ({ spaceId: 'fixture', scopeRevision: fixture.scopeRevision });
          const bridge = {
            async projectCollaborationEnable({ enabled }) {
              fixture.enableCalls++;
              return fixture.enableFailure ? { ok: false, message: 'Host temporarily unavailable' } : { ok: true, enabled };
            },
            onProjectCollaborationChanged(callback) { fixture.changed = callback; },
            async projectCollaboration({ method, projectId, input }) {
              const scope = getScope();
              if (method === 'read') {
                fixture.reads++;
                return { ok: true, ...scope, value: { ...scope, projectId, projects, bots, tasks: tasks.filter(task => !projectId || task.projectId === projectId).map(task => ({ ...task, runIds: task.id === 'a1' ? fixture.runs : [] })) } };
              }
              if (method === 'conversation') {
                if (fixture.conversationFailure) return { ok: false, ...scope, message: 'Host could not read the conversation', code: 'READ_FAILED' };
                return { ok: true, ...scope, value: { spaceId: scope.spaceId, projectId, taskId: input.taskId, threadId: 'existing-thread', messages: [{ role: 'assistant', text: 'Existing Host conversation' }] } };
              }
              fixture.commands.push(method);
              throw new Error('Unexpected bridge operation: ' + method);
            }
          };
          window.controller = window.OpenBotProjectCollaboration.create({ bridge, getScope });
          window.controller.mountEngineering(document.querySelector('#engineering'));
        });
        const byKey = key => page.locator(`[data-opc-focus="${key}"]`);
        const open = async () => {
          await byKey('enable-collaboration').click();
          await byKey('nav-project-alpha').click();
          await byKey('task-row-a1').waitFor();
          await page.locator('.opc-message-text').waitFor();
        };
        await verify(page, byKey, open);
        assert.deepEqual(await page.evaluate(() => window.fixture.commands), []);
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
