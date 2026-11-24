/**
 * 异构智能体接入层。
 *
 * 一个 bot 除了「模型 API」之外，还可以直接挂一个本机智能体：
 *   - transport = 'cli'：一次性非交互调用（codex exec / kimi -p / grok -p …），
 *     读 stdout 的 NDJSON 事件，把文本增量吐出来；
 *   - transport = 'acp'：起一个 ACP（Agent Client Protocol）stdio 服务，
 *     走 JSON-RPC：initialize → session/new → session/prompt，收 session/update。
 *
 * 这里只做「怎么找到它、怎么跟它说话」，不碰 UI 与持久化。
 * 目录描述启动方式；声明、安装发现和协议协商分别留证。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { resolveBuddyLaunch } = require('./buddy-launch');
const { executorFileIdentity, assertExecutorExecutable } = require('./executor-file-identity');
const { resolveCodexCliLaunch } = require('./codex-runtime-resolver');
const { isPlainRecord, redactText } = require('./protocol-sanitizer');
const { diagnoseAgentFailure } = require('./agent-error-remediation');
const isCodex = spec => spec?.id === 'codex' && !spec.adapter;
const isBuddy = spec => ['codebuddy', 'workbuddy'].includes(spec?.id) && !spec.adapter;
function launchIdentity(launch) {
  const identities = launch.identityPaths.map(executorFileIdentity);
  return [...new Map(identities.map(identity => [identity.path, identity])).values()]
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
const IS_WIN = process.platform === 'win32';
const POSIX_MINIMAL_SYSTEM_DIRS = new Set([
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
  '/usr/local/bin',
  '/System/Cryptexes/App/usr/bin',
  '/Library/Apple/usr/bin'
]);

function splitPath(pathEnv) {
  return String(pathEnv || '').split(IS_WIN ? ';' : ':').filter(Boolean);
}

function isExistingDir(dir) {
  try { return fs.statSync(dir).isDirectory(); }
  catch (_) { return false; }
}

function nvmNodeBinDirs(home) {
  const versionsDir = path.join(home, '.nvm', 'versions', 'node');
  let entries;
  try { entries = fs.readdirSync(versionsDir, { withFileTypes: true }); }
  catch (_) { return []; }
  const parseVer = name => name.replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  return entries
    .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
    .map(entry => entry.name)
    .sort((a, b) => {
      const pa = parseVer(a), pb = parseVer(b);
      const len = Math.max(pa.length, pb.length);
      for (let i = 0; i < len; i++) {
        const diff = (pb[i] || 0) - (pa[i] || 0);
        if (diff !== 0) return diff;
      }
      return b.localeCompare(a);
    })
    .map(name => path.join(versionsDir, name, 'bin'))
    .filter(isExistingDir);
}

function standardUserBinDirs(homeDir) {
  if (IS_WIN) return [];
  const home = homeDir || process.env.HOME || os.homedir();
  const candidates = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.bun', 'bin'),
    ...nvmNodeBinDirs(home),
    path.join(home, '.fnm', 'aliases', 'default', 'bin'),
    path.join(home, '.grok', 'bin'),
    path.join(home, '.kimi-code', 'bin'),
    path.join(home, '.opencode', 'bin')
  ];
  return [...new Set(candidates)].filter(isExistingDir);
}

function enrichPathEnv(pathEnv, homeDir) {
  const current = splitPath(pathEnv);
  const extra = standardUserBinDirs(homeDir);
  return [...new Set([...current, ...extra])].join(IS_WIN ? ';' : ':');
}

function isMinimalFinderPath(pathEnv) {
  if (IS_WIN || typeof pathEnv !== 'string') return false;
  const dirs = splitPath(pathEnv);
  return dirs.length > 0 && dirs.every(dir => POSIX_MINIMAL_SYSTEM_DIRS.has(dir));
}

function resolveSearchPathContext(opts = {}) {
  const env = opts.env || process.env;
  const hasExplicitEnvPath = Boolean(opts.env && Object.hasOwn(opts.env, 'PATH'));
  const rawPath = opts.pathEnv !== undefined
    ? opts.pathEnv
    : (hasExplicitEnvPath ? opts.env.PATH : process.env.PATH);
  const explicitEmpty = rawPath === '' || (rawPath !== undefined && splitPath(rawPath).length === 0);
  const strict = opts.env?.OPENBOT_STRICT_PATH === '1' || process.env.OPENBOT_STRICT_PATH === '1';
  const fromUndefinedPath = opts.pathEnv === undefined && !hasExplicitEnvPath;
  const fromFinderPath = isMinimalFinderPath(rawPath) && (!opts.env || !hasExplicitEnvPath || opts.env.PATH === rawPath);
  if (!explicitEmpty && !strict && (fromUndefinedPath || fromFinderPath)) {
    const homeDir = env.HOME || process.env.HOME || os.homedir();
    const enriched = enrichPathEnv(rawPath, homeDir);
    return { pathEnv: enriched, enriched: true, env: { ...env, PATH: enriched } };
  }
  return { pathEnv: rawPath ?? '', enriched: false, env: opts.env || null };
}

function agentLaunch(spec, opts = {}) {
  const searchContext = resolveSearchPathContext(opts);
  if (isCodex(spec)) {
    const env = searchContext.enriched ? searchContext.env : (opts.env || process.env);
    const bin = opts.bin !== undefined ? opts.bin : spec.bin !== 'codex' ? spec.bin : undefined;
    const launch = resolveCodexCliLaunch({ ...opts.codexRuntimeOptions, env, bin, cwd: opts.cwd,
      pathEnv: searchContext.pathEnv });
    if (!launch) {
      if (!opts.allowMissingLaunch && (bin !== undefined || env.OPENBOT_CODEX_BIN !== undefined))
        throw Object.assign(new Error('指定的 Codex 执行程序不可用，未切换其他安装'), { code: 'BOT_EXECUTOR_UNAVAILABLE' });
      return null;
    }
    try {
      const current = launchIdentity(launch);
      if (opts.expectedLaunchIdentity && JSON.stringify(current) !== JSON.stringify(opts.expectedLaunchIdentity)) throw Error('Changed runtime');
      launch.identity = current;
      launch.command = fs.realpathSync(launch.command);
    } catch (_) { throw Object.assign(new Error('Codex 配套运行时已变化，请重新检查'), { code: 'EXECUTOR_EXECUTABLE_CHANGED' }); }
    return launch;
  }
  if (!isBuddy(spec)) return null;
  const env = { ...(searchContext.enriched ? searchContext.env : (opts.env || process.env)) };
  if (spec.id === 'codebuddy' && opts.bin) env.OPENBOT_CODEBUDDY_BIN = opts.bin;
  const launch = resolveBuddyLaunch(spec.id, { env, pathEnv: searchContext.pathEnv });
  if (!launch) throw Object.assign(new Error(spec.id === 'workbuddy' ? '没有找到配套的 WorkBuddy App 与内置执行器' : '没有找到独立 CodeBuddy CLI；WorkBuddy 内置程序不能代用'), { code: 'BOT_EXECUTOR_UNAVAILABLE' });
  if (opts.bin && fs.realpathSync(opts.bin) !== fs.realpathSync(launch.path)) throw Object.assign(new Error('执行器安装已变化，请重新检查'), { code: 'EXECUTOR_EXECUTABLE_CHANGED' });
  if (opts.expectedLaunchIdentity) {
    const current = launchIdentity(launch);
    if (JSON.stringify(current) !== JSON.stringify(opts.expectedLaunchIdentity)) throw Object.assign(new Error('执行器运行时或安装目录已变化，请重新检查'), { code: 'EXECUTOR_EXECUTABLE_CHANGED' });
  }
  launch.command = fs.realpathSync(launch.command);
  if (launch.args.length) {
    const index = launch.scriptArgIndex ?? 0;
    launch.args[index] = fs.realpathSync(launch.args[index]);
  }
  return launch;
}

/**
 * 已知智能体目录。
 * cli.args 里 `{prompt}` 会被替换成提示词；cli.stdin 为 true 时提示词走 stdin。
 * acp.args 是「以 ACP 服务方式启动」的参数；没有 acp 字段表示该工具暂无 ACP。
 */
const CATALOG = [
  {
    id: 'codex',
    name: 'Codex',
    vendor: 'OpenAI',
    bin: 'codex',
    desc: '一次性 exec 调用，使用 Codex workspace-write 沙箱；批准策略沿用本机配置',
    site: 'https://github.com/openai/codex',
    cli: { args: ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '--color', 'never', '-'], stdin: true },
    acp: null,
    appserver: { args: ['app-server'], note: 'Codex 原生 App Server；支持独立 Home 与持续会话' }
  },
  {
    id: 'claude',
    name: 'Claude Code',
    vendor: 'Anthropic',
    bin: 'claude',
    desc: 'Anthropic 官方编码 CLI，stream-json 事件流',
    site: 'https://docs.anthropic.com/en/docs/claude-code',
    cli: { args: ['-p', '--output-format', 'stream-json', '--verbose'] , stdin: true },
    acp: null,
    acpNote: 'Claude Code 本体未配置 ACP；请使用经验证的独立 ACP 适配器和启动参数。'
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    vendor: 'Google',
    bin: 'gemini',
    desc: 'Google 开源 CLI；此预设使用一次性命令行调用',
    site: 'https://github.com/google-gemini/gemini-cli',
    cli: { args: ['-p', '{prompt}', '--output-format', 'json'], stdin: false },
    acp: null,
    acpNote: 'ACP 能力须按已安装版本配置与握手核实。'
  },
  {
    id: 'kimi',
    name: 'Kimi Code',
    vendor: 'Moonshot',
    bin: 'kimi',
    desc: 'Kimi 编码 CLI，原样流式文本输出；ACP 需按已安装版本配置',
    site: 'https://kimi.com',
    cli: { args: ['-p', '{prompt}', '--output-format', 'text'], stdin: false, output: 'text' },
    acp: null,
    acpNote: '此预设未验证 ACP 版本兼容性；可配置自定义 ACP 命令。'
  },
  {
    id: 'qwen',
    name: 'Qwen Code',
    vendor: 'Alibaba',
    bin: 'qwen',
    desc: '通义千问智能体；新绑定默认 ACP，兼容原 CLI 入口',
    site: 'https://github.com/QwenLM/qwen-code',
    cli: { args: ['-p', '{prompt}', '--output-format', 'stream-json'], stdin: false },
    acp: null,
    acpNote: '公开 ACP 入口 qwen --acp；实际能力以当前版本握手为准。'
  },
  {
    id: 'grok',
    name: 'Grok Build',
    vendor: 'xAI',
    bin: 'grok',
    desc: 'Grok 构建型 CLI；输出解析兼容部分 JSON 事件，未声明 ACP',
    site: 'https://x.ai',
    cli: { args: ['-p', '{prompt}', '--output-format', 'streaming-json'], stdin: false },
    acp: null
  },
  {
    id: 'agy',
    name: 'Antigravity',
    vendor: 'Google',
    bin: 'agy',
    desc: 'Google Antigravity 智能体，新绑定通过 ACP 接入；工具权限遵循 Antigravity 配置与 Bot Studio 审批',
    site: 'https://github.com/google-antigravity/antigravity-cli',
    cli: { args: ['--output-format', 'stream-json', '--print', '{prompt}'], stdin: false },
    acp: { args: ['acp'] },
    acpNote: '需安装支持 ACP 的 Antigravity。登录、会话恢复及其他能力以本机协议协商为准。'
  },
  {
    id: 'pi',
    name: 'Pi',
    vendor: 'Earendil',
    bin: 'pi',
    desc: 'pi-coding-agent，非交互 -p + json 输出',
    site: 'https://github.com/earendil-works/pi',
    cli: { args: ['-p', '--mode', 'json'], stdin: true },
    acp: null
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    vendor: 'SST',
    bin: 'opencode',
    desc: '开源编码智能体，可起 ACP 服务',
    site: 'https://opencode.ai',
    cli: { args: ['run', '{prompt}'], stdin: false },
    acp: { args: ['acp'] }
  },
  {
    id: 'cursor-agent',
    name: 'Cursor Agent',
    vendor: 'Cursor',
    bin: 'cursor-agent',
    desc: 'Cursor 的命令行智能体',
    site: 'https://cursor.com',
    cli: { args: ['--print', '--output-format', 'stream-json', '{prompt}'], stdin: false },
    acp: null
  },
  {
    id: 'goose',
    name: 'Goose',
    vendor: 'Block',
    bin: 'goose',
    desc: 'Block 开源智能体；此预设使用一次性命令行调用',
    site: 'https://block.github.io/goose',
    cli: { args: ['run', '-t', '{prompt}'], stdin: false },
    acp: null,
    acpNote: '此预设未验证 ACP 版本兼容性；可配置自定义 ACP 命令。'
  },
  {
    id: 'copilot',
    name: 'Copilot CLI',
    vendor: 'GitHub',
    bin: 'copilot',
    desc: 'GitHub Copilot 的命令行智能体',
    site: 'https://github.com/github/copilot-cli',
    cli: { args: ['-p', '{prompt}'], stdin: false },
    acp: null
  },
  {
    id: 'amp',
    name: 'Amp',
    vendor: 'Sourcegraph',
    bin: 'amp',
    desc: 'Sourcegraph 的终端智能体',
    site: 'https://ampcode.com',
    cli: { args: ['-x', '{prompt}'], stdin: false },
    acp: null
  },
  {
    id: 'aider',
    name: 'Aider',
    vendor: 'Aider',
    bin: 'aider',
    desc: '老牌结对编程 CLI，一问一答模式',
    site: 'https://aider.chat',
    cli: { args: ['--message', '{prompt}', '--yes', '--no-stream'], stdin: false },
    acp: null
  }
];

