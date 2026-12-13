'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const contract = require('../shared/contract');
const { runtimeRoot: defaultRuntimeRoot } = require('../shared/runtime-root');
const { SseHub } = require('./sse-hub');
const { SecurityManager } = require('./security');
const { DataGovernor, REAL_DESKTOP_OPENBOT_DIR } = require('./data-governor');

const WEB_REPLICA_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(WEB_REPLICA_ROOT, '..');
const PUBLIC_DIR = path.join(WEB_REPLICA_ROOT, 'public');
const RENDERER_DIR = path.join(REPO_ROOT, 'renderer');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
});

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch (_) {}
  return '1.0.39';
}

function compilePattern(pattern) {
  const clean = String(pattern || '/').replace(/\/+$/, '') || '/';
  const rawSegments = clean === '/' ? [] : clean.slice(1).split('/');
  const segments = rawSegments.map((seg) => {
    if (seg.startsWith(':')) {
      return { param: seg.slice(1) };
    }
    return { literal: seg };
  });
  return { clean, segments };
}

class Router {
  constructor() {
    this.routes = [];
  }

  on(method, pattern, handler) {
    const upperMethod = String(method || 'GET').toUpperCase();
    const compiled = compilePattern(pattern);
    this.routes.push({ method: upperMethod, pattern, compiled, handler });
    return this;
  }

  match(method, pathname) {
    const upperMethod = String(method || 'GET').toUpperCase();
    const cleanPath = String(pathname || '/').replace(/\/+$/, '') || '/';
    const pathSegments = cleanPath === '/' ? [] : cleanPath.slice(1).split('/');
    let pathMatchedOtherMethod = false;

    for (const route of this.routes) {
      const { segments } = route.compiled;
      if (segments.length !== pathSegments.length) continue;

      const params = {};
      let matched = true;
      for (let i = 0; i < segments.length; i += 1) {
        const expected = segments[i];
        const actual = pathSegments[i];
        if (expected.param) {
          try {
            params[expected.param] = decodeURIComponent(actual);
          } catch (_) {
            matched = false;
            break;
          }
        } else if (expected.literal !== actual) {
          matched = false;
          break;
        }
      }

      if (!matched) continue;
      if (route.method === upperMethod) {
        return { handler: route.handler, params };
      }
      pathMatchedOtherMethod = true;
    }

    return { handler: null, params: null, methodNotAllowed: pathMatchedOtherMethod };
  }
}

function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(Object.assign(new Error('Request body too large'), { status: 413, code: 'PAYLOAD_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (_) {
        reject(Object.assign(new Error('Invalid JSON request body'), { status: 400, code: 'INVALID_JSON' }));
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendFileSafely(res, security, filePath, { isSlotFrame = false } = {}) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  let data;
  try {
    data = fs.readFileSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return security.sendError(res, 404, 'NOT_FOUND', 'File not found');
    }
    return security.sendError(res, 500, 'READ_ERROR', 'Unable to read static asset');
  }
  security.applySecurityHeaders(res, { isSlotFrame });
  res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': data.length });
  res.end(data);
}

function resolveInsideDir(rootDir, relPath) {
  const realRoot = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
  const candidate = path.resolve(realRoot, relPath);
  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) {
    return null;
  }
  if (!fs.existsSync(candidate)) return null;
  const realTarget = fs.realpathSync(candidate);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    return null;
  }
  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) return null;
  return realTarget;
}

function loadOptionalModule(relPath, allowMissing) {
  const fullPath = path.join(__dirname, relPath);
  if (allowMissing && !fs.existsSync(fullPath)) {
    return null;
  }
  return require(fullPath);
}

