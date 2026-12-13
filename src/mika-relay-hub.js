'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');

const PROTOCOL = 'mika-relay.v2';
const MAX_BODY = 1048576;
const MAX_JSON_BODY = 16384;
const MAX_INFLIGHT = 8;
const PAIR_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 58000;
const REQ_HEADERS = new Set(['authorization', 'origin', 'x-mika-client', 'content-type', 'accept', 'mcp-protocol-version', 'mcp-method', 'mcp-name', 'mcp-session-id', 'last-event-id']);
const RES_HEADERS = new Set(['content-type', 'allow', 'retry-after', 'www-authenticate', 'mcp-protocol-version']);

const sha256 = v => crypto.createHash('sha256').update(String(v), 'utf8').digest('hex');
const accountIdOf = p => p?.accountId || p?.id || p?.sub || null;
const bearerOf = h => { const m = typeof h === 'string' && /^Bearer ([^\s]{1,8192})$/i.exec(h.trim()); return m ? m[1] : null; };
const safeDecode = s => { try { return decodeURIComponent(s); } catch { return null; } };
const timingSafeHexEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const clientIpOf = req => { const r = String(req.socket?.remoteAddress || ''), ip = r.startsWith('::ffff:') ? r.slice(7) : r; return /^[0-9A-Fa-f.:/]{0,64}$/.test(ip) ? ip : ''; };

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(payload));
}

async function readRawBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) throw Object.assign(new Error('BODY_TOO_LARGE'), { status: 413 });
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw Object.assign(new Error('BODY_TOO_LARGE'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req, optional = false) {
  const raw = await readRawBody(req, MAX_JSON_BODY);
  if (!raw.length && optional) return {};
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (!parsed || Object.getPrototypeOf(parsed) !== Object.prototype) throw new Error();
    return parsed;
  } catch { throw Object.assign(new Error('INVALID_JSON'), { status: 400 }); }
}

