'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { DatabaseSync } = require('node:sqlite');
const { createHash, randomBytes, randomUUID, timingSafeEqual, createCipheriv, createDecipheriv } = require('node:crypto');
const { createGithubProvider } = require('./platform-account-github-provider');
const { createOidcPlatformAuth } = require('./platform-account-oidc');
const { validateRecordId, validateRecord } = require('./platform-sync-schema');
const { createWechatPlatformAuth, createWechatExchange } = require('./wechat-platform-auth');
const { shareId } = require('./hosted-share-store');
const { PROFILE_SHARE_MAX_BYTES, createProfileShareStore, serveProfileShareLanding } = require('./profile-share-server');
const { TRANSCRIPT_SHARE_MAX_BYTES, createTranscriptShareStore, serveTranscriptShareLanding } = require('./transcript-share-server');
const { createGuestRoomStore } = require('./guest-room-store');
const { createGuestRoomHttp, hasGuestRoomRoute } = require('./guest-room-http');
const { publicBrand, publicBrandCss } = require('./bot-studio-public-brand');

const GITHUB_CLIENT_ID = 'Ov23likG0WBnfeG1dDT9'; // Public Device Flow client ID.
const GITHUB_DEVICE_URL = 'https://github.com/login/device';
const MAX_BODY = 320 * 1024;
const MAX_PAGE_BYTES = 2 * 1024 * 1024 - 4096;
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const FLOW_MS = 15 * 60 * 1000;
const RECOVERY_MS = 60 * 1000;
const MAX_FLOWS = 256;
const MAX_PROVIDER_REQUESTS = 16;
const REQUEST_MS = 25 * 1000;
const BODY_MS = 8 * 1000;
const LOOPBACKS = new Set(['127.0.0.1', '::1']);
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const newSecret = () => randomBytes(32).toString('base64url');
const hash = input => createHash('sha256').update(input).digest('hex');
const equalDigest = (a, b) => timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const isPlain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const owns = (object, key) => Object.hasOwn(object, key);

class HttpError extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    this.status = status;
    this.body = { error: code, ...extra };
  }
}
function fail(status, code, extra) { throw new HttpError(status, code, extra); }
function fields(body, allowed) {
  if (!isPlain(body) || Object.keys(body).length !== allowed.length || allowed.some(key => !owns(body, key))) {
    fail(400, 'invalid_body');
  }
}

function privatePath(filename, stat, type, mode) {
  const matches = type === 'directory' ? stat.isDirectory() : stat.isFile() && stat.nlink === 1;
  if (!matches || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== mode) {
    throw new Error(`Platform account requires an owned ${mode.toString(8)} ${type}: ${filename}`);
  }
}

function openDatabase(dataDir) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new Error('An absolute platform account data directory is required');
  const directory = path.resolve(dataDir);
  try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  privatePath(directory, fs.lstatSync(directory), 'directory', 0o700);
  const filename = path.join(directory, 'platform-account.sqlite');
  const flags = fs.constants.O_NOFOLLOW | fs.constants.O_RDWR | fs.constants.O_CREAT;
  const fd = fs.openSync(filename, flags, 0o600);
  try { privatePath(filename, fs.fstatSync(fd), 'file', 0o600); } finally { fs.closeSync(fd); }
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const sidecar = filename + suffix;
    const stat = fs.lstatSync(sidecar, { throwIfNoEntry: false });
    if (stat) privatePath(sidecar, stat, 'file', 0o600);
  }
  const db = new DatabaseSync(filename, { enableForeignKeyConstraints: true });
  try {
    db.exec('PRAGMA busy_timeout=2500; PRAGMA synchronous=FULL;');
    transaction(db, () => {
      const { user_version: version } = db.prepare('PRAGMA user_version').get();
      if (version === 2) return;
      if (version !== 0 && version !== 1) throw new Error('Unsupported platform account database version');
      if (version === 0) db.exec(`
        CREATE TABLE accounts (
          id TEXT PRIMARY KEY, display_name TEXT NOT NULL, login TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE identities (
          provider TEXT NOT NULL, subject TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES accounts(id),
          PRIMARY KEY (provider, subject)
        ) STRICT;
        CREATE TABLE devices (
          id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts(id), name TEXT NOT NULL,
          created_at INTEGER NOT NULL, revoked_at INTEGER
        ) STRICT;
        CREATE INDEX devices_owner ON devices(owner);
        CREATE TABLE sessions (
          digest TEXT PRIMARY KEY, device_id TEXT NOT NULL UNIQUE REFERENCES devices(id), expires_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE entities (
          owner TEXT NOT NULL REFERENCES accounts(id), kind TEXT NOT NULL, id TEXT NOT NULL,
          rev INTEGER NOT NULL, seq INTEGER NOT NULL, payload TEXT, tombstone INTEGER NOT NULL,
          origin_device_id TEXT NOT NULL REFERENCES devices(id), PRIMARY KEY (owner, kind, id)
        ) STRICT;
        CREATE TABLE changes (
          owner TEXT NOT NULL REFERENCES accounts(id), seq INTEGER NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
          rev INTEGER NOT NULL, payload TEXT, tombstone INTEGER NOT NULL,
          origin_device_id TEXT NOT NULL REFERENCES devices(id), PRIMARY KEY (owner, seq)
        ) STRICT;
        CREATE TABLE receipts (
          owner TEXT NOT NULL REFERENCES accounts(id), device_id TEXT NOT NULL REFERENCES devices(id),
          op_id TEXT NOT NULL, digest TEXT NOT NULL, status INTEGER NOT NULL, result TEXT NOT NULL,
          PRIMARY KEY (owner, device_id, op_id)
        ) STRICT;
      `);
      db.exec(`
        CREATE TABLE installations (
          owner TEXT NOT NULL REFERENCES accounts(id), installation_id TEXT NOT NULL, proof_digest TEXT NOT NULL,
          device_id TEXT NOT NULL UNIQUE REFERENCES devices(id), PRIMARY KEY (owner, installation_id)
        ) STRICT;
        PRAGMA user_version=2;
      `);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function transaction(db, run, mode = 'IMMEDIATE') {
  db.exec(`BEGIN ${mode}`);
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function canonical(value, depth = 0) {
  if (depth > 24) fail(400, 'invalid_record');
  if (Array.isArray(value)) return '[' + value.map(item => canonical(item, depth + 1)).join(',') + ']';
  if (isPlain(value)) return '{' + Object.keys(value).sort().map(
    key => JSON.stringify(key) + ':' + canonical(value[key], depth + 1)).join(',') + '}';
  if (typeof value === 'number' && !Number.isFinite(value)) fail(400, 'invalid_record');
  return JSON.stringify(value);
}

function decodeRecord(row) {
  if (!row) return null;
  return { seq: row.seq, kind: row.kind, id: row.id, rev: row.rev, payload: row.payload === null ? null : JSON.parse(row.payload),
    tombstone: row.tombstone === 1, originDeviceId: row.origin_device_id };
}

function asUInt(value, min, max) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(value)) fail(400, 'invalid_query');
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) fail(400, 'invalid_query');
  return number;
}

function readJson(req, maxBytes = MAX_BODY) {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '') ||
      req.headers['content-encoding'] !== undefined) fail(415, 'invalid_content_type');
  const length = req.headers['content-length'];
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > maxBytes)) fail(413, 'body_too_large');
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const done = (error, result) => {
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('close', onClose);
      req.removeListener('error', onClose);
      if (error) reject(error);
      else resolve(result);
    };
    const onClose = () => done(new HttpError(400, 'incomplete_body'));
    const timer = setTimeout(() => {
      req.pause();
      done(new HttpError(408, 'request_timeout'));
    }, BODY_MS);
    const onData = chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        req.pause();
        done(new HttpError(413, 'body_too_large'));
      } else chunks.push(chunk);
    };
    const onEnd = () => {
      try {
        const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
        done(null, json);
      } catch {
        done(new HttpError(400, 'invalid_json'));
      }
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onClose);
    req.on('close', onClose);
  });
}

