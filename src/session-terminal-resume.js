'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._:@/-]+$/;
const MAX_SESSION_ID_LENGTH = 256;
const MAX_TITLE_LENGTH = 120;

const RESUME_SPECS = Object.freeze({
  codex: {
    id: 'codex',
    bin: 'codex',
    label: 'Codex',
    buildArgs: sessionId => ['resume', sessionId],
  },
  kimi: {
    id: 'kimi',
    bin: 'kimi',
    label: 'Kimi Code',
    buildArgs: sessionId => ['--session', sessionId],
  },
  claude: {
    id: 'claude',
    bin: 'claude',
    label: 'Claude Code',
    buildArgs: sessionId => ['--resume', sessionId],
  },
  opencode: {
    id: 'opencode',
    bin: 'opencode',
    label: 'OpenCode',
    buildArgs: sessionId => ['--session', sessionId],
  },
  gemini: {
    id: 'gemini',
    bin: 'gemini',
    label: 'Gemini CLI',
    buildArgs: sessionId => ['--resume', sessionId],
  },
  agy: {
    id: 'agy',
    bin: 'agy',
    label: 'Antigravity',
    buildArgs: sessionId => ['--resume', sessionId],
  },
  pi: {
    id: 'pi',
    bin: 'pi',
    label: 'Pi',
    buildArgs: sessionId => ['--session', sessionId],
  },
  hermes: {
    id: 'hermes',
    bin: 'hermes',
    label: 'Hermes',
    buildArgs: sessionId => ['--resume', sessionId],
  },
});

const SOURCE_ALIASES = Object.freeze({
  codex: 'codex',
  'agent:codex': 'codex',
  'codex-appserver': 'codex',
  kimi: 'kimi',
  'kimi-code': 'kimi',
  kimicode: 'kimi',
  'agent:kimi': 'kimi',
  claude: 'claude',
  'claude-code': 'claude',
  'agent:claude': 'claude',
  opencode: 'opencode',
  'agent:opencode': 'opencode',
  gemini: 'gemini',
  'agent:gemini': 'gemini',
  agy: 'agy',
  antigravity: 'agy',
  'agent:agy': 'agy',
  pi: 'pi',
  piagent: 'pi',
  'agent:pi': 'pi',
  hermes: 'hermes',
  'agent:hermes': 'hermes',
});

function posixSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function normalizeSourceType(raw) {
  if (typeof raw !== 'string') return '';
  const key = raw.trim().toLowerCase();
  return SOURCE_ALIASES[key] || key;
}

function sanitizeTitle(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_LENGTH);
}

function validateSessionId(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, code: 'MISSING_SESSION_ID', reason: '缺少原生会话 ID，无法在终端中继续。' };
  }
  if (raw.length > MAX_SESSION_ID_LENGTH) {
    return { ok: false, code: 'INVALID_SESSION_ID', reason: '原生会话 ID 过长，已拒绝在终端执行。' };
  }
  if (!SAFE_SESSION_ID_RE.test(raw) || raw.startsWith('-') || raw.includes('..')) {
    return { ok: false, code: 'INVALID_SESSION_ID', reason: '原生会话 ID 包含非法或不安全字符，已拒绝在终端执行。' };
  }
  return { ok: true, sessionId: raw };
}

function validateWorkingDirectory(rawCwd, fsImpl = fs) {
  if (typeof rawCwd !== 'string' || !rawCwd || /[\0\r\n]/.test(rawCwd) || !path.isAbsolute(rawCwd)) {
    return { ok: false, code: 'INVALID_CWD', reason: '缺少有效的本机绝对工作目录，无法在终端中继续。' };
  }
  let stat;
  try {
    stat = fsImpl.statSync(rawCwd);
  } catch {
    return { ok: false, code: 'INVALID_CWD', reason: '会话工作目录不存在或无法访问。' };
  }
  if (!stat || typeof stat.isDirectory !== 'function' || !stat.isDirectory()) {
    return { ok: false, code: 'INVALID_CWD', reason: '会话工作目录不是有效目录。' };
  }
  let realCwd;
  try {
    realCwd = typeof fsImpl.realpathSync === 'function' ? fsImpl.realpathSync(rawCwd) : path.resolve(rawCwd);
  } catch {
    return { ok: false, code: 'INVALID_CWD', reason: '无法解析会话工作目录的真实路径。' };
  }
  if (!realCwd || /[\0\r\n]/.test(realCwd) || !path.isAbsolute(realCwd)) {
    return { ok: false, code: 'INVALID_CWD', reason: '会话工作目录路径无效。' };
  }
  return { ok: true, cwd: realCwd };
}

function formatSafeCommand(bin, args, sessionId) {
  const safeBin = /^[A-Za-z0-9._-]+$/.test(bin) && !bin.startsWith('-') ? bin : posixSingleQuote(bin);
  const formattedArgs = args.map(arg => {
    if (arg !== sessionId && /^--?[A-Za-z0-9][A-Za-z0-9-]*$/.test(arg)) return arg;
    if (arg !== sessionId && /^[A-Za-z0-9._-]+$/.test(arg)) return arg;
    return posixSingleQuote(arg);
  });
  return [safeBin, ...formattedArgs].join(' ');
}