// Public ACP entry points are provider-specific. CodeBuddy is not WorkBuddy.
Object.assign(CATALOG.find(spec => spec.id === 'qwen'), { acp: { args: ['--acp'] }, defaultTransport: 'acp' });
CATALOG.push({ id: 'codebuddy', name: 'CodeBuddy Code', vendor: 'Tencent', bin: 'codebuddy',
  desc: '腾讯 CodeBuddy 命令行智能体，通过公开 ACP 协议接入；不是 WorkBuddy 桌面',
  site: 'https://www.codebuddy.ai/docs/cli/acp', cli: null, acp: { args: ['--acp'] },
  defaultTransport: 'acp' });
CATALOG.push({ id: 'workbuddy', name: 'WorkBuddy', vendor: 'Tencent', bin: 'workbuddy',
  desc: '使用 WorkBuddy App 配套执行器和原生登录，通过 ACP 执行任务',
  site: 'https://www.workbuddy.cn', cli: null, acp: { args: ['--acp'] }, defaultTransport: 'acp',
  acpNote: '本机 WorkBuddy 5.8.3 独立 ACP 存在已知断连兼容边界，建议优先使用独立 CodeBuddy Code' });

Object.assign(CATALOG.find(spec => spec.id === 'kimi'), { acp: { args: ['acp'] },
  desc: 'Kimi Code；新建 Bot 默认公开 ACP，保留原 CLI 入口', acpNote: 'kimi acp；登录及能力以已安装版本实际回包为准' });
CATALOG.push({ id: 'cline', name: 'Cline', vendor: 'Cline', bin: 'cline',
  desc: 'Cline CLI，通过公开 ACP 接入', site: 'https://docs.cline.bot/cline-cli', cli: null,
  acp: { args: ['--acp'] }, defaultTransport: 'acp' });

CATALOG.push({ id: 'hermes', name: 'Hermes Agent', vendor: 'Nous Research', bin: 'hermes',
  desc: 'Hermes 本机智能体，通过公开 ACP 接入', site: 'https://github.com/NousResearch/hermes-agent',
  cli: null, acp: { args: ['acp'] }, defaultTransport: 'acp',
  acpNote: 'hermes acp；支持会话恢复、模型与权限模式切换' });
CATALOG.push({ id: 'openclaw', name: 'OpenClaw', vendor: 'OpenClaw', bin: 'openclaw',
  desc: 'OpenClaw Gateway 桥接智能体，通过公开 ACP 接入', site: 'https://openclaw.ai',
  cli: null, acp: { args: ['acp'] }, defaultTransport: 'acp',
  acpNote: 'openclaw acp；需本机 OpenClaw Gateway 在运行（默认 127.0.0.1:19001）' });
CATALOG.push({ id: 'zcode', name: 'ZCode', vendor: 'Zhipu AI', bin: 'zcode-agent',
  desc: 'ZCode 本地执行适配器（zcode-agent），支持 plan/build/edit/guarded 模式与原生续聊',
  site: 'https://zcode.z.ai',
  cli: { args: ['run', '--json', '--task', '{prompt}'], stdin: false },
  acp: null, defaultTransport: 'cli' });
CATALOG.push({ id: 'muse', name: 'Muse Code', vendor: 'Muse', bin: 'muse',
  desc: 'Muse Code 本机智能体，通过公开 ACP 接入', site: 'https://muse.dev',
  cli: null, acp: { args: ['acp'] }, defaultTransport: 'acp',
  acpNote: 'muse acp；支持会话恢复、多模型目录与权限模式切换' });

Object.assign(CATALOG.find(spec => spec.id === 'copilot'), { acp: { args: ['--acp', '--stdio'] },
  acpNote: '公开预览 ACP；须核实已安装版本与握手' });

const LEGACY_CLI_FALLBACK_IDS = Object.freeze(new Set(['goose', 'amp', 'aider']));
const APP_SERVER_FLAGSHIP_IDS = Object.freeze(new Set(['codex']));

// OpenBot is a protocol client, not a sandbox for arbitrary third-party CLIs.
// Enforce OPENBOT-HOST-LOCAL-AGENT-PROTOCOL-STANDARD 3-tier annotations while preserving legacy defaultTransport fields.
CATALOG.forEach((spec) => {
  if (!['codex', 'agy'].includes(spec.id)) spec.desc += '；权限由该 CLI 自身配置管理';
  if (spec.acp) {
    spec.protocolTier = 'acp';
    spec.preferredTransport = 'acp';
  } else if (spec.appserver && APP_SERVER_FLAGSHIP_IDS.has(spec.id)) {
    spec.protocolTier = 'app-server';
    spec.preferredTransport = 'app-server';
    spec.appServerFlagship = true;
  } else {
    spec.protocolTier = 'cli';
    spec.preferredTransport = 'cli';
    if (LEGACY_CLI_FALLBACK_IDS.has(spec.id)) {
      spec.legacyCliFallback = true;
    }
  }
});

const { createRegistry, projectCapabilities } = require('./agent-adapter-manifest');
const adapterRegistry = createRegistry({ builtinSpecs: CATALOG });
const { createAcpState } = require('./agent-acp-state');
function registerAdapter(manifest) {
  const accepted = adapterRegistry.register(manifest, { source: 'approved-local' });
  const spec = adapterRegistry.toRuntimeSpec(accepted.id);
  spec.defaultTransport = spec.cli ? 'cli' : 'acp';
  CATALOG.push(spec);
  return spec;
}
function adapterInventory() {
  return adapterRegistry.list().map(manifest => ({ id: manifest.id, name: manifest.name,
    sha256: adapterRegistry.digest(manifest.id), capabilities: projectCapabilities(manifest),
    source: getSpec(manifest.id)?.adapter ? 'approved-local' : 'builtin' }));
}

/* ------------------------------ 探测 ------------------------------ */

function isExecutableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch (_) {
    return false;
  }
}

function findBin(bin, pathEnv) {
  if (!bin) return '';
  if (bin.indexOf('/') >= 0 || (IS_WIN && bin.indexOf('\\') >= 0)) {
    return isExecutableFile(bin) ? bin : '';
  }
  const effectivePathEnv = pathEnv === undefined
    ? enrichPathEnv(process.env.PATH, process.env.HOME || os.homedir())
    : pathEnv;
  const dirs = splitPath(effectivePathEnv);
  for (let i = 0; i < dirs.length; i++) {
    const p = path.join(dirs[i], bin + (IS_WIN ? '.cmd' : ''));
    if (isExecutableFile(p)) return p;
  }
  return '';
}

/**
 * 版本行里只留版本号：`codex-cli 0.149.0` → `0.149.0`，`1.0.60 (01a8e1c)` → `1.0.60`。
 * 拿不到就返回空串（界面上不显示版本，不假装知道）。
 */
function pickVersion(text) {
  const line = String(text || '').split('\n').map((x) => x.trim()).filter(Boolean)[0] || '';
  const m = line.match(/(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.]+)?)/);
  return m ? m[1] : '';
}

/** 跑一次 `bin --version`，超时就当拿不到版本（不影响「已安装」判定） */
function probeVersion(bin, timeoutMs, env) {
  return new Promise((resolve) => {
    let done = false;
    let out = '';
    let child;
    const finish = (v) => {
      if (done) return;
      done = true;
      stopOwnedChild(child, 0).then(() => resolve(v), () => resolve(''));
    };
    try {
      if (shuttingDown) return resolve('');
      child = spawn(bin, ['--version'], { detached: !IS_WIN, stdio: ['ignore', 'pipe', 'pipe'], ...(env ? { env } : {}) });
      ownChild(child);
    } catch (e) {
      return resolve('');
    }
    const timer = setTimeout(() => finish(''), timeoutMs || 2500);
    const onData = (b) => { out += b.toString('utf8'); if (out.length > 400) out = out.slice(0, 400); };
    if (child.stdout) child.stdout.on('data', onData);
    if (child.stderr) child.stderr.on('data', onData);
    child.on('error', () => { clearTimeout(timer); finish(''); });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code === 0 ? pickVersion(out) : '');
    });
  });
}

/** 探测本机装了哪些智能体。pathEnv 控制查找；env 可隔离版本探测子进程，默认继承当前环境。 */
async function detectAgents(opts) {
  const o = opts || {};
  const searchContext = resolveSearchPathContext(o);
  const pathEnv = searchContext.pathEnv;
  const detectEnv = searchContext.enriched ? searchContext.env : (o.env || process.env);
  const probeEnv = searchContext.enriched ? searchContext.env : o.env;
  const list = o.catalog || CATALOG;
  const res = await Promise.all(list.map(async (spec) => {
    const launch = isCodex(spec) ? agentLaunch(spec, { ...o, pathEnv, env: detectEnv, allowMissingLaunch: true })
      : isBuddy(spec) ? resolveBuddyLaunch(spec.id, { env: detectEnv, pathEnv }) : null;
    const found = isBuddy(spec) || isCodex(spec) ? launch?.path || '' : findBin(spec.bin, pathEnv);
    const version = launch && !isCodex(spec) ? launch.version || '' :
      found && o.probeVersion !== false ? await probeVersion(found, o.versionTimeout || 2500, launch?.env || probeEnv) : '';
    if (launch?.identity) launch.identity.forEach(assertExecutorExecutable);
    return {
      id: spec.id,
      name: spec.name,
      vendor: spec.vendor,
      desc: spec.desc,
      bin: spec.bin,
      path: found,
      installed: !!found,
      version,
      ...(launch ? { launchIdentity: launch.identity || launchIdentity(launch) } : {}),
      adapter: adapterRegistry.get(spec.id) ? { sha256: adapterRegistry.digest(spec.id),
        ...projectCapabilities(adapterRegistry.get(spec.id)) } : null,
      authentication: 'unknown',
      verification: { installation: found ? 'detected' : 'missing', protocol: 'unprobed', liveTask: 'unverified' },
      transports: {
        cli: !!spec.cli,
        acp: !!spec.acp
      },
      acpNote: spec.acpNote || (spec.acp && spec.acp.note) || '',
      appserverNote: spec.appserver ? spec.appserver.note : ''
    };
  }));
  return res;
}

function getSpec(id) {
  return CATALOG.find((s) => s.id === id) || null;
}

/* --------------------------- 输出解析 --------------------------- */

/**
 * 从一条 NDJSON 事件里抠出「模型说的新文本」。
 * 各家格式不一，这里按已知形状匹配；匹配不到就返回空串（不猜）。
 */
function extractEventText(o) {
  if (!o || typeof o !== 'object') return '';

  // ACP session/update（grok 的 streaming-json 就是这个形状）
  const up = o.update || (o.params && o.params.update);
  if (up && up.sessionUpdate === 'agent_message_chunk' && up.content) {
    if (typeof up.content.text === 'string') return up.content.text;
  }

  // Claude Code / agy / qwen：assistant 消息（整段）
  if (o.type === 'assistant' && o.message && Array.isArray(o.message.content)) {
    return o.message.content
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('');
  }

  // Claude Code：stream_event → content_block_delta（增量）
  if (o.type === 'stream_event' && o.event) {
    const e = o.event;
    if (e.type === 'content_block_delta' && e.delta && typeof e.delta.text === 'string') return e.delta.text;
    return '';
  }

  // Codex：item.completed / 旧版 msg
  if (o.type === 'item.completed' && o.item && o.item.type === 'agent_message') return o.item.text || '';
  if (o.msg && o.msg.type === 'agent_message') return o.msg.message || '';

  // Gemini CLI --output-format stream-json message chunk
  if (o.type === 'message' && o.role === 'assistant' && typeof o.content === 'string') return o.content;

  // Antigravity CLI --output-format stream-json step_update delta
  if (o.event === 'step_update' && o.step_update && o.step_update.step_type === 'agent_response' && typeof o.step_update.text_delta === 'string') {
    return o.step_update.text_delta;
  }

  // Grok Build --output-format streaming-json text event
  if (o.type === 'text' && typeof o.data === 'string') return o.data;

  // 通用兜底
  if (o.type === 'text' && o.part && typeof o.part.text === 'string') return o.part.text;
  if (o.type === 'text' && typeof o.text === 'string') return o.text;
  if (typeof o.delta === 'string') return o.delta;
  if (o.type === 'content_block_delta' && o.delta && typeof o.delta.text === 'string') return o.delta.text;

  return '';
}

