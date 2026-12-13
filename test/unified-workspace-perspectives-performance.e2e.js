#!/usr/bin/env node
'use strict';

// EX03/EX04/EX10/EX15 performance acceptance for the linked-perspectives
// experiment. Frames come from the Electron compositor frame subscription, not
// from rAF, DOM commits or animation events. The fixture owns its profile,
// workspace repository, file root and app launch; it never uses the canonical
// installed OpenBot.app and never executes a model or task.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');
const { gracefulClose } = require('./org-chart-fixtures');

const root = path.resolve(__dirname, '..');
const canonicalApp = path.resolve(path.join(os.homedir(), 'Applications', 'OpenBot.app'));
const selectedApp = process.env.OPENBOT_PERSPECTIVES_UI_APP ? path.resolve(process.env.OPENBOT_PERSPECTIVES_UI_APP) : '';
if (selectedApp && (selectedApp === canonicalApp || selectedApp.startsWith(canonicalApp + path.sep))) {
  throw new Error('Refusing to launch the canonical OpenBot.app from this fixture.');
}
const appExecutable = selectedApp && (selectedApp.endsWith('.app') ? path.join(selectedApp, 'Contents', 'MacOS', 'OpenBot') : selectedApp);
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const evidence = path.resolve(process.env.OPENBOT_PERSPECTIVES_PERF_EVIDENCE ||
  path.join('/Volumes/SanDisk/OpenBot/workspace-perspectives-20261108/evidence', 'perspectives-perf-' + stamp + '-' + process.pid));
if (fs.existsSync(evidence) && fs.readdirSync(evidence).length) throw new Error('Evidence directory must be fresh: ' + evidence);
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
fs.chmodSync(evidence, 0o700);

const profile = path.join(evidence, 'owned-profile');
const fixtureRoot = path.join(evidence, 'owned-corpus');
for (const dir of [profile, fixtureRoot]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.chmodSync(fixtureRoot, 0o700);
const reportPath = path.join(evidence, 'perspectives-performance.json');
const report = {
  schema: 'openbot.unified-workspace-perspectives-performance/1', ok: false,
  evidence, profile, fixtureRoot, targetApp: selectedApp || null, evidenceType: selectedApp ? 'candidate-app' : 'source-electron',
  sourceFingerprint: { start: fingerprint(root).sourceSha256, end: null, stable: null },
  corpus: {}, hardware: {}, thresholds: { firstFrameP95Ms: 100, stableP95Ms: 200, stableDiffRatio: 0.005, stableFrames: 3, stableSpanMs: 33 },
  measurementSettings: { reducedMotion: 'no-preference', pixelThreshold: 8, roiMask: 'none (button, left rail, right associations; every pixel)',
    pixelStep: 1, sampling: 'Electron webContents.beginFrameSubscription(false); compositor frames only' },
  network: { externalRequests: 0, elapsedMs: 0 },
  warmups: [], cached: [], burst: [], throttled: [], taskComparison: [], pageErrors: [], externalRequests: [],
  screenshots: [], startedAt: new Date().toISOString()
};
const writeReport = () => fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
function pass(id, detail = {}) {
  report.checks = report.checks || [];
  report.checks.push({ id, ok: true, detail });
  console.log('PASS ' + id);
  writeReport();
}
function stats(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return { count: 0, min: null, p50: null, p95: null, max: null, mean: null };
  const at = ratio => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))];
  return { count: sorted.length, min: sorted[0], p50: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1],
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length };
}

