'use strict';

// Actual signed candidate, real renderer/preload/host/manager. The native
// chooser result alone is supplied by a fixture; no model/account is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { fingerprint } = require('../src/build-fingerprint');
const { Store } = require('../src/store');
const { componentRootForProfile } = require('../src/office-runtime-paths');
const { defaultRelease, NATIVE_EXECUTABLE, engineDirectory, verifyEngineSync } = require('../src/office-runtime-integrity');
const { verifyPackagedApp } = require('../scripts/release-check');
const { appAction } = require('./ui-helpers');
const { gracefulClose } = require('./org-chart-fixtures');
const { preserveProfileArchive, diagnoseOwnedPid } = require('./unified-ui-archive-helper');

const root = path.resolve(__dirname, '..');
const volume = '/Volumes/SanDisk', builds = volume + '/OpenBot/build-runs';
const evidenceParent = volume + '/OpenBot/dependency-dedupe-20261109/evidence';
const evidenceRoot = evidenceParent + '/round3-native';
const fixture = evidenceParent + '/round3-office-fixtures/input/office-docx.docx';
const pdfText = evidenceParent + '/round3-office-fixtures/baseline/tmp/pdf-text';
const lsregister = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
const usage = 'node test/office-runtime-native.e2e.cjs [--preflight] [--download] <managed OpenBot.app> <release-check.json> <ASAR SHA-256> [official .tgz (offline only)] <fresh round3-native/run>';
if (process.argv.slice(2).length === 1 && process.argv[2] === '--help') { console.log(usage); process.exit(0); }
const args = process.argv.slice(2);
const flags = new Set();
while (args[0]?.startsWith('--')) {
  const flag = args.shift();
  assert(['--preflight', '--download'].includes(flag) && !flags.has(flag), usage);
  flags.add(flag);
}
const preflight = flags.has('--preflight'), online = flags.has('--download');
assert.equal(args.length, online ? 4 : 5, usage);
const [candidate, releaseReceipt, asarSha] = args;
const out = args.at(-1), inputArchive = online ? undefined : args[3];
const pin = new URL(defaultRelease.url);

function physical(file, directory = false) {
  assert.equal(path.resolve(file), file, 'An exact absolute path is required: ' + file);
  const stat = fs.lstatSync(file);
  assert(!stat.isSymbolicLink() && fs.realpathSync(file) === file && (directory ? stat.isDirectory() : stat.isFile()),
    'Expected a physical ' + (directory ? 'directory: ' : 'file: ') + file);
  return stat;
}
const digest = (file, algorithm = 'sha256', encoding = 'hex') =>
  createHash(algorithm).update(fs.readFileSync(file)).digest(encoding);

function verifyVolume() {
  physical(volume, true);
  const plist = execFileSync('/usr/sbin/diskutil', ['info', '-plist', volume], { timeout: 10000 });
  const extract = key => execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', '-'], { input: plist, encoding: 'utf8' }).trim();
  assert.equal(extract('MountPoint'), volume);
  assert.equal(extract('FilesystemType'), 'apfs');
  assert.equal(extract('VolumeUUID'), 'D7B5671D-0661-4446-8AEF-08F7345F662B');
  assert.equal(extract('Writable'), 'true');
  assert(Number(extract('APFSContainerFree')) >= 10 * 1024 ** 3, 'Expected at least 10 GiB free on SanDisk');
  fs.accessSync(volume, fs.constants.W_OK);
}

