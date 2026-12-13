'use strict';
const { gracefulClose } = require('./org-chart-fixtures');

// Exercise the assembled unified-workspace UI against its real local services
// in an isolated, disposable OpenBot profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');

const root = path.resolve(__dirname, '..');
const selectedApp = process.env.OPENBOT_UNIFIED_UI_APP ? path.resolve(process.env.OPENBOT_UNIFIED_UI_APP) : '';
const executable = selectedApp && (selectedApp.endsWith('.app') ? path.join(selectedApp, 'Contents/MacOS/OpenBot') : selectedApp);
const sourceStart = fingerprint(root);
// The shipped 1.0.30 sidebar is the focused one-Bot projection. The legacy
// three-view suite stays available as an explicit opt-in for the older
// navigation contracts, but it must never decide the product default.
const fullViews = process.env.OPENBOT_UNIFIED_UI_FULL_VIEWS === '1';
const evidence = path.resolve(process.env.OPENBOT_UNIFIED_UI_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-unified-ui-')));
const {validateConsolidatedCandidate}=require('./consolidation-candidate-helper');
if(selectedApp) assert(validateConsolidatedCandidate(selectedApp,evidence,root),'Only the exact frozen consolidated candidate is permitted');
fs.mkdirSync(evidence, { recursive: true });
const profile = fs.mkdtempSync(path.join(evidence, 'owned-profile-'));
const recovery = profile + '.unified-recovery';
const authorizedFolder = path.join(evidence, 'authorized-folder');
const relocatedFolder = path.join(evidence, 'authorized-folder-relocated');
const searchMarker = 'UI_SEARCH_MARKER_' + process.pid + '_workspace';
const projectTitle = 'Workspace UI verification project · 工程交付链与 Narrow Layout Verification';
const localApiRequests = [];
let localApiOutputChunks = 0;
const heldApiResponses = [];
fs.rmSync(authorizedFolder, { recursive: true, force: true });
fs.rmSync(relocatedFolder, { recursive: true, force: true });
fs.mkdirSync(authorizedFolder, { recursive: true });
fs.writeFileSync(path.join(authorizedFolder, 'evidence.txt'), 'Authorized local test file.\n' + searchMarker + '\n<script>globalThis.__notExecuted = true</script>\n');
const report = { ok: false, checks: [], acceptance: [], screenshots: [], pageErrors: [], requests: [], localApiRequests, searchLatencyMs: null };
report.evidenceType = selectedApp ? 'packaged-electron' : 'source-electron';
report.targetApp = selectedApp || null;
report.sourceFingerprint = { scope: 'desktop', sourceSha256: sourceStart.sourceSha256,
  fileCount: Object.keys(sourceStart.files || {}).length, capturedAt: new Date().toISOString() };
const reportPath = path.join(evidence, 'unified-workspace-ui.json');
const writeReport = () => fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
const bot = (id, name) => ({
  id, name, avatar: 'orbit', color: '#075bff',
  model: 'owned-loopback-model', harness: 'legacy', toolsEnabled: false, containerEnabled: false,
  persona: 'Isolated UI-test persona', messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] }
});
const bots = [bot('unified-ui-bot', 'Workspace UI BOT'), bot('unified-ui-bot-secondary', 'Workspace UI BOT Two')];
assert.equal(new Store(profile).save({
  bots, activeId: bots[0].id, primaryBotId: bots[0].id, configOpen: false, botMode: 'all', view: 'chat',
  ...(fullViews ? { sidebarViews: ['bots', 'projects', 'files'], sidebarSwitchStyle: 'tabs', sidebarNavigationMode: 'views' } : {})
}).ok, true);
fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'dark', language: 'en' }));

const userHome=fs.mkdtempSync(path.join(evidence,'owned-home-'));fs.chmodSync(userHome,0o700);
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE'].includes(key)) delete env[key];
}
Object.assign(env,{OPENBOT_USERDATA:profile,HOME:userHome,CODEX_HOME:path.join(userHome,'codex'),XDG_CONFIG_HOME:path.join(userHome,'config'),XDG_DATA_HOME:path.join(userHome,'data'),XDG_CACHE_HOME:path.join(userHome,'cache')});
env.OPENBOT_CODEX_HISTORY_SOURCES = '[]'; // This scenario does not read the owner’s Codex history.

