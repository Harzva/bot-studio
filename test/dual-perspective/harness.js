'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { fingerprint } = require('../../src/build-fingerprint');
const { prepareUnifiedProfile, waitForProfileArchive } = require('../../src/unified-workspace-profile');
const { gracefulClose, until, sleep } = require('../org-chart-fixtures');
const { diagnoseOwnedPid } = require('../unified-ui-archive-helper');

const SANDISK_MOUNT = '/Volumes/SanDisk';
const SANDISK_UUID = 'D7B5671D-0661-4446-8AEF-08F7345F662B';
const CANONICAL_EVIDENCE_BASE = '/Volumes/SanDisk/OpenBot/dual-perspective-bidirectional-20261122/evidence';
const MIN_FREE_BYTES = 10 * 1024 * 1024 * 1024;

const REFUSED_BASES = [
  '/Users/mac/Applications/Bot Studio.app',
  path.join(os.homedir(), 'Applications', 'OpenBot.app'),
  '/Users/mac/Library/Application Support/openbot',
  '/Users/mac/Library/Application Support/grok-bot-desktop',
  '/Volumes/T7',
];

function normalizeComparePath(p) {
  const resolved = path.resolve(p);
  return process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

function realpathDeep(targetPath, depth = 0) {
  if (depth > 40) {
    throw new Error(`Symlink loop detected resolving path: ${targetPath}`);
  }
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch (err) {
    if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) {
      throw err;
    }
  }
  const parsed = path.parse(resolved);
  const root = parsed.root || path.sep;
  const rel = resolved.slice(root.length);
  const parts = rel.split(path.sep).filter(Boolean);
  let current = fs.existsSync(root) ? fs.realpathSync.native(root) : root;
  for (let i = 0; i < parts.length; i += 1) {
    const candidate = path.join(current, parts[i]);
    let lstat;
    try {
      lstat = fs.lstatSync(candidate);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return path.join(current, ...parts.slice(i));
      }
      throw err;
    }
    if (lstat.isSymbolicLink()) {
      const rawTarget = fs.readlinkSync(candidate);
      const resolvedTarget = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(current, rawTarget);
      const nextPath = i + 1 < parts.length
        ? path.join(resolvedTarget, ...parts.slice(i + 1))
        : resolvedTarget;
      return realpathDeep(nextPath, depth + 1);
    }
    try {
      current = fs.realpathSync.native(candidate);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return path.join(current, ...parts.slice(i));
      }
      throw err;
    }
  }
  return current;
}

function isSameOrInside(candidate, base) {
  const c = normalizeComparePath(candidate);
  const b = normalizeComparePath(base);
  const bPrefix = b.endsWith(path.sep) ? b : b + path.sep;
  if (c === b || c.startsWith(bPrefix)) return true;
  const rc = normalizeComparePath(realpathDeep(candidate));
  const rb = normalizeComparePath(realpathDeep(base));
  const rbPrefix = rb.endsWith(path.sep) ? rb : rb + path.sep;
  return rc === rb || rc.startsWith(rbPrefix);
}

let cachedSanDiskCheck = null;
function verifySanDiskVolume({ force = false } = {}) {
  if (cachedSanDiskCheck && !force) return cachedSanDiskCheck;
  if (!fs.existsSync(SANDISK_MOUNT)) {
    throw new Error(`SanDisk mount missing: ${SANDISK_MOUNT}`);
  }
  const diskInfo = execFileSync('/usr/sbin/diskutil', ['info', SANDISK_MOUNT], { encoding: 'utf8', timeout: 8000 });
  const uuidMatch = diskInfo.match(/Volume UUID:\s*([A-F0-9-]+)/i);
  const fsMatch = diskInfo.match(/File System Personality:\s*(.+)/i);
  const volumeUuid = uuidMatch ? uuidMatch[1].trim().toUpperCase() : '';
  const fileSystem = fsMatch ? fsMatch[1].trim() : '';
  if (volumeUuid !== SANDISK_UUID) {
    throw new Error(`SanDisk Volume UUID mismatch: expected ${SANDISK_UUID}, got ${volumeUuid || 'none'}`);
  }
  if (!/APFS/i.test(fileSystem)) {
    throw new Error(`SanDisk filesystem must be APFS, got ${fileSystem || 'unknown'}`);
  }
  const stat = fs.statfsSync(SANDISK_MOUNT);
  const freeBytes = Number(stat.bavail) * Number(stat.bsize);
  if (freeBytes < MIN_FREE_BYTES) {
    throw new Error(`Insufficient SanDisk free space: ${(freeBytes / (1024 ** 3)).toFixed(2)} GiB < 10 GiB`);
  }
  cachedSanDiskCheck = { mount: SANDISK_MOUNT, uuid: volumeUuid, fileSystem, freeGiB: Number((freeBytes / (1024 ** 3)).toFixed(2)) };
  return cachedSanDiskCheck;
}

