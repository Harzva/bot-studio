'use strict';

// Read-only full local session ledger & usage aggregator across all authorized
// Agent Homes and T3 userdata. Zero subprocesses, zero writes to source stores,
// O_NOFOLLOW + lstat + uid ownership checks, never follows symlinks, never
// retains message bodies or credentials.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { readOnlyFiles: { openDb, ownedFile, stamp } } = require('./codex-history/index.cjs');
const { isUsefulProjectPath, normalizeTimestampMs, safeText } = (() => {
  const priority = require('./discovery-priority');
  const local = require('./local-discovery');
  return {
    isUsefulProjectPath: priority.isUsefulProjectPath,
    normalizeTimestampMs: (value, forceSeconds = false) => {
      if (value === null || value === undefined || value === '') return 0;
      if (typeof value === 'number') {
        if (!Number.isFinite(value) || value <= 0) return 0;
        if (forceSeconds) return Math.round(value * 1000);
        return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
      }
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) return 0;
        if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
          const n = Number(trimmed);
          if (!Number.isFinite(n) || n <= 0) return 0;
          if (forceSeconds) return Math.round(n * 1000);
          return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
        }
        const parsed = Date.parse(trimmed);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
      }
      return 0;
    },
    safeText: local.safeText
  };
})();

const MAX_JS_COUNT = Number.MAX_SAFE_INTEGER;
const MAX_STATE_JSON_BYTES = 16 * 1024 * 1024;
const MAX_SMALL_JSON_BYTES = 4 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 256 * 1024 * 1024;
const MAX_RECORD_LINE_BYTES = 8 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const MAX_HEALTH_ENTRIES = 80000;
const DAY_MS = 86400000;

const USER_SOURCES = new Set(['vscode', 'appServer', 'cli', 'desktop', 'user']);
const AUTOMATION_KINDS = new Set([
  'automation', 'agent_created_thread', 'harvis-cxluna-smoke',
  'guardian_review', 'scheduled', 'review', 'background'
]);
const CODEX_PRIMARY = new Set(['user', 'legacy']);
const KNOWN_CODEX_PROVIDERS = new Set(['openai', 'magpie', 'azure', 'ollama', 'lmstudio', 'openrouter']);
const DEFAULT_IDENTITY_LABEL = '默认 Codex 账号（名称未核实）';
const DEFAULT_HOME_ONLY_LABEL = '默认 Codex Home（历史账号未记录）';
const UNKNOWN_CODEX_LABEL = 'Codex 账号未核实';

const RUNTIME_SOURCE_LABELS = Object.freeze({
  codex: 'Codex',
  claude: 'Claude Code',
  kimi: 'Kimi Code',
  agy: 'Antigravity',
  opencode: 'OpenCode',
  zcode: 'ZCode',
  workbuddy: 'WorkBuddy',
  codebuddy: 'CodeBuddy',
  gemini: 'Gemini CLI',
  grok: 'Grok',
  pi: 'Pi',
  hermes: 'Hermes',
  t3: 'T3 Code',
  studio: 'Bot Studio'
});

const SUPPORTED_OTHER_RUNTIMES = new Set([
  'workbuddy', 'codebuddy', 'kimi', 'agy', 'claude', 'gemini',
  'zcode', 'opencode', 'grok', 'pi', 'hermes'
]);

const STATUS_LABELS = Object.freeze({
  delegated: '子代理及审查',
  exec: '自动执行及测试',
  automation: '自动执行及测试',
  unknown: '未分类'
});

const EXCLUDED_PATH_RE = /(?:^|\/)(?:\.|node_modules$|bower_components$|vendor$|caches?$|cache$|build(?:[-_].*)?$|dist(?:[-_].*)?$|out$|target$|coverage$|venv$|__pycache__$|backups?(?:[-_].*)?$|archives?(?:[-_].*)?$|evidence$|tmp$|sessions?$|conversations?$|chats?$|logs?$|build-runs$|isolated-(?:home|userdata)$|private-profile$|test-projects$|[^/]*-(?:acceptance|proof|smoke)(?:[-_]\d+)?$)/i;
const PRIVATE_NAME_RE = /(?:^\.env(?:\.|$)|credentials?|secrets?|password|auth\.json|cookies?|keychains?|id_rsa|id_ed25519|\.(?:pem|key|p12)$)/i;
const UUID_SUFFIX_RE = /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const UUID_EXACT_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function validCount(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_JS_COUNT;
}

function positiveCount(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_JS_COUNT ? value : null;
}

function countOrNull(value) {
  return validCount(value) ? value : null;
}

function sourceLabel(runtime) {
  const key = String(runtime || '').toLowerCase();
  return RUNTIME_SOURCE_LABELS[key] || safeText(String(runtime || 'Agent'), 60) || 'Agent';
}

function canonicalCwd(raw) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0') || raw.length > 4096) return null;
  let candidate = raw.trim();
  if (!candidate) return null;
  if (candidate.startsWith('file://')) {
    try { candidate = fileURLToPath(candidate); } catch { return null; }
  }
  if (!path.isAbsolute(candidate)) return null;
  try {
    return fs.realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

function beijingLabel(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try {
    const dt = new Date(ms + 8 * 3600 * 1000);
    if (Number.isNaN(dt.getTime())) return '';
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    const hh = String(dt.getUTCHours()).padStart(2, '0');
    const mm = String(dt.getUTCMinutes()).padStart(2, '0');
    return `${y}-${m}-${d} ${hh}:${mm}`;
  } catch {
    return '';
  }
}

function ownerMatches(st) {
  return typeof process.getuid !== 'function' || st.uid === process.getuid();
}

function safeOwnedDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath || dirPath.includes('\0') || !path.isAbsolute(dirPath)) return null;
  try {
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink() || !ownerMatches(st)) return null;
    const real = fs.realpathSync(dirPath);
    const realSt = fs.lstatSync(real);
    if (!realSt.isDirectory() || realSt.isSymbolicLink() || !ownerMatches(realSt)) return null;
    return real;
  } catch {
    return null;
  }
}

function withinAnchor(targetReal, anchorPath) {
  if (typeof anchorPath !== 'string' || !anchorPath || !path.isAbsolute(anchorPath)) return false;
  const candidates = [path.resolve(anchorPath)];
  try {
    const realAnchor = fs.realpathSync(anchorPath);
    if (!candidates.includes(realAnchor)) candidates.push(realAnchor);
  } catch {}
  return candidates.some(anchor => targetReal === anchor || targetReal.startsWith(anchor + path.sep));
}

function safeAuthorizedAgentHomeDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath || dirPath.includes('\0') || !path.isAbsolute(dirPath)) return null;
  try {
    const st = fs.lstatSync(dirPath);
    if (!ownerMatches(st)) return null;
    if (!st.isSymbolicLink()) {
      if (!st.isDirectory()) return null;
      const real = fs.realpathSync(dirPath);
      const realSt = fs.lstatSync(real);
      if (!realSt.isDirectory() || realSt.isSymbolicLink() || !ownerMatches(realSt)) return null;
      return real;
    }
    const real = fs.realpathSync(dirPath);
    const realSt = fs.lstatSync(real);
    if (!realSt.isDirectory() || realSt.isSymbolicLink() || !ownerMatches(realSt)) return null;

    const userHome = os.homedir();
    if (withinAnchor(real, userHome)) return real;

    if (process.platform === 'darwin') {
      let linkInHome = withinAnchor(path.resolve(dirPath), userHome);
      if (!linkInHome) {
        try {
          const parentReal = fs.realpathSync(path.dirname(dirPath));
          linkInHome = withinAnchor(path.join(parentReal, path.basename(dirPath)), userHome);
        } catch {}
      }
      if (linkInHome && /^\/Volumes\/[^/]+\/.+/.test(real) && (realSt.mode & 0o022) === 0) {
        return real;
      }
    }

    const extraAnchors = String(process.env.OPENBOT_AGENT_HOME_ANCHORS || '')
      .split(path.delimiter)
      .map(s => s.trim())
      .filter(s => s && path.isAbsolute(s));
    if (extraAnchors.some(anchor => withinAnchor(real, anchor))) return real;

    return null;
  } catch {
    return null;
  }
}

