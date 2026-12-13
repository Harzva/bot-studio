'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket } = require('ws');
const { HardwareGateway, TOOL_NAMES, PTT_PROTOCOL } = require('../src/hardware-gateway');
const crypto = require('node:crypto');

const device = { id: 'fixture-device', deviceMac: '02:00:00:00:00:01', token: 'fixture-private-token-01234567890123456789' };
const hello = { type: 'hello', version: 1, transport: 'websocket', features: { mcp: true },
  audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } };
const tools = TOOL_NAMES.map(name => ({ name, description: 'fixture', inputSchema: { type: 'object', properties: {} } }));

test('audio enable control preserves exact booleans and rejects ambiguous or extra arguments before sending', async t => {
  const gateway = await fixture(t), client = await connect(t, gateway);
  const name = 'self.openbot.set_audio_enabled';
  for (const enabled of [false, true]) await gateway.call(device.id, name, { enabled });
  for (const args of [{}, { enabled: 'false' }, { enabled: 0 }, { enabled: null }, { enabled: false, token: 'extra' }]) {
    await assert.rejects(gateway.call(device.id, name, args), { code: 'INVALID_TOOL_ARGUMENTS' });
  }
  assert.deepEqual(client.received.filter(m => m.payload?.params?.name === name).map(m => m.payload.params.arguments),
    [{ enabled: false }, { enabled: true }]);
  await gateway.call(device.id, 'self.openbot.get_companion');
  assert.equal(gateway.status().devices[0].connected, true);
});

test('persistent companion only accepts device-bound, small GIFs with their exact hash', async t => {
  const gateway = await fixture(t); const client = await connect(t, gateway);
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  const sha256 = crypto.createHash('sha256').update(gif).digest('hex');
  const url = gateway.registerAsset(gif, 'image/gif', { deviceId: device.id });
  const args = { url, bot_id: 'same-bot', revision: 'revision-1', sha256 };
  await gateway.call(device.id, 'self.openbot.set_companion', args);
  assert.deepEqual(client.received.find(m => m.payload?.params?.name === 'self.openbot.set_companion').payload.params.arguments, args);
  await assert.rejects(gateway.call(device.id, 'self.openbot.set_companion', { ...args, sha256: '0'.repeat(64) }), { code: 'INVALID_COMPANION_ASSET' });
  const unbound = gateway.registerAsset(gif, 'image/gif');
  await assert.rejects(gateway.call(device.id, 'self.openbot.set_companion', { ...args, url: unbound }), { code: 'UNREGISTERED_ASSET_URL' });
  const big = Buffer.from(gif); big.writeUInt16LE(161, 6);
  const bigUrl = gateway.registerAsset(big, 'image/gif', { deviceId: device.id });
  await assert.rejects(gateway.call(device.id, 'self.openbot.set_companion', { ...args, url: bigUrl, sha256: crypto.createHash('sha256').update(big).digest('hex') }), { code: 'INVALID_COMPANION_ASSET' });
  assert.equal(gateway.revokeAsset(url), true);
  await assert.rejects(gateway.call(device.id, 'self.openbot.set_companion', args), { code: 'UNREGISTERED_ASSET_URL' });
  await gateway.call(device.id, 'self.openbot.get_companion');
  await gateway.call(device.id, 'self.openbot.clear_companion');
});

