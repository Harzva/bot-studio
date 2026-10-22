#!/usr/bin/env node
'use strict';
const { gracefulClose } = require('./org-chart-fixtures');

// Real Electron UI performance run for the fixed unified-workspace corpora.
// All search work goes through the Files controls, preload bridge, main IPC,
// UnifiedFileService and its real worker. The only stub is the native folder
// picker, restricted to the owned benchmark corpus.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { execFile } = require('node:child_process');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');

const root = path.resolve(__dirname, '..');
const evidenceRoot = path.resolve(root, '../native-mainline-evidence/20261021-unified-workspace');
const stress = process.argv.includes('--stress');
const kind = stress ? 'stress' : 'standard';
const expectedCount = stress ? 100000 : 10000;
const expectedBytes = expectedCount * 50000;
const corpusRunDir = path.join(evidenceRoot, 'files', stress ? 'stress-01' : 'standard-05');
const corpus = path.join(corpusRunDir, 'corpus');
const metadataDir = path.join(evidenceRoot, 'files', stress ? 'stress-complete' : 'standard-complete');
const datasetPath = path.join(metadataDir, 'dataset.json');
const corpusReceiptPath = path.join(metadataDir, 'receipt.json');
const corpusReadyPath = path.join(metadataDir, 'corpus-ready.json');
const selectedApp = process.env.OPENBOT_UNIFIED_UI_APP ? path.resolve(process.env.OPENBOT_UNIFIED_UI_APP) : '';
const executable = selectedApp && (selectedApp.endsWith('.app') ? path.join(selectedApp, 'Contents/MacOS/OpenBot') : selectedApp);
const appKind = selectedApp ? 'packaged-electron' : 'source-electron';
const nonce = crypto.randomBytes(8).toString('hex');
const timestamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const evidence = process.env.OPENBOT_UNIFIED_UI_EVIDENCE
  ? path.resolve(process.env.OPENBOT_UNIFIED_UI_EVIDENCE)
  : path.join(evidenceRoot, 'performance', `ui-${appKind === 'source-electron' ? 'source' : 'app'}-${kind}-${timestamp}-${process.pid}`);
if (fs.existsSync(evidence)) throw new Error('UI evidence path must be new; existing evidence is never overwritten: ' + evidence);
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
fs.chmodSync(evidence, 0o700);

const profile = path.join(evidence, 'owned-profile');
const recovery = profile + '.unified-recovery';
const reportPath = path.join(evidence, 'ui-performance.json');
const querySamplesPath = path.join(evidence, 'ui-query-samples.json');
const updateSamplesPath = path.join(evidence, 'ui-update-samples.json');
const interactionSamplesPath = path.join(evidence, 'ui-interaction-samples.json');
const serviceTracePath = path.join(evidence, 'ui-service-trace.json');
const fullTreeBytes = value => JSON.stringify(value, null, 2) + '\n';
const report = {
  schema: 'openbot.unified-workspace-ui-performance/1',
  ok: false,
  status: 'running',
  harnessCompleted: false,
  finalAcceptance: null,
  mode: kind,
  evidenceType: appKind,
  targetApp: selectedApp || null,
  evidenceDirectory: evidence,
  corpus: { path: corpus, expectedFiles: expectedCount, expectedBytes, datasetPath, corpusReceiptPath, corpusReadyPath },
  thresholds: {
    nameP95Ms: 150, contentHitP95Ms: 500, completeNoHitP95Ms: 500,
    standardInitialIndexMs: 60000, restartReadyMs: 5000, restartFirstContentMs: 2000,
    incrementalUpdateP95Ms: 2000, cancelVisibleMs: 100, cancelWorkerMs: 2000,
    stressBindMs: 1000, stressExtraProcessTreeRssBytes: 512 * 1024 * 1024,
    chatInputP95Ms: 50, scrollP95Ms: 50
  },
  sourceFingerprint: { scope: 'desktop', start: null, end: null, stable: null },
  runs: [], errors: [], pageErrors: [], rendererConsoleErrors: [], rendererRequests: [], lifecycleEvents: [],
  blockedNetworkAttempts: [], pickerCalls: [], querySummary: null, queryCorrectness: null,
  updateSummary: null, interactions: null, interactionsDuringInitialIndex: null, initialIndex: null, restart: null,
  cancellation: null, memory: null, corpusMutations: { operations: [], restored: true, mutationAttempted: false },
  periodicRescan: null, archiveReceipts: [], indexStorage: [], screenshots: [], failureCaptures: [], startedAt: new Date().toISOString()
};
const querySamples = [];
const updateSamples = [];
const interactionSamples = [];
const serviceTraces = [];
const progressPath = path.join(evidence, 'progress.jsonl');
const writeJson = (filename, value) => fs.writeFileSync(filename, fullTreeBytes(value), { mode: 0o600 });
const saveEvidence = () => {
  writeJson(reportPath, report);
  writeJson(querySamplesPath, querySamples);
  writeJson(updateSamplesPath, updateSamples);
  writeJson(interactionSamplesPath, interactionSamples);
  writeJson(serviceTracePath, serviceTraces);
};
const progress = (event, details = {}) => {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...details });
  fs.appendFileSync(progressPath, line + '\n', { mode: 0o600 });
  process.stdout.write(line + '\n');
};
const percentile = (values, p) => {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] : null;
};
const stats = values => ({
  n: values.length,
  p50Ms: percentile(values, 0.50),
  p95Ms: percentile(values, 0.95),
  maximumMs: values.length ? Math.max(...values) : null
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const within = (parent, child) => child === parent || child.startsWith(parent + path.sep);

async function waitForPageEvaluation(page, predicate, arg, { timeoutMs = 10000, pollMs = 100, description = 'page condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    // page.evaluate awaits a returned Promise. Playwright 1.62's waitForFunction
    // does not await async predicates, so a Promise<boolean> there is truthy
    // before its IPC-backed condition has resolved.
    if (await page.evaluate(predicate, arg)) return true;
    if (Date.now() < deadline) await sleep(pollMs);
  }
  throw new Error(`Timed out waiting for ${description} (${timeoutMs}ms)`);
}

function loadCorpus() {
  for (const filename of [datasetPath, corpusReceiptPath, corpusReadyPath]) {
    assert(fs.existsSync(filename), 'Required fixed-corpus metadata is missing: ' + filename);
  }
  const dataset = JSON.parse(fs.readFileSync(datasetPath, 'utf8'));
  const receipt = JSON.parse(fs.readFileSync(corpusReceiptPath, 'utf8'));
  const ready = JSON.parse(fs.readFileSync(corpusReadyPath, 'utf8'));
  assert.equal(receipt.scope, 'service-only');
  assert.equal(receipt.kind, kind);
  assert.equal(receipt.count, expectedCount);
  assert.equal(receipt.totalBytes, expectedBytes);
  assert(receipt.error == null, 'the fixed corpus receipt must not report a generation error');
  assert.equal(dataset.files.length, expectedCount);
  assert.equal(ready.files, expectedCount);
  assert.equal(ready.bytes, expectedBytes);
  const actualCorpus = fs.realpathSync(corpus);
  assert.equal(actualCorpus, corpus, 'The selected benchmark corpus must be the fixed owned path');
  for (let i = 0; i < 200; i++) {
    const relative = dataset.files[i];
    assert.equal(typeof relative, 'string');
    assert(!path.isAbsolute(relative) && !relative.split(/[\\/]/).includes('..'), 'Unsafe path in fixed corpus manifest');
    const stat = fs.lstatSync(path.join(actualCorpus, relative));
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.size === 50000, 'Unexpected fixed corpus file: ' + relative);
  }
  for (let i = 0; i < 100; i++) {
    const body = fs.readFileSync(path.join(actualCorpus, dataset.files[i]), 'utf8');
    assert(body.includes('UWHIT_' + String(i).padStart(4, '0')), 'Known content-hit fixture is missing from ' + dataset.files[i]);
  }
  report.corpus.metadata = { receipt: { count: receipt.count, totalBytes: receipt.totalBytes, finishedAt: receipt.finishedAt }, ready };
  return dataset;
}

function createIsolatedProfile() {
  fs.mkdirSync(profile, { recursive: false, mode: 0o700 });
  fs.chmodSync(profile, 0o700);
  const bot = {
    id: 'unified-ui-perf-' + nonce, name: 'Owned search performance BOT', avatar: 'orbit', color: '#075bff',
    model: 'owned-no-provider', harness: 'legacy', toolsEnabled: false, containerEnabled: false,
    persona: 'Isolated no-provider UI performance fixture', messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] }
  };
  assert.equal(new Store(profile).save({ bots: [bot], activeId: bot.id, primaryBotId: bot.id, configOpen: false, botMode: 'all', view: 'chat' }).ok, true);
  fs.writeFileSync(path.join(profile, 'config.json'), '{}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'dark', language: 'en' }) + '\n', { mode: 0o600 });
  report.profile = profile;
}

function makeAppEnv() {
  const env = { ...process.env };
  const secretPattern = /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|GEMINI|XAI|GROQ|DEEPSEEK|MOONSHOT|KIMI|CLAUDE|MODEL_PROVIDER|CODEX_HOME/i;
  for (const key of Object.keys(env)) {
    if (/^(OPENBOT_|GROKBOT_)/.test(key) || secretPattern.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE'].includes(key)) delete env[key];
  }
  env.OPENBOT_USERDATA = profile;
  env.OPENBOT_CODEX_HISTORY_SOURCES = '[]'; // This scenario does not read the owner’s Codex history.
  return env;
}

// BEGIN PROCESS MEASUREMENT CONTRACT (extracted by the mocked source fixture).
function parseOwnedProcessTree(stdout, pid, expectedStarted = null) {
  const rows = new Map();
  for (const line of stdout.split('\n').filter(line => line.trim())) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/);
    if (!match) throw Object.assign(new Error('Malformed ps row'), { code: 'PS_PARSE' });
    const [, rawPid, rawParent, rawRss, rawCpu, rawTime, started] = match;
    const [rowPid, parentPid, rssKb, cpuPercent] = [rawPid, rawParent, rawRss, rawCpu].map(Number);
    const time = rawTime.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
    const cpuTimeMs = time ? ((Number(time[1] || 0) * 86400 + Number(time[2] || 0) * 3600 + Number(time[3]) * 60 + Number(time[4])) * 1000) : NaN;
    if (!Number.isSafeInteger(rowPid) || rowPid <= 0 || !Number.isSafeInteger(parentPid) || parentPid < 0 ||
        !Number.isSafeInteger(rssKb) || rssKb < 0 || !Number.isSafeInteger(rssKb * 1024) ||
        !Number.isFinite(cpuPercent) || cpuPercent < 0 || !Number.isFinite(cpuTimeMs) || cpuTimeMs < 0 || rows.has(rowPid)) {
      throw Object.assign(new Error('Non-finite or invalid ps measurement'), { code: 'PS_PARSE' });
    }
    rows.set(rowPid, { pid: rowPid, parentPid, rssBytes: rssKb * 1024, cpuPercent, cpuTimeMs, started });
  }
  const main = rows.get(pid);
  if (!main) throw Object.assign(new Error('Owned Electron main PID is absent from ps'), { code: 'PROCESS_ABSENT' });
  if (expectedStarted !== null && expectedStarted !== main.started) {
    throw Object.assign(new Error('Owned Electron main PID start identity changed'), { code: 'PROCESS_IDENTITY_CHANGED' });
  }
  const children = new Map();
  for (const row of rows.values()) {
    if (!children.has(row.parentPid)) children.set(row.parentPid, []);
    children.get(row.parentPid).push(row.pid);
  }
  const queue = [pid], visited = new Set(), processes = [];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    if (visited.has(current)) continue;
    visited.add(current); processes.push(rows.get(current));
    queue.push(...(children.get(current) || []));
  }
  const sum = key => processes.reduce((total, row) => total + row[key], 0);
  const result = { pids: processes.map(row => row.pid), processes, mainStarted: main.started,
    mainRssBytes: main.rssBytes, rssBytes: sum('rssBytes'),
    mainCpuPercent: main.cpuPercent, processTreeCpuPercent: sum('cpuPercent'),
    mainCpuTimeMs: main.cpuTimeMs, processTreeCpuTimeMs: sum('cpuTimeMs') };
  if (![result.rssBytes, result.processTreeCpuPercent, result.processTreeCpuTimeMs].every(Number.isFinite)) {
    throw Object.assign(new Error('Non-finite process-tree total'), { code: 'PS_PARSE' });
  }
  return result;
}

