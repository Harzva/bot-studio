'use strict';
// Actual renderer; all histories, preferences and scope changes are synthetic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');
const { appAction } = require('./ui-helpers');
const source = path.resolve(__dirname, '..');
const evidence = process.env.OPENBOT_HISTORY_SETTINGS_EVIDENCE;
assert(evidence && path.isAbsolute(evidence), 'An explicit fresh evidence directory is required');
fs.mkdirSync(evidence, { recursive: false, mode: 0o700 });

function historyFixture() {
  const f = window.historyFixture = { calls: [], writes: [], states: 0, hold: false, release: null, rejectSave: false,
    preferences: { navigationView: 'bots', codexHistoryEnabled: true, agentHistoryEnabled: true,
      expanded: { legacyHistory: { open: true } } } };
  const sources = [{ id: 'owned-history-a', sourceType: 'codex', label: 'Codex · owned-alpha', status: 'available' },
    { id: 'owned-history-b', sourceType: 'kimi', label: 'Kimi · owned-beta', status: 'available' }];
  const workspaceListeners = new Set();
  const stateListeners = new Set();
  f.changed = event => workspaceListeners.forEach(listener => listener(event));
  f.stateChanged = snapshot => stateListeners.forEach(listener => listener(snapshot));
  function attach(bridge) {
    bridge.platformAccountAction = async () => ({ ok: true, status: { configured: false, connected: false } });
    bridge.unifiedWorkspaceState = async input => {
      f.states++;
      return { ...input, ok: true, revision: f.states, preferences: { ...f.preferences }, bots: [], projects: [], tasks: [], threads: [], roots: [], relations: [] };
    };
    bridge.unifiedWorkspaceCommand = async input => {
      f.writes.push(structuredClone(input));
      if (input.action !== 'savePreferences') throw new Error('Unexpected workspace mutation');
      if (f.rejectSave) return { ...input, ok: false, message: 'Owned fixture rejected preference save' };
      Object.assign(f.preferences, input.patch);
      return { ...input, ok: true, revision: f.states + 1 };
    };
    bridge.onUnifiedWorkspaceChanged = listener => {
      workspaceListeners.add(listener);
      return () => workspaceListeners.delete(listener);
    };
    bridge.onStateChanged = listener => {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    };
    bridge.unifiedWorkspaceCodexHistory = bridge.unifiedWorkspaceAgentHistory = async input => {
      f.calls.push(structuredClone(input));
      if (input.spaceId !== 'personal') throw new Error('History escaped personal scope');
      if (input.action === 'sources') {
        if (f.hold) {
          f.hold = false;
          return new Promise(resolve => { f.release = () => resolve({ ...input, ok: true, sources: [{ ...sources[0], label: 'LATE PERSONAL SOURCE' }] }); });
        }
        return { ...input, ok: true, sources };
      }
      if (input.action === 'projects') return { ...input, ok: true,
        projects: [{ id: 'project-' + input.sourceId, name: 'Imported project ' + input.sourceId, threadCount: 1 }],
        unassigned: { threadCount: 0 }, warnings: [] };
      if (input.action === 'threads') return { ...input, ok: true, items: [], nextCursor: null, warnings: [] };
      throw new Error('Unexpected history action: ' + input.action);
    };
    return bridge;
  }
  let value = window.grokbot;
  if (value) value = attach(value);
  Object.defineProperty(window, 'grokbot', { configurable: true, get: () => value, set: bridge => { value = attach(bridge); } });
}

