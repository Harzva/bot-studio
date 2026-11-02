import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { X509Certificate } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { inspectPreviewConnection, formatConnectionGuide } from '../scripts/android-preview-connect.mjs';
const { ensurePreviewCertificate } = createRequire(import.meta.url)('../src/preview-tls');
const execute = promisify(execFile);
async function fixture(t, { tls, status = 401, payload, rawBody, host = '127.0.0.1' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-connect-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home'); fs.mkdirSync(home, { mode: 0o700 });
  const material = tls ? ensurePreviewCertificate({ dir: path.join(dir, 'tls'), host }) : null;
  const requests = [];
  const handler = (req, res) => { requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    const body = payload === undefined ? (status === 200 ? { ok: true, hubId: 'test-hub',
      issuer: new URL(receipt.hubUrl).origin, user: { id: 'test-user', username: 'PRIVATE_BODY_SENTINEL' },
      deviceId: 'test-device', csrf: 'PRIVATE_BODY_SENTINEL' } :
      { ok: false, code: 'HUB_UNAUTHORIZED', message: 'PRIVATE_BODY_SENTINEL' }) : payload;
    res.writeHead(status, { 'Content-Type': rawBody === undefined ? 'application/json' : 'text/html' });
    res.end(rawBody === undefined ? JSON.stringify(body) : rawBody); };
  const server = material ? https.createServer(material.tls, handler) : http.createServer(handler);
  await new Promise(resolve => server.listen(0, host, resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const receipt = { ok: true, mode: 'openbot-android-preview', existingAppShared: false, modelCallsEnabled: false,
    home: fs.realpathSync(home), status: 'listening', pid: 2147483647, hubHost: host,
    hubUrl: (tls ? 'https:' : 'http:') + '//' + host + ':' + server.address().port, tls: material?.metadata || null,
    credentialFile: '/DO_NOT_PRINT/owner.json', privateKeyFile: '/DO_NOT_PRINT/key.pem' };
  const save = () => fs.writeFileSync(path.join(home, 'receipt.json'), JSON.stringify(receipt), { mode: 0o600 });
  save(); return { dir, home, receipt, save, requests, material };
}
test('HTTP checks the actual endpoint without credentials; stale PID is not a health assertion', async t => {
  const f = await fixture(t), value = await inspectPreviewConnection({ home: f.home });
  assert.equal(value.reachable, true); assert.equal(value.httpStatus, 401); assert.equal(value.pairingRequired, true);
  assert.equal(value.transport, 'USB-loopback-HTTP'); assert.equal(value.wifiVerified, false);
  assert.deepEqual(f.requests, [{ method: 'GET', url: '/api/hub/me', authorization: undefined }]);
  assert(!JSON.stringify(value).includes('PRIVATE_BODY')); assert(!JSON.stringify(value).includes('DO_NOT_PRINT'));
  assert.match(formatConnectionGuide(value), /ADB reverse/);
});
test('HTTPS uses PEM and DER CA trust and emits simple phone instructions without claiming phone authorization', async t => {
  const f = await fixture(t, { tls: true, status: 200 }), der = path.join(f.dir, 'OpenBot-CA.cer');
  fs.writeFileSync(der, new X509Certificate(fs.readFileSync(f.material.caCertFile)).raw, { mode: 0o600 });
  for (const caFile of [f.material.caCertFile, der]) {
    const value = await inspectPreviewConnection({ home: f.home, caFile }), guide = formatConnectionGuide(value);
    assert.equal(value.httpStatus, 200); assert.equal(value.phoneTrustVerified, false); assert.equal(value.wifiVerified, false);
    assert.equal(value.phoneCaFilename, 'OpenBot-CA.cer'); assert.equal(value.phoneCaName, 'OpenBot CA');
    assert.match(guide, /CA 证书/); assert.match(guide, /不要选 WLAN/); assert.match(guide, /不代表某台手机已配对/);
    assert(!JSON.stringify(value).includes('PRIVATE_BODY')); assert(!JSON.stringify(value).includes('DO_NOT_PRINT'));
  }
});
test('a responding wrong service or foreign Hub session never passes the connection check', async t => {
  const cases = [
    { status: 200, payload: { ok: false, message: 'PRIVATE_BODY_SENTINEL' } },
    { status: 200, payload: { ok: true } },
    { status: 200, payload: { ok: true, hubId: 'hub', issuer: 'https://other.example', user: { id: 'user' }, deviceId: 'device' } },
    { status: 200, payload: { ok: true, hubId: '', issuer: 'https://other.example', user: { id: 'user' }, deviceId: 'device' } },
    { status: 200, payload: [] },
    { status: 401, payload: { ok: false, message: 'PRIVATE_BODY_SENTINEL' } },
    { status: 401, payload: { ok: false, code: 'OTHER_SERVICE_UNAUTHORIZED', message: 'PRIVATE_BODY_SENTINEL' } }
  ];
  for (const options of cases) {
    const f = await fixture(t, options);
    await assert.rejects(inspectPreviewConnection({ home: f.home }), error =>
      error.code === 'HUB_RESPONSE_UNEXPECTED' && !error.message.includes('PRIVATE_BODY_SENTINEL'));
    assert.deepEqual(f.requests, [{ method: 'GET', url: '/api/hub/me', authorization: undefined }]);
  }
});
test('invalid JSON is a protocol error on HTTP and HTTPS and never exports a QR page', async t => {
  for (const tls of [false, true]) {
    const f = await fixture(t, { tls, status: 200, rawBody: '<html>PRIVATE_BODY_SENTINEL</html>' });
    const out = path.join(f.dir, 'not-created.html');
    const command = ['scripts/android-preview-connect.mjs', '--home', f.home, '--json', '--qr-out', out];
    if (tls) command.push('--ca', f.material.caCertFile);
    await assert.rejects(execute(process.execPath, command, { cwd: path.resolve(import.meta.dirname, '..') }), error => {
      const report = JSON.parse(error.stdout);
      assert.equal(report.code, 'HUB_RESPONSE_UNEXPECTED'); assert.equal(report.ok, false);
      assert(!error.stdout.includes('PRIVATE_BODY_SENTINEL')); assert(!error.stdout.includes(f.home));
      return true;
    });
    assert.equal(fs.existsSync(out), false);
  }
});
test('wrong CA, remote HTTP, inconsistent origin and broken private receipt are rejected', async t => {
  const f = await fixture(t, { tls: true }), other = ensurePreviewCertificate({ dir: path.join(f.dir, 'other'), host: '127.0.0.1' });
  await assert.rejects(inspectPreviewConnection({ home: f.home }), error => error.code === 'CA_REQUIRED');
  await assert.rejects(inspectPreviewConnection({ home: f.home, caFile: other.caCertFile }), error => error.code === 'CA_INVALID');
  f.receipt.tls = other.metadata; f.save();
  await assert.rejects(inspectPreviewConnection({ home: f.home, caFile: other.caCertFile }), error => error.code === 'TLS_VERIFICATION_FAILED');
  f.receipt.hubUrl = 'http://192.168.1.8:14829'; f.receipt.hubHost = '192.168.1.8'; f.save();
  await assert.rejects(inspectPreviewConnection({ home: f.home }), error => error.code === 'ORIGIN_INVALID');
  f.receipt.hubUrl = 'http://127.0.0.1:14828'; f.receipt.hubHost = '127.0.0.2'; f.save();
  await assert.rejects(inspectPreviewConnection({ home: f.home }), error => error.code === 'ORIGIN_INVALID');
  fs.writeFileSync(path.join(f.home, 'receipt.json'), 'broken PRIVATE_CONTENT');
  await assert.rejects(inspectPreviewConnection({ home: f.home }), error => error.code === 'RECEIPT_INVALID' && !error.message.includes('PRIVATE_CONTENT'));
});
test('legacy and broad-permission receipts fail explicitly instead of guessing configuration', async t => {
  const f = await fixture(t); delete f.receipt.hubHost; f.save();
  await assert.rejects(inspectPreviewConnection({ home: f.home }), error => error.code === 'PREVIEW_RESTART_REQUIRED');
  f.receipt.hubHost = '127.0.0.1'; f.save(); fs.chmodSync(path.join(f.home, 'receipt.json'), 0o644);
  await assert.rejects(inspectPreviewConnection({ home: f.home }), error => error.code === 'RECEIPT_INVALID');
});
test('CLI JSON failures and unexpected response bodies stay redacted', async t => {
  const f = await fixture(t, { status: 503 });
  const command = ['scripts/android-preview-connect.mjs', '--home', f.home, '--json'];
  let failure;
  try { await execute(process.execPath, command, { cwd: path.resolve(import.meta.dirname, '..') }); } catch (error) { failure = error; }
  assert(failure); const report = JSON.parse(failure.stdout);
  assert.equal(report.code, 'HUB_RESPONSE_UNEXPECTED'); assert.equal(report.ok, false);
  assert(!failure.stdout.includes('PRIVATE_BODY')); assert(!failure.stdout.includes('DO_NOT_PRINT')); assert(!failure.stdout.includes(f.home));
});

test('CLI QR export follows a real LAN HTTPS check; normal JSON remains unchanged and no authorization is sent', async t => {
  const host = Object.values(os.networkInterfaces()).flat().find(address => address?.family === 'IPv4' && !address.internal)?.address;
  if (!host) { t.skip('No non-loopback local IPv4 interface for this owned endpoint'); return; }
  const f = await fixture(t, { tls: true, host }), cwd = path.resolve(import.meta.dirname, '..');
  const base = ['scripts/android-preview-connect.mjs', '--home', f.home, '--ca', f.material.caCertFile];
  const value = await inspectPreviewConnection({ home: f.home, caFile: f.material.caCertFile });
  const receiptBefore = fs.readFileSync(path.join(f.home, 'receipt.json'));
  const normal = await execute(process.execPath, [...base, '--json'], { cwd });
  assert.deepEqual(JSON.parse(normal.stdout), value);
  const terminal = await execute(process.execPath, base, { cwd });
  assert.match(terminal.stdout, /手机相机扫码打开连接页/);
  assert.match(terminal.stdout, /可互通的同一局域网/); assert.match(terminal.stdout, /Mac 可以连接网线/);
  assert.match(terminal.stdout, /访客 Wi-Fi、校园网可能阻止互访/);
  assert.match(terminal.stdout, /[█▀▄]/);
  const out = path.join(f.dir, 'phone-connect.html');
  const exported = await execute(process.execPath, [...base, '--json', '--qr-out', out], { cwd });
  assert.deepEqual(JSON.parse(exported.stdout), { ...value, qrFile: out });
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  const html = fs.readFileSync(out, 'utf8');
  assert(html.includes(value.url)); assert.match(html, /data:image\/gif;base64,/);
  assert(!html.includes('DO_NOT_PRINT')); assert(!html.includes('PRIVATE_BODY_SENTINEL'));
  await assert.rejects(execute(process.execPath, [...base, '--json', '--qr-out', out], { cwd }), error =>
    JSON.parse(error.stdout).code === 'QR_OUTPUT_EXISTS' && !error.stdout.includes(out));
  assert.equal(fs.readFileSync(out, 'utf8'), html);
  assert(fs.readFileSync(path.join(f.home, 'receipt.json')).equals(receiptBefore));
  assert(f.requests.every(request => request.method === 'GET' && request.url === '/api/hub/me' && request.authorization === undefined));
});

test('CLI never creates a QR page for a failed inspection or a USB-only origin', async t => {
  for (const status of [401, 503]) {
    const f = await fixture(t, { status }), out = path.join(f.dir, 'not-created.html');
    await assert.rejects(execute(process.execPath, ['scripts/android-preview-connect.mjs', '--home', f.home,
      '--json', '--qr-out', out], { cwd: path.resolve(import.meta.dirname, '..') }), error => {
      const report = JSON.parse(error.stdout);
      assert.equal(report.code, status === 401 ? 'QR_UNAVAILABLE' : 'HUB_RESPONSE_UNEXPECTED');
      assert(!error.stdout.includes(f.home)); assert(!error.stdout.includes('PRIVATE_BODY'));
      return true;
    });
    assert.equal(fs.existsSync(out), false);
  }
});
