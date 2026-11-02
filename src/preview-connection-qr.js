'use strict';

// Local presentation of an already-checked preview origin. QR generation does
// not contact a service, carry credentials, or grant a phone authorization.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const qrcode = require('../vendor/qrcode-generator/qrcode');

function fail(code) { throw Object.assign(new Error(code), { code }); }
function checkedOrigin(value) {
  if (value && value.usbRequired === true) fail('QR_UNAVAILABLE');
  if (!value || value.ok !== true || value.reachable !== true || value.transport !== 'HTTPS' ||
      typeof value.url !== 'string' || value.url.length > 256) fail('QR_URL_INVALID');
  let url;
  try { url = new URL(value.url); } catch { fail('QR_URL_INVALID'); }
  const first = Number(url.hostname.split('.')[0]);
  if (url.protocol !== 'https:' || net.isIP(url.hostname) !== 4 || first === 0 || first >= 224 ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      !url.port || Number(url.port) < 1024 || url.origin !== value.url) fail('QR_URL_INVALID');
  if (value.usbRequired !== false || first === 127) fail('QR_UNAVAILABLE');
  return value.url;
}

function connectionQrAvailable(value) {
  try { checkedOrigin(value); return true; } catch { return false; }
}

function createConnectionQr(value) {
  const url = checkedOrigin(value);
  const qr = qrcode(0, 'M');
  qr.addData(url, 'Byte');
  qr.make();
  const dataUrl = qr.createDataURL(6, 24);
  if (!/^data:image\/gif;base64,[A-Za-z0-9+/]+=*$/.test(dataUrl)) fail('QR_GENERATION_FAILED');
  return { url, dataUrl, terminal: qr.createASCII(1, 4), modules: qr.getModuleCount() };
}

const escapeHtml = value => String(value).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

function renderConnectionQrPage(value) {
  const qr = createConnectionQr(value);
  let template;
  try { template = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'phone-connect.html'), 'utf8'); }
  catch { fail('QR_TEMPLATE_INVALID'); }
  if (template.length > 131072) fail('QR_TEMPLATE_INVALID');
  const scripts = Array.from(template.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi));
  if (scripts.length > 1 || scripts.some(match => match[1].trim() || match[2].includes('{{'))) fail('QR_TEMPLATE_INVALID');
  const scriptHash = scripts.length ? "'sha256-" + crypto.createHash('sha256').update(scripts[0][2]).digest('base64') + "'" : "'none'";
  const values = {
    UI_LANGUAGE: value.language === 'en' || value.language === 'zh-CN' ? value.language : 'system',
    QR_DATA_URL: qr.dataUrl,
    HUB_URL: escapeHtml(qr.url),
    CONNECTION_NOTE: '手机与 Mac 连接同一 Wi-Fi，用相机扫码打开手机网页版，再按页面完成配对。',
    TRUST_NOTE: '首次使用 HTTPS 时，手机仍需信任这台 Mac 的公开 CA 证书。扫码不会自动授权设备。',
    CSP_SCRIPT_HASH: scriptHash
  };
  for (const [key, text] of Object.entries(values)) template = template.replaceAll('{{' + key + '}}', text);
  if (/\{\{[A-Z_]+\}\}/.test(template) || !template.includes(qr.dataUrl) || !template.includes(escapeHtml(qr.url))) fail('QR_TEMPLATE_INVALID');
  return template;
}

function writeConnectionQrPage(value, outputFile) {
  if (typeof outputFile !== 'string' || outputFile.includes('\0') || !path.isAbsolute(outputFile) ||
      outputFile.length > 4096 || !/\.html$/i.test(outputFile)) fail('QR_OUTPUT_INVALID');
  // Finish validation/rendering before creating anything; never replace an
  // existing export or follow a leaf symlink.
  const html = renderConnectionQrPage(value);
  let fd, identity, complete = false;
  try {
    fd = fs.openSync(outputFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
      fs.constants.O_NOFOLLOW, 0o600);
    identity = fs.fstatSync(fd);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, html, 'utf8');
    fs.fsyncSync(fd);
    complete = true;
    return outputFile;
  } catch (error) {
    fail(error.code === 'EEXIST' || error.code === 'ELOOP' ? 'QR_OUTPUT_EXISTS' : 'QR_OUTPUT_INVALID');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (!complete && identity) {
      try {
        const current = fs.lstatSync(outputFile);
        if (current.dev === identity.dev && current.ino === identity.ino) fs.unlinkSync(outputFile);
      } catch { /* A concurrent owner is never removed. */ }
    }
  }
}

module.exports = { connectionQrAvailable, createConnectionQr, renderConnectionQrPage, writeConnectionQrPage };
