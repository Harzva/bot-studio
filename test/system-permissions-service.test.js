'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const path = require('node:path');
const {
  DEFAULT_BUNDLE_ID,
  paneUrlFor,
  createSystemPermissionsService,
} = require('../src/system-permissions-service');

function createHarness(overrides = {}) {
  const tccCalls = [];
  const helperCalls = [];
  const spawnedCards = [];
  const openExternalCalls = [];
  const sleepCalls = [];
  const changedEvents = [];

  let tccExitCode = 0;
  let tccStderr = '';
  let probeSnapshot = { accessibility: false, postEvent: false, screenCapture: false };
  let requestAccessibilityTrusted = false;
  let mediaStatuses = { microphone: 'not-determined', screen: 'denied' };
  let helperExists = true;
  let installedPaths = new Set(['/Users/tester/Applications/Bot Studio.app']);

  const execFile = (bin, args, _opts, cb) => {
    if (bin.includes('tccutil')) {
      tccCalls.push({ bin, args: [...args] });
      if (tccExitCode !== 0) {
        const err = Object.assign(new Error('tccutil failed'), { code: tccExitCode });
        cb(err, '', tccStderr || 'tccutil: denied');
      } else {
        cb(null, '', '');
      }
      return;
    }
    const payload = JSON.parse(args[0]);
    helperCalls.push(payload);
    if (payload.mode === 'permissions_status') {
      cb(null, JSON.stringify({ ok: true, ...probeSnapshot }) + '\n', '');
      return;
    }
    if (payload.mode === 'request_permissions') {
      cb(null, JSON.stringify({
        ok: true,
        only: payload.only,
        accessibility: requestAccessibilityTrusted,
        postEvent: requestAccessibilityTrusted,
        screenCapture: false,
        prompted: {
          accessibility: payload.only === 'accessibility' || payload.only === 'all',
          postEvent: payload.only === 'accessibility' || payload.only === 'post_event' || payload.only === 'all',
          screenCapture: payload.only === 'screen_capture' || payload.only === 'all',
        },
        openedSystemSettings: Boolean(payload.openSettings),
      }) + '\n', '');
      return;
    }
    cb(new Error('unexpected helper mode'), '', '');
  };

  const spawn = (bin, args) => {
    const payload = JSON.parse(args[0]);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killedWith = null;
    child.kill = sig => {
      child.killedWith = sig;
      child.emit('exit', 0);
    };
    spawnedCards.push({ bin, payload, child });
    return child;
  };

  const svc = createSystemPermissionsService({
    platform: 'darwin',
    execPath: '/Users/tester/Applications/Bot Studio.app/Contents/MacOS/Bot Studio',
    isPackaged: true,
    helperPath: '/mock/app-rpa-helper',
    tccutilPath: '/mock/tccutil-stub',
    fs: {
      existsSync: p => {
        if (p === '/mock/app-rpa-helper') return helperExists;
        return installedPaths.has(p);
      },
    },
    execFile,
    spawn,
    systemPreferences: {
      getMediaAccessStatus: kind => mediaStatuses[kind] || 'unknown',
      askForMediaAccess: async () => {
        mediaStatuses.microphone = 'granted';
        return true;
      },
    },
    openExternal: async url => {
      openExternalCalls.push(url);
      return true;
    },
    sleep: async ms => {
      sleepCalls.push(ms);
    },
    homeDir: '/Users/tester',
    env: {},
    onChanged: status => changedEvents.push(status),
    promptGapMs: 2500,
    chainDelayMs: 50,
    ...overrides,
  });

  return {
    svc,
    tccCalls,
    helperCalls,
    spawnedCards,
    openExternalCalls,
    sleepCalls,
    changedEvents,
    setTccFailure: (code, msg) => { tccExitCode = code; tccStderr = msg; },
    setProbe: next => { probeSnapshot = { ...probeSnapshot, ...next }; },
    setRequestAxTrusted: v => { requestAccessibilityTrusted = v; },
    setMediaStatuses: next => { mediaStatuses = { ...mediaStatuses, ...next }; },
    setHelperExists: v => { helperExists = v; },
    setInstalledPaths: set => { installedPaths = set; },
  };
}

