#!/usr/bin/env node
// Real Android WebView + isolated Mac Hub acceptance. Makes no model calls; no
// private App profile adoption. The native connection page is opened manually.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { _android } = require('playwright-core');
const args = process.argv.slice(2), options = {};
for (let i = 0; i < args.length; i += 2) {
  assert(['--serial', '--home', '--out'].includes(args[i]) && args[i + 1], 'Use --serial DEVICE --home PREVIEW_HOME --out PRIVATE_DIR');
  assert(!options[args[i].slice(2)], 'Duplicate option');
  options[args[i].slice(2)] = args[i + 1];
}
assert(options.serial && options.home && options.out, 'Explicit target, preview home and output are required');
const home = path.resolve(options.home), output = path.resolve(options.out);
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
assert.equal(fs.statSync(output).mode & 0o077, 0, 'Output must be private');
const read = name => {
  const file = path.join(home, name), stat = fs.lstatSync(file);
  assert(stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077), 'Private preview metadata required');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
};
const receipt = read('receipt.json'), owner = read('owner.json');
assert.equal(receipt.mode, 'openbot-android-preview');
assert.equal(owner.kind, receipt.mode);
assert.equal(receipt.existingAppShared, false);
assert.equal(typeof receipt.modelCallsEnabled, 'boolean');
const origin = new URL(receipt.hubUrl).origin;
assert.equal(origin, owner.issuer);
assert.equal(new URL(origin).hostname, '127.0.0.1', 'This verifier is only for a local development Hub');
const checks = [], evidence = { app: 'OpenBot Android preview', version: '0.9.2-dev.1',
  device: { model: 'ELP-AN00', serialSha256: crypto.createHash('sha256').update(options.serial).digest('hex') },
  network: 'USB adb reverse', realPhysicalDevice: true, existingAppShared: false, modelCalls: 0,
  serverModelCallsEnabled: receipt.modelCallsEnabled,
  hubId: receipt.hubId, hostId: receipt.hostId, checks };
const record = (name, detail = {}) => { checks.push({ name, ok: true, ...detail }); console.log('PASS | ' + name); };
let device, page, token, phoneId, completed = false;
async function api(route, body) {
  const response = await fetch(origin + '/api/hub/' + route, { method: body === undefined ? 'GET' : 'POST',
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: origin }),
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000) });
  const value = await response.json();
  assert.equal(response.status, 200, route + ' returned ' + response.status + '/' + (value.code || 'UNKNOWN'));
  return value;
}
async function phone(route) {
  return page.evaluate(async route => {
    const response = await fetch(route, { cache: 'no-store' });
    return { status: response.status, body: await response.json() };
  }, route);
}
async function pair(name) {
  await page.locator('#login-view').waitFor({ state: 'visible', timeout: 10000 });
  await page.locator('#device-name').fill(name);
  await page.locator('#start-pair').click();
  await page.locator('#pair-code').waitFor({ state: 'visible' });
  const userCode = (await page.locator('#pair-code').textContent()).trim();
  assert.match(userCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  const inspected = await api('pairing/inspect', { userCode });
  assert.equal(inspected.name, name);
  await api('pairing/confirm', { userCode, approve: true, bots: receipt.bots.map(bot => bot.id) });
  await page.locator('#account-view').waitFor({ state: 'visible', timeout: 15000 });
  const session = await phone('/api/hub/me');
  assert.equal(session.status, 200);
  assert.equal(session.body.hubId, receipt.hubId);
  assert.notEqual(session.body.deviceId, undefined);
  assert.equal(session.body.token, undefined, 'WebView credentials must stay HttpOnly');
  phoneId = session.body.deviceId;
  return session.body;
}
try {
  const devices = await _android.devices({ omitDriverInstall: true });
  device = devices.find(value => value.serial() === options.serial);
  assert(device, 'Authorized target Android device not found');
  const webview = await device.webView({ pkg: 'com.openbot.preview' }, { timeout: 15000 });
  page = await webview.page();
  assert.equal(new URL(page.url()).origin, origin, 'Connect the native OpenBot preview to the specified Hub first');
  await page.goto(origin + '/account');
  evidence.device.android = (await device.shell('getprop ro.build.version.release')).toString().trim();
  record('real Android preview WebView reached the Mac Hub', { android: evidence.device.android });
  const login = await api('login', { username: owner.username, password: owner.password, kind: 'native', name: 'Mac Android verification' });
  token = login.token;
  assert(token && login.deviceId);
  const macBots = await api('bots');
  assert.equal(macBots.host.id, receipt.hostId);
  record('Mac authorized directory uses the expected Node identity');
  const existing = await phone('/api/hub/me');
  if (existing.status === 200) {
    await page.locator('#logout').click();
    await page.locator('#login-view').waitFor({ state: 'visible' });
  }
  await pair('荣耀 OpenBot USB 验收');
  record('phone paired through one-use device approval with HttpOnly session');
  const phoneBots = await phone('/api/hub/bots');
  assert.equal(phoneBots.status, 200);
  assert.equal(phoneBots.body.host.id, macBots.host.id);
  assert.deepEqual(phoneBots.body.bots.map(bot => bot.id), macBots.bots.map(bot => bot.id));
  record('phone and Mac read the same authorized Bot IDs and host', { botIds: macBots.bots.map(bot => bot.id) });
  await page.screenshot({ path: path.join(output, 'phone-paired-webview.png') });
  await page.reload();
  await page.locator('#account-view').waitFor({ state: 'visible' });
  assert.equal((await phone('/api/hub/me')).body.deviceId, phoneId);
  record('WebView reload preserves the authorized device without re-pairing');
  await api('devices/' + phoneId + '/revoke', {});
  assert.equal((await phone('/api/hub/bots')).status, 401);
  await page.reload();
  await page.locator('#login-view').waitFor({ state: 'visible' });
  record('Mac device revocation immediately rejects the phone directory');
  await pair('荣耀 OpenBot USB 预览');
  const finalDirectory = await phone('/api/hub/bots');
  assert.equal(finalDirectory.status, 200);
  assert.equal(finalDirectory.body.host.id, receipt.hostId);
  assert.deepEqual(finalDirectory.body.bots.map(bot => bot.id), receipt.bots.map(bot => bot.id));
  record('explicit new pairing restores access after revocation');
  await page.screenshot({ path: path.join(output, 'phone-final-webview.png') });
  completed = true;
} catch (error) {
  evidence.failure = { message: String(error.message).slice(0, 800) };
  console.error('FAIL | ' + evidence.failure.message);
  process.exitCode = 1;
} finally {
  if (token) {
    try { await api('logout', {}); } catch { evidence.macSessionCleanup = 'not confirmed'; }
    token = null;
  }
  await device?.close();
  evidence.completed = completed;
  evidence.recordedAt = new Date().toISOString();
  fs.writeFileSync(path.join(output, 'android-pairing-verification.json'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
  for (const name of ['phone-paired-webview.png', 'phone-final-webview.png']) {
    const file = path.join(output, name); if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  }
  console.log(checks.length + ' checks; complete=' + completed);
}
