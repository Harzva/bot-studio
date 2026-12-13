'use strict';
const { isIPv4 } = require('node:net');
const { validBotId } = require('./persistence');
async function handleNativeVoiceAction(request, { getManager, assertOpen, exportCertificate }) {
  const invalid = () => { throw Object.assign(new Error('原生语音参数无效。'), { code: 'NATIVE_INVALID' }); };
  const fields = { start: ['address', 'port', 'voice'], stop: [], pair: ['botIds', 'name'], 'clear-pairing': [], revoke: ['deviceId'], 'export-certificate': [] };
  if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).some(k => !['action', 'input'].includes(k)) || !Object.hasOwn(fields, request.action)) invalid();
  const input = request.input === undefined ? {} : request.input;
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !fields[request.action].includes(k))) invalid();
  if (request.action === 'start' && (typeof input.address !== 'string' || !isIPv4(input.address) ||
    input.port !== undefined && (!Number.isInteger(input.port) || input.port < 1024 || input.port > 65535) || input.voice !== undefined && !['Vivian', 'Ryan'].includes(input.voice))) invalid();
  if (request.action === 'pair' && (!Array.isArray(input.botIds) || !input.botIds.length || input.botIds.length > 100 || new Set(input.botIds).size !== input.botIds.length || input.botIds.some(id => !validBotId(id)) ||
    input.name !== undefined && (typeof input.name !== 'string' || input.name.trim().length < 1 || input.name.length > 80))) invalid();
  if (request.action === 'revoke' && (typeof input.deviceId !== 'string' || !/^nvdevice_[a-f0-9]{32}$/.test(input.deviceId))) invalid();
  if (!['stop', 'revoke', 'clear-pairing'].includes(request.action)) assertOpen();
  const manager = getManager();
  switch (request.action) {
    case 'start':
      try { return await manager.startNative(input); }
      catch (error) {
        if (error?.code === 'LOCAL_TTS_LOG_DIR_UNAVAILABLE') throw Object.assign(
          new Error('无法准备本地语音日志目录，请检查目录位置和写入权限。'), { code: 'NATIVE_LOG_DIR_UNAVAILABLE' });
        throw error;
      }
    case 'stop': return manager.stopNative();
    case 'pair': return { ok: true, ...manager.pairNative(input), origin: manager.nativeStatus().origin };
    case 'clear-pairing': return manager.clearNativePairing();
    case 'revoke': return manager.revokeNative(input.deviceId);
    case 'export-certificate': return exportCertificate(manager.nativePublicCertificate());
  }
}
module.exports = { handleNativeVoiceAction };