async function admit() {
  verifyVolume();
  physical(builds, true);
  assert(/^build\.[^/]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/.test(path.relative(builds, candidate)),
    'Only an explicit managed SanDisk candidate is eligible');
  physical(candidate, true);
  assert(releaseReceipt.startsWith(volume + '/OpenBot/'), 'Release receipt must be on verified SanDisk');
  physical(releaseReceipt);
  if (online) {
    assert.equal(pin.origin, 'https://registry.npmjs.org');
    assert.equal(pin.href, defaultRelease.url);
    assert(!pin.username && !pin.password && !pin.search && !pin.hash && pin.pathname.endsWith('.tgz'), 'Exact pinned registry archive URL required');
  } else {
    assert(inputArchive.startsWith(volume + '/OpenBot/'), 'Offline fixture must be on verified SanDisk');
    physical(inputArchive);
    assert(inputArchive.endsWith('.tgz') && fs.statSync(inputArchive).size === defaultRelease.archiveBytes, 'Pinned Office .tgz size');
    assert.equal(digest(inputArchive), defaultRelease.archiveSha256, 'Pinned Office .tgz SHA-256');
    assert.equal(digest(inputArchive, 'sha512', 'base64'), defaultRelease.archiveSha512, 'Pinned Office .tgz SHA-512');
  }
  const archive = path.join(candidate, 'Contents/Resources/app.asar');
  const executable = path.join(candidate, 'Contents/MacOS/OpenBot');
  physical(archive); physical(executable);
  assert(/^[a-f0-9]{64}$/.test(asarSha), 'Independent candidate ASAR SHA-256 required');
  assert.equal(digest(archive), asarSha, 'Candidate ASAR differs from the explicitly pinned artifact');
  const asar = await import('@electron/asar');
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json'));
  const receipt = JSON.parse(fs.readFileSync(releaseReceipt));
  assert(receipt.ok && ['signed-app-candidate', 'app-and-dmg'].includes(receipt.artifact), 'Successful release-check receipt required');
  assert.equal(receipt.app, candidate);
  for (const field of ['version', 'sourceSha256', 'productionSha256', 'uiBaseline', 'officeRuntime']) assert.deepEqual(receipt[field], build[field], field);
  assert.equal(build.officeRuntime?.omitted?.archiveSha256, defaultRelease.archiveSha256, 'Candidate must use the reviewed on-demand Office engine');
  assert.equal(build.sourceSha256, fingerprint(root).sourceSha256, 'Current source does not match the signed candidate');
  verifyPackagedApp(asar, archive, build, require('../package.json'), require('../package-lock.json'));
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', candidate], { timeout: 60000, stdio: 'pipe' });
  if (!online) {
    physical(fixture); physical(pdfText);
    assert.equal(digest(fixture), '18d493de68e74c18e9d2a5303be800395d9d6843a98123f61c98c82f0b5adaa5');
    fs.accessSync(pdfText, fs.constants.X_OK);
  }
  assert.equal(path.dirname(out), evidenceRoot, 'Use a fresh direct child of round3-native for evidence');
  assert(/^[A-Za-z0-9_-]+$/.test(path.basename(out)), 'Invalid evidence run name');
  assert(!fs.lstatSync(out, { throwIfNoEntry: false }), 'Evidence run directory must not exist');
  return { archive, executable, version: build.version, sourceSha256: build.sourceSha256, productionSha256: build.productionSha256,
    executableSha256: digest(executable), asarSha256: asarSha, officeArchiveSha256: defaultRelease.archiveSha256 };
}

const profile = path.join(out, 'profile'), home = path.join(out, 'home');
const report = { schema: 'openbot.office-runtime-native/1', ok: false, mode: online ? 'online' : 'offline', candidate, profile,
  checks: [], launches: [], archives: [], screenshots: [], proxyRequests: [], errors: [] };
const save = () => fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
function pass(name, detail) { report.checks.push({ name, detail }); console.log('PASS ' + name); save(); }
let active, proxy, env, admitted, started = false;

function candidatePids() {
  return execFileSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 10000, maxBuffer: 8 * 1024 * 1024 })
    .split('\n').map(line => line.match(/^\s*(\d+)\s+(.*)$/)).filter(row =>
      row && (row[2] === admitted.executable || row[2].startsWith(admitted.executable + ' '))).map(row => Number(row[1]));
}

async function unregisterCandidate() {
  assert.equal(report.archives.length, online ? 1 : 2, 'Require verified archives before unregistering');
  assert.deepEqual(candidatePids(), [], 'Refuse unregistering a live candidate');
  report.launchServices = { exactCandidate: candidate, operation: 'unregister', exitCode: null };
  execFileSync(lsregister, ['-u', candidate], { timeout: 10000, stdio: 'pipe' });
  report.launchServices.exitCode = 0;
  save();
}