function requireNoBody(req) {
  if (req.headers['transfer-encoding'] !== undefined ||
      (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) fail(400, 'invalid_body');
}

function respond(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", Connection: 'close' });
  res.end(body);
}

const accountPageCss = `
  ${publicBrandCss}
  :root{color-scheme:light dark;font:16px/1.6 system-ui,sans-serif;
    --account-canvas:#f7f8f4;--account-text:#1e2923;--account-muted:#4d5d53;
    --account-rule:#dce4db;--account-button:#28573c;--account-button-text:#fff}
  @media(prefers-color-scheme:dark){
    :root{--account-canvas:#181f1a;--account-text:#edf3eb;--account-muted:#b8c7bb;
      --account-rule:#38443b;--account-button:#c4dfa9;--account-button-text:#193f2a}
  }
  body{margin:0;background:var(--account-canvas);color:var(--account-text)}
  .account-page{box-sizing:border-box;max-width:31rem;margin:auto;padding:1.2rem clamp(1.1rem,5.5vw,2rem) 2.5rem}
  .account-page-header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;
    gap:.5rem 1rem;padding-bottom:1rem;border-bottom:1px solid var(--account-rule)}
  .account-channel{color:var(--account-muted);font-size:.8125rem}
  .account-content{padding-top:clamp(1.55rem,8vw,3rem)}
  .account-result{display:grid;place-items:center;width:2rem;height:2rem;margin-bottom:.75rem;
    border-radius:.55rem;background:var(--bs-public-stamp);color:var(--bs-public-ink);
    font-weight:750;font-size:1.05rem;line-height:1}
  .account-result[data-result="attention"]{background:transparent;color:var(--account-muted);
    box-shadow:inset 0 0 0 1px var(--account-rule)}
  h1{margin:0 0 .55rem;font-size:clamp(1.6rem,6vw,2.2rem);line-height:1.22;overflow-wrap:anywhere}
  p{margin:0}
  .account-intro,.account-help{color:var(--account-muted);overflow-wrap:anywhere}
  .account-pair{display:grid;gap:.15rem;margin:1.45rem 0 0;padding:.9rem 1rem;border-inline-start:3px solid var(--bs-public-accent);
    border-radius:0 .5rem .5rem 0;background:var(--bs-public-stamp);color:var(--bs-public-ink)}
  .account-pair span{font-size:.8125rem}
  .account-pair strong{font-size:1.55rem;font-variant-numeric:tabular-nums;letter-spacing:.17em;line-height:1.45;overflow-wrap:anywhere}
  .account-actions{margin-top:1.5rem}
  .account-actions button{box-sizing:border-box;min-height:2.75rem;max-width:100%;
    padding:.55rem .95rem;border:0;border-radius:.45rem;background:var(--account-button);
    color:var(--account-button-text);font:600 .9375rem/1.45 system-ui,sans-serif;cursor:pointer}
  .account-actions button:hover{filter:brightness(.93)}
  .account-actions button:focus-visible{outline:2px solid var(--bs-public-accent);outline-offset:3px}
  .account-help{margin-top:1.2rem;font-size:.875rem}
`;
const accountBrowserHeaders = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
});
const wechatBrowserHeaders = Object.freeze({
  ...accountBrowserHeaders,
  'Content-Security-Policy': accountBrowserHeaders['Content-Security-Policy'] + "; form-action 'self'",
});
const escapeAccountHtml = text => String(text).replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);
const acceptsAccountPage = req => /(?:^|,)\s*text\/html\s*(?:[;,]|$)/i.test(req.headers.accept || '');

function sendAccountPage(res, status, headers, { channel, title, intro, label, form = '', help, outcome,
  referrerPolicy = 'no-referrer' }) {
  if (res.destroyed || res.writableEnded) return;
  const sign = outcome === 'success' ? '<span class="account-result" aria-hidden="true">✓</span>'
    : outcome === 'attention' ? '<span class="account-result" data-result="attention" aria-hidden="true">!</span>' : '';
  const pair = label ? `<p class="account-pair"><span>配对标记</span><strong>${escapeAccountHtml(label)}</strong></p>` : '';
  const note = help ? `<p class="account-help">${escapeAccountHtml(help)}</p>` : '';
  const body = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeAccountHtml(title)} · Bot Studio</title><style>${accountPageCss}</style></head>
