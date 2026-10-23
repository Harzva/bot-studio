'use strict';
// Real macOS capture, restricted to windows and pixels owned by this test.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { execFileSync } = require('node:child_process');
const project = path.resolve(__dirname, '..');
const evidence = path.resolve(project, '../../research/app-observation-sources-20261022/native-real');
const output = path.join(evidence, 'attempt-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid);
fs.mkdirSync(output, { recursive: true });
const isolated = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'owned-observation-native-'));
const receipt = { schema: 1, platform: process.platform, status: 'running', checks: [], images: [], skipped: [], exits: [], isolated: true, evidencePath: output };
const owned = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await check()) return; await sleep(100); }
  throw Error('Timed out: ' + label);
}
async function launch(role) {
  const root = path.join(isolated, role); for (const folder of ['home', 'data', 'session']) fs.mkdirSync(path.join(root, folder), { recursive: true });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(OPENBOT_|GROKBOT_|XAI_|GROK_)/.test(key) || /API_KEY|TOKEN|SECRET|PASSWORD/.test(key) ||
    ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'].includes(key)) delete env[key];
  Object.assign(env, { HOME: path.join(root, 'home'), OBSERVATION_OWNED_ROOT: root, OBSERVATION_OWNED_ROLE: role, OBSERVATION_OWNED_TITLE: (role === 'external' ? 'OWNED EXTERNAL FIXTURE ' : 'OWNED OBSERVATION HOST ') + path.basename(isolated) });
  const instance = await _electron.launch({ executablePath: require('electron'), args: [path.join(__dirname, 'fixtures/observation-external-window.cjs')],
    cwd: project, env, timeout: 30000 });
  owned.push({ role, instance, child: instance.process() });
  const page = await instance.firstWindow(); await page.waitForLoadState('domcontentloaded');
  await until(() => instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused()), role + ' owned window focused');
  const identity = await instance.evaluate(({ app, BrowserWindow }) => ({ pid: process.pid, userData: app.getPath('userData'),
    title: BrowserWindow.getAllWindows()[0].getTitle(), sourceId: BrowserWindow.getAllWindows()[0].getMediaSourceId() }));
  assert.equal(identity.userData, path.join(root, 'data'));
  identity.windowId = Number(identity.sourceId.split(':')[1]);
  assert.ok(identity.windowId > 0);
  return { instance, page, ...identity };
}
async function focus(target) {
  assert.ok(Number.isSafeInteger(target.pid) && target.pid > 0);
  execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', 'ObjC.import("AppKit"); $.NSRunningApplication.runningApplicationWithProcessIdentifier(' + target.pid + ').activateWithOptions(3)'], { timeout: 5000 });
  await target.instance.evaluate(({ app, BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; win.show(); app.focus({ steal: true }); win.focus(); });
}
async function quit(target) {
  const entry = owned.find(item => item.instance === target.instance);
  if (entry.child.exitCode !== null) return;
  await target.instance.evaluate(({ app }) => { setTimeout(() => app.quit(), 0); return true; });
  await until(() => entry.child.exitCode !== null, entry.role + ' normal exit', 12000);
  assert.equal(entry.child.exitCode, 0);
}
async function saveCapture(host, source, filename, targetId, expectedWindowId) {
  const result = await host.instance.evaluate(async ({ BrowserWindow, screen }, input) => {
    const tracker = globalThis.ownedTracker, win = BrowserWindow.getAllWindows()[0];
    const guard = () => {
      if (input.source === 'application') {
        if (!input.targetId || input.targetId !== globalThis.ownedFixtureTargetId) throw Error('Only the opaque target selected from the owned fixture entry may be captured');
      } else {
        const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
        const bounds = win.getBounds();
        if (!win.isFocused() || !win.isVisible() || win.isMinimized() || !win.isAlwaysOnTop() ||
          display.id !== globalThis.ownedCoveredDisplay || JSON.stringify(bounds) !== JSON.stringify(display.bounds)) throw Error('Owned display coverage lost; no screenshot allowed');
      }
    };
    guard();
    const captured = await tracker.capture(input.source, { guard, ...(input.targetId ? { targetId: input.targetId } : {}) });
    if (captured.image.isEmpty()) throw Error('Empty native image');
    globalThis.ownedRequire('node:fs').writeFileSync(input.filename, captured.image.toPNG());
    return { metadata: captured.metadata, bytes: captured.image.toPNG().length, size: captured.image.getSize() };
  }, { source, filename: path.join(output, filename), targetId });
  assert.ok(result.bytes > 8); assert.ok(result.size.width > 0 && result.size.height > 0);
  if (expectedWindowId) assert.equal(result.metadata.windowId, expectedWindowId);
  receipt.images.push({ file: filename, ...result });
  return result;
}
(async () => {
  let failed;
  try {
    if (process.platform !== 'darwin') { receipt.status = 'blocked'; receipt.reason = 'Real native capture requires macOS'; return; }
    const host = await launch('host');
    const permission = await host.instance.evaluate(({ systemPreferences }) => systemPreferences.getMediaAccessStatus('screen'));
    receipt.screenPermission = permission;
    if (permission !== 'granted') {
      receipt.status = 'blocked'; receipt.reason = 'Screen recording permission is not granted. No permission prompt or external capture was attempted.';
      return;
    }
    await host.instance.evaluate(async (electron, modulePath) => {
      globalThis.ownedTracker = new (globalThis.ownedRequire(modulePath).MacAppCapture)({ electron });
      await globalThis.ownedTracker.start();
    }, path.join(project, 'plugins/desktop-capture/lib/app-observation-macos.cjs'));
    const external = await launch('external'); receipt.fixture = { pid: external.pid, windowId: external.windowId, title: external.title };
    await focus(external);
    const selected = await host.instance.evaluate(async (_electron, fixtureTitle) => {
      const listing = await globalThis.ownedTracker.listApplications({ guard: () => {} });
      const matches = listing.applications.filter(item => item.windowTitle === fixtureTitle);
      if (matches.length !== 1 || !/^[a-f0-9]{32}$/.test(matches[0].targetId)) throw Error('Owned fixture must have one unique opaque application target');
      globalThis.ownedFixtureTargetId = matches[0].targetId;
      return { targetId: matches[0].targetId, name: matches[0].name, windowTitle: matches[0].windowTitle };
    }, external.title);
    receipt.selected = selected;
    await saveCapture(host, 'application', '01-owned-selected-frontmost.png', selected.targetId, external.windowId);
    receipt.checks.push('explicit opaque application target captures the exact owned fixture while it is frontmost');
    await focus(host);
    await saveCapture(host, 'application', '02-owned-selected-background.png', selected.targetId, external.windowId);
    receipt.checks.push('same explicit application target captures the exact owned fixture after host becomes frontmost');
    await quit(external);
    const unavailable = await host.instance.evaluate(async (_electron, targetId) => {
      try { await globalThis.ownedTracker.capture('application', { targetId, guard: () => {
        if (targetId !== globalThis.ownedFixtureTargetId) throw Error('Unknown owned target');
      } }); return { ok: true }; } catch (error) { return { ok: false, code: error.code, message: error.message }; }
    }, selected.targetId);
    assert.equal(unavailable.ok, false); assert.equal(unavailable.code, 'APP_OBSERVATION_UNAVAILABLE');
    receipt.checks.push('closed selected fixture fails explicitly without fallback to another application');
    let coverageReady = false;
    try {
      await host.instance.evaluate(({ BrowserWindow, screen }) => {
        const win = BrowserWindow.getAllWindows()[0], display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
        globalThis.ownedCoveredDisplay = display.id;
        win.setAlwaysOnTop(true, 'screen-saver'); win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        win.setBounds(display.bounds); win.setSimpleFullScreen(true); win.show(); win.focus();
      });
      await until(() => host.instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused()), 'host covers pointer display');
      await sleep(500);
      const coverage = await host.instance.evaluate(({ BrowserWindow, screen }) => {
        const win = BrowserWindow.getAllWindows()[0], display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
        return { focused: win.isFocused(), alwaysOnTop: win.isAlwaysOnTop(), visible: win.isVisible(), minimized: win.isMinimized(), simpleFullscreen: win.isSimpleFullScreen(), bounds: win.getBounds(), displayBounds: display.bounds, selectedDisplayId: globalThis.ownedCoveredDisplay, pointerDisplayId: display.id };
      });
      receipt.coverage = coverage;
      coverageReady = coverage.focused && coverage.alwaysOnTop && coverage.visible && !coverage.minimized && coverage.selectedDisplayId === coverage.pointerDisplayId && JSON.stringify(coverage.bounds) === JSON.stringify(coverage.displayBounds);
      if (!coverageReady) receipt.skipped.push({ source: 'screen', reason: 'Owned host display coverage could not be verified; no screen capture attempted' });
    } catch (error) { receipt.skipped.push({ source: 'screen', reason: error.message }); }
    if (coverageReady) {
      const captured = await saveCapture(host, 'screen', '03-owned-covered-display.png');
      receipt.checks.push('screen source captures only the display completely covered by the owned host window');
      receipt.coveredDisplayId = captured.metadata.displayId;
    }
    await host.instance.evaluate(async () => {
      await globalThis.ownedTracker.close();
      if (globalThis.ownedTracker.children.size || globalThis.ownedTracker.pendingCaptures.size) throw Error('Native helper cleanup did not drain');
    });
    receipt.checks.push('tracker shutdown drains children and active captures');
    receipt.status = receipt.skipped.length ? 'partial' : 'passed';
  } catch (error) { failed = error; receipt.status = 'failed'; receipt.error = { message: error.message, stack: error.stack };
    const host = owned.find(entry => entry.role === 'host');
    if (host && host.child.exitCode === null) { try { receipt.trackerDiagnostic = await host.instance.evaluate(() => ({ supported: globalThis.ownedTracker?.status()?.supported, children: globalThis.ownedTracker?.children.size, pending: globalThis.ownedTracker?.pendingCaptures.size })); } catch (_) {} }
  }
  finally {
    for (const entry of owned.slice().reverse()) {
      try { await quit({ instance: entry.instance }); }
      catch (error) {
        receipt.cleanupError = error.message; receipt.status = 'failed'; failed ||= error;
        try { await entry.instance.close(); } catch (_) {}
      }
      receipt.exits.push({ role: entry.role, pid: entry.child.pid, code: entry.child.exitCode, signal: entry.child.signalCode });
    }
    if (!failed) fs.rmSync(isolated, { recursive: true, force: true });
    else receipt.retainedIsolation = isolated;
    fs.writeFileSync(path.join(output, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
    console.log(JSON.stringify(receipt, null, 2));
    if (failed) process.exitCode = 1;
  }
})();
