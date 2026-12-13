'use strict';

// Real renderer headless Chromium E2E test for macOS System Permission UI
// across Settings, Health Center, App RPA, Computer Capabilities, and Desktop Pet.
// Uses 100% in-memory stubs — never runs tccutil or launches real system prompts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');

const root = path.resolve(__dirname, '..');
const checks = [];
function record(name, ok) {
  assert.ok(ok, name);
  checks.push(name);
  console.log('PASS ' + name);
}

function chromiumPath() {
  const candidates = [
    process.env.OPENBOT_TEST_CHROMIUM,
    '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('No headless Chromium executable found.');
  return found;
}

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

(async () => {
  const browser = await chromium.launch({
    executablePath: chromiumPath(),
    headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-background-networking'],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1360, height: 880 },
      colorScheme: 'light',
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    await page.route(/^https?:/, (route) => route.abort());

    const errors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push('console: ' + msg.text());
    });

    await page.addInitScript(() => {
      const fx = {
        permListeners: [],
        guideCalls: [],
        repairCalls: [],
        relaunchCalls: 0,
        permSnapshot: {
          ok: true,
          supported: true,
          bundleId: 'app.openbot.desktop',
          allCoreGranted: false,
          screenCaptureNeedsRestart: true,
          items: [
            { id: 'accessibility', granted: true, needsRestart: false },
            { id: 'post_event', granted: true, needsRestart: false },
            { id: 'screen_capture', granted: false, needsRestart: true },
            { id: 'microphone', granted: true, needsRestart: false },
          ],
        },
        compSnapshot: {
          version: 1,
          target: { kind: 'local', id: 'local', name: 'This device', verified: true },
          executor: { kind: 'cli', id: 'codex', name: 'Codex fixture' },
          nativeBrowserSupported: true,
          permissionMode: 'tools',
          nativeMacSupported: true,
          nativeMacPermissionMode: 'tools',
          macComputer: {
            state: 'unknown',
            code: 'MAC_PERMISSION_DENIED',
            reason: 'macOS permissions required.',
            reasonZh: '需要先授予 macOS 系统权限。',
            enabled: true,
          },
          nativeCuaSupported: true,
          nativeCuaPermissionMode: 'tools',
          cuaComputer: {
            state: 'unknown',
            code: 'CUA_PERMISSION_UNCHECKED',
            reason: 'Checked when used.',
            reasonZh: '执行时核查权限。',
            enabled: true,
            driverVersion: '0.38.0',
          },
          browserDom: { state: 'ready', reason: 'Ready', reasonZh: '可用' },
          browserVisual: { state: 'ready', reason: 'Ready', reasonZh: '可用' },
          nativeDesktop: { state: 'unknown', code: 'CUA_PERMISSION_UNCHECKED', reason: 'Check perms', reasonZh: '需权限' },
          remoteDesktop: { state: 'unsupported', code: 'NONE', reason: 'None', reasonZh: '不支持' },
        },
      };
      fx.emitPermUpdate = (next) => {
        fx.permSnapshot = structuredClone(next);
        fx.permListeners.slice().forEach((cb) => cb(structuredClone(fx.permSnapshot)));
      };
      window.__permFx = fx;

      let storedBridge;
      Object.defineProperty(window, 'grokbot', {
        configurable: true,
        get() { return storedBridge; },
        set(nextBridge) {
          storedBridge = nextBridge;
          if (!storedBridge || typeof storedBridge !== 'object') return;
          Object.assign(storedBridge, {
            hasNativePermissionGuide: true,
            getSystemPermissions: async () => structuredClone(fx.permSnapshot),
            openSystemPermissionGuide: async (req) => {
              fx.guideCalls.push(req);
              return { ok: true, started: true, service: req.service };
            },
            closeSystemPermissionGuide: async () => ({ ok: true }),
            repairSystemPermissions: async (req) => {
              fx.repairCalls.push(req);
              return { ok: true, reset: req.services, requested: req.services };
            },
            relaunchForPermissions: async () => {
              fx.relaunchCalls += 1;
              return { ok: true, relaunching: true };
            },
            onSystemPermissionsChanged: (cb) => {
              if (typeof cb === 'function') fx.permListeners.push(cb);
              return () => {
                const idx = fx.permListeners.indexOf(cb);
                if (idx >= 0) fx.permListeners.splice(idx, 1);
              };
            },
            botHealthSnapshot: async () => ({ ok: true, rows: [], at: Date.now() }),
            botHealthHistory: async () => ({ ok: true, records: [] }),
            botHealthProviders: async () => ({ ok: true, providers: [] }),
            botHealthHarness: async () => ({ ok: true, harnesses: [] }),
            botHealthSchedulerState: async () => ({ ok: true, enabled: false, intervalMinutes: 60 }),
            officeAvailability: async () => ({ ok: true, installed: false }),
            appRpaAction: async (req) => {
              if (req && req.action === 'bot-summary') return { ok: true, bindings: [] };
              if (req && req.action === 'list-apps') {
                return { ok: true, apps: [], localAgents: [], axPermission: true, postEventPermission: true, screenPermission: false };
              }
              return { ok: true };
            },
            computerCapabilities: async () => structuredClone(fx.compSnapshot),
          });
        },
      });
    });

    await seed(page, { root, errors });

    // 1. Settings -> General -> macOS System Permissions (Light + Dark)
    await page.click('#btn-settings');
    await page.locator('#set-mask').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelectorAll('#set-system-permissions-root .ob-sysperm-row').length === 4);

    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(100);
      const inspect = await page.evaluate((emojiPattern) => {
        const rootEl = document.getElementById('set-system-permissions-section');
        const rows = Array.from(rootEl.querySelectorAll('.ob-sysperm-row')).map((r) => r.dataset.permissionId);
        const nodes = rootEl.querySelectorAll('.ob-sysperm-name, .ob-sysperm-desc, .ob-sysperm-pill, .ob-sysperm-btn, .ob-sysperm-bundle, .ob-sysperm-restart-text');
        const minFontSize = Array.from(nodes).reduce((min, node) => {
          const fsPx = parseFloat(getComputedStyle(node).fontSize || '0');
          return fsPx > 0 ? Math.min(min, fsPx) : min;
        }, 99);
        const bg = getComputedStyle(document.querySelector('#set-mask .settings-modal')).backgroundColor;
        const fg = getComputedStyle(rootEl.querySelector('.ob-sysperm-name')).color;
        const hasEmoji = new RegExp(emojiPattern, 'u').test(rootEl.textContent || '');
        const hasRestartBar = Boolean(rootEl.querySelector('.ob-sysperm-restart-bar'));
        return { rows, minFontSize, bg, fg, hasEmoji, hasRestartBar };
      }, EMOJI_RE.source);

      record(
        'Settings permissions panel renders 4 rows, >=11px fonts, zero emojis, restart bar in ' + scheme + ' theme',
        JSON.stringify(inspect.rows) === JSON.stringify(['accessibility', 'post_event', 'screen_capture', 'microphone']) &&
          inspect.minFontSize >= 11 &&
          !inspect.hasEmoji &&
          inspect.hasRestartBar &&
          inspect.bg !== inspect.fg
      );
    }
    await page.emulateMedia({ colorScheme: 'light' });

    // Click Authorize for screen_capture
    await page.click('#set-system-permissions-root [data-permission-action="grant"][data-permission-id="screen_capture"]');
    await page.waitForFunction(() => window.__permFx.guideCalls.length === 1);
    const firstGuide = await page.evaluate(() => window.__permFx.guideCalls[0]);
    record(
      'Settings Authorize button invokes native guide for screen_capture',
      firstGuide && firstGuide.service === 'screen_capture' && firstGuide.requestRegistration === true
    );

    // Two-step confirmation for Re-register on screen_capture
    const repairSelector = '#set-system-permissions-root [data-permission-action="repair"][data-permission-id="screen_capture"]';
    await page.click(repairSelector);
    const armedState = await page.evaluate((sel) => {
      const btn = document.querySelector(sel);
      return {
        armed: btn.classList.contains('is-armed'),
        text: btn.textContent,
        repairCalls: window.__permFx.repairCalls.length,
      };
    }, repairSelector);
    record(
      'First click on Re-register arms warning state without resetting TCC',
      armedState.armed === true && armedState.repairCalls === 0
    );

    await page.click(repairSelector);
    await page.waitForFunction(() => window.__permFx.repairCalls.length === 1);
    const repairCall = await page.evaluate(() => window.__permFx.repairCalls[0]);
    record(
      'Second click on Re-register targets ONLY screen_capture with confirm=true',
      JSON.stringify(repairCall.services) === JSON.stringify(['screen_capture']) && repairCall.confirm === true
    );

    // Live broadcast update flips Settings summary badge & removes restart bar
    await page.evaluate(() => {
      window.__permFx.emitPermUpdate({
        ok: true,
        supported: true,
        bundleId: 'app.openbot.desktop',
        allCoreGranted: true,
        screenCaptureNeedsRestart: false,
        items: [
          { id: 'accessibility', granted: true, needsRestart: false },
          { id: 'post_event', granted: true, needsRestart: false },
          { id: 'screen_capture', granted: true, needsRestart: false },
          { id: 'microphone', granted: true, needsRestart: false },
        ],
      });
    });
    await page.waitForFunction(() => !document.querySelector('#set-system-permissions-root .ob-sysperm-restart-bar'));
    record(
      'Live permission broadcast updates Settings summary badge to ready',
      (await page.locator('#set-system-permissions-root .ob-sysperm-head .ob-sysperm-pill.is-ok').count()) === 1
    );

    await page.click('#set-close');
    await page.locator('#set-mask').waitFor({ state: 'hidden' });

    // Restore missing accessibility + screen_capture for banner tests
    await page.evaluate(() => {
      window.__permFx.emitPermUpdate({
        ok: true,
        supported: true,
        bundleId: 'app.openbot.desktop',
        allCoreGranted: false,
        screenCaptureNeedsRestart: false,
        items: [
          { id: 'accessibility', granted: false, needsRestart: false },
          { id: 'post_event', granted: false, needsRestart: false },
          { id: 'screen_capture', granted: false, needsRestart: false },
          { id: 'microphone', granted: true, needsRestart: false },
        ],
      });
    });

    // 2. Health Center compact banner
    await page.click('#btn-rail-health');
    await page.waitForSelector('#ob-health-sysperm .ob-sysperm-banner.is-attention');
    record(
      'Health Center displays live missing permission banner',
      (await page.locator('#ob-health-sysperm .ob-sysperm-pill.is-missing').count()) >= 3
    );
    await page.keyboard.press('Escape');

    // 3. App RPA compact banner (including live hide when visible and all granted)
    if (!await page.locator('#bot-right-pane').isVisible()) {
      await page.click('#btn-workspace-associations');
    }
    await page.click('#bot-pane-tab-profile');
    await page.evaluate(() => {
      const btn = document.getElementById('cfg-open-app-rpa');
      if (btn && window.OpenBotInspector && typeof window.OpenBotInspector.reveal === 'function') {
        window.OpenBotInspector.reveal(btn);
      }
    });
    await page.click('#cfg-open-app-rpa');
    await page.waitForSelector('#bot-app-rpa-panel .app-rpa-sysperm .ob-sysperm-banner.is-attention');
    record(
      'App RPA panel displays compact missing permission banner with repair button',
      (await page.locator('#bot-app-rpa-panel .app-rpa-sysperm [data-permission-action="repair"]').count()) >= 1
    );
    await page.evaluate(() => {
      window.__permFx.emitPermUpdate({
        ok: true,
        supported: true,
        bundleId: 'app.openbot.desktop',
        allCoreGranted: true,
        screenCaptureNeedsRestart: false,
        items: [
          { id: 'accessibility', granted: true, needsRestart: false },
          { id: 'post_event', granted: true, needsRestart: false },
          { id: 'screen_capture', granted: true, needsRestart: false },
          { id: 'microphone', granted: true, needsRestart: false },
        ],
      });
    });
    await page.waitForFunction(() => !document.querySelector('#bot-app-rpa-panel .app-rpa-sysperm .ob-sysperm-banner'));
    record('Live permission broadcast automatically clears App RPA banner while visible', true);

    // Switch back to missing permissions for Mac Computer Capabilities test
    await page.evaluate(() => {
      window.__permFx.emitPermUpdate({
        ok: true,
        supported: true,
        bundleId: 'app.openbot.desktop',
        allCoreGranted: false,
        screenCaptureNeedsRestart: false,
        items: [
          { id: 'accessibility', granted: false, needsRestart: false },
          { id: 'post_event', granted: false, needsRestart: false },
          { id: 'screen_capture', granted: false, needsRestart: false },
          { id: 'microphone', granted: true, needsRestart: false },
        ],
      });
    });

    // 4. Mac Computer Capabilities banner
    await page.click('#bot-pane-tab-profile');
    await page.evaluate(() => {
      const sec = document.getElementById('native-computer-section');
      if (sec && window.OpenBotInspector && typeof window.OpenBotInspector.reveal === 'function') {
        window.OpenBotInspector.reveal(sec);
      }
    });
    await page.waitForSelector('#inspector-tools #computer-capabilities .ob-compcap-sysperm .ob-sysperm-banner.is-attention');
    record(
      'Computer Capabilities panel displays live permission banner when denied',
      (await page.locator('#inspector-tools #computer-capabilities .ob-compcap-sysperm .ob-sysperm-btn.primary').count()) >= 1
    );

    // Broadcast all granted -> Computer Capabilities banner hides automatically
    await page.evaluate(() => {
      window.__permFx.emitPermUpdate({
        ok: true,
        supported: true,
        bundleId: 'app.openbot.desktop',
        allCoreGranted: true,
        screenCaptureNeedsRestart: false,
        items: [
          { id: 'accessibility', granted: true, needsRestart: false },
          { id: 'post_event', granted: true, needsRestart: false },
          { id: 'screen_capture', granted: true, needsRestart: false },
          { id: 'microphone', granted: true, needsRestart: false },
        ],
      });
    });
    await page.waitForFunction(() => !document.querySelector('#inspector-tools #computer-capabilities .ob-compcap-sysperm .ob-sysperm-banner'));
    record('Live permission broadcast automatically clears Computer Capabilities banner', true);

    // 5. Desktop Pet External Meeting grant button
    const petPage = await context.newPage();
    petPage.on('pageerror', (err) => errors.push('pet pageerror: ' + err.message));
    await petPage.addInitScript(() => {
      const petState = {
        slot: 'primary',
        presence: 'idle',
        expanded: true,
        dock: 'right',
        bot: { id: 'pet_0', name: '门门', avatar: 'peek', color: '#5b8cff' },
        meeting: { panelOpen: true, active: false },
      };
      const fx = {
        screenPermission: false,
        guideCalls: [],
        permListeners: [],
      };
      window.__petFx = fx;
      window.openbotPet = {
        state: async () => structuredClone(petState),
        open: async () => ({ ok: true }),
        hide: async () => ({ ok: true }),
        recallAll: async () => ({ ok: true }),
        dock: async () => ({ ok: true }),
        expand: async () => ({ ok: true }),
        move: async () => ({ ok: true }),
        attention: async () => ({ ok: true }),
        feedFile: async () => ({ ok: true }),
        triggerChase: async () => ({ ok: true }),
        meetingPanel: async () => ({ ok: true, meeting: petState.meeting }),
        meetingTargets: async () => ({
          ok: true,
          bots: [{ id: 'pet_0', name: '门门' }],
          apps: [{ pid: 1001, name: 'TencentMeeting', bundleId: 'com.tencent.meeting' }],
          outputDevices: [{ uid: 'dev_1', name: 'WeMeet Audio Device', isVirtual: true }],
          screenPermission: fx.screenPermission,
        }),
        meetingStart: async () => ({ ok: true }),
        meetingStop: async () => ({ ok: true }),
        meetingMode: async () => ({ ok: true }),
        meetingAskCue: async () => ({ ok: true }),
        meetingShareLink: async () => ({ ok: true }),
        meetingLiveDemo: async () => ({ ok: true }),
        meetingStopTakeover: async () => ({ ok: true }),
        meetingSwitchBot: async () => ({ ok: true }),
        meetingQuickAttach: async () => ({ ok: true }),
        meetingPlaybookDemo: async () => ({ ok: true }),
        meetingVoiceCall: async () => ({ ok: true }),
        meetingCloud: async () => ({ ok: true }),
        openPermissionGuide: async (service) => {
          fx.guideCalls.push(service);
          return { ok: true };
        },
        onSystemPermissionsChanged: (cb) => {
          fx.permListeners.push(cb);
          return () => {};
        },
        onUpdate: () => () => {},
      };
    });
    const petUrl = pathToFileURL(path.join(root, 'renderer/desktop-pet.html'));
    petUrl.searchParams.set('uiLanguage', 'zh-CN');
    await petPage.goto(petUrl.href);
    await petPage.waitForSelector('#pet-meeting-grant-screen:not([hidden])');
    await petPage.click('#pet-meeting-grant-screen');
    await petPage.waitForFunction(() => window.__petFx.guideCalls.length === 1);
    record(
      'Desktop Pet meeting panel shows grant button when missing and triggers native permission guide',
      (await petPage.evaluate(() => window.__petFx.guideCalls[0])) === 'screen_capture'
    );

    await petPage.evaluate(() => {
      window.__petFx.screenPermission = true;
      window.__petFx.permListeners.forEach((cb) => cb({
        ok: true,
        items: [{ id: 'screen_capture', granted: true }],
      }));
    });
    await petPage.waitForFunction(() => document.getElementById('pet-meeting-grant-screen').hidden === true);
    record('Desktop Pet grant button hides once screen_capture becomes granted', true);

    record('Zero uncaught page/console errors across all 6 UI touchpoints', errors.length === 0);
    console.log('ALL SYSTEM PERMISSIONS UI E2E CHECKS PASSED: ' + checks.length);
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
