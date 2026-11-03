'use strict';

const path = require('node:path');
const os = require('node:os');
const { readJson, writeJson, validBotId } = require('./persistence');
const { createMobileWebAuth } = require('./mobile-web-auth');
const { createMobileWebServer } = require('./mobile-web-server');
const { createMobileWebHost } = require('./mobile-web-host');
const { ensureMobileCertificate } = require('./mobile-web-certificates');
const { createNativeMobileVoiceService } = require('./native-mobile-voice-service');
const qrCode = require('../vendor/qrcode-generator/qrcode');

function localAddresses() {
  return Object.entries(os.networkInterfaces()).flatMap(([name, rows]) => (rows || []).filter(row =>
    row.family === 'IPv4' && !row.internal && !row.address.startsWith('169.254.') &&
    !name.startsWith('utun')).map(row => ({ address: row.address, label: name + ' · ' + row.address })))
    .sort((a, b) => a.label.localeCompare(b.label));
}
const fail = (code, message = '手机连接未完成。') => { throw Object.assign(new Error(message), { code }); };
const nativeSettingsValid = value => value && Object.keys(value).sort().join(',') === 'address,enabled,port,provider,version,voice' &&
  value.version === 1 && typeof value.enabled === 'boolean' && typeof value.address === 'string' &&
  Number.isInteger(value.port) && value.port >= 1024 && value.port <= 65535 && value.provider === 'mlx-local' && ['Vivian', 'Ryan'].includes(value.voice);