test('getStatus probes freshly via helper and detects screenCaptureNeedsRestart', async () => {
  const h = createHarness();
  let status = await h.svc.getStatus();
  assert.equal(status.ok, true);
  assert.equal(status.supported, true);
  assert.equal(status.bundleId, DEFAULT_BUNDLE_ID);
  assert.equal(status.allCoreGranted, false);
  assert.equal(status.screenCaptureNeedsRestart, false);
  assert.deepEqual(h.helperCalls.map(c => c.mode), ['permissions_status']);

  // Simulate user flipping Screen Recording on while Electron main process still sees denied.
  h.setProbe({ accessibility: true, postEvent: true, screenCapture: true });
  status = await h.svc.getStatus();
  assert.equal(status.allCoreGranted, true);
  assert.equal(status.screenCaptureNeedsRestart, true);
  const scItem = status.items.find(i => i.id === 'screen_capture');
  assert.equal(scItem.granted, true);
  assert.equal(scItem.needsRestart, true);
  assert.equal(h.helperCalls.length, 2);
});

test('non-darwin returns supported=false cleanly without running helper', async () => {
  const h = createHarness({ platform: 'linux' });
  const status = await h.svc.getStatus();
  assert.equal(status.ok, true);
  assert.equal(status.supported, false);
  assert.equal(status.allCoreGranted, true);
  assert.equal(h.helperCalls.length, 0);
});

test('repairPermissions requires confirm=true and validates unknown services before touching tccutil', async () => {
  const h = createHarness();
  await assert.rejects(
    () => h.svc.repairPermissions({ services: ['screen_capture'], confirm: false }),
    err => err.code === 'PERMISSION_REPAIR_CONFIRM_REQUIRED'
  );
  await assert.rejects(
    () => h.svc.repairPermissions({ services: ['camera'], confirm: true }),
    err => err.code === 'INVALID_PERMISSION_SERVICE'
  );
  await assert.rejects(
    () => h.svc.repairPermissions({ services: ['constructor'], confirm: true }),
    err => err.code === 'INVALID_PERMISSION_SERVICE'
  );
  await assert.rejects(
    () => h.svc.repairPermissions({ services: [], confirm: true }),
    err => err.code === 'INVALID_PERMISSION_SERVICE'
  );
  assert.equal(h.tccCalls.length, 0);
  assert.equal(h.helperCalls.length, 0);
});

test('repairPermissions isolates per-item reset for screen_capture, accessibility, and post_event', async () => {
  const h1 = createHarness();
  const resSc = await h1.svc.repairPermissions({
    services: ['screen_capture'],
    confirm: true,
    openGuideAfter: false,
  });
  assert.equal(resSc.ok, true);
  assert.deepEqual(h1.tccCalls.map(c => c.args), [['reset', 'ScreenCapture', DEFAULT_BUNDLE_ID]]);
  assert.deepEqual(h1.helperCalls.filter(c => c.mode === 'request_permissions').map(c => c.only), ['screen_capture']);

  const h2 = createHarness();
  const resAx = await h2.svc.repairPermissions({
    services: ['accessibility'],
    confirm: true,
    openGuideAfter: false,
  });
  assert.equal(resAx.ok, true);
  assert.deepEqual(h2.tccCalls.map(c => c.args), [['reset', 'Accessibility', DEFAULT_BUNDLE_ID]]);
  assert.deepEqual(h2.helperCalls.filter(c => c.mode === 'request_permissions').map(c => c.only), ['accessibility']);

  const h3 = createHarness();
  const resPost = await h3.svc.repairPermissions({
    services: ['post_event'],
    confirm: true,
    openGuideAfter: false,
  });
  assert.equal(resPost.ok, true);
  assert.deepEqual(h3.tccCalls.map(c => c.args), [['reset', 'Accessibility', DEFAULT_BUNDLE_ID]]);
  assert.deepEqual(h3.helperCalls.filter(c => c.mode === 'request_permissions').map(c => c.only), ['post_event']);
});