async function setup() {
  physical(evidenceParent, true); physical(evidenceRoot, true);
  physical(os.tmpdir(), true);
  assert(os.tmpdir().startsWith(evidenceRoot + '/'), 'Driver TMPDIR must be inside verified round3-native');
  fs.mkdirSync(out, { mode: 0o700 }); started = true;
  env = { HOME: home, CFFIXED_USER_HOME: home, OPENBOT_USERDATA: profile, CODEX_HOME: path.join(out, 'codex'),
    XDG_CONFIG_HOME: path.join(out, 'config'), XDG_DATA_HOME: path.join(out, 'data'), XDG_CACHE_HOME: path.join(out, 'cache'),
    XDG_STATE_HOME: path.join(out, 'state'), TMPDIR: path.join(out, 'tmp'),
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', TZ: 'UTC',
    OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]', NODE_USE_ENV_PROXY: '1' };
  for (const dir of new Set(Object.values(env).filter(value => value.startsWith(out + '/')))) fs.mkdirSync(dir, { mode: 0o700 });
  const id = 'office-native-fixture';
  assert(new Store(profile).save({ bots: [{ id, name: 'Office fixture', avatar: 'orbit', model: '', harness: 'legacy',
    providerId: '', toolsEnabled: false, messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } }],
  activeId: id, primaryBotId: id, view: 'chat', configOpen: false }).ok);
  fs.writeFileSync(path.join(profile, 'config.json'), '{}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, language: 'en', theme: 'light' }), { mode: 0o600 });
  const deny = kind => { report.proxyRequests.push({ launch: active?.record.label || 'startup', kind }); };
  proxy = http.createServer((_request, response) => { deny('http'); response.writeHead(403).end(); });
  proxy.on('connect', (_request, socket) => { deny('connect'); socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); });
  proxy.on('upgrade', (_request, socket) => { deny('upgrade'); socket.destroy(); });
  await new Promise((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve); });
  const localProxy = 'http://127.0.0.1:' + proxy.address().port;
  Object.assign(env, { HTTP_PROXY: localProxy, HTTPS_PROXY: localProxy, ALL_PROXY: localProxy, NO_PROXY: '' });
  report.componentRoot = componentRootForProfile(profile);
  report.admission = admitted; save();
}

