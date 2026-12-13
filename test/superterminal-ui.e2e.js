'use strict';

// Real source Electron UI and DSH PTY, using isolated profiles and an owned shell command.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { Config } = require('../src/config');
const { gracefulClose } = require('./org-chart-fixtures');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');
const harness = require('./full-integration-candidate-helper');
const { verifyGuiWindow } = require('./superterminal-gui-window');

const root = path.resolve(__dirname, '..');
const multiHomeMode = process.env.OPENBOT_MULTI_CODEX_HOME_ACCEPTANCE === '1';
const acceptanceOwner = multiHomeMode ? 'MULTI-CODEX-HOME-20261023' : 'SUPERTERMINAL-HISTORY-FORMAL-20261023';
const evidenceRoot = '/Volumes/酷狼/Benchmark/OpenBot/runs/' +
  (multiHomeMode ? 'multi-codex-home-20261023' : 'superterminal-history-install-20261023');
const officialAppPath = path.join(os.homedir(), 'Applications', 'OpenBot.app');
const externalBuildRoot = '/Volumes/酷狼/构建产物';
const internalBuildRootPrefix = '/private/tmp/openbot-superterminal-build-';

function validateCandidateApp() {
  const selected = process.env.OPENBOT_SUPERTERMINAL_CANDIDATE_APP || '';
  if (!selected) return null;
  assert(path.isAbsolute(selected), 'Candidate App path must be explicit and absolute.');
  assert.equal(selected, path.resolve(selected), 'Candidate App path must be normalized.');
  assert.notEqual(selected, officialAppPath, 'The installed OpenBot App is forbidden.');
  assert(!selected.startsWith(officialAppPath + path.sep), 'The installed OpenBot App is forbidden.');
  let buildRoot;
  if (selected.startsWith(externalBuildRoot + path.sep)) {
    buildRoot = externalBuildRoot;
  } else {
    const expectedBuildRoot = process.env.OPENBOT_SUPERTERMINAL_EXPECTED_BUILD_ROOT || '';
    assert(path.isAbsolute(expectedBuildRoot), 'Set the exact absolute OPENBOT_SUPERTERMINAL_EXPECTED_BUILD_ROOT for internal staging.');
    assert.equal(expectedBuildRoot, path.resolve(expectedBuildRoot), 'Expected build root must be normalized.');
    assert.match(expectedBuildRoot, /^\/private\/tmp\/openbot-superterminal-build-[A-Za-z0-9_-]{1,120}$/, 'Internal build root must match the fixed private staging prefix.');
    buildRoot = expectedBuildRoot;
    assert(selected.startsWith(buildRoot + path.sep), 'Internal candidate App must be a strict child of the exact expected build root.');
    const rootStat = fs.lstatSync(buildRoot);
    assert(rootStat.isDirectory() && !rootStat.isSymbolicLink(), 'Expected internal build root must be a real directory.');
    assert.equal(fs.realpathSync(buildRoot), buildRoot, 'Expected internal build root must be its real physical path.');
    assert.equal(rootStat.uid, process.getuid(), 'Expected internal build root must be owned by the current user.');
    assert.equal(rootStat.mode & 0o7777, 0o700, 'Expected internal build root must have mode 0700.');
  }

  function checkedPath(filename, kind) {
    let cursor = path.parse(filename).root;
    for (const part of filename.slice(cursor.length).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part);
      const stat = fs.lstatSync(cursor);
      assert(!stat.isSymbolicLink() && fs.realpathSync(cursor) === cursor, 'Candidate paths cannot follow symlinks: ' + cursor);
      const isFinal = cursor === filename;
      if (!isFinal || kind === 'directory') assert(stat.isDirectory(), 'Expected an owned candidate directory: ' + cursor);
      if (isFinal && kind === 'file') assert(stat.isFile(), 'Expected a regular candidate file: ' + cursor);
      if (cursor === buildRoot || cursor.startsWith(buildRoot + path.sep)) {
        assert.equal(stat.uid, process.getuid(), 'Candidate path must be owned by the current user: ' + cursor);
      }
    }
    return fs.lstatSync(filename);
  }

  checkedPath(selected, 'directory');
  const archive = path.join(selected, 'Contents/Resources/app.asar');
  const executable = path.join(selected, 'Contents/MacOS/OpenBot');
  const archiveStat = checkedPath(archive, 'file');
  checkedPath(executable, 'file');
  assert.equal(archiveStat.nlink, 1, 'Candidate ASAR must be a single-link file.');
  fs.accessSync(executable, fs.constants.X_OK);
  const asarSha256 = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  const expectedAsar = process.env.OPENBOT_SUPERTERMINAL_EXPECTED_ASAR_SHA256 || '';
  assert.match(expectedAsar, /^[a-f0-9]{64}$/, 'Set the exact candidate app.asar SHA-256 from the owned build receipt.');
  assert.equal(asarSha256, expectedAsar, 'Candidate ASAR does not match the explicit build receipt.');
  const asar = require('@electron/asar');
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
  const source = require('../src/build-fingerprint').fingerprint(root, 'desktop', { rejectSymlinks: true });
  assert.equal(build.sourceSha256, source.sourceSha256, 'Candidate source fingerprint differs from this checkout.');
  assert.deepEqual(build.files, source.files, 'Candidate source files differ from this checkout.');
  assert.deepEqual(build.uiBaseline, require('../scripts/check-ui-baseline').checkUiBaseline(root), 'Candidate UI baseline differs from this checkout.');
  const pkg = require('../package.json');
  assert.equal(build.version, pkg.version, 'Candidate version differs from this checkout.');
  require('../scripts/release-check').verifyPackagedApp(asar, archive, build, pkg,
    JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')));
  return { app: selected, sourceSha256: source.sourceSha256, asarSha256, version: build.version };
}

function verifyHistoryGuiWindow() {
  const reservation = verifyGuiWindow();
  assert(reservation.reserved && reservation.owner === acceptanceOwner,
    'This terminal acceptance requires its own coordinated GUI/install reservation.');
  return reservation;
}
const initialGuiWindow = verifyHistoryGuiWindow();
const candidateBuild = validateCandidateApp();