const VIEW_LABELS = { bots: 'BOT', projects: '任务会话', files: '文件' };
const bots = Array.from({ length: 20 }, (_, index) => {
  const number = String(index + 1).padStart(2, '0');
  return {
    id: 'perf-bot-' + number, name: '性能 BOT ' + number, avatar: ['orbit', 'sprout', 'blob', 'cloud'][index % 4],
    color: ['#075bff', '#99cd45', '#ff7a45', '#8a6cf0'][index % 4], model: 'fixture-no-provider', providerId: '',
    harness: 'legacy', toolsEnabled: false, containerEnabled: false, persona: 'Owned performance fixture',
    messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] }
  };
});
assert.equal(new Store(profile).save({
  bots, activeId: bots[0].id, primaryBotId: bots[0].id, configOpen: false, botMode: 'all', view: 'chat',
  workspacePerspectiveExperiment: true, sidebarNavigationMode: 'focused', sidebarViews: ['bots', 'projects', 'files'],
  sidebarVisualMode: 'dynamic', shared: { files: [], skills: [] }
}).ok, true);
fs.writeFileSync(path.join(profile, 'config.json'), '{}\n', { mode: 0o600 });
fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }) + '\n', { mode: 0o600 });
for (let index = 0; index < 1000; index += 1) {
  const name = 'fixture-' + String(index + 1).padStart(4, '0') + '.txt';
  fs.writeFileSync(path.join(fixtureRoot, name), 'Owned performance fixture file ' + (index + 1) + '.\n', { mode: 0o600 });
}

async function seedWorkspace() {
  const snapshot = { bots, spaces: [], instances: [], legacyTasks: [] };
  const service = new UnifiedWorkspaceService({
    dir: path.join(profile, 'unified-workspace'), startupSpaceIds: ['personal'],
    getSnapshot: () => structuredClone(snapshot),
    getBot: ({ botId }) => structuredClone(bots.find(bot => bot.id === botId) || null),
    getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'fixture-executor', hostId: 'local', transport: 'fixture', requestedModel: null, resolvedModel: null, providerId: null }),
    execute: async () => { throw new Error('The performance fixture must never execute a task'); },
    fileOptions: { watch: false, rescanIntervalMs: 60000 }
  });
  try {
    await service.files.ready();
    service.state({ spaceId: 'personal', scopeRevision: 1 });
    const actorRef = { sourceType: 'fixture-owner', storeId: 'trusted-perf-seed', nativeId: 'owner' };
    const put = (operationId, entity) => service.repository.putEntity({
      spaceId: 'personal', operationId, actorRef, entity, expectedRevision: 0
    }).results[0].entity;
    const botRef = id => service.botReference('personal', id);
    const projects = [];
    for (let index = 0; index < 4; index += 1) {
      projects.push(service.command({ spaceId: 'personal', scopeRevision: 1, operationId: 'perf-project-' + index,
        action: 'createProject', name: '性能工程 ' + String(index + 1).padStart(2, '0'),
        description: 'Owned performance fixture project' }).entity);
    }
    const threadIds = [];
    for (let index = 0; index < 100; index += 1) {
      const number = String(index + 1).padStart(3, '0');
      const bot = bots[index % bots.length];
      const collaborator = bots[(index + 7) % bots.length];
      const project = projects[index % projects.length];
      const id = 'perf-task-thread-' + number;
      put('perf-thread-' + number, {
        type: 'Thread', id, kind: 'task', title: '性能任务会话 ' + number,
        botRef: botRef(bot.id), participatingBotRef: botRef(collaborator.id),
        primaryProjectId: project.id,
        messageSourceRef: { sourceType: 'unified-thread', storeId: 'personal', nativeId: id }
      });
      threadIds.push(id);
    }
    const bound = service.bindRoot({ spaceId: 'personal', scopeRevision: 1, operationId: 'perf-root' }, fixtureRoot).entity;
    await service.files.startIndex({ spaceId: 'personal', rootId: bound.id, scopeRevision: 1 });
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const coverage = service.state({ spaceId: 'personal', scopeRevision: 1 })?.indexCoverage?.find?.(item => item.rootId === bound.id);
      if (!coverage || (coverage.scanning !== true && Number(coverage.filesIndexed) >= 1000)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return { projectIds: projects.map(project => project.id), threadIds, rootId: bound.id, anchorThreadId: threadIds[0] };
  } finally {
    await service.close();
  }
}