let app;
let page;
let apiServer;
let apiOrigin = '';
let processExit = null;
const deterministicReply = 'OWNED_LOOPBACK_UI_RESULT';
async function shot(name) {
  await page.screenshot({ path: path.join(evidence, name + '.png'), animations: 'disabled' });
  report.screenshots.push(name + '.png');
}
async function captureSyntheticContextUi() {
  return page.evaluate(async () => {
    const scope = { spaceId: 'personal', scopeRevision: 1 };
    const state = {
      ok: true, ...scope, bots: [{ id: 'context-ui-bot', botId: 'context-ui-bot', name: 'Context UI BOT',
        avatar: 'orbit', color: '#075bff', model: 'fixture-model', harness: 'legacy' }],
      projects: [], roots: [], tasks: [], threads: [], runs: [],
      preferences: { sidebarNavigationMode: 'views', sidebarViews: ['bots', 'projects', 'files'] }
    };
    const cases = [
      { mode: 'known-uncompressed', budget: { mode: 'token', contextWindowTokens: 131072, maxOutputTokens: 8192,
        outputReserveTokens: 8192, protocolOverheadTokens: 512, effectiveInputTokens: 122368, triggerTokens: 91776,
        estimatedBefore: 80000, estimatedAfter: 80000, estimator: { name: 'openbot-heuristic', version: '1' },
        uncompressed: true, compactedMessages: 0, keptMessages: 4 } },
      { mode: 'known-compacted', budget: { mode: 'token', contextWindowTokens: 131072, maxOutputTokens: 8192,
        outputReserveTokens: 8192, protocolOverheadTokens: 512, effectiveInputTokens: 122368, triggerTokens: 91776,
        estimatedBefore: 99000, estimatedAfter: 90000, estimator: { name: 'openbot-heuristic', version: '1' },
        uncompressed: false, compactedMessages: 12, keptMessages: 20 } },
      { mode: 'char-fallback', budget: { mode: 'char-fallback', fallbackReason: 'missing-window',
        thresholdChars: 98304, keepMessages: 20, uncompressed: true, compactedMessages: 0, keptMessages: 4,
        estimator: { name: 'openbot-heuristic', version: '1' } }, capabilityUnknown: true },
      { mode: 'terminal-recovery', budget: { mode: 'token', contextWindowTokens: 131072, maxOutputTokens: 8192,
        outputReserveTokens: 8192, protocolOverheadTokens: 512, effectiveInputTokens: 122368, triggerTokens: 91776,
        estimatedBefore: 99000, estimatedAfter: 90000, estimator: { name: 'openbot-heuristic', version: '1' },
        uncompressed: false, compactedMessages: 12, keptMessages: 20 },
        recovery: { reason: 'CONTEXT_WINDOW_EXCEEDED', rawCode: 'contextWindowExceeded', matchedBy: 'code',
          rawMessageExcerpt: 'redacted provider receipt', transport: 'appserver', terminal: true, detached: true,
          persistence: 'confirmed', previousNativeSessionId: 'native-old', nextSessionMode: 'new-codex-thread' } },
      { mode: 'unknown-recovery', budget: { mode: 'char-fallback', fallbackReason: 'missing-window',
        thresholdChars: 98304, keepMessages: 20, uncompressed: true, compactedMessages: 0, keptMessages: 4,
        estimator: { name: 'openbot-heuristic', version: '1' } }, capabilityUnknown: true,
        recovery: { reason: 'CONTEXT_WINDOW_EXCEEDED', rawCode: 'contextWindowExceeded', matchedBy: 'bounded-text',
          rawMessageExcerpt: 'connection ended', transport: 'appserver', terminal: false, detached: false,
          persistence: 'not-needed', previousNativeSessionId: 'native-old', nextSessionMode: 'new-codex-thread' } },
      // Runs created before this change have no contextBudget/modelCapability.
      { mode: 'historical', budget: null, capability: null }
    ];
    const results = [];
    for (const entry of cases) {
      const host = document.createElement('div');
      host.className = 'ouw-synthetic-context-host';
      host.style.cssText = 'position:fixed;inset:24px;z-index:9999;background:var(--bg,#111);display:grid;grid-template-columns:280px minmax(0,1fr);overflow:auto';
      const sidebarMount = document.createElement('aside');
      const contentMount = document.createElement('main');
      host.append(sidebarMount, contentMount);
      document.body.appendChild(host);
      const runId = 'run-' + entry.mode;
      const run = {
        type: 'Run', id: runId, threadId: 'thread-context-ui', adapterId: 'fixture-appserver', hostId: 'local',
        status: entry.recovery && entry.recovery.terminal === false ? 'needs_review' : 'failed',
        outcomeUnknown: !!(entry.recovery && entry.recovery.terminal === false),
        requestedModel: 'fixture-model', resolvedModel: 'fixture-model', nativeSessionId: 'native-old',
        modelEvidence: { requested: 'fixture-model', resolved: 'fixture-model', providerId: 'fixture-provider',
          evidence: { kind: 'fixture' }, observedAt: '2026-11-08T00:00:00.000Z' },
        modelCapability: entry.capability === null ? undefined : entry.capabilityUnknown
          ? { contextWindowTokens: null, maxOutputTokens: null, source: 'unknown', unknownReason: 'missing' }
          : { contextWindowTokens: 131072, maxOutputTokens: 8192, source: 'provider-catalog' },
        contextBudget: entry.budget, capabilities: { resume: { available: false } }
      };
      if (entry.capability === null) delete run.modelCapability;
      if (entry.budget === null) delete run.contextBudget;
      if (entry.recovery) run.contextRecovery = entry.recovery;
      const detail = { ok: true, ...scope, entity: run, relations: [], activities: [], contextSnapshots: [] };
      const bridge = {
        unifiedWorkspaceState: async () => state,
        unifiedWorkspaceDetail: async () => detail,
        onUnifiedWorkspaceChanged: () => () => {}
      };
      const controller = window.OpenBotUnifiedWorkspace.create({
        bridge,
        getScope: () => scope,
        sidebarMount,
        contentMount,
        showLegacyContent: () => {}
      });
      controller.start();
      await controller.refresh();
      controller.open({ type: 'Run', id: runId });
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (host.querySelector('[data-ouw-run-budget]') &&
            (!entry.recovery || host.querySelector('[data-ouw-run-recovery]'))) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const pageBody = host.querySelector('.ouw-page:not([hidden]) .ouw-page-body') || host;
      const budgetNode = host.querySelector('[data-ouw-run-budget]');
      const recoveryNode = host.querySelector('[data-ouw-run-recovery]');
      const action = recoveryNode && recoveryNode.querySelector('.ouw-run-recovery-action');
      results.push({
        mode: entry.mode,
        bodyText: pageBody.innerText,
        budgetScale: budgetNode && budgetNode.getAttribute('data-ouw-run-budget'),
        budgetText: budgetNode && budgetNode.innerText,
        recoveryState: recoveryNode && recoveryNode.getAttribute('data-ouw-run-recovery'),
        recoveryDetached: recoveryNode && recoveryNode.getAttribute('data-ouw-run-recovery-detached'),
        recoveryNativeId: recoveryNode && recoveryNode.getAttribute('data-ouw-run-recovery-native-id'),
        recoveryNext: recoveryNode && recoveryNode.getAttribute('data-ouw-run-recovery-next'),
        recoveryText: recoveryNode && recoveryNode.innerText,
        actionText: action && action.innerText
      });
      controller.destroy();
      host.remove();
    }
    return results;
  });
}
function assertContextUiSurfaces(syntheticContextUi) {
  const contextUi = Object.fromEntries(syntheticContextUi.map(item => [item.mode, item]));
  assert.equal(contextUi['known-uncompressed'].budgetScale, 'token');
  assert.match(contextUi['known-uncompressed'].budgetText, /131\.1K window/);
  assert.match(contextUi['known-uncompressed'].budgetText, /not compacted/);
  assert.match(contextUi['known-uncompressed'].budgetText, /Estimates are not billed usage/);
  assert.equal(contextUi['known-compacted'].budgetScale, 'token');
  assert.match(contextUi['known-compacted'].budgetText, /folded 12, kept 20/);
  assert.equal(contextUi['char-fallback'].budgetScale, 'char-fallback');
  assert.match(contextUi['char-fallback'].budgetText, /Character fallback/);
  assert.match(contextUi['char-fallback'].budgetText, /missing-window/);
  assert.doesNotMatch(contextUi['char-fallback'].budgetText, /trigger/i);
  assert.equal(contextUi['terminal-recovery'].recoveryState, 'terminal');
  assert.equal(contextUi['terminal-recovery'].recoveryDetached, 'true');
  assert.equal(contextUi['terminal-recovery'].recoveryNativeId, 'native-old');
  assert.equal(contextUi['terminal-recovery'].recoveryNext, 'new-codex-thread');
  assert.match(contextUi['terminal-recovery'].recoveryText, /this turn was not replayed/);
  assert.match(contextUi['terminal-recovery'].recoveryText, /closed continuation to the old native context/);
  assert.match(contextUi['terminal-recovery'].recoveryText, /Previous native ID: native-old/);
  assert.match(contextUi['terminal-recovery'].actionText, /Open thread to continue manually/);
  assert.equal(contextUi['unknown-recovery'].recoveryState, 'unknown');
  assert.equal(contextUi['unknown-recovery'].recoveryDetached, 'false');
  assert.match(contextUi['unknown-recovery'].recoveryText, /outcome is unconfirmed/);
  assert.match(contextUi['unknown-recovery'].recoveryText, /native continuation was not changed/);
  assert.doesNotMatch(contextUi['unknown-recovery'].recoveryText, /closed continuation to the old native context/);
  assert.equal(contextUi['historical'].budgetScale, 'historical');
  assert.match(contextUi['historical'].budgetText, /not recorded historically/);
  assert.match(contextUi['historical'].bodyText, /Not recorded historically/);
  for (const item of syntheticContextUi) {
    assert.doesNotMatch(item.bodyText || '', /already recovered|recovered automatically|successfully continued|billing has stopped/i, item.mode);
    assert.doesNotMatch(item.recoveryText || '', /already recovered|recovered automatically|successfully continued|billing has stopped/i, item.mode);
  }
  return contextUi;
}
async function expectView(name) {
  await page.waitForFunction(value => document.body.dataset.ouwView === value, name);
}
async function settleFrames() {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}
async function waitForPagePredicate(predicate, arg, options = {}) {
  const timeout = options.timeout || 10000;
  const interval = options.interval || 50;
  const deadline = Date.now() + timeout;
  while (Date.now() <= deadline) {
    // page.evaluate awaits an async predicate. Playwright 1.62's
    // waitForFunction polling expression only tests the returned Promise's
    // truthiness, so async IPC predicates must be polled from Node instead.
    const result = await page.evaluate(predicate, arg);
    if (result) return result;
    if (Date.now() < deadline) await page.waitForTimeout(interval);
  }
  throw new Error(options.message || 'Timed out waiting for asynchronous page predicate after ' + timeout + ' ms');
}
async function setTestTheme(theme) {
  const result = await page.evaluate(value => window.grokbot.setAppearance(value), theme);
  assert.equal(result.ok, true, 'appearance preference should be saved in the owned profile');
  await waitForPagePredicate(async value => {
    const appearance = await window.grokbot.getAppearance();
    return appearance.effective === value && window.matchMedia('(prefers-color-scheme: dark)').matches === (value === 'dark');
  }, theme, { timeout: 10000 });
}
async function captureProjectMatrix(locale, theme) {
  for (const viewport of [{ width: 980, height: 720 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(viewport);
    await settleFrames();
    const layout = await page.evaluate(expectedLocale => {
      const card = document.querySelector('.ouw-engineering-card');
      const sidebar = document.querySelector('#sidebar');
      return {
        locale: document.documentElement.lang,
        view: document.body.dataset.ouwView,
        title: card && card.querySelector('.ouw-project-title')?.getAttribute('title'),
        card: card && { client: card.clientWidth, scroll: card.scrollWidth },
        sidebar: sidebar && { client: sidebar.clientWidth, scroll: sidebar.scrollWidth },
        tabNames: Array.from(document.querySelectorAll('.ouw-switcher-tab')).map(tab => tab.getAttribute('aria-label') || tab.textContent.trim()),
        viewport: { width: innerWidth, height: innerHeight },
        expectedLocale
      };
    }, locale);
    assert.equal(layout.locale, locale);
    assert.equal(layout.view, 'projects');
    assert(layout.title && layout.card && layout.sidebar);
    assert(layout.card.scroll <= layout.card.client + 1 && layout.sidebar.scroll <= layout.sidebar.client + 1,
      'project card and sidebar must fit without horizontal overflow: ' + JSON.stringify(layout));
    const name = 'projects-engineering-' + locale + '-' + theme + '-' + viewport.width;
    await shot(name);
    report.visualVariants = report.visualVariants || [];
    report.visualVariants.push({ name, theme, ...layout });
  }
}
function check(value) { report.checks.push(value); }
function accept(id, evidence) { report.acceptance.push({ id, evidence }); }
async function assertReceiptRunCountsTruthful(receipt) {
  const rows = receipt.locator('.ouw-receipt-run-counts');
  const texts = await rows.allInnerTexts();
  assert(texts.length > 0, 'the receipt must expose at least one Run evidence row');
  for (const text of texts) {
    assert.doesNotMatch(text, /(?:\b0\s+(?:reads|writes|approvals)\b|\b(?:reads|writes|approvals)\s+0\b)/i,
      'unknown/missing coverage must not render as a bare zero: ' + text);
    assert.match(text, /Unknown/i, 'this fixture has unknown file and approval coverage: ' + text);
  }
}

async function setReceiptInstrumentation(mode) {
  return app.evaluate(({ ipcMain }, value) => {
    const handlers = ipcMain._invokeHandlers;
    if (!handlers || typeof handlers.get !== 'function' || typeof handlers.set !== 'function') {
      throw new Error('Electron IPC invoke handlers are not inspectable for the owned UI fixture');
    }
    if (!globalThis.__uwReceiptOriginal) {
      const command = handlers.get('unified-workspace:command');
      const detail = handlers.get('unified-workspace:detail');
      if (typeof command !== 'function' || typeof detail !== 'function') throw new Error('Unified workspace IPC handlers are not registered');
      globalThis.__uwReceiptOriginal = { command, detail };
      globalThis.__uwReceiptState = { mode: 'normal', sealCalls: 0, detailCalls: 0 };
      handlers.set('unified-workspace:command', async (event, input) => {
        if (input && input.action === 'sealTaskReceipt') {
          globalThis.__uwReceiptState.sealCalls += 1;
          if (globalThis.__uwReceiptState.mode === 'unknown') {
            return { ok: false, spaceId: input.spaceId, scopeRevision: input.scopeRevision,
              code: 'UNKNOWN_OUTCOME', message: 'simulated unknown seal outcome' };
          }
          if (globalThis.__uwReceiptState.mode === 'stale') {
            return { ok: false, spaceId: input.spaceId, scopeRevision: input.scopeRevision,
              code: 'UW_RECEIPT_STALE', message: 'simulated stale seal outcome' };
          }
          if (globalThis.__uwReceiptState.mode === 'conflict') {
            return { ok: false, spaceId: input.spaceId, scopeRevision: input.scopeRevision,
              code: 'UW_RECEIPT_CONFLICT', message: 'simulated conflict seal outcome' };
          }
        }
        return command(event, input);
      });
      handlers.set('unified-workspace:detail', async (event, input) => {
        if (input && input.ref && input.ref.type === 'WorkTask') globalThis.__uwReceiptState.detailCalls += 1;
        return detail(event, input);
      });
    }
    globalThis.__uwReceiptState.mode = value;
    globalThis.__uwReceiptState.sealCalls = 0;
    globalThis.__uwReceiptState.detailCalls = 0;
    return true;
  }, mode);
}

async function receiptInstrumentationSnapshot() {
  return app.evaluate(() => globalThis.__uwReceiptState ? { ...globalThis.__uwReceiptState } : null);
}

async function revealBotManagement() {
  const management = page.locator('.ouw-page:not([hidden]) .ouw-bot-management');
  if (!await management.count()) return;
  if (await management.evaluate(node => node.open)) return;
  await management.locator(':scope > summary').click();
  await page.waitForFunction(() => document.querySelector('.ouw-page:not([hidden]) .ouw-bot-management')?.open === true);
}

async function revealThreadTechnical() {
  const technical = page.locator('.ouw-page:not([hidden]) .uw-thread-technical');
  if (!await technical.count()) return;
  if (await technical.evaluate(node => node.open)) return;
  await technical.locator(':scope > summary').click();
  await page.waitForFunction(() => document.querySelector('.ouw-page:not([hidden]) .uw-thread-technical')?.open === true);
}

async function restoreReceiptInstrumentation() {
  return app.evaluate(({ ipcMain }) => {
    const handlers = ipcMain._invokeHandlers;
    const original = globalThis.__uwReceiptOriginal;
    if (!original) return false;
    handlers.set('unified-workspace:command', original.command);
    handlers.set('unified-workspace:detail', original.detail);
    delete globalThis.__uwReceiptOriginal;
    delete globalThis.__uwReceiptState;
    return true;
  });
}

// 1.0.30 keeps the shipped left sidebar on its focused, one-Bot projection.
// This scenario proves TaskReceipt works there without opting into the legacy
// three-view switcher: the Project is reached through the Bot association pane.
async function runFocusedTaskReceiptAcceptance() {
  const shell = await page.evaluate(async () => {
    const state = await window.grokbot.loadState();
    const switcher = document.querySelector('.ouw-switcher');
    return {
      navigationMode: state.sidebarNavigationMode,
      sidebarMode: document.querySelector('#sidebar')?.dataset.navigationMode || '',
      switcherPresent: Boolean(switcher),
      switcherVisible: Boolean(switcher && !switcher.hidden && switcher.getClientRects().length),
      visibleTabs: Array.from(document.querySelectorAll('.ouw-switcher-tab')).filter(node => node.getClientRects().length).length,
      nativeBots: document.querySelectorAll('#bot-list .bot-item').length,
      pinnedContainer: Boolean(document.querySelector('#sidebar-pinned-bots'))
    };
  });
  assert.equal(shell.navigationMode, 'focused', '1.0.30 must keep the focused sidebar as the default');
  assert.equal(shell.sidebarMode, 'focused');
  assert.equal(shell.switcherVisible, false, 'the legacy three-view switcher must stay hidden in the shipped sidebar');
  assert.equal(shell.visibleTabs, 0, 'no workspace view tabs should be visible in focused mode');
  assert.equal(shell.nativeBots, 2);
  assert.equal(shell.pinnedContainer, true);
  report.focusedSidebar = shell;
  await shot('focused-one-bot-sidebar');
  check('The default 1.0.30 sidebar remains the focused one-Bot projection with no visible workspace view tabs');

  const seeded = await page.evaluate(async name => {
    const scope = { spaceId: 'personal', scopeRevision: 1 };
    const state = await window.grokbot.unifiedWorkspaceState(scope);
    if (!state.ok) throw new Error('workspace state unavailable');
    const bot = state.bots.find(item => item.name === 'Workspace UI BOT') || state.bots[0];
    const operation = suffix => 'focused-receipt-' + suffix + '-' + Date.now() + '-' + Math.random().toString(16).slice(2);
    const project = await window.grokbot.unifiedWorkspaceCommand({
      ...scope, operationId: operation('project'), action: 'createProject',
      name, description: 'Focused one-Bot TaskReceipt verification project.'
    });
    if (!project.ok) throw new Error('project create failed: ' + JSON.stringify(project));
    const relation = await window.grokbot.unifiedWorkspaceCommand({
      ...scope, operationId: operation('relation'), action: 'relate',
      subjectRef: { type: 'BotInstanceRef', id: bot.id }, predicate: 'bot_owns_project',
      objectRef: { type: 'Project', id: project.entity.id }
    });
    if (!relation.ok) throw new Error('project owner relation failed: ' + JSON.stringify(relation));
    return { botRef: bot.id, projectId: project.entity.id };
  }, projectTitle);
  assert(seeded.botRef && seeded.projectId);

  const projectLink = page.locator('[data-bot-related-project="' + seeded.projectId + '"]');
  await projectLink.waitFor({ state: 'visible', timeout: 15000 });
  await projectLink.click();
  await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectTitle);
  await settleFrames();
  await shot('focused-project-detail');
  check('A Project opens from the focused Bot association pane without exposing a three-view sidebar');

  const taskGoal = 'Focused one-Bot TaskReceipt target';
  // 1.0.30's focused sidebar intentionally hides the legacy project list, so
  // its inline task form (which is mounted in that list) is not reachable.
  // Seed the WorkTask through the real workspace command, then open the task
  // page through the renderer controller and exercise every receipt action in
  // the visible UI. This is a 1.0.30 navigation constraint, not a receipt path.
  const createdTask = await page.evaluate(async ({ projectId, goal }) => {
    const scope = { spaceId: 'personal', scopeRevision: 1 };
    const state = await window.grokbot.unifiedWorkspaceState(scope);
    const bot = state.bots.find(item => item.name === 'Workspace UI BOT') || state.bots[0];
    const result = await window.grokbot.unifiedWorkspaceCommand({
      ...scope, operationId: 'focused-task-' + Date.now() + '-' + Math.random().toString(16).slice(2),
      action: 'createTask', goal, ownerBotRef: { type: 'BotInstanceRef', id: bot.id },
      primaryProjectId: projectId, acceptanceCriteria: 'Verify the task receipt strip in the shipped focused sidebar.'
    });
    if (!result.ok) throw new Error('task create failed: ' + JSON.stringify(result));
    return result.entity;
  }, { projectId: seeded.projectId, goal: taskGoal });
  assert(createdTask && createdTask.id);
  // Re-open the project through the same visible association link so the task
  // row is read from the updated detail, then enter the task through that row.
  await projectLink.click();
  await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectTitle);
  await page.locator('.ouw-related-entity-row').filter({ hasText: taskGoal }).click();
  await page.waitForFunction(goal => document.querySelector('[data-ouw-title]')?.textContent === goal, taskGoal);

  const unsealedReceipt = page.locator('.ouw-page:not([hidden]) .ouw-receipt-strip');
  await unsealedReceipt.waitFor();
  assert.equal(await unsealedReceipt.getAttribute('data-ouw-receipt-state'), 'unsealed');
  const unsealedSummary = await unsealedReceipt.locator('.ouw-receipt-badge').innerText();
  assert.match(unsealedSummary, /Not sealed/);
  assert.doesNotMatch(unsealedSummary, /complete|secure|authorized/i);
  const unsealedToggle = unsealedReceipt.locator('.ouw-receipt-toggle');
  await unsealedToggle.focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => {
    const toggle = document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-toggle');
    return toggle?.getAttribute('aria-expanded') === 'true' && document.activeElement === toggle;
  });
  assert.equal(await unsealedReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="sealed"]').count(), 0);
  assert.equal(await unsealedReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="current"]').count(), 1);
  assert.match(await unsealedReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="current"] .ouw-receipt-heading').innerText(), /not sealed/i);
  assert.match(await unsealedReceipt.locator('.ouw-receipt-unknown').innerText(), /Unknown domains/i);
  const unsealedCounts = await unsealedReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="current"] .ouw-receipt-counts').innerText();
  assert.match(unsealedCounts, /Not applicable/i);
  assert.doesNotMatch(unsealedCounts, /0 (?:reads|writes|approvals)/i);
  await shot('focused-task-receipt-unsealed-expanded');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => {
    const toggle = document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-toggle');
    return toggle?.getAttribute('aria-expanded') === 'false' && document.activeElement === toggle;
  });
  accept('RCPT01-strip', {
    taskId: createdTask.id, state: 'unsealed', collapsedSummary: unsealedSummary, expanded: true,
    sealedBlocks: 0, unknownDomainsVisible: true, focusAfterKeyboardToggle: 'toggle', sidebarMode: shell.navigationMode
  });
  check('An unsealed task receipt exposes a compact disclosure, expands in place with truthful current evidence, and keeps keyboard focus on its toggle');

  const requestsBeforeStart = localApiRequests.length;
  await page.locator('.ouw-composer-host').getByRole('button', { name: 'Start task', exact: true }).click();
  const requestDeadline = Date.now() + 20000;
  while (localApiRequests.length === requestsBeforeStart && Date.now() < requestDeadline) await page.waitForTimeout(50);
  assert.equal(localApiRequests.length, requestsBeforeStart + 1, 'one owned loopback request should start the fixture task');
  const held = heldApiResponses[heldApiResponses.length - 1];
  assert(held, 'the loopback completion response must be held until the task is running');
  held.release();
  const completedTaskDetail = await waitForPagePredicate(async taskId => {
    const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'WorkTask', id: taskId } });
    return detail.ok && detail.entity.status === 'awaiting_review' &&
      (detail.runs || []).some(run => run.status === 'done') &&
      detail.taskReceipt?.state === 'sealed' ? detail : false;
  }, String(createdTask.id), { timeout: 30000, message: 'Run settlement should await review and auto-seal its receipt' });
  assert.equal(completedTaskDetail.taskReceipt.sealed?.trigger, 'run_settled');
  const focusedCompletedRun = (completedTaskDetail.runs || []).find(run => run.status === 'done');
  assert(focusedCompletedRun && focusedCompletedRun.id, 'the focused run should settle with a recorded Run');
  assert.equal(focusedCompletedRun.contextBudget.mode, 'char-fallback');
  const focusedSyntheticContextUi = await captureSyntheticContextUi();
  const focusedContextUi = assertContextUiSurfaces(focusedSyntheticContextUi);
  report.contextUiFocused = { actual: { mode: focusedCompletedRun.contextBudget.mode,
    source: focusedCompletedRun.contextBudget.capabilitySource }, synthetic: focusedSyntheticContextUi };
  accept('CTX02-focused-run-budget-recovery', {
    actual: { mode: focusedCompletedRun.contextBudget.mode, source: focusedCompletedRun.contextBudget.capabilitySource },
    modes: focusedSyntheticContextUi.map(item => item.mode),
    terminal: focusedContextUi['terminal-recovery'], unknown: focusedContextUi['unknown-recovery']
  });
  check('The focused 1.0.30 shell records character fallback and renders budget/recovery surfaces without claiming automatic recovery');
  await shot('focused-run-context-budget-recovery-surfaces');
  await page.locator('.ouw-page:not([hidden])').getByRole('button', { name: 'View task', exact: true }).click();
  await page.waitForFunction(goal => document.querySelector('[data-ouw-title]')?.textContent === goal, taskGoal);
  await page.waitForFunction(() => document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-strip')?.dataset.ouwReceiptState === 'sealed');
  const sealedReceipt = page.locator('.ouw-page:not([hidden]) .ouw-receipt-strip');
  if (await sealedReceipt.locator('.ouw-receipt-toggle').getAttribute('aria-expanded') !== 'true') {
    await sealedReceipt.locator('.ouw-receipt-toggle').click();
  }
  await page.waitForFunction(() => document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-toggle')?.getAttribute('aria-expanded') === 'true');
  assert.equal(await sealedReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="sealed"]').count(), 1);
  assert.match(await sealedReceipt.locator('.ouw-receipt-badge').innerText(), /Sealed/);
  await assertReceiptRunCountsTruthful(sealedReceipt);
  await shot('focused-task-receipt-sealed-expanded');
  accept('RCPT02-unsealed-to-sealed', {
    taskId: createdTask.id, autoSealed: completedTaskDetail.taskReceipt.state,
    sealedReceiptId: completedTaskDetail.taskReceipt.sealed?.receiptId,
    currentDigest: completedTaskDetail.taskReceipt.current.watermark.evidenceSetDigest
  });

  await setReceiptInstrumentation('normal');
  await sealedReceipt.locator('.ouw-receipt-reseal').click();
  await page.waitForFunction(() => {
    const button = document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-reseal');
    return button && !button.disabled && /Seal receipt/.test(button.textContent);
  });
  const firstReseal = await receiptInstrumentationSnapshot();
  assert.equal(firstReseal.sealCalls, 1, 'one explicit seal command must be sent');
  assert(firstReseal.detailCalls >= 1, 'a successful seal must re-read WorkTask detail before reporting state');
  assert.equal(await sealedReceipt.getAttribute('data-ouw-receipt-state'), 'sealed');
  accept('RCPT03-reseal-reread', { sealCalls: firstReseal.sealCalls, detailCalls: firstReseal.detailCalls, state: 'sealed' });

  await page.locator('.ouw-task-actions').getByRole('button', { name: 'Edit task', exact: true }).click();
  const receiptEditForm = page.locator('.ouw-page:not([hidden]) .ouw-inline-form').filter({ hasText: 'Edit task' }).first();
  await receiptEditForm.waitFor();
  await receiptEditForm.locator('textarea').nth(1).fill('Focused receipt stale fixture: acceptance criteria changed after sealing.');
  await receiptEditForm.getByRole('button', { name: 'Save task', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-strip')?.dataset.ouwReceiptState === 'stale');
  const staleReceipt = page.locator('.ouw-page:not([hidden]) .ouw-receipt-strip');
  assert.equal(await staleReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="sealed"]').count(), 1,
    'stale receipts retain the previously sealed aggregate');
  assert.match(await staleReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="current"]').innerText(), /not sealed/i);
  assert.match(await staleReceipt.locator('.ouw-receipt-badge').innerText(), /Reseal needed/);
  await assertReceiptRunCountsTruthful(staleReceipt);
  await shot('focused-task-receipt-stale');

  await setReceiptInstrumentation('stale');
  await staleReceipt.locator('.ouw-receipt-reseal').click();
  await page.waitForFunction(() => document.querySelector('.ouw-receipt-alert')?.textContent.includes('simulated stale seal outcome'));
  const knownStale = await receiptInstrumentationSnapshot();
  assert.equal(knownStale.sealCalls, 1);
  assert(knownStale.detailCalls >= 1, 'known stale must re-read WorkTask detail before showing the message');
  assert.equal(await staleReceipt.getAttribute('data-ouw-receipt-state'), 'stale');

  await setReceiptInstrumentation('normal');
  await staleReceipt.locator('.ouw-receipt-reseal').click();
  await page.waitForFunction(() => document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-strip')?.dataset.ouwReceiptState === 'sealed');
  const staleReseal = await receiptInstrumentationSnapshot();
  assert.equal(staleReseal.sealCalls, 1);
  assert(staleReseal.detailCalls >= 1);

  await setReceiptInstrumentation('conflict');
  await page.locator('.ouw-page:not([hidden]) .ouw-receipt-reseal').click();
  await page.waitForFunction(() => document.querySelector('.ouw-receipt-alert')?.textContent.includes('simulated conflict seal outcome'));
  const knownConflict = await receiptInstrumentationSnapshot();
  assert.equal(knownConflict.sealCalls, 1);
  assert(knownConflict.detailCalls >= 1, 'known conflict must re-read WorkTask detail before showing the message');
  assert.equal(await page.locator('.ouw-page:not([hidden]) .ouw-receipt-strip').getAttribute('data-ouw-receipt-state'), 'sealed');

  await setReceiptInstrumentation('unknown');
  await page.locator('.ouw-page:not([hidden]) .ouw-receipt-reseal').click();
  await page.waitForFunction(() => {
    const button = document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-reseal');
    return button && /Reload state/.test(button.textContent);
  });
  await page.waitForFunction(() => document.activeElement?.dataset?.ouwReceiptFocus === 'reseal');
  await page.waitForTimeout(350);
  const unknownSeal = await receiptInstrumentationSnapshot();
  assert.equal(unknownSeal.sealCalls, 1, 'an unknown seal outcome must not be retried automatically');
  assert(unknownSeal.detailCalls >= 1, 'an unknown seal outcome must re-read WorkTask detail');
  assert.match(await page.locator('.ouw-receipt-alert').innerText(), /unknown/i);
  await assertReceiptRunCountsTruthful(page.locator('.ouw-page:not([hidden]) .ouw-receipt-strip'));
  await shot('focused-task-receipt-unknown');

  await projectLink.click();
  await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectTitle);
  await page.locator('.ouw-related-entity-row').filter({ hasText: taskGoal })
    .filter({ hasText: 'Awaiting review' }).click();
  await page.waitForFunction(goal => document.querySelector('[data-ouw-title]')?.textContent === goal, taskGoal);
  await page.waitForFunction(() => {
    const button = document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-reseal');
    return button && /Reload state/.test(button.textContent);
  });
  const rebuiltUnknownSeal = await receiptInstrumentationSnapshot();
  assert.equal(rebuiltUnknownSeal.sealCalls, 1, 'DOM rebuild must not repeat an unknown seal command');
  await page.locator('.ouw-page:not([hidden]) .ouw-receipt-toggle').click();
  await page.waitForFunction(() => {
    const toggle = document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-toggle');
    return toggle?.getAttribute('aria-expanded') === 'false' && document.activeElement === toggle;
  });
  await page.locator('.ouw-page:not([hidden]) .ouw-receipt-toggle').click();
  await page.waitForFunction(() => document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-toggle')?.getAttribute('aria-expanded') === 'true');
  accept('RCPT04-stale', { staleAfter: 'updateTask acceptance criteria', sealedBlockRetained: true, currentMarkedUnsealed: true });
  accept('RCPT05-unknown', { sealCalls: unknownSeal.sealCalls, detailCalls: unknownSeal.detailCalls, lockAfterRebuild: true, rebuiltSealCalls: rebuiltUnknownSeal.sealCalls });
  accept('RCPT06-focus', { toggleFocusAfterKeyboardExpansion: true, resealFocusAfterUnknown: true, focusPreservedAfterRebuild: true });
  accept('RCPT07-known-errors', { stale: knownStale, conflict: knownConflict, detailRereadBeforeMessage: true });
  check('Task receipt UI preserves unsealed, sealed, stale, known-error reload, reseal, unknown-lock, and focus semantics in the focused one-Bot sidebar');

  assert.equal(await restoreReceiptInstrumentation(), true);
  await page.locator('.ouw-page:not([hidden]) .ouw-receipt-reseal').click();
  await page.waitForFunction(() => {
    const button = document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-reseal');
    return button && /Seal receipt/.test(button.textContent) && !document.querySelector('.ouw-receipt-alert');
  });
  assert.match(await page.locator('.ouw-receipt-notice').innerText(), /reloaded/i);
  await shot('focused-task-receipt-reloaded');
  const resolvedTaskReceipt = await page.evaluate(async taskId => window.grokbot.unifiedWorkspaceDetail({
    spaceId: 'personal', scopeRevision: 1, ref: { type: 'WorkTask', id: taskId }
  }), String(createdTask.id));
  assert.equal(resolvedTaskReceipt.taskReceipt.state, 'sealed');
  report.taskReceipt = {
    initialState: 'unsealed', autoSealedState: completedTaskDetail.taskReceipt.state,
    autoSealTrigger: completedTaskDetail.taskReceipt.sealed?.trigger, firstReseal, staleReseal,
    knownStale, knownConflict, unknownSeal, rebuiltUnknownSeal,
    finalState: resolvedTaskReceipt.taskReceipt.state,
    finalReceiptId: resolvedTaskReceipt.taskReceipt.sealed?.receiptId
  };
  assert.deepEqual(report.pageErrors, []);
  assert.deepEqual(report.requests, []);
  report.ok = true;
}

function captureProcessOutput(processHandle) {
  processHandle.stdout?.on('data', chunk => {
    report.electronStdout = (report.electronStdout || '') + chunk.toString();
    writeReport();
  });
  processHandle.stderr?.on('data', chunk => {
    report.electronStderr = (report.electronStderr || '') + chunk.toString();
    writeReport();
  });
}

async function launchOwnedApp() {
  require('./consolidation-candidate-helper').assertOfficeRegressionLaunch(selectedApp,evidence,root,process.env.OPENBOT_UNIFIED_UI_APP);
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 45000 });
  processExit = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
  captureProcessOutput(app.process());
  page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) report.requests.push(request.url()); });
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(1440, 940); window.show(); });
  await page.locator('#chat-input').waitFor();
  await page.waitForFunction(() => !document.querySelector('#set-theme').disabled);
  await app.evaluate(({ dialog }) => {
    const original = dialog.showMessageBox.bind(dialog);
    globalThis.__ouwExitDialogRecords = [];
    dialog.showMessageBox = async (...args) => {
      const options = args.find(value => value && typeof value === 'object' && typeof value.title === 'string');
      if (options && /暂未退出|归档未完成/.test(options.title)) {
        const record = { title: options.title, message: options.message || '', detail: options.detail || '' };
        globalThis.__ouwExitDialogRecords.push(record);
        console.error('OUW_EXIT_DIALOG ' + JSON.stringify(record));
        return { response: 0 };
      }
      return original(...args);
    };
  });
  return page;
}

