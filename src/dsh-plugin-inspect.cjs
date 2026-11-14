'use strict';

// Inspection boots the same pinned DSH profile and bundle loader as execution,
// but exposes no SDK/model transport and never dispatches a tool.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');
const { fileURLToPath, pathToFileURL } = require('node:url');

const VERSION = '0.2.1-rc.2';
const MAX_OUTPUT = 256 * 1024;
const DISABLED = ['sdk-app-startup', 'sdk-jsonrpc-server', 'tool-fs', 'tool-working-directory', 'persistent-bash',
  'persistent-pwsh', 'llm-deepseek', 'llm-retry', 'compaction-basic', 'image-offload'];
const RESERVED = new Set(['openbot_policy_execute', 'constructor', 'prototype', 'bash', 'pwsh', 'run_code', 'read_file',
  'write_file', 'edit_file', 'read_image', 'get_working_directory', 'set_working_directory']);
const error = (message, code = 'PLUGIN_INSPECTION_FAILED') => Object.assign(new Error(message), { code });
const output = message => error(message, 'PLUGIN_TOOL_SCHEMA_INVALID');
const never = () => { throw new Error('Inspection does not call a model or tools'); };

function validateToolSchemas(value) {
  const { createToolPolicy, getTool, RISK } = require('./tools');
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) throw output('插件未注册可用的有限工具清单。');
  let bytes;
  try { bytes = JSON.stringify(value); } catch (_) { throw output('插件工具定义不是 JSON。'); }
  if (!bytes || Buffer.byteLength(bytes) > MAX_OUTPUT) throw output('插件工具定义超过大小限制。');
  const names = new Set();
  const tools = JSON.parse(bytes).map(row => {
    if (!row || Object.getPrototypeOf(row) !== Object.prototype || Object.keys(row).some(key => !['name', 'description', 'parameters'].includes(key)) ||
        !/^[a-z][a-z0-9_]{0,99}$/.test(row.name || '') || names.has(row.name) || RESERVED.has(row.name) || row.name.startsWith('hub_') ||
        row.name.startsWith('dsh_hub_') || getTool(row.name) || typeof row.description !== 'string' || row.description.length > 4000 ||
        !row.parameters || row.parameters.type !== 'object') throw output('插件工具名冲突或工具定义无效。');
    names.add(row.name);
    return row;
  }).sort((a, b) => a.name.localeCompare(b.name));
  // Use the same schema validator as the actual DSH tool policy.
  try {
    createToolPolicy({ callModel: never, allowedTools: [], extraTools: tools.map(row => ({
      name: row.name, title: row.name, desc: row.description, params: row.parameters, run: never, risk: RISK.confirm,
    })) });
  } catch (_) { throw output('插件参数声明不符合 Bot Studio 工具规则。'); }
  return tools;
}

function launch(node, helper, cwd, runtimeModule, artifactDir) {
  if (process.platform !== 'darwin') return { command: node, args: [helper, runtimeModule] };
  if (!fs.existsSync('/usr/bin/sandbox-exec')) throw error('当前系统无法提供插件检查的本地隔离环境。');
  const binary = fs.realpathSync(node);
  const runtime = fs.realpathSync(fileURLToPath(runtimeModule));
  const modules = path.resolve(path.dirname(runtime), '../../..');
  if (path.basename(modules) !== 'node_modules') throw error('插件检查运行时目录无效。');
  const q = JSON.stringify;
  // Read only pinned runtime, verified artifact, disposable profile and
  // required OS files. A startup hook receives neither network nor user files.
  const profile = '(version 1)(deny default)' +
    '(allow process-exec (literal ' + q(binary) + '))(allow file-read-metadata)' +
    '(allow file-read* (subpath "/System") (subpath "/usr/lib") (literal "/") (literal "/dev/null")' +
    ' (literal "/dev/random") (literal "/dev/urandom") (literal "/private/etc/localtime") (subpath "/private/var/db/timezone")' +
    ' (literal ' + q(binary) + ')(literal ' + q(helper) + ')' +
    [modules, cwd, ...(artifactDir ? [artifactDir] : [])].map(dir => ' (subpath ' + q(dir) + ')').join('') + ')' +
    '(allow file-write* (subpath ' + q(cwd) + ')(literal "/dev/null"))' +
    '(allow sysctl-read)(allow mach-lookup (global-name "com.apple.system.logger"))';
  return { command: '/usr/bin/sandbox-exec', args: ['-p', profile, binary, helper, runtimeModule] };
}

