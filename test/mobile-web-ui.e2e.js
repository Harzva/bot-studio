'use strict';
// Real Chromium + real pairing/session transport; controlled desktop adapter.
// This proves browser behavior, not phone TLS trust or real-model execution.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { createMobileWebAuth } = require('../src/mobile-web-auth');
const { createMobileWebServer } = require('../src/mobile-web-server');
const { createMobileWebHost } = require('../src/mobile-web-host');
const executablePath = process.env.OPENBOT_BROWSER || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const output = process.env.OPENBOT_MOBILE_UI_OUTPUT || path.join(os.homedir(), 'Library/Caches/OpenBot', 'mobile-web-ui-' + Date.now());
let browser;
test.before(async () => { fs.mkdirSync(output, { recursive: true }); browser = await chromium.launch({ executablePath, headless: true }); });
test.after(async () => { await browser?.close(); process.stdout.write('Browser evidence: ' + output + '\n'); });
async function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-mui-'));
  const auth = createMobileWebAuth({ home }), rows = [], calls = { submit: 0, history: 0, query: 0, cancel: 0 };
  const messages = { a: [{ id: 'a0', role: 'bot', text: 'Original Alpha history', ts: 1 }], b: [{ id: 'b0', role: 'bot', text: 'Original Beta history', ts: 1 }] };
  const bots = [{ id: 'a', name: 'Alpha Bot', canSend: true }, { id: 'b', name: 'Beta Bot', canSend: true }];
  let adapter = {
    listBots: principal => ({ ok: true, bots: bots.filter(bot => principal.botIds.includes(bot.id)) }),
    history(principal, { botId }) { calls.history++; return { ok: true, messages: [...messages[botId]], requests: rows.filter(row => row.deviceId === principal.id && row.botId === botId).map(row => ({ ...row })) }; },
    submit(principal, input) {
      calls.submit++;
      const prior = rows.find(row => row.deviceId === principal.id && row.requestId === input.requestId);
      if (prior) { assert.equal(prior.botId, input.botId); return { ok: true, duplicate: true, request: prior }; }
      const row = { deviceId: principal.id, requestId: input.requestId, botId: input.botId, streamId: 'test_' + rows.length, status: 'running', progress: 'Controlled task is running' };
      rows.push(row); messages[input.botId].push({ id: input.requestId, role: 'user', text: input.text, ts: Date.now() });
      return { ok: true, request: row };
    },
    request(principal, input) { calls.query++; const row = rows.find(row => row.deviceId === principal.id && row.botId === input.botId && row.requestId === input.requestId); if (!row) throw Object.assign(new Error('No receipt'), { status: 404, code: 'MOBILE_REQUEST_NOT_FOUND' }); return { ok: true, request: row }; },
    cancel(principal, input) { calls.cancel++; const row = rows.find(row => row.deviceId === principal.id && row.requestId === input.requestId); assert.ok(row); row.status = 'canceled'; return { ok: true, request: row }; }
  };
  let actualHost, restartHost;
  if (options.realHost) {
    const stateFile = path.join(home, 'desktop-fixture.json'), records = [];
    let state = { bots: bots.map(bot => ({ ...bot, messages: messages[bot.id] })) };
    fs.writeFileSync(stateFile, JSON.stringify(state));
    const makeHost = () => createMobileWebHost({ receiptFile: path.join(home, 'requests.json'), getState: () => state,
      authorize: principal => auth.assertPrincipal(principal),
      saveState: next => { fs.writeFileSync(stateFile, JSON.stringify(next)); state = next; return { ok: true }; },
      prepareMessages: bot => ({ messages: bot.messages.map(message => ({ role: message.role, content: message.text })) }),
      snapshot: () => ({ records }), stopChat: async () => ({ ok: true }),
      acceptChat: async (_event, req) => { calls.submit++; records.push({ botId: req.botId, streamId: req.streamId, status: 'running' }); return { ok: true, status: 'running' }; } });
    actualHost = makeHost();
    restartHost = () => { actualHost.close(); records.length = 0; state = JSON.parse(fs.readFileSync(stateFile)); actualHost = makeHost(); };
    adapter = Object.fromEntries(['listBots', 'history', 'submit', 'request', 'cancel'].map(method => [method, (...args) => actualHost[method](...args)]));
  }
  const server = createMobileWebServer({ auth, adapter, webRoot: path.resolve(__dirname, '../mobile-web') });
  const { url } = await server.start();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: options.locale || 'zh-CN', colorScheme: options.colorScheme || 'light' });
  const page = await context.newPage(), pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  t.after(async () => { await context.close(); await server.close(); actualHost?.close(); auth.close(); fs.rmSync(home, { recursive: true, force: true }); });
  async function pair(botIds = ['a', 'b']) {
    const pairing = auth.createPairing({ botIds }, { baseUrl: url });
    await page.goto(pairing.url); await page.locator('#pair-connect:not([disabled])').waitFor();
    assert.equal(new URL(page.url()).hash, '');
    assert.equal((await context.cookies()).length, 0, 'navigation alone must not authorize');
    if (options.capture) await page.screenshot({ path: path.join(output, options.capture + '-pairing.png'), fullPage: true });
    await page.locator('#pair-device-name').fill('Browser fixture'); await page.locator('#pair-connect').click();
    await page.locator('#connected-view:not([hidden])').waitFor();
    await page.locator('.bot-list-item').first().waitFor();
    assert.ok((await context.cookies()).some(cookie => cookie.name === 'openbot_mobile' && cookie.httpOnly));
    assert.deepEqual(pageErrors, [], 'page must have no runtime errors');
    if (options.capture) await page.screenshot({ path: path.join(output, options.capture + '-bot-list.png'), fullPage: true });
    return pairing;
  }
  async function open(name = 'Alpha Bot') { await page.getByRole('button', { name: new RegExp(name) }).click(); await page.locator('#chat-messages').getByText(name.startsWith('Alpha') ? 'Original Alpha history' : 'Original Beta history', { exact: true }).waitFor(); }
  return { auth, rows, calls, messages, page, context, url, pair, open, pageErrors, restartHost };
}
test('fragment pairing is explicit and one-use; authorized list and original host history appear', { timeout: 25000 }, async t => {
  const f = await fixture(t, { capture: '01-light-zh' }); const pairing = await f.pair(['a']);
  assert.equal(await f.page.locator('.bot-list-item').count(), 1);
  await f.open(); await f.page.screenshot({ path: path.join(output, '01-authorized-history.png'), fullPage: true });
  const replay = await f.context.request.post(f.url + '/api/mobile/pair', { headers: { Origin: f.url }, data: { token: new URL(pairing.url).hash.split('=')[1], deviceName: 'Replay' } });
  assert.equal(replay.status(), 401); assert.equal(f.auth.listDevices().length, 1);
});
test('send once, foreground recovery and stop retain the original request identity', { timeout: 25000 }, async t => {
  const f = await fixture(t); await f.pair(); await f.open();
  await f.page.locator('#chat-input').fill('One controlled task'); await f.page.locator('#chat-send').click();
  await f.page.waitForFunction(() => !document.querySelector('#chat-stop').hidden);
  assert.equal(f.calls.submit, 1); const requestId = f.rows[0].requestId;
  await f.page.evaluate(() => { window.dispatchEvent(new Event('online')); document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('pageshow')); });
  await f.page.waitForTimeout(400); assert.equal(f.calls.submit, 1); assert.equal(f.rows[0].requestId, requestId);
  await f.page.locator('#chat-stop').click(); await f.page.waitForFunction(() => document.querySelector('#chat-stop').hidden);
  assert.equal(f.calls.cancel, 1); assert.equal(f.rows[0].status, 'canceled');
  await f.page.screenshot({ path: path.join(output, '02-stopped-task.png'), fullPage: true });
});
test('lost POST response reconciles by reading original receipt and never resends draft', { timeout: 25000 }, async t => {
  const f = await fixture(t); await f.pair(); await f.open();
  let intercepted = 0;
  await f.page.route('**/api/mobile/requests', async route => { intercepted++; await route.fetch(); await route.abort('connectionreset'); });
  await f.page.locator('#chat-input').fill('Unknown submit response'); await f.page.locator('#chat-send').click();
  await f.page.waitForFunction(() => !document.querySelector('#chat-stop').hidden);
  assert.equal(f.calls.submit, 1); assert.equal(intercepted, 1); assert.equal(f.rows.length, 1);
  await f.page.reload(); await f.page.locator('#connected-view:not([hidden])').waitFor(); await f.open();
  assert.equal(f.calls.submit, 1); assert.ok(f.calls.history >= 2); assert.equal(f.rows.length, 1);
  const receipt = await f.page.evaluate(async requestId => {
    const response = await fetch('/api/mobile/requests/' + requestId + '?botId=a');
    return { status: response.status, data: await response.json() };
  }, f.rows[0].requestId);
  assert.equal(receipt.status, 200); assert.equal(receipt.data.request.requestId, f.rows[0].requestId);
  const badQuery = await f.page.evaluate(async requestId => (await fetch('/api/mobile/requests/' + requestId + '?botId=a&botId=b')).status, f.rows[0].requestId);
  assert.equal(badQuery, 400);
});
test('transient history 401 validates session and keeps draft; actual revocation clears private state', { timeout: 25000 }, async t => {
  const f = await fixture(t); await f.pair(); await f.open();
  await f.page.locator('#chat-input').fill('Private draft must survive transient error');
  let transient = 0, checks = 0;
  f.page.on('request', req => { if (req.url().endsWith('/api/mobile/session')) checks++; });
  await f.page.route('**/api/mobile/bots/a/history', async route => {
    if (!transient++) await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'TEMPORARY' } }) }); else await route.continue();
  });
  await f.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await f.page.waitForFunction(() => !document.querySelector('#chat-view').hidden);
  await f.page.waitForTimeout(450); assert.ok(checks >= 1); assert.equal(await f.page.locator('#chat-input').inputValue(), 'Private draft must survive transient error');
  assert.ok((await f.page.locator('#chat-messages').innerText()).includes('Original Alpha history'));
  f.auth.revoke(f.auth.listDevices()[0].id);
  await f.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await f.page.locator('#pairing-view:not([hidden])').waitFor();
  assert.equal(await f.page.locator('#chat-input').inputValue(), '');
  assert.equal(await f.page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('openbot.mobile.v1.')).length), 0);
});
test('late history from previous Bot cannot overwrite current conversation', { timeout: 25000 }, async t => {
  const f = await fixture(t); await f.pair(); await f.open();
  let release, held;
  const gate = new Promise(resolve => { release = resolve; });
  const reached = new Promise(resolve => { held = resolve; });
  await f.page.route('**/api/mobile/bots/a/history', async route => { held(); await gate; await route.continue(); });
  await f.page.evaluate(() => window.dispatchEvent(new Event('online'))); await reached;
  await f.page.locator('#chat-back').click(); await f.page.getByRole('button', { name: /Beta Bot/ }).click(); release();
  await f.page.locator('#chat-messages').getByText('Original Beta history', { exact: true }).waitFor();
  assert.equal(await f.page.locator('#chat-bot-name').innerText(), 'Beta Bot');
  assert.equal((await f.page.locator('#chat-messages').innerText()).includes('Original Alpha history'), false);
});
test('logout revokes browser session and removes saved draft', { timeout: 25000 }, async t => {
  const f = await fixture(t); await f.pair(); await f.open();
  await f.page.locator('#chat-input').fill('Logout private draft'); await f.page.locator('#chat-back').click(); await f.page.locator('#logout').click();
  await f.page.locator('#pairing-view:not([hidden])').waitFor();
  assert.ok(f.auth.listDevices()[0].revokedAt); assert.equal((await f.context.cookies()).length, 0);
  assert.equal(await f.page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('openbot.mobile.v1.')).length), 0);
});