/** 最终结果型事件（只在没流到增量时兜底使用） */
function extractFinalText(o) {
  if (!o || typeof o !== 'object') return '';
  if (o.type === 'result' && typeof o.result === 'string') return o.result;
  if (o.type === 'result' && o.result && typeof o.result.text === 'string') return o.result.text;
  if (o.event === 'result' && o.result && typeof o.result.response === 'string' && o.result.status !== 'ERROR') return o.result.response;
  if (typeof o.response === 'string' && !o.error) return o.response;
  return '';
}

/** ACP 的 session/update → { text, status } */
function readAcpUpdate(params) {
  const u = (params && params.update) || null;
  if (!u) return { text: '', status: '' };
  if (u.sessionUpdate === 'agent_message_chunk' && u.content && typeof u.content.text === 'string') {
    return { text: u.content.text, status: '' };
  }
  if (u.sessionUpdate === 'agent_thought_chunk' && u.content && typeof u.content.text === 'string') {
    return { text: '', status: '思考中…' };
  }
  if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
    const title = u.title || (u.kind ? u.kind : '工具调用');
    return { text: '', status: String(title).slice(0, 60) };
  }
  if (u.sessionUpdate === 'plan') return { text: '', status: '规划中…' };
  return { text: '', status: '' };
}

/* --------------------------- ACP 客户端 --------------------------- */

// Every owned process has its own process group. A cancelled request settles
// only after close has been observed and that group has stopped executing.
const ownedChildren = new Map();
const processOwners = new WeakMap();
let shuttingDown = false;
function createProcessOwner() {
  const owner = Object.freeze(Object.create(null));
  processOwners.set(owner, { observed: false });
  return owner;
}
function assertProcessOwner(owner) {
  if (!owner || !processOwners.has(owner)) throw Object.assign(new Error('需要宿主进程归属'), { code: 'AGENT_PROCESS_OWNER_REQUIRED' });
}
function hasOwnedProcesses(owner) {
  assertProcessOwner(owner);
  return [...ownedChildren.values()].some(record => record.owner === owner);
}
async function stopOwnedProcesses(owner) {
  assertProcessOwner(owner);
  const records = [...ownedChildren.values()].filter(record => record.owner === owner);
  records.forEach(record => { if (record.cancel) { try { record.cancel(); } catch (_) {} } });
  const results = await Promise.allSettled(records.map(record => stopOwnedChild(record.child)));
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  return { observed: processOwners.get(owner).observed };
}
function ownChild(child, cancel, cwd, owner) {
  if (ownedChildren.has(child)) {
    const existing = ownedChildren.get(child);
    if (cancel) existing.cancel = cancel;
    return existing;
  }
  const record = { child, cancel, owner, cwd: cwd && path.resolve(cwd), closed: false, stopping: null, cleanupFailed: false };
  if (owner) processOwners.get(owner).observed = true;
  record.closePromise = new Promise((resolve) => child.once('close', () => { record.closed = true; resolve(); }));
  ownedChildren.set(child, record);
  // An exited leader can leave descendants holding inherited pipes open.
  // Stop the remaining group so close can be observed without a timeout.
  child.once('exit', () => { if (groupRunning(record)) stopOwnedChild(child).catch(() => {}); });
  return record;
}
function terminateChild(child, signal) {
  if (!child) return;
  try {
    if (!IS_WIN && child.pid) { process.kill(-child.pid, signal); return; }
  } catch (e) { /* fall back to the child itself */ }
  if (child.exitCode !== null || child.signalCode) return;
  try { child.kill(signal); } catch (e) {}
}
function groupRunning(record) {
  const child = record.child;
  if (IS_WIN || !child.pid) return !record.closed;
  try { process.kill(-child.pid, 0); return true; }
  catch (e) { return e.code !== 'ESRCH'; }
}
async function waitForStopped(record, durationMs) {
  const until = Date.now() + durationMs;
  while (!record.closed || groupRunning(record)) {
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
}
function stopOwnedChild(child, graceMs = 300) {
  if (!child) return Promise.resolve();
  const record = ownedChildren.get(child);
  if (!record) return Promise.resolve();
  if (record.stopping) return record.stopping;
  record.stopping = (async () => {
    terminateChild(child, 'SIGTERM');
    if (!(await waitForStopped(record, graceMs))) {
      terminateChild(child, 'SIGKILL');
      if (!(await waitForStopped(record, 2000))) {
        const error = new Error('智能体进程未能终止（pid ' + (child.pid || 'unknown') + '），请先结束该进程再重试');
        error.code = 'AGENT_CLEANUP_FAILED';
        throw error;
      }
    }
    ownedChildren.delete(child);
  })().catch((error) => {
    record.stopping = null;
    record.cleanupFailed = true;
    throw error;
  });
  return record.stopping;
}
async function shutdownAgents() {
  shuttingDown = true;
  try {
    const errors = [];
    const records = [...ownedChildren.values()];
    records.forEach((record) => { if (record.cancel) { try { record.cancel(); } catch (e) {} } });
    const results = await Promise.allSettled(records.map((record) => stopOwnedChild(record.child)));
    results.forEach((result) => { if (result.status === 'rejected') errors.push(result.reason); });
    if (errors.length) throw new AggregateError(errors, '部分智能体进程未能终止');
  } finally { shuttingDown = false; }
}
function redactAgentError(text) {
  return redactText(text, {
    minSkLength: 12,
    minKvValueLength: 1,
    includeXai: true,
    includeBroadAuth: true,
    includeBroadKv: true,
    includeQueryParams: true,
  }).slice(0, 1000);
}

function summarizeCliStderr(errBuf) {
  const lines = String(errBuf || '').trim().split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  const errIdx = lines.findIndex(l => /\b(?:error|fatal|unauthorized|forbidden|authentication|not logged in|knows no model|no model configured|api_error)\b/i.test(l));
  const chosen = errIdx >= 0 ? lines.slice(errIdx, errIdx + 2) : lines.slice(-3);
  return redactAgentError(chosen.join(' ')).slice(0, 400);
}

// Only the trusted host supplies this per-run bridge configuration. It is not a
// task argument, a user-editable preset or a replacement for host authorization.
// Use the ACP stdio shape as the common representation; provider configuration
// is built from a copy and never written into a CLI's global settings.
function normalizeMcpServers(value) {
  const invalid = () => { throw Object.assign(new Error('受控工具配置无效'), { code: 'BAD_AGENT_MCP_CONFIG' }); };
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 5) return invalid();
  const names = value.map(s => s?.name);
  if (new Set(names).size !== names.length || (names.includes('openbot_browser') && names.length !== 1)) return invalid();
  const plain = isPlainRecord;
  const string = (v, limit) => typeof v === 'string' && v.length <= limit && !v.includes('\0') &&
    // JSON escaping alone cannot make an unpaired UTF-16 surrogate valid TOML.
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(v);
  return Array.from(value, server => {
    if (!plain(server) || Object.keys(server).some(k => !['name', 'command', 'args', 'env'].includes(k)) ||
        !['openbot_browser', 'openbot_settings', 'app_observation', 'android_phone', 'openbot_computer', 'openbot_mcp'].includes(server.name) || !string(server.command, 4096) || !path.isAbsolute(server.command) ||
        !Array.isArray(server.args) || server.args.length > 32 || ![...server.args].every(v => string(v, 4096)) ||
        (server.env !== undefined && (!Array.isArray(server.env) || server.env.length > 32))) return invalid();
    const seen = new Set();
    const env = Array.from(server.env || [], entry => {
      if (!plain(entry) || Object.keys(entry).some(k => !['name', 'value'].includes(k)) ||
          typeof entry.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(entry.name) ||
          seen.has(entry.name) || !string(entry.value, 8192)) return invalid();
      seen.add(entry.name);
      return { name: entry.name, value: entry.value };
    }).sort((a, b) => a.name.localeCompare(b.name));
    return { name: server.name, command: server.command, args: [...server.args], env };
  });
}

// The spec comes from the trusted, admitted adapter registry. Task arguments
// cannot select an injection format or turn an unsupported CLI into an MCP host.
function agentMcpStrategy(spec, transport) {
  if (transport === 'acp') return spec?.acp && (!spec.adapter || spec.adapter.capabilities?.mcp === 'acp') ? 'acp' : 'none';
  if (transport === 'appserver') return spec?.id === 'codex' ? 'codex-cli' : 'none';
  if (transport !== 'cli') return 'none';
  if (spec?.id === 'codex') return 'codex-cli';
  if (spec?.id === 'claude') return 'claude-cli';
  if (!spec?.cli) return 'none';
  const declared = spec.adapter?.capabilities?.mcp;
  return ['codex-cli', 'claude-cli'].includes(declared) ? declared : 'none';
}

function assertMcpSupport(spec, transport, servers) {
  if (servers.length && agentMcpStrategy(spec, transport) === 'none') {
    throw Object.assign(new Error('这个智能体执行方式尚未适配受控工具'), { code: 'AGENT_MCP_UNSUPPORTED' });
  }
}

function appendMcpArgs(args, spec, servers, macComputerSessionIdentity) {
  if (!servers.length) return;
  assertMcpSupport(spec, 'cli', servers);
  if (agentMcpStrategy(spec, 'cli') === 'codex-cli') {
    const computerServers = servers.filter(server => server.name === 'openbot_computer');
    // Only the live, privately branded host bridge may delegate Codex's outer
    // approval to the host's per-operation/window/snapshot approval policy.
    // A server name, copied token or caller-provided approval flag is insufficient.
    const hostApprovedComputer = computerServers.length && macComputerSessionIdentity !== undefined;
    const computerIdentity = hostApprovedComputer ? require('./mac-computer-tools').macComputerSessionIdentity(macComputerSessionIdentity, computerServers) : null;
    for (const server of servers) {
      const env = Object.fromEntries(server.env.map(entry => [entry.name, entry.value]));
      // JSON basic strings use TOML-compatible escapes after Unicode validation.
      const quote = value => JSON.stringify(value);
      const table = '{command=' + quote(server.command) + ',args=[' + server.args.map(quote).join(',') +
        '],env={' + Object.entries(env).map(([key, value]) => quote(key) + '=' + quote(value)).join(',') + '}}';
      args.push('-c', 'mcp_servers.' + server.name + '=' + table);
      if (server.name === 'openbot_computer' && computerIdentity) {
        args.push('-c', 'mcp_servers.openbot_computer.enabled_tools=' + JSON.stringify(computerIdentity.toolNames),
          '-c', 'mcp_servers.openbot_computer.default_tools_approval_mode="prompt"');
        for (const tool of computerIdentity.toolNames) args.push('-c', 'mcp_servers.openbot_computer.tools.' + tool + '.approval_mode="approve"');
      }
    }
  } else {
    const mcpServers = Object.fromEntries(servers.map(server => [server.name, {
      type: 'stdio', command: server.command, args: server.args,
      env: Object.fromEntries(server.env.map(entry => [entry.name, entry.value]))
    }]));
    args.push('--mcp-config', JSON.stringify({ mcpServers }));
  }
}

function redactMcpSecrets(message, servers) {
  let result = String(message || '');
  for (const server of servers) for (const { value } of server.env) {
    if (value.length >= 4) {
      result = result.split(value).join('[REDACTED]');
      result = result.split(JSON.stringify(value).slice(1, -1)).join('[REDACTED]');
    }
  }
  return result;
}

const CLAUDE_SESSION_UUID_RE = /^[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}$/;

function kimiNativeResumeUnverified() {
  return Object.assign(new Error('未能核对原 Kimi 会话，未发送本轮任务'), { code: 'KIMI_NATIVE_RESUME_UNVERIFIED' });
}

function claudeNativeResumeUnverified() {
  return Object.assign(new Error('未能核对原 Claude Code 会话，未发送本轮任务'), { code: 'CLAUDE_NATIVE_RESUME_UNVERIFIED' });
}

