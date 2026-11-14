'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { createGunzip } = require('node:zlib');
const { acquireNodeInstanceLock } = require('./node-instance-lock');

const REGISTRY = 'https://registry.npmjs.org';
const CHANNELS = {
  1: { name: 'opencode-ai', platform: 'opencode-darwin-arm64' },
  2: { name: '@opencode/cli', platform: '@opencode/cli-darwin-arm64' }
};
const VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const ARCHIVE_MAX = 192 * 1024 ** 2;
const UNPACKED_MAX = 384 * 1024 ** 2;
const METADATA_MAX = 512 * 1024;
const OFFER_LIFETIME = 2 * 60 * 60 * 1000;
const TIMEOUT = 4 * 60 * 1000;
const DIGEST = /^[a-f0-9]{64}$/;
const NOFOLLOW = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const NEW_STATE = { schema: 1, revision: 0, activeVersion: null, previous: null };
const own = stat => !process.getuid || stat.uid === process.getuid();
const version = value => typeof value === 'string' && VERSION.test(value);
const major = value => version(value) ? Number(value.split('.')[0]) : 0;
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const failure = (code, message) => Object.assign(new Error(message), { code });
const integrity = message => failure('OPENCODE_RUNTIME_INTEGRITY', message);
const first = (a, b) => a.split('.').map(Number).findIndex((n, i) => n !== Number(b.split('.')[i]));
function newer(a, b) {
  if (!b) return true;
  const i = first(a, b);
  return i !== -1 && Number(a.split('.')[i]) > Number(b.split('.')[i]);
}
function exactKeys(object, keys) {
  return plain(object) && Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));
}
function directory(file, allowMissing = false) {
  let st;
  try { st = fs.lstatSync(file); }
  catch (e) { if (allowMissing && e.code === 'ENOENT') return null; throw e; }
  if (!st.isDirectory() || !own(st) || (st.mode & 0o077) !== 0) throw integrity('OpenCode 受管目录权限或类型不正确');
  return st;
}
function syncDirectory(dir) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function writePrivate(file, value, mode = 0o600) {
  const fd = fs.openSync(file, 'wx', mode);
  try { fs.writeFileSync(fd, value); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function readSmall(file, allowMissing = false) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || !own(st) || (st.mode & 0o077) !== 0 || st.size > 8192)
      throw integrity('OpenCode 状态文件不安全');
    const raw = fs.readFileSync(fd, 'utf8');
    if (!sameFile(st, fs.lstatSync(file))) throw integrity('OpenCode 状态文件在读取期间发生变化');
    return raw;
  } catch (e) { if (allowMissing && e.code === 'ENOENT' && fd === undefined) return null; throw e; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function parseJson(raw) {
  try { return JSON.parse(raw); } catch (_) { throw integrity('OpenCode 状态无法读取'); }
}
function parseState(raw) {
  if (raw === null) return { ...NEW_STATE };
  const s = parseJson(raw);
  if (!exactKeys(s, Object.keys(NEW_STATE)) || s.schema !== 1 || !Number.isSafeInteger(s.revision) || s.revision < 1 ||
      !(version(s.activeVersion) || s.activeVersion === null) ||
      !(s.previous === null || s.activeVersion !== null && exactKeys(s.previous, ['source', 'version']) &&
        ['managed', 'external'].includes(s.previous.source) &&
        (version(s.previous.version) || s.previous.version === null && s.previous.source === 'external') &&
        (s.previous.source !== 'managed' || s.previous.version !== s.activeVersion))) {
    throw integrity('OpenCode 状态格式不受支持');
  }
  return s;
}

async function request(fetch, url, signal) {
  const expected = new URL(url);
  if (expected.origin !== REGISTRY || expected.protocol !== 'https:' || expected.username || expected.password ||
      expected.search || expected.hash) throw failure('OPENCODE_UNTRUSTED_SOURCE', 'OpenCode 发布地址无效');
  const response = await fetch(url, { signal, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!response.ok || !response.body || response.redirected || response.url && response.url !== url)
    throw failure('OPENCODE_RELEASE_UNAVAILABLE', '无法读取 OpenCode 官方发布');
  return response;
}
async function metadata(fetch, url, signal) {
  const response = await request(fetch, url, signal);
  const pieces = []; let count = 0;
  for await (const chunk of response.body) {
    if ((count += chunk.length) > METADATA_MAX) throw failure('OPENCODE_RELEASE_UNAVAILABLE', 'OpenCode 发布元数据过大');
    pieces.push(Buffer.from(chunk));
  }
  return parseJson(Buffer.concat(pieces, count).toString());
}

async function findRelease(fetch, installed, signal) {
  const track = major(installed) || 2;
  const channel = CHANNELS[track];
  const umbrella = await metadata(fetch, REGISTRY + '/' + encodeURIComponent(channel.name) + '/latest', signal);
  const v = umbrella?.version;
  if (umbrella?.name !== channel.name || !version(v) || major(v) !== track ||
      umbrella.optionalDependencies?.[channel.platform] !== v) {
    throw failure('OPENCODE_RELEASE_UNAVAILABLE', 'OpenCode 发布或平台包不匹配');
  }
  if (!newer(v, installed)) return null;
  const exact = await metadata(fetch, REGISTRY + '/' + encodeURIComponent(channel.platform) + '/' + v, signal);
  const tarball = REGISTRY + '/' + channel.platform + '/-/' + channel.platform.split('/').pop() + '-' + v + '.tgz';
  const sri = exact?.dist?.integrity;
  if (exact?.name !== channel.platform || exact?.version !== v || exact.dist?.tarball !== tarball ||
      typeof sri !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(sri) || Buffer.from(sri.slice(7), 'base64').toString('base64') !== sri.slice(7)) {
    throw failure('OPENCODE_RELEASE_UNAVAILABLE', 'OpenCode 发布缺少可信的平台包校验值');
  }
  return { version: v, tarball, sri };
}
async function download(fetch, offer, file, signal) {
  const response = await request(fetch, offer.tarball, signal);
  const declared = response.headers?.get('content-length');
  if (declared !== undefined && declared !== null && (!/^\d{1,12}$/.test(declared) || +declared > ARCHIVE_MAX || +declared <= 0))
    throw failure('OPENCODE_ARTIFACT_SIZE', 'OpenCode 安装包大小超限');
  let count = 0;
  const digest = crypto.createHash('sha512');
  const limit = new Transform({ transform(bytes, _encoding, done) {
    if ((count += bytes.length) > ARCHIVE_MAX) return done(failure('OPENCODE_ARTIFACT_SIZE', 'OpenCode 安装包大小超限'));
    digest.update(bytes); done(null, bytes);
  } });
  await pipeline(response.body, limit, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
  if (!count || declared != null && +declared !== count || 'sha512-' + digest.digest('base64') !== offer.sri)
    throw integrity('OpenCode 安装包完整性校验失败');
}

// The package from the pinned npm registry is a plain ustar containing one
// executable. Parse only what is needed, never extract archive paths or links.
function tarText(bytes) {
  const nul = bytes.indexOf(0);
  return (nul < 0 ? bytes : bytes.subarray(0, nul)).toString('utf8');
}
function octal(bytes) {
  const value = tarText(bytes).trim();
  if (!/^[0-7]{1,12}$/.test(value)) throw integrity('OpenCode 安装包格式无效');
  return parseInt(value, 8);
}
async function extractExecutable(infile, outfile, signal) {
  const file = await fsp.open(outfile, 'wx', 0o500);
  const input = fs.createReadStream(infile, { flags: fs.constants.O_RDONLY | NOFOLLOW, signal });
  const gzip = createGunzip();
  input.on('error', e => gzip.destroy(e));
  input.pipe(gzip);
  const abort = () => gzip.destroy(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  const digest = crypto.createHash('sha256');
  const header = Buffer.alloc(512);
  let cursor = 0, remaining = 0, padding = 0, target = false, found = false;
  let size = 0, unpacked = 0, entries = 0, endBlocks = 0;
  try {
    for await (const chunk of gzip) {
      signal.throwIfAborted();
      if ((unpacked += chunk.length) > UNPACKED_MAX) throw integrity('OpenCode 安装包解压大小超限');
      for (let pos = 0; pos < chunk.length;) {
        if (remaining > 0) {
          const n = Math.min(remaining, chunk.length - pos);
          if (target) {
            const bytes = chunk.subarray(pos, pos+n);
            digest.update(bytes);
            for (let off = 0; off < bytes.length;) {
              const { bytesWritten } = await file.write(bytes, off);
              if (!bytesWritten) throw integrity('OpenCode 程序写入中断');
              off += bytesWritten;
            }
          }
          remaining -= n; pos += n;
        } else if (padding > 0) {
          const n = Math.min(padding, chunk.length - pos);
          padding -= n; pos += n;
        } else {
          const n = Math.min(header.length - cursor, chunk.length - pos);
          chunk.copy(header, cursor, pos, pos+n);
          cursor += n; pos += n;
          if (cursor !== 512) continue;
          cursor = 0;
          if (!header.some(byte => byte !== 0)) { endBlocks++; continue; }
          if (endBlocks || ++entries > 256 || tarText(header.subarray(257, 263)) !== 'ustar')
            throw integrity('OpenCode 安装包包含不支持的标头');
          let sum = 0;
          for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
          if (sum !== octal(header.subarray(148, 156))) throw integrity('OpenCode 安装包标头校验失败');
          const name = tarText(header.subarray(0, 100));
          const prefix = tarText(header.subarray(345, 500));
          if (prefix || !name.startsWith('package/') || name.includes('\\') || name.split('/').some(part => part === '..' || part === '.'))
            throw integrity('OpenCode 安装包包含不支持的路径');
          const type = header[156];
          remaining = octal(header.subarray(124, 136));
          padding = (512 - remaining % 512) % 512;
          if (!((type === 0 || type === 48) || type === 53 && remaining === 0) || remaining > UNPACKED_MAX)
            throw integrity('OpenCode 安装包包含不支持的文件类型');
          target = name === 'package/bin/opencode';
          if (target) {
            if (found || !remaining || type === 53) throw integrity('OpenCode 安装包的可执行文件无效');
            found = true; size = remaining;
          }
        }
      }
    }
    if (!found || remaining || padding || cursor || endBlocks < 2) throw integrity('OpenCode 安装包不完整');
    await file.sync();
    return { sha256: digest.digest('hex'), size };
  } finally {
    input.destroy(); gzip.destroy(); signal.removeEventListener('abort', abort);
    await file.close();
  }
}

function probeError() { return failure('OPENCODE_PROBE_FAILED', '新 OpenCode 未通过版本与 ACP 启动检查，仍使用原版本'); }
function probeCommand(bin, args, { env, cwd, signal, requestLine, verify }) {
  return new Promise((resolve, reject) => {
    let child, ended = false, settled = false, stdout = '';
    const finish = error => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal.removeEventListener('abort', abort);
      // These are our isolated checks, not a user session.
      if (!ended && child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {} }
      const done = () => error ? reject(error) : resolve();
      if (ended || !child?.pid) done(); else child.once('close', done);
    };
    const abort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(probeError()), 20000);
    timer.unref?.();
    if (signal.aborted) { abort(); return; }
    try { child = spawn(bin, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] }); }
    catch (_) { finish(probeError()); return; }
    signal.addEventListener('abort', abort, { once: true });
    child.on('error', () => finish(probeError()));
    child.stdin.on('error', () => {});
    child.stdout.on('data', bytes => {
      stdout += bytes.toString('utf8');
      if (stdout.length > 65536) { finish(probeError()); return; }
      if (requestLine) {
        let end;
        while ((end = stdout.indexOf('\n')) >= 0) {
          const line = stdout.slice(0, end); stdout = stdout.slice(end + 1);
          try {
            const msg = JSON.parse(line);
            if (msg.id === 1) { finish(verify(msg) ? null : probeError()); return; }
          } catch (_) {}
        }
      }
    });
    child.on('close', (code) => {
      ended = true;
      if (!settled) finish(!requestLine && code === 0 && verify(stdout) ? null : probeError());
    });
    if (requestLine) child.stdin.write(requestLine);
    else child.stdin.end();
  });
}
async function probe(bin, v, signal, dir) {
  const dirs = ['home', 'config', 'data', 'cache', 'state', 'tmp'];
  for (const name of dirs) await fsp.mkdir(path.join(dir, name), { mode: 0o700 });
  const env = {
    HOME: path.join(dir, 'home'), USERPROFILE: path.join(dir, 'home'),
    XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_DATA_HOME: path.join(dir, 'data'),
    XDG_CACHE_HOME: path.join(dir, 'cache'), XDG_STATE_HOME: path.join(dir, 'state'),
    TMPDIR: path.join(dir, 'tmp'), PATH: '/usr/bin:/bin', TERM: 'dumb',
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_DEFAULT_PLUGINS: '1'
  };
  const base = { env, cwd: path.join(dir, 'home'), signal };
  await probeCommand(bin, ['--version'], { ...base, verify: text => {
    const match = /^(?:opencode\s+)?v?(\d+\.\d+\.\d+)$/i.exec(text.trim()); return match?.[1] === v;
  } });
  await probeCommand(bin, ['acp'], {
    ...base,
    requestLine: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'Bot Studio version check', version: '1.0.0' } } }) + '\n',
    verify: msg => msg.jsonrpc === '2.0' && !msg.error && msg.result?.protocolVersion === 1
  });
}

