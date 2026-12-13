#!/usr/bin/env node
'use strict';
const { gracefulClose } = require('./org-chart-fixtures');

// Real-source Codex-history UI acceptance. This script is intentionally separate
// from the fixture harness: it reads only the explicit current CODEX_HOME and
// the default ~/.codex, with canonical-path deduplication. It never scans other
// accounts, writes source files, submits tasks, resumes threads, reads secrets,
// or saves raw real titles, paths, or message bodies. It emits no screenshots.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint, hash } = require('../src/build-fingerprint');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');

const root = path.resolve(__dirname, '..');
const canonicalApp = path.join(os.homedir(), 'Applications', 'OpenBot.app');
const allowedHistoryActions = new Set(['sources', 'projects', 'threads', 'thread']);
const stageTimeoutMs = 120000;

function problem(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
function requireThat(condition, code) {
  if (!condition) throw problem(code);
}
function sameOrInside(target, base) {
  const relative = path.relative(base, target);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}
function candidateFromArgs() {
  let argument = '';
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const value = args[i];
    if (value === '--candidate-app') {
      requireThat(i + 1 < args.length && !args[i + 1].startsWith('--'), 'CANDIDATE_APP_ARGUMENT_MISSING');
      requireThat(!argument, 'CANDIDATE_APP_ARGUMENT_DUPLICATE');
      argument = args[++i];
    } else if (value.startsWith('--candidate-app=')) {
      requireThat(!argument, 'CANDIDATE_APP_ARGUMENT_DUPLICATE');
      argument = value.slice('--candidate-app='.length);
    } else {
      throw problem('UNSUPPORTED_ARGUMENT');
    }
  }
  const fromEnv = process.env.OPENBOT_CODEX_HISTORY_REAL_UI_APP || '';
  if (argument && fromEnv) requireThat(path.resolve(argument) === path.resolve(fromEnv), 'CANDIDATE_APP_ARGUMENT_ENV_MISMATCH');
  const selected = argument || fromEnv;
  requireThat(Boolean(selected), 'EXPLICIT_CANDIDATE_APP_REQUIRED');
  requireThat(path.isAbsolute(selected), 'CANDIDATE_APP_MUST_BE_ABSOLUTE');
  const resolved = path.resolve(selected);
  requireThat(path.extname(resolved) === '.app', 'CANDIDATE_APP_BUNDLE_REQUIRED');
  const resolvedCanonical = fs.existsSync(canonicalApp) ? fs.realpathSync(canonicalApp) : path.resolve(canonicalApp);
  const resolvedCandidate = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  requireThat(!sameOrInside(resolved, path.resolve(canonicalApp)) && !sameOrInside(resolvedCandidate, resolvedCanonical), 'CANONICAL_OPENBOT_APP_REFUSED');
  requireThat(fs.existsSync(resolved) && fs.statSync(resolved).isDirectory(), 'CANDIDATE_APP_NOT_FOUND');
  const executable = path.join(resolved, 'Contents', 'MacOS', 'OpenBot');
  requireThat(fs.existsSync(executable) && fs.statSync(executable).isFile(), 'CANDIDATE_APP_EXECUTABLE_NOT_FOUND');
  const asarPath = path.join(resolved, 'Contents', 'Resources', 'app.asar');
  requireThat(fs.existsSync(asarPath) && fs.statSync(asarPath).isFile(), 'CANDIDATE_ASAR_NOT_FOUND');
  return {
    appPath: resolved, realPath: fs.realpathSync(resolved), executable,
    asarPath: fs.realpathSync(asarPath), asarSha256Before: hash(fs.readFileSync(asarPath))
  };
}
function actualCodexSources() {
  const actualOsHome = os.homedir();
  const defaultCodexDirectory = path.join(actualOsHome, '.codex');
  const configured = process.env.CODEX_HOME;
  if (configured && !path.isAbsolute(configured)) throw problem('CURRENT_CODEX_HOME_MUST_BE_ABSOLUTE');
  const candidates = [configured || defaultCodexDirectory, defaultCodexDirectory];
  const unique = new Map();
  for (const candidate of candidates) {
    let real;
    try { real = fs.realpathSync(candidate); } catch { throw problem('CODEX_SOURCE_DIRECTORY_UNAVAILABLE'); }
    let info;
    try { info = fs.statSync(real); } catch { throw problem('CODEX_SOURCE_DIRECTORY_UNAVAILABLE'); }
    requireThat(info.isDirectory(), 'CODEX_SOURCE_NOT_DIRECTORY');
    if (typeof process.getuid === 'function') requireThat(info.uid === process.getuid(), 'CODEX_SOURCE_OWNER_MISMATCH');
    unique.set(real, real);
  }
  const sources = [...unique.keys()];
  requireThat(sources.length === 2, 'TWO_DISTINCT_CODEX_SOURCES_REQUIRED');
  return sources;
}
function sourceIdFor(home) {
  return 'codex-source-' + crypto.createHash('sha256').update(home).digest('hex').slice(0, 32);
}
function opaqueToken(key, value) {
  return crypto.createHmac('sha256', key).update(String(value)).digest('hex').slice(0, 24);
}
function evidencePath() {
  const override = process.env.OPENBOT_CODEX_HISTORY_REAL_UI_EVIDENCE;
  if (override) return path.resolve(override);
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return path.resolve(root, '../native-mainline-evidence/20261021-unified-workspace', `real-history-ui-${stamp}-${process.pid}-${crypto.randomBytes(5).toString('hex')}`);
}
function makeSafeEnvironment(ownedHome, profile, tmp, sourceHomes) {
  const safe = {};
  for (const key of ['HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', '__CF_USER_TEXT_ENCODING']) {
    if (key === 'HOME' ? Object.hasOwn(process.env, key) : Boolean(process.env[key])) safe[key] = process.env[key];
  }
  const secretPattern = /(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTHORIZATION|COOKIE|OPENAI|ANTHROPIC|GEMINI|XAI|GROQ|DEEPSEEK|MOONSHOT|KIMI|CLAUDE|MODEL_PROVIDER)/i;
  const removedCredentialEnvCount = Object.keys(process.env).filter(key => secretPattern.test(key)).length;
  Object.assign(safe, {
    XDG_CONFIG_HOME: ownedHome,
    XDG_DATA_HOME: ownedHome,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    OPENBOT_USERDATA: profile,
    OPENBOT_CODEX_HISTORY_SOURCES: JSON.stringify(sourceHomes),
    OPENBOT_AGENT_HISTORY_SOURCES: JSON.stringify(sourceHomes.map(home => ({runtime:'codex',path:home,label:'Codex · '+path.basename(home)})))
  });
  return { env: safe, removedCredentialEnvCount };
}