function checkedSubpath(homeReal, targetPath) {
  if (typeof targetPath !== 'string' || !targetPath || targetPath.includes('\0')) return null;
  const resolved = path.resolve(targetPath);
  const rel = path.relative(homeReal, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  try {
    const parts = rel ? rel.split(path.sep) : [];
    let current = homeReal;
    for (let i = 0; i < parts.length - 1; i++) {
      current = path.join(current, parts[i]);
      const st = fs.lstatSync(current);
      if (!st.isDirectory() || st.isSymbolicLink() || !ownerMatches(st)) return null;
    }
    if (parts.length > 0 && PRIVATE_NAME_RE.test(parts[parts.length - 1])) return null;
    return ownedFile(resolved);
  } catch {
    return null;
  }
}

function checkedSubdir(homeReal, dirPath) {
  if (typeof dirPath !== 'string' || !dirPath || dirPath.includes('\0')) return null;
  const resolved = path.resolve(dirPath);
  const rel = path.relative(homeReal, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  try {
    const parts = rel ? rel.split(path.sep) : [];
    let current = homeReal;
    for (const part of parts) {
      current = path.join(current, part);
      const st = fs.lstatSync(current);
      if (!st.isDirectory() || st.isSymbolicLink() || !ownerMatches(st)) return null;
    }
    if (fs.realpathSync(resolved) !== resolved) return null;
    return resolved;
  } catch {
    return null;
  }
}

function safeReadFileBounded(homeReal, filePath, maxFileBytes, budget) {
  if (budget.timedOut() || budget.bytes >= budget.maxBytes) return null;
  const st = checkedSubpath(homeReal, filePath);
  if (!st) return null;
  const remaining = budget.maxBytes - budget.bytes;
  const limit = Math.min(st.size, maxFileBytes, remaining);
  if (st.size > maxFileBytes || limit < 0) return { tooLarge: true, size: st.size, text: null, truncated: true };
  if (st.size === 0) return { size: 0, text: '', truncated: false };
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const fst = fs.fstatSync(fd);
    if (stamp(fst) !== stamp(st)) return null;
    const buf = Buffer.allocUnsafe(limit);
    let offset = 0;
    while (offset < limit) {
      const n = fs.readSync(fd, buf, offset, limit - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    budget.bytes += offset;
    const afterFst = fs.fstatSync(fd);
    if (stamp(afterFst) !== stamp(st)) return null;
    return {
      size: st.size,
      text: buf.subarray(0, offset).toString('utf8'),
      truncated: offset < st.size
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function safeReadJson(homeReal, filePath, maxFileBytes, budget) {
  const res = safeReadFileBounded(homeReal, filePath, maxFileBytes, budget);
  if (!res || res.text === null || res.truncated) return null;
  try {
    return JSON.parse(res.text);
  } catch {
    return null;
  }
}

function streamJsonlBounded(homeReal, filePath, maxFileBytes, budget, onRecord) {
  if (budget.timedOut()) return { complete: false, truncated: true, read: false, size: 0 };
  const st = checkedSubpath(homeReal, filePath);
  if (!st) return { complete: false, truncated: false, read: false, size: 0 };
  if (st.size === 0) return { complete: true, truncated: false, read: true, size: 0 };
  const remainingBudget = budget.maxBytes - budget.bytes;
  if (remainingBudget <= 0) return { complete: false, truncated: true, read: false, size: st.size };
  const limit = Math.min(st.size, maxFileBytes, remainingBudget);
  const capped = limit < st.size;

  let fd;
  let complete = !capped;
  let bytesReadTotal = 0;
  let lineIndex = 0;
  let carry = '';
  let changed = false;

  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const fst = fs.fstatSync(fd);
    if (stamp(fst) !== stamp(st)) return { complete: false, truncated: true, read: false, size: st.size };
    const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(1, limit)));
    while (bytesReadTotal < limit) {
      if (budget.timedOut()) {
        complete = false;
        break;
      }
      const toRead = Math.min(buf.length, limit - bytesReadTotal);
      const n = fs.readSync(fd, buf, 0, toRead, bytesReadTotal);
      if (n <= 0) break;
      bytesReadTotal += n;
      budget.bytes += n;
      if (carry.length + n > MAX_RECORD_LINE_BYTES) {
        complete = false;
        const text = buf.subarray(0, n).toString('utf8');
        const nl = text.lastIndexOf('\n');
        carry = nl >= 0 ? text.slice(nl + 1) : '';
        continue;
      }
      const chunk = carry + buf.subarray(0, n).toString('utf8');
      const lines = chunk.split('\n');
      carry = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          onRecord(parsed, lineIndex++);
        } catch {
          complete = false;
        }
      }
    }
    if (carry.trim()) {
      if (bytesReadTotal >= st.size) {
        try {
          onRecord(JSON.parse(carry.trim()), lineIndex++);
        } catch {
          complete = false;
        }
      } else {
        complete = false;
      }
    }
    const endFst = fs.fstatSync(fd);
    if (stamp(endFst) !== stamp(st)) {
      changed = true;
      complete = false;
    }
  } catch {
    return { complete: false, truncated: true, read: false, size: st.size };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return {
    complete: complete && !changed && !capped,
    truncated: capped || bytesReadTotal < st.size,
    read: !changed,
    size: st.size
  };
}

function openSnapshot(homeReal, dbFilename, snapshotRoot) {
  const full = path.join(homeReal, dbFilename);
  if (!fs.existsSync(full)) return null;
  const st = checkedSubpath(homeReal, full);
  if (!st) return null;
  try {
    return openDb(homeReal, dbFilename, {}, null, snapshotRoot);
  } catch {
    return null;
  }
}

function tableColumns(db, table) {
  try {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (!exists) return new Set();
    return new Set(db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all().map(c => c.name));
  } catch {
    return new Set();
  }
}

function selectFieldsSql(cols, fields) {
  return fields.map(f => cols.has(f) ? f : `NULL AS ${f}`).join(', ');
}

function hasPendingWal(dbPath) {
  try {
    const st = fs.lstatSync(dbPath + '-wal');
    return st.isFile() && !st.isSymbolicLink() && st.size > 32;
  } catch {
    return false;
  }
}

function walkFilesBounded(baseDir, maxDepth, acceptFile, budget, maxFiles = 20000) {
  const results = [];
  const stack = [{ dir: baseDir, depth: 0 }];
  while (stack.length && results.length < maxFiles && !budget.timedOut()) {
    const { dir, depth } = stack.pop();
    if (!checkedSubdir(baseDir, dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || PRIVATE_NAME_RE.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isFile()) {
        if (acceptFile(full, entry.name)) {
          try {
            const st = fs.lstatSync(full);
            if (st.isFile() && !st.isSymbolicLink() && ownerMatches(st)) {
              results.push({ path: full, mtimeMs: Number(st.mtimeMs) || 0, size: Number(st.size) || 0 });
            }
          } catch {}
        }
      } else if (entry.isDirectory() && depth < maxDepth) {
        if (entry.name === 'subagents' || entry.name === 'node_modules' || entry.name === '.git') continue;
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return results;
}

// ---------- Path & Project Attribution Index ----------

function buildProjectIndex(projects = [], roots = []) {
  const approvedRoots = [];
  const seenRoots = new Set();
  const excludedRootStatuses = new Set(['exceeds_scope', 'outside_account', 'symlink_skipped', 'missing_or_inaccessible', 'error', 'denied', 'unreadable']);

  for (const r of Array.isArray(roots) ? roots : []) {
    const rawPath = typeof r === 'string' ? r : (r?.path || r?.canonicalPath);
    const status = typeof r === 'object' && r ? r.status : null;
    if (status && excludedRootStatuses.has(status)) continue;
    const canon = canonicalCwd(rawPath);
    if (canon && !seenRoots.has(canon)) {
      seenRoots.add(canon);
      approvedRoots.push(canon);
    }
  }

  const projectById = new Map();
  const exactCheckoutToProject = new Map();
  const explicitToProject = new Map();
  const projectRootsList = [];
  const exactCheckoutsByProject = new Map();

  for (const proj of Array.isArray(projects) ? projects : []) {
    if (!proj || !proj.id) continue;
    projectById.set(proj.id, proj);
    const exactSet = new Set();
    const primaryCandidates = [
      proj.canonicalPath,
      proj.path,
      proj.folder,
      ...(Array.isArray(proj.checkoutPaths) ? proj.checkoutPaths : []),
      ...(Array.isArray(proj.checkouts) ? proj.checkouts : []),
      ...(Array.isArray(proj.roots) ? proj.roots.filter(r => !r?.status || r.status === 'ready').map(r => typeof r === 'string' ? r : r?.path) : [])
    ];
    for (const raw of primaryCandidates) {
      const canon = canonicalCwd(raw);
      if (!canon) continue;
      exactSet.add(canon);
      if (!exactCheckoutToProject.has(canon)) exactCheckoutToProject.set(canon, proj.id);
      projectRootsList.push({ projectId: proj.id, path: canon });
    }
    const secondaryCandidates = [
      ...(Array.isArray(proj.components) ? proj.components.map(c => typeof c === 'string' ? c : c?.path) : []),
      ...(Array.isArray(proj.historicalPaths) ? proj.historicalPaths : [])
    ];
    for (const raw of secondaryCandidates) {
      const canon = canonicalCwd(raw);
      if (!canon) continue;
      if (!explicitToProject.has(canon)) explicitToProject.set(canon, proj.id);
    }
    exactCheckoutsByProject.set(proj.id, exactSet);
  }

  projectRootsList.sort((a, b) => b.path.length - a.path.length);

  function matchProject(cwd, exactOnly = false) {
    if (!cwd) return null;
    if (exactCheckoutToProject.has(cwd)) return exactCheckoutToProject.get(cwd);
    if (explicitToProject.has(cwd)) return explicitToProject.get(cwd);
    if (exactOnly) return null;
    for (const entry of projectRootsList) {
      if (cwd === entry.path) return entry.projectId;
      if (cwd.startsWith(entry.path + path.sep)) {
        const rel = cwd.slice(entry.path.length + 1);
        const parts = rel.split(path.sep);
        if (parts.some(part => EXCLUDED_PATH_RE.test(part) || PRIVATE_NAME_RE.test(part))) return null;
        return entry.projectId;
      }
    }
    return null;
  }

  function inApprovedScope(cwd) {
    if (!cwd) return false;
    if (!approvedRoots.length) return isUsefulProjectPath(cwd) || exactCheckoutToProject.has(cwd);
    for (const root of approvedRoots) {
      if (cwd === root || cwd.startsWith(root + path.sep)) {
        const rel = cwd === root ? '' : cwd.slice(root.length + 1);
        if (!rel) return true;
        const parts = rel.split(path.sep);
        if (!parts.some(part => EXCLUDED_PATH_RE.test(part) || PRIVATE_NAME_RE.test(part))) return true;
      }
    }
    return false;
  }

  return {
    approvedRoots,
    projectById,
    exactCheckoutToProject,
    exactCheckoutsByProject,
    matchProject,
    inApprovedScope
  };
}

// ---------- 1. Codex Adapter + Account Attribution + Rollout Telemetry ----------

function codexKind(row) {
  const source = row.source;
  const kind = row.thread_source;
  if ((typeof source === 'string' && source.trimStart().startsWith('{')) || kind === 'subagent' || row.attached_thread_parent_id) {
    return 'delegated';
  }
  if (source === 'exec') return 'exec';
  if (USER_SOURCES.has(source)) {
    if (kind === 'user') return 'user';
    if (!kind) return 'legacy';
  }
  return AUTOMATION_KINDS.has(kind) ? 'automation' : 'unknown';
}

function readCodexRemoteIds(homeReal, budget) {
  const filePath = path.join(homeReal, '.codex-global-state.json');
  try {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return { ids: new Set(), ok: false };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ids: new Set(), ok: true };
    return { ids: new Set(), ok: false };
  }
  const state = safeReadJson(homeReal, filePath, MAX_STATE_JSON_BYTES, budget);
  if (!isPlainObject(state)) return { ids: new Set(), ok: false };
  const memberships = state['thread-project-membership-host-ids'];
  const assignments = state['thread-project-assignments'];
  if ((memberships !== undefined && !isPlainObject(memberships)) || (assignments !== undefined && !isPlainObject(assignments))) {
    return { ids: new Set(), ok: false };
  }
  const ids = new Set();
  if (memberships) {
    for (const [id, host] of Object.entries(memberships)) {
      if (typeof host === 'string' && host && host !== 'local') ids.add(id);
    }
  }
  if (assignments) {
    for (const [id, choice] of Object.entries(assignments)) {
      if (isPlainObject(choice) && choice.projectKind === 'remote') ids.add(id);
    }
  }
  return { ids, ok: true };
}

function readManagedAccountLabel(homeReal, homeEntry, budget) {
  const metaPath = path.join(homeReal, '.harvis-account.json');
  let sawMetaFile = false;
  try {
    const lstat = fs.lstatSync(metaPath);
    if (!lstat.isSymbolicLink() && lstat.isFile()) {
      sawMetaFile = true;
      const data = safeReadJson(homeReal, metaPath, 256 * 1024, budget);
      if (isPlainObject(data)) {
        const raw = [data.label, data.displayName, data.alias, data.accountLabel]
          .find(v => typeof v === 'string' && v.trim());
        if (raw) return safeText(raw.trim(), 120);
      }
    }
  } catch {}
  if (typeof homeEntry?.accountLabel === 'string' && homeEntry.accountLabel.trim()) {
    return safeText(homeEntry.accountLabel.trim(), 120);
  }
  const isManagedSlot = sawMetaFile || homeEntry?.managed === true || path.basename(path.dirname(homeReal)) === 'accounts';
  if (isManagedSlot) {
    const base = path.basename(homeReal);
    return base ? safeText(base, 120) : null;
  }
  return null;
}

function classifyCodexAccount(recordsForId, identityHomes) {
  if (!recordsForId || recordsForId.length === 0) {
    return { label: UNKNOWN_CODEX_LABEL, basis: 'no_native_index_match' };
  }
  if (recordsForId.length !== 1) {
    return { label: UNKNOWN_CODEX_LABEL, basis: 'multiple_native_index_matches' };
  }
  const { homeLabel, identity, provider } = recordsForId[0];
  const providerNorm = KNOWN_CODEX_PROVIDERS.has(provider) ? provider : (provider ? 'other' : 'unrecorded');
  if (!identity) {
    if (homeLabel) {
      const homeName = homeLabel.split('（', 1)[0];
      return {
        label: `${homeName} Home（历史账号未记录）`,
        basis: `managed_home_only; provider=${providerNorm}`
      };
    }
    return {
      label: DEFAULT_HOME_ONLY_LABEL,
      basis: `unmanaged_home_only; provider=${providerNorm}`
    };
  }
  const labels = [...new Set([...(identityHomes.get(identity) || [])].filter(Boolean))];
  if (labels.length === 1) {
    return {
      label: labels[0],
      basis: `native_creator_identity_and_named_managed_home; provider=${providerNorm}`
    };
  }
  if (labels.length === 0) {
    return {
      label: DEFAULT_IDENTITY_LABEL,
      basis: `native_creator_identity_in_unmanaged_home; provider=${providerNorm}`
    };
  }
  return {
    label: UNKNOWN_CODEX_LABEL,
    basis: `conflicting_managed_home_aliases; provider=${providerNorm}`
  };
}

function resolveRolloutPath(homeReal, recordedPath, nativeId) {
  if (typeof recordedPath !== 'string' || !recordedPath || recordedPath.includes('\0') || !path.isAbsolute(recordedPath)) {
    return null;
  }
  const resolved = path.resolve(recordedPath);
  const rel = path.relative(homeReal, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const topDir = rel.split(path.sep)[0];
  if (topDir !== 'sessions' && topDir !== 'archived_sessions') return null;
  if (UUID_EXACT_RE.test(nativeId) && !path.basename(resolved).endsWith(`-${nativeId}.jsonl`)) return null;
  const st = checkedSubpath(homeReal, resolved);
  if (!st) return null;
  return { filePath: resolved, size: st.size };
}

function readCodexRolloutMetrics(homeReal, filePath, sid, budget) {
  let totals = null;
  let userEvents = 0;
  let observedOwner = false;
  let largestTotal = -1;
  let totalReset = false;

  const res = streamJsonlBounded(homeReal, filePath, MAX_SINGLE_FILE_BYTES, budget, record => {
    if (!isPlainObject(record) || !isPlainObject(record.payload)) return;
    if (record.type === 'session_meta') {
      if (record.payload.id === sid) observedOwner = true;
      return;
    }
    if (!observedOwner || record.type !== 'event_msg') return;
    if (record.payload.type === 'user_message') {
      userEvents++;
    } else if (record.payload.type === 'token_count') {
      const usage = record.payload.info?.total_token_usage;
      if (!isPlainObject(usage)) return;
      const total = countOrNull(usage.total_tokens);
      if (total === null) return;
      if (total < largestTotal) totalReset = true;
      largestTotal = Math.max(largestTotal, total);
      totals = {
        totalTokens: total,
        inputTokens: countOrNull(usage.input_tokens),
        outputTokens: countOrNull(usage.output_tokens),
        cachedInputTokens: countOrNull(usage.cached_input_tokens)
      };
    }
  });

  if (!res.read || !observedOwner) return null;
  return {
    totals,
    userEvents,
    complete: res.complete,
    reset: totalReset
  };
}

const MAX_CROSS_VOLUME_HISTORY_BYTES = 64 * 1024 * 1024;

function readCodexProjection(homeReal, maxRows, snapshotRoot) {
  const counts = new Map();
  const offsets = new Map();
  const thPath = path.join(homeReal, 'thread_history_1.sqlite');
  try {
    const st = fs.lstatSync(thPath);
    if (!st.isFile() || st.isSymbolicLink()) return { counts, offsets, available: false };
    if (st.size > MAX_CROSS_VOLUME_HISTORY_BYTES) {
      const snapBase = snapshotRoot || os.tmpdir();
      const snapDev = fs.statSync(snapBase).dev;
      if (snapDev !== st.dev) {
        return { counts, offsets, available: false, skippedCrossVolume: true };
      }
    }
  } catch {
    return { counts, offsets, available: false };
  }
  const handle = openSnapshot(homeReal, 'thread_history_1.sqlite', snapshotRoot);
  if (!handle) return { counts, offsets, available: false };
  try {
    const itemCols = tableColumns(handle.db, 'thread_items');
    if (itemCols.has('thread_id') && itemCols.has('item_id') && itemCols.has('item_type')) {
      const rows = handle.db.prepare(
        "SELECT thread_id, COUNT(DISTINCT item_id) AS cnt FROM thread_items WHERE item_type='userMessage' GROUP BY thread_id LIMIT ?"
      ).all(maxRows * 4);
      for (const r of rows) {
        if (typeof r.thread_id === 'string') counts.set(r.thread_id, Number(r.cnt) || 0);
      }
    }
    const stateCols = tableColumns(handle.db, 'thread_history_projection_state');
    if (stateCols.has('thread_id') && stateCols.has('next_rollout_byte_offset')) {
      const rows = handle.db.prepare(
        'SELECT thread_id, next_rollout_byte_offset AS offset FROM thread_history_projection_state LIMIT ?'
      ).all(maxRows * 4);
      for (const r of rows) {
        if (typeof r.thread_id === 'string') offsets.set(r.thread_id, Number(r.offset) || 0);
      }
    }
    return { counts, offsets, available: true };
  } catch {
    return { counts, offsets, available: false };
  } finally {
    handle.close();
  }
}

function collectCodexIndex(codexHomes, { maxRowsPerDb, snapshotRoot, insightsBundle, budget, notes }) {
  const rowsById = new Map();
  const blockedIds = new Set();
  const accountRecords = new Map(); // id -> [{ homeLabel, identity, provider }]
  const identityHomes = new Map(); // identity -> Set<homeLabel>
  const stats = {
    codexIndexCount: 0,
    codexDiscoveryCount: 0,
    codexRows: 0,
    codexDistinct: 0,
    indexedNonempty: 0,
    indexFailures: 0,
    remoteExcluded: 0
  };
  let readCount = 0;
  let partial = false;
  let timedOut = false;

  const insightsBySessionId = new Map();
  if (insightsBundle && Array.isArray(insightsBundle.sessions)) {
    for (const s of insightsBundle.sessions) {
      if (s && s.nativeId) insightsBySessionId.set(String(s.nativeId), s);
    }
  }

  const seenHomeReal = new Set();
  const homeEntries = [];
  const rolloutQueue = [];

  for (const homeEntry of codexHomes) {
    if (budget.timedOut()) { partial = true; timedOut = true; break; }
    const homeReal = safeAuthorizedAgentHomeDir(homeEntry.path);
    if (!homeReal || seenHomeReal.has(homeReal)) continue;
    seenHomeReal.add(homeReal);
    stats.codexDiscoveryCount++;

    const { ids: remoteIds, ok: remoteOk } = readCodexRemoteIds(homeReal, budget);
    for (const rid of remoteIds) blockedIds.add(rid);
    if (!remoteOk) partial = true;

    const dbPath = path.join(homeReal, 'state_5.sqlite');
    let hasDb = false;
    try {
      const lstat = fs.lstatSync(dbPath);
      hasDb = lstat.isFile() || lstat.isSymbolicLink();
    } catch {}
    if (!hasDb) continue;

    stats.codexIndexCount++;
    if (!remoteOk) {
      stats.indexFailures++;
      partial = true;
      continue;
    }

    const handle = openSnapshot(homeReal, 'state_5.sqlite', snapshotRoot);
    if (!handle) {
      stats.indexFailures++;
      partial = true;
      continue;
    }

    let entries = [];
    let cols;
    try {
      cols = tableColumns(handle.db, 'threads');
      if (!cols.has('id') || !cols.has('cwd') || !cols.has('source')) {
        throw new Error('Codex threads schema missing required columns');
      }
      const orderCol = cols.has('updated_at_ms') ? 'updated_at_ms DESC, id'
        : cols.has('updated_at') ? 'updated_at DESC, id' : 'id';
      const fields = [
        'id', 'cwd', 'source', 'thread_source', 'created_at', 'updated_at',
        'created_at_ms', 'updated_at_ms', 'archived', 'attached_thread_parent_id',
        'tokens_used', 'rollout_path', 'has_user_event', 'creator_account_id',
        'creator_user_id', 'model_provider', 'model', 'title', 'name'
      ];
      entries = handle.db.prepare(
        `SELECT ${selectFieldsSql(cols, fields)} FROM threads ORDER BY ${orderCol} LIMIT ?`
      ).all(maxRowsPerDb + 1);
    } catch {
      stats.indexFailures++;
      partial = true;
      handle.close();
      continue;
    }
    handle.close();

    readCount++;
    if (entries.length > maxRowsPerDb) {
      entries = entries.slice(0, maxRowsPerDb);
      partial = true;
      notes.push(`Codex 索引达到 ${maxRowsPerDb} 行读取上限，已截断。`);
    }
    if (entries.length > 0) stats.indexedNonempty++;
    stats.codexRows += entries.length;

    const homeLabel = readManagedAccountLabel(homeReal, homeEntry, budget);
    const sourceId = 'codex-source-' + createHash('sha256').update(homeReal).digest('hex').slice(0, 32);
    homeEntries.push(homeReal);

    for (const row of entries) {
      const id = row.id;
      if (typeof id !== 'string' || !id || id.length > 1024) continue;

      const updatedAtMs = normalizeTimestampMs(row.updated_at_ms) ||
        normalizeTimestampMs(row.updated_at, true) ||
        normalizeTimestampMs(row.created_at_ms) ||
        normalizeTimestampMs(row.created_at, true);
      const createdAtMs = normalizeTimestampMs(row.created_at_ms) ||
        normalizeTimestampMs(row.created_at, true) ||
        updatedAtMs;

      const identity = (row.creator_account_id && row.creator_user_id)
        ? `${row.creator_account_id}\0${row.creator_user_id}` : null;
      const acctRecList = accountRecords.get(id) || [];
      acctRecList.push({ homeLabel, identity, provider: row.model_provider || null });
      accountRecords.set(id, acctRecList);
      if (identity) {
        if (!identityHomes.has(identity)) identityHomes.set(identity, new Set());
        identityHomes.get(identity).add(homeLabel);
      }

      const kind = codexKind(row);
      const tokensUsed = positiveCount(row.tokens_used);
      let userInputs = null;
      let userBasis = null;
      const userPartial = false;
      if (insightsBundle?.sourceId === sourceId) {
        const insightTurns = countOrNull(insightsBySessionId.get(id)?.userTurns);
        if (insightTurns !== null) {
          userInputs = insightTurns;
          userBasis = 'Codex 用户消息索引，已核对会话历史';
        }
      }

      const prev = rowsById.get(id);
      if (!prev || updatedAtMs > prev.updatedAtMs) {
        const sessionObj = {
          id,
          runtime: 'codex',
          source: 'Codex',
          agent: 'Codex',
          cwd: canonicalCwd(row.cwd),
          createdAtMs,
          updatedAtMs,
          archived: cols.has('archived') ? row.archived === 1 : null,
          kind,
          group: kind,
          hasUser: kind === 'user' || kind === 'legacy',
          delegated: kind === 'delegated',
          automated: kind === 'exec' || kind === 'automation',
          totalTokens: tokensUsed,
          inputTokens: null,
          outputTokens: null,
          cachedInputTokens: null,
          tokenBasis: tokensUsed !== null ? 'Codex 会话索引报告的原生 Token 总量' : null,
          tokenPartial: false,
          userInputs,
          userBasis,
          userPartial,
          model: typeof row.model === 'string' ? row.model.slice(0, 128) : null,
          _homeReal: homeReal,
          _rolloutPathRaw: typeof row.rollout_path === 'string' ? row.rollout_path : null,
          _tokensUsed: tokensUsed
        };
        rowsById.set(id, sessionObj);
        if (CODEX_PRIMARY.has(kind)) {
          rolloutQueue.push(sessionObj);
        }
      }
    }
  }

  for (const rid of blockedIds) {
    if (rowsById.delete(rid)) stats.remoteExcluded++;
  }
  stats.codexDistinct = readCount ? rowsById.size : null;
  if (!readCount) {
    stats.codexRows = null;
    stats.remoteExcluded = null;
  }

  for (const [id, session] of rowsById.entries()) {
    const { label, basis } = classifyCodexAccount(accountRecords.get(id), identityHomes);
    session.codexAccount = label;
    session.codexAccountBasis = basis;
  }

  rolloutQueue.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));

  return {
    sessions: [...rowsById.values()],
    byId: rowsById,
    homeEntries,
    rolloutQueue,
    stats,
    partial,
    timedOut,
    read: readCount > 0
  };
}

function backfillCodexEnrichment(codexResult, rolloutBudget, { maxRowsPerDb, snapshotRoot }) {
  let partial = codexResult.partial;
  let rolloutTimedOut = false;

  // Step C1: Read thread_history_1.sqlite projections (fast on small DBs or same-volume APFS clones)
  const projByHome = new Map();
  for (const homeReal of codexResult.homeEntries) {
    if (rolloutBudget.timedOut()) {
      partial = true;
      rolloutTimedOut = true;
      break;
    }
    const proj = readCodexProjection(homeReal, maxRowsPerDb, snapshotRoot);
    projByHome.set(homeReal, proj);
    if (proj.skippedCrossVolume) partial = true;
  }

  // Step C2: Apply projection counts and bounded rollout JSONL fallback for main sessions
  for (const session of codexResult.rolloutQueue) {
    if (!codexResult.byId.has(session.id)) continue;
    const proj = projByHome.get(session._homeReal);
    const projCount = proj ? proj.counts.get(session.id) : undefined;
    const projOffset = proj ? (proj.offsets.get(session.id) || 0) : 0;

    let rolloutInfo = null;
    if (session._rolloutPathRaw && !rolloutBudget.timedOut()) {
      rolloutInfo = resolveRolloutPath(session._homeReal, session._rolloutPathRaw, session.id);
    }

    const projComplete = Boolean(rolloutInfo && rolloutInfo.size > 0 && projOffset >= rolloutInfo.size);
    const positiveProj = positiveCount(projCount);
    if (positiveProj !== null && session.userInputs === null) {
      session.userInputs = positiveProj;
      session.userBasis = projComplete ? 'Codex 用户消息索引，已核对会话历史' : 'Codex 用户消息索引的可见下限';
      session.userPartial = !projComplete;
    } else if (projComplete && proj?.available && session.userInputs === null) {
      session.userInputs = 0;
      session.userBasis = 'Codex 用户消息索引，已核对会话历史';
    }

    if (rolloutInfo && (session.totalTokens === null || session.userInputs === null || session.userPartial)) {
      if (rolloutBudget.timedOut() || rolloutBudget.bytes >= rolloutBudget.maxBytes) {
        partial = true;
        rolloutTimedOut = true;
        break;
      }
      const rollout = readCodexRolloutMetrics(session._homeReal, rolloutInfo.filePath, session.id, rolloutBudget);
      if (!rollout) continue;
      if (rollout.complete && rollout.totals) {
        session.totalTokens = rollout.totals.totalTokens;
        session.inputTokens = rollout.totals.inputTokens;
        session.outputTokens = rollout.totals.outputTokens;
        session.cachedInputTokens = rollout.totals.cachedInputTokens;
        session.tokenBasis = 'Codex 最后一次原生累计用量';
        session.tokenPartial = false;
      }
      if (rollout.complete && rollout.userEvents > 0 && (session.userInputs === null || session.userPartial)) {
        session.userInputs = rollout.userEvents;
        session.userBasis = 'Codex 原生用户事件，已核对会话记录';
        session.userPartial = false;
      }
    }
  }

  for (const session of codexResult.byId.values()) {
    delete session._homeReal;
    delete session._rolloutPathRaw;
    delete session._tokensUsed;
  }
  codexResult.partial = partial;
  codexResult.rolloutTimedOut = rolloutTimedOut;
  codexResult.status = codexResult.read
    ? (partial ? 'partial' : 'verified')
    : (codexResult.stats.indexFailures > 0 ? 'error' : 'unavailable');
}

// ---------- 2. WorkBuddy & CodeBuddy Adapter ----------

function extractBuddyUserText(content) {
  if (typeof content === 'string') return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return content.some(part => {
    if (!part || typeof part !== 'object') return false;
    if (part.type === 'tool_result' || part.type === 'tool_use') return false;
    if (typeof part.text === 'string' && part.text.trim()) return true;
    return part.type === 'image' || part.type === 'document';
  });
}

function collectBuddyHome(homeReal, runtime, { maxRowsPerDb, snapshotRoot, budget }) {
  const sessionsById = new Map();
  let partial = false;
  let dbRead = false;

  const dbPath = path.join(homeReal, 'workbuddy.db');
  const deletedIds = new Set();
  if (fs.existsSync(dbPath)) {
    const handle = openSnapshot(homeReal, 'workbuddy.db', snapshotRoot);
    if (handle) {
      dbRead = true;
      try {
        const cols = tableColumns(handle.db, 'sessions');
        if (cols.has('id')) {
          const fields = [
            'id', 'cwd', 'created_at', 'updated_at', 'last_activity_at', 'deleted_at',
            'is_playground', 'is_background_automation', 'source_mode', 'mode',
            'released_from_automation_id', 'status', 'archived'
          ];
          const orderCol = cols.has('updated_at') ? 'updated_at DESC' : 'id';
          const rows = handle.db.prepare(
            `SELECT ${selectFieldsSql(cols, fields)} FROM sessions ORDER BY ${orderCol} LIMIT ?`
          ).all(maxRowsPerDb + 1);
          if (rows.length > maxRowsPerDb) partial = true;
          for (const row of rows.slice(0, maxRowsPerDb)) {
            if (typeof row.id !== 'string' || !row.id) continue;
            if (row.deleted_at) {
              deletedIds.add(row.id);
              continue;
            }
            const isPlayground = Boolean(row.is_playground);
            const isAutomated = Boolean(row.is_background_automation) ||
              Boolean(row.released_from_automation_id) ||
              row.source_mode === 'automation' ||
              row.mode === 'automation';
            sessionsById.set(row.id, {
              id: row.id,
              runtime,
              source: sourceLabel(runtime),
              agent: sourceLabel(runtime),
              cwd: canonicalCwd(row.cwd),
              createdAtMs: normalizeTimestampMs(row.created_at),
              updatedAtMs: normalizeTimestampMs(row.last_activity_at || row.updated_at || row.created_at),
              archived: cols.has('archived') ? Boolean(row.archived) : false,
              playground: isPlayground,
              automated: isAutomated,
              delegated: false,
              hasUser: null,
              totalTokens: null,
              inputTokens: null,
              outputTokens: null,
              cachedInputTokens: null,
              tokenBasis: null,
              tokenPartial: false,
              userInputs: null,
              userBasis: null,
              userPartial: false
            });
          }
        }
      } catch {
        partial = true;
      } finally {
        handle.close();
      }
    } else {
      partial = true;
    }
  }

  const projectsDir = checkedSubdir(homeReal, path.join(homeReal, 'projects'));
  let jsonlFiles = [];
  if (projectsDir) {
    jsonlFiles = walkFilesBounded(projectsDir, 2, (fp, name) => name.endsWith('.jsonl'), budget, maxRowsPerDb);
  }

  // Deduplicate JSONL by session id keeping largest file
  const fileById = new Map();
  for (const f of jsonlFiles) {
    const id = path.basename(f.path, '.jsonl');
    if (!id || deletedIds.has(id)) continue;
    const prev = fileById.get(id);
    if (!prev || f.size > prev.size) fileById.set(id, f);
  }

  for (const [id, fileInfo] of fileById.entries()) {
    if (budget.timedOut() || budget.bytes >= budget.maxBytes) { partial = true; break; }
    const requests = new Set();
    const usage = new Map();
    let missingUsageIdentity = false;
    let conflictingUsage = false;
    let sawCwd = null;
    let maxTs = fileInfo.mtimeMs;
    let minTs = 0;
    let hasNonSidechain = false;
    let hasSidechainOnly = false;
    let sawRecord = false;
    let fileAutomated = false;
    let filePlayground = false;

    const res = streamJsonlBounded(homeReal, fileInfo.path, MAX_SINGLE_FILE_BYTES, budget, ev => {
      if (!isPlainObject(ev)) return;
      if (ev.sessionId && ev.sessionId !== id) return;
      sawRecord = true;
      if (!sawCwd && typeof ev.cwd === 'string' && path.isAbsolute(ev.cwd)) {
        sawCwd = canonicalCwd(ev.cwd);
      }
      const ts = normalizeTimestampMs(ev.timestamp || ev.time || ev.createdAt);
      if (ts > maxTs) maxTs = ts;
      if (ts > 0 && (!minTs || ts < minTs)) minTs = ts;

      const meta = isPlainObject(ev.providerData) ? ev.providerData : {};
      if (meta.isBackgroundAutomation === true || ev.isBackgroundAutomation === true) fileAutomated = true;
      if (meta.isPlayground === true || ev.isPlayground === true) filePlayground = true;
      if (ev.isSidechain) hasSidechainOnly = true;
      else hasNonSidechain = true;

      const role = ev.type === 'message' ? (ev.role || ev.message?.role) : null;
      const content = ev.content !== undefined ? ev.content : ev.message?.content;
      if (role === 'user' && !meta.isMeta && !meta.isCompactInternal && !meta.skipRun && !meta.isSummary && !ev.isSidechain) {
        if (extractBuddyUserText(content)) {
          const reqId = meta.startsNewUserRequest === false ? null : (meta.conversationRequestId || ev.id || ev.uuid || `req:${requests.size}`);
          if (reqId) requests.add(reqId);
        }
      }

      const u = ev.message?.usage || ev.usage;
      if (isPlainObject(u) && validCount(u.total_tokens)) {
        const request = meta.conversationRequestId || ev.requestId;
        const step = validCount(meta.stepSeq) ? `step:${meta.stepSeq}`
          : (typeof meta.messageId === 'string' ? `msg:${meta.messageId}`
            : (typeof ev.id === 'string' ? `ev:${ev.id}` : null));
        if (typeof request !== 'string' || !step) {
          missingUsageIdentity = true;
          return;
        }
        const key = `${request}\0${step}`;
        const val = {
          total: u.total_tokens,
          input: countOrNull(u.input_tokens),
          output: countOrNull(u.output_tokens),
          cached: countOrNull(u.cache_read_input_tokens)
        };
        const prevVal = usage.get(key);
        if (prevVal && (prevVal.total !== val.total || prevVal.input !== val.input || prevVal.output !== val.output)) {
          conflictingUsage = true;
        } else {
          usage.set(key, val);
        }
      }
    });

    if (!res.complete) partial = true;
    const entry = sessionsById.get(id) || {
      id,
      runtime,
      source: sourceLabel(runtime),
      agent: sourceLabel(runtime),
      cwd: sawCwd,
      createdAtMs: minTs || fileInfo.mtimeMs,
      updatedAtMs: maxTs || fileInfo.mtimeMs,
      archived: false,
      playground: filePlayground,
      automated: fileAutomated,
      delegated: sawRecord && hasSidechainOnly && !hasNonSidechain,
      hasUser: null,
      totalTokens: null,
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      tokenBasis: null,
      tokenPartial: false,
      userInputs: null,
      userBasis: null,
      userPartial: false
    };
    if (!entry.cwd && sawCwd) entry.cwd = sawCwd;
    if (fileAutomated) entry.automated = true;
    if (filePlayground) entry.playground = true;
    if (sawRecord && hasSidechainOnly && !hasNonSidechain) entry.delegated = true;

    if (res.complete && !entry.automated && !entry.playground && !entry.delegated) {
      entry.userInputs = requests.size;
      entry.hasUser = requests.size > 0;
      entry.userBasis = '原生日志中 role=user 的去重请求，已排除元数据和压缩事件';
    } else if (entry.automated) {
      entry.hasUser = false;
      entry.userBasis = '自动化会话的 role=user 请求不计入人工投入';
    } else if (entry.playground) {
      entry.hasUser = null;
    }

    if (res.complete && usage.size > 0 && !missingUsageIdentity && !conflictingUsage) {
      const records = [...usage.values()];
      const sumField = k => records.every(r => validCount(r[k])) ? records.reduce((s, r) => s + r[k], 0) : null;
      const total = sumField('total');
      if (total !== null) {
        entry.totalTokens = total;
        entry.inputTokens = sumField('input');
        entry.outputTokens = sumField('output');
        entry.cachedInputTokens = sumField('cached');
        entry.tokenBasis = '原生日志已记录的供应商用量，按请求与步骤去重';
        entry.tokenPartial = true;
      }
    }
    sessionsById.set(id, entry);
  }

  const read = dbRead || jsonlFiles.length > 0;
  return { sessions: [...sessionsById.values()], read, partial };
}

// ---------- 3. Kimi Adapter ----------

function collectKimiHome(homeReal, { budget, maxRowsPerDb }) {
  const sessionsRoot = checkedSubdir(homeReal, path.join(homeReal, 'sessions'));
  if (!sessionsRoot) return { sessions: [], read: false, partial: false };
  const stateFiles = walkFilesBounded(sessionsRoot, 3, (_fp, name) => name === 'state.json', budget, maxRowsPerDb);
  const sessions = [];
  let partial = false;

  for (const sf of stateFiles) {
    if (budget.timedOut() || budget.bytes >= budget.maxBytes) { partial = true; break; }
    const state = safeReadJson(homeReal, sf.path, MAX_SMALL_JSON_BYTES, budget);
    if (!isPlainObject(state)) { partial = true; continue; }
    const sessionDir = path.dirname(sf.path);
    const dirId = path.basename(sessionDir);
    const id = typeof state.id === 'string' && state.id ? state.id : dirId;
    if (state.id && state.id !== dirId) continue;

    const cwd = canonicalCwd(state.cwd);
    const updatedAtMs = normalizeTimestampMs(state.updatedAt || state.createdAt || sf.mtimeMs);
    const createdAtMs = normalizeTimestampMs(state.createdAt || sf.mtimeMs);
    const archived = state.archived === true;

    const wirePath = path.join(sessionDir, 'agents', 'main', 'wire.jsonl');
    const contextPath = path.join(sessionDir, 'agents', 'main', 'context.jsonl');
    const directContextPath = path.join(sessionDir, 'context.jsonl');

    const requests = new Set();
    let sawPromptSchema = false;
    let fallbackUsers = 0;
    let modelRequests = 0;
    let missingCacheField = false;
    const usageRecords = [];
    let fileComplete = false;
    let fileChecked = false;

    if (checkedSubpath(homeReal, wirePath)) {
      fileChecked = true;
      const res = streamJsonlBounded(homeReal, wirePath, MAX_SINGLE_FILE_BYTES, budget, ev => {
        if (!isPlainObject(ev)) return;
        const type = ev.type;
        if (type === 'llm.request') modelRequests++;
        if (type === 'turn.prompt' || type === 'turn.steer') {
          if (isPlainObject(ev.origin)) sawPromptSchema = true;
          if (ev.origin?.kind === 'user') {
            if (type === 'turn.prompt' && ev.promptId) requests.add(String(ev.promptId));
            if (type === 'turn.steer' && Array.isArray(ev.promptIds)) {
              for (const pid of ev.promptIds) if (pid) requests.add(String(pid));
            }
          }
        } else if (type === 'agent.message.appended') {
          if (ev.message?.message?.role === 'user') fallbackUsers++;
        } else if (type === 'usage.record' && ev.usageScope === 'turn' && isPlainObject(ev.usage)) {
          const u = ev.usage;
          if (validCount(u.inputOther) && validCount(u.output)) {
            if (!validCount(u.inputCacheCreation) || !validCount(u.inputCacheRead)) missingCacheField = true;
            const input = u.inputOther +
              (validCount(u.inputCacheCreation) ? u.inputCacheCreation : 0) +
              (validCount(u.inputCacheRead) ? u.inputCacheRead : 0);
            usageRecords.push({
              input,
              output: u.output,
              total: input + u.output,
              cached: validCount(u.inputCacheRead) ? u.inputCacheRead : null
            });
          }
        }
      });
      fileComplete = res.complete;
      if (!res.complete) partial = true;
    }

    const ctxTarget = checkedSubpath(homeReal, contextPath) ? contextPath
      : (checkedSubpath(homeReal, directContextPath) ? directContextPath : null);
    if (ctxTarget && (!fileChecked || (!sawPromptSchema && fallbackUsers === 0 && usageRecords.length === 0))) {
      fileChecked = true;
      let ctxUsers = 0;
      const res = streamJsonlBounded(homeReal, ctxTarget, MAX_SINGLE_FILE_BYTES, budget, ev => {
        if (!isPlainObject(ev)) return;
        if (ev.role === 'user' && !ev.isMeta && extractBuddyUserText(ev.content)) {
          ctxUsers++;
        }
        const u = ev.usage || ev.token_usage;
        if (isPlainObject(u) && validCount(u.total_tokens || u.total)) {
          const total = validCount(u.total_tokens) ? u.total_tokens : u.total;
          usageRecords.push({
            input: countOrNull(u.input_tokens ?? u.input),
            output: countOrNull(u.output_tokens ?? u.output),
            total,
            cached: countOrNull(u.cached_tokens ?? u.cache_read_input_tokens)
          });
        }
      });
      if (res.complete) {
        fileComplete = true;
        fallbackUsers = Math.max(fallbackUsers, ctxUsers);
      } else {
        partial = true;
      }
    }

    let userInputs = null;
    let hasUser = null;
    let userBasis = null;
    if (fileComplete) {
      if (sawPromptSchema) {
        userInputs = requests.size;
        hasUser = requests.size > 0;
        userBasis = '原生日志中明确标记 user 来源的去重输入';
      } else if (fallbackUsers > 0) {
        userInputs = fallbackUsers;
        hasUser = true;
        userBasis = '原生日志中的用户消息';
      }
    }

    let totalTokens = null;
    let inputTokens = null;
    let outputTokens = null;
    let cachedInputTokens = null;
    let tokenBasis = null;
    let tokenPartial = false;
    if (fileComplete && usageRecords.length > 0) {
      const sumField = k => usageRecords.every(r => validCount(r[k])) ? usageRecords.reduce((s, r) => s + r[k], 0) : null;
      totalTokens = sumField('total');
      inputTokens = sumField('input');
      outputTokens = sumField('output');
      cachedInputTokens = sumField('cached');
      if (totalTokens !== null) {
        tokenBasis = '原生模型用量事件，含已记录的缓存读写输入';
        if (usageRecords.length < modelRequests || missingCacheField) tokenPartial = true;
      }
    }

    sessions.push({
      id,
      runtime: 'kimi',
      source: sourceLabel('kimi'),
      agent: sourceLabel('kimi'),
      cwd,
      createdAtMs,
      updatedAtMs,
      archived,
      delegated: false,
      automated: false,
      hasUser,
      totalTokens,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      tokenBasis,
      tokenPartial,
      userInputs,
      userBasis,
      userPartial: false
    });
  }

  return { sessions, read: stateFiles.length > 0 || fs.existsSync(sessionsRoot), partial };
}

// ---------- 4. Antigravity Adapter ----------

function collectAgyHome(homeReal, { maxRowsPerDb, snapshotRoot }) {
  const dbPath = path.join(homeReal, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return { sessions: [], read: false, partial: false };
  const handle = openSnapshot(homeReal, 'conversation_summaries.db', snapshotRoot);
  if (!handle) return { sessions: [], read: false, partial: true };
  let partial = false;
  const sessions = [];

  try {
    const cols = tableColumns(handle.db, 'conversation_summaries');
    if (!cols.has('conversation_id') || !cols.has('workspace_uris')) {
      return { sessions: [], read: false, partial: true };
    }
    const fields = [
      'conversation_id', 'title', 'last_modified_time', 'workspace_uris',
      'agent_name', 'last_user_input_time', 'parent_conversation_id', 'nesting_depth'
    ];
    const orderCol = cols.has('last_modified_time') ? 'last_modified_time DESC' : 'conversation_id';
    const rows = handle.db.prepare(
      `SELECT ${selectFieldsSql(cols, fields)} FROM conversation_summaries ORDER BY ${orderCol} LIMIT ?`
    ).all(maxRowsPerDb + 1);
    if (rows.length > maxRowsPerDb) partial = true;

    const ftsCols = tableColumns(handle.db, 'conversations_fts');
    const ftsSteps = new Map();
    if (ftsCols.has('conversation_id') && ftsCols.has('chunk_index') && ftsCols.has('user_step_byte_offsets')) {
      try {
        const ftsRows = handle.db.prepare(
          'SELECT conversation_id, chunk_index, CAST(user_step_byte_offsets AS TEXT) AS offsets FROM conversations_fts WHERE chunk_index >= 0'
        ).all();
        const perConv = new Map();
        for (const fr of ftsRows) {
          if (typeof fr.conversation_id !== 'string' || !fr.offsets) continue;
          let parsed;
          try { parsed = JSON.parse(fr.offsets); } catch { continue; }
          if (!Array.isArray(parsed) || !parsed.every(x => Array.isArray(x) && x.length === 2 && validCount(x[0]) && validCount(x[1]))) continue;
          if (!perConv.has(fr.conversation_id)) perConv.set(fr.conversation_id, new Map());
          perConv.get(fr.conversation_id).set(fr.chunk_index, parsed.length);
        }
        for (const [cid, chunkMap] of perConv.entries()) {
          const sum = [...chunkMap.values()].reduce((acc, n) => acc + n, 0);
          if (sum > 0) ftsSteps.set(cid, sum);
        }
      } catch {}
    }

    for (const r of rows.slice(0, maxRowsPerDb)) {
      if (typeof r.conversation_id !== 'string' || !r.conversation_id) continue;
      let cwd = null;
      if (typeof r.workspace_uris === 'string' && r.workspace_uris.trim()) {
        try {
          const uris = JSON.parse(r.workspace_uris);
          if (Array.isArray(uris)) {
            for (const uri of uris) {
              const canon = canonicalCwd(uri);
              if (canon) { cwd = canon; break; }
            }
          }
        } catch {}
      }
      const delegated = Boolean(r.parent_conversation_id) || (Number(r.nesting_depth) > 0);
      const updatedAtMs = normalizeTimestampMs(r.last_modified_time || r.last_user_input_time);
      const createdAtMs = normalizeTimestampMs(r.last_user_input_time || r.last_modified_time);
      const stepCount = ftsSteps.get(r.conversation_id) ?? null;
      const hasUser = stepCount !== null ? true : (r.last_user_input_time ? true : null);

      sessions.push({
        id: r.conversation_id,
        runtime: 'agy',
        source: sourceLabel('agy'),
        agent: sourceLabel('agy'),
        cwd,
        createdAtMs,
        updatedAtMs,
        archived: false,
        delegated,
        automated: false,
        hasUser,
        totalTokens: null,
        inputTokens: null,
        outputTokens: null,
        cachedInputTokens: null,
        tokenBasis: null,
        tokenPartial: false,
        userInputs: stepCount,
        userBasis: stepCount !== null ? '搜索索引已覆盖的用户步骤，仅为下限' : null,
        userPartial: stepCount !== null
      });
    }
    return { sessions, read: true, partial };
  } catch {
    return { sessions: [], read: false, partial: true };
  } finally {
    handle.close();
  }
}

// ---------- 5. Claude Adapter ----------

function isClaudeUserPrompt(rec) {
  if (rec.type !== 'user' || rec.isMeta || rec.isSidechain) return false;
  const content = rec.message?.content;
  if (typeof content === 'string') return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return content.some(part => {
    if (!part || typeof part !== 'object') return false;
    if (part.type === 'tool_result') return false;
    if (typeof part.text === 'string' && part.text.trim()) return true;
    return part.type === 'image' || part.type === 'document';
  });
}

function collectClaudeHome(homeReal, { budget, maxRowsPerDb }) {
  const projectsDir = checkedSubdir(homeReal, path.join(homeReal, 'projects'));
  if (!projectsDir) return { sessions: [], read: false, partial: false };
  const files = walkFilesBounded(projectsDir, 2, (_fp, name) => name.endsWith('.jsonl'), budget, maxRowsPerDb);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const sessions = [];
  let partial = false;

  for (const f of files) {
    if (budget.timedOut() || budget.bytes >= budget.maxBytes) { partial = true; break; }
    const fallbackId = path.basename(f.path, '.jsonl');
    let cwd = null;
    let sessionId = fallbackId;
    let minTs = 0;
    let maxTs = f.mtimeMs;
    const userUuids = new Set();
    const usageByMsgId = new Map();
    let sawSynthetic = false;
    let sawLine = 0;

    const res = streamJsonlBounded(homeReal, f.path, MAX_SINGLE_FILE_BYTES, budget, (rec, idx) => {
      if (!isPlainObject(rec)) return;
      sawLine++;
      if (!cwd && typeof rec.cwd === 'string' && path.isAbsolute(rec.cwd)) {
        cwd = canonicalCwd(rec.cwd);
      }
      if (typeof rec.sessionId === 'string' && rec.sessionId) sessionId = rec.sessionId;
      const ts = normalizeTimestampMs(rec.timestamp || rec.time);
      if (ts > maxTs) maxTs = ts;
      if (ts > 0 && (!minTs || ts < minTs)) minTs = ts;

      if (isClaudeUserPrompt(rec)) {
        const key = (typeof rec.uuid === 'string' && rec.uuid) ? rec.uuid
          : (typeof rec.id === 'string' && rec.id ? rec.id : `line:${idx}`);
        userUuids.add(key);
      }

      if (rec.isSynthetic === true || rec.message?.model === '<synthetic>' || rec.isApiErrorMessage === true) {
        sawSynthetic = true;
        return;
      }

      const u = rec.message?.usage || rec.usage;
      if (isPlainObject(u)) {
        const input = countOrNull(u.input_tokens) ?? 0;
        const output = countOrNull(u.output_tokens) ?? 0;
        const cacheRead = countOrNull(u.cache_read_input_tokens) ?? 0;
        const cacheCreation = countOrNull(u.cache_creation_input_tokens) ?? 0;
        const sum = input + output + cacheRead + cacheCreation;
        if (sum <= 0) {
          sawSynthetic = true;
          return;
        }
        const msgKey = (typeof rec.message?.id === 'string' && rec.message.id) ? rec.message.id
          : (typeof rec.uuid === 'string' && rec.uuid ? rec.uuid : `anon:${idx}`);
        usageByMsgId.set(msgKey, {
          total: sum,
          input: input + cacheRead + cacheCreation,
          output,
          cached: cacheRead
        });
      }
    });

    if (!res.complete) partial = true;
    const truncated = !res.complete;
    const hasUsage = usageByMsgId.size > 0;
    let totalTokens = null;
    let inputTokens = null;
    let outputTokens = null;
    let cachedInputTokens = null;
    let tokenBasis = null;
    if (hasUsage) {
      totalTokens = 0;
      inputTokens = 0;
      outputTokens = 0;
      cachedInputTokens = 0;
      for (const item of usageByMsgId.values()) {
        totalTokens += item.total;
        inputTokens += item.input;
        outputTokens += item.output;
        cachedInputTokens += item.cached;
      }
      tokenBasis = 'Claude 本机用量日志去重汇总（含缓存读写）';
    } else if (sawSynthetic) {
      tokenBasis = '助手记录均标为 synthetic，未取得模型用量回执';
    }

    const userInputs = (!truncated || userUuids.size > 0) ? userUuids.size : null;
    const hasUser = userUuids.size > 0 ? true : (truncated ? null : false);

    if (!sawLine && !res.read) continue;
    sessions.push({
      id: sessionId,
      runtime: 'claude',
      source: sourceLabel('claude'),
      agent: sourceLabel('claude'),
      cwd,
      createdAtMs: minTs || f.mtimeMs,
      updatedAtMs: maxTs || f.mtimeMs,
      archived: false,
      delegated: false,
      automated: false,
      hasUser,
      totalTokens,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      tokenBasis,
      tokenPartial: hasUsage && truncated,
      userInputs,
      userBasis: userInputs !== null ? '本机 user 行，按 UUID 去重，排除工具回传及旁路' : null,
      userPartial: userInputs !== null && truncated
    });
  }

  return { sessions, read: true, partial };
}

// ---------- 6. Gemini Adapter ----------

function collectGeminiHome(homeReal, { budget, maxRowsPerDb }) {
  const slugToRoot = new Map();
  const projectsJsonPath = path.join(homeReal, 'projects.json');
  if (fs.existsSync(projectsJsonPath)) {
    const pj = safeReadJson(homeReal, projectsJsonPath, 1024 * 1024, budget);
    if (isPlainObject(pj) && isPlainObject(pj.projects)) {
      for (const [rootPath, slug] of Object.entries(pj.projects)) {
        const canon = canonicalCwd(rootPath);
        if (canon && typeof slug === 'string' && slug) slugToRoot.set(slug, canon);
      }
    }
  }

  const tmpDir = checkedSubdir(homeReal, path.join(homeReal, 'tmp'));
  if (!tmpDir) return { sessions: [], read: false, partial: false };

  const chatFiles = walkFilesBounded(
    tmpDir,
    3,
    (fp, name) => /[/\\]chats[/\\]session-[^/\\]+\.jsonl?$/i.test(fp) && (name.endsWith('.json') || name.endsWith('.jsonl')),
    budget,
    maxRowsPerDb
  );
  chatFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const sessions = [];
  let partial = false;

  for (const cf of chatFiles) {
    if (budget.timedOut() || budget.bytes >= budget.maxBytes) { partial = true; break; }
    const slugDir = path.dirname(path.dirname(cf.path));
    const slug = path.basename(slugDir);
    let cwd = null;
    const prFile = path.join(slugDir, '.project_root');
    if (fs.existsSync(prFile)) {
      const pr = safeReadFileBounded(homeReal, prFile, 8192, budget);
      if (pr && pr.text) cwd = canonicalCwd(pr.text.trim());
    }
    if (!cwd && slugToRoot.has(slug)) cwd = slugToRoot.get(slug);

    let sessionId = path.basename(cf.path).replace(/\.jsonl?$/i, '');
    let userTurns = 0;
    let totalTokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens = 0;
    let sawTokens = false;
    let sawInput = true;
    let sawOutput = true;
    let sawCached = true;
    let createdAtMs = cf.mtimeMs;
    let updatedAtMs = cf.mtimeMs;
    let complete = true;

    const processTokenObj = t => {
      if (!isPlainObject(t)) return;
      const tot = validCount(t.total) ? t.total
        : (validCount(t.input) || validCount(t.output))
          ? ((t.input || 0) + (t.output || 0) + (t.cached || 0) + (t.thoughts || 0))
          : null;
      if (tot === null) return;
      sawTokens = true;
      totalTokens += tot;
      if (validCount(t.input)) inputTokens += t.input; else sawInput = false;
      if (validCount(t.output)) outputTokens += t.output; else sawOutput = false;
      if (validCount(t.cached)) cachedInputTokens += t.cached; else sawCached = false;
    };

    if (cf.path.endsWith('.json')) {
      const doc = safeReadJson(homeReal, cf.path, MAX_STATE_JSON_BYTES, budget);
      if (!isPlainObject(doc)) { partial = true; continue; }
      if (typeof doc.sessionId === 'string' && doc.sessionId) sessionId = doc.sessionId;
      createdAtMs = normalizeTimestampMs(doc.startTime) || cf.mtimeMs;
      updatedAtMs = normalizeTimestampMs(doc.lastUpdated) || cf.mtimeMs;
      for (const m of Array.isArray(doc.messages) ? doc.messages : []) {
        if (!isPlainObject(m)) continue;
        if (m.type === 'user') userTurns++;
        processTokenObj(m.tokens);
      }
    } else {
      const res = streamJsonlBounded(homeReal, cf.path, MAX_SINGLE_FILE_BYTES, budget, ev => {
        if (!isPlainObject(ev)) return;
        if (typeof ev.sessionId === 'string' && ev.sessionId) sessionId = ev.sessionId;
        if (ev.startTime) createdAtMs = normalizeTimestampMs(ev.startTime) || createdAtMs;
        if (ev.$set?.lastUpdated) updatedAtMs = normalizeTimestampMs(ev.$set.lastUpdated) || updatedAtMs;
        const ts = normalizeTimestampMs(ev.timestamp || ev.time || ev.lastUpdated);
        if (ts > updatedAtMs) updatedAtMs = ts;
        if (ev.type === 'user') userTurns++;
        processTokenObj(ev.tokens);
      });
      complete = res.complete;
      if (!complete) partial = true;
    }

    sessions.push({
      id: sessionId,
      runtime: 'gemini',
      source: sourceLabel('gemini'),
      agent: sourceLabel('gemini'),
      cwd,
      createdAtMs,
      updatedAtMs,
      archived: false,
      delegated: false,
      automated: false,
      hasUser: complete ? userTurns > 0 : (userTurns > 0 ? true : null),
      totalTokens: sawTokens ? totalTokens : null,
      inputTokens: sawTokens && sawInput ? inputTokens : null,
      outputTokens: sawTokens && sawOutput ? outputTokens : null,
      cachedInputTokens: sawTokens && sawCached ? cachedInputTokens : null,
      tokenBasis: sawTokens ? 'Gemini CLI 原生日志中的模型消息用量总数' : null,
      tokenPartial: sawTokens && !complete,
      userInputs: complete ? userTurns : (userTurns > 0 ? userTurns : null),
      userBasis: complete || userTurns > 0 ? 'Gemini CLI 原生日志中的用户消息' : null,
      userPartial: !complete && userTurns > 0
    });
  }

  return { sessions, read: true, partial };
}

// ---------- 7. ZCode & OpenCode Adapter ----------

function collectOpenCodeOrZCodeHome(homeReal, runtime, { maxRowsPerDb, snapshotRoot }) {
  const relDb = runtime === 'zcode' ? path.join('cli', 'db', 'db.sqlite') : 'opencode.db';
  const dbDir = path.dirname(path.join(homeReal, relDb));
  const dbName = path.basename(relDb);
  const validDbDir = checkedSubdir(homeReal, dbDir);
  if (!validDbDir || !fs.existsSync(path.join(validDbDir, dbName))) {
    return { sessions: [], read: false, partial: false };
  }
  const handle = openSnapshot(validDbDir, dbName, snapshotRoot);
  if (!handle) return { sessions: [], read: false, partial: true };

  let partial = false;
  const sessionsById = new Map();

  try {
    const db = handle.db;
    const userCountMap = new Map(); // sessionId -> Set<msgId>
    let hasMessageTable = false;

    const msgCols = tableColumns(db, 'message');
    if (msgCols.has('id') && msgCols.has('session_id') && msgCols.has('data')) {
      hasMessageTable = true;
      const inputCols = tableColumns(db, 'session_input');
      const hasBgFilter = runtime === 'zcode' && inputCols.has('session_id') && inputCols.has('promoted_message_id') && inputCols.has('kind');
      const sql = hasBgFilter
        ? `SELECT m.id, m.session_id FROM message AS m
           WHERE json_valid(m.data) AND json_extract(m.data, '$.role') = 'user'
             AND NOT EXISTS (SELECT 1 FROM session_input AS i WHERE i.session_id = m.session_id AND i.promoted_message_id = m.id AND i.kind = 'backgroundNotification')`
        : `SELECT id, session_id FROM message WHERE json_valid(data) AND json_extract(data, '$.role') = 'user'`;
      for (const r of db.prepare(sql).all()) {
        if (typeof r.session_id !== 'string' || typeof r.id !== 'string') continue;
        if (!userCountMap.has(r.session_id)) userCountMap.set(r.session_id, new Set());
        userCountMap.get(r.session_id).add(r.id);
      }
    }

    const smCols = tableColumns(db, 'session_message');
    if (smCols.has('id') && smCols.has('session_id') && (smCols.has('type') || smCols.has('data'))) {
      hasMessageTable = true;
      const roleExpr = smCols.has('type') ? "type = 'user'"
        : "json_valid(data) AND json_extract(data, '$.role') = 'user'";
      for (const r of db.prepare(`SELECT id, session_id FROM session_message WHERE ${roleExpr}`).all()) {
        if (typeof r.session_id !== 'string' || typeof r.id !== 'string') continue;
        if (!userCountMap.has(r.session_id)) userCountMap.set(r.session_id, new Set());
        userCountMap.get(r.session_id).add(r.id);
      }
    }

    const modelUsageBySession = new Map();
    const muCols = tableColumns(db, 'model_usage');
    if (muCols.has('session_id') && (muCols.has('provider_total_tokens') || muCols.has('computed_total_tokens'))) {
      const totalCol = muCols.has('provider_total_tokens') ? 'provider_total_tokens' : 'computed_total_tokens';
      const rows = db.prepare(`
        SELECT session_id AS id,
               SUM(${totalCol}) AS total,
               SUM(${muCols.has('input_tokens') ? 'input_tokens' : 'NULL'}) FILTER (WHERE ${totalCol} IS NOT NULL) AS input,
               SUM(${muCols.has('output_tokens') ? 'output_tokens' : 'NULL'}) FILTER (WHERE ${totalCol} IS NOT NULL) AS output,
               SUM(${muCols.has('cache_read_input_tokens') ? 'cache_read_input_tokens' : 'NULL'}) FILTER (WHERE ${totalCol} IS NOT NULL) AS cached,
               COUNT(*) AS requests,
               COUNT(${totalCol}) AS measured
        FROM model_usage
        GROUP BY session_id
      `).all();
      for (const r of rows) {
        if (typeof r.id === 'string' && r.measured > 0 && validCount(r.total)) {
          modelUsageBySession.set(r.id, {
            total: r.total,
            input: countOrNull(r.input),
            output: countOrNull(r.output),
            cached: countOrNull(r.cached),
            partial: r.measured < r.requests
          });
        }
      }
    }

    const candidateTables = runtime === 'opencode' ? ['session_v2', 'session'] : ['session'];
    for (const table of candidateTables) {
      const cols = tableColumns(db, table);
      if (!cols.has('id')) continue;
      const fields = [
        'id', 'directory', 'path', 'parent_id', 'task_type',
        'time_created', 'time_updated', 'time_archived', 'time_deleted',
        'tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write'
      ];
      const orderCol = cols.has('time_updated') ? 'time_updated DESC, id' : 'id';
      const rows = db.prepare(
        `SELECT ${selectFieldsSql(cols, fields)} FROM ${table} ORDER BY ${orderCol} LIMIT ?`
      ).all(maxRowsPerDb + 1);
      if (rows.length > maxRowsPerDb) partial = true;

      for (const r of rows.slice(0, maxRowsPerDb)) {
        if (typeof r.id !== 'string' || !r.id) continue;
        if (r.time_deleted) continue;
        if (sessionsById.has(r.id)) continue;

        const cwd = canonicalCwd(r.directory || r.path);
        const delegated = Boolean(r.parent_id) || r.task_type === 'subagent';
        const archived = Boolean(r.time_archived);
        const createdAtMs = normalizeTimestampMs(r.time_created);
        const updatedAtMs = normalizeTimestampMs(r.time_updated || r.time_created);

        const userInputs = hasMessageTable ? (userCountMap.get(r.id)?.size || 0) : null;
        const hasUser = userInputs !== null ? userInputs > 0 : null;
        const userBasis = hasMessageTable
          ? (runtime === 'zcode' ? '原生用户角色消息，已排除可识别的后台通知' : '原生数据库中的去重用户消息 ID')
          : null;

        let totalTokens = null;
        let inputTokens = null;
        let outputTokens = null;
        let cachedInputTokens = null;
        let tokenBasis = null;
        let tokenPartial = false;

        const mu = modelUsageBySession.get(r.id);
        if (mu) {
          totalTokens = mu.total;
          inputTokens = mu.input;
          outputTokens = mu.output;
          cachedInputTokens = mu.cached;
          tokenBasis = '模型请求的供应商原始 Token 总量';
          tokenPartial = mu.partial;
        } else {
          const ti = countOrNull(r.tokens_input);
          const to = countOrNull(r.tokens_output);
          const tr = countOrNull(r.tokens_reasoning) ?? 0;
          const tcr = countOrNull(r.tokens_cache_read) ?? 0;
          const tcw = countOrNull(r.tokens_cache_write) ?? 0;
          if (ti !== null && to !== null && (ti + to + tr + tcr + tcw > 0)) {
            totalTokens = ti + to + tr + tcr + tcw;
            inputTokens = ti;
            outputTokens = to;
            cachedInputTokens = countOrNull(r.tokens_cache_read);
            tokenBasis = '原生会话输入、输出、推理与缓存计数之和';
          }
        }

        sessionsById.set(r.id, {
          id: r.id,
          runtime,
          source: sourceLabel(runtime),
          agent: sourceLabel(runtime),
          cwd,
          createdAtMs,
          updatedAtMs,
          archived,
          delegated,
          automated: false,
          hasUser,
          totalTokens,
          inputTokens,
          outputTokens,
          cachedInputTokens,
          tokenBasis,
          tokenPartial,
          userInputs,
          userBasis,
          userPartial: false
        });
      }
    }
    return { sessions: [...sessionsById.values()], read: true, partial };
  } catch {
    return { sessions: [], read: false, partial: true };
  } finally {
    handle.close();
  }
}

// ---------- 8. Grok Adapter ----------

function grokRawText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(c => c && !c.synthetic && !c.ignored && ['text', 'input_text', 'output_text'].includes(c.type) && typeof c.text === 'string')
    .map(c => c.text)
    .join('\n');
}

function collectGrokHome(homeReal, { budget, maxRowsPerDb }) {
  const sessionsRoot = checkedSubdir(homeReal, path.join(homeReal, 'sessions'));
  if (!sessionsRoot) return { sessions: [], read: false, partial: false };
  const summaryFiles = walkFilesBounded(sessionsRoot, 3, (_fp, name) => name === 'summary.json', budget, maxRowsPerDb);
  const sessions = [];
  let partial = false;

  for (const sf of summaryFiles) {
    if (budget.timedOut() || budget.bytes >= budget.maxBytes) { partial = true; break; }
    const summary = safeReadJson(homeReal, sf.path, 1024 * 1024, budget);
    if (!isPlainObject(summary)) { partial = true; continue; }
    const sessionDir = path.dirname(sf.path);
    const dirId = path.basename(sessionDir);
    const id = typeof summary.info?.id === 'string' && summary.info.id ? summary.info.id : dirId;
    if (summary.info?.id && summary.info.id !== dirId) continue;

    const cwd = canonicalCwd(summary.info?.cwd || summary.cwd);
    const createdAtMs = normalizeTimestampMs(summary.created_at) || sf.mtimeMs;
    const updatedAtMs = normalizeTimestampMs(summary.updated_at || summary.last_active_at || summary.created_at) || sf.mtimeMs;
    const archived = summary.archived === true;

    let userInputs = null;
    let hasUser = null;
    let userBasis = null;
    let totalTokens = null;
    let tokenBasis = null;
    const chatFile = path.join(sessionDir, 'chat_history.jsonl');
    if (checkedSubpath(homeReal, chatFile)) {
      const users = new Set();
      let eventNum = 0;
      let tokenSum = 0;
      let sawTokens = false;
      const res = streamJsonlBounded(homeReal, chatFile, MAX_SINGLE_FILE_BYTES, budget, ev => {
        if (!isPlainObject(ev)) return;
        if (ev.type === 'user' && !ev.synthetic_reason && ev.synthetic !== true && ev.isMeta !== true) {
          const text = grokRawText(ev.content);
          const hasNonEmpty = text.trim().length > 0 || Array.isArray(ev.content);
          const isPreamble = ev.prompt_index === undefined &&
            /^\s*<user_info>[\s\S]*?<\/user_info>(?:\s*<rules>[\s\S]*?<\/rules>)?\s*$/.test(text);
          if (hasNonEmpty && !isPreamble) {
            const uid = ev.id || ev.uuid || (validCount(ev.prompt_index) ? `index:${ev.prompt_index}` : `event:${eventNum++}`);
            users.add(uid);
          }
        }
        const u = ev.usage || ev.token_usage;
        if (isPlainObject(u) && validCount(u.total_tokens || u.total)) {
          sawTokens = true;
          tokenSum += validCount(u.total_tokens) ? u.total_tokens : u.total;
        }
      });
      if (res.complete) {
        userInputs = users.size;
        hasUser = users.size > 0;
        userBasis = '原生日志的用户输入，排除自动插入的规则和上下文';
        if (sawTokens) {
          totalTokens = tokenSum;
          tokenBasis = 'Grok 原生对话记录用量';
        }
      } else {
        partial = true;
      }
    }

    sessions.push({
      id,
      runtime: 'grok',
      source: sourceLabel('grok'),
      agent: sourceLabel('grok'),
      cwd,
      createdAtMs,
      updatedAtMs,
      archived,
      delegated: false,
      automated: false,
      hasUser,
      totalTokens,
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      tokenBasis,
      tokenPartial: false,
      userInputs,
      userBasis,
      userPartial: false
    });
  }

  return { sessions, read: true, partial };
}

// ---------- 9. Pi & Hermes Adapters ----------

function collectPiHome(homeReal, { budget, maxRowsPerDb }) {
  let sessionsRoot = checkedSubdir(homeReal, path.join(homeReal, 'sessions'));
  if (!sessionsRoot) sessionsRoot = checkedSubdir(homeReal, path.join(homeReal, 'agent', 'sessions'));
  if (!sessionsRoot) return { sessions: [], read: false, partial: false };

  const files = walkFilesBounded(sessionsRoot, 3, (_fp, name) => name.endsWith('.jsonl'), budget, maxRowsPerDb);
  const sessions = [];
  let partial = false;

  for (const f of files) {
    if (budget.timedOut() || budget.bytes >= budget.maxBytes) { partial = true; break; }
    let sessionId = path.basename(f.path, '.jsonl');
    let cwd = null;
    let createdAtMs = f.mtimeMs;
    let updatedAtMs = f.mtimeMs;
    const records = [];
    const tree = new Map();
    let tip = null;

    const res = streamJsonlBounded(homeReal, f.path, MAX_SINGLE_FILE_BYTES, budget, ev => {
      if (!isPlainObject(ev)) return;
      if (ev.type === 'session') {
        if (typeof ev.id === 'string' && ev.id) sessionId = ev.id;
        if (typeof ev.cwd === 'string') cwd = canonicalCwd(ev.cwd);
        if (ev.timestamp) createdAtMs = normalizeTimestampMs(ev.timestamp) || createdAtMs;
        return;
      }
      if (typeof ev.id === 'string') {
        tree.set(ev.id, ev);
        tip = ev.id;
      }
      records.push(ev);
      const ts = normalizeTimestampMs(ev.timestamp || ev.time);
      if (ts > updatedAtMs) updatedAtMs = ts;
    });
    if (!res.complete) partial = true;

    let activeIds = null;
    if (tip && tree.size > 0) {
      activeIds = new Set();
      let cur = tip;
      while (cur) {
        if (activeIds.has(cur)) break;
        activeIds.add(cur);
        const node = tree.get(cur);
        cur = node ? node.parentId : null;
      }
    }

    const userIds = new Set();
    let totalTokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens = 0;
    let sawUsage = false;
    let sawInput = true;
    let sawOutput = true;
    let sawCached = true;
    const seenUsageIds = new Set();

    for (let i = 0; i < records.length; i++) {
      const ev = records[i];
      if (activeIds && typeof ev.id === 'string' && !activeIds.has(ev.id)) continue;
      if (ev.type === 'message' && isPlainObject(ev.message)) {
        if (ev.message.role === 'user') {
          userIds.add(typeof ev.id === 'string' && ev.id ? ev.id : `u:${i}`);
        }
        const u = ev.message.usage || ev.usage;
        const uKey = typeof ev.id === 'string' ? ev.id : `m:${i}`;
        if (isPlainObject(u) && !seenUsageIds.has(uKey)) {
          const tot = countOrNull(u.totalTokens ?? u.total_tokens);
          const inp = countOrNull(u.input ?? u.input_tokens);
          const out = countOrNull(u.output ?? u.output_tokens);
          const cac = countOrNull(u.cacheRead ?? u.cache_read_input_tokens) ?? 0;
          const caw = countOrNull(u.cacheWrite ?? u.cache_creation_input_tokens) ?? 0;
          const computed = tot ?? ((inp !== null && out !== null) ? inp + out + cac + caw : null);
          if (computed !== null) {
            seenUsageIds.add(uKey);
            sawUsage = true;
            totalTokens += computed;
            if (inp !== null) inputTokens += inp + cac + caw; else sawInput = false;
            if (out !== null) outputTokens += out; else sawOutput = false;
            if (validCount(u.cacheRead ?? u.cache_read_input_tokens)) cachedInputTokens += cac; else sawCached = false;
          }
        }
      }
    }

    sessions.push({
      id: sessionId,
      runtime: 'pi',
      source: sourceLabel('pi'),
      agent: sourceLabel('pi'),
      cwd,
      createdAtMs,
      updatedAtMs,
      archived: false,
      delegated: false,
      automated: false,
      hasUser: res.complete ? userIds.size > 0 : (userIds.size > 0 ? true : null),
      totalTokens: sawUsage ? totalTokens : null,
      inputTokens: sawUsage && sawInput ? inputTokens : null,
      outputTokens: sawUsage && sawOutput ? outputTokens : null,
      cachedInputTokens: sawUsage && sawCached ? cachedInputTokens : null,
      tokenBasis: sawUsage ? 'Pi 落盘 usage 的 totalTokens，输入含缓存读写' : null,
      tokenPartial: sawUsage && !res.complete,
      userInputs: res.complete ? userIds.size : (userIds.size > 0 ? userIds.size : null),
      userBasis: res.complete || userIds.size > 0 ? '本机 user 消息，以落盘标识去重，排除可识别的 fork 继承条目' : null,
      userPartial: !res.complete && userIds.size > 0
    });
  }

  return { sessions, read: true, partial };
}

function collectHermesHome(homeReal, { maxRowsPerDb, snapshotRoot }) {
  const dbPath = path.join(homeReal, 'state.db');
  if (!fs.existsSync(dbPath)) return { sessions: [], read: false, partial: false };
  const handle = openSnapshot(homeReal, 'state.db', snapshotRoot);
  if (!handle) return { sessions: [], read: false, partial: true };
  let partial = false;
  const sessions = [];

  try {
    const db = handle.db;
    const sCols = tableColumns(db, 'sessions');
    if (!sCols.has('id')) return { sessions: [], read: false, partial: true };
    const mCols = tableColumns(db, 'messages');
    const userCounts = new Map();
    const hasMessages = mCols.has('session_id') && mCols.has('role');
    if (hasMessages) {
      const activeClause = mCols.has('active') ? ' AND COALESCE(active, 1) = 1' : '';
      for (const r of db.prepare(`SELECT session_id, COUNT(*) AS n FROM messages WHERE role='user'${activeClause} GROUP BY session_id`).all()) {
        if (typeof r.session_id === 'string') userCounts.set(r.session_id, Number(r.n) || 0);
      }
    }
    const fields = [
      'id', 'cwd', 'started_at', 'ended_at', 'archived', 'parent_session_id',
      'api_call_count', 'input_tokens', 'output_tokens', 'cache_read_tokens'
    ];
    const orderCol = sCols.has('started_at') ? 'started_at DESC, id' : 'id';
    const rows = db.prepare(`SELECT ${selectFieldsSql(sCols, fields)} FROM sessions ORDER BY ${orderCol} LIMIT ?`).all(maxRowsPerDb + 1);
    if (rows.length > maxRowsPerDb) partial = true;

    for (const r of rows.slice(0, maxRowsPerDb)) {
      if (typeof r.id !== 'string' || !r.id) continue;
      const delegated = Boolean(r.parent_session_id);
      const userInputs = hasMessages ? (userCounts.get(r.id) || 0) : null;
      const hasUser = userInputs !== null ? userInputs > 0 : null;
      const inp = countOrNull(r.input_tokens);
      const out = countOrNull(r.output_tokens);
      const calls = countOrNull(r.api_call_count) ?? 0;
      const hasTok = inp !== null && out !== null && (inp + out > 0 || calls > 0);
      const createdAtMs = normalizeTimestampMs(r.started_at);
      const updatedAtMs = normalizeTimestampMs(r.ended_at || r.started_at);

      sessions.push({
        id: r.id,
        runtime: 'hermes',
        source: sourceLabel('hermes'),
        agent: sourceLabel('hermes'),
        cwd: canonicalCwd(r.cwd),
        createdAtMs,
        updatedAtMs,
        archived: sCols.has('archived') ? Boolean(r.archived) : false,
        delegated,
        automated: false,
        hasUser,
        totalTokens: hasTok ? inp + out : null,
        inputTokens: hasTok ? inp : null,
        outputTokens: hasTok ? out : null,
        cachedInputTokens: hasTok ? countOrNull(r.cache_read_tokens) : null,
        tokenBasis: hasTok ? '原生会话输入与输出 Token 之和' : null,
        tokenPartial: false,
        userInputs,
        userBasis: hasMessages ? '未撤销的原生用户角色消息' : null,
        userPartial: false
      });
    }
    return { sessions, read: true, partial };
  } catch {
    return { sessions: [], read: false, partial: true };
  } finally {
    handle.close();
  }
}

// ---------- 10. T3 Import / Native Matcher ----------

function resolveT3DbDir(t3Home) {
  if (!t3Home) return null;
  const rawPath = typeof t3Home === 'string' ? t3Home : t3Home.path;
  const dirReal = safeAuthorizedAgentHomeDir(rawPath);
  if (!dirReal) return null;
  if (fs.existsSync(path.join(dirReal, 'statev2.sqlite'))) return dirReal;
  const sub = checkedSubdir(dirReal, path.join(dirReal, 'userdata'));
  if (sub && fs.existsSync(path.join(sub, 'statev2.sqlite'))) return sub;
  return null;
}

function emptyT3Stats() {
  return {
    t3Count: null,
    t3Imported: null,
    t3Native: null,
    t3Zero: null,
    t3MatchedId: null,
    t3Main: null,
    t3Exec: null,
    t3Delegated: null,
    t3Stages: null,
    t3InCandidates: null,
    t3ScopeExcluded: null
  };
}

function readT3Ledger(t3Home, {
  projectIndex,
  codexById,
  codexMeasured,
  claudeMeasured,
  piMeasured,
  exactByFolderRuntime,
  maxRowsPerDb,
  snapshotRoot
}) {
  const dbDir = resolveT3DbDir(t3Home);
  if (!dbDir) {
    return { t3Rows: null, t3Status: 'unavailable', t3Stats: emptyT3Stats(), nativeSessions: [], importedByProject: new Map() };
  }
  const handle = openSnapshot(dbDir, 'statev2.sqlite', snapshotRoot);
  if (!handle) {
    return { t3Rows: null, t3Status: 'error', t3Stats: emptyT3Stats(), nativeSessions: [], importedByProject: new Map() };
  }

  try {
    const db = handle.db;
    const projCols = tableColumns(db, 'projection_projects');
    const threadCols = tableColumns(db, 'orchestration_v2_projection_threads');
    if (!projCols.has('project_id') || !projCols.has('workspace_root') || !threadCols.has('thread_id') || !threadCols.has('project_id')) {
      return { t3Rows: null, t3Status: 'error', t3Stats: emptyT3Stats(), nativeSessions: [], importedByProject: new Map() };
    }

    const projFilters = ['deleted_at', 'archived_at'].filter(c => projCols.has(c)).map(c => `${c} IS NULL`);
    const projWhere = projFilters.length ? ` WHERE ${projFilters.join(' AND ')}` : '';
    const t3Projects = db.prepare(
      `SELECT ${selectFieldsSql(projCols, ['project_id', 'title', 'workspace_root'])} FROM projection_projects${projWhere} ORDER BY project_id LIMIT ?`
    ).all(maxRowsPerDb + 1);

    let msgTable = 'orchestration_v2_projection_messages';
    let msgCols = tableColumns(db, msgTable);
    if (!msgCols.has('thread_id') || !msgCols.has('role')) {
      msgTable = 'projection_thread_messages';
      msgCols = tableColumns(db, msgTable);
    }
    const userKnown = msgCols.has('thread_id') && msgCols.has('role');
    const userCountByThread = new Map();
    if (userKnown) {
      const msgIdCol = msgCols.has('message_id') ? 'COUNT(DISTINCT message_id)' : 'COUNT(*)';
      for (const mr of db.prepare(`SELECT thread_id, ${msgIdCol} AS cnt FROM ${msgTable} WHERE role = 'user' GROUP BY thread_id`).all()) {
        if (typeof mr.thread_id === 'string') userCountByThread.set(mr.thread_id, Number(mr.cnt) || 0);
      }
    }

    const threadWhere = threadCols.has('deleted_at') ? ' WHERE deleted_at IS NULL' : '';
    const t3Threads = db.prepare(
      `SELECT ${selectFieldsSql(threadCols, ['thread_id', 'project_id', 'created_at', 'updated_at', 'archived_at', 'default_provider'])}
       FROM orchestration_v2_projection_threads${threadWhere} ORDER BY project_id, thread_id LIMIT ?`
    ).all(maxRowsPerDb + 1);

    const truncated = t3Projects.length > maxRowsPerDb || t3Threads.length > maxRowsPerDb;
    const threadsByProj = new Map();
    for (const t of t3Threads.slice(0, maxRowsPerDb)) {
      if (!t.project_id) continue;
      if (!threadsByProj.has(t.project_id)) threadsByProj.set(t.project_id, []);
      threadsByProj.get(t.project_id).push(t);
    }

    const t3Rows = [];
    const nativeSessions = [];
    const importedByProject = new Map();
    let t3ScopeExcluded = 0;

    for (const p of t3Projects.slice(0, maxRowsPerDb)) {
      const folder = canonicalCwd(p.workspace_root);
      if (!folder || !projectIndex.inApprovedScope(folder)) {
        t3ScopeExcluded++;
        continue;
      }
      const exactPid = projectIndex.exactCheckoutToProject.get(folder) || null;
      const linkedPid = projectIndex.matchProject(folder);
      const linkedProj = linkedPid ? projectIndex.projectById.get(linkedPid) : null;
      const stage = exactPid ? '精确命中候选目录'
        : (linkedPid ? '归入父工程'
          : (!isUsefulProjectPath(folder) ? '目录保护排除' : '本轮发现索引未覆盖'));

      const byKind = { user: 0, legacy: 0, exec: 0, delegated: 0 };
      let imported = 0;
      let native = 0;
      let active = 0;
      let matchedIds = 0;

      for (const t of threadsByProj.get(p.project_id) || []) {
        const tid = t.thread_id;
        if (typeof tid !== 'string' || !tid) continue;
        if (threadCols.has('archived_at') && !t.archived_at) active++;

        if (tid.startsWith('import:')) {
          imported++;
          const hit = UUID_SUFFIX_RE.exec(tid);
          const codexSession = hit ? codexById.get(hit[1]) : null;
          if (codexSession) {
            matchedIds++;
            if (codexSession.kind in byKind) byKind[codexSession.kind]++;
          }
          continue;
        }

        native++;
        const userCnt = userKnown ? (userCountByThread.get(tid) || 0) : null;
        const hasUser = userKnown ? userCnt > 0 : null;
        const updatedAtMs = normalizeTimestampMs(t.updated_at || t.created_at);
        const createdAtMs = normalizeTimestampMs(t.created_at || t.updated_at);
        const provider = typeof t.default_provider === 'string' ? t.default_provider : null;
        nativeSessions.push({
          id: tid,
          runtime: 't3',
          source: 'T3 Code',
          agent: provider === 'codex' ? 'Codex' : 'T3 Code',
          cwd: folder,
          createdAtMs,
          updatedAtMs,
          archived: threadCols.has('archived_at') ? Boolean(t.archived_at) : null,
          delegated: false,
          automated: false,
          hasUser,
          provider,
          totalTokens: null,
          inputTokens: null,
          outputTokens: null,
          cachedInputTokens: null,
          tokenBasis: null,
          tokenPartial: false,
          userInputs: userKnown ? userCnt : null,
          userBasis: userKnown ? 'T3 原生线程的用户消息 ID 去重' : null,
          userPartial: false,
          ...(provider === 'codex' ? {
            codexAccount: 'T3 内的 Codex 账号未核实',
            codexAccountBasis: 'T3 仅记录 Codex 为执行来源。'
          } : {})
        });
      }

      if (linkedPid && imported > 0) {
        importedByProject.set(linkedPid, (importedByProject.get(linkedPid) || 0) + imported);
      }

      const folderRuntimes = exactByFolderRuntime.get(folder) || new Map();
      const exactSourceCounts = [...folderRuntimes.entries()]
        .filter(([, cnt]) => cnt > 0)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([name, total]) => ({ name, total }));

      const linkedFolder = linkedProj ? (linkedProj.canonicalPath || linkedProj.path || linkedProj.folder || null) : null;
      t3Rows.push({
        name: (typeof p.title === 'string' && p.title.trim()) || linkedProj?.name || path.basename(folder),
        folder,
        linkedFolder,
        linkedProjectId: linkedPid,
        linked: linkedPid !== null,
        stage,
        imported,
        native,
        active: threadCols.has('archived_at') ? active : null,
        codexSameId: (codexMeasured || !imported) ? matchedIds : null,
        codexExact: codexMeasured ? (folderRuntimes.get('Codex') || 0) : null,
        claudeExact: claudeMeasured ? (folderRuntimes.get('Claude Code') || 0) : null,
        piExact: piMeasured ? (folderRuntimes.get('Pi') || 0) : null,
        main: (codexMeasured || !imported) ? (byKind.user + byKind.legacy) : null,
        exec: (codexMeasured || !imported) ? byKind.exec : null,
        delegated: (codexMeasured || !imported) ? byKind.delegated : null,
        gitStatus: linkedProj?.gitStatus || (linkedProj?.git ? '有 Git 仓库' : '待采集'),
        exactSourceCounts
      });
    }

    t3Rows.sort((a, b) => ((b.imported || 0) - (a.imported || 0)) || a.folder.toLowerCase().localeCompare(b.folder.toLowerCase()));

    const t3Status = (truncated || !userKnown) ? 'partial' : 'verified';
    const sumField = fn => {
      const vals = t3Rows.map(fn).filter(v => validCount(v));
      return vals.length ? vals.reduce((s, v) => s + v, 0) : (t3Rows.length === 0 ? 0 : null);
    };
    const t3Stages = {};
    for (const r of t3Rows) t3Stages[r.stage] = (t3Stages[r.stage] || 0) + 1;

    const t3Stats = {
      t3Count: t3Rows.length,
      t3Imported: sumField(r => r.imported),
      t3Native: sumField(r => r.native),
      t3Zero: t3Rows.filter(r => r.native === 0 && r.imported === 0).length,
      t3MatchedId: sumField(r => r.codexSameId),
      t3Main: sumField(r => r.main),
      t3Exec: sumField(r => r.exec),
      t3Delegated: sumField(r => r.delegated),
      t3Stages,
      t3InCandidates: sumField(r => r.linkedProjectId !== null ? r.imported : null) ?? 0,
      t3ScopeExcluded
    };

    return { t3Rows, t3Status, t3Stats, nativeSessions, importedByProject };
  } catch {
    return { t3Rows: null, t3Status: 'error', t3Stats: emptyT3Stats(), nativeSessions: [], importedByProject: new Map() };
  } finally {
    handle.close();
  }
}

// ---------- 11. Agent Home Health ----------

function measureTree(rootReal, deadlineMs, maxEntries = MAX_HEALTH_ENTRIES) {
  if (!safeOwnedDir(rootReal)) return null;
  const queue = [rootReal];
  const visited = new Set();
  let homeBytes = 0;
  let sessionStoreBytes = 0;
  let homeFiles = 0;
  let complete = true;

  for (let i = 0; i < queue.length && visited.size < maxEntries && Date.now() < deadlineMs; i++) {
    const dir = queue[i];
    if (visited.has(dir)) continue;
    let dirSt;
    try {
      dirSt = fs.lstatSync(dir);
      if (!dirSt.isDirectory() || dirSt.isSymbolicLink() || !ownerMatches(dirSt)) continue;
    } catch {
      complete = false;
      continue;
    }
    visited.add(dir);

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      complete = false;
      continue;
    }

    for (const entry of entries) {
      if (Date.now() >= deadlineMs || visited.size >= maxEntries) {
        complete = false;
        break;
      }
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        queue.push(full);
      } else if (entry.isFile()) {
        try {
          const st = fs.lstatSync(full);
          if (!st.isFile() || st.isSymbolicLink() || !ownerMatches(st)) continue;
          const size = Number(st.size) || 0;
          homeBytes += size;
          if (/\.(?:sqlite3?|db)$/i.test(entry.name) || entry.name.startsWith('thread_history')) {
            sessionStoreBytes += size;
          }
          homeFiles++;
        } catch {
          complete = false;
        }
      }
    }
  }
  if (visited.size >= maxEntries || Date.now() >= deadlineMs) complete = false;
  return {
    homeBytes,
    homeFiles,
    sessionStoreBytes,
    homeStatus: complete ? 'measured' : 'partial'
  };
}

