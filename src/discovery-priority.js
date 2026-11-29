'use strict';

// Read-only local project activity telemetry, lightweight summary, priority scoring
// and default Bot recommendation. Zero subprocesses, zero writes to scanned repos.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { redactSecrets } = require('./secret-redactor');
const { safeText } = require('./local-discovery');
const { readOnlyFiles: { openDb } } = require('./codex-history/index.cjs');

const MAX_META_READ_BYTES = 16 * 1024;
const MAX_CLAUDE_FILES = 160;
const MAX_GEMINI_FILES = 120;
const MAX_ROLLOUT_SAMPLES_PER_ROOT = 3;
const MAX_ROLLOUT_SAMPLE_BYTES = 64 * 1024;
const MAX_TOTAL_SCAN_BYTES = 4 * 1024 * 1024;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/g;

const RUNTIME_LABELS = Object.freeze({
  codex: 'Codex',
  claude: 'Claude Code',
  gemini: 'Gemini',
  agy: 'Antigravity',
  opencode: 'OpenCode',
  zcode: 'ZCode',
  kimi: 'Kimi',
  grok: 'Grok',
  workbuddy: 'WorkBuddy',
  codebuddy: 'CodeBuddy',
  pi: 'Pi',
  hermes: 'Hermes',
  dsh: 'DSH',
  studio: 'Bot Studio'
});

function cleanString(value, max = 180) {
  if (typeof value !== 'string' || !value) return '';
  const redacted = redactSecrets(value).text;
  return safeText(redacted.replace(CONTROL_CHARS, ' '), max);
}

function runtimeLabel(runtime) {
  const key = String(runtime || '').toLowerCase();
  return RUNTIME_LABELS[key] || cleanString(String(runtime || 'Agent'), 40) || 'Agent';
}

const telemetryCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