async function closeAndWaitForArchive() {
  if (!app) return null;
  const closingApp = app;
  try {
    const proof = await gracefulClose(closingApp, evidence, { timeoutMs: 45000 });
    (report.closeProofs ||= []).push(proof);
  } catch (error) {
    if (error.quitProof) (report.closeProofs ||= []).push(error.quitProof);
    throw error;
  }
  const exit = await Promise.race([processExit || Promise.resolve(null), new Promise(resolve => setTimeout(() => resolve(null), 5000))]);
  report.exits = report.exits || [];
  report.exits.push(exit);
  if (!exit || exit.code !== 0 || exit.signal !== null) throw new Error('Electron did not exit normally: ' + JSON.stringify(exit));
  app = null;
  const pending = await waitForProfileArchive({ home: profile, timeoutMs: 60000 });
  report.archives = report.archives || [];
  report.archives.push(pending);
  const marker = JSON.parse(fs.readFileSync(path.join(profile, '.unified-workspace-profile.json'), 'utf8'));
  if (!marker.lastPostUpgradeArchive) throw new Error('Profile archive marker was not written after normal exit.');
  report.archivePaths = report.archivePaths || [];
  report.archivePaths.push(marker.lastPostUpgradeArchive);
  return marker.lastPostUpgradeArchive;
}