async function launch(label, chooserEnabled) {
  assert.equal(digest(admitted.archive), admitted.asarSha256, 'ASAR changed before candidate launch');
  assert.equal(digest(admitted.executable), admitted.executableSha256, 'Candidate executable changed before launch');
  assert.deepEqual(candidatePids(), [], 'Candidate is already running');
  const record = { label, attempts: [], chooserCalls: [] };
  report.launches.push(record);
  const resolverRules = 'MAP * ~NOTFOUND, EXCLUDE localhost' + (online ? ', EXCLUDE 127.0.0.1, EXCLUDE ' + pin.hostname : '');
  const app = await _electron.launch({ executablePath: admitted.executable, cwd: out, env, timeout: 45000,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--host-resolver-rules=' + resolverRules, '--proxy-server=' + env.HTTP_PROXY, '--proxy-bypass-list=<-loopback>'] });
  const child = app.process(), pid = child.pid;
  record.events = [];
  const event = (name, detail = {}) => {
    const item = { name, at: new Date().toISOString(), ...detail };
    record.events.push(item);
    fs.appendFileSync(path.join(out, 'electron-' + pid + '.events.jsonl'), JSON.stringify(item) + '\n', { mode: 0o600 });
  };
  const alreadyExited = () => child.exitCode !== null || child.signalCode !== null;
  const exited = new Promise(resolve => {
    const observed = (code, signal) => { record.exit = { code, signal }; event('child-exit', record.exit); resolve(record.exit); };
    if (alreadyExited()) observed(child.exitCode, child.signalCode);
    else child.once('exit', observed);
  });
  active = { app, record, pid, child, exited };
  app.once('close', () => { record.appClosed = true; event('electron-application-close'); });
  child.once('close', (code, signal) => event('child-close', { code, signal }));
  record.stdio = {};
  for (const channel of ['stdout', 'stderr']) {
    const file = 'electron-' + pid + '.' + channel + '.log';
    record.stdio[channel] = { file, bytes: 0, retained: 0 };
    fs.writeFileSync(path.join(out, file), '', { mode: 0o600 });
    child[channel]?.on('data', data => {
      const stream = record.stdio[channel], bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
      stream.bytes += bytes.length;
      const kept = bytes.subarray(0, Math.max(0, 1024 * 1024 - stream.retained));
      if (kept.length) { fs.appendFileSync(path.join(out, file), kept); stream.retained += kept.length; }
    });
  }
  event('electron-application-attached');
  record.pid = pid;
  record.probeFile = path.join(out, 'office-probe-' + pid + '.json');
  record.dialogLog = path.join(out, 'office-dialogs-' + pid + '.jsonl');
  record.identity = await app.evaluate(({ app, BrowserWindow, dialog }, options) => {
    const fs = process.getBuiltinModule('node:fs');
    const diagnostics = process.getBuiltinModule('node:diagnostics_channel');
    if (!app.isPackaged || fs.realpathSync(process.execPath) !== options.executable ||
      app.getAppPath() !== options.archive || app.getPath('userData') !== options.profile) throw new Error('Wrong candidate or profile');
    const probe = globalThis.__officeNativeAcceptance = { chooserCalls: [], attempts: [], mode: 'cancel' };
    app.once('quit', () => fs.writeFileSync(options.probeFile, JSON.stringify(probe), { mode: 0o600, flag: 'wx' }));
    for (const channel of ['undici:request:create', 'http.client.request.start']) diagnostics.channel(channel).subscribe(() => probe.attempts.push(channel));
    for (const method of ['showErrorBox', 'showMessageBox', 'showMessageBoxSync']) {
      const original = dialog[method];
      dialog[method] = function (...args) {
        const optionsArg = args.at(-1);
        const title = method === 'showErrorBox' ? args[0] : optionsArg?.title;
        const message = method === 'showErrorBox' ? args[1] : optionsArg?.message;
        fs.appendFileSync(options.dialogLog, JSON.stringify({ method, title: String(title || '').slice(0, 300),
          message: String(message || '').slice(0, 2400), at: new Date().toISOString() }) + '\n', { mode: 0o600 });
        return original.apply(this, args);
      };
    }
    if (options.chooserEnabled) {
      const original = dialog.showOpenDialog;
      dialog.showOpenDialog = async (...args) => {
        const config = args.at(-1), expected = /Office/.test(config?.title || '') &&
          config?.filters?.some(filter => filter.extensions?.includes('tgz'));
        if (!expected) return original.apply(dialog, args);
        if (!BrowserWindow.getAllWindows().includes(args[0])) throw new Error('Office chooser did not attach to an owned window');
        probe.chooserCalls.push({ mode: probe.mode, extensions: config.filters.map(filter => filter.extensions) });
        return probe.mode === 'select' ? { canceled: false, filePaths: [options.inputArchive] } : { canceled: true, filePaths: [] };
      };
    }
    return { executable: process.execPath, archive: app.getAppPath(), profile: app.getPath('userData'), version: app.getVersion() };
  }, { profile, archive: admitted.archive, executable: admitted.executable, inputArchive, chooserEnabled,
    probeFile: record.probeFile, dialogLog: record.dialogLog });
  assert.equal(record.identity.version, admitted.version);
  const page = active.page = await app.firstWindow();
  event('first-window');
  page.once('close', () => event('page-close'));
  page.on('pageerror', error => report.errors.push({ label, message: error.message }));
  await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
  // Accessing defaultSession can create Chromium files during the real
  // first-run profile snapshot. The proxy is active from launch; attach this
  // observation hook only after the product opens its first window.
  record.sessionNetwork = await app.evaluate(async ({ session }, options) => {
    const probe = globalThis.__officeNativeAcceptance;
    const filter = { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] };
    const isolated = session.defaultSession, request = isolated.webRequest;
    probe.download = { armed: false, allowed: [], responses: [], errors: [] };
    request.onBeforeRequest(filter, (details, callback) => {
      if (options.online && probe.download.armed && !probe.download.allowed.length &&
          details.method === 'GET' && details.url === options.url) {
        const allowed = { id: details.id, method: details.method, url: details.url, resourceType: details.resourceType };
        probe.download.allowed.push(allowed);
        callback({ cancel: false }); return;
      }
      probe.attempts.push('electron-webRequest'); callback({ cancel: true });
    });
    if (options.online) {
      request.onCompleted(filter, details => {
        if (!probe.download.allowed.some(allowed => allowed.id === details.id)) return;
        const headers = details.responseHeaders || {};
        const contentLength = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-length')?.[1]?.[0];
        probe.download.responses.push({ id: details.id, url: details.url, status: details.statusCode,
          contentLength: contentLength === undefined ? null : Number(contentLength), fromCache: details.fromCache });
      });
      request.onErrorOccurred(filter, details => {
        if (probe.download.allowed.some(allowed => allowed.id === details.id)) {
          probe.download.errors.push({ id: details.id, url: details.url, error: details.error });
        }
      });
      // Keep the guard in place before allowing direct TLS in this isolated
      // session. Node networking still uses the harness deny proxy.
      await isolated.setProxy({ mode: 'direct' });
      await isolated.closeAllConnections();
      return { requestedMode: 'direct', resolvedProxy: await isolated.resolveProxy(options.url) };
    }
    return { requestedMode: 'deny' };
  }, { online, url: pin.href });
  if (online) assert.equal(record.sessionNetwork.resolvedProxy, 'DIRECT', 'Fixture did not resolve the pinned URL directly');
  event('session-observer-after-first-window');
  page.setDefaultTimeout(10000);
  await page.locator('#chat-input').waitFor();
  record.runtime = (await page.evaluate(() => window.grokbot.info())).runtime;
  assert.equal(record.runtime.build.status, 'manifest-recorded');
  assert.equal(record.runtime.build.sourceSha256, admitted.sourceSha256);
  await (await app.browserWindow(page)).evaluate(window => window.setSize(1200, 900));
  // Initialize the owned workspace through its real read IPC so shutdown must
  // produce and verify a profile archive rather than reporting an unused DB.
  const workspace = await page.evaluate(() => window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 }));
  assert.equal(workspace.ok, true, 'Owned workspace read IPC required: ' + workspace.code);
  save(); return page;
}