function createMobileWebManager({ home, webRoot, getState, hostOptions, changed = () => {},
  addresses = localAddresses, certificateFactory = ensureMobileCertificate,
  authFactory = createMobileWebAuth, serverFactory = createMobileWebServer, hostFactory = createMobileWebHost,
  inputArbiter, recognize, speechProvider, nativeServiceFactory = createNativeMobileVoiceService } = {}) {
  const file = path.join(home, 'mobile-web', 'settings.json');
  const loaded = readJson(file, { version: 1, enabled: false, address: '', port: 42327 }, value =>
    value?.version === 1 && typeof value.enabled === 'boolean' && typeof value.address === 'string' &&
    Number.isInteger(value.port) && value.port >= 1024 && value.port <= 65535);
  const nativeFile = path.join(home, 'mobile-web', 'native-voice-settings.json');
  const nativeLoaded = readJson(nativeFile, { version: 1, enabled: false, address: '', port: 42328, provider: 'mlx-local', voice: 'Vivian' }, nativeSettingsValid);
  let settings = loaded.value, error = loaded.warning, auth, adapter, server, certificate, changing = false, closed = false, pendingStart;
  let nativeSettings = nativeLoaded.value, nativeError = nativeLoaded.warning, nativeService, nativeCertificate,
    nativeChanging = false, nativeBlocked = false, nativeAbort, pendingNativeStart, pendingNativeStop;
  function status() {
    const network = server?.status();
    return { ok: true, enabled: settings.enabled, running: network?.running === true, origin: network?.url || '',
      addresses: addresses(), address: settings.address, changing, bots: getState().bots.map(bot => ({ id: bot.id, name: bot.name })),
      devices: auth?.listDevices() || [], error: error || '',
      ...(certificate ? { certificate: { fingerprint: certificate.metadata.caFingerprint256, expiresAt: certificate.metadata.validTo, needsTrust: true } } : {}) };
  }
  function nativeStatus() {
    const network = nativeService?.status();
    return { ok: true, ...nativeSettings, running: network?.running === true && !nativeBlocked, origin: network?.origin || '',
      addresses: addresses(), changing: nativeChanging, blocked: nativeBlocked, error: nativeError || '',
      connections: network?.connections || 0, cleanupUnknown: network?.cleanupUnknown || 0,
      devices: network?.devices || [], bots: getState().bots.map(bot => ({ id: bot.id, name: bot.name })),
      speech: speechProvider?.snapshot?.() || { provider: 'mlx-local', phase: 'unavailable' },
      ...(nativeCertificate ? { certificate: { fingerprint: nativeCertificate.metadata.caFingerprint256, expiresAt: nativeCertificate.metadata.validTo } } : {}) };
  }
  function publish() { try { changed(status()); } catch (_) {} }
  function save(next) { writeJson(file, next); settings = next; }
  function saveNative(next) { writeJson(nativeFile, next); nativeSettings = next; }
  function ensureOwners() {
    if (auth && adapter) return;
    auth = authFactory({ home });
    const ownerAuth = auth;
    try { adapter = hostFactory({ ...hostOptions, getState, authorize: principal => ownerAuth.assertPrincipal(principal),
      receiptFile: path.join(home, 'mobile-web', 'requests.json') }); }
    catch (cause) { auth.close(); auth = undefined; throw cause; }
  }
  function disposeOwners() {
    const currentAdapter = adapter, currentAuth = auth; adapter = undefined; auth = undefined;
    try { currentAdapter?.close(); } finally { currentAuth?.close(); }
  }
  // Browser and native transports have independent admission/lifecycles over
  // one authority and the one desktop conversation adapter.
  async function dispose() {
    const current = server;
    try { await current?.close(); if (server === current) server = undefined; }
    finally { if (!nativeService) disposeOwners(); }
  }
  async function disposeNative() {
    const current = nativeService;
    if (!current) return;
    try {
      const receipt = await current.close();
      if ((receipt?.cleanupUnknown || current.status()?.cleanupUnknown || 0) > 0) fail('NATIVE_CLEANUP_UNKNOWN', '手机语音任务尚未确认停止，请核查原任务。');
      if (nativeService === current) nativeService = undefined;
    } catch (cause) { nativeBlocked = true; nativeError = cause.code || 'NATIVE_CLEANUP_UNKNOWN'; throw cause; }
    finally { if (!nativeService && !server) disposeOwners(); }
  }
  function start(address, restoring = false) {
    if (closed || changing || nativeChanging) fail('MOBILE_BUSY', '手机连接正在处理，请稍后再试。');
    if (!addresses().some(row => row.address === address)) fail('MOBILE_ADDRESS_UNAVAILABLE', '请选择当前 Mac 可用的局域网地址。');
    if (error && loaded.warning) fail('MOBILE_SETTINGS_UNAVAILABLE', '手机连接配置需要恢复，请保留原文件后检查。');
    if (server?.status().running && address === settings.address) return status();
    if (nativeBlocked) fail('NATIVE_CLEANUP_UNKNOWN');
    if (nativeService?.status().running && nativeSettings.port === settings.port && nativeSettings.address === address) fail('NATIVE_PORT_CONFLICT');
    changing = true; publish();
    pendingStart = (async () => {
      try {
        await dispose();
        if (closed) fail('MOBILE_CLOSED', '手机连接已关闭。');
        certificate = certificateFactory({ home, host: address }); ensureOwners();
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
    })(); return pendingStart;
  }
  async function stop() {
    if (changing || nativeChanging) fail('MOBILE_BUSY', '手机连接正在处理，请稍后再试。');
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
  function startNative(input = {}, restoring = false) {
    if (closed || changing || nativeChanging || pendingNativeStop) fail('MOBILE_BUSY');
    if (nativeBlocked) fail('NATIVE_CLEANUP_UNKNOWN');
    if (nativeLoaded.warning) fail('NATIVE_SETTINGS_UNAVAILABLE');
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['address', 'port', 'voice', 'provider'].includes(k))) fail('NATIVE_SETTINGS_INVALID');
    const next = { ...nativeSettings, ...input, enabled: true };
    if (!nativeSettingsValid(next)) fail('NATIVE_SETTINGS_INVALID');
    if (!addresses().some(row => row.address === next.address)) fail('MOBILE_ADDRESS_UNAVAILABLE');
    if (next.port === settings.port && server?.status().running && next.address === settings.address) fail('NATIVE_PORT_CONFLICT');
    if (typeof recognize !== 'function' || !inputArbiter || !speechProvider || ['start', 'streamPcm', 'snapshot'].some(k => typeof speechProvider[k] !== 'function')) fail('NATIVE_DEPENDENCIES_UNAVAILABLE');
    if (nativeService?.status().running && ['address', 'port', 'voice', 'provider'].every(k => nativeSettings[k] === next[k])) return nativeStatus();
    nativeChanging = true; nativeAbort = new AbortController(); const signal = nativeAbort.signal; publish();
    const check = () => { if (closed || signal.aborted) fail('NATIVE_CLOSED'); };
    const aborting = new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('原生语音已关闭。'), { code: 'NATIVE_CLOSED' })), { once: true }));
    aborting.catch(() => {});
    pendingNativeStart = (async () => {
      try {
        await disposeNative(); check(); ensureOwners();
        nativeCertificate = certificateFactory({ home, host: next.address });
        nativeService = nativeServiceFactory({ home, mobileAuth: auth, mobileHost: adapter, inputArbiter, recognize, getState,
          speech: { stream: (text, options) => speechProvider.streamPcm(text, { ...options, voice: next.voice }) },
          host: next.address, port: next.port, tls: { certFile: nativeCertificate.certFile, keyFile: nativeCertificate.keyFile } });
        await Promise.race([speechProvider.start({ voice: next.voice }), aborting]); check();
        await Promise.race([nativeService.start(), aborting]); check();
        if (!restoring || !nativeSettings.enabled) saveNative(next);
        nativeSettings = next; nativeError = '';
      } catch (cause) {
        await disposeNative(); if (!server && !nativeService) disposeOwners();
        nativeError = cause.code || 'NATIVE_START_FAILED'; throw cause;
      } finally { nativeChanging = false; nativeAbort = undefined; publish(); }
      return nativeStatus();
    })(); return pendingNativeStart;
  }
  function stopNative() {
    if (pendingNativeStop) return pendingNativeStop;
    nativeAbort?.abort();
    // Fence the listener now, before waiting for a pending provider/listener start.
    const immediate = nativeService ? disposeNative() : Promise.resolve(); immediate.catch(() => {});
    pendingNativeStop = (async () => {
      let failure;
      try { saveNative({ ...nativeSettings, enabled: false }); } catch (cause) { failure = cause; }
      await pendingNativeStart?.catch(() => {});
      try { await immediate; await disposeNative(); } catch (cause) { failure = cause; }
      if (!server && !nativeService) disposeOwners();
      if (failure) throw failure;
      return nativeStatus();
    })().finally(() => { pendingNativeStop = undefined; publish(); }); return pendingNativeStop;
  }
  function pairNative(input) {
    if (closed || nativeChanging || nativeBlocked || !nativeService?.status().running) fail('NATIVE_NOT_RUNNING');
    return nativeService.createPairing(input);
  }
  function clearNativePairing() { nativeService?.clearPairing(); return { ok: true }; }
  function revokeNative(id) {
    if (closed || nativeChanging || nativeBlocked || !nativeService) fail('NATIVE_NOT_RUNNING');
    const result = nativeService.revoke(id); publish(); return result;
  }
  function revoke(id) { if (!auth) fail('MOBILE_NOT_RUNNING', '请先开启手机连接。'); auth.revoke(id); publish(); return status(); }
  function clearPairing() { auth?.clearPairing(); return { ok: true }; }
  async function restore() { if (settings.enabled && !error) { try { await start(settings.address, true); } catch (_) {} } return status(); }
  async function restoreNative() { if (nativeSettings.enabled && !nativeError) { try { await startNative({ address: nativeSettings.address, port: nativeSettings.port, provider: nativeSettings.provider, voice: nativeSettings.voice }, true); } catch (_) {} } return nativeStatus(); }
  async function close() {
    closed = true; nativeAbort?.abort();
    const nativeClose = nativeService ? disposeNative() : Promise.resolve(); nativeClose.catch(() => {});
    await Promise.all([pendingStart?.catch(() => {}), pendingNativeStart?.catch(() => {})]);
    const results = await Promise.allSettled([nativeClose, dispose(), disposeNative(), pendingNativeStop]);
    // Closing authority is also a synchronous admission fence on failed drains.
    disposeOwners();
    const failed = results.find(result => result.status === 'rejected'); if (failed) throw failed.reason;
  }
  function publicCertificate() { if (!certificate && !nativeCertificate) fail('MOBILE_CERTIFICATE_UNAVAILABLE', '请先开启手机连接。'); return Buffer.from((certificate || nativeCertificate).publicCertificate); }
  function nativePublicCertificate() { if (!nativeCertificate) fail('NATIVE_CERTIFICATE_UNAVAILABLE', '请先开启手机语音连接。'); return Buffer.from(nativeCertificate.publicCertificate); }
  return { status, start, stop, pair, revoke, clearPairing, restore, close, publicCertificate, nativePublicCertificate,
    nativeStatus, startNative, pairNative, clearNativePairing, revokeNative, stopNative, restoreNative };
}
module.exports = { createMobileWebManager, localAddresses };