function normalizePathKey(raw) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0')) return '';
  let candidate = raw.trim();
  if (candidate.startsWith('file://')) {
    try { candidate = fileURLToPath(candidate); } catch { return ''; }
  }
  if (!path.isAbsolute(candidate)) return '';
  try {
    return fs.realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

function isUsefulProjectPath(p) {
  if (!p || !path.isAbsolute(p)) return false;
  const resolved = path.resolve(p);
  if (resolved === path.parse(resolved).root) return false;
  const home = os.homedir();
  const homeResolved = home ? path.resolve(home) : '';
  if (homeResolved && resolved === homeResolved) return false;
  let tmpReal = '';
  try { tmpReal = fs.realpathSync(os.tmpdir()); } catch { tmpReal = ''; }
  const tmpResolved = path.resolve(os.tmpdir());
  const blockedExact = new Set([
    '/tmp',
    '/private/tmp',
    '/var',
    '/private/var',
    '/var/folders',
    '/private/var/folders',
    '/Volumes',
    '/Users',
    '/private',
    '/etc',
    '/usr',
    '/bin',
    '/sbin',
    '/opt',
    '/dev',
    '/System',
    '/Library',
    '/Applications',
    tmpResolved,
    tmpReal,
    homeResolved ? path.join(homeResolved, 'Library') : ''
  ].filter(Boolean));
  if (blockedExact.has(resolved)) return false;
  // Bare external disk mount points (e.g. /Volumes/T7, /Volumes/SanDisk) are never individual projects
  if (/^\/Volumes\/[^/]+$/.test(resolved)) return false;
  const blockedPrefixes = [
    '/System' + path.sep,
    '/Library' + path.sep,
    homeResolved ? path.join(homeResolved, 'Library') + path.sep : ''
  ].filter(Boolean);
  // Filter /tmp/* and /private/tmp/* when os.tmpdir() is elsewhere (e.g. macOS /var/folders/.../T)
  if (tmpResolved !== '/tmp' && tmpReal !== '/tmp' && tmpReal !== '/private/tmp') {
    blockedPrefixes.push('/tmp' + path.sep, '/private/tmp' + path.sep);
  }
  if (blockedPrefixes.some(prefix => resolved.startsWith(prefix))) return false;
  // Filter agent-internal homes, scratch spaces, and caches directly under user's home directory
  if (homeResolved && resolved.startsWith(homeResolved + path.sep)) {
    const firstSeg = resolved.slice(homeResolved.length + 1).split(path.sep)[0];
    if (/^\.(?:codex|codex-managed-agent|claude|gemini|zcode|kimi|kimi-code|opencode|pi|hermes|workbuddy|codebuddy|grok|cursor|openbot|Trash|cache|npm|yarn|pnpm-store)$/i.test(firstSeg)) {
      return false;
    }
  }
  // Filter disposable benchmark, managed build-runs, caches, harness evidence subtrees, and UUID drafts
  if (/(?:^|\/)(?:bot-benchmark-tmp|build-runs|node_modules|\.git|\.Trash|\.cache|\.pytest_cache|__pycache__)(?:\/|$)/i.test(resolved)) return false;
  if (/(?:^|\/)(?:OpenBot|Builds)\/[^/]+\/evidence(?:\/|$)/i.test(resolved)) return false;
  if (/(?:^|\/)data\/spaces\/[^/]+\/(?:work|files)(?:\/|$)/i.test(resolved)) return false;
  if (/(?:^|\/)draft-(?:[0-9a-f]{8}-[0-9a-f]{4}-|[A-Za-z0-9_-]+\.[A-Za-z0-9]{6,}(?:\/|$))/i.test(resolved)) return false;
  return true;
}

function normalizeTimestampMs(value) {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return 0;
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

function safeReadSmallText(filePath, maxBytes = MAX_META_READ_BYTES) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const size = Math.min(Number(st.size) || 0, maxBytes);
    if (size <= 0) return '';
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const buf = Buffer.alloc(size);
      const bytesRead = fs.readSync(fd, buf, 0, size, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function safeOwnedDir(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    if (process.getuid && st.uid !== process.getuid()) return null;
    const real = fs.realpathSync(dirPath);
    return real;
  } catch {
    return null;
  }
}

function createActivityBucket(canonicalPath) {
  return {
    canonicalPath,
    sessionKeys: new Set(),
    aggregateSessionCount: 0,
    sessionCount: 0,
    agents: new Map(), // runtime -> { runtime, label, sessions }
    lastActiveAt: 0,
    tokenTotal: 0,
    tokenKnownSessions: 0,
    tokenEstimated: false,
    humanInterventions: 0,
    humanMeasuredSessions: 0,
    humanFloorSessions: 0,
    recentSessions: [],
    gitBranch: ''
  };
}

function addActivityRecord(buckets, rawCwd, entry = {}, options = {}) {
  const canon = normalizePathKey(rawCwd);
  if (!isUsefulProjectPath(canon)) return null;
  let bucket = buckets.get(canon);
  if (!bucket) {
    bucket = createActivityBucket(canon);
    buckets.set(canon, bucket);
  }
  const runtime = String(entry.runtime || 'agent').toLowerCase();
  const hasExplicitSessionCount = entry.sessionCount !== undefined && entry.sessionCount !== null;
  const sessionCountAdd = hasExplicitSessionCount
    ? Math.max(0, Number(entry.sessionCount) || 0)
    : (entry.sessionId ? 1 : 0);
  const sessionKey = entry.sessionId ? `${entry.sourceId || runtime}:${entry.sessionId}` : '';

  if (hasExplicitSessionCount) {
    if (sessionCountAdd > 0) {
      bucket.aggregateSessionCount = (bucket.aggregateSessionCount || 0) + sessionCountAdd;
      bucket.sessionCount += sessionCountAdd;
      const agentEntry = bucket.agents.get(runtime) || { runtime, label: runtimeLabel(runtime), sessions: 0 };
      agentEntry.sessions += sessionCountAdd;
      bucket.agents.set(runtime, agentEntry);
    }
  } else if (sessionKey) {
    if (!bucket.sessionKeys.has(sessionKey)) {
      bucket.sessionKeys.add(sessionKey);
      bucket.sessionCount += 1;
      const agentEntry = bucket.agents.get(runtime) || { runtime, label: runtimeLabel(runtime), sessions: 0 };
      agentEntry.sessions += 1;
      bucket.agents.set(runtime, agentEntry);
    }
  }

  const ts = normalizeTimestampMs(entry.updatedAtMs || entry.updatedAt);
  if (ts > bucket.lastActiveAt) bucket.lastActiveAt = ts;

  const tokens = telemetryCount(entry.tokens);
  if (tokens !== null && entry.tokenKnown !== false) {
    bucket.tokenTotal += tokens;
    bucket.tokenKnownSessions += entry.tokenKnownSessions ?? Math.max(1, sessionCountAdd);
    if (entry.tokenEstimated === true) bucket.tokenEstimated = true;
  }

  const humanTurns = telemetryCount(entry.humanTurns);
  const measuredSessions = entry.humanMeasuredSessions ?? (humanTurns !== null && entry.humanMeasured !== false ? Math.max(1, sessionCountAdd) : 0);
  const floorSessions = entry.humanFloorSessions || 0;
  bucket.humanInterventions += (humanTurns || 0) + floorSessions;
  bucket.humanMeasuredSessions += measuredSessions;
  bucket.humanFloorSessions += floorSessions;

  if (!bucket.gitBranch && typeof entry.gitBranch === 'string' && entry.gitBranch.trim()) {
    bucket.gitBranch = cleanString(entry.gitBranch.trim(), 80);
  }

  const title = cleanString(entry.title || '', 120);
  if (title || entry.sessionId) {
    const id = entry.sessionId ? String(entry.sessionId) : '';
    const accountLabel = cleanString(entry.accountLabel || '', 120) || null;
    const sourceId = entry.sourceId || null;
    const single = !hasExplicitSessionCount && !!id;
    const knownTokens = telemetryCount(entry.sessionTokens ?? (single && entry.tokenKnown !== false ? entry.tokens : undefined));
    const knownTurns = telemetryCount(entry.sessionUserTurns ?? (single ? entry.humanTurns : undefined));
    const tokenStatus = knownTokens === null ? 'unavailable' : (entry.sessionTokenPartial || single && entry.tokenEstimated ? 'partial' : 'measured');
    const userTurnsStatus = knownTurns === null ? 'unavailable' : (entry.sessionUserTurnsPartial || single && entry.humanMeasured === false ? 'partial' : 'measured');
    const existing = id ? bucket.recentSessions.find(row => row.runtime === runtime && row.id === id && row.sourceId === sourceId) : null;
    if (existing) {
      if (ts > existing.updatedAtMs) {
        existing.updatedAtMs = ts;
        existing.updatedAt = ts ? new Date(ts).toISOString() : null;
      }
      if (!existing.title && title) existing.title = title;
      if (existing.tokenStatus !== 'measured' && knownTokens !== null) Object.assign(existing, { tokens: knownTokens, tokenStatus });
      if (existing.userTurnsStatus !== 'measured' && knownTurns !== null) Object.assign(existing, { userTurns: knownTurns, userTurnsStatus });
    } else {
      bucket.recentSessions.push({
        id: id || `${runtime}-${bucket.recentSessions.length + 1}`,
        runtime,
        runtimeLabel: runtimeLabel(runtime),
        title,
        accountLabel,
        sourceId,
        tokens: knownTokens,
        tokenStatus,
        userTurns: knownTurns,
        userTurnsStatus,
        updatedAtMs: ts,
        updatedAt: ts ? new Date(ts).toISOString() : null,
        model: cleanString(entry.model || '', 64) || null
      });
      const recentLimit = Number.isSafeInteger(options?.maxRecentSessions) && options.maxRecentSessions > 24 ? options.maxRecentSessions : 24;
      if (bucket.recentSessions.length > recentLimit) {
        bucket.recentSessions.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
        bucket.recentSessions.length = recentLimit;
      }
    }
  }
  return bucket;
}

function openSnapshotSqlite(homeDir, dbFilename, shape, snapshotRoot) {
  const realHome = safeOwnedDir(homeDir);
  if (!realHome) return null;
  const full = path.join(realHome, dbFilename);
  if (!fs.existsSync(full)) return null;
  try {
    return openDb(realHome, dbFilename, shape, null, snapshotRoot);
  } catch {
    return null;
  }
}

function codexRolloutUserTurns(rolloutPath, homeDir, budget) {
  const maxBytes = Number.isFinite(budget?.maxBytes) && budget.maxBytes > 0 ? budget.maxBytes : MAX_TOTAL_SCAN_BYTES;
  if (typeof rolloutPath !== 'string' || !path.isAbsolute(rolloutPath) ||
      !rolloutPath.startsWith(homeDir + path.sep) || budget.timedOut() || budget.bytes >= maxBytes) return null;
  try {
    if (fs.realpathSync(rolloutPath) !== rolloutPath) return null;
    const size = fs.lstatSync(rolloutPath).size;
    const raw = safeReadSmallText(rolloutPath, Math.min(MAX_ROLLOUT_SAMPLE_BYTES, maxBytes - budget.bytes));
    if (!raw) return null;
    const bytes = Buffer.byteLength(raw, 'utf8');
    budget.bytes += bytes;
    let complete = size === bytes;
    let turns = 0;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record.type === 'event_msg' && record.payload?.type === 'user_message') turns++;
      } catch { complete = false; }
    }
    // Codex stores a parallel response_item user message for display. Counting
    // both streams would double-count prompts and include injected context.
    return turns > 0 ? { turns, complete } : null;
  } catch { return null; }
}