async function fixture(t, options = {}) {
  const gateway = new HardwareGateway({ host: '127.0.0.1', port: 0, devices: [device], ...options });
  await gateway.start(); t.after(() => gateway.close()); return gateway;
}
function until(gateway, predicate, ms = 2000) {
  if (predicate(gateway.status())) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const listener = () => { if (predicate(gateway.status())) { clearTimeout(timer); gateway.off('state', listener); resolve(); } };
    const timer = setTimeout(() => { gateway.off('state', listener); reject(Error('state timeout')); }, ms);
    gateway.on('state', listener);
  });
}
function request(url, { method = 'POST', body = '{}', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: { 'Device-Id': device.deviceMac, ...headers } }, res => {
      const chunks = []; res.on('data', b => chunks.push(b));
      res.on('end', () => { const raw = Buffer.concat(chunks); let json; try { json = JSON.parse(raw); } catch (_) {} resolve({ status: res.statusCode, json, raw }); });
    });
    req.on('error', reject); req.end(body);
  });
}
async function connect(t, gateway, { token = device.token, mcp = true, ptt = null, reply, autoPong = true } = {}) {
  const ws = new WebSocket(gateway.status().websocketUrl, { autoPong, headers: {
    'Device-Id': device.deviceMac, 'Protocol-Version': '1', Authorization: 'Bearer ' + token } });
  t.after(() => ws.terminate());
  const received = [], frames = []; let sessionId;
  ws.on('message', (raw, binary) => {
    if (binary) { frames.push({ packet: Buffer.from(raw), at: performance.now() }); return; }
    const message = JSON.parse(raw); received.push(message);
    if (message.type === 'hello') sessionId = message.session_id;
    if (message.type !== 'mcp' || message.payload.id === undefined) return;
    const p = message.payload;
    let payload;
    if (reply) payload = reply(p, message);
    if (payload === null) return;
    if (payload === undefined) payload = { result: p.method === 'tools/list' ? { tools } : p.method === 'initialize' ? { protocolVersion: '2024-11-05' } : { content: [{ type: 'text', text: 'true' }] } };
    ws.send(JSON.stringify({ type: 'mcp', session_id: sessionId, payload: { jsonrpc: '2.0', id: p.id, ...payload } }));
  });
  await once(ws, 'open');
  const next = once(ws, 'message'); ws.send(JSON.stringify({ ...hello, features: { mcp, ...(ptt ? { openbot_ptt: ptt } : {}) } })); await next;
  await until(gateway, s => s.devices[0].connected && (!mcp || s.devices[0].ready));
  return { ws, received, frames, get sessionId() { return sessionId; },
    send(message) { ws.send(JSON.stringify({ session_id: sessionId, ...message })); } };
}

test('OTA omits secrets and firmware; bootstrap is explicit and vendor data is bounded', async t => {
  const gateway = await fixture(t, { vendorMode: 'zhengchen-2.2.6.6' });
  const ota = await request(gateway.status().otaUrl);
  assert.equal(ota.status, 200); assert.deepEqual(Object.keys(ota.json.websocket).sort(), ['url', 'version']);
  assert.equal(ota.json.websocket.version, 1); assert.equal(ota.json.firmware, undefined);
  assert.equal(ota.json.mqtt, undefined); assert.ok(!ota.raw.includes(Buffer.from(device.token)));
  const vendor = await request(ota.json.httpConfig.url + '/GetXConfig', { method: 'GET', body: '' });
  assert.deepEqual(vendor.json, { code: 200, data: {} });
  assert.equal((await request(gateway.status().otaUrl, { headers: { 'Device-Id': '02:00:00:00:00:ff' } })).status, 403);
  assert.equal((await request(gateway.status().otaUrl, { body: 'x'.repeat(65537) })).status, 413);
  assert.equal((await request(gateway.status().otaUrl, { body: '[]' })).status, 400);
  const boot = await fixture(t, { allowBootstrapTokens: true });
  assert.equal((await request(boot.status().otaUrl)).json.websocket.token, device.token);
  const serialized = JSON.stringify(gateway.status());
  assert.ok(!serialized.includes(device.token)); assert.ok(!serialized.includes(device.deviceMac));
});

test('WS auth rejects bad token/protocol before accepting audio', async t => {
  const gateway = await fixture(t);
  for (const headers of [
    { Authorization: 'Bearer invalid' },
    { Authorization: 'Bearer ' + device.token, 'Protocol-Version': '2' },
    { Authorization: 'Bearer ' + device.token, 'Device-Id': '02:00:00:00:00:ff' },
  ]) {
    const ws = new WebSocket(gateway.status().websocketUrl, { headers: {
      'Device-Id': device.deviceMac, 'Protocol-Version': '1', ...headers } });
    const error = await new Promise(resolve => ws.once('error', resolve));
    assert.match(error.message, /403/);
  }
  assert.equal(gateway.status().devices[0].connected, false);
});

