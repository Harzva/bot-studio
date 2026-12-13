'use strict';

// Native-only transport. Browser cookie/Origin/CSRF routes remain separate.
const https = require('node:https');
const net = require('node:net');
const { WebSocketServer, WebSocket } = require('ws');
const { loadPreviewTls } = require('./preview-tls');
const PREFIX = '/api/native-voice';
const PROTOCOL = 'openbot.native-voice.v1';
const JSON_LIMIT = 8192, FRAME_LIMIT = 3232, SEND_LIMIT = 65536;
const error = (code, status = 400) => Object.assign(new Error('原生语音连接未完成。'), { code, status });
const fail = (code, status) => { throw error(code, status); };
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
function exact(value, keys) {
  if (!plain(value) || Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) fail('NATIVE_INVALID');
}
function parse(bytes) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch (_) { fail('NATIVE_INVALID'); }
}
function publicError(cause) {
  return { code: /^[A-Z][A-Z0-9_]{0,79}$/.test(cause?.code || '') ? cause.code : 'NATIVE_UNCONFIRMED', message: '原生语音连接未完成，请检查连接状态。' };
}
function command(bytes) {
  const value = parse(bytes);
  const schemas = {
    state: ['type', 'requestId'], begin: ['type', 'requestId', 'expectedVersion'],
    end: ['type', 'requestId', 'streamId', 'finalSequence', 'totalBytes', 'reason', 'recordingStopped'],
    cancel: ['type', 'requestId', 'reason'],
    playbackFlushed: ['type', 'requestId', 'flushId', 'stopped', 'flushed']
  };
  if (!plain(value) || !Object.hasOwn(schemas, value.type)) fail('NATIVE_INVALID');
  exact(value, schemas[value.type]);
  if (typeof value.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(value.requestId)) fail('NATIVE_INVALID');
  if (value.type === 'begin' && (!Number.isSafeInteger(value.expectedVersion) || value.expectedVersion < 0)) fail('NATIVE_INVALID');
  if (value.type === 'cancel' && !['user_cancel', 'new_press', 'background', 'audio_focus', 'limit_cancel'].includes(value.reason)) fail('NATIVE_INVALID');
  if (value.type === 'playbackFlushed' && (typeof value.flushId !== 'string' || !/^[a-f0-9-]{36}$/.test(value.flushId) || typeof value.stopped !== 'boolean' || typeof value.flushed !== 'boolean')) fail('NATIVE_INVALID');
  return Object.freeze(value);
}
async function readBody(req) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '') || req.headers['content-encoding']) fail('NATIVE_CONTENT_TYPE', 415);
  if (req.headers['content-length'] !== undefined && (!/^\d+$/.test(req.headers['content-length']) || Number(req.headers['content-length']) > JSON_LIMIT)) fail('NATIVE_BODY_LIMIT', 413);
  return new Promise((resolve, reject) => {
    let chunks = [], size = 0, done = false;
    const finish = (cause, result) => { if (done) return; done = true; clearTimeout(timer); chunks = []; cause ? reject(cause) : resolve(result); };
    const timer = setTimeout(() => finish(error('NATIVE_BODY_TIMEOUT', 408)), 5000); timer.unref();
    req.on('data', chunk => { if (done) return; size += chunk.length; if (size > JSON_LIMIT) return finish(error('NATIVE_BODY_LIMIT', 413)); chunks.push(chunk); });
    req.once('end', () => { try { finish(null, parse(Buffer.concat(chunks))); } catch (cause) { finish(cause); } });
    req.once('aborted', () => finish(error('NATIVE_BODY_ABORTED'))); req.once('error', finish);
  });
}