function readEvidenceRootOverride() {
  if (!Object.hasOwn(process.env, 'OPENBOT_DUAL_EVIDENCE_ROOT') || process.env.OPENBOT_DUAL_EVIDENCE_ROOT === undefined) {
    return '';
  }
  const trimmed = String(process.env.OPENBOT_DUAL_EVIDENCE_ROOT).trim();
  if (!trimmed) {
    throw new Error('OPENBOT_DUAL_EVIDENCE_ROOT must not be empty or whitespace-only');
  }
  return trimmed;
}

function assertSafeTargetAndEvidence({ targetApp = '', userData = '', evidenceDir = '' } = {}) {
  for (const refused of REFUSED_BASES) {
    if (targetApp && isSameOrInside(targetApp, refused)) {
      throw new Error(`Refusing canonical/forbidden target app path: ${targetApp} (matches ${refused})`);
    }
    if (userData && isSameOrInside(userData, refused)) {
      throw new Error(`Refusing forbidden userData path: ${userData} (matches ${refused})`);
    }
    if (evidenceDir && isSameOrInside(evidenceDir, refused)) {
      throw new Error(`Refusing forbidden evidence path: ${evidenceDir} (matches ${refused})`);
    }
  }
  const sandiskRoot = realpathDeep(SANDISK_MOUNT);
  const rawAllowed = readEvidenceRootOverride() || CANONICAL_EVIDENCE_BASE;
  const allowedEvidenceRoot = realpathDeep(rawAllowed);
  if (
    REFUSED_BASES.some(r => isSameOrInside(allowedEvidenceRoot, r)) ||
    !isSameOrInside(allowedEvidenceRoot, sandiskRoot) ||
    normalizeComparePath(allowedEvidenceRoot) === normalizeComparePath(sandiskRoot)
  ) {
    throw new Error(`OPENBOT_DUAL_EVIDENCE_ROOT must reside strictly inside ${sandiskRoot}, got ${allowedEvidenceRoot}`);
  }
  if (evidenceDir) {
    const resolvedEvidence = realpathDeep(evidenceDir);
    if (
      !isSameOrInside(resolvedEvidence, sandiskRoot) ||
      normalizeComparePath(resolvedEvidence) === normalizeComparePath(sandiskRoot)
    ) {
      throw new Error(`Evidence dir must reside strictly inside ${sandiskRoot}, got ${resolvedEvidence}`);
    }
    if (!isSameOrInside(resolvedEvidence, allowedEvidenceRoot)) {
      throw new Error(`Evidence dir must be under ${allowedEvidenceRoot}, got ${resolvedEvidence}`);
    }
  }
  if (userData) {
    const resolvedUserData = realpathDeep(userData);
    if (
      !isSameOrInside(resolvedUserData, sandiskRoot) ||
      normalizeComparePath(resolvedUserData) === normalizeComparePath(sandiskRoot)
    ) {
      throw new Error(`Isolated userData must reside strictly inside ${sandiskRoot}, got ${resolvedUserData}`);
    }
  }
}