test('real protocol hello uses 24k output, discovers schemas, and emits 16k audio/listen/abort', async t => {
  const gateway = await fixture(t), client = await connect(t, gateway);
  assert.deepEqual(client.received[0].audio_params, { format: 'opus', sample_rate: 24000, channels: 1, frame_duration: 60 });
  assert.equal(gateway.getToolSchemas(device.id).length, tools.length);
  const copy = gateway.getToolSchemas(device.id); copy[0].name = 'changed';
  assert.notEqual(gateway.getToolSchemas(device.id)[0].name, 'changed');
  assert.equal(client.received.find(x => x.payload?.method === 'tools/list').payload.params.withUserTools, true);
  const audioPromise = once(gateway, 'audio'); client.ws.send(Buffer.from([0xf8, 0xff, 0xfe]));
  const [audio] = await audioPromise;
  assert.equal(audio.deviceId, device.id); assert.equal(audio.sessionId, client.sessionId);
  assert.equal(audio.generation, 1); assert.equal(audio.sequence, 1); assert.equal(audio.sampleRate, 16000);
  assert.equal(audio.frameDurationMs, 60); assert.deepEqual(audio.packet, Buffer.from([0xf8, 0xff, 0xfe]));
  const listen = once(gateway, 'listen'); client.send({ type: 'listen', state: 'start', mode: 'realtime' });
  assert.deepEqual((await listen)[0], { deviceId: device.id, sessionId: client.sessionId, generation: 1, state: 'start', mode: 'realtime' });
  assert.equal(gateway.status().devices[0].state, 'listening');
  const abort = once(gateway, 'abort'); client.send({ type: 'abort', reason: 'wake_word_detected' });
  assert.equal((await abort)[0].reason, 'wake_word_detected');
});

test('MCP policy validates arguments, blocks dangerous tools and preserves bounded remote errors', async t => {
  const gateway = await fixture(t);
  await connect(t, gateway, { reply: p => {
    if (p.method !== 'tools/call') return undefined;
    if (p.params.name === 'self.get_device_status') return { error: { code: -32603, message: 'fixture remote failure' } };
    if (p.params.name === 'self.screen.get_info') return { result: { isError: true, content: [{ type: 'text', text: 'fixture error' }] } };
    return { result: { isError: false, content: [{ type: 'text', text: 'true' }] } };
  } });
  for (const name of ['self.reboot', 'self.upgrade_firmware', 'self.assets.set_download_url']) await assert.rejects(gateway.call(device.id, name), { code: 'TOOL_NOT_ALLOWED' });
  await assert.rejects(gateway.call(device.id, 'self.audio_speaker.set_volume', { volume: 101 }), { code: 'INVALID_TOOL_ARGUMENTS' });
  await assert.rejects(gateway.call(device.id, 'self.screen.set_theme', { theme: 'untrusted' }), { code: 'INVALID_TOOL_ARGUMENTS' });
  await assert.rejects(gateway.call(device.id, 'self.screen.preview_image', { url: 'http://127.0.0.1/private' }), { code: 'UNREGISTERED_ASSET_URL' });
  await assert.rejects(gateway.call(device.id, 'self.get_device_status'), error => error.code === 'MCP_REMOTE_ERROR' && error.remote.code === -32603);
  await assert.rejects(gateway.call(device.id, 'self.screen.get_info'), error => error.code === 'MCP_TOOL_ERROR' && error.result.isError);
  assert.equal((await gateway.call(device.id, 'self.audio_speaker.set_volume', { volume: 25 })).isError, false);
});