<body><main class="account-page" aria-labelledby="account-title">
<header class="account-page-header">${publicBrand}<span class="account-channel">${escapeAccountHtml(channel)}</span></header>
<section class="account-content">${sign}<h1 id="account-title">${escapeAccountHtml(title)}</h1>
<p class="account-intro">${escapeAccountHtml(intro)}</p>${pair}${form}${note}</section>
</main></body></html>`;
  res.writeHead(status, { ...headers, 'Referrer-Policy': referrerPolicy,
    'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

// Provider calls use a real deadline and honor explicit cancellation even if an injected transport
// ignores its AbortSignal. Account writes still check the flow deadline immediately before minting.
async function withAbort(signal, run) {
  if (signal.aborted) throw signal.reason;
  let onAbort;
  try {
    const interrupted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([Promise.resolve().then(() => run(signal)), interrupted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function createPlatformAccountServer({ directory, dataDir = directory, host = '127.0.0.1', port = 0, tls,
  githubClientId = GITHUB_CLIENT_ID, provider: injectedProvider, githubProvider = injectedProvider, githubFetch, now = Date.now,
  wechat, casdoor, trustedProxy = false, rateLimits = {}, profileSharing = false, transcriptSharing = false,
  guestRooms = false, guestRoomGames = false } = {}) {
  if (typeof host !== 'string' || !Number.isInteger(port) || port < 0 || port > 65535 ||
      (!LOOPBACKS.has(host) && !tls?.key) || (tls && (!tls.key || !tls.cert))) {
    throw new Error('Platform account must bind to loopback or have an explicit TLS certificate and key');
  }
  if (typeof profileSharing !== 'boolean') throw new Error('Invalid profile sharing switch');
  if (typeof transcriptSharing !== 'boolean') throw new Error('Invalid transcript sharing switch');
  if (typeof guestRooms !== 'boolean') throw new Error('Invalid guest rooms switch');
  if (typeof guestRoomGames !== 'boolean' || (guestRoomGames && !guestRooms)) throw new Error('Invalid room games switch');
  // These are process-wide guardrails when a reverse proxy connects via loopback.
  // Per-visitor throttling must happen at a separately configured trusted proxy.
  // HTTP inputs and forwarded client headers never configure these values.
  const defaults = {
    httpRequests: 2400,
    wechatStart: 12, wechatPoll: 360, wechatCancel: 12, wechatBrowser: 90,
    casdoorStart: 12, casdoorPoll: 360, casdoorCancel: 12, casdoorBrowser: 90,
    githubStart: 12, githubStartGlobal: 120, githubPoll: 360,
  };
  if (!isPlain(rateLimits) || Reflect.ownKeys(rateLimits).some(key => typeof key !== 'string' || !owns(defaults, key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(rateLimits, key), 'value')) ||
      Object.values(rateLimits).some(value => !Number.isSafeInteger(value) || value < 1 || value > 12000)) throw new Error('Invalid platform account rate limits');
  const limits = Object.freeze({ ...defaults, ...rateLimits });
  const provider = githubProvider || createGithubProvider({ clientId: githubClientId, localAccount: true,
    ...(githubFetch ? { fetchImpl: githubFetch } : {}), timeoutMs: 10000 });
  const db = openDatabase(dataDir);
  db.exec('CREATE TABLE IF NOT EXISTS wechat_recovery (flow_id TEXT PRIMARY KEY, proof_digest TEXT NOT NULL, payload BLOB NOT NULL, expires_at INTEGER NOT NULL) STRICT');
  db.exec('CREATE TABLE IF NOT EXISTS oidc_recovery (flow_id TEXT PRIMARY KEY, proof_digest TEXT NOT NULL, payload BLOB NOT NULL, expires_at INTEGER NOT NULL) STRICT');
  db.prepare('DELETE FROM wechat_recovery WHERE expires_at <= ?').run(now());
  db.prepare('DELETE FROM oidc_recovery WHERE expires_at <= ?').run(now());
  const hostedShares = [
    { kind: 'profile', enabled: profileSharing, base: '/v1/profile/shares', documentKey: 'profilePackage', bytes: PROFILE_SHARE_MAX_BYTES, open: createProfileShareStore },
    { kind: 'transcript', enabled: transcriptSharing, base: '/v1/transcript/shares', documentKey: 'transcript', bytes: TRANSCRIPT_SHARE_MAX_BYTES, open: createTranscriptShareStore },
  ];
  let roomStore, roomBots, roomGames;
  try {
    const hasShareTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ? AND type = 'table'");
    for (const share of hostedShares) {
      if (share.enabled || hasShareTable.get(share.kind + '_shares')) {
        share.store = share.open(db, { now, fail });
        transaction(db, () => share.store.sweep());
      }
    }
    if (guestRooms) {
      roomStore = createGuestRoomStore(db, { now, fail });
      roomBots = require('./guest-room-bots').createGuestRoomBotStore(db, { rooms: roomStore, now, fail });
      if (guestRoomGames) {
        const { createGuestRoomCardGame } = require('./guest-room-card-game');
        roomGames = createGuestRoomCardGame(db, { rooms: roomStore, bots: roomBots, fail });
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
  let shareUploads = 0;
  const flows = new Map();
  const rates = new Map();
  let closed = false;
  const roomHttp = roomStore && createGuestRoomHttp({ store: roomStore, bots: roomBots, games: roomGames, readJson, respond, fail, requireSession, charge, now,
    assertOpen: () => { if (closed) fail(503, 'unavailable'); } });
  const providerRequests = new Set();
  let wechatAuth, casdoorAuth, publicOrigin, publicPrefix = '';

  function charge(key, maximum) {
    const timestamp = now();
    let rate = rates.get(key);
    if (!rate || rate.until <= timestamp) {
      if (!rate && rates.size >= 4096) {
        for (const [item, count] of rates) if (count.until <= timestamp) rates.delete(item);
        if (rates.size >= 4096) fail(429, 'rate_limited');
      }
      rate = { until: timestamp + 60000, count: 0 };
      rates.set(key, rate);
    }
    if (rate.count >= maximum) fail(429, 'rate_limited', { retryAfterMs: Math.max(1, rate.until - timestamp) });
    rate.count++;
  }

  function finish(flow, status) {
    flow.status = status;
    flow.keepUntil = now() + RECOVERY_MS;
    flow.code = null;
    if (status !== 'authorized') flow.controller.abort();
  }
  function sweep() {
    const timestamp = now();
    db.prepare('DELETE FROM wechat_recovery WHERE expires_at <= ?').run(timestamp);
    db.prepare('DELETE FROM oidc_recovery WHERE expires_at <= ?').run(timestamp);
    for (const [id, flow] of flows) {
      if (flow.status === 'pending' && flow.expiresAt <= timestamp) finish(flow, 'expired');
      if (flow.keepUntil !== undefined && flow.keepUntil <= timestamp) flows.delete(id);
    }
  }

  async function providerRequest(signal, run) {
    if (providerRequests.size >= MAX_PROVIDER_REQUESTS) fail(429, 'rate_limited', { retryAfterMs: 1000 });
    const request = new AbortController();
    providerRequests.add(request);
    const deadline = performance.now() + REQUEST_MS;
    try {
      return await withAbort(AbortSignal.any([signal, request.signal, AbortSignal.timeout(REQUEST_MS)]), async bounded => {
        const result = await run(bounded, deadline);
        if (performance.now() >= deadline) throw new Error('Provider deadline elapsed');
        return result;
      });
    } finally {
      providerRequests.delete(request);
    }
  }

  function session(digest) {
    return db.prepare(`SELECT a.id AS owner, a.display_name, a.login, (SELECT provider FROM identities WHERE account_id = a.id LIMIT 1) AS provider, d.id AS device_id, d.name, d.created_at
      FROM sessions s JOIN devices d ON s.device_id = d.id JOIN accounts a ON d.owner = a.id
      WHERE s.digest = ? AND s.expires_at > ? AND d.revoked_at IS NULL`).get(digest, now());
  }

  function project(row) {
    return { account: { id: row.owner, displayName: row.display_name, provider: row.provider || 'github', login: row.login },
      device: { id: row.device_id, name: row.name, createdAt: row.created_at } };
  }

  function mint(subject, displayName, login, flow, stillValid, identityProvider = 'github', onIssued = () => {}) {
    return transaction(db, () => {
      // BEGIN IMMEDIATE can wait on another process. Recheck after acquiring the lock.
      if (!stillValid()) return null;
      const { name, enrollment } = flow;
      let owner = db.prepare('SELECT account_id FROM identities WHERE provider = ? AND subject = ?').get(identityProvider, subject)?.account_id;
      if (!owner) {
        owner = randomUUID();
        db.prepare('INSERT INTO accounts(id, display_name, login) VALUES (?, ?, ?)').run(owner, displayName, login);
        db.prepare('INSERT INTO identities(provider, subject, account_id) VALUES (?, ?, ?)').run(identityProvider, subject, owner);
      }
      const enrolled = enrollment ? db.prepare(`SELECT i.device_id, i.proof_digest, d.created_at
        FROM installations i JOIN devices d ON d.id = i.device_id AND d.owner = i.owner
        WHERE i.owner = ? AND i.installation_id = ?`).get(owner, enrollment.id) : null;
      if (enrolled && !equalDigest(enrolled.proof_digest, enrollment.digest)) return null;

      db.prepare('UPDATE accounts SET display_name = ?, login = ? WHERE id = ?').run(displayName, login, owner);
      const deviceId = enrolled?.device_id ?? randomUUID();
      const timestamp = now();
      const createdAt = enrolled?.created_at ?? timestamp;
      const token = newSecret();
      if (enrolled) {
        // The proof recognizes the installation only after a fresh GitHub
        // grant for this owner. A previous token is invalidated atomically.
        db.prepare('UPDATE devices SET name = ?, revoked_at = NULL WHERE owner = ? AND id = ?').run(name, owner, deviceId);
        db.prepare('DELETE FROM sessions WHERE device_id = ?').run(deviceId);
      } else {
        db.prepare('INSERT INTO devices(id, owner, name, created_at) VALUES (?, ?, ?, ?)').run(deviceId, owner, name, createdAt);
        if (enrollment) db.prepare('INSERT INTO installations(owner, installation_id, proof_digest, device_id) VALUES (?, ?, ?, ?)')
          .run(owner, enrollment.id, enrollment.digest, deviceId);
      }
      db.prepare('INSERT INTO sessions(digest, device_id, expires_at) VALUES (?, ?, ?)').run(hash(token), deviceId, timestamp + SESSION_MS);
      const result = { status: 'authorized', token, account: { id: owner, displayName, provider: identityProvider, login }, device: { id: deviceId, name, createdAt } };
      onIssued(result); return result;
    });
  }

  async function start(body, address) {
    const hasEnrollment = isPlain(body) && (owns(body, 'installationId') || owns(body, 'installationProof'));
    fields(body, hasEnrollment ? ['deviceName', 'installationId', 'installationProof'] : ['deviceName']);
    const { deviceName, installationId, installationProof } = body;
    if (hasEnrollment && (typeof installationId !== 'string' || !UUID.test(installationId) ||
        typeof installationProof !== 'string' || !TOKEN.test(installationProof))) fail(400, 'invalid_installation');
    const enrollment = hasEnrollment ? { id: installationId, digest: hash(installationProof) } : null;
    if (typeof deviceName !== 'string' || !deviceName.trim() || deviceName.length > 80 ||
        /[\p{Cc}\p{Cf}\p{Cs}]/u.test(deviceName)) fail(400, 'invalid_device_name');
    charge('start:' + address, limits.githubStart);
    charge('global:start', limits.githubStartGlobal);
    if (flows.size + providerRequests.size >= MAX_FLOWS) fail(429, 'rate_limited', { retryAfterMs: 1000 });
    const controller = new AbortController();
    const requested = now();
    let device;
    try {
      device = await providerRequest(controller.signal, signal => provider.beginDevice({ signal }));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      fail(502, 'provider_unavailable');
    }
    if (closed) fail(503, 'unavailable');
    if (typeof device?.deviceCode !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(device.deviceCode) ||
        typeof device.userCode !== 'string' || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(device.userCode) ||
        device.verificationUri !== GITHUB_DEVICE_URL || device.userCode.includes(device.deviceCode) ||
        !Number.isInteger(device.expiresIn) || device.expiresIn < 1 || !Number.isInteger(device.interval) || device.interval < 1 ||
        device.interval > 3600) fail(502, 'provider_unavailable');
    const flowId = randomUUID();
    const flowProof = newSecret();
    const expiresAt = requested + Math.min(FLOW_MS, device.expiresIn * 1000);
    const intervalMs = device.interval * 1000;
    if (expiresAt <= now()) fail(502, 'provider_unavailable');
    flows.set(flowId, { proofDigest: hash(flowProof), controller, code: device.deviceCode, status: 'pending',
      name: deviceName.trim(), enrollment, expiresAt, intervalMs, nextPollAt: now() + intervalMs });
    return { flowId, flowProof, userCode: device.userCode, verificationUri: GITHUB_DEVICE_URL, expiresAt, intervalMs };
  }

  function proofFlow(body) {
    fields(body, ['flowId', 'flowProof']);
    if (typeof body.flowId !== 'string' || !UUID.test(body.flowId) || typeof body.flowProof !== 'string' ||
        !TOKEN.test(body.flowProof)) fail(400, 'invalid_flow_proof');
    const flow = flows.get(body.flowId);
    if (!flow || !equalDigest(flow.proofDigest, hash(body.flowProof))) fail(404, 'unknown_flow');
    return flow;
  }

  function flowResponse(flow) {
    if (flow.status === 'authorized') {
      if (flow.keepUntil > now() && session(hash(flow.result.token))) return flow.result;
      flow.result = null;
      finish(flow, 'expired');
    }
    return { status: flow.status, ...(flow.status === 'pending' ? { retryAfterMs: Math.max(1, flow.nextPollAt - now()) } : {}) };
  }

  function canMint(flow, signal, deadline) {
    if (closed || flow.status !== 'pending') return false;
    if (flow.expiresAt <= now()) finish(flow, 'expired');
    else if (performance.now() >= deadline) finish(flow, 'denied');
    return flow.status === 'pending' && !signal.aborted;
  }

  async function exchange(flow) {
    const requested = now();
    const code = flow.code;
    try {
      return await providerRequest(flow.controller.signal, async (signal, deadline) => {
        const reply = await provider.pollDevice({ deviceCode: code, signal });
        if (!canMint(flow, signal, deadline)) return;
        if (reply?.status === 'pending' || reply?.status === 'slow_down') {
          if (reply.status === 'slow_down') {
            flow.intervalMs = Math.max(flow.intervalMs + 5000, Number.isSafeInteger(reply.interval) ? reply.interval * 1000 : 0);
          }
          flow.nextPollAt = now() + flow.intervalMs;
          return;
        }
        if (reply?.status === 'denied' || reply?.status === 'expired') {
          finish(flow, reply.status);
          return;
        }
        if (reply?.status !== 'authorized' || reply.tokenType !== 'bearer' || !Array.isArray(reply.scopes) ||
            reply.scopes.length !== 1 || reply.scopes[0] !== 'read:user' || typeof reply.accessToken !== 'string' ||
            !/^[A-Za-z0-9_.-]{1,4096}$/.test(reply.accessToken) ||
            !(reply.expiresIn === null || (Number.isSafeInteger(reply.expiresIn) && reply.expiresIn > 0 && reply.expiresIn <= 315360000))) {
          finish(flow, 'denied');
          return;
        }
        const profile = await provider.identify({ accessToken: reply.accessToken, signal });
        const stillValid = () => {
          if (!canMint(flow, signal, deadline)) return false;
          if (reply.expiresIn !== null && requested + reply.expiresIn * 1000 <= now()) {
            finish(flow, 'expired');
            return false;
          }
          return true;
        };
        if (!stillValid()) return;
        if (typeof profile?.id !== 'string' || !/^[1-9][0-9]{0,15}$/.test(profile.id) ||
            !Number.isSafeInteger(Number(profile.id)) || typeof profile.login !== 'string' ||
            !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,98}[A-Za-z0-9])?$/.test(profile.login) ||
            [code, reply.accessToken].some(secret => profile.id.includes(secret) || profile.login.includes(secret))) {
          finish(flow, 'denied');
          return;
        }
        const name = typeof profile.displayName === 'string' && ![code, reply.accessToken].some(secret => profile.displayName.includes(secret)) ?
          profile.displayName.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ').trim().slice(0, 100) : '';
        const result = mint(profile.id, name || profile.login, profile.login, flow, stillValid);
        if (result) {
          flow.result = result;
          finish(flow, 'authorized');
        } else if (flow.status === 'pending') finish(flow, 'denied');
      });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (!closed && flow.status === 'pending') finish(flow, flow.expiresAt <= now() ? 'expired' : 'denied');
    }
  }

  async function poll(body, address) {
    charge('poll:' + address, limits.githubPoll);
    const flow = proofFlow(body);
    if (flow.polling) await flow.polling;
    else if (flow.status === 'pending' && now() >= flow.nextPollAt) {
      flow.polling = exchange(flow);
      try { await flow.polling; } finally { flow.polling = null; }
    }
    if (closed) fail(503, 'unavailable');
    return flowResponse(flow);
  }

  function requireSession(req) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!TOKEN.test(token)) fail(401, 'unauthorized');
    const row = session(hash(token));
    if (!row) fail(401, 'unauthorized');
    return row;
  }

  function revoke(owner, deviceId) {
    const row = db.prepare('SELECT id FROM devices WHERE owner = ? AND id = ?').get(owner, deviceId);
    if (!row) fail(404, 'unknown_device');
    db.prepare('UPDATE devices SET revoked_at = COALESCE(revoked_at, ?) WHERE owner = ? AND id = ?').run(now(), owner, deviceId);
    db.prepare('DELETE FROM sessions WHERE device_id = ?').run(deviceId);
  }

  function changes(owner, params) {
    const keys = [...params.keys()];
    if (keys.some((key, index) => !['after', 'limit'].includes(key) || keys.indexOf(key) !== index)) fail(400, 'invalid_query');
    const after = asUInt(params.get('after') ?? '0', 0, Number.MAX_SAFE_INTEGER);
    const limit = asUInt(params.get('limit') ?? '100', 1, 200);
    const sequence = db.prepare('SELECT seq FROM accounts WHERE id = ?').get(owner).seq;
    if (after > sequence) fail(400, 'invalid_cursor');
    const result = [];
    let bytes = 0;
    for (const row of db.prepare('SELECT * FROM changes WHERE owner = ? AND seq > ? ORDER BY seq LIMIT ?').iterate(owner, after, limit)) {
      const record = decodeRecord(row);
      const size = Buffer.byteLength(JSON.stringify(record));
      if (result.length && bytes + size > MAX_PAGE_BYTES) break;
      bytes += size;
      result.push(record);
    }
    const cursor = result.at(-1)?.seq ?? after;
    return { changes: result, cursor, hasMore: cursor < sequence };
  }

  function write(owner, deviceId, body) {
    fields(body, ['opId', 'kind', 'id', 'baseRev', 'payload', 'tombstone']);
    const { opId, kind, id, baseRev, payload, tombstone } = body;
    if (typeof opId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(opId) || !Number.isSafeInteger(baseRev) || baseRev < 0 ||
        typeof tombstone !== 'boolean' || (tombstone ? payload !== null : payload === null)) fail(400, 'invalid_record');
    try {
      if ((tombstone ? validateRecordId(kind, id) : validateRecord(kind, id, payload)) === false) fail(400, 'invalid_record');
    } catch { fail(400, 'invalid_record'); }
    const serialized = canonical(payload);
    const digest = hash(canonical({ kind, id, baseRev, payload, tombstone }));
    const receipt = db.prepare('SELECT digest, status, result FROM receipts WHERE owner = ? AND device_id = ? AND op_id = ?').get(owner, deviceId, opId);
    if (receipt) {
      if (receipt.digest !== digest) fail(409, 'op_id_reused');
      return { status: receipt.status, body: JSON.parse(receipt.result) };
    }
    const previous = db.prepare('SELECT * FROM entities WHERE owner = ? AND kind = ? AND id = ?').get(owner, kind, id);
    let status = 200, result;
    if (baseRev !== (previous?.rev ?? 0)) {
      status = 409;
      result = { error: 'revision_conflict', record: decodeRecord(previous) };
    } else if (kind === 'task' && previous && previous.origin_device_id !== deviceId) {
      status = 403;
      result = { error: 'task_origin_required' };
    } else if (kind === 'message' && previous && (!tombstone || previous.tombstone === 1)) {
      status = 409;
      result = { error: 'message_immutable' };
    } else if (!previous && tombstone) {
      status = 404;
      result = { error: 'unknown_record' };
    } else {
      const { seq } = db.prepare('UPDATE accounts SET seq = seq + 1 WHERE id = ? RETURNING seq').get(owner);
      const row = { owner, kind, id, rev: baseRev + 1, seq, payload: tombstone ? null : serialized,
        tombstone: Number(tombstone), origin_device_id: previous?.origin_device_id ?? deviceId };
      const args = [row.owner, row.kind, row.id, row.rev, row.seq, row.payload, row.tombstone, row.origin_device_id];
      db.prepare(`INSERT INTO entities(owner,kind,id,rev,seq,payload,tombstone,origin_device_id) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(owner,kind,id) DO UPDATE SET rev=excluded.rev,seq=excluded.seq,payload=excluded.payload,tombstone=excluded.tombstone`).run(...args);
      db.prepare('INSERT INTO changes(owner,kind,id,rev,seq,payload,tombstone,origin_device_id) VALUES(?,?,?,?,?,?,?,?)').run(...args);
      result = { record: decodeRecord(row) };
    }
    db.prepare('INSERT INTO receipts(owner,device_id,op_id,digest,status,result) VALUES(?,?,?,?,?,?)')
      .run(owner, deviceId, opId, digest, status, JSON.stringify(result));
    return { status, body: result };
  }

  // Recovery ciphertext is encrypted using the high-entropy client proof. Insertion
  // occurs within mint's transaction, so a server crash cannot leave only a session.
  function recoveryKey(proof) { return createHash('sha256').update('openbot-wechat-recovery-v1:').update(proof).digest(); }
  function storeWechatRecovery(flowId, proof, issued) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', recoveryKey(proof), iv); cipher.setAAD(Buffer.from(flowId));
    const bytes = Buffer.concat([cipher.update(JSON.stringify({...issued,status:'complete'}),'utf8'),cipher.final()]);
    db.prepare('INSERT INTO wechat_recovery(flow_id,proof_digest,payload,expires_at) VALUES(?,?,?,?)').run(flowId,hash(proof),Buffer.concat([iv,cipher.getAuthTag(),bytes]),now()+60000);
  }
  function recoverWechat(flowId, proof) {
    if (!UUID.test(flowId || '') || !TOKEN.test(proof || '')) return null;
    const row = db.prepare('SELECT proof_digest,payload,expires_at FROM wechat_recovery WHERE flow_id=?').get(flowId);
    if (!row || row.expires_at <= now() || !equalDigest(row.proof_digest,hash(proof))) return null;
    try {
      const b = Buffer.from(row.payload), decipher = createDecipheriv('aes-256-gcm',recoveryKey(proof),b.subarray(0,12));
      decipher.setAAD(Buffer.from(flowId)); decipher.setAuthTag(b.subarray(12,28));
      const result = JSON.parse(Buffer.concat([decipher.update(b.subarray(28)),decipher.final()]).toString('utf8'));
      if (!TOKEN.test(result.token || '') || !session(hash(result.token))) return null;
      return result;
    } catch { return null; }
  }
  function cancelWechatRecovery(flowId, proof) {
    return transaction(db, () => { const result = recoverWechat(flowId,proof); if (!result) return false;
      if (session(hash(result.token))) revoke(result.account.id,result.device.id);
      db.prepare('DELETE FROM wechat_recovery WHERE flow_id=?').run(flowId); return true;
    });
  }

  function oidcRecoveryKey(proof) { return createHash('sha256').update('openbot-casdoor-recovery-v1:').update(proof).digest(); }
  function storeOidcRecovery(flowId, proof, issued) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', oidcRecoveryKey(proof), iv); cipher.setAAD(Buffer.from(flowId));
    const bytes = Buffer.concat([cipher.update(JSON.stringify({ ...issued, status: 'complete' }), 'utf8'), cipher.final()]);
    db.prepare('INSERT INTO oidc_recovery(flow_id,proof_digest,payload,expires_at) VALUES(?,?,?,?)')
      .run(flowId, hash(proof), Buffer.concat([iv, cipher.getAuthTag(), bytes]), now() + 60000);
  }
  function recoverOidc(flowId, proof) {
    if (!UUID.test(flowId || '') || !TOKEN.test(proof || '')) return null;
    const row = db.prepare('SELECT proof_digest,payload,expires_at FROM oidc_recovery WHERE flow_id=?').get(flowId);
    if (!row || row.expires_at <= now() || !equalDigest(row.proof_digest, hash(proof))) return null;
    try {
      const bytes = Buffer.from(row.payload), decipher = createDecipheriv('aes-256-gcm', oidcRecoveryKey(proof), bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from(flowId)); decipher.setAuthTag(bytes.subarray(12, 28));
      const result = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
      if (!TOKEN.test(result.token || '') || !session(hash(result.token))) return null;
      return result;
    } catch { return null; }
  }
  function cancelOidcRecovery(flowId, proof) {
    return transaction(db, () => {
      const result = recoverOidc(flowId, proof);
      if (!result) return false;
      if (session(hash(result.token))) revoke(result.account.id, result.device.id);
      db.prepare('DELETE FROM oidc_recovery WHERE flow_id=?').run(flowId);
      return true;
    });
  }

  // Browser-only WeChat handoff. Desktop proof never crosses this endpoint.
  async function wechatHttp(req, res, requestUrl) {
    const address = req.socket.remoteAddress || 'unknown'; charge('wechat-browser:' + address, limits.wechatBrowser);
    if (!requestUrl || requestUrl.length > 2048 || /[#\\\u0000-\u0020\u007f]/.test(requestUrl)) fail(400, 'invalid_url');
    const configured = new URL(publicOrigin);
    if (req.headers.host !== configured.host) fail(403, 'host_not_allowed');
    const u = new URL(requestUrl, publicOrigin), pathname = u.pathname;
    const entries = [...u.searchParams.keys()];
    const cookie = String(req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('ob_wx_phone='))?.slice(12);
    const scan = req.method === 'GET' && pathname === '/v1/auth/wechat/scan';
    const callback = req.method === 'GET' && pathname === '/v1/auth/wechat/callback';
    const confirm = req.method === 'POST' && pathname === '/v1/auth/wechat/confirm';
    if (!scan && !callback && !confirm) fail(404, 'not_found');
    const page = (status, content) => sendAccountPage(res, status, wechatBrowserHeaders, { ...content, channel: '微信登录' });
    try {
      if (scan) {
        if (entries.length !== 1 || entries[0] !== 'state') fail(400, 'invalid_query');
        const result = wechatAuth.scan(u.searchParams.get('state'));
        res.writeHead(302, { ...wechatBrowserHeaders, Location: result.url, 'Set-Cookie': `ob_wx_phone=${result.phoneCookie}; Path=${publicPrefix}/v1/auth/wechat/; HttpOnly; SameSite=Lax; Max-Age=300${configured.protocol === 'https:' ? '; Secure' : ''}` });
        return res.end();
      }
      if (callback) {
        if (entries.length !== 2 || !entries.includes('state') || !entries.includes('code')) fail(400, 'invalid_query');
        const state = u.searchParams.get('state');
        await wechatAuth.callback({ state, code: u.searchParams.get('code'), phoneCookie: cookie });
        const info = wechatAuth.confirmation({ state, phoneCookie: cookie });
        const form = `<form class="account-actions" method="post" action="${publicPrefix}/v1/auth/wechat/confirm">