async function scenario(browser, language) {
  const errors = [], requests = [], checks = [];
  const page = await browser.newPage({ viewport: { width: language === 'en' ? 980 : 1440, height: 900 },
    colorScheme: language === 'en' ? 'dark' : 'light', reducedMotion: 'reduce',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36 Electron/39.0.0' });
  page.setDefaultTimeout(6000);
  await page.route(/^https?:/i, route => { requests.push(route.request().url()); return route.abort(); });
  await page.addInitScript(historyFixture);
  await seed(page, { root: source, language, errors });
  const details = page.locator('#set-imported-history');
  const mount = page.locator('#set-imported-history-mount');
  const sources = mount.locator('[data-ouw-codex-source]');
  const countSources = () => page.evaluate(() => historyFixture.calls.filter(c => c.action === 'sources').length);
  const capture = name => page.screenshot({ path: path.join(evidence, language + '-' + name + '.png') });
  const absentFromHome = async () => assert.equal(await page.locator('#sidebar .ouw-legacy-history-section, #sidebar .ouw-codex-history-section, #sidebar .ouw-legacy-history-mount').count(), 0);
  async function dataSettings() {
    await appAction(page, '#btn-settings');
    await page.locator('#set-tab-data').click();
    await details.waitFor({ state: 'visible' });
  }
  try {
    await page.waitForFunction(() => historyFixture.states > 0 && !!document.querySelector('.ouw-switcher-tab'));
    await absentFromHome(); assert.equal(await countSources(), 0);
    await dataSettings(); assert.equal(await details.getAttribute('open'), null);
    assert.equal(await countSources(), 0); checks.push('Saved legacy-expanded preference does not add a homepage section or automatically read histories');
    await details.locator('summary').click();
    await sources.nth(1).waitFor({ state: 'visible' });
    await mount.locator('.ouw-codex-project-open').nth(1).waitFor({ state: 'visible' });
    assert.equal(await countSources(), 1); await absentFromHome();
    await capture('imported-in-data'); checks.push('Explicit Data disclosure shows both existing sources and projects in BOT view');
    const turnOffHistory = mount.getByRole('button', { name: language === 'en' ? 'Hide agent histories' : '关闭智能体历史展示', exact: true });
    await turnOffHistory.click();
    await mount.locator('.ouw-codex-connect').waitFor();
    assert.equal(await page.evaluate(() => historyFixture.preferences.showNativeHistoryInSessionList), true);
    await mount.locator('.ouw-codex-connect').click();
    await sources.nth(1).waitFor();
    assert.equal(await page.evaluate(() => historyFixture.preferences.showNativeHistoryInSessionList), true);
    checks.push('Closing and reconnecting history preserves the legacy list preference');
    const readsBeforeListToggle = await countSources();
    const listVisibility = mount.locator('[data-ouw-history-list-visibility="true"]');
    await listVisibility.click();
    await page.waitForFunction(() => historyFixture.preferences.showNativeHistoryInSessionList === false);
    await sources.nth(1).waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => historyFixture.preferences.codexHistoryEnabled), true);
    assert.equal(await countSources(), readsBeforeListToggle);
    checks.push('Hiding history in the session list leaves both imported sources browsable');

    await page.locator('#set-tab-data').press('Home');
    assert.equal(await details.getAttribute('open'), null);
    const tabStates = await page.evaluate(() => historyFixture.states);
    await page.evaluate(() => historyFixture.changed({ spaceId: 'personal', source: 'workspace' }));
    await page.waitForFunction(before => historyFixture.states > before, tabStates);
    await page.locator('#set-tab-data').click();
    assert.equal(await details.getAttribute('open'), null);
    await details.locator('summary').click(); await sources.nth(1).waitFor({ state: 'visible' });
    checks.push('Keyboard tab departure collapses history; returning after a background refresh can reopen it');

    await mount.locator('.ouw-codex-project-open').first().focus();
    const before = await page.evaluate(() => historyFixture.states);
    await page.evaluate(() => historyFixture.changed({ spaceId: 'personal', source: 'workspace' }));
    await page.waitForFunction(before => historyFixture.states > before, before);
    assert(await mount.locator('.ouw-codex-project-open').first().evaluate(node => node === document.activeElement));
    checks.push('Background workspace refresh preserves the focused imported project');

    await mount.locator('.ouw-codex-project-open').first().click();
    await page.locator('#set-mask').waitFor({ state: 'hidden' });
    await page.locator('[data-ouw-title]').getByText('Imported project owned-history-a', { exact: true }).waitFor();
    assert.equal(await details.getAttribute('open'), null);
    assert.equal(await page.evaluate(() => historyFixture.calls.filter(c => c.action === 'threads').length), 1);
    await absentFromHome(); checks.push('Opening the exact existing history closes settings and reaches its read-only project page');

    await dataSettings(); assert.equal(await details.getAttribute('open'), null);
    await details.locator('summary').click(); await sources.nth(1).waitFor({ state: 'visible' });
    await turnOffHistory.click();
    await mount.locator('.ouw-codex-connect').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => historyFixture.preferences.codexHistoryEnabled), false);
    const readsBeforeDenied = await countSources();
    await page.evaluate(() => { historyFixture.rejectSave = true; });
    await mount.locator('.ouw-codex-connect').click();
    await page.waitForFunction(() => !document.querySelector('.ouw-codex-connect')?.disabled);
    assert.equal(await countSources(), readsBeforeDenied); assert.equal(await page.evaluate(() => historyFixture.preferences.codexHistoryEnabled), false);
    await page.evaluate(() => { historyFixture.rejectSave = false; });
    await mount.locator('.ouw-codex-connect').click(); await sources.nth(1).waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => historyFixture.preferences.showNativeHistoryInSessionList), false);
    checks.push('Hide/reconnect preserves data authority; rejected preference save starts no history read');

    const projectsBeforeClosed = await page.evaluate(() => historyFixture.calls.filter(c => c.action === 'projects').length);
    await page.evaluate(() => { historyFixture.hold = true; historyFixture.release = null; });
    await mount.getByRole('button', { name: language === 'en' ? 'Refresh sources' : '刷新来源', exact: true }).click();
    await page.waitForFunction(() => typeof historyFixture.release === 'function');
    await details.locator('summary').click();
    await page.evaluate(async () => { historyFixture.release(); await Promise.resolve(); await Promise.resolve(); });
    assert.equal(await mount.locator('*').count(), 0);
    assert.equal(await page.evaluate(() => historyFixture.calls.filter(c => c.action === 'projects').length), projectsBeforeClosed);
    await details.locator('summary').click(); await mount.locator('.ouw-codex-project-open').waitFor({ state: 'visible' });
    checks.push('A late source response while collapsed starts no project read and cannot reopen settings history');

    await page.evaluate(() => { historyFixture.hold = true; historyFixture.release = null; });
    await mount.getByRole('button', { name: language === 'en' ? 'Refresh sources' : '刷新来源', exact: true }).click();
    await page.waitForFunction(() => typeof historyFixture.release === 'function');
    await page.evaluate(() => historyFixture.stateChanged({
      ...structuredClone(__fixture.state), botMode: 'space', activeSpaceId: 'owned-foreign-space'
    }));
    await page.waitForFunction(() => document.body.dataset.botMode === 'space');
    assert.equal(await details.getAttribute('open'), null); assert.equal(await mount.locator('*').count(), 0);
    await page.evaluate(async () => { historyFixture.release(); await Promise.resolve(); await Promise.resolve(); });
    assert.equal(await mount.locator('*').count(), 0); assert.equal(await page.getByText('LATE PERSONAL SOURCE', { exact: true }).count(), 0);
    await details.locator('summary').click();
    await mount.getByText(language === 'en' ? 'Agent history is available in personal space only.' : '智能体历史仅在个人空间显示。', { exact: true }).waitFor();
    await capture('other-scope'); await absentFromHome();
    checks.push('Scope change clears/collapses settings history; late personal results cannot repopulate another space');
    assert(await page.evaluate(() => historyFixture.calls.every(c => c.spaceId === 'personal')));
    assert(await page.evaluate(() => historyFixture.writes.every(c => c.action === 'savePreferences')));
    assert.equal(await page.evaluate(() => __fixture.dispatches.length + __fixture.tasks.length + __fixture.approvals.length), 0);
    assert.deepEqual(errors, []); assert.deepEqual(requests, []);
    return { language, ok: true, checks, calls: await page.evaluate(() => historyFixture.calls), writes: await page.evaluate(() => historyFixture.writes), errors, requests };
  } catch (error) { await capture('failed'); throw Object.assign(error, { language, checks, errors, requests }); }
  finally { await page.close(); }
}
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--disable-background-networking'] });
  const report = { ok: false, scope: 'Production renderer; isolated in-memory histories and scope only; no Electron, real history source, user profile or model', scenarios: [] };
  try {
    for (const language of ['zh-CN', 'en']) report.scenarios.push(await scenario(browser, language));
    report.ok = true;
  } catch (error) { report.error = String(error.stack || error); report.failure = { language: error.language, checks: error.checks, errors: error.errors, requests: error.requests }; process.exitCode = 1; }
  finally {
    await browser.close();
    report.source = ['renderer/index.html', 'renderer/openbot-unified-workspace.js'].map(file => ({ file, sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(source, file))).digest('hex') }));
    fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ ok: report.ok, evidence, scenarios: report.scenarios.map(s => ({ language: s.language, checks: s.checks.length })), error: report.error }));
  }
})();