(async () => {
  try {
    apiServer = http.createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(body); } catch (error) { parsed = null; }
        localApiRequests.push({ method: request.method, path: request.url, model: parsed && parsed.model, stream: parsed && parsed.stream });
        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        response.write('data: ' + JSON.stringify({ choices: [{ delta: { content: deterministicReply } }] }) + '\n\n');
        localApiOutputChunks += 1;
        let released = false;
        heldApiResponses.push({ release() {
          if (released || response.destroyed) return;
          released = true;
          response.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n');
          localApiOutputChunks += 1;
          response.write('data: [DONE]\n\n');
          localApiOutputChunks += 1;
          response.end();
        }, response });
      });
    });
    await new Promise((resolve, reject) => { apiServer.once('error', reject); apiServer.listen(0, '127.0.0.1', resolve); });
    apiOrigin = 'http://127.0.0.1:' + apiServer.address().port;
    fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({ apiKey: 'owned-loopback-key', baseUrl: apiOrigin + '/v1', model: 'owned-loopback-model', profiles: [], activeProfileId: '' }) + '\n', { mode: 0o600 });
    await launchOwnedApp();
    report.identity = await app.evaluate(({ app, BrowserWindow }) => ({
      appPath: app.getAppPath(), userData: app.getPath('userData'), packaged: app.isPackaged,
      version: app.getVersion(), pid: process.pid, executable: process.execPath, userHome:process.env.HOME,
      windowCount: BrowserWindow.getAllWindows().length
    }));
    assert.equal(report.identity.userData, profile, 'the tested process must use its isolated profile');
    assert.equal(report.identity.userHome,userHome,'the tested process must use its isolated HOME');
    assert.equal(report.identity.packaged, Boolean(executable), 'the tested process must match the selected source/package mode');
    const runtimeInfo = await page.evaluate(() => window.grokbot.info());
    report.runtimeInfo = runtimeInfo;
    assert.equal(runtimeInfo.runtime.build.sourceSha256, sourceStart.sourceSha256,
      'runtime source fingerprint must match the source checkout used by this UI test');
    if (executable) {
      assert.equal(fs.realpathSync(report.identity.executable), fs.realpathSync(executable), 'the selected packaged executable must actually run');
    }
    report.uiMode = fullViews ? 'legacy-three-view-opt-in' : 'focused-one-bot';
    if (!fullViews) {
      await runFocusedTaskReceiptAcceptance();
      return;
    }
    await expectView('bots');
    report.appearance = await page.evaluate(async () => ({
      preference: await window.grokbot.getAppearance(),
      darkMedia: window.matchMedia('(prefers-color-scheme: dark)').matches,
      appBackground: getComputedStyle(document.querySelector('#app')).backgroundColor,
      sidebarBackground: getComputedStyle(document.querySelector('#sidebar')).backgroundColor
    }));

    const chatDraft = 'Native chat draft retained while browsing workspace';
    const nativeChatDraft = Array.from({ length: 12 }, (_, index) => chatDraft + ' line ' + index).join('\n');
    await page.locator('#chat-input').fill(nativeChatDraft);
    await page.locator('#chat-input').evaluate(node => {
      node.setSelectionRange(5, 17);
      node.scrollTop = Math.min(24, Math.max(0, node.scrollHeight - node.clientHeight));
    });
    const nativeInputState = await page.locator('#chat-input').evaluate(node => ({ start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop }));
    const switcherTabs = page.locator('.ouw-switcher-tab');
    assert.equal(await switcherTabs.count(), 3);
    const switcherAccessibleNames = await switcherTabs.evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label') || node.textContent.trim()));
    assert.deepEqual(switcherAccessibleNames, ['BOTs', 'Sessions', 'Files']);
    for (const accessibleName of ['BOTs', 'Sessions', 'Files']) {
      assert.equal(await switcherTabs.filter({ hasText: accessibleName }).count(), 1,
        'each workspace tab must expose an accessible name: ' + accessibleName);
    }
    await page.locator('.ouw-switcher-tab[data-ouw-view="bots"]').focus();
    await page.keyboard.press('ArrowRight');
    await expectView('projects');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.ouwView), 'projects');
    await shot('projects-keyboard-focus');
    await page.keyboard.press('End');
    await expectView('files');
    await page.keyboard.press('Home');
    await expectView('bots');
    const tabLabels = await switcherTabs.allTextContents();
    assert.deepEqual(tabLabels, ['BOTs', 'Sessions', 'Files']);
    check('Workspace view tabs expose accessible names and keyboard arrow/Home/End navigation');
    accept('NAV06-keyboard', { path: 'bots → sessions (ArrowRight) → files (End) → bots (Home)', focusScreenshot: 'projects-keyboard-focus.png', activeTab: 'bots', tabLabels, accessibleNames: ['BOTs', 'Sessions', 'Files'], voiceOverSession: false });
    assert.equal(await page.locator('#bot-list .bot-item').count(), 2);
    assert.equal(await page.locator('#bot-list').isVisible(), true);
    assert.equal(await page.locator('.ouw-switcher-tab[data-ouw-view="bots"]').getAttribute('aria-selected'), 'true');
    const nativeBotIds = await page.locator('#bot-list .bot-item').evaluateAll(nodes => nodes.map(node => node.dataset.id));
    assert.deepEqual(nativeBotIds, bots.map(item => item.id));
    await shot('bots-native-projection');
    check('BOT view retains the original native BOT projection and chat composer');
    await page.locator('#bot-list .bot-item[data-id="unified-ui-bot-secondary"] .bot-select').click();
    await page.waitForFunction(() => document.querySelector('#bot-list .bot-item.active')?.dataset.id === 'unified-ui-bot-secondary');
    assert.equal(await page.locator('#chat-view').isVisible(), true);
    assert.equal(await page.locator('#chat-input').inputValue(), '', 'BOT Two starts with its own independent chat draft');
    const secondaryChatDraft = 'Independent legacy chat draft for BOT Two';
    await page.locator('#chat-input').fill(secondaryChatDraft);
    await page.locator('#bot-list .bot-item[data-id="unified-ui-bot"] .bot-select').click();
    await page.waitForFunction(() => document.querySelector('#bot-list .bot-item.active')?.dataset.id === 'unified-ui-bot');
    assert.equal(await page.locator('#chat-input').inputValue(), nativeChatDraft, 'returning to BOT One restores its saved draft');
    await page.locator('#bot-list .bot-item[data-id="unified-ui-bot-secondary"] .bot-select').click();
    await page.waitForFunction(() => document.querySelector('#bot-list .bot-item.active')?.dataset.id === 'unified-ui-bot-secondary');
    assert.equal(await page.locator('#chat-input').inputValue(), secondaryChatDraft, 'returning to BOT Two restores its separate draft');
    await page.locator('#bot-list .bot-item[data-id="unified-ui-bot"] .bot-select').click();
    await page.waitForFunction(() => document.querySelector('#bot-list .bot-item.active')?.dataset.id === 'unified-ui-bot');
    assert.equal(await page.locator('#chat-input').inputValue(), nativeChatDraft);
    await page.locator('#chat-input').evaluate((node, state) => { node.setSelectionRange(state.start, state.end); node.scrollTop = state.scrollTop; }, nativeInputState);
    accept('NAV05-dual-bot', { nativeBotIds, activeBotAfterRoundTrip: await page.locator('#bot-list .bot-item.active').getAttribute('data-id'), drafts: { botOne: nativeChatDraft, botTwo: secondaryChatDraft } });
    check('Original native BOT projection switches between both BOT identities while retaining their independent drafts');

    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
    await expectView('projects');
    await settleFrames();
    assert.equal(await page.locator('#bot-list').isVisible(), false);
    assert.equal(await page.locator('#chat-view').isVisible(), true);
    assert.equal(await page.locator('#chat-input').inputValue(), nativeChatDraft);
    assert.deepEqual(await page.locator('#chat-input').evaluate(node => ({ start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop })), nativeInputState);
    await shot('projects-empty');
    check('Project navigation changes only the sidebar and preserves the legacy chat draft');

    await page.locator('.ouw-list-heading-row .ouw-small-action').filter({ hasText: 'Project +' }).click();
    const createForm = page.locator('.ouw-inline-form');
    await createForm.locator('input').first().fill(projectTitle);
    await createForm.locator('textarea').first().fill('Created through the UI against the isolated local workspace service.');
    await createForm.locator('.ouw-primary-action').click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectTitle);
    assert.equal(await page.locator('#chat-view').isVisible(), false);
    assert.equal(await page.locator('#chat-input').inputValue(), nativeChatDraft);
    const englishProjectMeta = await page.locator('.ouw-page:not([hidden]) .ouw-entity-meta').innerText();
    assert.match(englishProjectMeta, /Project/);
    assert.match(englishProjectMeta, /Active/i);
    const createdProjectId = await page.evaluate(async title => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      const project = state.ok && state.projects.find(item => item.name === title);
      return project && project.id || '';
    }, projectTitle);
    assert(createdProjectId, 'the created project should be present in the workspace sidebar');
    const selectedProjectCard = page.locator('.ouw-project-group[data-ouw-project-id="' + createdProjectId + '"]');
    await selectedProjectCard.waitFor({ state: 'visible' });
    assert.equal(await selectedProjectCard.getByRole('button', { name: 'New task', exact: true }).count(), 0,
      'the open project detail should keep the contextual Create task action without a duplicate sidebar action');
    const projectTaskSection = page.locator('.ouw-page:not([hidden]) [data-ouw-project-section="tasks"]');
    assert.equal(await projectTaskSection.getByRole('button', { name: 'Create task', exact: true }).count(), 1,
      'the open project detail should retain one contextual Create task action');
    await shot('project-detail');
    check('Project form creates a real local record and opens its details without replacing the legacy composer');

    const owningBotForm = page.locator('.ouw-page:not([hidden]) .ouw-detail-section').filter({ hasText: 'Add owning BOT' }).locator('.ouw-inline-form').first();
    await owningBotForm.locator('select').selectOption({ label: 'Workspace UI BOT' });
    await owningBotForm.getByRole('button', { name: 'Associate', exact: true }).click();
    await waitForPagePredicate(async title => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      const project = state.projects.find(item => item.name === title);
      if (!project) return false;
      const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'Project', id: project.id } });
      return detail.ok && detail.relations.some(relation => !relation.endedAt && relation.predicate === 'bot_owns_project' && relation.subjectRef.type === 'BotInstanceRef');
    }, projectTitle, { timeout: 15000 });
    const owningBotId = await page.evaluate(async title => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      const project = state.projects.find(item => item.name === title);
      const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'Project', id: project.id } });
      return detail.relations.find(relation => !relation.endedAt && relation.predicate === 'bot_owns_project')?.subjectRef?.id || '';
    }, projectTitle);
    await page.locator('.ouw-page:not([hidden]) .ouw-relation-row').filter({ hasText: 'Owns project' }).locator('.ouw-relation-link').click();
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === 'Workspace UI BOT');
    await revealBotManagement();
    await page.locator('.ouw-page:not([hidden]) .ouw-relation-row').filter({ hasText: 'Owns project' }).locator('.ouw-relation-link').click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectTitle);
    assert(owningBotId);
    accept('REL01-project-bot-bidirectional', { botId: owningBotId, projectTitle, paths: ['Project → BOT', 'BOT → Project'] });
    await page.locator('.ouw-back-button').click();
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === 'Workspace UI BOT');
    await page.locator('.ouw-back-button').click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectTitle);

    const taskGoal = 'UI-verified deliverable association target';
    await page.getByRole('button', { name: 'Create task', exact: true }).click();
    const taskForm = page.locator('[data-ouw-list] .ouw-inline-form');
    await taskForm.locator('textarea').nth(0).fill(taskGoal);
    await taskForm.locator('select').selectOption({ index: 0 });
    await taskForm.locator('textarea').nth(1).fill('Attach only a file selected from the verified preview.');
    await taskForm.getByRole('button', { name: 'Create task', exact: true }).click();
    await page.waitForFunction(goal => document.querySelector('[data-ouw-title]')?.textContent === goal, taskGoal);
    const createdTask = await page.evaluate(async goal => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.ok && state.tasks.find(item => item.goal === goal) || null;
    }, taskGoal);
    assert(createdTask && createdTask.id, 'the task should be created through the real UI and visible in the current workspace state');
    assert.equal(await selectedProjectCard.getByRole('button', { name: 'New task', exact: true }).count(), 1,
      'sidebar task creation should remain available when the workspace is showing a task rather than the project detail');
    report.taskId = createdTask.id;
    await shot('task-detail');
    check('Project details expose a real create-task path with the selected owner BOT and acceptance criteria');
    const unsealedReceipt = page.locator('.ouw-page:not([hidden]) .ouw-receipt-strip');
    await unsealedReceipt.waitFor();
    assert.equal(await unsealedReceipt.getAttribute('data-ouw-receipt-state'), 'unsealed');
    const unsealedSummary = await unsealedReceipt.locator('.ouw-receipt-badge').innerText();
    assert.match(unsealedSummary, /Not sealed/);
    assert.doesNotMatch(unsealedSummary, /complete|secure|authorized/i);
    const unsealedToggle = unsealedReceipt.locator('.ouw-receipt-toggle');
    await unsealedToggle.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const toggle = document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-toggle');
      return toggle?.getAttribute('aria-expanded') === 'true' && document.activeElement === toggle;
    });
    assert.equal(await unsealedReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="sealed"]').count(), 0);
    assert.equal(await unsealedReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="current"]').count(), 1);
    assert.match(await unsealedReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="current"] .ouw-receipt-heading').innerText(), /not sealed/i);
    assert.match(await unsealedReceipt.locator('.ouw-receipt-unknown').innerText(), /Unknown domains/i);
    const unsealedCounts = await unsealedReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="current"] .ouw-receipt-counts').innerText();
    assert.match(unsealedCounts, /Not applicable/i);
    assert.doesNotMatch(unsealedCounts, /0 (?:reads|writes|approvals)/i);
    await shot('task-receipt-unsealed-expanded');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const toggle = document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-toggle');
      return toggle?.getAttribute('aria-expanded') === 'false' && document.activeElement === toggle;
    });
    accept('RCPT01-strip', {
      taskId: createdTask.id,
      state: 'unsealed',
      collapsedSummary: unsealedSummary,
      expanded: true,
      sealedBlocks: 0,
      unknownDomainsVisible: true,
      focusAfterKeyboardToggle: 'toggle'
    });
    check('An unsealed task receipt exposes a compact disclosure, expands in place with truthful current evidence, and keeps keyboard focus on its toggle');
    const startTaskButtons = page.getByRole('button', { name: 'Start task', exact: true });
    assert.equal(await startTaskButtons.count(), 1, 'a task page must expose one Start task action in the composer');
    await page.locator('.ouw-composer-host').getByRole('button', { name: 'Start task', exact: true }).click();
    const modelRequestDeadline = Date.now() + 20000;
    while (!localApiRequests.length && Date.now() < modelRequestDeadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(localApiRequests.length, 1, 'the isolated task should dispatch exactly once to the owned loopback provider');
    assert.deepEqual({ method: localApiRequests[0].method, path: localApiRequests[0].path, model: localApiRequests[0].model, stream: localApiRequests[0].stream },
      { method: 'POST', path: '/v1/chat/completions', model: 'owned-loopback-model', stream: true });
    await waitForPagePredicate(async taskId => {
      const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'WorkTask', id: taskId } });
      return detail.ok && detail.entity.status === 'running' && (detail.runs || []).some(run => run.status === 'running');
    }, String(createdTask.id), { timeout: 20000 });
    const runningTask = await page.evaluate(async taskId => window.grokbot.unifiedWorkspaceDetail({
      spaceId: 'personal', scopeRevision: 1, ref: { type: 'WorkTask', id: taskId }
    }), String(createdTask.id));
    const runningRun = runningTask.runs.find(run => run.status === 'running');
    assert(runningRun && runningRun.id && runningRun.taskRef.id === createdTask.id);
    report.runId = runningRun.id;
    report.acceptance.push({ id: 'NAV02-running', evidence: { taskId: createdTask.id, taskStatus: runningTask.entity.status, runId: runningRun.id, runStatus: runningRun.status, deterministicFixture: 'owned local OpenAI-compatible loopback SSE; no vendor call' } });
    await revealThreadTechnical();
    await page.locator('.ouw-page:not([hidden]) .ouw-run-open').first().click();
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent.startsWith('Run '));
    const runningRunTitle = await page.locator('[data-ouw-title]').textContent();
    assert.match(await page.locator('.ouw-page:not([hidden]) .ouw-page-body').innerText(), /Run status: Running/);
    await page.locator('.ouw-switcher-tab[data-ouw-view="files"]').click();
    await expectView('files');
    assert.equal(await page.locator('[data-ouw-title]').textContent(), runningRunTitle);
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
    await expectView('projects');
    assert.equal(await page.locator('[data-ouw-title]').textContent(), runningRunTitle);
    accept('NAV02-running-switch', { runId: runningRun.id, status: runningRun.status, preservedCentralRef: 'Run:' + runningRun.id, views: ['files', 'projects'] });
    await page.locator('.ouw-back-button').click();
    await page.waitForFunction(goal => document.querySelector('[data-ouw-title]')?.textContent === goal, taskGoal);
    await page.locator('.ouw-project-title').filter({ hasText: 'Workspace UI verification project' }).click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectTitle);
    const unassignedTitle = 'UI unassigned thread owned by BOT two';
    const unassignedBotId = await page.evaluate(async () => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.bots.find(item => item.name === 'Workspace UI BOT Two')?.id || '';
    });
    assert(unassignedBotId, 'the unified workspace should expose the second BOT identity');
    const unassignedCreate = await page.evaluate(async ({ title, botId, operationId }) => window.grokbot.unifiedWorkspaceCommand({
      spaceId: 'personal', scopeRevision: 1, operationId, action: 'createThread',
      title, botRef: { type: 'BotInstanceRef', id: botId }
    }), { title: unassignedTitle, botId: unassignedBotId, operationId: 'ui-unassigned-' + process.pid + '-' + Date.now() });
    assert.equal(unassignedCreate.ok, true, 'the real service should create the legacy unassigned-thread fixture: ' + JSON.stringify(unassignedCreate));
    await page.locator('.ouw-thread-row').filter({ hasText: unassignedTitle }).click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, unassignedTitle);
    const unassignedRecord = await page.evaluate(async title => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.ok && state.threads.find(item => item.title === title) || null;
    }, unassignedTitle);
    assert(unassignedRecord && !unassignedRecord.primaryTaskId);
    assert.deepEqual(unassignedRecord.botRef, { type: 'BotInstanceRef', id: (await page.evaluate(async () => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.bots.find(item => item.name === 'Workspace UI BOT Two').id;
    })) });
    assert.match(await page.locator('[data-ouw-list]').innerText(), /Unassigned[\s\S]*UI unassigned thread owned by BOT two/);
    const readUnassignedNavigationState = () => page.evaluate(async ({ threadId, taskId }) => {
      const thread = await window.grokbot.unifiedWorkspaceDetail({
        spaceId: 'personal', scopeRevision: 1, ref: { type: 'Thread', id: threadId }
      });
      const task = await window.grokbot.unifiedWorkspaceDetail({
        spaceId: 'personal', scopeRevision: 1, ref: { type: 'WorkTask', id: taskId }
      });
      return {
        thread: thread.ok && thread.entity ? {
          id: String(thread.entity.id), title: thread.entity.title,
          botRef: thread.entity.botRef, primaryTaskId: thread.entity.primaryTaskId || null
        } : null,
        execution: task.ok && task.entity ? {
          id: String(task.entity.id), status: task.entity.status,
          ownerBotRef: task.entity.ownerBotRef,
          runs: (task.runs || []).map(run => ({ id: String(run.id), status: run.status })).sort((a, b) => a.id.localeCompare(b.id))
        } : null
      };
    }, { threadId: String(unassignedRecord.id), taskId: String(createdTask.id) });
    const unassignedNavigationBefore = await readUnassignedNavigationState();
    assert(unassignedNavigationBefore.thread && unassignedNavigationBefore.execution);
    assert.equal(unassignedNavigationBefore.thread.id, String(unassignedRecord.id));
    assert.equal(unassignedNavigationBefore.thread.primaryTaskId, null, 'the unassigned thread must not acquire a task while navigating');
    assert.deepEqual(unassignedNavigationBefore.thread.botRef, unassignedRecord.botRef);
    assert.equal(unassignedNavigationBefore.execution.status, 'running');
    assert(unassignedNavigationBefore.execution.runs.some(run => run.status === 'running'));
    const unassignedCentralPage = 'Thread:' + unassignedRecord.id;
    assert.equal(await page.locator('.ouw-page:not([hidden])').getAttribute('data-ouw-page'), unassignedCentralPage);
    const unassignedNavigationViews = ['bots', 'projects', 'files', 'projects'];
    for (const view of unassignedNavigationViews) {
      await page.locator('.ouw-switcher-tab[data-ouw-view="' + view + '"]').click();
      await expectView(view);
      await settleFrames();
      assert.equal(await page.locator('.ouw-page:not([hidden])').getAttribute('data-ouw-page'), unassignedCentralPage,
        'BOT / Projects / Files navigation must keep the same unassigned Thread selected');
      assert.deepEqual(await readUnassignedNavigationState(), unassignedNavigationBefore,
        'view navigation must not change unassigned-thread identity or task/run execution state');
      assert.equal(localApiRequests.length, 1, 'view navigation must not dispatch another model request');
    }
    accept('NAV02-unassigned-navigation', {
      threadId: unassignedRecord.id, botRef: unassignedRecord.botRef, projectId: null,
      centralPage: unassignedCentralPage, views: unassignedNavigationViews,
      executionUnchanged: unassignedNavigationBefore.execution, providerRequests: localApiRequests.length
    });
    report.acceptance.push({ id: 'NAV02-unassigned', evidence: { threadId: unassignedRecord.id, botRef: unassignedRecord.botRef, projectId: null, visibleSection: 'Unassigned' } });
    check('The unassigned-project thread keeps its BOT identity and does not dispatch or mutate task/run execution across BOT, Sessions, and Files views');
    heldApiResponses[0].release();
    await waitForPagePredicate(async taskId => {
      const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'WorkTask', id: taskId } });
      return detail.ok && detail.entity.status === 'awaiting_review' && (detail.runs || []).some(run => run.status === 'done');
    }, String(createdTask.id), { timeout: 20000 });
    await page.locator('.ouw-task-row').filter({ hasText: taskGoal }).click();
    await page.waitForFunction(goal => document.querySelector('[data-ouw-title]')?.textContent === goal, taskGoal);
    const completedTaskDetail = await page.evaluate(async taskId => window.grokbot.unifiedWorkspaceDetail({
      spaceId: 'personal', scopeRevision: 1, ref: { type: 'WorkTask', id: taskId }
    }), String(createdTask.id));
    const completedRun = completedTaskDetail.runs.find(run => run.id === runningRun.id);
    assert.equal(completedRun.status, 'done');
    assert.equal(completedRun.modelEvidence.requested, 'owned-loopback-model');
    assert.equal(completedRun.modelEvidence.resolved, 'owned-loopback-model');
    assert.equal(completedRun.modelEvidence.reported, null);
    assert(completedTaskDetail.contextSnapshots.some(snapshot => snapshot.items.some(item => item.inclusion === 'submitted')));
    report.modelEvidence = completedRun.modelEvidence;
    report.contextSnapshots = completedTaskDetail.contextSnapshots;
    assert.equal(completedTaskDetail.taskReceipt.state, 'sealed', 'Run settlement should leave a sealed receipt');
    await page.waitForFunction(() => document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-strip')?.dataset.ouwReceiptState === 'sealed');
    const sealedReceipt = page.locator('.ouw-page:not([hidden]) .ouw-receipt-strip');
    if (await sealedReceipt.locator('.ouw-receipt-toggle').getAttribute('aria-expanded') !== 'true') {
      await sealedReceipt.locator('.ouw-receipt-toggle').click();
    }
    await page.waitForFunction(() => document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-toggle')?.getAttribute('aria-expanded') === 'true');
    assert.equal(await sealedReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="sealed"]').count(), 1);
    assert.equal(await sealedReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="current"]').count(), 1);
    assert.match(await sealedReceipt.locator('.ouw-receipt-badge').innerText(), /Sealed/);
    assert.match(await sealedReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="current"] .ouw-receipt-heading').innerText(), /Current evidence/i);
    assert.equal(await sealedReceipt.locator('.ouw-receipt-run').count(), 1);
    const sealedCounts = await sealedReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="current"] .ouw-receipt-counts').innerText();
    assert.doesNotMatch(sealedCounts, /0 (?:reads|writes|approvals)/i);
    await assertReceiptRunCountsTruthful(sealedReceipt);
    await shot('task-receipt-sealed-expanded');

    await setReceiptInstrumentation('normal');
    const resealButton = sealedReceipt.locator('.ouw-receipt-reseal');
    await resealButton.click();
    await page.waitForFunction(() => {
      const button = document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-reseal');
      return button && !button.disabled && /Seal receipt/.test(button.textContent);
    });
    const firstReseal = await receiptInstrumentationSnapshot();
    assert.equal(firstReseal.sealCalls, 1, 'one explicit seal command must be sent');
    assert(firstReseal.detailCalls >= 1, 'a successful seal must re-read WorkTask detail before reporting state');
    assert.equal(await sealedReceipt.getAttribute('data-ouw-receipt-state'), 'sealed');

    await page.locator('.ouw-task-actions').getByRole('button', { name: 'Edit task', exact: true }).click();
    const receiptEditForm = page.locator('.ouw-page:not([hidden]) .ouw-inline-form').filter({ hasText: 'Edit task' }).first();
    await receiptEditForm.waitFor();
    await receiptEditForm.locator('textarea').nth(1).fill('Receipt stale fixture: acceptance criteria changed after sealing.');
    await receiptEditForm.getByRole('button', { name: 'Save task', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-strip')?.dataset.ouwReceiptState === 'stale');
    const staleReceipt = page.locator('.ouw-page:not([hidden]) .ouw-receipt-strip');
    assert.equal(await staleReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="sealed"]').count(), 1,
      'stale receipts retain the previously sealed aggregate');
    assert.match(await staleReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="current"]').innerText(), /not sealed/i);
    assert.match(await staleReceipt.locator('.ouw-receipt-badge').innerText(), /Reseal needed/);
    const staleCounts = await staleReceipt.locator('.ouw-receipt-block[data-ouw-receipt-block="current"] .ouw-receipt-counts').innerText();
    assert.doesNotMatch(staleCounts, /0 (?:reads|writes|approvals)/i);
    await assertReceiptRunCountsTruthful(staleReceipt);
    await setTestTheme('light');
    await shot('task-receipt-stale-light');
    await setTestTheme('dark');
    await shot('task-receipt-stale-dark');

    await setReceiptInstrumentation('stale');
    await staleReceipt.locator('.ouw-receipt-reseal').click();
    await page.waitForFunction(() => document.querySelector('.ouw-receipt-alert')?.textContent.includes('simulated stale seal outcome'));
    const knownStale = await receiptInstrumentationSnapshot();
    assert.equal(knownStale.sealCalls, 1);
    assert(knownStale.detailCalls >= 1, 'known stale must re-read WorkTask detail before showing the message');
    assert.equal(await staleReceipt.getAttribute('data-ouw-receipt-state'), 'stale');
    await shot('task-receipt-known-stale-dark');

    await setReceiptInstrumentation('normal');
    await staleReceipt.locator('.ouw-receipt-reseal').click();
    await page.waitForFunction(() => document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-strip')?.dataset.ouwReceiptState === 'sealed');
    const staleReseal = await receiptInstrumentationSnapshot();
    assert.equal(staleReseal.sealCalls, 1);
    assert(staleReseal.detailCalls >= 1);

    await setReceiptInstrumentation('conflict');
    await page.locator('.ouw-page:not([hidden]) .ouw-receipt-reseal').click();
    await page.waitForFunction(() => document.querySelector('.ouw-receipt-alert')?.textContent.includes('simulated conflict seal outcome'));
    const knownConflict = await receiptInstrumentationSnapshot();
    assert.equal(knownConflict.sealCalls, 1);
    assert(knownConflict.detailCalls >= 1, 'known conflict must re-read WorkTask detail before showing the message');
    assert.equal(await page.locator('.ouw-page:not([hidden]) .ouw-receipt-strip').getAttribute('data-ouw-receipt-state'), 'sealed');

    await setReceiptInstrumentation('unknown');
    await page.locator('.ouw-page:not([hidden]) .ouw-receipt-reseal').click();
    await page.waitForFunction(() => {
      const button = document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-reseal');
      return button && /Reload state/.test(button.textContent);
    });
    await page.waitForFunction(() => document.activeElement?.dataset?.ouwReceiptFocus === 'reseal');
    await page.waitForTimeout(350);
    const unknownSeal = await receiptInstrumentationSnapshot();
    assert.equal(unknownSeal.sealCalls, 1, 'an unknown seal outcome must not be retried automatically');
    assert(unknownSeal.detailCalls >= 1, 'an unknown seal outcome must re-read WorkTask detail');
    assert.match(await page.locator('.ouw-receipt-alert').innerText(), /unknown/i);
    await assertReceiptRunCountsTruthful(page.locator('.ouw-page:not([hidden]) .ouw-receipt-strip'));
    await shot('task-receipt-unknown-dark');
    await page.locator('.ouw-project-title').filter({ hasText: 'Workspace UI verification project' }).click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectTitle);
    await page.locator('.ouw-task-row').filter({ hasText: taskGoal }).click();
    await page.waitForFunction(goal => document.querySelector('[data-ouw-title]')?.textContent === goal, taskGoal);
    await page.waitForFunction(() => {
      const button = document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-reseal');
      return button && /Reload state/.test(button.textContent);
    });
    const rebuiltUnknownSeal = await receiptInstrumentationSnapshot();
    assert.equal(rebuiltUnknownSeal.sealCalls, 1, 'DOM rebuild must not repeat an unknown seal command');
    await page.locator('.ouw-page:not([hidden]) .ouw-receipt-toggle').click();
    await page.waitForFunction(() => {
      const toggle = document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-toggle');
      return toggle?.getAttribute('aria-expanded') === 'false' && document.activeElement === toggle;
    });
    await page.locator('.ouw-page:not([hidden]) .ouw-receipt-toggle').click();
    await page.waitForFunction(() => document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-toggle')?.getAttribute('aria-expanded') === 'true');

    assert.equal(await restoreReceiptInstrumentation(), true);
    await page.locator('.ouw-page:not([hidden]) .ouw-receipt-reseal').click();
    await page.waitForFunction(() => {
      const button = document.querySelector('.ouw-page:not([hidden]) .ouw-receipt-reseal');
      return button && /Seal receipt/.test(button.textContent) && !document.querySelector('.ouw-receipt-alert');
    });
    assert.match(await page.locator('.ouw-receipt-notice').innerText(), /reloaded/i);
    await shot('task-receipt-reloaded-dark');
    const resolvedTaskReceipt = await page.evaluate(async taskId => window.grokbot.unifiedWorkspaceDetail({
      spaceId: 'personal', scopeRevision: 1, ref: { type: 'WorkTask', id: taskId }
    }), String(createdTask.id));
    assert.equal(resolvedTaskReceipt.taskReceipt.state, 'sealed');
    report.taskReceipt = {
      initialState: 'unsealed',
      autoSealedState: completedTaskDetail.taskReceipt.state,
      autoSealTrigger: completedTaskDetail.taskReceipt.sealed?.trigger,
      firstReseal,
      staleReseal,
      knownStale,
      knownConflict,
      unknownSeal,
      rebuiltUnknownSeal,
      finalState: resolvedTaskReceipt.taskReceipt.state,
      finalReceiptId: resolvedTaskReceipt.taskReceipt.sealed?.receiptId
    };
    accept('RCPT02-unsealed-to-sealed', {
      taskId: createdTask.id,
      autoSealed: completedTaskDetail.taskReceipt.state,
      sealedReceiptId: completedTaskDetail.taskReceipt.sealed?.receiptId,
      currentDigest: completedTaskDetail.taskReceipt.current.watermark.evidenceSetDigest
    });
    accept('RCPT03-reseal-reread', { sealCalls: firstReseal.sealCalls, detailCalls: firstReseal.detailCalls, state: 'sealed' });
    accept('RCPT04-stale', { staleAfter: 'updateTask acceptance criteria', sealedBlockRetained: true, currentMarkedUnsealed: true, screenshots: ['task-receipt-stale-light.png', 'task-receipt-stale-dark.png'] });
    accept('RCPT05-unknown', { sealCalls: unknownSeal.sealCalls, detailCalls: unknownSeal.detailCalls, lockAfterRebuild: true, rebuiltSealCalls: rebuiltUnknownSeal.sealCalls });
    accept('RCPT06-focus', { toggleFocusAfterKeyboardExpansion: true, resealFocusAfterUnknown: true });
    accept('RCPT07-known-errors', { stale: knownStale, conflict: knownConflict, detailRereadBeforeMessage: true });
    check('Task receipt UI preserves unsealed, sealed, stale, known-error reload, reseal, unknown-lock, and focus semantics against the real service');
    await page.locator('.ouw-page:not([hidden]) .ouw-receipt-toggle').click();
    await revealThreadTechnical();
    await page.locator('.ouw-page:not([hidden]) .ouw-run-open').first().click();
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent.startsWith('Run '));
    const runEvidenceText = await page.locator('.ouw-page:not([hidden]) .ouw-run-evidence').innerText();
    assert.match(runEvidenceText, /Requested model: owned-loopback-model/);
    assert.match(runEvidenceText, /Resolved model: owned-loopback-model/);
    assert.match(runEvidenceText, /Executor-reported model: Executor did not report/);
    assert.match(await page.locator('.ouw-page:not([hidden]) .ouw-page-body').innerText(), /Resume unavailable/);
    assert.equal(completedRun.contextBudget.mode, 'char-fallback');
    const actualBudgetText = await page.locator('.ouw-page:not([hidden]) [data-ouw-run-budget]').innerText();
    assert.match(actualBudgetText, /Character fallback/);
    assert.match(actualBudgetText, /not compacted/);
    const syntheticContextUi = await captureSyntheticContextUi();
    const contextUi = assertContextUiSurfaces(syntheticContextUi);
    report.contextUi = { actualBudgetText, synthetic: syntheticContextUi };
    accept('CTX02-run-budget-recovery', {
      actual: { mode: completedRun.contextBudget.mode, text: actualBudgetText },
      modes: syntheticContextUi.map(item => item.mode),
      terminal: contextUi['terminal-recovery'],
      unknown: contextUi['unknown-recovery']
    });
    check('Run detail distinguishes token budget, character fallback, uncompressed and compacted states, and shows non-replay recovery cards for terminal and unknown overflow');
    await shot('run-context-budget-recovery-surfaces');
    const contextSnapshot = page.locator('.ouw-page:not([hidden]) .ouw-context-snapshot').first();
    await contextSnapshot.locator(':scope > summary').click();
    assert.match(await contextSnapshot.innerText(), /submitted/i);
    report.acceptance.push({ id: 'NAV02-completed', evidence: { taskId: createdTask.id, taskStatus: completedTaskDetail.entity.status, runId: completedRun.id, runStatus: completedRun.status } });
    report.acceptance.push({ id: 'MODEL01-source-run', evidence: { modelEvidence: completedRun.modelEvidence, providerRequests: localApiRequests.length } });
    report.acceptance.push({ id: 'CTX01-source-manifest', evidence: { snapshots: completedTaskDetail.contextSnapshots.length, inclusionStages: [...new Set(completedTaskDetail.contextSnapshots.flatMap(snapshot => snapshot.items.map(item => item.inclusion)))], executorInternalContext: completedTaskDetail.contextSnapshots[0]?.executorInternalContext } });
    check('Run detail keeps requested, resolved, and reported model evidence separate and displays the actual submitted-context manifest');
    await shot('run-completed-model-context');
    await page.locator('.ouw-back-button').click();
    await page.waitForFunction(goal => document.querySelector('[data-ouw-title]')?.textContent === goal, taskGoal);
    await page.locator('.ouw-project-title').filter({ hasText: 'Workspace UI verification project' }).click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectTitle);
    const projectEvidence = await page.evaluate(async title => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      const project = state.projects.find(item => item.name === title);
      const detail = project && await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'Project', id: project.id } });
      return { project, detail };
    }, projectTitle);
    assert(projectEvidence.project && projectEvidence.detail.ok);
    const projectRun = projectEvidence.detail.runs.find(run => run.id === completedRun.id);
    assert(projectRun, 'the project detail must include the actual run recorded for this project');
    assert.equal(projectRun.projectRef.id, projectEvidence.project.id, 'the project-run view must use the run’s immutable project identity');
    assert(projectEvidence.detail.relations.some(relation => !relation.endedAt && relation.predicate === 'bot_owns_project' && relation.subjectRef.id === createdTask.ownerBotRef.id));
    await shot('project-detail-engineering-evidence');
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
    await expectView('projects');
    const projectCard = page.locator('[data-ouw-project-id="' + projectEvidence.project.id + '"]');
    await page.waitForFunction(projectId => {
      const card = document.querySelector('[data-ouw-project-id="' + projectId + '"]');
      return card && card.querySelector('.ouw-project-member-avatar') && card.querySelector('.ouw-project-run-chip img')?.naturalWidth > 0;
    }, String(projectEvidence.project.id), { timeout: 15000 });
    const projectCardEvidence = await projectCard.evaluate(node => ({
      title: node.querySelector('.ouw-project-title')?.getAttribute('aria-label') || node.querySelector('.ouw-project-title')?.textContent,
      memberLabel: node.querySelector('.ouw-project-member-avatar')?.getAttribute('aria-label'),
      runLabel: node.querySelector('.ouw-project-run-chip')?.getAttribute('aria-label'),
      logo: node.querySelector('.ouw-project-run-chip img')?.getAttribute('src'),
      width: { client: node.clientWidth, scroll: node.scrollWidth }
    }));
    assert.match(projectCardEvidence.memberLabel, /Workspace UI BOT/);
    assert.match(projectCardEvidence.memberLabel, /Owning BOT/);
    assert.match(projectCardEvidence.runLabel, /legacy/);
    assert(projectCardEvidence.logo.endsWith('assets/agent-logos/legacy.svg'));
    assert(projectCardEvidence.width.scroll <= projectCardEvidence.width.client + 1);
    await page.setViewportSize({ width: 980, height: 720 });
    await settleFrames();
    const narrowProjectCard = await projectCard.evaluate(node => ({
      title: node.querySelector('.ouw-project-title')?.getAttribute('title'),
      client: node.clientWidth,
      scroll: node.scrollWidth,
      sidebar: { client: document.querySelector('#sidebar').clientWidth, scroll: document.querySelector('#sidebar').scrollWidth }
    }));
    assert.equal(narrowProjectCard.title, projectTitle, 'the full long project name remains available at narrow width');
    assert(narrowProjectCard.scroll <= narrowProjectCard.client + 1 && narrowProjectCard.sidebar.scroll <= narrowProjectCard.sidebar.client + 1);
    await shot('projects-engineering-980');
    accept('PROJ-engineering-traces', { projectId: projectEvidence.project.id, projectTitle, ownerBotRef: createdTask.ownerBotRef, runId: projectRun.id, adapterId: projectRun.adapterId, logo: projectCardEvidence.logo, memberLabel: projectCardEvidence.memberLabel, runLabel: projectCardEvidence.runLabel, width: narrowProjectCard });
    await projectCard.locator('.ouw-project-member-avatar').first().click();
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === 'Workspace UI BOT');
    await page.locator('.ouw-back-button').click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectTitle);
    await projectCard.locator('.ouw-project-run-chip').first().click();
    await page.waitForFunction(runId => document.querySelector('[data-ouw-title]')?.textContent === 'Run ' + runId, String(projectRun.id));
    assert.equal(await page.locator('.ouw-page:not([hidden]) .ouw-run-evidence').count(), 1, 'project run receipt opens its existing Run detail');
    await page.locator('.ouw-back-button').click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectTitle);
    await page.setViewportSize({ width: 1440, height: 940 });

    await page.locator('.ouw-switcher-tab[data-ouw-view="files"]').click();
    await expectView('files');
    assert.match(await page.locator('.ouw-empty-state').innerText(), /No authorized folders are bound yet/);
    await shot('files-empty');
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
    await expectView('projects');

    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, authorizedFolder);
    await page.getByRole('button', { name: 'Bind folder', exact: true }).click();
    await waitForPagePredicate(async () => {
      const result = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return result.ok && result.roots && result.roots.length > 0;
    });
    const workspaceState = await page.evaluate(() => window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 }));
    const rootBinding = workspaceState.roots.find(item => item.name === 'authorized-folder');
    assert(rootBinding, 'the native folder-binding flow should register the authorized fixture directory');
    await waitForPagePredicate(async rootId => {
      const result = await window.grokbot.unifiedWorkspaceIndexStatus({ spaceId: 'personal', rootId, scopeRevision: 1 });
      return result.ok && result.coverage && ['ready', 'partial'].includes(result.coverage.status) && result.coverage.contentCovered > 0;
    }, rootBinding.id, { timeout: 20000 });
    await page.locator('.ouw-switcher-tab[data-ouw-view="files"]').click();
    await expectView('files');
    await page.locator('.ouw-root-select').filter({ hasText: 'authorized-folder' }).click();
    const rootDetailsButton = page.getByRole('button', { name: /Open details for folder authorized-folder/ });
    await rootDetailsButton.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === 'authorized-folder');
    await page.locator('.ouw-page:not([hidden]) .ouw-relation-row').filter({ hasText: 'Project directory' }).locator('.ouw-relation-link').click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectTitle);
    await page.locator('.ouw-page:not([hidden]) .ouw-relation-row').filter({ hasText: 'Project directory' }).locator('.ouw-relation-link').click();
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === 'authorized-folder');
    const responsibleBotForm = page.locator('.ouw-page:not([hidden]) .ouw-detail-section').filter({ hasText: 'Add responsible BOT' }).locator('.ouw-inline-form').first();
    await responsibleBotForm.locator('select').selectOption({ label: 'Workspace UI BOT' });
    await responsibleBotForm.getByRole('button', { name: 'Associate', exact: true }).click();
    await waitForPagePredicate(async rootId => {
      const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'RootBinding', id: rootId } });
      return detail.ok && detail.relations.some(relation => !relation.endedAt && relation.predicate === 'bot_owns_root');
    }, rootBinding.id, { timeout: 15000 });
    await page.locator('.ouw-page:not([hidden]) .ouw-relation-row').filter({ hasText: 'Owns root' }).locator('.ouw-relation-link').click();
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === 'Workspace UI BOT');
    await revealBotManagement();
    await page.locator('.ouw-page:not([hidden]) .ouw-relation-row').filter({ hasText: 'Owns root' }).locator('.ouw-relation-link').click();
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === 'authorized-folder');
    for (const expectedTitle of ['Workspace UI BOT', 'authorized-folder', projectTitle, 'authorized-folder', projectTitle]) {
      await page.locator('.ouw-back-button').click();
      await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, expectedTitle);
    }
    accept('REL01-root-project-bot-bidirectional', { rootId: rootBinding.id, botId: owningBotId, paths: ['Root → Project → Root', 'Root → BOT → Root'] });
    await page.locator('.ouw-switcher-tab[data-ouw-view="files"]').click();
    await expectView('files');
    await page.locator('.ouw-root-select').filter({ hasText: 'authorized-folder' }).click();
    await page.evaluate(() => { window.__ouwSearchInputStart = performance.now(); });
    await page.locator('.ouw-search-input').fill('evidence.txt');
    await page.waitForFunction(query => {
      const results = document.querySelector('.ouw-search-results');
      return results && results.dataset.queryId && results.dataset.scopeRevision === '1' && results.dataset.searching === 'false' &&
        Array.from(results.querySelectorAll('.ouw-search-result')).some(node => node.textContent.includes(query));
    }, 'evidence.txt', { timeout: 20000 });
    report.searchLatencyMs = await page.evaluate(() => new Promise(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - window.__ouwSearchInputStart)));
    }));
    report.searchLatencyNote = 'Functional single-file fixture observation; standard/stress performance acceptance is measured by the dedicated UI benchmark.';
    const nameQueryMeta = await page.locator('.ouw-search-results').evaluate(node => ({ queryId: node.dataset.queryId, scopeRevision: node.dataset.scopeRevision, complete: node.dataset.complete }));
    assert(nameQueryMeta.queryId && nameQueryMeta.scopeRevision === '1' && nameQueryMeta.complete === 'true');

    await page.locator('.ouw-search-select').first().selectOption('content');
    await page.locator('.ouw-search-input').fill(searchMarker);
    await page.waitForFunction(marker => {
      const results = document.querySelector('.ouw-search-results');
      return results && results.dataset.queryId && results.dataset.scopeRevision === '1' && results.dataset.searching === 'false' &&
        Array.from(results.querySelectorAll('.ouw-search-result')).some(node => node.textContent.includes(marker));
    }, searchMarker, { timeout: 20000 });
    const searchBeforeStableReindex = await page.locator('.ouw-search-results').evaluate(node => ({
      queryId: node.dataset.queryId,
      complete: node.dataset.complete,
      resultText: Array.from(node.querySelectorAll('.ouw-search-result')).map(item => item.innerText),
      status: (node.querySelector('.ouw-search-status')?.innerText || '').replace(/ · \d{4}\/\d{1,2}\/\d{1,2} \d{1,2}:\d{2}:\d{2}$/, '')
    }));
    const progressControlChecks = [];
    for (const focusedControl of ['select', 'input']) {
      await page.evaluate(({ rootId, focusedControl }) => {
        const select = document.querySelector('.ouw-search-select[aria-label="Search type"]');
        const input = document.querySelector('.ouw-search-input');
        const results = document.querySelector('.ouw-search-results');
        input.setSelectionRange(2, 6);
        const focused = focusedControl === 'select' ? select : input;
        focused.focus({ preventScroll: true });
        const state = window.__ouwProgressControlCheck = { select, input, results, focused, count: 0,
          queryId: results.dataset.queryId, query: input.value, selection: [input.selectionStart, input.selectionEnd],
          scrollTop: document.querySelector('#ouw-list-panel').scrollTop };
        state.unsubscribe = window.grokbot.onUnifiedWorkspaceChanged(event => {
          if (event?.fileEvent?.rootId === rootId && event.fileEvent.testControlBurst === focusedControl) state.count++;
        });
      }, { rootId: rootBinding.id, focusedControl });
      // A deterministic IPC fixture matching the worker's flat progress shape.
      // The full benchmark separately exercises real 100k-file worker scans.
      await app.evaluate(({ BrowserWindow }, { rootId, focusedControl }) => {
        for (let count = 0; count < 2000; count++) {
          for (const window of BrowserWindow.getAllWindows()) window.webContents.send('unified-workspace:changed', {
            spaceId: 'personal', source: 'files', fileEvent: { type: 'progress', rootId,
              changed: false, discovered: count, contentCovered: count, testControlBurst: focusedControl }
          });
        }
      }, { rootId: rootBinding.id, focusedControl });
      await page.waitForFunction(() => window.__ouwProgressControlCheck.count === 2000);
      const controls = await page.evaluate(() => {
        const state = window.__ouwProgressControlCheck;
        state.unsubscribe();
        const result = { events: state.count, sameSelect: state.select === document.querySelector('.ouw-search-select[aria-label="Search type"]'),
          sameInput: state.input === document.querySelector('.ouw-search-input'), sameResults: state.results === document.querySelector('.ouw-search-results'),
          focusPreserved: document.activeElement === state.focused, queryPreserved: state.input.value === state.query,
          queryIdPreserved: state.results.dataset.queryId === state.queryId,
          selectionPreserved: state.input.selectionStart === state.selection[0] && state.input.selectionEnd === state.selection[1],
          scrollPreserved: document.querySelector('#ouw-list-panel').scrollTop === state.scrollTop };
        delete window.__ouwProgressControlCheck;
        return result;
      });
      assert.equal(controls.events, 2000);
      for (const [key, value] of Object.entries(controls)) if (key !== 'events') assert.equal(value, true, focusedControl + ': ' + key);
      progressControlChecks.push({ focusedControl, ...controls });
    }
    accept('SEARCH-progress-retains-mounted-controls', { evidenceType: 'deterministic-ipc-fixture-in-real-dom', progressControlChecks });
    const stableReindex = await page.evaluate(async rootId => {
      const events = [];
      let resolveIndexed;
      const indexedEvent = new Promise(resolve => { resolveIndexed = resolve; });
      const unsubscribe = window.grokbot.onUnifiedWorkspaceChanged(event => {
        if (event && event.source === 'files' && event.fileEvent && String(event.fileEvent.rootId) === String(rootId)) {
          events.push({ type: event.fileEvent.type, changed: event.fileEvent.changed, scanning: event.fileEvent.coverage?.scanning, indexRevision: event.fileEvent.coverage?.indexRevision, updatedAt: event.fileEvent.coverage?.updatedAt });
          if (event.fileEvent.type === 'indexed') resolveIndexed(event.fileEvent);
        }
      });
      let result;
      try {
        result = await window.grokbot.unifiedWorkspaceReindex({ spaceId: 'personal', rootId, scopeRevision: 1 });
        const fileEvent = await Promise.race([
          indexedEvent,
          new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for the actual index completion event')), 20000))
        ]);
        return { result: { ok: result.ok, scopeRevision: result.scopeRevision, coverage: result.coverage }, fileEvent, events };
      } finally { unsubscribe(); }
    }, rootBinding.id);
    assert.equal(stableReindex.result.ok, true);
    assert.equal(stableReindex.fileEvent.type, 'indexed');
    assert.equal(stableReindex.fileEvent.changed, false, 'a same-content scan must report no searchable changes');
    await settleFrames();
    const searchAfterStableReindex = await page.locator('.ouw-search-results').evaluate(node => ({
      queryId: node.dataset.queryId,
      complete: node.dataset.complete,
      resultText: Array.from(node.querySelectorAll('.ouw-search-result')).map(item => item.innerText),
      status: (node.querySelector('.ouw-search-status')?.innerText || '').replace(/ · \d{4}\/\d{1,2}\/\d{1,2} \d{1,2}:\d{2}:\d{2}$/, '')
    }));
    assert.deepEqual(searchAfterStableReindex, searchBeforeStableReindex, 'progress and indexed.changed=false must preserve the active query, hits, and status');
    accept('SEARCH-no-change-reindex-retains-query', { rootId: rootBinding.id, fileEvents: stableReindex.events, queryId: searchBeforeStableReindex.queryId, hitCount: searchBeforeStableReindex.resultText.length });
    await page.locator('.ouw-search-result').filter({ hasText: 'evidence.txt' }).click();
    await page.waitForFunction(marker => document.querySelector('.ouw-file-content')?.textContent.includes(marker), searchMarker);
    const preview = await page.locator('.ouw-file-content').innerText();
    assert(preview.includes('<script>globalThis.__notExecuted = true</script>'));
    assert.equal(await page.locator('.ouw-file-content script').count(), 0);
    assert.equal(await page.locator('.ouw-source-note').filter({ hasText: 'user-confirmed deliverable association' }).count(), 1);
    await shot('file-search-preview');
    check('File search and revision-checked preview use the actual file service and render source strictly as text');
    assert.equal(await page.getByRole('button', { name: 'Confirm deliverable association', exact: true }).isVisible(), false);
    await page.locator('.ouw-file-deliverable summary').click();
    assert.equal(await page.getByRole('button', { name: 'Confirm deliverable association', exact: true }).isDisabled(), true);
    await page.locator('.ouw-page:not([hidden]) .ouw-field select').selectOption(String(createdTask.id));
    await page.getByRole('button', { name: 'Confirm deliverable association', exact: true }).click();
    await waitForPagePredicate(async ({ taskId }) => {
      const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'WorkTask', id: taskId } });
      return detail.ok && (detail.relations || []).some(relation => relation.predicate === 'file_produced_by_task' && relation.evidence?.kind === 'manual_attestation');
    }, { taskId: String(createdTask.id) });
    const deliverableDetail = await page.evaluate(async taskId => window.grokbot.unifiedWorkspaceDetail({
      spaceId: 'personal', scopeRevision: 1, ref: { type: 'WorkTask', id: taskId }
    }), String(createdTask.id));
    const deliverableRelation = deliverableDetail.relations.find(relation => relation.predicate === 'file_produced_by_task');
    assert.equal(deliverableRelation.evidence.kind, 'manual_attestation');
    assert.equal(deliverableRelation.evidence.attribution, 'owner-confirmed-deliverable; actual-file-writer-not-inferred');
    assert.equal(await page.locator('.ouw-relation-row').filter({ hasText: 'Task artifact' }).count(), 1);
    await shot('file-deliverable-task');
    check('A verified preview can be manually attested as a task deliverable with an explicit source relation and no AI context transfer');
    await page.locator('.ouw-back-button').click();
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === 'evidence.txt');
    await page.locator('.ouw-back-button').click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectTitle);

    const sourceThread = completedTaskDetail.threads.find(thread => String(thread.primaryTaskId) === String(createdTask.id)) || completedTaskDetail.threads[0];
    assert(sourceThread && sourceThread.id, 'the completed task should retain its source Thread');
    const sourceThreadId = String(sourceThread.id);
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
    await expectView('projects');
    await page.locator('.ouw-thread-row').filter({ hasText: taskGoal }).click();
    await page.waitForFunction(goal => document.querySelector('[data-ouw-title]')?.textContent === goal, taskGoal);
    await revealThreadTechnical();
    await page.getByRole('button', { name: 'Continue with context…' }).click();
    const continueForm = page.locator('.ouw-page:not([hidden]) .ouw-page-body > .ouw-inline-form');
    await continueForm.locator('input[type="text"]').first().fill('Continued workspace UI thread');
    if (await continueForm.locator('input[type="checkbox"]').count()) {
      assert.equal(await continueForm.locator('input[type="checkbox"]').first().isChecked(), true);
    } else {
      assert.match(await continueForm.innerText(), /0\/30 messages and 0 file references selected/,
        'an empty source thread should expose zero selectable references instead of a fake checkbox');
    }
    await continueForm.locator('.ouw-primary-action').click();
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === 'Continued workspace UI thread');
    await revealThreadTechnical();
    const continuedThread = await page.evaluate(async title => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      const thread = state.threads.find(item => item.title === title);
      const detail = thread && await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'Thread', id: thread.id } });
      return detail && { entity: detail.entity, handoffContextRefs: detail.entity.handoffContextRefs || [] };
    }, 'Continued workspace UI thread');
    assert.equal(continuedThread.entity.continuedFromThreadId, sourceThreadId);
    assert(continuedThread.handoffContextRefs.some(ref => ref.type === 'Thread' && ref.id === sourceThreadId));
    assert.equal(await page.locator('.ouw-handoff-source').count(), 1);
    assert.match(await page.locator('.ouw-handoff-source').innerText(), new RegExp(taskGoal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    await page.locator('.ouw-handoff-source').click();
    await page.waitForFunction(goal => document.querySelector('[data-ouw-title]')?.textContent === goal, taskGoal);
    await page.locator('.ouw-back-button').click();
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === 'Continued workspace UI thread');
    accept('THREAD-continuation-source-link', { continuedThreadId: continuedThread.entity.id, continuedFromThreadId: sourceThreadId, handoffContextRefs: continuedThread.handoffContextRefs, clickableSourceLink: true });
    assert.equal(await page.locator('.ouw-composer-host').isVisible(), true);
    const workspaceDraft = 'IME 草稿：保留选区和滚动状态\n' + Array.from({ length: 8 }, (_, index) => '续写内容 ' + index).join('\n');
    const preeditText = '拼音预编辑';
    await page.locator('.ouw-composer-input').focus();
    await page.locator('.ouw-composer-input').evaluate(node => {
      window.__ouwImeEvents = [];
      node.addEventListener('compositionstart', event => window.__ouwImeEvents.push({ type: 'start', data: event.data }));
      node.addEventListener('compositionend', event => window.__ouwImeEvents.push({ type: 'end', data: event.data }));
    });
    const ime = await page.context().newCDPSession(page);
    await ime.send('Input.imeSetComposition', { text: preeditText, selectionStart: preeditText.length, selectionEnd: preeditText.length });
    await page.waitForFunction(text => document.querySelector('.ouw-composer-input')?.value.includes(text), preeditText, { timeout: 10000 });
    const threadForIme = await page.evaluate(async title => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.threads.find(item => item.title === title)?.id || '';
    }, 'Continued workspace UI thread');
    await new Promise(resolve => setTimeout(resolve, 350));
    const preeditDetail = await page.evaluate(async threadId => window.grokbot.unifiedWorkspaceDetail({
      spaceId: 'personal', scopeRevision: 1, ref: { type: 'Thread', id: threadId }
    }), threadForIme);
    assert.notEqual(preeditDetail.draft?.text, preeditText, 'IME pre-edit text must not be persisted before composition commits');
    await ime.send('Input.insertText', { text: workspaceDraft });
    await page.waitForFunction(text => document.querySelector('.ouw-composer-input')?.value.includes(text), 'IME 草稿：保留选区和滚动状态', { timeout: 10000 });
    const committedInput = await page.locator('.ouw-composer-input').inputValue();
    assert.equal(committedInput, workspaceDraft, 'CDP IME commit should replace the pre-edit candidate with the committed draft');
    await page.locator('.ouw-composer-input').evaluate(node => {
      node.setSelectionRange(4, 9);
      node.scrollTop = Math.min(12, Math.max(0, node.scrollHeight - node.clientHeight));
      node.dispatchEvent(new Event('select', { bubbles: true }));
      node.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    report.imeEvidence = { transport: 'Playwright CDP Input.imeSetComposition + Input.insertText', preeditText, events: await page.evaluate(() => window.__ouwImeEvents || []), preeditDraftAfter350ms: preeditDetail.draft || null, committedText: committedInput };
    await ime.detach();
    await waitForPagePredicate(async value => {
      const pageTitle = document.querySelector('[data-ouw-title]')?.textContent;
      const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'Thread', id: document.querySelector('[data-ouw-page^="Thread:"]:not([hidden])')?.dataset.ouwPage.slice('Thread:'.length) } });
      return pageTitle === 'Continued workspace UI thread' && detail.ok && detail.draft && detail.draft.text === value;
    }, workspaceDraft);
    const workspaceInputState = await page.locator('.ouw-composer-input').evaluate(node => ({ value: node.value, start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop }));
    await waitForPagePredicate(async ({ threadId, state }) => {
      const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'Thread', id: threadId } });
      return detail.ok && detail.draft && detail.draft.selectionStart === state.start && detail.draft.selectionEnd === state.end && detail.draft.scrollTop === state.scrollTop;
    }, { threadId: threadForIme, state: workspaceInputState }, { timeout: 15000 });
    await page.locator('.ouw-switcher-tab[data-ouw-view="files"]').click();
    await expectView('files');
    assert.deepEqual(await page.locator('.ouw-composer-input').evaluate(node => ({ value: node.value, start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop })), workspaceInputState);
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
    await expectView('projects');
    assert.deepEqual(await page.locator('.ouw-composer-input').evaluate(node => ({ value: node.value, start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop })), workspaceInputState);
    check('Thread composer preserves an IME-completed draft, selection, and scroll position across all three views');
    const activityText = (await page.locator('.ouw-page:not([hidden]) .ouw-activity-row').allInnerTexts()).join('\n');
    assert.doesNotMatch(activityText, /\[object Object\]|undefined/);
    await shot('continued-thread');
    check('Thread continuation records an explicit handoff reference and opens an independent writable thread');

    const secondThreadTitle = 'Second independent draft on BOT one';
    await page.locator('.ouw-list-heading-row .ouw-small-action').filter({ hasText: 'New task session' }).click();
    const secondThreadForm = page.locator('[data-ouw-list] .ouw-inline-form');
    await secondThreadForm.locator('[data-ouw-thread-title="true"]').fill(secondThreadTitle);
    await secondThreadForm.locator('[data-ouw-thread-project-choice="true"]').selectOption({ label: projectTitle });
    await secondThreadForm.locator('[data-ouw-thread-bot-choice="true"]').selectOption({ label: 'Workspace UI BOT' });
    await secondThreadForm.locator('.ouw-primary-action').click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, secondThreadTitle);
    const secondThread = await page.evaluate(async title => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.ok && state.threads.find(item => item.title === title) || null;
    }, secondThreadTitle);
    const firstThread = await page.evaluate(async title => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.ok && state.threads.find(item => item.title === title) || null;
    }, 'Continued workspace UI thread');
    assert(secondThread && firstThread && secondThread.id !== firstThread.id);
    assert.equal(
      secondThread.participatingBotRef?.id || secondThread.botRef.id,
      firstThread.participatingBotRef?.id || firstThread.botRef.id,
      'both threads should refer to the same participating BOT even when a project-bound executor is present'
    );
    await page.locator('.ouw-thread-row').filter({ hasText: 'Continued workspace UI thread' }).evaluate(node => node.click());
    await page.locator('.ouw-thread-row').filter({ hasText: secondThreadTitle }).evaluate(node => node.click());
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, secondThreadTitle);
    await page.waitForTimeout(350);
    await page.waitForFunction(threadId => document.querySelector('.ouw-composer-host')?.dataset.threadId === threadId, secondThread.id, { timeout: 15000 });
    report.sameBotRapidNavigation = {
      requestedInOrder: [firstThread.id, secondThread.id],
      activePage: await page.locator('.ouw-page:not([hidden])').getAttribute('data-ouw-page'),
      activeComposerThreadId: await page.locator('.ouw-composer-host').getAttribute('data-thread-id')
    };
    const secondDraft = '独立 BOT 会话 B 的草稿';
    report.draftBridgeInstrumentation = await page.locator('.ouw-composer-input').evaluate(node => {
      window.__ouwDraftTrace = [];
      window.__ouwSaveDraftCalls = [];
      const record = type => {
        const input = document.querySelector('.ouw-composer-input');
        const snapshot = input && { value: input.value, start: input.selectionStart, end: input.selectionEnd, scrollTop: input.scrollTop };
        window.__ouwDraftTrace.push({ type, active: document.activeElement === input, activeThreadId: document.querySelector('.ouw-composer-host')?.dataset.threadId || '', page: document.querySelector('.ouw-page:not([hidden])')?.dataset.ouwPage || '', state: snapshot });
      };
      ['pointerdown', 'blur', 'focusout', 'focus', 'input', 'select', 'keyup', 'click', 'scroll', 'compositionstart', 'compositionend'].forEach(type => node.addEventListener(type, () => record(type)));
      document.addEventListener('selectionchange', () => record('selectionchange'));
      const bridge = window.grokbot;
      const descriptor = Object.getOwnPropertyDescriptor(bridge, 'unifiedWorkspaceCommand');
      const original = bridge.unifiedWorkspaceCommand;
      let wrapped = false;
      try {
        bridge.unifiedWorkspaceCommand = async function (request) {
          const isDraft = request && request.action === 'saveDraft';
          const entry = isDraft ? { request: { threadId: request.threadId, composerKind: request.composerKind, draft: request.draft }, activeThreadId: document.querySelector('.ouw-composer-host')?.dataset.threadId || '', startedAt: Date.now() } : null;
          if (entry) window.__ouwSaveDraftCalls.push(entry);
          const result = await original.call(this, request);
          if (entry) { entry.result = result && { ok: result.ok, code: result.code, revision: result.revision }; entry.finishedAt = Date.now(); }
          return result;
        };
        wrapped = bridge.unifiedWorkspaceCommand !== original;
      } catch (error) { return { wrapped: false, error: String(error), descriptor: descriptor && { writable: descriptor.writable, configurable: descriptor.configurable } }; }
      return { wrapped, descriptor: descriptor && { writable: descriptor.writable, configurable: descriptor.configurable } };
    });
    await page.locator('.ouw-composer-input').fill(secondDraft);
    await page.locator('.ouw-composer-input').evaluate(node => {
      node.setSelectionRange(2, 7);
      node.scrollTop = 0;
      node.dispatchEvent(new Event('select', { bubbles: true }));
      node.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await waitForPagePredicate(async ({ threadId, text }) => {
      const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'Thread', id: threadId } });
      return detail.ok && detail.draft?.text === text && detail.draft.selectionStart === 2 && detail.draft.selectionEnd === 7 && detail.draft.scrollTop === 0;
    }, { threadId: secondThread.id, text: secondDraft }, { timeout: 15000 });
    await waitForPagePredicate(async ({ threadId, text }) => {
      const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'Thread', id: threadId } });
      const draft = detail.draft;
      if (detail.ok && draft?.text === text && draft.selectionStart === 2 && draft.selectionEnd === 7 && draft.scrollTop === 0) {
        window.__ouwDraftStableReads = (window.__ouwDraftStableReads || 0) + 1;
      } else window.__ouwDraftStableReads = 0;
      return window.__ouwDraftStableReads >= 3;
    }, { threadId: secondThread.id, text: secondDraft }, { timeout: 15000 });
    const secondDraftDetail = await page.evaluate(async threadId => window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'Thread', id: threadId } }), secondThread.id);
    const secondDraftBeforeSwitch = { ok: secondDraftDetail.ok, entity: secondDraftDetail.entity, draft: secondDraftDetail.draft, activeThreadId: await page.locator('.ouw-composer-host').getAttribute('data-thread-id') };
    report.sameBotDraftSwitch = { firstThreadId: firstThread.id, secondThreadId: secondThread.id, beforeSwitch: secondDraftBeforeSwitch,
      domTrace: await page.evaluate(() => window.__ouwDraftTrace || []), saveDraftCalls: await page.evaluate(() => window.__ouwSaveDraftCalls || []) };
    assert.deepEqual({ text: secondDraftBeforeSwitch.draft && secondDraftBeforeSwitch.draft.text, selectionStart: secondDraftBeforeSwitch.draft && secondDraftBeforeSwitch.draft.selectionStart, selectionEnd: secondDraftBeforeSwitch.draft && secondDraftBeforeSwitch.draft.selectionEnd, scrollTop: secondDraftBeforeSwitch.draft && secondDraftBeforeSwitch.draft.scrollTop },
      { text: secondDraft, selectionStart: 2, selectionEnd: 7, scrollTop: 0 }, 'second thread draft and caret must be stored independently before switching');
    await page.locator('.ouw-thread-row').filter({ hasText: 'Continued workspace UI thread' }).click();
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === 'Continued workspace UI thread');
    const firstDraftAtReturn = await page.evaluate(async threadId => {
      const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'Thread', id: threadId } });
      return detail.draft;
    }, firstThread.id);
    report.sameBotDraftSwitch.firstDraftAtReturn = firstDraftAtReturn;
    report.sameBotDraftSwitch.domTrace = await page.evaluate(() => window.__ouwDraftTrace || []);
    await page.waitForFunction(expected => {
      const node = document.querySelector('.ouw-composer-input');
      return node && node.value === expected.value && node.selectionStart === expected.start && node.selectionEnd === expected.end && node.scrollTop === expected.scrollTop;
    }, workspaceInputState, { timeout: 15000 });
    assert.deepEqual(await page.locator('.ouw-composer-input').evaluate(node => ({ value: node.value, start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop })), workspaceInputState);
    const threadDrafts = await page.evaluate(async ids => Promise.all(ids.map(async id => {
      const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'Thread', id } });
      return { id, botId: (detail.entity.participatingBotRef || detail.entity.botRef).id, draft: detail.draft };
    })), [firstThread.id, secondThread.id]);
    assert.equal(threadDrafts[0].draft.text, workspaceDraft);
    assert.equal(threadDrafts[1].draft.text, secondDraft);
    assert.equal(threadDrafts[0].botId, threadDrafts[1].botId);
    accept('NAV03-two-thread-drafts', { ownerBotId: threadDrafts[0].botId, threads: threadDrafts.map(item => ({ id: item.id, draftText: item.draft.text })) });

    await page.locator('.ouw-switcher-tab[data-ouw-view="files"]').click();
    await expectView('files');
    await page.locator('.ouw-root-select').filter({ hasText: 'authorized-folder' }).click();
    await page.locator('.ouw-search-select').first().selectOption('content');
    await page.locator('.ouw-search-input').fill(searchMarker);
    await page.waitForFunction(marker => {
      const results = document.querySelector('.ouw-search-results');
      return results && results.dataset.queryId && results.dataset.scopeRevision === '1' && results.dataset.searching === 'false' &&
        Array.from(results.querySelectorAll('.ouw-search-result')).some(node => node.textContent.includes(marker));
    }, searchMarker, { timeout: 20000 });
    await page.locator('.ouw-search-result').filter({ hasText: 'evidence.txt' }).click();
    await page.waitForFunction(marker => document.querySelector('.ouw-file-content')?.textContent.includes(marker), searchMarker);
    const composerOnPreview = await page.locator('.ouw-composer-input').evaluate(node => ({ value: node.value, start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop }));
    assert.equal(await page.locator('.ouw-composer-host').isVisible(), false, 'file preview has no message editor');
    assert.equal(composerOnPreview.value, workspaceInputState.value);
    assert.equal(await page.locator('.ouw-composer-host').getAttribute('data-thread-id'), threadForIme);
    await page.locator('.ouw-back-button').click();
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === 'Continued workspace UI thread');
    assert.deepEqual(await page.locator('.ouw-composer-input').evaluate(node => ({ value: node.value, start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop })), workspaceInputState);
    accept('NAV03-file-preview-return', { threadId: firstThread.id, previewFile: 'evidence.txt', draftPreserved: workspaceInputState });
    check('The file preview hides the thread composer and Back restores the same draft, selection, and scroll state');

    await page.locator('.ouw-switcher-tab[data-ouw-view="bots"]').click();
    await expectView('bots');
    const readNavigationState = () => page.evaluate(() => ({
      page: document.querySelector('.ouw-page:not([hidden])')?.dataset.ouwPage || '',
      title: document.querySelector('[data-ouw-title]')?.textContent || '',
      workspaceDraft: (() => { const node = document.querySelector('.ouw-composer-input'); return node && { value: node.value, start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop }; })(),
      nativeDraft: (() => { const node = document.querySelector('#chat-input'); return node && { value: node.value, start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop }; })(),
      detailOpen: document.body.classList.contains('ouw-detail-open')
    }));
    const navigationEdges = [['bots', 'projects'], ['projects', 'files'], ['files', 'bots'], ['bots', 'files'], ['files', 'projects'], ['projects', 'bots']];
    for (const [from, to] of navigationEdges) {
      const before = await readNavigationState();
      await page.locator('.ouw-switcher-tab[data-ouw-view="' + to + '"]').click();
      await expectView(to);
      await settleFrames();
      const after = await readNavigationState();
      assert.deepEqual(after, before, 'sidebar navigation ' + from + ' → ' + to + ' must preserve central identity and both composers');
      assert.equal(after.detailOpen, true);
      accept('NAV01-' + from + '-to-' + to, { from, to, page: after.page, title: after.title, workspaceDraft: after.workspaceDraft, nativeDraft: after.nativeDraft });
    }
    check('All six directed sidebar transitions preserve the same central Thread identity and both mounted composers');

    await page.locator('.ouw-switcher-tab[data-ouw-view="files"]').click();
    await expectView('files');
    assert.equal(await page.locator('#bot-list').isVisible(), false);
    assert.equal(await page.locator('#chat-view').isVisible(), false);
    assert.equal(await page.locator('.ouw-search-input').isVisible(), true);
    assert.equal(await page.locator('.ouw-root-select').filter({ hasText: 'authorized-folder' }).count(), 1);
    const rootPathAccessibleName = await page.locator('.ouw-root-select').getAttribute('aria-label');
    assert(rootPathAccessibleName.includes(authorizedFolder), 'folder path remains available as the root selector accessible name');
    const rootRowGeometry = await page.locator('.ouw-root-row').evaluate(node => {
      const path = node.querySelector('.ouw-root-select .ouw-row-subtitle').getBoundingClientRect();
      const action = node.querySelector('.ouw-root-detail-link').getBoundingClientRect();
      return { pathBottom: path.bottom, actionTop: action.top, sidebarScrollWidth: document.querySelector('#sidebar').scrollWidth, sidebarClientWidth: document.querySelector('#sidebar').clientWidth };
    });
    assert(rootRowGeometry.actionTop >= rootRowGeometry.pathBottom - 1, 'root Details action is visually separated from the path');
    const sidebarWidths = await page.locator('#sidebar').evaluate(node => ({ client: node.clientWidth, scroll: node.scrollWidth }));
    assert(sidebarWidths.scroll <= sidebarWidths.client + 1, 'workspace navigation should not introduce horizontal sidebar overflow: ' + JSON.stringify(sidebarWidths));
    await shot('files-existing-root');
    check('Files view exposes the real authorized root while preserving the open thread detail');

    const fileBefore = await page.evaluate(async rootId => {
      const tree = await window.grokbot.unifiedWorkspaceFileTree({ spaceId: 'personal', rootId, scopeRevision: 1, limit: 100 });
      return tree.ok && tree.items.find(item => item.relativePath === 'evidence.txt')?.fileRef?.fileId;
    }, rootBinding.id);
    assert(fileBefore, 'the current file service should return a stable file identity before relocation');
    const rootDetailsButtonAgain = page.getByRole('button', { name: /Open details for folder authorized-folder/ });
    await rootDetailsButtonAgain.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === 'authorized-folder');
    await page.getByRole('button', { name: 'Relocate original folder…', exact: true }).waitFor();
    const previousLocatorRevision = Number(rootBinding.locatorRevision || 0);
    fs.renameSync(authorizedFolder, relocatedFolder);
    await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, relocatedFolder);
    await page.getByRole('button', { name: 'Relocate original folder…', exact: true }).click();
    await waitForPagePredicate(async ({ rootId, path, revision }) => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      const current = state.roots.find(item => item.id === rootId);
      return current && current.canonicalPath === path && Number(current.locatorRevision) === revision + 1;
    }, { rootId: rootBinding.id, path: relocatedFolder, revision: previousLocatorRevision }, { timeout: 20000 });
    await waitForPagePredicate(async rootId => {
      const result = await window.grokbot.unifiedWorkspaceIndexStatus({ spaceId: 'personal', rootId, scopeRevision: 1 });
      return result.ok && result.coverage && ['ready', 'partial'].includes(result.coverage.status) && result.coverage.discovered > 0;
    }, rootBinding.id, { timeout: 20000 });
    const fileAfter = await page.evaluate(async rootId => {
      const tree = await window.grokbot.unifiedWorkspaceFileTree({ spaceId: 'personal', rootId, scopeRevision: 1, limit: 100 });
      return tree.ok && tree.items.find(item => item.relativePath === 'evidence.txt')?.fileRef?.fileId;
    }, rootBinding.id);
    assert.equal(fileAfter, fileBefore, 'relocating the same physical folder retains stable file IDs');
    assert.equal(await page.locator('.ouw-activity-row').filter({ hasText: 'root_relocated' }).count(), 1);
    await shot('root-relocated-details');
    check('Root details relocate only the same filesystem object and keep the existing file identity');

    await page.locator('.ouw-back-button').click();
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === 'Continued workspace UI thread');
    await page.setViewportSize({ width: 980, height: 720 });
    await shot('files-narrow-980');
    await page.setViewportSize({ width: 1280, height: 800 });
    await shot('files-wide-1280');
    const responsiveWidths = await page.evaluate(() => Array.from(document.querySelectorAll('#sidebar,.ouw-sidebar-list,.ouw-root-row')).map(node => ({ name: node.className || node.id, client: node.clientWidth, scroll: node.scrollWidth })));
    assert(responsiveWidths.every(item => item.scroll <= item.client + 1), 'responsive Files UI has no horizontal overflow: ' + JSON.stringify(responsiveWidths));

    await page.setViewportSize({ width: 1440, height: 940 });
    await page.locator('.ouw-switcher-tab[data-ouw-view="files"]').click();
    await expectView('files');
    await page.locator('.ouw-root-select').filter({ hasText: 'authorized-folder' }).click();
    await page.locator('.ouw-search-select').first().selectOption('name');
    await page.locator('.ouw-search-input').fill('evidence.txt');
    await waitForPagePredicate(async ({ rootId }) => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.ok && state.preferences.navigationView === 'files' && state.preferences.selectedRootId === rootId &&
        state.preferences.queries?.text === 'evidence.txt' && state.preferences.queries?.kind === 'name';
    }, { rootId: rootBinding.id }, { timeout: 15000 });
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
    await expectView('projects');
    const projectDisclosure = page.locator('.ouw-project-group[data-ouw-project-id="' + projectEvidence.project.id + '"] .ouw-disclosure').first();
    await projectDisclosure.waitFor();
    assert.equal(await projectDisclosure.getAttribute('aria-expanded'), 'true', 'project disclosure should be open before its saved state is exercised');
    await projectDisclosure.click();
    await page.waitForFunction(({ projectId, expanded }) => {
      const group = Array.from(document.querySelectorAll('.ouw-project-group')).find(node => node.dataset.ouwProjectId === projectId);
      return group?.querySelector('.ouw-disclosure')?.getAttribute('aria-expanded') === expanded;
    }, { projectId: String(projectEvidence.project.id), expanded: 'false' }, { timeout: 15000 });
    await waitForPagePredicate(async projectId => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.ok && state.preferences.expanded?.projects?.[projectId] === false;
    }, String(projectEvidence.project.id), { timeout: 15000 });
    await projectDisclosure.click();
    await page.waitForFunction(({ projectId, expanded }) => {
      const group = Array.from(document.querySelectorAll('.ouw-project-group')).find(node => node.dataset.ouwProjectId === projectId);
      return group?.querySelector('.ouw-disclosure')?.getAttribute('aria-expanded') === expanded;
    }, { projectId: String(projectEvidence.project.id), expanded: 'true' }, { timeout: 15000 });
    await waitForPagePredicate(async projectId => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.ok && state.preferences.expanded?.projects?.[projectId] === true;
    }, String(projectEvidence.project.id), { timeout: 15000 });
    await page.locator('.ouw-switcher-tab[data-ouw-view="files"]').click();
    await expectView('files');
    const rootDisclosure = page.locator('.ouw-root-group .ouw-disclosure').first();
    if (await rootDisclosure.getAttribute('aria-expanded') === 'true') {
      await rootDisclosure.click();
      await page.waitForFunction(value => document.querySelector('.ouw-root-group .ouw-disclosure')?.getAttribute('aria-expanded') === value, 'false', { timeout: 15000 });
      await waitForPagePredicate(async rootId => {
        const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
        return state.ok && state.preferences.expanded?.roots?.[rootId] === false;
      }, rootBinding.id, { timeout: 15000 });
    }
    await rootDisclosure.click();
    await page.waitForFunction(value => document.querySelector('.ouw-root-group .ouw-disclosure')?.getAttribute('aria-expanded') === value, 'true', { timeout: 15000 });
    await page.locator('.ouw-root-group .ouw-tree-item').filter({ hasText: 'evidence.txt' }).waitFor({ timeout: 15000 });
    await waitForPagePredicate(async ({ rootId, projectId }) => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.ok && state.preferences.navigationView === 'files' &&
        state.preferences.selectedRootId === rootId && state.preferences.expanded?.roots?.[rootId] === true &&
        state.preferences.expanded?.projects?.[projectId] === true &&
        state.preferences.queries?.text === 'evidence.txt' && state.preferences.queries?.kind === 'name';
    }, { rootId: rootBinding.id, projectId: String(projectEvidence.project.id) }, { timeout: 15000 });
    const preferencesBeforeRestart = await page.evaluate(() => window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 }));
    report.preferencesBeforeRestart = preferencesBeforeRestart.preferences;
    accept('NAV04-pre-restart', {
      navigationView: preferencesBeforeRestart.preferences.navigationView,
      selectedRootId: preferencesBeforeRestart.preferences.selectedRootId,
      queries: preferencesBeforeRestart.preferences.queries,
      expandedRoots: preferencesBeforeRestart.preferences.expanded?.roots || {},
      expandedProjects: preferencesBeforeRestart.preferences.expanded?.projects || {},
      draftThreadId: firstThread.id
    });
    await closeAndWaitForArchive();
    report.appClosed = true;
    await launchOwnedApp();
    report.restartIdentity = await app.evaluate(({ app }) => ({ userData: app.getPath('userData'), packaged: app.isPackaged, pid: process.pid }));
    assert.equal(report.restartIdentity.userData, profile);
    await expectView('files');
    await waitForPagePredicate(async ({ rootId, projectId }) => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.ok && state.preferences.navigationView === 'files' && state.preferences.selectedRootId === rootId &&
        state.preferences.queries?.text === 'evidence.txt' && state.preferences.queries?.kind === 'name' &&
        state.preferences.expanded?.roots?.[rootId] === true &&
        state.preferences.expanded?.projects?.[projectId] === true &&
        document.querySelector('.ouw-root-select.is-selected');
    }, { rootId: rootBinding.id, projectId: String(projectEvidence.project.id) }, { timeout: 15000 });
    assert.equal(await page.locator('.ouw-search-input').inputValue(), 'evidence.txt');
    await page.waitForFunction(() => {
      const group = document.querySelector('.ouw-root-group');
      return group?.querySelector('.ouw-disclosure')?.getAttribute('aria-expanded') === 'true' &&
        Array.from(group.querySelectorAll('.ouw-tree-item')).some(item => item.textContent.includes('evidence.txt'));
    }, null, { timeout: 20000 });
    const restoredRootExpansion = await page.locator('.ouw-root-group .ouw-disclosure').first().getAttribute('aria-expanded');
    assert.equal(restoredRootExpansion, 'true', 'the saved Files root disclosure should be expanded after restart');
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
    await expectView('projects');
    const restoredProjectDisclosure = page.locator('.ouw-project-group[data-ouw-project-id="' + projectEvidence.project.id + '"] .ouw-disclosure').first();
    await page.waitForFunction(projectId => {
      const group = Array.from(document.querySelectorAll('.ouw-project-group')).find(node => node.dataset.ouwProjectId === projectId);
      return group?.querySelector('.ouw-disclosure')?.getAttribute('aria-expanded') === 'true';
    }, String(projectEvidence.project.id), { timeout: 15000 });
    assert((await page.locator('.ouw-project-group[data-ouw-project-id="' + projectEvidence.project.id + '"] .ouw-task-row').count()) > 0,
      'the restored project disclosure should reveal its existing task rows');
    await page.locator('.ouw-thread-row').filter({ hasText: 'Continued workspace UI thread' }).click();
    await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === 'Continued workspace UI thread');
    await page.waitForFunction(value => document.querySelector('.ouw-composer-input')?.value === value, workspaceDraft, { timeout: 15000 });
    const workspaceAfterRestart = await page.locator('.ouw-composer-input').evaluate(node => ({ value: node.value, start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop }));
    assert.deepEqual(workspaceAfterRestart, workspaceInputState);
    accept('NAV04-restart', {
      navigationViewRestored: 'files', selectedRootIdRestored: rootBinding.id,
      queryRestored: 'evidence.txt', expandedRootRestored: restoredRootExpansion,
      expandedProjectRestored: await restoredProjectDisclosure.getAttribute('aria-expanded'),
      threadId: firstThread.id, draft: workspaceAfterRestart
    });
    check('Workspace navigation, root and project disclosure expansion, query preferences, and per-thread draft recover after normal app exit and restart');

    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
    await expectView('projects');
    assert.equal(await page.evaluate(() => window.OpenBotI18n.locale), 'en');
    await page.locator('.ouw-project-title').filter({ hasText: projectEvidence.project.name }).click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectEvidence.project.name);
    await setTestTheme('light');
    await shot('project-detail-en-light');
    await captureProjectMatrix('en', 'light');
    await setTestTheme('dark');
    await captureProjectMatrix('en', 'dark');
    for (const width of [980, 1280]) {
      await page.setViewportSize({ width, height: width === 980 ? 720 : 800 });
      await settleFrames();
      const disclosure = page.locator('.ouw-project-group[data-ouw-project-id="' + projectEvidence.project.id + '"] .ouw-disclosure').first();
      await disclosure.focus();
      await page.keyboard.press('Tab');
      const focusState = await page.locator('.ouw-project-group[data-ouw-project-id="' + projectEvidence.project.id + '"] .ouw-project-title').evaluate(node => ({
        focused: document.activeElement === node,
        outlineStyle: getComputedStyle(node).outlineStyle,
        outlineWidth: getComputedStyle(node).outlineWidth,
        fullTitle: node.title,
        rect: (() => { const rect = node.getBoundingClientRect(); const card = node.closest('.ouw-project-group').getBoundingClientRect(); return { left: rect.left, right: rect.right, cardLeft: card.left, cardRight: card.right }; })()
      }));
      assert.equal(focusState.focused, true, 'Tab after the card disclosure should focus its engineering name');
      assert.notEqual(focusState.outlineStyle, 'none');
      assert.notEqual(focusState.outlineWidth, '0px');
      assert.equal(focusState.fullTitle, projectTitle);
      assert(focusState.rect.left >= focusState.rect.cardLeft && focusState.rect.right <= focusState.rect.cardRight,
        'the focused project title stays inside its engineering card: ' + JSON.stringify(focusState.rect));
      const scrolledDetail = await page.locator('.ouw-page-host').evaluate(host => {
        const section = Array.from(host.querySelectorAll('.ouw-page:not([hidden]) .ouw-detail-section'))
          .find(node => /BOT associations|BOT 关联/.test(node.querySelector('.ouw-detail-heading')?.textContent || ''));
        if (!section) return null;
        section.scrollIntoView({ block: 'end', behavior: 'instant' });
        const hostRect = host.getBoundingClientRect();
        const sectionRect = section.getBoundingClientRect();
        const composerRect = document.querySelector('.ouw-composer-host').getBoundingClientRect();
        return {
          scrollTop: host.scrollTop,
          scrollHeight: host.scrollHeight,
          clientHeight: host.clientHeight,
          sectionTop: sectionRect.top,
          sectionBottom: sectionRect.bottom,
          hostTop: hostRect.top,
          hostBottom: hostRect.bottom,
          composerTop: composerRect.top,
          controls: Array.from(section.querySelectorAll('button')).map(node => ({
            name: node.getAttribute('aria-label') || node.textContent.trim(),
            top: node.getBoundingClientRect().top,
            bottom: node.getBoundingClientRect().bottom
          }))
        };
      });
      await settleFrames();
      assert(scrolledDetail, 'the project detail should expose its BOT association controls');
      assert(scrolledDetail.scrollHeight > scrolledDetail.clientHeight && scrolledDetail.scrollTop > 0,
        'project detail should scroll within its own panel: ' + JSON.stringify(scrolledDetail));
      assert(scrolledDetail.sectionTop < scrolledDetail.hostBottom && scrolledDetail.sectionBottom <= scrolledDetail.hostBottom + 1,
        'the BOT associations section should be scrolled into the visible region: ' + JSON.stringify(scrolledDetail));
      assert(scrolledDetail.composerTop >= scrolledDetail.hostBottom - 1,
        'the composer must remain below, not over, scrollable detail content: ' + JSON.stringify(scrolledDetail));
      assert(scrolledDetail.controls.length > 0 && scrolledDetail.controls.every(item => item.top >= scrolledDetail.hostTop - 1 && item.bottom <= scrolledDetail.hostBottom + 1),
        'BOT association controls should be fully visible above the composer: ' + JSON.stringify(scrolledDetail));
      await page.locator('.ouw-project-title').filter({ hasText: 'Workspace UI verification project' }).waitFor();
      await shot('projects-card-keyboard-focus-' + width);
      report.keyboardFocusVariants = report.keyboardFocusVariants || [];
      report.keyboardFocusVariants.push({ width, ...focusState, scrolledDetail });
    }
    const languagePreference = await page.evaluate(() => window.grokbot.setLanguage('zh-CN'));
    assert.equal(languagePreference.ok, true);
    assert.equal(languagePreference.requiresRestart, true, 'the product applies a language change only after restart');
    accept('NAV06-en-light-dark-980-1280', { variants: report.visualVariants.filter(item => item.theme === 'light' || item.theme === 'dark').map(item => item.name), language: 'en' });
    await closeAndWaitForArchive();
    await launchOwnedApp();
    const localizedAppearance = await page.evaluate(async () => ({ appearance: await window.grokbot.getAppearance(), locale: window.OpenBotI18n.locale, documentLanguage: document.documentElement.lang }));
    assert.equal(localizedAppearance.appearance.activeLanguage, 'zh-CN');
    assert.equal(localizedAppearance.locale, 'zh-CN');
    assert.equal(localizedAppearance.documentLanguage, 'zh-CN');
    report.localizedRestart = { userData: await app.evaluate(({ app }) => app.getPath('userData')), appearance: localizedAppearance.appearance };
    await expectView('projects');
    await page.locator('.ouw-project-title').filter({ hasText: projectEvidence.project.name }).click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectEvidence.project.name);
    await setTestTheme('dark');
    const chineseProjectMeta = await page.locator('.ouw-page:not([hidden]) .ouw-entity-meta').innerText();
    assert.match(chineseProjectMeta, /工程/);
    assert.match(chineseProjectMeta, /活跃/);
    await shot('project-detail-zh-dark');
    await captureProjectMatrix('zh-CN', 'dark');
    await setTestTheme('light');
    await captureProjectMatrix('zh-CN', 'light');
    accept('NAV06-zh-light-dark-980-1280', { variants: report.visualVariants.filter(item => item.name.includes('zh-CN')).map(item => item.name), activeLanguage: localizedAppearance.appearance.activeLanguage, theme: 'dark/light' });
    await page.setViewportSize({ width: 1440, height: 940 });

    await page.locator('.ouw-close-button').click();
    assert.equal(await page.locator('#chat-view').isVisible(), true);
    const finalLegacyDraft = 'Session-only legacy BOT draft after workspace restart';
    await page.locator('#chat-input').fill(finalLegacyDraft);
    await page.locator('#chat-input').evaluate(node => {
      node.setSelectionRange(8, 22);
      node.scrollTop = 0;
    });
    const finalLegacyInputState = await page.locator('#chat-input').evaluate(node => ({ value: node.value, start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop }));
    await page.locator('.ouw-project-title').filter({ hasText: projectEvidence.project.name }).click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectEvidence.project.name);
    await page.locator('.ouw-switcher-tab[data-ouw-view="files"]').click();
    await expectView('files');
    await page.locator('.ouw-root-select').filter({ hasText: 'authorized-folder' }).click();
    await page.locator('.ouw-search-input').fill('evidence.txt');
    await page.waitForFunction(query => {
      const results = document.querySelector('.ouw-search-results');
      return results && results.dataset.queryId && results.dataset.scopeRevision === '1' && results.dataset.searching === 'false' &&
        Array.from(results.querySelectorAll('.ouw-search-result')).some(node => node.textContent.includes(query));
    }, 'evidence.txt', { timeout: 20000 });
    await page.locator('.ouw-search-result').filter({ hasText: 'evidence.txt' }).click();
    await page.waitForFunction(() => document.querySelector('.ouw-file-content')?.textContent.includes('Authorized local test file.'));
    await page.locator('.ouw-back-button').click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectEvidence.project.name);
    await page.locator('.ouw-switcher-tab[data-ouw-view="bots"]').click();
    await expectView('bots');
    assert.equal(await page.locator('[data-ouw-title]').textContent(), projectEvidence.project.name,
      'switching to the BOT sidebar must preserve the open Project detail');
    assert.equal(await page.locator('#bot-list').isVisible(), true, 'the native BOT projection should be available in BOT view');
    assert.equal(await page.locator('body').evaluate(node => node.classList.contains('ouw-detail-open')), true,
      'the detail remains open until a native BOT row is selected');
    await page.locator('#bot-list .bot-item[data-id="unified-ui-bot"] .bot-select').click();
    await waitForPagePredicate(() => document.querySelector('#chat-view') && getComputedStyle(document.querySelector('#chat-view')).display !== 'none' && !document.body.classList.contains('ouw-detail-open'), null);
    assert.equal(await page.locator('#bot-list').isVisible(), true, 'native BOT row selection should return from a workspace detail');
    assert.equal(await page.locator('[data-openbot-unified-workspace-content]').isHidden(), true,
      'native BOT selection should close the central Project detail');
    assert.deepEqual(await page.locator('#chat-input').evaluate(node => ({ value: node.value, start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop })), finalLegacyInputState);
    accept('NAV01-native-bot-session-return', { botId: 'unified-ui-bot', through: ['project', 'files', 'file-preview'], sidebarPerspectivePreservedProjectDetail: true, nativeBotRowSelectionReturnedToChat: true, draft: finalLegacyInputState, persistence: 'same session only' });
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
    await expectView('projects');
    await page.locator('.ouw-project-title').filter({ hasText: 'Workspace UI verification project' }).click();
    await page.waitForFunction(title => document.querySelector('[data-ouw-title]')?.textContent === title, projectTitle);
    const cancelTaskGoal = 'UI-verified active run cancellation without output';
    await page.getByRole('button', { name: '新建任务', exact: true }).click();
    const cancelTaskForm = page.locator('[data-ouw-list] .ouw-inline-form');
    await cancelTaskForm.locator('textarea').nth(0).fill(cancelTaskGoal);
    await cancelTaskForm.locator('select').selectOption({ index: 0 });
    await cancelTaskForm.locator('textarea').nth(1).fill('Stop this run before the owned loopback stream is released.');
    await cancelTaskForm.getByRole('button', { name: '创建任务', exact: true }).click();
    await page.waitForFunction(goal => document.querySelector('[data-ouw-title]')?.textContent === goal, cancelTaskGoal);
    const cancelTask = await page.evaluate(async goal => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.ok && state.tasks.find(item => item.goal === goal) || null;
    }, cancelTaskGoal);
    assert(cancelTask && cancelTask.id);
    const startCountBeforeCancelRun = localApiRequests.length;
    const outputChunksBeforeCancelRun = localApiOutputChunks;
    await page.locator('.ouw-composer-host').getByRole('button', { name: '开始任务', exact: true }).click();
    await waitForPagePredicate(async taskId => {
      const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'WorkTask', id: taskId } });
      return detail.ok && detail.entity.status === 'running' && (detail.runs || []).some(run => run.status === 'running');
    }, String(cancelTask.id), { timeout: 20000 });
    const cancelRequestDeadline = Date.now() + 10000;
    while (localApiRequests.length <= startCountBeforeCancelRun && Date.now() < cancelRequestDeadline) await page.waitForTimeout(50);
    assert.equal(localApiRequests.length, startCountBeforeCancelRun + 1, 'the composer must dispatch exactly one cancellation-fixture request');
    assert.equal(heldApiResponses.length, startCountBeforeCancelRun + 1, 'the active cancellation fixture must remain held until Stop run');
    const cancelRunDetail = await page.evaluate(async taskId => window.grokbot.unifiedWorkspaceDetail({
      spaceId: 'personal', scopeRevision: 1, ref: { type: 'WorkTask', id: taskId }
    }), String(cancelTask.id));
    const activeCancelRun = cancelRunDetail.runs.find(run => run.status === 'running');
    assert(activeCancelRun && activeCancelRun.id && activeCancelRun.taskRef.id === cancelTask.id);
    const stopRunButton = page.getByRole('button', { name: '停止运行', exact: true });
    assert.equal(await stopRunButton.count(), 1,
      'the active task detail must expose its Stop run action');
    await shot('task-detail-active-stop-run');
    const outputChunksAtStop = localApiOutputChunks;
    await stopRunButton.click();
    const stopReceipt = await waitForPagePredicate(async ({ taskId, runId }) => {
      const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'WorkTask', id: taskId } });
      const run = (detail.runs || []).find(item => item.id === runId);
      if (!detail.ok || detail.entity.status !== 'canceled' || !run || run.status !== 'canceled') return false;
      const thread = (detail.threads || []).find(item => item.primaryTaskId === taskId) || detail.threads?.[0];
      if (!thread) return false;
      const threadDetail = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'Thread', id: thread.id } });
      if (!threadDetail.ok || (threadDetail.messages || []).some(message => message.runId === runId && message.role === 'bot')) return false;
      return { taskStatus: detail.entity.status, runStatus: run.status, threadId: thread.id, botOutputsForRun: 0 };
    }, { taskId: String(cancelTask.id), runId: String(activeCancelRun.id) }, { timeout: 15000, message: 'Stop run should cancel the active run without committing bot output' });
    await page.waitForTimeout(500);
    assert(heldApiResponses[heldApiResponses.length - 1].response.destroyed,
      'Stop run should abort the held loopback stream before it emits its final chunks');
    assert.equal(localApiOutputChunks, outputChunksAtStop, 'no model-output chunks should arrive after Stop run');
    assert.equal(localApiRequests.length, startCountBeforeCancelRun + 1, 'Stop run must not dispatch another model request');
    assert.equal(await page.getByRole('button', { name: '停止运行', exact: true }).count(), 0,
      'the active Stop run action should disappear after cancellation settles');
    await shot('task-detail-stopped-no-output');
    report.acceptance.push({ id: 'NAV02-stop-run-cancel', evidence: { taskId: cancelTask.id, runId: activeCancelRun.id,
      taskStatus: stopReceipt.taskStatus, runStatus: stopReceipt.runStatus, threadId: stopReceipt.threadId, botOutputsForRun: stopReceipt.botOutputsForRun,
      localApiRequests: localApiRequests.length, outputChunksBeforeStop: outputChunksAtStop, outputChunksAfterStop: localApiOutputChunks,
      abortedResponse: heldApiResponses[heldApiResponses.length - 1].response.destroyed } });
    check('Active Stop run aborts the owned loopback stream, cancels its task/run, commits no bot output, and sends no extra model request');
    assert.deepEqual(report.pageErrors, []);
    assert.deepEqual(report.requests, []);
    const sourceEnd = fingerprint(root);
    report.sourceFingerprint.finishedAt = new Date().toISOString();
    report.sourceFingerprint.endSha256 = sourceEnd.sourceSha256;
    report.sourceFingerprint.stable = sourceEnd.sourceSha256 === sourceStart.sourceSha256;
    assert.equal(sourceEnd.sourceSha256, sourceStart.sourceSha256, 'product source must remain frozen during the UI acceptance run');
    report.ok = true;
  } catch (error) {
    report.error = error.stack;
    process.exitCode = 1;
    report.failedAt = new Date().toISOString();
    if (page) {
      try {
        report.browserDiagnostics = await page.evaluate(() => ({
          activeThreadId: document.querySelector('.ouw-composer-host')?.dataset.threadId || '',
          page: document.querySelector('.ouw-page:not([hidden])')?.dataset.ouwPage || '',
          composer: (() => { const node = document.querySelector('.ouw-composer-input'); return node && { value: node.value, start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop }; })(),
          draftTrace: window.__ouwDraftTrace || [], saveDraftCalls: window.__ouwSaveDraftCalls || [],
          stableReads: window.__ouwDraftStableReads || 0
        }));
      } catch (diagnosticError) { report.browserDiagnosticsError = String(diagnosticError); }
    }
    writeReport();
    if (page) await Promise.race([shot('failure').catch(() => {}), new Promise(resolve => setTimeout(resolve, 2500))]);
  } finally {
    if (!report.sourceFingerprint.finishedAt) {
      const sourceEnd = fingerprint(root);
      report.sourceFingerprint.finishedAt = new Date().toISOString();
      report.sourceFingerprint.endSha256 = sourceEnd.sourceSha256;
      report.sourceFingerprint.stable = sourceEnd.sourceSha256 === sourceStart.sourceSha256;
    }
    if (app) {
      try {
        heldApiResponses.forEach(item => item.release());
        try { report.exitDialogs = await app.evaluate(() => globalThis.__ouwExitDialogRecords || []); } catch {}
        await closeAndWaitForArchive();
        report.appClosed = true;
      } catch (error) {
        report.closeError = error.stack || error.message || String(error);
        report.ok = false;
        process.exitCode = 1;
      }
    }
    if (apiServer) {
      await new Promise(resolve => apiServer.close(resolve));
      report.apiServerClosed = true;
    }
    if (report.ok && report.appClosed && !report.closeError && (report.exits || []).every(exit => exit && exit.code === 0 && exit.signal === null)) {
      fs.rmSync(profile, { recursive: true, force: true });
      fs.rmSync(recovery, { recursive: true, force: true });
      report.ownedProfileRemoved = !fs.existsSync(profile);
      report.ownedRecoveryRemoved = !fs.existsSync(recovery);
    } else {
      report.preservedDiagnostics = { profile, recovery };
    }
    writeReport();
    console.log(JSON.stringify({ ok: report.ok, checks: report.checks, error: report.error, evidence }, null, 2));
  }
})();
