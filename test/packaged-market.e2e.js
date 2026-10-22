#!/usr/bin/env node
'use strict';
// Packaged-only acceptance: real default registry, owned HTTPS fixture,
// supervisor installation and idempotence. Never use the installed App/home.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const http = require('node:http'), https = require('node:https'), crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { validateConsolidatedCandidate } = require('./consolidation-candidate-helper');
const { gracefulClose, until, write } = require('./org-chart-fixtures');
const { more } = require('./ui-helpers');
const root = path.resolve(__dirname, '..');
const evidence = path.resolve(root, '../research/consolidation-20261022');
const fixtureRoot = path.resolve(root, '../awesome-bot');
const defaultApp = path.join(evidence, 'native-build-final/output/OpenBot-darwin-arm64/OpenBot.app');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function regularOwned(target, directory = false) {
  const stat = fs.lstatSync(target);
  assert(!stat.isSymbolicLink(), 'Fixture paths cannot follow symbolic links');
  assert.equal(fs.realpathSync(target), target);
  assert.equal(stat.uid, process.getuid());
  assert(directory ? stat.isDirectory() : stat.isFile());
  return stat;
}
function readFixture(requestPath, configuredRoot = fixtureRoot) {
  assert.equal(path.resolve(configuredRoot), fixtureRoot, 'Only the fixed local Awesome Bot fixture is allowed');
  // Validate the raw request before URL normalization; reject encoded traversal,
  // prefix siblings, queries, directory requests and non-JSON payloads.
  assert.equal(typeof requestPath, 'string');
  assert.match(requestPath, /^\/(?:registry\/index\.json|templates\/[A-Za-z0-9_./-]+\.json)$/);
  const segments = requestPath.slice(1).split('/');
  assert(segments.every(item => item && item !== '.' && item !== '..'));
  regularOwned(fixtureRoot, true);
  let target = fixtureRoot;
  for (const [index, segment] of segments.entries()) {
    target = path.join(target, segment);
    const stat = regularOwned(target, index < segments.length - 1);
    if (index === segments.length - 1) assert(stat.size <= 2 * 1024 * 1024, 'Fixture JSON is bounded');
  }
  const bytes = fs.readFileSync(target);
  JSON.parse(bytes.toString('utf8'));
  return { target, bytes, sha256: sha(bytes) };
}
function isolatedEnvironment(owned, caFile) {
  const userHome = path.join(owned, 'user');
  const env = { PATH: '/usr/bin:/bin', LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8',
    HOME: userHome, OPENBOT_USERDATA: path.join(owned, 'data'),
    CODEX_HOME: path.join(userHome, '.codex'), CLAUDE_CONFIG_DIR: path.join(userHome, '.claude'),
    KIMI_HOME: path.join(userHome, '.kimi'), XDG_CONFIG_HOME: path.join(userHome, '.config'),
    XDG_DATA_HOME: path.join(userHome, '.local/share'), XDG_CACHE_HOME: path.join(userHome, '.cache'),
    TMPDIR: path.join(owned, 'tmp'), NODE_EXTRA_CA_CERTS: caFile };
  for (const key of ['HOME', 'OPENBOT_USERDATA', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'TMPDIR']) {
    fs.mkdirSync(env[key], { recursive: true, mode: 0o700 });
  }
  return env; // No inherited account, provider, SSH, proxy or Node options.
}

