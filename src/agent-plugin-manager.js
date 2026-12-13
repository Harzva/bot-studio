'use strict';

// This is a host service, never a model dependency directly. The caller owns
// instance/root authorization; the manager owns artifact admission and CAS.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { fileURLToPath } = require('node:url');
const { acquireNodeInstanceLock } = require('./node-instance-lock');
const { writeJson, validBotId } = require('./persistence');
const { resolveDshRuntimeModule, resolveDshNodeExecutable } = require('./dsh-module');
const git = require('./agent-plugin-git.cjs');
const { inspectDshBundle, validateToolSchemas } = require('./dsh-plugin-inspect.cjs');
const SCHEMA = 'openbot.agent-plugin-catalog/1';
const REGISTRY = 'https://registry.npmjs.org/';
const CATALOG_FILE = 'catalog.json';
const LIMIT = 1024 * 1024;
const MAX_PLUGINS = 50;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hash = data => createHash('sha256').update(data).digest('hex');
const clone = value => JSON.parse(JSON.stringify(value));
const resolvedCapabilityId = id => id.length <= 115 ? id + '.plugin-tools' : 'hub-tools.' + hash(id);
function fail(message, code = 'PLUGIN_SETTINGS_INVALID') { throw Object.assign(new Error(message), { code }); }
function check(signal) { signal?.throwIfAborted(); }
function data(value, depth = 0) {
  if (depth > 16) fail('插件设置嵌套过深。');
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return value;
  if (!value || typeof value !== 'object' || ![Object.prototype, Array.prototype].includes(Object.getPrototypeOf(value))) fail('插件设置必须是普通 JSON 数据。');
  const keys = Reflect.ownKeys(value);
  if (Array.isArray(value)) {
    if (value.length > 1000 || keys.length !== value.length + 1) fail('插件列表无效。');
    return Array.from({ length: value.length }, (_, index) => {
      const d = Object.getOwnPropertyDescriptor(value, String(index)); if (!d || !Object.hasOwn(d, 'value')) fail('插件列表不能有 getter 或空项。');
      return data(d.value, depth + 1);
    });
  }
  if (keys.length > 1000) fail('插件配置字段过多。');
  return Object.fromEntries(keys.map(key => {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || ['__proto__', 'prototype', 'constructor', 'toJSON'].includes(key) || !d || !Object.hasOwn(d, 'value')) fail('插件配置包含非数据字段。');
    return [key, data(d.value, depth + 1)];
  }));
}
function object(value, allowed, required = []) {
  const copy = data(value);
  if (!copy || Array.isArray(copy) || typeof copy !== 'object' || Object.keys(copy).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(copy, key))) fail('插件请求字段不完整或包含未知字段。');
  return copy;
}
function command(value, allowed, required) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) fail('插件请求必须是普通数据。');
  const raw = {}; let signal;
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !descriptor || !Object.hasOwn(descriptor, 'value')) fail('插件请求不能包含 getter。');
    if (key === 'signal') signal = descriptor.value;
    else raw[key] = descriptor.value;
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) fail('插件取消信号无效。');
  return { input: object(raw, allowed, required), signal };
}
function publicError(error) {
  if (typeof error?.code === 'string' && /^(?:PLUGIN_|MARKETPLACE_|PROFILE_|BOT_SETTINGS_|SETTINGS_|ORG_|STALE_REVISION$|ABORTED$|SCOPE_DENIED$|FORBIDDEN$)/.test(error.code)) return error;
  return Object.assign(new Error('插件资料校验或配置失败，未确认的操作没有自动重试。'),
    { code: typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code) ? error.code : 'PLUGIN_SETTINGS_FAILED' });
}
function https(value) {
  let url; try { url = new URL(value); } catch (_) { fail('插件索引 URL 无效。'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.port && url.port !== '443' ||
      url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) || url.hostname.includes(':')) {
    fail('插件索引必须是公开 HTTPS 地址，不能包含凭据、参数、片段或本机地址。');
  }
  return url.href;
}
function resolvedUrl(value) {
  const url = new URL(https(value));
  if (url.origin !== 'https://dsh.fish' || !/^\/api\/v1\/artifacts\/[^/]+\/install-plan$/.test(url.pathname)) fail('插件解析来源必须是 dsh.fish 安装计划。');
  return url.href;
}
function regular(file, maximum = LIMIT, privateFile = true) {
  let before; try { before = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maximum ||
      process.getuid && before.uid !== process.getuid() || privateFile && before.mode & 0o077) fail('插件资料必须是本人拥有的安全普通文件。', 'PLUGIN_CATALOG_UNSAFE');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (stat.ino !== before.ino || stat.dev !== before.dev || stat.size > maximum) fail('插件资料读取期间发生变化。', 'PLUGIN_CATALOG_UNSAFE');
    const bytes = Buffer.alloc(maximum + 1); let length = 0, count;
    while (length < bytes.length && (count = fs.readSync(fd, bytes, length, bytes.length - length, null))) length += count;
    if (length > maximum) fail('插件资料超过大小上限。');
    const after = fs.lstatSync(file);
    if (after.ino !== before.ino || after.dev !== before.dev || after.mtimeMs !== before.mtimeMs || after.size !== before.size) fail('插件资料读取期间发生变化。', 'PLUGIN_CATALOG_UNSAFE');
    return bytes.subarray(0, length);
  } finally { fs.closeSync(fd); }
}
function directory(dir, create = false) {
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || process.getuid && stat.uid !== process.getuid() || stat.mode & 0o077) fail('插件目录必须为本人私有目录。', 'PLUGIN_CATALOG_UNSAFE');
}
function capabilities(input) {
  const list = data(input);
  if (!Array.isArray(list) || !list.length || list.length > 50) fail('插件需提供有限的宿主审核能力清单。');
  const ids = new Set(), tools = new Set();
  return list.map(raw => {
    const item = object(raw, ['id', 'title', 'tools', 'taskTypes'], ['id', 'title', 'tools']);
    if (!ID.test(item.id) || ids.has(item.id) || typeof item.title !== 'string' || !item.title.trim() || item.title.length > 300 ||
        !Array.isArray(item.tools) || item.tools.length > 100 || new Set(item.tools).size !== item.tools.length ||
        item.tools.some(tool => typeof tool !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/.test(tool))) fail('插件能力或工具声明无效。');
    ids.add(item.id);
    for (const tool of item.tools) { if (tools.has(tool)) fail('插件能力工具重复。'); tools.add(tool); }
    if (item.taskTypes !== undefined && (!Array.isArray(item.taskTypes) || !item.taskTypes.length || item.taskTypes.length > 32 ||
        item.taskTypes.some(type => typeof type !== 'string' || !ID.test(type)) || new Set(item.taskTypes).size !== item.taskTypes.length)) fail('插件任务类型无效。');
    return item;
  });
}
function declaresWorkbench(review) {
  return Array.isArray(review.workbench?.panels) && review.workbench.panels.length > 0;
}
function selectReviewedToolSchemas(toolSchemas, reviewedCapabilities) {
  const names = new Set(reviewedCapabilities.flatMap(capability => capability.tools));
  const selected = toolSchemas.filter(tool => names.has(tool.name));
  if (!names.size || selected.length !== names.size) {
    fail('已检查工具与工作台的能力声明不匹配。', 'PLUGIN_TOOL_SCHEMA_INVALID');
  }
  return selected;
}
function publicEntry(record) {
  return { id: record.entry.id, version: record.entry.version, capabilities: clone(record.entry.capabilities),
    source: { indexUrl: record.receipt.indexUrl, indexSha256: record.receipt.indexSha256,
      packageName: record.receipt.packageName, version: record.receipt.version, integrity: record.receipt.integrity,
      bundleSha256: record.receipt.bundleSha256,
      ...(record.receipt.sourceType === 'git' ? { type: 'git', git: clone(record.receipt.source), archiveSha256: record.receipt.archiveSha256 }
        : record.indexSnapshotSha256 ? { type: 'npm' } : {}) },
    ...(record.indexSnapshotSha256 ? { toolSchemas: clone(record.toolSchemas), resolved: true } : {}) };
}
function validateState(value) {
  const input = object(value, ['schema', 'revision', 'records'], ['schema', 'revision', 'records']);
  if (input.schema !== SCHEMA || !Number.isSafeInteger(input.revision) || input.revision < 0 || !Array.isArray(input.records) || input.records.length > MAX_PLUGINS) fail('插件目录格式无效。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED');
  const ids = new Set();
  for (const raw of input.records) {
    const record = object(raw, ['receipt', 'review', 'entry', 'indexSnapshotSha256', 'toolSchemas'], ['receipt', 'review', 'entry']);
    const review = object(record.review, ['id', 'capabilities', 'workbench'], ['id', 'capabilities']);
    if (!ID.test(review.id) || ids.has(review.id) || !record.receipt || !record.entry || record.entry.id !== review.id) fail('插件目录身份无效。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED');
    capabilities(review.capabilities); ids.add(review.id);
    const hasSchemas = Object.hasOwn(record, 'toolSchemas');
    if (Object.hasOwn(record, 'indexSnapshotSha256')) {
      if (!hasSchemas || !HASH.test(record.indexSnapshotSha256) || record.indexSnapshotSha256 !== record.receipt.indexSha256 ||
          resolvedUrl(record.receipt.indexUrl) !== record.receipt.indexUrl || review.capabilities.length !== 1 ||
          review.capabilities[0].id !== resolvedCapabilityId(review.id) ||
          JSON.stringify(validateToolSchemas(record.toolSchemas).map(tool => tool.name)) !== JSON.stringify(review.capabilities[0].tools)) {
        fail('插件解析回执与工具清单不一致。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED');
      }
    } else if (hasSchemas) {
      const schemas = validateToolSchemas(record.toolSchemas);
      if (!declaresWorkbench(review) || selectReviewedToolSchemas(schemas, review.capabilities).length !== schemas.length) {
        fail('工作台工具清单与已审核能力不一致。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED');
      }
    }
  }
  return input;
}

