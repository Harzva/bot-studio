#!/usr/bin/env node
'use strict';

// Real Electron/preload/IPC against an owned loopback model gateway. This test
// captures screenshots for separate visual review; it makes no pixel judgment.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');

const root = path.resolve(__dirname, '..'), pkg = require('../package.json');
const selected = process.argv[2] || process.env.OPENBOT_E2E_APP;
const appTarget = selected && path.resolve(selected);
const executable = appTarget && (appTarget.endsWith('.app') ? path.join(appTarget, 'Contents/MacOS/OpenBot') : appTarget);
const output = path.resolve(process.env.OPENBOT_DSH_NATIVE_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dsh-native-evidence-')));
const owned = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dsh-native-owned-'))), data = path.join(owned, 'userdata');
const deniedRoot = path.join(owned, 'untrusted-request-root');
const token = 'OWNED_DSH_NATIVE_GATEWAY_KEY';
const roles = ['alpha', 'beta', 'pi', 'tools'];
const id = role => 'native_dsh_' + role;
const model = role => 'owned-dsh-native-' + role;
const marker = role => 'OWNED_DSH_NATIVE_' + role.toUpperCase();
const reply = role => 'Native framework reply for ' + role + '.';
const checks = [], requests = [], errors = [], externalRequests = [], screenshots = [], profiles = [];
const teardown = [];
let app, page, origin, identity, health, failure, appClosed = false;
fs.mkdirSync(output, { recursive: true });
fs.mkdirSync(data, { recursive: true, mode: 0o700 });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await fn(); if (result) return result; await delay(40); }
  throw new Error('Timed out: ' + label);
}
const check = (name, pass) => { assert.ok(pass, name); checks.push(name); console.log('PASS ' + name); };
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

const server = http.createServer(async (req, res) => {
  if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
  try {
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    let raw = ''; for await (const chunk of req) { raw += chunk; assert.ok(raw.length <= 2 * 1024 * 1024); }
    const body = JSON.parse(raw), role = roles.find(value => body.model === model(value));
    assert.ok(role, 'gateway model belongs to the seeded BOT');
    const prompt = JSON.stringify(body.messages), nonce = prompt.match(/OB_HEALTH_[a-f0-9]+/)?.[0];
    const content = nonce || reply(role);
    if (!nonce) assert.ok(prompt.includes(marker(role)), 'the model receives its BOT-specific input');
    for (const other of roles.filter(value => value !== role)) assert.equal(prompt.includes(marker(other)), false, 'other BOT input is absent');
    const entry = { role, stream: body.stream === true, health: Boolean(nonce), toolSchemaCount: body.tools?.length || 0 };
    requests.push(entry); assert.ok(requests.length <= 6, 'no task/model replay');
    if (!body.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }));
      return;
    }
    assert.equal(entry.toolSchemaCount, 0, 'ordinary chats receive no tools');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const cut = Math.max(1, Math.floor(content.length / 2));
    for (const text of [content.slice(0, cut), content.slice(cut)]) {
      if (res.destroyed) return;
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\n');
      await delay(25);
    }
    if (!res.destroyed) {
      res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }) + '\n\n');
      res.end('data: [DONE]\n\n');
    }
  } catch (error) {
    requests.push({ fixtureError: error.message });
    if (!res.destroyed) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Owned native gateway rejected the test request.' } })); }
  }
});

function seed() {
  const config = new Config(data);
  assert.equal(config.upsertProfile({ id: 'owned_native', name: 'Owned loopback gateway', apiKey: token,
    baseUrl: origin + '/v1', model: model('alpha') }).ok, true);
  assert.equal(config.selectProfile('owned_native').ok, true);
  const bots = roles.map((role, index) => ({ id: id(role), name: ['DSH Alpha', 'DSH Beta', 'Optional Pi', 'DSH Tools'][index],
    providerId: 'owned_native', model: model(role), ...(role === 'pi' ? { harness: 'pi' } : {}), agent: null,
    toolsEnabled: role === 'tools', temperature: .1, avatar: ['orbit', 'pal-sprout', 'pal-ink', 'pal-sprout'][index], color: '#5b8cff',
    persona: 'Owned native DSH test BOT. Return only the requested test response.', files: [], skills: [], channels: {},
    memory: { profile: '', journal: [] },
    messages: role === 'tools' ? [{ id: 'owned_tool_source', role: 'user', text: marker(role) + ' Only reply with text; do not use tools.', ts: Date.now() }] : [],
  }));
  assert.equal(new Store(data).save({ bots, activeId: id('alpha'), primaryBotId: id('alpha'), configOpen: false,
    orgMinimal: false, showProgress: true, shared: { files: [], skills: [] } }).ok, true);
}