const CLI_NATIVE_RESUME_SPECS = Object.freeze({
  claude: Object.freeze({
    label: 'Claude Code',
    flag: '--resume',
    initEvidence: 'claude-cli-init',
    resumeEvidence: 'claude-cli-resume',
    validId: id => typeof id === 'string' && CLAUDE_SESSION_UUID_RE.test(id)
  }),
  pi: Object.freeze({
    label: 'Pi CLI',
    flag: '--session',
    initEvidence: 'pi-cli-init',
    resumeEvidence: 'pi-cli-resume',
    validId: id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(id) && !id.startsWith('-')
  }),
  zcode: Object.freeze({
    label: 'ZCode',
    flag: '--resume',
    initEvidence: 'zcode-cli-init',
    resumeEvidence: 'zcode-cli-resume',
    validId: id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(id) && !id.startsWith('-') && !id.includes('..')
  }),
  grok: Object.freeze({
    label: 'Grok Build',
    flag: '--resume',
    initEvidence: 'grok-cli-init',
    resumeEvidence: 'grok-cli-resume',
    validId: id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(id) && !id.startsWith('-') && !id.includes('..')
  }),
  codex: Object.freeze({
    label: 'Codex CLI',
    flag: null,
    initEvidence: 'codex-thread-started',
    resumeEvidence: 'codex-cli-resume',
    validId: id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(id) && !id.startsWith('-')
  })
});

function isSupportedCliNativeResumeAgent(specId) {
  return typeof specId === 'string' && Object.hasOwn(CLI_NATIVE_RESUME_SPECS, specId);
}

function isValidCliNativeSessionId(specId, sessionId) {
  return isSupportedCliNativeResumeAgent(specId) && CLI_NATIVE_RESUME_SPECS[specId].validId(sessionId);
}

function cliNativeResumeUnverified(specId) {
  if (specId === 'claude') return claudeNativeResumeUnverified();
  const label = CLI_NATIVE_RESUME_SPECS[specId]?.label || specId || 'CLI';
  return Object.assign(new Error(`未能核对原 ${label} 会话，未发送本轮任务`), {
    code: 'NATIVE_RESUME_UNVERIFIED'
  });
}

function openClawGatewayUnavailableError(detail) {
  return Object.assign(
    new Error('OpenClaw Gateway 未启动或无法连接（默认 127.0.0.1:19001），请先启动 OpenClaw Gateway 后重试'),
    { code: 'OPENCLAW_GATEWAY_UNAVAILABLE', ...(detail ? { detail } : {}) }
  );
}

function scrubAdapterEnv(env, specId) {
  const base = env || process.env;
  if (specId === 'codex') return base;
  if (!Object.prototype.hasOwnProperty.call(base, 'CODEX_THREAD_ID') && base.CODEX_THREAD_ID === undefined) {
    return base;
  }
  const copy = { ...base };
  delete copy.CODEX_THREAD_ID;
  return copy;
}

class AcpClient {
  constructor(opts) {
    const o = opts || {};
    if (o.processOwner !== undefined) assertProcessOwner(o.processOwner);
    this.processOwner = o.processOwner;
    this.bin = o.bin;
    this.args = o.args || [];
    this.strictLoadSessionIdentity = o.spec?.id === 'agy' && o.strictLoadSessionIdentity === 'antigravity'
      ? 'antigravity' : o.spec?.id === 'opencode';
    this.kimiNativeSession = o.spec?.id === 'kimi';
    this.isOpenClaw = o.spec?.id === 'openclaw';
    this.initialized = false;
    this.callerClosed = false;
    this.closeError = null;
    this.cwd = path.resolve(o.cwd || process.cwd());
    this.env = scrubAdapterEnv(o.env || process.env, o.spec?.id);
    this.mcpServers = normalizeMcpServers(o.mcpServers);
    this.acpState = createAcpState();
    this.sessionEpoch = 0;
    this.configuring = false;
    this.spawn = o.spawn || spawn;
    this.maxBufferBytes = o.maxBufferBytes || 1024 * 1024;
    this.maxFileBytes = o.maxFileBytes || 1024 * 1024;
    this.permissionTimeoutMs = o.permissionTimeoutMs || 60000;
    this.killGraceMs = o.killGraceMs || 300;
    this.child = null;
    this.seq = 0;
    this.pending = new Map();
    this.permissions = new Map();
    this.executorSignal = o.executorSignal || o.signal || null;
    this.turnHadToolRequest = false;
    this.turnHadSideEffectRequest = false;
    this.buf = '';
    this.onUpdate = o.onUpdate || (() => {});
    this.onNotification = typeof o.onNotification === 'function' ? o.onNotification : null;
    this.onPermission = o.onPermission;
    this.onLog = o.onLog || (() => {});
    this.stderr = '';
    this.closed = false;
    this.started = false;
    this.closePromise = null;
    this.hostContext = o;
    this.hostTurnController = new AbortController();
    this.hostTools = null;
    this.hostToolsPrepared = false;
  }

  async setHostContext(options) {
    await this.clearHostContext();
    this.hostContext = options;
    this.hostTurnController = new AbortController();
    this.hostToolsPrepared = false;
    await this.prepareHostTools();
  }
  async prepareHostTools() {
    if (this.hostToolsPrepared) return;
    this.hostToolsPrepared = true;
    if (typeof this.onPermission !== 'function' || !this.hostContext) return;
    const bound = this.hostContext;
    const approve = this.onPermission;
    this.hostTools = await require('./acp-host-tools').createAcpHostTools({ cwd: this.cwd, env: bound.env || this.env,
      signal: bound.signal, maxFileBytes: this.maxFileBytes, permissionTimeoutMs: this.permissionTimeoutMs,
      getSessionId: () => this.sessionId,
      guard: () => { if (this.closed || this.hostContext !== bound) throw new Error('ACP 宿主回合已变化'); checkBeforeExecute(bound); },
      approve: (...args) => approve(...args) });
  }
  async clearHostContext() {
    const tools = this.hostTools;
    this.hostTurnController?.abort(Object.assign(new Error('ACP 宿主回合已结束'), { code: 'ABORTED' }));
    this.cancelPermissions();
    this.hostContext = null;
    if (tools) await tools.close();
    if (this.hostTools === tools) this.hostTools = null;
  }