function collectCodexHomeActivity(homeDir, buckets, { insightsBySessionId, snapshotRoot, budget, accountLabel, sourceId }) {
  const handle = openSnapshotSqlite(homeDir, 'state_5.sqlite', { threads: ['id', 'cwd'] }, snapshotRoot);
  if (!handle) return;
  try {
    const cols = new Set(handle.db.prepare('PRAGMA table_info(threads)').all().map(c => c.name));
    const hasTokens = cols.has('tokens_used');
    const hasUpdatedMs = cols.has('updated_at_ms');
    const hasUpdated = cols.has('updated_at');
    const hasUserEv = cols.has('has_user_event');
    const hasBranch = cols.has('git_branch');
    const hasModel = cols.has('model');
    const hasRollout = cols.has('rollout_path');
    const hasFirstMsg = cols.has('first_user_message');
    const hasArchived = cols.has('archived');

    const whereArchived = hasArchived ? 'COALESCE(archived, 0) = 0 AND ' : '';
    const updatedExpr = hasUpdatedMs && hasUpdated
      ? 'COALESCE(updated_at_ms, updated_at * 1000)'
      : hasUpdatedMs ? 'updated_at_ms' : hasUpdated ? 'updated_at * 1000' : '0';

    const groupedRows = handle.db.prepare(`
      SELECT cwd,
             COUNT(*) AS sessions,
             ${hasTokens ? 'SUM(CASE WHEN tokens_used >= 0 THEN tokens_used END)' : 'NULL'} AS tokens,
             ${hasTokens ? 'COUNT(CASE WHEN tokens_used >= 0 THEN 1 END)' : '0'} AS token_sessions,
             ${hasUserEv ? 'COUNT(CASE WHEN has_user_event > 0 THEN 1 END)' : '0'} AS sessions_with_user_input,
             MAX(${updatedExpr}) AS last_active
      FROM threads
      WHERE ${whereArchived} cwd IS NOT NULL AND cwd != ''
      GROUP BY cwd
      ORDER BY last_active DESC
      LIMIT 400
    `).all();

    const sessionsPerRoot = Number.isSafeInteger(budget?.maxSessionsPerRoot) && budget.maxSessionsPerRoot > 0
      ? budget.maxSessionsPerRoot
      : 5;
    const rolloutSampleLimit = sessionsPerRoot > 5 ? sessionsPerRoot : MAX_ROLLOUT_SAMPLES_PER_ROOT;

    const perCwdRecentStmt = handle.db.prepare(`
      SELECT id,
             ${cols.has('name') ? 'substr(name, 1, 200) AS name,' : "'' AS name,"}
             ${cols.has('title') ? 'substr(title, 1, 200) AS title,' : "'' AS title,"}
             ${hasFirstMsg ? 'substr(first_user_message, 1, 200) AS first_user_message,' : "'' AS first_user_message,"}
             ${hasBranch ? 'substr(git_branch, 1, 100) AS git_branch,' : "'' AS git_branch,"}
             ${hasModel ? 'substr(model, 1, 100) AS model,' : "'' AS model,"}
             ${hasTokens ? 'tokens_used,' : 'NULL AS tokens_used,'}
             ${hasUserEv ? 'has_user_event,' : '0 AS has_user_event,'}
             ${hasRollout ? 'rollout_path,' : "'' AS rollout_path,"}
             ${updatedExpr} AS ts
      FROM threads
      WHERE ${whereArchived} cwd = ?
      ORDER BY ts DESC
      LIMIT ?
    `);

    for (const row of groupedRows) {
      if (budget.timedOut()) break;
      const cwd = normalizePathKey(row.cwd);
      if (!isUsefulProjectPath(cwd)) continue;
      let sampleRows = [];
      try { sampleRows = perCwdRecentStmt.all(row.cwd, sessionsPerRoot); } catch {}
      let humanTurns = 0;
      let measuredSessions = 0;
      let unsampledFlags = Number(row.sessions_with_user_input) || 0;

      for (const [index, sample] of sampleRows.entries()) {
        const turnFlag = Number(sample.has_user_event) > 0;
        if (turnFlag) unsampledFlags--;
        const insightTurns = telemetryCount(insightsBySessionId.get(sample.id)?.userTurns);
        const rollout = insightTurns === null && index < rolloutSampleLimit
          ? codexRolloutUserTurns(sample.rollout_path, homeDir, budget) : null;
        const turns = insightTurns ?? rollout?.turns ?? (turnFlag ? 1 : null);
        const measured = insightTurns !== null || rollout?.complete === true;
        if (measured) measuredSessions++;
        humanTurns += turns || 0;
        addActivityRecord(buckets, cwd, {
          runtime: 'codex', sourceId, accountLabel, sessionCount: 0, sessionId: sample.id,
          sessionTokens: telemetryCount(sample.tokens_used),
          sessionUserTurns: turns, sessionUserTurnsPartial: !measured,
          updatedAtMs: sample.ts, gitBranch: sample.git_branch, model: sample.model,
          title: sample.name || sample.title || sample.first_user_message
        }, { maxRecentSessions: sessionsPerRoot });
      }

      addActivityRecord(buckets, cwd, {
        runtime: 'codex',
        sessionCount: Number(row.sessions) || 0,
        tokens: telemetryCount(row.tokens),
        tokenKnownSessions: Number(row.token_sessions) || 0,
        humanTurns,
        humanMeasuredSessions: measuredSessions,
        humanFloorSessions: Math.max(0, unsampledFlags),
        updatedAtMs: row.last_active
      });
    }
  } finally {
    handle.close();
  }
}

