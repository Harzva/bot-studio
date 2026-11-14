'use strict';

// Real main, preload and renderer. Read-only by default. The optional owned
// OpenCode fixture enables the real official update/rollback route, with no
// credentials, model calls, or mutation outside this test's App userData.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { _electron, chromium } = require('playwright-core');
const { appAction } = require('./ui-helpers');
const output = fs.realpathSync(process.env.OPENBOT_UI_EVIDENCE);
const owned = fs.mkdtempSync(path.join(output, 'native-'));
const userData = path.join(owned, 'data');
const userHome = path.join(owned, 'user');
const tmp = path.join(owned, 'tmp');
const bin = path.join(owned, 'bin');
const managedDir = path.join(userData, 'managed-opencode');
const entry = path.resolve(__dirname, '..');
const packaged = !!process.env.OPENBOT_E2E_APP;
const selected = process.env.OPENBOT_E2E_APP;
const binary = packaged && selected.endsWith('.app') ? path.join(selected,'Contents','MacOS','Bot Studio') : (selected || require('electron'));
const updateFixture = process.env.OPENBOT_NATIVE_UPDATE_FIXTURE;
const systemExecutable = path.join(bin,'opencode');
const expectedSystemVersion = updateFixture ? '2.2.5' : '2.999.0';
const checks = [], errors = [], receipt = { ok:false, owned, checks, errors };
for (const dir of [userData, userHome, tmp, bin]) fs.mkdirSync(dir,{mode:0o700});
if (updateFixture && updateFixture !== 'version-only') {
  const fixture = fs.realpathSync(updateFixture);
  // A preverified real binary is permitted only from the task-owned tree.
  assert(fixture.startsWith(path.dirname(entry) + path.sep) && fs.statSync(fixture).isFile());
  fs.symlinkSync(fixture,systemExecutable);
} else {
  fs.writeFileSync(systemExecutable, '#!/bin/sh\n[ "$#" -eq 1 ] && [ "$1" = "--version" ] || exit 99\n/usr/bin/printf "'+expectedSystemVersion+'\\n"\n', {mode:0o700});
}
fs.writeFileSync(path.join(bin,'fake-codex'), '#!/bin/sh\n[ "$#" -eq 1 ] && [ "$1" = "--version" ] || exit 99\n/usr/bin/printf "0.998.0\\n"\n', {mode:0o700});
fs.writeFileSync(path.join(bin,'fake-codex-appserver'), '#!/bin/sh\n[ "$#" -eq 1 ] && [ "$1" = "--version" ] || exit 99\n/usr/bin/printf "0.999.0\\n"\n', {mode:0o700});

