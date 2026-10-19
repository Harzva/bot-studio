#!/usr/bin/env node
'use strict';

// Explicit, isolated browser-resource acceptance. Only the loopback fixture is
// loaded; no models, installed App, production profile or public site is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { chromium } = require('playwright-core');
const { NodeBrowserWindows } = require('../src/node-browser-window');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');

const executablePath = process.env.OPENBOT_TEST_BROWSER_EXECUTABLE;
if (!executablePath || !path.isAbsolute(executablePath)) throw Error('Set OPENBOT_TEST_BROWSER_EXECUTABLE to an absolute, executable Chromium/Chrome path');
fs.accessSync(executablePath, fs.constants.X_OK);
assert(fs.statSync(executablePath).isFile(), 'browser executable must be a file');

const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-resource-browser-'));
const profiles = path.join(owned, 'profiles');
const checks = [], lifecycle = [], records = [], allocated = new Set(), controllers = [], releases = [];
let browserWindows, manager, driver, server, base, peak = 0, sequence = 0, deadline, failure;
let cleanupCompleted = false, profileDirectoriesRetained = false;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const event = (type, botId, detail = {}) => { const item = { sequence: ++sequence, type, botId, ...detail }; lifecycle.push(item); return item.sequence; };
function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}
async function until(fn, label, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(15); }
  throw Error('Timeout: ' + label);
}
function record(name, detail = {}) { checks.push({ name, ok: true, ...detail }); console.log('PASS | ' + name); }
function ok(result) { assert.equal(result.ok, true, JSON.stringify(result)); return result; }
function hold(botId, runId) { const release = driver.hold(botId, runId); releases.push(release); return release; }
function contextFor(botId) { return records.findLast(item => item.botId === botId); }
function assertBudget() {
  assert(peak <= 2, 'actual allocated contexts must never exceed two');
  assert(allocated.size <= 2, 'starting/live contexts share the same physical budget');
}

const trackedChromium = {
  async launchPersistentContext(profile, options) {
    const botId = path.basename(profile);
    const item = { botId, profile, context: null, browser: null, closed: false, closeRequests: 0,
      launchSequence: event('launch-start', botId), closeSequence: null, closeGate: null, closeInFlight: null };
    records.push(item); allocated.add(item); peak = Math.max(peak, allocated.size); assertBudget();
    try {
      const context = item.context = await chromium.launchPersistentContext(profile, options);
      item.browser = context.browser();
      event('launch-ready', botId);
      const nativeClose = context.close.bind(context);
      // Decrement only after the official close promise fulfils, never on the
      // shim's logical closed event or a manager session disappearing.
      context.close = (...args) => {
        if (item.closeInFlight) return item.closeInFlight;
        item.closeRequests++; event('native-close-request', botId);
        const close = item.closeInFlight = Promise.resolve().then(async () => {
          if (item.closeGate) await item.closeGate.promise;
          await nativeClose(...args);
          if (item.browser) assert.equal(item.browser.isConnected(), false, 'persistent browser is disconnected after official context.close');
          if (!item.closed) {
            item.closed = true; allocated.delete(item);
            item.closeSequence = event('native-close-complete', botId);
          }
        }).finally(() => { if (item.closeInFlight === close) item.closeInFlight = null; });
        close.catch(() => {});
        return close;
      };
      return context;
    } catch (error) {
      if (!item.context) { allocated.delete(item); event('launch-failed', botId); }
      throw error;
    }
  }
};