function buildResumeSpec(payload, { fs: fsImpl = fs } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      ok: false,
      target: 'unsupported',
      code: 'INVALID_INPUT',
      reason: '终端继续请求参数无效。',
      sourceType: '',
      cwd: null,
      command: null,
    };
  }

  const sourceType = normalizeSourceType(payload.sourceType);
  const spec = Object.hasOwn(RESUME_SPECS, sourceType) ? RESUME_SPECS[sourceType] : null;
  if (!spec) {
    return {
      ok: false,
      target: 'unsupported',
      code: 'UNSUPPORTED_SOURCE',
      reason: sourceType
        ? `来源「${sourceType}」不支持原生 CLI 终端 Resume，请改用「引用到当前 Bot」继续。`
        : '当前会话来源不支持原生 CLI 终端 Resume。',
      sourceType,
      cwd: null,
      command: null,
    };
  }

  const cwdCheck = validateWorkingDirectory(payload.cwd, fsImpl);
  if (!cwdCheck.ok) {
    return {
      ok: false,
      target: 'unsupported',
      code: cwdCheck.code,
      reason: cwdCheck.reason,
      sourceType,
      cwd: null,
      command: null,
    };
  }

  const idCheck = validateSessionId(payload.nativeSessionId);
  if (!idCheck.ok) {
    return {
      ok: false,
      target: 'unsupported',
      code: idCheck.code,
      reason: idCheck.reason,
      sourceType,
      cwd: cwdCheck.cwd,
      command: null,
    };
  }

  const args = spec.buildArgs(idCheck.sessionId);
  const command = formatSafeCommand(spec.bin, args, idCheck.sessionId);
  const shellCommand = `cd ${posixSingleQuote(cwdCheck.cwd)} && ${command}`;

  return {
    ok: true,
    sourceType,
    nativeSessionId: idCheck.sessionId,
    cwd: cwdCheck.cwd,
    title: sanitizeTitle(payload.title),
    preferExternal: payload.preferExternal === true,
    bin: spec.bin,
    args,
    command,
    shellCommand,
  };
}

function isSuperterminalPluginPresent({
  pluginDir = path.join(__dirname, '..', 'plugins', 'superterminal'),
  fs: fsImpl = fs,
} = {}) {
  try {
    const manifest = fsImpl.statSync(path.join(pluginDir, 'desktop-plugin.json'));
    const worker = fsImpl.statSync(path.join(pluginDir, 'worker.cjs'));
    return Boolean(manifest?.isFile?.() && worker?.isFile?.());
  } catch {
    return false;
  }
}

function detectMacExternalTerminals({
  platform = process.platform,
  home = os.homedir(),
  existsSync = fs.existsSync,
} = {}) {
  if (platform !== 'darwin') return [];
  const candidates = [
    {
      id: 'iterm2',
      app: 'iTerm2',
      paths: [
        '/Applications/iTerm.app',
        ...(home ? [path.join(home, 'Applications', 'iTerm.app')] : []),
      ],
    },
    {
      id: 'terminal',
      app: 'Terminal.app',
      paths: [
        '/System/Applications/Utilities/Terminal.app',
        '/Applications/Utilities/Terminal.app',
      ],
    },
  ];
  const found = [];
  for (const candidate of candidates) {
    const appPath = candidate.paths.find(p => {
      try { return Boolean(existsSync(p)); } catch { return false; }
    });
    if (appPath) found.push({ id: candidate.id, app: candidate.app, appPath });
  }
  return found;
}

function buildAppleScriptArgs(appId, shellCommand) {
  const scriptLines = appId === 'iterm2'
    ? [
        'on run argv',
        'set shellCmd to item 1 of argv',
        'tell application "iTerm"',
        'activate',
        'if (count of windows) = 0 then',
        'create window with default profile',
        'else',
        'tell current window',
        'create tab with default profile',
        'end tell',
        'end if',
        'tell current session of current window',
        'write text shellCmd',
        'end tell',
        'end tell',
        'end run',
      ]
    : [
        'on run argv',
        'set shellCmd to item 1 of argv',
        'tell application "Terminal"',
        'activate',
        'do script shellCmd',
        'end tell',
        'end run',
      ];
  const args = [];
  for (const line of scriptLines) {
    args.push('-e', line);
  }
  args.push('--', shellCommand);
  return { file: '/usr/bin/osascript', args };
}

