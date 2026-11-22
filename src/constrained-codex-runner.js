'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { findBin, agentLaunch, getSpec, extractEventText, extractFinalText } = require('./agents');
const { redactSecrets } = require('./deepseek-l2-tools');

const VALID_SHARE_MODES = Object.freeze(['constrained']);
const VALID_SANDBOX_BACKENDS = Object.freeze(['auto', 'seatbelt', 'docker', 'apple-container']);
const VALID_SANDBOX_MODES = Object.freeze(['read-only', 'workspace-write']);
const POLICY_KEYS = Object.freeze([
  'mode',
  'billingProfileId',
  'sandboxBackend',
  'sandboxMode',
  'maxTurnTimeoutSec',
  'maxConcurrent',
]);

const DEFAULT_AGENT_POLICY = Object.freeze({
  mode: 'constrained',
  sandboxBackend: 'auto',
  sandboxMode: 'read-only',
  maxTurnTimeoutSec: 180,
  maxConcurrent: 2,
});

const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const MAX_PROMPT_BYTES = 128 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const DEFAULT_DOCKER_IMAGE = 'ghcr.io/openai/codex-universal:latest';
const DEFAULT_APPLE_CONTAINER_IMAGE = 'ghcr.io/openai/codex-universal:latest';
const PROXY_ENV_KEYS = Object.freeze([
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'all_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
]);

function makeRunnerError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function normalizeAgentPolicy(rawPolicy) {
  if (!isPlainObject(rawPolicy)) {
    throw makeRunnerError('INVALID_AGENT_POLICY', '受限共享策略必须是有效对象。');
  }
  const unknown = Object.keys(rawPolicy).filter(key => !POLICY_KEYS.includes(key));
  if (unknown.length) {
    throw makeRunnerError('INVALID_AGENT_POLICY', `受限共享策略包含不支持的字段：${unknown.join(', ')}`);
  }

  const mode = rawPolicy.mode === undefined ? DEFAULT_AGENT_POLICY.mode : rawPolicy.mode;
  if (typeof mode !== 'string' || !VALID_SHARE_MODES.includes(mode)) {
    throw makeRunnerError('INVALID_AGENT_POLICY', '当前仅支持 constrained（受限独立共享）模式。');
  }

  const billingProfileId = typeof rawPolicy.billingProfileId === 'string'
    ? rawPolicy.billingProfileId.trim()
    : '';
  if (!billingProfileId || !PROFILE_ID_RE.test(billingProfileId) || ['__proto__', 'constructor', 'prototype'].includes(billingProfileId)) {
    throw makeRunnerError('CONSTRAINED_BILLING_KEY_REQUIRED', '必须为约束共享版 Codex Bot 指定明确 API 计费配置（billingProfileId）。');
  }

  const sandboxBackend = rawPolicy.sandboxBackend === undefined
    ? DEFAULT_AGENT_POLICY.sandboxBackend
    : rawPolicy.sandboxBackend;
  if (typeof sandboxBackend !== 'string' || !VALID_SANDBOX_BACKENDS.includes(sandboxBackend)) {
    throw makeRunnerError('INVALID_AGENT_POLICY', '沙箱后端仅支持 auto、seatbelt、docker 或 apple-container。');
  }

  const sandboxMode = rawPolicy.sandboxMode === undefined
    ? DEFAULT_AGENT_POLICY.sandboxMode
    : rawPolicy.sandboxMode;
  if (typeof sandboxMode !== 'string' || !VALID_SANDBOX_MODES.includes(sandboxMode)) {
    throw makeRunnerError('INVALID_AGENT_POLICY', '沙箱写权限仅支持 read-only 或 workspace-write。');
  }

  const maxTurnTimeoutSec = rawPolicy.maxTurnTimeoutSec === undefined
    ? DEFAULT_AGENT_POLICY.maxTurnTimeoutSec
    : rawPolicy.maxTurnTimeoutSec;
  if (!Number.isSafeInteger(maxTurnTimeoutSec) || maxTurnTimeoutSec < 15 || maxTurnTimeoutSec > 600) {
    throw makeRunnerError('INVALID_AGENT_POLICY', '单轮超时限制必须是 15 到 600 秒之间的整数。');
  }

  const maxConcurrent = rawPolicy.maxConcurrent === undefined
    ? DEFAULT_AGENT_POLICY.maxConcurrent
    : rawPolicy.maxConcurrent;
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 8) {
    throw makeRunnerError('INVALID_AGENT_POLICY', '最大并发请求数必须是 1 到 8 之间的整数。');
  }

  return {
    mode,
    billingProfileId,
    sandboxBackend,
    sandboxMode,
    maxTurnTimeoutSec,
    maxConcurrent,
  };
}