  start() {
    if (shuttingDown) return Promise.reject(new Error('智能体服务正在关闭'));
    if (this.closed) return Promise.reject(new Error('ACP 客户端已关闭'));
    if (this.child) return Promise.reject(new Error('ACP 服务已经启动'));
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this.spawn(this.bin, this.args, {
          cwd: this.cwd, env: this.env, detached: !IS_WIN,
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch (e) {
        this.closed = true;
        return reject(new Error('启动 ACP 服务失败：' + e.message));
      }
      this.child = child;
      ownChild(child, () => this.close(new Error('智能体服务正在关闭')).catch(() => {}), this.cwd, this.processOwner);
      // Install every listener before waiting for spawn; ENOENT is asynchronous.
      child.once('spawn', () => { this.started = true; resolve(true); });
      child.on('error', (e) => {
        const err = new Error('ACP 进程起不来：' + e.message);
        this.close(err, { internal: true }).catch(() => {});
        reject(err);
      });
      child.stdin.on('error', (e) => {
        const err = this.maybeOpenClawGatewayError(e.message, { preInitializeEof: true }) ||
          new Error('ACP 输入通道已关闭：' + e.message);
        this.close(err, { internal: true }).catch(() => {});
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => this.feed(chunk));
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk).slice(-4000); });
      this.exitPromise = new Promise((done) => child.once('close', (code, signal) => {
        this.closed = true;
        const tail = redactMcpSecrets(this.stderr.trim().split('\n').slice(-2).join(' '), this.mcpServers);
        const baseErr = new Error('ACP 进程退出（code ' + code + (signal ? ', ' + signal : '') + '）' + (tail ? '：' + tail : ''));
        const err = this.maybeOpenClawGatewayError(baseErr.message, { preInitializeEof: true }) || baseErr;
        this.failAll(err);
        this.cancelPermissions();
        this.close(err, { internal: true }).catch(() => {});
        if (!this.started) reject(err);
        done();
      }));
    });
  }

  maybeOpenClawGatewayError(rawMessage, { preInitializeEof = false } = {}) {
    if (!this.isOpenClaw) return null;
    const stderrTail = redactMcpSecrets(this.stderr.trim().split('\n').slice(-2).join(' '), this.mcpServers);
    const combined = [this.stderr, rawMessage].filter(Boolean).join('\n');
    const gatewayPattern = /(?:econnrefused|connection\s+refused|gateway.*(?:unavailable|unreachable|not\s+running|closed|offline|failed|error|connect)|(?:127\.0\.0\.1|localhost):19001|\b19001\b|acp\s+bridge\s+failed|websocket.*(?:closed|failed|error)|econnreset|enetunreach|ehostunreach)/i;
    if (gatewayPattern.test(combined)) {
      return openClawGatewayUnavailableError(stderrTail || redactMcpSecrets(rawMessage, this.mcpServers));
    }
    if (preInitializeEof && !this.initialized && !this.callerClosed) {
      return openClawGatewayUnavailableError(stderrTail || redactMcpSecrets(rawMessage, this.mcpServers));
    }
    return null;
  }

  feed(chunk) {
    if (this.closed) return;
    this.buf += chunk;
    let idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (Buffer.byteLength(line, 'utf8') > this.maxBufferBytes) {
        this.close(new Error('ACP 协议行超过缓冲上限')).catch(() => {}); return;
      }
      if (line) this.handleLine(line);
      if (this.closed) return;
    }
    if (Buffer.byteLength(this.buf, 'utf8') > this.maxBufferBytes) this.close(new Error('ACP 缓冲超过上限')).catch(() => {});
  }

  handleLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch (e) { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null;
    if (hasId && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
      const pending = this.pending.get(msg.id);
      if (pending) {
        this.pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error) {
          const message = redactMcpSecrets(msg.error.message || 'ACP 调用失败', this.mcpServers);
          const gwErr = this.maybeOpenClawGatewayError(message);
          pending.reject(gwErr || Object.assign(new Error(message),
            Number.isSafeInteger(msg.error.code) ? { rpcCode: msg.error.code } : {}));
        }
        else pending.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method === 'string') {
      if (hasId) this.answerRequest(msg).catch(() => this.respondError(msg.id, -32000, '客户端请求失败'));
      else this.handleNotification(msg);
    }
  }

  async answerRequest(msg) {
    const params = msg.params || {};
    if (this.exactSessionLoad || (this.hostContext?.nativeResume && !this.sessionId)) {
      this.respondError(msg.id, -32000, '原生会话尚未核对'); return;
    }
    if (this.sessionId && params.sessionId !== this.sessionId) {
      this.respondError(msg.id, -32602, '会话 ID 不匹配'); return;
    }
    this.turnHadToolRequest = true;
    if (msg.method !== 'fs/read_text_file') this.turnHadSideEffectRequest = true;
    if (msg.method === 'session/request_permission') {
      if (this.permissions.has(msg.id)) { this.respondError(msg.id, -32600, '重复的请求 ID'); return; }
      if (this.permissions.size >= 32) { this.respond(msg.id, { outcome: { outcome: 'cancelled' } }); return; }
      const options = Array.isArray(params.options) ? params.options : [];
      const bound = this.hostContext, callback = this.onPermission;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, this.hostTurnController.signal, ...(bound?.signal ? [bound.signal] : [])]);
      const current = () => {
        if (!bound || this.hostContext !== bound || this.closed || signal.aborted ||
            this.sessionId && params.sessionId !== this.sessionId) return false;
        try { checkBeforeExecute(bound); return true; } catch (_) { return false; }
      };
      return new Promise((done) => {
        const finish = choice => {
          if (!this.permissions.has(msg.id)) return;
          const entry = this.permissions.get(msg.id);
          clearTimeout(entry.timer); signal.removeEventListener('abort', cancelled);
          this.permissions.delete(msg.id);
          let matches = [];
          if (current()) {
            if (typeof choice === 'string') matches = options.filter(o => o && o.optionId === choice);
            else if (choice && typeof choice.optionId === 'string') matches = options.filter(o => o && o.optionId === choice.optionId && (!choice.kind || o.kind === choice.kind));
            else if (choice && typeof choice.kind === 'string') matches = options.filter(o => o && o.kind === choice.kind);
          }
          const pick = matches.length === 1 && typeof matches[0].optionId === 'string' ? matches[0] : null;
          this.respond(msg.id, { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } });
          controller.abort(Object.assign(new Error('ACP 审批已结束'), { code: 'ABORTED' }));
          done();
        };
        const cancelled = () => finish(null);
        const timer = setTimeout(cancelled, this.permissionTimeoutMs);
        this.permissions.set(msg.id, { finish, timer, controller });
        signal.addEventListener('abort', cancelled, { once: true });
        if (!current() || typeof callback !== 'function') { finish(null); return; }
        Promise.resolve().then(() => current() ? callback(params, { signal }) : null).then(finish, () => finish(null));
      });
    }
    if (msg.method === 'fs/read_text_file') {
      try { this.respond(msg.id, { content: this.readTextFile(params) }); }
      catch (e) { this.respondError(msg.id, -32000, e.message); }
      return;
    }
    if (require('./acp-host-tools').ACP_HOST_METHODS.has(msg.method)) {
      if (!this.sessionId || params.sessionId !== this.sessionId || !this.hostTools) {
        this.respondError(msg.id, -32000, 'ACP 宿主操作没有当前会话授权'); return;
      }
      try { this.respond(msg.id, await this.hostTools.invoke(msg.method, params, msg.id)); }
      catch (error) {
        this.respondError(msg.id, -32000, error.message, error.actionApplied ? { actionApplied: true } : undefined);
        if (error.code === 'AGENT_CLEANUP_FAILED') await this.close(error);
      }
      return;
    }
    this.respondError(msg.id, -32601, '不支持的方法：' + msg.method);
  }

  readTextFile(params) {
    if (typeof params.path !== 'string' || !path.isAbsolute(params.path)) throw new Error('文件路径必须是绝对路径');
    const bound = this.hostContext;
    const current = () => {
      if (!bound || this.hostContext !== bound || this.closed || this.hostTurnController.signal.aborted ||
          this.sessionId && params.sessionId !== this.sessionId) throw new Error('ACP 读取没有当前回合授权');
      checkBeforeExecute(bound);
    };
    current();
    // Preserve the host-bound spelling. Resolving a replaced cwd symlink here
    // would silently turn its new target into a freshly authorized root.
    const root = path.resolve(this.cwd);
    const line = params.line === undefined ? 1 : params.line;
    const limit = params.limit;
    if (!Number.isSafeInteger(line) || line < 1 || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))) throw new Error('文件行范围无效');
    let opened;
    try { opened = require('./scoped-file-io').openScopedFile({ root, path: params.path, signal: bound.signal, guard: current }); }
    catch (error) {
      if (error.code === 'SCOPED_PATH_DENIED' || error.code === 'ELOOP' || error.code === 'ENOTDIR') {
        throw Object.assign(new Error('文件超出工作目录或路径不受支持'), { code: error.code });
      }
      throw error;
    }
    const fd = opened.fd;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new Error('仅支持普通文本文件');
      if (stat.size > this.maxFileBytes) throw new Error('文件超过读取上限');
      const bytes = Buffer.alloc(this.maxFileBytes + 1);
      let count = 0;
      while (count < bytes.length) {
        const got = fs.readSync(fd, bytes, count, bytes.length - count, null);
        if (!got) break;
        count += got;
      }
      if (count > this.maxFileBytes) throw new Error('文件超过读取上限');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count));
      if (text.includes('\0')) throw new Error('仅支持文本文件');
      opened.verify(); current();
      if (line === 1 && limit === undefined) return text;
      return text.split(/(?<=\n)/).slice(line - 1, limit === undefined ? undefined : line - 1 + limit).join('');
    } finally { opened.close(); }
  }

  handleNotification(msg) {
    if (msg.method !== 'session/update') return;
    const load = this.exactSessionLoad;
    if (load) {
      if (msg.params?.sessionId !== load.sessionId) { load.mismatch = true; return; }
      const update = msg.params.update;
      if (['user_message_chunk', 'agent_message_chunk'].includes(update?.sessionUpdate) &&
          update.content?.type === 'text' && typeof update.content.text === 'string' && update.content.text.trim()) {
        load.replayed = true;
      }
    }
    if (this.sessionId && (!msg.params || msg.params.sessionId !== this.sessionId)) return;
    try {
      const changed = this.acpState.applySessionUpdate(msg.params);
      if (!load && changed && typeof this.onState === 'function') this.onState(this.acpState.snapshot());
    }
    catch (error) { this.close(error).catch(() => {}); return; }
    if (load) return;
    if (['tool_call', 'tool_call_update'].includes(msg.params?.update?.sessionUpdate)) {
      this.turnHadSideEffectRequest = true;
    }
    if (this.onNotification) {
      try { this.onNotification(msg); } catch (_) {}
    }
    const update = readAcpUpdate(msg.params);
    if (update.text || update.status) {
      try { this.onUpdate(update); } catch (e) { this.close(e).catch(() => {}); }
    }
  }

  respond(id, result) { this.write({ jsonrpc: '2.0', id, result }); }
  respondError(id, code, message, data) { this.write({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } }); }

  write(obj) {
    if (this.closed || !this.child || !this.child.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) return false;
    try { this.child.stdin.write(JSON.stringify(obj) + '\n'); return true; }
    catch (e) { this.close(new Error('ACP 写入失败：' + e.message)).catch(() => {}); return false; }
  }

  request(method, params, timeoutMs) {
    if (this.closed || !this.started) {
      return Promise.reject(this.closeError?.code === 'OPENCLAW_GATEWAY_UNAVAILABLE'
        ? this.closeError
        : (this.maybeOpenClawGatewayError('ACP 服务未运行', { preInitializeEof: this.closed && !this.callerClosed }) || new Error('ACP 服务未运行')));
    }
    if (this.pending.size >= 128) return Promise.reject(new Error('ACP 请求过多'));
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        const baseErr = new Error('ACP 调用超时：' + method);
        const err = this.maybeOpenClawGatewayError(baseErr.message) || baseErr;
        reject(err);
        this.close(err).catch(() => {});
      }, timeoutMs || 180000);
      this.pending.set(id, { resolve, reject, timer });
      if (!this.write({ jsonrpc: '2.0', id, method, params: params || {} })) {
        const err = this.maybeOpenClawGatewayError('ACP 输入通道不可用', { preInitializeEof: true }) || new Error('ACP 输入通道不可用');
        this.failAll(err);
      }
    });
  }

  notify(method, params) { this.write({ jsonrpc: '2.0', method, params: params || {} }); }
  failAll(err) {
    this.pending.forEach((pending) => { clearTimeout(pending.timer); pending.reject(err); });
    this.pending.clear();
  }
  cancelPermissions() { [...this.permissions.values()].forEach((p) => p.finish(null)); }

  async initialize(timeoutMs) {
    await this.prepareHostTools();
    let res;
    try {
      res = await this.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'openbot', version: require('../package.json').version },
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: !!this.hostTools }, terminal: !!this.hostTools,
          session: { configOptions: { boolean: {} } } }
      }, timeoutMs || 20000);
    } catch (error) {
      if (error?.code !== 'OPENCLAW_GATEWAY_UNAVAILABLE') {
        const gwErr = this.maybeOpenClawGatewayError(error?.message, { preInitializeEof: this.closed && !this.callerClosed });
        if (gwErr) throw gwErr;
      }
      throw error;
    }
    if (!res || res.protocolVersion !== 1) throw new Error('ACP 协议版本不兼容');
    this.initialized = true;
    this.rawAuthMethods = Array.isArray(res.authMethods) ? JSON.parse(JSON.stringify(res.authMethods)) : [];
    this.acpState.applyInitialize(res);
    this.sessionEpoch++;
    this.sessionId = null;
    this.capabilities = res.agentCapabilities || {};
    return res;
  }
  async authenticate(methodId, timeoutMs) {
    const method = this.snapshot().authMethods?.find(item => item.id === methodId);
    if (!method || method.type === 'terminal') throw Object.assign(new Error('请选择当前执行器提供的浏览器登录方式'), { code: 'ACP_AUTH_METHOD_UNSUPPORTED' });
    await this.request('authenticate', { methodId }, timeoutMs || 180000);
    return true;
  }
  async newSession(cwd, timeoutMs) {
    this.sessionEpoch++;
    const res = await this.request('session/new', { cwd: cwd || this.cwd, mcpServers: this.mcpServers }, timeoutMs || 30000);
    if (!res || typeof res.sessionId !== 'string' || !res.sessionId) throw new Error('ACP 没有返回 sessionId');
    this.acpState.applySession(res, { source: 'new' });
    this.sessionId = res.sessionId;
    return res.sessionId;
  }
  async loadSession(sessionId, cwd, timeoutMs) {
    if (!this.capabilities || this.capabilities.loadSession !== true) throw new Error('ACP 未声明 loadSession 支持');
    this.sessionId = sessionId;
    this.sessionEpoch++;
    try {
      const res = await this.request('session/load', { sessionId, cwd: cwd || this.cwd, mcpServers: this.mcpServers }, timeoutMs || 30000);
      // ACP permits an empty load result. If a strict load supplies an ID, it must
      // confirm the original one before changing the negotiated session state.
      if (this.strictLoadSessionIdentity && res?.sessionId !== undefined && res.sessionId !== sessionId) {
        if (this.strictLoadSessionIdentity === 'antigravity') {
          throw Object.assign(new Error('Antigravity 未确认原会话，未继续发送。'), { code: 'AGY_RESUME_UNAVAILABLE' });
        }
        throw Object.assign(new Error('OpenCode 未确认原会话，未继续发送。'), { code: 'OPENCODE_SESSION_RUNTIME_UNAVAILABLE' });
      }
      this.acpState.applySession(res, { source: 'load', sessionId });
    }
    catch (e) { this.sessionId = null; throw e; }
    return sessionId;
  }
  async loadExactSession(sessionId, cwd, timeoutMs) {
    if (!this.kimiNativeSession || this.capabilities?.loadSession !== true || this.sessionId || this.exactSessionLoad ||
        typeof sessionId !== 'string' || !sessionId || cwd !== this.cwd) throw kimiNativeResumeUnverified();
    const load = { sessionId, mismatch: false, replayed: false };
    this.exactSessionLoad = load;
    this.sessionId = sessionId;
    this.sessionEpoch++;
    try {
      const result = await this.request('session/load', { sessionId, cwd, mcpServers: this.mcpServers }, timeoutMs || 30000);
      const reply = result ?? {};
      if (typeof reply !== 'object' || Array.isArray(reply)) throw kimiNativeResumeUnverified();
      const hasId = Object.hasOwn(reply, 'sessionId');
      const hasCwd = Object.hasOwn(reply, 'cwd');
      if (this.closed || load.mismatch || (hasId && reply.sessionId !== sessionId) || (hasCwd && reply.cwd !== cwd) ||
          (!load.replayed && !(hasId && hasCwd))) throw kimiNativeResumeUnverified();
      this.acpState.applySession(reply, { source: 'load', sessionId });
      return { sessionId, cwd, sessionEvidence: 'kimi-acp-session-load' };
    } catch (error) {
      this.sessionId = null;
      throw error;
    } finally { this.exactSessionLoad = null; }
  }
  snapshot() { return this.acpState.snapshot(); }
  async configureSession(input, timeoutMs) {
    const invalid = code => Object.assign(new Error(code), { code });
    if (this.closed || !this.sessionId || input?.sessionId !== this.sessionId) throw invalid('ACP_STALE_SESSION');
    if (this.configuring) throw invalid('ACP_CONFIG_BUSY');
    const mode = Object.prototype.hasOwnProperty.call(input, 'modeId');
    if (mode && Object.prototype.hasOwnProperty.call(input, 'configId')) throw invalid('ACP_INVALID_CONFIG_VALUE');
    const params = mode ? this.acpState.selectMode(input.modeId) : this.acpState.selectConfigValue(input.configId, input.value);
    const epoch = this.sessionEpoch, sessionId = this.sessionId;
    this.configuring = true;
    try {
      const result = await this.request(mode ? 'session/set_mode' : 'session/set_config_option', { sessionId, ...params }, timeoutMs || 30000);
      if (this.closed || this.sessionEpoch !== epoch || this.sessionId !== sessionId) throw invalid('ACP_STALE_SESSION');
      return mode ? this.acpState.applyMode(sessionId, params.modeId, result) : this.acpState.applyConfiguration(sessionId, result);
    } finally { this.configuring = false; }
  }
  async configureModel(sessionId, model, timeoutMs) {
    const snap = this.snapshot();
    const candidates = snap.session.configOptions?.filter(option => option.category === 'model' && option.type === 'select') || [];
    if (!model) {
      if (candidates.length === 1) {
        const option = candidates[0];
        if (option.currentValue && Array.isArray(option.options) && option.options.length > 0 &&
            !option.options.some(choice => choice.value === option.currentValue)) {
          return await this.configureSession({ sessionId, configId: option.id, value: option.options[0].value }, timeoutMs);
        }
      }
      return snap;
    }
    if (candidates.length === 1 && candidates[0].options.some(choice => choice.value === model)) {
      const option = candidates[0];
      if (option.currentValue === model && this.sessionId === sessionId && !this.closed) return snap;
      const state = await this.configureSession({ sessionId, configId: option.id, value: model }, timeoutMs);
      if (!state.session.configOptions?.some(item => item.id === option.id && item.currentValue === model)) {
        throw Object.assign(new Error('智能体未确认所选模型，未发送任务'), { code: 'ACP_MODEL_UNCONFIRMED' });
      }
      return state;
    }
    if (candidates.length === 0 && snap.session.models?.currentModelId === model && this.sessionId === sessionId && !this.closed) {
      return snap;
    }
    throw Object.assign(new Error('智能体当前会话未提供唯一明确的模型选项'), { code: 'ACP_MODEL_SELECTION_UNSUPPORTED' });
  }
  async configureMode(sessionId, modeId, timeoutMs) {
    if (!modeId) return this.snapshot();
    const snap = this.snapshot();
    const candidates = snap.session.configOptions?.filter(option => option.category === 'mode' && option.type === 'select') || [];
    if (candidates.length === 1 && candidates[0].options.some(choice => choice.value === modeId)) {
      const option = candidates[0];
      if (option.currentValue === modeId && this.sessionId === sessionId && !this.closed) return snap;
      const state = await this.configureSession({ sessionId, configId: option.id, value: modeId }, timeoutMs);
      if (!state.session.configOptions?.some(item => item.id === option.id && item.currentValue === modeId)) {
        throw Object.assign(new Error('智能体未确认所选执行模式'), { code: 'ACP_MODE_UNCONFIRMED' });
      }
      return state;
    }
    if (snap.session.modes?.availableModes?.some(mode => mode.id === modeId)) {
      if (snap.session.modes.currentModeId === modeId && this.sessionId === sessionId && !this.closed) return snap;
      return await this.configureSession({ sessionId, modeId }, timeoutMs);
    }
    throw Object.assign(new Error('智能体当前会话不支持所选执行模式'), { code: 'ACP_MODE_SELECTION_UNSUPPORTED' });
  }
  async configureEffort(sessionId, effort, timeoutMs) {
    if (!effort) return this.snapshot();
    const snap = this.snapshot();
    const candidates = snap.session.configOptions?.filter(option => option.category === 'thought_level' && option.type === 'select') || [];
    if (candidates.length === 1 && candidates[0].options.some(choice => choice.value === effort)) {
      const option = candidates[0];
      if (option.currentValue === effort && this.sessionId === sessionId && !this.closed) return snap;
      const state = await this.configureSession({ sessionId, configId: option.id, value: effort }, timeoutMs);
      if (!state.session.configOptions?.some(item => item.id === option.id && item.currentValue === effort)) {
        throw Object.assign(new Error('智能体未确认所选思考深度'), { code: 'ACP_EFFORT_UNCONFIRMED' });
      }
      return state;
    }
    throw Object.assign(new Error('智能体当前会话不支持所选思考深度'), { code: 'ACP_EFFORT_SELECTION_UNSUPPORTED' });
  }
  async prompt(sessionId, text, timeoutMs) {
    this.sessionId = sessionId;
    this.turnHadToolRequest = false;
    this.turnHadSideEffectRequest = false;
    const result = await this.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, timeoutMs || 180000);
    // Buddy reports some failed requests inside a successful JSON-RPC result.
    // A refusal/FAILED_MODEL_REQUEST is not a completed model turn.
    let error = result?._meta?.['codebuddy.ai/errorMessage'];
    if (typeof error === 'string' && error.length <= 65536) {
      try { error = JSON.parse(error); } catch { error = { message: error }; }
    }
    if (error || result?._meta?.['codebuddy.ai/outcome'] === 'FAILED_MODEL_REQUEST') {
      const required = error?.data?.category === 'auth';
      const thrown = Object.assign(new Error(redactAgentError(required ? 'Authentication required：请在执行器设置中完成官方登录' : error?.message || '执行器模型请求失败')),
        { code: required ? 'ACP_AUTH_REQUIRED' : 'ACP_MODEL_REQUEST_FAILED', ...(required ? { outcomeUnknown: false } : {}), ...(Number.isSafeInteger(error?.code) ? { rpcCode: error.code } : {}) });
      if (!this.turnHadToolRequest && !(this.executorSignal && this.executorSignal.aborted)) {
        markNativePreEffectTerminal(thrown, this.executorSignal);
      }
      throw thrown;
    }
    if (result?.stopReason === 'refusal') {
      const thrown = Object.assign(new Error('执行器拒绝了本轮请求'), { code: 'ACP_PROMPT_REFUSED' });
      if (!this.turnHadToolRequest && !(this.executorSignal && this.executorSignal.aborted)) {
        markNativePreEffectTerminal(thrown, this.executorSignal);
      }
      throw thrown;
    }
    return result;
  }
  cancel(sessionId) {
    this.cancelPermissions();
    this.hostTools?.cancel();
    if (sessionId) this.notify('session/cancel', { sessionId });
  }
  close(err, opts = {}) {
    if (!opts.internal) this.callerClosed = true;
    if (err && !this.closeError) this.closeError = err;
    if (this.closePromise) return this.closePromise;
    this.cancelPermissions();
    this.closed = true;
    this.buf = '';
    this.failAll(err || new Error('ACP 会话已关闭'));
    this.hostTools?.cancel();
    this.closePromise = Promise.all([stopOwnedChild(this.child, this.killGraceMs), this.clearHostContext()]).catch((error) => {
      this.closePromise = null;
      throw error;
    });
    return this.closePromise;
  }

}