async function close() {
  if (!app) return;
  const closing = app, child = closing.process(); app = null; page = null;
  const startedAt = Date.now();
  const lifecycleFile = path.join(output, 'quit-' + child.pid + '.jsonl');
  const entry = { pid: child.pid, graceful: false, method: 'scheduled-app-quit-and-detached-test-debuggers',
    lifecycleFile: path.basename(lifecycleFile), processSignalSent: false };
  teardown.push(entry);
  const exited = new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode });
    else child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  let timer;
  try {
    entry.activeHandleTypesBeforeQuit = await closing.evaluate(() =>
      (process._getActiveHandles?.() || []).map(handle => handle?.constructor?.name || 'unknown').sort());
    // Playwright 1.62.1 waits for its Runtime.evaluate(app.quit()) reply before
    // closing the Node debugger and leaves Chromium's debugger attached. With
    // Electron 44 the App can emit quit yet the owned process stays alive at
    // "Debugger ending". After ACK, detach the test Node client, close its
    // inspector server from the scheduled callback, and request normal quit.
    // Detach Chromium only after the real quit event. Never signal/app.exit.
    // This private compatibility seam is deliberately pinned and shape-checked.
    const playwrightVersion = require('playwright-core/package.json').version;
    const implementation = closing._connection?.toImpl?.(closing);
    const nodeSocket = implementation?._nodeConnection?._transport?._ws;
    const browserSocket = implementation?._browserContext?._browser?._connection?._transport?._ws;
    if (playwrightVersion !== '1.62.1' || typeof nodeSocket?.terminate !== 'function' || typeof browserSocket?.terminate !== 'function') {
      throw new Error('Playwright teardown transport changed; review the pinned Electron debugger detach adapter');
    }
    entry.playwrightVersion = playwrightVersion;
    entry.quitRequest = await closing.evaluate(({ app }, file) => {
      const fs = process.getBuiltinModule('node:fs');
      const inspector = process.getBuiltinModule('node:inspector');
      const record = (event, code) => fs.appendFileSync(file, JSON.stringify({ event, at: Date.now(), ...(code == null ? {} : { code }) }) + '\n');
      for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, (_event, code) => record(event, code));
      setTimeout(() => {
        // Closing inspector with its own live client can block. The parent
        // detaches that client after this evaluation's ACK and before this timer.
        record('node-inspector-server-close-start');
        inspector.close();
        if (inspector.url() !== undefined) throw new Error('Owned inspector server did not close');
        record('node-inspector-server-closed');
        record('scheduled-app-quit'); app.quit();
      }, 500);
      return { scheduled: true, delayMs: 500, closesTestInspectorServer: true };
    }, lifecycleFile);
    assert.equal(entry.quitRequest.scheduled, true);
    nodeSocket.terminate();
    entry.testDebuggerSocketsDetached = ['node'];
    // Chromium must stay attached until the normal product quit event: dropping
    // both sockets before before-quit runs can race Electron's own teardown.
    // The file is written by the actual App lifecycle, not a fabricated flag.
    await until(() => {
      if (!fs.existsSync(lifecycleFile)) return false;
      return fs.readFileSync(lifecycleFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(event => event.event === 'quit');
    }, 'normal App quit before Chromium debugger detach', 45000);
    entry.appQuitObservedBeforeChromiumDetach = true;
    browserSocket.terminate();
    entry.testDebuggerSocketsDetached.push('chromium');
    const outcome = await Promise.race([exited, new Promise(resolve => {
      timer = setTimeout(() => resolve(null), 45000); timer.unref();
    })]).finally(() => clearTimeout(timer));
    entry.exitCode = child.exitCode; entry.signalCode = child.signalCode;
    entry.durationMs = Date.now() - startedAt;
    entry.lifecycle = fs.existsSync(lifecycleFile) ? fs.readFileSync(lifecycleFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    if (!outcome) throw new Error('Owned isolated Electron failed graceful shutdown after debugger detach');
    assert.equal(outcome.code, 0, 'owned App must actually exit successfully');
    assert.equal(outcome.signal, null, 'owned App exit must not be caused by a process signal');
    assert(entry.lifecycle.some(event => event.event === 'node-inspector-server-closed'), 'the owned Node inspector server must be closed before quit');
    assert(entry.lifecycle.some(event => event.event === 'before-quit'), 'normal product before-quit cleanup must run');
    assert(entry.lifecycle.some(event => event.event === 'will-quit'), 'normal product cleanup must reach will-quit');
    assert(entry.lifecycle.some(event => event.event === 'quit'), 'normal product cleanup must reach quit');
    // Process exit is already proved. Public cleanup now only releases the
    // collocated Playwright context; it cannot be mistaken for exit evidence.
    await closing.close();
    entry.playwrightContextClosedAfterExit = true;
    entry.graceful = true;
  } catch (error) {
    entry.error = error.message;
    entry.exitCode = child.exitCode; entry.signalCode = child.signalCode;
    entry.durationMs = Date.now() - startedAt;
    entry.lifecycle = fs.existsSync(lifecycleFile) ? fs.readFileSync(lifecycleFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    // Failure cleanup is limited to this launch's owned fixture process. It is
    // always recorded as failed, never converted to a successful graceful quit.
    if (child.exitCode === null && child.signalCode === null) {
      entry.forcedFailureCleanup = true; entry.processSignalSent = true; child.kill('SIGKILL');
      await exited;
      entry.failureCleanupExitCode = child.exitCode; entry.failureCleanupSignalCode = child.signalCode;
    }
    throw error;
  }
}
async function launch() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key)
    || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE'].includes(key)) delete env[key];
  env.OPENBOT_USERDATA = data;
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 45000 });
  page = await app.firstWindow(); page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url()) && !request.url().startsWith(origin + '/')) externalRequests.push(request.url()); });
  await page.locator('#chat-input').waitFor();
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  identity = await app.evaluate(({ app }) => ({ version: app.getVersion(), packaged: app.isPackaged,
    executable: process.execPath, appPath: app.getAppPath(), userData: app.getPath('userData'), electronNode: process.versions.node }));
  assert.equal(identity.userData, data); assert.equal(identity.version, pkg.version); assert.equal(identity.packaged, Boolean(executable));
  const info = await page.evaluate(() => window.grokbot.info());
  identity.sourceSha256 = info.runtime.build.sourceSha256;
  identity.agentDriver = info.agentDriver;
  if (executable) assert.equal(identity.sourceSha256, fingerprint().sourceSha256);
  check('Actual App reports DSH as its default execution driver', info.agentDriver.id === 'dsh' && info.agentDriver.adapterVersion === '0.6.0');
  await page.evaluate(() => {
    window.__dshNativeEvents = { delta: [], done: [], error: [] };
    window.grokbot.onDelta(event => window.__dshNativeEvents.delta.push(event));
    window.grokbot.onDone(event => window.__dshNativeEvents.done.push(event));
    window.grokbot.onError(event => window.__dshNativeEvents.error.push(event));
  });
}