function resolveLaunchTarget({ root, appPath = '' } = {}) {
  const raw = String(
    appPath ||
    process.env.OPENBOT_E2E_APP_PATH ||
    process.env.OPENBOT_PERSPECTIVES_UI_APP ||
    ''
  ).trim();
  if (!raw) {
    return {
      packaged: false,
      appBundlePath: null,
      executablePath: require('electron'),
      baseArgs: [root],
      sourceSha256: fingerprint(root).sourceSha256,
    };
  }
  const resolvedApp = path.resolve(raw);
  assertSafeTargetAndEvidence({ targetApp: resolvedApp });
  if (path.extname(resolvedApp).toLowerCase() !== '.app' || !fs.existsSync(resolvedApp) || !fs.statSync(resolvedApp).isDirectory()) {
    throw new Error(`Target packaged app must be an existing .app bundle: ${resolvedApp}`);
  }
  const botStudioBin = path.join(resolvedApp, 'Contents', 'MacOS', 'Bot Studio');
  const openBotBin = path.join(resolvedApp, 'Contents', 'MacOS', 'OpenBot');
  const executablePath = fs.existsSync(botStudioBin) ? botStudioBin : (fs.existsSync(openBotBin) ? openBotBin : '');
  if (!executablePath || !fs.statSync(executablePath).isFile()) {
    throw new Error(`Packaged .app missing Contents/MacOS/Bot Studio or OpenBot executable: ${resolvedApp}`);
  }
  const asarPath = path.join(resolvedApp, 'Contents', 'Resources', 'app.asar');
  const expectedSha = fingerprint(root).sourceSha256;
  let embeddedSha = null;
  if (fs.existsSync(asarPath)) {
    const asar = require('@electron/asar');
    const buildInfoRaw = asar.extractFile(asarPath, 'build-info.json').toString('utf8');
    const buildInfo = JSON.parse(buildInfoRaw);
    embeddedSha = buildInfo.sourceSha256 || null;
    if (embeddedSha !== expectedSha && process.env.OPENBOT_E2E_ALLOW_STALE_APP !== '1') {
      throw new Error(
        `Packaged .app build-info.json sourceSha256 (${embeddedSha}) does not match checkout (${expectedSha}). ` +
        `Rebuild candidate or set OPENBOT_E2E_ALLOW_STALE_APP=1.`
      );
    }
  }
  return {
    packaged: true,
    appBundlePath: resolvedApp,
    executablePath,
    baseArgs: [],
    sourceSha256: expectedSha,
    embeddedSha,
  };
}

function resolveEvidenceRoot() {
  verifySanDiskVolume();
  const base = path.resolve(readEvidenceRootOverride() || CANONICAL_EVIDENCE_BASE);
  assertSafeTargetAndEvidence({ evidenceDir: base });
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  return base;
}

function buildIsolatedEnv({
  profile,
  ownedHome,
  xdgData,
  xdgConfig,
  xdgCache,
  tempDir,
  binDir,
  codexHome,
  fakeLogPath,
  extraEnv = {},
}) {
  const env = { ...process.env };
  const sensitive = /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|GEMINI|XAI|GROQ|DEEPSEEK|MOONSHOT|KIMI|CLAUDE|MODEL_PROVIDER/i;
  for (const key of Object.keys(env)) {
    if (
      /^(OPENBOT_|GROKBOT_)/.test(key) ||
      /^(HTTP|HTTPS|ALL|NO)_PROXY$/i.test(key) ||
      sensitive.test(key) ||
      ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME', 'CODEX_THREAD_ID', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME'].includes(key)
    ) {
      delete env[key];
    }
  }
  if (ownedHome) {
    fs.mkdirSync(path.join(ownedHome, '.codex'), { recursive: true, mode: 0o700 });
  }
  const codexBin = path.join(binDir, 'codex');
  Object.assign(env, {
    OPENBOT_USERDATA: profile,
    OPENBOT_USER_DATA: profile,
    OPENBOT_NO_FOREGROUND: '1',
    OPENBOT_ACCOUNT_URL: '',
    OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]',
    HOME: ownedHome,
    USERPROFILE: ownedHome,
    XDG_DATA_HOME: xdgData,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
    TMPDIR: tempDir,
    PATH: `${binDir}:/usr/bin:/bin:/usr/sbin:/sbin`,
    ...(codexHome ? {
      OPENBOT_CODEX_HISTORY_SOURCES: JSON.stringify([codexHome]),
      OPENBOT_AGENT_HISTORY_SOURCES: JSON.stringify([{ runtime: 'codex', path: codexHome, label: 'Codex · owned' }]),
    } : {
      OPENBOT_CODEX_HISTORY_SOURCES: '[]',
      OPENBOT_AGENT_HISTORY_SOURCES: '[]',
    }),
    ...(fs.existsSync(codexBin) ? {
      OPENBOT_CODEX_APP_SERVER_BIN: codexBin,
      OPENBOT_CODEX_BIN: codexBin,
    } : {}),
    ...(fakeLogPath ? { FAKE_AGENT_LOG: fakeLogPath } : {}),
  });
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined || v === null) delete env[k];
    else env[k] = String(v);
  }
  return env;
}

