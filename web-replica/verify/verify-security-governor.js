#!/usr/bin/env node
'use strict';

/**
 * Security & DataGovernor Verification Suite for bot-studio-web.
 *
 * Tests:
 * a) Snapshot mtimeMs & sha256 of real ~/Library/Application Support/openbot/{bots.json,config.json}
 *    BEFORE and AFTER `--profile smoke-sec --seed-from-prod --no-open` full CRUD + chat -> 100% unchanged.
 * b) ISOLATED_PROFILE write-path guard (`assertSafeWritePath`) rejects any write targeting prod openbot dir.
 * c) DIRECT_DATA_EXCLUSIVE on an isolated cloned SanDisk temp dir:
 *    - OCC sha256 mismatch auto-transitions to FENCED_READONLY (423)
 *    - Anti-wipe guard rejects 48->0 bot drop (409)
 *    - Backup ring created (<= 20 copies)
 *    - Simulated live SingletonLock symlink triggers FENCED_READONLY (423)
 *    - Cleans up temp dir on exit
 * d) Red-team HTTP tests:
 *    - 0600 secret file permissions
 *    - Host: evil.com:<port> -> 421
 *    - Forged Origin -> 403
 *    - Sec-Fetch-Site: same-site -> 403
 *    - Missing X-BS-CSRF -> 403
 *    - Single-use ticket GET /auth/bootstrap?ticket=... -> 302 to / + HttpOnly; SameSite=Lax cookie
 *    - Ticket reuse -> 401
 *    - Cookie rejected on POST /auth/ticket -> 401
 *    - CLI Authorization: Bearer works without Cookie
 *
 * Receipt is written to a private run under BOTSTUDIO_WEB_VERIFICATION_ROOT or the temporary directory.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

const WEB_REPLICA_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(WEB_REPLICA_ROOT, 'bin', 'botstudio-web.js');
const run = require('./verification-run').verificationRun('security-governor');
const { runtime: RUNTIME_ROOT, receipt: EVIDENCE_PATH } = run;
const REAL_USER_HOME = os.userInfo().homedir || os.homedir();
const PROD_OPENBOT_DIR = path.resolve(path.join(REAL_USER_HOME, 'Library', 'Application Support', 'openbot'));

const contract = require('../shared/contract');
const { DataGovernor } = require('../server/data-governor');

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function snapshotProdFiles() {
  const targets = ['bots.json', 'config.json'];
  const out = {};
  for (const name of targets) {
    const full = path.join(PROD_OPENBOT_DIR, name);
    if (!fs.existsSync(full)) {
      out[name] = { exists: false, mtimeMs: null, size: null, sha256: null };
      continue;
    }
    const stat = fs.statSync(full);
    out[name] = {
      exists: true,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      sha256: sha256File(full),
    };
  }
  return out;
}

function rawHttpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null, timeoutMs = 10000 }) {
  return new Promise((resolve, reject) => {
    const payload = body === null || body === undefined
      ? null
      : (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));

    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders['Content-Type'] && !reqHeaders['content-type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    if (payload !== null && !reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch (_) {}
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json,
          });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP timeout on ${method} ${reqPath}`));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function waitForFile(filePath, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      try {
        const txt = fs.readFileSync(filePath, 'utf8');
        if (txt.trim()) return JSON.parse(txt);
      } catch (_) {}
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

async function waitForChildLine(child, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Server startup timeout. stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);

    const onStdout = (chunk) => {
      stdout += chunk.toString('utf8');
      const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const urlLine = lines.find((l) => l.startsWith('http://'));
      if (urlLine && !settled) {
        settled = true;
        clearTimeout(timer);
        cleanupListeners();
        resolve({ urlLine, stdout, stderr });
      }
    };

    const onStderr = (chunk) => {
      stderr += chunk.toString('utf8');
    };

    const onExit = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupListeners();
      reject(new Error(`Server exited prematurely (code=${code}, signal=${signal}). stderr=${stderr}`));
    };

    function cleanupListeners() {
      child.stdout.off('data', onStdout);
      child.stderr.off('data', onStderr);
      child.off('exit', onExit);
    }

    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.on('exit', onExit);
  });
}

async function stopChild(child, timeoutMs = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      resolve();
    }, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch (_) {
      clearTimeout(timer);
      resolve();
    }
  });
}

function buildSyntheticBotsPayload(count = 48) {
  const bots = [];
  for (let i = 0; i < count; i += 1) {
    bots.push({
      id: `bot_synth_${i + 1}`,
      name: `Bot ${i + 1}`,
      avatar: 'pal-capsule',
      model: 'gpt-4o-mini',
      messages: [],
      createdAt: 1700000000000 + i,
    });
  }
  return { version: 1, savedAt: Date.now(), bots };
}

async function main() {
  const startedAt = new Date().toISOString();
  const checks = [];
  const tempCleanupDirs = [];
  const childProcesses = [];

  const record = (id, title, passed, details = {}) => {
    checks.push({ id, title, passed: Boolean(passed), ...details });
    if (!passed) {
      throw new Error(`Check failed [${id}]: ${title} -> ${JSON.stringify(details)}`);
    }
  };

  let prodBefore = null;
  let prodAfter = null;
  let smokeServer = null;

  const smokeProfileName = 'smoke-sec';
  const smokeProfileDir = path.join(RUNTIME_ROOT, 'profiles', smokeProfileName);
  const smokeStateDir = path.join(RUNTIME_ROOT, 'state', smokeProfileName);

  try {
    // Ensure clean smoke-sec profile & state dir before seeding
    fs.rmSync(smokeProfileDir, { recursive: true, force: true });
    fs.rmSync(smokeStateDir, { recursive: true, force: true });
    tempCleanupDirs.push(smokeProfileDir, smokeStateDir);

    // ------------------------------------------------------------------
    // A. Snapshot real prod openbot/{bots.json,config.json} BEFORE
    // ------------------------------------------------------------------
    prodBefore = snapshotProdFiles();
    record('a.prod-snapshot-before', 'Snapshot real prod bots.json & config.json before smoke-sec', true, {
      prodDir: PROD_OPENBOT_DIR,
      snapshot: prodBefore,
    });

    // Spawn isolated smoke-sec server with --seed-from-prod --test-echo-llm --no-open --port 0 --print-url
    smokeServer = spawn(
      process.execPath,
      [
        BIN_PATH,
        '--profile', smokeProfileName,
        '--seed-from-prod',
        '--test-echo-llm',
        '--no-open',
        '--port', '0',
        '--print-url',
      ],
      {
        cwd: WEB_REPLICA_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, BOTSTUDIO_WEB_RUNTIME_ROOT: RUNTIME_ROOT },
      }
    );
    childProcesses.push(smokeServer);

    const { urlLine } = await waitForChildLine(smokeServer, 15000);
    const bootstrapUrl = new URL(urlLine);
    const port = Number.parseInt(bootstrapUrl.port, 10);
    const ticket = bootstrapUrl.searchParams.get('ticket');
    assert.ok(Number.isInteger(port) && port > 0, `Expected valid ephemeral port, got ${port}`);
    assert.ok(ticket && ticket.length > 8, 'Expected bootstrap ticket in --print-url output');

    const secretPath = path.join(smokeStateDir, 'web-secret.json');
    const launchUrlPath = path.join(smokeStateDir, 'web-launch-url');
    const secretObj = await waitForFile(secretPath, 8000);
    assert.equal(secretObj.port, port);
    assert.ok(typeof secretObj.secret === 'string' && secretObj.secret.length === 64);

    // ------------------------------------------------------------------
    // D1. Secret file permissions === 0600
    // ------------------------------------------------------------------
    const secretMode = fs.statSync(secretPath).mode & 0o777;
    const launchMode = fs.statSync(launchUrlPath).mode & 0o777;
    record('d.secret-permissions', 'web-secret.json & web-launch-url have 0600 permissions', secretMode === 0o600 && launchMode === 0o600, {
      secretMode: `0${secretMode.toString(8)}`,
      launchMode: `0${launchMode.toString(8)}`,
    });

    // Verify /api/v1/healthz schema & mode
    const healthzRes = await rawHttpRequest({
      port,
      method: 'GET',
      reqPath: contract.ENDPOINTS.HEALTHZ,
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(healthzRes.status, 200);
    const healthzValid = contract.validateHealthzPayload(healthzRes.json);
    assert.equal(healthzValid.ok, true, healthzValid.error);
    assert.equal(healthzRes.json.mode, contract.GOVERNOR_MODES.ISOLATED_PROFILE);
    assert.equal(healthzRes.json.readonly, false);
    record('a.healthz', 'GET /api/v1/healthz valid & ISOLATED_PROFILE', true, { healthz: healthzRes.json });

    // ------------------------------------------------------------------
    // D2. Host header DNS rebinding check -> 421
    // ------------------------------------------------------------------
    const badHostRes = await rawHttpRequest({
      port,
      method: 'GET',
      reqPath: contract.ENDPOINTS.HEALTHZ,
      headers: { Host: `evil.com:${port}` },
    });
    record('d.host-421', 'Host: evil.com:<port> returns 421 MISDIRECTED_REQUEST', badHostRes.status === 421, {
      status: badHostRes.status,
      body: badHostRes.json,
    });

    // ------------------------------------------------------------------
    // D3. Single-use ticket GET /auth/bootstrap?ticket=... -> 302 to / + HttpOnly; SameSite=Lax cookie
    // ------------------------------------------------------------------
    const bootRes = await rawHttpRequest({
      port,
      method: 'GET',
      reqPath: `/auth/bootstrap?ticket=${encodeURIComponent(ticket)}`,
      headers: { Host: `127.0.0.1:${port}` },
    });
    const setCookieHeader = Array.isArray(bootRes.headers['set-cookie'])
      ? bootRes.headers['set-cookie'].join('; ')
      : String(bootRes.headers['set-cookie'] || '');
    const cookieMatch = /bs_session=([^;\s]+)/.exec(setCookieHeader);
    const sessionCookie = cookieMatch ? `bs_session=${cookieMatch[1]}` : null;

    const bootOk =
      bootRes.status === 302 &&
      bootRes.headers.location === '/' &&
      Boolean(sessionCookie) &&
      /httponly/i.test(setCookieHeader) &&
      /samesite=lax/i.test(setCookieHeader);

    record('d.ticket-bootstrap-302', 'GET /auth/bootstrap?ticket=... returns 302 to / with HttpOnly SameSite=Lax cookie', bootOk, {
      status: bootRes.status,
      location: bootRes.headers.location,
      setCookieFlagsPresent: Boolean(sessionCookie) && /httponly/i.test(setCookieHeader) && /samesite=lax/i.test(setCookieHeader),
    });

    // ------------------------------------------------------------------
    // D4. Ticket reuse -> 401
    // ------------------------------------------------------------------
    const reuseRes = await rawHttpRequest({
      port,
      method: 'GET',
      reqPath: `/auth/bootstrap?ticket=${encodeURIComponent(ticket)}`,
      headers: { Host: `127.0.0.1:${port}` },
    });
    record('d.ticket-reuse-401', 'Reusing consumed bootstrap ticket returns 401 INVALID_TICKET', reuseRes.status === 401, {
      status: reuseRes.status,
      body: reuseRes.json,
    });

    // ------------------------------------------------------------------
    // D5. Cookie rejected on POST /auth/ticket -> 401
    // ------------------------------------------------------------------
    const cookieTicketRes = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: contract.ENDPOINTS.AUTH_TICKET,
      headers: {
        Host: `127.0.0.1:${port}`,
        Cookie: sessionCookie,
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: {},
    });
    record('d.cookie-rejected-on-auth-ticket', 'Cookie auth is rejected on POST /auth/ticket (401 BEARER_REQUIRED)', cookieTicketRes.status === 401, {
      status: cookieTicketRes.status,
      body: cookieTicketRes.json,
    });

    // ------------------------------------------------------------------
    // D6. CLI Authorization: Bearer works without Cookie
    // ------------------------------------------------------------------
    const bearerTicketRes = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: contract.ENDPOINTS.AUTH_TICKET,
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${secretObj.secret}`,
      },
      body: {},
    });
    const bearerSessionRes = await rawHttpRequest({
      port,
      method: 'GET',
      reqPath: contract.ENDPOINTS.SESSION,
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${secretObj.secret}`,
      },
    });
    record(
      'd.bearer-without-cookie',
      'CLI Authorization: Bearer works without Cookie on POST /auth/ticket and API routes',
      bearerTicketRes.status === 200 && Boolean(bearerTicketRes.json?.ticket) && bearerSessionRes.status === 200,
      {
        ticketStatus: bearerTicketRes.status,
        sessionStatus: bearerSessionRes.status,
      }
    );

    // ------------------------------------------------------------------
    // D6b. POST /auth/bootstrap exchanges Bearer for HttpOnly SameSite=Lax Cookie + csrfToken
    // ------------------------------------------------------------------
    const postBootRes = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: contract.ENDPOINTS.AUTH_BOOTSTRAP,
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-origin',
        Authorization: `Bearer ${secretObj.secret}`,
      },
      body: {},
    });
    const postBootJson = postBootRes.json;
    const postBootSetCookie = Array.isArray(postBootRes.headers['set-cookie'])
      ? postBootRes.headers['set-cookie'].join('; ')
      : String(postBootRes.headers['set-cookie'] || '');
    const postBootCookieMatch = /bs_session=([^;\s]+)/.exec(postBootSetCookie);
    const postBootCookie = postBootCookieMatch ? `bs_session=${postBootCookieMatch[1]}` : null;

    const postBootSessionCheck = postBootCookie
      ? await rawHttpRequest({
        port,
        method: 'GET',
        reqPath: contract.ENDPOINTS.SESSION,
        headers: {
          Host: `127.0.0.1:${port}`,
          Cookie: postBootCookie,
        },
      })
      : null;

    const postBootPassed =
      postBootRes.status === 200 &&
      postBootJson?.ok === true &&
      typeof postBootJson?.csrfToken === 'string' &&
      postBootJson.csrfToken.length > 0 &&
      Boolean(postBootCookie) &&
      /httponly/i.test(postBootSetCookie) &&
      /samesite=lax/i.test(postBootSetCookie) &&
      postBootSessionCheck?.status === 200 &&
      postBootSessionCheck?.json?.csrfToken === postBootJson.csrfToken;

    record(
      'd.post-bootstrap-bearer-cookie',
      'POST /auth/bootstrap exchanges Bearer for HttpOnly SameSite=Lax cookie & matching csrfToken',
      postBootPassed,
      {
        status: postBootRes.status,
        hasCsrfToken: typeof postBootJson?.csrfToken === 'string' && postBootJson.csrfToken.length > 0,
        hasSessionCookieFlags: Boolean(postBootCookie) && /httponly/i.test(postBootSetCookie) && /samesite=lax/i.test(postBootSetCookie),
        sessionStatus: postBootSessionCheck?.status ?? null,
        csrfMatches: postBootSessionCheck?.json?.csrfToken === postBootJson?.csrfToken,
      }
    );

    // ------------------------------------------------------------------
    // D6c. POST /auth/bootstrap rejects forged Origin & cross-site Sec-Fetch-Site
    // ------------------------------------------------------------------
    const postBootEvilOriginRes = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: contract.ENDPOINTS.AUTH_BOOTSTRAP,
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://evil.com:${port}`,
        Authorization: `Bearer ${secretObj.secret}`,
      },
      body: {},
    });
    const postBootCrossSiteRes = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: contract.ENDPOINTS.AUTH_BOOTSTRAP,
      headers: {
        Host: `127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'cross-site',
        Authorization: `Bearer ${secretObj.secret}`,
      },
      body: {},
    });
    record(
      'd.post-bootstrap-cross-origin-403',
      'POST /auth/bootstrap rejects forged Origin (403 ORIGIN_FORBIDDEN) & Sec-Fetch-Site: cross-site (403 CSRF_FORBIDDEN)',
      postBootEvilOriginRes.status === 403 &&
        postBootEvilOriginRes.json?.code === 'ORIGIN_FORBIDDEN' &&
        postBootCrossSiteRes.status === 403 &&
        postBootCrossSiteRes.json?.code === 'CSRF_FORBIDDEN',
      {
        evilOriginStatus: postBootEvilOriginRes.status,
        evilOriginCode: postBootEvilOriginRes.json?.code ?? null,
        crossSiteStatus: postBootCrossSiteRes.status,
        crossSiteCode: postBootCrossSiteRes.json?.code ?? null,
      }
    );

    // Fetch CSRF token for Cookie-authenticated session
    const cookieSessionRes = await rawHttpRequest({
      port,
      method: 'GET',
      reqPath: contract.ENDPOINTS.SESSION,
      headers: {
        Host: `127.0.0.1:${port}`,
        Cookie: sessionCookie,
      },
    });
    assert.equal(cookieSessionRes.status, 200);
    const csrfToken = cookieSessionRes.json?.csrfToken;
    assert.ok(typeof csrfToken === 'string' && csrfToken.length > 8, 'Expected csrfToken in /api/v1/session');

    // ------------------------------------------------------------------
    // D7. Forged Origin -> 403
    // ------------------------------------------------------------------
    const forgedOriginRes = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: contract.ENDPOINTS.BOTS,
      headers: {
        Host: `127.0.0.1:${port}`,
        Cookie: sessionCookie,
        'X-BS-CSRF': csrfToken,
        Origin: `http://evil.com:${port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: { name: 'ShouldFailOrigin' },
    });
    record('d.forged-origin-403', 'Forged Origin header rejected with 403 ORIGIN_FORBIDDEN', forgedOriginRes.status === 403, {
      status: forgedOriginRes.status,
      body: forgedOriginRes.json,
    });

    // ------------------------------------------------------------------
    // D8. Sec-Fetch-Site: same-site -> 403
    // ------------------------------------------------------------------
    const sameSiteGetRes = await rawHttpRequest({
      port,
      method: 'GET',
      reqPath: contract.ENDPOINTS.BOTS,
      headers: {
        Host: `127.0.0.1:${port}`,
        Cookie: sessionCookie,
        'Sec-Fetch-Site': 'same-site',
      },
    });
    const sameSitePostRes = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: contract.ENDPOINTS.BOTS,
      headers: {
        Host: `127.0.0.1:${port}`,
        Cookie: sessionCookie,
        'X-BS-CSRF': csrfToken,
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-site',
      },
      body: { name: 'ShouldFailSameSite' },
    });
    record(
      'd.sec-fetch-site-same-site-403',
      'Sec-Fetch-Site: same-site rejected with 403 CSRF_FORBIDDEN',
      sameSiteGetRes.status === 403 && sameSitePostRes.status === 403,
      {
        getStatus: sameSiteGetRes.status,
        postStatus: sameSitePostRes.status,
      }
    );

    // ------------------------------------------------------------------
    // D9. Missing X-BS-CSRF -> 403
    // ------------------------------------------------------------------
    const missingCsrfRes = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: contract.ENDPOINTS.BOTS,
      headers: {
        Host: `127.0.0.1:${port}`,
        Cookie: sessionCookie,
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: { name: 'ShouldFailMissingCsrf' },
    });
    record('d.missing-csrf-403', 'Missing X-BS-CSRF header rejected with 403 CSRF_FORBIDDEN', missingCsrfRes.status === 403, {
      status: missingCsrfRes.status,
      body: missingCsrfRes.json,
    });

    // ------------------------------------------------------------------
    // A2. Full CRUD + Chat inside --profile smoke-sec --seed-from-prod
    // ------------------------------------------------------------------
    const authedHeaders = {
      Host: `127.0.0.1:${port}`,
      Cookie: sessionCookie,
      'X-BS-CSRF': csrfToken,
      Origin: `http://127.0.0.1:${port}`,
      'Sec-Fetch-Site': 'same-origin',
    };

    const listRes = await rawHttpRequest({
      port,
      method: 'GET',
      reqPath: contract.ENDPOINTS.BOTS,
      headers: { Host: `127.0.0.1:${port}`, Cookie: sessionCookie },
    });
    assert.equal(listRes.status, 200);
    const seededCount = Array.isArray(listRes.json?.bots) ? listRes.json.bots.length : 0;

    const createRes = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: contract.ENDPOINTS.BOTS,
      headers: authedHeaders,
      body: { name: 'SmokeSecTempBot', model: 'echo-test' },
    });
    assert.ok(createRes.status === 200 || createRes.status === 201, `Create bot status ${createRes.status}`);
    const createdBotId = createRes.json?.bot?.id || createRes.json?.id;
    assert.ok(createdBotId, 'Expected created bot id');

    const getRes = await rawHttpRequest({
      port,
      method: 'GET',
      reqPath: contract.buildEndpointPath(contract.ENDPOINTS.BOT_DETAIL, { id: createdBotId }),
      headers: { Host: `127.0.0.1:${port}`, Cookie: sessionCookie },
    });
    assert.equal(getRes.status, 200);

    const patchRes = await rawHttpRequest({
      port,
      method: 'PATCH',
      reqPath: contract.buildEndpointPath(contract.ENDPOINTS.BOT_DETAIL, { id: createdBotId }),
      headers: authedHeaders,
      body: { name: 'SmokeSecRenamed' },
    });
    assert.equal(patchRes.status, 200);

    const chatRes = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: contract.buildEndpointPath(contract.ENDPOINTS.BOT_CHAT, { id: createdBotId }),
      headers: authedHeaders,
      body: { text: 'smoke-sec verification ping' },
    });
    assert.ok(chatRes.status === 202 || chatRes.status === 200, `Chat status ${chatRes.status}`);
    const runId = chatRes.json?.runId;

    if (runId) {
      await rawHttpRequest({
        port,
        method: 'POST',
        reqPath: contract.buildEndpointPath(contract.ENDPOINTS.RUN_ABORT, { runId }),
        headers: authedHeaders,
        body: {},
      }).catch(() => null);
    }

    const delRes = await rawHttpRequest({
      port,
      method: 'DELETE',
      reqPath: contract.buildEndpointPath(contract.ENDPOINTS.BOT_DETAIL, { id: createdBotId }),
      headers: authedHeaders,
    });
    assert.equal(delRes.status, 200);

    await stopChild(smokeServer);

    prodAfter = snapshotProdFiles();
    const prodUnchanged =
      prodBefore['bots.json'].exists === prodAfter['bots.json'].exists &&
      prodBefore['bots.json'].mtimeMs === prodAfter['bots.json'].mtimeMs &&
      prodBefore['bots.json'].sha256 === prodAfter['bots.json'].sha256 &&
      prodBefore['config.json'].exists === prodAfter['config.json'].exists &&
      prodBefore['config.json'].mtimeMs === prodAfter['config.json'].mtimeMs &&
      prodBefore['config.json'].sha256 === prodAfter['config.json'].sha256;

    record('a.prod-unchanged-after-crud-chat', 'Real prod openbot/{bots.json,config.json} mtimeMs & sha256 100% unchanged after full CRUD + chat', prodUnchanged, {
      seededCount,
      createdBotId,
      runId: runId || null,
      before: prodBefore,
      after: prodAfter,
    });

    // ------------------------------------------------------------------
    // B. ISOLATED_PROFILE write-path guard (`assertSafeWritePath`)
    // ------------------------------------------------------------------
    const isoTempRoot = path.join(RUNTIME_ROOT, `.tmp-sec-iso-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    const isoDataDir = path.join(isoTempRoot, 'data');
    const isoRuntime = path.join(isoTempRoot, 'runtime');
    fs.mkdirSync(isoDataDir, { recursive: true, mode: 0o700 });
    tempCleanupDirs.push(isoTempRoot);

    const isoGov = new DataGovernor({
      dataDir: isoDataDir,
      runtimeRoot: isoRuntime,
      isolated: true,
    });
    await isoGov.init();
    assert.equal(isoGov.mode, contract.GOVERNOR_MODES.ISOLATED_PROFILE);

    const rejectedTargets = [
      PROD_OPENBOT_DIR,
      path.join(PROD_OPENBOT_DIR, 'bots.json'),
      path.join(PROD_OPENBOT_DIR, 'config.json'),
      path.join(PROD_OPENBOT_DIR, 'nested', 'file.json'),
    ];

    // Also create a symlink inside isoDataDir pointing to prod bots.json
    const sneakyLink = path.join(isoDataDir, 'prod-escape.json');
    fs.symlinkSync(path.join(PROD_OPENBOT_DIR, 'bots.json'), sneakyLink);
    rejectedTargets.push(sneakyLink);

    const guardResults = [];
    for (const target of rejectedTargets) {
      let rejectedCode = null;
      let rejectedStatus = null;
      try {
        isoGov.assertSafeWritePath(target);
      } catch (err) {
        rejectedCode = err?.code || null;
        rejectedStatus = err?.status || null;
      }
      guardResults.push({ target, rejectedCode, rejectedStatus });
      assert.equal(rejectedCode, 'PROD_WRITE_FENCED', `Expected PROD_WRITE_FENCED for ${target}`);
    }

    let writeRejectedCode = null;
    try {
      // The production path fence must reject first. An impossible digest
      // independently prevents a commit if that check ever regresses.
      await isoGov.writeJsonAtomic(path.join(PROD_OPENBOT_DIR, 'bots.json'), {}, {
        expectedSha256: 'verification-must-never-commit',
      });
    } catch (err) {
      writeRejectedCode = err?.code || null;
    }
    assert.equal(writeRejectedCode, 'PROD_WRITE_FENCED');
    await isoGov.close();

    record('b.isolated-assert-safe-write-path', 'ISOLATED_PROFILE assertSafeWritePath rejects writes & symlinks targeting prod openbot dir', true, {
      guardResults,
      writeRejectedCode,
    });

    // ------------------------------------------------------------------
    // C. DIRECT_DATA_EXCLUSIVE on isolated cloned SanDisk temp directory
    // ------------------------------------------------------------------
    const directTempRoot = path.join(RUNTIME_ROOT, `.tmp-sec-direct-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    const directDataDir = path.join(directTempRoot, 'data');
    const directRuntime = path.join(directTempRoot, 'runtime');
    fs.mkdirSync(directDataDir, { recursive: true, mode: 0o700 });
    tempCleanupDirs.push(directTempRoot);

    // Clone bots.json from prod (or build 48-bot payload if absent)
    const prodBotsPath = path.join(PROD_OPENBOT_DIR, 'bots.json');
    let seedBotsObj = null;
    if (fs.existsSync(prodBotsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(prodBotsPath, 'utf8'));
        if (parsed && Array.isArray(parsed.bots) && parsed.bots.length >= 48) {
          seedBotsObj = parsed;
        }
      } catch (_) {}
    }
    if (!seedBotsObj) {
      seedBotsObj = buildSyntheticBotsPayload(48);
    }
    const directBotsPath = path.join(directDataDir, 'bots.json');
    fs.writeFileSync(directBotsPath, JSON.stringify(seedBotsObj, null, 2) + '\n', { mode: 0o600 });
    if (fs.existsSync(path.join(PROD_OPENBOT_DIR, 'config.json'))) {
      fs.copyFileSync(path.join(PROD_OPENBOT_DIR, 'config.json'), path.join(directDataDir, 'config.json'));
    }

    const directGov = new DataGovernor({
      dataDir: directDataDir,
      desktopDataDir: directDataDir,
      runtimeRoot: directRuntime,
      isolated: false,
    });
    const directStatus = await directGov.init();
    assert.equal(directStatus.mode, contract.GOVERNOR_MODES.DIRECT_DATA_EXCLUSIVE);
    assert.ok(fs.existsSync(path.join(directDataDir, '.node-instance.lock')), 'Expected .node-instance.lock to be acquired');

    // C1. Backup ring <= 20 copies
    let latestSha = directGov.readFileWithHash(directBotsPath).sha256;
    for (let i = 1; i <= 23; i += 1) {
      const nextPayload = { ...seedBotsObj, savedAt: 1700000000000 + i };
      const res = await directGov.writeBotsState(nextPayload, {
        expectedSha256: latestSha,
        minBotCount: seedBotsObj.bots.length,
      });
      latestSha = res.sha256;
    }
    const backupEntries = fs.readdirSync(directGov.backupDir)
      .filter((name) => name.startsWith('bots.json.') && name.endsWith('.bak'));
    record('c.backup-ring-cap', 'Backup ring maintains <= 20 copies after 23 atomic writes', backupEntries.length > 0 && backupEntries.length <= 20, {
      writes: 23,
      backupCount: backupEntries.length,
    });

    // C2. Anti-wipe guard rejects 48->0 bot drop (409 ANTI_WIPE_GUARD)
    let antiWipeErr = null;
    try {
      await directGov.writeBotsState(
        { ...seedBotsObj, bots: [] },
        { expectedSha256: latestSha, minBotCount: seedBotsObj.bots.length }
      );
    } catch (err) {
      antiWipeErr = { status: err?.status, code: err?.code, message: err?.message };
    }
    const postAntiWipe = JSON.parse(fs.readFileSync(directBotsPath, 'utf8'));
    record(
      'c.anti-wipe-409',
      'Anti-wipe guard rejects 48->0 bot drop with 409 ANTI_WIPE_GUARD and preserves bots.json',
      antiWipeErr?.status === 409 && antiWipeErr?.code === 'ANTI_WIPE_GUARD' && postAntiWipe.bots.length === seedBotsObj.bots.length,
      { antiWipeErr, preservedBotCount: postAntiWipe.bots.length }
    );

    // C3. OCC sha256 mismatch auto-transitions to FENCED_READONLY (423)
    let occErr = null;
    try {
      await directGov.writeBotsState(
        { ...seedBotsObj, savedAt: Date.now() },
        { expectedSha256: '0'.repeat(64), minBotCount: seedBotsObj.bots.length }
      );
    } catch (err) {
      occErr = { status: err?.status, code: err?.code, message: err?.message };
    }
    record(
      'c.occ-mismatch-fenced-423',
      'OCC sha256 mismatch transitions DIRECT_DATA_EXCLUSIVE -> FENCED_READONLY (423)',
      occErr?.status === 423 && occErr?.code === 'FENCED_READONLY' && directGov.mode === contract.GOVERNOR_MODES.FENCED_READONLY,
      { occErr, governorModeAfter: directGov.mode, readonly: directGov.status().readonly }
    );
    await directGov.close();

    // C4. Simulated live SingletonLock symlink triggers FENCED_READONLY (423)
    const dummyProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
    });
    childProcesses.push(dummyProc);
    assert.ok(Number.isInteger(dummyProc.pid) && dummyProc.pid > 0);

    const singletonLinkPath = path.join(directDataDir, 'SingletonLock');
    const singletonTarget = `${os.hostname()}-${dummyProc.pid}`;

    // Pre-init live SingletonLock -> FENCED_READONLY
    fs.symlinkSync(singletonTarget, singletonLinkPath);
    const fencedPreInitGov = new DataGovernor({
      dataDir: directDataDir,
      desktopDataDir: directDataDir,
      runtimeRoot: directRuntime,
      isolated: false,
    });
    const preInitStatus = await fencedPreInitGov.init();
    let preInitWriteErr = null;
    try {
      await fencedPreInitGov.writeBotsState({ ...seedBotsObj, savedAt: Date.now() });
    } catch (err) {
      preInitWriteErr = { status: err?.status, code: err?.code };
    }
    await fencedPreInitGov.close();

    // Mid-session SingletonLock creation -> write detects live lock & fences to 423 FENCED_READONLY
    fs.unlinkSync(singletonLinkPath);
    const midSessionGov = new DataGovernor({
      dataDir: directDataDir,
      desktopDataDir: directDataDir,
      runtimeRoot: directRuntime,
      isolated: false,
    });
    const midInitStatus = await midSessionGov.init();
    assert.equal(midInitStatus.mode, contract.GOVERNOR_MODES.DIRECT_DATA_EXCLUSIVE);

    fs.symlinkSync(singletonTarget, singletonLinkPath);
    let midWriteErr = null;
    try {
      await midSessionGov.writeBotsState({ ...seedBotsObj, savedAt: Date.now() });
    } catch (err) {
      midWriteErr = { status: err?.status, code: err?.code };
    }
    const midPostMode = midSessionGov.mode;
    await midSessionGov.close();
    await stopChild(dummyProc);

    record(
      'c.live-singleton-lock-fenced-423',
      'Simulated live SingletonLock symlink triggers FENCED_READONLY (423) both pre-init and mid-session',
      preInitStatus.mode === contract.GOVERNOR_MODES.FENCED_READONLY &&
        preInitWriteErr?.status === 423 &&
        midWriteErr?.status === 423 &&
        midPostMode === contract.GOVERNOR_MODES.FENCED_READONLY,
      {
        singletonTarget,
        preInitMode: preInitStatus.mode,
        preInitWriteErr,
        midWriteErr,
        midPostMode,
      }
    );

    const receipt = {
      ok: true,
      suite: 'verify-security-governor',
      nodeVersion: process.version,
      startedAt,
      completedAt: new Date().toISOString(),
      summary: {
        totalChecks: checks.length,
        passedChecks: checks.filter((c) => c.passed).length,
      },
      checks,
    };

    fs.mkdirSync(path.dirname(EVIDENCE_PATH), { recursive: true });
    fs.writeFileSync(EVIDENCE_PATH, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({ ok: true, receipt: EVIDENCE_PATH, totalChecks: checks.length }, null, 2));
  } catch (err) {
    const receipt = {
      ok: false,
      suite: 'verify-security-governor',
      nodeVersion: process.version,
      startedAt,
      completedAt: new Date().toISOString(),
      error: err?.stack || err?.message || String(err),
      checks,
    };
    try {
      fs.mkdirSync(path.dirname(EVIDENCE_PATH), { recursive: true });
      fs.writeFileSync(EVIDENCE_PATH, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    } catch (_) {}
    console.error(`[verify-security-governor] FAILED: ${err?.stack || err?.message || err}`);
    process.exitCode = 1;
  } finally {
    for (const proc of childProcesses) {
      await stopChild(proc).catch(() => {});
    }
    for (const dir of tempCleanupDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {}
    }
  }
}

main().finally(() => run.close());