function verifyEvidenceVolume() {
  const info = execFileSync('/usr/sbin/diskutil', ['info', '/Volumes/酷狼'], { encoding: 'utf8' });
  assert.match(info, /Volume Name:\s+酷狼/);
  assert.match(info, /Mounted:\s+Yes/);
  assert.match(info, /Mount Point:\s+\/Volumes\/酷狼/);
  assert.match(info, /Volume UUID:\s+E5044FBA-A5A7-3437-8953-7D9124EB9EBC/);
  let cursor = '/';
  for (const part of evidenceRoot.slice(1).split('/')) {
    cursor = path.join(cursor, part);
    const stat = fs.lstatSync(cursor);
    assert(stat.isDirectory() && !stat.isSymbolicLink(), 'Evidence path must be a real directory: ' + cursor);
    assert.equal(fs.realpathSync(cursor), cursor, 'Evidence path must not follow aliases');
    if (cursor.startsWith('/Volumes/酷狼/Benchmark')) assert.equal(stat.uid, process.getuid());
  }
}

verifyEvidenceVolume();
const output = path.join(evidenceRoot, 'source-ui-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid);
fs.mkdirSync(output, { mode: 0o700 });

const evidence = {
  schema: 'openbot.superterminal-source-ui/1',
  sourceRoot: root,
  output,
  runtime: candidateBuild ? 'verified packaged candidate App; real main/preload IPC; real bundled DSH local PTY'
    : 'source Electron; real main/preload IPC; real bundled DSH local PTY',
  packagedCandidate: candidateBuild,
  initialGuiWindow,
  guiLaunchWindows: [],
  networkObservation: 'Playwright page HTTP(S) requests only; child process traffic is not monitored.',
  isolatedProfiles: [],
  checks: [],
  screenshots: [],
  screenshotMetadata: [],
  terminalOpenDiagnostics: [],
  rendererHttpRequests: [],
  rendererErrors: [],
  sessions: [],
  ok: false
};
const ownedHomes = [];
let failure = null;

function check(name, passed, details) {
  if (!passed) {
    evidence.failedCheck = { name, ...(details ? { details } : {}) };
    assert.fail(name + (details ? ': ' + JSON.stringify(details) : ''));
  }
  evidence.checks.push({ name, ...(details ? { details } : {}) });
  console.log('PASS ' + name);
}

async function assertExpandedHistoryTabs(page, label) {
  const layout = await page.locator('.superterminal-tabs').evaluate(element => {
    const box = element.getBoundingClientRect();
    const tab = element.querySelector('.superterminal-tab')?.getBoundingClientRect();
    return { containerHeight: box.height, tabHeight: tab?.height ?? 0,
      visibleTabHeight: tab ? Math.max(0, Math.min(tab.bottom, box.bottom) - Math.max(tab.top, box.top)) : 0 };
  });
  check(label + ' session tab remains fully visible with history expanded',
    layout.tabHeight >= 26 && layout.visibleTabHeight >= layout.tabHeight - 1, layout);
}

async function captureFullViewport(page, filename, label) {
  await page.waitForTimeout(120);
  await page.screenshot({ path: path.join(output, filename) });
  evidence.screenshots.push(filename);
  const viewport = await page.evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
    dpr: devicePixelRatio,
    language: document.documentElement.lang,
    theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    settingsTab: document.querySelector('#set-tab-apps')?.getAttribute('aria-selected') === 'true'
  }));
  evidence.screenshotMetadata.push({ file: filename, captureScope: 'full-renderer-viewport', label, ...viewport });
}

async function captureElementCrop(page, selector, filename, label) {
  await page.locator(selector).screenshot({ path: path.join(output, filename) });
  evidence.screenshots.push(filename);
  const viewport = await page.evaluate(() => ({
    width: innerWidth, height: innerHeight, dpr: devicePixelRatio,
    language: document.documentElement.lang,
    theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }));
  evidence.screenshotMetadata.push({ file: filename, captureScope: 'element-crop', element: selector, label, ...viewport });
}

function seedProfile(appearance, suffix) {
  const isolated = harness.createIsolatedUiHome('owned-superterminal-' + suffix + '-');
  isolated.env.PATH = Array.from(new Set([
    path.dirname(process.execPath), '/Users/mac/.local/bin', '/usr/bin', '/bin'
  ])).join(path.delimiter);
  ownedHomes.push(isolated.owned);
  fs.writeFileSync(path.join(isolated.profile, 'ui-appearance.json'), JSON.stringify({
    schema: 1, theme: appearance.theme, language: appearance.language
  }) + '\n', { mode: 0o600 });
  const botId = 'superterminal_owned_' + suffix;
  const remoteId = 'superterminal_remote_' + suffix;
  const peerId = 'superterminal_peer_' + suffix;
  const terminalHomeRoot = isolated.profile + '.terminal-homes';
  const bot = {
    id: botId, name: '终端验收伙伴 ' + suffix, avatar: 'pal-sprout', color: '#5b8cff',
    model: 'owned-offline-model', providerId: 'owned-offline-profile', harness: 'legacy',
    executionLocation: 'local', agent: null, toolsEnabled: false, containerEnabled: false,
    persona: 'Owned offline SuperTerminal test bot', messages: [], files: [], skills: [],
    channels: { telegram: { connected: false, token: '' } }, memory: { profile: '', journal: [] }
  };
  const remote = {
    ...bot, id: remoteId, name: '远端 Bot（不应显示）', executionLocation: 'node', nodeHostId: 'owned-test-node'
  };
  assert.equal(new Config(isolated.profile).upsertProfile({
    id: 'owned-offline-profile', name: 'Owned offline profile', baseUrl: 'http://127.0.0.1:9/v1',
    model: 'owned-offline-model', apiKey: 'OWNED_OFFLINE_NEVER_CALL'
  }).ok, true);
  new Store(isolated.profile).save({
    bots: [bot, { ...bot, id: peerId, name: '另一位本机伙伴 ' + suffix }, remote], primaryBotId: botId, activeId: botId, view: 'chat', configOpen: false,
    orgMinimal: false, shared: { files: [], skills: [] }
  });
  evidence.isolatedProfiles.push({ profile: isolated.profile, testProcessCodexHome: isolated.env.CODEX_HOME,
    terminalHomeRoot, theme: appearance.theme, language: appearance.language, botId });
  return { ...isolated, terminalHomeRoot, botId, peerId, remoteId };
}

