'use strict';

// Thin adapter to Harzva/codexhome-manager. That CLI is the only writer of its
// registry; OpenBot never parses credentials or invents a second Home registry.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { findBin } = require('./agents');
const fail = (code, message) => Object.assign(new Error(message), { code });
const validId = id => typeof id === 'string' && /^[a-f0-9]{12}$/.test(id);
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text = (value, limit = 160) => typeof value === 'string' && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value);

function directoryPin(target, mustExist) {
  let current = target;
  for (;;) {
    try {
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(current) !== current) throw new Error('Directory identity');
      return { path: current, identity: `${stat.dev}:${stat.ino}` };
    } catch (error) {
      if (mustExist || error.code !== 'ENOENT' || path.dirname(current) === current) throw fail('CODEXHOME_PLAN_CHANGED', 'Home 目录已变化，请重新选择并预览。');
      current = path.dirname(current);
    }
  }
}
function checkDirectoryPin(pin) {
  const current = directoryPin(pin.path, true);
  if (current.identity !== pin.identity) throw fail('CODEXHOME_PLAN_CHANGED', 'Home 目录已变化，请重新预览。');
}

function homeDescriptor(row, managedRoot) {
  if (!validId(row?.id) || !text(row.path, 4096) || !path.isAbsolute(row.path)) throw fail('CODEXHOME_INVALID_REPORT', 'Home 注册记录无效。');
  let stat;
  try {
    stat = fs.lstatSync(row.path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(row.path) !== row.path ||
        process.getuid && stat.uid !== process.getuid()) throw new Error('Unowned home');
  } catch (_) { throw fail('CODEXHOME_SOURCE_CHANGED', 'Home 目录不可用或已改变，请重新检查。'); }
  return { id: row.id, path: row.path, identity: `${stat.dev}:${stat.ino}`,
    ...(row.origin === 'created' && path.dirname(row.path) === managedRoot ? { credentialStore: 'file' } : {}) };
}

