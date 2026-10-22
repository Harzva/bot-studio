#!/usr/bin/env node
'use strict';

// Diagnostic only: reuse the owned launch/network/archive machinery, without
// claiming full search acceptance or changing the product under measurement.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const crypto = require('node:crypto');
const harness = path.join(__dirname, 'unified-workspace-search-ui.e2e.js');
const original = fs.readFileSync(harness, 'utf8');
const diagnostic = String.raw`
async function runInteractionDiagnostic() {
  report.schema = 'openbot.interaction-dual-clock-diagnostic/1';
  report.diagnosticOnly = true;
  report.harnessSha256 = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');
  report.sourceFingerprint.start = fingerprint(root).sourceSha256;
  report.psIntervals = [];
  const originalRss = ownedProcessTreeRss;
  ownedProcessTreeRss = function (pid) {
    const began = performance.now();
    try { return originalRss(pid); }
    finally { report.psIntervals.push({ beganMs: began, endedMs: performance.now() }); }
  };
  createIsolatedProfile();
  const instance = await launchApp('dual-clock');
  const page = instance.page;
  await page.evaluate(() => {
    window.__dualClock = { current: null, longTasks: [], observerSupported: false };
    if (typeof PerformanceObserver === 'function' && PerformanceObserver.supportedEntryTypes.includes('longtask')) {
      const observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) window.__dualClock.longTasks.push({ start: entry.startTime, duration: entry.duration });
      });
      observer.observe({ entryTypes: ['longtask'] });
      window.__dualClock.observerSupported = true;
    }
    document.addEventListener('keydown', event => {
      if (event.target?.id !== 'chat-input' || event.key !== 'x') return;
      const sample = { eventAt: performance.now(), frameAt: null, value: null };
      window.__dualClock.current = sample;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        sample.frameAt = performance.now();
        sample.value = document.querySelector('#chat-input')?.value;
      }));
    }, true);
  });
  const chatInput = page.locator('#chat-input');
  const samples = [];
  for (let i = 0; i < 60; i++) {
    await chatInput.fill('');
    await page.evaluate(() => { window.__openbotUiPerfPage.chatKey = null; window.__dualClock.current = null; });
    const driverStartMs = performance.now();
    await chatInput.press('x');
    await page.waitForFunction(() => window.__openbotUiPerfPage.chatKey && document.querySelector('#chat-input')?.value === 'x', null, { polling: 'raf', timeout: 3000 });
    const observed = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { oldEvent: window.__openbotUiPerfPage.chatKey, driverObservedAt: performance.now(), inPage: window.__dualClock.current };
    });
    assert.equal(observed.inPage.value, 'x');
    assert(Number.isFinite(observed.inPage.frameAt));
    samples.push({ sample: i + 1, driverStartMs, driverEndMs: performance.now(),
      driverMs: observed.driverObservedAt - observed.oldEvent.at,
      inPageMs: observed.inPage.frameAt - observed.inPage.eventAt,
      observationDelayMs: observed.driverObservedAt - observed.inPage.frameAt,
      eventAt: observed.inPage.eventAt, frameAt: observed.inPage.frameAt });
  }
  report.diagnostic = { samples, driver: stats(samples.map(x => x.driverMs)),
    inPage: stats(samples.map(x => x.inPageMs)), observationDelay: stats(samples.map(x => x.observationDelayMs)),
    renderer: await page.evaluate(() => ({ longTasks: window.__dualClock.longTasks, observerSupported: window.__dualClock.observerSupported })),
    limitation: 'Fresh isolated synthetic BOT profile, no corpus indexing in this diagnostic. Same keypress paired clocks; full search acceptance remains pending.' };
  const screenshot = path.join(evidence, 'dual-clock-chat.png');
  await page.screenshot({ path: screenshot, animations: 'disabled' }); report.screenshots.push(screenshot);
  await closeApp(instance, 'dual-clock');
  assert.equal(report.runs[0].exit.code, 0); assert.equal(report.runs[0].exit.signal, null);
  assert.equal(report.archiveReceipts[0].status, 'complete');
  assert.deepEqual(report.pageErrors, []); assert.deepEqual(report.rendererConsoleErrors, []);
  fs.rmSync(profile, { recursive: true, force: true });
  report.ownedProfileRemoved = !fs.existsSync(profile); report.ownedRecoveryRetained = fs.existsSync(recovery);
  report.ok = true; report.harnessCompleted = true; report.status = 'diagnostic-complete';
  report.finalAcceptance = null;
  saveEvidence();
}
`;
const marker = '(async () => {\n  try { await main(); }';
if (!original.includes(marker)) throw new Error('Original harness entrypoint changed; review diagnostic adapter.');
const adapted = original.replace(marker, diagnostic + '\n(async () => {\n  try { await runInteractionDiagnostic(); }');
const run = new Module(harness, module);
run.filename = harness;
run.paths = Module._nodeModulePaths(__dirname);
run._compile(adapted, harness);