function resourceScore(value, warn, critical) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  if (value <= warn) return 100;
  if (value >= critical) return 40;
  return Math.round(100 - (60 * (value - warn)) / (critical - warn));
}

function buildAgentHealthByName(agentHomes, t3Home, sessionsByProject, projectSessionsAll, sourceCoverage, observedAt, deadlineMs) {
  const homesByName = new Map();
  const addHome = (name, homePath) => {
    const real = safeAuthorizedAgentHomeDir(homePath);
    if (!real) return;
    if (!homesByName.has(name)) homesByName.set(name, new Set());
    homesByName.get(name).add(real);
  };

  for (const h of Array.isArray(agentHomes) ? agentHomes : []) {
    if (!h || typeof h.path !== 'string') continue;
    const rt = String(h.runtime || '').toLowerCase();
    addHome(sourceLabel(rt), h.path);
  }
  if (t3Home) {
    const t3Dir = resolveT3DbDir(t3Home);
    if (t3Dir) addHome(sourceLabel('t3'), t3Dir);
  }

  const coverageByName = new Map();
  for (const c of Array.isArray(sourceCoverage) ? sourceCoverage : []) {
    if (c && c.name) coverageByName.set(c.name, c);
  }

  const sessionTotals = new Map();
  const projectSets = new Map();
  for (const [pid, rows] of sessionsByProject.entries()) {
    for (const s of rows) {
      sessionTotals.set(s.source, (sessionTotals.get(s.source) || 0) + 1);
      if (!projectSets.has(s.source)) projectSets.set(s.source, new Set());
      projectSets.get(s.source).add(pid);
    }
  }
  // Include unassigned sessions if any source wasn't matched to projects
  const totalObservedBySource = new Map();
  for (const s of projectSessionsAll) {
    totalObservedBySource.set(s.source, (totalObservedBySource.get(s.source) || 0) + 1);
  }

  const healthByName = new Map();
  for (const [name, realSet] of homesByName.entries()) {
    let homeBytes = null;
    let homeFiles = null;
    let sessionStoreBytes = null;
    let homeStatus = 'unmeasured';

    if (Date.now() < deadlineMs) {
      let bytes = 0;
      let files = 0;
      let storeBytes = 0;
      let anyMeasured = false;
      let anyPartial = false;
      for (const real of realSet) {
        if (Date.now() >= deadlineMs) { anyPartial = true; break; }
        const m = measureTree(real, deadlineMs);
        if (m) {
          anyMeasured = true;
          bytes += m.homeBytes;
          files += m.homeFiles;
          storeBytes += m.sessionStoreBytes;
          if (m.homeStatus === 'partial') anyPartial = true;
        }
      }
      if (anyMeasured) {
        homeBytes = bytes;
        homeFiles = files;
        sessionStoreBytes = storeBytes;
        homeStatus = anyPartial ? 'partial' : 'measured';
      }
    }

    const covStatus = coverageByName.get(name)?.status;
    const sessionCount = sessionTotals.get(name) ?? (totalObservedBySource.has(name) || covStatus === 'verified' ? 0 : null);
    const storageScore = resourceScore(homeBytes, 2 * 1024 ** 3, 8 * 1024 ** 3);
    const sessionStoreScore = resourceScore(sessionStoreBytes, 1 * 1024 ** 3, 4 * 1024 ** 3);
    const sessionScore = resourceScore(sessionCount, 1000, 10000);

    const measuredScores = [storageScore, sessionStoreScore].filter(v => v !== null);
    if (measuredScores.length && sessionScore !== null) measuredScores.push(sessionScore);
    const score = measuredScores.length ? Math.min(...measuredScores) : null;

    const storageHot = (storageScore !== null && storageScore < 100) || (sessionStoreScore !== null && sessionStoreScore < 100);
    const sessionsHot = sessionScore !== null && sessionScore < 100;

    let status;
    let bottleneck;
    let dispatch;
    const candidates = [
      ['home_size', storageScore],
      ['session_store', sessionStoreScore],
      ['session_volume', sessionScore]
    ].filter(([, val]) => val !== null);

    if (score === null) {
      status = 'unverified';
      bottleneck = 'measurement';
      dispatch = '先做短任务健康探测，再决定是否派发';
    } else if (score < 60) {
      status = 'degraded';
      bottleneck = candidates.sort((a, b) => a[1] - b[1])[0]?.[0] || 'measurement';
      dispatch = '暂停新增高并发任务，优先转派到其他资源健康 Agent';
    } else if (storageHot || sessionsHot) {
      status = 'degraded';
      bottleneck = candidates.sort((a, b) => a[1] - b[1])[0]?.[0] || 'measurement';
      dispatch = '降低新任务并发，保留正在运行的任务并观察响应时间';
    } else {
      status = 'unverified';
      bottleneck = 'runtime_probe';
      dispatch = '资源指标正常，仍需运行时和 MCP 探测后纳入普通派发';
    }

    const factors = [
      homeBytes !== null
        ? { id: 'home_size', status: storageHot ? 'warn' : 'pass', value: homeBytes, score: storageScore, detail: `${homeStatus} · Agent Home 文件元数据` }
        : { id: 'home_size', status: 'unknown', value: null, score: null, detail: 'Agent Home 尚未测量' },
      sessionCount !== null
        ? { id: 'session_volume', status: sessionsHot ? 'warn' : 'pass', value: sessionCount, score: sessionScore, detail: '已归属工程 Session 数' }
        : { id: 'session_volume', status: 'unknown', value: null, score: null, detail: 'Session 数尚未核对' },
      sessionStoreBytes !== null
        ? { id: 'session_store', status: sessionStoreScore < 100 ? 'warn' : 'pass', value: sessionStoreBytes, score: sessionStoreScore, detail: 'SQLite/DB/历史库文件元数据下限' }
        : { id: 'session_store', status: 'unknown', value: null, score: null, detail: 'Session 存储大小尚未核对' },
      { id: 'runtime', status: 'unverified', value: null, score: null, detail: '未执行启动耗时探测' },
      { id: 'response', status: 'unverified', value: null, score: null, detail: '未执行响应耗时探测' },
      { id: 'old_session', status: 'unverified', value: null, score: null, detail: '未执行旧会话打开探测' },
      { id: 'mcp', status: 'unverified', value: [], score: null, detail: '未执行 MCP 监听和响应探测' }
    ];

    healthByName.set(name, {
      name,
      sessionCount,
      projectCount: sessionCount !== null ? (projectSets.get(name)?.size || 0) : null,
      botNames: [],
      health: {
        score,
        status,
        bottleneck,
        dispatch,
        homeBytes,
        homeFiles,
        sessionStoreBytes,
        sessionCount,
        homeStatus,
        runtimeStartupMs: null,
        responseMs: null,
        oldSessionOpenMs: null,
        mcpChecks: [],
        resourceSnapshot: {},
        factors,
        checkedAt: observedAt,
        scope: 'Agent Home、工程 Session 元数据与主动运行时探测'
      }
    });
  }

  return healthByName;
}

