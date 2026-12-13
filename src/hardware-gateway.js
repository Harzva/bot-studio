'use strict';

const { EventEmitter } = require('node:events');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { WebSocketServer, WebSocket } = require('ws');
const { validateDisplayArguments } = require('./host-display-publisher');

// Transport only: no device provisioning, firmware updates, ASR, Bot memory or logs.
const TOOL_NAMES = Object.freeze([
  'self.get_device_status', 'self.screen.get_info', 'self.screen.preview_image',
  'self.screen.snapshot', 'self.audio_speaker.set_volume',
  'self.screen.set_brightness', 'self.screen.set_theme',
  'self.openbot.set_companion', 'self.openbot.get_companion', 'self.openbot.clear_companion',
  'self.openbot.set_audio_enabled', 'self.openbot.set_ptt', 'self.openbot.set_voice_display',
]);
const ALLOWED_TOOLS = new Set(TOOL_NAMES);
const PTT_PROTOCOL = Object.freeze({ version: 2, limit_policy: 'cancel', stop_reasons: true });
const PTT_REASONS = new Set(['user_release', 'limit_cancel', 'cancel']);
const MAX_PACKET = 4096;
const MAX_JSON = 128 * 1024;
const MAX_RESULT = 64 * 1024;
const MAX_ASSET = 2 * 1024 * 1024;
const MAX_SNAPSHOT = 1024 * 1024;
const fail = code => Object.assign(new Error(code), { code });
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const normalizeMac = value => typeof value === 'string' ? value.toLowerCase().trim() : '';
const opaque = () => crypto.randomBytes(24).toString('hex');

function boundedJson(value, { bytes = MAX_RESULT, string = 16384, nodes = 4096 } = {}) {
  let count = 0;
  function visit(item, depth) {
    if (++count > nodes || depth > 10) throw fail('JSON_STRUCTURE_LIMIT');
    if (item === null || typeof item === 'boolean') return item;
    if (typeof item === 'number' && Number.isFinite(item)) return item;
    if (typeof item === 'string' && item.length <= string) return item;
    if (Array.isArray(item) && item.length <= 256) return item.map(v => visit(v, depth + 1));
    if (plain(item) && Object.keys(item).length <= 128) {
      const out = Object.create(null);
      for (const [key, val] of Object.entries(item)) {
        if (key.length > 256 || ['__proto__', 'constructor', 'prototype'].includes(key)) throw fail('JSON_KEY_REJECTED');
        out[key] = visit(val, depth + 1);
      }
      return out;
    }
    throw fail('JSON_VALUE_REJECTED');
  }
  const out = visit(value, 0), serialized = JSON.stringify(out);
  if (Buffer.byteLength(serialized) > bytes) throw fail('JSON_SIZE_LIMIT');
  return JSON.parse(serialized);
}

function response(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': data.length,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(data);
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] || 0) > max) { req.resume(); reject(fail('BODY_TOO_LARGE')); return; }
    let size = 0, chunks = [], done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true; chunks = [];
      if (error) reject(error); else resolve(value);
    };
    req.on('data', chunk => {
      size += chunk.length;
      if (size > max) finish(fail('BODY_TOO_LARGE'));
      else if (!done) chunks.push(chunk);
    });
    req.on('end', () => { if (!done) finish(null, Buffer.concat(chunks)); });
    req.on('aborted', () => finish(fail('BODY_ABORTED')));
    req.on('error', () => finish(fail('BODY_ERROR')));
  });
}

