'use strict';

// The team-space CLI owns its public vocabulary. TeamAI owns Git and resource
// delivery; no second sync database or Git implementation lives here.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const VERSION = '0.22.0';
const RUNTIME = path.join(__dirname, '..', 'integrations', 'teamai');
const TYPES = new Set(['skills', 'rules', 'docs', 'agents']);
const ACTIONS = new Set(['info', 'init', 'status', 'list', 'preview', 'sync', 'doctor', 'recall']);

function failure(code, message) { return Object.assign(new Error(message), { code }); }
function value(input, label, max = 2048) {
  if (typeof input !== 'string' || !input.trim() || input.length > max || /[\x00-\x1f\x7f]/.test(input)) {
    throw failure('INVALID_ARGUMENT', label + '无效');
  }
  return input;
}
function runtimeInfo(runtimeDir = RUNTIME) {
  const packageFile = path.join(runtimeDir, 'node_modules', 'teamai-cli', 'package.json');
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8')); }
  catch { throw failure('BACKEND_MISSING', '请先运行 npm run team:install 安装固定版本的团队 CLI 后端。'); }
  if (pkg.name !== 'teamai-cli' || pkg.version !== VERSION || pkg.bin?.teamai !== 'dist/index.js') {
    throw failure('BACKEND_VERSION', '团队 CLI 后端与已验证版本不符，请运行 npm run team:install 恢复锁定依赖。');
  }
  const entry = path.join(path.dirname(packageFile), pkg.bin.teamai);
  if (!fs.existsSync(entry)) throw failure('BACKEND_MISSING', '团队 CLI 后端入口缺失。');
  return { name: 'teamai-cli', version: VERSION, entry };
}

function plan(input) {
  if (!input || !ACTIONS.has(input.action)) throw failure('UNSUPPORTED_ACTION', '不支持的团队空间命令。');
  const keys = new Set(['action', 'workspace', 'repo', 'agent', 'role', 'type', 'query']);
  for (const key of Object.keys(input)) if (!keys.has(key)) throw failure('INVALID_ARGUMENT', '不支持参数：' + key);
  for (const key of ['repo', 'agent', 'role']) {
    if (input[key] !== undefined && input.action !== 'init') throw failure('INVALID_ARGUMENT', key + ' 仅用于 init。');
  }
  if (input.type !== undefined && input.action !== 'list') throw failure('INVALID_ARGUMENT', 'type 仅用于 list。');
  if (input.query !== undefined && input.action !== 'recall') throw failure('INVALID_ARGUMENT', 'query 仅用于 recall。');
  if (input.action === 'info') {
    if (input.workspace !== undefined) throw failure('INVALID_ARGUMENT', 'info 不需要 workspace。');
    return { argv: ['--version'], workspace: null };
  }
  const requested = value(input.workspace, '工作目录');
  if (!path.isAbsolute(requested)) throw failure('INVALID_ARGUMENT', '--workspace 必须是绝对路径。');
  let workspace;
  try { workspace = fs.realpathSync(requested); }
  catch { throw failure('WORKSPACE_MISSING', '工作目录不存在。'); }
  if (!fs.statSync(workspace).isDirectory() || workspace === path.parse(workspace).root) {
    throw failure('INVALID_ARGUMENT', '请选择具体的团队工作目录。');
  }
  const argv = [];
  switch (input.action) {
    case 'init': {
      const repo = value(input.repo, '仓库');
      // No credentials in process arguments; provider authentication belongs to
      // TeamAI's explicitly selected runtime home, not the OpenBot model store.
      if (repo.startsWith('-') || /\s/.test(repo)) throw failure('INVALID_ARGUMENT', '仓库地址无效。');
      if (/^[a-z]+:\/\//i.test(repo)) {
        let url;
        try { url = new URL(repo); } catch { throw failure('INVALID_ARGUMENT', '仓库地址无效。'); }
        if (url.password || url.search || url.hash || (url.username && url.protocol !== 'ssh:')) {
          throw failure('INVALID_ARGUMENT', '仓库地址不能包含令牌、密码或查询参数。');
        }
      }
      argv.push('init', repo, '--scope', 'project', '--no-inherit-user-scope');
      for (const key of ['agent', 'role']) if (input[key] !== undefined) {
        const selected = value(input[key], key, 100);
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(selected)) throw failure('INVALID_ARGUMENT', key + ' 无效。');
        argv.push('--' + key, selected);
      }
      break;
    }
    case 'list':
      if (!TYPES.has(input.type)) throw failure('INVALID_ARGUMENT', 'list 的类型必须是 skills、rules、docs 或 agents。');
      argv.push('list', input.type, '--source', 'repo'); break;
    case 'preview': argv.push('--dry-run', 'pull'); break;
    case 'sync': argv.push('pull'); break;
    case 'recall': argv.push('recall', '--', value(input.query, '检索词', 2000)); break;
    default: argv.push(input.action);
  }
  return { argv, workspace };
}