const candidate = candidateFromArgs();
const sourceHomes = actualCodexSources();
const expectedSourceSha256 = fingerprint(root).sourceSha256;
const expectedSourceIds = sourceHomes.map(sourceIdFor);
const evidence = evidencePath();
requireThat(!fs.existsSync(evidence), 'EVIDENCE_DIRECTORY_ALREADY_EXISTS');
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
fs.chmodSync(evidence, 0o700);
const profile = path.join(evidence, 'owned-profile');
const ownedHome = path.join(evidence, 'owned-home');
const tmp = path.join(evidence, 'owned-tmp');
const recovery = profile + '.unified-recovery';
fs.mkdirSync(profile, { recursive: false, mode: 0o700 });
fs.mkdirSync(ownedHome, { recursive: false, mode: 0o700 });
fs.mkdirSync(tmp, { recursive: false, mode: 0o700 });
const reportPath = path.join(evidence, 'unified-workspace-real-history-ui.json');
const reportKey = crypto.randomBytes(32);
const digestKey = crypto.randomBytes(32);
const sourceTokens = new Map(expectedSourceIds.map((id, index) => [id, `source-${index + 1}-${opaqueToken(reportKey, id)}`]));
const report = {
  schema: 'openbot.unified-workspace-real-history-ui/1',
  ok: false,
  status: 'running',
  startedAt: new Date().toISOString(),
  evidenceDirectory: evidence,
  candidate: {
    explicit: true, appPath: candidate.realPath, asarPath: candidate.asarPath,
    asarSha256Before: candidate.asarSha256Before, asarSha256After: null, asarUnchanged: null
  },
  sourceFingerprint: { scope: 'desktop', sourceSha256: expectedSourceSha256 },
  profile: { owned: true, isolated: true, removed: false },
  sources: { configuredCount: sourceHomes.length, expectedSourceTokens: [...sourceTokens.values()], observedCount: 0, observedSourceTokens: [] },
  runtimeIdentity: null,
  checks: [],
  timingsMs: {},
  counts: {},
  digests: {},
  safety: {
    openBotProfileIsOwned: true,
    sourceRootsAreOnlyCurrentAndDefaultCodexHome: true,
    otherCodexAccountsScanned: false,
    sourceWriteOperationsRequested: 0,
    sourceMutationAttribution: 'not-inferred',
    rawTitlesPathsOrBodiesPersisted: false,
    bodyScreenshotsCaptured: 0,
    screenshots: []
  },
  pageErrorCount: 0,
  blockedExternalRequestCount: 0,
  lifecycle: { appClosedNormally: false, profileArchiveStatus: null, ownedTmpEntriesAtClose: null, cleanup: null }
};
const writeReport = () => fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
function record(id, detail = {}) {
  report.checks.push({ id, ok: true, detail });
  writeReport();
  console.log('PASS ' + id);
}
function safeCode(error) {
  return typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : 'UNCLASSIFIED_FAILURE';
}
function removeOwned(target) {
  const resolved = path.resolve(target);
  requireThat(sameOrInside(resolved, evidence) && resolved !== evidence, 'REFUSED_NON_OWNED_CLEANUP');
  fs.rmSync(resolved, { recursive: true, force: true });
}

let app;
let page;
let processExit;
let stage = 'profile-seed';
let primaryError = null;
const startedAt = Date.now();
const launchedEnv = makeSafeEnvironment(ownedHome, profile, tmp, sourceHomes);
const seedBot = {
  id: 'real-history-owned-bot', name: 'Real history UI BOT', avatar: 'orbit', color: '#075bff',
  model: 'owned-no-provider', providerId: '', harness: 'legacy', toolsEnabled: false, containerEnabled: false,
  persona: 'Isolated real-history UI acceptance profile', messages: [], files: [], skills: [], channels: {},
  memory: { profile: '', journal: [] }, createdAt: 1
};
const seed = new Store(profile).save({ bots: [seedBot], activeId: seedBot.id, primaryBotId: seedBot.id,
  configOpen: false, botMode: 'all', view: 'chat' });
requireThat(seed?.ok === true, 'OWNED_PROFILE_SEED_FAILED');
fs.writeFileSync(path.join(profile, 'config.json'), '{}\n', { mode: 0o600 });
fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'dark', language: 'en' }) + '\n', { mode: 0o600 });

