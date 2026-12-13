'use strict';

// Read-only bounded scanner for local Agent Capabilities:
// Skills, Workflows, Automations, Commands, Prompts, Rules, Subagents,
// MCP servers, and Plugins across authorized Agent Homes, shared pools, and projects.
// Zero subprocesses, never reads secrets/prompt bodies, never follows escapes outside allowed roots.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  computeSkillContentHashes,
  classifyAssetTopology,
  computeControlPlaneMerkle,
  diffSkillSections,
} = require('./control-plane-sync');

const MAX_ASSET_HASH_BYTES = 1024 * 1024;

const SECRET_NAME_RE = /(?:^\.env(?:\.|$)|credentials?|secrets?|password|auth\.json|cookies?|keychains?|id_rsa|id_ed25519|\.(?:pem|key|p12)$)/i;
const IGNORE_DIR_RE = /^(?:\.git|node_modules|bower_components|vendor|dist|build|out|target|coverage|venv|__pycache__|caches?|cache|logs?|tmp)$/i;
const PLUMBING_PLUGIN_DIRS = new Set(['cache', 'data', 'store', 'marketplaces', 'node_modules', 'temp', 'tmp']);
const TOP_CAP_DIRS = new Set([
  'skills',
  'workflows',
  'global_workflows',
  'commands',
  'prompts',
  'automations',
  'rules',
  'agents',
  'mcp',
  'plugins'
]);
const TOP_CAP_FILE_RE = /^(?:AGENTS|CLAUDE|GEMINI|agent)\.md$|^(?:mcp|mcp_config)\.json$/i;

const RUNTIME_LABELS = Object.freeze({
  codex: 'Codex',
  'codex cli': 'Codex',
  claude: 'Claude Code',
  'claude code': 'Claude Code',
  kimi: 'Kimi Code',
  'kimi code': 'Kimi Code',
  'kimi cli': 'Kimi Code',
  agy: 'Antigravity',
  antigravity: 'Antigravity',
  'antigravity cli': 'Antigravity',
  'antigravity ide': 'Antigravity',
  gemini: 'Gemini CLI',
  'gemini cli': 'Gemini CLI',
  workbuddy: 'WorkBuddy',
  codebuddy: 'CodeBuddy',
  zcode: 'ZCode',
  opencode: 'OpenCode',
  grok: 'Grok',
  pi: 'Pi',
  hermes: 'Hermes',
  t3: 'T3 Code',
  't3 code': 'T3 Code',
  'cursor-agent': 'Cursor',
  cursor: 'Cursor',
  harvis: 'Harvis',
  goose: 'Goose',
  copilot: 'Copilot',
  amp: 'Amp',
  aider: 'Aider',
  cline: 'Cline',
  dsh: 'DSH',
  qwen: 'Qwen',
  muse: 'Muse Code',
  openclaw: 'OpenClaw',
  hermespet: 'HermesPet',
  studio: 'Bot Studio',
  shared: '本机共享池 (~/.agents)'
});

const KIND_LABELS = Object.freeze({
  skill: 'Skill',
  workflow: 'Workflow',
  automation: '自动化任务',
  command: '命令',
  prompt: '提示词模板',
  rule: '规则',
  subagent: '子代理',
  mcp: 'MCP 服务',
  plugin: '插件'
});

const ROLE_RULES = [
  {
    id: 'content',
    label: '内容与运营 BOT',
    re: /(?:youtube|bilibili|yt2bili|xiaohongshu|video|motion|notebooklm|gemini-omni|genie|image-gen|audio|tts|music|wemedia|wechat-moments|douyin)/i
  },
  {
    id: 'research',
    label: '科研与文献 BOT',
    re: /(?:colab|research|paper|literature|markitdown|obsidian|genomics|science|data-science|jupyter|knowledge|notebook)/i
  },
  {
    id: 'quality',
    label: '测试与验收 BOT',
    re: /(?:acceptance|test|verify|audit|review|dogfood|smoke|e2e|benchmark|check|guard)/i
  },
  {
    id: 'release',
    label: '发布与运维 BOT',
    re: /(?:deploy|release|ssh|remote|cloud|docker|ci|workflow|automation|cron|schedule|publish|monitor|watchdog|bridge|install)/i
  },
  {
    id: 'engineering',
    label: '工程开发 BOT',
    re: /(?:code|frontend|ui|ux|design|shadcn|apple-design|web|codex|claude|opencode|zcode|pi|mcp|plugin|app-use|playwright|browser|git|refactor|agent|skill|dev)/i
  }
];

function canonicalRuntime(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (!key) return '';
  if (key === 'codex cli' || key.startsWith('codex ·')) return 'codex';
  if (key === 'claude code') return 'claude';
  if (key === 'kimi code' || key === 'kimi cli') return 'kimi';
  if (key === 'antigravity' || key === 'antigravity cli' || key === 'antigravity ide') return 'agy';
  if (key === 'gemini cli') return 'gemini';
  if (key === 't3 code') return 't3';
  if (key === 'cursor') return 'cursor-agent';
  if (key === 'bot studio' || key === 'openbot') return 'studio';
  return key;
}

function canonicalLabel(runtime) {
  const rt = canonicalRuntime(runtime);
  return RUNTIME_LABELS[rt] || runtime || 'Agent';
}

