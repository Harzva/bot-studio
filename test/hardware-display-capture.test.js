'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { HardwareDisplay } = require('../src/hardware-display');

test('captureScreen 返回设备快照并在会话失效时拒绝', async () => {
  const gateway = new EventEmitter();
  gateway.getToolSchemas = () => [{ name: 'self.screen.snapshot' }, { name: 'self.openbot.get_companion' }];
  let expectArgs = null, callArgs = null;
  gateway.expectSnapshot = (deviceId, opts) => {
    expectArgs = { deviceId, opts };
    return { url: 'http://fixture/snap', promise: Promise.resolve({ deviceId, mime: 'image/jpeg', buffer: Buffer.from('jpeg') }) };
  };
  gateway.call = async (id, name, args) => { callArgs = { id, name, args }; return {}; };
  const display = new HardwareDisplay({ gateway, getCompanion: () => ({ enabled: false, bot: null }), renderAsset: async () => Buffer.alloc(0) });
  gateway.emit('state', { deviceId: 'device', sessionId: 's9', generation: 1, state: 'idle', ready: true });
  const shot = await display.captureScreen();
  assert.equal(shot.mime, 'image/jpeg');
  assert.equal(expectArgs.deviceId, 'device');
  assert.equal(callArgs.name, 'self.screen.snapshot');
  assert.equal(callArgs.args.url, 'http://fixture/snap');
  await display.close();
  await assert.rejects(() => display.captureScreen(), /DISPLAY_OFFLINE/);
});

test('captureScreen 在固件无快照工具时明确拒绝', async () => {
  const gateway = new EventEmitter();
  gateway.getToolSchemas = () => [{ name: 'self.openbot.get_companion' }];
  const display = new HardwareDisplay({ gateway, getCompanion: () => ({ enabled: false, bot: null }), renderAsset: async () => Buffer.alloc(0) });
  gateway.emit('state', { deviceId: 'device', sessionId: 's1', generation: 1, state: 'idle', ready: true });
  await assert.rejects(() => display.captureScreen(), /SNAPSHOT_UNSUPPORTED/);
  await display.close();
});
test('capture RPC failure releases the one-shot upload capability', async () => {
  const gateway = new EventEmitter(); let cancelled = 0;
  gateway.getToolSchemas = () => [{ name: 'self.screen.snapshot' }];
  gateway.expectSnapshot = () => ({ url: 'http://fixture/snapshot', promise: Promise.resolve({}), cancel: () => cancelled++ });
  gateway.call = async () => { throw Object.assign(Error('MCP_REMOTE_ERROR'), { code: 'MCP_REMOTE_ERROR' }); };
  const display = new HardwareDisplay({ gateway, getCompanion: () => ({ enabled: false }), renderAsset: async () => Buffer.alloc(0) });
  gateway.emit('state', { deviceId: 'device', sessionId: 's1', generation: 1, state: 'connected', ready: true });
  await assert.rejects(display.captureScreen(), { code: 'MCP_REMOTE_ERROR' });
  assert.equal(cancelled, 1);
  await display.close();
});
