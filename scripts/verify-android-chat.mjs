#!/usr/bin/env node
// One explicit real-model task on the isolated physical Android preview.
// Never re-run a paid submission automatically after an ambiguous response.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { _android } = createRequire(import.meta.url)('playwright-core');
const options = {}, args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const key = args[i].slice(2);
  assert(!Object.hasOwn(options, key), 'Duplicate option');
  if (args[i] === '--allow-model') { options[key] = true; continue; }
  assert(['--serial', '--home', '--out'].includes(args[i]) && args[i + 1], 'Use --serial DEVICE --home PREVIEW_HOME --out PRIVATE_DIR --allow-model');
  options[key] = args[++i];
}
assert(options.serial && options.home && options.out && options['allow-model'] === true, 'One paid task requires explicit --allow-model and isolated target');
const home = path.resolve(options.home), output = path.resolve(options.out);
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
assert.equal(fs.lstatSync(output).mode & 0o077, 0, 'Output must be private');
function privateJson(file) {
  const stat = fs.lstatSync(file);
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && !(stat.mode & 0o077), 'Private regular preview file required');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
const receipt = privateJson(path.join(home, 'receipt.json'));
const owner = privateJson(path.join(home, 'owner.json'));
assert.equal(receipt.mode, 'openbot-android-preview');
assert.equal(owner.kind, receipt.mode);
assert.equal(receipt.existingAppShared, false);
assert.equal(receipt.modelCallsEnabled, true);
assert.equal(receipt.status, 'listening');
const origin = new URL(receipt.hubUrl).origin;
assert.equal(origin, owner.issuer);
assert.equal(new URL(origin).hostname, '127.0.0.1');
const marker = 'ANDROID-LIVE-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
const evidenceFile = path.join(output, 'android-chat-verification.json');
const evidence = { version: 1, realPhysicalDevice: true, network: 'USB adb reverse; not Wi-Fi',
  existingAppShared: false, modelMode: 'explicit private Mac profile; no provider key on phone',
  marker, deviceSerialSha256: crypto.createHash('sha256').update(options.serial).digest('hex'),
  maxNewTasks: 1, submittedNewTasks: 0, upstreamRequestCount: 'not instrumented', checks: [] };