function tryExecProbe(execFn, bin, args) {
  try {
    execFn(bin, args, { timeout: 1200, stdio: 'ignore' });
    return { ok: true, reason: '' };
  } catch (error) {
    return { ok: false, reason: error?.message || 'daemon unavailable' };
  }
}

function detectSandboxBackends(options = {}) {
  const platform = options.platform || process.platform;
  const existsSync = options.existsSync || fs.existsSync;
  const searchBin = options.findBin || findBin;
  const execFn = options.execFileSync || execFileSync;
  const probeDaemon = options.probeDaemon !== false;
  const pathEnv = options.pathEnv ?? options.env?.PATH ?? process.env.PATH ?? '';

  const seatbeltExists = platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
  const seatbelt = {
    id: 'seatbelt',
    label: 'macOS Seatbelt (sandbox-exec)',
    installed: seatbeltExists,
    available: seatbeltExists,
    bin: seatbeltExists ? '/usr/bin/sandbox-exec' : '',
    reason: seatbeltExists ? '' : (platform === 'darwin' ? '未找到 /usr/bin/sandbox-exec' : 'Seatbelt 仅支持 macOS'),
  };

  const containerBin = platform === 'darwin' ? (searchBin('container', pathEnv) || '') : '';
  let appleContainer = {
    id: 'apple-container',
    label: 'Apple Container',
    installed: Boolean(containerBin),
    available: false,
    bin: containerBin,
    reason: platform !== 'darwin' ? 'Apple Container 仅支持 macOS' : '未安装 Apple container CLI',
  };
  if (containerBin) {
    if (!probeDaemon) {
      appleContainer = { ...appleContainer, available: true, reason: '' };
    } else {
      const probe = tryExecProbe(execFn, containerBin, ['system', 'status']);
      appleContainer = {
        ...appleContainer,
        available: probe.ok,
        reason: probe.ok ? '' : 'Apple Container 服务未启动',
      };
    }
  }

  const dockerBin = searchBin('docker', pathEnv) || '';
  let docker = {
    id: 'docker',
    label: 'Docker Container',
    installed: Boolean(dockerBin),
    available: false,
    bin: dockerBin,
    reason: '未安装 Docker CLI',
  };
  if (dockerBin) {
    if (!probeDaemon) {
      docker = { ...docker, available: true, reason: '' };
    } else {
      const probe = tryExecProbe(execFn, dockerBin, ['info']);
      docker = {
        ...docker,
        available: probe.ok,
        reason: probe.ok ? '' : 'Docker 守护进程未运行',
      };
    }
  }

  return {
    seatbelt,
    docker,
    'apple-container': appleContainer,
  };
}

function resolveSandboxBackend(requestedBackend = 'auto', options = {}) {
  if (typeof requestedBackend !== 'string' || !VALID_SANDBOX_BACKENDS.includes(requestedBackend)) {
    throw makeRunnerError('INVALID_AGENT_POLICY', '未知的沙箱后端选项。');
  }
  const backends = options.backends || detectSandboxBackends(options);

  if (requestedBackend !== 'auto') {
    const selected = backends[requestedBackend];
    if (!selected || !selected.available) {
      const reason = selected?.reason ? `（${selected.reason}）` : '';
      throw makeRunnerError(
        'CONSTRAINED_SANDBOX_UNAVAILABLE',
        `所选隔离沙箱后端「${requestedBackend}」当前不可用${reason}；已拒绝降级执行。`,
        { backend: requestedBackend }
      );
    }
    return selected;
  }

  // Prefer container backends when genuinely ready; otherwise enforce kernel Seatbelt on macOS.
  for (const candidateId of ['apple-container', 'docker', 'seatbelt']) {
    const candidate = backends[candidateId];
    if (candidate && candidate.available) return candidate;
  }
  throw makeRunnerError(
    'CONSTRAINED_SANDBOX_UNAVAILABLE',
    '当前主机没有任何可用的内核或容器沙箱（Seatbelt / Docker / Apple Container 均不可用），已拒绝裸跑 Codex。'
  );
}