/** Discover only installed Node/npm pairs, never an executable supplied by a manifest. */
function discoverPreparationNode() {
  let accountHome = ''; try { accountHome = os.userInfo().homedir; } catch (_) {}
  const candidates = [...(!process.versions.electron ? [process.execPath] : []), '/opt/homebrew/bin/node', '/usr/local/bin/node',
    ...(accountHome ? [path.join(accountHome, '.local/node/current/bin/node'), path.join(accountHome, '.hermes/node/bin/node')] : [])];
  for (const candidate of [...new Set(candidates)]) {
    try {
      const node = fs.realpathSync(candidate), npm = fs.realpathSync(path.join(path.dirname(node), 'npm'));
      const info = fs.statSync(node), npmInfo = fs.statSync(npm);
      if (!info.isFile() || !(info.mode & 0o111) || info.mode & 0o022 || !npmInfo.isFile() || npmInfo.mode & 0o022) continue;
      const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(npm), '..', 'package.json'), 'utf8'));
      if (pkg.name !== 'npm' || typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+/.test(pkg.version)) continue;
      const probe = JSON.parse(execFileSync(node, ['-e', 'process.stdout.write(JSON.stringify({version:process.versions.node,executable:process.execPath}))'],
        { encoding: 'utf8', timeout: 2000, env: { PATH: path.dirname(node) + ':/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'ignore'] }));
      const [major, minor] = String(probe.version).split('.').map(Number);
      if (fs.realpathSync(probe.executable) !== node || !(major === 22 && minor >= 19 || major >= 24)) continue;
      return node;
    } catch (_) {}
  }
  fail('未找到配对安装的 Node/npm；请先通过本机软件管理安装 Node。没有将插件标记为已安装。', 'PLUGIN_NPM_UNAVAILABLE');
}
async function prepareInNode({ home, storeRoot, indexUrl, indexSnapshot, packageName, version, sourceType = 'npm', signal, timeoutMs, discoverNode = discoverPreparationNode }) {
  check(signal);
  const node = discoverNode();
  if (typeof node !== 'string' || !path.isAbsolute(node)) fail('插件准备运行时无效。', 'PLUGIN_NPM_UNAVAILABLE');
  const source = fs.readFileSync(path.join(__dirname, 'agent-plugin-prepare.cjs'));
  const gitSource = fs.readFileSync(path.join(__dirname, 'agent-plugin-git.cjs'));
  const helpersRoot = path.join(home, 'prepare-helpers'); directory(helpersRoot, true);
  const helpers = path.join(helpersRoot, hash(JSON.stringify([hash(source), hash(gitSource)]))); directory(helpers, true);
  const helper = path.join(helpers, 'prepare-helper.cjs');
  const old = regular(helper, 64 * 1024);
  if (old && hash(old) !== hash(source)) fail('宿主插件准备器发生变化，请核对目录。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED');
  if (!old) fs.writeFileSync(helper, source, { mode: 0o600, flag: 'wx' });
  const gitHelper = path.join(helpers, 'prepare-git.cjs');
  const oldGit = regular(gitHelper, 64 * 1024);
  if (oldGit && hash(oldGit) !== hash(gitSource)) fail('宿主 Git 插件准备器发生变化，请核对目录。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED');
  if (!oldGit) fs.writeFileSync(gitHelper, gitSource, { mode: 0o600, flag: 'wx' });
  const runtimeModule = resolveDshRuntimeModule('@openbot/bot-agent-runtime');
  // This private HOME and tiny environment cannot inherit npm/login credentials.
  const envHome = path.join(home, 'prepare-home'); directory(envHome, true);
  const input = { runtimeModule, storeRoot, indexUrl, indexSnapshot, packageName, version, timeoutMs, sourceType };
  return new Promise((resolve, reject) => {
    let output = '', problem = null, killTimer;
    const child = spawn(node, [helper], { cwd: home, detached: process.platform !== 'win32',
      env: { PATH: path.dirname(node) + ':/usr/bin:/bin', HOME: envHome, TMPDIR: envHome, LANG: 'C.UTF-8' },
      stdio: ['pipe', 'pipe', 'pipe'] });
    const terminate = name => { try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, name); else child.kill(name); } catch (error) { if (error.code !== 'ESRCH') problem ||= error; } };
    const stop = () => { problem ||= Object.assign(new Error('插件准备已取消。'), { code: 'ABORTED' }); terminate('SIGTERM'); killTimer ||= setTimeout(() => terminate('SIGKILL'), 2000); killTimer.unref(); };
    const timer = setTimeout(() => { problem = Object.assign(new Error('插件准备超时。'), { code: 'PLUGIN_PREPARE_TIMEOUT' }); stop(); }, timeoutMs + 3000); timer.unref();
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', bytes => { output += bytes.toString('utf8'); if (Buffer.byteLength(output) > 128 * 1024) { problem = Object.assign(new Error('插件准备回执过大。'), { code: 'PLUGIN_PREPARE_FAILED' }); stop(); } });
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => {});
    child.once('error', error => { problem ||= error; });
    child.once('close', code => {
      clearTimeout(timer); clearTimeout(killTimer); signal?.removeEventListener('abort', stop);
      if (problem) { reject(problem); return; }
      if (code !== 0) { reject(Object.assign(new Error('插件准备失败，未启用；请核对来源及 Node/npm。'), { code: 'PLUGIN_PREPARE_FAILED' })); return; }
      try { const parsed = JSON.parse(output); if (!parsed.ok || !parsed.receipt) throw new Error(); resolve(parsed.receipt); }
      catch (_) { reject(Object.assign(new Error('插件准备回执无效，未启用。'), { code: 'PLUGIN_PREPARE_FAILED' })); }
    });
    child.stdin.end(JSON.stringify(input)); if (signal?.aborted) stop();
  });
}