function inspectTerminalHomeBoundary(profile) {
  const root = path.resolve(profile.terminalHomeRoot);
  let stat = null;
  try { stat = fs.lstatSync(root); } catch {}
  const rootWithinProfile = root === profile.profile || root.startsWith(profile.profile + path.sep);
  const rootWithinFixture = root.startsWith(profile.owned + path.sep);
  const exactSibling = root === profile.profile + '.terminal-homes' && path.dirname(root) === profile.owned;
  return {
    root, rootWithinProfile, rootWithinFixture, exactSibling,
    exists: !!stat, ordinaryDirectory: !!stat && stat.isDirectory() && !stat.isSymbolicLink(),
    owner: stat && stat.uid, mode: stat && (stat.mode & 0o777).toString(8),
    realpathMatches: !!stat && fs.realpathSync(root) === root
  };
}

async function captureTerminalOpenFailure(page, botId, label) {
  const diagnostic = { label, at: new Date().toISOString(), screenshot: path.join(output, 'terminal-open-failure-' + label + '.png') };
  const attempt = async operation => {
    try { return await operation(); }
    catch (error) { return { captureError: error.message || String(error) }; }
  };
  diagnostic.dom = await attempt(() => page.evaluate(() => {
    const dialog = document.querySelector('#superterminal-dialog');
    const message = document.querySelector('#superterminal-dialog-message');
    const button = document.querySelector('#superterminal-new');
    const tabs = document.querySelector('#superterminal-terminal-tabs');
    const empty = document.querySelector('#superterminal-empty');
    const describe = element => element ? {
      text: (element.innerText || element.textContent || '').trim().slice(0, 5000),
      state: element.dataset && element.dataset.state || '', role: element.getAttribute('role'),
      ariaLive: element.getAttribute('aria-live'), hidden: !!element.hidden,
      disabled: !!element.disabled, open: !!element.open, visible: !!element.getClientRects().length
    } : null;
    return {
      dialog: describe(dialog), dialogText: (dialog && dialog.innerText || '').trim().slice(0, 8000),
      message: describe(message), newButton: describe(button), tabs: describe(tabs),
      tabCount: document.querySelectorAll('#superterminal-terminal-tabs [role="tab"]').length,
      empty: describe(empty), selectedBot: document.querySelector('#superterminal-bot-select')?.value || '',
      launcher: document.querySelector('#superterminal-launcher-select')?.value || ''
    };
  }));
  diagnostic.screenshotError = await attempt(async () => {
    await page.locator('#superterminal-dialog').screenshot({ path: diagnostic.screenshot });
    evidence.screenshots.push(path.basename(diagnostic.screenshot));
    return null;
  });
  diagnostic.statusAfterUiFailure = await attempt(() => page.evaluate(() => window.grokbot.superterminalStatus()));
  diagnostic.listAfterUiFailure = await attempt(() => page.evaluate(id =>
    window.grokbot.superterminalInvoke({ botId: id, operation: 'list', args: {} }), botId));
  diagnostic.requestId = 'e2e-diagnostic-' + crypto.randomUUID();
  diagnostic.directOpen = await attempt(() => page.evaluate(({ id, requestId }) => Promise.race([
    window.grokbot.superterminalInvoke({ botId: id, operation: 'open', args: { requestId, launcher: 'shell', rows: 25, cols: 100 } }),
    new Promise(resolve => setTimeout(() => resolve({ timedOut: true }), 15000))
  ]), { id: botId, requestId: diagnostic.requestId }));
  diagnostic.statusAfterDirectOpen = await attempt(() => page.evaluate(() => window.grokbot.superterminalStatus()));
  diagnostic.listAfterDirectOpen = await attempt(() => page.evaluate(id =>
    window.grokbot.superterminalInvoke({ botId: id, operation: 'list', args: {} }), botId));
  evidence.terminalOpenDiagnostics.push(diagnostic);
  console.error('SUPERTERMINAL_OPEN_DIAGNOSTIC ' + JSON.stringify({ label, dom: diagnostic.dom,
    directOpen: diagnostic.directOpen, statusAfterDirectOpen: diagnostic.statusAfterDirectOpen }));
  return diagnostic;
}

function findSymlinksByName(root, name) {
  const found = [], pending = [root];
  let visited = 0;
  while (pending.length && visited < 20000) {
    const directory = pending.pop();
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const candidate = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        if (entry.name === name) {
          let realpath = '';
          try { realpath = fs.realpathSync(candidate); } catch {}
          found.push({ path: candidate, target: fs.readlinkSync(candidate), realpath });
        }
      } else if (entry.isDirectory()) {
        pending.push(candidate);
      }
      visited++;
      if (visited >= 20000) break;
    }
  }
  return found;
}

function ancestorNamed(file, name, boundary) {
  let current = path.dirname(file);
  while (current.startsWith(boundary + path.sep)) {
    if (path.basename(current) === name) return current;
    current = path.dirname(current);
  }
  return '';
}

async function launch(profile, label, size) {
  const reservation = verifyHistoryGuiWindow();
  evidence.guiLaunchWindows.push({ label, ...reservation });
  const executablePath = candidateBuild ? path.join(candidateBuild.app, 'Contents/MacOS/OpenBot') : require('electron');
  const app = await _electron.launch({ executablePath, args: candidateBuild ? [] : [root], cwd: root, env: profile.env, timeout: 45000 });
  try {
    const child = app.process();
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    page.on('pageerror', error => evidence.rendererErrors.push({ label, message: error.message }));
    page.on('request', request => {
      if (/^https?:/i.test(request.url())) evidence.rendererHttpRequests.push({ label, url: request.url() });
    });
    await page.locator('#btn-settings').waitFor();
    await (await app.browserWindow(page)).evaluate((win, dimensions) => win.setSize(dimensions.width, dimensions.height), size);
    const identity = await app.evaluate(({ app }) => ({
      appPath: app.getAppPath(), userData: app.getPath('userData'), packaged: app.isPackaged
    }));
    assert.equal(identity.appPath, candidateBuild ? path.join(candidateBuild.app, 'Contents/Resources/app.asar') : root);
    assert.equal(identity.userData, profile.profile);
    assert.equal(identity.packaged, !!candidateBuild);
    await page.locator('#btn-settings').click();
    await page.locator('#set-mask:not(.hidden)').waitFor();
    await page.locator('#set-tab-apps').click();
    await page.locator('#superterminal-status').waitFor();
    await page.locator('#superterminal-section').scrollIntoViewIfNeeded();
    return { app, page, child, identity };
  } catch (error) {
    await app.close().catch(() => {});
    throw error;
  }
}

