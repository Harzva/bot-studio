'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { resolveOptionalPackModule, resolveOptionalPackPath } = require('./optional-runtime-packs');

const VERSION = '0.38.0';
const PINS = Object.freeze({
  binary: '92067848d0eeb9de76929fbd06a137af801b0ff6caedbb3109bd7a6cc84a1f9f',
  sdkDist: 'a060d8f9fa3c498f30ea8ddabc80e636d938eaef068666eea13b0ad351bb57c7',
  library: 'f627aa1c08544d954624b36ba2ddc76f08fea20f9b1d7ff0d0724c22c348354a',
  nodeRuntime: '67862e4fdeea00e5bc15495c709851eaad94d67aa7e679966e8c08001514903a',
});
const TOOLS = new Set(['check_permissions', 'list_apps', 'list_windows', 'get_window_state',
  'bring_to_front', 'click', 'type_text', 'press_key', 'hotkey', 'scroll', 'start_session', 'end_session']);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function failure(code, message) { return Object.assign(new Error(message), { code }); }
function abortError() { return failure('CUA_ABORTED', 'CUA caller aborted; dispatched work may still be running'); }
function bounded(promise, ms, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(failure('CUA_CLEANUP_UNKNOWN', `${label} did not finish within ${ms}ms`)), ms);
  })]).finally(() => clearTimeout(timer));
}
async function regularTrusted(file, directory = false) {
  // Never follow a symlink in an executable, SDK or private IPC path.
  const absolute = path.resolve(file);
  let cursor = path.parse(absolute).root;
  for (const part of absolute.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    const stat = await fs.lstat(cursor);
    if (stat.isSymbolicLink()) throw failure('CUA_UNTRUSTED_PATH', `Symbolic link refused: ${cursor}`);
  }
  const stat = await fs.lstat(absolute);
  if ((directory ? !stat.isDirectory() : !stat.isFile()) || (stat.mode & 0o022) ||
      (stat.uid !== process.getuid() && stat.uid !== 0)) {
    throw failure('CUA_UNTRUSTED_PATH', `Untrusted CUA path: ${absolute}`);
  }
  return stat;
}
async function digestFile(file, expected) {
  await regularTrusted(file);
  if (hash(await fs.readFile(file)) !== expected) throw failure('CUA_INTEGRITY', `CUA digest mismatch: ${file}`);
}
async function distDigest(root) {
  const entries = [];
  async function walk(dir) {
    await regularTrusted(dir, true);
    for (const name of (await fs.readdir(dir)).sort()) {
      const file = path.join(dir, name), stat = await fs.lstat(file);
      if (stat.isDirectory()) await walk(file);
      else { await regularTrusted(file); entries.push(path.relative(root, file).split(path.sep).join('/')); }
    }
  }
  await walk(path.join(root, 'dist'));
  const digest = crypto.createHash('sha256');
  for (const relative of entries.sort()) digest.update(`${relative}\0${hash(await fs.readFile(path.join(root, relative)))}\n`);
  return digest.digest('hex');
}
function findLocalSdkRootSync() {
  const candidates = require.resolve.paths('@trycua/cua-driver') || [];
  for (const base of candidates) {
    // FFI dlopen requires a physical path; ASAR's virtual filesystem cannot
    // load the adjacent dylib. The product unpacks all SDK dependencies.
    const physicalBase = base.replace(/\.asar([/\\])/, '.asar.unpacked$1');
    const candidate = path.join(physicalBase, '@trycua/cua-driver');
    try {
      require('node:fs').lstatSync(candidate);
      return { sdkRoot: candidate, entryPath: path.join(candidate, 'dist/index.js') };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const missing = new Error('Pinned @trycua/cua-driver is not installed');
  missing.code = 'MODULE_NOT_FOUND';
  throw missing;
}
async function loadVerifiedSdk({ userDataDir, fallbackRequire } = {}) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw failure('CUA_PLATFORM', 'This pinned CUA runtime supports macOS arm64 only');
  }
  if (typeof fallbackRequire === 'function') {
    return resolveOptionalPackModule('cua', '@trycua/cua-driver', { userDataDir, fallbackRequire });
  }
  const resolved = resolveOptionalPackPath('cua', '@trycua/cua-driver', {
    userDataDir,
    fallbackResolve: findLocalSdkRootSync,
  });
  if (resolved.source === 'pack') {
    return import(pathToFileURL(resolved.entryPath).href);
  }
  const sdkRoot = resolved.sdkRoot;
  await regularTrusted(path.join(sdkRoot, 'package.json'));
  const pkg = JSON.parse(await fs.readFile(path.join(sdkRoot, 'package.json'), 'utf8'));
  if (pkg.name !== '@trycua/cua-driver' || pkg.version !== VERSION || await distDigest(sdkRoot) !== PINS.sdkDist) {
    throw failure('CUA_INTEGRITY', 'CUA SDK version or distribution digest mismatch');
  }
  // Resolve the same platform package as the official node-runtime.js loader.
  const sdkRequire = createRequire(path.join(sdkRoot, 'dist/native/node-runtime.js'));
  const nativeManifest = sdkRequire.resolve('@trycua/cua-driver-darwin-arm64/package.json');
  await regularTrusted(nativeManifest);
  const nativePkg = JSON.parse(await fs.readFile(nativeManifest, 'utf8'));
  if (nativePkg.version !== VERSION) throw failure('CUA_INTEGRITY', 'CUA native package version mismatch');
  await digestFile(path.join(path.dirname(nativeManifest), 'libcua_driver_sdk.dylib'), PINS.library);
  await digestFile(path.join(path.dirname(nativeManifest), 'cua_driver_node_runtime.node'), PINS.nodeRuntime);
  return import(pathToFileURL(path.join(sdkRoot, 'dist/index.js')).href);
}