class OpenCodeManagedRuntime {
  constructor({ dir, platform = process.platform, arch = process.arch, fetch = globalThis.fetch, now = Date.now,
    probeExecutable = probe, onChanged = () => {} } = {}) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || typeof fetch !== 'function' ||
        typeof now !== 'function' || typeof probeExecutable !== 'function' || typeof onChanged !== 'function') {
      throw new TypeError('OpenCode runtime requires an absolute private directory and valid services');
    }
    this.dir = dir;
    this.supported = platform === 'darwin' && arch === 'arm64';
    this.fetch = fetch; this.now = now; this.probe = probeExecutable; this.onChanged = onChanged;
    this.stateFile = path.join(dir, 'state.json');
    this.versions = path.join(dir, 'versions');
    this.fileCache = new Map();
    this.closed = false;
    this.poisoned = false;
    this.lifetime = new AbortController();
    this.checkTask = null;
    this.updateTask = null;
    this.checkedAt = null;
    this.checkFailed = false;
    this.offer = null;
    this.lastError = null;
  }

  _readState() {
    if (this.poisoned) throw integrity('OpenCode 更新结果待核对，请正常重开 Bot Studio');
    if (!directory(this.dir, true)) return { raw: null, state: { ...NEW_STATE } };
    const raw = readSmall(this.stateFile, true);
    return { raw, state: parseState(raw) };
  }

  _commit(old, next) {
    if (this._readState().raw !== old.raw || old.state.revision >= Number.MAX_SAFE_INTEGER)
      throw failure('OPENCODE_RUNTIME_CONFLICT', 'OpenCode 版本已变化，请刷新后重试');
    next.revision = old.state.revision + 1;
    const bytes = JSON.stringify(next) + '\n';
    const stage = path.join(this.dir, '.state-' + crypto.randomUUID());
    let committed = false;
    try {
      writePrivate(stage, bytes);
      fs.renameSync(stage, this.stateFile);
      committed = true;
      syncDirectory(this.dir);
      if (this._readState().raw !== bytes) throw integrity('OpenCode 版本切换未能核对');
    } catch (error) {
      if (committed) this.poisoned = true;
      throw error;
    } finally {
      if (!committed) { try { fs.unlinkSync(stage); } catch (_) {} }
    }
  }

  installedExecutable(v) {
    if (!this.supported || v === null) return null;
    if (!version(v)) throw integrity('OpenCode 受管版本标识无效');
    if (!directory(this.dir, true) || !directory(this.versions, true)) return null;
    const recordDir = path.join(this.versions, v);
    if (!directory(recordDir, true)) return null;
    const raw = readSmall(path.join(recordDir, 'receipt.json'));
    const record = parseJson(raw);
    if (!exactKeys(record, ['schema', 'version', 'sha256', 'size']) || record.schema !== 1 || record.version !== v ||
        !DIGEST.test(record.sha256) || !Number.isSafeInteger(record.size) || record.size <= 0 || record.size > UNPACKED_MAX)
      throw integrity('OpenCode 安装回执无效');
    const bin = path.join(recordDir, 'opencode');
    let fd;
    try {
      fd = fs.openSync(bin, fs.constants.O_RDONLY | NOFOLLOW);
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || !own(st) || (st.mode & 0o777) !== 0o500 || st.size !== record.size)
        throw integrity('OpenCode 受管程序的身份已变化');
      const cached = this.fileCache.get(v);
      if (!cached || cached.raw !== raw || !sameFile(cached.st, st)) {
        const hash = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024);
        for (let offset = 0; offset < st.size;) {
          const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, st.size - offset), offset);
          if (!n) throw integrity('OpenCode 受管程序读取不完整');
          hash.update(buffer.subarray(0, n)); offset += n;
        }
        if (hash.digest('hex') !== record.sha256 || !sameFile(st, fs.fstatSync(fd)))
          throw integrity('OpenCode 受管程序完整性校验失败');
        this.fileCache.set(v, { raw, st });
      }
      if (!sameFile(st, fs.lstatSync(bin))) throw integrity('OpenCode 受管程序在读取期间发生变化');
      return bin;
    } catch (e) {
      if (e?.code === 'OPENCODE_RUNTIME_INTEGRITY') throw e;
      throw integrity('OpenCode 受管程序无法核对');
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  versionForExecutable(file) {
    if (!this.supported || typeof file !== 'string' || !path.isAbsolute(file)) return null;
    const candidate = path.resolve(file);
    const relative = path.relative(this.versions, candidate);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
    const parts = relative.split(path.sep);
    if (parts.length !== 2 || !version(parts[0]) || parts[1] !== 'opencode')
      throw integrity('OpenCode 受管执行路径无效');
    const installed = this.installedExecutable(parts[0]);
    if (!installed || path.resolve(installed) !== candidate)
      throw integrity('OpenCode 受管执行路径无法核对');
    return parts[0];
  }

  isManagedExecutable(file) { return this.versionForExecutable(file) !== null; }

  activeExecutable() {
    if (!this.supported) return null;
    const { activeVersion } = this._readState().state;
    if (!activeVersion) return null;
    const exe = this.installedExecutable(activeVersion);
    if (!exe) throw integrity('当前受管 OpenCode 版本不存在');
    return exe;
  }

  status() {
    const result = {
      supported: this.supported, activeVersion: null, previousVersion: null, canRollback: false,
      previousSource: null, availableVersion: null, checking: !!this.checkTask, updating: !!this.updateTask,
      checkedAt: this.checkedAt, checkFailed: this.checkFailed, error: this.lastError
    };
    if (!this.supported) return result;
    try {
      const { activeVersion, previous } = this._readState().state;
      const current = { ...result, activeVersion, previousVersion: previous?.version ?? null,
        previousSource: previous?.source ?? null, canRollback: previous !== null };
      try { this.activeExecutable(); }
      catch (_) { return { ...current, error: 'OPENCODE_RUNTIME_INTEGRITY' }; }
      return { ...current, availableVersion: this.offer && this.now() - this.offer.at < OFFER_LIFETIME &&
          this.offer.managedVersion === activeVersion && newer(this.offer.version, activeVersion) ? this.offer.version : null };
    } catch (_) {
      return { ...result, error: 'OPENCODE_RUNTIME_INTEGRITY' };
    }
  }

  _emit() { try { this.onChanged(this.status()); } catch (_) {} }

  async check({ currentVersion } = {}) {
    if (!this.supported || this.closed || this.updateTask) return this.status();
    if (this.checkTask) return this.checkTask;
    let activeVersion;
    try { activeVersion = this._readState().state.activeVersion; this.activeExecutable(); }
    catch (_) { return this.status(); }
    // Empty means not installed. Nonempty and unrecognized means installed but
    // its version cannot be proven, so never advertise an upgrade in that case.
    const current = activeVersion || (currentVersion === undefined || currentVersion === null || currentVersion === '' ? null : currentVersion);
    if (current !== null && (!version(current) || !CHANNELS[major(current)])) {
      this.offer = null; this.checkFailed = true; this.checkedAt = this.now();
      this.lastError = 'OPENCODE_VERSION_UNKNOWN'; this._emit(); return this.status();
    }
    this.offer = null; this.checkFailed = false; this.lastError = null;
    const task = async () => {
      try {
        const release = await findRelease(this.fetch, current, AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(15000)]));
        this.checkedAt = this.now();
        if (release && this._readState().state.activeVersion === activeVersion)
          this.offer = { ...release, current, managedVersion: activeVersion, at: this.checkedAt };
      } catch (_) {
        this.checkFailed = true; this.lastError = 'OPENCODE_RELEASE_UNAVAILABLE'; this.checkedAt = this.now();
      } finally {
        this.checkTask = null; this._emit();
      }
      return this.status();
    };
    this.checkTask = task();
    this._emit();
    return this.checkTask;
  }

  _mutate(operation) {
    if (!this.supported || this.closed) return Promise.reject(failure('OPENCODE_RUNTIME_UNAVAILABLE', '此环境不支持 OpenCode 更新'));
    if (this.updateTask) return Promise.reject(failure('OPENCODE_RUNTIME_BUSY', 'OpenCode 正在更新'));
    this.lastError = null;
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(TIMEOUT)]);
    const run = async () => {
      let lock;
      try {
        // Validate before creating any directories or claiming the writer lock.
        this._readState();
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        directory(this.dir);
        lock = await acquireNodeInstanceLock(this.dir);
        signal.throwIfAborted();
        await operation(signal, this._readState());
      } catch (e) {
        let error;
        if (e?.code === 'NODE_HOME_LOCKED') error = failure('OPENCODE_RUNTIME_BUSY', 'OpenCode 版本目录正由另一窗口维护');
        else if (/^OPENCODE_/.test(e?.code || '')) error = e;
        else error = failure('OPENCODE_RUNTIME_UPDATE_FAILED', 'OpenCode 更新未完成');
        this.lastError = error.code;
        throw error;
      } finally {
        try { await lock?.release(); }
        finally { this.updateTask = null; this._emit(); }
      }
      return this.status();
    };
    this.updateTask = Promise.resolve().then(run);
    this._emit();
    return this.updateTask;
  }

  update({ version: requested, currentVersion } = {}) {
    const offer = this.offer;
    if (!version(requested) || !offer || requested !== offer.version || !this._offerCurrent(offer, currentVersion)) {
      return Promise.reject(failure('OPENCODE_OFFER_STALE', 'OpenCode 更新提示已失效，请重新检查'));
    }
    return this._mutate(async (signal, old) => {
      if (old.state.activeVersion !== offer.managedVersion || !this._offerCurrent(offer, currentVersion))
        throw failure('OPENCODE_OFFER_STALE', 'OpenCode 更新提示已失效，请重新检查');
      this.activeExecutable();
      fs.mkdirSync(this.versions, { mode: 0o700, recursive: true });
      directory(this.versions);
      const scratch = await fsp.mkdtemp(path.join(this.dir, '.stage-'));
      try {
        const already = this.installedExecutable(requested);
        const liveProbe = path.join(scratch, 'probe');
        await fsp.mkdir(liveProbe, { mode: 0o700 });
        if (already) {
          // Preserve its identity for pinned sessions; do not reinstall over an existing version.
          await this.probe(already, requested, signal, liveProbe);
        } else {
          const archive = path.join(scratch, 'package.tgz');
          const artifact = path.join(scratch, 'artifact');
          await fsp.mkdir(artifact, { mode: 0o700 });
          const bin = path.join(artifact, 'opencode');
          await download(this.fetch, offer, archive, signal);
          const seal = await extractExecutable(archive, bin, signal);
          await this.probe(bin, requested, signal, liveProbe);
          signal.throwIfAborted();
          writePrivate(path.join(artifact, 'receipt.json'), JSON.stringify({ schema: 1, version: requested, ...seal }) + '\n', 0o400);
          syncDirectory(artifact);
          await fsp.rename(artifact, path.join(this.versions, requested));
          syncDirectory(this.versions);
          if (!this.installedExecutable(requested)) throw integrity('新 OpenCode 安装未能回读');
        }
        signal.throwIfAborted();
        if (!this._offerCurrent(offer, currentVersion))
          throw failure('OPENCODE_OFFER_STALE', 'OpenCode 更新提示已失效，请重新检查');
        this._commit(old, { ...old.state, activeVersion: requested, previous: old.state.activeVersion
          ? { source: 'managed', version: old.state.activeVersion }
          : { source: 'external', version: offer.current } });
        this.offer = null;
      } finally {
        // Only this request's scratch is removed. Installed and previous versions are retained.
        await fsp.rm(scratch, { recursive: true, force: true }).catch(() => {});
      }
    });
  }

  _offerCurrent(offer, currentVersion) {
    return this.offer === offer && this.now() - offer.at < OFFER_LIFETIME && (offer.managedVersion !== null ||
      currentVersion === undefined || (currentVersion || null) === offer.current);
  }

  rollback({ verifyExternal } = {}) {
    return this._mutate(async (signal, old) => {
      const { previous } = old.state;
      if (!previous) throw failure('OPENCODE_ROLLBACK_UNAVAILABLE', '没有可回退的 OpenCode 版本');
      const target = previous.source === 'managed' ? previous.version : null;
      if (target && !this.installedExecutable(target)) throw integrity('可回退的 OpenCode 版本不存在');
      if (previous.source === 'external' && previous.version !== null && verifyExternal) {
        await verifyExternal(previous.version, signal);
      }
      signal.throwIfAborted();
      this._commit(old, { ...old.state, activeVersion: target, previous: null });
      this.offer = null; this.lastError = null;
    });
  }

  async close() {
    this.closed = true;
    this.lifetime.abort();
    await Promise.allSettled([this.checkTask, this.updateTask].filter(Boolean));
  }
}

module.exports = { OpenCodeManagedRuntime };
