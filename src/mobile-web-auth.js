'use strict';

// Desktop-owned pairing. Browser credentials are never stored in plaintext.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJson, validBotId } = require('./persistence');
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const equal = (a, b) => crypto.timingSafeEqual(Buffer.from(digest(String(a))), Buffer.from(digest(String(b))));
const fail = (code = 'MOBILE_UNAUTHORIZED', status = 401) => {
  throw Object.assign(new Error(status === 401 ? '设备会话不可用，请在桌面重新扫码连接。' : '手机连接参数无效。'), { code, status });
};
function botIds(value) {
  if (!Array.isArray(value) || !value.length || value.length > 100 || value.some(id => !validBotId(id)) || new Set(value).size !== value.length)
    fail('MOBILE_INVALID', 400);
  return [...value];
}
function name(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !value.trim() || value.length > 80 || /[\u0000-\u001f\u007f]/u.test(value)) fail('MOBILE_INVALID', 400);
  return value.trim();
}
function privateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) || process.getuid && stat.uid !== process.getuid())
    fail('MOBILE_STATE_UNAVAILABLE', 503);
}
function readState(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024 || (stat.mode & 0o077) || process.getuid && stat.uid !== process.getuid()) throw Error('private file');
    const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!value || value.version !== 1 || Object.keys(value).sort().join(',') !== 'devices,version' || !Array.isArray(value.devices) || value.devices.length > 100) throw Error('state');
    const ids = new Set(), hashes = new Set();
    for (const d of value.devices) {
      if (!d || Object.keys(d).sort().join(',') !== 'botIds,createdAt,expiresAt,id,name,revokedAt,tokenHash' ||
          !/^device_[a-f0-9]{32}$/.test(d.id) || ids.has(d.id) || !/^[a-f0-9]{64}$/.test(d.tokenHash) || hashes.has(d.tokenHash) ||
          !Number.isSafeInteger(d.createdAt) || !Number.isSafeInteger(d.expiresAt) || d.expiresAt <= d.createdAt ||
          d.revokedAt !== null && !Number.isSafeInteger(d.revokedAt)) throw Error('device');
      botIds(d.botIds); name(d.name); ids.add(d.id); hashes.add(d.tokenHash);
    }
    return value;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function createMobileWebAuth({ home, now = Date.now } = {}) {
  if (!path.isAbsolute(home || '') || typeof now !== 'function') fail('MOBILE_INVALID', 400);
  const dir = path.join(home, 'mobile-web'), file = path.join(dir, 'devices.json');
  let data = { version: 1, devices: [] }, pending = null, closed = false;
  const listeners = new Set();
  function notify(event) {
    for (const listener of [...listeners]) {
      try { const result = listener(Object.freeze(event)); if (result && typeof result.catch === 'function') result.catch(() => {}); } catch (_) {}
    }
  }
  try {
    if (fs.existsSync(dir)) privateDirectory(dir);
    try { data = readState(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  } catch (_) { fail('MOBILE_STATE_UNAVAILABLE', 503); }
  const ready = () => { if (closed) fail('MOBILE_CLOSED', 503); };
  function commit(next, event = { type: 'commit' }) {
    ready();
    try { privateDirectory(dir); writeJson(file, next); data = next; }
    catch (_) { fail('MOBILE_STATE_UNAVAILABLE', 503); }
    notify(event);
  }
  function publicDevice(d) {
    return { id: d.id, name: d.name, botIds: [...d.botIds], createdAt: d.createdAt, expiresAt: d.expiresAt, revokedAt: d.revokedAt };
  }
  function authenticate(token) {
    ready();
    if (typeof token !== 'string' || !TOKEN.test(token)) fail();
    const hash = digest(token), d = data.devices.find(d => equal(d.tokenHash, hash));
    if (!d || d.revokedAt !== null || d.expiresAt <= now()) fail();
    return { id: d.id, botIds: [...d.botIds] };
  }
  function assertPrincipal(principal) {
    ready();
    const d = principal && data.devices.find(d => d.id === principal.id);
    if (!d || d.revokedAt !== null || d.expiresAt <= now() || !Array.isArray(principal.botIds) ||
        principal.botIds.length !== d.botIds.length || new Set(principal.botIds).size !== d.botIds.length ||
        principal.botIds.some(id => !d.botIds.includes(id))) fail();
    return { id: d.id, botIds: [...d.botIds] };
  }
  function register(ids, deviceLabel) {
    const live = data.devices.filter(d => d.revokedAt === null && d.expiresAt > now());
    if (live.length >= 100) fail('MOBILE_DEVICE_LIMIT', 409);
    const credential = crypto.randomBytes(32).toString('base64url'), createdAt = now();
    const d = { id: 'device_' + crypto.randomBytes(16).toString('hex'), name: deviceLabel, botIds: [...ids],
      createdAt, expiresAt: createdAt + 30 * 86400000, revokedAt: null, tokenHash: digest(credential) };
    commit({ version: 1, devices: [...live, d] });
    return { credential, principal: { id: d.id, botIds: [...d.botIds] }, device: publicDevice(d) };
  }
  return {
    createPairing(input = {}, { baseUrl } = {}) {
      ready();
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['botIds', 'name'].includes(k))) fail('MOBILE_INVALID', 400);
      let origin;
      try { const u = new URL(baseUrl); if (u.origin !== baseUrl || u.username || u.password || !['http:', 'https:'].includes(u.protocol) || u.protocol === 'http:' && u.hostname !== '127.0.0.1') throw Error(); origin = u.origin; }
      catch (_) { fail('MOBILE_INVALID', 400); }
      const token = crypto.randomBytes(32).toString('base64url'), expiresAt = now() + 120000;
      pending = { hash: digest(token), botIds: botIds(input.botIds), name: name(input.name, '手机浏览器'), expiresAt };
      return { url: origin + '/phone/#pair=' + token, expiresAt };
    },
    exchange(token, deviceName) {
      ready();
      if (typeof token !== 'string' || !TOKEN.test(token) || !pending || pending.expiresAt <= now() || !equal(pending.hash, digest(token))) fail();
      const request = pending, deviceLabel = name(deviceName, request.name);
      const result = register(request.botIds, deviceLabel); if (pending === request) pending = null;
      return { token: result.credential, principal: result.principal, csrf: digest('openbot-mobile-csrf:' + result.credential), device: result.device };
    },
    // Trusted desktop callers only. The random browser credential is discarded.
    createDevice(input = {}) {
      ready();
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['botIds', 'name'].includes(k))) fail('MOBILE_INVALID', 400);
      const result = register(botIds(input.botIds), name(input.name, '原生手机'));
      return { principal: result.principal, device: result.device };
    },
    authenticate,
    assertPrincipal,
    csrf(token) { authenticate(token); return digest('openbot-mobile-csrf:' + token); },
    device(token) { const p = authenticate(token); return publicDevice(data.devices.find(d => d.id === p.id)); },
    listDevices() { ready(); return data.devices.map(publicDevice); },
    revoke(id) {
      ready();
      if (typeof id !== 'string' || !/^device_[a-f0-9]{32}$/.test(id)) fail('MOBILE_INVALID', 400);
      if (!data.devices.some(d => d.id === id)) fail('MOBILE_NOT_FOUND', 404);
      commit({ version: 1, devices: data.devices.map(d => d.id === id ? { ...d, revokedAt: d.revokedAt ?? now() } : d) }, { type: 'revoke', principalId: id });
      return { ok: true };
    },
    clearPairing() { pending = null; },
    onChange(listener) {
      ready();
      if (typeof listener !== 'function') fail('MOBILE_INVALID', 400);
      listeners.add(listener); return () => listeners.delete(listener);
    },
    close() {
      if (closed) return;
      pending = null; closed = true; notify({ type: 'close' }); listeners.clear();
    }
  };
}
module.exports = { createMobileWebAuth };