function sbplString(value) {
  return JSON.stringify(String(value));
}

function safeRealpath(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function collectExecutableReadRoots(commandPath, launch, homeReal) {
  const roots = new Set();
  const addPath = (candidate) => {
    if (!candidate || typeof candidate !== 'string') return;
    const resolved = path.resolve(candidate);
    const real = safeRealpath(resolved);
    for (const p of [resolved, real]) {
      // Only add narrow runtime roots when they sit inside HOME or /Volumes;
      // system paths (/usr, /opt, /bin) remain readable under Seatbelt defaults.
      const dir = path.dirname(p);
      if (dir.startsWith(homeReal + path.sep) || dir.startsWith('/Volumes/')) {
        // Walk up one level if nested inside bin/ when parent is a specific tool dir (never broad .local/usr/opt).
        const parent = path.basename(dir) === 'bin' && !['.local', 'usr', 'opt'].includes(path.basename(path.dirname(dir)))
          ? path.dirname(dir)
          : dir;
        if (parent !== homeReal && parent !== path.dirname(homeReal) && parent !== '/Volumes') {
          roots.add(parent);
        }
      }
      if (p.startsWith(homeReal + path.sep) || p.startsWith('/Volumes/')) {
        roots.add(p);
      }
    }
  };
  addPath(commandPath);
  if (launch) {
    addPath(launch.path);
    addPath(launch.runtimeBinary);
    addPath(launch.helperPath);
    if (Array.isArray(launch.identityPaths)) {
      for (const item of launch.identityPaths) addPath(item);
    }
  }
  // If Codex is installed via Homebrew/Node/npm/hermes symlinks under HOME, ensure node bin parent is readable.
  addPath(process.execPath);
  return [...roots].sort();
}

function buildSeatbeltProfile({
  workspaceDir,
  codexHome,
  tmpDir,
  runRoot,
  sandboxMode = 'read-only',
  homeDir = os.homedir(),
  extraReadPaths = [],
} = {}) {
  const wsReal = safeRealpath(workspaceDir);
  const codexHomeReal = safeRealpath(codexHome);
  const tmpReal = safeRealpath(tmpDir);
  const runRootReal = safeRealpath(runRoot);
  const homeReal = safeRealpath(homeDir);

  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write* (subpath "/"))',
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (literal "/dev/tty"))',
    `(allow file-write* (subpath ${sbplString(codexHomeReal)}))`,
    `(allow file-write* (subpath ${sbplString(tmpReal)}))`,
  ];
  if (sandboxMode === 'workspace-write') {
    lines.push(`(allow file-write* (subpath ${sbplString(wsReal)}))`);
  }

  // Block personal data reads across HOME and external volumes, while allowing
  // traversal metadata & narrow binary runtime paths plus the ephemeral runRoot.
  if (homeReal && homeReal !== '/') {
    lines.push(`(deny file-read* (subpath ${sbplString(homeReal)}))`);
    lines.push(`(allow file-read-metadata (subpath ${sbplString(homeReal)}))`);
  }
  lines.push('(deny file-read* (subpath "/Volumes"))');
  lines.push('(allow file-read-metadata (subpath "/Volumes"))');

  // Re-deny sensitive personal directories completely (even if someone later relaxes HOME).
  for (const sensitive of ['.codex', '.ssh', '.aws', '.gnupg', '.config', 'Documents', 'Desktop', 'Downloads', 'Library']) {
    const candidate = path.join(homeReal, sensitive);
    lines.push(`(deny file-read* (subpath ${sbplString(candidate)}))`);
  }

  for (const readRoot of [runRootReal, wsReal, codexHomeReal, tmpReal, ...extraReadPaths]) {
    if (!readRoot) continue;
    const real = safeRealpath(readRoot);
    lines.push(`(allow file-read* (subpath ${sbplString(real)}))`);
    if (readRoot !== real) {
      lines.push(`(allow file-read* (subpath ${sbplString(path.resolve(readRoot))}))`);
    }
  }

  return lines.join('\n') + '\n';
}