const status = page => page.evaluate(() => window.grokbot.officeRuntimeAction({ action: 'status' }));
const office = page => page.locator('#set-panel-apps #office-runtime-root');
async function enter(page) {
  await appAction(page, '#btn-settings');
  await page.locator('#set-tab-apps').click();
  await office(page).getByRole('heading', { name: 'Office documents', exact: true }).waitFor();
}
async function waitStatus(page, expected) {
  await page.waitForFunction(text => document.querySelector('#office-runtime-root .desktop-plugin-status')?.textContent === text &&
    document.querySelector('#office-runtime-root')?.getAttribute('aria-busy') === 'false', expected, { timeout: 90000 });
}
async function screenshot(page, label, theme) {
  await page.locator('#set-tab-general').click();
  await page.locator('#set-theme:enabled').selectOption(theme);
  await page.waitForFunction(async theme => (await window.grokbot.getAppearance()).effective === theme, theme);
  await page.waitForFunction(theme => matchMedia('(prefers-color-scheme: dark)').matches === (theme === 'dark'), theme);
  await page.locator('#set-tab-apps').click();
  await office(page).getByRole('heading', { name: 'Office documents', exact: true }).waitFor();
  await office(page).evaluate(element => element.scrollIntoView({ block: 'center' }));
  const filename = label + '-' + theme + '.png';
  await page.screenshot({ path: path.join(out, filename), animations: 'disabled' });
  report.screenshots.push({ filename, theme, background: await office(page).evaluate(element => getComputedStyle(element.parentElement).backgroundColor) });
}

async function close() {
  if (!active) return;
  const { app, record, pid, child, exited } = active;
  if (record.appClosed || child.exitCode !== null || child.signalCode !== null) {
    const early = await Promise.race([exited, new Promise(resolve => setTimeout(() => resolve(null), 2000).unref())]);
    record.quit = { graceful: false, requested: false, alreadyClosed: true, exit: early };
    if (!early) await diagnoseOwnedPid({ child, output: out, entry: record });
    else active = undefined;
    save();
    throw new Error('Candidate closed before the harness requested normal quit; original exit and startup diagnostics retained');
  }
  try {
    const probe = await app.evaluate(() => globalThis.__officeNativeAcceptance || {}).catch(() => ({}));
    record.attempts = probe.attempts || [];
    record.chooserCalls = probe.chooserCalls || [];
    if (online && probe.download) record.download = probe.download;
    record.quit = await gracefulClose(app, out, { timeoutMs: 45000 });
    if (record.identity) {
      const finalProbe = JSON.parse(fs.readFileSync(record.probeFile));
      record.attempts = finalProbe.attempts;
      record.chooserCalls = finalProbe.chooserCalls;
      if (online && finalProbe.download) record.download = finalProbe.download;
    }
  } catch (error) {
    record.quit = error.quitProof || { error: error.message };
    await diagnoseOwnedPid({ child, output: out, entry: record });
    throw error;
  } finally { save(); }
  active = undefined;
  const archive = await preserveProfileArchive({ home: profile, output: out, pid });
  report.archives.push({ pid, status: archive.status.status, directory: archive.preservedArchive, verified: archive.copiedVerification?.valid });
  save();
  assert.equal(archive.status.status, 'complete', 'Normal quit must archive the owned workspace profile');
  assert.equal(archive.copiedVerification?.valid, true, 'Copied profile archive did not verify');
  assert(!archive.files.some(row => /(?:\.openbot-components|libreoffice-kit)/.test(row.path)), 'Office engine entered the profile archive');
}