// ---------- Usage & Project Projection Helpers (aligned with usage.py & rank.py) ----------

function sessionGroup(row) {
  if (row.automated) return 'automation';
  if (row.delegated || row.subagent) return 'delegated';
  if (row.runtime === 'codex') return row.kind;
  return row.hasUser === true ? row.runtime : 'unknown';
}

function isPrimaryGroup(group) {
  return group !== 'delegated' && group !== 'exec' && group !== 'automation' && group !== 'unknown';
}

function projectSessionUsageEntry(row) {
  const group = sessionGroup(row);
  const isMain = isPrimaryGroup(group);
  const status = isMain ? '主会话' : (STATUS_LABELS[group] || '未分类');
  const entry = {
    id: row.id,
    runtime: row.runtime,
    source: row.source,
    agent: row.agent || row.source,
    when: beijingLabel(row.updatedAtMs),
    status,
    totalTokens: countOrNull(row.totalTokens),
    inputTokens: countOrNull(row.inputTokens),
    outputTokens: countOrNull(row.outputTokens),
    cachedInputTokens: countOrNull(row.cachedInputTokens),
    userInputs: countOrNull(row.userInputs),
    updatedAtMs: row.updatedAtMs || 0,
    archived: row.archived ?? null,
    cwd: row.cwd || null
  };
  if (typeof row.tokenBasis === 'string' && row.tokenBasis && row.tokenBasis !== 'unknown') {
    entry.tokenBasis = row.tokenBasis.slice(0, 240);
  }
  if (typeof row.userBasis === 'string' && row.userBasis && row.userBasis !== 'unknown') {
    entry.userBasis = row.userBasis.slice(0, 240);
  }
  if (row.tokenPartial === true || (entry.tokenBasis && entry.tokenBasis.includes('下限'))) {
    entry.tokenPartial = true;
  }
  if (row.userPartial === true || (entry.userBasis && entry.userBasis.includes('下限'))) {
    entry.userPartial = true;
  }
  if (row.runtime === 'codex') {
    entry.codexAccount = row.codexAccount || UNKNOWN_CODEX_LABEL;
    entry.codexAccountBasis = row.codexAccountBasis || '会话记录未提供可核实的账号归属。';
  } else if (row.runtime === 't3' && row.provider === 'codex') {
    entry.codexAccount = row.codexAccount || 'T3 内的 Codex 账号未核实';
    entry.codexAccountBasis = row.codexAccountBasis || 'T3 仅记录 Codex 为执行来源。';
  }
  return entry;
}

