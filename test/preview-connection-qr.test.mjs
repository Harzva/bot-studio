import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import qr from '../src/preview-connection-qr.js';

const value = { ok: true, reachable: true, transport: 'HTTPS', usbRequired: false, url: 'https://192.0.2.42:14829' };

test('QR encoding is local, bounded and preserves the exact validated public origin', () => {
  const result = qr.createConnectionQr(value);
  assert.equal(result.url, value.url);
  assert.match(result.dataUrl, /^data:image\/gif;base64,[A-Za-z0-9+/]+=*$/);
  assert.match(result.terminal, /[█▀▄]/);
  assert(result.modules >= 21 && result.modules <= 41);
  assert.equal(qr.connectionQrAvailable(value), true);
  for (const url of ['https://user:secret@192.0.2.42:14829', 'https://192.0.2.42:14829?token=private',
    'https://192.0.2.42:14829#private', 'https://192.0.2.42:14829/path', 'http://192.0.2.42:14829',
    'https://example.com:14829', 'https://0.0.0.0:14829', 'https://224.0.0.1:14829', 'file:///private/secret']) {
    assert.throws(() => qr.createConnectionQr({ ...value, url }), { code: 'QR_URL_INVALID' });
  }
  for (const input of [{ ...value, usbRequired: true }, { ...value, url: 'https://127.0.0.1:14829' }]) {
    assert.equal(qr.connectionQrAvailable(input), false);
    assert.throws(() => qr.createConnectionQr(input), { code: 'QR_UNAVAILABLE' });
  }
});

test('HTML embeds the local image and hashes only its static copy script; no runtime URL injection or external asset', () => {
  const html = qr.renderConnectionQrPage(value);
  assert(html.includes(value.url));
  assert(!/\{\{[A-Z_]+\}\}/.test(html));
  assert.match(html, /default-src 'none'; img-src data:/);
  const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g));
  assert.equal(scripts.length, 1);
  assert(html.includes("script-src 'sha256-" + createHash('sha256').update(scripts[0][1]).digest('base64') + "'"));
  assert(!scripts[0][1].includes(value.url));
  assert(!/<(?:script|link|img)[^>]+(?:src|href)="https?:/i.test(html));
});

test('local export is an exclusive private file and never creates folders, overwrites or follows a symlink', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-qr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'connect.html');
  assert.equal(qr.writeConnectionQrPage(value, file), file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const before = fs.readFileSync(file);
  assert.throws(() => qr.writeConnectionQrPage(value, file), { code: 'QR_OUTPUT_EXISTS' });
  assert(fs.readFileSync(file).equals(before));
  const link = path.join(dir, 'linked.html'); fs.symlinkSync(file, link);
  assert.throws(() => qr.writeConnectionQrPage(value, link), { code: 'QR_OUTPUT_EXISTS' });
  assert(fs.readFileSync(file).equals(before));
  assert.throws(() => qr.writeConnectionQrPage(value, path.join(dir, 'missing', 'connect.html')), { code: 'QR_OUTPUT_INVALID' });
  assert.equal(fs.existsSync(path.join(dir, 'missing')), false);
  assert.throws(() => qr.writeConnectionQrPage(value, 'relative.html'), { code: 'QR_OUTPUT_INVALID' });
  assert.throws(() => qr.writeConnectionQrPage(value, path.join(dir, 'connect.png')), { code: 'QR_OUTPUT_INVALID' });
});
