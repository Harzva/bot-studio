'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  paneUrlFor,
  isInNativeShell,
  requestPermissionThenOpen,
  createTwoStepRepairController,
} = require('../renderer/openbot-system-permissions');

test('paneUrlFor maps exact macOS Privacy subpanes and never uses Privacy_ScreenRecording', () => {
  const axUrl = paneUrlFor('accessibility');
  const postUrl = paneUrlFor('post_event');
  const scUrl = paneUrlFor('screen_capture');
  const micUrl = paneUrlFor('microphone');

  assert.equal(axUrl, 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
  assert.equal(postUrl, 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
  assert.equal(scUrl, 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  assert.equal(micUrl, 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone');
  assert(!scUrl.includes('Privacy_ScreenRecording'));
});

test('requestPermissionThenOpen uses native shell without fallback URL when inside desktop shell', async () => {
  const guideCalls = [];
  const fallbackUrls = [];
  const bridge = {
    hasNativePermissionGuide: true,
    openSystemPermissionGuide: async req => {
      guideCalls.push(req);
      return { ok: true, launched: true };
    },
  };

  assert.equal(isInNativeShell(bridge), true);
  const res = await requestPermissionThenOpen({
    itemId: 'screen_capture',
    chainNext: true,
    bridge,
    openFallbackUrl: url => fallbackUrls.push(url),
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, 'native');
  assert.deepEqual(guideCalls, [{
    service: 'screen_capture',
    chainNext: true,
    requestRegistration: true,
  }]);
  assert.deepEqual(fallbackUrls, []);
});

test('requestPermissionThenOpen falls back to exact deep link in browser or when native bridge fails', async () => {
  const browserUrls = [];
  assert.equal(isInNativeShell(null), false);
  const browserRes = await requestPermissionThenOpen({
    itemId: 'accessibility',
    bridge: null,
    openFallbackUrl: url => browserUrls.push(url),
  });
  assert.equal(browserRes.ok, true);
  assert.equal(browserRes.mode, 'fallback');
  assert.deepEqual(browserUrls, ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility']);

  const failedBridgeUrls = [];
  const failingBridge = {
    hasNativePermissionGuide: true,
    openSystemPermissionGuide: async () => {
      throw new Error('IPC disconnected');
    },
  };
  const failRes = await requestPermissionThenOpen({
    itemId: 'screen_capture',
    bridge: failingBridge,
    openFallbackUrl: url => failedBridgeUrls.push(url),
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.mode, 'fallback');
  assert.deepEqual(failedBridgeUrls, ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture']);
});

test('createTwoStepRepairController arms single item, auto-disarms, and executes only on second click', async () => {
  const repairs = [];
  const states = [];
  const scheduled = [];
  let timerSeq = 0;

  const ctrl = createTwoStepRepairController({
    disarmMs: 8000,
    onRepair: async itemId => { repairs.push(itemId); },
    onStateChange: armed => states.push(armed),
    setTimer: (fn, ms) => {
      const entry = { id: ++timerSeq, fn, ms, cleared: false };
      scheduled.push(entry);
      return entry;
    },
    clearTimer: entry => {
      if (entry) entry.cleared = true;
    },
  });

  // First click arms only screen_capture and does not repair yet.
  const first = ctrl.click('screen_capture');
  assert.equal(first.armed, true);
  assert.equal(first.executed, false);
  assert.equal(ctrl.isArmed('screen_capture'), true);
  assert.equal(ctrl.isArmed('accessibility'), false);
  assert.deepEqual(repairs, []);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 8000);

  // Timeout auto-disarms.
  scheduled[0].fn();
  assert.equal(ctrl.isArmed('screen_capture'), false);
  assert.deepEqual(repairs, []);

  // Re-arm and switch to accessibility: only accessibility becomes armed.
  ctrl.click('screen_capture');
  ctrl.click('accessibility');
  assert.equal(ctrl.isArmed('screen_capture'), false);
  assert.equal(ctrl.isArmed('accessibility'), true);
  assert.deepEqual(repairs, []);

  // Second click on accessibility executes repair for accessibility only.
  const second = ctrl.click('accessibility');
  assert.equal(second.armed, false);
  assert.equal(second.executed, true);
  await second.promise;
  assert.deepEqual(repairs, ['accessibility']);
  assert.equal(ctrl.armedItem(), null);
  assert.ok(states.includes('screen_capture'));
  assert.ok(states.includes('accessibility'));
  assert.equal(states.at(-1), null);
});
