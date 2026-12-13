'use strict';

// Dedicated private-network (RFC1918 LAN + Tailscale CGNAT) HTTP callback ingress
// for PhoneBot (WeMika / Mika) wireless active push callbacks.
// Strictly binds ONLY a single selected non-internal private/Tailscale IPv4 address
// (never 0.0.0.0), exposes ONLY `POST /v1/mika/callback`, and enforces an in-memory
// high-entropy `obmcb_` bearer token verified via SHA-256 + timingSafeEqual.
const http = require('node:http');
const os = require('node:os');
const crypto = require('node:crypto');

const CALLBACK_PATH = '/v1/mika/callback';
const DEFAULT_MAX_BODY_BYTES = 65536;
const DEFAULT_REQUEST_TIMEOUT_MS = 5000;

function parseIpv4(input) {
  if (typeof input !== 'string') return null;
  const text = input.trim();
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!match) return null;
  const octets = [];
  for (let i = 1; i <= 4; i += 1) {
    const part = match[i];
    if (part.length > 1 && part[0] === '0') return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function ipv4OctetsToUint32(octets) {
  return (((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0);
}

function isRfc1918Ipv4(ip) {
  const octets = parseIpv4(ip);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isTailscaleCgnatIpv4(ip) {
  const octets = parseIpv4(ip);
  if (!octets) return false;
  const [a, b] = octets;
  return a === 100 && b >= 64 && b <= 127;
}

function isPrivateOrTailscaleIpv4(ip) {
  return isRfc1918Ipv4(ip) || isTailscaleCgnatIpv4(ip);
}

function parseNetmaskInfo(row) {
  if (row && typeof row.netmask === 'string') {
    const maskOctets = parseIpv4(row.netmask);
    if (maskOctets) {
      const maskInt = ipv4OctetsToUint32(maskOctets);
      if (maskInt !== 0) {
        const inv = (~maskInt) >>> 0;
        if (((inv + 1) & inv) === 0) {
          return { maskInt, prefixLength: Math.clz32(inv) };
        }
      }
    }
  }
  if (row && typeof row.cidr === 'string') {
    const match = /\/(\d{1,2})$/.exec(row.cidr.trim());
    if (match) {
      const prefixLength = Number(match[1]);
      if (Number.isInteger(prefixLength) && prefixLength >= 1 && prefixLength <= 32) {
        const maskInt = prefixLength === 32 ? 0xffffffff : ((0xffffffff << (32 - prefixLength)) >>> 0);
        return { maskInt, prefixLength };
      }
    }
  }
  return null;
}

function extractTargetIpv4(targetUrl) {
  if (typeof targetUrl !== 'string' || !targetUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(targetUrl.trim());
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const hostname = String(parsed.hostname || '').trim();
  const octets = parseIpv4(hostname);
  if (!octets) return null;
  return { hostname, octets, uint32: ipv4OctetsToUint32(octets) };
}

function resolveInterfaceMap(networkInterfaces) {
  if (typeof networkInterfaces === 'function') {
    const result = networkInterfaces();
    return result && typeof result === 'object' ? result : {};
  }
  if (networkInterfaces && typeof networkInterfaces === 'object') {
    return networkInterfaces;
  }
  return os.networkInterfaces();
}

function selectLocalCallbackAddress(targetUrl, networkInterfaces = os.networkInterfaces()) {
  const target = extractTargetIpv4(targetUrl);
  if (!target) return null;

  const targetIsTailscale = isTailscaleCgnatIpv4(target.hostname);
  const targetIsRfc1918 = !targetIsTailscale && isRfc1918Ipv4(target.hostname);
  if (!targetIsTailscale && !targetIsRfc1918) return null;

  const ifaceMap = resolveInterfaceMap(networkInterfaces);
  const candidates = [];
  for (const rows of Object.values(ifaceMap)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || row.internal === true) continue;
      if (row.family !== 'IPv4' && row.family !== 4) continue;
      const address = typeof row.address === 'string' ? row.address.trim() : '';
      const octets = parseIpv4(address);
      if (!octets) continue;
      if (targetIsTailscale && !isTailscaleCgnatIpv4(address)) continue;
      if (targetIsRfc1918 && !isRfc1918Ipv4(address)) continue;
      const maskInfo = parseNetmaskInfo(row);
      candidates.push({
        address,
        octets,
        uint32: ipv4OctetsToUint32(octets),
        maskInt: maskInfo ? maskInfo.maskInt : null,
        prefixLength: maskInfo ? maskInfo.prefixLength : 0,
      });
    }
  }
  if (!candidates.length) return null;

  // Priority 1: exact CIDR subnet match against local interface netmask
  // (prefer most specific / longest prefix if multiple match).
  let bestExact = null;
  for (const cand of candidates) {
    if (cand.maskInt === null) continue;
    if (((cand.uint32 & cand.maskInt) >>> 0) === ((target.uint32 & cand.maskInt) >>> 0)) {
      if (!bestExact || cand.prefixLength > bestExact.prefixLength) {
        bestExact = cand;
      }
    }
  }
  if (bestExact) return bestExact.address;

  if (targetIsTailscale) {
    // Priority 2 for Tailscale: any non-internal local 100.64.0.0/10 IPv4
    // (macOS utun interfaces typically report a /32 netmask like 100.96.0.6/32).
    return candidates[0].address;
  }

  // Priority 2 for RFC1918: same /16 prefix.
  const sameSlash16 = candidates.find(
    cand => cand.octets[0] === target.octets[0] && cand.octets[1] === target.octets[1]
  );
  if (sameSlash16) return sameSlash16.address;

  // Priority 3 for RFC1918: fallback to any non-internal RFC1918 IPv4.
  return candidates[0].address;
}

function verifyBearerToken(headerValue, expectedDigest) {
  if (!expectedDigest || typeof headerValue !== 'string') return false;
  const match = /^Bearer ([^\r\n]+)$/.exec(headerValue);
  if (!match || !match[1]) return false;
  const providedDigest = crypto.createHash('sha256').update(match[1]).digest();
  if (providedDigest.length !== expectedDigest.length) return false;
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

function sendJson(res, statusCode, body, extraHeaders = {}) {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload, 'utf8')),
    ...extraHeaders,
  });
  res.end(payload);
}