async function waitForPage(predicate, { timeoutMs = stageTimeoutMs, intervalMs = 75, code = 'RENDERER_STATE_TIMEOUT' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try { if (await page.evaluate(predicate)) return true; } catch {}
    if (Date.now() < deadline) await page.waitForTimeout(intervalMs);
  }
  throw problem(code);
}
async function historyCalls() {
  return app.evaluate(() => (globalThis.__openbotRealHistoryProbe?.calls || []).map(call => ({
    action: call.action, durationMs: call.durationMs, ok: call.ok, errorCode: call.errorCode
  })));
}
async function waitForHistoryCalls(predicate, code = 'HISTORY_READ_TIMEOUT', timeoutMs = stageTimeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const calls = await historyCalls();
    if (predicate(calls)) return calls;
    await page.waitForTimeout(75);
  }
  throw problem(code);
}
async function installReadOnlyProbe() {
  const result = await app.evaluate(({ ipcMain }) => {
    const channel = 'unified-workspace:agent-history';
    const handlers = ipcMain && ipcMain._invokeHandlers;
    const original = handlers && handlers.get(channel);
    if (!handlers || typeof handlers.set !== 'function' || typeof original !== 'function') return false;
    const allowed = new Set(['sources', 'projects', 'threads', 'thread']);
    const probe = { calls: [] };
    globalThis.__openbotRealHistoryProbe = probe;
    handlers.set(channel, async function (event, input) {
      const request = input && typeof input === 'object' ? input : {};
      const action = allowed.has(request.action) ? request.action : 'other';
      const started = Date.now();
      let ok = false;
      let errorCode = null;
      try {
        const result = await original.call(this, event, input);
        ok = result?.ok !== false;
        return result;
      } catch (error) {
        errorCode = typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : 'READ_ERROR';
        throw error;
      } finally {
        probe.calls.push({ action, durationMs: Math.max(0, Date.now() - started), ok, errorCode });
      }
    });
    return true;
  });
  requireThat(result === true, 'READ_ONLY_HISTORY_PROBE_UNAVAILABLE');
}
function summarizeCalls(calls) {
  const actions = {};
  const errors = {};
  for (const call of calls) {
    actions[call.action] = (actions[call.action] || 0) + 1;
    if (call.errorCode) errors[call.errorCode] = (errors[call.errorCode] || 0) + 1;
  }
  return { count: calls.length, actions, errors, durationsMs: calls.map(call => call.durationMs) };
}
async function enterProjects() {
  const tab = page.locator('.ouw-switcher-tab[data-ouw-view="projects"]');
  if (await tab.getAttribute('aria-selected') !== 'true') await tab.click();
  await waitForPage(() => document.body.dataset.ouwView === 'projects', { code: 'PROJECTS_VIEW_UNAVAILABLE' });
}
async function listProjectCandidates() {
  return page.evaluate(() => Array.from(document.querySelectorAll('.ouw-codex-source-group')).flatMap((group, groupIndex) => {
    const readCount = button => {
      const meta = button.querySelector('.ouw-codex-project-meta')?.textContent || '';
      const match = meta.match(/(?:Read-only history\s*·\s*|只读历史\s*[· ]*)(\d+)/i) || meta.match(/(\d+)\s*(?:threads?|会话)/i);
      return match ? Number(match[1]) : 0;
    };
    return [
      ...Array.from(group.querySelectorAll('.ouw-codex-project-open')).map((button, projectIndex) =>
        ({ groupIndex, projectIndex, kind: 'project', threadCount: readCount(button) })),
      ...Array.from(group.querySelectorAll('.ouw-codex-unassigned')).map((button, projectIndex) =>
        ({ groupIndex, projectIndex, kind: 'projectless', threadCount: readCount(button) }))
    ];
  }));
}
async function openProjectCandidate(candidateInfo) {
  const callsBefore = await historyCalls();
  const threadCallsBefore = callsBefore.filter(call => call.action === 'threads').length;
  const start = Date.now();
  await page.locator('.ouw-codex-source-group').nth(candidateInfo.groupIndex)
    .locator(candidateInfo.kind === 'projectless' ? '.ouw-codex-unassigned' : '.ouw-codex-project-open').nth(candidateInfo.projectIndex).click();
  await waitForHistoryCalls(calls => calls.filter(call => call.action === 'threads').length > threadCallsBefore, 'PROJECT_THREAD_LIST_TIMEOUT');
  await waitForPage(() => {
    const active = document.querySelector('.ouw-page:not([hidden])');
    return !!active?.querySelector('.ouw-codex-search-input') && !active.querySelector('.ouw-page-loading');
  }, { code: 'PROJECT_PAGE_RENDER_TIMEOUT' });
  const elapsedMs = Date.now() - start;
  const metrics = await page.evaluate(() => {
    const active = document.querySelector('.ouw-page:not([hidden])');
    return {
      rootCount: active?.querySelectorAll('.ouw-codex-root-path').length || 0,
      rowCount: active?.querySelectorAll('.ouw-codex-thread-row').length || 0,
      errorVisible: !!active?.querySelector('.ouw-page-error'),
      hasLoadMore: Array.from(active?.querySelectorAll('button') || []).some(button => /load more sessions|加载更多会话/i.test(button.textContent || ''))
    };
  });
  return { elapsedMs, metrics };
}
async function closeProjectPage() {
  await page.locator('.ouw-close-button').click();
  await waitForPage(() => !document.body.classList.contains('ouw-detail-open'), { code: 'PROJECT_PAGE_CLOSE_TIMEOUT' });
}
async function privateHmacOfVisibleText(selector, mode) {
  const keyBase64 = digestKey.toString('base64');
  return page.evaluate(async ({ selector, mode, keyBase64 }) => {
    const nodes = Array.from(document.querySelectorAll(selector));
    const visible = nodes.filter(node => {
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
    });
    const texts = visible.map(node => node.textContent || '').filter(text => text.trim().length > 0);
    const value = mode === 'first' ? (texts[0] || '') : texts.join('\n');
    const keyBytes = Uint8Array.from(atob(keyBase64), char => char.charCodeAt(0));
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value)));
    const digest = Array.from(signature, byte => byte.toString(16).padStart(2, '0')).join('');
    return { visibleCount: visible.length, nonEmptyCount: texts.length, characterCount: Array.from(value).length, digest };
  }, { selector, mode, keyBase64 });
}
async function layoutMetrics(selector) {
  return page.evaluate(target => {
    const nodes = Array.from(document.querySelectorAll(target));
    const visible = nodes.filter(node => {
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
    });
    const overflowCount = nodes.filter(node => node.scrollWidth > node.clientWidth + 1).length;
    return { nodeCount: nodes.length, visibleCount: visible.length, overflowCount, documentHorizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 };
  }, selector);
}
async function sourceGroups() {
  return page.locator('.ouw-codex-source-group').evaluateAll(nodes => nodes.map(group => ({
    id: group.dataset.ouwCodexSource || '',
    projectCount: group.querySelectorAll('.ouw-codex-project-open').length,
    status: (() => {
      const text = (group.querySelector('.ouw-codex-status')?.textContent || '').toLocaleLowerCase();
      return {
        available: /available|可用/i.test(text),
        partial: /partial|部分/i.test(text),
        unavailable: /unavailable|unsupported|无法读取|不支持/i.test(text)
      };
    })()
  })));
}
async function digestKeyForPage() { return digestKey.toString('base64'); }
async function beginPrivateTitleSearch() {
  const keyBase64 = await digestKeyForPage();
  return page.evaluate(async key => {
    const title = document.querySelector('.ouw-page:not([hidden]) .ouw-codex-thread-title')?.textContent?.trim() || '';
    const query = Array.from(title).slice(0, Math.min(24, Array.from(title).length)).join('');
    const input = document.querySelector('.ouw-page:not([hidden]) .ouw-codex-search-input');
    if (!query || !input) return { ok: false, queryLength: 0, queryDigest: null };
    const keyBytes = Uint8Array.from(atob(key), char => char.charCodeAt(0));
    const hmacKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(query)));
    const queryDigest = Array.from(sig, byte => byte.toString(16).padStart(2, '0')).join('');
    window.__openbotPrivateHistoryQuery = query;
    input.focus(); input.value = query; input.dispatchEvent(new Event('input', { bubbles: true }));
    return { ok: true, queryLength: Array.from(query).length, queryDigest };
  }, keyBase64);
}
async function waitForPrivateTitleResults() {
  return waitForPage(() => {
    const query = window.__openbotPrivateHistoryQuery || '';
    const active = document.querySelector('.ouw-page:not([hidden])');
    const input = active?.querySelector('.ouw-codex-search-input');
    const rows = Array.from(active?.querySelectorAll('.ouw-codex-thread-title') || []);
    return !!query && input?.value === query && rows.length > 0 && rows.every(node => (node.textContent || '').toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  }, { code: 'TITLE_SEARCH_RESULTS_TIMEOUT' });
}
async function clearPrivateTitleSearch() {
  await page.evaluate(() => {
    const input = document.querySelector('.ouw-page:not([hidden]) .ouw-codex-search-input');
    if (input) { input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); }
    delete window.__openbotPrivateHistoryQuery;
  });
}
async function closeAndArchive() {
  if (!app) return;
  const closing = app;
  try { report.lifecycle.quitProof = await gracefulClose(closing, evidence, { timeoutMs: 60000 }); }
  catch (error) { if (error.quitProof) report.lifecycle.quitProof = error.quitProof; throw error; }
  let exitTimer;
  const exit = await Promise.race([processExit, new Promise(resolve => { exitTimer = setTimeout(() => resolve(null), 10000); })])
    .finally(() => clearTimeout(exitTimer));
  requireThat(exit && exit.code === 0 && exit.signal === null, 'APP_DID_NOT_EXIT_NORMALLY');
  report.lifecycle.appClosedNormally = true;
  report.lifecycle.exit = { code: exit.code, signal: exit.signal };
  app = null;
  report.candidate.asarSha256After = hash(fs.readFileSync(candidate.asarPath));
  report.candidate.asarUnchanged = report.candidate.asarSha256After === candidate.asarSha256Before;
  requireThat(report.candidate.asarUnchanged, 'CANDIDATE_ASAR_CHANGED_DURING_RUN');
  const archive = await waitForProfileArchive({ home: profile, timeoutMs: 60000 });
  const marker = JSON.parse(fs.readFileSync(path.join(profile, '.unified-workspace-profile.json'), 'utf8'));
  report.lifecycle.profileArchiveStatus = archive?.status || (marker.lastPostUpgradeArchive ? 'complete' : 'missing');
  report.lifecycle.archiveRecorded = Boolean(marker.lastPostUpgradeArchive);
  requireThat(report.lifecycle.profileArchiveStatus === 'complete' && report.lifecycle.archiveRecorded, 'PROFILE_ARCHIVE_NOT_CONFIRMED');
}