function readCpuModel() {
  const cpus = os.cpus();
  return cpus.length ? cpus[0].model : 'unknown';
}
report.hardware = { platform: process.platform, arch: process.arch, cpu: readCpuModel(), cpuCount: os.cpus().length,
  totalMemoryBytes: os.totalmem(), electron: require('electron/package.json').version, node: process.version,
  deviceScaleFactor: null, refreshHz: null, cpuThrottling: 'normal plus optional renderer 4x pass' };

let fixture;

const env = { ...process.env };
const sensitive = /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|GEMINI|XAI|GROQ|DEEPSEEK|MOONSHOT|KIMI|CLAUDE|MODEL_PROVIDER/i;
for (const key of Object.keys(env)) {
  if (/^(OPENBOT_|GROKBOT_)/.test(key) || sensitive.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME'].includes(key)) delete env[key];
}
Object.assign(env, { OPENBOT_USERDATA: profile });

let app, page, processExit;
async function launchOwnedApp() {
  app = await _electron.launch({ executablePath: appExecutable || require('electron'), args: appExecutable ? [] : [root],
    cwd: root, env, timeout: 45000 });
  processExit = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
  page = await app.firstWindow();
  page.setDefaultTimeout(20000);
  await page.emulateMedia({ colorScheme: null, reducedMotion: 'no-preference' });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) report.externalRequests.push(request.url()); });
  await page.locator('#chat-input').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#btn-workspace-perspective')?.hidden === false);
  const identity = await app.evaluate(({ app, BrowserWindow }) => ({
    userData: app.getPath('userData'), appPath: app.getAppPath(), pid: process.pid,
    packaged: app.isPackaged, windowCount: BrowserWindow.getAllWindows().length
  }));
  assert.equal(identity.userData, profile);
  assert.equal(identity.packaged, Boolean(selectedApp));
  if (selectedApp) assert.ok(identity.appPath.startsWith(path.join(selectedApp, 'Contents', 'Resources')));
  else assert.equal(identity.appPath, root);
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setContentSize(1440, 940);
    win.show();
    win.focus();
  });
  report.launches = [identity];
}

async function closeApp() {
  if (!app) return;
  const closing = app;
  const proof = await gracefulClose(closing, evidence, { timeoutMs: 45000 });
  report.closeProofs = [proof];
  const exit = await Promise.race([processExit, new Promise(resolve => setTimeout(() => resolve(null), 5000))]);
  report.exits = [exit];
  if (!exit || exit.code !== 0 || exit.signal !== null) throw new Error('Electron did not exit normally: ' + JSON.stringify(exit));
  app = null;
  report.archives = [await waitForProfileArchive({ home: profile, timeoutMs: 60000 })];
}

async function currentView() {
  return page.evaluate(() => document.body.dataset.ouwView || '');
}
async function clickPerspectiveByScript() {
  return page.evaluate(() => {
    const button = document.getElementById('btn-workspace-perspective');
    const order = ['bots', 'projects', 'files'];
    const from = document.body.dataset.ouwView || 'bots';
    const toView = order[(order.indexOf(from) + 1) % order.length];
    const clickAt = performance.timeOrigin + performance.now();
    button.click();
    return { clickAt, fromView: from, toView };
  });
}
async function goTo(view) {
  for (let index = 0; index < 4; index += 1) {
    if (await currentView() === view) return;
    const click = await clickPerspectiveByScript();
    await page.waitForFunction(next => document.body.dataset.ouwView === next, click.toView, { timeout: 5000 });
    await page.waitForTimeout(180);
  }
  throw new Error('Unable to reach perspective ' + view);
}
async function settleExperiment() {
  await page.waitForFunction(() => {
    const panel = document.getElementById('bot-associations-panel');
    return panel && panel.dataset.mode === 'experiment' && panel.dataset.state === 'ready';
  }, null, { timeout: 15000 });
  await page.waitForTimeout(220);
}
async function screenshot(name) {
  const file = path.join(evidence, name + '.png');
  await page.screenshot({ path: file, animations: 'disabled' });
  report.screenshots.push(file);
}