test('authenticated replacement invalidates old RPC/audio and increments generation', async t => {
  const gateway = await fixture(t), old = await connect(t, gateway, { reply: p => p.method === 'tools/call' ? null : undefined });
  const pending = gateway.call(device.id, 'self.get_device_status');
  const rejected = assert.rejects(pending, { code: 'SESSION_REPLACED' });
  const fresh = await connect(t, gateway); await rejected;
  assert.equal(gateway.status().devices[0].generation, 2); assert.notEqual(fresh.sessionId, old.sessionId);
  let audio = 0; gateway.on('audio', () => audio++);
  fresh.send({ type: 'listen', state: 'start', session_id: old.sessionId });
  await delay(30); assert.equal(gateway.status().devices[0].state, 'connected'); assert.equal(audio, 0);
  assert.equal((await gateway.call(device.id, 'self.screen.get_info')).content[0].text, 'true');
});

test('overlarge Opus and WebSocket messages close the device without retaining payload', async t => {
  const gateway = await fixture(t), c = await connect(t, gateway);
  const closed = once(c.ws, 'close'); c.ws.send(Buffer.alloc(4097)); await closed;
  assert.equal(gateway.status().devices[0].connected, false);
  const fresh = await connect(t, gateway);
  fresh.ws.on('error', () => {});
  const closedAgain = once(fresh.ws, 'close'); fresh.ws.send('x'.repeat(128 * 1024 + 1));
  await closedAgain; assert.equal(gateway.status().devices[0].connected, false);
});

test('TTS sends start/text, realtime 60ms packets and stop with no fabricated flush ACK', async t => {
  const gateway = await fixture(t), client = await connect(t, gateway);
  const result = await gateway.playSpeech(device.id, [Buffer.from([1]), Buffer.from([2]), Buffer.from([3])], { text: 'fixture speech' });
  await delay(10);
  assert.equal(result.completed, true); assert.equal(result.framesSent, 3); assert.equal(result.firmwareFlushAcknowledged, false);
  assert.equal(client.frames.length, 3);
  assert.ok(client.frames[1].at - client.frames[0].at >= 45);
  assert.ok(client.frames[2].at - client.frames[1].at >= 45);
  assert.deepEqual(client.received.filter(m => m.type === 'tts').map(m => m.state), ['start', 'sentence_start', 'stop']);
  await assert.rejects(gateway.playSpeech(device.id, [], { sampleRate: 16000 }), { code: 'INVALID_SPEECH_OPTIONS' });
});

test('TTS abort stops pending production; stale identity and reconnect cannot send later frames', async t => {
  const gateway = await fixture(t), client = await connect(t, gateway);
  let release, returned = false;
  const producer = { [Symbol.asyncIterator]() { return this; },
    async next() { if (!release) return new Promise(resolve => { release = resolve; }); return { done: true }; },
    return() { returned = true; return { done: true }; } };
  const controller = new AbortController();
  const speech = gateway.playSpeech(device.id, producer, { signal: controller.signal });
  const rejected = assert.rejects(speech, { code: 'SPEECH_CANCELLED' });
  await delay(10); controller.abort(); await rejected; await delay(10);
  release({ value: Buffer.from([7]), done: false }); await delay(10);
  assert.equal(client.frames.length, 0); assert.equal(returned, true);
  let current = true;
  const stale = gateway.playSpeech(device.id, [Buffer.from([1]), Buffer.from([2])], { isCurrent: () => current });
  const staleRejected = assert.rejects(stale, { code: 'SPEECH_STALE' });
  while (client.frames.length < 1) await delay(5);
  current = false; await staleRejected; await delay(80); assert.equal(client.frames.length, 1);
  const replaced = gateway.playSpeech(device.id, Array.from({ length: 20 }, () => Buffer.from([3])));
  const replacedRejected = assert.rejects(replaced, { code: 'SESSION_REPLACED' });
  await delay(15); const fresh = await connect(t, gateway); await replacedRejected;
  await delay(80); assert.equal(fresh.frames.length, 0);
});

test('device abort cancels active TTS before later packets and pending RPC disconnect is rejected', async t => {
  const gateway = await fixture(t), client = await connect(t, gateway, { reply: p => p.method === 'tools/call' ? null : undefined });
  const speech = gateway.playSpeech(device.id, Array.from({ length: 10 }, () => Buffer.from([1])));
  const rejected = assert.rejects(speech, { code: 'SPEECH_CANCELLED' });
  while (!client.frames.length) await delay(5);
  client.send({ type: 'abort', reason: 'wake_word_detected' }); await rejected;
  const count = client.frames.length; await delay(100); assert.equal(client.frames.length, count);
  const pending = gateway.call(device.id, 'self.get_device_status');
  const disconnected = assert.rejects(pending, { code: 'DEVICE_DISCONNECTED' });
  client.ws.close(); await disconnected;
});