function createMikaRelayHub({ dir, authenticate, allowedOrigins = [], publicOrigin }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const storeFile = path.join(dir, 'mika-relay-devices.json');
  const origins = new Set(allowedOrigins), pairCodes = new Map(), sessions = new Map();
  let devices = [], closed = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    if (Array.isArray(parsed?.devices)) devices = parsed.devices.filter(d => d && typeof d.accountId === 'string' && typeof d.deviceId === 'string' && typeof d.deviceTokenHash === 'string' && /^[a-f0-9]{64}$/.test(d.deviceTokenHash));
  } catch (err) { if (err.code !== 'ENOENT') throw err; }

  const saveDevices = () => {
    const tmp = `${storeFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ schema: 1, devices }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, storeFile);
  };
  const resolveOrigin = req => String((typeof publicOrigin === 'function' ? publicOrigin() : publicOrigin) || `http://${req.headers.host || '127.0.0.1'}`).replace(/\/+$/, '');
  const findByToken = token => { if (!token) return null; const h = sha256(token); return devices.find(d => timingSafeHexEqual(d.deviceTokenHash, h)) || null; };
  const failPending = (session, status, error) => { for (const [id, entry] of session.pending) { clearTimeout(entry.timer); sendJson(entry.res, status, { ok: false, error }); session.pending.delete(id); } };
  const dropSession = (deviceId, code = 1008, reason = 'Unpaired') => {
    const session = sessions.get(deviceId);
    if (!session) return;
    sessions.delete(deviceId);
    failPending(session, 503, 'DEVICE_DISCONNECTED');
    try { session.ws.close(code, reason); } catch { try { session.ws.terminate(); } catch {} }
  };
  const removeDevice = deviceId => {
    const idx = devices.findIndex(d => d.deviceId === deviceId);
    if (idx < 0) return false;
    devices.splice(idx, 1); saveDevices(); dropSession(deviceId, 1008, 'Unpaired'); return true;
  };
  const authAccount = async req => {
    const principal = await authenticate(req.headers['x-openbot-account-token'] || req.headers.authorization);
    const accountId = accountIdOf(principal);
    if (!accountId) throw Object.assign(new Error('AUTH_REQUIRED'), { status: 401 });
    return { principal, accountId };
  };

  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024, handleProtocols: ps => (ps.has(PROTOCOL) ? PROTOCOL : false) });
  const rejectUpgrade = (socket, statusLine) => { try { socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`); } catch {} socket.destroy(); };

  function handleUpgrade(req, socket, head) {
    if (closed) return rejectUpgrade(socket, '503 Service Unavailable');
    if (req.method !== 'GET' || String(req.url || '/').split('?')[0] !== '/device') return rejectUpgrade(socket, '404 Not Found');
    const device = findByToken(bearerOf(req.headers.authorization));
    if (!device) return rejectUpgrade(socket, '401 Unauthorized');
    if (!String(req.headers['sec-websocket-protocol'] || '').split(',').map(s => s.trim()).includes(PROTOCOL)) return rejectUpgrade(socket, '426 Upgrade Required');
    wss.handleUpgrade(req, socket, head, ws => {
      if (closed || !devices.some(d => d.deviceId === device.deviceId)) return ws.close(1008, 'Revoked');
      dropSession(device.deviceId, 1001, 'Replaced');
      const session = { ws, deviceId: device.deviceId, pending: new Map() };
      sessions.set(device.deviceId, session);
      device.lastSeenAt = Date.now(); saveDevices();
      ws.on('ping', () => { device.lastSeenAt = Date.now(); });
      ws.on('message', (data, isBinary) => {
        if (isBinary) return ws.close(1008, 'Binary frame not allowed');
        device.lastSeenAt = Date.now();
        let frame;
        try { frame = JSON.parse(data.toString('utf8')); } catch { return; }
        if (frame?.type !== 'response' || typeof frame.id !== 'string') return;
        const entry = session.pending.get(frame.id);
        if (!entry) return;
        session.pending.delete(frame.id); clearTimeout(entry.timer);
        if (entry.res.writableEnded) return;
        const bodyBuf = Buffer.from(typeof frame.body === 'string' ? frame.body : '', 'base64');
        if (bodyBuf.length > MAX_BODY) return sendJson(entry.res, 502, { ok: false, error: 'RESPONSE_TOO_LARGE' });
        const status = Number.isInteger(frame.status) && frame.status >= 100 && frame.status <= 599 ? frame.status : 502;
        const outHeaders = { 'cache-control': 'no-store' };
        if (frame.headers && typeof frame.headers === 'object') {
          for (const [k, v] of Object.entries(frame.headers)) {
            const lk = k.toLowerCase();
            if (RES_HEADERS.has(lk) && typeof v === 'string' && !/[\r\n]/.test(v)) outHeaders[lk] = v;
          }
        }
        entry.res.writeHead(status, outHeaders); entry.res.end(bodyBuf);
      });
      ws.on('close', () => { if (sessions.get(device.deviceId) === session) sessions.delete(device.deviceId); failPending(session, 503, 'DEVICE_DISCONNECTED'); });
      ws.on('error', () => {});
    });
  }

  async function forwardMcp(req, res, device) {
    const session = sessions.get(device.deviceId);
    if (!session || session.ws.readyState !== 1) return sendJson(res, 503, { ok: false, error: 'DEVICE_OFFLINE' });
    if (session.pending.size >= MAX_INFLIGHT) return sendJson(res, 429, { ok: false, error: 'DEVICE_BUSY' });
    const bodyBuf = await readRawBody(req, MAX_BODY);
    res.setTimeout(60000);
    const id = crypto.randomBytes(18).toString('base64url');
    const headers = {};
    let headerChars = 0;
    for (const key of REQ_HEADERS) {
      const raw = req.headers[key];
      if (raw === undefined) continue;
      const val = Array.isArray(raw) ? raw.join(', ') : String(raw);
      if (/[\r\n]/.test(val) || headerChars + key.length + val.length > 8192) continue;
      headers[key] = val; headerChars += key.length + val.length;
    }
    const rawQuery = String(req.url || '').includes('?') ? String(req.url).split('?').slice(1).join('?') : '';
    const query = rawQuery.length <= 8192 && !/[#\r\n]/.test(rawQuery) ? rawQuery : '';
    const frame = { type: 'request', id, method: req.method, path: '/mcp', headers, body: bodyBuf.toString('base64'), status: 0, query, client: clientIpOf(req) };
    const timer = setTimeout(() => {
      if (!session.pending.delete(id)) return;
      if (session.ws.readyState === 1) try { session.ws.send(JSON.stringify({ type: 'cancel', id })); } catch {}
      sendJson(res, 504, { ok: false, error: 'RELAY_TIMEOUT' });
    }, REQUEST_TIMEOUT_MS);
    session.pending.set(id, { res, timer });
    res.on('close', () => {
      if (!res.writableEnded && session.pending.delete(id)) {
        clearTimeout(timer);
        if (session.ws.readyState === 1) try { session.ws.send(JSON.stringify({ type: 'cancel', id })); } catch {}
      }
    });
    try { session.ws.send(JSON.stringify(frame)); } catch { if (session.pending.delete(id)) clearTimeout(timer); sendJson(res, 502, { ok: false, error: 'RELAY_SEND_FAILED' }); }
  }

  async function handle(req, res) {
    try {
      if (closed) return sendJson(res, 503, { ok: false, error: 'HUB_CLOSED' });
      const origin = req.headers.origin;
      if (origin && !origins.has(origin)) return sendJson(res, 403, { ok: false, error: 'ORIGIN_FORBIDDEN' });
      if (origin) { res.setHeader('access-control-allow-origin', origin); res.setHeader('vary', 'Origin'); }
      const pathname = String(req.url || '/').split('?')[0];
      if (req.method === 'OPTIONS' && origin && pathname.startsWith('/api/v1/phone-relay/')) {
        res.writeHead(204, { 'access-control-allow-methods': 'GET, POST, DELETE', 'access-control-allow-headers': 'Authorization, Content-Type, X-Openbot-Account-Token, X-Mika-Device-Id' });
        return res.end();
      }
      if (req.method === 'POST' && pathname === '/pair') {
        const { code } = await readJsonBody(req);
        if (typeof code !== 'string' || code.length < 8 || code.length > 64) return sendJson(res, 401, { ok: false, error: 'INVALID_PAIR_CODE' });
        const entry = pairCodes.get(code); pairCodes.delete(code);
        if (!entry || entry.expiresAt <= Date.now()) return sendJson(res, 401, { ok: false, error: 'INVALID_PAIR_CODE' });
        const deviceToken = crypto.randomBytes(32).toString('base64url'), now = Date.now();
        devices.push({ accountId: entry.accountId, deviceId: `mika_${crypto.randomBytes(12).toString('base64url')}`, name: entry.deviceName, deviceTokenHash: sha256(deviceToken), pairedAt: now, lastSeenAt: now });
        saveDevices();
        return sendJson(res, 200, { deviceToken, mcpUrl: `${resolveOrigin(req)}/mcp` });
      }
      if (req.method === 'DELETE' && pathname === '/device') {
        const device = findByToken(bearerOf(req.headers.authorization));
        if (!device) return sendJson(res, 401, { ok: false, error: 'UNAUTHORIZED' });
        removeDevice(device.deviceId); res.writeHead(204); return res.end();
      }
      if (req.method === 'POST' && pathname === '/api/v1/phone-relay/pair-codes') {
        const { accountId } = await authAccount(req), body = await readJsonBody(req, true);
        const rawName = typeof body.deviceName === 'string' ? body.deviceName.trim().slice(0, 80) : '';
        const deviceName = rawName && !/[\x00-\x1f\x7f]/.test(rawName) ? rawName : 'WeMika Phone';
        const now = Date.now();
        for (const [k, v] of pairCodes) if (v.expiresAt <= now) pairCodes.delete(k);
        while (pairCodes.size >= 256) pairCodes.delete(pairCodes.keys().next().value);
        const code = crypto.randomBytes(16).toString('base64url'), expiresAt = now + PAIR_TTL_MS;
        pairCodes.set(code, { accountId, deviceName, expiresAt });
        return sendJson(res, 200, { ok: true, code, expiresAt, gatewayUrl: resolveOrigin(req), deviceName });
      }
      if (req.method === 'GET' && pathname === '/api/v1/phone-relay/devices') {
        const { accountId } = await authAccount(req);
        return sendJson(res, 200, { ok: true, devices: devices.filter(d => d.accountId === accountId).map(d => ({ deviceId: d.deviceId, name: d.name, online: sessions.get(d.deviceId)?.ws?.readyState === 1, pairedAt: d.pairedAt, lastSeenAt: d.lastSeenAt, mcpPath: `/api/v1/phone-relay/devices/${encodeURIComponent(d.deviceId)}/mcp` })) });
      }
      const delMatch = req.method === 'DELETE' && /^\/api\/v1\/phone-relay\/devices\/([^/]+)$/.exec(pathname);
      if (delMatch) {
        const { accountId } = await authAccount(req), deviceId = safeDecode(delMatch[1]);
        const device = deviceId && devices.find(d => d.deviceId === deviceId && d.accountId === accountId);
        if (!device) return sendJson(res, 404, { ok: false, error: 'DEVICE_NOT_FOUND' });
        removeDevice(device.deviceId);
        return sendJson(res, 200, { ok: true, deviceId: device.deviceId });
      }
      const mcpMatch = ['GET', 'POST', 'DELETE'].includes(req.method) && /^\/api\/v1\/phone-relay\/devices\/([^/]+)\/mcp$/.exec(pathname);
      if (mcpMatch) {
        const { accountId } = await authAccount(req), deviceId = safeDecode(mcpMatch[1]);
        const device = deviceId && devices.find(d => d.deviceId === deviceId);
        if (!device) return sendJson(res, 404, { ok: false, error: 'DEVICE_NOT_FOUND' });
        if (device.accountId !== accountId) return sendJson(res, 403, { ok: false, error: 'FORBIDDEN' });
        return await forwardMcp(req, res, device);
      }
      if (req.method === 'POST' && pathname === '/mcp') {
        const { accountId } = await authAccount(req);
        const requestedId = typeof req.headers['x-mika-device-id'] === 'string' ? req.headers['x-mika-device-id'].trim() : '';
        let device;
        if (requestedId) {
          device = devices.find(d => d.deviceId === requestedId);
          if (!device) return sendJson(res, 404, { ok: false, error: 'DEVICE_NOT_FOUND' });
          if (device.accountId !== accountId) return sendJson(res, 403, { ok: false, error: 'FORBIDDEN' });
        } else {
          const onlineOwned = devices.filter(d => d.accountId === accountId && sessions.get(d.deviceId)?.ws?.readyState === 1);
          if (onlineOwned.length === 0) return sendJson(res, 503, { ok: false, error: 'DEVICE_OFFLINE' });
          if (onlineOwned.length > 1) return sendJson(res, 409, { ok: false, error: 'MULTIPLE_DEVICES_ONLINE' });
          device = onlineOwned[0];
        }
        return await forwardMcp(req, res, device);
      }
      return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
    } catch (err) {
      const status = err?.status || (err?.code === 'HT_AUTH_REQUIRED' ? 401 : err?.code === 'HT_IDENTITY_UNAVAILABLE' ? 503 : 500);
      sendJson(res, status, { ok: false, error: err?.code || err?.message || 'INTERNAL_ERROR' });
    }
  }

  function close() {
    closed = true; pairCodes.clear();
    for (const deviceId of [...sessions.keys()]) dropSession(deviceId, 1001, 'Server closing');
    try { wss.close(); } catch {}
  }
  return { handle, handleUpgrade, close };
}

module.exports = { createMikaRelayHub };