/** One host-owned embedded daemon. Never attaches to the system/default daemon.
 * testHooks is a dependency injection seam for unit tests, never agent arguments.
 */
function createCuaDriverClient({ runtimeRoot, stateRoot, hostBundleId, userDataDir,
  startupTimeoutMs = 10000, shutdownTimeoutMs = 5000, noOverlay = false, testHooks } = {}) {
  if ((!path.isAbsolute(runtimeRoot || '') && !path.isAbsolute(userDataDir || '')) || !path.isAbsolute(stateRoot || '') ||
      !/^[A-Za-z0-9][A-Za-z0-9.-]+$/.test(hostBundleId || '')) throw failure('CUA_CONFIG', 'Absolute runtime/state roots and host bundle ID are required');
  for (const value of [startupTimeoutMs, shutdownTimeoutMs]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 60000) throw failure('CUA_CONFIG', 'CUA lifecycle timeout must be 1..60000ms');
  }
  let phase = 'idle', revoked = false, host, driver, connection, instanceDir, startPromise, closePromise, exitPromise, lastError;
  const pending = new Set();
  const info = () => ({ status: phase, revoked, pendingCalls: pending.size,
    generation: connection?.generation, pid: connection?.pid, driverVersion: connection?.driverVersion,
    contractVersion: connection?.contractVersion, mcpProtocolVersion: connection?.mcpProtocolVersion,
    socketPath: connection?.socketPath, error: lastError?.code });
  function ensureActive() {
    if (revoked || phase !== 'running') throw failure('CUA_REVOKED', 'CUA runtime is not active');
  }
  function start() {
    if (revoked) return Promise.reject(failure('CUA_REVOKED', 'CUA runtime has been revoked'));
    if (startPromise) return startPromise;
    phase = 'starting';
    startPromise = (async () => {
      let binaryPath;
      if (runtimeRoot) {
        try {
          await regularTrusted(runtimeRoot, true);
          binaryPath = path.join(runtimeRoot, 'cua-driver');
          await digestFile(binaryPath, testHooks?.binarySha256 || PINS.binary);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          binaryPath = null;
        }
      }
      if (!binaryPath) {
        const resolvedBinary = resolveOptionalPackPath('cua', 'cua-driver', { userDataDir });
        binaryPath = resolvedBinary.entryPath;
        await digestFile(binaryPath, testHooks?.binarySha256 || PINS.binary);
      }
      const binaryStat = await fs.stat(binaryPath);
      if (!(binaryStat.mode & 0o100)) throw failure('CUA_INTEGRITY', 'CUA binary is not executable');
      await regularTrusted(stateRoot, true);
      const stateStat = await fs.stat(stateRoot);
      if (stateStat.uid !== process.getuid() || (stateStat.mode & 0o077)) throw failure('CUA_UNTRUSTED_PATH', 'CUA state root must be private and owned by this user');
      const sdk = await (testHooks?.loadSdk || (() => loadVerifiedSdk({ userDataDir, fallbackRequire: testHooks?.fallbackRequire })))();
      if (revoked) throw failure('CUA_REVOKED', 'CUA startup revoked');
      instanceDir = await fs.mkdtemp(path.join(stateRoot, 'c-'));
      await fs.chmod(instanceDir, 0o700);
      const socketPath = path.join(instanceDir, 'd.sock');
      if (Buffer.byteLength(socketPath) > 103) throw failure('CUA_SOCKET_PATH', 'Private CUA socket path is too long');
      try { await fs.lstat(socketPath); throw failure('CUA_UNTRUSTED_SOCKET', 'CUA socket already exists'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (revoked) throw failure('CUA_REVOKED', 'CUA startup revoked');
      host = sdk.EmbeddedCuaDriverHost.withOptions({ binaryPath, hostBundleId, socketPath,
        startupTimeoutMs: BigInt(startupTimeoutMs), shutdownTimeoutMs: BigInt(shutdownTimeoutMs),
        permissionMode: sdk.EmbeddedPermissionMode.Standard, approveCapabilityManifest: false,
        approveSessionPolicy: false, dangerouslyBypassApprovals: false, inheritStderr: false, noOverlay: noOverlay === true,
        environment: [
          ['CUA_DRIVER_RS_TELEMETRY_ENABLED', '0'], ['CUA_DRIVER_RS_UPDATE_CHECK', '0'],
          ['CUA_DRIVER_RS_HOME', instanceDir], ['TMPDIR', instanceDir],
        ].map(([name, value]) => ({ name, value })),
      });
      connection = await host.start();
      exitPromise = Promise.resolve(host.waitForExit(connection.generation));
      exitPromise.then(() => { if (!revoked) { revoked = true; phase = 'failed'; lastError = failure('CUA_EXITED', 'CUA daemon exited unexpectedly'); } },
        error => { if (!revoked) { revoked = true; phase = 'failed'; lastError = error; } });
      if (connection.socketPath !== socketPath || connection.driverVersion !== VERSION ||
          !connection.generation || !Number.isInteger(connection.pid) || connection.pid <= 0) {
        throw failure('CUA_PROVENANCE', 'CUA connection does not match private pinned runtime');
      }
      const socketStat = await fs.lstat(socketPath);
      if (!socketStat.isSocket() || socketStat.isSymbolicLink() || socketStat.uid !== process.getuid()) {
        throw failure('CUA_UNTRUSTED_SOCKET', 'CUA endpoint is not an owned private socket');
      }
      if (revoked) throw failure('CUA_REVOKED', 'CUA startup revoked');
      driver = sdk.CuaDriver.connect(socketPath);
      phase = 'running';
      return Object.freeze({ generation: connection.generation, pid: connection.pid,
        driverVersion: connection.driverVersion, contractVersion: connection.contractVersion,
        mcpProtocolVersion: connection.mcpProtocolVersion });
    })().catch(error => { lastError = error; if (!revoked) phase = 'failed'; throw error; });
    return startPromise;
  }
  function callTool(name, args = {}, { signal } = {}) {
    ensureActive();
    if (!TOOLS.has(name)) throw failure('CUA_TOOL_FORBIDDEN', `CUA tool is not permitted: ${name}`);
    if (signal?.aborted) return Promise.reject(abortError());
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw failure('CUA_ARGUMENTS', 'CUA tool arguments must be an object');
    const argumentsJson = JSON.stringify(args);
    // Do not cancel the underlying SDK future: caller abort is not physical input cancellation.
    const actual = Promise.resolve().then(() => { ensureActive(); return driver.callTool(name, argumentsJson); });
    pending.add(actual);
    actual.then(() => pending.delete(actual), () => pending.delete(actual));
    if (!signal) return actual;
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortError());
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
      actual.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }
  function close() {
    // Revocation must occur before returning a promise to the host.
    revoked = true;
    if (closePromise) return closePromise;
    phase = 'stopping';
    closePromise = (async () => {
      // Stop may cancel a start already inside Rust; if still verifying, revocation
      // prevents creating a host. Do not await pending input before killing it.
      if (driver) { driver.uniffiDestroy(); driver = undefined; }
      if (host) await bounded(Promise.resolve(host.stop()), shutdownTimeoutMs + 1000, 'CUA stop');
      if (startPromise) await bounded(startPromise.catch(() => undefined), startupTimeoutMs + shutdownTimeoutMs + 1000, 'CUA startup cancellation');
      if (host) await bounded(Promise.resolve(host.stop()), shutdownTimeoutMs + 1000, 'CUA final stop');
      let exit;
      if (connection) {
        exit = await bounded(exitPromise, shutdownTimeoutMs + 1000, 'CUA physical exit');
        if (!exit || exit.generation !== connection.generation) throw failure('CUA_CLEANUP_UNKNOWN', 'CUA physical exit generation mismatch');
      }
      if (host?.uniffiDestroy) host.uniffiDestroy();
      if (instanceDir) await fs.rm(instanceDir, { recursive: true, force: true });
      phase = 'closed';
      return Object.freeze({ confirmed: true, generation: connection?.generation, pid: connection?.pid, exit });
    })().catch(error => { phase = 'cleanup_unknown'; lastError = error; throw failure('CUA_CLEANUP_UNKNOWN', `CUA cleanup unconfirmed: ${error.message}`); });
    return closePromise;
  }
  return Object.freeze({ start, callTool, close, getInfo: info, get status() { return phase; } });
}
module.exports = { createCuaDriverClient, CUA_DRIVER_VERSION: VERSION, CUA_DRIVER_PINS: PINS };
