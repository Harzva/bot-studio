#!/usr/bin/env node
'use strict';

// Scope transitions and legacy entrypoint smoke against a real isolated
// Electron renderer, preload bridge, IPC handlers, and unified-workspace service.
// The only native UI fixture is a folder picker restricted to two test-owned
// directories. No model request or provider credential is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');
const { gracefulClose, sleep } = require('./org-chart-fixtures');
const { more } = require('./ui-helpers');

const root = path.resolve(__dirname, '..');
const evidenceRoot = path.resolve(root, '../native-mainline-evidence/20261021-unified-workspace');
const canonicalApp = path.join(os.homedir(), 'Applications', 'OpenBot.app');
const selectedApp = process.env.OPENBOT_UNIFIED_UI_APP ? path.resolve(process.env.OPENBOT_UNIFIED_UI_APP) : '';
const executable = selectedApp && (selectedApp.endsWith('.app') ? path.join(selectedApp, 'Contents/MacOS/OpenBot') : selectedApp);
if (selectedApp && (!fs.existsSync(executable) || selectedApp === canonicalApp ||
  (fs.existsSync(canonicalApp) && fs.realpathSync(selectedApp) === fs.realpathSync(canonicalApp)))) {
  throw new Error('Use an owned candidate App, never the canonical App: ' + selectedApp);
}
const nonce = crypto.randomBytes(8).toString('hex');
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const evidence = process.env.OPENBOT_UNIFIED_SCOPE_UI_EVIDENCE
  ? path.resolve(process.env.OPENBOT_UNIFIED_SCOPE_UI_EVIDENCE)
  : path.join(evidenceRoot, 'performance', `ui-scope-${selectedApp ? 'app' : 'source'}-${stamp}-${process.pid}-${nonce}`);
if (process.argv.includes('--preflight')) {
  console.log(JSON.stringify({ evidence, profile: path.join(evidence, 'owned-profile'), selectedApp: selectedApp || null, canonicalExcluded: true }, null, 2));
  process.exit(0);
}
if (fs.existsSync(evidence)) throw new Error('Use a fresh evidence directory; existing evidence is never overwritten: ' + evidence);
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
fs.chmodSync(evidence, 0o700);

const profile = path.join(evidence, 'owned-profile');
const recovery = profile + '.unified-recovery';
const userHome = path.join(evidence, 'owned-user-home');
const folderA = path.join(evidence, 'authorized-space-a');
const folderB = path.join(evidence, 'authorized-space-b');
const botId = 'scope-ui-owned-shared-bot';
const sourceStart = fingerprint(root);
const report = {
  schema: 'openbot.unified-workspace-scope-ui/1', ok: false, status: 'running',
  evidenceDirectory: evidence, evidenceType: selectedApp ? 'packaged-electron' : 'source-electron',
  targetApp: selectedApp || null, sourceFingerprint: { scope: 'desktop', start: sourceStart.sourceSha256, end: null, stable: null },
  identity: null, runtimeInfo: null, spaces: null, scopedInstances: [], roots: [],
  checks: [], screenshots: [], scopeRevocationLayouts: [], pageErrors: [], externalRequests: [], pickerCalls: [],
  delayedResponses: [], mainPageRetryReachability: [], initialMenuDiagnostic: null,
  reachabilityScopeNote: 'English same-session revocation keeps the actual revoked FileRef open and checks main-page Retry at 980/1280/1440; after normal Chinese restart no FileRef page is active, so main-page Retry is not applicable and localized sidebar Retry status is checked at all three widths.',
  runs: [], archiveReceipts: [], archive: null, profileRemoved: false, errors: [], startedAt: new Date().toISOString()
};
const reportPath = path.join(evidence, 'unified-workspace-scope-ui.json');
const writeReport = () => fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
const record = name => { report.checks.push({ name, ok: true }); console.log('PASS ' + name); writeReport(); };
const uniqueOperation = label => `scope-ui:${label}:${nonce}:${crypto.randomUUID()}`;
const spaceNames = new Map();

fs.mkdirSync(profile, { recursive: false, mode: 0o700 });
fs.mkdirSync(userHome, { recursive: true, mode: 0o700 });
fs.mkdirSync(folderA, { recursive: true, mode: 0o700 });
fs.mkdirSync(folderB, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(folderA, 'scope-a-unique-hit.txt'), 'SPACE_A_FILE_BODY_MARKER\n', { mode: 0o600 });
fs.writeFileSync(path.join(folderB, 'scope-b-unique-hit.txt'), 'SPACE_B_FILE_BODY_MARKER\n', { mode: 0o600 });

const ownedBot = {
  id: botId, name: 'Owned shared scope BOT', avatar: 'orbit', color: '#075bff',
  model: 'owned-no-provider', harness: 'legacy', providerId: '', toolsEnabled: false, containerEnabled: false,
  persona: 'Isolated unified workspace scope UI fixture', messages: [], files: [], skills: [], channels: {},
  memory: { profile: '', journal: [] }, createdAt: 1
};
const ownedNodeBot = {
  id: 'scope-ui-owned-node-bot', name: 'Owned desktop reachability BOT', avatar: 'sprout', color: '#99cd45',
  model: 'owned-no-provider', harness: 'legacy', providerId: '', toolsEnabled: false, containerEnabled: false,
  executionLocation: 'node', persona: 'Isolated screen entrypoint fixture', messages: [], files: [], skills: [], channels: {},
  memory: { profile: '', journal: [] }, createdAt: 2
};
const storeResult = new Store(profile).save({ bots: [ownedBot, ownedNodeBot], activeId: botId, primaryBotId: botId,
  configOpen: false, botMode: 'all', view: 'chat' });
assert.equal(storeResult.ok, true, 'owned isolated BOT profile must be seeded');
fs.writeFileSync(path.join(profile, 'config.json'), '{}\n', { mode: 0o600 });
fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'dark', language: 'en' }) + '\n', { mode: 0o600 });