async function inProcessPDF() {
  const outputs = { virtual: path.join(out, 'in-process-asar-docx.pdf'), physical: path.join(out, 'in-process-unpacked-docx.pdf') };
  const result = await active.app.evaluate(async ({ app }, paths) => {
    const path = process.getBuiltinModule('node:path'), fs = process.getBuiltinModule('node:fs');
    const virtualRoot = app.getAppPath();
    const physicalRoot = path.join(process.resourcesPath, 'app.asar.unpacked');
    const require = process.getBuiltinModule('node:module').createRequire(path.join(virtualRoot, 'main.js'));
    const resolverName = 'src/office-runtime-resolver.cjs';
    const physicalResolver = require(path.join(physicalRoot, resolverName));
    const virtualResolver = require(path.join(virtualRoot, resolverName));
    if (physicalResolver !== virtualResolver) throw new Error('ASAR and unpacked resolver must share the same module instance');
    const enginePackage = physicalResolver.resolveEnginePackage(paths.engineName);
    if (virtualResolver.resolveEnginePackage(paths.engineName) !== enginePackage) throw new Error('ASAR resolver selected a different component');
    const conversions = {};
    for (const [key, base] of Object.entries({ virtual: virtualRoot, physical: physicalRoot })) {
      const kit = require(path.join(base, 'node_modules/@deepseek-ai/libreoffice-kit/lib/index.js'));
      const runtime = await kit.discoverRuntime();
      const converter = await kit.createConverter({ timeoutMs: 30000, fontMetadataCacheDirectory: false,
        fontDirectories: ['/System/Library/Fonts/Supplemental'] });
      try {
        const converted = await converter.render({ inputPath: paths.input, outputPath: paths.outputs[key] });
        conversions[key] = { runtime, converted, bytes: fs.statSync(paths.outputs[key]).size };
      } finally { await converter.dispose(); }
    }
    return { sameResolver: true, enginePackage, conversions, appPath: virtualRoot };
  }, { input: fixture, outputs, engineName: defaultRelease.name });
  assert.equal(result.sameResolver, true);
  assert.equal(result.enginePackage, path.join(engineDirectory(report.componentRoot), 'package.json'));
  assert.equal(result.appPath, admitted.archive);
  for (const [key, output] of Object.entries(outputs)) {
    const item = result.conversions[key];
    assert.equal(item.runtime.backend, 'native'); assert.equal(item.converted.backend, 'native');
    assert(item.bytes > 100 && fs.readFileSync(output).subarray(0, 5).toString() === '%PDF-');
    item.pages = JSON.parse(execFileSync(pdfText, [output], { env, encoding: 'utf8', timeout: 10000 }));
    assert.deepEqual(item.pages, [{ heightPoints: 792, text: 'OPENBOT OFFICE DOCX PARITY 731', widthPoints: 612 }]);
    item.sha256 = digest(output);
  }
  return result;
}

