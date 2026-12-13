'use strict';

// Hidden source Electron, empty provider-guarded profile, and an in-memory
// discovery bridge. All paths and projects below are synthetic fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron } = require('playwright-core');

const repo = process.cwd();
if (!fs.existsSync(path.join(repo, 'renderer', 'index.html'))) throw new Error('Run this test from the BotStudio repository root.');
if (!process.env.BOTSTUDIO_RELEASE39_EVIDENCE_ROOT) throw new Error('Set BOTSTUDIO_RELEASE39_EVIDENCE_ROOT to the private evidence directory.');
const evidenceRoot = path.resolve(process.env.BOTSTUDIO_RELEASE39_EVIDENCE_ROOT);
const out = path.join(evidenceRoot, 'ui', 'settings-discovery-refresh', 'discovery');
fs.mkdirSync(out, { recursive: true, mode: 0o700 });
fs.chmodSync(out, 0o700);
const electronPackage = process.env.BOTSTUDIO_RELEASE39_ELECTRON_PACKAGE || path.join(evidenceRoot, 'integration-source', 'node_modules', 'electron');
const guardPath = process.env.BOTSTUDIO_SIWC_GUARD_PATH || path.join(evidenceRoot, 'provider', 'desktop-siwc-acceptance', 'guard.cjs');
const guard = require(guardPath).prepare(undefined, false);
const electronExecutable = require(electronPackage);
const report = {
  scope: 'Hidden Electron at 980×780, provider guard with zero accounts, synthetic discovery bridge and synthetic folder paths only.',
  checks: [],
  screenshots: [],
  isolation: null,
};
let app;
let page;

async function capture(name) {
  const file = path.join(out, name);
  await page.screenshot({ path: file });
  fs.chmodSync(file, 0o600);
  report.screenshots.push(name);
}