function createIsolatedRunContext({ root, suiteDir = '', caseId = 'run', appPath = '' } = {}) {
  const evidenceBase = resolveEvidenceRoot();
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const nonce = crypto.randomBytes(4).toString('hex');
  const safeName = String(caseId).replace(/[^A-Za-z0-9_.-]/g, '_');
  const parent = suiteDir ? path.resolve(suiteDir) : evidenceBase;
  assertSafeTargetAndEvidence({ evidenceDir: parent });
  const runDir = path.join(parent, `${safeName}-${stamp}-${process.pid}-${nonce}`);
  if (fs.existsSync(runDir)) throw new Error(`Evidence directory already exists: ${runDir}`);
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(runDir, 0o700);

  const profile = path.join(runDir, 'owned-profile');
  const recovery = profile + '.unified-recovery';
  const ownedHome = path.join(runDir, 'owned-home');
  const xdgData = path.join(runDir, 'xdg-data');
  const xdgConfig = path.join(runDir, 'xdg-config');
  const xdgCache = path.join(runDir, 'xdg-cache');
  const tempDir = path.join(runDir, 'tmp');
  const binDir = path.join(runDir, 'bin');
  const codexHome = path.join(runDir, 'owned-codex-home');
  const worktreesDir = path.join(runDir, 'worktrees');
  const fakeLogPath = path.join(runDir, 'fake-agent.jsonl');

  for (const dir of [profile, ownedHome, path.join(ownedHome, '.codex'), xdgData, xdgConfig, xdgCache, tempDir, binDir, codexHome, worktreesDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  assertSafeTargetAndEvidence({ userData: profile, evidenceDir: runDir });

  const target = resolveLaunchTarget({ root, appPath });

  return {
    root,
    caseId,
    runDir,
    profile,
    recovery,
    ownedHome,
    xdgData,
    xdgConfig,
    xdgCache,
    tempDir,
    binDir,
    codexHome,
    worktreesDir,
    fakeLogPath,
    target,
    app: null,
    page: null,
    processExit: null,
    pid: null,
    pageErrors: [],
    externalRequests: [],
    blockedRequests: [],
    dialogEvents: [],
    logs: [],
    launches: [],
    closeProofs: [],
    archives: [],
    screenshots: [],
  };
}

async function launchIsolatedApp(ctx, {
  allowedLoopbackOrigins = [],
  extraEnv = {},
  width = 1280,
  height = 800,
  waitForChatInput = true,
  waitForPerspectiveBtn = false,
  withCodexSources = false,
} = {}) {
  assertSafeTargetAndEvidence({
    targetApp: ctx.target.appBundlePath || '',
    userData: ctx.profile,
    evidenceDir: ctx.runDir,
  });

  await prepareUnifiedProfile({
    home: ctx.profile,
    archiveRoot: ctx.recovery,
    upgradeOwnerStores: true,
    isBoundaryHeld: () => !ctx.app,
  });

  const env = buildIsolatedEnv({
    profile: ctx.profile,
    ownedHome: ctx.ownedHome,
    xdgData: ctx.xdgData,
    xdgConfig: ctx.xdgConfig,
    xdgCache: ctx.xdgCache,
    tempDir: ctx.tempDir,
    binDir: ctx.binDir,
    codexHome: withCodexSources ? ctx.codexHome : '',
    fakeLogPath: ctx.fakeLogPath,
    extraEnv,
  });

  const args = [
    ...ctx.target.baseArgs,
    '--use-mock-keychain',
    '--disable-features=DeclarativePerformanceObserver',
  ];

  const app = await _electron.launch({
    executablePath: ctx.target.executablePath,
    args,
    cwd: ctx.root,
    env,
    timeout: 45000,
  });

  ctx.app = app;
  const child = app.process();
  ctx.pid = child.pid;
  ctx.processExit = new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
    } else {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    }
  });

  child.stdout?.on('data', buf => ctx.logs.push({ stream: 'stdout', text: buf.toString() }));
  child.stderr?.on('data', buf => ctx.logs.push({ stream: 'stderr', text: buf.toString() }));

  const page = await until(
    () => app.windows().find(win => win.url().endsWith('/renderer/index.html')),
    'isolated main Electron renderer',
    30000
  );
  ctx.page = page;
  page.setDefaultTimeout(15000);
  await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });

  page.on('pageerror', error => {
    ctx.pageErrors.push(error?.stack || error?.message || String(error));
  });
  page.on('request', req => {
    const url = req.url();
    if (/^https?:/i.test(url)) {
      const origin = new URL(url).origin;
      const isLoopback = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin);
      const isAllowed = isLoopback && (allowedLoopbackOrigins.length === 0 || allowedLoopbackOrigins.includes(origin));
      if (!isAllowed) {
        ctx.externalRequests.push(url);
      }
    }
  });

  const allowedSet = allowedLoopbackOrigins.map(o => String(o));
  await app.evaluate(({ session, dialog, BrowserWindow }, { allowedOrigins, w, h }) => {
    globalThis.__dualE2eBlockedRequests = [];
    globalThis.__dualE2eDialogs = [];
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      try {
        const parsed = new URL(details.url);
        const isLoopback = parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
        const permitted = isLoopback && (allowedOrigins.length === 0 || allowedOrigins.includes(parsed.origin));
        if (permitted) {
          callback({});
          return;
        }
      } catch (_) {}
      globalThis.__dualE2eBlockedRequests.push({ url: details.url, resourceType: details.resourceType, method: details.method });
      callback({ cancel: true });
    });
    dialog.showMessageBox = async (...dArgs) => {
      globalThis.__dualE2eDialogs.push({ kind: 'messageBox', options: dArgs.at(-1) });
      return { response: 0, checkboxChecked: false };
    };
    dialog.showOpenDialog = async (...dArgs) => {
      globalThis.__dualE2eDialogs.push({ kind: 'openDialog', options: dArgs.at(-1) });
      return { canceled: true, filePaths: [] };
    };
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      win.setSize(w, h);
      if (!win.isVisible()) win.showInactive();
    }
  }, { allowedOrigins: allowedSet, w: width, h: height });

  if (waitForChatInput) {
    await page.locator('#chat-input').waitFor({ state: 'visible', timeout: 20000 });
  } else {
    await waitForPagePredicate(page, () => Boolean(window.grokbot && typeof window.grokbot.info === 'function'), null, { label: 'preload grokbot ready' });
  }

  if (waitForPerspectiveBtn) {
    await waitForPagePredicate(page, () => {
      const btn = document.querySelector('#btn-workspace-perspective');
      const seg = document.querySelector('[data-ouw-perspective-toggle]');
      return (btn && !btn.hidden) || Boolean(seg);
    }, null, { label: 'perspective toggle ready' });
  }

  const identity = await app.evaluate(({ app, BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    return {
      userData: app.getPath('userData'),
      appPath: app.getAppPath(),
      packaged: app.isPackaged,
      executable: process.execPath,
      pid: process.pid,
      windowCount: BrowserWindow.getAllWindows().length,
      windowVisible: win ? win.isVisible() : false,
      windowFocused: win ? win.isFocused() : false,
    };
  });

  assert.equal(fs.realpathSync(identity.userData), fs.realpathSync(ctx.profile), 'App userData must match isolated profile');
  assert.equal(identity.packaged, Boolean(ctx.target.packaged), 'App packaged state must match target');
  if (ctx.target.packaged) {
    assert.ok(identity.appPath.startsWith(path.join(ctx.target.appBundlePath, 'Contents', 'Resources')));
  } else {
    assert.equal(fs.realpathSync(identity.appPath), fs.realpathSync(ctx.root));
  }
  ctx.launches.push(identity);
  return { app, page, identity };
}