function readJsonBody(req, { maxBodyBytes, requestTimeoutMs }) {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBodyBytes) {
        req.pause();
        const err = new Error(`回调请求体超过 ${maxBodyBytes} 字节限制。`);
        err.code = 'PAYLOAD_TOO_LARGE';
        err.httpStatus = 413;
        return reject(err);
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      const err = new Error('回调请求超时。');
      err.code = 'REQUEST_TIMEOUT';
      err.httpStatus = 408;
      finish(err);
    }, requestTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const onData = chunk => {
      totalBytes += chunk.length;
      if (totalBytes > maxBodyBytes) {
        req.pause();
        const err = new Error(`回调请求体超过 ${maxBodyBytes} 字节限制。`);
        err.code = 'PAYLOAD_TOO_LARGE';
        err.httpStatus = 413;
        return finish(err);
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        const err = new Error('回调请求体不能为空。');
        err.code = 'INVALID_JSON';
        err.httpStatus = 400;
        return finish(err);
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (_) {
        const err = new Error('回调请求体不是有效的 JSON。');
        err.code = 'INVALID_JSON';
        err.httpStatus = 400;
        return finish(err);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        const err = new Error('回调请求体必须是 JSON 对象。');
        err.code = 'INVALID_ARGUMENT';
        err.httpStatus = 400;
        return finish(err);
      }
      finish(null, parsed);
    };

    const onError = err => finish(err);
    const onAborted = () => {
      const err = new Error('回调连接已中断。');
      err.code = 'REQUEST_ABORTED';
      err.httpStatus = 400;
      finish(err);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function createMikaCallbackIngress({
  onCallback,
  networkInterfaces,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  createServer = http.createServer,
} = {}) {
  if (onCallback !== undefined && typeof onCallback !== 'function') {
    throw new TypeError('onCallback 必须是函数。');
  }
  const callbackHandler = typeof onCallback === 'function'
    ? onCallback
    : () => ({ ok: true, accepted: true });
  const effectiveMaxBodyBytes = Number.isInteger(maxBodyBytes) && maxBodyBytes > 0
    ? maxBodyBytes
    : DEFAULT_MAX_BODY_BYTES;
  const effectiveRequestTimeoutMs = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
    ? Math.floor(requestTimeoutMs)
    : DEFAULT_REQUEST_TIMEOUT_MS;

  let server = null;
  let currentHost = null;
  let currentPort = null;
  let activeToken = null;
  let activeTokenDigest = null;
  const activeSockets = new Set();
  let transitionQueue = Promise.resolve();

  function enqueue(fn) {
    const next = transitionQueue.then(fn, fn);
    transitionQueue = next.catch(() => {});
    return next;
  }

  function currentInterfaces() {
    if (typeof networkInterfaces === 'function') return networkInterfaces();
    if (networkInterfaces && typeof networkInterfaces === 'object') return networkInterfaces;
    return os.networkInterfaces();
  }

  function status() {
    const running = Boolean(server && server.listening && currentHost && currentPort);
    return {
      running,
      host: running ? currentHost : null,
      port: running ? currentPort : null,
      url: running ? `http://${currentHost}:${currentPort}${CALLBACK_PATH}` : null,
      hasToken: Boolean(activeToken),
    };
  }

  async function stopServerLocked() {
    const existing = server;
    server = null;
    currentHost = null;
    currentPort = null;
    activeToken = null;
    activeTokenDigest = null;

    if (!existing) return;
    for (const socket of activeSockets) {
      try { socket.destroy(); } catch (_) {}
    }
    activeSockets.clear();
    if (typeof existing.closeIdleConnections === 'function') {
      try { existing.closeIdleConnections(); } catch (_) {}
    }
    if (typeof existing.closeAllConnections === 'function') {
      try { existing.closeAllConnections(); } catch (_) {}
    }
    await new Promise(resolve => {
      try {
        existing.close(() => resolve());
      } catch (_) {
        resolve();
      }
    });
  }

  function handleRequest(req, res) {
    let pathname = '';
    if (typeof req.url !== 'string' || !req.url.startsWith('/') || req.url.startsWith('//')) {
      req.resume();
      return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: '未找到回调路径。' });
    }
    try {
      const parsedUrl = new URL(req.url, 'http://127.0.0.1');
      pathname = parsedUrl.pathname;
    } catch (_) {
      req.resume();
      return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: '未找到回调路径。' });
    }

    if (req.method !== 'POST' || pathname !== CALLBACK_PATH) {
      req.resume();
      return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: '未找到回调路径。' });
    }

    if (!verifyBearerToken(req.headers.authorization, activeTokenDigest)) {
      req.resume();
      return sendJson(res, 401, { ok: false, code: 'UNAUTHENTICATED', message: '回调令牌缺失或无效。' });
    }

    const boundHost = currentHost;
    const boundPort = currentPort;

    Promise.resolve()
      .then(() => readJsonBody(req, {
        maxBodyBytes: effectiveMaxBodyBytes,
        requestTimeoutMs: effectiveRequestTimeoutMs,
      }))
      .then(async payload => {
        const result = await callbackHandler(payload, {
          host: boundHost,
          port: boundPort,
          remoteAddress: req.socket?.remoteAddress || null,
        });
        const responseBody = result && typeof result === 'object' && !Array.isArray(result)
          ? result
          : { ok: true, accepted: true };
        sendJson(res, 200, responseBody);
      })
      .catch(err => {
        if (res.headersSent || res.writableEnded) {
          if (err?.code === 'REQUEST_TIMEOUT' || err?.code === 'PAYLOAD_TOO_LARGE') {
            try { req.socket?.destroy(); } catch (_) {}
          }
          return;
        }
        const code = typeof err?.code === 'string' ? err.code : 'CALLBACK_ERROR';
        let httpStatus = Number.isInteger(err?.httpStatus) ? err.httpStatus : 500;
        if (!Number.isInteger(err?.httpStatus)) {
          if (code === 'INVALID_ARGUMENT' || code === 'INVALID_JSON' || code.startsWith('MIKA_INVALID_')) {
            httpStatus = 400;
          }
        }
        const shouldClose = httpStatus === 413 || httpStatus === 408;
        sendJson(
          res,
          httpStatus,
          { ok: false, code, message: String(err?.message || code) },
          shouldClose ? { connection: 'close' } : {}
        );
        if (httpStatus === 408) {
          res.once('finish', () => {
            try { req.socket?.destroy(); } catch (_) {}
          });
        } else if (httpStatus === 413) {
          res.once('finish', () => {
            try { req.socket?.end(); } catch (_) {}
            const destroyTimer = setTimeout(() => {
              try { req.socket?.destroy(); } catch (_) {}
            }, 150);
            if (typeof destroyTimer.unref === 'function') destroyTimer.unref();
          });
        }
      });
  }

  async function startServerLocked(bindHost) {
    // Hard invariant: never bind 0.0.0.0, loopback, link-local, or public IP.
    if (!isPrivateOrTailscaleIpv4(bindHost)) {
      throw Object.assign(new Error(`拒绝绑定非私网地址：${bindHost}`), { code: 'INVALID_BIND_HOST' });
    }
    const nextToken = 'obmcb_' + crypto.randomBytes(32).toString('base64url');
    const nextDigest = crypto.createHash('sha256').update(nextToken).digest();

    const nextServer = createServer((req, res) => handleRequest(req, res));
    const hardTimeoutGraceMs = Math.min(1000, Math.max(100, Math.floor(effectiveRequestTimeoutMs * 0.25)));
    const hardSocketTimeoutMs = effectiveRequestTimeoutMs + hardTimeoutGraceMs;
    nextServer.requestTimeout = hardSocketTimeoutMs;
    nextServer.headersTimeout = Math.min(effectiveRequestTimeoutMs, 60000);
    nextServer.keepAliveTimeout = Math.min(effectiveRequestTimeoutMs, 5000);
    nextServer.on('connection', socket => {
      activeSockets.add(socket);
      socket.setTimeout(hardSocketTimeoutMs, () => {
        try { socket.destroy(); } catch (_) {}
      });
      socket.on('close', () => {
        activeSockets.delete(socket);
      });
    });

    await new Promise((resolve, reject) => {
      const onError = err => {
        nextServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        nextServer.off('error', onError);
        resolve();
      };
      nextServer.once('error', onError);
      nextServer.once('listening', onListening);
      nextServer.listen(0, bindHost);
    });

    const addressInfo = nextServer.address();
    const port = addressInfo && typeof addressInfo === 'object' ? addressInfo.port : null;
    if (!Number.isInteger(port) || port <= 0) {
      await new Promise(resolve => nextServer.close(() => resolve()));
      throw Object.assign(new Error('回调监听端口分配失败。'), { code: 'INGRESS_BIND_FAILED' });
    }

    server = nextServer;
    currentHost = bindHost;
    currentPort = port;
    activeToken = nextToken;
    activeTokenDigest = nextDigest;
  }

  function ensureForTarget(targetUrl) {
    return enqueue(async () => {
      const bindHost = selectLocalCallbackAddress(targetUrl, currentInterfaces());
      if (!bindHost || !isPrivateOrTailscaleIpv4(bindHost)) {
        return { ok: false, skipped: true, reason: 'no_matching_private_interface' };
      }

      if (server && server.listening && currentHost === bindHost && currentPort && activeToken) {
        return {
          ok: true,
          host: currentHost,
          port: currentPort,
          url: `http://${currentHost}:${currentPort}${CALLBACK_PATH}`,
          token: activeToken,
        };
      }

      if (server) {
        await stopServerLocked();
      }
      await startServerLocked(bindHost);

      return {
        ok: true,
        host: currentHost,
        port: currentPort,
        url: `http://${currentHost}:${currentPort}${CALLBACK_PATH}`,
        token: activeToken,
      };
    });
  }

  function close() {
    return enqueue(async () => {
      await stopServerLocked();
      return { ok: true };
    });
  }

  return {
    ensureForTarget,
    status,
    close,
  };
}

module.exports = {
  CALLBACK_PATH,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  parseIpv4,
  isRfc1918Ipv4,
  isTailscaleCgnatIpv4,
  isPrivateOrTailscaleIpv4,
  selectLocalCallbackAddress,
  createMikaCallbackIngress,
};