function buildCodexExecArgs({
  workspaceDir,
  model,
  billingBaseUrl,
  envKeyName = 'OPENBOT_SHARED_BILLING_API_KEY',
} = {}) {
  const args = [
    'exec',
    '--json',
    '--ephemeral',
    '--ignore-user-config',
    '--ignore-rules',
    '--skip-git-repo-check',
    '--color',
    'never',
    '--dangerously-bypass-approvals-and-sandbox',
    '-C',
    workspaceDir,
  ];
  if (typeof model === 'string' && MODEL_ID_RE.test(model.trim())) {
    args.push('-m', model.trim());
  }
  args.push(
    '-c', 'model_provider="shared_billing"',
    '-c', 'model_providers.shared_billing.name="Shared Billing"',
    '-c', 'model_providers.shared_billing.base_url=' + JSON.stringify(billingBaseUrl),
    '-c', 'model_providers.shared_billing.env_key=' + JSON.stringify(envKeyName),
    '-c', 'model_providers.shared_billing.wire_api="responses"',
    '-c', 'mcp_servers={}',
    '-'
  );
  return args;
}

function buildDockerArgs({
  workspaceDir,
  sandboxMode = 'read-only',
  envKeys = ['OPENBOT_SHARED_BILLING_API_KEY', 'CODEX_HOME', 'CODEX_SQLITE_HOME'],
  image = DEFAULT_DOCKER_IMAGE,
  codexArgs = [],
} = {}) {
  const mountMode = sandboxMode === 'workspace-write' ? 'rw' : 'ro';
  const args = [
    'run',
    '--rm',
    '--init',
    '-i',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=128',
    '--memory=1g',
    '--cpus=2',
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=256m',
    '--tmpfs', '/codex-home:rw,nosuid,size=128m',
    '-v', `${workspaceDir}:/workspace:${mountMode}`,
    '-w', '/workspace',
  ];
  for (const key of envKeys) {
    args.push('-e', key);
  }
  args.push(image, 'codex', ...codexArgs);
  return args;
}

function buildAppleContainerArgs({
  workspaceDir,
  sandboxMode = 'read-only',
  envKeys = ['OPENBOT_SHARED_BILLING_API_KEY', 'CODEX_HOME', 'CODEX_SQLITE_HOME'],
  image = DEFAULT_APPLE_CONTAINER_IMAGE,
  codexArgs = [],
} = {}) {
  const mountOpt = sandboxMode === 'workspace-write'
    ? `${workspaceDir}:/workspace`
    : `${workspaceDir}:/workspace:ro`;
  const args = [
    'run',
    '--rm',
    '-i',
    '--memory', '1G',
    '--cpus', '2',
    '--volume', mountOpt,
    '--workdir', '/workspace',
  ];
  for (const key of envKeys) {
    args.push('-e', key);
  }
  args.push(image, 'codex', ...codexArgs);
  return args;
}

function buildSanitizedEnv({
  codexHome,
  tmpDir,
  pathEnv = '/usr/local/bin:/usr/bin:/bin',
  apiKey,
  hostEnv = process.env,
} = {}) {
  const out = {
    PATH: pathEnv || '/usr/local/bin:/usr/bin:/bin',
    HOME: codexHome,
    CODEX_HOME: codexHome,
    CODEX_SQLITE_HOME: codexHome,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    TERM: 'dumb',
    NO_COLOR: '1',
    OPENBOT_SHARED_BILLING_API_KEY: String(apiKey || ''),
  };
  for (const key of PROXY_ENV_KEYS) {
    if (typeof hostEnv?.[key] === 'string' && hostEnv[key].trim()) {
      out[key] = hostEnv[key].trim();
    }
  }
  return out;
}