async function waitForPagePredicate(page, fn, arg = null, { timeoutMs = 15000, intervalMs = 60, label = 'page predicate' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const val = await page.evaluate(fn, arg);
      if (val) return val;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timeout (${timeoutMs}ms) waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

async function resizeIsolatedWindow(ctx, width, height) {
  await ctx.app.evaluate(({ BrowserWindow }, { w, h }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) win.setSize(w, h);
  }, { w: width, h: height });
  await waitForPagePredicate(ctx.page, ({ w }) => window.innerWidth <= w + 2 && window.innerWidth >= w - 2, { w: width }, {
    label: `viewport width ${width}`,
    timeoutMs: 8000,
  });
}

async function setAppTheme(ctx, theme) {
  const res = await ctx.page.evaluate(t => window.grokbot.setAppearance(t), theme);
  await ctx.page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await waitForPagePredicate(ctx.page, t => matchMedia('(prefers-color-scheme: dark)').matches === (t === 'dark'), theme, {
    label: `theme ${theme}`,
    timeoutMs: 8000,
  });
  return res;
}

async function captureScreenshot(ctx, name) {
  const file = path.join(ctx.runDir, `${name}.png`);
  await ctx.page.screenshot({ path: file, animations: 'disabled' });
  ctx.screenshots.push(file);
  return file;
}

async function closeIsolatedApp(ctx, { timeoutMs = 45000 } = {}) {
  if (!ctx.app) return null;
  const closing = ctx.app;
  const child = closing.process();
  try {
    const blocked = await closing.evaluate(() => globalThis.__dualE2eBlockedRequests || []).catch(() => []);
    if (Array.isArray(blocked) && blocked.length > 0) {
      ctx.blockedRequests.push(...blocked);
      ctx.externalRequests.push(...blocked.map(b => b.url));
    }
    const proof = await gracefulClose(closing, ctx.runDir, { timeoutMs });
    ctx.closeProofs.push(proof);
    const exit = await Promise.race([
      ctx.processExit,
      new Promise(resolve => setTimeout(() => resolve(null), 5000)),
    ]);
    if (!exit || exit.code !== 0 || exit.signal !== null) {
      throw new Error(`Electron did not exit normally: ${JSON.stringify(exit)}`);
    }
    ctx.app = null;
    ctx.page = null;
    const archive = await waitForProfileArchive({ home: ctx.profile, archiveRoot: ctx.recovery, timeoutMs: 60000 });
    ctx.archives.push(archive);
    return { proof, exit, archive };
  } catch (err) {
    const entry = { error: err.message };
    await diagnoseOwnedPid({ child, output: ctx.runDir, entry }).catch(diagErr => {
      entry.diagnosticError = diagErr?.message || String(diagErr);
    });
    if (child && child.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(child.pid, 'SIGKILL'); } catch (_) {}
    }
    ctx.app = null;
    ctx.page = null;
    throw Object.assign(err, { diagnostic: entry });
  }
}