/* ---------------------------- 组装提示词 ---------------------------- */

/** 把四层上下文（system + 最近对话）压成智能体能吃的一段提示词 */
function composePrompt(messages) {
  const list = Array.isArray(messages) ? messages.filter((m) => m && typeof m.content === 'string') : [];
  if (!list.length) return '';
  const sys = list.filter((m) => m.role === 'system').map((m) => m.content.trim()).filter(Boolean).join('\n\n');
  const convo = list.filter((m) => m.role !== 'system');
  if (!convo.length) return sys;
  if (convo.length === 1) return sys ? sys + '\n\n' + convo[0].content : convo[0].content;
  const history = convo.slice(0, -1).map((m) => (m.role === 'user' ? '用户：' : '你：') + m.content).join('\n');
  const last = convo[convo.length - 1].content;
  return (sys ? sys + '\n\n' : '') + '（以下是你和用户之前的对话）\n' + history + '\n\n用户：' + last + '\n\n直接回答用户最后这句话，不要复述上文。';
}

/* ---------------------------- 执行 ---------------------------- */

function buildCliArgs(spec, prompt, cwd) {
  const tpl = (spec.cli && spec.cli.args) || [];
  const useStdin = !!(spec.cli && spec.cli.stdin);
  const args = [];
  tpl.forEach((a) => {
    if (a === '{prompt}') {
      if (!useStdin) args.push(prompt);
      return;
    }
    args.push(a);
  });
  if (spec?.id === 'zcode' && args[0] === 'run' && !args.includes('--cwd')) {
    args.splice(1, 0, '--cwd', path.resolve(cwd || process.cwd()));
  }
  return args;
}

const CLAUDE_PERMISSION_MODES = Object.freeze({
  default: 'manual',
  plan: 'plan',
  'accept-edits': 'acceptEdits',
  auto: 'auto',
  'dont-ask': 'dontAsk',
  turbo: 'bypassPermissions'
});

const GROK_PERMISSION_MODES = Object.freeze({
  default: 'default',
  'accept-edits': 'acceptEdits',
  auto: 'auto',
  'dont-ask': 'dontAsk',
  turbo: 'bypassPermissions',
  plan: 'plan'
});