function measureUsageRows(rows) {
  const subtotal = (items, field) => {
    const vals = items.map(item => item[field]).filter(v => v !== null && v !== undefined);
    return vals.length ? [vals.reduce((s, v) => s + v, 0), vals.length] : [null, 0];
  };
  const partialCount = (items, field, flag) =>
    items.filter(item => item[field] !== null && item[field] !== undefined && Boolean(item[flag])).length;

  const main = rows.filter(r => r.status === '主会话');
  const [tokens, tokenKnown] = subtotal(rows, 'totalTokens');
  const [mainTokens, mainTokenKnown] = subtotal(main, 'totalTokens');
  const [userInputs, userKnown] = subtotal(rows, 'userInputs');
  const [mainUserInputs, mainUserKnown] = subtotal(main, 'userInputs');
  const agents = [...new Set(rows.map(r => r.agent).filter(Boolean))].sort();

  const accounts = new Map();
  for (const r of rows) {
    if (!r.codexAccount) continue;
    const cur = accounts.get(r.codexAccount) || { main: 0, count: 0 };
    cur.count += 1;
    if (r.status === '主会话') cur.main += 1;
    accounts.set(r.codexAccount, cur);
  }

  const codexAccounts = [...accounts.entries()]
    .sort((a, b) => (b[1].main - a[1].main) || (b[1].count - a[1].count) || a[0].localeCompare(b[0]))
    .map(([label, stat]) => ({ label, ...stat }));

  return {
    tokens,
    tokenKnown,
    tokenPartial: partialCount(rows, 'totalTokens', 'tokenPartial'),
    mainTokens,
    mainTokenKnown,
    mainTokenPartial: partialCount(main, 'totalTokens', 'tokenPartial'),
    userInputs,
    userKnown,
    userPartial: partialCount(rows, 'userInputs', 'userPartial'),
    mainUserInputs,
    mainUserKnown,
    mainUserPartial: partialCount(main, 'userInputs', 'userPartial'),
    agents,
    agentCount: agents.length,
    codexAccounts,
    mainCount: main.length,
    count: rows.length
  };
}

