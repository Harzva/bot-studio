'use strict';

// Native credentials are children of the existing desktop-owned mobile authority.
// These APIs are trusted host APIs; transports must not expose createPairing directly.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { validBotId } = require('./persistence');
const LIFETIME = 30 * 86400000;
const PURPOSES = ['phone-audio', 'esp-control'];
const ID = /^nvdevice_[a-f0-9]{32}$/;
const PARENT_ID = /^device_[a-f0-9]{32}$/;
const credentialPattern = prefix => new RegExp('^' + prefix + '_[A-Za-z0-9_-]{43}$');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const token = prefix => prefix + '_' + crypto.randomBytes(32).toString('base64url');
const equal = (a, b) => crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const fail = (code = 'NATIVE_VOICE_UNAUTHORIZED', status = 401) => {
  throw Object.assign(new Error(status === 401 ? '原生语音会话不可用，请重新配对。' : '原生语音连接不可用。'), { code, status });
};
function ids(value) {
  if (!Array.isArray(value) || !value.length || value.length > 100 || value.some(id => !validBotId(id)) || new Set(value).size !== value.length) fail('NATIVE_VOICE_INVALID', 400);
  return [...value];
}
function modes(value) {
  if (!Array.isArray(value) || !value.length || value.length > PURPOSES.length || value.some(v => !PURPOSES.includes(v)) || new Set(value).size !== value.length) fail('NATIVE_VOICE_INVALID', 400);
  return [...value];
}
function label(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !value.trim() || value.length > 80 || /[\u0000-\u001f\u007f]/u.test(value)) fail('NATIVE_VOICE_INVALID', 400);
  return value.trim();
}
function inputKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) fail('NATIVE_VOICE_INVALID', 400);
}
function directory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) || process.getuid && stat.uid !== process.getuid()) throw Error('private directory');
}
function readState(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024 || (stat.mode & 0o077) || process.getuid && stat.uid !== process.getuid()) throw Error('private file');
    const state = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!state || Object.keys(state).sort().join(',') !== 'devices,version' || state.version !== 1 || !Array.isArray(state.devices) || state.devices.length > 100) throw Error('state');
    const seenIds = new Set(), seenHashes = new Set(), seenParents = new Set();
    for (const d of state.devices) {
      if (!d || Object.keys(d).sort().join(',') !== 'botIds,createdAt,expiresAt,id,modes,name,principalId,revokedAt,tokenHash' ||
          typeof d.id !== 'string' || !ID.test(d.id) || seenIds.has(d.id) || typeof d.principalId !== 'string' || !PARENT_ID.test(d.principalId) || seenParents.has(d.principalId) ||
          typeof d.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(d.tokenHash) || seenHashes.has(d.tokenHash) ||
          !Number.isSafeInteger(d.createdAt) || d.createdAt < 0 || !Number.isSafeInteger(d.expiresAt) || d.expiresAt <= d.createdAt || d.expiresAt - d.createdAt > LIFETIME ||
          d.revokedAt !== null && (!Number.isSafeInteger(d.revokedAt) || d.revokedAt < d.createdAt)) throw Error('device');
      ids(d.botIds); modes(d.modes);
      if (label(d.name) !== d.name) throw Error('name');
      seenIds.add(d.id); seenHashes.add(d.tokenHash); seenParents.add(d.principalId);
    }
    return state;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function immutable(value) {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) immutable(child); Object.freeze(value); }
  return value;
}
function createNativeMobileVoiceAuth({ home, mobileAuth, now = Date.now } = {}) {
  if (!path.isAbsolute(home || '') || typeof now !== 'function' || !mobileAuth ||
      ['createDevice', 'assertPrincipal', 'revoke', 'onChange', 'close'].some(k => typeof mobileAuth[k] !== 'function')) fail('NATIVE_VOICE_INVALID', 400);
  const dir = path.join(home, 'mobile-web'), file = path.join(dir, 'native-voice-devices.json');
  let data = { version: 1, devices: [] }, pending = null, closed = false, generation = 0;
  const sessions = new Map(), listeners = new Set();
  try {
    if (fs.existsSync(dir)) directory(dir);
    try { data = readState(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  } catch (_) { fail('NATIVE_VOICE_STATE_UNAVAILABLE', 503); }
  function ready() { if (closed) fail('NATIVE_VOICE_CLOSED', 503); }
  function notify(event) {
    const frozen = immutable(event);
    for (const listener of [...listeners]) {
      try { const result = listener(frozen); if (result && typeof result.catch === 'function') result.catch(() => {}); } catch (_) {}
    }
  }
  function commit(next) {
    ready();
    let temp, fd;
    try {
      directory(dir);
      // Recheck the existing pathname before replacing it; never follow links or
      // recover authority from an unvalidated backup.
      try { readState(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      temp = file + '.' + crypto.randomBytes(12).toString('hex') + '.tmp';
      fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      fs.writeFileSync(fd, JSON.stringify(next, null, 2) + '\n'); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      fs.renameSync(temp, file); data = next;
    } catch (_) { fail('NATIVE_VOICE_STATE_UNAVAILABLE', 503); }
    finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
      if (temp) { try { fs.unlinkSync(temp); } catch (_) {} }
    }
  }
  function publicDevice(d) {
    return { id: d.id, principalId: d.principalId, name: d.name, botIds: [...d.botIds], modes: [...d.modes], createdAt: d.createdAt, expiresAt: d.expiresAt, revokedAt: d.revokedAt };
  }
  function validate(d) {
    ready();
    if (!d || d.revokedAt !== null || d.expiresAt <= now()) fail();
    try { return mobileAuth.assertPrincipal({ id: d.principalId, botIds: [...d.botIds] }); } catch (_) { fail(); }
  }
  function result(d) {
    return immutable({ principal: validate(d), grants: { botIds: [...d.botIds], modes: [...d.modes] }, device: publicDevice(d) });
  }
  function findCredential(value) {
    ready();
    if (typeof value !== 'string' || !credentialPattern('nv1').test(value)) fail();
    const hash = digest(value), d = data.devices.find(d => equal(d.tokenHash, hash));
    validate(d); return d;
  }
  function pruneSessions() {
    for (const [hash, session] of sessions) {
      try { if (session.expiresAt <= now()) throw Error(); validate(data.devices.find(d => d.id === session.nativeDeviceId)); }
      catch (_) { sessions.delete(hash); }
    }
  }
  const unsubscribe = mobileAuth.onChange(event => {
    pruneSessions();
    // Synchronous notification lets transports fence and cancel active work at
    // the same authority commit, including parent close.
    notify({ type: 'parent-change', parentType: event.type, principalId: event.principalId });
  });
  return {
    createPairing(input = {}) {
      ready(); inputKeys(input, ['botIds', 'name', 'modes']);
      const requested = { botIds: ids(input.botIds), name: label(input.name, '原生手机'), modes: modes(input.modes) };
      const code = token('np1'), expiresAt = now() + 120000;
      pending = { ...requested, hash: digest(code), expiresAt };
      return { code, expiresAt };
    },
    // Cancellation only removes the unconsumed code; existing credentials and
    // sessions stay live. It is safe after the authority has been fenced closed.
    clearPairing() { pending = null; return { ok: true }; },
    exchange(code, deviceName) {
      ready();
      if (typeof code !== 'string' || !credentialPattern('np1').test(code) || !pending || pending.expiresAt <= now() || !equal(pending.hash, digest(code))) fail();
      const request = pending, deviceLabel = label(deviceName, request.name);
      const live = data.devices.filter(d => { try { validate(d); return true; } catch (_) { return false; } });
      if (live.length >= 100) fail('NATIVE_VOICE_DEVICE_LIMIT', 409);
      const parent = mobileAuth.createDevice({ botIds: request.botIds, name: deviceLabel });
      const credential = token('nv1'), createdAt = now();
      const d = { id: 'nvdevice_' + crypto.randomBytes(16).toString('hex'), principalId: parent.principal.id, name: deviceLabel,
        botIds: [...request.botIds], modes: [...request.modes], createdAt, expiresAt: Math.min(createdAt + LIFETIME, parent.device.expiresAt), revokedAt: null, tokenHash: digest(credential) };
      try { validate(d); commit({ version: 1, devices: [...live, d] }); }
      catch (error) {
        // Parent authority must never survive a failed child credential commit.
        try { mobileAuth.revoke(parent.principal.id); }
        catch (_) { mobileAuth.close(); } // If durable rollback fails, fence all authority in this process.
        throw error;
      }
      if (pending === request) pending = null;
      notify({ type: 'commit', principalId: d.principalId, nativeDeviceId: d.id });
      return { token: credential, ...result(d) };
    },
    authenticate(value) { return result(findCredential(value)); },
    listDevices() { ready(); return immutable(data.devices.map(publicDevice)); },
    assertPrincipal(principal) {
      ready();
      if (!principal || typeof principal.id !== 'string' || !PARENT_ID.test(principal.id)) fail();
      const d = data.devices.find(d => d.principalId === principal.id);
      const validated = validate(d);
      if (!Array.isArray(principal.botIds) || principal.botIds.length !== validated.botIds.length || new Set(principal.botIds).size !== validated.botIds.length || principal.botIds.some(id => !validated.botIds.includes(id))) fail();
      return immutable(validated);
    },
    issueSession(value, input = {}) {
      const d = findCredential(value); inputKeys(input, ['botId', 'mode']);
      if (!validBotId(input.botId) || !PURPOSES.includes(input.mode)) fail('NATIVE_VOICE_INVALID', 400);
      if (!d.botIds.includes(input.botId) || !d.modes.includes(input.mode)) fail('NATIVE_VOICE_FORBIDDEN', 403);
      pruneSessions();
      if (sessions.size >= 1000 || [...sessions.values()].filter(s => s.nativeDeviceId === d.id).length >= 32) fail('NATIVE_VOICE_SESSION_LIMIT', 429);
      // One host-clock sample defines the duration; clients can anchor this
      // bounded budget to their own monotonic clock without comparing walls.
      const issuedAt = now(), expiresAt = Math.min(issuedAt + 300000, d.expiresAt);
      if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || expiresAt <= issuedAt) fail();
      const accessToken = token('na1');
      const context = immutable({ principal: validate(d), grants: { botIds: [...d.botIds], modes: [...d.modes] }, nativeDeviceId: d.id,
        botId: input.botId, mode: input.mode, connectionId: 'native_' + crypto.randomBytes(16).toString('hex'), generation: ++generation, issuedAt, expiresAt });
      sessions.set(digest(accessToken), context);
      return { accessToken, ...context };
    },
    authenticateSession(value) {
      ready();
      if (typeof value !== 'string' || !credentialPattern('na1').test(value)) fail();
      const hash = digest(value), context = sessions.get(hash);
      if (!context || context.expiresAt <= now()) { sessions.delete(hash); fail(); }
      const d = data.devices.find(d => d.id === context.nativeDeviceId);
      validate(d);
      if (!d.botIds.includes(context.botId) || !d.modes.includes(context.mode)) fail();
      return context;
    },
    revoke(id) {
      ready();
      if (typeof id !== 'string' || !ID.test(id)) fail('NATIVE_VOICE_INVALID', 400);
      const d = data.devices.find(d => d.id === id);
      if (!d) fail('NATIVE_VOICE_NOT_FOUND', 404);
      commit({ version: 1, devices: data.devices.map(v => v.id === id ? { ...v, revokedAt: v.revokedAt ?? now() } : v) });
      pruneSessions(); notify({ type: 'revoke', principalId: d.principalId, nativeDeviceId: id });
      return { ok: true };
    },
    onChange(listener) {
      ready(); if (typeof listener !== 'function') fail('NATIVE_VOICE_INVALID', 400);
      listeners.add(listener); return () => listeners.delete(listener);
    },
    close() {
      if (closed) return;
      closed = true; pending = null; sessions.clear(); unsubscribe(); notify({ type: 'close' }); listeners.clear();
    }
  };
}
module.exports = { createNativeMobileVoiceAuth };