test('repairPermissions and requestRegistration enforce 2.5s gap between AX and ScreenCapture prompts', async () => {
  const h1 = createHarness();
  h1.setRequestAxTrusted(false);
  await h1.svc.repairPermissions({
    services: ['accessibility', 'screen_capture'],
    confirm: true,
    openGuideAfter: false,
  });
  assert.deepEqual(h1.sleepCalls, [2500]);
  assert.deepEqual(
    h1.helperCalls.filter(c => c.mode === 'request_permissions').map(c => c.only),
    ['accessibility', 'screen_capture']
  );

  const h2 = createHarness();
  h2.setRequestAxTrusted(false);
  await h2.svc.requestRegistration({ only: 'all' });
  assert.deepEqual(h2.sleepCalls, [2500]);
  assert.equal(h2.tccCalls.length, 0, 'requestRegistration must never run tccutil');
});

test('repairPermissions surfaces tccutil failures honestly without launching guide', async () => {
  const h = createHarness();
  h.setTccFailure(1, 'tccutil: permission denied');
  const res = await h.svc.repairPermissions({
    services: ['screen_capture'],
    confirm: true,
    openGuideAfter: true,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reset[0].returncode, 1);
  assert.match(res.reset[0].output, /permission denied/);
  assert.equal(h.spawnedCards.length, 0);
});

test('resolveTargetApp handles AppTranslocation and Electron dev host cleanly', () => {
  const translocated = createHarness({
    execPath: '/private/var/folders/xx/AppTranslocation/ABC/d/Bot Studio.app/Contents/MacOS/Bot Studio',
    isPackaged: true,
  });
  const t1 = translocated.svc.resolveTargetApp();
  assert.equal(t1.isTranslocated, true);
  assert.equal(t1.appPath, '/Users/tester/Applications/Bot Studio.app');

  const electronDev = createHarness({
    execPath: path.join('/tmp/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
    isPackaged: false,
  });
  const t2 = electronDev.svc.resolveTargetApp();
  assert.equal(t2.appPath, '/Users/tester/Applications/Bot Studio.app');
});

test('openGuide launches permission_card, chains next missing service on grant, and falls back when helper missing', async () => {
  const h = createHarness();
  h.setProbe({ accessibility: false, postEvent: false, screenCapture: false });
  const startPromise = h.svc.openGuide({ service: 'accessibility', chainNext: true, lang: 'zh-CN' });
  assert.equal(h.spawnedCards.length, 1);
  assert.equal(h.spawnedCards[0].payload.mode, 'permission_card');
  assert.equal(h.spawnedCards[0].payload.service, 'accessibility');

  h.spawnedCards[0].child.stdout.emit('data', Buffer.from(JSON.stringify({ event: 'shown', service: 'accessibility' }) + '\n'));
  const opened = await startPromise;
  assert.equal(opened.ok, true);
  assert.equal(opened.launched, true);

  // Now simulate AX granted while ScreenCapture is still missing.
  h.setProbe({ accessibility: true, postEvent: true, screenCapture: false });
  h.spawnedCards[0].child.stdout.emit('data', Buffer.from(JSON.stringify({ event: 'granted', service: 'accessibility' }) + '\n'));

  // Wait briefly for chainDelayMs (50ms) and async status refresh.
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(h.spawnedCards.length, 2);
  assert.equal(h.spawnedCards[1].payload.service, 'screen_capture');
  assert.ok(h.changedEvents.length >= 1);

  h.svc.closeGuide();

  // Fallback when helper binary does not exist.
  const hMissing = createHarness();
  hMissing.setHelperExists(false);
  const fb = await hMissing.svc.openGuide({ service: 'screen_capture' });
  assert.equal(fb.ok, true);
  assert.equal(fb.fallbackOpened, true);
  assert.deepEqual(hMissing.openExternalCalls, [paneUrlFor('screen_capture')]);
});