function normalizeBillingBaseUrl(baseUrl) {
  const raw = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  if (!raw) return '';
  let parsed;
  try { parsed = new URL(raw); } catch { return ''; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return '';
  return raw;
}

function composeConstrainedPrompt({ bot, prompt, messages } = {}) {
  let userText = typeof prompt === 'string' ? prompt.trim() : '';
  if (!userText && Array.isArray(messages) && messages.length) {
    const valid = messages
      .filter(m => m && typeof m.text === 'string' && m.text.trim() && ['user', 'assistant'].includes(m.role))
      .map(m => ({ role: m.role, text: m.text.trim() }));
    if (valid.length === 1 && valid[0].role === 'user') {
      userText = valid[0].text;
    } else if (valid.length > 0) {
      userText = valid.map(m => (m.role === 'user' ? 'User: ' : 'Assistant: ') + m.text).join('\n\n');
    }
  }
  const persona = typeof bot?.persona === 'string' ? bot.persona.trim().slice(0, 8000) : '';
  const sections = [
    '你正在受限对外共享沙箱中运行：只能基于当前用户请求与空临时工作区完成文字回答，禁止尝试读取或推测宿主机资料、个人记忆、真实工程文件或本地凭据。',
  ];
  if (persona) {
    sections.push(`角色设定：\n${persona}`);
  }
  sections.push(`用户请求：\n${userText}`);
  return sections.join('\n\n');
}

function redactRunnerError(text, apiKey) {
  let out = redactSecrets(String(text || ''));
  if (apiKey && typeof apiKey === 'string' && apiKey.length >= 4) {
    out = out.split(apiKey).join('[REDACTED_KEY]');
  }
  return out.slice(0, 1000);
}

async function terminateProcessGroup(child, graceMs = 300) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  const send = (sig) => {
    if (!pid) return;
    if (process.platform !== 'win32') {
      try { process.kill(-pid, sig); return; } catch (_) {}
    }
    try { child.kill(sig); } catch (_) {}
  };
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(giveUpTimer);
      resolve();
    };
    child.once('close', finish);
    send('SIGTERM');
    const killTimer = setTimeout(() => send('SIGKILL'), Math.max(0, graceMs));
    const giveUpTimer = setTimeout(finish, Math.max(200, graceMs + 600));
  });
}

class ConstrainedCodexRunner {
  constructor(options = {}) {
    this.platform = options.platform || process.platform;
    this.homeDir = options.homeDir || os.homedir();
    this.tmpBaseDir = options.tmpBaseDir || '';
    this.env = options.env || process.env;
    this.findBin = options.findBin || findBin;
    this.existsSync = options.existsSync || fs.existsSync;
    this.execFileSync = options.execFileSync || execFileSync;
    this.spawn = options.spawn || spawn;
    this.resolveLaunch = options.resolveLaunch || null;
    this.dockerImage = options.dockerImage || DEFAULT_DOCKER_IMAGE;
    this.appleContainerImage = options.appleContainerImage || DEFAULT_APPLE_CONTAINER_IMAGE;
    this.activeChildren = new Set();
  }

  effectivePathEnv() {
    return this.env?.PATH || process.env.PATH || '/usr/local/bin:/usr/bin:/bin';
  }

  detectBackends(options = {}) {
    return detectSandboxBackends({
      platform: this.platform,
      existsSync: this.existsSync,
      findBin: this.findBin,
      execFileSync: this.execFileSync,
      pathEnv: this.effectivePathEnv(),
      probeDaemon: options.probeDaemon,
      env: this.env,
    });
  }

  resolveCodexCommand(backends, backendId) {
    if (backendId !== 'seatbelt') return { command: 'codex', launch: null };
    if (typeof this.resolveLaunch === 'function') {
      const custom = this.resolveLaunch({ pathEnv: this.effectivePathEnv(), env: this.env });
      if (!custom || !custom.command) {
        throw makeRunnerError('CONSTRAINED_CODEX_UNAVAILABLE', '当前主机未检测到可用的 Codex CLI 执行程序。');
      }
      return { command: safeRealpath(custom.command), launch: custom };
    }
    const spec = getSpec('codex');
    const launch = spec ? agentLaunch(spec, { pathEnv: this.effectivePathEnv(), env: this.env, allowMissingLaunch: true }) : null;
    const bin = launch?.command || this.findBin('codex', this.effectivePathEnv());
    if (!bin) {
      throw makeRunnerError('CONSTRAINED_CODEX_UNAVAILABLE', '当前主机未检测到可用的 Codex CLI 执行程序。');
    }
    return { command: safeRealpath(bin), launch };
  }