function defaultRunOsascript(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 10000 }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message || 'osascript failed').trim();
        reject(Object.assign(new Error(detail), { code: error.code || 'OSASCRIPT_FAILED' }));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function launchMacExternalTerminal({
  shellCommand,
  platform = process.platform,
  home = os.homedir(),
  existsSync = fs.existsSync,
  runOsascript = defaultRunOsascript,
} = {}) {
  if (platform !== 'darwin') {
    return { ok: false, reason: '当前仅支持在 macOS 上拉起外部终端，请复制命令手动运行。' };
  }
  const apps = detectMacExternalTerminals({ platform, home, existsSync });
  if (!apps.length) {
    return { ok: false, reason: '未检测到可用的外部终端应用（iTerm2 或 Terminal.app）。' };
  }
  const errors = [];
  for (const candidate of apps) {
    const { file, args } = buildAppleScriptArgs(candidate.id, shellCommand);
    try {
      await runOsascript(file, args);
      return { ok: true, app: candidate.app, appPath: candidate.appPath };
    } catch (error) {
      errors.push(`${candidate.app}: ${error?.message || '启动失败'}`);
    }
  }
  return {
    ok: false,
    reason: `外部终端启动失败（${errors.join('；')}），请复制命令手动运行。`,
  };
}

async function resumeSessionInTerminal(payload, deps = {}) {
  const fsImpl = deps.fs || fs;
  const spec = buildResumeSpec(payload, { fs: fsImpl });
  if (!spec.ok) return spec;

  let fallbackReason = '';
  if (!spec.preferExternal) {
    const pluginPresent = typeof deps.isSuperterminalPluginPresent === 'function'
      ? Boolean(deps.isSuperterminalPluginPresent())
      : isSuperterminalPluginPresent({ pluginDir: deps.pluginDir, fs: fsImpl });

    if (!pluginPresent) {
      fallbackReason = 'Superterminal 插件未安装';
    } else if (typeof deps.getSuperterminalStatus !== 'function') {
      fallbackReason = 'Superterminal 宿主不可用';
    } else {
      let status;
      try {
        status = await deps.getSuperterminalStatus();
      } catch (error) {
        status = { installed: false, enabled: false, error: error?.message || '读取 Superterminal 状态失败' };
      }

      if (!status || status.installed !== true) {
        fallbackReason = status?.error || 'Superterminal 插件未安装';
      } else if (status.enabled !== true) {
        fallbackReason = status?.error || 'Superterminal 插件未启用';
      } else if (status.closing) {
        fallbackReason = 'Superterminal 插件正在关闭';
      } else if (status.error) {
        fallbackReason = String(status.error);
      } else if (typeof deps.launchSuperterminal !== 'function') {
        fallbackReason = 'Superterminal 启动器未连接';
      } else {
        try {
          const launched = await deps.launchSuperterminal({
            cwd: spec.cwd,
            command: spec.command,
            shellCommand: spec.shellCommand,
            bin: spec.bin,
            args: spec.args,
            title: spec.title,
            sourceType: spec.sourceType,
            nativeSessionId: spec.nativeSessionId,
          });
          return {
            ok: true,
            target: 'superterminal',
            command: spec.command,
            cwd: spec.cwd,
            sourceType: spec.sourceType,
            nativeSessionId: spec.nativeSessionId,
            ...(launched && typeof launched === 'object' ? launched : {}),
          };
        } catch (error) {
          fallbackReason = `Superterminal 启动失败：${error?.message || '未知错误'}`;
        }
      }
    }
  } else {
    fallbackReason = '已指定优先使用外部终端';
  }

  const externalLauncher = deps.launchExternalTerminal || (opts => launchMacExternalTerminal({
    ...opts,
    platform: deps.platform,
    home: deps.home,
    existsSync: deps.existsSync,
    runOsascript: deps.runOsascript,
  }));

  let externalResult;
  try {
    externalResult = await externalLauncher({
      cwd: spec.cwd,
      command: spec.command,
      shellCommand: spec.shellCommand,
      bin: spec.bin,
      args: spec.args,
      title: spec.title,
      sourceType: spec.sourceType,
      nativeSessionId: spec.nativeSessionId,
    });
  } catch (error) {
    externalResult = { ok: false, reason: error?.message || '外部终端启动失败' };
  }

  if (externalResult && externalResult.ok) {
    return {
      ok: true,
      target: 'external-terminal',
      app: externalResult.app || 'Terminal.app',
      command: spec.command,
      cwd: spec.cwd,
      fallbackReason,
      sourceType: spec.sourceType,
      nativeSessionId: spec.nativeSessionId,
    };
  }

  return {
    ok: false,
    target: 'command-only',
    command: spec.command,
    cwd: spec.cwd,
    reason: externalResult?.reason || '无法启动内置或外部终端，请复制命令手动运行。',
    fallbackReason,
    sourceType: spec.sourceType,
    nativeSessionId: spec.nativeSessionId,
  };
}

module.exports = {
  SAFE_SESSION_ID_RE,
  RESUME_SPECS,
  posixSingleQuote,
  normalizeSourceType,
  validateSessionId,
  validateWorkingDirectory,
  buildResumeSpec,
  isSuperterminalPluginPresent,
  detectMacExternalTerminals,
  buildAppleScriptArgs,
  launchMacExternalTerminal,
  resumeSessionInTerminal,
};