const env = { ...process.env };
const secrets = /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|GEMINI|XAI|GROQ|DEEPSEEK|MOONSHOT|KIMI|CLAUDE|MODEL_PROVIDER|CODEX_HOME/i;
for (const key of Object.keys(env)) {
  if (/^(OPENBOT_|GROKBOT_)/.test(key) || secrets.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME'].includes(key)) delete env[key];
}
Object.assign(env, { XDG_CONFIG_HOME: userHome, XDG_DATA_HOME: userHome, XDG_CACHE_HOME: userHome, OPENBOT_USERDATA: profile });
env.OPENBOT_CODEX_HISTORY_SOURCES = '[]';

let app;
let page;
let exitPromise;
let closingProof = null;
let activeRun = null;
let gateSequence = 0;
const installedGates = new Set();

async function waitForPageEvaluation(predicate, arg, { timeoutMs = 10000, pollMs = 50, label = 'renderer condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (await page.evaluate(predicate, arg)) return true;
    if (Date.now() < deadline) await sleep(pollMs);
  }
  throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)`);
}

async function invoke(method, value) {
  return page.evaluate(async ({ method, value }) => {
    try { return await window.grokbot[method](value); }
    catch (error) { return { rejected: true, message: error && error.message || String(error) }; }
  }, { method, value });
}

async function scopedState(spaceId, scopeRevision = 1) {
  return invoke('unifiedWorkspaceState', { spaceId, scopeRevision });
}

async function chooseSpace(spaceId, initial = false) {
  if (initial) await more(page, '#btn-space-mode');
  else await page.locator('#space-mode-trigger').click();
  await page.locator(`[data-space-mode-select="${spaceId}"]`).click();
  await page.locator('#org-workspaces-inline').waitFor({ state: 'visible' });
  await page.locator('#org-workspaces-composer-input').waitFor({ state: 'visible' });
  await waitForPageEvaluation(name => document.body.dataset.botMode === 'space' &&
    (document.querySelector('#space-mode-trigger')?.textContent || '').includes(name), spaceNames.get(spaceId) || spaceId,
    { label: 'selected UI space ' + spaceId });
}

async function startInitialMenuDiagnostic() {
  await page.evaluate(() => {
    const startedAt = Date.now();
    const events = [];
    const mutations = [];
    let active = true;
    const maxRecords = 120;
    const trackedIds = ['btn-more', 'more-menu', 'btn-task', 'btn-space-mode', 'task-mask'];
    const nodeSummary = node => {
      if (!(node instanceof Element)) return null;
      const rect = node.getBoundingClientRect();
      return { tag: node.tagName.toLowerCase(), id: node.id || null, role: node.getAttribute('role'),
        ariaLabel: node.getAttribute('aria-label'), className: typeof node.className === 'string' ? node.className.slice(0, 120) : '',
        visible: !!(node.getClientRects().length && rect.width > 0 && rect.height > 0) };
    };
    const stateSnapshot = () => ({ botMode: document.body?.dataset.botMode || null, ouwView: document.body?.dataset.ouwView || null,
      activeElement: nodeSummary(document.activeElement), elements: trackedIds.map(id => {
        const element = document.getElementById(id);
        if (!element) return { id, exists: false };
        const rect = element.getBoundingClientRect();
        return { id, exists: true, className: typeof element.className === 'string' ? element.className.slice(0, 120) : '',
          hidden: !!element.hidden, ariaExpanded: element.getAttribute('aria-expanded'), ariaChecked: element.getAttribute('aria-checked'),
          visible: !!(element.getClientRects().length && rect.width > 0 && rect.height > 0),
          rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } };
      }) });
    const onEvent = event => {
      if (!active || Date.now() - startedAt > 15000 || events.length >= maxRecords) return;
      const target = event.target instanceof Element ? event.target : null;
      const keyEvent = event.type === 'keydown' || event.type === 'keyup';
      const pointerEvent = event.type.startsWith('pointer') || event.type.startsWith('mouse');
      const item = { afterStartMs: Date.now() - startedAt, type: event.type, isTrusted: event.isTrusted, target: nodeSummary(target),
        modifiers: keyEvent ? { meta: event.metaKey, ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey } : undefined,
        keyCode: keyEvent ? event.code : undefined,
        activeElement: nodeSummary(document.activeElement) };
      if (pointerEvent && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
        const hit = document.elementFromPoint(event.clientX, event.clientY);
        item.point = { x: Math.round(event.clientX), y: Math.round(event.clientY) };
        item.hitTarget = nodeSummary(hit);
      }
      events.push(item);
    };
    ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'keydown', 'keyup', 'focusin', 'focusout'].forEach(type =>
      document.addEventListener(type, onEvent, true));
    const mutationSummary = record => {
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      const root = target?.closest('#bot-header, #task-mask');
      if (!root || mutations.length >= maxRecords) return;
      const describe = node => nodeSummary(node);
      mutations.push({ afterStartMs: Date.now() - startedAt, type: record.type, target: nodeSummary(target),
        attribute: record.type === 'attributes' ? record.attributeName : undefined,
        added: Array.from(record.addedNodes || []).map(describe).filter(Boolean).slice(0, 8),
        removed: Array.from(record.removedNodes || []).map(describe).filter(Boolean).slice(0, 8), state: stateSnapshot() });
    };
    const observer = new MutationObserver(records => records.forEach(mutationSummary));
    const header = document.getElementById('bot-header');
    const taskMask = document.getElementById('task-mask');
    for (const target of [header, taskMask]) if (target) observer.observe(target, {
      subtree: true, childList: true, attributes: true,
      attributeFilter: ['class', 'hidden', 'aria-expanded', 'aria-checked', 'aria-hidden', 'style']
    });
    window.__scopeUiInitialMenuDiagnostic = { startedAt, initial: stateSnapshot(), events, mutations, stop() {
      if (active) {
        observer.takeRecords().forEach(mutationSummary);
        observer.disconnect();
        ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'keydown', 'keyup', 'focusin', 'focusout'].forEach(type =>
          document.removeEventListener(type, onEvent, true));
        active = false;
      }
      return { startedAt, finishedAt: new Date().toISOString(), initial: this.initial,
        final: stateSnapshot(), events: events.slice(), mutations: mutations.slice() };
    } };
  });
}

async function collectInitialMenuDiagnostic() {
  if (!page) return;
  const diagnostic = await page.evaluate(() => window.__scopeUiInitialMenuDiagnostic?.stop() || null);
  if (diagnostic) { report.initialMenuDiagnostic = diagnostic; writeReport(); }
}

async function waitForSearch(query) {
  await page.waitForFunction(expected => {
    const input = document.querySelector('.ouw-search-input');
    const box = document.querySelector('.ouw-search-results');
    return !!input && input.value === expected && !!box && box.dataset.searching === 'false' &&
      box.dataset.complete === 'true' && !!box.dataset.queryId;
  }, query, { timeout: 15000 });
  return page.locator('.ouw-search-results').evaluate(node => ({
    queryId: node.dataset.queryId || '', scopeRevision: node.dataset.scopeRevision || '',
    searching: node.dataset.searching === 'true', complete: node.dataset.complete === 'true',
    rows: Array.from(node.querySelectorAll('.ouw-search-result')).map(row => ({
      text: row.textContent || '', path: row.querySelector('.ouw-row-title')?.textContent || ''
    })), statusText: node.querySelector('.ouw-search-status')?.textContent || '',
    emptyText: node.querySelector('.ouw-subtle-empty')?.textContent || ''
  }));
}

async function selectWorkspaceView(view) {
  await page.locator(`#ouw-view-${view}`).click();
  await page.waitForFunction(expected => document.body.dataset.ouwView === expected, view, { timeout: 10000 });
}

async function bindOwnedFolder(spaceId, folder, label) {
  await selectWorkspaceView('files');
  await page.locator('.ouw-small-action').filter({ hasText: 'Bind folder' }).click();
  await waitForPageEvaluation(async ({ spaceId, folder }) => {
    const value = await window.grokbot.unifiedWorkspaceState({ spaceId, scopeRevision: 1 });
    return value.ok && value.roots.some(item => [item.canonicalPath, item.path, item.locator].includes(folder));
  }, { spaceId, folder }, { timeoutMs: 10000, label: 'real folder binding in ' + label });
  const stateResult = await page.evaluate(id => window.grokbot.unifiedWorkspaceState({ spaceId: id, scopeRevision: 1 }), spaceId);
  const binding = stateResult.roots.find(item => [item.canonicalPath, item.path, item.locator].includes(folder));
  assert(binding && binding.id, label + ' folder should be bound through actual native picker and IPC');
  assert.equal(binding.hostId, 'local');
  report.roots.push({ label, spaceId, rootId: binding.id, path: binding.canonicalPath || binding.path || binding.locator });
  await waitForPageEvaluation(async ({ spaceId, rootId }) => {
    const result = await window.grokbot.unifiedWorkspaceIndexStatus({ spaceId, rootId, scopeRevision: 1 });
    return result.ok && result.coverage && result.coverage.status === 'ready' && result.coverage.nameCovered === 1 && result.coverage.contentCovered === 1;
  }, { spaceId, rootId: binding.id }, { timeoutMs: 45000, pollMs: 100, label: 'actual one-file root index ready in ' + label });
  const rootButton = page.locator('.ouw-root-select').filter({ hasText: path.basename(folder) }).first();
  await rootButton.waitFor({ state: 'visible' });
  if (!await rootButton.evaluate(node => node.classList.contains('is-selected'))) await rootButton.click();
  await rootButton.waitFor({ state: 'visible' });
  return binding;
}

async function setNextPicker(folder) {
  const selected = await app.evaluate((_electron, chosen) => {
    globalThis.__openbotScopeUi.picker.next = chosen;
    return chosen;
  }, folder);
  assert.equal(selected, folder);
}

function requestMatches(request, match) {
  if (!request || typeof request !== 'object') return false;
  if (match.spaceId && request.spaceId !== match.spaceId) return false;
  if (match.rootId && request.rootId !== match.rootId) return false;
  if (match.query && request.query !== match.query) return false;
  if (match.refType && request.ref?.type !== match.refType) return false;
  if (match.refId && request.ref?.id !== match.refId) return false;
  return true;
}