async function createWebServer(options = {}) {
  const host = String(options.host || contract.DEFAULT_HOST);
  const port = Number.isInteger(options.port) ? options.port : contract.DEFAULT_PORT;
  const runtimeRoot = path.resolve(
    options.runtimeRoot || defaultRuntimeRoot()
  );
  const dataDir = path.resolve(options.dataDir || REAL_DESKTOP_OPENBOT_DIR);
  const stateDir = path.resolve(options.stateDir || path.join(runtimeRoot, 'default'));
  const readonly = Boolean(options.readonly);
  const testEchoLlm = Boolean(options.testEchoLlm);
  const allowMissingRoutes = Boolean(options.allowMissingRoutes);

  // Set environment BEFORE requiring runtime-facade or route modules
  process.env.BOTSTUDIO_WEB_DATA_DIR = dataDir;
  process.env.BOTSTUDIO_WEB_RUNTIME_ROOT = runtimeRoot;
  process.env.BOTSTUDIO_WEB_STATE_DIR = stateDir;

  const sseHub = new SseHub();
  const governor = new DataGovernor({
    dataDir,
    desktopDataDir: options.desktopDataDir,
    runtimeRoot,
    isolated: options.isolated,
    readonly,
    sseHub,
  });
  await governor.init();

  const security = new SecurityManager({
    host,
    port,
    stateDir,
    dataDir,
    profileHash: governor.profileHash,
  });

  // This capability comes from the process bootstrap, never request or profile JSON.
  // Standalone native mode is constrained to the loopback-owned Web profile.
  const standaloneNativeHandoff = governor.mode==='ISOLATED_PROFILE' && ['127.0.0.1','::1'].includes(host) &&
    typeof options.nativeHandoffOwnerAction==='function' && typeof options.nativeHandoffReadiness==='function'
    ? options.nativeHandoffOwnerAction : null;
  const standaloneNativeReadiness=standaloneNativeHandoff ? options.nativeHandoffReadiness : null;

  // Require runtime-facade & route modules AFTER env + governor initialization
  const facadeMod = loadOptionalModule('./runtime-facade.js', allowMissingRoutes);
  let facade = null;
  if (facadeMod) {
    if (typeof facadeMod.createRuntimeFacade === 'function') {
      facade = facadeMod.createRuntimeFacade({
        dataDir,
        runtimeRoot,
        repoRoot: REPO_ROOT,
        governor,
        sseHub,
        testEchoLlm,
        standaloneNativeHandoff,standaloneNativeReadiness,
      });
    } else if (typeof facadeMod.RuntimeFacade === 'function') {
      facade = new facadeMod.RuntimeFacade({
        dataDir,
        runtimeRoot,
        repoRoot: REPO_ROOT,
        governor,
        sseHub,
        testEchoLlm,
        standaloneNativeHandoff,standaloneNativeReadiness,
      });
    }
    if (facade && typeof facade.init === 'function') {
      await facade.init();
    }
  }

  const router = new Router();
  let releasing = false;
  // Only a trusted local bootstrap can supply this optional review coordinator.
  const releaseReview=options.nativeHandoffReleaseReview;
  let releaseProof=null,releaseReviewRejected=false,releaseAttemptStamp=null;
  function readReleaseStamp(){
    try{
      const stamp=releaseReview.authorizationStamp();
      return typeof stamp==='string' && stamp.length ? stamp : null;
    }catch{return null;}
  }
  function clearReleaseReview(){
    const old=releaseProof;releaseProof=null;
    if(old)try{releaseReview.cancel(old.token);}catch{}
  }
  let releaseClosing = null;
  let admittedWrites = 0;
  let backgroundWrites = 0;
  function trackBackgroundWrite() {
    backgroundWrites++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      backgroundWrites--;
    };
  }
  const routeContext = { router, facade, governor, sseHub, security, contract, trackBackgroundWrite };

  const routeSpecs = [
    ['./routes/bots.js', 'registerBotsRoutes'],
    ['./routes/chat.js', 'registerChatRoutes'],
    ['./routes/bot-services.js', 'registerBotServices'],
    ['./routes/spaces-tasks.js', 'registerSpacesTasksRoutes'],
    ['./routes/skills-health-cas.js', 'registerSkillsHealthCasRoutes'],
  ];
  for (const [relFile, exportName] of routeSpecs) {
    const mod = loadOptionalModule(relFile, allowMissingRoutes);
    if (mod && typeof mod[exportName] === 'function') {
      mod[exportName](routeContext);
    }
  }

  const version = readPackageVersion();
  let boundPort = port;

  const server = http.createServer(async (req, res) => {
    try {
      if (!security.validateHostHeader(req)) {
        return security.sendError(res, 421, 'MISDIRECTED_REQUEST', 'Host header is not allowlisted.');
      }

      const method = String(req.method || 'GET').toUpperCase();
      const url = new URL(req.url || '/', `http://${req.headers.host}`);
      const pathname = url.pathname;

      if (/^\/api\/v1\/cas\/packs\/[^/]+\/frame$/.test(pathname)) {
        res._isSlotFrame = true;
      }

      // Auth endpoints
      if (pathname === contract.ENDPOINTS.AUTH_TICKET) {
        if (method !== 'POST') return security.sendError(res, 405, 'METHOD_NOT_ALLOWED', 'POST required');
        return security.handleAuthTicket(req, res);
      }
      if (pathname === contract.ENDPOINTS.AUTH_BOOTSTRAP) {
        if (method === 'GET') return security.handleAuthBootstrapGet(req, res, url);
        if (method === 'POST') return security.handleAuthBootstrapPost(req, res);
        return security.sendError(res, 405, 'METHOD_NOT_ALLOWED', 'GET or POST required');
      }

      // Shared browser ESM contract
      if (pathname === contract.ENDPOINTS.SHARED_CONTRACT && method === 'GET') {
        const src = contract.toBrowserEsmSource();
        security.applySecurityHeaders(res);
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(src);
        return;
      }

      // Public liveness & governor summary
      if (pathname === contract.ENDPOINTS.HEALTHZ && method === 'GET') {
        const counts = facade && typeof facade.getHealthCounts === 'function'
          ? await Promise.resolve(facade.getHealthCounts()).catch(() => ({ botCount: 0, spaceCount: 0 }))
          : { botCount: 0, spaceCount: 0 };
        const sseStats = sseHub.stats();
        return security.sendJson(res, 200, {
          ok: true,
          app: contract.APP_NAME,
          version,
          profileHash: governor.profileHash,
          mode: governor.mode,
          readonly: contract.isReadonlyMode(governor.mode),
          pid: process.pid,
          port: boundPort,
          botCount: Number.isInteger(counts?.botCount) ? counts.botCount : 0,
          spaceCount: Number.isInteger(counts?.spaceCount) ? counts.spaceCount : 0,
          abortedCount: sseStats.abortedCount,
          sse: sseStats,
        });
      }

      // Allowlisted vendor assets from <repoRoot>/renderer/
      if (pathname.startsWith('/vendor/openbot/') && method === 'GET') {
        const fileName = pathname.slice('/vendor/openbot/'.length);
        if (!/^openbot-[A-Za-z0-9._-]+\.(?:js|css)$/.test(fileName)) {
          return security.sendError(res, 404, 'NOT_FOUND', 'Vendor asset not allowlisted');
        }
        const resolved = resolveInsideDir(RENDERER_DIR, fileName);
        if (!resolved) {
          return security.sendError(res, 404, 'NOT_FOUND', 'Vendor asset not found');
        }
        return sendFileSafely(res, security, resolved);
      }

      // Authenticated API routes
      if (pathname.startsWith('/api/v1/')) {
        const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
        const allowTicketQuery =
          pathname === contract.ENDPOINTS.EVENTS ||
          /^\/api\/v1\/cas\/packs\/[^/]+\/frame$/.test(pathname);

        const auth = security.authenticateRequest(req, url, { allowTicketQuery, isMutating });
        if (!auth.ok) {
          return security.sendError(res, auth.status, auth.code, auth.message);
        }

        if (pathname === contract.ENDPOINTS.EVENTS && method === 'GET') {
          sseHub.subscribe(req, res, {
            sinceSeq: url.searchParams.get('sinceSeq'),
            helloPayload: { mode: governor.mode, profileHash: governor.profileHash },
          });
          return;
        }

        if (pathname === contract.ENDPOINTS.GOVERNOR_STATUS && method === 'GET') {
          return security.sendJson(res, 200, {
            ok: true,
            ...governor.status(),
            sse: sseHub.stats(),
          });
        }

        if (pathname === contract.ENDPOINTS.SESSION && method === 'GET') {
          const summary = facade && typeof facade.getSessionSummary === 'function'
            ? await Promise.resolve(facade.getSessionSummary()).catch(() => ({}))
            : {};
          return security.sendJson(res, 200, {
            ok: true,
            authenticated: true,
            authKind: auth.kind,
            csrfToken: auth.csrfToken || null,
            activeBotId: summary?.activeBotId || null,
            activeSpaceId: summary?.activeSpaceId || null,
            governor: governor.status(),
          });
        }

        if (isMutating && governor.mode === contract.GOVERNOR_MODES.FENCED_READONLY) {
          return security.sendError(
            res,
            423,
            'FENCED_READONLY',
            governor.fenceReason || 'Server is fenced in read-only mode.'
          );
        }

        const matched = router.match(method, pathname);
        if (!matched.handler) {
          if (matched.methodNotAllowed) {
            return security.sendError(res, 405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed on ${pathname}`);
          }
          return security.sendError(res, 404, 'NOT_FOUND', `Unknown API route: ${pathname}`);
        }

        const query = Object.fromEntries(url.searchParams.entries());
        if (isMutating && releasing) {
          req.resume();
          return security.sendError(res, 503, 'WEB_RELEASE_DRAINING', 'Web is temporarily paused for an update.');
        }
        // Admit before the first await. Existing handlers own their slot until
        // body parsing, dispatch and any awaited durable write have all settled.
        if (isMutating) admittedWrites++;
        try {
          const body = isMutating ? await readJsonBody(req) : undefined;
          await matched.handler({ req, res, params: matched.params, query, body, auth, url });
        } finally {
          if (isMutating) admittedWrites--;
        }
        return;
      }

      // Static files under web-replica/public/*
      if (method === 'GET' || method === 'HEAD') {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = resolveInsideDir(PUBLIC_DIR, rel);
        if (resolved) {
          return sendFileSafely(res, security, resolved);
        }
        return security.sendError(res, 404, 'NOT_FOUND', 'Resource not found');
      }

      return security.sendError(res, 404, 'NOT_FOUND', 'Route not found');
    } catch (err) {
      if (!res.headersSent && !res.writableEnded) {
        const status = Number.isInteger(err?.status) ? err.status : 500;
        const code = typeof err?.code === 'string' && err.code ? err.code : 'INTERNAL_ERROR';
        const message = status >= 500 ? 'Internal server error' : String(err?.message || 'Request failed');
        security.sendError(res, status, code, message);
      }
    }
  });

  async function listen() {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    boundPort = addr && typeof addr === 'object' ? addr.port : port;
    security.setBoundEndpoint({
      host,
      port: boundPort,
      profileHash: governor.profileHash,
      dataDir,
    });
    return {
      host,
      port: boundPort,
      baseUrl: `http://${host}:${boundPort}`,
      profileHash: governor.profileHash,
      mode: governor.mode,
    };
  }

  async function close() {
    clearReleaseReview();
    sseHub.close();
    await governor.close();
    await new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    });
  }

  // Host-only methods, deliberately not bound to an HTTP route or a signal.
  // The release caller may retry after outstanding work settles or cancel.
  function releaseDrainStatus() {
    const activeRuns = sseHub.stats().activeRuns;
    // Native turns are not counted by SSE. Only a synchronous, trusted
    // bootstrap health check can prove their exact workspace is drained.
    let nativeDrainUnverified = Boolean(standaloneNativeHandoff);
    if (nativeDrainUnverified && releasing && !admittedWrites && !backgroundWrites && !activeRuns &&
        typeof options.nativeHandoffReleaseIdle === 'function') {
      try {
        nativeDrainUnverified = releaseReview ? true : options.nativeHandoffReleaseIdle() !== true;
      } catch {}
    }
    return {draining: releasing, admittedWrites, backgroundWrites, activeRuns, nativeDrainUnverified,
      ready: releasing && !admittedWrites && !backgroundWrites && !activeRuns && !nativeDrainUnverified};
  }

  async function closeForRelease({deadline=performance.now()+5000}={}) {
    if(!releasing&&releaseReview&&standaloneNativeHandoff){
      releaseAttemptStamp=readReleaseStamp();
      releaseReviewRejected=releaseAttemptStamp===null;
    }
    releasing = true;
    if (releaseClosing) {
      await releaseClosing;
      return {closed:true};
    }
    if(releaseReview&&standaloneNativeHandoff&&!releaseReviewRejected && readReleaseStamp()!==releaseAttemptStamp){
      releaseReviewRejected=true;clearReleaseReview();
    }
    let status = releaseDrainStatus();
    if(releaseReview&&standaloneNativeHandoff && !status.admittedWrites && !status.backgroundWrites && !status.activeRuns){
      if(!releaseProof&&!releaseReviewRejected){
        try{
          const token=releaseReview.begin(deadline);
          if(token){
            const proof={token,ready:false};releaseProof=proof;
            Promise.resolve(releaseReview.prepare(token)).then(ok=>{
              if(releaseProof===proof && releasing)proof.ready=ok===true;
            },()=>{});
          }
        }catch{releaseReviewRejected=true;clearReleaseReview();}
      }
      status=releaseDrainStatus();
      if(releaseProof?.ready===true && !status.admittedWrites && !status.backgroundWrites && !status.activeRuns){
        // Consume only after final synchronous revalidation, with no await
        // between the claim and invocation of close below.
        let taken=false;
        try{taken=readReleaseStamp()===releaseAttemptStamp&&releaseReview.take(releaseProof.token)===true&&readReleaseStamp()===releaseAttemptStamp;}catch{}
        // A different approval cannot be picked up by polling under the
        // same release attempt. The owner must begin a separate attempt.
        if(!taken){releaseReviewRejected=true;clearReleaseReview();return {closed:false,...releaseDrainStatus()};}
        releaseProof=null;
        status={...status,ready:true,nativeDrainUnverified:false};
      }
    }
    if (!status.ready) return {closed:false, ...status};
    releaseClosing = close();
    await releaseClosing;
    return {closed:true};
  }

  function cancelReleaseDrain() {
    if (releaseClosing) return false;
    clearReleaseReview();
    releaseReviewRejected=false;releaseAttemptStamp=null;
    releasing = false;
    return true;
  }

  return {
    server,
    router,
    security,
    governor,
    sseHub,
    facade,
    listen,
    close,
    releaseDrainStatus,
    closeForRelease,
    cancelReleaseDrain,
    get port() { return boundPort; },
  };
}

module.exports = {
  createWebServer,
  Router,
  WEB_REPLICA_ROOT,
  REPO_ROOT,
  PUBLIC_DIR,
  RENDERER_DIR,
};
