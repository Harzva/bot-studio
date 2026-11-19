'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const script = process.env.OPENBOT_HUMAN_TEAM_RECOVERY_RENDERER
  ? fs.readFileSync(process.env.OPENBOT_HUMAN_TEAM_RECOVERY_RENDERER, 'utf8')
  : read('renderer/openbot-human-team.js');
const styles = ['macos', 'quiet-ui', 'human-team'].map(name => read('renderer/openbot-' + name + '.css')).join('\n');
const executablePath = process.env.OPENBOT_TEST_CHROMIUM ||
  '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const evidence = process.env.OPENBOT_HUMAN_TEAM_RECOVERY_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'human-team-recovery-'));
fs.mkdirSync(evidence, { recursive: true });

async function mount(browser, { failStatus = false, personal = false, colorScheme = 'light', width = 980 } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme });
  page.setDefaultTimeout(1600);
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.setContent('<!doctype html><html lang="en"><meta charset="utf-8"><button id="open">Open team</button></html>');
  await page.addStyleTag({ content: ':root { font: 14px system-ui; }\n' + styles });
  await page.addScriptTag({ content: script });
  await page.evaluate(({ personal, failStatus }) => {
    window.OpenBotI18n = { t: (_zh, en) => en, locale: 'en' };
    const accounts = { first: { id: 'first', name: 'First fixture' }, second: { id: 'second', name: 'Second fixture' } };
    const fixture = window.fixture = { calls: [], failStatus, account: 'first', holdState: false, holdMessages: false };
    const data = key => {
      const teamId = 'team-' + key;
      return {
        ok: true, account: accounts[key], teams: [{ id: teamId, name: key === 'first' ? 'First synthetic team' : 'Second synthetic team', adminId: key }],
        departments: [], transfers: [],
        members: [{ id: 'owner-' + key, name: accounts[key].name, teamId, accountId: key, role: 'admin' },
          { id: 'member-' + key, name: key === 'first' ? 'Fixture member A' : 'Fixture member B', teamId, accountId: 'member', role: 'member' }],
        rooms: [{ id: 'room-' + key, teamId, name: 'Fixture room', departmentId: null }],
      };
    };
    const bridge = { async humanTeam(action, input) {
      fixture.calls.push(action);
      if (action === 'status') {
        if (fixture.failStatus) { fixture.failStatus = false; return { ok: false, code: 'HT_UNAVAILABLE' }; }
        return { ok: true, configured: true, signedIn: true, identityURL: 'https://fixture.test', nodeURL: 'https://fixture.test',
          user: accounts[fixture.account], network: { available: true, localDeviceId: 'fixture-device',
            devices: [{ id: 'fixture-device', name: 'Local fixture device', platform: 'darwin', online: true }], hosts: [] } };
      }
      if (action === 'state') {
        const response = data(fixture.account);
        if (fixture.holdState) return new Promise(resolve => {
          fixture.releaseState = () => resolve(response);
        });
        return response;
      }
      if (action === 'messages') {
        if (fixture.holdMessages) return new Promise(resolve => {
          fixture.releaseMessages = () => resolve({ ok: false, code: 'HT_UNAVAILABLE' });
        });
        return { ok: true, roomId: input.roomId, messages: [], members: [], runs: [] };
      }
      if (action === 'ssoProviders') return { ok: true, providers: [] };
      if (action === 'authCapabilities') return { ok: true, passwordLogin: true };
      throw new Error('Unexpected fixture action ' + action);
    }};
    window.OpenBotHumanTeam.init({ bridge, personal });
    const opener = document.querySelector('#open');
    opener.addEventListener('click', () => window.OpenBotHumanTeam.open({ opener }));
  }, { personal, failStatus });
  await page.locator('#open').click();
  const dialog = page.locator('#human-team-dialog .ht-window');
  if (failStatus) await dialog.locator('.ht-status[data-tone="error"]:visible').waitFor();
  else if (personal) await dialog.locator('[data-action="refresh-devices"]').waitFor();
  else await dialog.getByText('First synthetic team', { exact: true }).first().waitFor({ state: 'attached' });
  return { page, dialog, errors };
}

const cases = [
  {
    name: 'initial-status-failure-offers-retry',
    options: { failStatus: true },
    async run(page, dialog, screenshot) {
      await screenshot();
      const retry = dialog.locator('[data-action="retry-status"]');
      assert.equal(await retry.isVisible(), true);
      await retry.press('Enter');
      await dialog.locator('[data-change="team"]').waitFor();
      assert.equal(await dialog.locator('.ht-status').isVisible(), false);
    },
  },
  {
    name: 'account-switch-clears-team-before-new-state',
    async run(page, dialog, screenshot) {
      await page.evaluate(() => { fixture.account = 'second'; fixture.holdState = true; void OpenBotHumanTeam.refresh(); });
      await page.waitForFunction(() => typeof fixture.releaseState === 'function');
      await screenshot();
      assert.equal(await dialog.getByText('First synthetic team', { exact: true }).count(), 0);
      await page.evaluate(() => fixture.releaseState());
      await dialog.getByText('Second synthetic team', { exact: true }).first().waitFor({ state: 'attached' });
      assert.equal(await dialog.getByText('First synthetic team', { exact: true }).count(), 0);
    },
  },
  {
    name: 'late-chat-error-does-not-follow-pane-change',
    async run(page, dialog, screenshot) {
      await page.evaluate(() => { fixture.holdMessages = true; });
      await dialog.locator('[data-pane="chat"]').press('Enter');
      await page.waitForFunction(() => typeof fixture.releaseMessages === 'function');
      await dialog.locator('[data-pane="members"]').press('Enter');
      await page.evaluate(() => fixture.releaseMessages());
      await screenshot();
      assert.equal(await dialog.locator('.ht-status').isVisible(), false);
      assert.equal(await dialog.locator('.ht-content').getAttribute('aria-busy'), 'false');
    },
  },
  {
    name: 'member-confirmation-preserves-safe-keyboard-focus',
    async run(page, dialog, screenshot) {
      await dialog.locator('[data-pane="members"]').press('Enter');
      const remove = dialog.locator('[data-remove-member="member-first"]');
      await remove.press('Enter');
      const cancel = dialog.locator('[data-cancel-remove-member="member-first"]');
      await screenshot();
      assert.ok(await cancel.evaluate(control => control === document.activeElement));
      await page.keyboard.press('Enter');
      assert.ok(await remove.evaluate(control => control === document.activeElement));
      assert.equal(await page.evaluate(() => fixture.calls.includes('removeMember')), false);
    },
  },
  {
    name: 'device-refresh-error-can-retry',
    options: { personal: true, colorScheme: 'dark', width: 640 },
    async run(page, dialog, screenshot) {
      await page.evaluate(() => { fixture.failStatus = true; });
      const refresh = dialog.locator('[data-action="refresh-devices"]');
      await refresh.press('Enter');
      await page.waitForFunction(() => fixture.calls.filter(value => value === 'status').length >= 2);
      await screenshot();
      assert.match(await dialog.locator('.ht-status').textContent(), /could not refresh devices/i);
      await refresh.press('Enter');
      await page.waitForFunction(() => fixture.calls.filter(value => value === 'status').length >= 3);
      assert.equal(await dialog.locator('.ht-status').isVisible(), false);
    },
  },
];

(async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  const results = [];
  try {
    for (const item of cases) {
      const { page, dialog, errors } = await mount(browser, item.options);
      try {
        await item.run(page, dialog, () => dialog.screenshot({ path: path.join(evidence, item.name + '.png') }));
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