async function installIpcGate(channel, match, label) {
  const gateId = `scope-ui-gate-${++gateSequence}`;
  const result = await app.evaluate(({ ipcMain }, { channel, match, label, gateId }) => {
    if (!(ipcMain._invokeHandlers instanceof Map)) throw new Error('Pinned Electron invoke handler registry is unavailable');
    const original = ipcMain._invokeHandlers.get(channel);
    if (typeof original !== 'function') throw new Error('Production IPC handler is missing: ' + channel);
    const fixture = { channel, original, match, label, armed: true, pending: false, released: false, restored: false, actual: null };
    globalThis.__openbotScopeUi.gates.set(gateId, fixture);
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (...args) => {
      const actual = await original(...args);
      const request = args[1];
      const matches = fixture.match;
      const hit = fixture.armed && (!matches.spaceId || request?.spaceId === matches.spaceId) &&
        (!matches.rootId || request?.rootId === matches.rootId) &&
        (!matches.query || request?.query === matches.query) &&
        (!matches.refType || request?.ref?.type === matches.refType) &&
        (!matches.refId || request?.ref?.id === matches.refId);
      if (hit) {
        fixture.armed = false;
        fixture.pending = true;
        const coverage = actual?.coverage && typeof actual.coverage === 'object' ? actual.coverage : null;
        fixture.actual = { ok: actual?.ok === true, spaceId: actual?.spaceId || null,
          queryId: actual?.queryId || null, itemCount: Array.isArray(actual?.items) ? actual.items.length : null,
          entityType: actual?.entity?.type || null, entityId: actual?.entity?.id || null,
          coverageSummary: coverage ? {
            rootId: coverage.rootId == null ? null : String(coverage.rootId),
            status: coverage.status == null ? null : String(coverage.status),
            discovered: Number.isFinite(coverage.discovered) ? coverage.discovered : null,
            nameCovered: Number.isFinite(coverage.nameCovered) ? coverage.nameCovered : null,
            contentCovered: Number.isFinite(coverage.contentCovered) ? coverage.contentCovered : null,
            watcher: coverage.watcher == null ? null : String(coverage.watcher),
            exclusionsCount: Array.isArray(coverage.exclusions) ? coverage.exclusions.length
              : Number.isFinite(coverage.exclusions) ? coverage.exclusions : null,
            updatedAt: coverage.updatedAt == null ? null : coverage.updatedAt
          } : null };
        await new Promise(resolve => { fixture.release = resolve; });
        fixture.pending = false;
        fixture.released = true;
      }
      return actual;
    });
    return { gateId, channel, label, wrapsProductionHandler: true, waitsAfterActualResponse: true, suppliesSyntheticData: false };
  }, { channel, match, label, gateId });
  installedGates.add(gateId);
  report.delayedResponses.push(result);
  writeReport();
  return gateId;
}

async function gateStatus(gateId) {
  return app.evaluate((_electron, id) => {
    const gate = globalThis.__openbotScopeUi.gates.get(id);
    return gate && { pending: gate.pending, armed: gate.armed, released: gate.released, restored: gate.restored, actual: gate.actual };
  }, gateId);
}

async function waitForGatePending(gateId, label) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const status = await gateStatus(gateId);
    if (status?.pending) return status;
    if (status && !status.armed) throw new Error(label + ' matched and released before the wait observed it');
    await sleep(30);
  }
  throw new Error('Timed out waiting for real IPC response gate: ' + label);
}

async function releaseAndRestoreGate(gateId) {
  if (!app || !installedGates.has(gateId)) return;
  await app.evaluate((_electron, id) => {
    const gate = globalThis.__openbotScopeUi.gates.get(id);
    if (!gate) return;
    if (gate.pending && typeof gate.release === 'function') gate.release();
  }, gateId);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const status = await gateStatus(gateId);
    if (!status || !status.pending) break;
    await sleep(25);
  }
  await app.evaluate(({ ipcMain }, id) => {
    const gate = globalThis.__openbotScopeUi.gates.get(id);
    if (!gate || gate.restored) return;
    if (gate.pending) throw new Error('Cannot restore IPC handler while held response is still pending');
    ipcMain.removeHandler(gate.channel);
    ipcMain.handle(gate.channel, gate.original);
    gate.restored = true;
  }, gateId);
  const status = await gateStatus(gateId);
  assert.equal(status?.restored, true, 'test gate must restore the exact original production IPC handler');
  installedGates.delete(gateId);
  const evidenceRecord = report.delayedResponses.find(item => item.gateId === gateId);
  if (evidenceRecord) Object.assign(evidenceRecord, { actualProductionResponse: status.actual, released: status.released, restored: status.restored });
  writeReport();
}

async function screenshot(name) {
  await page.screenshot({ path: path.join(evidence, name + '.png'), animations: 'disabled' });
  report.screenshots.push(name + '.png');
  writeReport();
}

async function rootIndexLayout(label, expectedActions = null) {
  const layout = await page.locator('.ouw-root-group').first().evaluate(group => {
    const list = document.querySelector('#ouw-list-panel');
    const row = group.querySelector('.ouw-root-index-row');
    const coverage = row?.querySelector('.ouw-root-coverage');
    const error = row?.querySelector('.ouw-root-index-error');
    const actions = row?.querySelector('.ouw-root-index-actions');
    const box = element => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
        width: rect.width, height: rect.height, clientWidth: element.clientWidth, scrollWidth: element.scrollWidth,
        clientHeight: element.clientHeight, scrollHeight: element.scrollHeight,
        whiteSpace: style.whiteSpace, overflowWrap: style.overflowWrap };
    };
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      locale: window.OpenBotI18n?.locale || document.documentElement.lang,
      list: box(list), group: box(group), row: box(row), coverage: box(coverage), error: box(error), actions: box(actions),
      coverageText: coverage?.textContent?.trim() || '', errorText: error?.textContent?.trim() || '',
      buttons: Array.from(actions?.querySelectorAll('button') || []).map(button => {
        const rect = button.getBoundingClientRect();
        return { text: button.textContent.trim(), disabled: button.disabled,
          left: rect.left, right: rect.right, width: rect.width, height: rect.height,
          visible: !!(rect.width && rect.height && (!button.checkVisibility || button.checkVisibility())) };
      })
    };
  });
  report.scopeRevocationLayouts.push({ label, ...layout });
  writeReport();
  assert(layout.row && layout.coverage && layout.list, label + ' must render folder index details');
  assert(layout.coverage.width >= 100, label + ' must leave enough line width to read status: ' + JSON.stringify(layout));
  assert(layout.coverage.scrollWidth <= layout.coverage.clientWidth + 1, label + ' status must not overflow horizontally: ' + JSON.stringify(layout));
  assert(layout.coverage.scrollHeight <= layout.coverage.clientHeight + 1, label + ' status must not be clipped vertically: ' + JSON.stringify(layout));
  assert(layout.row.right <= layout.list.right + 1, label + ' index row must stay inside the sidebar: ' + JSON.stringify(layout));
  assert(layout.list.scrollWidth <= layout.list.clientWidth + 1, label + ' sidebar list must not overflow horizontally: ' + JSON.stringify(layout));
  for (const node of [layout.error, layout.actions, ...layout.buttons]) {
    if (!node) continue;
    assert(node.right <= layout.list.right + 1, label + ' recovery content must stay inside the sidebar: ' + JSON.stringify(layout));
  }
  if (expectedActions) {
    assert.deepEqual(layout.buttons.map(button => button.text), expectedActions, label + ' must show exactly the expected localized recovery actions');
    assert(layout.buttons.every(button => button.visible && !button.disabled && button.height >= 22),
      label + ' recovery actions must be visible, enabled, and large enough to activate: ' + JSON.stringify(layout));
  }
  return layout;
}