test('same device request ID queried and submitted again yields the original receipt with one accepted job', { timeout: 25000 }, async t => {
  const f = await fixture(t); await f.pair(); await f.open();
  await f.page.locator('#chat-input').fill('Explicit duplicate identity'); await f.page.locator('#chat-send').click();
  await f.page.waitForFunction(() => !document.querySelector('#chat-stop').hidden);
  const duplicate = await f.page.evaluate(async requestId => {
    const session = await (await fetch('/api/mobile/session')).json();
    return (await fetch('/api/mobile/requests', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-OpenBot-CSRF': session.csrf },
      body: JSON.stringify({ botId: 'a', requestId, text: 'Explicit duplicate identity' }) })).json();
  }, f.rows[0].requestId);
  assert.equal(duplicate.duplicate, true); assert.equal(f.rows.length, 1); assert.equal(f.messages.a.filter(row => row.role === 'user').length, 1);
});

test('POST never reaches server: original ID 404, dismissed review keeps lock, explicit review unlocks without resending', { timeout: 25000 }, async t => {
  const f = await fixture(t); await f.pair(); await f.open();
  await f.page.route('**/api/mobile/requests', route => route.abort('connectionreset'));
  await f.page.locator('#chat-input').fill('Never reached the controlled host'); await f.page.locator('#chat-send').click();
  await f.page.locator('#chat-review:not([hidden]):not([disabled])').waitFor();
  assert.equal(f.calls.submit, 0); assert.equal(await f.page.locator('#chat-send').isDisabled(), true);
  await f.page.screenshot({ path: path.join(output, '03-unknown-not-delivered.png'), fullPage: true });
  const response = f.page.waitForResponse(response => response.url().includes('/api/mobile/requests/') && response.status() === 404);
  f.page.once('dialog', dialog => dialog.dismiss()); await f.page.locator('#chat-review').click(); await response;
  await f.page.waitForFunction(() => !document.querySelector('#chat-review').disabled);
  assert.equal(await f.page.locator('#chat-send').isDisabled(), true); assert.equal(f.calls.submit, 0);
  f.page.once('dialog', dialog => dialog.accept()); await f.page.locator('#chat-review').click();
  await f.page.waitForFunction(() => !document.querySelector('#chat-send').disabled);
  assert.equal(f.calls.submit, 0); assert.equal(await f.page.locator('#chat-input').inputValue(), 'Never reached the controlled host');
  await f.page.reload(); await f.page.locator('#connected-view:not([hidden])').waitFor(); await f.open();
  assert.equal(await f.page.locator('#chat-send').isDisabled(), false); assert.equal(f.calls.submit, 0);
});
test('offline review cannot clear an unknown request or unlock sending', { timeout: 25000 }, async t => {
  const f = await fixture(t); await f.pair(); await f.open();
  await f.page.route('**/api/mobile/requests', route => route.abort('connectionreset'));
  await f.page.locator('#chat-input').fill('Offline review fixture'); await f.page.locator('#chat-send').click();
  await f.page.locator('#chat-review:not([hidden]):not([disabled])').waitFor();
  let dialogs = 0; f.page.on('dialog', async dialog => { dialogs++; await dialog.accept(); });
  await f.context.setOffline(true); await f.page.locator('#chat-review').click();
  await f.page.waitForFunction(() => !document.querySelector('#chat-review').disabled);
  assert.equal(await f.page.locator('#chat-send').isDisabled(), true); assert.equal(dialogs, 0); assert.equal(f.calls.submit, 0);
  await f.context.setOffline(false);
});
test('recreated real host reads durable unconfirmed receipt; review does not execute it again', { timeout: 25000 }, async t => {
  const f = await fixture(t, { realHost: true }); await f.pair(); await f.open();
  await f.page.locator('#chat-input').fill('Host recreation fixture'); await f.page.locator('#chat-send').click();
  await f.page.locator('#chat-stop:not([hidden])').waitFor(); assert.equal(f.calls.submit, 1);
  f.restartHost(); await f.page.reload(); await f.page.locator('#connected-view:not([hidden])').waitFor(); await f.open();
  await f.page.locator('#chat-review:not([hidden])').waitFor();
  assert.equal(await f.page.locator('#chat-send').isDisabled(), true, 'durable unconfirmed receipt requires explicit review');
  f.page.once('dialog', dialog => dialog.accept()); await f.page.locator('#chat-review').click();
  await f.page.waitForFunction(() => !document.querySelector('#chat-send').disabled);
  assert.equal(f.calls.submit, 1);
  await f.page.reload(); await f.page.locator('#connected-view:not([hidden])').waitFor(); await f.open();
  assert.equal(await f.page.locator('#chat-review').isHidden(), true); assert.equal(f.calls.submit, 1);
});
test('English dark 390px pairing, list and unknown review evidence uses only fixture data', { timeout: 25000 }, async t => {
  const f = await fixture(t, { locale: 'en-US', colorScheme: 'dark', capture: '04-dark-en' });
  await f.pair(); await f.open();
  assert.equal(await f.page.locator('html').getAttribute('lang'), 'en');
  await f.page.route('**/api/mobile/requests', route => route.abort('connectionreset'));
  await f.page.locator('#chat-input').fill('A controlled unknown request'); await f.page.locator('#chat-send').click();
  await f.page.locator('#chat-review:not([hidden]):not([disabled])').waitFor();
  await f.page.screenshot({ path: path.join(output, '04-dark-en-unknown.png'), fullPage: true });
});
