'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

const DEFAULT_BUNDLE_ID = 'app.openbot.desktop';
const DEFAULT_TCCUTIL_PATH = '/usr/bin/tccutil';
const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,160}$/;

const PERMISSION_ITEMS = Object.freeze({
  accessibility: Object.freeze({
    id: 'accessibility',
    tccService: 'Accessibility',
    pane: 'Privacy_Accessibility',
    requiresRestart: false,
    supportsDragCard: true,
  }),
  post_event: Object.freeze({
    id: 'post_event',
    tccService: 'Accessibility',
    pane: 'Privacy_Accessibility',
    follows: 'accessibility',
    requiresRestart: false,
    supportsDragCard: true,
  }),
  screen_capture: Object.freeze({
    id: 'screen_capture',
    tccService: 'ScreenCapture',
    pane: 'Privacy_ScreenCapture',
    requiresRestart: true,
    supportsDragCard: true,
  }),
  microphone: Object.freeze({
    id: 'microphone',
    tccService: 'Microphone',
    pane: 'Privacy_Microphone',
    requiresRestart: false,
    supportsDragCard: false,
  }),
});

function paneUrlFor(itemId) {
  const normalized = normalizeItemId(itemId);
  const spec = PERMISSION_ITEMS[normalized];
  const pane = spec ? spec.pane : 'Privacy_Accessibility';
  return `x-apple.systempreferences:com.apple.preference.security?${pane}`;
}

function normalizeItemId(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().toLowerCase().replace(/-/g, '_');
  if (cleaned === 'screen') return 'screen_capture';
  return cleaned;
}

function resolveDefaultHelperPath() {
  return path
    .join(__dirname, '..', 'native', 'app-rpa-helper')
    .replace(/\.asar([/\\])/g, '.asar.unpacked$1');
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function execFileAsync(execFileFn, bin, args, options = {}) {
  return new Promise(resolve => {
    try {
      execFileFn(bin, args, { encoding: 'utf8', ...options }, (error, stdout, stderr) => {
        const out = String(stdout || '');
        const err = String(stderr || '');
        if (!error) {
          resolve({ status: 0, stdout: out, stderr: err, error: null });
          return;
        }
        const code = typeof error.code === 'number'
          ? error.code
          : (typeof error.status === 'number' ? error.status : 1);
        resolve({ status: code, stdout: out, stderr: err, error });
      });
    } catch (error) {
      resolve({ status: 1, stdout: '', stderr: String(error?.message || error), error });
    }
  });
}

function parseJsonLine(text) {
  const lines = String(text || '').trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (_) {}
  }
  return null;
}