async function closeAndArchive(session, label) {
  const quit = await gracefulClose(session.app, output, { timeoutMs: 60000 });
  const archive = await preserveProfileArchive({ home: session.profile, output, pid: session.child.pid });
  const codexSymlinkRetained = session.codexSymlinkPath ? (() => {
    const stat = fs.lstatSync(session.codexSymlinkPath);
    return stat.isSymbolicLink() && fs.readlinkSync(session.codexSymlinkPath) === session.codexSymlinkTarget &&
      session.codexSymlinkPath.startsWith(session.terminalHomeRoot + path.sep);
  })() : null;
  const receipt = { label, quit, archive,
    ...(session.codexSymlinkPath ? { terminalHomeRoot: session.terminalHomeRoot, codexSymlinkPath: session.codexSymlinkPath,
      codexSymlinkTarget: session.codexSymlinkTarget, codexSymlinkRetained } : {}) };
  evidence.sessions.push(receipt);
  if (session.codexSymlinkPath) check('Codex temporary CLI symlink remains in the sibling home after normal quit and profile archive',
    archive.ok && codexSymlinkRetained, { archiveOk: archive.ok, ...receipt });
  return receipt;
}

async function waitForPtyOutput(page, botId, terminalId, predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let latest = '';
  while (Date.now() < deadline) {
    latest = await page.evaluate(async ({ botId, terminalId }) => {
      const value = await window.grokbot.superterminalInvoke({ botId, operation: 'read', args: { terminalId, offset: 0 } });
      return value.ok && typeof value.data === 'string' ? value.data : '';
    }, { botId, terminalId });
    if (predicate(latest)) return latest;
    await page.waitForTimeout(200);
  }
  const error = new Error('Timed out waiting for owned PTY output.');
  error.lastOutput = latest.slice(-3000);
  throw error;
}