function bucket(capacity, perSecond) { return { capacity, perSecond, value: capacity, at: performance.now() }; }
function take(b, amount = 1) {
  const now = performance.now();
  b.value = Math.min(b.capacity, b.value + (now - b.at) * b.perSecond / 1000); b.at = now;
  if (b.value < amount) return false;
  b.value -= amount; return true;
}
function timing(actual, expected) {
  const a = Buffer.from(typeof actual === 'string' ? actual : ''), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

class HardwareGateway extends EventEmitter {
  #options; #devices = new Map(); #byMac = new Map(); #sessions = new Map();
  #server; #wss; #sockets = new Set(); #heartbeat; #startPromise; #closePromise;
  #running = false; #closed = false; #port; #nextRpc = 0;
  #assets = new Map(); #snapshots = new Map(); #httpRate = bucket(120, 2);

  constructor({ host, bindHost = host, port, devices = [], vendorMode = null,
    allowBootstrapTokens = false, rpcTimeoutMs = 12000, heartbeatMs = 15000,
    heartbeatTimeoutMs = 45000, helloTimeoutMs = 10000 } = {}) {
    super();
    if (!net.isIPv4(host) || host === '0.0.0.0' || !net.isIPv4(bindHost)
      || !Number.isInteger(port) || port < 0 || port > 65535) throw fail('EXPLICIT_IPV4_AND_PORT_REQUIRED');
    if (vendorMode !== null && vendorMode !== 'zhengchen-2.2.6.6') throw fail('UNSUPPORTED_VENDOR_MODE');
    if (typeof allowBootstrapTokens !== 'boolean') throw fail('INVALID_BOOTSTRAP_OPTION');
    for (const n of [rpcTimeoutMs, heartbeatMs, heartbeatTimeoutMs, helloTimeoutMs]) {
      if (!Number.isInteger(n) || n < 20 || n > 120000) throw fail('INVALID_TIMEOUT');
    }
    if (heartbeatTimeoutMs <= heartbeatMs || !Array.isArray(devices) || devices.length > 32) throw fail('INVALID_GATEWAY_OPTIONS');
    for (const entry of devices) {
      const mac = normalizeMac(entry?.deviceMac);
      if (!entry || typeof entry.id !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(entry.id)
        || !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)
        || typeof entry.token !== 'string' || !/^[\x21-\x7e]{24,512}$/.test(entry.token)
        || this.#devices.has(entry.id) || this.#byMac.has(mac)) throw fail('INVALID_DEVICE_CONFIGURATION');
      const device = { id: entry.id, mac, token: entry.token, generation: 0, httpRate: bucket(12, 0.2) };
      this.#devices.set(entry.id, device); this.#byMac.set(mac, device);
    }
    this.#options = { host, bindHost, port, vendorMode, allowBootstrapTokens,
      rpcTimeoutMs, heartbeatMs, heartbeatTimeoutMs, helloTimeoutMs };
    this.#port = port;
  }

  status() {
    return { running: this.#running, host: this.#options.host, bindHost: this.#options.bindHost,
      port: this.#port, otaUrl: this.#running ? this.#url('/xiaozhi/ota') : null,
      websocketUrl: this.#running ? this.#url('/xiaozhi/ws', true) : null,
      vendorMode: this.#options.vendorMode, allowBootstrapTokens: this.#options.allowBootstrapTokens,
      firmwareUpgradeOffered: false,
      devices: [...this.#devices.values()].map(device => {
        const s = this.#sessions.get(device.id);
        return { id: device.id, connected: Boolean(s?.hello), sessionId: s?.id || null,
          generation: device.generation, ready: Boolean(s?.ready), state: s?.state || 'disconnected',
          ptt: s?.ptt ? { ...s.ptt } : null, toolsCount: s?.tools.size || 0, audioFramesReceived: s?.sequence || 0 };
      }) };
  }

  start() {
    if (this.#closed) return Promise.reject(fail('GATEWAY_CLOSED'));
    if (this.#running) return Promise.resolve(this.status());
    if (this.#startPromise) return this.#startPromise;
    this.#startPromise = this.#start().finally(() => { this.#startPromise = null; });
    return this.#startPromise;
  }

  async #start() {
    this.#server = http.createServer({ maxHeaderSize: 8192 }, (req, res) => {
      req.setTimeout(8000, () => req.destroy());
      this.#handleHttp(req, res).catch(error => {
        if (!res.headersSent && !res.destroyed) response(res, error.code === 'BODY_TOO_LARGE' ? 413 : 400,
          { error: ['BODY_TOO_LARGE', 'BODY_ABORTED', 'BODY_ERROR'].includes(error.code) ? error.code : 'REQUEST_REJECTED' });
        else res.destroy();
      });
    });
    this.#server.requestTimeout = 10000; this.#server.headersTimeout = 10000;
    this.#server.maxHeadersCount = 40; this.#server.maxRequestsPerSocket = 32;
    this.#server.on('connection', socket => {
      if (this.#sockets.size >= 40) { socket.destroy(); return; }
      this.#sockets.add(socket); socket.on('close', () => this.#sockets.delete(socket));
    });
    this.#wss = new WebSocketServer({ noServer: true, maxPayload: MAX_JSON, perMessageDeflate: false });
    this.#wss.on('connection', (ws, device) => this.#connect(ws, device));
    this.#wss.on('error', () => this.emit('fault', { code: 'WEBSOCKET_SERVER_ERROR' }));
    this.#server.on('upgrade', (req, socket, head) => {
      const device = this.#byMac.get(normalizeMac(req.headers['device-id']));
      if (!this.#running || !take(this.#httpRate) || req.url !== '/xiaozhi/ws' || !device
        || String(req.headers['protocol-version'] || '') !== '1'
        || !timing(req.headers.authorization, 'Bearer ' + device.token)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return;
      }
      this.#wss.handleUpgrade(req, socket, head, ws => this.#wss.emit('connection', ws, device));
    });
    try {
      await new Promise((resolve, reject) => {
        const error = e => { this.#server.removeListener('listening', ready); reject(e); };
        const ready = () => { this.#server.removeListener('error', error); resolve(); };
        this.#server.once('error', error); this.#server.once('listening', ready);
        this.#server.listen(this.#options.port, this.#options.bindHost);
      });
    } catch (_) {
      this.#wss.close(); this.#server.close(); throw fail('GATEWAY_LISTEN_FAILED');
    }
    this.#server.on('error', () => this.emit('fault', { code: 'HTTP_SERVER_ERROR' }));
    this.#port = this.#server.address().port; this.#running = true;
    this.#heartbeat = setInterval(() => this.#tick(), this.#options.heartbeatMs);
    this.#heartbeat.unref();
    return this.status();
  }

  #url(path, ws = false) { return `${ws ? 'ws' : 'http'}://${this.#options.host}:${this.#port}${path}`; }
  #event(s) { return { deviceId: s.device.id, sessionId: s.id, generation: s.generation }; }
  #current(s) { return this.#sessions.get(s.device.id) === s && !s.ended; }
  #state(s, state, reason) {
    s.state = state;
    this.emit('state', { ...this.#event(s), state, ready: s.ready, ...(reason ? { reason } : {}) });
  }

  async #handleHttp(req, res) {
    if (!take(this.#httpRate)) { req.resume(); response(res, 429, { error: 'RATE_LIMIT' }); return; }
    if (!this.#running) { req.resume(); response(res, 503, { error: 'GATEWAY_NOT_RUNNING' }); return; }
    if (req.method === 'GET' && req.url === '/health') {
      response(res, 200, { running: true, firmwareUpgradeOffered: false }); return;
    }
    if (req.url?.startsWith('/assets/')) { this.#assetHttp(req, res); return; }
    if (req.url?.startsWith('/snapshots/')) { await this.#snapshotHttp(req, res); return; }
    const vendor = req.url === '/vendor/GetXConfig' && this.#options.vendorMode;
    if (!(req.method === 'POST' && req.url === '/xiaozhi/ota') && !vendor) {
      req.resume(); response(res, 404, { error: 'NOT_FOUND' }); return;
    }
    const device = this.#byMac.get(normalizeMac(req.headers['device-id']));
    if (!device) { req.resume(); response(res, 403, { error: 'DEVICE_DENIED' }); return; }
    if (!take(device.httpRate)) { req.resume(); response(res, 429, { error: 'RATE_LIMIT' }); return; }
    if (vendor) {
      if (req.method !== 'GET' || req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) > 0) {
        req.resume(); response(res, 400, { error: 'REQUEST_REJECTED' }); return;
      }
      response(res, 200, { code: 200, data: {} }); return;
    }
    const body = await readBody(req, 64 * 1024);
    if (body.length) {
      let parsed; try { parsed = JSON.parse(body.toString()); } catch (_) { throw fail('INVALID_JSON'); }
      if (!plain(parsed)) throw fail('INVALID_JSON');
      // Do not retain OTA device info, headers, NVS values or private serial identifiers.
    }
    response(res, 200, { websocket: { url: this.#url('/xiaozhi/ws', true), version: 1,
      ...(this.#options.allowBootstrapTokens ? { token: device.token } : {}) },
      ...(this.#options.vendorMode ? { httpConfig: { url: this.#url('/vendor') } } : {}),
      server_time: { timestamp: Date.now(), timezone_offset: 0 } });
  }

  #connect(ws, device) {
    const old = this.#sessions.get(device.id);
    if (old) { this.#end(old, 'SESSION_REPLACED'); old.ws.terminate(); }
    const s = { device, ws, id: crypto.randomUUID(), generation: ++device.generation,
      ended: false, hello: false, ready: false, tools: new Map(), pending: new Map(),
      sequence: 0, lastPong: Date.now(), state: 'connected', listenState: null, speech: null,
      messages: bucket(120, 60), bytes: bucket(256 * 1024, 128 * 1024), control: bucket(60, 30) };
    this.#sessions.set(device.id, s);
    s.helloTimer = setTimeout(() => { this.#end(s, 'HELLO_TIMEOUT'); ws.terminate(); }, this.#options.helloTimeoutMs);
    s.helloTimer.unref();
    ws.on('pong', () => { if (this.#current(s)) s.lastPong = Date.now(); });
    ws.on('error', () => { this.#end(s, 'WEBSOCKET_ERROR'); ws.terminate(); });
    ws.on('close', () => this.#end(s, 'DEVICE_DISCONNECTED'));
    ws.on('message', (data, binary) => {
      if (!this.#current(s)) return;
      try { this.#message(s, data, binary); }
      catch (error) { this.#end(s, ['RATE_LIMIT', 'AUDIO_PACKET_LIMIT', 'UNSUPPORTED_PROTOCOL'].includes(error.code) ? error.code : 'PROTOCOL_REJECTED'); ws.terminate(); }
    });
    this.#state(s, 'connected');
  }

  #message(s, data, binary) {
    if (!take(s.messages) || !take(s.bytes, data.length)) throw fail('RATE_LIMIT');
    if (binary) {
      if (!s.hello) throw fail('UNSUPPORTED_PROTOCOL');
      if (!data.length || data.length > MAX_PACKET) throw fail('AUDIO_PACKET_LIMIT');
      this.emit('audio', { ...this.#event(s), captureId: s.captureId || null, sequence: ++s.sequence, packet: data,
        sampleRate: 16000, channels: 1, frameDurationMs: 60 });
      return;
    }
    if (!take(s.control)) throw fail('RATE_LIMIT');
    const message = JSON.parse(data.toString());
    if (!plain(message)) throw fail('INVALID_MESSAGE');
    if (message.type === 'hello') {
      const a = message.audio_params;
      if (s.hello || message.version !== 1 || message.transport !== 'websocket' || !plain(a)
        || a.format !== 'opus' || a.sample_rate !== 16000 || a.channels !== 1 || a.frame_duration !== 60) throw fail('UNSUPPORTED_PROTOCOL');
      clearTimeout(s.helloTimer); s.hello = true;
      const ptt = message.features?.openbot_ptt;
      s.ptt = plain(ptt) && ptt.version === 2 && ptt.limit_policy === 'cancel' && ptt.stop_reasons === true ? { ...PTT_PROTOCOL } : null;
      this.#send(s, { type: 'hello', transport: 'websocket', session_id: s.id, features: { openbot_ptt: PTT_PROTOCOL },
        audio_params: { format: 'opus', sample_rate: 24000, channels: 1, frame_duration: 60 } });
      this.#state(s, 'connected');
      if (message.features?.mcp === true) this.#discover(s);
      return;
    }
    if (!s.hello || message.session_id !== s.id) return;
    if (message.type === 'mcp') {
      const p = message.payload;
      if (!plain(p) || p.jsonrpc !== '2.0') return;
      const request = s.pending.get(p.id);
      if (!request) return;
      clearTimeout(request.timer); s.pending.delete(p.id);
      try {
        if (Object.hasOwn(p, 'error')) {
          const error = fail('MCP_REMOTE_ERROR'); error.remote = boundedJson(p.error); request.reject(error);
        } else if (Object.hasOwn(p, 'result')) request.resolve(boundedJson(p.result));
        else request.reject(fail('MCP_INVALID_RESPONSE'));
      } catch (_) { request.reject(fail('MCP_RESULT_LIMIT')); }
    } else if (message.type === 'listen' && ['start', 'stop', 'detect'].includes(message.state)) {
      const captureId = typeof message.capture_id === 'string' && /^[A-Za-z0-9_.:-]{1,96}$/.test(message.capture_id) ? message.capture_id : null;
      const mode = ['auto', 'manual', 'realtime'].includes(message.mode) ? message.mode : null;
      const event = { ...this.#event(s), state: message.state, mode, ...(captureId ? { captureId } : {}),
        ...(mode === 'manual' ? { pttVersion: s.ptt?.version || 0 } : {}), ...(PTT_REASONS.has(message.reason) ? { reason: message.reason } : {}) };
      if (message.state === 'detect' && typeof message.text === 'string') event.text = message.text.slice(0, 256);
      if (s.ptt && mode === 'manual' && message.state === 'start' && !captureId) return;
      // WebSocket FIFO supplies this association; captureId is not in Opus bytes.
      // A stale stop cannot relabel the next capture or clear its active boundary.
      if (s.ptt && message.state === 'stop' && captureId !== s.captureId) { this.emit('listen', event); return; }
      if (s.ptt && mode === 'manual') {
        s.retiredCaptures ||= new Set();
        if (message.state === 'start' && s.retiredCaptures.has(captureId)) return;
        if ((message.state === 'stop' || message.state === 'start' && s.captureId !== captureId) && s.captureId) {
          // Fail closed rather than evicting old IDs and admitting stale starts.
          if (s.retiredCaptures.size >= 4096) throw fail('PTT_CAPTURE_HISTORY_LIMIT');
          s.retiredCaptures.add(s.captureId);
        }
      }
      s.listenState = message.state;
      if (message.state === 'start') { s.captureId = captureId; this.#state(s, 'listening'); }
      else if (message.state === 'stop') { s.captureId = null; this.#state(s, 'idle'); }
      this.emit('listen', event);
    } else if (message.type === 'abort') {
      this.#cancel(s, 'SPEECH_CANCELLED', true);
      this.emit('abort', { ...this.#event(s), reason: message.reason === 'wake_word_detected' ? 'wake_word_detected' : 'unspecified' });
    }
  }

  #send(s, message) {
    if (!this.#current(s) || s.ws.readyState !== WebSocket.OPEN) throw fail('DEVICE_DISCONNECTED');
    const encoded = JSON.stringify(message);
    if (Buffer.byteLength(encoded) > MAX_JSON || s.ws.bufferedAmount > 32 * 1024) throw fail('BACKPRESSURE');
    s.ws.send(encoded, error => { if (error) { this.#end(s, 'SEND_FAILED'); s.ws.terminate(); } });
  }

  #rpc(s, method, params) {
    if (!this.#current(s) || !s.hello) return Promise.reject(fail('DEVICE_NOT_READY'));
    if (s.pending.size >= 16) return Promise.reject(fail('MCP_PENDING_LIMIT'));
    const id = ++this.#nextRpc;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { s.pending.delete(id); reject(fail('MCP_TIMEOUT')); }, this.#options.rpcTimeoutMs);
      timer.unref(); s.pending.set(id, { resolve, reject, timer });
      try { this.#send(s, { session_id: s.id, type: 'mcp', payload: { jsonrpc: '2.0', id, method, params } }); }
      catch (error) { clearTimeout(timer); s.pending.delete(id); reject(error); }
    });
  }

  async #discover(s) {
    try {
      await this.#rpc(s, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
        clientInfo: { name: 'OpenBot-hardware', version: '1.0.0' } });
      this.#send(s, { session_id: s.id, type: 'mcp', payload: { jsonrpc: '2.0', method: 'notifications/initialized' } });
      let cursor = '', page = 0, schemaBytes = 0; const seen = new Set();
      do {
        if (++page > 16 || seen.has(cursor)) throw fail('TOOLS_PAGINATION_LIMIT');
        seen.add(cursor);
        const result = await this.#rpc(s, 'tools/list', { cursor, withUserTools: true });
        if (!Array.isArray(result?.tools) || result.tools.length > 64) throw fail('INVALID_TOOL_LIST');
        for (const tool of result.tools) {
          if (!plain(tool) || typeof tool.name !== 'string' || !/^self\.[a-zA-Z0-9_.]{1,100}$/.test(tool.name)) throw fail('INVALID_TOOL_SCHEMA');
          const schema = { name: tool.name,
            ...(typeof tool.description === 'string' ? { description: tool.description.slice(0, 1024) } : {}),
            inputSchema: boundedJson(tool.inputSchema || { type: 'object', properties: {} }, { bytes: 16384, string: 4096, nodes: 1024 }) };
          if (s.tools.has(schema.name)) throw fail('DUPLICATE_TOOL_SCHEMA');
          schemaBytes += Buffer.byteLength(JSON.stringify(schema));
          if (s.tools.size >= 64 || schemaBytes > MAX_JSON) throw fail('TOOLS_SCHEMA_LIMIT');
          s.tools.set(schema.name, schema);
        }
        if (result.nextCursor !== undefined && (typeof result.nextCursor !== 'string' || result.nextCursor.length > 160)) throw fail('INVALID_TOOL_CURSOR');
        cursor = result.nextCursor || '';
      } while (cursor);
      if (this.#current(s)) { s.ready = true; this.#state(s, s.state); }
    } catch (error) {
      if (this.#current(s)) { s.tools.clear(); this.#state(s, s.state, error.code || 'MCP_DISCOVERY_FAILED'); }
    }
  }

  getPttCapabilities(deviceId) {
    const s = this.#sessions.get(deviceId); return s?.hello && s.ptt ? { ...s.ptt } : null;
  }
  getToolSchemas(deviceId) {
    return [...(this.#sessions.get(deviceId)?.tools.values() || [])].map(schema => boundedJson(schema));
  }

  async call(deviceId, name, args = {}) {
    if (!ALLOWED_TOOLS.has(name)) throw fail('TOOL_NOT_ALLOWED');
    const s = this.#sessions.get(deviceId);
    if (!s?.ready || !this.#current(s)) throw fail('DEVICE_NOT_READY');
    if (!s.tools.has(name)) throw fail('DEVICE_TOOL_UNAVAILABLE');
    const clean = this.#validateCall(deviceId, name, args);
    const result = await this.#rpc(s, 'tools/call', { name, arguments: clean });
    if (result?.isError === true) { const error = fail('MCP_TOOL_ERROR'); error.result = result; throw error; }
    return result;
  }

  #validateCall(deviceId, name, args) {
    if (!plain(args)) throw fail('INVALID_TOOL_ARGUMENTS');
    if (name === 'self.openbot.set_voice_display') return validateDisplayArguments(args);
    const only = keys => { if (Object.keys(args).some(k => !keys.includes(k))) throw fail('INVALID_TOOL_ARGUMENTS'); };
    if (['self.get_device_status', 'self.screen.get_info', 'self.openbot.get_companion', 'self.openbot.clear_companion'].includes(name)) { only([]); return {}; }
    if (name === 'self.openbot.set_ptt') {
      only(['pressed', 'capture_id', 'reason']);
      if (args.reason !== undefined && !PTT_REASONS.has(args.reason)) throw fail('INVALID_TOOL_ARGUMENTS');
      if (args.reason !== undefined && !this.#sessions.get(deviceId)?.ptt) throw fail('UNSUPPORTED_PTT_POLICY');
      if (typeof args.pressed !== 'boolean' || args.capture_id !== undefined && (typeof args.capture_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,96}$/.test(args.capture_id))) throw fail('INVALID_TOOL_ARGUMENTS');
      return { pressed: args.pressed, ...(args.capture_id === undefined ? {} : { capture_id: args.capture_id }), ...(args.reason === undefined ? {} : { reason: args.reason }) };
    }
    if (name === 'self.openbot.set_audio_enabled') {
      only(['enabled']); if (typeof args.enabled !== 'boolean') throw fail('INVALID_TOOL_ARGUMENTS');
      return { enabled: args.enabled };
    }
    if (name === 'self.audio_speaker.set_volume' || name === 'self.screen.set_brightness') {
      const key = name.endsWith('set_volume') ? 'volume' : 'brightness'; only([key]);
      if (!Number.isInteger(args[key]) || args[key] < 0 || args[key] > 100) throw fail('INVALID_TOOL_ARGUMENTS');
      return { [key]: args[key] };
    }
    if (name === 'self.screen.set_theme') {
      only(['theme']); if (!['light', 'dark'].includes(args.theme)) throw fail('INVALID_TOOL_ARGUMENTS');
      return { theme: args.theme };
    }
    this.#expire();
    if (name === 'self.openbot.set_companion') {
      only(['url', 'revision', 'bot_id', 'sha256']);
      const item = this.#assets.get(args.url);
      if (!item || item.deviceId !== deviceId) throw fail('UNREGISTERED_ASSET_URL');
      const bytes = item.buffer;
      if (item.mime !== 'image/gif' || bytes.length < 13 || bytes.length > 262144 ||
          !/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii')) ||
          bytes.readUInt16LE(6) < 1 || bytes.readUInt16LE(6) > 160 || bytes.readUInt16LE(8) < 1 || bytes.readUInt16LE(8) > 160 ||
          !/^[a-f0-9]{64}$/.test(args.sha256 || '') || crypto.createHash('sha256').update(bytes).digest('hex') !== args.sha256 ||
          !/^[A-Za-z0-9_-]{1,96}$/.test(args.bot_id || '') || !/^[A-Za-z0-9_-]{1,96}$/.test(args.revision || '')) {
        throw fail('INVALID_COMPANION_ASSET');
      }
      return { url: args.url, revision: args.revision, bot_id: args.bot_id, sha256: args.sha256 };
    }
    if (name === 'self.screen.preview_image') {
      only(['url']); const item = this.#assets.get(args.url);
      if (!item || (item.deviceId && item.deviceId !== deviceId)) throw fail('UNREGISTERED_ASSET_URL');
      return { url: args.url };
    }
    only(['url', 'quality']); const item = this.#snapshots.get(args.url);
    if (!item || item.deviceId !== deviceId || item.claimed) throw fail('UNREGISTERED_SNAPSHOT_URL');
    if (args.quality !== undefined && (!Number.isInteger(args.quality) || args.quality < 1 || args.quality > 100)) throw fail('INVALID_TOOL_ARGUMENTS');
    return { url: args.url, ...(args.quality === undefined ? {} : { quality: args.quality }) };
  }

  cancelSpeech(deviceId, { flush = false } = {}) {
    const s = this.#sessions.get(deviceId);
    if (!s) return false;
    if (s.speech) return this.#cancel(s, 'SPEECH_CANCELLED', true);
    // A device may retain buffered audio after the host producer has ended.
    // Firmware must implement flush; this request is not a playback ACK.
    if (flush && this.#current(s) && s.hello) {
      try { this.#send(s, { session_id: s.id, type: 'tts', state: 'stop', flush: true }); return true; } catch (_) {}
    }
    return false;
  }
  #stopSpeech(s, job, flush = false) {
    if (!job.started || job.stopSent || !this.#current(s)) return;
    job.stopSent = true;
    try { this.#send(s, { session_id: s.id, type: 'tts', state: 'stop', ...(flush ? { flush: true } : {}) }); } catch (_) {}
  }
  #cancel(s, reason, sendStop) {
    const job = s.speech;
    if (!job) return false;
    if (sendStop) this.#stopSpeech(s, job, true);
    if (!job.controller.signal.aborted) job.controller.abort(fail(reason));
    return true;
  }

  async playSpeech(deviceId, packets, { text = '', signal, isCurrent = () => true,
    sampleRate = 24000, frameDurationMs = 60 } = {}) {
    if (sampleRate !== 24000 || frameDurationMs !== 60 || typeof text !== 'string' || text.length > 4096
      || typeof isCurrent !== 'function' || (signal && typeof signal.addEventListener !== 'function')) throw fail('INVALID_SPEECH_OPTIONS');
    const s = this.#sessions.get(deviceId);
    if (!s?.hello || !this.#current(s)) throw fail('DEVICE_NOT_READY');
    if (Buffer.isBuffer(packets)) throw fail('PACKETS_ITERABLE_REQUIRED');
    const iterable = packets?.[Symbol.asyncIterator] || packets?.[Symbol.iterator];
    if (typeof iterable !== 'function') throw fail('PACKETS_ITERABLE_REQUIRED');
    this.#cancel(s, 'SPEECH_REPLACED', true);
    const iterator = iterable.call(packets), job = { controller: new AbortController(), started: false, stopSent: false };
    s.speech = job;
    let rejectCancelled;
    const cancelled = new Promise((_, reject) => { rejectCancelled = reject; });
    // Register before any await; never leave a cancelled promise unobserved.
    cancelled.catch(() => {});
    const onAbort = () => rejectCancelled(job.controller.signal.reason || fail('SPEECH_CANCELLED'));
    job.controller.signal.addEventListener('abort', onAbort, { once: true });
    const externalAbort = () => {
      if (s.speech === job) this.#cancel(s, 'SPEECH_CANCELLED', true);
      else if (!job.controller.signal.aborted) job.controller.abort(fail('SPEECH_CANCELLED'));
    };
    signal?.addEventListener('abort', externalAbort, { once: true });
    const limitTimer = setTimeout(() => { if (!job.controller.signal.aborted) job.controller.abort(fail('SPEECH_DURATION_LIMIT')); }, 120000);
    limitTimer.unref();
    const check = () => {
      if (job.controller.signal.aborted) throw job.controller.signal.reason;
      if (!this.#current(s) || s.speech !== job) throw fail('SESSION_REPLACED');
      if (!isCurrent()) throw fail('SPEECH_STALE');
    };
    const delay = async ms => {
      if (ms <= 0) return;
      let timer;
      try { await Promise.race([new Promise(resolve => { timer = setTimeout(resolve, ms); }), cancelled]); }
      finally { clearTimeout(timer); }
    };
    let framesSent = 0, bytesSent = 0, nextAt = performance.now(), finished = false;
    try {
      if (signal?.aborted) externalAbort();
      check();
      while (true) {
        const next = await Promise.race([Promise.resolve().then(() => iterator.next()), cancelled]);
        check();
        if (next.done) { finished = true; break; }
        const packet = next.value;
        if (!Buffer.isBuffer(packet) || !packet.length || packet.length > MAX_PACKET) throw fail('AUDIO_PACKET_LIMIT');
        if (++framesSent > 2000 || (bytesSent += packet.length) > 4 * 1024 * 1024) throw fail('SPEECH_SIZE_LIMIT');
        await delay(nextAt - performance.now()); check();
        if (s.ws.bufferedAmount > 32 * 1024) throw fail('BACKPRESSURE');
        if (!job.started) {
          this.#send(s, { session_id: s.id, type: 'tts', state: 'start' }); job.started = true;
          if (text) this.#send(s, { session_id: s.id, type: 'tts', state: 'sentence_start', text });
          this.#state(s, 'speaking');
        }
        check();
        if (s.ws.readyState !== WebSocket.OPEN) throw fail('DEVICE_DISCONNECTED');
        let sendTimer;
        try {
          await Promise.race([new Promise((resolve, reject) => {
            sendTimer = setTimeout(() => reject(fail('SEND_TIMEOUT')), 5000);
            s.ws.send(packet, { binary: true }, error => error ? reject(fail('SEND_FAILED')) : resolve());
          }), cancelled]);
        } finally { clearTimeout(sendTimer); }
        check(); nextAt = performance.now() + frameDurationMs;
      }
      if (job.started) { await delay(nextAt - performance.now()); check(); this.#stopSpeech(s, job); }
      return { ...this.#event(s), framesSent, completed: true, firmwareFlushAcknowledged: false };
    } finally {
      clearTimeout(limitTimer); signal?.removeEventListener('abort', externalAbort);
      job.controller.signal.removeEventListener('abort', onAbort);
      if (!finished && typeof iterator.return === 'function') {
        // A producer may be awaiting I/O; cancellation must not await its return().
        Promise.resolve().then(() => iterator.return()).catch(() => {});
      }
      if (s.speech === job) {
        this.#stopSpeech(s, job); s.speech = null;
        if (this.#current(s) && job.started) this.#state(s, s.listenState === 'start' ? 'listening' : 'connected');
      }
    }
  }

  registerAsset(buffer, mime, { deviceId = null, ttlMs = 120000 } = {}) {
    if (!this.#running) throw fail('GATEWAY_NOT_RUNNING');
    if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_ASSET
      || !['image/png', 'image/jpeg', 'image/gif'].includes(mime)
      || (deviceId !== null && !this.#devices.has(deviceId))
      || !Number.isInteger(ttlMs) || ttlMs < 20 || ttlMs > 300000) throw fail('INVALID_ASSET');
    this.#expire();
    if (this.#assets.size >= 8 || [...this.#assets.values()].reduce((n, a) => n + a.buffer.length, 0) + buffer.length > 8 * 1024 * 1024) throw fail('ASSET_CAPACITY');
    const url = this.#url('/assets/' + opaque());
    this.#assets.set(url, { buffer: Buffer.from(buffer), mime, deviceId, expires: Date.now() + ttlMs, reads: 0 });
    return url;
  }
  revokeAsset(url) { return this.#assets.delete(url); }
  #assetHttp(req, res) {
    this.#expire(); const url = this.#url(req.url), item = this.#assets.get(url);
    if (req.method !== 'GET' || !item || ++item.reads > 8) { req.resume(); response(res, 404, { error: 'NOT_FOUND' }); return; }
    res.writeHead(200, { 'Content-Type': item.mime, 'Content-Length': item.buffer.length,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(item.buffer);
  }

  expectSnapshot(deviceId, { ttlMs = 30000, maxBytes = MAX_SNAPSHOT } = {}) {
    if (!this.#running) throw fail('GATEWAY_NOT_RUNNING');
    if (!this.#devices.has(deviceId) || !Number.isInteger(ttlMs) || ttlMs < 20 || ttlMs > 60000
      || !Number.isInteger(maxBytes) || maxBytes < 4 || maxBytes > MAX_SNAPSHOT) throw fail('INVALID_SNAPSHOT');
    this.#expire(); if (this.#snapshots.size >= 4) throw fail('SNAPSHOT_CAPACITY');
    const url = this.#url('/snapshots/' + opaque()); let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    promise.catch(() => {});
    const timer = setTimeout(() => {
      const item = this.#snapshots.get(url); if (!item) return;
      this.#snapshots.delete(url); item.reject(fail('SNAPSHOT_TIMEOUT'));
    }, ttlMs); timer.unref();
    this.#snapshots.set(url, { deviceId, maxBytes, expires: Date.now() + ttlMs, resolve, reject, timer, claimed: false });
    const cancel = () => {
      const item = this.#snapshots.get(url);
      if (!item) return;
      this.#snapshots.delete(url); clearTimeout(item.timer); item.reject(fail('SNAPSHOT_CANCELLED'));
    };
    return { url, promise, cancel };
  }
  async #snapshotHttp(req, res) {
    this.#expire(); const url = this.#url(req.url), item = this.#snapshots.get(url);
    if (req.method !== 'POST' || !item || item.claimed) { req.resume(); response(res, 404, { error: 'NOT_FOUND' }); return; }
    item.claimed = true;
    try {
      const body = await readBody(req, item.maxBytes + 4096);
      if (this.#snapshots.get(url) !== item || !this.#running) throw fail('SNAPSHOT_EXPIRED');
      const type = String(req.headers['content-type'] || ''); let jpeg;
      if (/^image\/jpeg(?:\s*;|$)/i.test(type)) jpeg = body;
      else {
        const match = /^multipart\/form-data;\s*boundary=(?:"([a-zA-Z0-9_-]{1,100})"|([a-zA-Z0-9_-]{1,100}))$/i.exec(type);
        if (!match) throw fail('INVALID_SNAPSHOT_UPLOAD');
        const boundary = match[1] || match[2], prefix = Buffer.from('--' + boundary + '\r\n');
        const footer = Buffer.from('\r\n--' + boundary + '--\r\n'), split = body.indexOf('\r\n\r\n');
        if (!body.subarray(0, prefix.length).equals(prefix) || split < prefix.length || split > 2048
          || !body.subarray(-footer.length).equals(footer)) throw fail('INVALID_SNAPSHOT_UPLOAD');
        const header = body.subarray(prefix.length, split).toString('ascii');
        if (!/Content-Disposition: form-data; name="file"; filename="screenshot\.jpg"/i.test(header)
          || !/Content-Type: image\/jpeg/i.test(header)) throw fail('INVALID_SNAPSHOT_UPLOAD');
        jpeg = body.subarray(split + 4, body.length - footer.length);
      }
      if (jpeg.length < 4 || jpeg.length > item.maxBytes || jpeg[0] !== 0xff || jpeg[1] !== 0xd8
        || jpeg[jpeg.length - 2] !== 0xff || jpeg[jpeg.length - 1] !== 0xd9) throw fail('INVALID_SNAPSHOT_UPLOAD');
      this.#snapshots.delete(url); clearTimeout(item.timer);
      item.resolve({ deviceId: item.deviceId, mime: 'image/jpeg', buffer: Buffer.from(jpeg) });
      response(res, 200, { ok: true });
    } catch (error) {
      this.#snapshots.delete(url); clearTimeout(item.timer); item.reject(fail(error.code || 'SNAPSHOT_REJECTED')); throw error;
    }
  }

  #expire() {
    const now = Date.now();
    for (const [url, a] of this.#assets) if (a.expires <= now) this.#assets.delete(url);
    for (const [url, s] of this.#snapshots) if (s.expires <= now) {
      clearTimeout(s.timer); s.reject(fail('SNAPSHOT_TIMEOUT')); this.#snapshots.delete(url);
    }
  }
  #tick() {
    this.#expire();
    for (const s of this.#sessions.values()) {
      if (Date.now() - s.lastPong > this.#options.heartbeatTimeoutMs) { this.#end(s, 'HEARTBEAT_TIMEOUT'); s.ws.terminate(); }
      else if (s.ws.readyState === WebSocket.OPEN) {
        if (s.ws.bufferedAmount > 32 * 1024) { this.#end(s, 'BACKPRESSURE'); s.ws.terminate(); }
        else s.ws.ping(undefined, undefined, error => { if (error) { this.#end(s, 'SEND_FAILED'); s.ws.terminate(); } });
      }
    }
  }
  #end(s, reason) {
    if (s.ended) return;
    this.#cancel(s, reason, false); s.ended = true; clearTimeout(s.helloTimer);
    for (const p of s.pending.values()) { clearTimeout(p.timer); p.reject(fail(reason)); }
    s.pending.clear(); s.tools.clear(); s.ready = false;
    if (this.#sessions.get(s.device.id) === s) { this.#sessions.delete(s.device.id); this.#state(s, 'disconnected', reason); }
  }

  close() {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#closePromise = (async () => {
      if (this.#startPromise) { try { await this.#startPromise; } catch (_) {} }
      this.#running = false; clearInterval(this.#heartbeat);
      for (const s of this.#sessions.values()) { this.#end(s, 'GATEWAY_CLOSED'); s.ws.terminate(); }
      this.#assets.clear();
      for (const s of this.#snapshots.values()) { clearTimeout(s.timer); s.reject(fail('GATEWAY_CLOSED')); }
      this.#snapshots.clear();
      this.#wss?.close();
      if (this.#server?.listening) await new Promise(resolve => {
        this.#server.close(resolve); for (const socket of this.#sockets) socket.destroy();
      });
      return this.status();
    })();
    return this.#closePromise;
  }
}

module.exports = { HardwareGateway, TOOL_NAMES, PTT_PROTOCOL };