async function abnormalExitIsolatedApp(ctx, exitCode = 23) {
  if (!ctx.app) return null;
  const closing = ctx.app;
  const child = closing.process();
  ctx.app = null;
  ctx.page = null;
  const impl = closing._connection.toImpl(closing);
  const nodeSocket = impl._nodeConnection._transport._ws;
  const browserSocket = impl._browserContext._browser._connection._transport._ws;
  await closing.evaluate(({ app }, code) => {
    const inspector = process.getBuiltinModule('node:inspector');
    setTimeout(() => {
      inspector.close();
      app.exit(code);
    }, 350);
  }, exitCode);
  nodeSocket.terminate();
  const result = await ctx.processExit;
  browserSocket.terminate();
  assert.equal(result.code, exitCode);
  return result;
}

async function workspaceState(page, spaceId = 'personal') {
  for (let revision = 0; revision < 16; revision++) {
    const res = await page.evaluate(
      ({ spaceId: sid, scopeRevision }) => window.grokbot.unifiedWorkspaceState({ spaceId: sid, scopeRevision }),
      { spaceId, scopeRevision: revision }
    );
    if (res?.ok) return res;
  }
  throw new Error(`unifiedWorkspaceState failed for spaceId=${spaceId}`);
}

async function workspaceDetail(page, ref, spaceId = 'personal') {
  const st = await workspaceState(page, spaceId);
  const detail = await page.evaluate(
    input => window.grokbot.unifiedWorkspaceDetail(input),
    { spaceId, scopeRevision: st.scopeRevision, ref }
  );
  assert.equal(detail.ok, true, `unifiedWorkspaceDetail failed: ${JSON.stringify(detail)}`);
  return detail;
}