async function run() {
  server = http.createServer((request, response) => {
    const match = request.url.match(/^\/bot\/(alpha|beta|gamma|delta|epsilon)$/);
    if (!match) { response.writeHead(404); response.end(); return; }
    const botId = match[1];
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end('<!doctype html><meta charset="utf-8"><title>RESOURCE_' + botId.toUpperCase() + '_ACTUAL</title><link rel="icon" href="data:,"><p>Owned loopback screen ' + botId + '</p>');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  base = 'http://127.0.0.1:' + server.address().port;
  browserWindows = new NodeBrowserWindows({ dir: profiles, executablePath, chromium: trackedChromium, headless: true });
  manager = new ScreenManager({ dir: owned, createWindow: id => browserWindows.createWindow(id) });
  driver = new BrowserScreenDriver({ manager, hostId: 'local_6a58a9de-1847-4ab2-a880-123456789012' });
  const releaseAlpha = hold('alpha', 'run_alpha'), releaseBeta = hold('beta', 'run_beta');
  assert.equal(driver.resources().maxScreens, 2);
  assert.equal(driver.resources().inUse, 0);
  assert.equal(records.length, 0);
  assert.equal(fs.existsSync(profiles), false);
  record('default two-screen budget and run holds create no browser or profile');

  const [alpha, beta] = await Promise.all([
    driver.navigate('alpha', base + '/bot/alpha', { actor: 'agent', holderId: 'run_alpha' }),
    driver.navigate('beta', base + '/bot/beta', { actor: 'agent', holderId: 'run_beta' })
  ]);
  assert.equal(ok(alpha).title, 'RESOURCE_ALPHA_ACTUAL');
  assert.equal(ok(beta).title, 'RESOURCE_BETA_ACTUAL');
  assert.equal(allocated.size, 2); assert.equal(records.length, 2); assertBudget();
  record('two actual Chromium contexts read independent fixture titles', { peakActualContexts: peak });

  const cancel = new AbortController(); controllers.push(cancel);
  const canceledGamma = driver.navigate('gamma', base + '/bot/gamma', { actor: 'agent', holderId: 'run_gamma_cancel', signal: cancel.signal });
  await until(() => driver.resources().queuedBots === 1, 'third screen enters resource queue');
  await sleep(120);
  assert.equal(records.length, 2); assert.equal(allocated.size, 2);
  cancel.abort();
  const canceled = await canceledGamma;
  assert.equal(canceled.ok, false); assert.equal(canceled.code, 'ABORTED');
  await until(() => driver.resources().queued === 0, 'canceled waiter removed');
  await sleep(100);
  assert.equal(records.length, 2);
  assert.equal(fs.existsSync(path.join(profiles, 'gamma')), false);
  record('third screen queues, cancels, and never launches later');

  const releaseGamma = hold('gamma', 'run_gamma');
  const gammaPending = driver.navigate('gamma', base + '/bot/gamma', { actor: 'agent', holderId: 'run_gamma' });
  await until(() => driver.resources().queuedBots === 1, 'replacement gamma waits');
  const alphaContext = contextFor('alpha');
  alphaContext.closeGate = deferred();
  const alphaClosing = driver.closeAndWait('alpha');
  await until(() => alphaContext.closeRequests === 1, 'alpha native close reached the controlled gate');
  await sleep(120);
  assert.equal(driver.status('alpha').running, false, 'logical screen closes immediately');
  assert.equal(driver.resources().inUse, 2, 'closing still occupies its physical slot');
  assert.equal(driver.resources().closing, 1);
  assert.equal(records.length, 2, 'gamma cannot start while actual context remains alive');
  assert.equal(allocated.size, 2);
  if (alphaContext.browser) assert.equal(alphaContext.browser.isConnected(), true);
  alphaContext.closeGate.resolve();
  await alphaClosing; releaseAlpha();
  const gamma = ok(await gammaPending);
  assert.equal(gamma.title, 'RESOURCE_GAMMA_ACTUAL');
  assert(contextFor('gamma').launchSequence > alphaContext.closeSequence, 'gamma starts after official alpha close acknowledgement');
  assert.equal(records.length, 3); assert.equal(allocated.size, 2); assertBudget();
  record('logical close retains capacity until actual Chromium exit, then queued gamma launches', { peakActualContexts: peak });

  ok(driver.control('beta', 'takeover')); releaseBeta();
  const releaseDelta = hold('delta', 'run_delta');
  const deltaPending = driver.navigate('delta', base + '/bot/delta', { actor: 'agent', holderId: 'run_delta' });
  await until(() => driver.resources().queuedBots === 1, 'delta waits behind human and active run');
  await sleep(120);
  assert.equal(driver.status('beta').owner, 'human');
  assert.equal(contextFor('beta').closeRequests, 0);
  assert.equal(contextFor('gamma').closeRequests, 0);
  assert.equal(records.length, 3);
  releaseGamma();
  const delta = ok(await deltaPending);
  assert.equal(delta.title, 'RESOURCE_DELTA_ACTUAL');
  assert(contextFor('delta').launchSequence > contextFor('gamma').closeSequence);
  assert.equal(contextFor('beta').closeRequests, 0, 'human screen was not pressure-reclaimed');
  assert.equal(records.length, 4); assert.equal(allocated.size, 2); assertBudget();
  record('human and run holds prevent pressure reclaim; released agent screen is reclaimed for delta');

  const epsilonPending = driver.navigate('epsilon', base + '/bot/epsilon', { actor: 'agent', holderId: 'run_epsilon' });
  await until(() => driver.resources().queuedBots === 1, 'epsilon queues before shutdown');
  await driver.shutdown();
  const stopped = await epsilonPending;
  assert.equal(stopped.ok, false); assert(['SCREEN_CLOSED', 'SCREEN_RESOURCES_CLOSED'].includes(stopped.code));
  releaseDelta();
  await browserWindows.closeAll();
  assert.equal(records.length, 4, 'shutdown must not start queued epsilon');
  assert.equal(allocated.size, 0);
  assert.equal(driver.resources().inUse, 0); assert.equal(driver.resources().queued, 0);
  assert.equal(driver.resources().closing, 0); assert.equal(driver.resources().closeFailed, 0);
  assert.equal(manager.sessions.size, 0);
  assert.equal(browserWindows.windows.size, 0); assert.equal(browserWindows.closing.size, 0);
  assert.equal(driver.resources().holders, 0);
  for (const id of ['alpha', 'beta', 'gamma', 'delta']) {
    const dir = path.join(profiles, id); assert(fs.statSync(dir).isDirectory());
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  }
  assert.equal(fs.existsSync(path.join(profiles, 'epsilon')), false);
  profileDirectoriesRetained = true;
  record('shutdown cancels queued work and confirms all contexts closed while retaining independent profiles', { launchedContexts: records.length, peakActualContexts: peak });
}

async function cleanup() {
  for (const controller of controllers) controller.abort();
  for (const item of records) item.closeGate?.resolve();
  for (const release of releases) release();
  const operations = [];
  if (driver) operations.push(driver.shutdown());
  if (browserWindows) operations.push(browserWindows.closeAll());
  const results = await Promise.allSettled(operations);
  for (const item of records) if (item.context && !item.closed) {
    try { await item.context.close(); } catch (_) {}
  }
  const rejected = results.find(result => result.status === 'rejected');
  if (rejected) throw rejected.reason;
  assert.equal(allocated.size, 0, 'cleanup must receive official close acknowledgements for all allocated contexts');
  cleanupCompleted = true;
}

(async () => {
  try {
    await Promise.race([run(), new Promise((_resolve, reject) => { deadline = setTimeout(() => reject(Error('Browser resource verification exceeded 50 seconds')), 50000); })]);
  } catch (error) { failure = error; console.error('FAIL | ' + error.stack); }
  finally {
    clearTimeout(deadline);
    let cleanupTimer;
    try { await Promise.race([cleanup(), new Promise((_resolve, reject) => { cleanupTimer = setTimeout(() => reject(Error('Browser resource cleanup exceeded 8 seconds')), 8000); })]); }
    catch (error) { failure ||= error; console.error('CLEANUP | ' + error.message); }
    finally { clearTimeout(cleanupTimer); }
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    if (cleanupCompleted) fs.rmSync(owned, { recursive: true, force: true });
    console.log(JSON.stringify({ passed: checks.length, failed: failure ? 1 : 0,
      launchedContexts: records.length, peakActualContexts: peak, remainingAllocatedContexts: allocated.size,
      cleanupCompleted, temporaryHomeRemoved: !fs.existsSync(owned), independentProfilesRetainedBeforeCleanup: profileDirectoriesRetained,
      paidModels: false, publicSites: false, scope: 'one temporary local execution host with real Chromium and loopback HTTP only', checks, lifecycle }));
    if (failure) process.exitCode = 1;
  }
})();