function shortSafeDirLabel(cwd) {
  if (typeof cwd !== 'string' || !cwd) return '';
  const parts = cwd.split(/[/\\]+/).filter(Boolean).filter(p => !/^[a-zA-Z]:$/.test(p));
  if (!parts.length) return '';
  const sanitized = parts.map(p => (PRIVATE_NAME_RE.test(p) ? '[已隐藏]' : p));
  const homeBase = path.basename(os.homedir() || '');
  const parent = sanitized.length >= 2 ? sanitized[sanitized.length - 2] : '';
  const useTwo = sanitized.length >= 2 && parent !== 'Users' && parent !== 'home' && parent !== homeBase;
  const shortLabel = useTwo ? sanitized.slice(-2).join('/') : sanitized[sanitized.length - 1];
  return safeText(shortLabel, 80) || '[dir]';
}

function safeDirExists(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath || !path.isAbsolute(dirPath)) return false;
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    return ownerMatches(st);
  } catch {
    return false;
  }
}

function buildAgentAnalyticsAndMachineSummary({
  allSessions,
  matchedKeys,
  byProject,
  sourceCoverage,
  t3Stats,
  referenceMs
}) {
  const coverageByRt = new Map();
  for (const c of Array.isArray(sourceCoverage) ? sourceCoverage : []) {
    if (c && c.runtime) coverageByRt.set(c.runtime, c);
  }

  const sessionsByRt = new Map();
  for (const s of allSessions) {
    const rt = String(s.runtime || '').toLowerCase();
    if (!rt) continue;
    if (!sessionsByRt.has(rt)) sessionsByRt.set(rt, []);
    sessionsByRt.get(rt).push(s);
  }

  const runtimes = new Set(sessionsByRt.keys());
  for (const c of Array.isArray(sourceCoverage) ? sourceCoverage : []) {
    if (c && c.runtime && (c.status === 'verified' || c.status === 'partial')) {
      runtimes.add(c.runtime);
    }
  }

  const agentAnalytics = {};
  let totalMatchedAll = 0;
  const globalUnmatchedDirs = new Set();

  for (const rt of runtimes) {
    const rows = sessionsByRt.get(rt) || [];
    const covStatus = coverageByRt.get(rt)?.status || 'unavailable';

    let matchedSessions = 0;
    let unmatchedSessions = 0;
    const unmatchedByDir = new Map();

    let main = 0;
    let legacy = 0;
    let delegated = 0;
    let automated = 0;
    let unknown = 0;
    let resumeReady = 0;
    let recent30d = 0;
    let latestMs = null;

    let tokenTotalSum = 0;
    let tokenKnown = 0;
    let tokenPartialCount = 0;

    let userInputSum = 0;
    let userKnown = 0;
    let userPartialCount = 0;

    for (const s of rows) {
      const key = `${s.runtime}\0${s.id}`;
      const isMatched = matchedKeys.has(key);
      if (isMatched) {
        matchedSessions++;
      } else {
        unmatchedSessions++;
        if (s.cwd) {
          unmatchedByDir.set(s.cwd, (unmatchedByDir.get(s.cwd) || 0) + 1);
          globalUnmatchedDirs.add(s.cwd);
        }
      }

      const grp = sessionGroup(s);
      const isMain = isPrimaryGroup(grp);
      const isConfirmedMain = isMain && grp !== 'legacy';
      if (isMain) {
        main++;
        if (grp === 'legacy') legacy++;
      } else if (grp === 'delegated') {
        delegated++;
      } else if (grp === 'exec' || grp === 'automation') {
        automated++;
      } else {
        unknown++;
      }

      if (isMatched && isConfirmedMain && rt !== 't3') {
        resumeReady++;
      }

      const ts = Number(s.updatedAtMs) || 0;
      if (ts > 0) {
        if (latestMs === null || ts > latestMs) latestMs = ts;
        if (ts >= referenceMs - 30 * DAY_MS && ts <= referenceMs) recent30d++;
      }

      const tok = countOrNull(s.totalTokens);
      if (tok !== null) {
        tokenTotalSum += tok;
        tokenKnown++;
        if (s.tokenPartial === true || (typeof s.tokenBasis === 'string' && s.tokenBasis.includes('下限'))) {
          tokenPartialCount++;
        }
      }

      const ui = countOrNull(s.userInputs);
      if (ui !== null) {
        userInputSum += ui;
        userKnown++;
        if (s.userPartial === true || (typeof s.userBasis === 'string' && s.userBasis.includes('下限'))) {
          userPartialCount++;
        }
      }
    }

    totalMatchedAll += matchedSessions;
    const confirmedMain = main - legacy;
    const readOnlyCount = Math.max(0, matchedSessions - resumeReady);
    const importedT3 = rt === 't3' ? (countOrNull(t3Stats?.t3Imported) ?? 0) : 0;

    const topDirAgg = new Map();
    for (const [dirPath, cnt] of unmatchedByDir.entries()) {
      const label = shortSafeDirLabel(dirPath);
      if (!label) continue;
      const exists = safeDirExists(dirPath);
      const prev = topDirAgg.get(label);
      if (prev) {
        prev.count += cnt;
        prev.exists = prev.exists || exists;
      } else {
        topDirAgg.set(label, { label, count: cnt, exists });
      }
    }
    const unmatchedTopDirs = [...topDirAgg.values()]
      .sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label))
      .slice(0, 5);

    let tokenStatus = 'unavailable';
    if (tokenKnown > 0) {
      tokenStatus = (tokenPartialCount > 0 || tokenKnown < rows.length || covStatus === 'partial')
        ? 'partial'
        : 'measured';
    }

    let userStatus = 'unavailable';
    if (userKnown > 0) {
      if (userPartialCount > 0 && userPartialCount < userKnown) userStatus = 'mixed';
      else if (userPartialCount > 0 || userKnown < rows.length || covStatus === 'partial') userStatus = 'partial';
      else userStatus = 'measured';
    }

    agentAnalytics[rt] = {
      runtime: rt,
      name: sourceLabel(rt),
      totalSessions: rows.length,
      matchedSessions,
      unmatchedSessions,
      unmatchedDirCount: unmatchedByDir.size,
      unmatchedTopDirs,
      composition: {
        main,
        confirmedMain,
        delegated,
        automated,
        unknown,
        importedT3
      },
      resumeReady,
      readOnlyCount,
      recent30d,
      latestMs,
      tokenTotal: tokenKnown > 0 ? tokenTotalSum : null,
      tokenStatus,
      userInputs: userKnown > 0 ? userInputSum : null,
      userStatus
    };
  }

  let multiAgentProjectCount = 0;
  for (const row of byProject.values()) {
    if (Array.isArray(row.sourceCounts) && row.sourceCounts.filter(s => (s.total || 0) > 0).length >= 2) {
      multiAgentProjectCount++;
    }
  }

  const machineSummary = {
    totalReadableSessions: allSessions.length,
    matchedSessions: totalMatchedAll,
    unmatchedSessions: Math.max(0, allSessions.length - totalMatchedAll),
    unmatchedDirCount: globalUnmatchedDirs.size,
    multiAgentProjectCount
  };

  return { agentAnalytics, machineSummary };
}