// A private per-workspace configuration home prevents ordinary TeamAI tool
// discovery from picking up the user's existing personal agent homes. This is
// data separation, NOT an OS sandbox for an untrusted repository or its scripts.
function executionEnvironment(taskHome, inherited = process.env) {
  const env = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
    if (inherited[key] !== undefined) env[key] = inherited[key];
  }
  // Only a credential explicitly earmarked for this backend is forwarded.
  if (inherited.OPENBOT_TEAM_GITHUB_TOKEN) env.GITHUB_TOKEN = inherited.OPENBOT_TEAM_GITHUB_TOKEN;
  if (inherited.OPENBOT_TEAM_GH_CONFIG_DIR) env.GH_CONFIG_DIR = inherited.OPENBOT_TEAM_GH_CONFIG_DIR;
  return { ...env, HOME: taskHome, USERPROFILE: taskHome, XDG_CONFIG_HOME: path.join(taskHome, '.config'),
    CI: '1', TEAMAI_NONINTERACTIVE: '1', TEAMAI_HOOKS_DISABLED: '1', TEAMAI_RECALL_DISABLED: '1',
    TEAMAI_MR_HINT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(taskHome, '.gitconfig'),
    GIT_AUTHOR_NAME: 'OpenBot Team', GIT_AUTHOR_EMAIL: 'openbot@localhost.invalid',
    GIT_COMMITTER_NAME: 'OpenBot Team', GIT_COMMITTER_EMAIL: 'openbot@localhost.invalid',
    GH_PROMPT_DISABLED: '1', BROWSER: 'false', GH_BROWSER: 'false', NO_COLOR: '1', FORCE_COLOR: '0' };
}