async function completed(streamId, expectedModel) {
  return until(async () => {
    const events = await page.evaluate(() => window.__dshNativeEvents);
    const error = events.error.find(event => streamId ? event.streamId === streamId : true);
    if (error) throw new Error('Native chat failed: ' + error.code + ': ' + error.message);
    return events.done.find(event => streamId ? event.streamId === streamId : event.model === expectedModel);
  }, 'completed native stream ' + (streamId || expectedModel));
}
async function rawChat(role, overrides = {}) {
  const streamId = 'owned_native_stream_' + role;
  const result = await page.evaluate(request => window.grokbot.chat(request), { streamId, botId: id(role),
    messages: [{ role: 'user', content: marker(role) + ' Only reply with text; do not use tools.' }],
    ...(role === 'tools' ? { sourceMessageId: 'owned_tool_source' } : {}), ...overrides });
  assert.equal(result.ok, true);
  const done = await completed(streamId);
  assert.equal(done.text, reply(role));
  return done;
}
function filesBelow(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? filesBelow(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
}
function inspectProfiles() {
  for (const role of ['alpha', 'beta', 'tools']) {
    const file = path.join(data, 'dsh', id(role), 'profile.json'), bytes = fs.readFileSync(file), profile = JSON.parse(bytes);
    assert.equal(profile.botId, id(role));
    for (const key of ['homeDir', 'dshHome', 'workDir', 'profileDir']) assert.ok(profile[key].startsWith(path.join(data, 'dsh', id(role)) + path.sep));
    const sessionFiles = filesBelow(path.join(profile.dshHome, 'sessions')).filter(file => file.endsWith('.jsonl'));
    assert.ok(sessionFiles.length > 0);
    for (const sessionFile of sessionFiles) assert.equal(fs.readFileSync(sessionFile, 'utf8').includes(token), false, 'model gateway key does not enter DSH session logs');
    profiles.push({ botId: profile.botId, revision: profile.revision, profileSha256: hash(bytes),
      home: path.relative(data, profile.homeDir), dshHome: path.relative(data, profile.dshHome), workDir: path.relative(data, profile.workDir),
      sessionIds: [...new Set(sessionFiles.map(file => path.basename(path.dirname(file))))] });
    assert.equal(fs.existsSync(path.join(data, 'dsh', id(role), 'run.lock')), false);
  }
  const sessionSets = profiles.map(profile => new Set(profile.sessionIds));
  assert.equal(profiles[0].home === profiles[1].home, false);
  assert.equal(profiles[0].workDir === profiles[1].workDir, false);
  assert.equal([...sessionSets[0]].some(value => sessionSets[1].has(value)), false);
}
async function capture(name) { await page.screenshot({ path: path.join(output, name) }); screenshots.push(name); }

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port;
  seed(); await launch();
  await page.locator('#chat-input').fill(marker('alpha') + ' Only reply with text; do not use tools.');
  await page.locator('#btn-send').click();
  const alpha = await completed(null, model('alpha'));
  assert.equal(alpha.text, reply('alpha'));
  const alphaEvents = await page.evaluate(() => window.__dshNativeEvents);
  check('A real composer chat preserves streamed updates through the default DSH and existing preload', alphaEvents.delta.filter(event => event.streamId === alpha.streamId).length >= 2);
  await until(async () => (await page.evaluate(() => window.grokbot.loadState())).bots.find(bot => bot.id === id('alpha')).messages.some(message => message.role === 'bot' && message.text === reply('alpha')), 'renderer saves the completed ordinary chat');
  await capture('dsh-default-alpha.png');

  await rawChat('beta', { harness: 'pi', dshRuntimeRoot: deniedRoot,
    dshRuntimeModule: 'data:text/javascript,throw new Error("UNTRUSTED_RENDERER_MODULE")' });
  check('A second saved default BOT uses DSH despite renderer framework/module/root overrides', fs.existsSync(path.join(data, 'dsh', id('beta'), 'profile.json')) && !fs.existsSync(deniedRoot));
  await rawChat('pi', { harness: 'dsh' });
  check('Explicit Pi remains functional and does not create a DSH environment', !fs.existsSync(path.join(data, 'dsh', id('pi'))));
  await rawChat('tools');
  const history = JSON.parse(fs.readFileSync(path.join(data, 'tool-history.json')));
  check('The real tools-enabled native path records DSH without executing a tool', history.runs.some(run => run.botId === id('tools') && run.engine === 'dsh' && run.status === 'done') && !history.events.some(event => event.type === 'call'));
  health = await page.evaluate(botId => window.grokbot.checkRuntimeHealth(botId), id('alpha'));
  check('The real no-tool BOT health probe completes through DSH with the BOT identity', health.ok === true && health.health?.status === 'healthy');
  inspectProfiles();
  check('Default BOTs retain separate private homes, workspaces and durable DSH sessions', profiles.length === 3 && profiles.every(profile => profile.sessionIds.length > 0));
  const events = await page.evaluate(() => window.__dshNativeEvents);
  check('Owned model requests execute once per chat and health probe', requests.length === 5 && requests.filter(request => request.health).length === 1 && !requests.some(request => request.fixtureError));
  check('Only controlled loopback model requests occur and renderer execution remains error-free', errors.length === 0 && events.error.length === 0 && externalRequests.length === 0);
  await page.reload(); await page.locator('#chat-input').waitFor();
  await page.locator('#bot-list .bot-item[data-id="' + id('tools') + '"]').click();
  await capture('dsh-tools-record.png');

  // File-manager reveal is an explicit fixture, matching the Meta Profile E2E.
  await app.evaluate(({ shell }) => { shell.showItemInFolder = () => {}; });
  const exported = await page.evaluate(() => window.grokbot.exportMetaProfile());
  assert.equal(exported.ok, true);
  const portable = JSON.parse(fs.readFileSync(exported.path));
  check('Meta Profile exports default DSH choices and explicit Pi without runtime state or model credentials',
    portable.bots.filter(bot => bot.harness === 'dsh').length === 3 && portable.bots.find(bot => bot.id === id('pi')).harness === 'pi'
    && !JSON.stringify(portable).includes(token) && !JSON.stringify(portable).includes(path.join(data, 'dsh')));
  const { BotProfileStore } = await import('@openbot/bot-agent-runtime');
  const configured = new BotProfileStore({ rootDir: path.join(data, 'dsh'), pluginCatalog: [] });
  const exportedCount = () => fs.readdirSync(path.join(data, 'exports')).length;
  const beforeExports = exportedCount();
  await configured.configure({ botId: id('beta'), workbench: { title: 'Owned custom workbench', panelIds: [] } });
  const custom = await page.evaluate(() => window.grokbot.exportMetaProfile());
  check('Meta Profile refuses an unsupported custom DSH workbench without creating a lossy export',
    custom.ok === false && /自定义 DSH/.test(custom.message) && exportedCount() === beforeExports);
  await page.locator('#btn-settings').click();
  await page.locator('#set-tab-data').click();
  await page.locator('#set-fleet-export').click();
  await until(async () => /自定义 DSH/.test(await page.locator('#meta-profile-status').textContent()), 'visible migration export guard');
  check('The retained native migration UI explains the unsupported DSH configuration without writing an export', exportedCount() === beforeExports);
  await capture('dsh-meta-export-guard.png');
  await page.locator('#set-close').click();
  await configured.configure({ botId: id('beta') });
  await configured.configure({ botId: id('pi'), workbench: { title: 'Retained optional Pi DSH workbench', panelIds: [] } });
  const retained = await page.evaluate(() => window.grokbot.exportMetaProfile());
  check('The export guard also protects retained DSH configuration while a BOT explicitly uses Pi',
    retained.ok === false && /自定义 DSH/.test(retained.message) && exportedCount() === beforeExports);
})().catch(error => { failure = { message: error.message, stack: error.stack }; console.error(error.stack); }).finally(async () => {
  if (page && failure) await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
  // All model replies and assertions have settled. Close only this parent's
  // owned fixture gateway before asking the App to quit, so its idle test
  // connections cannot outlive the completed model calls during teardown.
  if (server.listening) { server.closeIdleConnections(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  if (app) {
    try { await close(); appClosed = true; }
    catch (error) { if (!failure) failure = { message: error.message }; }
  }
  if (appClosed && !failure) fs.rmSync(owned, { recursive: true, force: true });
  fs.writeFileSync(path.join(output, 'dsh-native-verification.json'), JSON.stringify({ schema: 1, ok: !failure,
    version: pkg.version, identity, passed: checks.length, checks, requests, profiles,
    health: health ? { ok: health.ok, status: health.health?.status } : null,
    errors, externalRequests, screenshots, teardown, temporaryProfileRemoved: !fs.existsSync(owned),
    retainedFailureFixtures: failure && fs.existsSync(owned) ? owned : null, failure,
    fixture: 'Actual isolated Electron/preload/IPC/composer/health execution against an owned SSE/JSON loopback gateway. File-manager reveal is explicitly stubbed; actual Meta Profile IPC is exercised. No actual provider credentials, installed App replacement, user data changes, screen inputs or visual judgment.' }, null, 2) + '\n');
  console.log(checks.length + ' checks; evidence ' + output);
  process.exitCode = failure ? 1 : 0;
});