function collectWorkspaceStudioSessions(workspace) {
  if (!workspace || typeof workspace.repository?.listEntities !== 'function') return { sessions: [], read: false };
  try {
    const roots = workspace.repository.listEntities({ spaceId: 'personal', type: 'RootBinding' })
      .filter(r => r && !r.revokedAt && !r.deletedAt && !r.archivedAt && r.canonicalPath);
    const rootsById = new Map(roots.map(r => [r.id, r]));
    const rootRels = workspace.repository.queryRelations({ spaceId: 'personal', predicate: 'project_binds_root' }) || [];
    const projToPaths = new Map();
    for (const rel of rootRels) {
      if (rel.endedAt || rel.subjectRef?.type !== 'Project' || rel.objectRef?.type !== 'RootBinding') continue;
      const root = rootsById.get(rel.objectRef.id);
      if (!root) continue;
      if (!projToPaths.has(rel.subjectRef.id)) projToPaths.set(rel.subjectRef.id, []);
      projToPaths.get(rel.subjectRef.id).push(canonicalCwd(root.canonicalPath));
    }
    const threads = workspace.repository.listEntities({ spaceId: 'personal', type: 'Thread' })
      .filter(t => t && !t.deletedAt && !t.archivedAt);
    const sessions = [];
    for (const t of threads) {
      const paths = (projToPaths.get(t.primaryProjectId) || []).filter(Boolean);
      if (!paths.length) continue;
      sessions.push({
        id: t.id,
        runtime: 'studio',
        source: sourceLabel('studio'),
        agent: sourceLabel('studio'),
        cwd: paths[0],
        createdAtMs: normalizeTimestampMs(t.createdAt),
        updatedAtMs: normalizeTimestampMs(t.updatedAt || t.createdAt),
        archived: false,
        delegated: false,
        automated: false,
        hasUser: true,
        totalTokens: null,
        inputTokens: null,
        outputTokens: null,
        cachedInputTokens: null,
        tokenBasis: null,
        tokenPartial: false,
        userInputs: null,
        userBasis: null,
        userPartial: false
      });
    }
    return { sessions, read: true };
  } catch {
    return { sessions: [], read: false };
  }
}

// ---------- Main Public Entrypoint ----------