test('heartbeat closes a non-pong peer and hello timeout is bounded', async t => {
  const gateway = await fixture(t, { heartbeatMs: 25, heartbeatTimeoutMs: 100, helloTimeoutMs: 40 });
  const client = await connect(t, gateway, { autoPong: false });
  await once(client.ws, 'close'); assert.equal(gateway.status().devices[0].connected, false);
  const ws = new WebSocket(gateway.status().websocketUrl, { headers: {
    'Device-Id': device.deviceMac, 'Protocol-Version': '1', Authorization: 'Bearer ' + device.token } });
  t.after(() => ws.terminate()); await once(ws, 'open'); await once(ws, 'close');
  assert.equal(gateway.status().devices[0].connected, false);
});

test('assets are opaque bounded capabilities; snapshots allow one bounded JPEG multipart upload', async t => {
  const gateway = await fixture(t), client = await connect(t, gateway);
  const bytes = Buffer.from('fixture png bytes'), url = gateway.registerAsset(bytes, 'image/png', { deviceId: device.id });
  bytes.fill(0); const asset = await request(url, { method: 'GET', body: '' });
  assert.equal(asset.raw.toString(), 'fixture png bytes');
  await gateway.call(device.id, 'self.screen.preview_image', { url });
  assert.equal(client.received.find(m => m.payload?.params?.name === 'self.screen.preview_image').payload.params.arguments.url, url);
  assert.throws(() => gateway.registerAsset(Buffer.alloc(2 * 1024 * 1024 + 1), 'image/png'), { code: 'INVALID_ASSET' });
  assert.throws(() => gateway.registerAsset(Buffer.from('x'), 'image/svg+xml'), { code: 'INVALID_ASSET' });
  const expected = gateway.expectSnapshot(device.id), jpeg = Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0xd9]);
  const boundary = '----ESP32_SCREEN_SNAPSHOT_BOUNDARY';
  const multipart = Buffer.concat([Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="screenshot.jpg"\r\nContent-Type: image/jpeg\r\n\r\n'), jpeg, Buffer.from('\r\n--' + boundary + '--\r\n')]);
  await gateway.call(device.id, 'self.screen.snapshot', { url: expected.url, quality: 80 });
  assert.equal((await request(expected.url, { body: multipart, headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary } })).status, 200);
  assert.deepEqual((await expected.promise).buffer, jpeg);
  assert.equal((await request(expected.url, { body: jpeg, headers: { 'Content-Type': 'image/jpeg' } })).status, 404);
  const short = gateway.expectSnapshot(device.id, { ttlMs: 25 });
  await assert.rejects(short.promise, { code: 'SNAPSHOT_TIMEOUT' });
  const oversize = gateway.expectSnapshot(device.id, { maxBytes: 4 });
  const oversizeRejected = assert.rejects(oversize.promise, { code: 'BODY_TOO_LARGE' });
  assert.equal((await request(oversize.url, { body: Buffer.alloc(4101), headers: { 'Content-Type': 'image/jpeg' } })).status, 413);
  await oversizeRejected;
});