function cliEnvironment(userHome, registryPath, env) {
  const result = { HOME: userHome, USERPROFILE: userHome, PATH: env.PATH || '/usr/bin:/bin',
    LANG: env.LANG || 'en_US.UTF-8', CODEXHOME_REGISTRY: registryPath };
  for (const key of ['TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'WINDIR', 'CODEXHOME_PATHS', 'CODEX_HOME']) {
    if (typeof env[key] === 'string') result[key] = env[key];
  }
  return result;
}

class CodexHomeBridge {
  constructor({ home, userHome = os.homedir(), registryPath, managedRoot, bin, env = process.env,
    spawnChild = spawn, assertOpen = () => {}, timeoutMs = 15000 } = {}) {
    if (!home || !path.isAbsolute(home)) throw fail('CODEXHOME_INVALID_INPUT', '需要本机应用目录。');
    Object.assign(this, { home, userHome, env, spawnChild, assertOpen, timeoutMs });
    this.registryPath = registryPath || env.CODEXHOME_REGISTRY || path.join(userHome, '.codexhome', 'registry.json');
    // Codex owns SQLite/WAL, sockets and helper symlinks. Keep those outside the
    // strict OpenBot business-profile archive, as with terminal CLI homes.
    this.managedRoot = managedRoot || home + '.codex-homes';
    if (![this.registryPath, this.managedRoot].every(p => text(p, 4096) && path.isAbsolute(p))) throw fail('CODEXHOME_INVALID_INPUT', 'Home 路径必须是本机绝对路径。');
    this.bin = bin || env.OPENBOT_CODEXHOME_BIN || path.join(__dirname, '../vendor/codexhome-manager/bin', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'codexhome.exe' : 'codexhome');
    this.bin = this.bin.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
    if (!bin && !env.OPENBOT_CODEXHOME_BIN && !fs.existsSync(this.bin)) this.bin = findBin('codexhome', env.PATH || path.delimiter);
    this.children = new Set(); this.plans = new Map(); this.queue = Promise.resolve(); this.closed = false;
  }
  check() {
    this.assertOpen();
    if (this.closed) throw fail('CODEXHOME_CLOSED', 'Codex Home 管理器已关闭。');
  }
  executable() {
    try {
      if (!this.bin || !path.isAbsolute(this.bin)) throw new Error('No CLI');
      const file = fs.realpathSync(this.bin), stat = fs.statSync(file);
      fs.accessSync(file, fs.constants.X_OK);
      if (!stat.isFile()) throw new Error('No executable');
      return { path: file, identity: [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(':') };
    } catch (_) { throw fail('CODEXHOME_CLI_MISSING', '未找到 CodexHome Manager，请安装包含此组件的 Bot Studio 版本。'); }
  }
  available() { try { this.executable(); return true; } catch (_) { return false; } }
  call(args) {
    this.check();
    const selected = this.executable();
    return new Promise((resolve, reject) => {
      let child, output = '', bytes = 0, reason, settled = false, timer, killer;
      const stop = error => {
        reason ||= error;
        try { child?.kill('SIGTERM'); } catch (_) {}
        killer ||= setTimeout(() => { try { child?.kill('SIGKILL'); } catch (_) {} }, 500);
        killer.unref?.();
      };
      const finish = (error, result) => {
        if (settled) return; settled = true;
        clearTimeout(timer); clearTimeout(killer); if (child) this.children.delete(child);
        if (error) reject(error); else resolve(result);
      };
      try {
        this.check();
        child = this.spawnChild(selected.path, ['--registry', this.registryPath, '--json', ...args], {
          cwd: this.userHome, env: cliEnvironment(this.userHome, this.registryPath, this.env), stdio: ['ignore', 'pipe', 'pipe'] });
        this.children.add(child);
        timer = setTimeout(() => stop(fail('CODEXHOME_TIMEOUT', 'Home 管理器未及时响应，请重试。')), this.timeoutMs);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => { bytes += Buffer.byteLength(chunk); if (bytes > 2 * 1024 * 1024) stop(fail('CODEXHOME_OUTPUT_LIMIT', 'Home 列表超过安全读取范围。')); else output += chunk; });
        child.stderr.on('data', () => {}); // Do not retain CLI diagnostics or config contents.
        child.once('error', () => finish(fail('CODEXHOME_PROCESS_FAILED', '无法启动 Home 管理器。')));
        child.once('close', code => {
          if (reason) return finish(reason);
          try {
            this.check();
            if (this.executable().identity !== selected.identity) throw fail('CODEXHOME_CLI_CHANGED', 'Home 管理器执行文件已改变。');
            const result = JSON.parse(output);
            if (code !== 0 || result?.ok !== true) throw fail('CODEXHOME_REJECTED', '操作未完成。请检查目录是否可用、别名是否已被占用，再重新预览。');
            finish(null, result);
          } catch (error) { finish(error.code ? error : fail('CODEXHOME_INVALID_REPORT', 'Home 管理器返回了无效结果。')); }
        });
      } catch (error) { finish(error); }
    });
  }
  async list() {
    const result = await this.call(['registry', 'list']);
    if (result.schemaVersion !== 'codexhome.registry-report.v1' || !Number.isSafeInteger(result.revision) ||
        !Array.isArray(result.homes) || result.homes.length > 128 || result.safety?.readsAuthContents !== false || result.safety?.includesSecrets !== false) {
      throw fail('CODEXHOME_INVALID_REPORT', 'Home 注册表版本或安全边界不受支持。');
    }
    const homes = result.homes.map(row => {
      if (!validId(row.id) || !text(row.alias, 33) || !text(row.label, 160) || !text(row.path, 4096) || !path.isAbsolute(row.path)) throw fail('CODEXHOME_INVALID_REPORT', 'Home 注册记录无效。');
      return { id: row.id, alias: row.alias, label: row.label, path: row.path, origin: row.origin,
        available: row.available === true, hasAuth: row.summary?.hasAuth === true, hasConfig: row.summary?.hasConfig === true };
    });
    return { revision: result.revision, homes };
  }
  async resolveHome(id) {
    if (!validId(id)) throw fail('CODEXHOME_INVALID_INPUT', '请选择已登记的 Home。');
    const { homes } = await this.list(), row = homes.find(value => value.id === id);
    if (!row || !row.available) throw fail('CODEXHOME_UNAVAILABLE', '绑定的 Home 已不可用，没有切换到默认账号。');
    return homeDescriptor(row, this.managedRoot);
  }
  async scan() {
    const result = await this.call(['scan']);
    if (result.schemaVersion !== 'codexhome.discovery.v1' || !Array.isArray(result.homes) || result.homes.length > 128 ||
        result.safety?.readsAuthContents !== false || result.safety?.includesSecrets !== false) throw fail('CODEXHOME_INVALID_REPORT', 'Home 发现结果无效。');
    return result.homes.map(row => {
      if (!validId(row.id) || !text(row.path, 4096) || !text(row.label)) throw fail('CODEXHOME_INVALID_REPORT', 'Home 发现结果无效。');
      return { id: row.id, label: row.label, path: row.path, hasAuth: row.hasAuth === true };
    });
  }
  async plan(input) {
    this.check();
    if (!input || typeof input !== 'object' || Array.isArray(input) || ![null, Object.prototype].includes(Object.getPrototypeOf(input)) ||
        Reflect.ownKeys(input).some(key => !['kind', 'alias', 'label', 'path'].includes(key) || Object.getOwnPropertyDescriptor(input, key).get || Object.getOwnPropertyDescriptor(input, key).set) ||
        !['create', 'import'].includes(input.kind) || input.label !== undefined && typeof input.label !== 'string') throw fail('CODEXHOME_INVALID_INPUT', '请选择创建或导入 Home。');
    const alias = typeof input.alias === 'string' ? input.alias.replace(/^@?/, '@').toLowerCase() : '';
    const label = input.label?.trim() || alias.slice(1);
    if (!/^@[a-z][a-z0-9-]{1,31}$/.test(alias) || !text(label, 80) || !label) throw fail('CODEXHOME_INVALID_INPUT', '别名需为 2–32 个小写字母、数字或连字符，并以字母开头。');
    const target = input.kind === 'create' ? path.join(this.managedRoot, alias.slice(1)) : input.path;
    if (!text(target, 4096) || !path.isAbsolute(target) || input.kind === 'create' && input.path && input.path !== target) throw fail('CODEXHOME_INVALID_INPUT', '新 Home 使用应用管理目录；导入请选择已有绝对路径。');
    const args = input.kind === 'create' ? ['home', 'create', alias, '--path', target, '--label', label]
      : ['home', 'import', target, '--alias', alias, '--label', label];
    const pin = directoryPin(target, input.kind === 'import');
    const preview = await this.call([...args, '--dry-run']);
    checkDirectoryPin(pin);
    this.validatePreview(preview, input.kind, true);
    const id = crypto.randomUUID();
    for (const [key, value] of this.plans) if (value.expires < Date.now()) this.plans.delete(key);
    if (this.plans.size >= 20) throw fail('CODEXHOME_PLAN_LIMIT', '请先完成或关闭已有 Home 预览。');
    this.plans.set(id, { args, preview, pin, digest: digest(preview), expires: Date.now() + 600000 });
    return { id, kind: input.kind, alias, label, path: preview.entry.path, actions: preview.plannedActions, warnings: preview.warnings };
  }
  validatePreview(value, kind, dryRun) {
    if (value.schemaVersion !== 'codexhome.home-mutation.v1' || value.action !== kind || value.dryRun !== dryRun ||
        !validId(value.entry?.id) || !text(value.entry.path, 4096) || !Array.isArray(value.plannedActions) || !Array.isArray(value.warnings) ||
        [...value.plannedActions, ...value.warnings].some(item => !text(item, 4096))) throw fail('CODEXHOME_INVALID_REPORT', 'Home 变更预览无效。');
  }
  apply(planId) {
    const job = this.queue.catch(() => {}).then(async () => {
      this.check();
      const plan = this.plans.get(planId); this.plans.delete(planId);
      if (!plan || plan.expires < Date.now()) throw fail('CODEXHOME_PLAN_EXPIRED', '预览已失效，请重新预览。');
      checkDirectoryPin(plan.pin);
      const preview = await this.call([...plan.args, '--dry-run']);
      if (digest(preview) !== plan.digest) throw fail('CODEXHOME_PLAN_CHANGED', 'Home 注册表或目录已变化，请重新预览。');
      this.check(); checkDirectoryPin(plan.pin);
      const result = await this.call(plan.args);
      this.validatePreview(result, preview.action, false);
      if (result.entry.id !== preview.entry.id || result.entry.path !== preview.entry.path) throw fail('CODEXHOME_MUTATION_MISMATCH', 'Home 结果与预览不一致，请检查后再使用。');
      if (result.action === 'create' && process.platform !== 'win32') {
        directoryPin(this.managedRoot, true);
        fs.chmodSync(this.managedRoot, 0o700); fs.chmodSync(result.entry.path, 0o700);
      }
      return { homeId: result.entry.id, revision: result.registryRevision };
    });
    this.queue = job.catch(() => {});
    return job;
  }
  isBusy() { return this.children.size > 0; }
  async close() {
    this.closed = true; this.plans.clear();
    await Promise.all([...this.children].map(child => new Promise(resolve => {
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 500);
      child.once('close', () => { clearTimeout(timer); resolve(); });
      try { child.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
    })));
  }
}
module.exports = { CodexHomeBridge, homeDescriptor, cliEnvironment, validId };