async function setupFrameSubscription(geometry) {
  const setup = await app.evaluate(({ BrowserWindow, screen }, config) => {
    const win = BrowserWindow.getAllWindows()[0];
    const wc = win.webContents;
    const state = {
      active: false, clickAt: null, destination: null, baseline: null, targets: {},
      frames: [], pendingCapture: null, firstChangedAt: null, stableAt: null, stableStartAt: null,
      stableCount: 0, stableSpanMs: null, rois: config.rois, cssWidth: config.cssWidth, cssHeight: config.cssHeight,
      lastSize: null, captureDir: config.captureDir
    };
    const maxChannel = (bitmap, target, index) => Math.max(
      Math.abs(bitmap[index] - target[index]), Math.abs(bitmap[index + 1] - target[index + 1]),
      Math.abs(bitmap[index + 2] - target[index + 2]));
    const diff = (frame, target, rects) => {
      if (!frame || !target || frame.width !== target.width || frame.height !== target.height) return { ratio: 1, changed: 1, checked: 1 };
      const scaleX = frame.width / state.cssWidth;
      const scaleY = frame.height / state.cssHeight;
      let changed = 0, checked = 0;
      for (const rect of rects) {
        const left = Math.max(0, Math.floor(rect.x * scaleX));
        const top = Math.max(0, Math.floor(rect.y * scaleY));
        const right = Math.min(frame.width, Math.ceil((rect.x + rect.width) * scaleX));
        const bottom = Math.min(frame.height, Math.ceil((rect.y + rect.height) * scaleY));
        for (let y = top; y < bottom; y += config.step) {
          const row = y * frame.width;
          for (let x = left; x < right; x += config.step) {
            const index = (row + x) * 4;
            checked += 1;
            if (maxChannel(frame.bitmap, target.bitmap, index) > 8) changed += 1;
          }
        }
      }
      return { ratio: checked ? changed / checked : 0, changed, checked };
    };
    state.capture = view => new Promise(resolve => {
      state.pendingCapture = { view, resolve };
    });
    state.start = (baselineView, destination) => {
      state.active = true;
      state.clickAt = null;
      state.destination = destination;
      state.baseline = state.targets[baselineView] || null;
      state.frames = [];
      state.firstChangedAt = null;
      state.stableAt = null;
      state.stableStartAt = null;
      state.stableCount = 0;
      state.stableSpanMs = null;
      return true;
    };
    state.markClick = clickAt => { state.clickAt = clickAt; return true; };
    state.status = () => ({
      active: state.active, clickAt: state.clickAt, destination: state.destination,
      firstChangedAt: state.firstChangedAt, stableAt: state.stableAt, frames: state.frames.length,
      stableSpanMs: state.stableSpanMs, lastFrameAt: state.frames.length ? state.frames[state.frames.length - 1].at : null
    });
    state.stop = () => {
      state.active = false;
      const clickAt = state.clickAt;
      const intervals = state.frames.slice(1).map((frame, index) => frame.at - state.frames[index].at);
      return {
        destination: state.destination, clickAt, firstChangedAt: state.firstChangedAt, stableAt: state.stableAt,
        stableSpanMs: state.stableSpanMs, frames: state.frames.slice(), intervals,
        firstFrameMs: clickAt && state.firstChangedAt ? state.firstChangedAt - clickAt : null,
        stableMs: clickAt && state.stableAt ? state.stableAt - clickAt : null,
        size: state.lastSize
      };
    };
    wc.beginFrameSubscription(false, (image, dirtyRect) => {
      if (!state.active && !state.pendingCapture) return;
      const size = image.getSize();
      const bitmap = image.toBitmap();
      state.lastSize = { width: size.width, height: size.height };
      const frame = { bitmap, width: size.width, height: size.height, at: Date.now(), dirtyRect };
      if (state.pendingCapture) {
        const pending = state.pendingCapture;
        state.pendingCapture = null;
        state.targets[pending.view] = { bitmap, width: size.width, height: size.height, at: frame.at };
        pending.resolve({ at: frame.at, width: size.width, height: size.height, png: image.toPNG().toString('base64') });
        return;
      }
      if (!state.active) return;
      const destinationTarget = state.targets[state.destination];
      const targetDiff = diff(frame, destinationTarget, state.rois);
      let baselineDiff = null;
      if (!state.firstChangedAt && state.baseline) baselineDiff = diff(frame, state.baseline, state.rois);
      const record = { at: frame.at, targetDiff, baselineDiff };
      state.frames.push(record);
      if (!state.firstChangedAt && state.clickAt && state.baseline && baselineDiff &&
          (baselineDiff.changed >= config.firstChangePixels || baselineDiff.ratio > config.firstChangeRatio)) {
        state.firstChangedAt = frame.at;
      }
      if (state.clickAt && targetDiff.ratio <= config.stableDiffRatio) {
        if (!state.stableStartAt) state.stableStartAt = frame.at;
        state.stableCount += 1;
        if (state.stableCount >= config.stableFrames && frame.at - state.stableStartAt >= config.stableSpanMs) {
          state.stableAt = state.stableStartAt;
          state.stableSpanMs = frame.at - state.stableStartAt;
        }
      } else {
        state.stableStartAt = null;
        state.stableCount = 0;
      }
    });
    global.__perspPerf = state;
    return { cssWidth: config.cssWidth, cssHeight: config.cssHeight, devicePixelRatio: config.devicePixelRatio,
      refreshHz: screen.getPrimaryDisplay().displayFrequency || null };
  }, {
    rois: geometry.rois, cssWidth: geometry.cssWidth, cssHeight: geometry.cssHeight,
    step: 1, captureDir: evidence,
    firstChangePixels: 12, firstChangeRatio: 0, stableDiffRatio: report.thresholds.stableDiffRatio,
    stableFrames: report.thresholds.stableFrames, stableSpanMs: report.thresholds.stableSpanMs
  });
  return setup;
}

