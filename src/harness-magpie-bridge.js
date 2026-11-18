'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { writeJson } = require('./persistence');

const DEFAULT_MAGPIE_BIN = '/Users/mac/Applications/magpie.app/Contents/MacOS/magpie';
const DEFAULT_KIMI_BIN = '/Users/mac/.kimi-code/bin/kimi';
const DEFAULT_MAGPIE_GATEWAY = 'http://127.0.0.1:3425';

const HARNESS_API_PRESETS = Object.freeze({
  'agent:kimi': [
    { preset: 'moonshot-cn', name: 'Kimi (Moonshot CN)', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k2.5' },
    { preset: 'kimi-code-cn', name: 'Kimi Code (China)', baseUrl: 'https://api.kimi.com/coding/v1', model: 'kimi-for-coding' }
  ],
  dsh: [
    { preset: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' }
  ],
  'agent:claude': [
    { preset: 'anthropic', name: 'Anthropic Claude', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-5' }
  ],
  'agent:codex': [
    { preset: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5' }
  ],
  'agent:gemini': [
    { preset: 'google', name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-pro' }
  ],
  'agent:qwen': [
    { preset: 'qwen-cn', name: 'Qwen (China)', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' }
  ],
  'agent:opencode': [
    { preset: 'opencode-go', name: 'OpenCode Go', baseUrl: 'https://opencode.ai/zen/v1', model: 'kimi-k2.5' }
  ]
});

const URL_HOST_PRESETS = Object.freeze([
  { host: 'api.deepseek.com', preset: 'deepseek' },
  { host: 'api.moonshot.cn', preset: 'moonshot-cn' },
  { host: 'api.moonshot.ai', preset: 'moonshot' },
  { host: 'api.kimi.com', preset: 'kimi-code-cn' },
  { host: 'api.anthropic.com', preset: 'anthropic' },
  { host: 'api.openai.com', preset: 'openai' },
  { host: 'generativelanguage.googleapis.com', preset: 'google' },
  { host: 'dashscope.aliyuncs.com', preset: 'qwen-cn' },
  { host: 'open.bigmodel.cn', preset: 'zhipu' },
  { host: 'api.minimaxi.com', preset: 'minimax-cn' },
  { host: 'api.minimax.chat', preset: 'minimax' },
  { host: 'api.mistral.ai', preset: 'mistral' },
  { host: 'openrouter.ai', preset: 'openrouter' },
  { host: 'opencode.ai', preset: 'opencode-go' },
  { host: 'api.x.ai', preset: 'xai' },
  { host: 'api.siliconflow.cn', preset: 'siliconflow' },
  { host: 'api.stepfun.com', preset: 'stepfun-cn' },
  { host: 'api.together.xyz', preset: 'together' },
  { host: 'api.fireworks.ai', preset: 'fireworks' },
  { host: 'integrate.api.nvidia.com', preset: 'nvidia' }
]);

const CLI_LOGIN_COMMANDS = Object.freeze({
  'agent:kimi': 'kimi login',
  'agent:codex': 'codex login',
  'agent:claude': 'claude auth login',
  'agent:gemini': 'gemini auth login',
  'agent:qwen': 'qwen auth login',
  'agent:opencode': 'opencode auth login'
});

const BUILTIN_MAGPIE_PROVIDER_IDS = new Set(['codex', 'claude', 'gemini', 'antigravity', 'copilot']);

function isInsideDir(targetPath, parentDir) {
  if (!targetPath || !parentDir) return false;
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function scrubSecrets(text, extraSecrets = []) {
  let out = String(text || '');
  if (Array.isArray(extraSecrets)) {
    for (const secret of extraSecrets) {
      const s = String(secret || '');
      if (s.length >= 4) {
        out = out.split(s).join('***');
      }
    }
  }
  return out
    .replace(/\b(sk|obs|obi|ghp|gho|xai|ms)-[A-Za-z0-9._-]{6,}/g, '$1-***')
    .replace(/\b(AIza)[A-Za-z0-9_-]{10,}/g, '$1***')
    .replace(/\b(gsk_|csk-|pplx-|hf_|nvapi-|r8_)[A-Za-z0-9._-]{6,}/g, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{6,}/gi, '$1***')
    .replace(/(^|[\s"'?&])((?:api_?key|access_?token|auth_?token|token|secret|password|key)=)([^\s"'&]+)/gi, '$1$2***')
    .replace(/(\bprovider\s+add\s+(?!url=|key=|id=|name=)\S+\s+)(?!url=|key=|id=|name=)[^\s]+/gi, '$1***')
    .replace(/(\bprovider\s+key\s+\S+\s+)[^\s]+/gi, '$1***');
}

function sanitizeCliError(err, stdout, stderr, redactValues = []) {
  const secrets = Array.isArray(redactValues) ? redactValues : [];
  const cleanStdout = scrubSecrets(err?.stdout ?? stdout ?? '', secrets);
  const cleanStderr = scrubSecrets(err?.stderr ?? stderr ?? '', secrets);
  let rawMsg = typeof err === 'string' ? err : String(err?.message || '');
  const cmd = typeof err?.cmd === 'string' ? err.cmd : '';
  if (cmd && rawMsg.startsWith('Command failed: ' + cmd)) {
    rawMsg = rawMsg.slice(('Command failed: ' + cmd).length).replace(/^\r?\n/, '');
  } else {
    rawMsg = rawMsg.replace(/^Command failed:[^\r\n]*(?:\r?\n)?/i, '');
  }
  let cleanMsg = scrubSecrets(rawMsg, secrets).trim();
  if (!cleanMsg) {
    cleanMsg = cleanStderr.trim()
      || (err?.code != null ? `CLI failed (${err.code})` : (err?.signal ? `CLI terminated (${err.signal})` : 'CLI failed'));
  }
  if (err && typeof err === 'object') {
    try {
      err.message = cleanMsg;
      err.stdout = cleanStdout;
      err.stderr = cleanStderr;
      if ('cmd' in err) delete err.cmd;
      return err;
    } catch (_) {}
  }
  return Object.assign(new Error(cleanMsg), {
    code: err?.code,
    signal: err?.signal,
    stdout: cleanStdout,
    stderr: cleanStderr
  });
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function atomicWritePrivateText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = filePath + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw error;
  }
}

function parseKimiToml(tomlText) {
  const raw = String(tomlText || '');
  const defaultMatch = /^[ \t]*default_model[ \t]*=[ \t]*"([^"\r\n]*)"/m.exec(raw);
  const defaultModel = defaultMatch ? defaultMatch[1].trim() : '';
  const hasManagedProvider = /^[ \t]*\[providers\."managed:kimi-code"\]/m.test(raw) || /^[ \t]*\[providers\.managed:kimi-code\]/m.test(raw);
  const modelIds = [];
  const seen = new Set();
  const modelHeaderRe = /^[ \t]*\[models\.(?:"([^"\r\n]+)"|([A-Za-z0-9_.:/-]+))\]/gm;
  let match;
  while ((match = modelHeaderRe.exec(raw)) !== null) {
    const id = (match[1] || match[2] || '').trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      modelIds.push(id);
    }
  }
  const kimiCodeModels = modelIds.filter(id => id.startsWith('kimi-code/'));
  return { defaultModel, hasManagedProvider, modelIds, kimiCodeModels };
}

function repairKimiDefaultModelText(tomlText, nextModel) {
  const raw = String(tomlText || '');
  const target = String(nextModel || '').trim();
  if (!target || /[\r\n"]/.test(target)) {
    throw Object.assign(new Error('目标 Kimi 默认模型名称无效'), { code: 'INVALID_MODEL' });
  }
  const lineRe = /^([ \t]*default_model[ \t]*=[ \t]*)"[^"\r\n]*"([^\r\n]*)$/m;
  if (lineRe.test(raw)) {
    return raw.replace(lineRe, `$1"${target}"$2`);
  }
  return `default_model = "${target}"\n` + raw;
}

function isLoopbackMagpieUrl(rawUrl, activeGatewayUrl = '', profileId = '') {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let u;
  try { u = new URL(rawUrl); } catch (_) { return false; }
  if (!['http:', 'https:'].includes(u.protocol)) return false;
  const host = u.hostname.toLowerCase();
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) return false;
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  if (port === '3425') return true;
  if (activeGatewayUrl) {
    try {
      const gw = new URL(activeGatewayUrl);
      const gwPort = gw.port || (gw.protocol === 'https:' ? '443' : '80');
      if (port === gwPort) return true;
    } catch (_) {}
  }
  return /^magpie(?:_|-|$)/i.test(String(profileId || ''));
}

function matchMagpiePresetForUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  let u;
  try { u = new URL(rawUrl); } catch (_) { return ''; }
  const host = u.hostname.toLowerCase();
  const hit = URL_HOST_PRESETS.find(item => item.host === host || host.endsWith('.' + item.host));
  return hit ? hit.preset : '';
}

function sanitizeMagpieId(rawId) {
  const clean = String(rawId || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  if (!clean) return 'studio-provider';
  return BUILTIN_MAGPIE_PROVIDER_IDS.has(clean) ? `studio-${clean}` : clean;
}

function parseMagpieProvidersTable(stdout) {
  const ids = new Set();
  const lines = String(stdout || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
    const cols = trimmed.split(/\s{2,}/).map(s => s.trim()).filter(Boolean);
    if (cols.length >= 2 && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(cols[1])) {
      ids.add(cols[1]);
    } else if (/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(cols[0]) && cols[0] !== 'ID' && cols[0] !== 'Name') {
      ids.add(cols[0]);
    }
  }
  return ids;
}

function nonEmptyJsonFile(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > 1024 * 1024) return false;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return false;
    if (Array.isArray(parsed)) return parsed.length > 0;
    return Object.keys(parsed).length > 0;
  } catch (_) {
    return false;
  }
}

function nonEmptyAuthFile(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > 1024 * 1024) return false;
    return fs.readFileSync(filePath, 'utf8').trim().length > 0;
  } catch (_) {
    return false;
  }
}

function createHarnessMagpieBridge({
  userDataDir,
  config,
  codexBotHomes = () => null,
  magpieConnections = () => null,
  openExternal = async () => {},
  execFileImpl = null,
  fetchImpl = globalThis.fetch,
  env = process.env,
  now = () => Date.now()
} = {}) {
  const resolveEnv = () => env || process.env;
  const resolveCliHome = () => {
    const current = resolveEnv();
    return current.OPENBOT_CLI_HOME || current.HOME || os.homedir();
  };
  const resolveMagpieBin = () => {
    const current = resolveEnv();
    if (current.OPENBOT_MAGPIE_BIN) return current.OPENBOT_MAGPIE_BIN;
    return fs.existsSync(DEFAULT_MAGPIE_BIN) ? DEFAULT_MAGPIE_BIN : 'magpie';
  };
  const resolveKimiBin = () => {
    const current = resolveEnv();
    if (current.OPENBOT_KIMI_BIN) return current.OPENBOT_KIMI_BIN;
    return fs.existsSync(DEFAULT_KIMI_BIN) ? DEFAULT_KIMI_BIN : 'kimi';
  };

  function runCli(bin, args, { timeout = 15000, redactValues = [] } = {}) {
    const current = resolveEnv();
    const cliHome = resolveCliHome();
    const childEnv = { ...current, HOME: cliHome };
    if (current.OPENBOT_CLI_HOME) {
      if (!isInsideDir(current.XDG_CONFIG_HOME, cliHome)) {
        childEnv.XDG_CONFIG_HOME = path.join(cliHome, '.config');
      }
      if (!isInsideDir(current.XDG_DATA_HOME, cliHome)) {
        childEnv.XDG_DATA_HOME = path.join(cliHome, '.local', 'share');
      }
    }
    if (typeof execFileImpl === 'function') {
      return new Promise((resolve, reject) => {
        try {
          const maybePromise = execFileImpl(bin, args, { env: childEnv, timeout, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) {
              reject(sanitizeCliError(err, stdout, stderr, redactValues));
            } else {
              resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
            }
          });
          if (maybePromise && typeof maybePromise.then === 'function') {
            maybePromise.then(
              res => resolve({ stdout: String(res?.stdout || ''), stderr: String(res?.stderr || '') }),
              err => reject(sanitizeCliError(err, err?.stdout, err?.stderr, redactValues))
            );
          }
        } catch (err) {
          reject(sanitizeCliError(err, err?.stdout, err?.stderr, redactValues));
        }
      });
    }
    return new Promise((resolve, reject) => {
      execFile(bin, args, { env: childEnv, timeout, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          reject(sanitizeCliError(err, stdout, stderr, redactValues));
        } else {
          resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
        }
      });
    });
  }

  function ledgerPath() {
    if (!userDataDir) return '';
    return path.join(userDataDir, 'magpie-provider-sync.json');
  }

  function readLedger() {
    const file = ledgerPath();
    if (!file) return { version: 1, entries: {} };
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return { version: 1, entries: {} };
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)) {
        return parsed;
      }
    } catch (_) {}
    return { version: 1, entries: {} };
  }

  function writeLedger(ledger) {
    const file = ledgerPath();
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeJson(file, ledger);
  }

  async function activeGatewayUrl() {
    try {
      const status = await magpieConnections?.()?.invoke?.('status');
      if (status && typeof status.gatewayUrl === 'string' && status.gatewayUrl) return status.gatewayUrl;
    } catch (_) {}
    return DEFAULT_MAGPIE_GATEWAY;
  }

  async function probeGatewayModels(gatewayUrl) {
    const base = String(gatewayUrl || DEFAULT_MAGPIE_GATEWAY).replace(/\/+$/, '');
    if (typeof fetchImpl !== 'function') return { reachable: false, modelsCount: 0, models: [] };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
      const res = await fetchImpl(base + '/v1/models', { signal: controller.signal });
      if (!res || !res.ok) return { reachable: false, modelsCount: 0, models: [], status: res?.status || 0 };
      const data = await res.json().catch(() => null);
      const list = Array.isArray(data?.data) ? data.data : [];
      return {
        reachable: true,
        modelsCount: list.length,
        models: list.slice(0, 60).map(item => String(item?.id || '')).filter(Boolean)
      };
    } catch (_) {
      return { reachable: false, modelsCount: 0, models: [] };
    } finally {
      clearTimeout(timer);
    }
  }

  function scanKimiSubscription() {
    const cliHome = resolveCliHome();
    const credFile = path.join(cliHome, '.kimi-code', 'credentials', 'kimi-code.json');
    const configFile = path.join(cliHome, '.kimi-code', 'config.toml');
    const hasCredentials = nonEmptyJsonFile(credFile);
    let parsed = { defaultModel: '', hasManagedProvider: false, modelIds: [], kimiCodeModels: [] };
    let configExists = false;
    try {
      const stat = fs.lstatSync(configFile);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 2 * 1024 * 1024) {
        configExists = true;
        parsed = parseKimiToml(fs.readFileSync(configFile, 'utf8'));
      }
    } catch (_) {}

    if (!hasCredentials) {
      return {
        harnessId: 'agent:kimi',
        status: 'unauthenticated',
        hasLocalSubscription: false,
        needsLogin: true,
        repairable: false,
        defaultModel: parsed.defaultModel,
        suggestedModel: '',
        modelCount: parsed.modelIds.length,
        configExists,
        summary: '未检测到本机 Kimi 订阅登录凭证，可点击登录订阅或配置 API Key。'
      };
    }

    if (!parsed.modelIds.length || !parsed.hasManagedProvider) {
      return {
        harnessId: 'agent:kimi',
        status: 'unconfigured',
        hasLocalSubscription: true,
        needsLogin: true,
        repairable: false,
        defaultModel: parsed.defaultModel,
        suggestedModel: '',
        modelCount: parsed.modelIds.length,
        configExists,
        summary: '已检测到登录凭证，但缺少有效 Kimi 订阅模型配置，请重新登录订阅。'
      };
    }

    const defaultValid = Boolean(parsed.defaultModel && parsed.modelIds.includes(parsed.defaultModel));
    if (!defaultValid) {
      const suggestedModel = parsed.kimiCodeModels.includes('kimi-code/kimi-for-coding')
        ? 'kimi-code/kimi-for-coding'
        : (parsed.kimiCodeModels[0] || parsed.modelIds[0]);
      return {
        harnessId: 'agent:kimi',
        status: 'authenticated_model_stale',
        hasLocalSubscription: true,
        needsLogin: false,
        repairable: true,
        defaultModel: parsed.defaultModel,
        suggestedModel,
        modelCount: parsed.modelIds.length,
        configExists,
        summary: `已检测到本机 Kimi 订阅，但默认模型无效（${parsed.defaultModel || '未设置'}），可一键修复为 ${suggestedModel}。`
      };
    }

    return {
      harnessId: 'agent:kimi',
      status: 'authenticated_ready',
      hasLocalSubscription: true,
      needsLogin: false,
      repairable: false,
      defaultModel: parsed.defaultModel,
      suggestedModel: '',
      modelCount: parsed.modelIds.length,
      configExists,
      summary: `本机 Kimi 订阅已就绪（默认模型：${parsed.defaultModel}）。`
    };
  }

  async function scanCodexSubscription() {
    const cliHome = resolveCliHome();
    const defaultAuth = path.join(cliHome, '.codex', 'auth.json');
    let homes = [];
    try {
      const listed = await codexBotHomes?.()?.listHomes?.({ refresh: false, probe: false });
      if (Array.isArray(listed?.homes)) homes = listed.homes;
    } catch (_) {}
    const healthyHomes = homes.filter(h => h && (h.authState === 'authenticated' || (h.hasAuth && h.authState !== 'expired')));
    const expiredHomes = homes.filter(h => h && h.authState === 'expired');
    const defaultHasAuth = nonEmptyJsonFile(defaultAuth);
    const hasLocalSubscription = healthyHomes.length > 0 || defaultHasAuth;
    let status = 'unauthenticated';
    let summary = '未检测到已登录的本机 Codex 订阅，可点击登录 Codex 或配置 API Key。';
    if (hasLocalSubscription) {
      status = 'authenticated_ready';
      summary = `本机 Codex 订阅已就绪（可用账号槽位 ${Math.max(healthyHomes.length, defaultHasAuth ? 1 : 0)} 个）。`;
    } else if (expiredHomes.length > 0) {
      status = 'expired';
      summary = '本机 Codex 登录已过期，请重新登录或切换账号。';
    }
    return {
      harnessId: 'agent:codex',
      status,
      hasLocalSubscription,
      needsLogin: !hasLocalSubscription,
      repairable: false,
      codexHomeCount: homes.length,
      healthyHomeCount: healthyHomes.length,
      loginCommand: CLI_LOGIN_COMMANDS['agent:codex'],
      summary
    };
  }

  function scanGenericCliSubscription(harnessId) {
    const cliHome = resolveCliHome();
    const candidatesByHarness = {
      'agent:claude': [
        path.join(cliHome, '.claude', '.credentials.json'),
        path.join(cliHome, '.claude.json'),
        path.join(cliHome, '.claude', 'settings.json')
      ],
      'agent:gemini': [
        path.join(cliHome, '.gemini', 'oauth_creds.json')
      ],
      'agent:qwen': [
        path.join(cliHome, '.qwen', 'oauth_creds.json'),
        path.join(cliHome, '.qwen', 'settings.json')
      ],
      'agent:opencode': [
        path.join(cliHome, '.local', 'share', 'opencode', 'auth.json')
      ]
    };
    const candidates = candidatesByHarness[harnessId] || [];
    const hasLocal = candidates.some(file => file.endsWith('.json') ? nonEmptyJsonFile(file) : nonEmptyAuthFile(file));
    const loginCommand = CLI_LOGIN_COMMANDS[harnessId] || '';
    return {
      harnessId,
      status: hasLocal ? 'detected_local' : 'unauthenticated',
      hasLocalSubscription: hasLocal,
      needsLogin: !hasLocal,
      repairable: false,
      loginCommand,
      summary: hasLocal
        ? '已检测到本机订阅或配置文件，可直接配合使用或汇入 Magpie。'
        : (loginCommand ? `未检测到本机订阅凭据，可运行 ${loginCommand} 或配置 API Key。` : '未检测到本机订阅凭据，可配置 API Key 接入。')
    };
  }

  async function scanHarnessSubscription(harnessId = 'all') {
    const target = String(harnessId || 'all');
    if (target === 'all') {
      const items = [
        await scanCodexSubscription(),
        scanKimiSubscription(),
        scanGenericCliSubscription('agent:claude'),
        scanGenericCliSubscription('agent:gemini'),
        scanGenericCliSubscription('agent:qwen'),
        scanGenericCliSubscription('agent:opencode')
      ];
      return { ok: true, items };
    }
    if (target === 'agent:kimi') return { ok: true, item: scanKimiSubscription() };
    if (target === 'agent:codex') return { ok: true, item: await scanCodexSubscription() };
    return { ok: true, item: scanGenericCliSubscription(target) };
  }

  async function repairHarnessSubscription(harnessId) {
    const target = String(harnessId || '');
    if (target !== 'agent:kimi') {
      throw Object.assign(new Error(`暂不支持自动修复 ${target || '该执行器'}，请通过登录或 API 配置接入。`), { code: 'HARNESS_REPAIR_UNSUPPORTED' });
    }
    const before = scanKimiSubscription();
    if (!before.hasLocalSubscription || before.status === 'unauthenticated' || before.status === 'unconfigured') {
      throw Object.assign(new Error('未检测到完整的本机 Kimi 订阅凭证与模型定义，请先登录 Kimi。'), { code: 'KIMI_REPAIR_PRECONDITION_FAILED' });
    }
    if (before.status === 'authenticated_ready') {
      return { ok: true, harnessId: target, repaired: false, alreadyReady: true, currentModel: before.defaultModel, scan: before };
    }
    const nextModel = before.suggestedModel;
    if (!nextModel) {
      throw Object.assign(new Error('未找到可用的 Kimi 模型条目，无法安全修复 default_model。'), { code: 'KIMI_REPAIR_PRECONDITION_FAILED' });
    }
    const cliHome = resolveCliHome();
    const configFile = path.join(cliHome, '.kimi-code', 'config.toml');
    const stat = fs.lstatSync(configFile);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw Object.assign(new Error('拒绝修改非普通文件或符号链接的 config.toml。'), { code: 'KIMI_CONFIG_UNSAFE' });
    }
    const raw = fs.readFileSync(configFile, 'utf8');
    atomicWritePrivateText(configFile + '.bak', raw);
    const updated = repairKimiDefaultModelText(raw, nextModel);
    atomicWritePrivateText(configFile, updated);
    const after = scanKimiSubscription();
    if (after.status !== 'authenticated_ready' || after.defaultModel !== nextModel) {
      throw Object.assign(new Error('修复后验证未通过，Kimi 默认模型仍未就绪。'), { code: 'KIMI_REPAIR_VERIFY_FAILED' });
    }
    return {
      ok: true,
      harnessId: target,
      repaired: true,
      previousModel: before.defaultModel,
      currentModel: nextModel,
      scan: after
    };
  }

  async function loginHarnessSubscription(harnessId, { region = 'mainland-cn' } = {}) {
    const target = String(harnessId || '');
    if (target === 'agent:codex') {
      const svc = codexBotHomes?.();
      if (!svc || typeof svc.startLogin !== 'function') {
        throw Object.assign(new Error('Codex 登录服务当前不可用。'), { code: 'CODEX_LOGIN_UNAVAILABLE' });
      }
      const res = await svc.startLogin({ mode: 'default', type: 'chatgpt' });
      return {
        ok: true,
        harnessId: target,
        authUrl: res?.login?.authUrl || res?.login?.verificationUrl || null,
        userCode: res?.login?.userCode || null,
        login: res?.login || null,
        scan: await scanCodexSubscription()
      };
    }
    if (target === 'agent:kimi') {
      const safeRegion = region === 'global' ? 'global' : 'mainland-cn';
      const kimiBin = resolveKimiBin();
      let combined = '';
      try {
        const res = await runCli(kimiBin, ['login', '--region', safeRegion], { timeout: 20000 });
        combined = [res.stdout, res.stderr].filter(Boolean).join('\n');
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          throw Object.assign(new Error('未找到本机 kimi CLI 程序。'), { code: 'HARNESS_CLI_NOT_FOUND' });
        }
        combined = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n');
        if (!/https?:\/\//i.test(combined) && !/code|login|登录|授权/i.test(combined)) {
          throw Object.assign(new Error('Kimi 登录启动失败：' + scrubSecrets(err?.message || '未知错误')), { code: 'KIMI_LOGIN_FAILED' });
        }
      }
      const urlMatch = /https:\/\/[^\s"'<>]+/i.exec(combined);
      const codeMatch = /(?:user_code|code|授权码|验证码)\s*[:=：]?\s*([A-Z0-9]{4,}(?:-[A-Z0-9]{4,})*)/i.exec(combined);
      const authUrl = urlMatch ? urlMatch[0] : null;
      const userCode = codeMatch ? codeMatch[1] : null;
      if (authUrl) {
        try { await openExternal(authUrl); } catch (_) {}
      }
      return {
        ok: true,
        harnessId: target,
        region: safeRegion,
        authUrl,
        userCode,
        outputSummary: scrubSecrets(combined).slice(0, 400),
        scan: scanKimiSubscription()
      };
    }
    const loginCommand = CLI_LOGIN_COMMANDS[target] || '';
    return {
      ok: true,
      harnessId: target,
      manualLoginRequired: true,
      loginCommand,
      message: loginCommand ? `请在终端运行 ${loginCommand} 完成订阅登录，完成后点击「扫描」确认。` : '请在对应外部工具中完成登录后再扫描。',
      scan: scanGenericCliSubscription(target)
    };
  }

  async function listMagpieProviders() {
    const magpieBin = resolveMagpieBin();
    try {
      const res = await runCli(magpieBin, ['providers'], { timeout: 10000 });
      const ids = parseMagpieProvidersTable(res.stdout);
      return { installed: true, ids, rawLineCount: res.stdout.split(/\r?\n/).filter(l => l.trim()).length };
    } catch (err) {
      if (err && err.code === 'ENOENT') return { installed: false, ids: new Set(), rawLineCount: 0 };
      return { installed: true, ids: new Set(), rawLineCount: 0, error: scrubSecrets(err?.message || '') };
    }
  }

  async function listMagpieAccounts() {
    const magpieBin = resolveMagpieBin();
    try {
      const res = await runCli(magpieBin, ['accounts', '--json'], { timeout: 10000 });
      const parsed = JSON.parse(res.stdout || '[]');
      const items = Array.isArray(parsed) ? parsed : [];
      return {
        installed: true,
        count: items.length,
        items: items.map(row => ({
          agent: String(row?.agent || ''),
          user: String(row?.user || ''),
          plan: String(row?.plan || ''),
          active: Boolean(row?.active)
        }))
      };
    } catch (err) {
      return { installed: err?.code !== 'ENOENT', count: 0, items: [] };
    }
  }

  async function pushOneProfile(profile, existingIds, ledger, gatewayUrl) {
    const baseUrl = String(profile?.baseUrl || '').trim();
    const apiKey = String(profile?.apiKey || '').trim();
    const profileId = String(profile?.id || '').trim() || 'default';
    const name = String(profile?.name || profileId).trim();
    if (!baseUrl || !apiKey) return { profileId, status: 'skipped_incomplete' };
    if (isLoopbackMagpieUrl(baseUrl, gatewayUrl, profileId)) {
      return { profileId, status: 'skipped_loopback' };
    }

    const normUrl = baseUrl.replace(/\/+$/, '');
    const fingerprintSha256 = sha256Hex(normUrl + '\0' + apiKey);
    const ledgerEntry = ledger.entries[profileId];
    const ledgerProviderId = ledgerEntry?.magpieProviderId && !BUILTIN_MAGPIE_PROVIDER_IDS.has(String(ledgerEntry.magpieProviderId).toLowerCase())
      ? ledgerEntry.magpieProviderId
      : profileId;
    const magpieProviderId = sanitizeMagpieId(ledgerProviderId);
    const isUpdatableExisting = existingIds.has(magpieProviderId) && !BUILTIN_MAGPIE_PROVIDER_IDS.has(magpieProviderId);
    if (ledgerEntry && ledgerEntry.fingerprintSha256 === fingerprintSha256 && isUpdatableExisting) {
      return { profileId, magpieProviderId, status: 'unchanged' };
    }

    const magpieBin = resolveMagpieBin();
    if (isUpdatableExisting) {
      await runCli(magpieBin, ['provider', 'key', magpieProviderId, apiKey], { timeout: 12000, redactValues: [apiKey] });
      ledger.entries[profileId] = {
        fingerprintSha256,
        magpieProviderId,
        baseUrl: normUrl,
        syncedAt: now()
      };
      return { profileId, magpieProviderId, status: 'updated' };
    }

    const preset = matchMagpiePresetForUrl(normUrl);
    const args = preset
      ? ['provider', 'add', preset, apiKey, `id=${magpieProviderId}`, `name=${name}`]
      : ['provider', 'add', name, `url=${normUrl}`, `key=${apiKey}`, `id=${magpieProviderId}`];
    await runCli(magpieBin, args, { timeout: 12000, redactValues: [apiKey] });
    existingIds.add(magpieProviderId);
    ledger.entries[profileId] = {
      fingerprintSha256,
      magpieProviderId,
      baseUrl: normUrl,
      syncedAt: now()
    };
    return { profileId, magpieProviderId, status: 'added' };
  }

  async function configureHarnessApi({
    harnessId = '',
    profileId = '',
    name = '',
    baseUrl = '',
    apiKey = '',
    model = '',
    syncToMagpie = true
  } = {}) {
    if (!config || typeof config.upsertProfile !== 'function') {
      throw Object.assign(new Error('配置服务不可用'), { code: 'CONFIG_UNAVAILABLE' });
    }
    const cleanKey = String(apiKey || '').trim();
    const cleanUrl = String(baseUrl || '').trim();
    const cleanModel = String(model || '').trim();
    if (!cleanUrl) throw Object.assign(new Error('请填写 API Base URL'), { code: 'INVALID_BASE_URL' });
    if (!cleanModel) throw Object.assign(new Error('请填写默认模型名称'), { code: 'INVALID_MODEL' });
    if (!cleanKey) throw Object.assign(new Error('请填写 API Key'), { code: 'INVALID_API_KEY' });

    const presets = HARNESS_API_PRESETS[String(harnessId || '')] || [];
    const matchedPreset = presets.find(p => p.baseUrl === cleanUrl) || presets[0];
    const derivedId = profileId || ('harness_' + String(harnessId || 'api').replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, ''));
    const safeId = derivedId.slice(0, 64);
    const displayName = String(name || matchedPreset?.name || harnessId || safeId).trim().slice(0, 80);

    const saved = config.upsertProfile({
      id: safeId,
      name: displayName,
      baseUrl: cleanUrl,
      apiKey: cleanKey,
      model: cleanModel
    });
    if (!saved || !saved.ok) {
      throw Object.assign(new Error(scrubSecrets(saved?.message || '保存 API 配置失败')), { code: saved?.code || 'PROFILE_SAVE_FAILED' });
    }

    const gatewayUrl = await activeGatewayUrl();
    let magpieSynced = false;
    let syncResult = null;
    if (syncToMagpie && !isLoopbackMagpieUrl(cleanUrl, gatewayUrl, safeId)) {
      const providers = await listMagpieProviders();
      if (providers.installed) {
        const ledger = readLedger();
        try {
          syncResult = await pushOneProfile({ id: safeId, name: displayName, baseUrl: cleanUrl, apiKey: cleanKey }, providers.ids, ledger, gatewayUrl);
          writeLedger(ledger);
          magpieSynced = ['added', 'updated', 'unchanged'].includes(syncResult.status);
          try { await magpieConnections?.()?.invoke?.('sync'); } catch (_) {}
        } catch (err) {
          syncResult = { profileId: safeId, status: 'sync_failed', error: scrubSecrets(err?.message || 'Magpie 同步失败', [cleanKey]) };
        }
      } else {
        syncResult = { profileId: safeId, status: 'magpie_not_installed' };
      }
    } else if (isLoopbackMagpieUrl(cleanUrl, gatewayUrl, safeId)) {
      syncResult = { profileId: safeId, status: 'skipped_loopback' };
    }

    const probe = await probeGatewayModels(gatewayUrl);
    return {
      ok: true,
      profile: saved.profile,
      magpieSynced,
      syncResult,
      gatewayReachable: probe.reachable,
      modelsCount: probe.modelsCount
    };
  }

  async function syncStudioToMagpie() {
    const gatewayUrl = await activeGatewayUrl();
    const providers = await listMagpieProviders();
    if (!providers.installed) {
      return {
        ok: false,
        code: 'MAGPIE_NOT_INSTALLED',
        message: '未检测到本机 Magpie 程序，无法汇入 Magpie 路由池。',
        magpieInstalled: false,
        gatewayReachable: false,
        modelsCount: 0,
        providersCount: 0,
        accountsCount: 0
      };
    }

    const ledger = readLedger();
    const candidates = [];
    if (config && typeof config.effective === 'function') {
      let profiles = [];
      try { profiles = config.view?.()?.profiles || []; } catch (_) {}
      const profileIds = new Set(profiles.map(p => p && p.id).filter(Boolean));
      try {
        const def = config.effective('');
        const isNamedProfile = def?.source === 'profile' || Boolean(def?.profileId && profileIds.has(def.profileId));
        if (def && !def.profileId && !isNamedProfile && def.source !== 'none' && !profileIds.has('studio-default') && def.apiKey && def.baseUrl) {
          candidates.push({ id: 'studio-default', name: 'Studio Default', baseUrl: def.baseUrl, apiKey: def.apiKey });
        }
      } catch (_) {}
      for (const p of profiles) {
        try {
          const eff = config.effective(p.id);
          if (eff && eff.apiKey && eff.baseUrl) {
            candidates.push({ id: p.id, name: p.name || p.id, baseUrl: eff.baseUrl, apiKey: eff.apiKey });
          }
        } catch (_) {}
      }
    }

    const providerResults = [];
    for (const candidate of candidates) {
      try {
        providerResults.push(await pushOneProfile(candidate, providers.ids, ledger, gatewayUrl));
      } catch (err) {
        providerResults.push({
          profileId: candidate.id,
          status: 'error',
          error: scrubSecrets(err?.message || '同步失败', [candidate.apiKey])
        });
      }
    }
    writeLedger(ledger);

    // Collect authenticated non-expired Codex Home auth.json files (safe --access-only)
    const authFiles = [];
    const seenFiles = new Set();
    try {
      const listed = await codexBotHomes?.()?.listHomes?.({ refresh: false, probe: false });
      for (const h of listed?.homes || []) {
        if (!h || h.authState === 'expired' || !h.path) continue;
        if (h.authState !== 'authenticated' && !h.hasAuth) continue;
        const authPath = path.join(h.path, 'auth.json');
        if (!seenFiles.has(authPath) && nonEmptyJsonFile(authPath)) {
          seenFiles.add(authPath);
          authFiles.push(authPath);
        }
      }
    } catch (_) {}
    const cliDefaultAuth = path.join(resolveCliHome(), '.codex', 'auth.json');
    if (!seenFiles.has(cliDefaultAuth) && nonEmptyJsonFile(cliDefaultAuth)) {
      seenFiles.add(cliDefaultAuth);
      authFiles.push(cliDefaultAuth);
    }

    const magpieBin = resolveMagpieBin();
    let importedCodexCount = 0;
    if (authFiles.length > 0) {
      try {
        await runCli(magpieBin, ['accounts', 'import', 'codex', ...authFiles, '--access-only', '--yes'], { timeout: 15000 });
        importedCodexCount = authFiles.length;
      } catch (err) {
        const msg = String(err?.stderr || err?.message || '');
        if (/unknown.*access-only|unexpected.*access-only/i.test(msg)) {
          try {
            await runCli(magpieBin, ['accounts', 'import', 'codex', ...authFiles, '--yes'], { timeout: 15000 });
            importedCodexCount = authFiles.length;
          } catch (_) {}
        }
      }
      try {
        await runCli(magpieBin, ['accounts', 'refresh', '--json'], { timeout: 15000 });
      } catch (_) {
        try {
          await runCli(magpieBin, ['accounts', 'refresh'], { timeout: 15000 });
        } catch (_) {}
      }
    }

    try { await magpieConnections?.()?.invoke?.('sync'); } catch (_) {}

    const afterProviders = await listMagpieProviders();
    const afterAccounts = await listMagpieAccounts();
    const subScan = await scanHarnessSubscription('all');
    const probe = await probeGatewayModels(gatewayUrl);

    return {
      ok: true,
      magpieInstalled: true,
      addedCount: providerResults.filter(r => r.status === 'added').length,
      updatedCount: providerResults.filter(r => r.status === 'updated').length,
      unchangedCount: providerResults.filter(r => r.status === 'unchanged').length,
      skippedLoopbackCount: providerResults.filter(r => r.status === 'skipped_loopback').length,
      errorCount: providerResults.filter(r => r.status === 'error').length,
      providerResults,
      importedCodexCount,
      providersCount: afterProviders.ids.size,
      accountsCount: afterAccounts.count,
      accounts: afterAccounts.items,
      subscriptions: subScan.items,
      gatewayUrl,
      gatewayReachable: probe.reachable,
      modelsCount: probe.modelsCount
    };
  }

  async function getMagpieHubSummary() {
    const gatewayUrl = await activeGatewayUrl();
    const providers = await listMagpieProviders();
    const accounts = providers.installed ? await listMagpieAccounts() : { installed: false, count: 0, items: [] };
    const subScan = await scanHarnessSubscription('all');
    const probe = await probeGatewayModels(gatewayUrl);
    return {
      ok: true,
      magpieInstalled: providers.installed,
      providersCount: providers.ids.size,
      accountsCount: accounts.count,
      accounts: accounts.items,
      subscriptions: subScan.items,
      gatewayUrl,
      gatewayReachable: probe.reachable,
      modelsCount: probe.modelsCount
    };
  }

  return {
    presets: HARNESS_API_PRESETS,
    scanHarnessSubscription,
    repairHarnessSubscription,
    loginHarnessSubscription,
    configureHarnessApi,
    syncStudioToMagpie,
    getMagpieHubSummary
  };
}

module.exports = {
  HARNESS_API_PRESETS,
  parseKimiToml,
  repairKimiDefaultModelText,
  isLoopbackMagpieUrl,
  matchMagpiePresetForUrl,
  parseMagpieProvidersTable,
  scrubSecrets,
  createHarnessMagpieBridge
};