function assertRevokedCoverageMinimal(layout, label, localeLabel) {
  const expectedCoverage = localeLabel === 'zh-CN' ? '权限已撤回' : 'Access revoked';
  const expectedError = localeLabel === 'zh-CN' ? '目录访问已撤销' : 'Folder access was revoked';
  assert.equal(layout.coverageText, expectedCoverage, label + ' must show only the localized revoked status');
  assert.equal(layout.errorText, expectedError, label + ' must retain the localized revoked-root diagnostic');
  assert.doesNotMatch(`${layout.coverageText} ${layout.errorText}`,
    /\b(?:names|content|watcher|exclusions)\b|名称|内容|监视器|排除规则|\b\d+\s*\/\s*\d+\b|(?:19|20)\d{2}[/-]\d{1,2}/i,
    label + ' must not retain prior index counts, watcher/exclusion details, or timestamps');
}

async function setOwnedWindowSize(width, height) {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(size.width, size.height), { width, height });
  await page.waitForFunction(expected => window.innerWidth === expected, width, { timeout: 10000 });
  await sleep(100);
}

async function captureRevokedRootMatrix(localeLabel, expectedActions, diagnosticPattern) {
  for (const [width, height] of [[980, 760], [1280, 860], [1440, 940]]) {
    await setOwnedWindowSize(width, height);
    const label = `scope-a-root-revoked-${localeLabel}-${width}`;
    const layout = await rootIndexLayout(label, expectedActions);
    assertRevokedCoverageMinimal(layout, label, localeLabel);
    assert(diagnosticPattern.test(layout.errorText), label + ' must retain its expected revoked-root diagnostic: ' + JSON.stringify(layout));
    for (const action of expectedActions) await page.getByRole('button', { name: action, exact: true }).click({ trial: true });
    const activePageCount = await page.locator('.ouw-page:not([hidden])').count();
    if (localeLabel === 'zh-CN' && activePageCount === 0) {
      report.mainPageRetryReachability.push({ locale: localeLabel,
        viewport: await page.evaluate(() => ({ width: innerWidth, height: innerHeight })),
        status: 'not-applicable', activePageCount,
        reason: 'normal Chinese restart has no active FileRef page; localized sidebar Retry status is verified separately' });
      writeReport();
    } else {
      await verifyMainPageRetryReachability(localeLabel, { saveScrolledScreenshot: width === 1440 });
    }
    await screenshot(label);
  }
  assert.equal(report.mainPageRetryReachability.filter(item => item.locale === localeLabel).length, 3,
    localeLabel + ' must record main-page Retry applicability at all three matrix widths');
  await setOwnedWindowSize(1440, 940);
}

async function verifyMainPageRetryReachability(localeLabel, { saveScrolledScreenshot = false } = {}) {
  const activePage = page.locator('.ouw-page:not([hidden])');
  await activePage.waitFor({ state: 'visible' });
  const retry = activePage.getByRole('button', { name: /^(Retry|重试)$/ });
  assert.equal(await retry.count(), 1, 'the visible revoked-file page must expose one main-page Retry, separate from sidebar index actions');
  const before = await retry.evaluate(button => {
    const host = button.closest('.ouw-page-host');
    const hostRect = host.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    return { buttonText: button.textContent.trim(), buttonTop: buttonRect.top, buttonBottom: buttonRect.bottom,
      hostTop: hostRect.top, hostBottom: hostRect.bottom, scrollTop: host.scrollTop,
      scrollHeight: host.scrollHeight, clientHeight: host.clientHeight,
      fullyInsideHost: buttonRect.top >= hostRect.top - 1 && buttonRect.bottom <= hostRect.bottom + 1 };
  });
  await retry.scrollIntoViewIfNeeded();
  const after = await retry.evaluate(button => {
    const host = button.closest('.ouw-page-host');
    const hostRect = host.getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    return { buttonText: button.textContent.trim(), disabled: button.disabled,
      button: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height },
      host: { top: hostRect.top, bottom: hostRect.bottom, scrollTop: host.scrollTop,
        scrollHeight: host.scrollHeight, clientHeight: host.clientHeight, overflowY: getComputedStyle(host).overflowY },
      fullyInsideHost: rect.top >= hostRect.top - 1 && rect.bottom <= hostRect.bottom + 1 };
  });
  const record = { locale: localeLabel, viewport: await page.evaluate(() => ({ width: innerWidth, height: innerHeight })),
    before, after, trialClickCompleted: false };
  report.mainPageRetryReachability.push(record);
  writeReport();
  assert.match(after.buttonText, /^(Retry|重试)$/);
  assert.equal(after.disabled, false, 'the main-page Retry must be enabled');
  assert(after.button.height > 0 && after.fullyInsideHost,
    'scrolling the page host must bring main-page Retry fully into its viewport: ' + JSON.stringify(record));
  if (!before.fullyInsideHost) {
    assert(after.host.scrollHeight > after.host.clientHeight,
      'a clipped main-page Retry must be reachable through host scrolling: ' + JSON.stringify(record));
  }
  await retry.click({ trial: true });
  record.trialClickCompleted = true;
  writeReport();
  if (saveScrolledScreenshot) await screenshot(`scope-a-root-revoked-main-page-retry-scroll-${localeLabel}`);
  await page.locator('.ouw-page-host').first().evaluate((host, scrollTop) => { host.scrollTop = scrollTop; }, before.scrollTop);
  await page.waitForFunction(expected => {
    const host = document.querySelector('.ouw-page-host');
    return !!host && Math.abs(host.scrollTop - expected) < 1;
  }, before.scrollTop, { timeout: 5000 });
}

async function collectRuntimeEvidence() {
  if (!app || !activeRun) return;
  const observed = await app.evaluate(() => ({
    pickerCalls: globalThis.__openbotScopeUi?.picker?.calls?.slice() || [],
    blockedNetworkAttempts: globalThis.__openbotScopeUi?.blockedRequests?.slice() || []
  }));
  Object.assign(activeRun, observed);
  report.pickerCalls = report.runs.flatMap(run => run.pickerCalls || []);
  report.blockedNetworkAttempts = report.runs.flatMap(run => run.blockedNetworkAttempts || []);
}

async function closeAndArchive({ removeProfile = true } = {}) {
  if (!app) return;
  const closing = app;
  for (const gateId of [...installedGates]) await releaseAndRestoreGate(gateId);
  await collectRuntimeEvidence();
  closingProof = await gracefulClose(closing, evidence);
  if (activeRun) activeRun.exit = closingProof;
  app = null;
  page = null;
  const archive = await waitForProfileArchive({ home: profile, archiveRoot: recovery, timeoutMs: 120000 });
  assert.equal(archive.status, 'complete', 'the isolated workspace profile must finish normal-exit archive');
  const marker = JSON.parse(fs.readFileSync(path.join(profile, '.unified-workspace-profile.json'), 'utf8'));
  assert(marker.lastPostUpgradeArchive, 'profile marker must include the completed post-exit archive');
  const receipt = path.join(evidence, 'archive-' + closingProof.pid + '.json');
  fs.copyFileSync(path.join(recovery, 'shutdown-pending.json'), receipt, fs.constants.COPYFILE_EXCL);
  report.archive = { ...archive, markerArchive: marker.lastPostUpgradeArchive, normalExit: closingProof?.exitCode === 0 && closingProof?.signalCode === null,
    pid: closingProof.pid, receipt };
  report.archiveReceipts.push(report.archive);
  if (activeRun) activeRun.archive = report.archive;
  activeRun = null;
  writeReport();
  if (removeProfile) {
    fs.rmSync(profile, { recursive: true, force: true });
    report.profileRemoved = !fs.existsSync(profile);
  }
}