function collectOpenCodeActivity(homeDir, runtime, buckets, { snapshotRoot, budget } = {}) {
  const dbName = runtime === 'zcode' ? path.join('cli', 'db', 'db.sqlite') : 'opencode.db';
  const realHome = safeOwnedDir(homeDir);
  if (!realHome) return;
  const fullDb = path.join(realHome, dbName);
  if (!fs.existsSync(fullDb)) return;
  const handle = openSnapshotSqlite(path.dirname(fullDb), path.basename(fullDb), {
    session: ['id', 'directory', 'title', 'time_updated']
  }, snapshotRoot);
  if (!handle) return;
  try {
    const cols = new Set(handle.db.prepare('PRAGMA table_info(session)').all().map(c => c.name));
    const tokenColumns = ['tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write'].filter(c => cols.has(c));
    const tokenExpr = tokenColumns.length
      ? `CASE WHEN ${tokenColumns.map(c => `${c} IS NOT NULL`).join(' OR ')} THEN ${tokenColumns.map(c => `COALESCE(${c}, 0)`).join(' + ')} END`
      : 'NULL';

    const rows = handle.db.prepare(`
      SELECT directory,
             COUNT(*) AS sessions,
             SUM(${tokenExpr}) AS tokens,
             COUNT(${tokenExpr}) AS token_sessions,
             MAX(time_updated) AS last_active
      FROM session
      WHERE COALESCE(time_archived, 0) = 0 AND directory IS NOT NULL AND directory != ''
      GROUP BY directory
      ORDER BY last_active DESC
      LIMIT 300
    `).all();

    let userCountsByDir = null;
    let userCountForSession = null;
    const tables = new Set(handle.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    if (tables.has('message')) {
      try {
        const msgRows = handle.db.prepare(`
          SELECT s.directory AS directory, COUNT(*) AS turns
          FROM message m
          JOIN session s ON s.id = m.session_id
          WHERE COALESCE(s.time_archived, 0) = 0 AND s.directory IS NOT NULL AND s.directory != ''
            AND CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.role') = 'user' END
          GROUP BY s.directory
        `).all();
        userCountsByDir = new Map(msgRows.map(r => [r.directory, Number(r.turns) || 0]));
        userCountForSession = handle.db.prepare(`
          SELECT COUNT(*) AS turns FROM message
          WHERE session_id = ? AND CASE WHEN json_valid(data) THEN json_extract(data, '$.role') = 'user' END
        `);
      } catch {}
    }

    const openCodeSampleLimit = Number.isSafeInteger(budget?.maxSessionsPerRoot) && budget.maxSessionsPerRoot > 5
      ? budget.maxSessionsPerRoot : 3;
    const recentStmt = handle.db.prepare(`SELECT id, substr(title, 1, 180) AS title, time_updated,
      ${tokenExpr} AS tokens FROM session
      WHERE directory = ? AND COALESCE(time_archived, 0) = 0 ORDER BY time_updated DESC LIMIT ?`);
    for (const row of rows) {
      const cwd = normalizePathKey(row.directory);
      if (!isUsefulProjectPath(cwd)) continue;
      let samples = [];
      try { samples = recentStmt.all(row.directory, openCodeSampleLimit); } catch {}
      const userTurns = userCountsByDir ? userCountsByDir.get(row.directory) || 0 : undefined;
      addActivityRecord(buckets, cwd, {
        runtime,
        sessionCount: Number(row.sessions) || 0,
        tokens: row.tokens,
        tokenKnownSessions: Number(row.token_sessions) || 0,
        humanTurns: userTurns,
        humanMeasured: userTurns !== undefined,
        updatedAtMs: row.last_active,
      });
      for (const s of samples) {
        let observedTurns;
        try { observedTurns = userCountForSession?.get(s.id)?.turns; } catch (_) {}
        addActivityRecord(buckets, cwd, { runtime, sessionCount: 0, updatedAtMs: s.time_updated, title: s.title, sessionId: s.id,
          sessionTokens: s.tokens, sessionUserTurns: observedTurns }, { maxRecentSessions: openCodeSampleLimit });
      }
    }
  } finally {
    handle.close();
  }
}

function collectClaudeActivity(homeDir, buckets, { budget }) {
  const projectsDir = path.join(homeDir, 'projects');
  const realProjects = safeOwnedDir(projectsDir);
  if (!realProjects) return;
  let dirs = [];
  try {
    dirs = fs.readdirSync(realProjects, { withFileTypes: true }).filter(d => d.isDirectory() && !d.isSymbolicLink());
  } catch { return; }

  const files = [];
  for (const d of dirs) {
    const sub = path.join(realProjects, d.name);
    try {
      for (const entry of fs.readdirSync(sub, { withFileTypes: true })) {
        if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.jsonl')) continue;
        const fp = path.join(sub, entry.name);
        try {
          const st = fs.lstatSync(fp);
          files.push({ path: fp, mtimeMs: Number(st.mtimeMs) || 0, size: Number(st.size) || 0 });
        } catch {}
      }
    } catch {}
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const maxBytes = Number.isFinite(budget?.maxBytes) && budget.maxBytes > 0 ? budget.maxBytes : MAX_TOTAL_SCAN_BYTES;
  const maxFiles = Number.isFinite(budget?.maxFiles) && budget.maxFiles > 0 ? Math.floor(budget.maxFiles) : MAX_CLAUDE_FILES;

  for (const f of files.slice(0, maxFiles)) {
    if (budget.timedOut() || budget.bytes >= maxBytes) break;
    const raw = safeReadSmallText(f.path, 64 * 1024);
    if (!raw) continue;
    budget.bytes += Buffer.byteLength(raw, 'utf8');
    let cwd = '';
    let customTitle = '';
    let firstUserText = '';
    let userTurns = 0;
    let totalTokens = 0;
    let sawUsage = false;
    let branch = '';
    let model = '';
    let lastTs = f.mtimeMs;
    const msgTokenSeen = new Set();

    for (const line of raw.split('\n')) {
      if (!line || line[0] !== '{') continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (!cwd && typeof rec.cwd === 'string' && path.isAbsolute(rec.cwd)) cwd = rec.cwd;
      if (!branch && typeof rec.gitBranch === 'string') branch = rec.gitBranch;
      if (rec.type === 'custom-title' && typeof rec.customTitle === 'string') customTitle = rec.customTitle;
      const recTs = normalizeTimestampMs(rec.timestamp || rec.time);
      if (recTs > lastTs) lastTs = recTs;
      if (rec.type === 'user' && !rec.isMeta && !rec.isSidechain) {
        const content = rec.message?.content;
        const text = typeof content === 'string' ? content : Array.isArray(content)
          ? content.find(part => typeof part?.text === 'string')?.text : '';
        const userInput = text?.trim() || (Array.isArray(content) && content.some(part => part?.type === 'image' || part?.type === 'document'));
        if (userInput) userTurns++;
        if (!firstUserText && text) firstUserText = text;
      }
      const usage = rec.message?.usage || rec.usage;
      if (usage && typeof usage === 'object') {
        const msgId = rec.message?.id || rec.uuid || '';
        const sum = (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0) +
          (Number(usage.cache_read_input_tokens) || 0) + (Number(usage.cache_creation_input_tokens) || 0);
        if (!msgId || !msgTokenSeen.has(msgId)) {
          if (msgId) msgTokenSeen.add(msgId);
          totalTokens += sum;
          sawUsage = true;
        }
      }
      if (!model && typeof rec.message?.model === 'string') model = rec.message.model;
    }

    if (!cwd) continue;
    addActivityRecord(buckets, cwd, {
      runtime: 'claude',
      sessionId: path.basename(f.path, '.jsonl'),
      title: customTitle || firstUserText || 'Claude Code conversation',
      updatedAtMs: lastTs,
      tokens: sawUsage ? totalTokens : undefined,
      tokenKnown: sawUsage,
      tokenEstimated: f.size > 64 * 1024,
      humanTurns: userTurns,
      humanMeasured: f.size <= 64 * 1024,
      gitBranch: branch,
      model
    });
  }
}

function collectGeminiActivity(homeDir, buckets, { budget }) {
  const realHome = safeOwnedDir(homeDir);
  if (!realHome) return;
  const slugToRoot = new Map();
  const projectsRaw = safeReadSmallText(path.join(realHome, 'projects.json'), 128 * 1024);
  if (projectsRaw) {
    try {
      const pj = JSON.parse(projectsRaw);
      if (pj && typeof pj.projects === 'object' && !Array.isArray(pj.projects)) {
        for (const [rootPath, slug] of Object.entries(pj.projects)) {
          const canon = normalizePathKey(rootPath);
          if (isUsefulProjectPath(canon) && typeof slug === 'string' && slug) slugToRoot.set(slug, canon);
        }
      }
    } catch {}
  }
  const tmpDir = safeOwnedDir(path.join(realHome, 'tmp'));
  if (!tmpDir) return;
  const chatFiles = [];
  try {
    for (const slugEntry of fs.readdirSync(tmpDir, { withFileTypes: true })) {
      if (!slugEntry.isDirectory() || slugEntry.isSymbolicLink()) continue;
      const slugPath = path.join(tmpDir, slugEntry.name);
      const chatsDir = safeOwnedDir(path.join(slugPath, 'chats'));
      if (!chatsDir) continue;
      let resolvedRoot = '';
      const prRaw = safeReadSmallText(path.join(slugPath, '.project_root'), 4096);
      if (prRaw) resolvedRoot = normalizePathKey(prRaw.trim());
      if (!resolvedRoot && slugToRoot.has(slugEntry.name)) resolvedRoot = slugToRoot.get(slugEntry.name);
      if (!isUsefulProjectPath(resolvedRoot)) continue;
      for (const chat of fs.readdirSync(chatsDir, { withFileTypes: true })) {
        if (!chat.isFile() || chat.isSymbolicLink() || !/^session-.*\.json$/i.test(chat.name)) continue;
        const fp = path.join(chatsDir, chat.name);
        try {
          const st = fs.lstatSync(fp);
          chatFiles.push({ path: fp, root: resolvedRoot, mtimeMs: Number(st.mtimeMs) || 0 });
        } catch {}
      }
    }
  } catch { return; }

  chatFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const maxBytes = Number.isFinite(budget?.maxBytes) && budget.maxBytes > 0 ? budget.maxBytes : MAX_TOTAL_SCAN_BYTES;
  const maxFiles = Number.isFinite(budget?.maxFiles) && budget.maxFiles > 0 ? Math.floor(budget.maxFiles) : MAX_GEMINI_FILES;
  for (const cf of chatFiles.slice(0, maxFiles)) {
    if (budget.timedOut() || budget.bytes >= maxBytes) break;
    const raw = safeReadSmallText(cf.path, 256 * 1024);
    if (!raw) continue;
    budget.bytes += Buffer.byteLength(raw, 'utf8');
    let doc;
    try { doc = JSON.parse(raw); } catch { continue; }
    const msgs = Array.isArray(doc?.messages) ? doc.messages : [];
    let userTurns = 0;
    let firstTitle = doc?.title || '';
    let tokens = 0;
    let sawTokens = false;
    let model = '';
    for (const m of msgs) {
      if (!m || typeof m !== 'object') continue;
      if (m.type === 'user') {
        userTurns++;
        if (!firstTitle && typeof m.content === 'string') firstTitle = m.content;
      }
      if (!model && typeof m.model === 'string') model = m.model;
      if (m.tokens && typeof m.tokens === 'object') {
        const sum = Number.isFinite(Number(m.tokens.total))
          ? Number(m.tokens.total)
          : (Number(m.tokens.input) || 0) + (Number(m.tokens.output) || 0) + (Number(m.tokens.cached) || 0) + (Number(m.tokens.thoughts) || 0);
        tokens += Math.max(0, sum);
        sawTokens = true;
      }
    }
    addActivityRecord(buckets, cf.root, {
      runtime: 'gemini',
      sessionId: doc?.sessionId || path.basename(cf.path, '.json'),
      title: firstTitle || 'Gemini CLI session',
      updatedAtMs: normalizeTimestampMs(doc?.lastUpdated) || cf.mtimeMs,
      tokens: sawTokens ? tokens : undefined,
      tokenKnown: sawTokens,
      humanTurns: userTurns,
      humanMeasured: true,
      model
    });
  }
}

function collectAgyActivity(homeDir, buckets, { snapshotRoot }) {
  const handle = openSnapshotSqlite(homeDir, 'conversation_summaries.db', {
    conversation_summaries: ['conversation_id', 'title', 'last_modified_time', 'workspace_uris']
  }, snapshotRoot);
  if (!handle) return;
  try {
    const rows = handle.db.prepare(`
      SELECT conversation_id, substr(title, 1, 200) AS title, substr(preview, 1, 200) AS preview,
             last_modified_time, substr(workspace_uris, 1, 4096) AS workspace_uris,
             substr(agent_name, 1, 80) AS agent_name
      FROM conversation_summaries
      ORDER BY last_modified_time DESC
      LIMIT 400
    `).all();
    for (const r of rows) {
      if (typeof r.workspace_uris !== 'string' || !r.workspace_uris.trim()) continue;
      let uris;
      try { uris = JSON.parse(r.workspace_uris); } catch { continue; }
      if (!Array.isArray(uris)) continue;
      for (const uri of uris) {
        const canon = normalizePathKey(uri);
        if (!isUsefulProjectPath(canon)) continue;
        addActivityRecord(buckets, canon, {
          runtime: 'agy',
          sessionId: r.conversation_id,
          title: r.title || r.preview || 'Antigravity conversation',
          updatedAtMs: r.last_modified_time,
          model: r.agent_name || ''
        });
      }
    }
  } finally {
    handle.close();
  }
}

function collectWorkBuddyActivity(homeDir, runtime, buckets, { snapshotRoot }) {
  const handle = openSnapshotSqlite(homeDir, 'workbuddy.db', {
    sessions: ['id', 'cwd', 'title', 'updated_at']
  }, snapshotRoot);
  if (!handle) return;
  try {
    const cols = new Set(handle.db.prepare('PRAGMA table_info(sessions)').all().map(c => c.name));
    const whereDeleted = cols.has('deleted_at') ? 'deleted_at IS NULL AND ' : '';
    const rows = handle.db.prepare(`
      SELECT id, cwd, substr(${cols.has('custom_title') ? 'COALESCE(custom_title, title)' : 'title'}, 1, 180) AS title,
             updated_at, ${cols.has('model') ? 'substr(model, 1, 80)' : "''"} AS model
      FROM sessions
      WHERE ${whereDeleted} cwd IS NOT NULL AND cwd != ''
      ORDER BY updated_at DESC
      LIMIT 300
    `).all();
    for (const r of rows) {
      const canon = normalizePathKey(r.cwd);
      if (!isUsefulProjectPath(canon)) continue;
      addActivityRecord(buckets, canon, {
        runtime,
        sessionId: r.id,
        title: r.title || `${runtimeLabel(runtime)} session`,
        updatedAtMs: r.updated_at,
        model: r.model || ''
      });
    }
  } finally {
    handle.close();
  }
}

function collectGrokOrKimiActivity(homeDir, runtime, buckets, { budget }) {
  const sessionsDir = safeOwnedDir(path.join(homeDir, 'sessions'));
  if (!sessionsDir) return;
  const targetName = runtime === 'grok' ? 'summary.json' : 'state.json';
  const stack = [{ dir: sessionsDir, depth: 0 }];
  const maxBytes = Number.isFinite(budget?.maxBytes) && budget.maxBytes > 0 ? budget.maxBytes : MAX_TOTAL_SCAN_BYTES;
  while (stack.length && !budget.timedOut() && budget.bytes < maxBytes) {
    const { dir, depth } = stack.pop();
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of list) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 3) {
        stack.push({ dir: full, depth: depth + 1 });
      } else if (entry.isFile() && entry.name === targetName) {
        const raw = safeReadSmallText(full, 16 * 1024);
        if (!raw) continue;
        budget.bytes += Buffer.byteLength(raw, 'utf8');
        let doc;
        try { doc = JSON.parse(raw); } catch { continue; }
        if (doc?.archived === true) continue;
        const cwd = runtime === 'grok' ? doc?.info?.cwd : doc?.cwd;
        const canon = normalizePathKey(cwd);
        if (!isUsefulProjectPath(canon)) continue;
        addActivityRecord(buckets, canon, {
          runtime,
          sessionId: (runtime === 'grok' ? doc?.info?.id : doc?.id) || path.basename(dir),
          title: (runtime === 'grok' ? (doc?.generated_title || doc?.session_summary) : doc?.custom?.title) || `${runtimeLabel(runtime)} session`,
          updatedAtMs: doc?.updated_at || doc?.updatedAt || doc?.last_active_at || 0,
          model: doc?.current_model_id || doc?.model_id || doc?.model || ''
        });
      }
    }
  }
}