function scan(node, helper, cwd, env, runtimeModule, signal, deadline, artifactDir) {
  const { command, args } = launch(node, helper, cwd, runtimeModule, artifactDir);
  return new Promise((resolve, reject) => {
    let chunks = [], bytes = 0, problem, escalation;
    const child = spawn(command, args, { cwd, env, detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'] });
    const terminate = sig => { try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig); else child.kill(sig); }
      catch (e) { if (e.code !== 'ESRCH') problem ||= e; } };
    const stop = () => { terminate('SIGTERM'); escalation ||= setTimeout(() => terminate('SIGKILL'), 1000); escalation.unref(); };
    const abort = () => { problem ||= error('插件检查已取消。', 'ABORTED'); stop(); };
    const timer = setTimeout(() => { problem ||= error('插件工具检查超时。', 'PLUGIN_INSPECTION_TIMEOUT'); stop(); }, Math.max(1, deadline - Date.now()));
    timer.unref();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT) { problem ||= output('插件工具检查输出超过大小限制。'); stop(); }
      else chunks.push(chunk);
    });
    child.stderr.resume();
    child.once('error', cause => { problem ||= cause; });
    child.once('close', (code, exitSignal) => {
      clearTimeout(timer); clearTimeout(escalation); signal?.removeEventListener('abort', abort);
      // A startup subprocess must not survive inspection, even if it closed
      // its own stdio. The isolated process group belongs to this invocation.
      if (process.platform !== 'win32' && child.pid) terminate('SIGKILL');
      if (problem) { reject(problem); return; }
      try {
        if (code !== 0 || exitSignal) throw new Error();
        const reply = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!Array.isArray(reply.tools)) throw new Error();
        resolve(reply.tools);
      } catch (_) { reject(error('无法在隔离的 DSH 配置中读取插件工具；未启用此插件。')); }
      chunks = [];
    });
  });
}