<input type="hidden" name="state" value="${escapeAccountHtml(state)}"><input type="hidden" name="csrf" value="${escapeAccountHtml(info.csrf)}">
<button type="submit">确认登录这台设备</button></form>`;
        return page(200, {
          title: '确认这次登录', intro: '核对电脑上 Bot Studio 显示的配对标记。一致后，再确认登录。',
          label: info.label, form, help: '标记不同或你没有发起登录时，请关闭本页。',
          referrerPolicy: 'origin',
        });
      }
      if (u.search || req.headers.origin !== publicOrigin || !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '') || req.headers['content-encoding']) fail(403, 'origin_not_allowed');
      let raw = ''; for await (const chunk of req) { raw += chunk.toString('utf8'); if (raw.length > 1024) fail(413, 'body_too_large'); }
      const form = new URLSearchParams(raw), keys = [...form.keys()];
      if (keys.length !== 2 || !keys.includes('state') || !keys.includes('csrf')) fail(400, 'invalid_body');
      wechatAuth.confirm({ state: form.get('state'), phoneCookie: cookie, csrf: form.get('csrf') });
      return page(200, { title: '微信登录已确认', intro: '回到电脑上的 Bot Studio 完成登录。', outcome: 'success' });
    } catch (error) {
      if (!acceptsAccountPage(req) || error.body?.error === 'origin_not_allowed') throw error;
      const status = error instanceof HttpError ? error.status : 500;
      return page(status, {
        title: '无法完成微信登录', outcome: 'attention',
        intro: error.code === 'WECHAT_FLOW_INVALID'
          ? '这次登录请求可能已过期、已使用或无法核验。'
          : '暂时无法处理这次登录请求。',
        help: '返回电脑上的 Bot Studio，重新获取二维码后再扫码。',
      });
    }
  }

  async function casdoorHttp(req, res, requestUrl) {
    const address = req.socket.remoteAddress || 'unknown';
    charge('casdoor-browser:' + address, limits.casdoorBrowser);
    if (!requestUrl || requestUrl.length > 2048 || /[#\\\u0000-\u0020\u007f]/.test(requestUrl)) fail(400, 'invalid_url');
    const configured = new URL(publicOrigin);
    if (req.headers.host !== configured.host) fail(403, 'host_not_allowed');
    const url = new URL(requestUrl, publicOrigin);
    const entries = [...url.searchParams.keys()];
    const page = (status, content) => sendAccountPage(res, status, accountBrowserHeaders, { ...content, channel: '智拓巨浪账号' });
    const recovery = {
      title: '无法完成登录', intro: '这次授权可能已过期、已使用或无法核验。', outcome: 'attention',
      help: '返回 Bot Studio，重新发起登录。',
    };
    if (req.method !== 'GET' || url.pathname !== '/v1/auth/casdoor/callback') fail(404, 'not_found');
    if (entries.length < 2 || entries.length > 3 || !entries.includes('state') ||
        entries.some(key => !['state', 'code', 'error'].includes(key)) ||
        entries.includes('code') && entries.includes('error')) {
      if (acceptsAccountPage(req)) return page(400, recovery);
      fail(400, 'invalid_query');
    }
    const state = url.searchParams.get('state');
    try {
      const result = await casdoorAuth.callback({
        state,
        ...(entries.includes('error') ? { error: url.searchParams.get('error') } : { code: url.searchParams.get('code') }),
      });
      if (result.status === 'denied') {
        return page(200, { title: '登录未完成', intro: '本次登录未获授权。', help: '如需登录，请返回 Bot Studio 重试。', outcome: 'attention' });
      }
      return page(200, { title: '登录已确认', intro: '回到 Bot Studio 完成登录。', label: result.label, outcome: 'success' });
    } catch {
      return page(400, recovery);
    }
  }

  async function handleHostedShare(req, res, pathname, address, { enabled, base, store, documentKey, bytes, kind }) {
    const action = pathname.slice(base.length);
    if (action === '/capability') {
      if (req.method !== 'GET') fail(405, 'method_not_allowed');
      requireNoBody(req);
      return respond(res, 200, { enabled });
    }
    if (!enabled) fail(404, 'not_found');
    if (action === '') {
      if (req.method !== 'GET') fail(405, 'method_not_allowed');
      requireNoBody(req);
      return respond(res, 200, transaction(db, () => store.list(requireSession(req).owner), 'DEFERRED'));
    }
    if (!['/read', '/create', '/revoke'].includes(action)) fail(404, 'not_found');
    if (req.method !== 'POST') fail(405, 'method_not_allowed');
    if (action === '/read') {
      charge(kind + '-share-read:' + address, 240);
      const body = await readJson(req, 1024);
      if (closed) fail(503, 'unavailable');
      fields(body, ['id', 'token']);
      return respond(res, 200, transaction(db, () => store.read(body), 'DEFERRED'));
    }
    const { owner } = requireSession(req);
    if (action === '/revoke') {
      const body = await readJson(req, 1024);
      if (closed) fail(503, 'unavailable');
      fields(body, ['id']);
      return respond(res, 200, transaction(db, () => store.revoke(requireSession(req).owner, body)));
    }
    if (shareUploads >= 8) fail(429, 'rate_limited', { retryAfterMs: 1000 });
    charge(kind + '-share-create:' + owner, 40);
    shareUploads++;
    try {
      const body = await readJson(req, bytes + 4096);
      if (closed) fail(503, 'unavailable');
      fields(body, ['id', 'token', 'days', documentKey]);
      const result = transaction(db, () => {
        const account = requireSession(req);
        return store.create(account.owner, body, { displayName: account.display_name, login: account.login });
      });
      return respond(res, 200, result);
    } finally {
      shareUploads--;
    }
  }

  async function handle(req, res) {
    try {
      if (closed) fail(503, 'unavailable');
      if (!req.url || (publicPrefix && !req.url.startsWith(publicPrefix + '/'))) fail(404, 'not_found');
      const requestUrl = publicPrefix ? req.url.slice(publicPrefix.length) : req.url;
      const proxyAccepted = trustedProxy === true && LOOPBACKS.has(req.socket.remoteAddress) && req.headers.host === new URL(publicOrigin).host;
      if (trustedProxy && !proxyAccepted) fail(403, 'host_not_allowed');
      if (wechatAuth && requestUrl.startsWith('/v1/auth/wechat/') && !['/v1/auth/wechat/start','/v1/auth/wechat/poll','/v1/auth/wechat/cancel'].includes(requestUrl.split('?')[0])) return await wechatHttp(req, res, requestUrl);
      if (casdoorAuth && requestUrl.startsWith('/v1/auth/casdoor/') && !['/v1/auth/casdoor/start','/v1/auth/casdoor/poll','/v1/auth/casdoor/cancel'].includes(requestUrl.split('?')[0])) return await casdoorHttp(req, res, requestUrl);
      const profileLanding = profileSharing && requestUrl.startsWith('/s/') && shareId(requestUrl.slice(3));
      const transcriptLanding = transcriptSharing && requestUrl.startsWith('/t/') && shareId(requestUrl.slice(3));
      const roomLanding = guestRooms && requestUrl.startsWith('/r/') && shareId(requestUrl.slice(3));
      const samePublicHost = req.headers.host === new URL(publicOrigin).host;
      const fetchSite = req.headers['sec-fetch-site'];
      const transcriptBrowserRead = transcriptSharing && samePublicHost && req.method === 'POST' &&
        requestUrl === '/v1/transcript/shares/read' && req.headers.origin === publicOrigin &&
        (fetchSite === undefined || fetchSite === 'same-origin');
      if (!profileLanding && !transcriptLanding && !transcriptBrowserRead && !roomLanding &&
          !roomHttp?.acceptsBrowser(req, requestUrl, publicOrigin) &&
          (req.headers.origin !== undefined || fetchSite !== undefined)) fail(403, 'origin_not_allowed');
      if (!tls && !/^(127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(req.headers.host || '') && !proxyAccepted) fail(403, 'host_not_allowed');
      const address = req.socket.remoteAddress || 'unknown';
      charge('requests:' + address, limits.httpRequests);
      if (roomLanding) {
        if (!samePublicHost) fail(403, 'host_not_allowed');
        if (req.method !== 'GET' && req.method !== 'HEAD') fail(405, 'method_not_allowed');
        requireNoBody(req);
        return require('./guest-room-landing').serveGuestRoomLanding(req, res);
      }
      if (profileLanding || transcriptLanding) {
        if (transcriptLanding && !samePublicHost) fail(403, 'host_not_allowed');
        if (req.method !== 'GET' && req.method !== 'HEAD') fail(405, 'method_not_allowed');
        requireNoBody(req);
        return (profileLanding ? serveProfileShareLanding : serveTranscriptShareLanding)(req, res);
      }
      if (!/^\/v1\/[a-z/]+(?:\?|$)/.test(requestUrl) || requestUrl.length > 2048 ||
          /[#\\\u0000-\u0020\u007f]/.test(requestUrl)) fail(404, 'not_found');
      const url = new URL(requestUrl, 'https://openbot.invalid');
      const { pathname } = url;
      if (pathname !== '/v1/sync/changes' && url.search) fail(400, 'invalid_query');
      if (pathname === '/v1/rooms/capability' && requestUrl === pathname && req.method === 'GET') {
        requireNoBody(req);
        return respond(res, 200, { enabled: guestRooms, games: guestRoomGames });
      }
      if (roomHttp && hasGuestRoomRoute(pathname)) {
        if (requestUrl !== pathname) fail(400, 'invalid_query');
        return await roomHttp.handle(req, res, { pathname, publicOrigin, publicPrefix, address });
      }
      const hostedShare = hostedShares.find(({ base }) => pathname === base || pathname.startsWith(base + '/'));
      if (hostedShare) {
        if (requestUrl !== pathname) fail(400, 'invalid_query');
        return await handleHostedShare(req, res, pathname, address, hostedShare);
      }
      if (req.method === 'GET') {
        requireNoBody(req);
        if (pathname === '/v1/auth/providers') {
          if (url.search) fail(400, 'invalid_query');
          return respond(res, 200, {
            providers: [
              { id: 'github', enabled: true },
              { id: 'wechat', enabled: !!wechatAuth },
              { id: 'casdoor', enabled: !!casdoorAuth },
            ],
          });
        }
        const result = transaction(db, () => {
          const active = requireSession(req);
          if (pathname === '/v1/session') return project(active);
          if (pathname === '/v1/devices') return { devices: db.prepare(`SELECT d.id, d.name, d.created_at AS createdAt
            FROM devices d JOIN sessions s ON d.id = s.device_id WHERE d.owner = ? AND d.revoked_at IS NULL
            AND s.expires_at > ? ORDER BY d.created_at, d.id`).all(active.owner, now()) };
          if (pathname === '/v1/sync/changes') return changes(active.owner, url.searchParams);
          fail(404, 'not_found');
        }, 'DEFERRED');
        return respond(res, 200, result);
      }
      if (req.method !== 'POST') fail(405, 'method_not_allowed');
      const body = await readJson(req);
      if (closed) fail(503, 'unavailable');
      sweep();
      if (pathname === '/v1/auth/wechat/start' || pathname === '/v1/auth/wechat/poll' || pathname === '/v1/auth/wechat/cancel') {
        if (!wechatAuth) fail(503, 'wechat_not_configured');
        const actionLimit = pathname.endsWith('/poll') ? limits.wechatPoll : pathname.endsWith('/cancel') ? limits.wechatCancel : limits.wechatStart;
        charge('wechat:' + pathname + ':' + address, actionLimit);
        if (pathname.endsWith('/start')) { fields(body, ['deviceName','installationId','installationProof']); return respond(res, 200, wechatAuth.start(body)); }
        fields(body, ['flowId','flowProof']);
        return respond(res, 200, pathname.endsWith('/poll') ? wechatAuth.poll(body) : wechatAuth.cancel(body));
      }
      if (pathname === '/v1/auth/casdoor/start' || pathname === '/v1/auth/casdoor/poll' || pathname === '/v1/auth/casdoor/cancel') {
        if (!casdoorAuth) fail(503, 'casdoor_not_configured');
        const actionLimit = pathname.endsWith('/poll') ? limits.casdoorPoll : pathname.endsWith('/cancel') ? limits.casdoorCancel : limits.casdoorStart;
        charge('casdoor:' + pathname + ':' + address, actionLimit);
        if (pathname.endsWith('/start')) {
          fields(body, ['deviceName','installationId','installationProof']);
          return respond(res, 200, await casdoorAuth.start(body));
        }
        fields(body, ['flowId','flowProof']);
        return respond(res, 200, pathname.endsWith('/poll') ? casdoorAuth.poll(body) : casdoorAuth.cancel(body));
      }
      if (pathname === '/v1/auth/github/start') return respond(res, 200, await start(body, address));
      if (pathname === '/v1/auth/github/poll') return respond(res, 200, await poll(body, address));
      if (pathname === '/v1/auth/github/cancel') {
        const flow = proofFlow(body);
        if (flow.status === 'authorized') {
          const { token, account, device } = flow.result;
          transaction(db, () => {
            // An older consumed flow must never revoke a renewed session.
            if (session(hash(token))) revoke(account.id, device.id);
          });
          flow.result = null;
        }
        finish(flow, 'denied');
        return respond(res, 200, { status: 'denied' });
      }
      const result = transaction(db, () => {
        const active = requireSession(req);
        if (pathname === '/v1/session/logout') {
          fields(body, []);
          revoke(active.owner, active.device_id);
        } else if (pathname === '/v1/devices/revoke') {
          fields(body, ['deviceId']);
          if (typeof body.deviceId !== 'string' || !UUID.test(body.deviceId)) fail(400, 'invalid_device');
          revoke(active.owner, body.deviceId);
        } else if (pathname === '/v1/sync/write') {
          return write(active.owner, active.device_id, body);
        } else fail(404, 'not_found');
        return { status: 200, body: { ok: true } };
      });
      respond(res, result.status, result.body);
    } catch (error) {
      if (error instanceof HttpError) respond(res, error.status, error.body);
      else respond(res, 500, { error: 'server_error' });
    }
  }

  let server;
  try {
    const httpOptions = { headersTimeout: 10000, requestTimeout: REQUEST_MS, keepAliveTimeout: 3000, maxHeaderSize: 8192 };
    server = tls ? https.createServer({ ...httpOptions, key: tls.key, cert: tls.cert, minVersion: 'TLSv1.2' }, handle) :
      http.createServer(httpOptions, handle);
    server.maxConnections = 128;
    server.maxRequestsPerSocket = 100;
    server.setTimeout(REQUEST_MS + 1000, socket => socket.destroy());
    server.on('checkContinue', (req, res) => respond(res, 417, { error: 'expectation_not_supported' }));
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    db.close();
    throw error;
  }
  const sweeping = setInterval(() => {
    sweep();
    for (const share of hostedShares) {
      if (!share.store) continue;
      try { transaction(db, () => share.store.sweep()); }
      catch { process.emitWarning('Platform account ' + share.kind + ' share retention sweep failed'); }
    }
  }, 15000);
  sweeping.unref();
  const { port: actualPort } = server.address();
  const url = `${tls ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${actualPort}`;
  const publicBase = wechat?.publicOrigin || casdoor?.publicOrigin || url;
  try {
    if (wechat?.publicOrigin && casdoor?.publicOrigin && wechat.publicOrigin !== casdoor.publicOrigin) {
      throw new Error('Account providers require one public origin');
    }
    if (wechat || casdoor) {
      const base = new URL(publicBase);
      if (base.username || base.password || base.search || base.hash ||
          !/^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/.test(base.pathname) ||
          ![base.origin + base.pathname, base.origin].includes(publicBase) ||
          (trustedProxy && (base.protocol !== 'https:' || !LOOPBACKS.has(host)))) {
        throw new Error('Invalid account public origin');
      }
      publicOrigin = base.origin;
      publicPrefix = base.pathname === '/' ? '' : base.pathname;
    } else {
      publicOrigin = url;
      if (trustedProxy) throw new Error('Proxy requires public base');
    }
    if (wechat) {
      wechatAuth = createWechatPlatformAuth({ origin: publicOrigin + publicPrefix, appId: wechat.appId,
        exchange: wechat.exchange || createWechatExchange({ appId: wechat.appId, appSecret: wechat.appSecret }), now,
        isActive: result => !!session(hash(result.token)),
        recover: ({ flowId, flowProof }) => recoverWechat(flowId, flowProof),
        cancelRecovered: ({ flowId, flowProof }) => cancelWechatRecovery(flowId, flowProof),
        revoke: (result, flowId) => transaction(db, () => {
          if (session(hash(result.token))) revoke(result.account.id, result.device.id);
          db.prepare('DELETE FROM wechat_recovery WHERE flow_id=?').run(flowId);
        }),
        issue: ({ subject, flowId, flowProof, deviceName, installationId, installationProof }) => {
          const result = mint(subject, '微信用户', '微信用户',
            { name: deviceName, enrollment: { id: installationId, digest: hash(installationProof) } },
            () => !closed, 'wechat', issued => storeWechatRecovery(flowId, flowProof, issued));
          if (!result) throw new Error('Could not issue device session');
          return result;
        },
      });
    }
    if (casdoor) {
      casdoorAuth = createOidcPlatformAuth({
        origin: publicOrigin + publicPrefix,
        issuer: casdoor.issuer,
        clientId: casdoor.clientId,
        clientSecret: casdoor.clientSecret,
        tokenEndpointAuth: casdoor.tokenEndpointAuth,
        fetchImpl: casdoor.fetchImpl,
        now,
        isActive: result => !!session(hash(result.token)),
        recover: ({ flowId, flowProof }) => recoverOidc(flowId, flowProof),
        cancelRecovered: ({ flowId, flowProof }) => cancelOidcRecovery(flowId, flowProof),
        revoke: (result, flowId) => transaction(db, () => {
          if (session(hash(result.token))) revoke(result.account.id, result.device.id);
          db.prepare('DELETE FROM oidc_recovery WHERE flow_id=?').run(flowId);
        }),
        issue: ({ subject, login, displayName, flowId, flowProof, deviceName, installationId, installationProof }) => {
          const result = mint(subject, displayName, login,
            { name: deviceName, enrollment: { id: installationId, digest: hash(installationProof) } },
            () => !closed, 'casdoor', issued => storeOidcRecovery(flowId, flowProof, issued));
          if (!result) throw new Error('Could not issue device session');
          return result;
        },
      });
    }
  } catch (error) {
    clearInterval(sweeping); await new Promise(resolve => server.close(resolve)); db.close(); throw error;
  }
  let closing;
  return {
    url,
    close() {
      if (closing) return closing;
      closed = true;
      clearInterval(sweeping); wechatAuth?.close(); casdoorAuth?.close();
      for (const request of providerRequests) request.abort();
      for (const flow of flows.values()) flow.controller.abort();
      flows.clear();
      closing = new Promise((resolve, reject) => server.close(error => {
        db.close();
        if (error) reject(error);
        else resolve();
      }));
      server.closeAllConnections();
      return closing;
    },
  };
}

module.exports = { createPlatformAccountServer };