test('invalid hello and message flood terminate without audio events; malformed schemas never become ready', async t => {
  const gateway = await fixture(t); let audioCount = 0;
  gateway.on('audio', () => audioCount++);
  const bad = new WebSocket(gateway.status().websocketUrl, { headers: {
    'Device-Id': device.deviceMac, 'Protocol-Version': '1', Authorization: 'Bearer ' + device.token } });
  t.after(() => bad.terminate()); await once(bad, 'open');
  const badClosed = once(bad, 'close'); bad.send(JSON.stringify({ ...hello, audio_params: { ...hello.audio_params, frame_duration: 20 } }));
  await badClosed; assert.equal(audioCount, 0);
  const client = await connect(t, gateway, { mcp: false });
  const floodClosed = once(client.ws, 'close');
  for (let i = 0; i < 180; i++) client.ws.send(JSON.stringify({ session_id: client.sessionId, type: 'ignored' }));
  await floodClosed; assert.equal(gateway.status().devices[0].connected, false);
  const ws = new WebSocket(gateway.status().websocketUrl, { headers: {
    'Device-Id': device.deviceMac, 'Protocol-Version': '1', Authorization: 'Bearer ' + device.token } });
  t.after(() => ws.terminate()); let sid;
  const rejected = new Promise(resolve => gateway.on('state', event => { if (event.reason === 'JSON_STRUCTURE_LIMIT') resolve(event); }));
  ws.on('message', raw => {
    const msg = JSON.parse(raw); if (msg.type === 'hello') sid = msg.session_id;
    if (msg.payload?.id === undefined) return;
    let schema = { type: 'string' }; for (let i = 0; i < 12; i++) schema = { properties: { nested: schema } };
    const result = msg.payload.method === 'initialize' ? {} : { tools: [{ name: 'self.screen.get_info', inputSchema: schema }] };
    ws.send(JSON.stringify({ type: 'mcp', session_id: sid, payload: { jsonrpc: '2.0', id: msg.payload.id, result } }));
  });
  // The RPC result bound rejects deep objects before schema storage.
  const failed = new Promise(resolve => gateway.on('state', event => { if (event.reason === 'MCP_RESULT_LIMIT') resolve(event); }));
  await once(ws, 'open'); ws.send(JSON.stringify(hello));
  await Promise.race([rejected, failed]);
  assert.equal(gateway.status().devices[0].ready, false); assert.equal(gateway.getToolSchemas(device.id).length, 0);
});

test('MCP timeout and close reject pending work; bind failures do not leak private host errors', async t => {
  const gateway = await fixture(t, { rpcTimeoutMs: 30 });
  await connect(t, gateway, { reply: p => p.method === 'tools/call' ? null : undefined });
  await assert.rejects(gateway.call(device.id, 'self.get_device_status'), { code: 'MCP_TIMEOUT' });
  const pending = gateway.call(device.id, 'self.screen.get_info');
  const rejected = assert.rejects(pending, { code: 'GATEWAY_CLOSED' });
  const snapshot = gateway.expectSnapshot(device.id);
  const snapshotRejected = assert.rejects(snapshot.promise, { code: 'GATEWAY_CLOSED' });
  await gateway.close(); await rejected; await snapshotRejected;
  await assert.rejects(gateway.start(), { code: 'GATEWAY_CLOSED' });
  const owner = await fixture(t);
  const conflict = new HardwareGateway({ host: '127.0.0.1', port: owner.status().port, devices: [device] });
  t.after(() => conflict.close()); await assert.rejects(conflict.start(), { code: 'GATEWAY_LISTEN_FAILED', message: 'GATEWAY_LISTEN_FAILED' });
});

test('a speaking-state listener may synchronously cancel before any binary send', async t => {
  const gateway = await fixture(t), client = await connect(t, gateway);
  gateway.on('state', event => { if (event.state === 'speaking') gateway.cancelSpeech(event.deviceId); });
  await assert.rejects(gateway.playSpeech(device.id, [Buffer.from([1])]), { code: 'SPEECH_CANCELLED' });
  await delay(20); assert.equal(client.frames.length, 0);
});