async function openAgentPluginManager({ home, profileRoots = [], authorize, runtime, fetchImpl = globalThis.fetch,
  prepareBundle, discoverNode = discoverPreparationNode, timeoutMs = 120000, persist = writeJson } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || [path.parse(home).root, os.homedir()].includes(path.resolve(home))) fail('插件目录需要独立绝对路径。');
  if (!Array.isArray(profileRoots) || profileRoots.some(root => typeof root !== 'string' || !path.isAbsolute(root) || [path.parse(root).root, os.homedir()].includes(path.resolve(root))) ||
      typeof fetchImpl !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000 || typeof persist !== 'function') fail('插件宿主配置无效。');
  directory(home, true);
  const lock = await acquireNodeInstanceLock(home);
  let closed = false, sealed = false, queue = Promise.resolve();
  const root = lock.home, artifacts = path.join(root, 'prepared'), file = path.join(root, CATALOG_FILE);
  const snapshotRoot = path.join(root, 'resolved-indexes');
  const roots = (profileRoots.length ? profileRoots : [path.join(root, 'profiles')]).map(value => path.resolve(value));
  let rt;
  try { rt = runtime || await import(resolveDshRuntimeModule('@openbot/bot-agent-runtime')); }
  catch (error) { await lock.release(); throw error; }
  const homeStat = fs.lstatSync(root);
  let state, catalog = [];
  function ready() {
    if (closed || sealed) fail('插件目录已关闭或需恢复。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED');
    directory(root);
    const current = fs.lstatSync(root);
    if (current.ino !== homeStat.ino || current.dev !== homeStat.dev) { sealed = true; fail('插件目录被替换，请核对资料。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED'); }
  }
  function artifactStore(snapshotSha, indexUrl) { return snapshotSha ? path.join(snapshotRoot, hash(JSON.stringify([indexUrl, snapshotSha]))) : artifacts; }
  function market(indexUrl, indexSnapshot, snapshotSha) {
    const fetch = indexSnapshot === undefined ? fetchImpl : (address, options) => {
      options?.signal?.throwIfAborted();
      if (address === indexUrl) return new Response(indexSnapshot, { headers: { 'content-type': 'application/json' } });
      if (new URL(address).origin !== new URL(REGISTRY).origin) fail('插件解析访问了非受信任的 registry。');
      return fetchImpl(address, { ...options, redirect: 'error', credentials: 'omit' });
    };
    return new rt.DshMarketplace({ indexes: [indexUrl], registry: REGISTRY, storeRoot: artifactStore(snapshotSha, indexUrl), fetchImpl: fetch, timeoutMs });
  }
  function verifySnapshot(snapshotSha) {
    if (!snapshotSha) return;
    directory(snapshotRoot);
    if (hash(regular(path.join(snapshotRoot, snapshotSha + '.json')) || '') !== snapshotSha) fail('插件解析索引已变化。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED');
  }
  function retainSnapshot(snapshotSha, snapshot) {
    directory(snapshotRoot, true);
    const location = path.join(snapshotRoot, snapshotSha + '.json');
    if (!regular(location)) {
      const fd = fs.openSync(location, 'wx', 0o600);
      try { fs.writeFileSync(fd, snapshot); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      const dir = fs.openSync(snapshotRoot, fs.constants.O_RDONLY);
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    }
    verifySnapshot(snapshotSha);
  }
  function supportedVersion(version) {
    if (!version.compatible) return false;
    if (version.source.type === 'npm') return !version.install.registry || version.install.registry === REGISTRY;
    if (version.source.type === 'git') { try { git.github(version.source); return true; } catch { return false; } }
    return false;
  }
  function readState() {
    const bytes = regular(file), backup = regular(file + '.bak');
    if (!bytes) { if (backup) fail('插件目录主文件缺失，未自动恢复旧备份。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED'); return { schema: SCHEMA, revision: 0, records: [] }; }
    try { return validateState(JSON.parse(bytes)); } catch (_) { fail('插件目录损坏，未自动恢复旧备份。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED'); }
  }
  function unchanged() {
    if (JSON.stringify(readState()) !== JSON.stringify(state)) { sealed = true; fail('插件目录被外部修改，请先核对资料。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED'); }
  }
  function fingerprint(record) {
    // Full official verification is async at startup/configuration. This sync
    // read protects every host catalog snapshot between those boundaries.
    const r = record.receipt;
    verifySnapshot(record.indexSnapshotSha256);
    const store = artifactStore(record.indexSnapshotSha256, r?.indexUrl);
    if (r?.sourceType === 'git') {
      try { git.verifyGit(r, { storeRoot: store, runtime: rt, indexUrl: r.indexUrl }); }
      catch (_) { fail('Git 插件包或回执已变化，已停止使用。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED'); }
      return;
    }
    if (!r || r.registry !== REGISTRY || r.bundlePath !== path.join(store, 'artifacts', r.artifactId, 'project', 'node_modules', ...String(r.packageName).split('/')) || !HASH.test(r.bundleSha256 || '')) fail('插件回执路径无效。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED');
    const actual = rt.fingerprintBundle(r.bundlePath, { version: r.version });
    if (actual.sha256 !== r.bundleSha256 || actual.packageName !== r.packageName || JSON.stringify(JSON.parse(regular(path.join(r.artifactDir, 'receipt.json')) || 'null')) !== JSON.stringify(r) ||
        hash(regular(path.join(r.artifactDir, 'project/package-lock.json'), 16 * 1024 * 1024, false) || '') !== r.lockSha256) fail('插件包或回执已变化，已停止使用。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED');
  }
  function trustedCatalog() {
    ready(); unchanged();
    try { for (const record of state.records) fingerprint(record); return clone(catalog); }
    catch (error) { sealed = true; throw publicError(error); }
  }
  function runtimeCatalog() {
    const entries = trustedCatalog();
    const reviewed = new Map(state.records.filter(record => Object.hasOwn(record, 'toolSchemas'))
      .map(record => [record.entry.id, record.toolSchemas]));
    return entries.map(entry => reviewed.has(entry.id) ? { ...entry, toolSchemas: clone(reviewed.get(entry.id)) } : entry);
  }
  function serialize(fn) { const operation = queue.then(() => { ready(); return fn(); }).catch(error => { throw publicError(error); }); queue = operation.catch(() => {}); return operation; }
  function profileRoot(input) {
    if (typeof input !== 'string' || !path.isAbsolute(input) || input.includes('\0')) fail('插件目标环境无效。');
    const result = path.resolve(input);
    if (!roots.some(root => result === root || result.startsWith(root + path.sep))) fail('插件目标不属于宿主授权的环境。', 'PLUGIN_PROFILE_ROOT_DENIED');
    // Reject every existing path component below the authorized root.
    const base = roots.find(root => result === root || result.startsWith(root + path.sep));
    let cursor = result;
    while (cursor.length >= base.length) {
      try { const s = fs.lstatSync(cursor); if (!s.isDirectory() || s.isSymbolicLink()) fail('插件目标环境存在链接或非目录。', 'PLUGIN_PROFILE_ROOT_DENIED'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (cursor === base) break; cursor = path.dirname(cursor);
    }
    return result;
  }
  async function verifiedCatalog() {
    trustedCatalog();
    for (const record of state.records) { await verifyReceipt(record.receipt, record.indexSnapshotSha256); ready(); unchanged(); }
    return trustedCatalog();
  }
  async function verifyReceipt(receipt, snapshotSha) {
    if (receipt?.sourceType === 'git') return git.verifyGit(receipt, { storeRoot: artifactStore(snapshotSha, receipt.indexUrl), runtime: rt, indexUrl: https(receipt.indexUrl) });
    return market(https(receipt.indexUrl), undefined, snapshotSha).verifyReceipt(receipt);
  }
  async function admit(receipt, review, snapshotSha) {
    if (receipt?.sourceType === 'git') return git.admitGit(receipt, review, { storeRoot: artifactStore(snapshotSha, receipt.indexUrl), runtime: rt, indexUrl: https(receipt.indexUrl), runtimeModule: resolveDshRuntimeModule('@openbot/bot-agent-runtime') });
    return market(https(receipt.indexUrl), undefined, snapshotSha).admit(receipt, review);
  }
  function commit(next, entries) {
    unchanged(); regular(file); regular(file + '.bak');
    try {
      persist(file, next); const fd = fs.openSync(root, fs.constants.O_RDONLY); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if (JSON.stringify(readState()) !== JSON.stringify(next)) throw new Error('unconfirmed'); state = next; catalog = entries;
    } catch (_) { sealed = true; fail('插件目录写入未确认，未重试或自动恢复旧备份。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED'); }
  }
  try {
    if (rt.RUNTIME_VERSION !== '0.6.0' || typeof rt.DshMarketplace !== 'function' || typeof rt.BotProfileStore !== 'function' || typeof rt.fingerprintBundle !== 'function') fail('DSH 插件底座版本或接口不匹配。');
    state = readState();
    for (const record of state.records) {
      verifySnapshot(record.indexSnapshotSha256);
      await verifyReceipt(record.receipt, record.indexSnapshotSha256);
      const entry = await admit(record.receipt, record.review, record.indexSnapshotSha256);
      if (JSON.stringify(entry) !== JSON.stringify(record.entry)) fail('插件目录与已审核回执不一致。', 'PLUGIN_CATALOG_RECOVERY_REQUIRED'); catalog.push(entry);
    }
    new rt.BotProfileStore({ rootDir: path.join(root, 'validation'), pluginCatalog: catalog });
  } catch (error) { await lock.release(); throw error; }

  async function install(input, signal, options, resolved) {
    const callback = options.authorize || authorize;
    const inspect = options.inspect === undefined ? inspectDshBundle : options.inspect;
    const inspectTools = resolved || declaresWorkbench(input);
    if (inspectTools && typeof inspect !== 'function') fail('插件检查入口无效。');
    return serialize(async () => {
      check(signal);
      const indexUrl = resolved ? resolvedUrl(input.indexUrl) : https(input.indexUrl);
      if (!ID.test(input.id) || typeof input.packageName !== 'string' || !/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(input.packageName) || input.packageName.length > 214 || typeof input.version !== 'string' || input.version.length > 120) fail('插件选择无效。');
      let snapshot, snapshotSha;
      if (resolved) {
        const doc = input.indexDocument;
        if (!doc || doc.format !== 1 || !Array.isArray(doc.plugins) || doc.plugins.length !== 1 ||
            doc.plugins[0]?.name !== input.packageName || doc.plugins[0]?.versions?.length !== 1 ||
            doc.plugins[0].versions[0]?.version !== input.version) fail('解析结果必须包含唯一的固定插件版本。');
        snapshot = JSON.stringify(doc);
        if (Buffer.byteLength(snapshot) > LIMIT) fail('插件解析索引超过大小限制。');
        snapshotSha = hash(snapshot);
      }
      const m = market(indexUrl, snapshot, snapshotSha);
      const review = { id: input.id, ...(!resolved ? { capabilities: capabilities(input.capabilities),
        ...(input.workbench === undefined ? {} : { workbench: data(input.workbench) }) } : {}) };
      if (state.records.some(record => record.entry.id === input.id)) fail('该插件 ID 已存在；不能静默替换已审核代码。', 'PLUGIN_ALREADY_ADMITTED');
      if (state.records.length >= MAX_PLUGINS) fail('插件目录已达上限。');
      const listing = await m.list({ indexUrl, signal }); check(signal); ready(); unchanged();
      if (resolved && listing.indexSha256 !== snapshotSha) fail('插件解析索引不一致。', 'PLUGIN_SOURCE_CHANGED');
      const selected = listing.plugins.find(plugin => plugin.name === input.packageName)?.versions.find(version => version.version === input.version);
      if (!selected || !supportedVersion(selected)) fail('请选择兼容当前 DSH 的精确插件版本。', 'PLUGIN_VERSION_UNAVAILABLE');
      const description = { phase: 'prepare', indexUrl, indexSha256: listing.indexSha256, packageName: input.packageName,
        version: input.version, id: review.id, capabilities: resolved ? [] : clone(review.capabilities), lifecycleScripts: 'blocked',
        ...(resolved ? { resolved: true } : {}),
        ...(selected.source.type === 'git' ? { sourceType: 'git', git: clone(selected.source) } : { sourceType: 'npm', registry: REGISTRY }) };
      if (typeof callback !== 'function' || await callback(clone(description)) !== true) fail('插件安装未获宿主和用户授权。', 'PLUGIN_APPROVAL_REQUIRED');
      check(signal); ready(); unchanged();
      if (resolved) retainSnapshot(snapshotSha, snapshot);
      const storeRoot = artifactStore(snapshotSha, indexUrl);
      const receipt = prepareBundle ? await prepareBundle({ market: m, ...input, indexUrl, storeRoot, signal, sourceType: selected.source.type,
        ...(resolved ? { indexSnapshot: snapshot } : {}) })
        : await prepareInNode({ home: root, storeRoot, indexUrl, indexSnapshot: snapshot, packageName: input.packageName, version: input.version, sourceType: selected.source.type, signal, timeoutMs, discoverNode });
      check(signal); ready(); unchanged();
      await verifyReceipt(receipt, snapshotSha);
      if (resolved && receipt.indexUrl !== indexUrl || receipt.indexSha256 !== listing.indexSha256 || receipt.packageName !== input.packageName || receipt.version !== input.version ||
          selected.source.type === 'git' && (receipt.sourceType !== 'git' || JSON.stringify(receipt.source) !== JSON.stringify(selected.source)) ||
          selected.source.type === 'npm' && receipt.sourceType === 'git') fail('插件索引在下载期间发生变化，未启用。', 'PLUGIN_SOURCE_CHANGED');
      const prepared = { ...description, phase: 'admit', bundleSha256: receipt.bundleSha256, integrity: receipt.integrity,
        ...(inspectTools ? { inspectRunsPluginCode: true } : {}) };
      if (await callback(clone(prepared)) !== true) fail('安装后的插件未获最终授权，仍保持未启用。', 'PLUGIN_APPROVAL_REQUIRED');
      check(signal); ready(); unchanged();
      let toolSchemas;
      if (inspectTools) {
        verifySnapshot(snapshotSha);
        await verifyReceipt(receipt, snapshotSha);
        const observedSchemas = validateToolSchemas(data(await inspect({ home: root, receipt: clone(receipt), signal,
          node: resolveDshNodeExecutable() || discoverNode(), runtimeModule: resolveDshRuntimeModule('@openbot/bot-agent-runtime'), timeoutMs: Math.min(timeoutMs, 25000) })));
        check(signal); ready(); unchanged(); verifySnapshot(snapshotSha);
        if (resolved) {
          toolSchemas = observedSchemas;
          review.capabilities = capabilities([{ id: resolvedCapabilityId(input.id), title: input.packageName, tools: toolSchemas.map(tool => tool.name) }]);
        } else {
          toolSchemas = selectReviewedToolSchemas(observedSchemas, review.capabilities);
        }
      }
      const entry = await admit(receipt, review, snapshotSha), entries = [...trustedCatalog(), entry];
      new rt.BotProfileStore({ rootDir: path.join(root, 'validation'), pluginCatalog: entries });
      const final = { ...prepared, phase: 'commit',
        ...(inspectTools ? { capabilities: review.capabilities, toolSchemas, inspectRunsPluginCode: false } : {}) };
      if (await callback(clone(final)) !== true) fail('宿主授权已变化，插件未写入可用目录。', 'PLUGIN_APPROVAL_REQUIRED');
      check(signal); ready(); unchanged();
      if (inspectTools) {
        verifySnapshot(snapshotSha);
        await verifyReceipt(receipt, snapshotSha);
        check(signal); ready(); unchanged();
      }
      if (state.revision === Number.MAX_SAFE_INTEGER) fail('插件目录版本已用尽。');
      const next = { schema: SCHEMA, revision: state.revision + 1, records: [...state.records, { receipt, review, entry,
        ...(resolved ? { indexSnapshotSha256: snapshotSha } : {}), ...(inspectTools ? { toolSchemas } : {}) }] };
      if (inspectTools && Buffer.byteLength(JSON.stringify(next, null, 2)) + 1 > LIMIT) fail('插件目录已达大小上限。');
      commit(next, entries);
      return { ok: true, admitted: true, enabled: false, catalogRevision: state.revision, ...publicEntry(state.records.at(-1)) };
    });
  }

  return Object.freeze({
    getCatalog: runtimeCatalog,
    catalogView() { trustedCatalog(); return { revision: state.revision, plugins: state.records.map(publicEntry) }; },
    async list({ indexUrl, packageName, signal } = {}) {
      ready(); const url = https(indexUrl); check(signal);
      const listed = await market(url).list({ indexUrl: url, signal }); check(signal); ready();
      const chosen = packageName ? listed.plugins.filter(plugin => plugin.name === packageName) : listed.plugins.slice(0, 20);
      return { indexUrl: url, indexSha256: listed.indexSha256, title: listed.title, total: listed.plugins.length,
        plugins: chosen.map(plugin => ({ name: plugin.name, versions: plugin.versions.slice(0, 20).map(version => ({ version: version.version,
          compatible: supportedVersion(version), source: { type: version.source.type, ...(version.source.type === 'npm' ? { registry: version.install.registry || REGISTRY } : { url: version.source.url, commit: version.source.commit, ...(version.source.path ? { path: version.source.path } : {}) }) } })) })) };
    },
    async install(request, options = {}) {
      const { signal, input } = command(request, ['indexUrl', 'packageName', 'version', 'id', 'capabilities', 'workbench'], ['indexUrl', 'packageName', 'version', 'id', 'capabilities']);
      return install(input, signal, options, false);
    },
    async installResolved(request, options = {}) {
      const keys = ['indexUrl', 'indexDocument', 'packageName', 'version', 'id'];
      const { signal, input } = command(request, keys, keys);
      return install(input, signal, options, true);
    },
    inspect({ rootDir, botId, signal } = {}) {
      return serialize(async () => { check(signal); if (!validBotId(botId)) fail('插件目标 Bot 无效。');
        const profiles = new rt.BotProfileStore({ rootDir: profileRoot(rootDir), pluginCatalog: await verifiedCatalog() });
        try { const profile = await profiles.get(botId); check(signal); return { botId, revision: profile.revision,
          plugins: profile.plugins.map(item => ({ id: item.id, version: item.version })), configuration: {
            plugins: profile.configuration.plugins.map(item => ({ id: item.id, enabled: item.enabled !== false })), capabilityIds: clone(profile.configuration.capabilityIds) },
          capabilities: clone(profile.capabilities), allowedTools: profile.allowedTools.slice() }; }
        catch (error) { if (error.code === 'PROFILE_NOT_FOUND') return { botId, revision: null, plugins: [], configuration: { plugins: [], capabilityIds: null }, capabilities: [], allowedTools: [] }; throw error; }
      });
    },
    // Internal composition API. Do not put this raw configuration in a model
    // result; public callers use inspect(), which omits plugin configuration.
    getConfiguration({ rootDir, botId, signal } = {}) {
      return serialize(async () => {
        check(signal); if (!validBotId(botId)) fail('插件目标 Bot 无效。');
        const profiles = new rt.BotProfileStore({ rootDir: profileRoot(rootDir), pluginCatalog: await verifiedCatalog() });
        try { const profile = await profiles.get(botId); check(signal); return clone(profile.configuration); }
        catch (error) { if (error.code === 'PROFILE_NOT_FOUND') return null; throw error; }
      });
    },
    // Compile the canonical declaration into a separately scoped execution
    // root. Only configuration crosses this boundary, never history or paths.
    ensureConfiguration({ rootDir, botId, configuration, signal } = {}) {
      return serialize(async () => {
        check(signal); if (!validBotId(botId)) fail('插件目标 Bot 无效。');
        const config = object(configuration, ['plugins', 'capabilityIds', 'workbench', 'specialization'], ['plugins']);
        const profiles = new rt.BotProfileStore({ rootDir: profileRoot(rootDir), pluginCatalog: await verifiedCatalog() });
        const desired = profiles.compile(botId, config);
        let previous = null; try { previous = await profiles.get(botId); } catch (error) { if (error.code !== 'PROFILE_NOT_FOUND') throw error; }
        check(signal); ready(); unchanged();
        if (previous?.revision === desired.revision) return { ok: true, unchanged: true, botId, revision: previous.revision, allowedTools: previous.allowedTools.slice() };
        const saved = await profiles.configure({ botId, ...config });
        const readback = await profiles.get(botId);
        if (saved.revision !== readback.revision) fail('插件运行配置写入无法确认。', 'PLUGIN_PROFILE_RECOVERY_REQUIRED');
        return { ok: true, committed: true, ...(signal?.aborted ? { cancelledAfterCommit: true } : {}), botId, revision: saved.revision, allowedTools: saved.allowedTools.slice() };
      });
    },
    async configure(request, options = {}) {
      const { signal, input } = command(request, ['rootDir', 'botId', 'plugins', 'expectedRevision', 'capabilityIds', 'workbench', 'specialization'], ['rootDir', 'botId', 'plugins', 'expectedRevision']);
      return serialize(async () => {
        check(signal); if (!validBotId(input.botId) || input.expectedRevision !== null && !HASH.test(input.expectedRevision || '')) fail('插件目标或期望版本无效。');
        const target = profileRoot(input.rootDir), profiles = new rt.BotProfileStore({ rootDir: target, pluginCatalog: await verifiedCatalog() });
        let previous = null; try { previous = await profiles.get(input.botId); } catch (error) { if (error.code !== 'PROFILE_NOT_FOUND') throw error; }
        if ((previous?.revision || null) !== input.expectedRevision) fail('插件配置版本已变化，请重新读取。', 'STALE_REVISION');
        if (options.assertCurrent !== undefined) {
          if (typeof options.assertCurrent !== 'function') fail('插件宿主权限守卫无效。');
          if (await options.assertCurrent() === false) fail('插件目标权限已变化。', 'PLUGIN_APPROVAL_REQUIRED');
        }
        check(signal); ready(); unchanged();
        const { rootDir, expectedRevision, ...configuration } = input;
        const saved = await profiles.configure(configuration);
        const readback = await profiles.get(input.botId);
        if (saved.revision !== readback.revision) fail('插件配置写入无法确认，请重新读取。', 'PLUGIN_PROFILE_RECOVERY_REQUIRED');
        return { ok: true, committed: true, ...(signal?.aborted ? { cancelledAfterCommit: true } : {}), botId: input.botId, revision: saved.revision,
          plugins: saved.plugins.map(item => ({ id: item.id, version: item.version })), allowedTools: saved.allowedTools.slice() };
      });
    },
    async close() { if (closed) return; closed = true; await queue; await lock.release(); }
  });
}

module.exports = { SCHEMA, CATALOG_FILE, openAgentPluginManager, discoverPreparationNode, prepareInNode };
