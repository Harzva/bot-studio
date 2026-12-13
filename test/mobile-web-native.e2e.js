'use strict';
// Actual Electron, shared desktop store/executor, real LAN TLS, and an owned
// buffered model endpoint. No personal data or paid model is used. The mobile
// browser's certificate exception is scoped to this disposable test context;
// Node separately verifies the actual leaf chain/IP against the exported CA.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict'), http = require('node:http'), https = require('node:https');
const { execFileSync } = require('node:child_process');
const { _electron, chromium } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { appAction } = require('./ui-helpers');
const { gracefulClose } = require('./org-chart-fixtures');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');
const R = path.resolve(__dirname, '..');
const E = process.env.OPENBOT_MOBILE_NATIVE_OUTPUT;
assert(E && path.isAbsolute(E), 'Explicit fresh internal evidence directory required');
const lock = JSON.parse(fs.readFileSync('/Users/mac/Applications/.OpenBot.canonical-install.lock/owner.json'));
assert.equal(lock.owner, 'MOBILE-WEB-20261024', 'Do not take another task’s GUI window');
assert.equal(lock.nonce, process.env.OPENBOT_MOBILE_LOCK_NONCE);
fs.mkdirSync(E, { recursive: true });
assert(!fs.existsSync(path.join(E, 'result.json')), 'Keep previous evidence; use a fresh directory');
const profile = fs.mkdtempSync(path.join(E, 'profile-'));
const isolated = require('./full-integration-candidate-helper').createIsolatedUiHome('ob-mobile-');
const target = process.argv[2] ? path.resolve(process.argv[2]) : null;
const report = { fixture: 'Owned synthetic Bots, real desktop executor, owned JSON endpoint; no physical phone', checks: [], exits: [], errors: [] };
const source = fingerprint(R), requests = [], held = [];
let app, page, browser, phone, server, exitPromise;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, label, ms = 20000) { const end = Date.now() + ms; while (Date.now() < end) { if (await read()) return; await pause(40); } throw new Error('Timeout: ' + label); }
const stage = text => fs.appendFileSync(path.join(E, 'steps.jsonl'), JSON.stringify({ at: new Date().toISOString(), step: text }) + '\n');
const pass = text => { report.checks.push(text); stage(text); };
async function launch() {
  const env = { ...isolated.env };
  env.OPENBOT_USERDATA = profile;
  stage('launch');
  app = await _electron.launch({ executablePath: target ? path.join(target, 'Contents/MacOS/OpenBot') : require('electron'), args: target ? ['--use-mock-keychain'] : ['--use-mock-keychain', R], cwd: R, env, timeout: 45000 });
  app.process().stderr?.on('data', chunk => fs.appendFileSync(path.join(E, 'electron.stderr'), chunk));
  stage('launched');
  exitPromise = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
  await until(() => app.windows().some(window => window.url().includes('/renderer/index.html')), 'main workbench window', 30000);
  page = app.windows().find(window => window.url().includes('/renderer/index.html')); page.setDefaultTimeout(20000);
  // Electron's native theme is the product authority; Playwright's default
  // light emulation must not override it when accepting theme changes.
  await page.emulateMedia({ colorScheme: null });
  page.on('pageerror', error => report.errors.push(error.message));
  await page.locator('#btn-more').waitFor(); stage('workbench ready');
  const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), data: app.getPath('userData'), version: app.getVersion() }));
  assert.equal(identity.path, target ? path.join(target, 'Contents/Resources/app.asar') : R);
  assert.equal(identity.data, profile);
  const info = await page.evaluate(() => window.grokbot.info());
  assert.equal(info.runtime.build.sourceSha256, source.sourceSha256);
  report.identity = identity; report.sourceSha256 = source.sourceSha256;
  await app.evaluate(({ BrowserWindow, app }) => { app.focus({ steal: true }); const window = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('/renderer/index.html')); window.setSize(1440, 940); window.show(); window.focus(); });
}
async function close() {
  if (!app) return; const closing = app, pid = closing.process().pid; app = null;
  const proof = await gracefulClose(closing, E, { timeoutMs: 60000 }); report.exits.push(proof);
  assert(proof.graceful); const archive = await preserveProfileArchive({ home: profile, output: E, pid });
  assert.equal(archive.status.status, 'complete');
}
async function settings() { await appAction(page, '#btn-settings'); await page.locator('#set-tab-apps').click(); await page.locator('#mwb-start').waitFor({ state: 'attached' }); }
async function shot(name, scope = page) { await scope.screenshot({ path: path.join(E, name + '.png'), animations: 'disabled', timeout: 5000 }); }
function finish(index, text) { const response = held[index]; assert(response); response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ id: 'owned-mobile-' + index, choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 } })); }
async function state() { return page.evaluate(() => window.grokbot.loadState()); }
async function tlsCheck(origin) {
  const ca = fs.readFileSync(path.join(profile, 'mobile-web/certificates/authority/cert.pem'));
  const response = await new Promise((resolve, reject) => https.get(origin + '/phone/', { ca, rejectUnauthorized: true }, response => { response.resume(); resolve(response); }).on('error', reject));
  assert.equal(response.statusCode, 200); pass('LAN leaf certificate validates against the owned CA and exact IP');
}
async function qrUrl() {
  const image = path.join(E, 'owned-pairing-qr.png');
  await page.locator('#mwb-qr-image').screenshot({ path: image });
  const swift = path.join(E, 'decode-qr.swift');
  fs.writeFileSync(swift, 'import Foundation\nimport Vision\nlet request = VNDetectBarcodesRequest()\nrequest.symbologies = [.qr]\ntry VNImageRequestHandler(url: URL(fileURLWithPath: CommandLine.arguments[1])).perform([request])\nguard let value = request.results?.first?.payloadStringValue else { exit(2) }\nprint(value)\n');
  const value = execFileSync('/usr/bin/swift', [swift, image], { encoding: 'utf8', timeout: 60000, env: { ...process.env, CLANG_MODULE_CACHE_PATH: path.join(E, 'swift-cache') } }).trim();
  assert(new URL(value).hash.startsWith('#pair='));
  fs.rmSync(image); // never retain an active pairing credential in evidence
  return value;
}
(async () => {
  try {
    server = http.createServer(async (req, res) => { let raw = ''; for await (const part of req) raw += part; try { const body = JSON.parse(raw); assert(req.url.endsWith('/chat/completions')); requests.push(body); held.push(res); } catch (error) { report.serverError = error.message; res.writeHead(500); res.end('{}'); } });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const bots = ['alpha', 'beta'].map(id => ({ id, name: id === 'alpha' ? '原来的 Alpha Bot' : '未授权的 Beta Bot', avatar: 'orbit', color: '#075bff', model: 'owned-mobile-model', harness: 'legacy', toolsEnabled: false, containerEnabled: false, persona: 'Keep the existing desktop persona.', messages: [{ id: id + '-original', role: 'bot', text: 'Desktop original history ' + id, ts: 1 }], skills: [], files: [] }));
    assert(new Store(profile).save({ bots, activeId: 'alpha', primaryBotId: 'alpha', configOpen: false, botMode: 'all', view: 'chat' }).ok);
    fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({ apiKey: 'owned-local-only', baseUrl: origin + '/v1', model: 'owned-mobile-model', profiles: [], activeProfileId: '' }));
    fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }));
    await launch(); await settings();
    assert.equal((await page.evaluate(() => window.grokbot.mobileWebStatus())).running, false);
    pass('New feature defaults off in an existing two-Bot desktop profile');
    await page.locator('#mwb-start').scrollIntoViewIfNeeded(); await shot('desktop-off-light-zh-1440');
    await page.locator('#mwb-start').click();
    await page.waitForFunction(() => document.querySelector('#mwb-stop') && !document.querySelector('#mwb-stop').hidden);
    const status = await page.evaluate(() => window.grokbot.mobileWebStatus());
    assert(status.running); assert(status.origin.startsWith('https://')); await tlsCheck(status.origin);
    const boxes = page.locator('#mwb-bot-list input:checked'); assert.equal(await boxes.count(), 1); assert.equal(await boxes.first().getAttribute('value'), 'alpha');
    await page.locator('#mwb-certificate summary').click();
    await page.locator('#mwb-certificate').scrollIntoViewIfNeeded(); await shot('desktop-certificate-light-zh-1440');
    await page.locator('#mwb-create-qr').click(); await page.locator('#mwb-qr-panel:not([hidden])').waitFor();
    const pairUrl = await qrUrl(); assert.equal(new URL(pairUrl).origin, status.origin);
    pass('Actual settings QR decodes to the live LAN listener and selected-Bot pairing');
    browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN', ignoreHTTPSErrors: true });
    phone = await context.newPage(); phone.on('pageerror', error => report.errors.push(error.message));
    await phone.goto(pairUrl); await phone.locator('#pair-connect:not([disabled])').waitFor();
    assert.equal(new URL(phone.url()).hash, ''); await phone.locator('#pair-device-name').fill('隔离验收手机'); await phone.locator('#pair-connect').click();
    await phone.locator('.bot-list-item').waitFor(); assert.equal(await phone.locator('.bot-list-item').count(), 1);
    await phone.locator('.bot-list-item').click(); await phone.getByText('Desktop original history alpha', { exact: true }).waitFor();
    assert((await context.cookies()).some(cookie => cookie.name === '__Host-openbot_mobile' && cookie.secure && cookie.httpOnly));
    pass('Scanned session authorizes only Alpha, keeps HttpOnly Secure identity, and displays existing desktop history');
    await phone.locator('#chat-input').fill('Continue the original Bot from the phone'); await phone.locator('#chat-send').click();
    await until(() => requests.length === 1, 'phone request reaches actual desktop executor');
    assert(JSON.stringify(requests[0]).includes('Desktop original history alpha')); assert(JSON.stringify(requests[0]).includes('Keep the existing desktop persona.'));
    await until(async () => (await state()).bots[0].messages.some(message => message.text === 'Continue the original Bot from the phone'), 'phone message saved in original Bot');
    finish(0, 'Phone reply from the existing desktop executor');
    await phone.getByText('Phone reply from the existing desktop executor', { exact: true }).waitFor();
    await until(async () => (await state()).bots[0].messages.some(message => message.kind === 'executor-result' && message.text === 'Phone reply from the existing desktop executor'), 'actual desktop result durable');
    await shot('mobile-shared-history', phone);
    pass('Phone send uses original persona/history, desktop executor, and durable executor-result in the same Bot');
    await page.locator('#set-close').click();
    await page.locator('#chat-input').fill('Continue again on the desktop'); await page.locator('#btn-send').click();
    await until(() => requests.length === 2, 'desktop follow-up request');
    assert(JSON.stringify(requests[1]).includes('Phone reply from the existing desktop executor'));
    finish(1, 'Desktop reply visible on the phone');
    await phone.getByText('Desktop reply visible on the phone', { exact: true }).waitFor();
    pass('Desktop next message includes the phone reply; phone receives the desktop follow-up');
    await settings(); await page.locator('#set-tab-general').click(); await page.locator('#set-theme').selectOption('dark');
    await page.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches && !document.querySelector('#set-theme').disabled);
    await page.locator('#set-language').selectOption('en'); await page.locator('#set-tab-apps').click();
    await page.locator('#mwb-devices-section').scrollIntoViewIfNeeded(); await shot('desktop-connected-dark-zh-1440');
    assert.equal((await state()).bots.length, 2); assert.equal((await state()).bots[1].messages.length, 1);
    await close(); await launch(); await settings();
    await until(async () => (await page.evaluate(() => window.grokbot.mobileWebStatus())).running, 'listener restored');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 850));
    await page.locator('#mwb-devices-section').scrollIntoViewIfNeeded(); await shot('desktop-connected-dark-en-980');
    await phone.reload(); await phone.locator('.bot-list-item').waitFor(); await phone.locator('.bot-list-item').click();
    await phone.getByText('Desktop reply visible on the phone', { exact: true }).waitFor(); assert.equal(requests.length, 2);
    pass('Normal quit/reopen restores listener, device authorization and original history without replay');
    page.once('dialog', dialog => dialog.accept()); await page.locator('#mwb-device-list button').first().click();
    await phone.evaluate(() => window.dispatchEvent(new Event('online'))); await phone.locator('#pairing-view:not([hidden])').waitFor();
    pass('Desktop device revoke immediately removes phone access');
    await page.locator('#mwb-stop').click(); await until(async () => !(await page.evaluate(() => window.grokbot.mobileWebStatus())).running, 'listener stopped');
    assert.equal(requests.length, 2); assert.deepEqual(report.errors, []); assert(!report.serverError);
    await close(); report.ok = true;
  } catch (error) { report.ok = false; report.error = error.stack; process.exitCode = 1; fs.writeFileSync(path.join(E, 'failure.json'), JSON.stringify(report, null, 2)); if (page) await shot('failure').catch(() => {}); }
  finally {
    await browser?.close().catch(() => {}); await close().catch(error => { report.closeError = error.message; });
    held.forEach(response => { if (!response.writableEnded) response.end(); });
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    report.modelRequests = requests.length; report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(E, 'result.json'), JSON.stringify(report, null, 2) + '\n');
    process.stdout.write(JSON.stringify({ ok: report.ok, checks: report.checks.length, modelRequests: report.modelRequests, error: report.error, evidence: E }) + '\n');
  }
})();