function collectWorkspaceStudioActivity(workspace, buckets) {
  if (!workspace || typeof workspace.repository?.listEntities !== 'function') return;
  try {
    const projects = workspace.repository.listEntities({ spaceId: 'personal', type: 'Project' })
      .filter(p => p && !p.deletedAt && !p.archivedAt);
    const roots = workspace.repository.listEntities({ spaceId: 'personal', type: 'RootBinding' })
      .filter(r => r && !r.revokedAt && !r.deletedAt && !r.archivedAt && r.canonicalPath);
    const rootsById = new Map(roots.map(r => [r.id, r]));
    const threads = workspace.repository.listEntities({ spaceId: 'personal', type: 'Thread' })
      .filter(t => t && !t.deletedAt && !t.archivedAt);
    const rootRels = workspace.repository.queryRelations({ spaceId: 'personal', predicate: 'project_binds_root' }) || [];
    const projToPaths = new Map();
    for (const rel of rootRels) {
      if (rel.endedAt || rel.subjectRef?.type !== 'Project' || rel.objectRef?.type !== 'RootBinding') continue;
      const root = rootsById.get(rel.objectRef.id);
      if (!root) continue;
      const list = projToPaths.get(rel.subjectRef.id) || [];
      list.push(root.canonicalPath);
      projToPaths.set(rel.subjectRef.id, list);
    }
    for (const thread of threads) {
      const paths = projToPaths.get(thread.primaryProjectId) || [];
      for (const p of paths) {
        addActivityRecord(buckets, p, {
          runtime: 'studio',
          sessionId: thread.id,
          title: thread.title || 'Studio session',
          updatedAtMs: thread.updatedAt || thread.createdAt
        });
      }
    }
    for (const proj of projects) {
      const paths = projToPaths.get(proj.id) || [];
      for (const p of paths) {
        const bucket = addActivityRecord(buckets, p, { runtime: 'studio', sessionCount: 0, updatedAtMs: proj.updatedAt || proj.createdAt });
        if (bucket && !bucket.agents.has('studio')) {
          bucket.agents.set('studio', { runtime: 'studio', label: runtimeLabel('studio'), sessions: 0 });
        }
      }
    }
  } catch {}
}