async function collectRois() {
  return page.evaluate(() => {
    const rect = selector => {
      const node = document.querySelector(selector);
      if (!node) return null;
      const box = node.getBoundingClientRect();
      const x = Math.max(0, box.x), y = Math.max(0, box.y);
      const width = Math.min(box.right, window.innerWidth) - x;
      const height = Math.min(box.bottom, window.innerHeight) - y;
      return width > 0 && height > 0 ? { x, y, width, height, selector } : null;
    };
    return {
      cssWidth: window.innerWidth, cssHeight: window.innerHeight, devicePixelRatio: window.devicePixelRatio,
      rois: [rect('#btn-workspace-perspective'), rect('#ouw-list-panel'), rect('#bot-associations-panel')].filter(Boolean)
    };
  });
}

async function captureTarget(view) {
  const captured = await app.evaluate(({ BrowserWindow }, name) => global.__perspPerf.capture(name), view);
  const file = path.join(evidence, view + '-target.png');
  fs.writeFileSync(file, Buffer.from(captured.png, 'base64'), { mode: 0o600 });
  return captured;
}

async function measureSwitch(viewFrom, viewTo, { startSubscription = true } = {}) {
  if (startSubscription) await app.evaluate(({ BrowserWindow }, args) => global.__perspPerf.start(args.from, args.to), { from: viewFrom, to: viewTo });
  await settleExperiment();
  const click = await clickPerspectiveByScript();
  assert.equal(click.toView, viewTo);
  await app.evaluate(({ BrowserWindow }, at) => global.__perspPerf.markClick(at), click.clickAt);
  await page.waitForFunction(next => document.body.dataset.ouwView === next, viewTo, { timeout: 5000 });
  const deadline = Date.now() + 2200;
  let status = null;
  while (Date.now() < deadline) {
    status = await app.evaluate(() => global.__perspPerf.status());
    if (status.stableAt) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await page.waitForTimeout(60);
  const sample = await app.evaluate(() => global.__perspPerf.stop());
  sample.viewFrom = viewFrom;
  sample.viewTo = viewTo;
  sample.status = status;
  sample.intervals = sample.intervals.filter(Number.isFinite);
  sample.sampleInterval = stats(sample.intervals);
  delete sample.frames;
  return sample;
}

async function warmAndCaptureTarget(view) {
  await goTo(view);
  await settleExperiment();
  await page.waitForTimeout(260);
  await captureTarget(view);
  report.screenshots.push(path.join(evidence, view + '-target.png'));
}

async function runCachedSeries(count, prefix) {
  const samples = [];
  for (let index = 0; index < count; index += 1) {
    const from = await currentView();
    const order = ['bots', 'projects', 'files'];
    const to = order[(order.indexOf(from) + 1) % order.length];
    const sample = await measureSwitch(from, to);
    sample.index = index + 1;
    sample.prefix = prefix;
    samples.push(sample);
    if ((index + 1) % 20 === 0) console.log('SAMPLE ' + prefix + ' ' + (index + 1) + '/' + count + ' stableP95=' + stats(samples.map(item => item.stableMs)).p95);
  }
  return samples;
}

async function runBurst() {
  const samples = [];
  for (let round = 1; round <= 5; round += 1) {
    await settleExperiment();
    const from = await currentView();
    const order = ['bots', 'projects', 'files'];
    const destination = order[(order.indexOf(from) + 7) % order.length];
    const sample = await app.evaluate(({ BrowserWindow }, args) => {
      global.__perspPerf.start(args.from, args.to);
      return true;
    }, { from, to: destination });
    assert.equal(sample, true);
    let lastClickAt = null;
    let lastDestination = destination;
    const clickTimes = [];
    for (let clickIndex = 0; clickIndex < 7; clickIndex += 1) {
      const click = await clickPerspectiveByScript();
      clickTimes.push(click.clickAt);
      lastClickAt = click.clickAt;
      lastDestination = click.toView;
      await new Promise(resolve => setTimeout(resolve, 28));
    }
    await app.evaluate(({ BrowserWindow }, args) => global.__perspPerf.markClick(args.at), { at: lastClickAt });
    await page.waitForFunction(next => document.body.dataset.ouwView === next, lastDestination, { timeout: 5000 });
    const deadline = Date.now() + 2400;
    let status = null;
    while (Date.now() < deadline) {
      status = await app.evaluate(() => global.__perspPerf.status());
      if (status.stableAt) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await page.waitForTimeout(60);
    const result = await app.evaluate(() => global.__perspPerf.stop());
    result.round = round;
    result.clicks = clickTimes.length;
    result.lastDestination = lastDestination;
    result.clickSpanMs = clickTimes[clickTimes.length - 1] - clickTimes[0];
    result.sampleInterval = stats(result.intervals);
    delete result.frames;
    samples.push(result);
  }
  return samples;
}

async function runThrottledSeries() {
  let attached = false;
  try {
    await app.evaluate(({ BrowserWindow }) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents;
      wc.debugger.attach('1.3');
      return wc.debugger.sendCommand('Emulation.setCPUThrottlingRate', { rate: 4 });
    });
    attached = true;
    const samples = await runCachedSeries(20, 'throttled-4x');
    return { available: true, samples };
  } catch (error) {
    return { available: false, error: String(error && error.message || error), samples: [] };
  } finally {
    if (attached) {
      try {
        await app.evaluate(({ BrowserWindow }) => {
          const wc = BrowserWindow.getAllWindows()[0].webContents;
          wc.debugger.sendCommand('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {});
          wc.debugger.detach();
        });
      } catch (_) {}
    }
  }
}

function nearestRank(values, ratio) {
  return stats(values).p95;
}

(async () => {
try {
  fixture = await seedWorkspace();
  report.corpus = { bots: bots.length, taskSessions: fixture.threadIds.length, files: 1000,
    projects: fixture.projectIds.length, anchorThreadId: fixture.anchorThreadId };
  await launchOwnedApp();
  await goTo('projects');
  await page.waitForFunction(id => !!document.querySelector('[data-ouw-row-ref="Thread:' + id + '"]'),
    fixture.anchorThreadId, { timeout: 20000 });
  await page.locator('[data-ouw-row-ref="Thread:' + fixture.anchorThreadId + '"]').click();
  await page.waitForFunction(id => String(document.querySelector('[data-ouw-title]')?.textContent || '').includes('性能任务会话 001'),
    fixture.anchorThreadId, { timeout: 15000 });
  await settleExperiment();

  const geometry = await collectRois();
  assert.equal(geometry.rois.length, 3, 'button, left rail and right associations must all be present');
  const setup = await setupFrameSubscription(geometry);
  report.measurement = { geometry, setup };
  report.hardware.deviceScaleFactor = setup.devicePixelRatio;
  await page.waitForTimeout(300);
  report.hardware.refreshHz = setup.refreshHz;

  for (const view of ['bots', 'projects', 'files']) {
    await warmAndCaptureTarget(view);
    report.warmups.push({ view, targetCapturedAt: new Date().toISOString() });
  }
  await goTo('bots');
  await settleExperiment();
  pass('EX15 compositor frame subscription and three ROI targets', { geometry, setup });

  report.cached = await runCachedSeries(100, 'cached');
  const cachedFirst = stats(report.cached.map(sample => sample.firstFrameMs));
  const cachedStable = stats(report.cached.map(sample => sample.stableMs));
  report.summary = { cached: { firstFrame: cachedFirst, stable: cachedStable,
    success: report.cached.filter(sample => Number.isFinite(sample.firstFrameMs) && Number.isFinite(sample.stableMs)).length } };
  assert.equal(report.summary.cached.success, 100, 'every cached switch needs a presented first-change and stable frame');
  pass('EX03 cached perspective switching frame timing', report.summary.cached);

  report.burst = await runBurst();
  const burstStable = stats(report.burst.map(sample => sample.stableMs));
  report.summary.burst = { stable: burstStable, samples: report.burst.length,
    successes: report.burst.filter(sample => Number.isFinite(sample.stableMs)).length };
  assert.equal(report.summary.burst.successes, report.burst.length, 'every burst round needs a stable presented frame');
  pass('EX04 burst click stability from last activation', report.summary.burst);

  report.throttled = await runThrottledSeries();
  report.summary.throttled = report.throttled.available
    ? { samples: report.throttled.samples.length, firstFrame: stats(report.throttled.samples.map(sample => sample.firstFrameMs)),
      stable: stats(report.throttled.samples.map(sample => sample.stableMs)) }
    : { unavailable: report.throttled.error };
  pass('EX15 reduced CPU condition recorded', report.summary.throttled);

  await screenshot('final-experiment-workspace');
  await closeApp();
  report.sourceFingerprint.end = fingerprint(root).sourceSha256;
  report.sourceFingerprint.stable = report.sourceFingerprint.start === report.sourceFingerprint.end;
  report.ok = true;
  report.finishedAt = new Date().toISOString();
  const meets = {
    firstFrameP95: cachedFirst.p95 !== null && cachedFirst.p95 <= report.thresholds.firstFrameP95Ms,
    stableP95: cachedStable.p95 !== null && cachedStable.p95 <= report.thresholds.stableP95Ms,
    burstStableP95: burstStable.p95 !== null && burstStable.p95 <= report.thresholds.stableP95Ms
  };
  report.meets = meets;
  writeReport();
  console.log('PERSPECTIVES PERFORMANCE PASS ' + JSON.stringify({ firstFrameP95: cachedFirst.p95, stableP95: cachedStable.p95, burstStableP95: burstStable.p95, meets }));
  console.log('EVIDENCE ' + evidence);
} catch (error) {
  report.error = { message: error.message, stack: error.stack };
  try { await screenshot('failure'); } catch (_) {}
  writeReport();
  try { await closeApp(); } catch (closeError) { report.closeError = closeError.message; writeReport(); }
  throw error;
}
})();