function createProcessSampler({ pid, runName, rawSamplesPath, execute = execFile,
  append = record => fs.promises.appendFile(rawSamplesPath, JSON.stringify(record) + '\n', { mode: 0o600 }),
  now = () => performance.now(), wallNow = () => new Date().toISOString(),
  every = setInterval, clear = clearInterval, intervalMs = 500, timeoutMs = 3000 }) {
  assert(Number.isSafeInteger(pid) && pid > 0, 'sampler requires the verified owned main PID');
  let timer = null, inFlight = null, stopPromise = null, stopped = false, started = false;
  let baseline = null, last = null, lastAttempt = null, mainStarted = null, peakTree = null, peakMain = null;
  let peakTreeCpu = null, peakMainCpu = null, samples = 0, attempts = 0, nextDueMs = null, maxGapMs = 0, lastSampleMs = null;
  let windowStartedMs = null, firstSampleMs = null, stopRequestedMs = null, maxCollectionMs = 0;
  const errors = [], missedIntervals = [];
  let missedIntervalCount = 0, droppedMissedRecords = 0, errorCount = 0;
  const addError = (error, phase, atMs) => {
    const item = { phase, at: wallNow(), atPerformanceMs: atMs, message: error.message || String(error),
      code: error.code || null, signal: error.signal || null, killed: error.killed === true,
      timeout: error.code === 'ETIMEDOUT' || error.killed === true && error.signal === 'SIGKILL' };
    errorCount++;
    if (errors.length < 256) errors.push(item);
    return item;
  };
  const collect = phase => {
    assert(!inFlight, 'process sampling must never overlap');
    const startedMs = now(), attempt = ++attempts;
    inFlight = (async () => {
      const record = { run: runName, pid, attempt, phase, at: wallNow(), startedAtPerformanceMs: startedMs };
      try {
        const stdout = await new Promise((resolve, reject) => {
          execute('/bin/ps', ['-axo', 'pid=,ppid=,rss=,%cpu=,time=,lstart='], {
            encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
            env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }
          }, (error, output) => error ? reject(error) : resolve(output));
        });
        record.psCompletedAtPerformanceMs = now();
        const value = parseOwnedProcessTree(stdout, pid, mainStarted);
        mainStarted = value.mainStarted;
        last = value; samples++;
        if (phase === 'baseline') baseline = value; // Failed baseline stays unknown; never silently rebase.
        peakTree = Math.max(peakTree ?? 0, value.rssBytes);
        peakMain = Math.max(peakMain ?? 0, value.mainRssBytes);
        peakTreeCpu = Math.max(peakTreeCpu ?? 0, value.processTreeCpuPercent);
        peakMainCpu = Math.max(peakMainCpu ?? 0, value.mainCpuPercent);
        const sampledAtMs = now();
        if (firstSampleMs === null) firstSampleMs = sampledAtMs;
        if (lastSampleMs !== null) maxGapMs = Math.max(maxGapMs, sampledAtMs - lastSampleMs);
        lastSampleMs = sampledAtMs;
        Object.assign(record, { status: 'sample', ...value,
          processTreeRssDeltaFromBaselineBytes: baseline ? value.rssBytes - baseline.rssBytes : null,
          mainProcessRssDeltaFromBaselineBytes: baseline ? value.mainRssBytes - baseline.mainRssBytes : null });
      } catch (error) {
        Object.assign(record, { status: 'error', error: addError(error, phase, now()) });
      }
      record.completedAtPerformanceMs = now();
      record.collectionMs = record.completedAtPerformanceMs - startedMs;
      maxCollectionMs = Math.max(maxCollectionMs, record.collectionMs);
      record.missedIntervalCount = missedIntervalCount;
      lastAttempt = record;
      try { await append(record); } catch (error) { addError(error, 'raw-sample-write', now()); }
    })().finally(() => { inFlight = null; });
    return inFlight;
  };
  const tick = () => {
    if (stopped) return;
    const tickMs = now(), due = Math.max(1, Math.floor((tickMs - nextDueMs) / intervalMs) + 1);
    nextDueMs += due * intervalMs;
    const missed = due - (inFlight ? 0 : 1);
    if (missed) {
      missedIntervalCount += missed;
      const item = { atPerformanceMs: tickMs, count: missed, reason: inFlight ? 'sample-in-flight' : 'driver-event-loop-delay' };
      if (missedIntervals.length < 256) missedIntervals.push(item); else droppedMissedRecords++;
    }
    if (!inFlight) void collect('interval');
  };
  const summarize = () => {
    const treeDelta = baseline && peakTree !== null ? Math.max(0, peakTree - baseline.rssBytes) : null;
    const mainDelta = baseline && peakMain !== null ? Math.max(0, peakMain - baseline.mainRssBytes) : null;
    const final = lastAttempt?.status === 'sample' ? last : null;
    return { pid, run: runName, samples, attempts, intervalMs, timeoutMs, rawSamplesPath,
      baselineStatus: baseline ? 'measured' : 'failed', mainStarted,
      samplingWindow: { startedAtPerformanceMs: windowStartedMs, firstSuccessfulSampleAtPerformanceMs: firstSampleMs,
        stopRequestedAtPerformanceMs: stopRequestedMs, endedAtPerformanceMs: lastAttempt?.completedAtPerformanceMs ?? null,
        elapsedMs: windowStartedMs !== null && lastAttempt ? lastAttempt.completedAtPerformanceMs - windowStartedMs : null,
        scope: 'After verified runtime/chat readiness through the final sample before normal close; startup before baseline and shutdown after final sample are excluded.' },
      finalSampleStatus: lastAttempt?.status || 'unmeasured', lastSuccessfulSampleAtPerformanceMs: lastSampleMs,
      baselineProcessTreeRssBytes: baseline?.rssBytes ?? null, peakProcessTreeRssBytes: peakTree, finalProcessTreeRssBytes: final?.rssBytes ?? null,
      baselineMainProcessRssBytes: baseline?.mainRssBytes ?? null, peakMainProcessRssBytes: peakMain, finalMainProcessRssBytes: final?.mainRssBytes ?? null,
      lastSuccessfulProcessTreeRssBytes: last?.rssBytes ?? null, lastSuccessfulMainProcessRssBytes: last?.mainRssBytes ?? null,
      maximumObservedProcessTreeRssDeltaBytes: treeDelta, maximumObservedMainProcessRssDeltaBytes: mainDelta,
      // Legacy gate/report keys retained verbatim; these are observed deltas, NOT worker RSS upper bounds.
      extraProcessTreeRssUpperBoundBytes: treeDelta, extraMainProcessRssUpperBoundBytes: mainDelta,
      peakMainProcessCpuPercent: peakMainCpu, peakProcessTreeCpuPercent: peakTreeCpu,
      baselineMainProcessCpuTimeMs: baseline?.mainCpuTimeMs ?? null, finalMainProcessCpuTimeMs: final?.mainCpuTimeMs ?? null,
      baselineProcessTreeCpuTimeMs: baseline?.processTreeCpuTimeMs ?? null, finalProcessTreeCpuTimeMs: final?.processTreeCpuTimeMs ?? null,
      lastProcessIds: last?.pids || [], maximumObservedSampleGapMs: maxGapMs, maximumCollectionMs: maxCollectionMs,
      missedIntervalCount, missedIntervals, droppedMissedRecords,
      errors, errorCount, droppedErrorRecords: errorCount - errors.length, error: errors[0]?.message || null,
      measurementNotes: 'ps %cpu is OS-reported, not calculated over the sampling interval. Sampling begins after runtime identity and chat readiness verification, before initial folder binding; startup before that point is not covered. Tree CPU time is a snapshot sum; exited children disappear. RSS sums may double-count shared pages. Worker threads share main-process RSS. Sampled peaks and baseline deltas cannot bound isolated worker RSS or unsampled peaks. Legacy UpperBound keys are compatibility aliases for observed nonnegative deltas.' };
  };
  return {
    async start() {
      assert(!started && !stopped, 'sampler can start only once'); started = true; windowStartedMs = now();
      await collect('baseline');
      if (!stopped) { nextDueMs = now() + intervalMs; timer = every(tick, intervalMs); }
    },
    stop() {
      if (stopPromise) return stopPromise;
      stopped = true; stopRequestedMs = now();
      if (timer !== null) clear(timer);
      timer = null;
      stopPromise = (async () => {
        if (inFlight) await inFlight;
        await collect('final-before-close');
        const result = summarize();
        try { await append({ status: 'summary', run: runName, at: wallNow(), ...result }); }
        catch (error) { addError(error, 'raw-summary-write', now()); }
        return summarize();
      })();
      return stopPromise;
    }
  };
}
// END PROCESS MEASUREMENT CONTRACT.

let memorySampler = null;
let activeInstance = null;
let ownedUpdatePath = null;
async function startMemorySampler(pid, runName) {
  assert.equal(memorySampler, null, 'prior launch sampling must finish before starting a new launch');
  const run = report.runs.find(item => item.pid === pid && item.name === runName);
  assert(run, 'memory sampling requires a recorded owned launch');
  const rawSamplesPath = path.join(evidence, `ui-process-samples-${report.runs.indexOf(run) + 1}-${runName}.jsonl`);
  memorySampler = { run, sampler: createProcessSampler({ pid, runName, rawSamplesPath }), stopPromise: null };
  await memorySampler.sampler.start();
}
async function stopMemorySampler() {
  const active = memorySampler;
  if (!active) return;
  if (!active.stopPromise) active.stopPromise = (async () => {
    active.run.memory = await active.sampler.stop();
    const measured = report.runs.map(item => item.memory).filter(Boolean);
    const maximum = key => {
      const values = measured.map(item => item[key]).filter(Number.isFinite);
      return values.length ? Math.max(...values) : null;
    };
    report.memory = {
      runs: measured,
      peakProcessTreeRssBytes: maximum('peakProcessTreeRssBytes'),
      peakMainProcessRssBytes: maximum('peakMainProcessRssBytes'),
      maximumObservedProcessTreeRssDeltaBytes: maximum('maximumObservedProcessTreeRssDeltaBytes'),
      maximumObservedMainProcessRssDeltaBytes: maximum('maximumObservedMainProcessRssDeltaBytes'),
      maximumExtraProcessTreeRssUpperBoundBytes: maximum('extraProcessTreeRssUpperBoundBytes'),
      error: measured.find(item => item.error)?.error || null
    };
    if (memorySampler === active) memorySampler = null;
  })();
  await active.stopPromise;
}

// BEGIN INDEX STORAGE CONTRACT (stat only; no database opening or checkpoint).
async function measureIndexStorage(directory) {
  const files = [], errors = [];
  const bases = ['file-identities.sqlite', 'file-content-index.sqlite'];
  for (const base of bases) {
    for (const suffix of ['', '-wal', '-shm']) {
      const filename = path.join(directory, base + suffix);
      try {
        const stat = await fs.promises.lstat(filename);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Index storage path is not a regular file');
        files.push({ path: filename, name: base + suffix, present: true, bytes: stat.size, modifiedAt: stat.mtime.toISOString() });
      } catch (error) {
        const missing = error.code === 'ENOENT';
        files.push({ path: filename, name: base + suffix, present: missing ? false : null, bytes: missing ? 0 : null });
        if (!missing || suffix === '') errors.push({ path: filename, code: error.code || null, message: error.message });
      }
    }
  }
  return { directory, capturedAt: new Date().toISOString(), files, errors,
    totalBytes: errors.length ? null : files.reduce((sum, file) => sum + file.bytes, 0),
    note: 'Sequential stat observations; live DB/WAL/SHM sizes can change between files. Absent sidecars are zero; absent databases or unreadable files invalidate the total.' };
}
// END INDEX STORAGE CONTRACT.
async function recordIndexStorage(run, phase, archiveDirectory = null) {
  let sourceHome = profile;
  if (archiveDirectory) {
    assert(within(recovery, archiveDirectory), 'index measurement archive must belong to the owned recovery directory');
    sourceHome = path.join(archiveDirectory, 'data', 'profile');
  }
  const value = await measureIndexStorage(path.join(sourceHome, 'unified-workspace', 'file-index'));
  report.indexStorage.push({ run, phase, ...value });
  saveEvidence();
}

function buildQueryCases(dataset) {
  const cases = [];
  const nameSamples = [];
  const seenNames = new Set();
  for (const relativePath of dataset.files) {
    const name = path.posix.basename(relativePath);
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    nameSamples.push({ relativePath, name });
    if (nameSamples.length === 200) break;
  }
  assert.equal(nameSamples.length, 200, 'fixed corpus must supply at least 200 distinct file-name queries');
  for (const sample of nameSamples) {
    cases.push({ group: 'name', kind: 'name', query: sample.name, expectedRelativePath: sample.relativePath, expectHit: true });
  }
  for (let i = 0; i < 100; i++) {
    const marker = 'UWHIT_' + String(i).padStart(4, '0');
    cases.push({ group: 'content-hit', kind: 'content', query: marker, expectedRelativePath: dataset.files[i], expectHit: true });
  }
  for (let i = 0; i < 100; i++) {
    cases.push({ group: 'content-nohit', kind: 'content', query: `OPENBOT_UI_NOHIT_${nonce}_${String(i).padStart(3, '0')}`, expectedRelativePath: null, expectHit: false });
  }
  return cases;
}

async function installMainInstrumentation(app) {
  return app.evaluate(({ app, dialog, session, BrowserWindow }, corpusPath) => {
    const path = process.getBuiltinModule('path');
    const module = process.getBuiltinModule('module');
    const load = module.createRequire(app.getAppPath() + '/main.js');
    globalThis.__openbotUiPerf = { searches: {}, cancels: [], blockedRequests: [], pickerCalls: [], indexRuns: [], workspaceEvents: [], lifecycleEvents: [] };
    const recordLifecycle = (type, detail = {}) => {
      globalThis.__openbotUiPerf.lifecycleEvents.push({ type, at: new Date().toISOString(), atNs: String(process.hrtime.bigint()), ...detail });
    };
    app.on('before-quit', () => recordLifecycle('app-before-quit'));
    app.on('will-quit', () => recordLifecycle('app-will-quit'));
    app.on('window-all-closed', () => recordLifecycle('app-window-all-closed'));
    for (const window of BrowserWindow.getAllWindows()) {
      window.on('show', () => recordLifecycle('window-show', { id: window.id }));
      window.on('hide', () => recordLifecycle('window-hide', { id: window.id }));
      window.on('close', event => recordLifecycle('window-close', { id: window.id, defaultPrevented: event.defaultPrevented }));
      window.on('closed', () => recordLifecycle('window-closed', { id: window.id }));
      const contents = window.webContents;
      contents.on('render-process-gone', (_event, details) => recordLifecycle('render-process-gone', { id: window.id, details }));
      contents.on('unresponsive', () => recordLifecycle('renderer-unresponsive', { id: window.id }));
      contents.on('responsive', () => recordLifecycle('renderer-responsive', { id: window.id }));
      contents.on('destroyed', () => recordLifecycle('webcontents-destroyed', { id: window.id }));
      contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => recordLifecycle('did-fail-load', { id: window.id, errorCode, errorDescription, validatedURL, isMainFrame }));
    }
    const SearchService = load(path.join(app.getAppPath(), 'src/unified-file-service.js')).UnifiedFileService;
    if (!SearchService || !SearchService.prototype || typeof SearchService.prototype.search !== 'function' || typeof SearchService.prototype.cancel !== 'function') {
      throw new Error('Could not instrument the real UnifiedFileService in the selected Electron app');
    }
    const originalSearch = SearchService.prototype.search;
    SearchService.prototype.search = function (input, ...args) {
      const id = String(input && input.queryId || '');
      const record = { queryId: id, startedNs: String(process.hrtime.bigint()), kind: input && input.kind, query: input && input.query };
      globalThis.__openbotUiPerf.searches[id] = record;
      return Promise.resolve(originalSearch.call(this, input, ...args)).then(value => {
        record.settledNs = String(process.hrtime.bigint()); record.settled = 'resolved';
        record.response = {
          queryId: value && value.queryId || null, scopeRevision: value && value.scopeRevision || null,
          itemCount: Array.isArray(value && value.items) ? value.items.length : null,
          complete: value && value.complete === true, cursor: Boolean(value && value.cursor),
          scanned: value && value.scanned,
          coverage: Array.isArray(value && value.coverage) ? value.coverage.map(item => ({
            rootId: item.rootId, status: item.status, indexRevision: item.indexRevision,
            discovered: item.discovered, nameCovered: item.nameCovered, contentCovered: item.contentCovered
          })) : []
        };
        return value;
      }, error => {
        record.settledNs = String(process.hrtime.bigint()); record.settled = 'rejected'; record.errorCode = error && error.code || null;
        throw error;
      });
    };
    const originalStartIndex = SearchService.prototype.startIndex;
    SearchService.prototype.startIndex = function (input, ...args) {
      const record = {
        spaceId: input && input.spaceId, rootId: input && input.rootId,
        changedPaths: Array.isArray(input && input.changedPaths) ? input.changedPaths.slice() : null,
        rescanIntervalMs: this.rescanIntervalMs,
        startedNs: String(process.hrtime.bigint()), startedAt: new Date().toISOString()
      };
      globalThis.__openbotUiPerf.indexRuns.push(record);
      return Promise.resolve(originalStartIndex.call(this, input, ...args)).then(value => {
        record.settledNs = String(process.hrtime.bigint()); record.settledAt = new Date().toISOString();
        record.coverage = value && value.coverage ? {
          status: value.coverage.status, indexRevision: value.coverage.indexRevision,
          updatedAt: value.coverage.updatedAt, discovered: value.coverage.discovered,
          nameCovered: value.coverage.nameCovered, contentCovered: value.coverage.contentCovered
        } : null;
        record.settled = 'resolved';
        return value;
      }, error => {
        record.settledNs = String(process.hrtime.bigint()); record.settledAt = new Date().toISOString();
        record.settled = 'rejected'; record.errorCode = error && error.code || null;
        throw error;
      });
    };
    const WorkspaceService = load(path.join(app.getAppPath(), 'src/unified-workspace-service.js')).UnifiedWorkspaceService;
    if (!WorkspaceService || !WorkspaceService.prototype || typeof WorkspaceService.prototype.fileChanged !== 'function') {
      throw new Error('Could not instrument workspace file-change events in the selected Electron app');
    }
    const originalFileChanged = WorkspaceService.prototype.fileChanged;
    WorkspaceService.prototype.fileChanged = function (event, ...args) {
      globalThis.__openbotUiPerf.workspaceEvents.push({
        at: new Date().toISOString(), atNs: String(process.hrtime.bigint()),
        type: event && event.type || null, spaceId: event && event.spaceId || null,
        rootId: event && event.rootId || null, changed: event && event.changed === true,
        coverage: event && event.coverage ? {
          status: event.coverage.status, indexRevision: event.coverage.indexRevision,
          discovered: event.coverage.discovered, nameCovered: event.coverage.nameCovered,
          contentCovered: event.coverage.contentCovered, updatedAt: event.coverage.updatedAt
        } : null
      });
      return originalFileChanged.call(this, event, ...args);
    };
    const originalCancel = SearchService.prototype.cancel;
    SearchService.prototype.cancel = function (id, ...args) {
      const queryId = String(id || '');
      const record = globalThis.__openbotUiPerf.searches[queryId];
      const cancel = { queryId, atNs: String(process.hrtime.bigint()) };
      const result = originalCancel.call(this, id, ...args);
      cancel.cancelled = !!(result && result.cancelled);
      cancel.returnedNs = String(process.hrtime.bigint());
      globalThis.__openbotUiPerf.cancels.push(cancel);
      if (record) record.cancelAtNs = cancel.atNs;
      return result;
    };
    const originalPicker = dialog.showOpenDialog.bind(dialog);
    dialog.showOpenDialog = async (...args) => {
      const options = args.find(value => value && typeof value === 'object' && Array.isArray(value.properties));
      if (options && options.properties.includes('openDirectory')) {
        globalThis.__openbotUiPerf.pickerCalls.push({ properties: options.properties, selected: corpusPath, at: new Date().toISOString() });
        if (globalThis.__openbotUiPerf.pickerCalls.length !== 1) throw new Error('Only the single owned benchmark corpus may be authorized by this test');
        return { canceled: false, filePaths: [corpusPath] };
      }
      return originalPicker(...args);
    };
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      globalThis.__openbotUiPerf.blockedRequests.push({ url: details.url, resourceType: details.resourceType, at: new Date().toISOString() });
      callback({ cancel: true });
    });
    return { appPath: app.getAppPath(), userData: app.getPath('userData'), packaged: app.isPackaged, version: app.getVersion(), pid: process.pid, executable: process.execPath };
  }, corpus);
}

