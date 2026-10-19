#!/usr/bin/env node
// Physical-device recovery check for the dedicated USB preview only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { beginVerificationDeadline } from './preview-verification-api.mjs';
const { _android } = createRequire(import.meta.url)('playwright-core');
const execute = promisify(execFile), options = {};
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 2) {
  assert(['--serial', '--home', '--out'].includes(args[i]) && args[i + 1], 'Use --serial DEVICE --home PREVIEW_HOME --out PRIVATE_DIR');
  assert(!Object.hasOwn(options, args[i].slice(2)), 'Duplicate option');
  options[args[i].slice(2)] = args[i + 1];
}
assert(options.serial && options.home && options.out, 'Explicit target, preview home and output are required');
const receipt = JSON.parse(fs.readFileSync(path.join(options.home, 'receipt.json'), 'utf8'));
assert.equal(receipt.mode, 'openbot-android-preview');
assert.equal(receipt.existingAppShared, false);
const url = new URL(receipt.hubUrl);
assert.equal(url.hostname, '127.0.0.1');
const origin = url.origin, port = Number(url.port);
assert(Number.isSafeInteger(port) && port >= 1024);
const adb = process.env.OPENBOT_ADB || path.join(os.homedir(), '.local/share/openbot/android-tools/platform-tools/adb');
async function command(...args) {
  const result = await execute(adb, ['-s', options.serial, ...args], { timeout: 15000, maxBuffer: 3 * 1024 * 1024 });
  return result.stdout;
}
const shell = text => command('shell', text);
const output = path.resolve(options.out);
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
assert.equal(fs.statSync(output).mode & 0o077, 0);
const checks = [], result = { realPhysicalDevice: true, model: 'ELP-AN00',
  network: 'USB tunnel interrupted; not a Wi-Fi or Mac sleep test', checks, modelCalls: 0 };
const record = name => { checks.push({ name, ok: true }); console.log('PASS | ' + name); };
const finishDeadline = beginVerificationDeadline(path.join(output, 'android-recovery-verification.json'), result);
let device, tunnelRemoved = false, page;
async function webPage() {
  const view = await device.webView({ pkg: 'com.openbot.preview' }, { timeout: 10000 });
  const value = await view.page();
  assert.equal(new URL(value.url()).origin, origin);
  return value;
}
async function identity() {
  const value = await page.evaluate(async () => {
    const me = await fetch('/api/hub/me', { cache: 'no-store' });
    const bots = await fetch('/api/hub/bots', { cache: 'no-store' });
    return { meStatus: me.status, me: await me.json(), botStatus: bots.status, directory: await bots.json() };
  });
  assert.equal(value.meStatus, 200);
  assert.equal(value.botStatus, 200);
  assert.equal(value.directory.host.id, receipt.hostId);
  assert.deepEqual(value.directory.bots.map(bot => bot.id), receipt.bots.map(bot => bot.id));
  return { deviceId: value.me.deviceId, hubId: value.me.hubId, hostId: value.directory.host.id };
}
async function nativeXml() {
  await shell('uiautomator dump /data/local/tmp/openbot-preview-recovery.xml');
  const xml = await shell('cat /data/local/tmp/openbot-preview-recovery.xml');
  await shell('rm /data/local/tmp/openbot-preview-recovery.xml');
  return xml;
}
async function connect() {
  const xml = await nativeXml();
  const node = [...xml.matchAll(/<node\s[^>]*>/g)].map(match => match[0]).find(tag =>
    tag.includes('package="com.openbot.preview"') && tag.includes('class="android.widget.Button"') &&
    tag.includes('text="连接 Hub"') && tag.includes('enabled="true"'));
  assert(node, 'Native connection button was not visible');
  const bounds = node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
  assert(bounds, 'Connection button bounds missing');
  const [x1, y1, x2, y2] = bounds.slice(1).map(Number);
  await shell('input tap ' + Math.round((x1 + x2) / 2) + ' ' + Math.round((y1 + y2) / 2));
}
try {
  const devices = await _android.devices({ omitDriverInstall: true });
  device = devices.find(value => value.serial() === options.serial);
  assert(device, 'Authorized target Android device not found');
  page = await webPage();
  const before = await identity();
  record('paired phone has the expected Hub and Node before interruption');
  await shell('input keyevent KEYCODE_HOME');
  await shell('am start -W --user 0 -n com.openbot.preview/.MainActivity');
  assert.deepEqual(await identity(), before);
  record('background and foreground preserve the device identity');
  await shell('am force-stop --user 0 com.openbot.preview');
  await command('reverse', '--remove', 'tcp:' + port);
  tunnelRemoved = true;
  await shell('am start -W --user 0 -n com.openbot.preview/.MainActivity');
  await connect();
  const failureUi = await nativeXml();
  assert(failureUi.includes('Hub 暂时无法访问'), 'Unreachable Hub did not show the native retry state');
  record('cold start without the USB tunnel reports an unreachable Hub');
  await command('reverse', 'tcp:' + port, 'tcp:' + port);
  tunnelRemoved = false;
  await connect();
  page = await webPage();
  await page.locator('#chat-screen').waitFor({ state: 'visible', timeout: 10000 });
  assert.deepEqual(await identity(), before);
  record('explicit retry after tunnel restoration preserves the paired device');
  await page.screenshot({ path: path.join(output, 'phone-recovery-webview.png') });
  result.completed = true;
} catch (error) {
  result.completed = false;
  result.failure = { message: String(error.message).slice(0, 800) };
  console.error('FAIL | ' + result.failure.message);
  process.exitCode = 1;
} finally {
  if (tunnelRemoved) await command('reverse', 'tcp:' + port, 'tcp:' + port).catch(() => {});
  try { await device?.close(); } catch { result.deviceCleanup = 'not confirmed'; }
  result.recordedAt = new Date().toISOString();
  fs.writeFileSync(path.join(output, 'android-recovery-verification.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  const screenshot = path.join(output, 'phone-recovery-webview.png');
  if (fs.existsSync(screenshot)) fs.chmodSync(screenshot, 0o600);
  console.log(checks.length + ' checks; complete=' + result.completed);
  finishDeadline();
}