async function launchOwnedApp(label) {
    app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 45000 });
    exitPromise = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
    page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => report.pageErrors.push(error.message));
    page.on('request', request => { if (/^https?:/i.test(request.url())) report.externalRequests.push(request.url()); });
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
    await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(1440, 940); window.show(); });
    await page.locator('#chat-input').waitFor({ state: 'attached' });
    const identity = await app.evaluate(({ app }) => ({ appPath: app.getAppPath(), userData: app.getPath('userData'),
      version: app.getVersion(), packaged: app.isPackaged, pid: process.pid, executable: process.execPath }));
    report.identity = report.identity || identity;
    activeRun = { label, identity, pickerCalls: [], blockedNetworkAttempts: [], exit: null, archive: null };
    report.runs.push(activeRun);
    assert.equal(identity.userData, profile, 'Electron must use the owned isolated profile');
    assert.equal(identity.packaged, Boolean(selectedApp), 'source/package mode must match selected target');
    if (selectedApp) assert.equal(fs.realpathSync(identity.executable), fs.realpathSync(executable), 'selected packaged app must actually run');
    activeRun.runtimeInfo = await page.evaluate(() => window.grokbot.info());
    report.runtimeInfo = report.runtimeInfo || activeRun.runtimeInfo;
    assert.equal(activeRun.runtimeInfo.runtime.build.sourceSha256, sourceStart.sourceSha256,
      'runtime source fingerprint must match the tested checkout');
    await app.evaluate(({ dialog, ipcMain, session }) => {
      globalThis.__openbotScopeUi = { picker: { next: null, calls: [] }, gates: new Map(), blockedRequests: [] };
      const originalPicker = dialog.showOpenDialog.bind(dialog);
      dialog.showOpenDialog = async (...args) => {
        const options = args.find(value => value && typeof value === 'object' && Array.isArray(value.properties));
        if (options && options.properties.includes('openDirectory')) {
          const chosen = globalThis.__openbotScopeUi.picker.next;
          if (!chosen || !fsPathIsOwned(chosen)) throw new Error('Folder picker has no owned directory selection');
          globalThis.__openbotScopeUi.picker.next = null;
          globalThis.__openbotScopeUi.picker.calls.push({ title: options.title || '', chosen, at: new Date().toISOString() });
          return { canceled: false, filePaths: [chosen] };
        }
        return originalPicker(...args);
      };
      function fsPathIsOwned(chosen) {
        return chosen === globalThis.__openbotScopeUi.ownedA || chosen === globalThis.__openbotScopeUi.ownedB;
      }
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
        globalThis.__openbotScopeUi.blockedRequests.push({ url: details.url, type: details.resourceType });
        callback({ cancel: true });
      });
      const registry = ipcMain._invokeHandlers;
      if (!(registry instanceof Map)) throw new Error('Pinned Electron IPC invoke registry unavailable');
      return { appPath: process.resourcesPath, pid: process.pid, networkBlocked: true };
    });
    await app.evaluate((_electron, paths) => {
      globalThis.__openbotScopeUi.ownedA = paths.a;
      globalThis.__openbotScopeUi.ownedB = paths.b;
    }, { a: folderA, b: folderB });
}