async function launchApp(runName) {
  const source = fingerprint(root);
  const started = performance.now();
  const env = makeAppEnv();
  const run = { name: runName, pid: null, startAt: new Date().toISOString(), launchStartedMs: started, lifecycleEvents: [] };
  const recordLifecycle = (type, detail = {}) => {
    const item = { run: runName, type, at: new Date().toISOString(), atPerformanceMs: performance.now(), ...detail };
    run.lifecycleEvents.push(item);
    report.lifecycleEvents.push(item);
    saveEvidence();
  };
  report.runs.push(run);
  const instance = { app: null, page: null, exitPromise: null, pid: null, name: runName, startedAt: run.startAt, startedMs: started };
  instance.app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 60000 });
  activeInstance = instance;
  instance.pid = instance.app.process().pid;
  run.pid = instance.pid;
  instance.exitPromise = new Promise(resolve => instance.app.process().once('exit', (code, signal) => {
    instance.exitRecord = { code, signal };
    recordLifecycle('electron-process-exit', instance.exitRecord);
    resolve(instance.exitRecord);
  }));
  for (const channel of ['stdout', 'stderr']) {
    instance.app.process()[channel]?.on('data', chunk => {
      const key = channel === 'stdout' ? 'electronStdout' : 'electronStderr';
      const value = String(chunk);
      run[key] = ((run[key] || '') + value).slice(-32768);
      saveEvidence();
    });
  }
  instance.page = await instance.app.firstWindow();
  const page = instance.page;
  page.on('close', () => recordLifecycle('playwright-page-close'));
  page.on('crash', error => recordLifecycle('playwright-page-crash', { error: error && error.message || String(error || '') }));
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) recordLifecycle('playwright-main-frame-navigation', { url: frame.url() }); });
  page.setDefaultTimeout(20000);
  await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') report.rendererConsoleErrors.push(message.text()); });
  page.on('request', request => { if (/^https?:/i.test(request.url())) report.rendererRequests.push(request.url()); });
  await instance.app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.setSize(1440, 940); window.show();
  });
  await page.locator('#chat-input').waitFor({ state: 'attached' });
  await page.waitForFunction(() => !document.querySelector('#set-theme')?.disabled, null, { polling: 'raf', timeout: 30000 });
  const mainIdentity = await installMainInstrumentation(instance.app);
  const runtimeInfo = await page.evaluate(() => window.grokbot.info());
  const sourceNow = fingerprint(root);
  Object.assign(run, {
    launchToChatReadyMs: performance.now() - started,
    identity: mainIdentity, runtimeInfo,
    sourceFingerprintAtLaunch: source.sourceSha256,
    sourceFingerprintAtInstrumentation: sourceNow.sourceSha256,
    runtimeFingerprintMatchesCheckoutAtLaunch: runtimeInfo.runtime && runtimeInfo.runtime.build && runtimeInfo.runtime.build.sourceSha256 === source.sourceSha256,
    packaged: mainIdentity.packaged
  });
  assert.equal(mainIdentity.userData, profile, 'the tested Electron app must use only the isolated owned profile');
  assert.equal(mainIdentity.pid, instance.pid, 'the recorded Electron PID must be the actual runtime PID');
  assert.equal(mainIdentity.packaged, Boolean(executable), 'the selected source/package mode must match the actual runtime');
  assert(runtimeInfo.runtime && runtimeInfo.runtime.build && typeof runtimeInfo.runtime.build.sourceSha256 === 'string',
    'the actual Electron runtime must report its source fingerprint');
  if (executable) assert.equal(fs.realpathSync(mainIdentity.executable), fs.realpathSync(executable), 'the selected app executable must actually run');
  await startMemorySampler(instance.pid, runName);
  await page.evaluate(() => {
    window.__openbotUiPerfPage = { searchInput: null, cancelClickAt: null, chatKey: null, wheelAt: null, scrollAt: null, scrollFrameAt: null, workspaceEvents: [], uiEventRing: [] };
    const eventRingLimit = 120;
    const shortValue = (value, limit = 160) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, limit);
    const elementClass = element => {
      if (!element) return '';
      if (typeof element.className === 'string') return shortValue(element.className, 96);
      if (element.className && typeof element.className.baseVal === 'string') return shortValue(element.className.baseVal, 96);
      return '';
    };
    const recordUiEvent = (event, phase) => {
      const target = event.target instanceof Element ? event.target : null;
      const currentInput = document.querySelector('.ouw-search-input');
      const targetIsSearchInput = Boolean(target && target.matches('.ouw-search-input'));
      const record = {
        type: event.type, phase, at: new Date().toISOString(), atPerformanceMs: performance.now(),
        value: targetIsSearchInput ? shortValue(target.value) : null,
        targetConnected: Boolean(target && target.isConnected),
        targetIsCurrentInput: target === currentInput,
        targetTag: target ? target.tagName.toLowerCase() : null,
        targetClass: elementClass(target),
        currentInputValue: currentInput ? shortValue(currentInput.value) : null,
        activeElementClass: elementClass(document.activeElement),
        view: document.body && document.body.dataset ? document.body.dataset.ouwView || null : null
      };
      if (event.type === 'click') {
        const button = target && target.closest ? target.closest('button,[role="button"]') : null;
        const labelNode = button && button.matches('.ouw-root-select,.ouw-search-result')
          ? button.querySelector('.ouw-row-title') : button;
        record.buttonLabel = button ? shortValue(labelNode ? labelNode.textContent : button.textContent, 96) : null;
        record.buttonClass = elementClass(button);
        record.buttonView = button && button.getAttribute('data-ouw-view') || null;
      }
      if (event.type === 'keydown' && targetIsSearchInput) {
        record.key = shortValue(event.key, 32);
        record.ctrlKey = event.ctrlKey === true;
        record.metaKey = event.metaKey === true;
        record.altKey = event.altKey === true;
        record.shiftKey = event.shiftKey === true;
        record.repeat = event.repeat === true;
      }
      const ring = window.__openbotUiPerfPage.uiEventRing;
      ring.push(record);
      if (ring.length > eventRingLimit) ring.splice(0, ring.length - eventRingLimit);
    };
    for (const type of ['beforeinput', 'input']) {
      const recordSearchInputEvent = (event, phase) => {
        if (event.target instanceof Element && event.target.matches('.ouw-search-input')) recordUiEvent(event, phase);
      };
      document.addEventListener(type, event => recordSearchInputEvent(event, 'capture'), true);
      document.addEventListener(type, event => recordSearchInputEvent(event, 'bubble'), false);
    }
    for (const type of ['keydown']) {
      document.addEventListener(type, event => {
        if (event.target instanceof Element && event.target.matches('.ouw-search-input')) recordUiEvent(event, 'capture');
      }, true);
      document.addEventListener(type, event => {
        if (event.target instanceof Element && event.target.matches('.ouw-search-input')) recordUiEvent(event, 'bubble');
      }, false);
    }
    for (const type of ['focusin', 'focusout']) {
      const isSearchInput = element => element instanceof Element && element.matches('.ouw-search-input');
      document.addEventListener(type, event => {
        if (isSearchInput(event.target) || isSearchInput(event.relatedTarget)) recordUiEvent(event, 'capture');
      }, true);
      document.addEventListener(type, event => {
        if (isSearchInput(event.target) || isSearchInput(event.relatedTarget)) recordUiEvent(event, 'bubble');
      }, false);
    }
    document.addEventListener('click', event => {
      const target = event.target instanceof Element ? event.target : null;
      if (target && target.closest('.ouw-root-select,.ouw-switcher-tab,.ouw-search-input,.ouw-search-select,.ouw-search-results .ouw-search-result,.ouw-search-results .ouw-inline-action,[data-ouw-view]')) {
        recordUiEvent(event, 'capture');
      }
    }, true);
    window.addEventListener('blur', event => recordUiEvent(event, 'window'));
    window.addEventListener('focus', event => recordUiEvent(event, 'window'));
    document.addEventListener('visibilitychange', event => recordUiEvent(event, 'document'));
    if (window.grokbot && typeof window.grokbot.onUnifiedWorkspaceChanged === 'function') {
      window.grokbot.onUnifiedWorkspaceChanged(event => {
        const box = document.querySelector('.ouw-search-results');
        const input = document.querySelector('.ouw-search-input');
        window.__openbotUiPerfPage.workspaceEvents.push({
          at: new Date().toISOString(), atPerformanceMs: performance.now(), event,
          searchInput: input ? input.value : null,
          searchDom: box ? {
            queryId: box.dataset.queryId || '', scopeRevision: box.dataset.scopeRevision || '',
            searching: box.dataset.searching === 'true', complete: box.dataset.complete === 'true',
            rows: box.querySelectorAll('.ouw-search-result').length,
            statusText: box.querySelector('.ouw-search-status')?.textContent || '',
            emptyText: box.querySelector('.ouw-subtle-empty')?.textContent || ''
          } : null
        });
      });
    }
    document.addEventListener('input', event => {
      if (event.target && event.target.matches('.ouw-search-input')) window.__openbotUiPerfPage.searchInput = { value: event.target.value, at: performance.now() };
    }, true);
    document.addEventListener('keydown', event => {
      if (event.target && event.target.id === 'chat-input') {
        const sample = { key: event.key, at: performance.now(), frameAt: null, valueAtFrame: null };
        window.__openbotUiPerfPage.chatKey = sample;
        // Timestamp paint observation in the renderer event task. Scheduling
        // these frames after a driver round trip also measures driver stalls.
        requestAnimationFrame(() => requestAnimationFrame(() => {
          sample.frameAt = performance.now();
          sample.valueAtFrame = document.querySelector('#chat-input')?.value;
        }));
      }
    }, true);
    document.addEventListener('click', event => {
      const button = event.target && event.target.closest && event.target.closest('.ouw-search-results .ouw-inline-action');
      if (button && /stop search|停止搜索/i.test(button.textContent || '')) window.__openbotUiPerfPage.cancelClickAt = performance.now();
    }, true);
    document.addEventListener('wheel', event => {
      if (event.target && event.target.closest && event.target.closest('.ouw-sidebar-list')) window.__openbotUiPerfPage.wheelAt = performance.now();
    }, true);
    document.addEventListener('scroll', event => {
      if (event.target && event.target.classList && event.target.classList.contains('ouw-sidebar-list')) {
        const state = window.__openbotUiPerfPage;
        state.scrollAt = performance.now();
        const wheelAt = state.wheelAt;
        if (wheelAt !== null) requestAnimationFrame(() => requestAnimationFrame(() => {
          if (state.wheelAt === wheelAt) state.scrollFrameAt = performance.now();
        }));
      }
    }, true);
  });
  await page.locator('#chat-input').waitFor({ state: 'visible' });
  run.uiReadyMs = performance.now() - started;
  return instance;
}

async function captureServiceTrace(instance, phase = 'snapshot') {
  if (!instance || !instance.app || !instance.page) return null;
  const main = await instance.app.evaluate(() => globalThis.__openbotUiPerf ? {
    ...globalThis.__openbotUiPerf, capturedAt: new Date().toISOString(), capturedNs: String(process.hrtime.bigint())
  } : null);
  let renderer = null;
  let rendererError = null;
  try {
    renderer = await instance.page.evaluate(() => {
      const state = window.__openbotUiPerfPage;
      if (!state) return null;
      return {
        searchInput: state.searchInput || null, cancelClickAt: state.cancelClickAt || null,
        chatKey: state.chatKey || null, wheelAt: state.wheelAt || null, scrollAt: state.scrollAt || null, scrollFrameAt: state.scrollFrameAt || null,
        workspaceEvents: Array.isArray(state.workspaceEvents) ? state.workspaceEvents : [],
        uiEventRing: Array.isArray(state.uiEventRing) ? state.uiEventRing.slice(-120) : []
      };
    });
  }
  catch (error) { rendererError = error.message || String(error); }
  const trace = { run: instance.name, phase, capturedAt: new Date().toISOString(), main, renderer, rendererError };
  serviceTraces.push(trace);
  saveEvidence();
  return trace;
}