function collectLocalAgentActivity({
  agentHomes = [],
  workspace = null,
  insightsBundle = null,
  snapshotRoot = null,
  timeBudgetMs = 600,
  maxBytes = MAX_TOTAL_SCAN_BYTES,
  maxFiles = null,
  maxSessionsPerRoot = 5
} = {}) {
  const buckets = new Map();
  const startedAt = Date.now();
  const resolvedMaxBytes = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MAX_TOTAL_SCAN_BYTES;
  const resolvedMaxSessionsPerRoot = Number.isSafeInteger(maxSessionsPerRoot) && maxSessionsPerRoot > 0 ? maxSessionsPerRoot : 5;
  const budget = {
    bytes: 0,
    maxBytes: resolvedMaxBytes,
    maxFiles: Number.isFinite(maxFiles) && maxFiles > 0 ? Math.floor(maxFiles) : null,
    maxSessionsPerRoot: resolvedMaxSessionsPerRoot,
    timedOut: () => (Date.now() - startedAt) > timeBudgetMs
  };
  const insightsBySessionId = new Map();
  if (insightsBundle && Array.isArray(insightsBundle.sessions)) {
    for (const s of insightsBundle.sessions) {
      if (s && s.nativeId) insightsBySessionId.set(String(s.nativeId), s);
    }
  }

  collectWorkspaceStudioActivity(workspace, buckets);

  const visitedHomes = new Set();
  for (const home of Array.isArray(agentHomes) ? agentHomes : []) {
    if (budget.timedOut()) break;
    if (!home || typeof home.path !== 'string' || !path.isAbsolute(home.path)) continue;
    const realHome = safeOwnedDir(home.path);
    if (!realHome) continue;
    const runtime = String(home.runtime || '').toLowerCase();
    const visitKey = `${runtime}:${realHome}`;
    if (visitedHomes.has(visitKey)) continue;
    visitedHomes.add(visitKey);
    try {
      if (runtime === 'codex') {
        const sourceId = 'codex-source-' + createHash('sha256').update(realHome).digest('hex').slice(0, 32);
        const base = path.basename(realHome);
        const accountLabel = home.label || (base === '.codex' ? 'Codex' : `Codex · ${base}`);
        collectCodexHomeActivity(realHome, buckets, { sourceId, accountLabel, snapshotRoot, budget,
          insightsBySessionId: insightsBundle?.sourceId === sourceId ? insightsBySessionId : new Map() });
      }
      else if (runtime === 'opencode' || runtime === 'zcode') collectOpenCodeActivity(realHome, runtime, buckets, { snapshotRoot, budget });
      else if (runtime === 'claude') collectClaudeActivity(realHome, buckets, { budget });
      else if (runtime === 'gemini') collectGeminiActivity(realHome, buckets, { budget });
      else if (runtime === 'agy') collectAgyActivity(realHome, buckets, { snapshotRoot });
      else if (runtime === 'workbuddy' || runtime === 'codebuddy') collectWorkBuddyActivity(realHome, runtime, buckets, { snapshotRoot });
      else if (runtime === 'grok' || runtime === 'kimi') collectGrokOrKimiActivity(realHome, runtime, buckets, { budget });
    } catch {}
  }

  return buckets;
}

function readGitBranch(canonicalPath) {
  try {
    const gitEntry = path.join(canonicalPath, '.git');
    const st = fs.lstatSync(gitEntry);
    let headPath = '';
    if (st.isDirectory() && !st.isSymbolicLink()) {
      headPath = path.join(gitEntry, 'HEAD');
    } else if (st.isFile() && !st.isSymbolicLink()) {
      const pointer = safeReadSmallText(gitEntry, 1024);
      const match = pointer?.match(/^gitdir:\s*([^\r\n]+)/);
      if (match) headPath = path.resolve(canonicalPath, match[1].trim(), 'HEAD');
    }
    if (!headPath) return '';
    const headRaw = safeReadSmallText(headPath, 1024);
    if (!headRaw) return '';
    const refMatch = headRaw.match(/^ref:\s*refs\/heads\/([^\r\n]+)/);
    if (refMatch) return cleanString(refMatch[1].trim(), 80);
    return cleanString(headRaw.trim().slice(0, 12), 24);
  } catch {
    return '';
  }
}