function collectFullSessionLedger({
  projects = [],
  roots = [],
  agentHomes = [],
  t3Home = null,
  workspace = null,
  insightsBundle = null,
  snapshotRoot = null,
  observedAt = new Date().toISOString(),
  timeBudgetMs = 15000,
  maxBytes = 128 * 1024 * 1024,
  maxRowsPerDb = 20000
} = {}) {
  const startedAt = Date.now();
  const totalBudgetMs = Math.max(100, Number(timeBudgetMs) || 15000);
  // Reserve up to 20% of budget (capped at 3s) for Agent Home health tree walk
  const healthReserveMs = Math.min(3000, Math.floor(totalBudgetMs * 0.2));
  const sessionDeadline = startedAt + Math.max(50, totalBudgetMs - healthReserveMs);
  const fullDeadline = startedAt + totalBudgetMs;

  const budget = {
    bytes: 0,
    maxBytes: Math.max(1024 * 1024, Number(maxBytes) || 128 * 1024 * 1024),
    timedOut: () => Date.now() >= sessionDeadline
  };

  const notes = [];
  const projectIndex = buildProjectIndex(projects, roots);
  const referenceMs = normalizeTimestampMs(observedAt) || Date.now();

  const allSessions = [];
  const seenKeys = new Set();
  const sourceCoverage = [];

  const codexHomes = [];
  const otherHomes = [];
  let effectiveT3Home = t3Home;

  for (const home of Array.isArray(agentHomes) ? agentHomes : []) {
    if (!home || typeof home.path !== 'string' || !path.isAbsolute(home.path)) continue;
    const rt = String(home.runtime || '').toLowerCase();
    if (rt === 'codex') codexHomes.push(home);
    else if (rt === 't3') { if (!effectiveT3Home) effectiveT3Home = home.path; }
    else if (SUPPORTED_OTHER_RUNTIMES.has(rt)) otherHomes.push({ ...home, runtime: rt });
  }

  const pushUniqueSessions = (list) => {
    for (const s of list) {
      const key = `${s.runtime}\0${s.id}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      allSessions.push(s);
    }
  };

  // Phase A: Fast Codex SQLite index + account metadata first (no large rollout files yet)
  const codexResult = collectCodexIndex(codexHomes, {
    maxRowsPerDb,
    snapshotRoot,
    insightsBundle,
    budget,
    notes
  });
  pushUniqueSessions(codexResult.sessions);

  // Phase B: Fair per-runtime scan of all other authorized Agent Homes
  const otherHomesByRuntime = new Map();
  for (const home of otherHomes) {
    if (!otherHomesByRuntime.has(home.runtime)) otherHomesByRuntime.set(home.runtime, []);
    otherHomesByRuntime.get(home.runtime).push(home);
  }

  const rolloutReserveMs = codexResult.rolloutQueue.length > 0
    ? Math.min(Math.floor(totalBudgetMs * 0.25), Math.max(0, Math.floor((sessionDeadline - Date.now()) * 0.35)))
    : 0;
  const phaseBDeadline = Math.max(Date.now(), sessionDeadline - rolloutReserveMs);
  const phaseBMaxBytes = codexResult.rolloutQueue.length > 0
    ? Math.floor(budget.maxBytes * 0.85)
    : budget.maxBytes;

  const runtimeAgg = new Map(); // runtime -> { total, read, partial, timedOut, attempted }
  const seenRuntimeHomes = new Set();
  const recordRuntimeCoverage = (rt, res) => {
    const cur = runtimeAgg.get(rt) || { total: 0, read: false, partial: false, timedOut: false, attempted: 0 };
    cur.attempted++;
    if (res.read) {
      cur.read = true;
      cur.total += res.sessions.length;
    }
    if (res.partial) cur.partial = true;
    if (res.timedOut) cur.timedOut = true;
    runtimeAgg.set(rt, cur);
  };

  const runtimeEntries = [...otherHomesByRuntime.entries()];
  for (let i = 0; i < runtimeEntries.length; i++) {
    const [rt, homesForRt] = runtimeEntries[i];
    const remainingRuntimes = runtimeEntries.length - i;
    const remainingPhaseBMs = Math.max(0, phaseBDeadline - Date.now());
    const rtShareMs = remainingPhaseBMs > 0 ? Math.max(40, Math.floor(remainingPhaseBMs / remainingRuntimes)) : 0;
    const rtDeadline = Math.min(phaseBDeadline, Date.now() + rtShareMs);
    const remainingPhaseBBytes = Math.max(0, phaseBMaxBytes - budget.bytes);
    const rtShareBytes = remainingPhaseBBytes > 0
      ? Math.max(256 * 1024, Math.floor(remainingPhaseBBytes / remainingRuntimes))
      : 0;
    const rtByteLimit = Math.min(phaseBMaxBytes, budget.bytes + rtShareBytes);
    const sqliteOnlyRuntime = rt === 'agy' || rt === 'zcode' || rt === 'opencode' || rt === 'hermes';
    const rtBudget = {
      get bytes() { return budget.bytes; },
      set bytes(v) { budget.bytes = v; },
      maxBytes: rtByteLimit,
      timedOut: () => Date.now() >= rtDeadline || (!sqliteOnlyRuntime && budget.bytes >= rtByteLimit)
    };

    for (const home of homesForRt) {
      const homeReal = safeAuthorizedAgentHomeDir(home.path);
      if (!homeReal) {
        recordRuntimeCoverage(rt, { read: false, partial: false, timedOut: false, sessions: [] });
        continue;
      }
      const visitKey = `${rt}:${homeReal}`;
      if (seenRuntimeHomes.has(visitKey)) continue;
      seenRuntimeHomes.add(visitKey);

      if (rtBudget.timedOut()) {
        recordRuntimeCoverage(rt, { read: false, partial: true, timedOut: true, sessions: [] });
        continue;
      }

      let res = { sessions: [], read: false, partial: false };
      if (rt === 'workbuddy' || rt === 'codebuddy') {
        res = collectBuddyHome(homeReal, rt, { maxRowsPerDb, snapshotRoot, budget: rtBudget });
      } else if (rt === 'kimi') {
        res = collectKimiHome(homeReal, { budget: rtBudget, maxRowsPerDb });
      } else if (rt === 'agy') {
        res = collectAgyHome(homeReal, { maxRowsPerDb, snapshotRoot });
      } else if (rt === 'claude') {
        res = collectClaudeHome(homeReal, { budget: rtBudget, maxRowsPerDb });
      } else if (rt === 'gemini') {
        res = collectGeminiHome(homeReal, { budget: rtBudget, maxRowsPerDb });
      } else if (rt === 'zcode' || rt === 'opencode') {
        res = collectOpenCodeOrZCodeHome(homeReal, rt, { maxRowsPerDb, snapshotRoot });
      } else if (rt === 'grok') {
        res = collectGrokHome(homeReal, { budget: rtBudget, maxRowsPerDb });
      } else if (rt === 'pi') {
        res = collectPiHome(homeReal, { budget: rtBudget, maxRowsPerDb });
      } else if (rt === 'hermes') {
        res = collectHermesHome(homeReal, { maxRowsPerDb, snapshotRoot });
      }

      const hitTimeout = rtBudget.timedOut() && res.partial;
      pushUniqueSessions(res.sessions);
      recordRuntimeCoverage(rt, { ...res, timedOut: hitTimeout });
    }
  }

  // Optional Studio workspace sessions
  const studioResult = collectWorkspaceStudioSessions(workspace);
  if (studioResult.read && studioResult.sessions.length > 0) {
    pushUniqueSessions(studioResult.sessions);
  }

  // Build exact folder -> runtime -> count map before adding T3 native rows
  const exactByFolderRuntime = new Map();
  for (const s of allSessions) {
    if (!s.cwd) continue;
    if (!exactByFolderRuntime.has(s.cwd)) exactByFolderRuntime.set(s.cwd, new Map());
    const rtMap = exactByFolderRuntime.get(s.cwd);
    rtMap.set(s.source, (rtMap.get(s.source) || 0) + 1);
  }

  // 10. T3 Import / Native Matcher (only if authorized t3Home or runtime==='t3')
  const claudeCov = runtimeAgg.get('claude');
  const piCov = runtimeAgg.get('pi');
  const t3Result = readT3Ledger(effectiveT3Home, {
    projectIndex,
    codexById: codexResult.byId,
    codexMeasured: codexResult.read,
    claudeMeasured: Boolean(claudeCov?.read),
    piMeasured: Boolean(piCov?.read),
    exactByFolderRuntime,
    maxRowsPerDb,
    snapshotRoot
  });

  if (t3Result.nativeSessions.length > 0) {
    pushUniqueSessions(t3Result.nativeSessions);
  }

  // Phase C: Codex projection & rollout backfill using remaining time/bytes budget (capped at 25% of total budget)
  const rolloutCapMs = Math.max(20, Math.floor(totalBudgetMs * 0.25));
  const rolloutDeadline = Math.min(sessionDeadline, Date.now() + rolloutCapMs);
  const rolloutBudget = {
    get bytes() { return budget.bytes; },
    set bytes(v) { budget.bytes = v; },
    maxBytes: budget.maxBytes,
    timedOut: () => Date.now() >= rolloutDeadline || budget.bytes >= budget.maxBytes
  };
  backfillCodexEnrichment(codexResult, rolloutBudget, { maxRowsPerDb, snapshotRoot });

  sourceCoverage.push({
    name: 'Codex',
    runtime: 'codex',
    status: codexResult.status,
    total: codexResult.read ? codexResult.sessions.length : null,
    reason: codexResult.read
      ? (codexResult.timedOut
        ? '会话采集达到时间预算，未完成该来源全部记录读取。'
        : codexResult.rolloutTimedOut
          ? '已读取授权 Codex Home 的 SQLite 索引与用户消息投影，部分 rollout 统计达到预算上限。'
          : '已读取授权 Codex Home 的 SQLite 索引、用户消息投影与有界 rollout 记录，并排除远程会话。')
      : (codexHomes.length
        ? (codexResult.timedOut ? '会话采集达到时间预算，未完成该来源全部记录读取。' : '授权 Codex Home 索引不可读取或已损坏。')
        : '未提供 Codex Home 授权目录。')
  });

  for (const [rt, agg] of runtimeAgg.entries()) {
    let status;
    let reason;
    if (agg.timedOut) {
      status = 'partial';
      reason = '会话采集达到时间预算，未完成该来源全部记录读取。';
    } else if (agg.read) {
      status = agg.partial ? 'partial' : 'verified';
      reason = agg.partial ? '已读取授权来源元数据，部分目录或记录触及读取上限。' : '已完整读取授权来源会话元数据。';
    } else if (agg.partial) {
      status = 'error';
      reason = '授权来源会话索引不可读取或已损坏。';
    } else {
      status = 'unavailable';
      reason = '该来源目录中未发现可读会话存储。';
    }
    sourceCoverage.push({
      name: sourceLabel(rt),
      runtime: rt,
      status,
      total: agg.read ? agg.total : null,
      reason
    });
  }

  sourceCoverage.push({
    name: 'T3 Code',
    runtime: 't3',
    status: t3Result.t3Status,
    total: t3Result.t3Rows !== null ? t3Result.nativeSessions.length : null,
    reason: t3Result.t3Rows !== null
      ? '已读取授权 T3 投影与消息角色；导入副本仅对账，原生线程归入对应工程。'
      : (effectiveT3Home ? '授权 T3 状态库不可读取。' : '未提供授权 T3 目录，T3 统计保持未知。')
  });

  // Attribute all sessions to projects
  const sessionsByProject = new Map();
  const matchedKeys = new Set();
  for (const pid of projectIndex.projectById.keys()) {
    sessionsByProject.set(pid, []);
  }
  for (const s of allSessions) {
    if (!s.cwd) continue;
    const pid = projectIndex.matchProject(s.cwd);
    if (pid && sessionsByProject.has(pid)) {
      sessionsByProject.get(pid).push(s);
      matchedKeys.add(`${s.runtime}\0${s.id}`);
    }
  }

  const anySourceReadable = codexResult.read ||
    [...runtimeAgg.values()].some(v => v.read) ||
    t3Result.t3Rows !== null ||
    (studioResult.read && studioResult.sessions.length > 0);
  const anyCoveragePartial = sourceCoverage.some(c => c.status === 'partial' || c.status === 'error');
  const globalSessionCoverage = !anySourceReadable ? 'unavailable' : (anyCoveragePartial ? 'partial' : 'verified');

  const byProject = new Map();
  const allProjectedUsageRows = [];

  for (const [pid] of projectIndex.projectById.entries()) {
    const pSessions = sessionsByProject.get(pid) || [];
    const importedCount = t3Result.importedByProject.get(pid) || 0;
    const t3Value = t3Result.t3Rows === null ? null
      : (importedCount > 0 ? importedCount : (t3Result.t3Status === 'verified' ? 0 : null));

    if (!anySourceReadable) {
      byProject.set(pid, {
        main: null,
        confirmed: null,
        recent: null,
        latest: '',
        latestMs: null,
        archived: null,
        user: null,
        legacy: null,
        claude: null,
        pi: null,
        delegated: null,
        automated: null,
        unknown: null,
        workBuddyPlayground: null,
        sessionTotal: null,
        t3: null,
        sources: [],
        sourceCounts: [],
        usage: null,
        sessionCoverage: 'unavailable'
      });
      continue;
    }

    const groupCounts = new Map();
    const sourceMap = new Map();
    const exactFolders = projectIndex.exactCheckoutsByProject.get(pid) || new Set();
    const mainRows = [];
    let workBuddyPlayground = 0;

    for (const s of pSessions) {
      const grp = sessionGroup(s);
      groupCounts.set(grp, (groupCounts.get(grp) || 0) + 1);
      const isMain = isPrimaryGroup(grp);
      if (isMain) mainRows.push(s);
      if (s.runtime === 'workbuddy' && s.playground === true) workBuddyPlayground++;

      const sc = sourceMap.get(s.source) || { name: s.source, main: 0, total: 0, exact: 0, imported: 0 };
      sc.total += 1;
      if (isMain) sc.main += 1;
      if (s.cwd && exactFolders.has(s.cwd)) sc.exact += 1;
      sourceMap.set(s.source, sc);
    }

    if (importedCount > 0) {
      const t3Sc = sourceMap.get('T3 Code') || { name: 'T3 Code', main: 0, total: 0, exact: 0, imported: 0 };
      t3Sc.imported = importedCount;
      sourceMap.set('T3 Code', t3Sc);
    }

    const userCount = groupCounts.get('user') || 0;
    const legacyCount = groupCounts.get('legacy') || 0;
    const claudeCount = groupCounts.get('claude') || 0;
    const piCount = groupCounts.get('pi') || 0;
    const delegatedCount = groupCounts.get('delegated') || 0;
    const automatedCount = (groupCounts.get('exec') || 0) + (groupCounts.get('automation') || 0);
    const unknownCount = groupCounts.get('unknown') || 0;
    const mainCount = mainRows.length;
    const confirmedCount = mainCount - legacyCount;

    const mainTimestamps = mainRows.map(r => r.updatedAtMs).filter(ts => Number.isFinite(ts) && ts > 0);
    const latestMs = mainTimestamps.length ? Math.max(...mainTimestamps) : null;
    const latest = latestMs ? beijingLabel(latestMs) : '';
    const recentCount = mainTimestamps.length === mainRows.length
      ? mainTimestamps.filter(ts => ts >= referenceMs - 30 * DAY_MS && ts <= referenceMs).length
      : null;
    const archivedKnown = mainRows.every(r => typeof r.archived === 'boolean');
    const archivedCount = archivedKnown ? mainRows.filter(r => r.archived === true).length : null;

    const sourceCounts = [...sourceMap.values()].sort((a, b) => a.name.localeCompare(b.name));
    const sources = sourceCounts.map(s => s.name);

    const usageRows = pSessions
      .slice()
      .sort((a, b) => ((b.updatedAtMs || 0) - (a.updatedAtMs || 0)) || a.runtime.localeCompare(b.runtime) || a.id.localeCompare(b.id))
      .map(projectSessionUsageEntry);
    allProjectedUsageRows.push(...usageRows);

    const projectUsage = {
      ...measureUsageRows(usageRows),
      sessions: usageRows
    };

    byProject.set(pid, {
      main: mainCount,
      confirmed: confirmedCount,
      recent: recentCount,
      latest,
      latestMs,
      archived: archivedCount,
      user: userCount,
      legacy: legacyCount,
      claude: claudeCount,
      pi: piCount,
      delegated: delegatedCount,
      automated: automatedCount,
      unknown: unknownCount,
      workBuddyPlayground,
      sessionTotal: pSessions.length,
      t3: t3Value,
      sources,
      sourceCounts,
      usage: projectUsage,
      sessionCoverage: globalSessionCoverage
    });
  }

  // Aggregate auditUsage
  let auditUsage = null;
  let usageStatus = 'not_available';
  let usageReason = '本轮范围内未发现可读取的会话 usage 索引。';

  if (anySourceReadable && allProjectedUsageRows.length > 0) {
    const overallMeasure = measureUsageRows(allProjectedUsageRows);
    const perSource = new Map();
    for (const r of allProjectedUsageRows) {
      if (!perSource.has(r.source)) perSource.set(r.source, []);
      perSource.get(r.source).push(r);
    }
    const bySource = [...perSource.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([source, rows]) => ({ source, ...measureUsageRows(rows) }));

    auditUsage = {
      ...overallMeasure,
      bySource,
      measuredAt: beijingLabel(Date.now())
    };

    if (overallMeasure.tokenKnown === 0 && overallMeasure.userKnown === 0) {
      usageStatus = 'not_available';
      usageReason = '已读取会话元数据，但当前来源未提供可核实的 Token 或用户输入计数。';
    } else if (
      anyCoveragePartial ||
      overallMeasure.tokenPartial > 0 ||
      overallMeasure.userPartial > 0 ||
      overallMeasure.tokenKnown < overallMeasure.count
    ) {
      usageStatus = 'partial';
      usageReason = '已从可读取的会话索引与日志汇总用量；部分来源缺失或截断字段保持部分采集或未知。';
    } else {
      usageStatus = 'measured';
      usageReason = '已从可读取的会话索引与日志完整汇总用量。';
    }
  } else if (anySourceReadable) {
    usageStatus = anyCoveragePartial ? 'partial' : 'not_available';
    usageReason = anyCoveragePartial
      ? '已扫描授权来源，部分索引未匹配到候选工程会话。'
      : '已扫描授权来源，候选工程暂无可归属的会话用量记录。';
  }

  // 11. Agent Home Health
  const agentHealthByName = buildAgentHealthByName(
    agentHomes,
    effectiveT3Home,
    sessionsByProject,
    allSessions,
    sourceCoverage,
    observedAt,
    fullDeadline
  );

  if (budget.timedOut()) {
    notes.push('会话采集触及时间预算，部分来源或 rollout 统计为部分采集。');
  }
  if (budget.bytes >= budget.maxBytes) {
    notes.push('会话采集触及字节读取上限，部分长记录标记为部分采集。');
  }

  const { agentAnalytics, machineSummary } = buildAgentAnalyticsAndMachineSummary({
    allSessions,
    matchedKeys,
    byProject,
    sourceCoverage,
    t3Stats: t3Result.t3Stats,
    referenceMs
  });

  return {
    byProject,
    t3Rows: t3Result.t3Rows,
    t3Status: t3Result.t3Status,
    t3Stats: t3Result.t3Stats,
    auditUsage,
    usageStatus,
    usageReason,
    sourceCoverage,
    codexStats: codexResult.stats,
    agentHealthByName,
    agentAnalytics,
    machineSummary,
    notes
  };
}

module.exports = {
  collectFullSessionLedger,
  // Exported for unit testing internal classification/attribution invariants
  _internals: {
    codexKind,
    classifyCodexAccount,
    buildProjectIndex,
    measureUsageRows,
    measureTree,
    safeAuthorizedAgentHomeDir,
    readManagedAccountLabel
  }
};