function privateDirectory(parent, name) {
  const target = path.join(parent, name);
  try { fs.mkdirSync(target, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const st = fs.lstatSync(target);
  if (!st.isDirectory() || st.isSymbolicLink() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) {
    throw failure('UNSAFE_STATE_PATH', '团队 CLI 数据目录必须是当前用户拥有的真实目录。');
  }
  return target;
}

async function run(input, options = {}) {
  const request = plan(input); // Validate everything before any side effect.
  const backend = runtimeInfo(options.runtimeDir);
  if (options.signal?.aborted) throw failure('CANCELLED', '团队 CLI 调用已取消。');
  if (request.workspace) {
    const directory = path.join(request.workspace, '.teamai');
    if (fs.existsSync(directory) && (!fs.lstatSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink())) {
      throw failure('UNSAFE_STATE_PATH', '工作目录的 .teamai 必须是独立真实目录。');
    }
    const configPath = path.join(directory, 'config.yaml');
    if (input.action !== 'init') {
      // Never let upstream discover an ancestor workspace or auto-bootstrap a
      // checked-in marker. An explicit directory must have its own local setup.
      if (!fs.existsSync(configPath)) throw failure('NOT_INITIALIZED', '此工作目录尚未初始化团队 CLI。');
      const stat = fs.lstatSync(configPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw failure('UNSAFE_STATE_PATH', '团队配置必须是本目录的普通文件。');
      const yaml = require(path.join(options.runtimeDir || RUNTIME, 'node_modules', 'yaml'));
      let config;
      try { config = yaml.parse(fs.readFileSync(configPath, 'utf8')); }
      catch { throw failure('INVALID_CONFIG', '团队 CLI 配置无法读取。'); }
      if (config?.scope !== 'project' || config.projectRoot !== request.workspace || config.inheritUserScope === true) {
        throw failure('WORKSPACE_MISMATCH', '团队配置不属于当前独立工作目录，不能回退或继承其他范围。');
      }
    }
  }
  if (input.action === 'init' && fs.existsSync(path.join(request.workspace, '.teamai', 'config.yaml'))) {
    throw failure('ALREADY_INITIALIZED', '此目录已初始化；请使用 status、preview 或 sync，不自动覆盖已有配置。');
  }
  const cwd = request.workspace || RUNTIME;
  let taskHome;
  if (request.workspace) {
    const stateRoot = privateDirectory(request.workspace, '.openbot-team');
    // Keep generated assets, debug logs and authentication state out of an
    // ordinary `git add .`; do not edit the team's existing root .gitignore.
    try { fs.writeFileSync(path.join(stateRoot, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    taskHome = privateDirectory(stateRoot, 'home');
  } else taskHome = cwd; // --version exits before loading config; creates nothing.
  const env = executionEnvironment(taskHome, options.env);
  let command = process.execPath, prefix = [];
  let backendEntry = backend.entry;
  if (options.fileFence) {
    const fenced = require('./team-cli-file-fence').fencedCommand({workspace:request.workspace, backend:backend.entry, ...options.fileFence});
    command = fenced.command; prefix = fenced.prefix;
    backendEntry = fs.realpathSync(backend.entry);
    env.TMPDIR = privateDirectory(request.workspace, '.tmp');
    env.TMP = env.TEMP = env.TMPDIR;
  }
  const timeoutMs = options.timeoutMs ?? 120000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw failure('INVALID_ARGUMENT', '超时配置无效。');
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    let stdout = '', stderr = '', bytes = 0, stopped = null, killTimer;
    const detached = process.platform !== 'win32';
    const child = spawn(command, [...prefix, backendEntry, ...request.argv], { cwd, env, shell: false,
      detached, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    function signal(sig) {
      try { if (detached && child.pid) process.kill(-child.pid, sig); else child.kill(sig); }
      catch (error) { if (error.code !== 'ESRCH') child.kill(sig); }
    }
    function stop(code) {
      if (stopped) return;
      stopped = code; signal('SIGTERM');
      killTimer = setTimeout(() => signal('SIGKILL'), 1000);
    }
    const timer = setTimeout(() => stop('TIMEOUT'), timeoutMs);
    const onAbort = () => stop('CANCELLED');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    function cleanup() {
      clearTimeout(timer); clearTimeout(killTimer);
      options.signal?.removeEventListener('abort', onAbort);
    }
    for (const [stream, name] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > maxBytes) return stop('OUTPUT_LIMIT');
        if (name === 'stdout') stdout += chunk; else stderr += chunk;
      });
    }
    child.on('error', error => { cleanup(); reject(failure('BACKEND_START', error.message)); });
    child.on('close', (exitCode, signalName) => {
      cleanup();
      if (env.GITHUB_TOKEN) {
        stdout = stdout.split(env.GITHUB_TOKEN).join('[REDACTED]');
        stderr = stderr.split(env.GITHUB_TOKEN).join('[REDACTED]');
      }
      resolve({ ok: !stopped && exitCode === 0, action: input.action,
        backend: { name: backend.name, version: backend.version }, workspace: request.workspace,
        exitCode, signal: signalName, error: stopped || (exitCode === 0 ? null : 'BACKEND_FAILED'), stdout, stderr });
    });
  });
}

module.exports = { VERSION, RUNTIME, ACTIONS, plan, runtimeInfo, executionEnvironment, run };