async function exerciseDownload() {
  const page = await launch('download', false);
  const absent = await status(page);
  assert.equal(absent.ok, true); assert.equal(absent.status.state, 'missing');
  const engine = engineDirectory(report.componentRoot);
  assert(!fs.existsSync(engine), 'Fresh download profile unexpectedly has an engine');
  await enter(page); await waitStatus(page, 'Not installed');
  pass('fresh actual candidate and profile show that Office is not installed', absent.status);
  await page.evaluate(() => {
    const probe = window.__officeDownloadProgress = { samples: [], reading: false };
    probe.timer = setInterval(async () => {
      if (probe.reading) return;
      probe.reading = true;
      try {
        const result = await window.grokbot.officeRuntimeAction({ action: 'status' });
        if (result.ok) {
          const { state, bytes, totalBytes } = result.status;
          const last = probe.samples.at(-1);
          if (!last || last.state !== state || last.bytes !== bytes) probe.samples.push({ state, bytes, totalBytes });
        }
      } finally { probe.reading = false; }
    }, 100);
  });
  await active.app.evaluate(() => { globalThis.__officeNativeAcceptance.download.armed = true; });
  await office(page).getByRole('button', { name: 'Download and install', exact: true }).click();
  try {
    await page.waitForFunction(() => {
      const root = document.querySelector('#office-runtime-root');
      return root?.getAttribute('aria-busy') === 'false' && !!root.querySelector('.desktop-plugins-message')?.textContent.trim();
    }, null, { timeout: 145000 });
  } finally {
    report.progress = await page.evaluate(() => {
      clearInterval(window.__officeDownloadProgress.timer);
      return window.__officeDownloadProgress.samples;
    });
    report.downloadStatus = await status(page);
    report.downloadMessage = await office(page).locator('.desktop-plugins-message').textContent();
    save();
  }
  await active.app.evaluate(() => { globalThis.__officeNativeAcceptance.download.armed = false; });
  assert.equal(report.downloadStatus.status?.state, 'installed', report.downloadMessage || report.downloadStatus.status?.error);
  await waitStatus(page, 'Ready · ' + defaultRelease.version);
  assert.equal(report.downloadStatus.status.ok, true);
  const network = await active.app.evaluate(() => globalThis.__officeNativeAcceptance.download);
  report.downloadNetwork = network; save();
  assert.equal(network.allowed.length, 1);
  assert.equal(network.allowed[0].url, pin.href);
  assert.deepEqual(network.errors, []);
  assert.equal(network.responses.length, 1);
  assert.equal(network.responses[0].url, pin.href);
  assert.equal(network.responses[0].status, 200);
  assert.equal(network.responses[0].fromCache, false);
  assert.equal(network.responses[0].contentLength, defaultRelease.archiveBytes);
  assert.equal(Math.max(0, ...report.progress.map(row => row.bytes || 0)), defaultRelease.archiveBytes, 'Manager must observe every archive byte');
  pass('actual Electron registry GET returns HTTP 200 and the manager receives the exact pinned bytes', {
    ...network.responses[0], receivedBytes: defaultRelease.archiveBytes,
  });
  const verified = verifyEngineSync(engine);
  assert(verified.ok, verified.errors.join('; '));
  const marker = JSON.parse(fs.readFileSync(path.resolve(engine, '../../../receipt.json')));
  assert.equal(marker.archiveSha256, defaultRelease.archiveSha256);
  assert.equal(marker.inventorySha256, defaultRelease.inventorySha256);
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', path.join(engine, NATIVE_EXECUTABLE)], { timeout: 30000, stdio: 'pipe' });
  const smoke = await active.app.evaluate(async ({ app }, engine) => {
    const require = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/main.js');
    return require('./src/office-runtime-smoke').smokeOfficeEngine(engine);
  }, engine);
  assert.equal(smoke.converted, true); assert(smoke.bytes > 32);
  await screenshot(page, 'online-ready', 'light');
  pass('Office is Ready with verified signed engine and native PDF smoke', { marker, smoke });
  await close();
  await unregisterCandidate();
}