function inspectProjectSummary(canonicalPath, project = {}) {
  const realDir = safeOwnedDir(canonicalPath);
  const summary = {
    canonicalPath: realDir || (typeof canonicalPath === 'string' ? canonicalPath : ''),
    gitBranch: '',
    manifests: Array.isArray(project.manifests) ? [...project.manifests] : [],
    packageDescription: '',
    scripts: [],
    readmeTitle: '',
    readmeExcerpt: '',
    ruleFiles: [],
    topEntries: [],
    rootVisibleFileCount: null,
    dirMtimeMs: 0
  };
  if (!realDir) return summary;
  try {
    const dirStat = fs.lstatSync(realDir);
    summary.dirMtimeMs = Number(dirStat.mtimeMs) || 0;
  } catch {}

  summary.gitBranch = readGitBranch(realDir);

  let entries = [];
  try {
    entries = fs.readdirSync(realDir, { withFileTypes: true })
      .filter(e => !e.isSymbolicLink() && !/^(?:\.git|node_modules|dist|build|coverage|\.venv|venv|__pycache__|\.next|out)$/i.test(e.name))
      .filter(e => !/(?:^\.env(?:\.|$)|credentials?|secrets?|tokens?|password|auth\.json|id_rsa|id_ed25519|\.pem$|\.key$)/i.test(e.name));
  } catch {
    return summary;
  }

  const dirs = entries.filter(e => e.isDirectory()).map(e => e.name + '/').sort((a, b) => a.localeCompare(b));
  const files = entries.filter(e => e.isFile()).map(e => e.name).sort((a, b) => a.localeCompare(b));
  summary.rootVisibleFileCount = files.length;
  summary.topEntries = [...dirs.slice(0, 10), ...files.slice(0, 8)].slice(0, 16);

  const rulePattern = /^(?:AGENTS|CLAUDE|GEMINI|MEMORY|HANDOFF|CONTINUITY|OPENBOT-CURRENT)\.md$/i;
  summary.ruleFiles = files.filter(name => rulePattern.test(name));

  const pkgFile = files.find(name => name === 'package.json');
  if (pkgFile) {
    if (!summary.manifests.includes('package.json')) summary.manifests.push('package.json');
    const rawPkg = safeReadSmallText(path.join(realDir, pkgFile), MAX_META_READ_BYTES);
    if (rawPkg) {
      try {
        const parsed = JSON.parse(rawPkg);
        if (typeof parsed.description === 'string') summary.packageDescription = cleanString(parsed.description, 220);
        if (parsed.scripts && typeof parsed.scripts === 'object') {
          summary.scripts = Object.keys(parsed.scripts).slice(0, 8).map(k => cleanString(k, 40)).filter(Boolean);
        }
      } catch {}
    }
  }

  const readmeFile = files.find(name => /^readme(?:\.md|\.txt)?$/i.test(name));
  if (readmeFile) {
    const rawReadme = safeReadSmallText(path.join(realDir, readmeFile), MAX_META_READ_BYTES);
    if (rawReadme) {
      const heading = rawReadme.match(/^#\s+([^\r\n]+)/m);
      if (heading) summary.readmeTitle = cleanString(heading[1], 100);
      const paragraphLines = [];
      for (const line of rawReadme.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) {
          if (paragraphLines.length) break;
          continue;
        }
        if (/^(?:#|!\[|\[!\[|<img|<p|<div|<!--|---|\*\*\*|```)/i.test(trimmed)) continue;
        paragraphLines.push(trimmed.replace(/`+/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'));
        if (paragraphLines.join(' ').length >= 240) break;
      }
      summary.readmeExcerpt = cleanString(paragraphLines.join(' '), 260);
    }
  }

  return summary;
}

function markerToRuntime(marker) {
  const m = String(marker || '').replace(/^\./, '').toLowerCase();
  if (m === 'kimi-code') return 'kimi';
  if (m === 'cursor') return 'cursor-agent';
  return m;
}

function computeProjectPriority(metrics = {}, nowMs = Date.now()) {
  const lastActiveAt = Number(metrics.lastActiveAt) || 0;
  const sessionCount = Math.max(0, Number(metrics.sessionCount) || 0);
  const tokenTotal = Math.max(0, Number(metrics.tokenTotal) || 0);
  const humanInterventions = Math.max(0, Number(metrics.humanInterventions) || 0);
  const agentCount = Math.max(0, Number(metrics.agentCount) || 0);
  const markerCount = Math.max(0, Number(metrics.markerCount) || 0);

  let recency = 0;
  if (lastActiveAt > 0) {
    const ageDays = Math.max(0, (nowMs - lastActiveAt) / 86400000);
    recency = ageDays <= 1 ? 35 : Math.round(35 * Math.exp(-ageDays / 21));
  }
  const sessions = sessionCount > 0 ? Math.round(20 * Math.min(1, Math.log10(1 + sessionCount) / Math.log10(101))) : 0;
  const tokens = tokenTotal > 0 ? Math.round(20 * Math.min(1, Math.log10(1 + tokenTotal) / Math.log10(1e9 + 1))) : 0;
  const interventions = humanInterventions > 0 ? Math.round(15 * Math.min(1, Math.log10(1 + humanInterventions) / Math.log10(201))) : 0;
  const agents = agentCount > 0
    ? Math.min(10, agentCount * 3)
    : markerCount > 0 ? Math.min(2, markerCount) : 0;

  const score = Math.min(100, Math.max(0, recency + sessions + tokens + interventions + agents));
  const tier = score >= 65 ? 'high' : score >= 35 ? 'medium' : 'normal';

  const reasons = [];
  if (recency >= 26) reasons.push('最近活跃');
  if (agentCount >= 2) reasons.push(`${agentCount} 个 Agent`);
  if (sessionCount >= 10) reasons.push('高频会话');
  if (tokenTotal >= 5000000) reasons.push('高 Token 投入');
  if (humanInterventions >= 15) reasons.push('高频人工干预');
  if (!reasons.length && lastActiveAt > 0) reasons.push('近期有活动');

  return {
    score,
    tier,
    breakdown: { recency, sessions, tokens, interventions, agents },
    reasons: reasons.slice(0, 3)
  };
}

function sortDiscoveryProjects(projects, sortBy = 'priority') {
  const list = Array.isArray(projects) ? projects.slice() : [];
  const metricNum = (p, k) => Number(p?.metrics?.[k]) || 0;
  const prioNum = p => Number(p?.priority?.score) || 0;
  const nameCmp = (a, b) => String(a?.name || '').localeCompare(String(b?.name || ''));

  list.sort((a, b) => {
    if (sortBy === 'recent') {
      return (metricNum(b, 'lastActiveAt') - metricNum(a, 'lastActiveAt')) || (prioNum(b) - prioNum(a)) || nameCmp(a, b);
    }
    if (sortBy === 'sessions') {
      return (metricNum(b, 'sessionCount') - metricNum(a, 'sessionCount')) || (metricNum(b, 'lastActiveAt') - metricNum(a, 'lastActiveAt')) || nameCmp(a, b);
    }
    if (sortBy === 'tokens') {
      return (metricNum(b, 'tokenTotal') - metricNum(a, 'tokenTotal')) || (metricNum(b, 'lastActiveAt') - metricNum(a, 'lastActiveAt')) || nameCmp(a, b);
    }
    if (sortBy === 'interventions') {
      return (metricNum(b, 'humanInterventions') - metricNum(a, 'humanInterventions')) || (metricNum(b, 'lastActiveAt') - metricNum(a, 'lastActiveAt')) || nameCmp(a, b);
    }
    if (sortBy === 'agents') {
      return (metricNum(b, 'agentCount') - metricNum(a, 'agentCount')) || (metricNum(b, 'sessionCount') - metricNum(a, 'sessionCount')) || nameCmp(a, b);
    }
    return (prioNum(b) - prioNum(a)) ||
      (metricNum(b, 'lastActiveAt') - metricNum(a, 'lastActiveAt')) ||
      (metricNum(b, 'sessionCount') - metricNum(a, 'sessionCount')) ||
      nameCmp(a, b);
  });
  return list;
}

function normalizeMatchToken(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\b(?:bot|助手|机器人)\b/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
}

function resolveBotCandidate(botList, targetId) {
  const wanted = String(targetId || '').trim();
  if (!wanted || !Array.isArray(botList)) return null;
  return botList.find(b => b && (
    String(b.ref?.id || '') === wanted ||
    String(b.botId || '') === wanted ||
    String(b.id || '') === wanted
  )) || null;
}

function pickRecommendedBot(project, bots, rawBots = [], defaultBotId = '') {
  const existing = Array.isArray(project.existingProjects) ? project.existingProjects : [];
  for (const ep of existing) {
    if (Array.isArray(ep?.bots) && ep.bots.length === 1 && ep.bots[0]?.ref?.id) {
      const matched = resolveBotCandidate(bots, ep.bots[0].ref.id);
      if (matched) {
        return {
          botRef: matched.ref,
          botId: matched.botId || matched.ref.id,
          botName: matched.name,
          matchKind: 'binding',
          reason: '已绑定该工程'
        };
      }
    }
  }

  const rootPaths = new Set((project.roots || []).map(r => normalizePathKey(r.path)).filter(Boolean));
  for (const raw of Array.isArray(rawBots) ? rawBots : []) {
    if (!raw || !raw.id) continue;
    const ws = raw.workspace;
    const wsPath = normalizePathKey(typeof ws === 'string' ? ws : (ws?.canonicalPath || ws?.path || ''));
    if (wsPath && rootPaths.has(wsPath)) {
      const vis = resolveBotCandidate(bots, raw.id);
      if (vis) {
        return {
          botRef: vis.ref,
          botId: vis.botId || raw.id,
          botName: vis.name,
          matchKind: 'path',
          reason: '工作目录匹配'
        };
      }
    }
  }

  const projToken = normalizeMatchToken(project.name);
  if (projToken.length >= 3) {
    for (const vis of Array.isArray(bots) ? bots : []) {
      const botToken = normalizeMatchToken(vis.name);
      if (botToken.length >= 3 && (botToken === projToken || botToken.includes(projToken) || projToken.includes(botToken))) {
        return {
          botRef: vis.ref,
          botId: vis.botId || vis.ref.id,
          botName: vis.name,
          matchKind: 'name',
          reason: 'Bot 名称匹配'
        };
      }
    }
  }

  if (defaultBotId) {
    const defBot = resolveBotCandidate(bots, defaultBotId);
    if (defBot) {
      return {
        botRef: defBot.ref,
        botId: defBot.botId || defBot.ref.id,
        botName: defBot.name,
        matchKind: 'current',
        reason: '当前选中 Bot'
      };
    }
  }
  return null;
}

function enrichPreviewProjects({
  projects = [],
  bots = [],
  rawBots = [],
  workspace = null,
  agentHomes = [],
  insightsBundle = null,
  defaultBotId = '',
  activityBuckets = null,
  snapshotRoot = null,
  maxRecentSessions = 5,
  nowMs = Date.now()
} = {}) {
  const buckets = activityBuckets instanceof Map
    ? activityBuckets
    : collectLocalAgentActivity({ agentHomes, workspace, insightsBundle, snapshotRoot });

  // When cached agent-home buckets are supplied without Studio activity, overlay fresh
  // read-only workspace Studio activity without mutating the caller's cached Map.
  const studioBuckets = new Map();
  if (activityBuckets instanceof Map && workspace) {
    const hasStudioInCache = [...activityBuckets.values()].some(b => b && b.agents instanceof Map && b.agents.has('studio'));
    if (!hasStudioInCache) {
      collectWorkspaceStudioActivity(workspace, studioBuckets);
    }
  }

  // Assign each activity cwd to the deepest matching discovered project root (avoids double counting parent + nested repos)
  const rootEntries = [];
  for (const proj of projects) {
    for (const r of Array.isArray(proj.roots) ? proj.roots : []) {
      if (r.status && r.status !== 'ready') continue;
      const canon = normalizePathKey(r.path);
      if (canon) rootEntries.push({ projectId: proj.id, path: canon });
    }
  }
  rootEntries.sort((a, b) => b.path.length - a.path.length);

  const bucketsByProject = new Map();
  const assignBucket = (cwd, bucket) => {
    const matched = rootEntries.find(entry => cwd === entry.path || cwd.startsWith(entry.path + path.sep));
    if (!matched) return;
    const list = bucketsByProject.get(matched.projectId) || [];
    list.push(bucket);
    bucketsByProject.set(matched.projectId, list);
  };
  for (const [cwd, bucket] of buckets.entries()) assignBucket(cwd, bucket);
  for (const [cwd, bucket] of studioBuckets.entries()) assignBucket(cwd, bucket);

  const enriched = projects.map(project => {
    const primaryRoot = (project.roots || []).find(r => !r.status || r.status === 'ready')?.path || '';
    const summary = primaryRoot ? inspectProjectSummary(primaryRoot, project) : {
      canonicalPath: '', gitBranch: '', manifests: [], packageDescription: '', scripts: [],
      readmeTitle: '', readmeExcerpt: '', ruleFiles: [], topEntries: [], rootVisibleFileCount: null, dirMtimeMs: 0
    };

    const matchedBuckets = bucketsByProject.get(project.id) || [];
    const agentsMap = new Map();
    const sessionKeys = new Set();
    let aggregateSessionCount = 0;
    let tokenTotal = 0;
    let tokenKnownSessions = 0;
    let tokenEstimated = false;
    let humanInterventions = 0;
    let humanMeasuredSessions = 0;
    let humanFloorSessions = 0;
    let lastActiveAt = summary.dirMtimeMs || 0;
    let gitBranch = summary.gitBranch || '';
    const recentSessions = [];

    for (const b of matchedBuckets) {
      if (b.lastActiveAt > lastActiveAt) lastActiveAt = b.lastActiveAt;
      if (!gitBranch && b.gitBranch) gitBranch = b.gitBranch;
      tokenTotal += b.tokenTotal || 0;
      tokenKnownSessions += b.tokenKnownSessions || 0;
      if (b.tokenEstimated) tokenEstimated = true;
      humanInterventions += b.humanInterventions || 0;
      humanMeasuredSessions += b.humanMeasuredSessions || 0;
      humanFloorSessions += b.humanFloorSessions || 0;
      const bKeys = b.sessionKeys instanceof Set ? b.sessionKeys : new Set();
      for (const sk of bKeys) sessionKeys.add(sk);
      const bAgg = Number.isFinite(b.aggregateSessionCount)
        ? b.aggregateSessionCount
        : (bKeys.size === 0 ? (b.sessionCount || 0) : Math.max(0, (b.sessionCount || 0) - bKeys.size));
      aggregateSessionCount += bAgg;
      for (const [rt, ag] of b.agents.entries()) {
        const cur = agentsMap.get(rt) || { runtime: rt, label: ag.label, sessions: 0 };
        cur.sessions += ag.sessions;
        agentsMap.set(rt, cur);
      }
      for (const rs of b.recentSessions) recentSessions.push(rs);
    }
    const sessionCount = aggregateSessionCount + sessionKeys.size;

    const activeAgents = [...agentsMap.values()].filter(agent => agent.sessions > 0)
      .sort((a, b) => b.sessions - a.sessions || a.label.localeCompare(b.label));
    const markerAgents = [...new Set((project.agentMarkers || []).map(markerToRuntime))].filter(Boolean);
    recentSessions.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
    const dedupRecentSessions = [];
    const seenSessionIds = new Set();
    const recentCap = Number.isSafeInteger(maxRecentSessions) && maxRecentSessions > 0 ? maxRecentSessions : 5;
    for (const rs of recentSessions) {
      const k = `${rs.sourceId || rs.runtime}:${rs.id}`;
      if (seenSessionIds.has(k)) continue;
      seenSessionIds.add(k);
      dedupRecentSessions.push(rs);
      if (dedupRecentSessions.length >= recentCap) break;
    }

    const tokenStatus = tokenKnownSessions > 0
      ? (tokenEstimated || tokenKnownSessions < sessionCount ? 'partial' : 'measured')
      : 'unavailable';
    const humanInterventionsSource = sessionCount > 0 && humanMeasuredSessions >= sessionCount && humanFloorSessions === 0
      ? 'measured'
      : humanMeasuredSessions > 0
        ? 'mixed'
        : humanInterventions > 0
          ? 'session-floor'
          : 'unavailable';

    const metrics = {
      lastActiveAt,
      lastActiveIso: lastActiveAt ? new Date(lastActiveAt).toISOString() : null,
      sessionCount,
      agentCount: activeAgents.length,
      activeAgents,
      markerAgents,
      markerCount: markerAgents.length,
      tokenTotal: tokenKnownSessions > 0 ? tokenTotal : 0,
      tokenKnownSessions,
      tokenStatus,
      humanInterventions,
      humanMeasuredSessions,
      humanFloorSessions,
      humanInterventionsSource,
      recentSessions: dedupRecentSessions
    };
    const priority = computeProjectPriority(metrics, nowMs);
    if (gitBranch && !summary.gitBranch) summary.gitBranch = gitBranch;

    return {
      ...project,
      metrics,
      priority,
      summary,
      recommendedBot: pickRecommendedBot(project, bots, rawBots, defaultBotId)
    };
  });

  return sortDiscoveryProjects(enriched, 'priority');
}

module.exports = {
  collectLocalAgentActivity,
  inspectProjectSummary,
  computeProjectPriority,
  sortDiscoveryProjects,
  enrichPreviewProjects,
  normalizePathKey,
  normalizeTimestampMs,
  runtimeLabel,
  isUsefulProjectPath
};