  buildInvocation({
    bot,
    policy,
    billingProfile,
    runRoot,
    workspaceDir,
    codexHome,
    tmpDir,
    profileFile,
    probeDaemon = true,
  }) {
    const normalizedPolicy = normalizeAgentPolicy(policy);
    const billingBaseUrl = normalizeBillingBaseUrl(billingProfile?.baseUrl);
    const billingApiKey = typeof billingProfile?.apiKey === 'string' ? billingProfile.apiKey.trim() : '';
    if (!billingBaseUrl || !billingApiKey) {
      throw makeRunnerError('CONSTRAINED_BILLING_KEY_REQUIRED', '所选计费 API 配置缺少有效的 apiKey 或 baseUrl。');
    }

    const backends = this.detectBackends({ probeDaemon });
    const backend = resolveSandboxBackend(normalizedPolicy.sandboxBackend, { backends });
    if (!backend || !backend.available) {
      throw makeRunnerError('CONSTRAINED_SANDBOX_REQUIRED', '必须启用已核验的内核或容器沙箱后方可执行受限 Codex。');
    }

    const effectiveModel = (typeof bot?.model === 'string' && bot.model.trim() && bot.model.trim() !== 'auto'
      ? bot.model.trim()
      : '') || (typeof billingProfile?.model === 'string' ? billingProfile.model.trim() : '');
    const model = effectiveModel && MODEL_ID_RE.test(effectiveModel) ? effectiveModel : '';

    if (backend.id === 'seatbelt') {
      const { command, launch } = this.resolveCodexCommand(backends, 'seatbelt');
      const launchPath = launch?.env?.PATH
        ? [launch.env.PATH, this.effectivePathEnv()].filter(Boolean).join(path.delimiter)
        : this.effectivePathEnv();
      const extraReadPaths = collectExecutableReadRoots(command, launch, safeRealpath(this.homeDir));
      const seatbeltProfile = buildSeatbeltProfile({
        workspaceDir,
        codexHome,
        tmpDir,
        runRoot,
        sandboxMode: normalizedPolicy.sandboxMode,
        homeDir: this.homeDir,
        extraReadPaths,
      });
      const codexArgs = buildCodexExecArgs({
        workspaceDir,
        model,
        billingBaseUrl,
      });
      const env = buildSanitizedEnv({
        codexHome,
        tmpDir,
        pathEnv: launchPath,
        apiKey: billingApiKey,
        hostEnv: this.env,
      });
      return {
        backend,
        policy: normalizedPolicy,
        command: backend.bin || '/usr/bin/sandbox-exec',
        args: ['-f', profileFile, command, ...codexArgs],
        cwd: workspaceDir,
        env,
        seatbeltProfile,
        model: model || billingProfile?.model || 'codex-constrained',
      };
    }

    if (backend.id === 'docker') {
      const codexArgs = buildCodexExecArgs({
        workspaceDir: '/workspace',
        model,
        billingBaseUrl,
      });
      const env = {
        ...buildSanitizedEnv({
          codexHome: '/codex-home',
          tmpDir: '/tmp',
          pathEnv: this.effectivePathEnv(),
          apiKey: billingApiKey,
          hostEnv: this.env,
        }),
      };
      return {
        backend,
        policy: normalizedPolicy,
        command: backend.bin || 'docker',
        args: buildDockerArgs({
          workspaceDir,
          sandboxMode: normalizedPolicy.sandboxMode,
          image: this.dockerImage,
          codexArgs,
        }),
        cwd: workspaceDir,
        env,
        seatbeltProfile: '',
        model: model || billingProfile?.model || 'codex-constrained',
      };
    }

    if (backend.id === 'apple-container') {
      const codexArgs = buildCodexExecArgs({
        workspaceDir: '/workspace',
        model,
        billingBaseUrl,
      });
      const env = buildSanitizedEnv({
        codexHome: '/tmp/codex-home',
        tmpDir: '/tmp',
        pathEnv: this.effectivePathEnv(),
        apiKey: billingApiKey,
        hostEnv: this.env,
      });
      return {
        backend,
        policy: normalizedPolicy,
        command: backend.bin || 'container',
        args: buildAppleContainerArgs({
          workspaceDir,
          sandboxMode: normalizedPolicy.sandboxMode,
          image: this.appleContainerImage,
          codexArgs,
        }),
        cwd: workspaceDir,
        env,
        seatbeltProfile: '',
        model: model || billingProfile?.model || 'codex-constrained',
      };
    }

    throw makeRunnerError('CONSTRAINED_SANDBOX_REQUIRED', '未找到受支持的约束共享沙箱后端。');
  }

