'use strict';

const path = require('node:path');
const os = require('node:os');
const { readJson, writeJson, validBotId } = require('./persistence');
const { createMobileWebAuth } = require('./mobile-web-auth');
const { createMobileWebServer } = require('./mobile-web-server');
const { createMobileWebHost } = require('./mobile-web-host');
const { ensureMobileCertificate } = require('./mobile-web-certificates');
const qrCode = require('../vendor/qrcode-generator/qrcode');

function localAddresses() {
  return Object.entries(os.networkInterfaces()).flatMap(([name, rows]) => (rows || []).filter(row =>
    row.family === 'IPv4' && !row.internal && !row.address.startsWith('169.254.') &&
    !name.startsWith('utun')).map(row => ({ address: row.address, label: name + ' · ' + row.address })))
    .sort((a, b) => a.label.localeCompare(b.label));
}
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

function createMobileWebManager({ home, webRoot, getState, hostOptions, changed = () => {},
  addresses = localAddresses, certificateFactory = ensureMobileCertificate,
  authFactory = createMobileWebAuth, serverFactory = createMobileWebServer, hostFactory = createMobileWebHost } = {}) {
  const file = path.join(home, 'mobile-web', 'settings.json');
  const loaded = readJson(file, { version: 1, enabled: false, address: '', port: 42327 }, value =>
    value?.version === 1 && typeof value.enabled === 'boolean' && typeof value.address === 'string' &&
    Number.isInteger(value.port) && value.port >= 1024 && value.port <= 65535);
  let settings = loaded.value, error = loaded.warning, auth, adapter, server, certificate, changing = false, closed = false, pendingStart;
  function status() {
    const network = server?.status();
    return { ok: true, enabled: settings.enabled, running: network?.running === true, origin: network?.url || '',
      addresses: addresses(), address: settings.address, changing, bots: getState().bots.map(bot => ({ id: bot.id, name: bot.name })),
      devices: auth?.listDevices() || [], error: error || '',
      ...(certificate ? { certificate: { fingerprint: certificate.metadata.caFingerprint256, expiresAt: certificate.metadata.validTo, needsTrust: true } } : {}) };
  }
  function publish() { try { changed(status()); } catch (_) {} }
  function save(next) { writeJson(file, next); settings = next; }
  async function dispose() {
    const current = server, currentAdapter = adapter, currentAuth = auth;
    adapter = undefined; auth = undefined;
    try {
      await current?.close();
      if (server === current) server = undefined;
    } finally {
      // Close authority even when the listener fails to drain. Keep that
      // listener reference until a later close succeeds so it can be retried.
      try { currentAdapter?.close(); } finally { currentAuth?.close(); }
    }
  }
  function start(address, restoring = false) {
    if (closed || changing) fail('MOBILE_BUSY', '手机连接正在处理，请稍后再试。');
    if (!addresses().some(row => row.address === address)) fail('MOBILE_ADDRESS_UNAVAILABLE', '请选择当前 Mac 可用的局域网地址。');
    if (error && loaded.warning) fail('MOBILE_SETTINGS_UNAVAILABLE', '手机连接配置需要恢复，请保留原文件后检查。');
    if (server?.status().running && address === settings.address) return status();
    changing = true; publish();
    pendingStart = (async () => {
    try {
      await dispose();
      if (closed) fail('MOBILE_CLOSED', '手机连接已关闭。');
      certificate = certificateFactory({ home, host: address });
      auth = authFactory({ home });
      const ownerAuth = auth;
      adapter = hostFactory({ ...hostOptions, getState, authorize: principal => ownerAuth.assertPrincipal(principal),
        receiptFile: path.join(home, 'mobile-web', 'requests.json') });
      server = serverFactory({ auth, adapter, webRoot, host: address, port: settings.port,
        tls: { certFile: certificate.certFile, keyFile: certificate.keyFile } });
      await server.start();
      if (closed) fail('MOBILE_CLOSED', '手机连接已关闭。');
      if (!restoring || !settings.enabled) save({ ...settings, enabled: true, address });
      error = '';
    } catch (cause) {
      await dispose(); error = cause.code === 'EADDRINUSE' ? '手机连接端口正被占用，请关闭冲突服务后重试。' : '手机连接未启动，请检查本机网络与证书。';
      throw Object.assign(new Error(error), { code: cause.code || 'MOBILE_START_FAILED' });
    } finally { changing = false; publish(); }
    return status();
    })();
    return pendingStart;
  }
  async function stop() {
    if (changing) fail('MOBILE_BUSY', '手机连接正在处理，请稍后再试。');
    changing = true;
    try { try { save({ ...settings, enabled: false }); error = ''; }
      catch (cause) { error = '连接已停止，但关闭设置无法保存；下次启动前请检查本机存储。'; throw cause; }
      finally { await dispose(); } }
    finally { changing = false; publish(); }
    return status();
  }
  function pair(botIds) {
    if (closed || changing || !server?.status().running || !auth) fail('MOBILE_NOT_RUNNING', '请先开启手机连接。');
    if (!Array.isArray(botIds) || !botIds.length || botIds.length > 100 || new Set(botIds).size !== botIds.length ||
      botIds.some(id => !validBotId(id) || !getState().bots.some(bot => bot.id === id))) fail('MOBILE_SCOPE_INVALID', '请选择允许这台手机访问的 Bot。');
    const pairing = auth.createPairing({ botIds }, { baseUrl: server.status().url });
    const code = qrCode(0, 'M'); code.addData(pairing.url, 'Byte'); code.make();
    return { ok: true, ...pairing, qrDataUrl: code.createDataURL(6, 24) };
  }
  function revoke(id) { if (!auth) fail('MOBILE_NOT_RUNNING', '请先开启手机连接。'); auth.revoke(id); publish(); return status(); }
  function clearPairing() { auth?.clearPairing(); return { ok: true }; }
  async function restore() { if (settings.enabled && !error) { try { await start(settings.address, true); } catch (_) {} } return status(); }
  async function close() { closed = true; await pendingStart?.catch(() => {}); await dispose(); }
  function publicCertificate() { if (!certificate) fail('MOBILE_CERTIFICATE_UNAVAILABLE', '请先开启手机连接。'); return Buffer.from(certificate.publicCertificate); }
  return { status, start, stop, pair, revoke, clearPairing, restore, close, publicCertificate };
}

module.exports = { createMobileWebManager, localAddresses };