async function firstPass() {
  const profile = seedProfile({ theme: 'light', language: 'zh-CN' }, 'zh');
  const session = await launch(profile, 'zh-light', { width: 1440, height: 940 });
  session.profile = profile.profile;
  session.terminalHomeRoot = profile.terminalHomeRoot;
  try {
    const { page } = session;
    check('Mounted component follows the Chinese UI locale', await page.locator('#superterminal-title').innerText().then(text => text === 'DSH SuperTerminal') &&
      await page.locator('#superterminal-open').innerText().then(text => /打开 Bot 终端/.test(text)));
    check('Vendored xterm and fit addon load as renderer globals', await page.evaluate(() =>
      typeof window.Terminal === 'function' && typeof window.FitAddon?.FitAddon === 'function'));
    check('Initial plugin status is read without installation or enablement', await page.locator('#superterminal-status').innerText().then(text => text.includes('未安装')));
    await captureFullViewport(page, '01-zh-light-settings-full-window.png', 'settings/apps/zh-CN/light/uninstalled');
    await captureElementCrop(page, '#superterminal-section', '01-zh-light-settings.png', 'settings/apps/zh-CN/light/uninstalled/card-crop');

    await page.locator('#superterminal-install').click();
    await page.locator('#superterminal-enable:visible').waitFor();
    check('Install action persists an installed but disabled plugin', await page.evaluate(async () => {
      const value = await window.grokbot.superterminalStatus();
      return value.ok && value.status.installed && !value.status.enabled;
    }));

    await page.locator('#superterminal-config-details > summary').click();
    await page.locator('#superterminal-rows').fill('25');
    await page.locator('#superterminal-cols').fill('100');
    await page.locator('#superterminal-save-config').click();
    await page.waitForFunction(() => document.querySelector('#superterminal-message').dataset.state === 'ok');
    check('Revision-checked settings save applies only to new terminals', await page.evaluate(async () => {
      const value = await window.grokbot.superterminalStatus();
      return value.ok && value.status.settings.rows === 25 && value.status.settings.cols === 100 && value.status.settings.defaultLauncher === 'shell';
    }));

    const beforeBot = await page.evaluate(async id => {
      const bot = (await window.grokbot.loadState()).bots.find(item => item.id === id);
      return JSON.stringify({ id: bot.id, name: bot.name, model: bot.model, providerId: bot.providerId,
        harness: bot.harness, persona: bot.persona, toolsEnabled: bot.toolsEnabled, containerEnabled: bot.containerEnabled,
        executionLocation: bot.executionLocation, messages: bot.messages });
    }, profile.botId);

    await page.locator('#superterminal-enable').click();
    await page.locator('#superterminal-status[data-state="active"]').waitFor();
    check('Enable action starts the local service explicitly', await page.evaluate(async () => {
      const value = await window.grokbot.superterminalStatus();
      return value.ok && value.status.enabled && value.status.installed;
    }));
    await captureFullViewport(page, '02-zh-light-enabled-settings-full-window.png', 'settings/apps/zh-CN/light/enabled');
    await captureElementCrop(page, '#superterminal-section', '02-zh-light-enabled-settings.png', 'settings/apps/zh-CN/light/enabled/card-crop');
    await page.locator('#superterminal-open').click();
    await page.locator('#superterminal-dialog[open]').waitFor();
    await page.waitForFunction(() => document.querySelectorAll('#superterminal-bot-select option').length >= 2);
    const botOptions = await page.locator('#superterminal-bot-select option').evaluateAll(options => options.map(option => option.value));
    check('Terminal picker contains local personal Bots and excludes remote nodes', botOptions.length === 3 && botOptions.includes(profile.botId) && botOptions.includes(profile.peerId) && !botOptions.includes(profile.remoteId), botOptions);
    const personalDefaults = await page.evaluate(async ({ botId, otherBotId }) => {
      const before = await window.grokbot.superterminalInvoke({ botId, operation: 'settings', args: {} });
      const changed = await window.grokbot.superterminalInvoke({ botId, operation: 'settingsUpdate', args: {
        expectedRevision: before.revision, rows: 31, cols: 110, defaultLauncher: 'shell'
      } });
      const own = await window.grokbot.superterminalInvoke({ botId, operation: 'settings', args: {} });
      const other = await window.grokbot.superterminalInvoke({ botId: otherBotId, operation: 'settings', args: {} });
      return { changed, own, other };
    }, { botId: profile.botId, otherBotId: profile.peerId });
    check('Real IPC saves only the selected BOT’s terminal defaults', personalDefaults.changed.ok && personalDefaults.own.ok && personalDefaults.other.ok &&
      personalDefaults.own.settings.rows === 31 && personalDefaults.own.settings.cols === 110 &&
      personalDefaults.other.settings.rows === 25 && personalDefaults.other.settings.cols === 100, personalDefaults);
    await page.locator('#superterminal-bot-select').selectOption(profile.botId);
    await page.locator('#superterminal-new:enabled').waitFor();
    await page.locator('#superterminal-launcher-select').selectOption('shell');
    await page.locator('#superterminal-new').click();
    try { await page.locator('#superterminal-terminal-tabs [role="tab"]').first().waitFor(); }
    catch (error) {
      await captureTerminalOpenFailure(page, profile.botId, 'zh-light');
      throw error;
    }
    await page.locator('#superterminal-take-control:visible').waitFor();
    const launcherHome = inspectTerminalHomeBoundary(profile);
    evidence.isolatedProfiles.find(item => item.botId === profile.botId).launcherHomeBoundary = launcherHome;
    check('Opening a PTY does not automatically acquire input control',
      await page.locator('#superterminal-take-control').isEnabled() &&
      await page.locator('#superterminal-stop').isVisible() && !(await page.locator('#superterminal-stop').isEnabled()) &&
      await page.locator('#superterminal-send').isDisabled());

    await page.locator('#superterminal-take-control').click();
    await page.locator('#superterminal-command-input:enabled').waitFor();
    const command = "printf '\\033[32mSUPERTERMINAL_E2E_OWNED\\033[0m\\n<script>window.__superterminalInjected = true</script>\\n'";
    await page.locator('#superterminal-command-input').fill(command);
    await page.locator('#superterminal-send').click();
    const terminalId = await page.locator('#superterminal-terminal-tabs [role="tab"]').first().getAttribute('data-terminal-id');
    await page.waitForFunction(async ({ botId, terminalId }) => {
      const value = await window.grokbot.superterminalInvoke({ botId, operation: 'read', args: { terminalId, offset: 0 } });
      return value.ok && value.data.includes('SUPERTERMINAL_E2E_OWNED') && value.data.includes('<script>window.__superterminalInjected = true</script>');
    }, { botId: profile.botId, terminalId });
    await page.waitForTimeout(800);
    await captureFullViewport(page, '03-zh-light-terminal-output-full-window.png', 'superterminal/zh-CN/light/running-output');
    await captureElementCrop(page, '.superterminal-dialog', '03-zh-light-terminal-output.png', 'superterminal/zh-CN/light/running-output/dialog-crop');
    const xtermSurface = await page.evaluate(() => {
      const output = document.querySelector('#superterminal-terminal-output');
      return { xtermRoot: !!output.querySelector('.xterm'), scriptNode: !!output.querySelector('script'), injected: window.__superterminalInjected === true };
    });
    check('Real PTY output passes through xterm without interpreting markup', xtermSurface.xtermRoot && !xtermSurface.scriptNode && !xtermSurface.injected, xtermSurface);
    await page.locator('#superterminal-command-history > summary').click();
    await page.locator('#superterminal-history-search').fill('SUPERTERMINAL_E2E_OWNED');
    await page.locator('#superterminal-history-filter').selectOption('succeeded');
    await page.locator('#superterminal-history-list li[data-command-id]').first().waitFor();
    const historyCommand = await page.locator('#superterminal-history-list li[data-command-id]').first().getAttribute('data-command-id');
    await page.locator('#superterminal-history-search').blur();
    await page.locator(`#superterminal-history-list [data-command-id="${historyCommand}"] [data-history-action="rerun"]`).click();
    await page.waitForFunction(async ({ botId, terminalId }) => {
      const value = await window.grokbot.superterminalInvoke({ botId, operation: 'commands', args: {
        terminalId, query: 'SUPERTERMINAL_E2E_OWNED', status: 'succeeded', lastN: 50
      } });
      return value.ok && value.records.length === 2;
    }, { botId: profile.botId, terminalId });
    check('Real App history search and one visible rerun produce exactly two completed blocks', true);
    await page.locator('#superterminal-history-refresh').click();
    await assertExpandedHistoryTabs(page, 'Chinese light');
    await captureFullViewport(page, '03b-zh-light-history-rerun-full-window.png', 'superterminal/zh-CN/light/history-rerun');
    await captureElementCrop(page, '.superterminal-dialog', '03b-zh-light-history-rerun.png', 'superterminal/zh-CN/light/history-rerun/dialog-crop');
    await page.locator('#superterminal-command-history > summary').click();
    await page.locator('#superterminal-stop:enabled').click();
    await page.locator('#superterminal-dialog-message[data-state="ok"]').filter({ hasText: '终端已停止' }).waitFor();
    await page.waitForFunction(async ({ botId }) => {
      const status = await window.grokbot.superterminalStatus();
      const list = await window.grokbot.superterminalInvoke({ botId, operation: 'list', args: {} });
      return status.ok && status.status.activeTerminals === 0 && list.ok && list.terminals.length === 0;
    }, { botId: profile.botId });
    check('Visible Stop closes the leased terminal and leaves no active PTY', await page.evaluate(async botId => {
      const status = await window.grokbot.superterminalStatus();
      const list = await window.grokbot.superterminalInvoke({ botId, operation: 'list', args: {} });
      return status.ok && status.status.activeTerminals === 0 && list.ok && list.terminals.length === 0;
    }, profile.botId));
    check('Per-Bot CLI homes use a private sibling inside the isolated UI fixture',
      launcherHome.exactSibling && !launcherHome.rootWithinProfile && launcherHome.rootWithinFixture &&
      launcherHome.exists && launcherHome.ordinaryDirectory && launcherHome.owner === process.getuid() &&
      launcherHome.mode === '700' && launcherHome.realpathMatches, launcherHome);
    await page.locator('#superterminal-dialog-close').click();
    await page.locator('#superterminal-dialog').waitFor({ state: 'hidden' });
    await page.locator('#superterminal-disable:visible').click();
    await page.locator('#superterminal-enable:visible').waitFor();
    check('Disable action drains the local PTY service', await page.evaluate(async () => {
      const value = await window.grokbot.superterminalStatus();
      return value.ok && value.status.installed && !value.status.enabled && value.status.activeTerminals === 0;
    }));

    const afterBot = await page.evaluate(async id => {
      const bot = (await window.grokbot.loadState()).bots.find(item => item.id === id);
      return JSON.stringify({ id: bot.id, name: bot.name, model: bot.model, providerId: bot.providerId,
        harness: bot.harness, persona: bot.persona, toolsEnabled: bot.toolsEnabled, containerEnabled: bot.containerEnabled,
        executionLocation: bot.executionLocation, messages: bot.messages });
    }, profile.botId);
    check('Terminal setup and commands leave Bot configuration and chat unchanged', beforeBot === afterBot);
    check('No renderer HTTP(S) requests occurred', evidence.rendererHttpRequests.length === 0, evidence.rendererHttpRequests);
    check('No renderer exceptions occurred', evidence.rendererErrors.length === 0, evidence.rendererErrors);

    const settingsFile = path.join(profile.profile, 'superterminal', 'plugins', 'dsh-superterminal', 'settings.json');
    const persisted = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    check('Plugin settings persist in isolated app data after explicit disable', persisted.installed && !persisted.enabled &&
      persisted.settings.rows === 25 && persisted.settings.cols === 100 && persisted.settings.defaultLauncher === 'shell', persisted);
    check('Per-BOT defaults persist separately from global defaults',
      Object.values(persisted.botSettings).some(settings => settings.rows === 31 && settings.cols === 110));
    if (process.env.OPENBOT_SUPERTERMINAL_REAL_MODELS === '1') {
      evidence.realModelRuntime = await session.app.evaluate(async ({ app }, { helper, evidenceRoot, providerHome }) => {
        const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
        return load(helper).runLiveTerminalAcceptance({ moduleRoot: app.getAppPath(), evidenceRoot, providerHome });
      }, { helper: path.join(root, 'test/superterminal-live-runtime.e2e.js'),
        evidenceRoot: path.join(output, 'real-model-runtime'), providerHome: path.join(process.env.HOME, 'Library/Application Support/openbot') });
      check('Actual App modules run DSH, Pi and API BOT terminal/settings tasks with the configured real model', evidence.realModelRuntime.ok);
    }
    if (candidateBuild) {
      evidence.packagedMcp = await session.app.evaluate(async ({ app }, { helper, evidenceRoot }) => {
        const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
        return load(helper).runPackagedMcpAcceptance({ moduleRoot: app.getAppPath(), evidenceRoot });
      }, { helper: path.join(root, 'test/superterminal-packaged-mcp.e2e.js'),
        evidenceRoot: path.join(evidenceRoot, 'packaged-mcp-' + Date.now()) });
      check('Actual packaged native MCP runs isolated settings and real PTY search/rerun/close', evidence.packagedMcp.ok, evidence.packagedMcp);
    }
    evidence.firstSourceIdentity = session.identity;
  } finally {
    const receipt = await closeAndArchive(session, 'zh-light');
    check('Source UI session exits through normal App quit and profile recovery', receipt.quit.graceful && receipt.quit.exitCode === 0 && receipt.archive.ok);
  }
}