  async execute(options = {}) {
    const bot = options.bot;
    const policy = normalizeAgentPolicy(options.policy);
    const billingProfile = options.billingProfile;
    const messages = Array.isArray(options.messages) ? options.messages : null;
    const rawPrompt = typeof options.prompt === 'string' ? options.prompt : '';
    const hasMessageText = Boolean(messages && messages.some(m => m && typeof m.text === 'string' && m.text.trim()));
    if (!rawPrompt.trim() && !hasMessageText) {
      throw makeRunnerError('INVALID_REQUEST', '请输入要发送给 Codex Bot 的内容。');
    }
    const promptBytes = rawPrompt.trim()
      ? Buffer.byteLength(rawPrompt, 'utf8')
      : Buffer.byteLength((messages || []).map(m => String(m?.text || '')).join('\n'), 'utf8');
    if (promptBytes > MAX_PROMPT_BYTES) {
      throw makeRunnerError('INPUT_TOO_LARGE', '输入内容过长，已超出约束共享配额上限。');
    }
    if (options.signal?.aborted) {
      throw makeRunnerError('REQUEST_ABORTED', '请求已取消。');
    }

    const baseTmp = safeRealpath(this.tmpBaseDir || os.tmpdir());
    const runRoot = path.join(baseTmp, 'openbot-constrained-codex-' + crypto.randomUUID());
    const workspaceDir = path.join(runRoot, 'workspace');
    const codexHome = path.join(runRoot, 'codex-home');
    const tmpDir = path.join(runRoot, 'tmp');
    const profileFile = path.join(runRoot, 'sandbox.sb');

    fs.mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

    let invocation;
    let child = null;
    try {
      invocation = this.buildInvocation({
        bot,
        policy,
        billingProfile,
        runRoot,
        workspaceDir,
        codexHome,
        tmpDir,
        profileFile,
        probeDaemon: options.probeDaemon,
      });
      if (invocation.seatbeltProfile) {
        fs.writeFileSync(profileFile, invocation.seatbeltProfile, { mode: 0o600 });
      }
      const composedPrompt = composeConstrainedPrompt({ bot, prompt: rawPrompt, messages });
      const timeoutMs = policy.maxTurnTimeoutSec * 1000;

      return await new Promise((resolve, reject) => {
        let finished = false;
        let lineBuf = '';
        let text = '';
        let errBuf = '';
        let protocolError = '';
        let outputBytes = 0;
        let usage = null;

        const done = (err) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          if (options.signal) options.signal.removeEventListener('abort', onAbort);
          terminateProcessGroup(child, 300).then(() => {
            this.activeChildren.delete(child);
            if (err) {
              err.message = redactRunnerError(err.message, billingProfile?.apiKey);
              reject(err);
              return;
            }
            resolve({
              text: text.trim(),
              model: invocation.model,
              usage,
              stop: 'end_turn',
              sandboxBackend: invocation.backend.id,
              sandboxMode: policy.sandboxMode,
              billingProfileId: policy.billingProfileId,
            });
          }, reject);
        };

        try {
          child = this.spawn(invocation.command, invocation.args, {
            cwd: invocation.cwd,
            env: invocation.env,
            detached: process.platform !== 'win32',
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          this.activeChildren.add(child);
        } catch (error) {
          this.activeChildren.delete(child);
          reject(makeRunnerError('CONSTRAINED_CODEX_LAUNCH_FAILED', '沙箱进程启动失败：' + redactRunnerError(error.message, billingProfile?.apiKey)));
          return;
        }

        const timer = setTimeout(() => {
          done(makeRunnerError('RUN_TIMEOUT', `约束共享 Codex 执行超时（${policy.maxTurnTimeoutSec}s）`));
        }, timeoutMs);
        const onAbort = () => done(makeRunnerError('REQUEST_ABORTED', '请求已取消或凭据已撤销。'));
        if (options.signal) options.signal.addEventListener('abort', onAbort, { once: true });

        const appendText = (chunk) => {
          if (!chunk) return;
          outputBytes += Buffer.byteLength(chunk, 'utf8');
          if (outputBytes > MAX_OUTPUT_BYTES) {
            throw makeRunnerError('OUTPUT_TOO_LARGE', '受限 Codex 输出超过上限。');
          }
          text += chunk;
        };

        const handleLine = (raw) => {
          const line = raw.trim();
          if (!line) return;
          let obj = null;
          try { obj = JSON.parse(line); } catch { obj = null; }
          if (!obj || typeof obj !== 'object') return;
          if (obj.type === 'turn.completed' && obj.usage && typeof obj.usage === 'object') {
            usage = {
              inputTokens: Number.isSafeInteger(obj.usage.input_tokens) ? obj.usage.input_tokens : 0,
              outputTokens: Number.isSafeInteger(obj.usage.output_tokens) ? obj.usage.output_tokens : 0,
            };
          }
          if (obj.type === 'error' || obj.type === 'turn.failed' || (obj.type === 'result' && obj.is_error === true)) {
            const detail = (typeof obj.message === 'string' && obj.message) ||
              (typeof obj.error?.message === 'string' && obj.error.message) ||
              (typeof obj.error === 'string' && obj.error) ||
              'Codex 执行返回错误';
            if (!protocolError) protocolError = redactRunnerError(detail, billingProfile?.apiKey);
            return;
          }
          const delta = extractEventText(obj);
          if (delta) {
            appendText(delta);
            return;
          }
          const final = extractFinalText(obj);
          if (final && !text.trim()) appendText(final);
        };

        child.stdin.on('error', (error) => {
          if (!finished) done(makeRunnerError('CONSTRAINED_CODEX_INPUT_FAILED', '沙箱输入通道异常：' + error.message));
        });
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          if (finished) return;
          try {
            lineBuf += chunk;
            let idx;
            while ((idx = lineBuf.indexOf('\n')) >= 0) {
              const line = lineBuf.slice(0, idx);
              if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
                throw makeRunnerError('OUTPUT_TOO_LARGE', 'Codex 协议行超过缓冲上限。');
              }
              handleLine(line);
              lineBuf = lineBuf.slice(idx + 1);
            }
            if (Buffer.byteLength(lineBuf, 'utf8') > MAX_LINE_BYTES) {
              throw makeRunnerError('OUTPUT_TOO_LARGE', 'Codex 缓冲超过上限。');
            }
          } catch (error) {
            done(error);
          }
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => {
          errBuf = (errBuf + chunk).slice(-4000);
        });
        child.on('error', (error) => {
          done(makeRunnerError('CONSTRAINED_CODEX_LAUNCH_FAILED', '沙箱进程启动失败：' + error.message));
        });
        child.on('close', (code) => {
          if (finished) return;
          try {
            if (lineBuf.trim()) handleLine(lineBuf);
          } catch (error) {
            done(error);
            return;
          }
          if (protocolError || code !== 0) {
            const tail = protocolError || redactRunnerError(errBuf.trim().split('\n').slice(-3).join(' '), billingProfile?.apiKey).slice(0, 300);
            done(makeRunnerError(
              'CONSTRAINED_CODEX_FAILED',
              `受限 Codex 执行未成功（code ${code}）` + (tail ? `：${tail}` : ''),
              { status: 502 }
            ));
            return;
          }
          if (!text.trim()) {
            done(makeRunnerError('CONSTRAINED_CODEX_EMPTY', '受限 Codex 未返回文本内容。', { status: 502 }));
            return;
          }
          done();
        });

        try {
          child.stdin.end(composedPrompt);
        } catch (error) {
          done(makeRunnerError('CONSTRAINED_CODEX_INPUT_FAILED', '发送请求至沙箱失败：' + error.message));
        }
      });
    } finally {
      try {
        fs.rmSync(runRoot, { recursive: true, force: true });
      } catch (_) { /* best-effort ephemeral workspace cleanup */ }
    }
  }

  async stopAll() {
    const children = [...this.activeChildren];
    await Promise.allSettled(children.map(child => terminateProcessGroup(child, 200)));
    this.activeChildren.clear();
  }
}

module.exports = {
  VALID_SHARE_MODES,
  VALID_SANDBOX_BACKENDS,
  VALID_SANDBOX_MODES,
  DEFAULT_AGENT_POLICY,
  POLICY_KEYS,
  normalizeAgentPolicy,
  detectSandboxBackends,
  resolveSandboxBackend,
  buildSeatbeltProfile,
  buildCodexExecArgs,
  buildDockerArgs,
  buildAppleContainerArgs,
  buildSanitizedEnv,
  normalizeBillingBaseUrl,
  composeConstrainedPrompt,
  ConstrainedCodexRunner,
};