async function main() {
  const APP = path.resolve(process.env.OPENBOT_E2E_APP || process.env.OPENBOT_PACKAGED_APP || defaultApp);
  const OUT = path.resolve(process.env.OPENBOT_E2E_OUT || path.join(evidence, 'packaged-market-final'));
  const AWESOME = path.resolve(process.env.AWESOME_REPO || fixtureRoot);
  assert.equal(AWESOME, fixtureRoot, 'Only the fixed local fixture repository is allowed');
  assert(!fs.existsSync(path.join(OUT, 'receipt.json')), 'Use fresh evidence; preserve prior receipts');
  const candidate = validateConsolidatedCandidate(APP, OUT, root);
  assert(candidate, 'Only an exact frozen consolidated candidate is permitted');
  // This harness is for the final generation, not earlier similarly named Apps.
  assert.equal(APP, defaultApp, 'Use the native-build-final candidate');
  readFixture('/registry/index.json', AWESOME);
  fs.mkdirSync(OUT, { recursive: true, mode: 0o700 });
  const owned = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'openbot-packaged-market-'));
  const checks = [], shots = [], errors = [], modelRequests = [], fixtureRequests = [], fixtureHashes = new Map();
  let app, page, registryServer, modelServer, failure, normalExit, runtimeIdentity, installed;
  const record = name => { checks.push({ name, ok: true }); console.log('PASS ' + name); };
  const shot = async name => { await page.screenshot({ path: path.join(OUT, name + '.png') }); shots.push(name + '.png'); };
  async function closeApp() {
    if (!app) return;
    const closing = app; app = null; page = null;
    try { normalExit = await gracefulClose(closing, OUT, { timeoutMs: 55000 }); }
    catch (error) { normalExit = error.quitProof || { graceful: false, error: error.message }; throw error; }
  }
  async function closeServer(server) {
    if (!server?.listening) return;
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  try {
    const tlsKey = path.join(owned, 'key.pem'), tlsCert = path.join(owned, 'cert.pem');
    execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', tlsKey, '-out', tlsCert, '-days', '2', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
    registryServer = https.createServer({ key: fs.readFileSync(tlsKey), cert: fs.readFileSync(tlsCert) }, (req, res) => {
      req.resume();
      try {
        assert.equal(req.method, 'GET');
        const fixture = readFixture(req.url, AWESOME);
        fixtureRequests.push({ method: req.method, path: req.url, sha256: fixture.sha256 });
        if (fixtureHashes.has(fixture.target)) assert.equal(fixtureHashes.get(fixture.target), fixture.sha256, 'Fixture changed during test');
        fixtureHashes.set(fixture.target, fixture.sha256);
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(fixture.bytes);
      } catch (error) {
        errors.push('Fixture rejected: ' + error.message);
        res.writeHead(403); res.end('Forbidden fixture path');
      }
    });
    modelServer = http.createServer((req, res) => {
      modelRequests.push({ method: req.method, path: req.url }); req.resume();
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"error":{"message":"Market acceptance must not invoke a model"}}');
    });
    await new Promise(resolve => registryServer.listen(0, '127.0.0.1', resolve));
    await new Promise(resolve => modelServer.listen(0, '127.0.0.1', resolve));
    const registryUrl = 'https://localhost:' + registryServer.address().port + '/registry/index.json';
    const env = isolatedEnvironment(owned, tlsCert), home = env.OPENBOT_USERDATA;
    write(path.join(home, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });
    write(path.join(home, 'bots.json'), { version: 3, primaryBotId: 'fixture_brain', activeId: 'fixture_brain', view: 'chat',
      bots: [{ id: 'fixture_brain', name: '验收主 BOT', avatar: 'orbit', color: '#54bff3', model: 'fixture-never-called',
        harness: 'dsh', providerId: '', toolsEnabled: false, containerEnabled: false, agent: null, messages: [], memory: { profile: '', journal: [] } }] });
    write(path.join(home, 'config.json'), { apiKey: 'OWNED_MARKET_SENTINEL', baseUrl: 'http://127.0.0.1:' + modelServer.address().port + '/v1',
      model: 'fixture-never-called', profiles: [], activeProfileId: '' });
    const { _electron } = require('playwright-core');
    app = await _electron.launch({ executablePath: path.join(APP, 'Contents/MacOS/OpenBot'), args: [], cwd: root, env, timeout: 35000 });
    page = await app.firstWindow(); page.setDefaultTimeout(15000);
    page.on('pageerror', error => errors.push(error.message));
    await page.waitForFunction(() => !!window.grokbot);
    runtimeIdentity = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, version: app.getVersion(), home: app.getPath('userData'),
      appPath: app.getAppPath(), executable: process.execPath, userHome: process.env.HOME, nodeHome: process.getBuiltinModule('node:os').homedir(),
      codexHome: process.env.CODEX_HOME, xdgConfig: process.env.XDG_CONFIG_HOME, xdgData: process.env.XDG_DATA_HOME, xdgCache: process.env.XDG_CACHE_HOME, pid: process.pid }));
    assert.equal(runtimeIdentity.packaged, true); assert.equal(runtimeIdentity.version, candidate.version);
    assert.equal(runtimeIdentity.home, home); assert.equal(runtimeIdentity.appPath, path.join(APP, 'Contents/Resources/app.asar'));
    assert.equal(runtimeIdentity.executable, path.join(APP, 'Contents/MacOS/OpenBot'));
    assert.equal(runtimeIdentity.userHome, env.HOME); assert.equal(runtimeIdentity.nodeHome, env.HOME);
    assert.equal(runtimeIdentity.codexHome, env.CODEX_HOME);
    assert.equal(runtimeIdentity.xdgConfig, env.XDG_CONFIG_HOME); assert.equal(runtimeIdentity.xdgData, env.XDG_DATA_HOME); assert.equal(runtimeIdentity.xdgCache, env.XDG_CACHE_HOME);
    const info = await page.evaluate(() => window.grokbot.info());
    assert.equal(info.runtime.build.sourceSha256, candidate.sourceSha256);
    record('Exact packaged candidate identity and isolated HOME/CODEX/XDG verified');
    await shot('01-packaged-first-launch');
    await more(page, '#btn-market');
    await page.waitForSelector('dialog#ob-market[open]');
    await until(() => page.locator('#ob-market .ob-market-row').count().then(count => count > 0), 'default registry rows', 60000);
    const sources = await page.evaluate(() => window.grokbot.marketSources());
    assert.equal(sources.ok, true);
    const builtin = sources.data.find(item => item.id === 'awesome-bot');
    assert(builtin?.builtin && builtin.enabled); assert.equal(builtin.status.state, 'ok'); assert(builtin.status.entries > 0);
    assert.equal(builtin.url, 'https://harzva.github.io/awesome-bot/registry/index.json');
    record('Actual public default Awesome Bot registry read: ' + builtin.status.entries + ' entries');
    await shot('02-packaged-templates');
    await page.click('#ob-market [data-tab="sources"]');
    await page.fill('#ob-market .ob-market-addsource input[type=url]', registryUrl);
    await page.fill('#ob-market .ob-market-addsource input[type=text]', '打包验收源');
    await page.click('#ob-market .ob-market-addsource button[type=submit]');
    await until(() => page.locator('#ob-market .ob-market-row').filter({ hasText: '打包验收源' }).count().then(count => count === 1), 'fixture source added', 30000);
    // After proving the real default read, restrict installation to the owned
    // local source. Duplicate template IDs must not pick a public source.
    await page.locator('#ob-market [data-market-id="awesome-bot"]').click();
    await page.locator('#ob-market .ob-market-detail').getByRole('button', { name: '停用', exact: true }).click();
    await until(async () => (await page.evaluate(() => window.grokbot.marketSources())).data.find(item => item.id === 'awesome-bot').enabled === false, 'default source disabled');
    await page.locator('#ob-market-refresh').click();
    record('Owned local HTTPS index validated; default source disabled for deterministic fixture install');
    await page.click('#ob-market [data-tab="templates"]');
    await page.fill('#ob-market .ob-market-toolbar input[type=search]', '监督');
    const supervisor = page.locator('#ob-market .ob-market-row').filter({ hasText: '任务监督 BOT' });
    await until(() => supervisor.count().then(count => count === 1), 'single fixture supervisor', 30000);
    await supervisor.click();
    await until(() => page.locator('.ob-market-detail').textContent().then(value => value.includes('API 模型')), 'detail rendered', 30000);
    await page.click('#ob-market-install'); await page.waitForSelector('#ob-market-plan[open]');
    assert((await page.locator('#ob-market-plan').textContent()).includes('打包验收源'));
    await shot('03-packaged-plan'); await page.click('#ob-market-plan .ob-market-primary');
    await until(() => page.locator('#ob-market .ob-market-status').textContent().then(value => value.includes('已安装为 BOT')), 'installed', 60000);
    const status = await page.evaluate(() => window.grokbot.marketInstallStatus());
    assert.equal(status.ok, true); assert.equal(status.data.length, 1); installed = status.data[0];
    assert.equal(installed.entryId, 'awesome/supervisor'); assert.equal(installed.botName, '任务监督 BOT'); assert.equal(installed.botAlive, true);
    const localSources = await page.evaluate(() => window.grokbot.marketSources());
    assert.equal(installed.sourceId, localSources.data.find(item => item.url === registryUrl).id);
    const before = await page.evaluate(() => window.grokbot.loadState());
    assert.equal(before.bots.length, 2, 'One fixture BOT plus one installed supervisor');
    const installedBot = before.bots.find(bot => bot.id === installed.botId);
    assert.equal(installedBot.toolsEnabled, false); assert.equal(installedBot.containerEnabled, false);
    assert.notEqual(installedBot.supervisionEnabled, true, 'Installation grants no supervision authority');
    const again = await page.evaluate(() => window.grokbot.marketInstallTemplate({ entryId: 'awesome/supervisor' }));
    assert.equal(again.ok, true); assert.equal(again.data.alreadyInstalled, true); assert.equal(again.data.botId, installed.botId);
    const after = await page.evaluate(() => window.grokbot.loadState());
    assert.deepEqual(after.bots.map(bot => bot.id), before.bots.map(bot => bot.id));
    record('Supervisor installed from fixture; duplicate install retains same BOT and count');
    await shot('04-packaged-installed');
    assert(fixtureRequests.some(item => item.path.startsWith('/templates/supervisor/')));
    assert.deepEqual(modelRequests, []); assert.deepEqual(errors, []);
    await closeApp(); record('Normal App quit with exit 0 and no signal');
    assert.deepEqual(modelRequests, []); assert.deepEqual(errors, []);
    assert.deepEqual(validateConsolidatedCandidate(APP, OUT, root), candidate);
    for (const [file, hash] of fixtureHashes) assert.equal(sha(fs.readFileSync(file)), hash, 'Fixture source remains unchanged');
    record('Candidate/source/ASAR unchanged; zero model calls and renderer errors');
  } catch (error) { failure = error; errors.push(error.message); process.exitCode = 1; }
  finally {
    try { await closeApp(); } catch (error) { failure ||= error; errors.push(error.message); process.exitCode = 1; }
    for (const server of [registryServer, modelServer]) {
      try { await closeServer(server); } catch (error) { failure ||= error; errors.push(error.message); process.exitCode = 1; }
    }
    const ok = !failure && errors.length === 0 && modelRequests.length === 0 && normalExit?.graceful === true;
    // Failed or still-running profiles stay available for diagnosis.
    let profileRemoved = false;
    if (ok) { fs.rmSync(owned, { recursive: true }); profileRemoved = !fs.existsSync(owned); }
    const receipt = { ok, candidate, sourceSha256: candidate.sourceSha256, asarSha256: candidate.asarSha256,
      runtimeIdentity, checks, errors, normalExit: normalExit || null, modelRequests, fixtureRequests,
      fixtureSource: fixtureRoot, installed, shots, cleanup: { owned, profileRemoved }, error: failure?.message || null };
    fs.writeFileSync(path.join(OUT, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
    console.log(JSON.stringify({ ok, checks: checks.length, errors: errors.length, output: OUT }));
    if (!ok) process.exitCode = 1;
  }
}
module.exports = { readFixture, isolatedEnvironment };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