async function waitForCliBridgeEndpoint(profile, { expectedPid = null, timeoutMs = 15000 } = {}) {
  const endpointFile = path.join(profile, 'cli-bridge', 'endpoint.json');
  const tokenFile = path.join(profile, 'cli-bridge', 'token');
  return until(
    () => {
      if (!fs.existsSync(endpointFile) || !fs.existsSync(tokenFile)) return null;
      let ep = null;
      try {
        ep = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
      } catch (err) {
        return null;
      }
      if (!ep || !Number.isInteger(ep.port) || ep.port <= 0) return null;
      if (expectedPid !== null && expectedPid !== undefined && ep.pid !== expectedPid) return null;
      const token = fs.readFileSync(tokenFile, 'utf8').trim();
      if (!token) return null;
      const url = ep.url || `http://127.0.0.1:${ep.port}`;
      return { endpoint: ep, token, url };
    },
    expectedPid !== null && expectedPid !== undefined
      ? `cli-bridge endpoint for pid ${expectedPid}`
      : 'cli-bridge endpoint',
    timeoutMs
  );
}

async function settleFrames(page) {
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
}

function runPreflight({ root, appPath = '' } = {}) {
  const sandisk = verifySanDiskVolume();
  const evidenceBase = resolveEvidenceRoot();
  const target = resolveLaunchTarget({ root, appPath });
  const nodeVersion = process.version;
  const major = Number(nodeVersion.replace(/^v/, '').split('.')[0]);
  if (major < 24) {
    throw new Error(`Node >= 24.9.0 required, got ${nodeVersion}`);
  }
  const pwPkg = require('playwright-core/package.json');
  assert.equal(pwPkg.version, '1.62.1', `playwright-core must be 1.62.1, got ${pwPkg.version}`);
  assertSafeTargetAndEvidence({
    targetApp: target.appBundlePath || '',
    evidenceDir: evidenceBase,
  });
  return {
    ok: true,
    nodeVersion,
    playwrightCoreVersion: pwPkg.version,
    sandisk,
    evidenceBase,
    launchMode: target.packaged ? 'packaged-candidate' : 'source-electron',
    targetApp: target.appBundlePath,
    executablePath: target.executablePath,
    sourceSha256: target.sourceSha256,
    refusedBases: REFUSED_BASES,
  };
}

module.exports = {
  SANDISK_MOUNT,
  SANDISK_UUID,
  CANONICAL_EVIDENCE_BASE,
  REFUSED_BASES,
  normalizeComparePath,
  realpathDeep,
  isSameOrInside,
  verifySanDiskVolume,
  assertSafeTargetAndEvidence,
  resolveLaunchTarget,
  resolveEvidenceRoot,
  buildIsolatedEnv,
  createIsolatedRunContext,
  launchIsolatedApp,
  waitForPagePredicate,
  resizeIsolatedWindow,
  setAppTheme,
  captureScreenshot,
  closeIsolatedApp,
  abnormalExitIsolatedApp,
  workspaceState,
  workspaceDetail,
  waitForCliBridgeEndpoint,
  settleFrames,
  runPreflight,
  until,
  sleep,
};
