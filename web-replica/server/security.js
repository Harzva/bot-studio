'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const TICKET_TTL_MS = 15 * 1000;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_COOKIE_NAME = 'bs_session';

function safeTimingEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(cookieHeader) {
  const map = new Map();
  if (typeof cookieHeader !== 'string' || !cookieHeader) return map;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      map.set(key, decodeURIComponent(val));
    } catch (_) {
      map.set(key, val);
    }
  }
  return map;
}

function writePrivateFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${crypto.randomBytes(8).toString('hex')}`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch (_) {}
}

class SecurityManager {
  constructor(options = {}) {
    this.host = String(options.host || '127.0.0.1').trim() || '127.0.0.1';
    this.port = Number.isInteger(options.port) ? options.port : 3182;
    this.stateDir = path.resolve(options.stateDir);
    this.dataDir = options.dataDir ? path.resolve(options.dataDir) : '';
    this.profileHash = String(options.profileHash || '');
    this.ticketTtlMs = Number.isInteger(options.ticketTtlMs) && options.ticketTtlMs > 0
      ? options.ticketTtlMs
      : TICKET_TTL_MS;

    this.secretFile = path.join(this.stateDir, 'web-secret.json');
    this.launchUrlFile = path.join(this.stateDir, 'web-launch-url');
    this.secret = this._loadOrCreateSecret();
    this.tickets = new Map(); // ticket -> { expiresAt, createdAt }
    this.sessions = new Map(); // sessionId -> { id, csrfToken, createdAt, expiresAt }
  }

  _loadOrCreateSecret() {
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    try {
      const stat = fs.lstatSync(this.secretFile);
      if (stat.isFile() && !stat.isSymbolicLink()) {
        const parsed = JSON.parse(fs.readFileSync(this.secretFile, 'utf8'));
        if (parsed && typeof parsed.secret === 'string' && /^[a-f0-9]{64}$/i.test(parsed.secret)) {
          return parsed.secret;
        }
      }
    } catch (_) {}
    return crypto.randomBytes(32).toString('hex');
  }

  setBoundEndpoint({ host, port, profileHash, dataDir } = {}) {
    if (host) this.host = String(host);
    if (Number.isInteger(port) && port > 0) this.port = port;
    if (profileHash) this.profileHash = String(profileHash);
    if (dataDir) this.dataDir = path.resolve(dataDir);
    this.persistStateFiles();
  }

  persistStateFiles() {
    const payload = {
      secret: this.secret,
      port: this.port,
      host: this.host,
      pid: process.pid,
      profileHash: this.profileHash,
      dataDir: this.dataDir,
      updatedAt: Date.now(),
    };
    writePrivateFileAtomic(this.secretFile, JSON.stringify(payload, null, 2) + '\n');
    const baseUrl = `http://${this.host}:${this.port}`;
    writePrivateFileAtomic(this.launchUrlFile, `${baseUrl}/#secret=${this.secret}\n`);
  }

  getAllowedHosts() {
    const hosts = new Set([
      `127.0.0.1:${this.port}`,
      `localhost:${this.port}`,
      `${this.host.toLowerCase()}:${this.port}`,
    ]);
    if (this.port === 80) {
      hosts.add('127.0.0.1');
      hosts.add('localhost');
      hosts.add(this.host.toLowerCase());
    }
    return hosts;
  }

  getAllowedOrigins() {
    const origins = new Set([
      `http://127.0.0.1:${this.port}`,
      `http://localhost:${this.port}`,
      `http://${this.host.toLowerCase()}:${this.port}`,
    ]);
    if (this.port === 80) {
      origins.add('http://127.0.0.1');
      origins.add('http://localhost');
      origins.add(`http://${this.host.toLowerCase()}`);
    }
    return origins;
  }

  validateHostHeader(req) {
    const rawHost = req.headers.host;
    if (typeof rawHost !== 'string' || !rawHost.trim()) return false;
    const normalized = rawHost.trim().toLowerCase();
    return this.getAllowedHosts().has(normalized);
  }

  applySecurityHeaders(res, { isSlotFrame = false } = {}) {
    if (res.headersSent) return;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!isSlotFrame) {
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    }
  }

  sendJson(res, statusCode, payload, extraHeaders = {}) {
    if (res.headersSent || res.writableEnded) return;
    this.applySecurityHeaders(res, { isSlotFrame: Boolean(res._isSlotFrame) });
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    });
    res.end(JSON.stringify(payload));
  }

  sendError(res, statusCode, code, message) {
    this.sendJson(res, statusCode, { ok: false, code, message });
  }

  _pruneExpired() {
    const now = Date.now();
    for (const [k, v] of this.tickets.entries()) {
      if (!v || v.expiresAt <= now) this.tickets.delete(k);
    }
    for (const [k, v] of this.sessions.entries()) {
      if (!v || v.expiresAt <= now) this.sessions.delete(k);
    }
  }

  _extractBearer(req) {
    const auth = req.headers.authorization;
    if (typeof auth !== 'string') return null;
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    return m ? m[1].trim() : null;
  }

  _isBearerValid(req) {
    const token = this._extractBearer(req);
    if (token === null) return { provided: false, valid: false };
    return { provided: true, valid: safeTimingEqual(token, this.secret) };
  }

  mintTicket() {
    this._pruneExpired();
    const ticket = crypto.randomBytes(24).toString('base64url');
    const now = Date.now();
    const expiresAt = now + this.ticketTtlMs;
    this.tickets.set(ticket, { createdAt: now, expiresAt });
    const url = `http://${this.host}:${this.port}/auth/bootstrap?ticket=${encodeURIComponent(ticket)}`;
    return { ok: true, ticket, expiresAt, url };
  }

  consumeTicket(ticket) {
    if (typeof ticket !== 'string' || !ticket) return false;
    // Atomic single-use deletion BEFORE expiry check
    const entry = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!entry) return false;
    return entry.expiresAt > Date.now();
  }

  createSession() {
    this._pruneExpired();
    const id = crypto.randomBytes(24).toString('base64url');
    const csrfToken = crypto.randomBytes(24).toString('base64url');
    const now = Date.now();
    const session = {
      id,
      csrfToken,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    };
    this.sessions.set(id, session);
    return session;
  }

  _getCookieSession(req) {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies.get(SESSION_COOKIE_NAME);
    if (!sid) return null;
    const session = this.sessions.get(sid);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(sid);
      return null;
    }
    return session;
  }

  _sessionCookieHeader(sessionId) {
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=Lax; Path=/`;
  }

  handleAuthTicket(req, res) {
    // Bearer auth ONLY; strictly reject Cookie auth!
    const bearer = this._isBearerValid(req);
    if (!bearer.provided || !bearer.valid) {
      return this.sendError(res, 401, 'BEARER_REQUIRED', 'Authorization: Bearer <secret> is required for /auth/ticket.');
    }
    const result = this.mintTicket();
    return this.sendJson(res, 200, result);
  }

  handleAuthBootstrapGet(req, res, url) {
    const ticket = url.searchParams.get('ticket');
    if (ticket !== null) {
      if (!this.consumeTicket(ticket)) {
        return this.sendError(res, 401, 'INVALID_TICKET', 'Bootstrap ticket is invalid, expired, or already used.');
      }
      const session = this.createSession();
      this.applySecurityHeaders(res);
      res.writeHead(302, {
        Location: '/',
        'Set-Cookie': this._sessionCookieHeader(session.id),
      });
      res.end();
      return;
    }

    const existing = this._getCookieSession(req);
    return this.sendJson(res, 200, {
      ok: true,
      bootstrapped: Boolean(existing),
      authRequired: true,
    });
  }

  handleAuthBootstrapPost(req, res) {
    const secFetchSite = typeof req.headers['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].trim().toLowerCase()
      : null;
    const originHeader = typeof req.headers.origin === 'string'
      ? req.headers.origin.trim().toLowerCase()
      : null;
    if (originHeader && !this.getAllowedOrigins().has(originHeader)) {
      return this.sendError(res, 403, 'ORIGIN_FORBIDDEN', 'Cross-origin request rejected.');
    }
    if (secFetchSite && (secFetchSite === 'cross-site' || secFetchSite === 'same-site')) {
      return this.sendError(res, 403, 'CSRF_FORBIDDEN', 'Cross-site request rejected.');
    }
    const bearer = this._isBearerValid(req);
    if (!bearer.provided || !bearer.valid) {
      return this.sendError(res, 401, 'UNAUTHENTICATED', 'Valid Bearer secret is required.');
    }
    const session = this.createSession();
    return this.sendJson(
      res,
      200,
      { ok: true, csrfToken: session.csrfToken },
      { 'Set-Cookie': this._sessionCookieHeader(session.id) }
    );
  }

  authenticateRequest(req, url, { allowTicketQuery = false, isMutating = false } = {}) {
    const secFetchSite = typeof req.headers['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].trim().toLowerCase()
      : null;
    const originHeader = typeof req.headers.origin === 'string'
      ? req.headers.origin.trim().toLowerCase()
      : null;

    // 1. Bearer token authentication (CLI / programmatic clients)
    const bearer = this._isBearerValid(req);
    if (bearer.provided) {
      if (!bearer.valid) {
        return { ok: false, status: 401, code: 'UNAUTHENTICATED', message: 'Invalid Bearer token.' };
      }
      if (originHeader && !this.getAllowedOrigins().has(originHeader)) {
        return { ok: false, status: 403, code: 'ORIGIN_FORBIDDEN', message: 'Cross-origin request rejected.' };
      }
      if (secFetchSite && (secFetchSite === 'cross-site' || secFetchSite === 'same-site')) {
        return { ok: false, status: 403, code: 'CSRF_FORBIDDEN', message: 'Cross-site request rejected.' };
      }
      return { ok: true, kind: 'bearer', csrfToken: null };
    }

    // 2. Optional single-use ?ticket= authentication (SSE & L3 frame)
    if (allowTicketQuery && url && url.searchParams.has('ticket')) {
      const ticket = url.searchParams.get('ticket');
      if (!this.consumeTicket(ticket)) {
        return { ok: false, status: 401, code: 'INVALID_TICKET', message: 'Ticket is invalid, expired, or already used.' };
      }
      return { ok: true, kind: 'ticket', csrfToken: null };
    }

    // 3. Session Cookie authentication (Browser)
    const session = this._getCookieSession(req);
    if (!session) {
      return { ok: false, status: 401, code: 'UNAUTHENTICATED', message: 'Authentication required.' };
    }

    if (secFetchSite) {
      if (isMutating) {
        if (secFetchSite !== 'same-origin') {
          return { ok: false, status: 403, code: 'CSRF_FORBIDDEN', message: 'Sec-Fetch-Site must be same-origin.' };
        }
      } else if (secFetchSite === 'cross-site' || secFetchSite === 'same-site') {
        return { ok: false, status: 403, code: 'CSRF_FORBIDDEN', message: 'Cross-site or same-site request rejected.' };
      }
    }

    if (isMutating) {
      if (!originHeader || !this.getAllowedOrigins().has(originHeader)) {
        return { ok: false, status: 403, code: 'ORIGIN_FORBIDDEN', message: 'Valid same-origin Origin header required.' };
      }
      const csrfHeader = req.headers['x-bs-csrf'];
      if (typeof csrfHeader !== 'string' || !safeTimingEqual(csrfHeader.trim(), session.csrfToken)) {
        return { ok: false, status: 403, code: 'CSRF_FORBIDDEN', message: 'Missing or invalid X-BS-CSRF header.' };
      }
    }

    return {
      ok: true,
      kind: 'cookie',
      sessionId: session.id,
      csrfToken: session.csrfToken,
    };
  }
}

module.exports = {
  SecurityManager,
  SESSION_COOKIE_NAME,
  TICKET_TTL_MS,
  safeTimingEqual,
};