function redactSafeText(raw, maxLen = 160) {
  if (typeof raw !== 'string') return '';
  let text = raw
    .replace(/(?:sk-|ghp_|github_pat_|AIza)[A-Za-z0-9_-]{12,}/g, '[redacted]')
    .replace(/(?:api[_ -]?key|token|password|secret|authorization)\s*[:=]\s*["']?[^\s"'\r\n]+/ig, '[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/ig, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
    .replace(/(\/(?:Users|home)\/)[^/\s"'`<>]+(?=\/|$)/g, '$1[user]')
    .replace(/([A-Za-z]:\\Users\\)[^\\\s"'`<>]+(?=\\|$)/g, '$1[user]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > maxLen) {
    text = text.slice(0, Math.max(0, maxLen - 1)).trimEnd() + '…';
  }
  return text;
}

function withinRoot(targetPath, rootPath) {
  if (!targetPath || !rootPath) return false;
  return targetPath === rootPath || targetPath.startsWith(rootPath + path.sep);
}

function isSameUid(stat) {
  if (!stat) return false;
  if (typeof process.getuid !== 'function') return true;
  return stat.uid === process.getuid();
}

function safeSameUidRealpath(targetPath, allowedRealRoots) {
  if (typeof targetPath !== 'string' || !targetPath || targetPath.includes('\0')) return null;
  const base = path.basename(targetPath);
  if (SECRET_NAME_RE.test(base)) return null;
  try {
    const lst = fs.lstatSync(targetPath);
    if (lst.isSymbolicLink() && !isSameUid(lst)) return null;
    const real = fs.realpathSync(targetPath);
    const rst = fs.lstatSync(real);
    if (!isSameUid(rst)) return null;
    if (SECRET_NAME_RE.test(path.basename(real))) return null;
    if (Array.isArray(allowedRealRoots) && allowedRealRoots.length > 0) {
      if (!allowedRealRoots.some(root => withinRoot(real, root))) return null;
    }
    return { real, stat: rst, isSymlink: lst.isSymbolicLink() };
  } catch {
    return null;
  }
}

function readHeadUtf8(filePath, allowedRealRoots, maxBytes = 2048) {
  const checked = safeSameUidRealpath(filePath, allowedRealRoots);
  if (!checked || !checked.stat.isFile()) return null;
  let fd;
  try {
    fd = fs.openSync(checked.real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const len = Math.min(maxBytes, Math.max(0, Number(checked.stat.size) || 0));
    if (len === 0) return { text: '', checked };
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, 0);
    return { text: buf.subarray(0, bytesRead).toString('utf8'), checked };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function sha256PhysicalId(realPath) {
  return crypto.createHash('sha256').update('phys:' + realPath, 'utf8').digest('hex');
}

function buildStatRecord(st) {
  if (!st) return null;
  return {
    mtimeMs: Math.round(Number(st.mtimeMs) || 0),
    size: Number(st.size) || 0,
    dev: Number(st.dev) || 0,
    ino: Number(st.ino) || 0,
  };
}

function readAssetFingerprint(filePath, allowedRealRoots, fingerprintCache = null, rawByHash = null) {
  const checked = safeSameUidRealpath(filePath, allowedRealRoots);
  if (!checked) return null;
  const physicalIdHash = sha256PhysicalId(checked.real);
  const inodeKey = `${Number(checked.stat.dev) || 0}:${Number(checked.stat.ino) || 0}`;
  const stat = buildStatRecord(checked.stat);

  if (!checked.stat.isFile()) {
    return { checked, physicalIdHash, inodeKey, content: null, stat };
  }

  if (fingerprintCache && fingerprintCache.has(checked.real)) {
    const cached = fingerprintCache.get(checked.real);
    return cached ? { ...cached, checked } : null;
  }

  let content = null;
  if (Number(checked.stat.size) <= MAX_ASSET_HASH_BYTES) {
    const full = readHeadUtf8(checked.real, allowedRealRoots, MAX_ASSET_HASH_BYTES);
    if (full) {
      const hashes = computeSkillContentHashes(full.text);
      content = {
        canonicalHash: hashes.canonicalHash,
        frontmatterHash: hashes.frontmatterHash,
        bodyHash: hashes.bodyHash,
        hashAlgorithm: hashes.hashAlgorithm,
        normalizedBy: hashes.normalizedBy,
      };
      if (rawByHash && !rawByHash.has(hashes.canonicalHash) && rawByHash.size < 2000 && full.text.length <= 128 * 1024) {
        rawByHash.set(hashes.canonicalHash, full.text);
      }
    }
  }

  const record = { physicalIdHash, inodeKey, content, stat };
  if (fingerprintCache) fingerprintCache.set(checked.real, record);
  return { ...record, checked };
}

function unquoteYaml(val) {
  const s = String(val || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function readMarkdownMeta(filePath, allowedRealRoots, cache = null) {
  const checked = safeSameUidRealpath(filePath, allowedRealRoots);
  if (!checked || !checked.stat.isFile()) return null;
  if (cache && cache.has(checked.real)) {
    const cached = cache.get(checked.real);
    return cached ? { ...cached, checked } : null;
  }
  const head = readHeadUtf8(checked.real, allowedRealRoots, 2048);
  if (!head) {
    if (cache) cache.set(checked.real, null);
    return null;
  }
  const text = head.text;
  let name = '';
  let description = '';

  const fmMatch = text.match(/^---\r?\n([\s\S]*?)(?:\r?\n---(?:\r?\n|$)|$)/);
  if (fmMatch) {
    const lines = fmMatch[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const nameMatch = !name && line.match(/^name\s*:\s*(.+)$/i);
      if (nameMatch) {
        name = unquoteYaml(nameMatch[1]);
        continue;
      }
      const descMatch = !description && line.match(/^description\s*:\s*(.*)$/i);
      if (descMatch) {
        const inline = unquoteYaml(descMatch[1]);
        if (inline && inline !== '|' && inline !== '>' && inline !== '|-' && inline !== '>-') {
          description = inline;
        } else {
          const collected = [];
          for (let j = i + 1; j < lines.length && collected.length < 3; j++) {
            if (!/^\s+\S/.test(lines[j])) break;
            collected.push(lines[j].trim());
          }
          description = collected.join(' ');
        }
      }
    }
  }

  if (!name) {
    const h1 = text.match(/^#\s+(.+)$/m);
    if (h1) name = h1[1].trim();
  }

  const parsed = {
    name: redactSafeText(name, 80),
    description: redactSafeText(description, 160)
  };
  if (cache) cache.set(checked.real, parsed);
  return {
    ...parsed,
    checked: head.checked
  };
}

function readAutomationMeta(filePath, allowedRealRoots) {
  const head = readHeadUtf8(filePath, allowedRealRoots, 2048);
  if (!head) return null;
  const lines = head.text.split(/\r?\n/);
  let id = '';
  let name = '';
  let schedule = '';
  let enabled = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('[')) continue;
    let m;
    if (!id && (m = trimmed.match(/^id\s*=\s*["']([^"']+)["']/i))) id = m[1];
    else if (!name && (m = trimmed.match(/^name\s*=\s*["']([^"']+)["']/i))) name = m[1];
    else if (!schedule && (m = trimmed.match(/^(?:schedule|rrule|cron)\s*=\s*["']([^"']+)["']/i))) schedule = m[1];
    else if (enabled === null && (m = trimmed.match(/^(?:enabled|status)\s*=\s*(true|false|["'][^"']+["'])/i))) {
      const val = m[1].replace(/["']/g, '').toLowerCase();
      if (val === 'true' || val === 'active' || val === 'enabled') enabled = true;
      else if (val === 'false' || val === 'paused' || val === 'disabled') enabled = false;
    }
  }

  return {
    id: redactSafeText(id, 80),
    name: redactSafeText(name, 80),
    schedule: redactSafeText(schedule, 80),
    enabled,
    checked: head.checked
  };
}

function readSafeJsonSmall(filePath, allowedRealRoots, maxBytes = 512 * 1024) {
  const checked = safeSameUidRealpath(filePath, allowedRealRoots);
  if (!checked || !checked.stat.isFile() || checked.stat.size > maxBytes) return null;
  try {
    const raw = fs.readFileSync(checked.real, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readMcpServerNames(filePath, allowedRealRoots) {
  const data = readSafeJsonSmall(filePath, allowedRealRoots);
  if (!data || Array.isArray(data)) return [];
  const block = (data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers))
    ? data.mcpServers
    : (data.servers && typeof data.servers === 'object' && !Array.isArray(data.servers) ? data.servers : null);
  if (!block) return [];
  return Object.keys(block)
    .map(name => redactSafeText(name, 80))
    .filter(Boolean);
}

function inferRolesForAsset(name, description = '', kind = 'skill') {
  const hay = `${name} ${description} ${kind}`;
  const roles = [];
  for (const rule of ROLE_RULES) {
    if (rule.re.test(hay)) roles.push(rule.id);
  }
  return roles.slice(0, 3);
}

function readAccountLabel(homeReal) {
  try {
    const file = path.join(homeReal, '.harvis-account.json');
    const lst = fs.lstatSync(file);
    if (lst.isSymbolicLink() || !lst.isFile() || !isSameUid(lst) || lst.size > 32 * 1024) return '';
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const raw = parsed?.label || parsed?.displayName || parsed?.alias || '';
    return redactSafeText(String(raw), 80);
  } catch {
    return '';
  }
}

function agyDesktopBases(homedirReal, platform = process.platform, env = process.env) {
  const bases = [];
  const add = dir => {
    if (typeof dir === 'string' && dir && !dir.includes('\0') && !bases.includes(dir)) bases.push(dir);
  };
  if (platform === 'darwin') {
    if (homedirReal) add(path.join(homedirReal, 'Library', 'Application Support', 'Antigravity Google', 'home', '.gemini'));
  } else if (platform === 'win32') {
    if (typeof env?.APPDATA === 'string' && env.APPDATA.trim()) {
      add(path.join(env.APPDATA.trim(), 'Antigravity Google', 'home', '.gemini'));
    }
    if (homedirReal) add(path.join(homedirReal, 'AppData', 'Roaming', 'Antigravity Google', 'home', '.gemini'));
  } else {
    if (typeof env?.XDG_CONFIG_HOME === 'string' && path.isAbsolute(env.XDG_CONFIG_HOME)) {
      add(path.join(env.XDG_CONFIG_HOME, 'Antigravity Google', 'home', '.gemini'));
    }
    if (homedirReal) add(path.join(homedirReal, '.config', 'Antigravity Google', 'home', '.gemini'));
  }
  return bases;
}

function collectAgentCapabilities({
  agentHomes = [],
  projects = [],
  roots = [],
  homedir = os.homedir(),
  includeHostSharedDirs = true,
  allowedRoots = null,
  timeBudgetMs = 10000,
  maxFiles = 12000,
  platform = process.platform,
  env = process.env
} = {}) {
  const totalTimeMs = Math.max(100, Number(timeBudgetMs) || 10000);
  const totalFileCap = Math.max(40, Number(maxFiles) || 12000);
  const markdownMetaCache = new Map();
  const fingerprintCache = new Map();
  const rawByHash = new Map();
  const phase = {
    deadline: Date.now() + totalTimeMs,
    files: 0,
    fileCap: totalFileCap,
    hit: false
  };
  const state = {
    filesVisited: 0,
    partial: false,
    visitFile: () => {
      state.filesVisited++;
      phase.files++;
    },
    timedOut: () => {
      if (Date.now() >= phase.deadline || phase.files >= phase.fileCap) {
        phase.hit = true;
        state.partial = true;
        return true;
      }
      return false;
    }
  };

  let homedirReal = '';
  try {
    const lst = fs.lstatSync(homedir);
    const real = fs.realpathSync(homedir);
    if (isSameUid(lst) && fs.statSync(real).isDirectory()) homedirReal = real;
  } catch {}

  let osHomedirReal = '';
  try { osHomedirReal = fs.realpathSync(os.homedir()); } catch {}

  const allowedSet = new Set();
  const addAllowed = raw => {
    if (typeof raw !== 'string' || !path.isAbsolute(raw)) return;
    try {
      const real = fs.realpathSync(raw);
      const st = fs.lstatSync(real);
      if (isSameUid(st)) allowedSet.add(real);
    } catch {}
  };

  const hasAgyInput = Array.isArray(agentHomes) && agentHomes.some(h => h && canonicalRuntime(h.runtime) === 'agy');
  const agyBases = (includeHostSharedDirs && hasAgyInput) ? agyDesktopBases(homedirReal, platform, env) : [];

  if (Array.isArray(allowedRoots)) {
    for (const r of allowedRoots) addAllowed(r);
  } else {
    if (homedirReal) addAllowed(homedirReal);
    for (const base of agyBases) addAllowed(base);
    for (const h of Array.isArray(agentHomes) ? agentHomes : []) {
      if (h && typeof h.path === 'string') addAllowed(h.path);
    }
    for (const r of Array.isArray(roots) ? roots : []) {
      if (typeof r === 'string') addAllowed(r);
      else if (r && typeof r.path === 'string') addAllowed(r.path);
    }
    for (const p of Array.isArray(projects) ? projects : []) {
      if (typeof p?.canonicalPath === 'string') addAllowed(p.canonicalPath);
      for (const r of Array.isArray(p?.roots) ? p.roots : []) {
        if (typeof r?.path === 'string') addAllowed(r.path);
      }
    }
    if (includeHostSharedDirs && homedirReal && osHomedirReal && homedirReal === osHomedirReal) {
      if (fs.existsSync('/Applications')) allowedSet.add('/Applications');
    }
  }
  const allowedRealRoots = [...allowedSet];

  let sharedSkillsReal = '';
  if (homedirReal) {
    const candidate = path.join(homedirReal, '.agents', 'skills');
    const checked = safeSameUidRealpath(candidate, allowedRealRoots);
    if (checked && checked.stat.isDirectory()) sharedSkillsReal = checked.real;
  }

  // Expand scan homes (authorized homes + optional desktop Antigravity config/builtin + shared ~/.agents)
  const scanHomes = [];
  const seenScanHomes = new Set();
  const pushScanHome = (runtime, homePath, { label = '', origin = 'user', isSharedPool = false } = {}) => {
    const rt = canonicalRuntime(runtime);
    if (!rt || typeof homePath !== 'string' || !path.isAbsolute(homePath)) return;
    const checked = safeSameUidRealpath(homePath, allowedRealRoots);
    if (!checked || !checked.stat.isDirectory()) return;
    const dedupeKey = `${rt}\0${checked.real}\0${origin}`;
    if (seenScanHomes.has(dedupeKey)) return;
    seenScanHomes.add(dedupeKey);

    let accountLabel = readAccountLabel(checked.real);
    if (!accountLabel && typeof label === 'string' && label.includes(' · ')) {
      accountLabel = redactSafeText(label.split(' · ').slice(1).join(' · '), 80);
    }
    scanHomes.push({
      runtime: rt,
      label: canonicalLabel(rt),
      homeReal: checked.real,
      accountLabel,
      origin,
      isSharedPool
    });
  };

  let hasAgy = false;
  for (const h of Array.isArray(agentHomes) ? agentHomes : []) {
    if (!h || typeof h.path !== 'string') continue;
    const rt = canonicalRuntime(h.runtime);
    if (rt === 'agy') hasAgy = true;
    pushScanHome(rt, h.path, { label: h.label || '' });
  }

  if (includeHostSharedDirs && homedirReal) {
    if (hasAgy) {
      for (const agyBase of agyBases) {
        pushScanHome('agy', path.join(agyBase, 'config'), { origin: 'user' });
        pushScanHome('agy', path.join(agyBase, 'antigravity'), { origin: 'user' });
        pushScanHome('agy', path.join(agyBase, 'antigravity', 'builtin'), { origin: 'builtin' });
      }
      pushScanHome('agy', path.join(homedirReal, '.antigravity'), { origin: 'user' });
    }
    if ((agentHomes || []).length > 0) {
      const sharedRoot = path.join(homedirReal, '.agents');
      pushScanHome('shared', sharedRoot, { origin: 'shared', isSharedPool: true });
    }
  }

  // Per-agent accumulator keyed by canonical runtime
  const agentMap = new Map();
  const ensureAgent = (runtime, isSharedPool = false) => {
    const rt = canonicalRuntime(runtime);
    let rec = agentMap.get(rt);
    if (!rec) {
      rec = {
        runtime: rt,
        name: canonicalLabel(rt),
        isSharedPool: Boolean(isSharedPool),
        accounts: new Set(),
        skills: new Map(),
        workflows: new Map(),
        rules: new Map(),
        subagents: new Map(),
        mcpServers: new Map(),
        plugins: new Map()
      };
      agentMap.set(rt, rec);
    }
    if (isSharedPool) rec.isSharedPool = true;
    return rec;
  };

  const addAsset = (bucket, keyName, data) => {
    const cleanName = redactSafeText(data.name || keyName, 80);
    if (!cleanName) return;
    const k = cleanName.toLowerCase();
    const existing = bucket.get(k);
    const fp = data.fingerprint || null;
    const identity = fp ? {
      slug: String(data.slug || keyName || cleanName).toLowerCase(),
      runtime: String(data.runtime || ''),
      physicalIdHash: fp.physicalIdHash || null,
      inodeKey: fp.inodeKey || null,
    } : undefined;
    const content = fp?.content ? { ...fp.content } : undefined;
    const stat = fp?.stat ? { ...fp.stat } : undefined;

    if (!existing) {
      bucket.set(k, {
        name: cleanName,
        kind: data.kind,
        description: redactSafeText(data.description || '', 160),
        origin: data.origin || 'user',
        sharedLink: Boolean(data.sharedLink),
        schedule: redactSafeText(data.schedule || '', 80),
        enabled: data.enabled ?? null,
        accounts: data.accountLabel ? [data.accountLabel] : [],
        ...(identity ? { identity } : {}),
        ...(content ? { content } : {}),
        ...(stat ? { stat } : {}),
      });
    } else {
      if (!existing.description && data.description) existing.description = redactSafeText(data.description, 160);
      if (!existing.schedule && data.schedule) existing.schedule = redactSafeText(data.schedule, 80);
      if (data.sharedLink) existing.sharedLink = true;
      if (existing.origin === 'user' && data.origin && data.origin !== 'user') {
        // preserve explicit 'user' if already directly installed
      }
      if (data.accountLabel && !existing.accounts.includes(data.accountLabel)) {
        existing.accounts.push(data.accountLabel);
      }
      if (!existing.identity && identity) existing.identity = identity;
      if (!existing.content && content) existing.content = content;
      if (!existing.stat && stat) existing.stat = stat;
    }
  };

  const scanSkillsTree = (skillsDirReal, agentRec, { accountLabel = '', defaultOrigin = 'user', runtime = '' } = {}) => {
    const rt = runtime || agentRec.runtime || '';
    const visitedDirs = new Set();
    const walk = (dirReal, depth, topLevelShared) => {
      if (state.timedOut() || depth > 3 || visitedDirs.has(dirReal)) return;
      visitedDirs.add(dirReal);

      let entries;
      try { entries = fs.readdirSync(dirReal, { withFileTypes: true }); }
      catch { return; }

      const hasSkillMd = entries.some(e => e.name === 'SKILL.md');
      if (hasSkillMd && depth >= 1) {
        const skillMdPath = path.join(dirReal, 'SKILL.md');
        state.visitFile();
        const meta = readMarkdownMeta(skillMdPath, allowedRealRoots, markdownMetaCache);
        const fingerprint = readAssetFingerprint(skillMdPath, allowedRealRoots, fingerprintCache, rawByHash);
        const dirName = path.basename(dirReal);
        const inPool = Boolean(sharedSkillsReal && withinRoot(dirReal, sharedSkillsReal));
        addAsset(agentRec.skills, dirName, {
          name: (meta && meta.name) || dirName,
          slug: dirName.toLowerCase(),
          runtime: rt,
          kind: 'skill',
          description: meta?.description || '',
          origin: defaultOrigin,
          sharedLink: topLevelShared || (inPool && !agentRec.isSharedPool),
          accountLabel,
          fingerprint,
        });
        return;
      }

      for (const entry of entries) {
        if (state.timedOut()) break;
        if (!entry.name || entry.name.startsWith('.') || SECRET_NAME_RE.test(entry.name) || IGNORE_DIR_RE.test(entry.name)) continue;
        const full = path.join(dirReal, entry.name);
        const checked = safeSameUidRealpath(full, allowedRealRoots);
        if (!checked) continue;

        if (checked.stat.isDirectory()) {
          const isSharedTarget = topLevelShared || (Boolean(sharedSkillsReal) && checked.isSymlink && withinRoot(checked.real, sharedSkillsReal));
          walk(checked.real, depth + 1, isSharedTarget);
        } else if (depth === 0 && checked.stat.isFile() && /\.md$/i.test(entry.name) && !/^(?:README|DESCRIPTION|SKILL)\.md$/i.test(entry.name)) {
          // Supports flat *.md skill definitions such as Harvis (~/.harvis/skills/*.md)
          state.visitFile();
          const meta = readMarkdownMeta(checked.real, allowedRealRoots, markdownMetaCache);
          const fingerprint = readAssetFingerprint(checked.real, allowedRealRoots, fingerprintCache, rawByHash);
          const baseName = entry.name.replace(/\.md$/i, '');
          addAsset(agentRec.skills, baseName, {
            name: (meta && meta.name) || baseName,
            slug: baseName.toLowerCase(),
            runtime: rt,
            kind: 'skill',
            description: meta?.description || '',
            origin: defaultOrigin,
            sharedLink: Boolean(sharedSkillsReal && checked.isSymlink && withinRoot(checked.real, sharedSkillsReal)),
            accountLabel,
            fingerprint,
          });
        }
      }
    };
    walk(skillsDirReal, 0, false);
  };

  const scanWorkflowOrCommandDir = (dirReal, bucket, { kind, accountLabel = '', extRe, defaultOrigin = 'user', runtime = '' }) => {
    const visited = new Set();
    const walk = (curReal, depth) => {
      if (state.timedOut() || depth > 2 || visited.has(curReal)) return;
      visited.add(curReal);
      let entries;
      try { entries = fs.readdirSync(curReal, { withFileTypes: true }); }
      catch { return; }
      for (const entry of entries) {
        if (state.timedOut()) break;
        if (!entry.name || entry.name.startsWith('.') || SECRET_NAME_RE.test(entry.name) || IGNORE_DIR_RE.test(entry.name)) continue;
        const full = path.join(curReal, entry.name);
        const checked = safeSameUidRealpath(full, allowedRealRoots);
        if (!checked) continue;
        if (checked.stat.isDirectory()) {
          walk(checked.real, depth + 1);
        } else if (checked.stat.isFile() && extRe.test(entry.name) && !/^README\.md$/i.test(entry.name)) {
          state.visitFile();
          const baseName = entry.name.replace(extRe, '');
          const meta = /\.md$/i.test(entry.name) ? readMarkdownMeta(checked.real, allowedRealRoots, markdownMetaCache) : null;
          const fingerprint = readAssetFingerprint(checked.real, allowedRealRoots, fingerprintCache, rawByHash);
          addAsset(bucket, baseName, {
            name: (meta && meta.name) || baseName,
            slug: baseName.toLowerCase(),
            runtime,
            kind,
            description: meta?.description || '',
            origin: defaultOrigin,
            accountLabel,
            fingerprint,
          });
        }
      }
    };
    walk(dirReal, 0);
  };

  const scanAutomationsDir = (dirReal, agentRec, accountLabel) => {
    let entries;
    try { entries = fs.readdirSync(dirReal, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (state.timedOut()) break;
      if (!entry.name || entry.name.startsWith('.') || SECRET_NAME_RE.test(entry.name)) continue;
      const full = path.join(dirReal, entry.name);
      const checked = safeSameUidRealpath(full, allowedRealRoots);
      if (!checked) continue;
      if (checked.stat.isDirectory()) {
        const tomlPath = path.join(checked.real, 'automation.toml');
        state.visitFile();
        const meta = readAutomationMeta(tomlPath, allowedRealRoots);
        const fingerprint = readAssetFingerprint(tomlPath, allowedRealRoots, fingerprintCache, rawByHash);
        if (meta) {
          addAsset(agentRec.workflows, entry.name, {
            name: meta.name || meta.id || entry.name,
            slug: entry.name.toLowerCase(),
            runtime: agentRec.runtime,
            kind: 'automation',
            description: meta.schedule ? `定时：${meta.schedule}` : '自动化任务',
            schedule: meta.schedule,
            enabled: meta.enabled,
            origin: 'user',
            accountLabel,
            fingerprint,
          });
        }
      }
    }
  };

  const scanPluginsDir = (pluginsDirReal, agentRec, accountLabel, allowSkillsRecursion = true) => {
    let entries;
    try { entries = fs.readdirSync(pluginsDirReal, { withFileTypes: true }); }
    catch { return; }

    for (const entry of entries) {
      if (state.timedOut()) break;
      if (!entry.name || entry.name.startsWith('.') || SECRET_NAME_RE.test(entry.name)) continue;
      const full = path.join(pluginsDirReal, entry.name);
      const checked = safeSameUidRealpath(full, allowedRealRoots);
      if (!checked) continue;

      if (checked.stat.isFile() && /^(?:installed_plugins|configured-plugins)\.json$/i.test(entry.name)) {
        state.visitFile();
        const data = readSafeJsonSmall(checked.real, allowedRealRoots);
        const fingerprint = readAssetFingerprint(checked.real, allowedRealRoots, fingerprintCache, rawByHash);
        const items = Array.isArray(data) ? data
          : (Array.isArray(data?.plugins) ? data.plugins
            : (data?.plugins && typeof data.plugins === 'object' ? Object.keys(data.plugins)
              : (data && typeof data === 'object' ? Object.keys(data) : [])));
        for (const item of items.slice(0, 60)) {
          const pName = typeof item === 'string' ? item : (item?.name || item?.id || '');
          if (pName && !/^(?:version|schema|updatedAt)$/i.test(pName)) {
            addAsset(agentRec.plugins, pName, {
              name: pName, slug: pName.toLowerCase(), runtime: agentRec.runtime,
              kind: 'plugin', origin: 'user', accountLabel, fingerprint,
            });
          }
        }
        continue;
      }

      if (checked.stat.isDirectory() && !PLUMBING_PLUGIN_DIRS.has(entry.name.toLowerCase())) {
        const fingerprint = readAssetFingerprint(checked.real, allowedRealRoots, fingerprintCache, rawByHash);
        addAsset(agentRec.plugins, entry.name, {
          name: entry.name, slug: entry.name.toLowerCase(), runtime: agentRec.runtime,
          kind: 'plugin', origin: 'user', accountLabel, fingerprint,
        });
        if (allowSkillsRecursion) {
          const nestedSkills = path.join(checked.real, 'skills');
          const nestedChecked = safeSameUidRealpath(nestedSkills, allowedRealRoots);
          if (nestedChecked && nestedChecked.stat.isDirectory()) {
            scanSkillsTree(nestedChecked.real, agentRec, { accountLabel, defaultOrigin: `plugin:${entry.name}`, runtime: agentRec.runtime });
          }
        }
      }
    }
  };

  const hasProjects = Array.isArray(projects) && projects.length > 0;
  const projectFileCap = hasProjects ? Math.min(3000, Math.max(10, Math.floor(totalFileCap * 0.25))) : 0;
  const projectTimeBudget = hasProjects ? Math.min(2500, Math.max(200, Math.floor(totalTimeMs * 0.25))) : 0;
  const homeFileCap = Math.max(20, totalFileCap - projectFileCap);
  const homeTimeBudget = Math.max(80, totalTimeMs - projectTimeBudget);

  // Group scan homes by canonical runtime so one slow external Agent Home cannot starve others.
  const runtimeGroups = [];
  const runtimeGroupMap = new Map();
  for (const home of scanHomes) {
    let list = runtimeGroupMap.get(home.runtime);
    if (!list) {
      list = [];
      runtimeGroupMap.set(home.runtime, list);
      runtimeGroups.push(list);
    }
    list.push(home);
  }

  const groupCount = runtimeGroups.length;
  const homeOverallDeadline = Date.now() + homeTimeBudget;
  let homeFilesUsed = 0;

  for (let gi = 0; gi < groupCount; gi++) {
    const groupHomes = runtimeGroups[gi];
    const remainingGroups = groupCount - gi;
    const remainingMs = Math.max(0, homeOverallDeadline - Date.now());
    const remainingFiles = Math.max(0, homeFileCap - homeFilesUsed);
    const minRtFiles = Math.max(10, Math.floor(homeFileCap / Math.max(2, groupCount * 2)));
    const fairRtFiles = Math.floor(remainingFiles / remainingGroups);
    const rescueFloorMs = Math.min(800, Math.max(80, Math.floor(totalTimeMs / Math.max(2, groupCount))));
    const fairRtMs = Math.floor(remainingMs / remainingGroups);

    phase.files = 0;
    phase.fileCap = Math.max(minRtFiles, fairRtFiles);
    phase.deadline = Date.now() + Math.max(rescueFloorMs, fairRtMs);
    phase.hit = false;

    for (const home of groupHomes) {
      if (state.timedOut()) break;
      const agentRec = ensureAgent(home.runtime, home.isSharedPool);
      if (home.accountLabel) agentRec.accounts.add(home.accountLabel);

      let topEntries;
      try { topEntries = fs.readdirSync(home.homeReal, { withFileTypes: true }); }
      catch { continue; }

      for (const entry of topEntries) {
        if (state.timedOut()) break;
        const name = entry.name;
        if (!name || SECRET_NAME_RE.test(name)) continue;
        if (!TOP_CAP_DIRS.has(name) && !TOP_CAP_FILE_RE.test(name)) continue;
        const full = path.join(home.homeReal, name);
        const checked = safeSameUidRealpath(full, allowedRealRoots);
        if (!checked) continue;

        if (checked.stat.isDirectory()) {
          if (name === 'skills') {
            scanSkillsTree(checked.real, agentRec, { accountLabel: home.accountLabel, defaultOrigin: home.origin, runtime: home.runtime });
          } else if (name === 'workflows' || name === 'global_workflows') {
            scanWorkflowOrCommandDir(checked.real, agentRec.workflows, {
              kind: 'workflow', accountLabel: home.accountLabel, extRe: /\.(?:md|ya?ml)$/i, defaultOrigin: home.origin, runtime: home.runtime
            });
          } else if (name === 'commands') {
            scanWorkflowOrCommandDir(checked.real, agentRec.workflows, {
              kind: 'command', accountLabel: home.accountLabel, extRe: /\.md$/i, defaultOrigin: home.origin, runtime: home.runtime
            });
          } else if (name === 'prompts') {
            scanWorkflowOrCommandDir(checked.real, agentRec.workflows, {
              kind: 'prompt', accountLabel: home.accountLabel, extRe: /\.md$/i, defaultOrigin: home.origin, runtime: home.runtime
            });
          } else if (name === 'automations') {
            scanAutomationsDir(checked.real, agentRec, home.accountLabel);
          } else if (name === 'rules') {
            scanWorkflowOrCommandDir(checked.real, agentRec.rules, {
              kind: 'rule', accountLabel: home.accountLabel, extRe: /\.(?:rules|md|mdc)$/i, defaultOrigin: home.origin, runtime: home.runtime
            });
          } else if (name === 'agents') {
            scanWorkflowOrCommandDir(checked.real, agentRec.subagents, {
              kind: 'subagent', accountLabel: home.accountLabel, extRe: /\.(?:toml|md)$/i, defaultOrigin: home.origin, runtime: home.runtime
            });
          } else if (name === 'mcp') {
            let mcpDirs = [];
            try { mcpDirs = fs.readdirSync(checked.real, { withFileTypes: true }); } catch {}
            for (const md of mcpDirs) {
              if (!md.name || md.name.startsWith('.') || SECRET_NAME_RE.test(md.name)) continue;
              const mc = safeSameUidRealpath(path.join(checked.real, md.name), allowedRealRoots);
              if (mc && mc.stat.isDirectory()) {
                const fingerprint = readAssetFingerprint(mc.real, allowedRealRoots, fingerprintCache, null);
                addAsset(agentRec.mcpServers, md.name, {
                  name: md.name, slug: md.name.toLowerCase(), runtime: home.runtime,
                  kind: 'mcp', origin: home.origin, accountLabel: home.accountLabel, fingerprint,
                });
              }
            }
          } else if (name === 'plugins') {
            scanPluginsDir(checked.real, agentRec, home.accountLabel, !home.isSharedPool);
          }
        } else if (checked.stat.isFile()) {
          if (/^(?:AGENTS|CLAUDE|GEMINI|agent)\.md$/i.test(name)) {
            const fingerprint = readAssetFingerprint(checked.real, allowedRealRoots, fingerprintCache, rawByHash);
            addAsset(agentRec.rules, name, {
              name, slug: name.toLowerCase(), runtime: home.runtime,
              kind: 'rule', origin: home.origin, accountLabel: home.accountLabel, fingerprint,
            });
          } else if (/^(?:mcp|mcp_config)\.json$/i.test(name)) {
            state.visitFile();
            const fingerprint = readAssetFingerprint(checked.real, allowedRealRoots, fingerprintCache, null);
            for (const srv of readMcpServerNames(checked.real, allowedRealRoots)) {
              addAsset(agentRec.mcpServers, srv, {
                name: srv, slug: srv.toLowerCase(), runtime: home.runtime,
                kind: 'mcp', origin: home.origin, accountLabel: home.accountLabel, fingerprint,
              });
            }
          }
        }
      }
    }
    homeFilesUsed += phase.files;
  }

  // Dedicated project scan phase so Agent Home I/O never starves project-level Skills & Workflows.
  phase.files = 0;
  phase.fileCap = projectFileCap || 1;
  phase.deadline = Date.now() + (projectTimeBudget || 1);
  phase.hit = false;

  // Project-level Skills & Workflows inside approved candidate projects (strictly non-symlink dirs)
  const approvedRealRoots = (Array.isArray(roots) ? roots : [])
    .map(r => (typeof r === 'string' ? r : r?.path))
    .filter(p => typeof p === 'string' && path.isAbsolute(p))
    .map(p => safeSameUidRealpath(p, allowedRealRoots)?.real)
    .filter(Boolean);

  const byProject = {};
  let projectSkillCount = 0;
  let projectWorkflowCount = 0;

  for (const proj of Array.isArray(projects) ? projects : []) {
    if (state.timedOut()) break;
    if (!proj || !proj.id) continue;
    const rawRoot = proj.canonicalPath || (Array.isArray(proj.roots) && proj.roots[0]?.path) || '';
    if (!rawRoot || !path.isAbsolute(rawRoot)) continue;
    const checkedProj = safeSameUidRealpath(rawRoot, approvedRealRoots.length ? approvedRealRoots : allowedRealRoots);
    if (!checkedProj || !checkedProj.stat.isDirectory()) continue;
    const projReal = checkedProj.real;
    const projName = redactSafeText(proj.name || path.basename(projReal), 80);

    const pSkills = new Map();
    const pWorkflows = new Map();

    for (const rel of ['.agents/skills', '.claude/skills', '.codex/skills', '.agent/skills', 'skills']) {
      const target = path.join(projReal, rel);
      try {
        const lst = fs.lstatSync(target);
        if (lst.isSymbolicLink() || !lst.isDirectory() || !isSameUid(lst)) continue;
        const tempRec = { skills: pSkills, isSharedPool: false, runtime: `project:${proj.id}` };
        scanSkillsTree(target, tempRec, { defaultOrigin: 'project', runtime: `project:${proj.id}` });
      } catch {}
    }

    for (const [rel, kind, extRe] of [
      ['.github/workflows', 'workflow', /\.ya?ml$/i],
      ['.agent/workflows', 'workflow', /\.(?:md|ya?ml)$/i],
      ['.agents/workflows', 'workflow', /\.(?:md|ya?ml)$/i],
      ['.claude/commands', 'command', /\.md$/i],
      ['.codex/prompts', 'prompt', /\.md$/i],
      ['.cursor/rules', 'rule', /\.(?:mdc|md)$/i]
    ]) {
      const target = path.join(projReal, rel);
      try {
        const lst = fs.lstatSync(target);
        if (lst.isSymbolicLink() || !lst.isDirectory() || !isSameUid(lst)) continue;
        scanWorkflowOrCommandDir(target, pWorkflows, { kind, extRe, defaultOrigin: 'project', runtime: `project:${proj.id}` });
      } catch {}
    }

    const openspecDir = path.join(projReal, 'openspec', 'changes');
    try {
      const lst = fs.lstatSync(openspecDir);
      if (!lst.isSymbolicLink() && lst.isDirectory() && isSameUid(lst)) {
        for (const ch of fs.readdirSync(openspecDir, { withFileTypes: true })) {
          if (ch.isDirectory() && !ch.isSymbolicLink() && !ch.name.startsWith('.') && ch.name !== 'archive') {
            addAsset(pWorkflows, `openspec:${ch.name}`, {
              name: ch.name,
              kind: 'workflow',
              description: 'OpenSpec 变更工作流',
              origin: 'project'
            });
          }
        }
      }
    } catch {}

    const skillArr = [...pSkills.values()].map(s => ({ ...s, projectId: proj.id, projectName: projName }));
    const wfArr = [...pWorkflows.values()].map(w => ({ ...w, projectId: proj.id, projectName: projName }));
    if (skillArr.length || wfArr.length) {
      byProject[proj.id] = {
        skills: skillArr,
        workflows: wfArr
      };
      projectSkillCount += skillArr.length;
      projectWorkflowCount += wfArr.length;
    }
  }

  // Finalize per-agent serialized records + build deduplicated global catalog
  const agents = [];
  const catalogMap = new Map();

  const registerCatalogItem = (item, owner) => {
    const key = `${item.kind}\0${item.name.toLowerCase()}`;
    let entry = catalogMap.get(key);
    if (!entry) {
      entry = {
        name: item.name,
        kind: item.kind,
        kindLabel: KIND_LABELS[item.kind] || item.kind,
        description: item.description || '',
        schedule: item.schedule || '',
        agents: [],
        agentNames: [],
        projects: [],
        sharedPool: false,
        suggestedRoles: inferRolesForAsset(item.name, item.description, item.kind),
        _variants: [],
      };
      catalogMap.set(key, entry);
    }
    if (!entry.description && item.description) entry.description = item.description;
    if (!entry.schedule && item.schedule) entry.schedule = item.schedule;

    if (owner.isSharedPool) {
      entry.sharedPool = true;
    } else if (owner.runtime) {
      if (!entry.agents.some(a => a.runtime === owner.runtime)) {
        entry.agents.push({
          runtime: owner.runtime,
          name: owner.name,
          origin: item.origin || 'user',
          sharedLink: Boolean(item.sharedLink),
          ...(item.accounts?.length ? { accounts: item.accounts } : {})
        });
        entry.agentNames.push(owner.name);
        entry._variants.push({
          runtime: owner.runtime,
          name: item.name,
          accounts: Array.isArray(item.accounts) ? [...item.accounts] : [],
          origin: item.origin || 'user',
          sharedLink: Boolean(item.sharedLink),
          physicalIdHash: item.identity?.physicalIdHash || null,
          inodeKey: item.identity?.inodeKey || null,
          canonicalHash: item.content?.canonicalHash || null,
          mtimeMs: item.stat?.mtimeMs ?? null,
        });
      }
    } else if (owner.projectId) {
      if (!entry.projects.some(p => p.id === owner.projectId)) {
        entry.projects.push({ id: owner.projectId, name: owner.projectName });
      }
    }
  };

  for (const rec of agentMap.values()) {
    const sortByName = m => [...m.values()].sort((a, b) => a.name.localeCompare(b.name));
    const skills = sortByName(rec.skills);
    const workflows = sortByName(rec.workflows);
    const rules = sortByName(rec.rules);
    const subagents = sortByName(rec.subagents);
    const mcpServers = sortByName(rec.mcpServers);
    const plugins = sortByName(rec.plugins);

    const totalAssets = skills.length + workflows.length + rules.length + subagents.length + mcpServers.length + plugins.length;
    if (totalAssets === 0) continue;

    for (const list of [skills, workflows, rules, subagents, mcpServers, plugins]) {
      for (const item of list) registerCatalogItem(item, { runtime: rec.runtime, name: rec.name, isSharedPool: rec.isSharedPool });
    }

    agents.push({
      runtime: rec.runtime,
      name: rec.name,
      isSharedPool: rec.isSharedPool,
      accounts: [...rec.accounts].sort(),
      counts: {
        skills: skills.length,
        workflows: workflows.length,
        rules: rules.length,
        subagents: subagents.length,
        mcpServers: mcpServers.length,
        plugins: plugins.length
      },
      skills,
      workflows,
      rules,
      subagents,
      mcpServers,
      plugins
    });
  }

  for (const projCaps of Object.values(byProject)) {
    for (const s of projCaps.skills) registerCatalogItem(s, { projectId: s.projectId, projectName: s.projectName });
    for (const w of projCaps.workflows) registerCatalogItem(w, { projectId: w.projectId, projectName: w.projectName });
  }

  agents.sort((a, b) => {
    if (a.isSharedPool !== b.isSharedPool) return a.isSharedPool ? 1 : -1;
    return (b.counts.skills - a.counts.skills)
      || (b.counts.workflows - a.counts.workflows)
      || ((b.counts.mcpServers + b.counts.plugins) - (a.counts.mcpServers + a.counts.plugins))
      || a.name.localeCompare(b.name);
  });

  const catalog = [...catalogMap.values()].map(rawEntry => {
    const { _variants: variants, ...entry } = rawEntry;
    const topo = classifyAssetTopology(variants);
    const mtimeValues = variants.map(v => v.mtimeMs).filter(v => Number.isFinite(v));
    const latestMtimeMs = mtimeValues.length ? Math.max(...mtimeValues) : null;

    let diffSummary = null;
    if (topo.syncTopology === 'drifted') {
      const first = variants.find(v => v.canonicalHash && rawByHash.has(v.canonicalHash));
      const second = first
        ? variants.find(v => v.canonicalHash && v.canonicalHash !== first.canonicalHash && rawByHash.has(v.canonicalHash))
        : null;
      if (first && second) {
        diffSummary = diffSkillSections(rawByHash.get(first.canonicalHash), rawByHash.get(second.canonicalHash));
      }
    }

    return {
      ...entry,
      shared: entry.agents.length > 1 || (entry.sharedPool && entry.agents.length >= 1),
      scope: entry.projects.length > 0 && entry.agents.length === 0 ? 'project'
        : (entry.agents.length > 1 || entry.sharedPool ? 'shared' : 'agent-only'),
      syncTopology: topo.syncTopology,
      canonicalHash: topo.leadingVariant?.canonicalHash || null,
      latestMtimeMs,
      variants,
      diffSummary,
    };
  }).sort((a, b) => {
    if (a.agents.length !== b.agents.length) return b.agents.length - a.agents.length;
    return a.name.localeCompare(b.name);
  });

  const nonSharedAgents = agents.filter(a => !a.isSharedPool);
  const skillCatalog = catalog.filter(c => c.kind === 'skill');
  const workflowCatalog = catalog.filter(c => ['workflow', 'automation', 'command', 'prompt'].includes(c.kind));
  const ruleCatalog = catalog.filter(c => c.kind === 'rule' || c.kind === 'subagent');
  const toolCatalog = catalog.filter(c => c.kind === 'mcp' || c.kind === 'plugin');

  const merkle = computeControlPlaneMerkle({ agents, catalog });
  const driftCount = catalog.filter(c => c.syncTopology === 'drifted').length;
  const sharedLiveCount = catalog.filter(c => c.syncTopology === 'shared-live').length;
  const replicatedSyncedCount = catalog.filter(c => c.syncTopology === 'replicated-synced').length;

  const summary = {
    agentCount: nonSharedAgents.length,
    agentsWithSkills: nonSharedAgents.filter(a => a.counts.skills > 0).length,
    agentsWithWorkflows: nonSharedAgents.filter(a => a.counts.workflows > 0).length,
    uniqueSkillCount: skillCatalog.length,
    sharedSkillCount: skillCatalog.filter(c => c.shared).length,
    workflowCount: workflowCatalog.length,
    ruleAndSubagentCount: ruleCatalog.length,
    mcpAndPluginCount: toolCatalog.length,
    projectSkillCount,
    projectWorkflowCount,
    driftCount,
    sharedLiveCount,
    replicatedSyncedCount,
    merkleRoot: merkle.merkleRoot,
    partial: state.partial
  };

  return {
    summary,
    agents,
    catalog,
    byProject
  };
}

module.exports = {
  collectAgentCapabilities,
  _internals: {
    canonicalRuntime,
    canonicalLabel,
    redactSafeText,
    readMarkdownMeta,
    readAutomationMeta,
    readMcpServerNames,
    inferRolesForAsset
  }
};