(async () => {
  try {
    stage = 'candidate-launch';
    app = await _electron.launch({ executablePath: candidate.executable, args: [], cwd: ownedHome, env: launchedEnv.env, timeout: 60000 });
    processExit = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
    page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
    page.on('pageerror', () => { report.pageErrorCount += 1; });
    await page.route('**/*', async route => {
      let protocol = '';
      try { protocol = new URL(route.request().url()).protocol; } catch {}
      if (protocol === 'http:' || protocol === 'https:') {
        report.blockedExternalRequestCount += 1;
        await route.abort().catch(() => {});
      } else {
        await route.continue().catch(() => {});
      }
    });
    await page.locator('#chat-input').waitFor();
    await page.waitForFunction(() => !document.querySelector('#set-theme')?.disabled, null, { timeout: 30000 });
    const identity = await app.evaluate(({ app, BrowserWindow }) => ({
      userData: app.getPath('userData'), appPath: app.getAppPath(), packaged: app.isPackaged,
      pid: process.pid, windowCount: BrowserWindow.getAllWindows().length
    }));
    requireThat(path.resolve(identity.userData) === profile, 'OWNED_USERDATA_PROFILE_NOT_USED');
    requireThat(identity.packaged === true, 'CANDIDATE_APP_NOT_PACKAGED');
    requireThat(sameOrInside(path.resolve(identity.appPath), path.join(candidate.realPath, 'Contents', 'Resources')), 'RUNTIME_PATH_OUTSIDE_CANDIDATE');
    requireThat(identity.windowCount === 1, 'UNEXPECTED_WINDOW_COUNT');
    const runtime = await page.evaluate(async () => {
      const info = await window.grokbot.info();
      return {
        product: info?.runtime?.product || info?.product || null,
        appVersion: info?.runtime?.appVersion || info?.appVersion || null,
        runtimeId: info?.runtime?.runtimeId || null,
        platform: info?.runtime?.platform || null,
        arch: info?.runtime?.arch || null,
        electronVersion: info?.runtime?.electronVersion || null,
        buildStatus: info?.runtime?.build?.status || null,
        sourceSha256: info?.runtime?.build?.sourceSha256 || null
      };
    });
    requireThat(['Bot Studio', 'OpenBot'].includes(runtime.product) && /^[a-f0-9]{64}$/.test(runtime.sourceSha256 || ''), 'CANDIDATE_RUNTIME_IDENTITY_UNAVAILABLE');
    requireThat(runtime.sourceSha256 === expectedSourceSha256, 'CANDIDATE_SOURCE_FINGERPRINT_MISMATCH');
    requireThat(fs.realpathSync(identity.appPath) === candidate.asarPath, 'RUNTIME_ASAR_PATH_MISMATCH');
    report.runtimeIdentity = {
      candidateAppPath: candidate.realPath, appPath: identity.appPath, packaged: identity.packaged,
      pid: identity.pid, windowCount: identity.windowCount, ownedProfileConfirmed: true,
      expectedSourceSha256, candidateAsarSha256: candidate.asarSha256Before, runtime
    };
    report.safety.removedCredentialEnvCount = launchedEnv.removedCredentialEnvCount;
    await installReadOnlyProbe();
    record('candidate-package-and-owned-profile', { packaged: true, oneWindow: true, runtimeIdentityPresent: true, ownedProfileConfirmed: true });

    stage = 'default-no-read';
    await enterProjects();
    const connect = page.getByRole('button', { name: 'Connect agent histories', exact: true });
    await connect.waitFor({ state: 'visible' });
    const callsBeforeOptIn = await historyCalls();
    requireThat(callsBeforeOptIn.length === 0, 'HISTORY_READ_BEFORE_OPT_IN');
    requireThat(await page.locator('.ouw-codex-source-group').count() === 0, 'SOURCE_VISIBLE_BEFORE_OPT_IN');
    report.counts.historyCallsBeforeOptIn = callsBeforeOptIn.length;
    record('default-state-does-not-read-history', { historyCalls: 0, visibleSourceCount: 0 });

    stage = 'connect-and-catalog';
    const connectStarted = Date.now();
    await connect.click();
    await waitForHistoryCalls(calls => calls.filter(call => call.action === 'sources').length >= 1, 'SOURCE_DISCOVERY_TIMEOUT');
    await waitForPage(() => {
      const groups = Array.from(document.querySelectorAll('.ouw-codex-source-group'));
      return groups.length === 2 && groups.every(group => !Array.from(group.querySelectorAll('.ouw-subtle-empty')).some(node => /reading projects|正在读取工程/i.test(node.textContent || '')));
    }, { code: 'TWO_SOURCE_CATALOGS_TIMEOUT' });
    const groups = await sourceGroups();
    const actualIds = groups.map(item => item.id).sort();
    requireThat(JSON.stringify(actualIds) === JSON.stringify(expectedSourceIds.slice().sort()), 'SOURCE_OVERRIDE_IDENTITY_MISMATCH');
    requireThat(groups.length === 2 && groups.every(item => !item.status.unavailable && (item.status.available || item.status.partial)), 'TWO_SOURCES_NOT_AVAILABLE');
    requireThat(groups.reduce((total, item) => total + item.projectCount, 0) > 0, 'SOURCE_PROJECT_CATALOG_EMPTY');
    const afterCatalogCalls = await historyCalls();
    const projectReads = afterCatalogCalls.filter(call => call.action === 'projects');
    requireThat(projectReads.length === 2 && afterCatalogCalls.every(call => call.action !== 'other'), 'UNEXPECTED_HISTORY_READ_ACTION');
    report.timingsMs.sourceDiscoveryAndCatalogVisible = Date.now() - connectStarted;
    report.timingsMs.projectCatalogServiceReads = projectReads.map(call => call.durationMs);
    report.sources.observedCount = groups.length;
    report.sources.observedSourceTokens = groups.map(item => sourceTokens.get(item.id));
    report.counts.projectCardsPerSource = groups.map(item => item.projectCount);
    report.counts.availableSourceCount = groups.filter(item => item.status.available).length;
    report.counts.partialSourceCount = groups.filter(item => item.status.partial).length;
    record('two-explicit-real-sources-and-project-catalogs', {
      sourceCount: groups.length, projectCardsPerSource: report.counts.projectCardsPerSource,
      availableSourceCount: report.counts.availableSourceCount,
      sourceDiscoveryAndCatalogVisibleMs: report.timingsMs.sourceDiscoveryAndCatalogVisible
    });

    stage = 'choose-project-with-real-directory';
    const projectCandidates = await listProjectCandidates();
    const directoryCandidates = projectCandidates.filter(item => item.kind === 'project' && item.threadCount > 0).sort((a, b) => b.threadCount - a.threadCount);
    requireThat(directoryCandidates.length > 0, 'NO_PROJECT_WITH_SESSIONS');
    let selectedProject = null;
    for (const candidateInfo of directoryCandidates.slice(0, 12)) {
      const opened = await openProjectCandidate(candidateInfo);
      if (opened.metrics.rootCount > 0 && opened.metrics.rowCount > 0 && !opened.metrics.errorVisible) {
        selectedProject = { ...candidateInfo, ...opened.metrics, elapsedMs: opened.elapsedMs };
        break;
      }
      await closeProjectPage();
    }
    requireThat(selectedProject, 'NO_PROJECT_WITH_VISIBLE_ROOT_AND_SESSIONS');
    report.counts.selectedProjectInitialRows = selectedProject.rowCount;
    report.counts.selectedProjectVisibleRootRecords = selectedProject.rootCount;
    report.timingsMs.projectOpenAndFirstThreadPage = selectedProject.elapsedMs;
    await page.locator('.ouw-page:not([hidden]) .ouw-codex-root-path').first().scrollIntoViewIfNeeded();
    const rootDigest = await privateHmacOfVisibleText('.ouw-page:not([hidden]) .ouw-codex-root-path', 'first');
    requireThat(rootDigest.visibleCount >= 1 && rootDigest.nonEmptyCount >= 1, 'ACTUAL_PROJECT_ROOT_NOT_VISIBLE');
    report.digests.actualRootPathHmacSha256 = rootDigest.digest;
    report.counts.rootPathVisible = rootDigest.visibleCount;
    const projectLayouts = [];
    for (const viewport of [{ width: 980, height: 720 }, { width: 1280, height: 800 }]) {
      await page.setViewportSize(viewport);
      await page.locator('.ouw-page:not([hidden]) .ouw-codex-root-path').first().scrollIntoViewIfNeeded();
      const measured = await layoutMetrics('.ouw-page:not([hidden]) .ouw-codex-root-path');
      projectLayouts.push({ viewport, ...measured });
      requireThat(measured.visibleCount >= 1 && measured.overflowCount === 0 && !measured.documentHorizontalOverflow, 'ROOT_PATH_LAYOUT_OVERFLOW');
    }
    report.counts.projectRootLayoutByViewport = projectLayouts;
    record('actual-directory-visible-and-contained', { visibleRootCount: rootDigest.visibleCount, viewportChecks: projectLayouts });

    stage = 'pagination';
    await closeProjectPage();
    // Native membership is authoritative. A large real projectless list is a
    // valid directory to paginate; never attach those sessions to a project.
    const paginatedCandidates = projectCandidates.filter(item => item.threadCount > 30).sort((a, b) => b.threadCount - a.threadCount);
    requireThat(paginatedCandidates.length > 0, 'NO_REAL_SESSION_DIRECTORY_WITH_SECOND_PAGE');
    let selectedDirectory = null;
    for (const candidateInfo of paginatedCandidates.slice(0, 12)) {
      const opened = await openProjectCandidate(candidateInfo);
      if (opened.metrics.rowCount > 0 && !opened.metrics.errorVisible && opened.metrics.hasLoadMore) {
        selectedDirectory = { ...candidateInfo, ...opened.metrics, elapsedMs: opened.elapsedMs };
        break;
      }
      await closeProjectPage();
    }
    requireThat(selectedDirectory, 'NO_REAL_DIRECTORY_WITH_VISIBLE_SECOND_PAGE');
    report.counts.paginatedDirectoryKind = selectedDirectory.kind;
    report.counts.paginatedDirectoryDeclaredThreads = selectedDirectory.threadCount;
    report.timingsMs.paginatedDirectoryFirstPage = selectedDirectory.elapsedMs;
    const rowsBeforePage = await page.locator('.ouw-page:not([hidden]) .ouw-codex-thread-row').count();
    const threadCallsBeforePage = (await historyCalls()).filter(call => call.action === 'threads').length;
    const moreButton = page.getByRole('button', { name: /load more sessions|加载更多会话/i });
    requireThat(await moreButton.count() === 1, 'EXPECTED_LOAD_MORE_CONTROL_MISSING');
    const pageStarted = Date.now();
    await moreButton.click();
    await waitForHistoryCalls(calls => calls.filter(call => call.action === 'threads').length > threadCallsBeforePage, 'NEXT_PAGE_READ_TIMEOUT');
    await waitForPage(() => {
      const active = document.querySelector('.ouw-page:not([hidden])');
      return !!active && active.querySelectorAll('.ouw-codex-thread-row').length > 30 && !active.querySelector('.ouw-page-loading');
    }, { code: 'NEXT_PAGE_ROWS_TIMEOUT' });
    const rowsAfterPage = await page.locator('.ouw-page:not([hidden]) .ouw-codex-thread-row').count();
    requireThat(rowsAfterPage > rowsBeforePage, 'NEXT_PAGE_DID_NOT_APPEND_ROWS');
    const callsAfterPage = await historyCalls();
    const nextPageCall = callsAfterPage.filter(call => call.action === 'threads').at(-1);
    report.timingsMs.nextSessionPageVisible = Date.now() - pageStarted;
    report.timingsMs.nextSessionPageServiceRead = nextPageCall?.durationMs ?? null;
    report.counts.sessionRowsBeforeNextPage = rowsBeforePage;
    report.counts.sessionRowsAfterNextPage = rowsAfterPage;
    record('session-pagination-visible-and-timed', { directoryKind: selectedDirectory.kind, rowsBefore: rowsBeforePage, rowsAfter: rowsAfterPage, elapsedMs: report.timingsMs.nextSessionPageVisible });

    stage = 'private-title-search';
    const threadCallsBeforeSearch = callsAfterPage.filter(call => call.action === 'threads').length;
    const searchStarted = Date.now();
    const privateQuery = await beginPrivateTitleSearch();
    requireThat(privateQuery.ok && privateQuery.queryLength > 0 && /^[a-f0-9]{64}$/.test(privateQuery.queryDigest || ''), 'PRIVATE_TITLE_QUERY_UNAVAILABLE');
    await waitForHistoryCalls(calls => calls.filter(call => call.action === 'threads').length > threadCallsBeforeSearch, 'TITLE_SEARCH_SERVICE_TIMEOUT');
    await waitForPrivateTitleResults();
    report.timingsMs.titleSearchVisible = Date.now() - searchStarted;
    report.digests.titleSearchQueryHmacSha256 = privateQuery.queryDigest;
    report.counts.titleSearchQueryCharacters = privateQuery.queryLength;
    report.counts.titleSearchMatches = await page.locator('.ouw-page:not([hidden]) .ouw-codex-thread-row').count();
    requireThat(report.counts.titleSearchMatches > 0, 'TITLE_SEARCH_RETURNED_NO_MATCH');
    const threadCallsBeforeSearchClear = (await historyCalls()).filter(call => call.action === 'threads').length;
    await clearPrivateTitleSearch();
    await waitForHistoryCalls(calls => calls.filter(call => call.action === 'threads').length > threadCallsBeforeSearchClear, 'TITLE_SEARCH_CLEAR_SERVICE_TIMEOUT');
    await waitForPage(() => {
      const active = document.querySelector('.ouw-page:not([hidden])');
      return !!active && active.querySelector('.ouw-codex-search-input')?.value === '' &&
        active.querySelectorAll('.ouw-codex-thread-row').length > 0 && !active.querySelector('.ouw-page-loading');
    }, { code: 'TITLE_SEARCH_CLEAR_TIMEOUT' });
    record('private-title-search-timed', { queryCharacters: privateQuery.queryLength, matches: report.counts.titleSearchMatches, elapsedMs: report.timingsMs.titleSearchVisible });

    stage = 'read-only-thread-body';
    const readCallsBefore = await historyCalls();
    const threadReadsBefore = readCallsBefore.filter(call => call.action === 'thread').length;
    const threadStarted = Date.now();
    await page.locator('.ouw-page:not([hidden]) .ouw-codex-thread-row').first().click();
    await waitForHistoryCalls(calls => calls.filter(call => call.action === 'thread').length > threadReadsBefore, 'THREAD_READ_TIMEOUT');
    await waitForPage(() => {
      const active = document.querySelector('.ouw-page:not([hidden])');
      return !!active && active.querySelectorAll('.ouw-codex-message-text').length > 0 && !active.querySelector('.ouw-page-loading');
    }, { code: 'THREAD_BODY_RENDER_TIMEOUT' });
    await page.locator('.ouw-page:not([hidden]) .ouw-codex-message-text').first().scrollIntoViewIfNeeded();
    const bodyEvidence = await privateHmacOfVisibleText('.ouw-page:not([hidden]) .ouw-codex-message-text', 'join');
    requireThat(bodyEvidence.visibleCount > 0 && bodyEvidence.nonEmptyCount > 0 && bodyEvidence.characterCount > 0, 'NO_NONEMPTY_THREAD_BODY_VISIBLE');
    const readOnlyStatus = await page.evaluate(() => {
      const active = document.querySelector('.ouw-page:not([hidden])');
      const badge = Array.from(active?.querySelectorAll('.ouw-status-pill') || []).some(node => /read-only history|只读历史/i.test(node.textContent || ''));
      const composer = document.querySelector('.ouw-composer-host');
      const composerVisible = !!composer && getComputedStyle(composer).display !== 'none' && getComputedStyle(composer).visibility !== 'hidden';
      const unsafeButtons = Array.from(active?.querySelectorAll('button') || []).filter(button => /\b(send|resume|run)\b|发送|恢复|运行/i.test(button.textContent || '')).length;
      return { badge, composerVisible, unsafeButtons };
    });
    requireThat(readOnlyStatus.badge && !readOnlyStatus.composerVisible && readOnlyStatus.unsafeButtons === 0, 'THREAD_READONLY_UI_GUARD_FAILED');
    report.timingsMs.threadReadAndBodyVisible = Date.now() - threadStarted;
    report.digests.visibleBodyHmacSha256 = bodyEvidence.digest;
    report.counts.visibleMessageElements = bodyEvidence.visibleCount;
    report.counts.nonEmptyVisibleMessageElements = bodyEvidence.nonEmptyCount;
    report.counts.visibleBodyCharacters = bodyEvidence.characterCount;
    report.counts.readOnlyBadgeVisible = readOnlyStatus.badge;
    report.counts.composerVisible = readOnlyStatus.composerVisible;
    report.counts.sendResumeRunControlsVisible = readOnlyStatus.unsafeButtons;
    const messageLayouts = [];
    for (const viewport of [{ width: 980, height: 720 }, { width: 1280, height: 800 }]) {
      await page.setViewportSize(viewport);
      await page.locator('.ouw-page:not([hidden]) .ouw-codex-message-text').first().scrollIntoViewIfNeeded();
      const measured = await layoutMetrics('.ouw-page:not([hidden]) .ouw-codex-message-text');
      messageLayouts.push({ viewport, ...measured });
      requireThat(measured.visibleCount >= 1 && measured.overflowCount === 0 && !measured.documentHorizontalOverflow, 'MESSAGE_LAYOUT_OVERFLOW');
    }
    report.counts.messageLayoutByViewport = messageLayouts;
    const allCalls = await historyCalls();
    const otherActions = allCalls.filter(call => call.action === 'other').length;
    requireThat(otherActions === 0 && allCalls.every(call => allowedHistoryActions.has(call.action)), 'NON_READ_HISTORY_ACTION_OBSERVED');
    report.counts.historyIpcCalls = summarizeCalls(allCalls);
    report.timingsMs.totalHistoryUiActions = Date.now() - startedAt;
    requireThat(report.pageErrorCount === 0, 'RENDERER_PAGE_ERROR_OBSERVED');
    requireThat(report.blockedExternalRequestCount === 0, 'EXTERNAL_RENDERER_REQUEST_ATTEMPTED');
    record('visible-body-digest-and-readonly-controls', {
      visibleMessageCount: bodyEvidence.visibleCount, nonEmptyMessageCount: bodyEvidence.nonEmptyCount,
      bodyCharacters: bodyEvidence.characterCount, readOnlyBadgeVisible: true,
      composerVisible: false, forbiddenControlsVisible: 0, viewports: messageLayouts
    });
    record('history-service-remained-read-only', { ipcActions: report.counts.historyIpcCalls.actions, unexpectedActions: 0 });
    report.ok = true;
    report.status = 'passed';
  } catch (error) {
    primaryError = safeCode(error);
    report.status = 'failed';
    report.failure = { stage, code: primaryError };
    process.exitCode = 1;
  } finally {
    if (app) {
      try { stage = 'normal-shutdown-and-archive'; await closeAndArchive(); }
      catch (error) {
        report.lifecycle.closeFailureCode = safeCode(error);
        report.ok = false;
        report.status = 'failed';
        if (!report.failure) report.failure = { stage, code: safeCode(error) };
        process.exitCode = 1;
      }
    }
    if (fs.existsSync(tmp)) {
      try { report.lifecycle.ownedTmpEntriesAtClose = fs.readdirSync(tmp).length; } catch { report.lifecycle.ownedTmpEntriesAtClose = null; }
    }
    if (report.ok && report.lifecycle.appClosedNormally && report.lifecycle.ownedTmpEntriesAtClose === 0) {
      try {
        removeOwned(profile);
        removeOwned(recovery);
        removeOwned(ownedHome);
        removeOwned(tmp);
        report.profile.removed = !fs.existsSync(profile);
        report.lifecycle.cleanup = { ownedProfileRemoved: report.profile.removed, recoveryRemoved: !fs.existsSync(recovery), ownedHomeRemoved: !fs.existsSync(ownedHome), ownedTmpRemoved: !fs.existsSync(tmp) };
        requireThat(Object.values(report.lifecycle.cleanup).every(Boolean), 'OWNED_CLEANUP_INCOMPLETE');
      } catch (error) {
        report.ok = false;
        report.status = 'failed';
        report.failure = { stage: 'owned-cleanup', code: safeCode(error) };
        process.exitCode = 1;
      }
    } else {
      report.lifecycle.cleanup = { preservedOwnedDiagnostics: true, ownedTmpEntriesAtClose: report.lifecycle.ownedTmpEntriesAtClose };
      if (report.ok && report.lifecycle.ownedTmpEntriesAtClose !== 0) {
        report.ok = false;
        report.status = 'failed';
        report.failure = { stage: 'owned-cleanup', code: 'OWNED_TEMP_NOT_EMPTY_AFTER_NORMAL_QUIT' };
        process.exitCode = 1;
      }
    }
    report.finishedAt = new Date().toISOString();
    report.timingsMs.totalWall = Date.now() - startedAt;
    try { writeReport(); } catch { process.exitCode = 1; }
    const summary = {
      ok: report.ok, status: report.status, failure: report.failure || null,
      evidenceDirectory: evidence, sourceCount: report.sources.observedCount,
      checks: report.checks.map(check => check.id), timingsMs: report.timingsMs,
      counts: report.counts, candidate: report.candidate, sourceFingerprint: report.sourceFingerprint,
      runtimeIdentity: report.runtimeIdentity,
      bodyDigestPresent: Boolean(report.digests.visibleBodyHmacSha256), rawContentPersisted: false,
      appClosedNormally: report.lifecycle.appClosedNormally, cleanup: report.lifecycle.cleanup
    };
    console.log(JSON.stringify(summary, null, 2));
  }
})();