test('PTT MCP validates exact booleans, manual capture identity is preserved and flush can stop buffered device audio', async t => {
  const gateway = await fixture(t), client = await connect(t, gateway);
  await gateway.call(device.id, 'self.openbot.set_ptt', { pressed: true });
  await gateway.call(device.id, 'self.openbot.set_ptt', { pressed: false });
  for (const args of [{}, { pressed: 1 }, { pressed: 'false' }, { pressed: false, extra: true }]) {
    await assert.rejects(gateway.call(device.id, 'self.openbot.set_ptt', args), { code: 'INVALID_TOOL_ARGUMENTS' });
  }
  await gateway.call(device.id, 'self.openbot.set_ptt', { pressed: true, capture_id: 'host-7' });
  assert.deepEqual(client.received.filter(message => message.payload?.params?.name === 'self.openbot.set_ptt').at(-1).payload.params.arguments, { pressed: true, capture_id: 'host-7' });
  for (const capture_id of ['', 1, 'x'.repeat(97), 'unsafe id']) await assert.rejects(gateway.call(device.id, 'self.openbot.set_ptt', { pressed: true, capture_id }), { code: 'INVALID_TOOL_ARGUMENTS' });
  const listen = once(gateway, 'listen'); client.send({ type: 'listen', state: 'start', mode: 'manual', capture_id: 'press-7' });
  assert.equal((await listen)[0].captureId, 'press-7');
  assert.equal(gateway.cancelSpeech(device.id, { flush: true }), true); await delay(10);
  assert(client.received.some(message => message.type === 'tts' && message.state === 'stop' && message.flush === true));
});

test('v2 PTT capability and reasons are explicit; FIFO tail/stop/next-start association ignores retired boundaries', async t => {
  const gateway=await fixture(t),client=await connect(t,gateway,{ptt:PTT_PROTOCOL}),events=[];
  assert.deepEqual(gateway.getPttCapabilities(device.id),PTT_PROTOCOL);
  assert.deepEqual(client.received[0].features.openbot_ptt,PTT_PROTOCOL);
  await gateway.call(device.id,'self.openbot.set_ptt',{pressed:false,capture_id:'old',reason:'limit_cancel'});
  await assert.rejects(gateway.call(device.id,'self.openbot.set_ptt',{pressed:false,reason:'bad'}),{code:'INVALID_TOOL_ARGUMENTS'});
  gateway.on('audio',event=>events.push(event.captureId));
  const edge=async message=>{const next=once(gateway,'listen');client.send({type:'listen',mode:'manual',...message});return (await next)[0];};
  await edge({state:'start',capture_id:'one'}); client.ws.send(Buffer.from([1]));
  const stop=await edge({state:'stop',capture_id:'one',reason:'limit_cancel'}); assert.equal(stop.reason,'limit_cancel');
  client.ws.send(Buffer.from([2])); await edge({state:'start',capture_id:'two'}); client.ws.send(Buffer.from([3]));
  await edge({state:'stop',capture_id:'one',reason:'user_release'}); client.send({type:'listen',mode:'manual',state:'start',capture_id:'one'}); client.ws.send(Buffer.from([4]));
  await delay(20); assert.deepEqual(events,['one',null,'two','two']); assert.equal(gateway.status().devices[0].state,'listening');
});
test('legacy firmware retains control/status but cannot accept new terminal-reason commands', async t => {
  const gateway=await fixture(t); await connect(t,gateway); assert.equal(gateway.getPttCapabilities(device.id),null);
  await gateway.call(device.id,'self.openbot.set_ptt',{pressed:false,capture_id:'legacy'});
  await assert.rejects(gateway.call(device.id,'self.openbot.set_ptt',{pressed:false,capture_id:'legacy',reason:'limit_cancel'}),{code:'UNSUPPORTED_PTT_POLICY'});
  await gateway.call(device.id,'self.openbot.get_companion'); assert.equal(gateway.status().devices[0].ready,true);
});
test('cancelled snapshot capabilities immediately release capacity and reject later uploads', async t => {
  const gateway = await fixture(t);
  const first = gateway.expectSnapshot(device.id);
  const rejected = assert.rejects(first.promise, { code: 'SNAPSHOT_CANCELLED' });
  first.cancel(); first.cancel(); await rejected;
  assert.equal((await request(first.url, { body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), headers: { 'Content-Type': 'image/jpeg' } })).status, 404);
  const next = Array.from({ length: 4 }, () => gateway.expectSnapshot(device.id));
  assert.throws(() => gateway.expectSnapshot(device.id), { code: 'SNAPSHOT_CAPACITY' });
  next.forEach(item => item.cancel());
});
