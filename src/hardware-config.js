'use strict';
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

// Pairing credentials are provisioned locally, never returned to the renderer.
function readHardwareConfig(dir, { displayConsent = false } = {}) {
  const file = path.join(dir, 'hardware-pairing.json');
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384 || (stat.mode & 0o077)) throw new Error('HARDWARE_CONFIG_PRIVATE');
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value.schemaVersion !== 1 || (value.enabled !== true && displayConsent !== true)) return null;
    if (net.isIP(value.host) !== 4 || !Number.isInteger(value.port) || value.port < 1024 || value.port > 65535 ||
        !Array.isArray(value.devices) || value.devices.length !== 1) throw new Error('HARDWARE_CONFIG_INVALID');
    const devices = value.devices.map(item => {
      if (!/^usb-[a-f0-9]{24}$/.test(item.id || '') || !/^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/i.test(item.deviceMac || '') ||
          typeof item.token !== 'string' || item.token.length < 32 || item.token.length > 256 || /\s/.test(item.token)) throw new Error('HARDWARE_CONFIG_INVALID');
      return { id: item.id, deviceMac: item.deviceMac.toLowerCase(), token: item.token,
        wakeName: String(item.wakeName || '').trim().slice(0, 32) };
    });
    const playbackVolume = value.playbackVolume ?? 5;
    if (!Number.isInteger(playbackVolume) || playbackVolume < 0 || playbackVolume > 100) {
      throw Object.assign(new Error('HARDWARE_VOLUME_INVALID'), { code: 'HARDWARE_VOLUME_INVALID' });
    }
    let localTts;
    if (value.localTts?.enabled === true) {
      const port = value.localTts.port ?? 18794, voice = value.localTts.voice ?? 'Vivian';
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === value.port || !['Vivian', 'Ryan'].includes(voice)) {
        throw Object.assign(new Error('LOCAL_TTS_CONFIG_INVALID'), { code: 'LOCAL_TTS_CONFIG_INVALID' });
      }
      localTts = { port, voice };
    }
    return { host: value.host, bindHost: '0.0.0.0', port: value.port, devices, localTts, playbackVolume,
      vendorMode: value.vendorMode === 'zhengchen-2.2.6.6' ? value.vendorMode : undefined };
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
module.exports = { readHardwareConfig };