// An existing receipt requires human inspection, even if a previous process
// failed before it could determine whether the server accepted the request.
fs.writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const record = (name, detail = {}) => { evidence.checks.push({ name, ok: true, ...detail }); console.log('PASS | ' + name); };
let device, page, macToken;
async function macApi(route, body) {
  const response = await fetch(origin + route, { method: body === undefined ? 'GET' : 'POST',
    headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: origin }),
      ...(macToken ? { Authorization: 'Bearer ' + macToken } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000) });
  const value = await response.json();
  assert.equal(response.status, 200, route + ' status=' + response.status + '/' + (value.code || 'UNKNOWN'));
  return value;
}
async function phoneApi(route, body) {
  return page.evaluate(async ({ route, body }) => {
    const me = await (await fetch('/api/hub/me', { cache: 'no-store' })).json();
    const response = await fetch(route, { method: body === undefined ? 'GET' : 'POST', cache: 'no-store',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-OpenBot-CSRF': me.csrf },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  }, { route, body });
}
try {
  const devices = await _android.devices({ omitDriverInstall: true });
  device = devices.find(value => value.serial() === options.serial);
  assert(device, 'Authorized target Android not found');
  page = await (await device.webView({ pkg: 'com.openbot.preview' }, { timeout: 15000 })).page();
  assert.equal(new URL(page.url()).origin, origin);
  await page.goto(origin + '/');
  await page.locator('#chat-screen').waitFor({ state: 'visible' });
  await page.locator('#send-button:enabled').waitFor();
  const identity = await phoneApi('/api/hub/chat/identity');
  assert.equal(identity.status, 200);
  assert.equal(identity.body.available, true);
  assert.equal(identity.body.primaryBotId, receipt.primaryBotId);
  record('paired Android UI reads the explicit ready primary Bot');
  const login = await macApi('/api/hub/login', { username: owner.username, password: owner.password, kind: 'native', name: 'Mac live chat verification' });
  macToken = login.token;
  assert(macToken);
  const before = await macApi('/api/hub/chat/history?conversationId=main');
  const instruction = '这是手机与 Mac 的真实连接验收。请仅回复“' + marker + ' 手机已连接 Mac OpenBot。”，不要调用工具。';
  await page.locator('#message-input').fill(instruction);
  const acceptedResponse = page.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname === '/api/hub/chat/requests', { timeout: 20000 });
  // Exactly one UI click. Failure from this point never triggers a new POST.
  evidence.submissionAttempted = true;
  fs.writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
  await page.locator('#send-button').click();
  const response = await acceptedResponse;
  const accepted = await response.json(), submitted = response.request().postDataJSON();
  assert.equal(response.status(), 200, 'UI submit status=' + response.status() + '/' + (accepted.code || 'UNKNOWN'));
  assert.equal(accepted.duplicate, false);
  assert.equal(accepted.request.clientRequestId, submitted.requestId);
  assert.equal(accepted.request.botId, receipt.primaryBotId);
  evidence.submittedNewTasks = 1;
  evidence.requestId = accepted.request.id;
  evidence.clientRequestId = submitted.requestId;
  record('one real phone form submission accepted as a durable primary-Bot task', { acceptedStatus: accepted.request.status });
  let result;
  for (let i = 0; i < 120; i++) {
    const value = await phoneApi('/api/hub/chat/requests/' + accepted.request.id);
    assert.equal(value.status, 200);
    result = value.body.request;
    if (['done', 'failed', 'canceled', 'interrupted'].includes(result.status)) break;
    await new Promise(resolve => setTimeout(resolve, 750));
  }
  evidence.resultStatus = result?.status;
  assert.equal(result?.status, 'done', result?.error || 'Model task did not complete');
  assert(result.text.includes(marker), 'Actual model answer did not preserve the verification marker');
  evidence.answer = result.text;
  await page.locator('.turn-bot .turn-bubble').filter({ hasText: marker }).waitFor({ state: 'visible', timeout: 10000 });
  record('real subscription model result appears in the physical phone conversation');
  const duplicate = await phoneApi('/api/hub/chat/requests', submitted);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(duplicate.body.request.id, accepted.request.id);
  const conflict = await phoneApi('/api/hub/chat/requests', { ...submitted, text: instruction + ' changed' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'REQUEST_CONFLICT');
  record('same client ID returns the existing task; changed content is rejected');
  const after = await macApi('/api/hub/chat/history?conversationId=main');
  const shared = after.turns.find(turn => turn.id === accepted.request.id);
  assert.equal(shared?.text, result.text);
  assert.equal(shared?.clientRequestId, submitted.requestId);
  assert.equal(after.turns.length, before.turns.length + 1);
  const saved = privateJson(path.join(home, 'node/external/gateway.json'));
  assert.equal(saved.jobs.filter(job => job.clientRequestId === submitted.requestId).length, 1);
  record('authorized Mac reads the same account result; only one durable job exists');
  await page.reload();
  await page.locator('.turn-bot .turn-bubble').filter({ hasText: marker }).waitFor({ state: 'visible' });
  const restored = await phoneApi('/api/hub/chat/history?conversationId=main');
  assert.equal(restored.body.turns.filter(turn => turn.id === accepted.request.id).length, 1);
  record('phone reload restores the real conversation without another submission');
  await page.screenshot({ path: path.join(output, 'phone-live-chat.png') });
  fs.chmodSync(path.join(output, 'phone-live-chat.png'), 0o600);
  evidence.completed = true;
} catch (error) {
  evidence.completed = false;
  evidence.failure = { message: String(error.message).slice(0, 800) };
  console.error('FAIL | ' + evidence.failure.message);
  process.exitCode = 1;
} finally {
  if (macToken) { try { await macApi('/api/hub/logout', {}); } catch { evidence.macSessionCleanup = 'not confirmed'; } }
  await device?.close();
  evidence.recordedAt = new Date().toISOString();
  fs.writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
  console.log(evidence.checks.length + ' checks; complete=' + evidence.completed);
}