(async () => {
  admitted = await admit();
  if (preflight) { console.log(JSON.stringify({ ok: true, preflight: admitted }, null, 2)); return; }
  await setup();
  if (online) {
    await exerciseDownload();
    assert.deepEqual(report.launches.flatMap(run => run.attempts), [], 'Unexpected Electron or Node request outside the pinned transfer');
    assert.deepEqual(report.proxyRequests, [], 'Unexpected request to the local deny proxy');
    assert.deepEqual(report.errors, [], 'Unexpected renderer errors');
    assert.equal(digest(admitted.archive), admitted.asarSha256);
    assert.equal(digest(admitted.executable), admitted.executableSha256);
    assert.equal(fingerprint(root).sourceSha256, admitted.sourceSha256);
    report.ok = true;
    return;
  }
  const first = await launch('initial', true);
  const absent = await status(first);
  assert.equal(absent.ok, true); assert.equal(absent.status.state, 'missing'); assert.equal(absent.status.ok, false);
  const forged = await first.evaluate(filePath => window.grokbot.officeRuntimeAction({ action: 'import', filePath }), inputArchive);
  assert.equal(forged.ok, false); assert.match(forged.message, /Invalid Office component action/);
  assert.equal(await active.app.evaluate(() => globalThis.__officeNativeAcceptance.chooserCalls.length), 0);
  await enter(first); await waitStatus(first, 'Not installed');
  pass('actual preload reports missing and rejects an injected import path', { absent, rejectedCode: forged.code });
  await screenshot(first, 'missing', 'light'); await screenshot(first, 'missing', 'dark');

  await office(first).getByRole('button', { name: 'Import offline package', exact: true }).click();
  await first.waitForFunction(() => document.querySelector('#office-runtime-root .desktop-plugins-message')?.textContent === 'Selection cancelled.');
  await waitStatus(first, 'Not installed');
  assert.equal(fs.existsSync(engineDirectory(report.componentRoot)), false);
  pass('native chooser cancellation leaves the component uninstalled');

  await active.app.evaluate(() => { globalThis.__officeNativeAcceptance.mode = 'select'; });
  await office(first).getByRole('button', { name: 'Import offline package', exact: true }).click();
  await waitStatus(first, 'Ready · ' + defaultRelease.version);
  const ready = await status(first);
  assert.equal(ready.status.state, 'installed'); assert.equal(ready.status.ok, true);
  const engine = engineDirectory(report.componentRoot), verified = verifyEngineSync(engine);
  assert(verified.ok, verified.errors.join('; '));
  const engineIdentity = fs.statSync(engine);
  await screenshot(first, 'ready', 'light'); await screenshot(first, 'ready', 'dark');
  pass('real manager imports the pinned offline archive and verifies the complete engine', ready.status);
  pass('in-process ASAR and unpacked Kit APIs share the profile resolver and both convert actual PDF text', await inProcessPDF());
  await close();
  assert.deepEqual(report.launches[0].chooserCalls.map(call => call.mode), ['cancel', 'select']);

  const reopened = await launch('relaunch', false);
  await enter(reopened); await waitStatus(reopened, 'Ready · ' + defaultRelease.version);
  const readyAgain = await status(reopened);
  assert.equal(readyAgain.status.ok, true); assert.equal(readyAgain.status.state, 'installed');
  assert.equal(fs.statSync(engine).ino, engineIdentity.ino); assert.equal(fs.statSync(engine).dev, engineIdentity.dev);
  assert.notEqual(report.launches[0].pid, report.launches[1].pid);
  await screenshot(reopened, 'relaunch-ready', 'dark');
  await close();
  pass('same profile relaunch reads the retained engine after verified normal quit and archive', readyAgain.status);
  await unregisterCandidate();
  assert.deepEqual(report.launches.flatMap(run => run.attempts), [], 'Observed HTTP(S)/WS activity after attach');
  assert.deepEqual(report.proxyRequests, [], 'Observed startup or interaction HTTP proxy activity');
  assert.deepEqual(report.errors, [], 'Unexpected renderer errors');
  assert.notEqual(report.screenshots[0].background, report.screenshots[1].background);
  assert.equal(digest(admitted.archive), admitted.asarSha256);
  assert.equal(digest(admitted.executable), admitted.executableSha256);
  assert.equal(fingerprint(root).sourceSha256, admitted.sourceSha256);
  report.ok = true;
})().catch(async error => {
  report.error = error.stack;
  console.error(error); process.exitCode = 1;
  if (active?.page && !active.page.isClosed()) await active.page.screenshot({ path: path.join(out, 'failure.png'), timeout: 3000 }).catch(() => {});
}).finally(async () => {
  if (active && !active.record.quit) await close().catch(error => { report.closeError = error.stack; process.exitCode = 1; });
  if (online && !active && !report.launchServices && report.archives.length === 1 && report.archives[0].verified) {
    await unregisterCandidate().catch(error => { report.cleanupError = error.stack; process.exitCode = 1; });
  }
  if (proxy) await new Promise(resolve => proxy.close(resolve));
  if (started) { save(); console.log(JSON.stringify({ ok: report.ok, evidence: out, profilePreserved: fs.existsSync(profile) })); }
});