function appendExecutionOptionArgs(args, spec, opts) {
  const effort = typeof opts?.reasoningEffort === 'string' ? opts.reasoningEffort.trim().toLowerCase() : '';
  const mode = typeof opts?.executionMode === 'string' ? opts.executionMode.trim().toLowerCase() : '';
  if (effort) {
    if (spec.id === 'claude') {
      if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw new Error('Claude Code 推理深度无效');
      args.push('--effort', effort);
    } else if (spec.id === 'pi') {
      if (!['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw new Error('Pi 思考深度无效');
      args.push('--thinking', effort);
    } else if (spec.id === 'grok') {
      if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw new Error('Grok 推理深度无效');
      args.push('--reasoning-effort', effort);
    }
  }
  if (mode) {
    if (spec.id === 'claude') {
      const mapped = CLAUDE_PERMISSION_MODES[mode];
      if (!mapped) throw new Error('Claude Code 执行模式无效');
      args.push('--permission-mode', mapped);
    } else if (spec.id === 'grok') {
      const mapped = GROK_PERMISSION_MODES[mode];
      if (!mapped) throw new Error('Grok 执行模式无效');
      args.push('--permission-mode', mapped);
    } else if (spec.id === 'zcode') {
      if (!['plan', 'build', 'edit', 'guarded'].includes(mode)) throw new Error('ZCode 执行模式无效');
      args.push('--mode', mode);
    }
  }
}

// Dispatch authority must be decided synchronously at the actual boundary,
// including after process cleanup or ACP initialization has yielded control.
function checkBeforeExecute(opts) {
  if (opts.signal && opts.signal.aborted) throw new Error('已停止');
  if (opts.beforeExecute === undefined) return;
  if (typeof opts.beforeExecute !== 'function') throw Object.assign(new Error('执行前检查必须是同步函数'), { code: 'BAD_EXECUTION_GUARD' });
  const result = opts.beforeExecute();
  if (result === false) throw Object.assign(new Error('宿主已拒绝本轮智能体执行'), { code: 'HOST_DENIED' });
  if (result && typeof result.then === 'function') {
    // Consume a rejected promise/thenable while refusing async authorization.
    Promise.resolve(result).catch(() => {});
    throw Object.assign(new Error('执行前检查必须同步完成，未启动本轮操作'), { code: 'ASYNC_EXECUTION_GUARD' });
  }
}

const nativePreEffectTerminals = new WeakMap();

function markNativePreEffectTerminal(error, signal) {
  if (error && typeof error === 'object') {
    nativePreEffectTerminals.set(error, { signal: signal || null });
  }
  return error;
}

function isVerifiedNativePreEffectTerminal(error, signal) {
  if (!error || !nativePreEffectTerminals.has(error)) return false;
  const entry = nativePreEffectTerminals.get(error);
  if (!entry) return false;
  if (entry.signal && signal && entry.signal !== signal) return false;
  return true;
}

/**
 * 跑一次智能体。
 * @returns {Promise<{text:string, model:string, transport:string}>}
 */
async function runAgent(opts) {
  const o = opts || {};
  if (o.processOwner !== undefined) assertProcessOwner(o.processOwner);
  const spec = o.spec;
  if (shuttingDown) throw new Error('智能体服务正在关闭');
  if (!spec) throw new Error('没有指定智能体');
  const launch = agentLaunch(spec, o);
  const searchContext = resolveSearchPathContext(o);
  const bin = launch?.path || o.bin || findBin(spec.bin, searchContext.pathEnv) || spec.bin;
  const prompt = typeof o.prompt === 'string' ? o.prompt : '';
  if (!prompt.trim()) throw new Error('提示词是空的');
  checkBeforeExecute(o);
  if (o.transport != null && !['cli', 'acp'].includes(o.transport)) throw Object.assign(new Error('不支持的智能体协议'), { code: 'AGENT_TRANSPORT_UNSUPPORTED' });
  const transport = o.transport === 'acp' ? 'acp' : o.transport === 'cli' ? 'cli' : (spec.defaultTransport || (spec.cli ? 'cli' : 'acp'));
  const mcpServers = normalizeMcpServers(o.mcpServers);
  assertMcpSupport(spec, transport, mcpServers);
  const cwd = o.cwd || process.cwd();
  for (const record of ownedChildren.values()) {
    if (record.cleanupFailed && (o.processOwner ? record.owner === o.processOwner :
      !record.owner && record.cwd === path.resolve(cwd))) await stopOwnedChild(record.child);
  }
  checkBeforeExecute(o);
  const timeoutMs = o.timeoutMs || 180000;
  const onDelta = o.onDelta || (() => {});
  const onStatus = o.onStatus || (() => {});
  const signal = o.signal;
  const maxOutputBytes = o.maxOutputBytes || 8 * 1024 * 1024;
  const maxBufferBytes = o.maxBufferBytes || 1024 * 1024;

  if (transport === 'acp') {
    if (!spec.acp) throw new Error(spec.name + ' 没有配置 ACP 方式');
    let text = '';
    let outputBytes = 0;
    const acpEnv = scrubAdapterEnv(launch ? launch.env : (searchContext.enriched ? searchContext.env : (o.env || process.env)), spec.id);
    const client = new AcpClient({
      ...o, bin: launch?.command || bin, args: launch ? [...launch.args, ...launch.acpArgs] : spec.acp.args || [],
      env: acpEnv, cwd, mcpServers,
      onPermission: typeof o.onPermission === 'function' ? async (params, operation) => {
        checkBeforeExecute(o);
        const choice = await o.onPermission(params, operation);
        checkBeforeExecute(o);
        return choice;
      } : undefined,
      onUpdate: (update) => {
        if (update.text) {
          outputBytes += Buffer.byteLength(update.text);
          if (outputBytes > maxOutputBytes) throw new Error('智能体输出超过上限');
          text += update.text; onDelta(update.text);
        }
        if (update.status) onStatus(update.status);
      }
    });
    const onAbort = () => { client.cancel(client.sessionId); client.close(new Error('已停止')).catch(() => {}); };
    const timer = setTimeout(() => client.close(new Error('智能体超时')).catch(() => {}), timeoutMs);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    let promptDispatched = false;
    let guardFailed = false;
    const runGuard = () => {
      try { checkBeforeExecute(o); }
      catch (guardErr) { guardFailed = true; throw guardErr; }
    };
    const tryDynamicModelFallback = async (activeSessionId) => {
      if (o.model || client.turnHadSideEffectRequest || text.trim() || signal?.aborted) return false;
      const snap = client.snapshot();
      const candidates = snap.session.configOptions?.filter(option => option.category === 'model' && option.type === 'select') || [];
      if (candidates.length !== 1 || !Array.isArray(candidates[0].options) || candidates[0].options.length < 2) return false;
      const option = candidates[0];
      const fallbackChoice = option.options.find(choice => choice.value !== option.currentValue);
      if (!fallbackChoice) return false;
      runGuard();
      await client.configureSession({ sessionId: activeSessionId, configId: option.id, value: fallbackChoice.value }, timeoutMs);
      runGuard();
      return true;
    };
    try {
      runGuard();
      await client.start();
      runGuard();
      await client.initialize(timeoutMs);
      runGuard();
      const sessionId = await client.newSession(cwd, timeoutMs);
      runGuard();
      await client.configureModel(sessionId, o.model, timeoutMs);
      if (o.executionMode) {
        await client.configureMode(sessionId, o.executionMode, timeoutMs);
      }
      if (o.reasoningEffort) {
        await client.configureEffort(sessionId, o.reasoningEffort, timeoutMs);
      }
      runGuard();
      promptDispatched = true;
      let result;
      try {
        result = await client.prompt(sessionId, prompt, timeoutMs);
      } catch (promptErr) {
        const msg = String(promptErr?.message || '');
        const isModelInvalid = !o.model && !client.turnHadSideEffectRequest && !text.trim() && !(signal && signal.aborted) &&
          /knows no model|no model configured|invalid model|model not found|model_not_found|provider\.api_error/i.test(msg);
        if (isModelInvalid && (await tryDynamicModelFallback(sessionId))) {
          result = await client.prompt(sessionId, prompt, timeoutMs);
        } else {
          throw promptErr;
        }
      }
      if (signal && signal.aborted) throw new Error('已停止');
      if (result && result.stopReason === 'cancelled') throw new Error('已停止');
      if (!text.trim() && !o.model && !client.turnHadSideEffectRequest && (await tryDynamicModelFallback(sessionId))) {
        result = await client.prompt(sessionId, prompt, timeoutMs);
        if (signal && signal.aborted) throw new Error('已停止');
        if (result && result.stopReason === 'cancelled') throw new Error('已停止');
      }
      if (!text.trim()) throw new Error('ACP 智能体没有返回文本');
      return { text, model: spec.name + ' · ACP', transport, sessionId, resumed: false, sessionMode: 'oneshot', adapterState: client.snapshot() };
    } catch (err) {
      const aborted = (signal && signal.aborted) || (o.executorSignal && o.executorSignal.aborted) || err?.code === 'ABORTED' || err?.message === '已停止';
      if (!guardFailed && !aborted && !text.trim() && err && typeof err === 'object') {
        const remediation = diagnoseAgentFailure({ error: err, errorCode: err.code || '', agentId: spec.id, transport: 'acp' });
        if (!remediation.loginCommand && Array.isArray(client.rawAuthMethods)) {
          const termAuth = client.rawAuthMethods.map(m => m?._meta?.['terminal-auth']).find(Boolean);
          if (termAuth?.command) {
            const cmdName = path.basename(String(termAuth.command));
            const argStr = Array.isArray(termAuth.args) ? termAuth.args.map(String).join(' ') : '';
            remediation.loginCommand = [cmdName, argStr].filter(Boolean).join(' ').trim();
          }
        }
        if (!err.remediation) err.remediation = remediation;
        if (!err.code && remediation.category === 'auth_401') err.code = 'AGENT_AUTH_REQUIRED';
        else if (!err.code && remediation.category === 'model_invalid') err.code = 'AGENT_MODEL_INVALID';
        else if (!err.code && remediation.category === 'binary_missing') err.code = 'BOT_EXECUTOR_UNAVAILABLE';
        if (!promptDispatched || ['auth_401', 'model_invalid', 'binary_missing'].includes(remediation.category)) {
          markNativePreEffectTerminal(err, o.executorSignal || o.signal);
        }
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      await client.close();
    }
  }

  if (!spec.cli) throw new Error(spec.name + ' 没有配置 CLI 方式');
  const resolveRealCwd = value => {
    try { return fs.realpathSync(path.resolve(value)); }
    catch { return path.resolve(value); }
  };
  const expectedCwd = resolveRealCwd(cwd);
  const rawNativeResume = o.nativeResume !== undefined && o.nativeResume !== null ? o.nativeResume : null;
  const resumeSpec = CLI_NATIVE_RESUME_SPECS[spec.id] || null;
  let cliResume = null;
  if (rawNativeResume) {
    if (!resumeSpec || typeof rawNativeResume !== 'object' || Array.isArray(rawNativeResume)) {
      throw cliNativeResumeUnverified(spec.id);
    }
    let resumeCwd = null;
    if (typeof rawNativeResume.cwd === 'string' && path.isAbsolute(rawNativeResume.cwd) && !rawNativeResume.cwd.includes('\0')) {
      try {
        const resolved = fs.realpathSync(path.resolve(rawNativeResume.cwd));
        if (fs.statSync(resolved).isDirectory()) resumeCwd = resolved;
      } catch {}
    }
    if (!resumeSpec.validId(rawNativeResume.sessionId) || !resumeCwd || resumeCwd !== expectedCwd) {
      throw cliNativeResumeUnverified(spec.id);
    }
    cliResume = Object.freeze({ sessionId: rawNativeResume.sessionId, cwd: resumeCwd });
  }
  const args = (spec.id === 'codex' && cliResume)
    ? ['exec', 'resume', '--json', '--skip-git-repo-check']
    : buildCliArgs(spec, prompt, cwd);
  if (spec.id === 'codex' && mcpServers.some(server => server.name === 'openbot_computer')) {
    require('./mac-computer-tools').macComputerSessionIdentity(o.macComputerSessionIdentity, mcpServers.filter(server => server.name === 'openbot_computer'));
  }
  appendMcpArgs(args, spec, mcpServers, o.macComputerSessionIdentity);
  const modelFlag = ['codex', 'claude', 'pi', 'grok'].includes(spec.id) ? '--model' : spec.adapter?.capabilities.models === 'cli-flag' ? spec.adapter.modelFlag : null;
  if (spec.adapter && o.model && !modelFlag) throw Object.assign(new Error('这个适配器尚未声明模型切换方式'), { code: 'AGENT_MODEL_SELECTION_UNSUPPORTED' });
  if (modelFlag && o.model !== undefined && o.model !== null) {
    if (typeof o.model !== 'string') throw new Error('模型名无效');
    const model = o.model.trim();
    if (model) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(model)) throw new Error('模型名无效');
      args.push(modelFlag, model);
    }
  }
  appendExecutionOptionArgs(args, spec, o);
  if (cliResume) {
    if (spec.id === 'codex') args.push(cliResume.sessionId, '-');
    else args.push(resumeSpec.flag, cliResume.sessionId);
  }
  const useStdin = !!spec.cli.stdin;
  const textOutput = spec.cli.output === 'text';
  const formatIdx = args.indexOf('--output-format');
  const singleJsonOutput = spec.id === 'gemini' && !textOutput && formatIdx >= 0 && args[formatIdx + 1] === 'json';
  onStatus(cliResume ? `${spec.name} 原生续接会话…` : 'CLI 一次性运行；上下文由本次提示词提供');
  return new Promise((resolve, reject) => {
    let child;
    try { checkBeforeExecute(o);
      if (agentMcpStrategy(spec, 'cli') === 'codex-cli' && mcpServers.some(server => server.name === 'openbot_computer')) require('./mac-computer-tools').macComputerSessionIdentity(o.macComputerSessionIdentity, mcpServers.filter(server => server.name === 'openbot_computer'));
    }
    catch (e) { reject(e); return; }
    try {
      if (launch?.identity) launch.identity.forEach(assertExecutorExecutable);
      const cliEnv = launch?.product === 'codex' ? launch.env : scrubAdapterEnv(searchContext.enriched ? searchContext.env : (o.env || process.env), spec.id);
      child = (o.spawn || spawn)(launch?.product === 'codex' ? launch.command : bin, args, { cwd, env: cliEnv, detached: !IS_WIN, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { reject(new Error('启动失败：' + redactMcpSecrets(e.message, mcpServers))); return; }
    const record = ownChild(child, null, cwd, o.processOwner);
    let buf = '', text = '', errBuf = '', protocolError = '', protocolErrorCode = '', outputBytes = 0;
    let nativeSessionId = null, observedCwd = null, usage = null;
    let finished = false;
    const done = (err) => {
      if (finished) return;
      finished = true;
      if (cliResume && !err) {
        if (spec.id === 'claude') {
          if (nativeSessionId !== cliResume.sessionId || (observedCwd && observedCwd !== expectedCwd)) {
            err = claudeNativeResumeUnverified();
          }
        } else if (observedCwd && observedCwd !== expectedCwd) {
          err = cliNativeResumeUnverified(spec.id);
        }
      }
      if (err && mcpServers.length) err.message = redactMcpSecrets(err.message, mcpServers);
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      stopOwnedChild(child, o.killGraceMs || 300).then(() => {
        const nativeEvidence = spec.id === 'claude'
          ? (cliResume
            ? (!err
              ? { transport, sessionId: nativeSessionId, cwd: expectedCwd, resumed: true, sessionMode: 'loaded',
                sessionEvidence: 'claude-cli-resume', ...(usage ? { usage } : {}) }
              : { transport, sessionId: nativeSessionId, cwd: expectedCwd, resumed: false, sessionMode: 'oneshot',
                ...(usage ? { usage } : {}) })
            : { transport, sessionId: nativeSessionId, cwd: expectedCwd, resumed: false,
              sessionMode: nativeSessionId ? 'new' : 'oneshot',
              ...(nativeSessionId ? { sessionEvidence: 'claude-cli-init' } : {}), ...(usage ? { usage } : {}) })
          : (cliResume
            ? (!err
              ? { transport, sessionId: nativeSessionId || cliResume.sessionId, cwd: expectedCwd, resumed: true, sessionMode: 'loaded',
                sessionEvidence: resumeSpec.resumeEvidence, ...(usage ? { usage } : {}) }
              : { transport, sessionId: nativeSessionId, cwd: expectedCwd, resumed: false, sessionMode: 'oneshot',
                ...(usage ? { usage } : {}) })
            : { transport, sessionId: nativeSessionId, resumed: false, sessionMode: 'oneshot',
              ...(nativeSessionId ? { sessionEvidence: resumeSpec?.initEvidence || 'codex-thread-started' } : {}),
              ...(usage ? { usage } : {}) });
        if (err) { if (nativeSessionId) err.nativeEvidence = nativeEvidence; reject(err); }
        else resolve({ text, model: spec.name + ' · CLI', ...nativeEvidence });
      }, reject);
    };
    record.cancel = () => done(new Error('智能体服务正在关闭'));
    const timer = setTimeout(() => done(new Error('智能体超时（' + Math.round(timeoutMs / 1000) + 's）')), timeoutMs);
    const onAbort = () => done(new Error('已停止'));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const emit = (chunk) => {
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > maxOutputBytes) throw new Error('智能体输出超过上限');
      text += chunk; onDelta(chunk);
    };
    const acceptCliSessionId = (sid, conflictMessage) => {
      if (sid === undefined || sid === null || sid === '') return;
      if (!resumeSpec?.validId(sid)) {
        if (cliResume) throw cliNativeResumeUnverified(spec.id);
        return;
      }
      if (cliResume && sid !== cliResume.sessionId) {
        throw cliNativeResumeUnverified(spec.id);
      }
      if (nativeSessionId && nativeSessionId !== sid) {
        throw cliResume ? cliNativeResumeUnverified(spec.id) : new Error(conflictMessage);
      }
      nativeSessionId = sid;
    };
    const take = (raw) => {
      const line = raw.trim();
      if (!line) return;
      let obj;
      try { obj = JSON.parse(line); } catch (e) {}
      if (!obj) { emit(line + '\n'); return; }
      // Only this known native event is session evidence. Arbitrary model text,
      // JSON examples and other CLI providers cannot populate these fields.
      if (spec.id === 'codex' && obj.type === 'thread.started') {
        acceptCliSessionId(obj.thread_id, 'Codex returned conflicting native thread identities');
      }
      if (spec.id === 'codex' && obj.type === 'turn.completed' && obj.usage && typeof obj.usage === 'object') {
        const observed = Object.fromEntries(['input_tokens', 'cached_input_tokens', 'output_tokens'].filter(key => Number.isSafeInteger(obj.usage[key]) && obj.usage[key] >= 0).map(key => [key, obj.usage[key]]));
        if (Object.keys(observed).length) usage = { ...observed, evidence: 'codex-turn-completed' };
      }
      if (spec.id === 'claude' && ((obj.type === 'system' && obj.subtype === 'init') || obj.type === 'result')) {
        if (typeof obj.session_id === 'string' && obj.session_id) {
          if (!CLAUDE_SESSION_UUID_RE.test(obj.session_id)) {
            if (cliResume) throw claudeNativeResumeUnverified();
          } else {
            if (nativeSessionId && nativeSessionId !== obj.session_id) {
              throw cliResume ? claudeNativeResumeUnverified() : new Error('Claude Code returned conflicting native session identities');
            }
            nativeSessionId = obj.session_id;
          }
        }
        if (obj.type === 'system' && obj.subtype === 'init' && typeof obj.cwd === 'string' && path.isAbsolute(obj.cwd) && !obj.cwd.includes('\0')) {
          const resolvedObservedCwd = resolveRealCwd(obj.cwd);
          if (observedCwd && observedCwd !== resolvedObservedCwd) {
            throw cliResume ? claudeNativeResumeUnverified() : new Error('Claude Code returned conflicting working directories');
          }
          observedCwd = resolvedObservedCwd;
        }
        if (obj.type === 'result' && obj.usage && typeof obj.usage === 'object') {
          const observedUsage = Object.fromEntries(
            ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens']
              .filter(key => Number.isSafeInteger(obj.usage[key]) && obj.usage[key] >= 0)
              .map(key => [key, obj.usage[key]])
          );
          if (Object.keys(observedUsage).length) usage = { ...observedUsage, evidence: 'claude-result' };
        }
      }
      if (spec.id === 'pi') {
        if (obj.type === 'session') {
          acceptCliSessionId(obj.id, 'Pi returned conflicting native session identities');
          if (obj.cwd !== undefined) {
            if (typeof obj.cwd !== 'string' || !path.isAbsolute(obj.cwd) || obj.cwd.includes('\0')) {
              if (cliResume) throw cliNativeResumeUnverified('pi');
            } else {
              const resolvedObservedCwd = resolveRealCwd(obj.cwd);
              if (cliResume && resolvedObservedCwd !== expectedCwd) throw cliNativeResumeUnverified('pi');
              if (observedCwd && observedCwd !== resolvedObservedCwd) {
                throw cliResume ? cliNativeResumeUnverified('pi') : new Error('Pi returned conflicting working directories');
              }
              observedCwd = resolvedObservedCwd;
            }
          }
        }
        // Pi --mode json emits native agent events, and can exit zero even
        // when its final assistant message records a provider failure.
        const message = ['message_end', 'turn_end'].includes(obj.type) ? obj.message
          : obj.type === 'agent_end' && Array.isArray(obj.messages) ? obj.messages.findLast(item => item?.role === 'assistant')
            : obj.type === 'message_update' && obj.assistantMessageEvent?.type === 'error' ? obj.assistantMessageEvent.error : null;
        if (message?.role === 'assistant' && ['error', 'aborted'].includes(message.stopReason)) {
          if (!protocolError) {
            protocolError = redactAgentError(typeof message.errorMessage === 'string' && message.errorMessage || 'Pi 模型请求' + (message.stopReason === 'error' ? '失败' : '已中止'));
            if (prompt.length >= 8) protocolError = protocolError.split(prompt).join('[PROMPT OMITTED]');
            protocolErrorCode = message.stopReason === 'error' ? 'PI_MODEL_ERROR' : 'PI_REQUEST_ABORTED';
          }
          return;
        }
        const delta = obj.type === 'message_update' && obj.assistantMessageEvent;
        if (delta?.type === 'text_delta' && typeof delta.delta === 'string') { emit(delta.delta); return; }
        if (message?.role === 'assistant' && !text.trim() && Array.isArray(message.content)) {
          const final = message.content.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text).join('');
          if (final) { emit(final); return; }
        }
      }
      if (spec.id === 'zcode') {
        acceptCliSessionId(obj.session_id || obj.conversation_id || obj.sessionID, 'ZCode returned conflicting native session identities');
      }
      if (spec.id === 'grok') {
        acceptCliSessionId(obj.session_id || obj.sessionId || obj.params?.sessionId, 'Grok returned conflicting native session identities');
      }
      if (spec.id === 'claude' && obj.type === 'assistant' && obj.message?.model === '<synthetic>') {
        const synthText = Array.isArray(obj.message.content)
          ? obj.message.content.filter(c => c && c.type === 'text' && typeof c.text === 'string').map(c => c.text).join(' ').trim()
          : '';
        if (synthText && !protocolError) {
          protocolError = redactAgentError(synthText);
          if (prompt.length >= 8) protocolError = protocolError.split(prompt).join('[PROMPT OMITTED]');
        }
        return;
      }
      if (obj.type === 'error' || obj.type === 'turn.failed' || obj.terminal_reason === 'api_error' || (obj.type === 'result' && obj.is_error === true) || (spec.id === 'gemini' && obj.error)) {
        const errObj = obj.error && typeof obj.error === 'object' ? obj.error : null;
        const detail = (typeof obj.message === 'string' && obj.message) || (errObj && errObj.message) || (typeof obj.error === 'string' && obj.error) || (typeof obj.result === 'string' && obj.result) || '';
        if (detail && !protocolError) {
          protocolError = redactAgentError(detail);
          if (prompt.length >= 8) protocolError = protocolError.split(prompt).join('[PROMPT OMITTED]');
        } else if (!protocolError && obj.terminal_reason === 'api_error') {
          protocolError = redactAgentError(text.trim() || 'API 调用返回错误');
        }
        return;
      }
      const chunk = extractEventText(obj);
      if (chunk) { emit(chunk); return; }
      const final = extractFinalText(obj);
      if (final && !text.trim()) emit(final);
    };
    const takeSingleJsonDocument = (raw) => {
      const trimmed = raw.trim();
      if (!trimmed) return;
      let parsed = null;
      try { parsed = JSON.parse(trimmed); } catch (_) { parsed = null; }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (parsed.error) {
          const detail = (typeof parsed.error === 'string' && parsed.error) ||
            (typeof parsed.error?.message === 'string' && parsed.error.message) ||
            (typeof parsed.error?.type === 'string' && parsed.error.type) ||
            '智能体报告执行失败';
          protocolError = redactAgentError(detail);
          if (prompt.length >= 8) protocolError = protocolError.split(prompt).join('[PROMPT OMITTED]');
          return;
        }
        const body = typeof parsed.response === 'string' ? parsed.response : extractFinalText(parsed) || extractEventText(parsed);
        if (body) emit(body);
        return;
      }
      for (const line of trimmed.split(/\r?\n/)) take(line);
    };
    child.stdin.on('error', (e) => { if (!finished) done(new Error('智能体输入失败：' + e.message)); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (finished) return;
      try {
        // Some CLIs return model text rather than protocol events. Preserve
        // arbitrary JSON, whitespace and UTF-8 chunks as text in that mode;
        // only explicitly marked adapters bypass the NDJSON parser.
        if (textOutput) { emit(chunk); return; }
        if (singleJsonOutput) {
          buf += chunk;
          if (Buffer.byteLength(buf) > maxOutputBytes) throw new Error('智能体输出超过上限');
          return;
        }
        buf += chunk;
        let index;
        while ((index = buf.indexOf('\n')) >= 0) {
          if (Buffer.byteLength(buf.slice(0, index)) > maxBufferBytes) throw new Error('智能体协议行超过缓冲上限');
          take(buf.slice(0, index));
          buf = buf.slice(index + 1);
        }
        if (Buffer.byteLength(buf) > maxBufferBytes) throw new Error('智能体缓冲超过上限');
      } catch (e) { done(e); }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      errBuf += chunk;
      if (errBuf.length > 3200) errBuf = errBuf.slice(0, 1500) + '\n…\n' + errBuf.slice(-1500);
    });
    child.on('error', (e) => {
      const err = new Error('启动失败：' + e.message);
      if (e && e.code === 'ENOENT') {
        err.code = 'BOT_EXECUTOR_UNAVAILABLE';
        err.remediation = diagnoseAgentFailure({ error: err.message, errorCode: err.code, agentId: spec.id, transport: 'cli' });
        markNativePreEffectTerminal(err, o.executorSignal || o.signal);
      }
      done(err);
    });
    child.on('close', (code) => {
      if (finished) return;
      try {
        if (singleJsonOutput) takeSingleJsonDocument(buf);
        else if (buf.trim()) take(buf);
      } catch (e) { done(e); return; }
      if (protocolError || code !== 0) {
        const tail = protocolError || summarizeCliStderr(errBuf) || (code !== 0 && text.trim() ? redactAgentError(text.trim()).slice(0, 300) : '');
        const error = new Error('智能体退出（code ' + code + '）' + (tail ? '：' + tail : ''));
        if (protocolErrorCode) error.code = protocolErrorCode;
        const remediation = diagnoseAgentFailure({ error: tail, errorCode: protocolErrorCode || '', agentId: spec.id, transport: 'cli' });
        error.remediation = remediation;
        if (!error.code && remediation.category === 'auth_401') error.code = 'AGENT_AUTH_REQUIRED';
        else if (!error.code && remediation.category === 'model_invalid') error.code = 'AGENT_MODEL_INVALID';
        else if (!error.code && remediation.category === 'binary_missing') error.code = 'BOT_EXECUTOR_UNAVAILABLE';
        if (text && text.trim()) error.partialOutput = text.trim();
        // An explicit CLI error/result event is terminal protocol evidence.
        // A bare stderr tail or nonzero exit remains outcome-unknown.
        if (protocolError) error.outcomeUnknown = false;
        const aborted = (signal && signal.aborted) || (o.executorSignal && o.executorSignal.aborted);
        if (!aborted && !text.trim() && ['auth_401', 'model_invalid', 'binary_missing'].includes(remediation.category)) {
          markNativePreEffectTerminal(error, o.executorSignal || o.signal);
        }
        done(error); return;
      }
      if (!text.trim()) { done(new Error('CLI 智能体没有返回文本')); return; }
      done();
    });
    if (signal && signal.aborted) { onAbort(); return; }
    try { checkBeforeExecute(o);
      if (spec.id === 'codex' && mcpServers.some(server => server.name === 'openbot_computer')) require('./mac-computer-tools').macComputerSessionIdentity(o.macComputerSessionIdentity, mcpServers.filter(server => server.name === 'openbot_computer'));
    }
    catch (e) { done(e); return; }
    try { child.stdin.end(useStdin ? prompt : undefined); }
    catch (e) { done(new Error('智能体输入失败：' + e.message)); }
  });
}

module.exports = {
  CATALOG,
  registerAdapter,
  adapterInventory,
  detectAgents,
  getSpec,
  findBin,
  standardUserBinDirs,
  enrichPathEnv,
  agentLaunch,
  buildCliArgs,
  composePrompt,
  pickVersion,
  extractEventText,
  extractFinalText,
  readAcpUpdate,
  checkBeforeExecute,
  kimiNativeResumeUnverified,
  claudeNativeResumeUnverified,
  cliNativeResumeUnverified,
  isSupportedCliNativeResumeAgent,
  isValidCliNativeSessionId,
  openClawGatewayUnavailableError,
  normalizeMcpServers,
  agentMcpStrategy,
  assertMcpSupport,
  appendMcpArgs,
  AcpClient,
  createProcessOwner,
  hasOwnedProcesses,
  stopOwnedProcesses,
  isVerifiedNativePreEffectTerminal,
  runAgent,
  shutdownAgents
};