// adapter.open(ctx, channel) returns {control, audio, close}. It must use
// channel.assertAuthorized()/signal after its own awaits and before effects.
// close is an immediate admission fence; its promise is cleanup evidence only.
function createNativeMobileVoiceServer({ auth, adapter, host = '127.0.0.1', port = 0, tls, cleanupMs = 2000 } = {}) {
  if (!auth || !adapter || typeof adapter.open !== 'function' || typeof auth.onChange !== 'function' ||
      net.isIP(host) !== 4 || Number(host.split('.')[0]) === 0 || Number(host.split('.')[0]) >= 224 ||
      !Number.isInteger(port) || port < 0 || port > 65535 || !Number.isInteger(cleanupMs) || cleanupMs < 1 || cleanupMs > 10000) fail('NATIVE_NETWORK_INVALID');
  if (!tls) fail('NATIVE_TLS_REQUIRED');
  const loaded = loadPreviewTls({ host, certFile: tls.certFile, keyFile: tls.keyFile });
  let server, closing = false, closePromise, origin = '', unsubscribe, sweep, rejectStart;
  const sockets = new Set(), connections = new Map(), pending = new Set(), spent = new Map(), rates = new Map(), cleanups = new Set();
  const wss = new WebSocketServer({ noServer: true, maxPayload: JSON_LIMIT, perMessageDeflate: false,
    handleProtocols: protocols => protocols.has(PROTOCOL) ? PROTOCOL : false });
  const outcomes = { closed: 0, cleanupConfirmed: 0, cleanupUnknown: 0 };
  function rate(key, max, interval = 60000) {
    const at = Date.now();
    for (const [name, row] of rates) if (at >= row.expiresAt) rates.delete(name);
    let row = rates.get(key);
    if (!row) { if (rates.size >= 1024) fail('NATIVE_RATE_LIMIT', 429); rates.set(key, row = { expiresAt: at + interval, count: 0 }); }
    if (++row.count > max) fail('NATIVE_RATE_LIMIT', 429);
  }
  function headers(req) {
    if (closing) fail('NATIVE_CLOSED', 503);
    for (const key of ['host', 'authorization', 'origin', 'cookie', 'content-type', 'sec-websocket-protocol']) {
      if (req.rawHeaders.filter((value, i) => i % 2 === 0 && value.toLowerCase() === key).length > 1) fail('NATIVE_INVALID');
    }
    if (req.headers.host !== new URL(origin).host) fail('NATIVE_HOST', 403);
    // Native clients never use ambient browser authority, CORS, or URL secrets.
    if (req.headers.origin !== undefined || req.headers.cookie !== undefined || req.headers['sec-fetch-site'] !== undefined) fail('NATIVE_BROWSER_REFUSED', 403);
    if (typeof req.url !== 'string' || req.url.length > 160 || !/^\/api\/native-voice\/[a-z]+$/.test(req.url)) fail('NATIVE_ROUTE', 404);
    if (req.method === 'GET' && (req.headers['transfer-encoding'] !== undefined || req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) fail('NATIVE_INVALID');
  }
  function bearer(req) {
    const match = /^Bearer ((?:nv1_|na1_)[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
    if (!match) fail('NATIVE_UNAUTHORIZED', 401);
    return match[1];
  }
  function sendHttp(res, status, body) {
    if (res.destroyed || res.writableEnded) return;
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data),
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Connection': 'close' }); res.end(data);
  }
  async function handle(req, res) {
    try {
      headers(req); rate('http:' + req.socket.remoteAddress, 120);
      if (req.method !== 'POST') fail('NATIVE_ROUTE', 404);
      if (req.url === PREFIX + '/pair') {
        if (req.headers.authorization !== undefined) fail('NATIVE_INVALID');
        rate('pair:global', 30); rate('pair:' + req.socket.remoteAddress, 10);
        const input = await readBody(req); exact(input, ['code', 'name']); headers(req);
        sendHttp(res, 200, { ok: true, ...auth.exchange(input.code, input.name) }); return;
      }
      if (req.url === PREFIX + '/session') {
        const token = bearer(req); auth.authenticate(token);
        const input = await readBody(req); exact(input, ['botId', 'mode']); headers(req);
        sendHttp(res, 200, { ok: true, ...auth.issueSession(token, input) }); return;
      }
      if (req.url === PREFIX + '/bots' && typeof adapter.listBots === 'function') {
        const token = bearer(req); auth.authenticate(token);
        exact(await readBody(req), []); headers(req);
        const scope = auth.authenticate(token);
        const result = await adapter.listBots(scope.principal);
        headers(req); auth.authenticate(token);
        sendHttp(res, 200, result); return;
      }
      fail('NATIVE_ROUTE', 404);
    } catch (cause) {
      sendHttp(res, Number.isInteger(cause.status) && cause.status >= 400 && cause.status <= 599 ? cause.status : 500, { ok: false, error: publicError(cause) });
      if (!req.complete) req.resume();
    }
  }
  function connection(ws, token, ctx) {
    const abort = new AbortController(); let actor, active = true, queue = Promise.resolve(), queued = 0, queuedBytes = 0, epoch = 0;
    function authorize() { if (!active || closing || abort.signal.aborted) fail('NATIVE_CLOSED', 401); return auth.authenticateSession(token); }
    function cleanup(reason) {
      if (!active) return;
      active = false; abort.abort(reason); outcomes.closed++; connections.delete(ctx.connectionId);
      // Invoke synchronously before awaiting so actor fences queued/ASR/Agent work.
      let result;
      try { result = actor?.close(reason); } catch (_) { result = Promise.reject(error('NATIVE_CLEANUP_UNKNOWN')); }
      let timer;
      const task = Promise.race([Promise.resolve(result).then(value => value?.confirmed === true),
        // Keep this deadline alive: close() must settle even after its last socket closes.
        new Promise(resolve => { timer = setTimeout(() => resolve(false), cleanupMs); })])
        .catch(() => false).then(confirmed => { clearTimeout(timer); outcomes[confirmed ? 'cleanupConfirmed' : 'cleanupUnknown']++; })
        .finally(() => cleanups.delete(task));
      cleanups.add(task); ws.terminate();
    }
    function send(value) {
      authorize();
      const binary = Buffer.isBuffer(value), data = binary ? value : JSON.stringify(value);
      if (binary && data.length > FRAME_LIMIT || !binary && Buffer.byteLength(data) > JSON_LIMIT || ws.bufferedAmount + Buffer.byteLength(data) > SEND_LIMIT) {
        cleanup('send_overflow'); fail('NATIVE_SEND_LIMIT', 429);
      }
      if (ws.readyState !== WebSocket.OPEN) fail('NATIVE_CLOSED', 401);
      ws.send(data, { binary }, cause => { if (cause) cleanup('send_failed'); });
    }
    connections.set(ctx.connectionId, { authorize, cleanup });
    try {
      actor = adapter.open(ctx, Object.freeze({ send, assertAuthorized: authorize, signal: abort.signal }));
      if (!actor || ['control', 'audio', 'close'].some(name => typeof actor[name] !== 'function')) fail('NATIVE_ADAPTER_INVALID');
      authorize(); send({ type: 'ready', protocol: PROTOCOL, connectionId: ctx.connectionId, generation: ctx.generation, botId: ctx.botId, mode: ctx.mode, expiresAt: ctx.expiresAt });
    } catch (_) { cleanup('open_failed'); return; }
    ws.on('message', (raw, binary) => {
      try {
        authorize();
        const bytes = Buffer.from(raw), input = binary ? null : command(bytes);
        if (binary && (ctx.mode !== 'phone-audio' || bytes.length > FRAME_LIMIT)) fail('NATIVE_AUDIO_REFUSED');
        rate('frames:' + ctx.connectionId, 180, 1000);
        const operationEpoch = epoch;
        const run = async () => {
          if (operationEpoch !== epoch) return;
          authorize();
          const result = await (binary ? actor.audio(bytes) : actor.control(input));
          authorize(); // Never publish an async success after expiry/revocation.
          if (operationEpoch !== epoch) return;
          if (!binary) send({ type: 'result', requestId: input.requestId, result });
        };
        // Cancel is not queued behind an ASR/provider await. Keep the socket so
        // the next press can proceed after cleanup. Failed cleanup closes it.
        if (!binary && input.type === 'cancel') {
          epoch++;
          const cancelEpoch = epoch;
          const cancellation = Promise.resolve(actor.control(input)).then(result => {
            authorize();
            if (cancelEpoch === epoch) send({ type: 'result', requestId: input.requestId, result });
          }).catch(() => cleanup('cancel_unconfirmed'));
          queue = Promise.all([queue, cancellation]);
          return;
        }
        if (queued >= 8 || queuedBytes + bytes.length > SEND_LIMIT) fail('NATIVE_QUEUE_LIMIT', 429);
        queued++; queuedBytes += bytes.length;
        queue = queue.then(run).catch(() => cleanup('operation_failed')).finally(() => { queued--; queuedBytes -= bytes.length; });
      } catch (_) { cleanup('invalid_message'); }
    });
    ws.once('error', () => cleanup('socket_error')); ws.once('close', () => cleanup('disconnect'));
  }
  function upgrade(req, socket, head) {
    try {
      headers(req); rate('upgrade:' + req.socket.remoteAddress, 60);
      if (req.method !== 'GET' || req.url !== PREFIX + '/voice' || req.headers['sec-websocket-protocol'] !== PROTOCOL) fail('NATIVE_PROTOCOL');
      const token = bearer(req), ctx = auth.authenticateSession(token);
      for (const [id, expiresAt] of spent) if (expiresAt <= Date.now()) spent.delete(id);
      if (connections.size + pending.size >= 32 || connections.has(ctx.connectionId) || pending.has(ctx.connectionId) || spent.has(ctx.connectionId)) fail('NATIVE_CONNECTION_BUSY', 409);
      if (spent.size >= 1000) fail('NATIVE_CONNECTION_LIMIT', 429);
      pending.add(ctx.connectionId);
      try { wss.handleUpgrade(req, socket, head, ws => {
        pending.delete(ctx.connectionId);
        // A successful upgrade consumes this access context permanently until
        // expiry. Reconnect requires a fresh server-issued generation.
        spent.set(ctx.connectionId, ctx.expiresAt); connection(ws, token, ctx);
      }); }
      finally { pending.delete(ctx.connectionId); }
    } catch (cause) {
      const status = cause.status || 400;
      socket.end('HTTP/1.1 ' + status + ' Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  }
  function validateConnections() {
    for (const row of [...connections.values()]) { try { row.authorize(); } catch (_) { row.cleanup('authority_lost'); } }
  }
  return {
    async start() {
      if (server || closing) fail('NATIVE_ALREADY_STARTED', 409);
      server = https.createServer({ ...loaded.tls, minVersion: 'TLSv1.2' }, handle);
      server.headersTimeout = 10000; server.requestTimeout = 15000; server.keepAliveTimeout = 1000; server.maxHeadersCount = 32;
      server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
      server.on('upgrade', upgrade); server.on('clientError', (_cause, socket) => socket.destroy());
      const current = server;
      try {
        await new Promise((resolve, reject) => {
          let settled = false;
          const finish = cause => {
            if (settled) return;
            settled = true; current.off('error', finish); rejectStart = undefined;
            cause ? reject(cause) : resolve();
          };
          rejectStart = finish; current.once('error', finish);
          current.listen(port, host, () => {
            if (closing) { current.close(); finish(error('NATIVE_CLOSED', 503)); }
            else finish();
          });
        });
        if (closing) fail('NATIVE_CLOSED', 503);
      } catch (cause) {
        current.close(() => {});
        if (server === current) server = undefined;
        throw cause;
      }
      origin = 'https://' + host + ':' + server.address().port;
      unsubscribe = auth.onChange(validateConnections);
      sweep = setInterval(validateConnections, 250); sweep.unref();
      return this.status();
    },
    status() { return { running: !!server?.listening && !closing, origin, port: server?.address()?.port || port, connections: connections.size, ...outcomes }; },
    close() {
      if (closePromise) return closePromise;
      closing = true; rejectStart?.(error('NATIVE_CLOSED', 503)); unsubscribe?.(); clearInterval(sweep);
      for (const row of [...connections.values()]) row.cleanup('host_closed');
      closePromise = (async () => {
        if (server) await new Promise(resolve => { server.close(resolve); for (const socket of sockets) socket.destroy(); });
        await Promise.all([...cleanups]); wss.close(); return { ...outcomes };
      })(); return closePromise;
    }
  };
}
module.exports = { createNativeMobileVoiceServer, NATIVE_VOICE_PROTOCOL: PROTOCOL };