async function inspectDshBundle({ home, receipt, node, runtimeModule, signal, timeoutMs = 25000 } = {}) {
  signal?.throwIfAborted();
  if (typeof node !== 'string' || !path.isAbsolute(node) || typeof home !== 'string' || !path.isAbsolute(home) ||
      !receipt || !path.isAbsolute(receipt.bundlePath || '') || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(receipt.packageName || '') ||
      !/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?$/.test(receipt.version || '') ||
      ['@deepseek-ai/dsh', '@deepseek-ai/dsh-sdk-minimal'].includes(receipt.packageName) ||
      typeof runtimeModule !== 'string' || !runtimeModule.startsWith('file:') || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000) {
    throw error('插件检查的固定包或运行环境无效。');
  }
  const scratch = fs.mkdtempSync(path.join(home, 'inspect-'));
  const deadline = Date.now() + timeoutMs;
  const profile = 'openbot-plugin-inspect';
  function prepare(label, withBundle) {
    const root = path.join(scratch, label), user = path.join(root, 'home'), dsh = path.join(root, 'dsh');
    const profileDir = path.join(dsh, 'profiles', profile), modules = path.join(profileDir, 'node_modules');
    fs.mkdirSync(user, { recursive: true, mode: 0o700 });
    fs.mkdirSync(modules, { recursive: true, mode: 0o700 });
    const dependencies = {}, bundles = ['@deepseek-ai/dsh-sdk-minimal'];
    if (withBundle) {
      dependencies[receipt.packageName] = receipt.version;
      bundles.push(receipt.packageName);
      const link = path.join(modules, receipt.packageName);
      fs.mkdirSync(path.dirname(link), { recursive: true, mode: 0o700 });
      fs.symlinkSync(receipt.bundlePath, link, 'dir');
    }
    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({ name: profile, private: true, dependencies,
      dsh: { profile: { bundles } } }), { mode: 0o600 });
    fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), JSON.stringify(DISABLED.map(id => ({ id, disabled: true }))), { mode: 0o600 });
    return { root, env: { PATH: path.dirname(node) + ':/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: user, TMPDIR: user, LANG: 'en_US.UTF-8', DSH_HOME: dsh, DSH_TELEMETRY_DISABLED: '1' } };
  }
  try {
    const helper = path.join(scratch, 'inspect.cjs');
    fs.writeFileSync(helper, fs.readFileSync(__filename), { mode: 0o600, flag: 'wx' });
    const baseline = prepare('baseline', false);
    const builtins = new Map((await scan(node, helper, baseline.root, baseline.env, runtimeModule, signal, deadline))
      .map(row => [row.name, JSON.stringify(row)]));
    signal?.throwIfAborted();
    const candidate = prepare('candidate', true);
    const bundlePath = fs.realpathSync(receipt.bundlePath);
    const artifactDir = fs.realpathSync(receipt.artifactDir || bundlePath);
    if (bundlePath !== artifactDir && !bundlePath.startsWith(artifactDir + path.sep)) throw error('插件检查产物路径无效。');
    const registered = await scan(node, helper, candidate.root, candidate.env, runtimeModule, signal, deadline, artifactDir);
    const matched = new Set();
    const added = [];
    for (const row of registered) {
      if (!builtins.has(row.name)) { added.push(row); continue; }
      if (matched.has(row.name) || builtins.get(row.name) !== JSON.stringify(row)) throw output('插件改变了 DSH 内置工具。');
      matched.add(row.name);
    }
    if (matched.size !== builtins.size) throw output('插件移除了 DSH 内置工具。');
    return validateToolSchemas(added);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function childMain() {
  const runtimeFile = fs.realpathSync(fileURLToPath(process.argv[2]));
  if (!/[\\/]node_modules[\\/]@openbot[\\/]bot-agent-runtime[\\/]src[\\/]index\.js$/.test(runtimeFile)) throw new Error('Invalid runtime');
  const runtimeRequire = createRequire(runtimeFile);
  const dshManifest = runtimeRequire.resolve('@deepseek-ai/dsh/package.json');
  if (JSON.parse(fs.readFileSync(dshManifest, 'utf8')).version !== VERSION) throw new Error('Invalid DSH version');
  const dshRequire = createRequire(dshManifest);
  const { createLaunchEnvironmentSnapshot } = await import(pathToFileURL(dshRequire.resolve('@deepseek-ai/dsh-launch-environment')));
  const { runProfile } = await import(pathToFileURL(path.join(path.dirname(dshManifest), 'lib/profile-boot.js')));
  const { ctx, shutdown } = await runProfile({ profile: 'openbot-plugin-inspect', patchFiles: [], args: [],
    environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]) });
  let tools;
  try {
    const schemas = ctx.get('tools')?.schemas();
    if (!Array.isArray(schemas) || schemas.length > 128) throw new Error('Invalid registry');
    tools = schemas.map(({ name, description, parameters }) => ({ name, description: description || '', parameters }));
  } finally { await shutdown.shutdown(0); }
  const data = JSON.stringify({ tools });
  if (Buffer.byteLength(data) > MAX_OUTPUT) throw new Error('Invalid schema size');
  process.stdout.write(data);
}

if (require.main === module) childMain().catch(() => { process.exitCode = 1; });
module.exports = { inspectDshBundle, validateToolSchemas };