let app, browser, child;
function pass(name) { checks.push(name); console.log('PASS ' + name); }
async function until(test, timeoutMs=20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await test();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  throw new Error('Test-owned App lifecycle timed out');
}
function checkedVersion(row, version, source) {
  assert.equal(row?.version, version);
  assert.equal(row?.source, source);
  assert.equal(row?.installed, true);
}
async function closeClean() {
  // Match the normal app.quit/lifecycle and debugger detach sequence used by
  // test/agent-workspace.e2e.js. Leave unrelated Electron instances alone.
  const version = require('playwright-core/package.json').version;
  const impl = app._connection?.toImpl?.(app);
  const nodeWs = impl?._nodeConnection?._transport?._ws;
  const browserWs = impl?._browserContext?._browser?._connection?._transport?._ws;
  assert.equal(version, '1.62.1');
  assert.equal(typeof nodeWs?.terminate, 'function');
  assert.equal(typeof browserWs?.terminate, 'function');
  const lifecycle = path.join(owned,'quit.jsonl');
  await app.evaluate(({app}, file) => {
    const fs = process.getBuiltinModule('node:fs');
    const inspector = process.getBuiltinModule('node:inspector');
    const record = event => fs.appendFileSync(file, JSON.stringify({event,at:Date.now()}) + '\n');
    for (const event of ['before-quit','will-quit','quit']) app.on(event, () => record(event));
    setTimeout(() => { inspector.close(); record('inspector-closed'); app.quit(); },500);
    return true;
  }, lifecycle);
  nodeWs.terminate();
  const events = () => fs.existsSync(lifecycle)
    ? fs.readFileSync(lifecycle,'utf8').trim().split('\n').map(line => JSON.parse(line).event) : [];
  await until(() => events().includes('quit'), 40000);
  browserWs.terminate();
  await until(() => child.exitCode !== null || child.signalCode !== null, 22000);
  receipt.exit = {code:child.exitCode, signal:child.signalCode, lifecycle:events()};
  assert.equal(receipt.exit.code, 0);
  assert.equal(receipt.exit.signal, null);
  assert.deepEqual([...new Set(events())], ['inspector-closed','before-quit','will-quit','quit']);
  await app.close();
  app = null;
  pass('native app follows normal quit and exits 0');
}
async function launchPackaged(env) {
  // Avoid the source-launch harness's inspector handshake. Electron itself
  // selects the local debugging port; read only this child's reported port.
  child = spawn(binary,['--remote-debugging-address=127.0.0.1','--remote-debugging-port=0'],
    {cwd:entry,env,stdio:['ignore','pipe','pipe']});
  let address, launchError;
  child.once('error',error => { launchError = error; });
  child.stdout.on('data',data => fs.appendFileSync(path.join(owned,'app-stdout.log'),data));
  child.stderr.on('data',data => {
    fs.appendFileSync(path.join(owned,'app-stderr.log'),data);
    address ||= data.toString().match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\//)?.[1];
  });
  await until(() => {
    if (launchError) throw launchError;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Candidate stopped before its owned window opened');
    return address;
  },45000);
  browser = await chromium.connectOverCDP('http://127.0.0.1:'+address);
  return until(() => browser.contexts().flatMap(context => context.pages()).find(page => page.url().includes('/renderer/index.html')),25000);
}
async function closePackaged() {
  // Target the exact owned process ID, never the shared bundle ID or name.
  // A native menu shortcut follows the ordinary product shutdown path.
  execFileSync('/usr/bin/osascript',['-e',
    'tell application id "com.apple.systemevents" to set frontmost of first application process whose unix id is '+child.pid+' to true',
    '-e','tell application id "com.apple.systemevents" to if unix id of first application process whose frontmost is true is '+child.pid+' then keystroke "q" using command down'],{timeout:8000});
  await until(() => child.exitCode !== null || child.signalCode !== null,45000);
  receipt.exit = {code:child.exitCode,signal:child.signalCode};
  assert.deepEqual(receipt.exit,{code:0,signal:null});
  await browser.close();
  browser = null;
  pass('packaged App quits normally and exits 0');
}
async function run() {
  const env = {
    HOME:userHome, USERPROFILE:userHome, TMPDIR:tmp,
    XDG_CONFIG_HOME:path.join(userHome,'.config'), XDG_DATA_HOME:path.join(userHome,'.local/share'),
    XDG_CACHE_HOME:path.join(userHome,'.cache'), XDG_STATE_HOME:path.join(userHome,'.local/state'),
    PATH:[bin,'/usr/bin','/bin'].join(path.delimiter), LANG:'zh_CN.UTF-8',
    OPENBOT_USERDATA:userData, OPENBOT_CODEX_BIN:path.join(bin,'fake-codex'),
    OPENBOT_CODEX_APP_SERVER_BIN:path.join(bin,'fake-codex-appserver'),
    OPENBOT_STARTUP_SPLASH_DELAY_MS:'30000', ...(!packaged && process.env.NODE_PATH ? {NODE_PATH:process.env.NODE_PATH} : {})
  };
  let page;
  if (packaged) {
    page = await launchPackaged(env);
  } else {
    app = await _electron.launch({ executablePath:binary, args:[entry], cwd:entry, env, timeout:45000 });
    child = app.process();
    child.stdout?.on('data', data => fs.appendFileSync(path.join(owned,'app-stdout.log'), data));
    child.stderr?.on('data', data => fs.appendFileSync(path.join(owned,'app-stderr.log'), data));
    page = await app.firstWindow({timeout:18000});
  }
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  // A fresh packaged profile can initially present a welcome view with the
  // chat textarea hidden. This acceptance exercises the workspace, not chat.
  await page.waitForFunction(() => typeof window.grokbot?.executorVersionStatus === 'function' && !!document.querySelector('#btn-agents'));
  const info = await page.evaluate(() => window.grokbot.info());
  receipt.identity = packaged
    ? {userData:info.userData, appPath:page.url(), packaged:info.packaged, pid:child.pid, executable:binary}
    : await app.evaluate(({app}) => ({
      userData:app.getPath('userData'), appPath:app.getAppPath(), packaged:app.isPackaged, pid:process.pid, executable:process.execPath
    }));
  assert.equal(receipt.identity.userData, userData);
  assert.equal(info.packaged, packaged);
  receipt.identity.sourceSha256 = info.runtime.build.sourceSha256;
  if (packaged) assert.equal(receipt.identity.sourceSha256, require('../src/build-fingerprint').fingerprint().sourceSha256);
  let result = await page.evaluate(() => window.grokbot.executorVersionStatus());
  assert.equal(result.ok, true, JSON.stringify(result));
  checkedVersion(result.executors.find(row => row.id === 'agent:opencode'), expectedSystemVersion, 'system');
  checkedVersion(result.executors.find(row => row.id === 'agent:codex'), '0.998.0', 'explicit');
  checkedVersion(result.executors.find(row => row.id === 'agent:codex-appserver'), '0.999.0', 'explicit');
  assert.equal(result.executors.find(row => row.id === 'dsh')?.source, 'bundled');
  assert.equal(result.openCode.activeVersion, null);
  assert.equal(fs.existsSync(managedDir), false);
  assert.equal(JSON.stringify(result).includes(owned), false);
  pass('real IPC returns exact isolated versions and sources; startup made no install tree');

  await appAction(page, '#btn-agents');
  await page.locator('[data-aw-runtime-current]').filter({hasText:expectedSystemVersion}).waitFor();
  await appAction(page, '.aw-version-details summary');
  assert.equal(await page.locator('[data-aw-runtime-rows]').getByText('Codex App Server').count(), 1);
  const check = page.locator('[data-aw-runtime-check]');
  await until(async () => await check.getAttribute('aria-disabled') === 'false');
  await page.evaluate(() => {
    window.executorVersionEvents = 0;
    window.stopExecutorVersionTestEvents = window.grokbot.onExecutorVersionsChanged(() => { window.executorVersionEvents++; });
  });
  if (packaged) await check.evaluate(node => node.click());
  else await check.click();
  await until(async () => await page.evaluate(() => window.executorVersionEvents > 0));
  await until(async () => await check.getAttribute('aria-disabled') === 'false');
  result = await page.evaluate(() => {
    window.stopExecutorVersionTestEvents();
    return window.grokbot.executorVersionStatus();
  });
  assert.equal(result.ok, true);
  assert.equal(result.openCode.activeVersion, null);
  assert.equal(fs.existsSync(managedDir), false);
  const update = page.locator('[data-aw-runtime-update]');
  const rollback = page.locator('[data-aw-runtime-rollback]');
  assert.equal(await update.isVisible(), Boolean(updateFixture));
  assert.equal(await rollback.isVisible(), false);
  assert.deepEqual(errors, []);
  receipt.check = result.openCode;
  assert.equal(receipt.check.checkFailed, false, 'official npm release metadata check should complete');
  await page.screenshot({path:path.join(owned,'workspace-native.png')});
  const heading = page.locator('.aw-version-details summary');
  await heading.focus();
  await page.keyboard.press('End');
  const body = page.locator('.aw-body');
  await until(() => body.evaluate(node => node.scrollTop > 0 && node.scrollTop + node.clientHeight >= node.scrollHeight - 2));
  const bottom = page.locator('#aw-agent-list details').last();
  assert.equal(await bottom.evaluate(node => node.getBoundingClientRect().top < node.closest('.aw-body').getBoundingClientRect().bottom), true);
  pass('keyboard End reaches the original workspace content below versions');
  if (updateFixture) {
    const offered = result.openCode.availableVersion;
    assert.match(offered, /^2\.\d+\.\d+$/);
    const systemStat = fs.statSync(systemExecutable);
    if (packaged) await update.evaluate(node => node.click());
    else await update.click();
    await rollback.waitFor({timeout:250000});
    const installed = await page.evaluate(() => window.grokbot.executorVersionStatus());
    assert.equal(installed.openCode.activeVersion, offered);
    checkedVersion(installed.executors.find(row => row.id === 'agent:opencode'), offered, 'managed');
    assert.equal(installed.openCode.previousVersion, expectedSystemVersion);
    assert.equal(fs.existsSync(path.join(managedDir,'versions',offered,'receipt.json')), true);
    await page.screenshot({path:path.join(owned,'workspace-updated.png')});
    if (packaged) await rollback.evaluate(node => node.click());
    else await rollback.click();
    await rollback.waitFor({state:'hidden'});
    const restored = await page.evaluate(() => window.grokbot.executorVersionStatus());
    assert.equal(restored.openCode.activeVersion, null);
    checkedVersion(restored.executors.find(row => row.id === 'agent:opencode'), expectedSystemVersion, 'system');
    assert.equal(fs.existsSync(path.join(managedDir,'versions',offered,'receipt.json')), true);
    const systemAfter = fs.statSync(systemExecutable);
    assert.deepEqual([systemAfter.ino,systemAfter.mtimeMs,systemAfter.size],[systemStat.ino,systemStat.mtimeMs,systemStat.size]);
    receipt.updated = installed.openCode; receipt.restored = restored.openCode;
    pass('real user click downloaded and activated official OpenCode; second click restored the untouched system version');
  } else {
    assert.equal(result.openCode.availableVersion, null);
    pass('native workspace status and check button use real IPC; no install or rollback was invoked');
  }
  await page.keyboard.press('Escape');
  await page.locator('#agent-mask').waitFor({state:'hidden'});
  if (packaged) await closePackaged(); else await closeClean();
}

run().then(() => { receipt.ok = true; }, error => {
  receipt.error = String(error.stack || error);
  process.exitCode = 1;
}).finally(async () => {
  if (app) {
    // Fallback is test-fixture cleanup only; it is never reported as graceful.
    await app.close().catch(error => { receipt.cleanupError = String(error.message); });
  }
  if (browser) await browser.close().catch(() => {});
  if (packaged && child && child.exitCode === null && child.signalCode === null) {
    // Test-owned fallback only and never counted as graceful quit.
    child.kill('SIGTERM');
    receipt.cleanupSignal = 'SIGTERM';
  }
  fs.writeFileSync(path.join(owned,'receipt.json'),JSON.stringify(receipt,null,2)+'\n');
  console.log(JSON.stringify(receipt,null,2));
});
