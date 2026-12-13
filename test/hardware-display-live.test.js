'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { liveStatus } = require('../src/hardware-display');

test('liveStatus 提取音量/Wi-Fi/亮度并丢弃未知字段', () => {
  const live = liveStatus({ audio_speaker: { volume: 45 }, network: { type: 'wifi', ssid: 'Suwenlu', signal: 'strong', mac: 'x' }, screen: { brightness: 80 } });
  assert.deepEqual(live, { readAt: live.readAt, volume: 45, wifiSignal: 'strong', wifiSsid: 'Suwenlu', brightness: 80 });
  assert.equal(typeof live.readAt, 'number');
});

test('liveStatus 拒绝越界值与无关形态', () => {
  assert.equal(liveStatus({ audio_speaker: { volume: 101 } }), null);
  assert.equal(liveStatus({ network: { signal: 'excellent' } }), null);
  assert.equal(liveStatus(null), null);
  assert.equal(liveStatus([1]), null);
});