(async () => {
  try {
    await launchOwnedApp('initial');

    const createdA = await invoke('orgWorkspaceCreate', { name: 'Owned scope A', leaderBotId: botId, memberBotIds: [botId] });
    assert.equal(createdA.rejected, undefined, JSON.stringify(createdA));
    const spaceA = createdA.spaces.at(-1);
    const createdB = await invoke('orgWorkspaceCreate', { name: 'Owned scope B', leaderBotId: botId, memberBotIds: [botId] });
    assert.equal(createdB.rejected, undefined, JSON.stringify(createdB));
    const spaceB = createdB.spaces.at(-1);
    report.spaces = { a: { id: spaceA.id, name: spaceA.name }, b: { id: spaceB.id, name: spaceB.name } };
    spaceNames.set(spaceA.id, spaceA.name);
    spaceNames.set(spaceB.id, spaceB.name);

    const createThread = async (space, title, draftText) => {
      const snapshot = await scopedState(space.id, 1);
      assert.equal(snapshot.ok, true, 'service must resolve real BOT instances in ' + space.name);
      const botInstance = snapshot.bots.find(item => item.botId === botId);
      assert(botInstance && botInstance.id, 'same shared BOT must project a distinct instance in ' + space.name);
      const created = await invoke('unifiedWorkspaceCommand', { spaceId: space.id, scopeRevision: 1,
        operationId: uniqueOperation('thread'), action: 'createThread', botRef: { type: 'BotInstanceRef', id: botInstance.id }, title });
      assert.equal(created.ok, true, 'actual workspace service must create ' + title + ': ' + JSON.stringify(created));
      const saved = await invoke('unifiedWorkspaceCommand', { spaceId: space.id, scopeRevision: 1,
        operationId: uniqueOperation('draft'), action: 'saveDraft', threadId: created.entity.id, composerKind: 'text',
        draft: { text: draftText, selectionStart: 0, selectionEnd: 0, scrollTop: 0 } });
      assert.equal(saved.ok, true, 'actual workspace transcript service must save ' + title + ' draft');
      report.scopedInstances.push({ spaceId: space.id, botRefId: botInstance.id, instanceId: botInstance.instanceId || null,
        threadId: created.entity.id, title, draftText });
      return { botInstance, thread: created.entity };
    };
    const aThread = await createThread(spaceA, 'Scope A private thread', 'SPACE_A_DRAFT');
    const bThread = await createThread(spaceB, 'Scope B private thread', 'SPACE_B_DRAFT');
    assert.notEqual(aThread.botInstance.id, bThread.botInstance.id, 'one global BOT must map to distinct space BOT instance refs');
    assert.notEqual(aThread.thread.id, bThread.thread.id, 'same BOT must own distinct space-local thread IDs');
    const aDetail = await invoke('unifiedWorkspaceDetail', { spaceId: spaceA.id, scopeRevision: 1, ref: { type: 'Thread', id: aThread.thread.id } });
    const bDetail = await invoke('unifiedWorkspaceDetail', { spaceId: spaceB.id, scopeRevision: 1, ref: { type: 'Thread', id: bThread.thread.id } });
    assert.equal(aDetail.draft?.text, 'SPACE_A_DRAFT');
    assert.equal(bDetail.draft?.text, 'SPACE_B_DRAFT');
    record('the same BOT has distinct real space instances, threads, and persisted drafts');

    await startInitialMenuDiagnostic();
    await chooseSpace(spaceA.id, true);
    await collectInitialMenuDiagnostic();
    const uiBotPicker = page.locator('#org-workspaces-bot');
    if (await uiBotPicker.inputValue() !== botId) await uiBotPicker.selectOption(botId);
    await page.locator('#org-workspaces-mode-private').click();
    await page.locator('#org-workspaces-composer-input').waitFor({ state: 'visible' });
    await setNextPicker(folderA);
    const rootA = await bindOwnedFolder(spaceA.id, folderA, 'space-a');
    const aReadyLayout = await rootIndexLayout('scope-a-index-ready-1440');
    assert.match(aReadyLayout.coverageText, /Index ready|索引就绪|ready/i, 'normal root coverage must remain readable after the recovery layout change');
    assert.equal(aReadyLayout.errorText, '', 'normal index coverage must not gain a recovery error');
    const nameHitA = await page.evaluate(async ({ spaceId, rootId }) => window.grokbot.unifiedWorkspaceSearch({
      spaceId, rootIds: [rootId], queryId: 'scope-ui-direct-check-a', scopeRevision: 1,
      query: 'scope-a-unique-hit.txt', kind: 'name', limit: 10
    }), { spaceId: spaceA.id, rootId: rootA.id });
    assert.equal(nameHitA.ok, true); assert.equal(nameHitA.items.length, 1); assert.equal(nameHitA.complete, true);
    record('space A folder is bound and returned by the real scoped file search');

    const aSearch = await selectWorkspaceView('files').then(async () => {
      const input = page.locator('.ouw-search-input');
      await input.fill('scope-a-unique-hit.txt');
      return waitForSearch('scope-a-unique-hit.txt');
    });
    assert.equal(aSearch.rows.length, 1);
    assert.match(aSearch.rows[0].path, /scope-a-unique-hit\.txt/);
    await page.locator('.ouw-search-result').click();
    await page.locator('.ouw-file-content').filter({ hasText: 'SPACE_A_FILE_BODY_MARKER' }).waitFor({ state: 'visible' });
    await screenshot('scope-a-open-file');
    record('real search result opens the matching FileRef and renders only space A content');

    await chooseSpace(spaceB.id);
    await waitForPageEvaluation(() => !document.querySelector('.ouw-page:not([hidden])') &&
      !document.querySelector('.ouw-search-result') && !document.querySelector('.ouw-file-content'), null,
      { label: 'scope change clears prior detail, result rows, and preview content' });
    await page.locator('#org-workspaces-bot').selectOption(botId);
    await page.locator('#org-workspaces-mode-private').click();
    await page.locator('#org-workspaces-composer-input').waitFor({ state: 'visible' });
    await setNextPicker(folderB);
    const rootB = await bindOwnedFolder(spaceB.id, folderB, 'space-b');
    await selectWorkspaceView('files');
    assert.equal(await page.locator('.ouw-root-group').count(), 1, 'space B should expose only its own root count');
    assert.match(await page.locator('.ouw-root-group').innerText(), /authorized-space-b/);
    assert.doesNotMatch(await page.locator('#ouw-list-panel').innerText(), /authorized-space-a|SPACE_A_FILE_BODY_MARKER|scope-a-unique-hit/);
    assert.equal(await page.locator('.ouw-search-input').inputValue(), '', 'space B must not inherit space A search text');
    const bSearch = await page.locator('.ouw-search-input').fill('scope-b-unique-hit.txt').then(() => waitForSearch('scope-b-unique-hit.txt'));
    assert.equal(bSearch.rows.length, 1);
    assert.match(bSearch.rows[0].path, /scope-b-unique-hit\.txt/);
    assert.equal((await page.locator('.ouw-search-results').getAttribute('data-complete')), 'true');
    await screenshot('scope-b-isolated-results');
    record('switching spaces clears A detail/search/coverage counts and B renders only its own root and hit');

    await chooseSpace(spaceA.id);
    await page.locator('#org-workspaces-bot').selectOption(botId);
    await page.locator('#org-workspaces-mode-private').click();
    await selectWorkspaceView('files');
    await page.locator('.ouw-search-input').fill('');
    await page.waitForFunction(() => !document.querySelector('.ouw-search-results') ||
      document.querySelector('.ouw-search-results').dataset.searching === 'false' && !document.querySelector('.ouw-search-result'));
    const delayedSearch = 'scope-a-delayed-marker.txt';
    const searchGate = await installIpcGate('unified-workspace:search', { spaceId: spaceA.id, query: delayedSearch }, 'old A search reply after switching to B');
    await page.locator('.ouw-search-input').fill(delayedSearch);
    const heldSearch = await waitForGatePending(searchGate, 'scope A search');
    assert.equal(heldSearch.actual?.ok, true, 'gate must hold the real service search response');
    assert.equal(heldSearch.actual?.itemCount, 0, 'actual old query is a complete no-hit response');
    await chooseSpace(spaceB.id);
    await waitForPageEvaluation(() => !document.querySelector('.ouw-search-result') && !document.querySelector('.ouw-page:not([hidden])'), null,
      { label: 'B scope clears UI while real A search response is held' });
    await releaseAndRestoreGate(searchGate);
    await page.waitForTimeout(150);
    assert.equal(await page.locator('.ouw-search-result').count(), 0, 'late A search must not repopulate B results');
    assert.doesNotMatch(await page.locator('#ouw-list-panel').innerText(), /scope-a-delayed-marker|scope-a-unique-hit/);
    record('a delayed real no-hit search response from A cannot restore its query or coverage into B');

    await chooseSpace(spaceA.id);
    await selectWorkspaceView('projects');
    const aRow = page.locator('.ouw-thread-row').filter({ hasText: 'Scope A private thread' });
    await aRow.waitFor({ state: 'visible' });
    const detailGate = await installIpcGate('unified-workspace:detail', {
      spaceId: spaceA.id, refType: 'Thread', refId: aThread.thread.id
    }, 'old A thread detail after opening B thread');
    await aRow.click();
    const heldDetail = await waitForGatePending(detailGate, 'scope A thread detail');
    assert.equal(heldDetail.actual?.ok, true, 'gate must hold the real service Thread detail response');
    assert.equal(heldDetail.actual?.entityId, aThread.thread.id);
    await chooseSpace(spaceB.id);
    await selectWorkspaceView('projects');
    const bRow = page.locator('.ouw-thread-row').filter({ hasText: 'Scope B private thread' });
    await bRow.waitFor({ state: 'visible' });
    await bRow.click();
    await page.waitForFunction(threadId => document.querySelector('[data-ouw-title]')?.textContent === 'Scope B private thread' &&
      document.querySelector('.ouw-composer-host')?.dataset.threadId === threadId, bThread.thread.id, { timeout: 15000 });
    await page.locator('.ouw-composer-input').fill('B_COMPOSER_OWNED_TEXT');
    const beforeLateDetail = await page.locator('.ouw-composer-host').evaluate(node => ({ threadId: node.dataset.threadId,
      page: document.querySelector('.ouw-page:not([hidden])')?.dataset.ouwPage || '', value: document.querySelector('.ouw-composer-input')?.value || '' }));
    await releaseAndRestoreGate(detailGate);
    await page.waitForTimeout(150);
    const afterLateDetail = await page.locator('.ouw-composer-host').evaluate(node => ({ threadId: node.dataset.threadId,
      page: document.querySelector('.ouw-page:not([hidden])')?.dataset.ouwPage || '', value: document.querySelector('.ouw-composer-input')?.value || '' }));
    assert.deepEqual(afterLateDetail, beforeLateDetail, 'late A detail must not repaint or take over B page/composer');
    assert.equal(afterLateDetail.threadId, bThread.thread.id);
    assert.doesNotMatch(await page.locator('[data-ouw-title]').innerText(), /Scope A private thread/);
    record('a delayed real A Thread detail cannot repaint the B page or take the shared composer');

    await chooseSpace(spaceA.id);
    await page.locator('#org-workspaces-bot').selectOption(botId);
    await page.locator('#org-workspaces-mode-private').click();
    const statusGate = await installIpcGate('unified-workspace:index-status', {
      spaceId: spaceA.id, rootId: rootA.id
    }, 'real successful A root IndexStatus held across root revocation');
    await selectWorkspaceView('files');
    await page.locator('.ouw-root-group').waitFor({ state: 'visible' });
    const heldStatus = await waitForGatePending(statusGate, 'real successful A root IndexStatus response');
    assert.equal(heldStatus.actual?.ok, true, 'gate must hold the real production IndexStatus response');
    const heldCoverage = heldStatus.actual?.coverageSummary;
    assert(heldCoverage, 'real production IndexStatus response must include its actual coverage summary');
    assert.equal(heldCoverage.rootId, rootA.id, 'held coverage must identify the exact revoked root');
    assert.equal(heldCoverage.status, 'ready', 'held IndexStatus must be a successful ready response before revoke');
    assert.equal(heldCoverage.discovered, 1);
    assert.equal(heldCoverage.nameCovered, 1);
    assert.equal(heldCoverage.contentCovered, 1);
    assert(heldCoverage.watcher, 'held IndexStatus must capture its actual watcher state');
    assert(heldCoverage.exclusionsCount > 0, 'held IndexStatus must capture actual exclusion metadata');
    assert(heldCoverage.updatedAt, 'held IndexStatus must capture its actual update time');
    await page.locator('.ouw-search-input').fill('scope-a-unique-hit.txt');
    const revocationSearch = await waitForSearch('scope-a-unique-hit.txt');
    assert.equal(revocationSearch.rows.length, 1);
    await page.locator('.ouw-search-result').click();
    await page.locator('.ouw-file-content').filter({ hasText: 'SPACE_A_FILE_BODY_MARKER' }).waitFor({ state: 'visible' });
    const revokeScope = { spaceId: spaceA.id, scopeRevision: Number(revocationSearch.scopeRevision) };
    assert(Number.isSafeInteger(revokeScope.scopeRevision) && revokeScope.scopeRevision >= 0);
    const revoked = await invoke('unifiedWorkspaceCommand', { ...revokeScope, operationId: uniqueOperation('root-revoke'),
      action: 'revokeRoot', rootId: rootA.id });
    assert.equal(revoked.ok, true, 'actual authorized revokeRoot command should complete');
    await waitForPageEvaluation(() => !document.querySelector('.ouw-file-content') && !document.querySelector('.ouw-search-result') &&
      !!document.querySelector('.ouw-page-error'), null, { timeoutMs: 15000, label: 'revoked open file content and matching search disappear' });
    await releaseAndRestoreGate(statusGate);
    await page.waitForTimeout(150);
    const revokedState = await page.evaluate(spaceId => window.grokbot.unifiedWorkspaceState({ spaceId, scopeRevision: 1 }), spaceA.id);
    assert.equal(revokedState.ok, true);
    assert.equal(revokedState.roots.find(item => item.id === rootA.id)?.status, 'revoked');
    assert.doesNotMatch(await page.locator('.ouw-content').innerText(), /SPACE_A_FILE_BODY_MARKER/);
    await captureRevokedRootMatrix('en', ['Retry status'], /folder access was revoked/i);
    record('actual root revocation removes the open file body and its search result from the renderer');
    record('English same-session root revocation clears index metadata, rejects the late real successful status, and leaves Retry status only');

    const chinesePreference = await page.evaluate(() => window.grokbot.setLanguage('zh-CN'));
    assert.equal(chinesePreference.ok, true);
    assert.equal(chinesePreference.requiresRestart, true, 'the saved language preference must apply at normal restart');
    await closeAndArchive({ removeProfile: false });
    await launchOwnedApp('scope-revocation-chinese');
    const chineseRuntime = await page.evaluate(async () => ({
      appearance: await window.grokbot.getAppearance(), locale: window.OpenBotI18n.locale,
      documentLanguage: document.documentElement.lang
    }));
    assert.equal(chineseRuntime.appearance.activeLanguage, 'zh-CN');
    assert.equal(chineseRuntime.locale, 'zh-CN');
    assert.equal(chineseRuntime.documentLanguage, 'zh-CN');
    const restoredScope = await page.evaluate(() => ({
      mode: document.body.dataset.botMode,
      spaceId: window.OpenBotOrgWorkspaces?.getSelection()?.spaceId || null
    }));
    if (restoredScope.mode !== 'space' || restoredScope.spaceId !== spaceA.id) {
      await chooseSpace(spaceA.id, restoredScope.mode !== 'space');
    }
    await page.locator('#org-workspaces-bot').selectOption(botId);
    await page.locator('#org-workspaces-mode-private').click();
    await selectWorkspaceView('files');
    await page.locator('.ouw-root-group').waitFor({ state: 'visible' });
    const chineseRevokedState = await scopedState(spaceA.id, 1);
    assert.equal(chineseRevokedState.ok, true);
    assert.equal(chineseRevokedState.roots.find(item => item.id === rootA.id)?.status, 'revoked');
    await captureRevokedRootMatrix('zh-CN', ['重试状态'], /目录访问已撤销/);
    record('after normal restart the revoked-root snapshot clears old index metadata and Chinese recovery shows Retry status only at 980, 1280 and 1440 pixels');

    await chooseSpace(spaceB.id);
    await page.locator('#org-workspaces-bot').selectOption(botId);
    await page.locator('#org-workspaces-mode-private').click();
    await page.locator('#org-workspaces-assets-open').click();
    await page.locator('#org-workspaces-assets-panel').waitFor({ state: 'visible' });
    await page.locator('#org-workspaces-assets-panel .org-workspaces-assets-title').waitFor({ state: 'visible' });
    assert.match(await page.locator('#org-workspaces-assets-panel').innerText(), /Assets & skills|资料与技能/);
    await page.locator('#org-workspaces-assets-panel .org-workspaces-assets-top button').click();
    await page.locator('#org-workspaces-assets-panel').waitFor({ state: 'detached' });
    record('the existing per-space Assets & skills entrypoint opens and returns to the inline chat');

    await page.locator('#space-mode-trigger').click();
    await page.locator('[data-space-mode-all]').click();
    await waitForPageEvaluation(() => document.body.dataset.botMode === 'all' && document.querySelector('#chat-view') && !document.querySelector('#chat-view').classList.contains('hidden'), null,
      { label: 'return to all-Bot mode for legacy entrypoints' });
    await more(page, '#btn-team-mode');
    await page.locator('#team-mode-dialog').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#team-mode-dialog').getAttribute('aria-hidden'), 'false');
    await page.locator('#team-mode-close').click();
    await page.locator('#team-mode-dialog').waitFor({ state: 'hidden' });
    record('the original More → Team mode entrypoint opens and closes');

    await page.locator('#btn-organize').click();
    await page.locator('#org-drawer').waitFor({ state: 'visible' });
    await page.locator('[data-org-tab="screens"]').click();
    await page.locator('[data-org-screen-workspace]').waitFor({ state: 'visible' });
    await page.locator('#org-screen-preview').waitFor({ state: 'visible' });
    await page.locator('[data-org-screen-workspace] [data-screen-select="scope-ui-owned-node-bot"]').click();
    await page.locator('[data-ob-desktop]').waitFor({ state: 'visible' });
    assert(await page.locator('#org-screen-preview .screen-workspace-placeholder').count() + await page.locator('#org-screen-preview img').count() > 0,
      'legacy Browser screen entrypoint should expose its preview surface');
    assert(await page.locator('[data-ob-desktop] .ob-desktop-placeholder').count() + await page.locator('[data-ob-desktop] [data-ob-desktop-img]').count() > 0,
      'legacy Desktop entrypoint should expose its independent surface');
    await screenshot('legacy-browser-desktop-entrypoints');
    await page.locator('#org-close').click();
    await page.locator('#org-drawer').waitFor({ state: 'hidden' });
    record('the original Workspace → Screens surface reaches Browser screen and Desktop controls without starting either');

    await page.locator('[data-view="space"]').click();
    await page.waitForFunction(() => document.body.dataset.view === 'space' && !document.querySelector('#space-view').classList.contains('hidden'));
    await page.locator('#space-view [data-openbot-browser]').waitFor({ state: 'visible' });
    await page.locator('#space-view [data-openbot-browser]').evaluate(node => {
      if (node.dataset.browserId === undefined && node.dataset.botId === undefined) throw new Error('Built-in Browser mount has no BOT owner identity');
    });
    await page.locator('.view-switch > [data-view="chat"]').click();
    await page.waitForFunction(() => document.body.dataset.view === 'chat');
    record('the original Space view still reaches its owned embedded Browser surface');

    await more(page, '#toggle-config');
    await page.locator('#config-panel:not(.collapsed) #cfg-name').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#cfg-name').inputValue(), 'Owned shared scope BOT');
    record('the original More → Bot settings rightbar remains reachable for the selected BOT');

    await screenshot('legacy-entrypoints-complete');
    // NAV04: save a real non-personal space, then observe its restoration.
    // Do not reselect the space or navigation view after the normal restart.
    await chooseSpace(spaceB.id, true);
    await page.locator('#org-workspaces-bot').selectOption(botId);
    await page.locator('#org-workspaces-mode-private').click();
    await selectWorkspaceView('files');
    const selectedBRoot = page.locator('.ouw-root-select').filter({ hasText: path.basename(folderB) });
    if (!await selectedBRoot.evaluate(node => node.classList.contains('is-selected'))) await selectedBRoot.click();
    await page.locator('.ouw-search-input').fill('scope-b-unique-hit.txt');
    await waitForSearch('scope-b-unique-hit.txt');
    await waitForPageEvaluation(async ({ spaceId, rootId, botId }) => {
      const saved = await window.grokbot.loadState();
      const scoped = await window.grokbot.unifiedWorkspaceState({ spaceId, scopeRevision: 1 });
      return saved.botMode === 'space' && saved.activeSpaceId === spaceId && saved.activeId === botId &&
        scoped.ok && scoped.preferences.navigationView === 'files' && scoped.preferences.selectedRootId === rootId &&
        scoped.preferences.queries?.text === 'scope-b-unique-hit.txt';
    }, { spaceId: spaceB.id, rootId: rootB.id, botId }, { label: 'space B selection and Files preferences are durably saved' });
    const readRestartSelection = async () => {
      const saved = await page.evaluate(() => window.grokbot.loadState());
      const scoped = await scopedState(spaceB.id, 1);
      assert.equal(scoped.ok, true);
      const visible = await page.evaluate(() => {
        const selection = window.OpenBotOrgWorkspaces.getSelection();
        return {
          botMode: document.body.dataset.botMode,
          navigationView: document.body.dataset.ouwView,
          selection: { spaceId: selection.spaceId, botId: selection.botId },
          selectedRootLabel: document.querySelector('.ouw-root-select.is-selected .ouw-row-title')?.textContent || ''
        };
      });
      return {
        saved: { botMode: saved.botMode, activeSpaceId: saved.activeSpaceId, activeId: saved.activeId },
        visible,
        scoped: { spaceId: scoped.spaceId, selectedRootId: scoped.preferences.selectedRootId,
          navigationView: scoped.preferences.navigationView, query: scoped.preferences.queries?.text,
          rootIds: scoped.roots.map(item => item.id).sort(), botRefIds: scoped.bots.map(item => item.id).sort(),
          threadIds: scoped.threads.map(item => item.id).sort(), taskIds: scoped.tasks.map(item => item.id).sort() }
      };
    };
    const beforeRestart = await readRestartSelection();
    assert.equal(beforeRestart.visible.selection.spaceId, spaceB.id);
    assert.equal(beforeRestart.visible.selection.botId, botId);
    assert.deepEqual(beforeRestart.scoped.rootIds, [rootB.id]);
    assert(beforeRestart.scoped.botRefIds.includes(bThread.botInstance.id));
    assert(!beforeRestart.scoped.botRefIds.includes(aThread.botInstance.id));
    assert(beforeRestart.scoped.threadIds.includes(bThread.thread.id));
    assert(!beforeRestart.scoped.threadIds.includes(aThread.thread.id));
    report.spaceSelectionRestart = { before: beforeRestart, after: null, storedAfterExit: null };
    await closeAndArchive({ removeProfile: false });
    const storedAfterExit = new Store(profile).load();
    report.spaceSelectionRestart.storedAfterExit = {
      botMode: storedAfterExit.botMode, activeSpaceId: storedAfterExit.activeSpaceId, activeId: storedAfterExit.activeId
    };
    assert.deepEqual(report.spaceSelectionRestart.storedAfterExit, beforeRestart.saved,
      'normal shutdown must preserve the original space selection in the real Store');
    await launchOwnedApp('restore-space-selection');
    await waitForPageEvaluation(({ spaceId, botId }) => {
      const selection = window.OpenBotOrgWorkspaces?.getSelection();
      return document.body.dataset.botMode === 'space' && document.body.dataset.ouwView === 'files' &&
        selection?.spaceId === spaceId && selection?.botId === botId &&
        !!document.querySelector('.ouw-root-select.is-selected');
    }, { spaceId: spaceB.id, botId }, { timeoutMs: 15000, label: 'normal restart restores space B and Files without reselection' });
    const afterRestart = await readRestartSelection();
    report.spaceSelectionRestart.after = afterRestart;
    assert.deepEqual(afterRestart, beforeRestart, 'Store, visible scope and service identities must survive normal restart');
    assert.equal(await page.locator('.ouw-root-group').count(), 1);
    assert.match(await page.locator('.ouw-root-group').innerText(), /authorized-space-b/);
    assert.doesNotMatch(await page.locator('#ouw-list-panel').innerText(), /authorized-space-a|SPACE_A_FILE_BODY_MARKER|scope-a-unique-hit/);
    assert.equal(await page.locator('.ouw-search-input').inputValue(), 'scope-b-unique-hit.txt');
    await page.locator('.ouw-search-input').fill('scope-b-');
    const restoredBSearch = await waitForSearch('scope-b-');
    assert.equal(restoredBSearch.rows.length, 1);
    assert.match(restoredBSearch.rows[0].path, /scope-b-unique-hit\.txt/);
    assert.doesNotMatch(await page.locator('#ouw-list-panel').innerText(), /authorized-space-a|SPACE_A_FILE_BODY_MARKER|scope-a-unique-hit/);
    await screenshot('space-b-files-restored-after-normal-restart');
    record('NAV04: normal restart restores the original non-personal space, BOT and Files selection with identical scoped identities and no space A content');

    await collectRuntimeEvidence();
    assert.equal(report.pickerCalls.length, 2, 'only the two owned folders should have been authorized');
    assert(report.pickerCalls.every(item => [folderA, folderB].includes(item.chosen)));
    assert.deepEqual(report.externalRequests, [], 'renderer must not make HTTP(S) requests');
    assert.deepEqual(report.blockedNetworkAttempts, [], 'network policy must not observe any outbound HTTP(S) attempt');
    assert.deepEqual(report.pageErrors, [], 'renderer must not report uncaught errors');
    report.sourceFingerprint.end = fingerprint(root).sourceSha256;
    report.sourceFingerprint.stable = report.sourceFingerprint.start === report.sourceFingerprint.end;
    report.ok = true;
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed';
    report.errors.push({ message: error.message, stack: error.stack || '' });
    try { await collectInitialMenuDiagnostic(); } catch (diagnosticError) { report.errors.push({ message: 'initial menu diagnostic: ' + diagnosticError.message }); }
    try { if (page) await screenshot('failure'); } catch (screenshotError) { report.errors.push({ message: 'failure screenshot: ' + screenshotError.message }); }
  } finally {
    try {
      await closeAndArchive();
    } catch (error) {
      report.status = 'archive-failed';
      report.errors.push({ message: 'isolated profile close/archive: ' + error.message, stack: error.stack || '' });
      if (error.quitProof) report.closeFailure = error.quitProof;
    }
    try {
      if (app) {
        report.identity = report.identity || await app.evaluate(({ app }) => ({ userData: app.getPath('userData'), pid: process.pid }));
      }
    } catch (_) {}
    try {
      report.sourceFingerprint.end = fingerprint(root).sourceSha256;
      report.sourceFingerprint.stable = report.sourceFingerprint.start === report.sourceFingerprint.end;
    } catch (error) { report.errors.push({ message: 'source end fingerprint: ' + error.message }); }
    if (report.status === 'passed' && (report.pageErrors.length || report.externalRequests.length ||
      report.blockedNetworkAttempts?.length || !report.sourceFingerprint.stable || !report.profileRemoved ||
      report.runs.length !== 3 || report.archiveReceipts.length !== 3 ||
      report.archiveReceipts.some(item => !item.normalExit || item.status !== 'complete') ||
      report.runs.some(run => !run.exit?.graceful || run.exit.exitCode !== 0 || run.exit.signalCode !== null))) {
      report.ok = false;
      report.status = 'failed';
      report.errors.push({ message: 'Final runtime, source stability, normal-exit/archive or owned-profile cleanup check failed' });
    }
    report.endedAt = new Date().toISOString();
    writeReport();
  }
  console.log(JSON.stringify({ status: report.status, ok: report.ok, evidence, checks: report.checks.length,
    archive: report.archive, profileRemoved: report.profileRemoved, errors: report.errors }, null, 2));
  if (!report.ok || report.status !== 'passed' || !report.archive || !report.profileRemoved || report.runs.length !== 3 ||
    report.archiveReceipts.length !== 3 || report.archiveReceipts.some(item => !item.normalExit || item.status !== 'complete') ||
    report.runs.some(run => !run.exit?.graceful || run.exit.exitCode !== 0 || run.exit.signalCode !== null)) process.exitCode = 1;
})();