function assessPeriodicRescan(trace, rootId, baselineRevision) {
  const main = trace && trace.main || {};
  const ns = value => typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) : null;
  const indexRuns = (main.indexRuns || []).filter(item => item.rootId === rootId);
  const baselineRun = indexRuns[0] || null;
  const baselineNs = ns(baselineRun?.settledNs);
  const baselineValid = baselineRun?.settled === 'resolved' && baselineNs !== null &&
    Number.isFinite(baselineRevision) && baselineRun.coverage?.indexRevision === baselineRevision;
  const periodicRuns = indexRuns.slice(1).map((run, index) => ({ run, previous: indexRuns[index], rootRunIndex: index + 1 })).filter(({ run, previous }) => {
    if (run.changedPaths !== null || !run.startedAt || !previous?.settledAt) return false;
    const intervalMs = Number(run.rescanIntervalMs) > 0 ? Number(run.rescanIntervalMs) : 30000;
    return Date.parse(run.startedAt) - Date.parse(previous.settledAt) >= intervalMs - 1000;
  });
  const events = (main.workspaceEvents || []).filter(item => item.rootId === rootId);
  const rendererEvents = trace?.renderer?.workspaceEvents || [];
  const searches = Object.values(main.searches || {});
  const assessments = periodicRuns.map(({ run, rootRunIndex }, periodicIndex) => {
    const startNs = ns(run.startedNs), endNs = ns(run.settledNs);
    const startAt = Date.parse(run.startedAt), endAt = Date.parse(run.settledAt);
    const completed = run.settled === 'resolved' && startNs !== null && endNs !== null && endNs >= startNs &&
      Number.isFinite(startAt) && Number.isFinite(endAt) && endAt >= startAt;
    const inWindow = item => completed && ns(item.atNs) !== null && ns(item.atNs) >= startNs && ns(item.atNs) <= endNs;
    const scanEvents = events.filter(inWindow);
    const progressEvents = scanEvents.filter(item => item.type === 'progress');
    const indexedEvents = scanEvents.filter(item => item.type === 'indexed');
    const unchangedRunRevision = run.coverage?.indexRevision === baselineRevision;
    const changedEvents = scanEvents.filter(item => item.changed === true ||
      item.coverage && item.coverage.indexRevision !== baselineRevision);
    const noChangeCompletion = indexedEvents.find(item => item.changed === false && item.coverage?.indexRevision === baselineRevision);
    const inRendererWindow = item => {
      const detail = item.event?.fileEvent || item.event || {};
      const at = Date.parse(item.at);
      return completed && detail.rootId === rootId && detail.type === 'progress' && detail.changed !== true && at >= startAt && at <= endAt;
    };
    const renderedProgress = rendererEvents.filter(inRendererWindow);
    const renderedEvent = renderedProgress.find(item => typeof item.searchInput === 'string' && item.searchInput.trim());
    const preservedSearchEvent = renderedProgress.find(item => {
      const state = item.searchDom, search = state && main.searches?.[state.queryId], response = search?.response;
      const startedNs = ns(search?.startedNs), settledNs = ns(search?.settledNs);
      // Renderer events have millisecond wall-clock timestamps. Anchor them to
      // this run's monotonic start; allow only the timestamp's 1ms resolution.
      const observedNs = startNs + BigInt(Math.round((Date.parse(item.at) - startAt) * 1e6));
      const clockResolutionNs = 1000000n;
      return search && response && typeof item.searchInput === 'string' && item.searchInput.trim() &&
        search.queryId === state.queryId && response.queryId === state.queryId && search.query === item.searchInput &&
        Number.isFinite(response.scopeRevision) && String(state.scopeRevision) === String(response.scopeRevision) &&
        search.settled === 'resolved' && startedNs !== null && settledNs !== null && settledNs >= startedNs &&
        startedNs <= observedNs + clockResolutionNs &&
        Array.isArray(response.coverage) && response.coverage.some(coverage => coverage.rootId === rootId &&
          coverage.status === 'ready' && coverage.indexRevision === baselineRevision) &&
        (state.searching === true || state.complete === true && response.complete === true && settledNs <= observedNs + clockResolutionNs) &&
        !/file index changed|文件索引发生变化/i.test(state.statusText || '');
    });
    const overlappingSearches = searches.filter(search => ns(search.startedNs) !== null && ns(search.settledNs) !== null &&
      search.response?.coverage?.some(coverage => coverage.rootId === rootId) &&
      progressEvents.some(event => ns(search.startedNs) <= ns(event.atNs) && ns(event.atNs) <= ns(search.settledNs))).map(search => search.queryId);
    const reasons = [];
    if (!baselineValid || !completed || startNs < baselineNs) reasons.push('incomplete-or-invalid-run');
    if (!unchangedRunRevision || changedEvents.length) reasons.push('index-changed-or-wrong-revision');
    if (!progressEvents.length) reasons.push('no-progress-in-this-run');
    if (!noChangeCompletion) reasons.push('no-unchanged-completion-in-this-run');
    if (!preservedSearchEvent) reasons.push('no-known-query-preserved-in-this-run');
    return { periodicIndex, rootRunIndex, startedAt: run.startedAt, settledAt: run.settledAt || null, completed,
      diagnosticScanIndexRevision: run.coverage?.indexRevision ?? null,
      progressEvents: progressEvents.length, indexedEvents: indexedEvents.length, changedEvents: changedEvents.length,
      unchangedRevisionCompletion: Boolean(noChangeCompletion),
      completedIndexRevision: noChangeCompletion?.coverage?.indexRevision ?? null,
      changedFlagOnCompletion: noChangeCompletion ? noChangeCompletion.changed : null,
      searchesOverlappingProgress: [...new Set(overlappingSearches)],
      rendererProgressEvents: renderedProgress.length,
      rendererObservedProgressDuringQuery: Boolean(renderedEvent), rendererEventSnapshot: renderedEvent || null,
      rendererPreservedSearchDuringProgress: Boolean(preservedSearchEvent), rendererPreservedSearchSnapshot: preservedSearchEvent || null,
      noChangeCompletionSnapshot: noChangeCompletion || null, reasons, accepted: reasons.length === 0 };
  });
  const selected = assessments.find(item => item.accepted) || null;
  const diagnostic = selected || assessments[0] || {};
  report.periodicRescan = {
    baselineIndexRevision: baselineRevision, periodicFullScanStarts: periodicRuns.length,
    periodicFullScanCompleted: assessments.filter(item => item.completed).length,
    diagnosticScanIndexRevision: diagnostic.diagnosticScanIndexRevision ?? null,
    progressEvents: diagnostic.progressEvents || 0, indexedEvents: diagnostic.indexedEvents || 0,
    unchangedRevisionCompletion: diagnostic.unchangedRevisionCompletion === true,
    completedIndexRevision: diagnostic.completedIndexRevision ?? null,
    changedFlagOnCompletion: diagnostic.changedFlagOnCompletion ?? null,
    searchesOverlappingProgress: diagnostic.searchesOverlappingProgress || [],
    rendererObservedProgressDuringQuery: diagnostic.rendererObservedProgressDuringQuery === true,
    rendererEventSnapshot: diagnostic.rendererEventSnapshot || null,
    rendererPreservedSearchDuringProgress: diagnostic.rendererPreservedSearchDuringProgress === true,
    rendererPreservedSearchSnapshot: diagnostic.rendererPreservedSearchSnapshot || null,
    selectedPeriodicRunIndex: selected?.periodicIndex ?? null,
    selectedRootRunIndex: selected?.rootRunIndex ?? null,
    runAssessments: assessments,
    selectionRule: 'First independently complete eligible periodic scan with its own progress, unchanged completion and matching real-query DOM evidence. No evidence is combined across scan windows. Indices are zero-based.',
    accepted: Boolean(selected)
  };
  return report.periodicRescan;
}

async function closeApp(instance, runName) {
  if (!instance) return null;
  if (instance.closeFailure) throw instance.closeFailure;
  if (instance.archiveDone) return instance.archiveResult;
  if (instance.app && !instance.closeStarted && !instance.exitRecord) {
    instance.closeStarted = true;
    await stopMemorySampler();
    await recordIndexStorage(runName, 'normal-shutdown-before-close');
    try {
      const proof = await gracefulClose(instance.app, evidence, { timeoutMs: 60000 });
      (report.closeProofs ||= []).push({ run: runName, ...proof });
    } catch (error) {
      if (error.quitProof) (report.closeProofs ||= []).push({ run: runName, ...error.quitProof });
      instance.closeFailure = error;
      throw error;
    }
  }
  const exit = instance.exitRecord || await Promise.race([instance.exitPromise, sleep(30000).then(() => null)]);
  const exitRecord = { name: runName, pid: instance.pid, code: exit && exit.code, signal: exit && exit.signal, closedAt: new Date().toISOString(), closeError: instance.closeError || null };
  const run = report.runs.find(item => item.name === runName);
  if (run) run.exit = exitRecord;
  if (exit) instance.app = null;
  if (!exit) throw new Error('Electron did not exit after normal close; preserve the owned profile and process for diagnosis');
  await stopMemorySampler();
  await recordIndexStorage(runName, 'normal-shutdown-after-exit');
  const archive = await waitForProfileArchive({ home: profile, archiveRoot: recovery, timeoutMs: 120000 });
  const pendingPath = path.join(recovery, 'shutdown-pending.json');
  const pending = fs.existsSync(pendingPath) ? JSON.parse(fs.readFileSync(pendingPath, 'utf8')) : null;
  const markerPath = path.join(profile, '.unified-workspace-profile.json');
  const marker = fs.existsSync(markerPath) ? JSON.parse(fs.readFileSync(markerPath, 'utf8')) : null;
  if (archive.status === 'complete') {
    assert(pending && pending.status === 'complete', 'the shutdown archive receipt must be complete');
    assert(marker && marker.lastPostUpgradeArchive === pending.archiveDirectory, 'profile marker must point at the completed post-upgrade archive');
    const manifest = JSON.parse(fs.readFileSync(path.join(pending.archiveDirectory, 'manifest.json'), 'utf8'));
    assert(Array.isArray(manifest.files) && manifest.files.length > 0, 'completed profile archive must have a non-empty manifest');
    await recordIndexStorage(runName, 'archived-state', pending.archiveDirectory);
    const receiptCopy = path.join(evidence, `shutdown-${runName}.json`);
    writeJson(receiptCopy, pending);
    report.archiveReceipts.push({ run: runName, status: archive.status, archiveDirectory: pending.archiveDirectory, manifestFileCount: manifest.files.length, receiptCopy });
  } else {
    report.archiveReceipts.push({ run: runName, status: archive.status });
  }
  report.runs.find(run => run.name === runName).archive = report.archiveReceipts.at(-1);
  instance.archiveDone = true;
  instance.archiveResult = archive;
  saveEvidence();
  if (activeInstance === instance) activeInstance = null;
  assert.deepEqual(exit, { code: 0, signal: null }, 'each owned Electron run must exit normally with code 0 and no signal');
  return archive;
}

async function waitUiStatus(page, rootId) {
  const result = await page.evaluate(async ({ rootId }) => window.grokbot.unifiedWorkspaceIndexStatus({ spaceId: 'personal', rootId, scopeRevision: 1 }), { rootId });
  assert(result && result.ok === true && result.coverage, 'actual index-status IPC must return a coverage record: ' + JSON.stringify(result));
  return result.coverage;
}

function assertCoverage(coverage, expectedDiscovered, label) {
  assert.equal(coverage.status, 'ready', label + ' must be fully ready');
  assert.equal(coverage.discovered, expectedDiscovered, label + ' must cover every expected file');
  assert.equal(coverage.nameCovered, expectedDiscovered, label + ' name coverage must match the corpus');
  assert.equal(coverage.contentCovered, expectedDiscovered, label + ' content coverage must match the corpus');
  for (const field of ['ignored', 'binary', 'tooLarge', 'unreadable', 'unsupportedEncoding', 'unstable', 'symlinkCount']) {
    assert.equal(Number(coverage[field] || 0), 0, label + ' has incomplete coverage field ' + field);
  }
}