(async () => {
  app = await _electron.launch({
    executablePath: electronExecutable,
    cwd: repo,
    env: { ...guard.env, OPENBOT_NO_FOREGROUND: '1', BOTSTUDIO_HIDDEN_PROBE: '1' },
    args: [guard.entry, ...guard.args],
    timeout: 45000,
  });
  page = await app.firstWindow({ timeout: 25000 });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => { report.pageErrors = [...(report.pageErrors || []), error.message]; });
  await page.locator('#app').waitFor({ state: 'visible' });
  const ready = await guard.assertReady(app, page);
  assert.equal(ready.state.count, 0, 'The isolated guard profile must contain no accounts.');
  report.isolation = {
    isolatedProfile: !!ready.info.profile,
    encryptedRoundTrip: !!ready.info.encryptedRoundTrip,
    externalGuard: !!ready.info.safeExternal,
  };
  const shown = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(window => window.isVisible()));
  assert.equal(shown, false, 'The test window must remain hidden.');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 780));
  await page.waitForFunction(() => !!window.OpenBotLocalDiscovery?.open && !!window.OpenBotAgentBrand?.createLogo &&
    typeof window.OpenBotOpenSystemPermissionsSettings === 'function', null, { timeout: 30000 });

  await page.locator('#btn-settings').click();
  await page.locator('#set-mask:not(.hidden)').waitFor({ state: 'visible' });
  await page.locator('#set-back').click();
  await page.locator('#set-mask.hidden').waitFor({ state: 'attached' });
  const discover = page.locator('#empty-discover-projects');
  if (!(await discover.isVisible())) {
    const firstStartImport = page.locator('#first-start-import');
    assert.equal(await firstStartImport.isVisible(), true, 'The first-start import entry should expose discovery without saving preferences.');
    await firstStartImport.click();
  }
  await discover.waitFor({ state: 'visible' });

  await page.evaluate(() => {
    const fixture = {
      calls: [], stage: 'idle', scanCalls: 0, importCalls: [], importFailuresRemaining: 1, projectsImported: false,
      scope: { spaceId: 'personal', scopeRevision: 39 },
      selectedAgentIds: ['codex'],
      roots: [{ id: 'synthetic-root-39', path: '/Synthetic/Projects/Example', name: '示例工程目录', status: 'ready' }],
      emptyResult: false,
      agentOptions: [
        { id: 'codex', label: 'Codex', available: true, status: 'available' },
        { id: 'claude', label: 'Claude Code', available: true, status: 'available' },
      ],
    };
    const inventory = {
      id: 'synthetic-scan-39', status: 'complete',
      projects: [{ id: 'synthetic-project-39' }],
      counts: { projects: 1, evidence: 7, agentSources: 2, skills: 3, memorySources: 1 },
      coverage: { complete: false, exceptions: [{ path: '/Synthetic/Projects/Example/blocked', message: 'Permission denied' }] },
    };
    const emptyInventory = {
      id: 'synthetic-empty-scan-39', status: 'complete', projects: [],
      counts: { projects: 0, evidence: 0, agentSources: 0, skills: 0, memorySources: 0 },
      coverage: { complete: true, exceptions: [] },
    };
    const activeInventory = () => fixture.emptyResult ? emptyInventory : inventory;
    const snapshot = (scope) => ({
      ok: true, scope, status: fixture.stage, roots: fixture.roots,
      agentOptions: fixture.agentOptions, selectedAgentIds: fixture.selectedAgentIds,
      inventory: fixture.stage === 'scanned' ? activeInventory() : null,
    });
    window.__release39DiscoveryFixture = fixture;
    window.api = {
      async localDiscovery(action, input) {
        fixture.calls.push(action);
        if (action === 'state') return snapshot(input.scope);
        if (action === 'discoverHistory') return snapshot(input.scope);
        if (action === 'selectAgents') {
          fixture.selectedAgentIds = [...input.selectedAgentIds];
          return snapshot(input.scope);
        }
        if (action === 'scan') {
          fixture.scanCalls++;
          if (fixture.scanCalls === 1) return { ok: false, scope: input.scope, code: 'DISCOVERY_BUSY', message: 'DISCOVERY_BUSY' };
          if (fixture.scanCalls === 2) {
            fixture.stage = 'scanning';
            return { ...snapshot(input.scope), status: 'scanning', progress: { completed: 1, total: 4, phase: 'listing' } };
          }
          fixture.stage = 'scanned';
          return snapshot(input.scope);
        }
        if (action === 'cancel') {
          fixture.stage = 'cancelled';
          return { ok: true, scope: input.scope, status: 'cancelled', roots: fixture.roots };
        }
        if (action === 'previewProjects') return {
          ok: true, scope: input.scope, scanId: activeInventory().id,
          projects: [{
            id: 'synthetic-project-39', name: '合成示例工程', type: 'software', status: fixture.projectsImported ? 'existing' : 'new',
            agentMarkers: ['AGENTS.md'],
            roots: [
              { name: '主工作树', path: '/Synthetic/Projects/Example', status: fixture.projectsImported ? 'existing' : 'ready' },
              { name: '备用工作树', path: '/Synthetic/Projects/Example-Worktree', status: fixture.projectsImported ? 'existing' : 'ready' },
            ],
            existingProjects: fixture.projectsImported ? [{ id: 'imported-synthetic-project-39', name: '合成示例工程', bots: [] }] : [],
          }],
          bots: [], relations: [],
        };
        if (action === 'openOverviewWeb') return { ok: true, scope: input.scope, url: 'https://synthetic.invalid/discovery', projectCount: 1 };
        if (action === 'importProjects') {
          const selection = JSON.parse(JSON.stringify(input.selection));
          fixture.importCalls.push(selection);
          if (fixture.importFailuresRemaining > 0) {
            fixture.importFailuresRemaining--;
            return { ok: false, scope: input.scope, code: 'UPSTREAM_UNAVAILABLE', message: 'Synthetic import failure' };
          }
          fixture.projectsImported = true;
          return {
            ok: true, scope: input.scope, scanId: selection.scanId, operationId: selection.operationId,
            projects: selection.projects.map((entry) => ({
              scanProjectId: entry.projectId,
              id: 'imported-' + entry.projectId,
              name: '合成示例工程',
              roots: entry.rootPaths.map((rootPath, index) => ({ id: 'imported-root-' + index, path: rootPath })),
            })),
          };
        }
        throw new Error('Unexpected synthetic discovery action: ' + action);
      },
    };
  });
  assert.equal(await page.evaluate(() => typeof window.api?.localDiscovery), 'function', 'The app-local bridge should resolve the synthetic adapter.');

  await discover.click();
  const modal = page.locator('.owld-dialog');
  await modal.waitFor({ state: 'visible' });
  await page.locator('[data-owld-action="scan"]').waitFor({ state: 'visible' });
  const initialLayout = await modal.evaluate(dialog => {
    const content = dialog.querySelector('.owld-content');
    const grid = dialog.querySelector('.owld-settings-body');
    const gridStyle = grid ? getComputedStyle(grid) : null;
    const firstFocus = dialog.querySelector('button:not(:disabled)');
    return {
      dialogWidth: dialog.clientWidth,
      contentWidth: content?.clientWidth || 0,
      horizontalOverflow: dialog.scrollWidth > dialog.clientWidth || !!content && content.scrollWidth > content.clientWidth,
      columns: gridStyle?.gridTemplateColumns || '',
      codexLogo: !!dialog.querySelector('.owld-agent-choice[data-agent="codex"] .owld-agent-logo, .owld-agent-choice input[data-owld-agent="codex"] ~ .owld-agent-logo'),
      focusVisible: firstFocus ? getComputedStyle(firstFocus).outlineStyle !== 'none' : false,
    };
  });
  assert.equal(initialLayout.horizontalOverflow, false);
  assert.equal(initialLayout.dialogWidth > 900, true);
  assert.equal(initialLayout.contentWidth > 800, true);
  assert.equal(initialLayout.codexLogo, true, 'The Codex source uses its registered local brand mark.');
  await page.keyboard.press('Tab');
  const keyboardState = await page.evaluate(() => ({
    action: document.activeElement?.dataset?.owldAction || '',
    visible: !!document.activeElement?.matches(':focus-visible'),
    outline: getComputedStyle(document.activeElement).outlineStyle,
  }));
  assert.equal(keyboardState.action, 'close');
  assert.equal(keyboardState.visible, true);
  await capture('01-scan-settings-zh-light-980.png');

  const more = page.locator('.owld-more-actions');
  await more.locator(':scope > summary').click();
  assert.equal(await more.evaluate(details => details.open), true);
  await page.locator('[data-owld-agent="claude"]').check();
  await page.waitForFunction(() => window.__release39DiscoveryFixture.selectedAgentIds.includes('claude'));
  assert.equal(await page.locator('.owld-more-actions').evaluate(details => details.open), true,
    'Secondary actions remain open when source selection causes a rerender.');
  await page.locator('.owld-more-actions > summary').click();
  assert.equal(await page.locator('.owld-more-actions').evaluate(details => details.open), false);

  await page.locator('[data-owld-action="scan"]').click();
  await page.locator('[data-owld-action="retry"]').waitFor({ state: 'visible' });
  const failedStatus = await page.locator('.owld-status').innerText();
  assert.match(failedStatus, /扫描正在进行|currently running/i);
  await capture('02-scan-error-zh-light-980.png');
  report.checks.push({ name: 'A busy scan shows a local-language error and an explicit retry action.', ok: true, failedStatus });

  await page.locator('[data-owld-action="retry"]').click();
  const stop = page.locator('[data-owld-stop="true"]');
  await stop.waitFor({ state: 'visible' });
  const progress = await page.locator('.owld-status').innerText();
  assert.match(progress, /扫描中|Scanning/i);
  assert.equal(await stop.isEnabled(), true, 'The running synthetic scan must remain stoppable.');
  await stop.click();
  await page.waitForFunction(() => document.querySelector('.owld-status-label')?.textContent.includes('已停止'));
  report.checks.push({ name: 'A running scan exposes Stop and reports its canceled state after the user click.', ok: true, progress });

  const scanAgain = page.locator('[data-owld-action="scan"]');
  await scanAgain.waitFor({ state: 'visible' });
  await scanAgain.click();
  await page.locator('.owld-result-summary').waitFor({ state: 'visible', timeout: 12000 });
  const resultSummary = await page.locator('.owld-result-summary').innerText();
  assert.match(resultSummary, /1\s*项目/);
  assert.match(resultSummary, /7\s*证据/);
  assert.match(resultSummary, /3\s*Skills/);
  assert.equal(await page.locator('#owld-project-import').count(), 0, 'Web-first scan results do not show an unreviewed local import form.');
  assert.equal(await page.locator('[data-owld-action="import-projects"]').count(), 0, 'There is no local import submit action until the user opens local selection.');
  assert.equal(await page.locator('[data-owld-action="onboarding-open-report"]').count(), 1, 'The web import path remains available.');
  assert.equal(await page.locator('[data-owld-action="toggle-local-import"]').count(), 1, 'The local review path is a separate, explicit action.');
  const resultDetails = page.locator('[data-owld-scan-diagnostics]');
  await resultDetails.waitFor({ state: 'visible' });
  assert.equal(await resultDetails.evaluate(details => details.open), false, 'Partial-coverage diagnostics remain available but collapsed by default.');
  const resultLayout = await modal.evaluate(dialog => {
    const content = dialog.querySelector('.owld-content');
    const summary = dialog.querySelector('.owld-result-summary');
    const form = dialog.querySelector('#owld-project-import');
    const contentRect = content?.getBoundingClientRect();
    const summaryRect = summary?.getBoundingClientRect();
    return {
      horizontalOverflow: dialog.scrollWidth > dialog.clientWidth || content.scrollWidth > content.clientWidth,
      summaryVisible: !!summary && !!contentRect && !!summaryRect && summaryRect.top >= contentRect.top && summaryRect.bottom <= contentRect.bottom,
      resultCounts: Array.from(summary?.querySelectorAll('.owld-count strong') || []).map(node => node.textContent),
      formHiddenUntilLocalReview: !form,
      settingsCollapsed: dialog.querySelector('[data-owld-scan-settings]')?.open === false,
    };
  });
  assert.deepEqual(resultLayout, {
    horizontalOverflow: false,
    summaryVisible: true,
    resultCounts: ['1', '7', '2', '3', '1'],
    formHiddenUntilLocalReview: true,
    settingsCollapsed: true,
  });
  await capture('03-web-first-results-zh-light-980.png');
  report.checks.push({ name: 'Synthetic scan results expose separate web and local review routes; no import is submitted before a user chooses a route.', ok: true, resultLayout });

  await resultDetails.locator(':scope > summary').click();
  assert.equal(await resultDetails.evaluate(details => details.open), true);
  assert.match(await resultDetails.innerText(), /覆盖不完整/);
  report.checks.push({ name: 'Partial-coverage explanation and exception detail expand on demand.', ok: true });

  await page.locator('[data-owld-action="onboarding-open-report"]').click();
  await page.waitForFunction(() => window.__release39DiscoveryFixture.calls.includes('openOverviewWeb'));
  await page.locator('.owld-overview-feedback').waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => window.__release39DiscoveryFixture.importCalls.length), 0, 'Opening the web overview must not import locally.');
  report.checks.push({ name: 'The web path calls only openOverviewWeb and leaves the local import bridge untouched.', ok: true });

  const localToggle = page.locator('[data-owld-action="toggle-local-import"]');
  await localToggle.click();
  const localForm = page.locator('#owld-project-import');
  await localForm.waitFor({ state: 'visible' });
  const rootChoices = page.locator('input[data-owld-import-root]');
  assert.equal(await rootChoices.count(), 2);
  assert.equal(await rootChoices.nth(0).isChecked(), true);
  assert.equal(await rootChoices.nth(1).isChecked(), true);
  assert.equal(await localToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('[data-owld-action="import-projects"]').count(), 1, 'Exactly one local submit action appears after local review is opened.');
  assert.equal(await page.evaluate(() => window.__release39DiscoveryFixture.importCalls.length), 0, 'Opening the local form is review only.');
  await capture('04-local-selection-zh-light-980.png');
  report.checks.push({ name: 'The local route explicitly opens the selectable worktree form and a single local import submit action.', ok: true });

  await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.id === 'empty-discover-projects');
  assert.equal(await page.evaluate(() => window.__release39DiscoveryFixture.importCalls.length), 0, 'Canceling the review closes it without import.');
  report.checks.push({ name: 'Escape cancels local review, returns focus to the discovery entry, and does not import.', ok: true });

  await discover.click();
  await modal.waitFor({ state: 'visible' });
  await page.locator('.owld-result-summary').waitFor({ state: 'visible' });
  await page.locator('[data-owld-action="toggle-local-import"]').click();
  await page.locator('#owld-project-import').waitFor({ state: 'visible' });
  const clear = page.locator('[data-owld-import-clear-all="true"]');
  await clear.click();
  assert.equal(await rootChoices.nth(0).isChecked(), false);
  assert.equal(await rootChoices.nth(1).isChecked(), false);
  const selectedCount = await page.locator('.owld-selection-count').innerText();
  assert.match(selectedCount, /尚未选择/);
  await page.locator('[data-owld-action="import-projects"]').click();
  await page.waitForFunction(() => document.querySelector('.owld-status.is-error'));
  assert.equal(await page.evaluate(() => window.__release39DiscoveryFixture.importCalls.length), 0, 'Submitting with no selected worktree must fail locally without invoking import.');
  await capture('05-no-selection-error-zh-light-980.png');
  report.checks.push({ name: 'Clearing all worktrees then submitting shows an inline validation error and sends no import request.', ok: true, selectedCount });

  await rootChoices.nth(0).check();
  await rootChoices.nth(1).uncheck();
  await page.locator('[data-owld-import-bot="synthetic-project-39"]').selectOption(':project-only');
  const importCta = page.locator('[data-owld-action="import-projects"]');
  await importCta.click();
  await page.waitForFunction(() => document.querySelector('.owld-status.is-error'));
  const failedImport = await page.evaluate(() => window.__release39DiscoveryFixture.importCalls.slice());
  assert.equal(failedImport.length, 1);
  assert.deepEqual(failedImport[0].projects, [{ projectId: 'synthetic-project-39', rootPaths: ['/Synthetic/Projects/Example'] }], 'Only the checked worktree may be submitted.');
  await capture('06-selected-import-failure-zh-light-980.png');
  report.checks.push({ name: 'The selected-only import request is surfaced as a recoverable in-form error when the synthetic bridge fails.', ok: true, failedImport: failedImport[0] });

  await importCta.click();
  await page.locator('[data-owld-import-receipt]').waitFor({ state: 'visible' });
  const importCalls = await page.evaluate(() => window.__release39DiscoveryFixture.importCalls.slice());
  assert.equal(importCalls.length, 2);
  assert.deepEqual(importCalls[1].projects, failedImport[0].projects, 'Retry must preserve the current explicit selection and not add unchecked worktrees.');
  assert.equal(importCalls[1].operationId, importCalls[0].operationId, 'Retry keeps the operation identity for the same explicit selection.');
  assert.match(await modal.innerText(), /合成示例工程/);
  await page.locator('input[data-owld-import-root]').first().waitFor({ state: 'visible', timeout: 12000 });
  assert.equal(await page.locator('input[data-owld-import-root]').first().isChecked(), false, 'After import, the refreshed preview does not silently reselect existing worktrees.');
  assert.equal(await page.evaluate(() => window.__release39DiscoveryFixture.importCalls.length), 2, 'Refreshing the imported project preview must not submit another import.');
  await capture('07-selected-import-receipt-zh-light-980.png');
  report.checks.push({ name: 'Retry succeeds with the same explicit selection and shows a matching import receipt.', ok: true, imports: importCalls.length });
  assert.equal(await page.locator('[data-owld-importable-count="0"]').count(), 1, 'The refreshed project is identified as already imported.');
  assert.equal(await page.locator('.owld-selection-count').innerText(), '尚未选择工作树。');
  assert.equal(await page.evaluate(() => window.__release39DiscoveryFixture.importCalls.length), 2, 'Existing imported projects must not be automatically re-imported.');
  report.checks.push({ name: 'The post-import preview identifies the project as existing and leaves every worktree unselected.', ok: true });

  await page.locator('[data-owld-action="close"]').click();
  await modal.waitFor({ state: 'detached' });
  await page.evaluate(() => {
    window.__release39Locale = 'en';
    const original = window.OpenBotI18n.t.bind(window.OpenBotI18n);
    window.__release39OriginalTranslate = original;
    window.OpenBotI18n.t = (zh, en, params) => window.__release39Locale === 'en' && typeof en === 'string' ?
      String(en).replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => params && Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : '{' + key + '}') : original(zh, en, params);
    document.documentElement.setAttribute('data-theme', 'dark');
  });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900));
  await page.waitForFunction(() => window.innerWidth === 1440 && window.innerHeight === 900);
  await page.evaluate(() => {
    const scope = window.__release39DiscoveryFixture.scope;
    window.OpenBotLocalDiscovery.open({ scope, getCurrentScope: () => scope, webFirst: true });
  });
  await modal.waitFor({ state: 'visible' });
  await page.locator('.owld-result-summary').waitFor({ state: 'visible' });
  await page.locator('[data-owld-action="toggle-local-import"]').click();
  await page.locator('#owld-project-import').waitFor({ state: 'visible' });
  await page.locator('#owld-project-import-title[data-owld-importable-count="0"]').waitFor({ state: 'visible' });
  assert.match(await modal.locator('#owld-title').textContent(), /Scan this computer/);
  const darkEnglishText = await modal.innerText();
  assert.match(darkEnglishText, /Scan results/);
  assert.match(darkEnglishText, /Review sessions and Bots in browser/);
  assert.match(darkEnglishText, /Hide local selection/);
  assert.match(darkEnglishText, /No new projects to import/);
  assert.equal(await page.locator('input[data-owld-import-root]:checked').count(), 0, 'A newly opened dialog keeps already imported worktrees unselected.');
  assert.equal(await page.evaluate(() => window.__release39DiscoveryFixture.importCalls.length), 2, 'Opening the English dialog and refreshing existing projects does not import.');
  await page.keyboard.press('Tab');
  const resultKeyboard = await page.evaluate(() => ({
    action: document.activeElement?.dataset?.owldAction || '',
    visible: !!document.activeElement?.matches(':focus-visible'),
  }));
  assert.equal(resultKeyboard.visible, true, 'Keyboard focus remains visible after toggling the local form in English dark mode.');
  await capture('08-existing-project-en-dark-1440.png');
  report.checks.push({ name: 'A newly constructed English dark-theme dialog shows a translated title and body; existing imports are not reselected.', ok: true, keyboard: resultKeyboard });

  await page.locator('[data-owld-action="close"]').click();
  await modal.waitFor({ state: 'detached' });
  await page.evaluate(() => { window.__release39DiscoveryFixture.emptyResult = true; });
  await page.evaluate(() => {
    const scope = window.__release39DiscoveryFixture.scope;
    window.OpenBotLocalDiscovery.open({ scope, getCurrentScope: () => scope, webFirst: true });
  });
  await modal.waitFor({ state: 'visible' });
  await page.locator('.owld-result-summary').waitFor({ state: 'visible' });
  assert.match(await modal.locator('#owld-title').textContent(), /Scan this computer/);
  const emptyText = await modal.innerText();
  assert.match(emptyText, /0\s*projects/i);
  assert.match(emptyText, /No projects found/i);
  assert.equal(await page.locator('#owld-project-import').count(), 0);
  assert.equal(await page.locator('[data-owld-action="import-projects"]').count(), 0);
  assert.equal(await page.locator('[data-owld-action="toggle-local-import"]').count(), 0, 'An empty inventory has no local import route.');
  assert.equal(await page.evaluate(() => window.__release39DiscoveryFixture.importCalls.length), 2);
  await capture('09-empty-result-en-dark-1440.png');
  report.checks.push({ name: 'An empty synthetic inventory remains in English, reports zero projects, and offers no import actions.', ok: true });

  report.layout = { viewports: [{ width: 980, height: 780 }, { width: 1440, height: 900 }], initial: initialLayout, results: resultLayout, keyboard: { initial: keyboardState, english: resultKeyboard } };
  report.ok = report.checks.every(check => check.ok) && !(report.pageErrors || []).length;
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(path.join(out, 'report.json'), 0o600);
  console.log(JSON.stringify(report, null, 2));
})().catch(error => {
  report.failure = String(error && error.stack || error);
  try {
    fs.writeFileSync(path.join(out, 'debug.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(path.join(out, 'debug.json'), 0o600);
  } catch (_) {}
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  try { await app?.close(); } catch (_) {}
});