function createSystemPermissionsService(deps = {}) {
  const platform = deps.platform || process.platform;
  const execPath = deps.execPath || process.execPath;
  const isPackaged = Boolean(deps.isPackaged);
  const helperPath = deps.helperPath || resolveDefaultHelperPath();
  const tccutilPath = deps.tccutilPath || DEFAULT_TCCUTIL_PATH;
  const fsImpl = deps.fs || fs;
  const execFileImpl = deps.execFile || execFile;
  const spawnImpl = deps.spawn || spawn;
  const systemPreferences = deps.systemPreferences || null;
  const shell = deps.shell || null;
  const sleep = deps.sleep || defaultSleep;
  const homeDir = deps.homeDir || os.homedir();
  const env = deps.env || process.env;
  const onChanged = typeof deps.onChanged === 'function' ? deps.onChanged : () => {};
  const promptGapMs = Number.isFinite(deps.promptGapMs) && deps.promptGapMs >= 0 ? deps.promptGapMs : 2500;
  const chainDelayMs = Number.isFinite(deps.chainDelayMs) && deps.chainDelayMs >= 0 ? deps.chainDelayMs : 2200;

  let activeGuide = null;
  let guideGeneration = 0;
  let statusQueue = Promise.resolve();

  const openExternalUrl = deps.openExternal || (async url => {
    if (shell && typeof shell.openExternal === 'function') {
      return shell.openExternal(url);
    }
    return false;
  });

  function fileExists(targetPath) {
    try {
      return Boolean(targetPath) && fsImpl.existsSync(targetPath);
    } catch (_) {
      return false;
    }
  }

  function resolveEnclosingAppPath(binaryPath) {
    if (typeof binaryPath !== 'string' || !binaryPath.trim()) return '';
    let cursor = path.resolve(binaryPath);
    while (cursor && cursor !== path.dirname(cursor)) {
      if (cursor.endsWith('.app')) return cursor;
      cursor = path.dirname(cursor);
    }
    return '';
  }

  function resolveTargetApp() {
    const envBundleId = typeof env?.OPENBOT_TCC_BUNDLE_ID === 'string' ? env.OPENBOT_TCC_BUNDLE_ID.trim() : '';
    const bundleId = BUNDLE_ID_RE.test(envBundleId) ? envBundleId : DEFAULT_BUNDLE_ID;

    const rawAppPath = resolveEnclosingAppPath(execPath);
    const isTranslocated = rawAppPath.includes('/AppTranslocation/');
    const isElectronHost = rawAppPath ? path.basename(rawAppPath) === 'Electron.app' : false;

    const installedCandidates = [
      path.join(homeDir, 'Applications', 'Bot Studio.app'),
      '/Applications/Bot Studio.app',
    ];
    let appPath = rawAppPath;
    if (!appPath || isTranslocated || isElectronHost) {
      const installed = installedCandidates.find(candidate => fileExists(candidate));
      if (installed) appPath = installed;
    }

    return {
      bundleId,
      appPath: appPath || '',
      isPackaged,
      isTranslocated,
    };
  }

  function safeMediaStatus(kind) {
    if (platform !== 'darwin' || !systemPreferences || typeof systemPreferences.getMediaAccessStatus !== 'function') {
      return 'unsupported';
    }
    try {
      return String(systemPreferences.getMediaAccessStatus(kind) || 'unknown');
    } catch (_) {
      return 'unknown';
    }
  }

  async function runHelperJson(payload, timeout = 12000) {
    const result = await execFileAsync(
      execFileImpl,
      helperPath,
      [JSON.stringify(payload)],
      { timeout }
    );
    const parsed = parseJsonLine(result.stdout);
    if (result.status !== 0 || !parsed || parsed.ok !== true) {
      const message = parsed?.error || result.stderr.trim() || result.error?.message || '权限辅助进程执行失败';
      throw Object.assign(new Error(message), {
        code: parsed?.code || 'SYSTEM_PERMISSIONS_HELPER_FAILED',
        exitCode: result.status,
      });
    }
    return parsed;
  }

  async function getStatus() {
    const target = resolveTargetApp();
    if (platform !== 'darwin') {
      return {
        ok: true,
        supported: false,
        platform,
        bundleId: target.bundleId,
        appPath: target.appPath,
        isPackaged: target.isPackaged,
        isTranslocated: target.isTranslocated,
        allCoreGranted: true,
        screenCaptureNeedsRestart: false,
        items: [],
        checkedAt: Date.now(),
      };
    }

    let probe = null;
    let probeError = '';
    try {
      probe = await runHelperJson({ mode: 'permissions_status' }, 8000);
    } catch (error) {
      probeError = String(error?.message || error || 'probe failed');
    }

    const micStatus = safeMediaStatus('microphone');
    const mainScreenStatus = safeMediaStatus('screen');
    const axGranted = Boolean(probe?.accessibility);
    const postEventGranted = Boolean(probe?.postEvent);
    const screenGranted = probe ? Boolean(probe.screenCapture) : mainScreenStatus === 'granted';
    const screenCaptureNeedsRestart = Boolean(probe && screenGranted && mainScreenStatus !== 'granted');
    const micGranted = micStatus === 'granted';

    const items = [
      {
        id: 'accessibility',
        tccService: 'Accessibility',
        granted: axGranted,
        status: axGranted ? 'granted' : 'denied',
        pane: PERMISSION_ITEMS.accessibility.pane,
        paneUrl: paneUrlFor('accessibility'),
        requiresRestart: false,
        supportsDragCard: true,
      },
      {
        id: 'post_event',
        tccService: 'Accessibility',
        follows: 'accessibility',
        granted: postEventGranted,
        status: postEventGranted ? 'granted' : 'denied',
        pane: PERMISSION_ITEMS.post_event.pane,
        paneUrl: paneUrlFor('post_event'),
        requiresRestart: false,
        supportsDragCard: true,
      },
      {
        id: 'screen_capture',
        tccService: 'ScreenCapture',
        granted: screenGranted,
        needsRestart: screenCaptureNeedsRestart,
        mainProcessStatus: mainScreenStatus,
        status: screenGranted ? 'granted' : 'denied',
        pane: PERMISSION_ITEMS.screen_capture.pane,
        paneUrl: paneUrlFor('screen_capture'),
        requiresRestart: true,
        supportsDragCard: true,
      },
      {
        id: 'microphone',
        tccService: 'Microphone',
        granted: micGranted,
        rawStatus: micStatus,
        status: micGranted ? 'granted' : micStatus,
        pane: PERMISSION_ITEMS.microphone.pane,
        paneUrl: paneUrlFor('microphone'),
        requiresRestart: false,
        supportsDragCard: false,
      },
    ];

    return {
      ok: true,
      supported: true,
      platform,
      bundleId: target.bundleId,
      appPath: target.appPath,
      isPackaged: target.isPackaged,
      isTranslocated: target.isTranslocated,
      probeAvailable: Boolean(probe),
      ...(probeError ? { probeError } : {}),
      allCoreGranted: Boolean(axGranted && postEventGranted && screenGranted),
      screenCaptureNeedsRestart,
      items,
      checkedAt: Date.now(),
    };
  }

  function emitFreshStatus() {
    statusQueue = statusQueue
      .then(() => getStatus())
      .then(status => {
        try { onChanged(status); } catch (_) {}
        return status;
      })
      .catch(() => null);
    return statusQueue;
  }

  async function requestRegistration({ only = 'all', openSettings = false } = {}) {
    if (platform !== 'darwin') {
      return { ok: false, supported: false, platform };
    }
    const cleanOnly = normalizeItemId(only || 'all');
    if (!['all', 'accessibility', 'post_event', 'screen_capture', 'microphone'].includes(cleanOnly)) {
      throw Object.assign(new Error(`不支持的权限项：${only}`), { code: 'INVALID_PERMISSION_SERVICE' });
    }

    if (cleanOnly === 'microphone') {
      let micStatus = safeMediaStatus('microphone');
      let prompted = false;
      if (micStatus !== 'granted' && systemPreferences && typeof systemPreferences.askForMediaAccess === 'function') {
        prompted = true;
        try { await systemPreferences.askForMediaAccess('microphone'); } catch (_) {}
        micStatus = safeMediaStatus('microphone');
      }
      let openedSystemSettings = false;
      if (openSettings && micStatus !== 'granted') {
        await openExternalUrl(paneUrlFor('microphone'));
        openedSystemSettings = true;
      }
      return {
        ok: true,
        only: 'microphone',
        granted: micStatus === 'granted',
        microphoneStatus: micStatus,
        prompted: { microphone: prompted },
        openedSystemSettings,
      };
    }

    if (cleanOnly === 'all') {
      const axStep = await runHelperJson({
        mode: 'request_permissions',
        only: 'accessibility',
        openSettings: false,
      }, 15000);
      if (!axStep.accessibility) {
        await sleep(promptGapMs);
      }
      const scStep = await runHelperJson({
        mode: 'request_permissions',
        only: 'screen_capture',
        openSettings: Boolean(openSettings),
      }, 15000);
      return {
        ok: true,
        only: 'all',
        accessibility: Boolean(scStep.accessibility ?? axStep.accessibility),
        postEvent: Boolean(scStep.postEvent ?? axStep.postEvent),
        screenCapture: Boolean(scStep.screenCapture),
        steps: [axStep, scStep],
        promptTriggered: Boolean(
          axStep.prompted?.accessibility || axStep.prompted?.postEvent || scStep.prompted?.screenCapture
        ),
        openedSystemSettings: Boolean(scStep.openedSystemSettings),
      };
    }

    return runHelperJson({
      mode: 'request_permissions',
      only: cleanOnly,
      openSettings: Boolean(openSettings),
    }, 15000);
  }

  function closeGuide() {
    guideGeneration += 1;
    const current = activeGuide;
    activeGuide = null;
    if (current && current.child && !current.exited) {
      try { current.child.kill('SIGTERM'); } catch (_) {}
    }
    return { ok: true };
  }

  async function openGuide({ service = 'accessibility', chainNext = false, requestRegistration: shouldRegister = true, lang = 'zh-CN' } = {}) {
    if (platform !== 'darwin') {
      return { ok: false, supported: false, platform };
    }
    const normalized = normalizeItemId(service || 'accessibility');
    if (!Object.hasOwn(PERMISSION_ITEMS, normalized)) {
      throw Object.assign(new Error(`不支持的权限项：${service}`), { code: 'INVALID_PERMISSION_SERVICE' });
    }

    if (normalized === 'microphone') {
      const req = await requestRegistration({ only: 'microphone', openSettings: true });
      const status = await emitFreshStatus();
      return {
        ok: true,
        service: 'microphone',
        granted: req.granted,
        openedSettings: req.openedSystemSettings,
        paneUrl: paneUrlFor('microphone'),
        status,
      };
    }

    const cardService = normalized === 'post_event' ? 'accessibility' : normalized;
    const paneUrl = paneUrlFor(cardService);
    const target = resolveTargetApp();
    closeGuide();
    const myGen = ++guideGeneration;

    if (!fileExists(helperPath)) {
      await openExternalUrl(paneUrl);
      const status = await emitFreshStatus();
      return { ok: true, service: cardService, fallbackOpened: true, paneUrl, status };
    }

    const payload = {
      mode: 'permission_card',
      service: cardService,
      ...(target.appPath ? { appPath: target.appPath } : {}),
      requestRegistration: Boolean(shouldRegister),
      openSettings: true,
      lang: typeof lang === 'string' && lang ? lang : 'zh-CN',
    };

    let child;
    try {
      child = spawnImpl(helperPath, [JSON.stringify(payload)], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (_) {
      await openExternalUrl(paneUrl);
      const status = await emitFreshStatus();
      return { ok: true, service: cardService, fallbackOpened: true, paneUrl, status };
    }

    const entry = { child, exited: false, generation: myGen, service: cardService };
    activeGuide = entry;

    let stdoutBuffer = '';
    let settledStart = false;
    let chainScheduled = false;

    const handleEventLine = line => {
      let evt;
      try {
        evt = JSON.parse(line);
      } catch (_) {
        return;
      }
      if (!evt || typeof evt !== 'object') return;
      if (evt.event === 'shown') {
        resolveStart({ ok: true, service: cardService, launched: true, appPath: target.appPath, paneUrl });
      }
      if (evt.event === 'status' || evt.event === 'granted' || evt.event === 'dismissed') {
        emitFreshStatus();
      }
      if (evt.event === 'granted' && chainNext && !chainScheduled) {
        chainScheduled = true;
        const nextService = cardService === 'accessibility' ? 'screen_capture' : 'accessibility';
        Promise.resolve()
          .then(() => getStatus())
          .then(async latest => {
            if (myGen !== guideGeneration) return;
            const nextMissing = latest.items.some(item => (
              nextService === 'accessibility'
                ? (item.id === 'accessibility' || item.id === 'post_event') && !item.granted
                : item.id === 'screen_capture' && !item.granted
            ));
            if (!nextMissing) return;
            await sleep(chainDelayMs);
            if (myGen !== guideGeneration) return;
            await openGuide({ service: nextService, chainNext: false, requestRegistration: true, lang });
          })
          .catch(() => {});
      }
    };

    let resolveStartFn;
    let startTimer = null;
    const startPromise = new Promise(resolve => {
      resolveStartFn = resolve;
    });
    const resolveStart = value => {
      if (settledStart) return;
      settledStart = true;
      if (startTimer !== null) {
        clearTimeout(startTimer);
        startTimer = null;
      }
      resolveStartFn(value);
    };

    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', chunk => {
        stdoutBuffer += chunk.toString('utf8');
        let idx;
        while ((idx = stdoutBuffer.indexOf('\n')) >= 0) {
          const line = stdoutBuffer.slice(0, idx).trim();
          stdoutBuffer = stdoutBuffer.slice(idx + 1);
          if (line) handleEventLine(line);
        }
      });
    }

    child.on('error', async () => {
      entry.exited = true;
      if (activeGuide === entry) activeGuide = null;
      if (!settledStart) {
        await openExternalUrl(paneUrl);
        resolveStart({ ok: true, service: cardService, fallbackOpened: true, paneUrl });
      }
      emitFreshStatus();
    });

    child.on('exit', async code => {
      entry.exited = true;
      if (activeGuide === entry) activeGuide = null;
      if (!settledStart) {
        if (code !== 0) {
          await openExternalUrl(paneUrl);
          resolveStart({ ok: true, service: cardService, fallbackOpened: true, paneUrl });
        } else {
          resolveStart({ ok: true, service: cardService, launched: true, appPath: target.appPath, paneUrl });
        }
      }
      emitFreshStatus();
    });

    startTimer = setTimeout(() => {
      startTimer = null;
      resolveStart({ ok: true, service: cardService, launched: true, appPath: target.appPath, paneUrl });
    }, 300);
    startTimer.unref?.();

    return startPromise;
  }

  function normalizeRepairServices(services, status) {
    let rawList;
    if (services === undefined || services === null) {
      const missing = Array.isArray(status?.items)
        ? status.items
            .filter(item => !item.granted && item.id !== 'microphone')
            .map(item => item.id)
        : [];
      rawList = missing.length ? missing : ['accessibility', 'post_event', 'screen_capture'];
    } else {
      if (!Array.isArray(services) || services.length === 0) {
        throw Object.assign(new Error('请指定至少一项需要重新登记的权限'), { code: 'INVALID_PERMISSION_SERVICE' });
      }
      rawList = services;
    }

    const items = [];
    const tccServices = [];
    for (const raw of rawList) {
      const id = normalizeItemId(raw);
      const spec = Object.hasOwn(PERMISSION_ITEMS, id) ? PERMISSION_ITEMS[id] : null;
      if (!spec) {
        throw Object.assign(new Error(`不支持的权限项：${raw}`), { code: 'INVALID_PERMISSION_SERVICE' });
      }
      if (!items.includes(id)) items.push(id);
      if (!tccServices.includes(spec.tccService)) tccServices.push(spec.tccService);
    }
    return { items, tccServices };
  }

  async function repairPermissions({ services, confirm = false, openGuideAfter = true, lang = 'zh-CN' } = {}) {
    if (confirm !== true) {
      throw Object.assign(new Error('重新登记系统权限需要先完成二次确认'), {
        code: 'PERMISSION_REPAIR_CONFIRM_REQUIRED',
      });
    }
    if (platform !== 'darwin') {
      return { ok: false, supported: false, platform };
    }

    let currentStatus = null;
    if (services === undefined || services === null) {
      currentStatus = await getStatus();
    }
    const selected = normalizeRepairServices(services, currentStatus);
    const target = resolveTargetApp();
    const bundleId = target.bundleId;

    const resetResults = [];
    for (const tccService of selected.tccServices) {
      const res = await execFileAsync(execFileImpl, tccutilImplOrDefault(tccutilPath), ['reset', tccService, bundleId], { timeout: 10000 });
      const output = (res.stdout + res.stderr).trim().slice(0, 200);
      resetResults.push({
        service: tccService,
        returncode: res.status,
        output,
      });
    }
    const ok = resetResults.every(r => r.returncode === 0);

    const steps = [];
    const items = selected.items;
    if (items.includes('accessibility') || items.includes('post_event')) {
      const axOnly = items.length === 1 && items[0] === 'post_event' ? 'post_event' : 'accessibility';
      const axStep = await requestRegistration({ only: axOnly, openSettings: false });
      steps.push(axStep);
      if (items.includes('screen_capture') && !axStep.accessibility) {
        await sleep(promptGapMs);
      }
    }
    if (items.includes('screen_capture')) {
      steps.push(await requestRegistration({ only: 'screen_capture', openSettings: false }));
    }
    if (items.includes('microphone')) {
      steps.push(await requestRegistration({ only: 'microphone', openSettings: false }));
    }

    const latestStatus = await emitFreshStatus();

    if (ok && openGuideAfter) {
      const cardTarget = items.includes('accessibility') || items.includes('post_event')
        ? 'accessibility'
        : items.includes('screen_capture')
          ? 'screen_capture'
          : null;
      if (cardTarget) {
        await openGuide({
          service: cardTarget,
          chainNext: (items.includes('accessibility') || items.includes('post_event')) && items.includes('screen_capture'),
          requestRegistration: false,
          lang,
        });
      }
    }

    return {
      ok,
      bundleId,
      items,
      tccServices: selected.tccServices,
      reset: resetResults,
      request: {
        steps,
        promptTriggered: steps.length > 0,
      },
      status: latestStatus,
    };
  }

  return {
    resolveTargetApp,
    getStatus,
    requestRegistration,
    openGuide,
    closeGuide,
    repairPermissions,
  };
}

function tccutilImplOrDefault(value) {
  return typeof value === 'string' && value.trim() ? value : DEFAULT_TCCUTIL_PATH;
}

module.exports = {
  DEFAULT_BUNDLE_ID,
  PERMISSION_ITEMS,
  normalizeItemId,
  paneUrlFor,
  createSystemPermissionsService,
};