async function waitForCoverageReady(page, rootId, { expectedDiscovered = expectedCount, timeoutMs = stress ? 900000 : 120000, startedAt = performance.now() } = {}) {
  const deadline = performance.now() + timeoutMs;
  let previousProgress = -1;
  while (performance.now() < deadline) {
    const coverage = await waitUiStatus(page, rootId);
    if (coverage.status === 'ready') {
      assertCoverage(coverage, expectedDiscovered, 'complete ' + kind + ' UI coverage');
      return { coverage, indexMs: performance.now() - startedAt, elapsedSinceStartMs: performance.now() - startedAt, indexStartedAtMs: startedAt };
    }
    const progressCount = Number(coverage.contentCovered || 0);
    if (progressCount >= previousProgress + 250 || performance.now() - startedAt < 5000 && progressCount !== previousProgress) {
      previousProgress = progressCount;
      progress('index-progress', { mode: kind, status: coverage.status, discovered: coverage.discovered, contentCovered: progressCount, elapsedMs: performance.now() - startedAt });
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for actual UI-bound ${kind} corpus index to finish (${timeoutMs}ms)`);
}

async function captureIndexReadySurface(instance) {
  const snapshot = { capturedAt: new Date().toISOString(), pageIsClosed: instance.page.isClosed(), windows: [], renderer: null, errors: [] };
  try {
    snapshot.windows = await instance.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(window => ({
      id: window.id, destroyed: window.isDestroyed(), visible: window.isVisible(), minimized: window.isMinimized(),
      webContentsId: window.webContents.id, webContentsDestroyed: window.webContents.isDestroyed(),
      url: window.webContents.getURL(), loading: window.webContents.isLoading(), renderProcessId: window.webContents.getOSProcessId()
    })));
  } catch (error) { snapshot.errors.push('BrowserWindow snapshot: ' + (error.message || String(error))); }
  if (!snapshot.pageIsClosed) {
    try {
      snapshot.renderer = await instance.page.evaluate(() => {
        const shortText = (value, limit = 800) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, limit);
        const shortClass = element => {
          if (!element) return '';
          if (typeof element.className === 'string') return shortText(element.className, 96);
          if (element.className && typeof element.className.baseVal === 'string') return shortText(element.className.baseVal, 96);
          return '';
        };
        const input = document.querySelector('.ouw-search-input');
        const selectedRoot = document.querySelector('.ouw-root-select.is-selected');
        const coverage = document.querySelector('.ouw-root-group .ouw-root-coverage');
        const box = document.querySelector('.ouw-search-results');
        const rows = box ? Array.from(box.querySelectorAll('.ouw-search-result')) : [];
        const ring = window.__openbotUiPerfPage && Array.isArray(window.__openbotUiPerfPage.uiEventRing)
          ? window.__openbotUiPerfPage.uiEventRing.slice(-120) : [];
        return {
          url: location.href, visibilityState: document.visibilityState, view: document.body.dataset.ouwView || null,
          searchInputCount: document.querySelectorAll('.ouw-search-input').length,
          searchInputVisible: Boolean(input && input.getClientRects().length),
          searchInputValue: input ? shortText(input.value, 160) : null,
          searchInputConnected: Boolean(input && input.isConnected),
          selectedRoot: selectedRoot ? {
            label: shortText(selectedRoot.querySelector('.ouw-row-title')?.textContent, 96),
            className: shortClass(selectedRoot)
          } : null,
          navigationStatus: coverage ? shortText(coverage.textContent) : null,
          currentQueryDom: box ? {
            queryId: box.dataset.queryId || '', scopeRevision: box.dataset.scopeRevision || '',
            searching: box.dataset.searching === 'true', complete: box.dataset.complete === 'true',
            rowCount: rows.length, firstRows: rows.slice(0, 5).map(row => shortText(row.querySelector('.ouw-row-title')?.textContent, 160)),
            statusText: shortText(box.querySelector('.ouw-search-status')?.textContent),
            emptyText: shortText(box.querySelector('.ouw-subtle-empty')?.textContent, 240)
          } : null,
          uiEventRing: ring,
          searchResultsCount: document.querySelectorAll('.ouw-search-results').length,
          bodyClass: shortText(document.body.className, 160)
        };
      });
    } catch (error) { snapshot.errors.push('renderer snapshot: ' + (error.message || String(error))); }
  }
  return snapshot;
}

async function captureQueryFailureEvidence(page, queryInfo) {
  const capture = {
    id: `query-failure-${queryInfo.phase}-${queryInfo.group}-${queryInfo.index}`,
    capturedAt: new Date().toISOString(), query: queryInfo, snapshot: null, screenshot: null, errors: []
  };
  const instance = activeInstance && activeInstance.page === page ? activeInstance : null;
  if (instance) {
    try { capture.snapshot = await captureIndexReadySurface(instance); }
    catch (error) { capture.errors.push('Failure surface snapshot: ' + (error.message || String(error))); }
  } else {
    capture.errors.push('No active owned Electron instance matched the failed query page.');
  }
  if (!page.isClosed()) {
    const destination = path.join(evidence, `ui-query-failure-${queryInfo.phase}-${queryInfo.group}-${queryInfo.index}.png`);
    try {
      await page.screenshot({ path: destination, animations: 'disabled', timeout: 10000 });
      capture.screenshot = destination;
      report.screenshots.push(destination);
    } catch (error) { capture.errors.push('Failure screenshot: ' + (error.message || String(error))); }
  } else {
    capture.errors.push('The failed query page was already closed before screenshot capture.');
  }
  report.failureCaptures.push(capture);
  saveEvidence();
  return capture;
}

async function clickBindFolder(instance, startedAt) {
  const page = instance.page;
  await page.locator('.ouw-switcher-tab[data-ouw-view="files"]').click();
  await page.waitForFunction(() => document.body.dataset.ouwView === 'files', null, { polling: 'raf', timeout: 10000 });
  const bind = page.getByRole('button', { name: 'Bind folder', exact: true });
  await bind.waitFor({ state: 'visible' });
  const before = await page.evaluate(async () => {
    const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
    if (!state.ok) throw new Error('Isolated workspace state is unavailable: ' + JSON.stringify(state));
    return state.roots || [];
  });
  assert.equal(before.length, 0, 'the isolated profile must not start with bound directories');
  const clickAt = performance.now();
  report.initialIndex = { bindClickedAtPerformanceMs: clickAt, bindStartedAt: new Date().toISOString() };
  await bind.click();
  await waitForPageEvaluation(page, async expectedPath => {
    const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
    return state.ok && Array.isArray(state.roots) && state.roots.some(item => item.canonicalPath === expectedPath || item.path === expectedPath || item.locator === expectedPath);
  }, corpus, { pollMs: 100, timeoutMs: 10000, description: 'real bind-root IPC to register the fixed corpus' });
  const state = await page.evaluate(() => window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 }));
  const rootBinding = state.roots.find(item => [item.canonicalPath, item.path, item.locator].includes(corpus));
  assert(rootBinding && rootBinding.id, 'real bind-root IPC must register the selected fixed corpus');
  assert.equal(rootBinding.hostId, 'local');
  const bindAckMs = performance.now() - clickAt;
  report.initialIndex = { bindClickedAtPerformanceMs: clickAt, bindStartedAt: new Date().toISOString(), bindAckMs, confirmedAt: new Date().toISOString(), startedAtElapsedMs: performance.now() - startedAt, rootId: rootBinding.id, rootPath: rootBinding.canonicalPath || rootBinding.path || rootBinding.locator };
  report.initialIndex.bindWithinTarget = !stress || bindAckMs <= report.thresholds.stressBindMs;
  const rootButton = page.locator('.ouw-root-select').filter({ hasText: path.basename(corpus) }).first();
  if (!await rootButton.evaluate(node => node.classList.contains('is-selected'))) await rootButton.click();
  await page.locator('.ouw-root-select.is-selected').filter({ hasText: path.basename(corpus) }).first().waitFor({ state: 'visible', timeout: 5000 });
  return rootBinding;
}

async function clearSearch(page) {
  const input = page.locator('.ouw-search-input');
  await input.waitFor({ state: 'visible' });
  if (await input.inputValue()) await input.fill('');
  await page.waitForFunction(() => {
    const input = document.querySelector('.ouw-search-input');
    const box = document.querySelector('.ouw-search-results');
    if (!input || input.value !== '') return false;
    return !box || box.dataset.queryId === '' && box.dataset.searching === 'false' && !box.querySelector('.ouw-search-result');
  }, null, { polling: 'raf', timeout: 10000 });
}

async function setSearchKind(page, value) {
  await clearSearch(page);
  await page.getByLabel('Search type', { exact: true }).selectOption(value);
  await page.waitForFunction(expected => document.querySelector('.ouw-search-select[aria-label="Search type"]')?.value === expected, value, { polling: 'raf', timeout: 5000 });
}

async function readUiResult(page) {
  return page.locator('.ouw-search-results').evaluate(node => {
    const rows = Array.from(node.querySelectorAll('.ouw-search-result'));
    return {
      queryId: node.dataset.queryId || '', scopeRevision: node.dataset.scopeRevision || '',
      searching: node.dataset.searching === 'true', complete: node.dataset.complete === 'true',
      rows: rows.map(row => ({ path: row.querySelector('.ouw-row-title')?.textContent || '', snippet: row.querySelector('.ouw-search-snippet')?.textContent || '', text: row.textContent || '' })),
      statusText: node.querySelector('.ouw-search-status')?.textContent || '',
      emptyText: node.querySelector('.ouw-subtle-empty')?.textContent || ''
    };
  });
}

async function runUiQuery(page, { phase, group, kind: searchKind, query, expectedRelativePath = null, expectHit, screenshotName, externalStartAt = null }) {
  await setSearchKind(page, searchKind);
  const input = page.locator('.ouw-search-input');
  await page.evaluate(() => { window.__openbotUiPerfPage.searchInput = null; });
  await input.fill(query);
  let waitError = null;
  let failureCapture = null;
  try {
    await page.waitForFunction(({ expectedPath, expectHit }) => {
      const box = document.querySelector('.ouw-search-results');
      if (!box || box.dataset.searching !== 'false' || box.dataset.complete !== 'true' || !box.dataset.queryId) return false;
      const rows = Array.from(box.querySelectorAll('.ouw-search-result'));
      if (expectHit) return rows.some(row => !expectedPath || row.querySelector('.ouw-row-title')?.textContent === expectedPath);
      const empty = box.querySelector('.ouw-subtle-empty')?.textContent || '';
      return rows.length === 0 && /fully searched scope|完整范围|覆盖完整/.test(empty);
    }, { expectedPath: expectedRelativePath, expectHit }, { polling: 'raf', timeout: 30000 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  } catch (error) {
    waitError = error.message || String(error);
    failureCapture = await captureQueryFailureEvidence(page, {
      phase, group, index: querySamples.length + 1, kind: searchKind,
      query, expectedRelativePath, expectHit, waitError: waitError.slice(0, 1200)
    });
  }
  let result = null;
  try { result = await readUiResult(page); } catch {}
  const event = await page.evaluate(() => window.__openbotUiPerfPage.searchInput);
  const renderedAt = await page.evaluate(() => performance.now());
  const inputAt = event && event.value === query ? event.at : null;
  const completeNoHit = Boolean(result && result.complete && result.rows.length === 0 && /fully searched scope|完整范围|覆盖完整/.test(result.emptyText));
  const matchingRows = result ? result.rows.filter(row => expectedRelativePath ? row.path === expectedRelativePath : true) : [];
  const correct = Boolean(!waitError && result && !result.searching && result.complete && result.scopeRevision === '1' && result.queryId &&
    (expectHit ? matchingRows.length > 0 : completeNoHit));
  const sample = {
    index: querySamples.length + 1, phase, group, kind: searchKind, query,
    queryLength: query.length, expectedRelativePath, expectedHit: expectHit,
    queryId: result && result.queryId || null, scopeRevision: result && result.scopeRevision || null,
    inputAtPerformanceMs: inputAt, renderedAtPerformanceMs: renderedAt,
    latencyMs: inputAt === null ? null : renderedAt - inputAt,
    elapsedSinceMutationMs: externalStartAt === null ? null : performance.now() - externalStartAt,
    resultComplete: result && result.complete, noHitComplete: completeNoHit,
    resultCount: result && result.rows.length, actualPaths: result ? result.rows.map(row => row.path) : [],
    statusText: result && result.statusText || '', emptyText: result && result.emptyText || '',
    correct, waitError, failureCaptureId: failureCapture && failureCapture.id || null
  };
  if (!correct && !failureCapture) {
    failureCapture = await captureQueryFailureEvidence(page, {
      phase, group, index: sample.index, kind: searchKind,
      query, expectedRelativePath, expectHit, waitError: null
    });
    sample.failureCaptureId = failureCapture.id;
  }
  querySamples.push(sample);
  if (screenshotName && querySamples.filter(item => item.phase === phase && item.group === group).length === 1) {
    const destination = path.join(evidence, screenshotName + '.png');
    await page.screenshot({ path: destination, animations: 'disabled' });
    report.screenshots.push(destination);
  }
  if (querySamples.length % 50 === 0) {
    saveEvidence(); progress('query-samples', { phase, completed: querySamples.length, total: 800 + updateSamples.length, lastLatencyMs: sample.latencyMs, group });
  }
  if (!correct) throw new Error(`Incorrect or incomplete ${phase}/${group} UI result for ${JSON.stringify(query)}: ${JSON.stringify(sample)}`);
  return sample;
}

function summarizeQueries() {
  const out = {};
  for (const phase of ['cold-distinct', 'warm-repeat']) {
    out[phase] = {};
    for (const group of ['name', 'content-hit', 'content-nohit']) {
      const rows = querySamples.filter(sample => sample.phase === phase && sample.group === group);
      out[phase][group] = stats(rows.map(sample => sample.latencyMs).filter(Number.isFinite));
      out[phase][group].correct = rows.filter(sample => sample.correct).length;
      out[phase][group].completeNoHit = group !== 'content-nohit' || rows.filter(sample => sample.noHitComplete).length;
    }
  }
  report.querySummary = out;
  report.queryCorrectness = { total: querySamples.length, correct: querySamples.filter(sample => sample.correct).length, completeNoHit: querySamples.filter(sample => sample.group === 'content-nohit' && sample.noHitComplete).length };
  return out;
}

async function runQueryPhases(page, dataset) {
  const cases = buildQueryCases(dataset);
  const phaseStart = performance.now();
  for (const phase of ['cold-distinct', 'warm-repeat']) {
    for (const testCase of cases) {
      await runUiQuery(page, {
        phase, group: testCase.group, kind: testCase.kind, query: testCase.query,
        expectedRelativePath: testCase.expectedRelativePath, expectHit: testCase.expectHit,
        screenshotName: phase === 'cold-distinct' && testCase.group === 'name' && testCase.query.endsWith('0.txt') ? 'ui-name-hit' :
          phase === 'cold-distinct' && testCase.group === 'content-hit' && testCase.query === 'UWHIT_0000' ? 'ui-content-hit' :
          phase === 'cold-distinct' && testCase.group === 'content-nohit' && testCase.query.endsWith('000') ? 'ui-complete-nohit' : null
      });
    }
    progress('query-phase-complete', { phase, samples: querySamples.filter(sample => sample.phase === phase).length, elapsedMs: performance.now() - phaseStart });
    saveEvidence();
  }
  return summarizeQueries();
}

async function waitForRevision(page, rootId, previousRevision, expectedDiscovered, timeoutMs = 10000) {
  const deadline = performance.now() + timeoutMs;
  let last = null;
  while (performance.now() < deadline) {
    last = await waitUiStatus(page, rootId);
    if (last.status === 'ready' && Number(last.indexRevision) > Number(previousRevision) && Number(last.discovered) === expectedDiscovered && Number(last.contentCovered) === expectedDiscovered) return { ...last, _readyAtMs: performance.now() };
    await sleep(100);
  }
  throw new Error('Watcher/index update did not reach the expected revision: ' + JSON.stringify({ previousRevision, expectedDiscovered, last }));
}

async function runIncrementalUpdates(page, rootId) {
  const filename = `OpenBot-UI-Perf-${nonce}.txt`;
  const target = path.join(corpus, filename);
  assert(!fs.existsSync(target), 'The randomized corpus update path must be new and owned by this run');
  ownedUpdatePath = target;
  report.corpusMutations.ownedUpdateFile = { path: target, existedBeforeRun: false, created: false, removed: false, coverageRestored: false };
  report.corpusMutations.mutationAttempted = true;
  report.corpusMutations.restored = false;
  const rootCoverage = await waitUiStatus(page, rootId);
  const originalDiscovered = Number(rootCoverage.discovered);
  const record = (operation, fromRevision, beforeCount, token, beganAt, indexed, rendered) => {
    const sample = {
      operation, token, relativePath: filename,
      beforeIndexRevision: fromRevision, afterIndexRevision: Number(indexed.indexRevision),
      beforeDiscovered: beforeCount, afterDiscovered: Number(indexed.discovered),
      indexUpdatedAt: indexed.updatedAt,
      mutationToIndexMs: indexed._readyAtMs === undefined ? null : indexed._readyAtMs - beganAt,
      mutationToVisibleMs: performance.now() - beganAt,
      queryRenderLatencyMs: rendered.latencyMs, correct: rendered.correct,
      noHitComplete: rendered.noHitComplete === true
    };
    updateSamples.push(sample); saveEvidence();
    report.corpusMutations.operations.push({ operation, path: filename, token, at: new Date().toISOString(), revision: Number(indexed.indexRevision) });
    return sample;
  };
  let created = false;
  try {
    for (let i = 0; i < 10; i++) {
      const before = await waitUiStatus(page, rootId);
      const addToken = `UWP_UPDATE_${nonce}_${String(i).padStart(2, '0')}_ADD`;
      const addStart = performance.now();
      fs.writeFileSync(target, 'Owned UI update fixture ' + addToken + '\n', { mode: 0o600 }); created = true;
      report.corpusMutations.ownedUpdateFile.created = true;
      saveEvidence();
      const addIndex = await waitForRevision(page, rootId, before.indexRevision, originalDiscovered + 1);
      const addVisible = await runUiQuery(page, { phase: 'file-update', group: 'update-add', kind: 'content', query: addToken, expectedRelativePath: filename, expectHit: true, externalStartAt: addStart });
      record('add', before.indexRevision, Number(before.discovered), addToken, addStart, addIndex, addVisible);

      const beforeChange = await waitUiStatus(page, rootId);
      const changeToken = `UWP_UPDATE_${nonce}_${String(i).padStart(2, '0')}_CHANGE`;
      const changeStart = performance.now();
      fs.writeFileSync(target, 'Owned UI update fixture ' + changeToken + '\n', { mode: 0o600 });
      const changeIndex = await waitForRevision(page, rootId, beforeChange.indexRevision, originalDiscovered + 1);
      const changeVisible = await runUiQuery(page, { phase: 'file-update', group: 'update-change', kind: 'content', query: changeToken, expectedRelativePath: filename, expectHit: true, externalStartAt: changeStart });
      record('change', beforeChange.indexRevision, Number(beforeChange.discovered), changeToken, changeStart, changeIndex, changeVisible);
      const oldTokenResult = await runUiQuery(page, { phase: 'file-update-check', group: 'update-old-token-nohit', kind: 'content', query: addToken, expectedRelativePath: null, expectHit: false });
      assert(oldTokenResult.noHitComplete, 'A changed file must not retain its prior content token in the full index');

      const beforeDelete = await waitUiStatus(page, rootId);
      const deleteStart = performance.now();
      fs.unlinkSync(target); created = false;
      report.corpusMutations.ownedUpdateFile.removed = true;
      report.corpusMutations.ownedUpdateFile.lastRemovedAt = new Date().toISOString();
      const deleteIndex = await waitForRevision(page, rootId, beforeDelete.indexRevision, originalDiscovered);
      const deleteVisible = await runUiQuery(page, { phase: 'file-update', group: 'update-delete', kind: 'content', query: changeToken, expectedRelativePath: null, expectHit: false, externalStartAt: deleteStart });
      record('delete', beforeDelete.indexRevision, Number(beforeDelete.discovered), changeToken, deleteStart, deleteIndex, deleteVisible);
      progress('incremental-update', { cycle: i + 1, of: 10, addMs: updateSamples.at(-3).mutationToVisibleMs, changeMs: updateSamples.at(-2).mutationToVisibleMs, deleteMs: updateSamples.at(-1).mutationToVisibleMs });
    }
  } finally {
    if (created && fs.existsSync(target)) {
      const before = await waitUiStatus(page, rootId).catch(() => null);
      const removeAt = performance.now();
      fs.unlinkSync(target);
      report.corpusMutations.ownedUpdateFile.removed = true;
      report.corpusMutations.ownedUpdateFile.lastRemovedAt = new Date().toISOString();
      if (before) {
        const restored = await waitForRevision(page, rootId, before.indexRevision, originalDiscovered, 20000);
        report.corpusMutations.operations.push({ operation: 'failure-cleanup-delete', path: filename, at: new Date().toISOString(), revision: Number(restored.indexRevision), elapsedMs: performance.now() - removeAt });
      }
      created = false;
    }
  }
  assert(!fs.existsSync(target), 'The owned update fixture must be removed from the fixed source corpus');
  const finalCoverage = await waitUiStatus(page, rootId);
  assertCoverage(finalCoverage, expectedCount, 'restored fixed corpus');
  report.corpusMutations.restored = true;
  report.corpusMutations.ownedUpdateFile.removed = true;
  report.corpusMutations.ownedUpdateFile.coverageRestored = true;
  report.corpusMutations.originalCoverage = { discovered: originalDiscovered, finalDiscovered: finalCoverage.discovered, finalIndexRevision: finalCoverage.indexRevision };
  const groups = {};
  for (const operation of ['add', 'change', 'delete']) groups[operation] = stats(updateSamples.filter(sample => sample.operation === operation).map(sample => sample.mutationToVisibleMs));
  report.updateSummary = groups;
  saveEvidence();
  return groups;
}

async function ensureCorpusRestored() {
  if (!ownedUpdatePath) return report.corpusMutations.restored === true;
  const expectedName = `OpenBot-UI-Perf-${nonce}.txt`;
  assert.equal(ownedUpdatePath, path.join(corpus, expectedName), 'cleanup must target this run\'s exact randomized corpus path');
  const details = report.corpusMutations.ownedUpdateFile || { path: ownedUpdatePath, existedBeforeRun: false, created: false, removed: false, coverageRestored: false };
  report.corpusMutations.ownedUpdateFile = details;
  if (fs.existsSync(ownedUpdatePath)) {
    const stat = fs.lstatSync(ownedUpdatePath);
    assert(stat.isFile() && !stat.isSymbolicLink(), 'only the test\'s regular temporary update file may be removed');
    fs.unlinkSync(ownedUpdatePath);
    details.removed = true;
    details.cleanupRemovedAt = new Date().toISOString();
    report.corpusMutations.operations.push({ operation: 'failure-cleanup-delete', path: expectedName, at: details.cleanupRemovedAt });
  } else if (!details.created) {
    details.removed = true;
  }
  if (details.removed && activeInstance?.app && activeInstance.page && report.initialIndex?.rootId) {
    try {
      const before = await waitUiStatus(activeInstance.page, report.initialIndex.rootId);
      let restored = before;
      if (before.status !== 'ready' || Number(before.discovered) !== expectedCount || Number(before.contentCovered) !== expectedCount) {
        restored = await waitForRevision(activeInstance.page, report.initialIndex.rootId, before.indexRevision, expectedCount, 30000);
      }
      assertCoverage(restored, expectedCount, 'failure cleanup restored fixed corpus');
      details.coverageRestored = true;
      details.coverageRestoredAt = new Date().toISOString();
      report.corpusMutations.originalCoverage = { discovered: expectedCount, finalDiscovered: restored.discovered, finalIndexRevision: restored.indexRevision };
    } catch (error) {
      details.coverageRestoreError = error.message;
    }
  }
  if (report.corpusMutations.restored === true) details.coverageRestored = true;
  report.corpusMutations.restored = details.removed === true && details.coverageRestored === true;
  saveEvidence();
  return report.corpusMutations.restored;
}

async function measureCancellation(instance, page) {
  await setSearchKind(page, 'content');
  const input = page.locator('.ouw-search-input');
  await page.evaluate(() => { window.__openbotUiPerfPage.cancelClickAt = null; window.__openbotUiPerfPage.searchInput = null; });
  await input.fill('z'); // A one-character content query scans the complete local content index.
  await page.waitForFunction(() => {
    const box = document.querySelector('.ouw-search-results');
    const action = box && box.querySelector('.ouw-inline-action');
    return box && box.dataset.searching === 'true' && box.dataset.queryId && action && /stop search|停止搜索/i.test(action.textContent || '');
  }, null, { polling: 'raf', timeout: 15000 });
  const stop = page.locator('.ouw-search-results .ouw-inline-action').filter({ hasText: /Stop search|停止搜索/i });
  await stop.waitFor({ state: 'visible' });
  const queryId = await stop.evaluate(node => node.closest('.ouw-search-results')?.dataset.queryId || null);
  assert(queryId, 'the visible Stop search control must belong to a query with a UI query ID');
  const clickedAt = await page.evaluate(() => performance.now());
  await stop.click();
  await page.waitForFunction(() => {
    const box = document.querySelector('.ouw-search-results');
    return box && box.dataset.searching === 'false' && !document.querySelector('.ouw-search-results .ouw-inline-action') && !document.querySelector('.ouw-search-result');
  }, null, { polling: 'raf', timeout: 10000 });
  const rendered = await page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { cancelAt: window.__openbotUiPerfPage.cancelClickAt, at: performance.now() };
  });
  const telemetry = await instance.app.evaluate((_electron, id) => {
    const state = globalThis.__openbotUiPerf;
    return {
      search: state && state.searches[id] || null,
      cancel: state && state.cancels.slice().reverse().find(item => item.queryId === id) || null,
      recentSearchIds: state ? Object.keys(state.searches).slice(-5) : [],
      recentCancelIds: state ? state.cancels.slice(-5).map(item => item.queryId) : []
    };
  }, queryId);
  report.cancellationProbe = {
    requestedQueryId: queryId, searchObserved: Boolean(telemetry.search), cancelObserved: Boolean(telemetry.cancel),
    recentSearchIds: telemetry.recentSearchIds, recentCancelIds: telemetry.recentCancelIds,
    rendererCancelAt: rendered.cancelAt, renderedAtPerformanceMs: rendered.at, capturedAt: new Date().toISOString()
  };
  saveEvidence();
  assert(telemetry.search && telemetry.cancel, 'Real main-process instrumentation must observe search and cancel IPC');
  assert.equal(telemetry.cancel.cancelled, true, 'the real search worker must receive an active cancellation token');
  assert(telemetry.search.settledNs && telemetry.search.cancelAtNs, 'the worker-backed search promise must settle after cancellation');
  assert.equal(telemetry.search.errorCode, 'CANCELLED', 'the worker-backed query must stop with CANCELLED');
  const cancelAtNs = BigInt(telemetry.search.cancelAtNs);
  const settledNs = BigInt(telemetry.search.settledNs);
  const workerMs = Number(settledNs - cancelAtNs) / 1e6;
  report.cancellation = {
    queryId, query: 'z', uiCancelVisibleMs: rendered.cancelAt === null ? rendered.at - clickedAt : rendered.at - rendered.cancelAt,
    workerCancelMs: workerMs, serviceCancel: telemetry.cancel, searchWorker: telemetry.search,
    visibleWithinTarget: (rendered.cancelAt === null ? rendered.at - clickedAt : rendered.at - rendered.cancelAt) <= report.thresholds.cancelVisibleMs,
    workerWithinTarget: workerMs <= report.thresholds.cancelWorkerMs
  };
  saveEvidence();
}

async function measureInteractions(page, { phase = 'steady' } = {}) {
  const measurementStartedAtPerformanceMs = performance.now();
  const chatInput = page.locator('#chat-input');
  await page.locator('.ouw-switcher-tab[data-ouw-view="bots"]').click();
  await page.waitForFunction(() => document.body.dataset.ouwView === 'bots', null, { polling: 'raf', timeout: 10000 });
  await chatInput.waitFor({ state: 'visible' });
  const inputSamples = [];
  for (let i = 0; i < 30; i++) {
    await chatInput.fill('');
    await page.evaluate(() => { window.__openbotUiPerfPage.chatKey = null; });
    await chatInput.press('x');
    await page.waitForFunction(() => Number.isFinite(window.__openbotUiPerfPage.chatKey?.frameAt) && document.querySelector('#chat-input')?.value === 'x', null, { polling: 'raf', timeout: 3000 });
    const rendered = await page.evaluate(() => ({ event: window.__openbotUiPerfPage.chatKey, driverObservedAt: performance.now() }));
    assert.equal(rendered.event.valueAtFrame, 'x', 'the measured renderer frame must contain the typed character');
    inputSamples.push({ sample: i + 1, key: rendered.event.key, latencyMs: rendered.event.frameAt - rendered.event.at,
      driverObservationLatencyMs: rendered.driverObservedAt - rendered.event.at });
    interactionSamples.push({ phase, type: 'chat-input', ...inputSamples.at(-1) });
  }
  await chatInput.fill(''); // Only typing is measured; this fixture never submits a chat.
  const fileTab = page.locator('.ouw-switcher-tab[data-ouw-view="files"]');
  await fileTab.click();
  await page.waitForFunction(() => document.body.dataset.ouwView === 'files', null, { polling: 'raf', timeout: 10000 });
  await page.locator('.ouw-root-select').filter({ hasText: path.basename(corpus) }).first().click();
  await page.locator('.ouw-root-select.is-selected').filter({ hasText: path.basename(corpus) }).first().waitFor({ state: 'visible', timeout: 5000 });
  const rootRow = page.locator('.ouw-root-row').filter({ hasText: path.basename(corpus) }).first();
  const rootDisclosure = rootRow.locator('.ouw-disclosure').first();
  if (await rootDisclosure.count()) {
    if (await rootDisclosure.getAttribute('aria-expanded') !== 'true') await rootDisclosure.click();
  }
  async function expandTreeLabel(label) {
    const row = page.locator('.ouw-tree-row').filter({ hasText: new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).first();
    await row.waitFor({ state: 'visible', timeout: 15000 });
    const disclosure = row.locator('.ouw-disclosure').first();
    if (await disclosure.count() && await disclosure.getAttribute('aria-expanded') !== 'true') await disclosure.click();
  }
  if (phase === 'initial-indexing') {
    // The root's real directory rows are indexed first. A fixed deep path may
    // not exist in the live index yet while the 100k-file scan is incomplete.
    await page.waitForFunction(() => document.querySelectorAll('.ouw-root-group .ouw-tree-row').length >= 30,
      null, { polling: 'raf', timeout: 15000 });
  } else {
    await expandTreeLabel('项目-0');
    await expandTreeLabel('deep');
    await expandTreeLabel('layer-0');
  }
  const scrollHost = page.locator('.ouw-sidebar-list');
  const scrollMetrics = await scrollHost.evaluate(node => ({ clientHeight: node.clientHeight, scrollHeight: node.scrollHeight, width: node.clientWidth }));
  assert(scrollMetrics.scrollHeight > scrollMetrics.clientHeight + 50, 'The real Files tree must overflow before scroll responsiveness can be measured: ' + JSON.stringify(scrollMetrics));
  const bounds = await scrollHost.boundingBox();
  assert(bounds && bounds.width > 0 && bounds.height > 0);
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  const scrollSamples = [];
  for (let i = 0; i < 30; i++) {
    await scrollHost.evaluate((node, index) => { node.scrollTop = index % 2 ? node.scrollHeight : 0; }, i);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    await page.evaluate(() => { window.__openbotUiPerfPage.wheelAt = null; window.__openbotUiPerfPage.scrollAt = null; window.__openbotUiPerfPage.scrollFrameAt = null; });
    await page.mouse.wheel(0, i % 2 ? -120 : 120);
    await page.waitForFunction(() => window.__openbotUiPerfPage.wheelAt !== null && window.__openbotUiPerfPage.scrollAt !== null && window.__openbotUiPerfPage.scrollFrameAt !== null, null, { polling: 'raf', timeout: 3000 });
    const rendered = await page.evaluate(() => ({ wheelAt: window.__openbotUiPerfPage.wheelAt, scrollAt: window.__openbotUiPerfPage.scrollAt,
      frameAt: window.__openbotUiPerfPage.scrollFrameAt, driverObservedAt: performance.now() }));
    scrollSamples.push({ sample: i + 1, latencyMs: rendered.frameAt - rendered.wheelAt, scrollEventMs: rendered.scrollAt - rendered.wheelAt,
      driverObservationLatencyMs: rendered.driverObservedAt - rendered.wheelAt });
    interactionSamples.push({ phase, type: 'scroll', ...scrollSamples.at(-1) });
  }
  const summary = { phase, measurementStartedAtPerformanceMs, measurementFinishedAtPerformanceMs: performance.now(),
    chatInput: stats(inputSamples.map(sample => sample.latencyMs)), scroll: stats(scrollSamples.map(sample => sample.latencyMs)), scrollMetrics, inputSamples, scrollSamples };
  if (phase === 'initial-indexing') report.interactionsDuringInitialIndex = summary;
  else report.interactions = summary;
  saveEvidence();
  return summary;
}

async function measureInitialIndexInteractions(page, rootId) {
  const deadline = performance.now() + 900000;
  let coverageBefore = null, coverageBeforeObservedAtPerformanceMs = null;
  while (performance.now() < deadline) {
    const coverage = await waitUiStatus(page, rootId);
    report.interactionsDuringInitialIndex = { phase: 'initial-indexing', status: 'waiting-for-indexing-progress', rootId, lastCoverage: coverage };
    if (coverage.status === 'indexing' && Number(coverage.contentCovered) >= 500 && Number(coverage.contentCovered) < expectedCount) {
      coverageBefore = coverage; coverageBeforeObservedAtPerformanceMs = performance.now(); break;
    }
    assert.notEqual(coverage.status, 'ready', 'Initial indexing finished before interaction overlap could be measured');
    await sleep(250);
  }
  assert(coverageBefore, 'Timed out waiting for genuine initial indexing progress before interaction measurement');
  saveEvidence();
  const summary = await measureInteractions(page, { phase: 'initial-indexing' });
  const coverageAfter = await waitUiStatus(page, rootId);
  const value = { ...summary, rootId, coverageBefore, coverageBeforeObservedAtPerformanceMs,
    coverageAfter, coverageAfterObservedAtPerformanceMs: performance.now() };
  report.interactionsDuringInitialIndex = value;
  const assessment = assessInitialIndexInteractions(value);
  value.overlap = assessment.overlap;
  value.assessment = assessment;
  saveEvidence();
  progress('initial-index-interactions', { overlap: assessment.overlap, beforeContentCovered: coverageBefore.contentCovered,
    afterContentCovered: coverageAfter.contentCovered, chatInputP95Ms: summary.chatInput.p95Ms, scrollP95Ms: summary.scroll.p95Ms });
  assert(assessment.overlap, 'Initial-index interaction evidence must stay within incomplete indexing and show real progress');
  return value;
}

async function handleRestart(instance, rootId, samples) {
  progress('app-close-start', { run: instance.name, pid: instance.pid });
  await closeApp(instance, instance.name);
  const restarted = await launchApp('restart');
  const started = restarted.startedMs;
  const readyStart = performance.now();
  const ready = await waitForCoverageReady(restarted.page, rootId, { expectedDiscovered: expectedCount, timeoutMs: 30000, startedAt: readyStart });
  const restartReadyMs = performance.now() - started;
  await restarted.page.locator('.ouw-switcher-tab[data-ouw-view="files"]').click();
  await restarted.page.waitForFunction(() => document.body.dataset.ouwView === 'files', null, { polling: 'raf', timeout: 10000 });
  const rootButton = restarted.page.locator('.ouw-root-select').filter({ hasText: path.basename(corpus) }).first();
  await rootButton.click();
  const first = await runUiQuery(restarted.page, {
    phase: 'restart-first-query', group: 'content-hit', kind: 'content', query: 'UWHIT_0000',
    expectedRelativePath: samples[0].expectedRelativePath, expectHit: true
  });
  report.restart = {
    readyMs: restartReadyMs, readyCoverage: ready.coverage,
    firstContentQueryMs: first.latencyMs, firstContentQueryId: first.queryId,
    readyWithinTarget: restartReadyMs <= report.thresholds.restartReadyMs,
    firstContentWithinTarget: first.latencyMs <= report.thresholds.restartFirstContentMs
  };
  saveEvidence();
  await closeApp(restarted, 'restart');
}

function assessInitialIndexInteractions(value) {
  const finite = item => Number.isFinite(item) && item >= 0;
  const before = value?.coverageBefore, after = value?.coverageAfter;
  const incomplete = coverage => coverage && coverage.status === 'indexing' && coverage.rootId === value.rootId &&
    Number.isInteger(coverage.contentCovered) && coverage.contentCovered >= 500 && coverage.contentCovered < expectedCount;
  const overlap = Boolean(value && value.phase === 'initial-indexing' && value.rootId === report.initialIndex?.rootId &&
    incomplete(before) && incomplete(after) && after.contentCovered > before.contentCovered &&
    Number.isFinite(before.indexRevision) && Number.isFinite(after.indexRevision) && after.indexRevision >= before.indexRevision &&
    ['coverageBeforeObservedAtPerformanceMs', 'measurementStartedAtPerformanceMs', 'measurementFinishedAtPerformanceMs', 'coverageAfterObservedAtPerformanceMs'].every(key => finite(value[key])) &&
    value.coverageBeforeObservedAtPerformanceMs <= value.measurementStartedAtPerformanceMs &&
    value.measurementStartedAtPerformanceMs < value.measurementFinishedAtPerformanceMs &&
    value.measurementFinishedAtPerformanceMs <= value.coverageAfterObservedAtPerformanceMs);
  const samplesValid = (samples, metric, target) => {
    if (!Array.isArray(samples) || samples.length !== 30 || !samples.every(sample => finite(sample.latencyMs)) || metric?.n !== 30) return false;
    const p95Ms = samples.map(sample => sample.latencyMs).sort((a, b) => a - b)[28];
    return finite(metric.p95Ms) && metric.p95Ms === p95Ms && p95Ms <= target;
  };
  const chatInput = samplesValid(value?.inputSamples, value?.chatInput, report.thresholds.chatInputP95Ms);
  const scroll = samplesValid(value?.scrollSamples, value?.scroll, report.thresholds.scrollP95Ms);
  return { overlap, chatInput, scroll, accepted: overlap && chatInput && scroll,
    basis: 'Thirty unsent chat key events and thirty real Files-tree scroll events, bracketed by incomplete initial indexing snapshots from the same root with nondecreasing index revisions and increasing content coverage; existing 50ms P95 targets apply.' };
}

function assessResourceMeasurement() {
  // Evidence-quality policy, not a product latency limit: allow one nominal
  // interval of scheduling slack beyond interval + the existing ps deadline.
  const policy = { intervalMs: 500, psTimeoutMs: 3000, maximumCollectionGapMs: 4000,
    ordinaryMissesFail: false, clock: 'ps collection completion timestamps; this checks collection cadence, not the exact instant each process RSS was read', reason: 'ps deadline (3000ms) plus two nominal intervals (2 × 500ms). Errors always invalidate evidence; isolated timer misses are recorded but only a gap over this bound invalidates coverage.' };
  const failures = [], launches = [], runs = Array.isArray(report.runs) ? report.runs : [];
  const finite = value => Number.isFinite(value) && value >= 0;
  const fail = (scope, reason) => failures.push({ scope, reason });
  if (runs.length < 2 || !runs.some(run => run.name === 'initial') || !runs.some(run => run.name === 'restart') ||
      new Set(runs.map(run => run.name)).size !== runs.length) fail('launches', 'Initial and restart launches with unique names are required');
  const rawPaths = new Set();
  for (const run of runs) {
    const scope = `launch:${run.name}`, before = failures.length, memory = run.memory;
    if (!memory) { fail(scope, 'Process measurements are missing'); continue; }
    if (memory.pid !== run.pid || memory.run !== run.name || !Number.isSafeInteger(run.pid) || run.pid < 1 ||
        typeof memory.mainStarted !== 'string' || !memory.mainStarted || !Array.isArray(memory.lastProcessIds) || !memory.lastProcessIds.includes(run.pid)) fail(scope, 'Owned main PID/start identity does not match the launch');
    if (memory.error !== null || memory.errorCount !== 0 || !Array.isArray(memory.errors) || memory.errors.length || memory.droppedErrorRecords !== 0) fail(scope, 'Sampling or evidence-write error, or missing error accounting');
    if (memory.baselineStatus !== 'measured' || memory.finalSampleStatus !== 'sample' ||
        !Number.isSafeInteger(memory.samples) || memory.samples < 2 || memory.attempts !== memory.samples) fail(scope, 'Baseline/final or complete successful sample counts are missing');
    const rawPath = typeof memory.rawSamplesPath === 'string' ? memory.rawSamplesPath : '';
    const expectedRawPath = path.join(evidence, `ui-process-samples-${runs.indexOf(run) + 1}-${run.name}.jsonl`);
    if (rawPath !== expectedRawPath || rawPaths.has(rawPath)) fail(scope, 'Each launch needs its own raw evidence path');
    rawPaths.add(rawPath);
    const rssFields = ['baselineMainProcessRssBytes', 'peakMainProcessRssBytes', 'finalMainProcessRssBytes',
      'baselineProcessTreeRssBytes', 'peakProcessTreeRssBytes', 'finalProcessTreeRssBytes'];
    if (!rssFields.every(key => finite(memory[key]) && memory[key] > 0) ||
        memory.peakMainProcessRssBytes < Math.max(memory.baselineMainProcessRssBytes, memory.finalMainProcessRssBytes) ||
        memory.peakProcessTreeRssBytes < Math.max(memory.baselineProcessTreeRssBytes, memory.finalProcessTreeRssBytes) ||
        ['baseline', 'peak', 'final'].some(phase => memory[`${phase}ProcessTreeRssBytes`] < memory[`${phase}MainProcessRssBytes`])) fail(scope, 'Absolute main/tree RSS measurements are missing or inconsistent');
    const cpuFields = ['peakMainProcessCpuPercent', 'peakProcessTreeCpuPercent', 'baselineMainProcessCpuTimeMs',
      'finalMainProcessCpuTimeMs', 'baselineProcessTreeCpuTimeMs', 'finalProcessTreeCpuTimeMs'];
    if (!cpuFields.every(key => finite(memory[key]))) fail(scope, 'CPU observations are missing or non-finite');
    const window = memory.samplingWindow || {};
    const windowFields = ['startedAtPerformanceMs', 'firstSuccessfulSampleAtPerformanceMs', 'stopRequestedAtPerformanceMs', 'endedAtPerformanceMs', 'elapsedMs'];
    const windowValid = windowFields.every(key => finite(window[key])) && finite(memory.lastSuccessfulSampleAtPerformanceMs) &&
      window.firstSuccessfulSampleAtPerformanceMs >= window.startedAtPerformanceMs &&
      window.stopRequestedAtPerformanceMs >= window.startedAtPerformanceMs &&
      memory.lastSuccessfulSampleAtPerformanceMs >= window.firstSuccessfulSampleAtPerformanceMs &&
      memory.lastSuccessfulSampleAtPerformanceMs >= window.stopRequestedAtPerformanceMs &&
      window.endedAtPerformanceMs >= memory.lastSuccessfulSampleAtPerformanceMs &&
      window.elapsedMs === window.endedAtPerformanceMs - window.startedAtPerformanceMs;
    const timingValid = memory.intervalMs === policy.intervalMs && memory.timeoutMs === policy.psTimeoutMs &&
      finite(memory.maximumObservedSampleGapMs) && finite(memory.maximumCollectionMs) &&
      Number.isSafeInteger(memory.missedIntervalCount) && memory.missedIntervalCount >= 0;
    const maximumGapMs = windowValid && timingValid ? Math.max(memory.maximumObservedSampleGapMs,
      window.firstSuccessfulSampleAtPerformanceMs - window.startedAtPerformanceMs,
      window.endedAtPerformanceMs - memory.lastSuccessfulSampleAtPerformanceMs, memory.maximumCollectionMs) : null;
    if (!windowValid || !timingValid) fail(scope, 'Sampling window or interval accounting is missing or inconsistent');
    else if (maximumGapMs > policy.maximumCollectionGapMs) fail(scope, 'Large collection gap leaves insufficient sampled peak-RSS evidence');
    launches.push({ run: run.name, pid: run.pid, healthy: failures.length === before,
      peakMainProcessRssBytes: memory.peakMainProcessRssBytes ?? null, maximumGapMs,
      missedIntervalCount: memory.missedIntervalCount ?? null, samplingWindow: memory.samplingWindow || null });
  }
  const expectedNames = ['file-identities.sqlite', 'file-content-index.sqlite'].flatMap(base => [base, base + '-wal', base + '-shm']);
  const snapshots = Array.isArray(report.indexStorage) ? report.indexStorage : [];
  const requiredSnapshots = [{ run: 'initial', phase: 'initial-index-ready' }, ...runs.flatMap(run =>
    ['normal-shutdown-before-close', 'normal-shutdown-after-exit', 'archived-state'].map(phase => ({ run: run.name, phase })))];
  if (snapshots.length !== requiredSnapshots.length) fail('index', 'Missing or unexpected index-size observations');
  for (const required of requiredSnapshots) {
    const scope = `index:${required.run}:${required.phase}`;
    const matching = snapshots.filter(item => item.run === required.run && item.phase === required.phase);
    if (matching.length !== 1) { fail(scope, 'Exactly one index-size observation is required for this phase'); continue; }
    const value = matching[0], files = Array.isArray(value.files) ? value.files : [];
    const archive = report.archiveReceipts?.find(item => item.run === required.run)?.archiveDirectory;
    const archived = required.phase === 'archived-state';
    const sourceHome = archived && typeof archive === 'string' && within(recovery, archive) ? path.join(archive, 'data', 'profile') : archived ? null : profile;
    if (!sourceHome || value.directory !== path.join(sourceHome, 'unified-workspace', 'file-index') ||
        !Array.isArray(value.errors) || value.errors.length || !Number.isSafeInteger(value.totalBytes) || value.totalBytes < 0 ||
        files.length !== expectedNames.length || new Set(files.map(file => file.name)).size !== expectedNames.length ||
        !files.every(file => expectedNames.includes(file.name) && file.path === path.join(value.directory, file.name) &&
          Number.isSafeInteger(file.bytes) && file.bytes >= 0 &&
          (file.present === true || file.present === false && /-(wal|shm)$/.test(file.name) && file.bytes === 0)) ||
        files.reduce((sum, file) => sum + file.bytes, 0) !== value.totalBytes) fail(scope, 'Index DB/WAL/SHM sizes are missing, invalid, or outside the exact owned path');
  }
  if (!report.memory || report.memory.error !== null || !Array.isArray(report.memory.runs) || report.memory.runs.length !== runs.length ||
      !finite(report.memory.peakMainProcessRssBytes) || launches.length !== runs.length ||
      report.memory.peakMainProcessRssBytes !== Math.max(...launches.map(item => item.peakMainProcessRssBytes))) fail('aggregate', 'Resource summary is missing or inconsistent with the individual launches');
  const peakMainProcessRssBytes = launches.length && launches.every(item => finite(item.peakMainProcessRssBytes))
    ? Math.max(...launches.map(item => item.peakMainProcessRssBytes)) : null;
  return { healthy: failures.length === 0, failures, policy, launches, peakMainProcessRssBytes,
    requiredIndexSnapshots: requiredSnapshots, indexSnapshotCount: snapshots.length };
}

function computeGateSummary() {
  const summary = report.querySummary || summarizeQueries();
  const queryGate = {};
  for (const phase of ['cold-distinct', 'warm-repeat']) {
    queryGate[phase] = {
      name: summary[phase].name.n >= 200 && summary[phase].name.p95Ms <= report.thresholds.nameP95Ms,
      contentHit: summary[phase]['content-hit'].n >= 100 && summary[phase]['content-hit'].p95Ms <= report.thresholds.contentHitP95Ms,
      completeNoHit: summary[phase]['content-nohit'].n >= 100 && summary[phase]['content-nohit'].p95Ms <= report.thresholds.completeNoHitP95Ms && summary[phase]['content-nohit'].completeNoHit === 100
    };
  }
  const updateP95 = report.updateSummary && Object.values(report.updateSummary).every(metric => metric.n >= 10 && metric.p95Ms <= report.thresholds.incrementalUpdateP95Ms);
  const resourceHealth = assessResourceMeasurement();
  report.resourceMeasurementHealth = resourceHealth;
  const memory = resourceHealth.healthy && resourceHealth.peakMainProcessRssBytes <= report.thresholds.stressExtraProcessTreeRssBytes;
  report.stressMemoryAssessment = {
    applicable: stress, accepted: stress ? memory : null, measurementHealthy: resourceHealth.healthy,
    metric: 'maximum sampled absolute RSS of the owned Electron main process across initial and restart launches',
    sampledPeakMainProcessRssBytes: resourceHealth.peakMainProcessRssBytes,
    limitBytes: report.thresholds.stressExtraProcessTreeRssBytes,
    basis: 'The index worker uses worker_threads in the main process. At each sample its resident page set is contained in that main process resident page set. Requiring the entire sampled main RSS to fit within the unchanged 512MiB limit is a conservative sufficient sampled criterion; neither baseline subtraction nor process-tree delta is used.',
    conclusion: !stress ? 'not-applicable' : !resourceHealth.healthy ? 'insufficient-measurement-evidence' : memory ? 'conservative-sampled-criterion-met' : 'conservative-sampled-criterion-not-demonstrated',
    limitations: 'This is not an isolated worker RSS measurement. A main-process peak above the limit does not attribute excess to the worker. Sampling excludes startup before verified chat/runtime readiness and shutdown after the final sample; transient peaks between observations remain unmeasured.'
  };
  const restartObservabilityComplete = ['readyMs', 'firstContentQueryMs'].every(key => Number.isFinite(report.restart?.[key]) && report.restart[key] >= 0);
  report.restartObservabilityComplete = restartObservabilityComplete;
  report.stressRestartObservability = stress ? {
    thresholdOverrunsAffectAcceptance: false, completenessAffectsAcceptance: true, observationComplete: restartObservabilityComplete, reason: 'Early frozen-validation stress restart and restartFirstContent are N/A; standard targets remain comparison values only.',
    readyMs: report.restart?.readyMs ?? null, firstContentQueryMs: report.restart?.firstContentQueryMs ?? null,
    readyWithinStandardTarget: report.restart?.readyWithinTarget ?? null, firstContentWithinStandardTarget: report.restart?.firstContentWithinTarget ?? null,
    standardReadyTargetMs: report.thresholds.restartReadyMs, standardFirstContentTargetMs: report.thresholds.restartFirstContentMs,
    missingOrInvalidObservations: ['readyMs', 'firstContentQueryMs'].filter(key => !Number.isFinite(report.restart?.[key]) || report.restart[key] < 0)
  } : null;
  const gates = {
    bind: Boolean(report.initialIndex && (!stress || report.initialIndex.bindWithinTarget)),
    fullCoverage: Boolean(report.initialIndex && report.initialIndex.coverage && report.initialIndex.coverage.status === 'ready'),
    standardInitialIndex: stress ? null : Boolean(report.initialIndex && report.initialIndex.indexMs <= report.thresholds.standardInitialIndexMs),
    periodicRescanContinuity: stress ? null : Boolean(report.periodicRescan && report.periodicRescan.accepted),
    queries: queryGate,
    restartObservabilityComplete,
    restartReady: stress ? null : Boolean(report.restart && report.restart.readyWithinTarget),
    restartFirstContent: stress ? null : Boolean(report.restart && report.restart.firstContentWithinTarget),
    updates: Boolean(updateP95),
    cancellation: Boolean(report.cancellation && report.cancellation.visibleWithinTarget && report.cancellation.workerWithinTarget),
    chatInput: Boolean(report.interactions && report.interactions.chatInput.p95Ms <= report.thresholds.chatInputP95Ms),
    scroll: Boolean(report.interactions && report.interactions.scroll.p95Ms <= report.thresholds.scrollP95Ms),
    initialIndexInteractions: stress ? assessInitialIndexInteractions(report.interactionsDuringInitialIndex).accepted : null,
    stressMemory: stress ? Boolean(memory) : null,
    correctQueries: Boolean(report.queryCorrectness && report.queryCorrectness.total >= 800 && report.queryCorrectness.correct === report.queryCorrectness.total),
    corpusRestored: report.corpusMutations.restored === true,
    pageErrors: report.pageErrors.length === 0,
    rendererConsoleErrors: report.rendererConsoleErrors.length === 0,
    networkBlocked: true,
    archives: report.archiveReceipts.length >= 2 && report.archiveReceipts.every(item => item.status === 'complete'),
    normalExits: report.runs.length >= 2 && report.runs.every(run => run.exit && run.exit.code === 0 && run.exit.signal === null)
  };
  report.gates = gates;
  const booleans = [gates.bind, gates.fullCoverage, gates.standardInitialIndex !== false,
    ...Object.values(queryGate).flatMap(Object.values), gates.periodicRescanContinuity !== false, gates.restartObservabilityComplete, gates.restartReady !== false, gates.restartFirstContent !== false,
    gates.updates, gates.cancellation, gates.chatInput, gates.scroll, gates.initialIndexInteractions !== false, gates.stressMemory !== false,
    gates.correctQueries, gates.corpusRestored, gates.pageErrors, gates.rendererConsoleErrors, gates.archives, gates.normalExits];
  report.productPerformanceGatesPass = booleans.every(Boolean);
  return report.productPerformanceGatesPass;
}

async function main() {
  const dataset = loadCorpus();
  if (process.argv.includes('--preflight')) {
    const cases = buildQueryCases(dataset);
    assert.equal(new Set(cases.filter(item => item.group === 'name').map(item => item.query)).size, 200, 'name-query corpus samples must be 200 distinct values');
    assert.equal(new Set(cases.filter(item => item.group === 'content-hit').map(item => item.query)).size, 100, 'content-hit samples must be 100 distinct values');
    assert.equal(new Set(cases.filter(item => item.group === 'content-nohit').map(item => item.query)).size, 100, 'complete no-hit samples must be 100 distinct values');
    report.sourceFingerprint.start = fingerprint(root).sourceSha256;
    report.sourceFingerprint.end = report.sourceFingerprint.start;
    report.sourceFingerprint.stable = true;
    report.preflight = { corpusValidated: true, queryCases: cases.length, uniqueNames: 200, uniqueContentHits: 100, uniqueNoHits: 100, timestamp: new Date().toISOString() };
    report.status = 'preflight-complete'; report.harnessCompleted = true; report.ok = true;
    saveEvidence(); progress('preflight-complete', { mode: kind, corpus, evidence });
    return;
  }
  const appPathResolved = selectedApp ? fs.realpathSync(selectedApp) : null;
  const canonical = path.join(os.homedir(), 'Applications', 'OpenBot.app');
  if (appPathResolved && fs.existsSync(canonical)) assert.notEqual(appPathResolved, fs.realpathSync(canonical), 'Canonical installed OpenBot.app is excluded from this isolated UI performance run');
  report.host = { platform: process.platform, arch: process.arch, node: process.version, cpus: os.cpus().map(cpu => cpu.model), totalMemoryBytes: os.totalmem() };
  report.sourceFingerprint.start = fingerprint(root).sourceSha256;
  report.sourceFingerprint.capturedAt = new Date().toISOString();
  report.corpus.readyCounts = { files: dataset.files.length, bytes: expectedBytes };
  createIsolatedProfile();
  saveEvidence();

  let instance = await launchApp('initial');
  report.coldUiReadyMs = report.runs.at(-1).uiReadyMs;
  const bindStarted = performance.now();
  const rootBinding = await clickBindFolder(instance, bindStarted);
  const indexStarted = report.initialIndex.bindClickedAtPerformanceMs;
  if (stress) await measureInitialIndexInteractions(instance.page, rootBinding.id);
  const ready = await waitForCoverageReady(instance.page, rootBinding.id, { expectedDiscovered: expectedCount, startedAt: indexStarted });
  report.initialIndex.indexReadySnapshot = await captureIndexReadySurface(instance);
  report.initialIndex.indexMs = ready.indexMs;
  report.initialIndex.elapsedFromBindMs = ready.elapsedSinceStartMs;
  report.initialIndex.coverage = ready.coverage;
  report.initialIndex.indexStartedAt = ready.indexStartedAtMs;
  report.initialIndex.finishedAt = new Date().toISOString();
  await recordIndexStorage('initial', 'initial-index-ready');
  await runQueryPhases(instance.page, dataset);
  const queryTrace = await captureServiceTrace(instance, 'post-query-continuity');
  assessPeriodicRescan(queryTrace, rootBinding.id, ready.coverage.indexRevision);
  progress('periodic-rescan-continuity', {
    mode: kind, accepted: report.periodicRescan.accepted,
    periodicFullScanStarts: report.periodicRescan.periodicFullScanStarts,
    progressEvents: report.periodicRescan.progressEvents,
    unchangedRevisionCompletion: report.periodicRescan.unchangedRevisionCompletion,
    searchesOverlappingProgress: report.periodicRescan.searchesOverlappingProgress.length,
    rendererPreservedSearchDuringProgress: report.periodicRescan.rendererPreservedSearchDuringProgress
  });
  await measureCancellation(instance, instance.page);
  await runIncrementalUpdates(instance.page, rootBinding.id);
  await measureInteractions(instance.page);
  report.blockedNetworkAttempts = await instance.app.evaluate(() => globalThis.__openbotUiPerf?.blockedRequests || []);
  report.pickerCalls = await instance.app.evaluate(() => globalThis.__openbotUiPerf?.pickerCalls || []);
  assert.equal(report.pickerCalls.length, 1, 'The real native picker stub must authorize the single fixed corpus exactly once');
  assert.equal(report.pickerCalls[0].selected, corpus);
  assert.deepEqual(report.pageErrors, []);
  assert.deepEqual(report.rendererConsoleErrors, []);
  const finalTrace = await captureServiceTrace(instance, 'pre-shutdown');
  report.mainInstrumentation = finalTrace && finalTrace.main || null;
  report.memory = report.memory || null;
  progress('initial-run-complete', { mode: kind, elapsedMs: performance.now() - instance.startedMs, querySamples: querySamples.length, updateSamples: updateSamples.length, extraRssBytes: report.memory && report.memory.maximumExtraProcessTreeRssUpperBoundBytes });
  saveEvidence();

  await closeApp(instance, 'initial');
  instance = await launchApp('restart');
  const restartStarted = instance.startedMs;
  const readyRestart = await waitForCoverageReady(instance.page, rootBinding.id, { expectedDiscovered: expectedCount, timeoutMs: 30000, startedAt: restartStarted });
  const restartReadyMs = performance.now() - restartStarted;
  await instance.page.locator('.ouw-switcher-tab[data-ouw-view="files"]').click();
  await instance.page.waitForFunction(() => document.body.dataset.ouwView === 'files', null, { polling: 'raf', timeout: 10000 });
  await instance.page.locator('.ouw-root-select').filter({ hasText: path.basename(corpus) }).first().click();
  const firstPostRestart = await runUiQuery(instance.page, {
    phase: 'restart-first-query', group: 'content-hit', kind: 'content', query: 'UWHIT_0000',
    expectedRelativePath: dataset.files[0], expectHit: true
  });
  report.restart = {
    readyMs: restartReadyMs, readyCoverage: readyRestart.coverage,
    firstContentQueryMs: firstPostRestart.latencyMs, firstContentQueryId: firstPostRestart.queryId,
    readyWithinTarget: restartReadyMs <= report.thresholds.restartReadyMs,
    firstContentWithinTarget: firstPostRestart.latencyMs <= report.thresholds.restartFirstContentMs
  };
  await closeApp(instance, 'restart');
  instance = null;

  summarizeQueries();
  report.sourceFingerprint.end = fingerprint(root).sourceSha256;
  report.sourceFingerprint.finishedAt = new Date().toISOString();
  report.sourceFingerprint.stable = report.sourceFingerprint.start === report.sourceFingerprint.end;
  report.sourceFingerprint.driftedDuringRun = !report.sourceFingerprint.stable;
  report.finalAt = new Date().toISOString();
  report.productPerformanceGatesPass = computeGateSummary();
  if (report.blockedNetworkAttempts.some(item => /api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|api\.x\.ai|api\.moonshot\.cn|api\.deepseek\.com/i.test(item.url))) {
    report.errors.push('A model network endpoint was attempted; request was blocked and no model call was made.');
    report.productPerformanceGatesPass = false;
  }
  report.finalAcceptance = appKind === 'packaged-electron' ? report.sourceFingerprint.stable && report.productPerformanceGatesPass : null;
  report.harnessCompleted = true;
  report.status = appKind === 'source-electron' ? 'source-diagnostic-complete' : report.finalAcceptance ? 'final-app-accepted' : 'final-app-gates-failed';
  report.ok = report.errors.length === 0;
  const archivesComplete = report.archiveReceipts.length >= 2 && report.archiveReceipts.every(item => item.status === 'complete');
  const normalExits = report.runs.length >= 2 && report.runs.every(run => run.exit && run.exit.code === 0 && run.exit.signal === null);
  if (archivesComplete && normalExits && report.corpusMutations.restored === true) {
    const archivePaths = report.archiveReceipts.map(item => item.archiveDirectory).filter(Boolean);
    assert(archivePaths.length >= 2, 'Both normal exits must retain completed archive bundles before profile cleanup');
    fs.rmSync(profile, { recursive: true, force: true });
    report.ownedProfileRemoved = !fs.existsSync(profile);
    report.ownedRecoveryRetained = fs.existsSync(recovery);
  }
  saveEvidence();
  progress('finished', { ok: report.ok, status: report.status, finalAcceptance: report.finalAcceptance, productPerformanceGatesPass: report.productPerformanceGatesPass, sourceStable: report.sourceFingerprint.stable, evidence });
  if (!report.ok || appKind === 'packaged-electron' && !report.finalAcceptance) process.exitCode = 1;
}

(async () => {
  try { await main(); }
  catch (error) {
    report.errors.push(error.stack || error.message || String(error));
    report.failedAt = new Date().toISOString();
    report.status = 'failed';
    if (activeInstance) {
      try {
        const failedTrace = await captureServiceTrace(activeInstance, 'failure');
        if (report.initialIndex && report.initialIndex.rootId && report.initialIndex.coverage) {
          assessPeriodicRescan(failedTrace, report.initialIndex.rootId, report.initialIndex.coverage.indexRevision);
        }
      } catch (traceError) { report.errors.push('Service trace capture failed: ' + (traceError.stack || traceError.message || String(traceError))); }
    }
    try { await ensureCorpusRestored(); }
    catch (cleanupError) { report.errors.push('Corpus cleanup failed: ' + (cleanupError.stack || cleanupError.message || String(cleanupError))); }
    if (activeInstance) {
      try { await closeApp(activeInstance, activeInstance.name); }
      catch (cleanupError) { report.errors.push('Electron/archive cleanup failed; preserve the isolated profile: ' + (cleanupError.stack || cleanupError.message || String(cleanupError))); }
    }
    if (memorySampler) await stopMemorySampler();
    if (report.sourceFingerprint.start && !report.sourceFingerprint.finishedAt) {
      report.sourceFingerprint.end = fingerprint(root).sourceSha256;
      report.sourceFingerprint.finishedAt = new Date().toISOString();
      report.sourceFingerprint.stable = report.sourceFingerprint.start === report.sourceFingerprint.end;
      report.sourceFingerprint.driftedDuringRun = !report.sourceFingerprint.stable;
    }
    try { summarizeQueries(); } catch {}
    report.finalAt = new Date().toISOString();
    report.harnessCompleted = false;
    report.ok = false;
    if (report.archiveReceipts.length >= 1 && report.archiveReceipts.every(item => item.status === 'complete') &&
      report.runs.length >= 1 && report.runs.every(run => run.exit && run.exit.code === 0 && run.exit.signal === null) && report.corpusMutations.restored === true) {
      fs.rmSync(profile, { recursive: true, force: true });
      report.ownedProfileRemoved = !fs.existsSync(profile);
      report.ownedRecoveryRetained = fs.existsSync(recovery);
    }
    saveEvidence();
    process.stderr.write(JSON.stringify({ ok: false, status: report.status, error: error.message, evidence }, null, 2) + '\n');
    process.exitCode = 1;
  } finally {
    try { await ensureCorpusRestored(); }
    catch (cleanupError) { report.errors.push('Final corpus cleanup failed: ' + (cleanupError.stack || cleanupError.message || String(cleanupError))); }
    if (report.sourceFingerprint.start && !report.sourceFingerprint.finishedAt) {
      report.sourceFingerprint.end = fingerprint(root).sourceSha256;
      report.sourceFingerprint.finishedAt = new Date().toISOString();
      report.sourceFingerprint.stable = report.sourceFingerprint.start === report.sourceFingerprint.end;
      report.sourceFingerprint.driftedDuringRun = !report.sourceFingerprint.stable;
    }
    report.finishedAt = new Date().toISOString();
    saveEvidence();
    process.stdout.write(JSON.stringify({ ok: report.ok, status: report.status, evidence, finalAcceptance: report.finalAcceptance, productPerformanceGatesPass: report.productPerformanceGatesPass, sourceStable: report.sourceFingerprint.stable }, null, 2) + '\n');
  }
})();