async function englishDarkCompactPass() {
  const profile = seedProfile({ theme: 'dark', language: 'en' }, 'en');
  const session = await launch(profile, 'en-dark-980', { width: 980, height: 760 });
  session.profile = profile.profile;
  session.terminalHomeRoot = profile.terminalHomeRoot;
  try {
    const { page } = session;
    await page.locator('#superterminal-section').scrollIntoViewIfNeeded();
    await page.emulateMedia({ colorScheme: 'dark' });
    check('English copy is loaded after a fresh language session', await page.locator('#superterminal-open').innerText().then(text => text === 'Open Bot terminal') &&
      await page.locator('#superterminal-install').innerText().then(text => text === 'Install plugin'));
    const layout = await page.evaluate(() => {
      const card = document.querySelector('#superterminal-section');
      const rect = card.getBoundingClientRect();
      return { viewport: innerWidth, lang: document.documentElement.lang, background: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
        cardWidth: rect.width, cardScrollWidth: card.scrollWidth, cardClientWidth: card.clientWidth,
        x: rect.x, right: rect.right };
    });
    evidence.compactLayout = layout;
    await captureFullViewport(page, '04-en-dark-980-settings-full-window.png', 'settings/apps/en/dark/980/uninstalled');
    await captureElementCrop(page, '#superterminal-section', '04-en-dark-980-settings.png', 'settings/apps/en/dark/980/uninstalled/card-crop');
    check('Dark 980px settings card fits without horizontal overflow', layout.lang === 'en' && layout.background === '#1d1d1d' &&
      layout.cardWidth > 0 && layout.cardScrollWidth <= layout.cardClientWidth + 1 && layout.x >= 0 && layout.right <= layout.viewport + 1, layout);
    await page.locator('#superterminal-install').click();
    await page.locator('#superterminal-enable:visible').waitFor();
    await page.locator('#superterminal-enable').click();
    await page.locator('#superterminal-status[data-state="active"]').waitFor();
    await page.locator('#superterminal-open').click();
    await page.locator('#superterminal-dialog[open]').waitFor();
    await page.locator('#superterminal-bot-select').selectOption(profile.botId);
    await page.locator('#superterminal-new:enabled').waitFor();
    await page.locator('#superterminal-launcher-select').selectOption('shell');
    await page.locator('#superterminal-new').click();
    await page.locator('#superterminal-terminal-tabs [role="tab"]').first().waitFor();
    await page.locator('#superterminal-take-control:visible').waitFor();
    await page.locator('#superterminal-take-control').click();
    await page.locator('#superterminal-command-input:enabled').waitFor();
    const markerToken = `${process.pid.toString(36)}${Date.now().toString(36)}`;
    const rawMarkers = {
      ready: `SRT-${markerToken}-READY`, arrow: `SRT-${markerToken}-ARROW`,
      enter: `SRT-${markerToken}-ENTER`, interrupt: `SRT-${markerToken}-INTERRUPT`
    };
    const markerBytes = marker => `Buffer.from([${Array.from(marker, char => char.charCodeAt(0)).join(',')}]).toString()`;
    const rawProgram = [
      `const markers={ready:${markerBytes(rawMarkers.ready)},arrow:${markerBytes(rawMarkers.arrow)},enter:${markerBytes(rawMarkers.enter)},interrupt:${markerBytes(rawMarkers.interrupt)}};`,
      'process.stdin.setRawMode(true); process.stdin.resume();',
      'process.stdout.write(markers.ready + "\\r\\n");',
      'process.stdin.on("data", b => {',
      '  if (b.indexOf(Buffer.from([27,91,65])) >= 0) process.stdout.write(markers.arrow + "\\r\\n");',
      '  if (b.includes(13)) process.stdout.write(markers.enter + "\\r\\n");',
      '  if (b.includes(3)) { process.stdout.write(markers.interrupt + "\\r\\n", () => process.exit(0)); }',
      '});'
    ].join('\n');
    const rawCommand = `${process.execPath} -e '${rawProgram}'`;
    await page.locator('#superterminal-command-input').fill(rawCommand);
    await page.locator('#superterminal-send').click();
    const compactTerminalId = await page.locator('#superterminal-terminal-tabs [role="tab"]').first().getAttribute('data-terminal-id');
    let rawReadyOutput;
    try {
      rawReadyOutput = await waitForPtyOutput(page, profile.botId, compactTerminalId, text => text.includes(rawMarkers.ready));
    } catch (error) {
      evidence.rawKeyboardFixtureFailure = await page.evaluate(async ({ botId, terminalId }) => {
        const value = await window.grokbot.superterminalInvoke({ botId, operation: 'read', args: { terminalId, offset: 0 } });
        const sessions = await window.grokbot.superterminalInvoke({ botId, operation: 'list', args: {} });
        return { readOk: value.ok, output: String(value.data || '').slice(-3000), sessions: sessions.terminals };
      }, { botId: profile.botId, terminalId: compactTerminalId }).catch(readError => ({ readError: readError.message }));
      evidence.rawKeyboardFixtureFailure.timeoutOutput = error.lastOutput || '';
      await page.locator('.superterminal-dialog').screenshot({ path: path.join(output, '05-en-dark-980-keyboard-fixture-failure.png') });
      evidence.screenshots.push('05-en-dark-980-keyboard-fixture-failure.png');
      throw error;
    }
    check('Shell starts a raw-keyboard fixture inside the real PTY', rawReadyOutput.length > 0,
      { readLength: rawReadyOutput.length });
    await page.locator('#superterminal-terminal-output .superterminal-xterm-pane').click();
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Control+C');
    const keyboardMarkers = [rawMarkers.arrow, rawMarkers.enter, rawMarkers.interrupt];
    const rawKeysOutput = await waitForPtyOutput(page, profile.botId, compactTerminalId,
      text => keyboardMarkers.every(marker => text.includes(marker)));
    check('xterm forwards ArrowUp, Enter and Ctrl-C to a real interactive PTY', true,
      { markersFound: keyboardMarkers.map(marker => rawKeysOutput.includes(marker)) });
    const terminalViewport = await page.evaluate(() => {
      const output = document.querySelector('#superterminal-terminal-output');
      const pane = output.querySelector('.superterminal-xterm-pane');
      const rect = output.getBoundingClientRect();
      const term = pane && pane.querySelector('.xterm');
      return { viewport: innerWidth, width: rect.width, height: rect.height, xterm: !!term, overflow: output.scrollWidth > output.clientWidth };
    });
    evidence.compactTerminalLayout = terminalViewport;
    // Give xterm a render frame after the PTY read confirms the bytes arrived.
    await page.waitForTimeout(300);
    await captureFullViewport(page, '05-en-dark-980-interactive-terminal-full-window.png', 'superterminal/en/dark/980/interactive-shell');
    await captureElementCrop(page, '.superterminal-dialog', '05-en-dark-980-interactive-terminal.png', 'superterminal/en/dark/980/interactive-shell/dialog-crop');
    check('English dark 980px xterm pane fits and renders an interactive PTY', terminalViewport.viewport === 980 &&
      terminalViewport.width > 0 && terminalViewport.height >= 170 && terminalViewport.xterm && !terminalViewport.overflow, terminalViewport);
    await page.locator('#superterminal-command-history > summary').click();
    await page.locator('#superterminal-history-refresh').click();
    await page.waitForTimeout(350);
    await assertExpandedHistoryTabs(page, 'English dark 980px');
    await captureFullViewport(page, '05b-en-dark-980-history-full-window.png', 'superterminal/en/dark/980/history-expanded');
    await captureElementCrop(page, '.superterminal-dialog', '05b-en-dark-980-history.png', 'superterminal/en/dark/980/history-expanded/dialog-crop');
    await page.locator('#superterminal-command-history > summary').click();
    await page.waitForTimeout(800);
    await page.locator('#superterminal-stop:enabled').click();
    await page.locator('#superterminal-dialog-message[data-state="ok"]').filter({ hasText: 'Terminal stopped' }).waitFor();
    await page.waitForFunction(async ({ botId }) => {
      const status = await window.grokbot.superterminalStatus();
      const list = await window.grokbot.superterminalInvoke({ botId, operation: 'list', args: {} });
      return status.ok && status.status.activeTerminals === 0 && list.ok && list.terminals.length === 0;
    }, { botId: profile.botId });
    const codexAvailable = await page.evaluate(async () => {
      const value = await window.grokbot.superterminalStatus();
      return value.ok && value.status.launchers.some(item => item.id === 'codex' && item.available === true);
    });
    if (codexAvailable) {
      await page.locator('#superterminal-launcher-select').selectOption('codex');
      await page.locator('#superterminal-new:enabled').waitFor();
      await page.locator('#superterminal-new').click();
      await page.locator('#superterminal-terminal-tabs [role="tab"]').first().waitFor();
      const codexTerminalId = await page.locator('#superterminal-terminal-tabs [role="tab"]').first().getAttribute('data-terminal-id');
      const codexHomeBoundary = inspectTerminalHomeBoundary(profile);
      evidence.isolatedProfiles.find(item => item.botId === profile.botId).launcherHomeBoundary = codexHomeBoundary;
      const readCodexStartup = () => page.evaluate(async ({ botId, terminalId }) => {
          const sessions = await window.grokbot.superterminalInvoke({ botId, operation: 'list', args: {} });
          const value = await window.grokbot.superterminalInvoke({ botId, operation: 'read', args: { terminalId, offset: 0 } });
          const terminal = sessions.ok && sessions.terminals.find(item => item.id === terminalId);
          const output = value.ok && typeof value.data === 'string' ? value.data : '';
          return { state: terminal && terminal.state || '', bytes: output.length, output,
            readOk: value.ok, terminalFound: !!terminal, launcher: terminal && terminal.launcher || '' };
        }, { botId: profile.botId, terminalId: codexTerminalId });
      let codexStartupEvidence = { state: '', bytes: 0, output: '', readOk: false, terminalFound: false, launcher: '' };
      const codexStartDeadline = Date.now() + 30000;
      while (Date.now() < codexStartDeadline) {
        codexStartupEvidence = await readCodexStartup();
        if (codexStartupEvidence.state === 'running') break;
        if (codexStartupEvidence.state === 'exited' || codexStartupEvidence.state === 'closed') break;
        await page.waitForTimeout(500);
      }
      const codexStartupError = /Error finding codex home|CODEX_HOME points to .* does not exist/i.test(codexStartupEvidence.output);
      const codexStartPassed = codexStartupEvidence.state === 'running' && codexStartupEvidence.readOk &&
        codexStartupEvidence.terminalFound && !codexStartupError;
      if (codexStartupEvidence.state === 'running' && !codexStartupError) {
        const takeControl = page.locator('#superterminal-take-control:visible');
        if (await takeControl.count()) await takeControl.click();
        const codexUiDeadline = Date.now() + 20000;
        let renderedCodexText = '';
        while (Date.now() < codexUiDeadline) {
          await page.waitForTimeout(500);
          renderedCodexText = await page.locator('#superterminal-terminal-output .xterm-rows').innerText().catch(() => '');
          if (/openai|codex|sign.?in|authenticat|welcome|theme|provider/i.test(renderedCodexText)) break;
          codexStartupEvidence = await readCodexStartup();
          if (codexStartupEvidence.state === 'exited' || codexStartupEvidence.state === 'closed') break;
        }
        codexStartupEvidence.renderedTextTail = renderedCodexText.slice(-1200);
      }
      codexStartupEvidence.outputTail = codexStartupEvidence.output.slice(-2000);
      delete codexStartupEvidence.output;
      evidence.codexStartupAttempt = { terminalId: codexTerminalId, testProcessCodexHome: profile.env.CODEX_HOME,
        ...codexStartupEvidence, loginInitiated: false, promptSent: false };
      await captureFullViewport(page, '06-en-dark-980-codex-startup-full-window.png', 'superterminal/en/dark/980/codex-first-run-unauthenticated');
      await captureElementCrop(page, '.superterminal-dialog', '06-en-dark-980-codex-startup.png', 'superterminal/en/dark/980/codex-first-run-unauthenticated/dialog-crop');
      let codexStopPassed = false;
      if (codexStartupEvidence.state === 'running') {
        const takeControl = page.locator('#superterminal-take-control:visible');
        if (await takeControl.count()) await takeControl.click();
        const stop = page.locator('#superterminal-stop:enabled');
        if (await stop.count()) {
          await stop.click();
          await page.locator('#superterminal-dialog-message[data-state="ok"]').filter({ hasText: 'Terminal stopped' }).waitFor();
        }
      }
      await page.waitForFunction(async ({ botId }) => {
        const status = await window.grokbot.superterminalStatus();
        const list = await window.grokbot.superterminalInvoke({ botId, operation: 'list', args: {} });
        return status.ok && status.status.activeTerminals === 0 && list.ok && list.terminals.length === 0;
      }, { botId: profile.botId });
      codexStopPassed = true;
      const codexLinks = findSymlinksByName(profile.terminalHomeRoot, 'apply_patch');
      const expectedCodexExecutable = fs.realpathSync('/Users/mac/.local/bin/codex');
      const codexLink = codexLinks.find(link => link.realpath === expectedCodexExecutable &&
        link.path.startsWith(profile.terminalHomeRoot + path.sep));
      evidence.codexStartupAttempt.terminalHomeRoot = profile.terminalHomeRoot;
      evidence.codexStartupAttempt.codexSymlinks = codexLinks;
      evidence.codexStartupAttempt.symlinkInsideSibling = !!codexLink;
      if (codexLink) {
        evidence.codexStartupAttempt.codexHome = ancestorNamed(codexLink.path, '.codex', profile.terminalHomeRoot);
        session.codexSymlinkPath = codexLink.path;
        session.codexSymlinkTarget = codexLink.target;
      }
      check('Codex CLI home root stays private and outside the business profile',
        codexHomeBoundary.exactSibling && !codexHomeBoundary.rootWithinProfile && codexHomeBoundary.rootWithinFixture &&
        codexHomeBoundary.exists && codexHomeBoundary.ordinaryDirectory && codexHomeBoundary.owner === process.getuid() &&
        codexHomeBoundary.mode === '700' && codexHomeBoundary.realpathMatches, codexHomeBoundary);
      check('Codex starts in the private launcher home without a CODEX_HOME path failure', codexStartPassed,
        { state: codexStartupEvidence.state, bytes: codexStartupEvidence.bytes, readOk: codexStartupEvidence.readOk,
          terminalFound: codexStartupEvidence.terminalFound, startupError: codexStartupError });
      check('Codex apply_patch symlink is retained only in the private sibling launcher home', !!codexLink,
        { terminalHomeRoot: profile.terminalHomeRoot, codexLinks });
      check('Available Codex launcher renders its real first-run TUI in an isolated terminal', codexStartupEvidence.state === 'running' &&
        codexStartupEvidence.bytes > 0 && /openai|codex|sign.?in|authenticat|welcome|theme|provider/i.test(codexStartupEvidence.renderedTextTail || ''), codexStartupEvidence);
      check('Stop drains the isolated Codex PTY and closes its terminal', codexStopPassed);
    } else {
      evidence.checks.push({ name: 'Codex launcher startup not exercised', details: 'The local host did not report the codex executable as available.' });
      console.log('SKIP Codex launcher startup: codex executable unavailable');
    }
    await page.locator('#superterminal-dialog-close').click();
    await page.locator('#superterminal-dialog').waitFor({ state: 'hidden' });
    await page.locator('#superterminal-disable:visible').click();
    await page.locator('#superterminal-enable:visible').waitFor();
    check('No renderer exceptions occurred in compact English session', evidence.rendererErrors.filter(error => error.label === 'en-dark-980').length === 0);
  } finally {
    const receipt = await closeAndArchive(session, 'en-dark-980');
    check('Compact visual session exits through normal App quit and profile recovery', receipt.quit.graceful && receipt.quit.exitCode === 0 && receipt.archive.ok);
  }
}

(async () => {
  try {
    await firstPass();
    await englishDarkCompactPass();
    evidence.ok = true;
  } catch (error) {
    failure = error;
    evidence.failure = error.stack || error.message;
    for (const session of evidence.sessions) void session;
    evidence.ok = false;
  } finally {
    for (const owned of ownedHomes) {
      if (!failure) {
        try { harness.removeOwnedUiHome(owned); }
        catch (error) { failure ||= error; evidence.ok = false; evidence.cleanupFailure ||= error.stack || error.message; }
      }
    }
    evidence.ownedProfilesRemoved = ownedHomes.map(owned => !fs.existsSync(owned));
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
  }
  if (failure) throw failure;
  console.log('SUPERTERMINAL_SOURCE_UI_OK ' + output);
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
