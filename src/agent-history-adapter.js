'use strict';
// Read-only local import. Never executes a CLI, follows project instructions,
// opens credentials, returns reasoning/tool payloads, or writes source stores.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { CATALOG } = require('./agent-history-catalog');
const { effectiveKimiCodeHome, locateKimiNativeSource } = require('./kimi-native-session');
const { effectiveClaudeConfigDir, locateClaudeNativeSource } = require('./claude-native-session');
const { isAllowedAntigravityHome, locateAntigravityNativeSource } = require('./antigravity-native-session');
const { createCodexHistoryAdapter, collectProjectDirectories, limitProjectDirectories,
  readOnlyFiles: { safeRead, ownedFile, stamp, openDb } } = require('./codex-history/index.cjs');
const { redactSecrets } = require('./secret-redactor');
const { sessionPreview } = require('./history-session-preview');

const hash = value => createHash('sha256').update(String(value)).digest('hex');
const fail = code => { throw Object.assign(new Error(code), { code }); };
const text = (s, n = 256) => typeof s === 'string' ? s.slice(0, n) : null;
const iso = value => {
  const n = typeof value === 'string' && !/^\d+$/.test(value) ? Date.parse(value) : Number(value);
  return value != null && Number.isFinite(n) && Math.abs(n) < 8640000000000000
    ? new Date(n < 1e11 ? n * 1000 : n).toISOString()
    : null;
};
const MAX_THREADS = 2000;
const MAX_ENTRIES = 12000;
const MAX_BYTES = 16 * 1024 * 1024;
const PAGE_BYTES = 2 * 1024 * 1024;
const HEADER_SCAN_MAX = 512 * 1024;

function canonicalCwd(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || !path.isAbsolute(value)) return null;
  try { return fs.realpathSync(value); }
  catch { return path.resolve(value); }
}

function isUsefulProjectCwd(value) {
  if (typeof value !== 'string' || !value || !path.isAbsolute(value)) return false;
  const resolved = path.resolve(value);
  if (resolved === path.parse(resolved).root) return false;
  if (resolved === '/Volumes' || /^\/Volumes\/[^/]+$/.test(resolved)) return false;
  const homes = [];
  for (const candidate of [os.homedir(), process.env.HOME]) {
    if (typeof candidate === 'string' && path.isAbsolute(candidate)) {
      const r = path.resolve(candidate);
      if (!homes.includes(r)) homes.push(r);
      try {
        const real = fs.realpathSync(r);
        if (!homes.includes(real)) homes.push(real);
      } catch {}
    }
  }
  if (homes.includes(resolved)) return false;
  const tmpResolved = path.resolve(os.tmpdir());
  let tmpReal = '';
  try { tmpReal = fs.realpathSync(tmpResolved); } catch { tmpReal = ''; }
  const blockedExact = new Set([
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
    '/System',
    '/Library',
    '/Applications',
    tmpResolved,
    tmpReal,
    ...homes.map(h => path.join(h, 'Library'))
  ].filter(Boolean));
  if (blockedExact.has(resolved)) return false;
  const blockedPrefixes = [
    '/System' + path.sep,
    '/Library' + path.sep,
    '/private/tmp' + path.sep,
    ...homes.map(h => path.join(h, 'Library') + path.sep)
  ];
  // Block /tmp/* whenever os.tmpdir() is distinct (e.g. macOS /var/folders/.../T)
  // so Linux os.tmpdir()/<test-dir> fixtures continue working.
  if (tmpResolved !== '/tmp' && tmpReal !== '/tmp') {
    blockedPrefixes.push('/tmp' + path.sep);
  }
  if (blockedPrefixes.some(prefix => resolved.startsWith(prefix))) return false;
  if (process.platform === 'darwin' && /^\/Users\/[^/]+\/Library(?:\/|$)/.test(resolved)) {
    const insideTmp = resolved.startsWith(tmpResolved + path.sep) || (tmpReal && resolved.startsWith(tmpReal + path.sep));
    if (!insideTmp) return false;
  }
  if (/(?:^|\/)bot-benchmark-tmp(?:\/|$)/.test(resolved)) return false;
  return true;
}

function redactField(value, max) {
  if (typeof value !== 'string') return { text: null, hits: 0 };
  const cleaned = redactSecrets(value);
  return { text: cleaned.text.slice(0, max), hits: cleaned.hits };
}

function checked(home, file) {
  const rel = path.relative(home, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) fail('AGENT_HISTORY_UNSAFE_SOURCE');
  // Reject aliases in every source component (not merely the final file).
  let current = home;
  for (const part of ['', ...rel.split(path.sep).slice(0, -1)]) {
    if (part) current = path.join(current, part);
    const st = fs.lstatSync(current);
    if (!st.isDirectory() || st.isSymbolicLink() || (process.getuid && st.uid !== process.getuid())) fail('AGENT_HISTORY_UNSAFE_SOURCE');
  }
  if (fs.realpathSync(home) !== home) fail('AGENT_HISTORY_UNSAFE_SOURCE');
  return ownedFile(file);
}

function read(home, file, max = MAX_BYTES) { checked(home, file); return safeRead(file, max); }

function json(home, file) {
  try { return JSON.parse(read(home, file, 1024 * 1024)); }
  catch (e) { if (e.code) throw e; fail('AGENT_HISTORY_INVALID_JSON'); }
}

function budgetExpired(budget) {
  if (budget.deadlineAt === undefined || Date.now() < budget.deadlineAt) return false;
  budget.partial = true;
  return true;
}

function entries(home, base, depth, accept, budget) {
  const found = [];
  function visit(dir, left) {
    if (budgetExpired(budget) || !fs.existsSync(dir)) return;
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory() || (process.getuid && st.uid !== process.getuid())) {
      budget.partial = true;
      return;
    }
    if (fs.realpathSync(dir) !== dir) { budget.partial = true; return; }
    const stream = fs.opendirSync(dir);
    try {
      let e;
      while (!budgetExpired(budget) && (e = stream.readSync())) {
        if (++budget.entries > MAX_ENTRIES || found.length >= MAX_THREADS) { budget.partial = true; break; }
        if (e.isSymbolicLink()) { budget.partial = true; continue; }
        const f = path.join(dir, e.name);
        if (e.isFile() && accept(f)) found.push(f);
        else if (e.isDirectory() && left > 0 && !['subagents', 'node_modules', '.git'].includes(e.name)) visit(f, left - 1);
        if (budget.entries > MAX_ENTRIES) break;
      }
    } finally { stream.closeSync(); }
  }
  visit(path.join(home, base), depth);
  return found;
}

function prefix(home, file, budget, maxRead = 64 * 1024) {
  if (budgetExpired(budget)) return [];
  const st = checked(home, file);
  const size = Math.min(st.size, maxRead, MAX_BYTES - budget.bytes);
  if (size <= 0) { budget.partial = true; return []; }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (stamp(fs.fstatSync(fd)) !== stamp(st)) fail('AGENT_HISTORY_SOURCE_CHANGED');
    const b = Buffer.alloc(size);
    const n = fs.readSync(fd, b, 0, size, 0);
    budget.bytes += n;
    if (stamp(fs.fstatSync(fd)) !== stamp(st) || stamp(checked(home, file)) !== stamp(st)) fail('AGENT_HISTORY_SOURCE_CHANGED');
    return b.subarray(0, n).toString('utf8').split('\n').flatMap(line => {
      if (!line.trim()) return [];
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } finally { fs.closeSync(fd); }
}

function scanHeader(home, file, budget, maxRead = HEADER_SCAN_MAX) {
  if (budgetExpired(budget)) return [];
  const st = checked(home, file);
  const limit = Math.min(st.size, maxRead, MAX_BYTES - budget.bytes);
  if (limit <= 0) { budget.partial = true; return []; }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (stamp(fs.fstatSync(fd)) !== stamp(st)) fail('AGENT_HISTORY_SOURCE_CHANGED');
    const chunkSize = 64 * 1024;
    const records = [];
    let offset = 0;
    let carry = '';
    let hasCwd = false;
    let hasTitle = false;
    let hasUser = false;
    while (offset < limit && !budgetExpired(budget)) {
      const toRead = Math.min(chunkSize, limit - offset);
      const b = Buffer.alloc(toRead);
      const n = fs.readSync(fd, b, 0, toRead, offset);
      if (n <= 0) break;
      offset += n;
      budget.bytes += n;
      const chunk = carry + b.subarray(0, n).toString('utf8');
      const lines = chunk.split('\n');
      carry = offset < st.size ? (lines.pop() || '') : '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line);
          records.push(r);
          if (typeof r.cwd === 'string' && path.isAbsolute(r.cwd)) hasCwd = true;
          if (r.type === 'custom-title' && typeof r.customTitle === 'string') hasTitle = true;
          if (['user', 'message'].includes(r.type) && (r.message?.role === 'user' || r.role === 'user')) hasUser = true;
        } catch {}
      }
      if (offset >= 64 * 1024 && hasCwd && (hasUser || hasTitle)) break;
    }
    if (carry.trim() && offset >= st.size) {
      try { records.push(JSON.parse(carry)); } catch {}
    }
    if (stamp(fs.fstatSync(fd)) !== stamp(st) || stamp(checked(home, file)) !== stamp(st)) fail('AGENT_HISTORY_SOURCE_CHANGED');
    return records;
  } finally { fs.closeSync(fd); }
}

function contentText(content) {
  if (typeof content === 'string') {
    const cleaned = redactSecrets(content);
    return {
      text: cleaned.text.slice(0, 32768),
      truncated: cleaned.text.length > 32768,
      ...(cleaned.hits ? { redactions: cleaned.hits } : {})
    };
  }
  if (!Array.isArray(content)) return { text: '', truncated: false };
  const parts = content
    .filter(c => c && c.synthetic !== true && c.ignored !== true && ['text', 'input_text', 'output_text'].includes(c.type) && typeof c.text === 'string')
    .map(c => c.text);
  const joined = parts.join('\n');
  const cleaned = redactSecrets(joined);
  const omitted = content.some(c => c && !['text', 'input_text', 'output_text', 'think', 'thinking', 'reasoning'].includes(c.type));
  return {
    text: cleaned.text.slice(0, 32768),
    truncated: cleaned.text.length > 32768,
    omitted,
    ...(cleaned.hits ? { redactions: cleaned.hits } : {})
  };
}

function geminiContentText(record) {
  const raw = record?.content;
  const hasTools = Array.isArray(record?.toolCalls) && record.toolCalls.length > 0;
  if (typeof raw === 'string') {
    const cleaned = redactSecrets(raw);
    return {
      text: cleaned.text.slice(0, 32768),
      truncated: cleaned.text.length > 32768,
      ...(hasTools ? { omitted: true } : {}),
      ...(cleaned.hits ? { redactions: cleaned.hits } : {})
    };
  }
  if (!Array.isArray(raw)) {
    return { text: '', truncated: false, ...(hasTools ? { omitted: true } : {}) };
  }
  const parts = [];
  let omitted = hasTools;
  for (const part of raw) {
    if (typeof part === 'string') { parts.push(part); continue; }
    if (!part || typeof part !== 'object') continue;
    if (part.thought === true || ['thought', 'thinking', 'reasoning', 'functionCall', 'functionResponse', 'tool_use', 'tool_result'].includes(part.type)) {
      if (!['thought', 'thinking', 'reasoning'].includes(part.type) && part.thought !== true) omitted = true;
      continue;
    }
    if (typeof part.text === 'string') parts.push(part.text);
    else omitted = true;
  }
  const cleaned = redactSecrets(parts.join('\n'));
  return {
    text: cleaned.text.slice(0, 32768),
    truncated: cleaned.text.length > 32768,
    omitted,
    ...(cleaned.hits ? { redactions: cleaned.hits } : {})
  };
}

function grokRawText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(c => c && c.synthetic !== true && c.ignored !== true && ['text', 'input_text', 'output_text'].includes(c.type) && typeof c.text === 'string')
    .map(c => c.text)
    .join('\n');
}

function isGrokContextPreamble(record) {
  if (record.type !== 'user' || record.prompt_index !== undefined) return false;
  if (Array.isArray(record.content) && record.content.some(c => c && !['text', 'input_text', 'output_text'].includes(c.type))) return false;
  return /^\s*<user_info>[\s\S]*?<\/user_info>(?:\s*<rules>[\s\S]*?<\/rules>)?\s*$/.test(grokRawText(record.content));
}

function unwrapGrokUserQuery(type, content) {
  if (type !== 'user') return content;
  const unwrap = value => {
    if (typeof value !== 'string') return value;
    const match = value.match(/^\s*<user_query>\r?\n?([\s\S]*?)\r?\n?<\/user_query>\s*$/);
    return match ? match[1] : value;
  };
  if (typeof content === 'string') return unwrap(content);
  if (!Array.isArray(content)) return content;
  return content.map(part => part && typeof part === 'object' && typeof part.text === 'string'
    ? { ...part, text: unwrap(part.text) }
    : part);
}

function message(record, reader, index) {
  let m, meta = {};
  if (reader === 'buddy' && record.type === 'message') m = record;
  if (reader === 'kimi' && record.type === 'agent.message.appended') { m = record.message?.message; meta = record.message?.meta || {}; }
  if (reader === 'pi' && record.type === 'message') m = record.message;
  if (reader === 'claude' && ['user', 'assistant'].includes(record.type) && !record.isMeta && !record.isSidechain) m = record.message;
  if (reader === 'grok') {
    if (!record || typeof record !== 'object' || Array.isArray(record) || record.synthetic_reason || record.synthetic === true || record.isMeta === true) return null;
    if (!['user', 'assistant'].includes(record.type)) return null;
    if (isGrokContextPreamble(record)) return null;
    const body = contentText(unwrapGrokUserQuery(record.type, record.content));
    if (!body.text && !body.omitted) return null;
    const model = text(record.model_id || record.model);
    return {
      id: text(record.id || record.uuid, 1024) || 'record-' + index,
      kind: record.type,
      ...body,
      timestamp: iso(record.timestamp || record.time || record.created_at),
      model,
      modelEvidence: model ? 'message-metadata' : 'unknown'
    };
  }
  if (reader === 'gemini') {
    if (!record || record.$set || ['info', 'error', 'session', 'main'].includes(record.type) || ['main', 'session'].includes(record.kind)) return null;
    const role = record.type === 'user' ? 'user' : ['gemini', 'model', 'assistant'].includes(record.type) ? 'assistant' : null;
    if (!role) return null;
    const body = geminiContentText(record);
    if (!body.text && !body.omitted) return null;
    return {
      id: text(record.id, 1024) || 'record-' + index,
      kind: role,
      ...body,
      timestamp: iso(record.timestamp || record.time),
      model: text(record.model),
      modelEvidence: record.model ? 'message-metadata' : 'unknown'
    };
  }
  if (!m || !['user', 'assistant'].includes(m.role) || (m.channel && !['final', 'commentary'].includes(m.channel))) return null;
  const body = contentText(m.content);
  if (!body.text && !body.omitted) return null;
  return {
    id: text(record.id || record.uuid || m.id || meta.userMessageId, 1024) || 'record-' + index,
    kind: m.role,
    ...body,
    timestamp: iso(record.timestamp || record.time || meta.createdAt),
    model: text(m.model || record.model),
    modelEvidence: m.model || record.model ? 'message-metadata' : 'unknown'
  };
}

function decodeWorkspaceUris(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson.trim()) return null;
  let arr;
  try { arr = JSON.parse(rawJson); } catch { return null; }
  if (!Array.isArray(arr)) return null;
  for (const uri of arr) {
    if (typeof uri !== 'string') continue;
    if (uri.startsWith('file://')) {
      try {
        const local = fileURLToPath(uri);
        const canon = canonicalCwd(local);
        if (canon) return canon;
      } catch {}
    } else if (path.isAbsolute(uri)) {
      const canon = canonicalCwd(uri);
      if (canon) return canon;
    }
  }
  return null;
}

function createAgentHistoryAdapter({ homes = [], snapshotRoot } = {}) {
  if (!Array.isArray(homes) || homes.length > 32) fail('AGENT_HISTORY_INVALID_SOURCES');
  const codex = createCodexHistoryAdapter({ homes: homes.filter(h => h.runtime === 'codex'), snapshotRoot });
  const sources = new Map();
  for (const entry of homes.filter(h => h.runtime !== 'codex')) {
    if (typeof entry.path !== 'string' || !path.isAbsolute(entry.path) || entry.path.includes('\0')) fail('AGENT_HISTORY_INVALID_SOURCES');
    const descriptor = CATALOG.find(c => c.runtime === entry.runtime && (!entry.directory || c.directory === entry.directory));
    if (!descriptor) fail('AGENT_HISTORY_INVALID_SOURCES');
    const home = path.resolve(entry.path);
    const id = entry.runtime + '-source-' + hash(home).slice(0, 32);
    if (!sources.has(id)) sources.set(id, { ...descriptor, ...entry, reader: descriptor.reader, home, id, label: text(entry.label) || descriptor.label });
  }
  // Distinct homes of the same agent must also be distinguishable in the UI.
  const labelCounts = new Map();
  const labelPositions = new Map();
  for (const s of sources.values()) labelCounts.set(s.label, (labelCounts.get(s.label) || 0) + 1);
  for (const s of sources.values()) {
    if (labelCounts.get(s.label) > 1) {
      const label = s.label;
      const n = (labelPositions.get(label) || 0) + 1;
      labelPositions.set(label, n);
      s.label = label + ' · ' + path.basename(s.home) + ' #' + n;
    }
  }
  const sourceFor = id => { const s = sources.get(id); if (!s) fail('AGENT_HISTORY_SOURCE_NOT_FOUND'); return s; };
  const publicSource = (s, extra = {}) => ({
    id: s.id,
    label: s.label,
    sourceType: s.runtime,
    readOnly: true,
    adapterVersion: 1,
    capabilities: {
      discover: true,
      browse: Boolean(s.reader),
      handoff: Boolean(s.reader),
      resume: ((s.reader === 'kimi' && s.home === effectiveKimiCodeHome()) ||
        (s.reader === 'claude' && s.home === effectiveClaudeConfigDir()) ||
        (s.reader === 'agy' && isAllowedAntigravityHome(s.home))) && ['available', 'partial'].includes(extra.status)
    },
    ...extra
  });

  function inspectThread(id, threadId) {
    if (id.startsWith('codex-source-')) return codex.inspectThread(id, threadId);
    const source = sourceFor(id);
    if (source.reader === 'kimi') return { readOnly: true, nativeSource: locateKimiNativeSource({ home: source.home, sourceId: id, threadId }) };
    if (source.reader === 'claude') return { readOnly: true, nativeSource: locateClaudeNativeSource({ home: source.home, sourceId: id, threadId }) };
    if (source.reader === 'agy') return { readOnly: true, nativeSource: locateAntigravityNativeSource({ home: source.home, sourceId: id, threadId, snapshotRoot }) };
    fail('AGENT_HISTORY_UNSUPPORTED_FORMAT');
  }

  function database(s, relative, shape, fn) {
    const f = path.join(s.home, relative);
    checked(s.home, f);
    for (const suffix of ['-wal', '-journal', '-shm']) if (fs.existsSync(f + suffix)) checked(s.home, f + suffix);
    const h = openDb(path.dirname(f), path.basename(f), shape, null, snapshotRoot);
    try { return fn(h.db); } finally { h.close(); }
  }

  function verifySource(s) {
    if (!fs.existsSync(s.home)) fail('AGENT_HISTORY_SOURCE_MISSING');
    const owner = fs.lstatSync(s.home);
    if (!owner.isDirectory() || owner.isSymbolicLink() || (process.getuid && owner.uid !== process.getuid()) || fs.realpathSync(s.home) !== s.home) {
      fail('AGENT_HISTORY_UNSAFE_SOURCE');
    }
    if (!s.reader) fail('AGENT_HISTORY_UNSUPPORTED_FORMAT');
  }

  function catalog(s, deadlineAt) {
    verifySource(s);
    const budget = { entries: 0, bytes: 0, partial: false, deadlineAt };
    const rows = [];
    const warnings = [];
    const push = (native, data, file = null) => {
      if (typeof native !== 'string' || !native || native.length > 512) return;
      rows.push({ ...data, nativeId: native, _file: file });
    };

    if (s.reader === 'buddy' || s.reader === 'claude' || s.reader === 'pi') {
      let indexed = new Map();
      if (s.runtime === 'workbuddy' && fs.existsSync(path.join(s.home, 'workbuddy.db'))) {
        try {
          const values = database(
            s,
            'workbuddy.db',
            { sessions: ['id', 'cwd', 'title', 'custom_title', 'created_at', 'updated_at', 'deleted_at', 'model'] },
            db => db.prepare('SELECT id,substr(cwd,1,8192) cwd,substr(title,1,160) title,substr(custom_title,1,160) custom_title,created_at,updated_at,deleted_at,substr(model,1,256) model FROM sessions WHERE length(id)<=512 ORDER BY updated_at DESC LIMIT 2001').all()
          );
          indexed = new Map(values.map(r => [r.id, r]));
          if (values.length > MAX_THREADS) budget.partial = true;
        } catch (e) { warnings.push(e.code || 'AGENT_HISTORY_INDEX_UNAVAILABLE'); }
      }
      const files = entries(s.home, s.reader === 'pi' ? 'sessions' : 'projects', 1, f => f.endsWith('.jsonl'), budget);
      for (const file of files) {
        if (budgetExpired(budget)) break;
        try {
          const records = scanHeader(s.home, file, budget);
          const session = records.find(r => r.type === 'session') || records.find(r => r.sessionId) || {};
          const native = s.reader === 'pi' ? session.id || path.basename(file, '.jsonl') : path.basename(file, '.jsonl');
          const row = indexed.get(native) || {};
          const first = records.map((r, i) => message(r, s.reader, i)).find(m => m?.kind === 'user');
          if (row.deleted_at) continue;
          if (records.some(r => r.sessionId && r.sessionId !== native)) { budget.partial = true; continue; }
          const st = checked(s.home, file);
          const cwdRecord = records.find(r => typeof r.cwd === 'string' && path.isAbsolute(r.cwd));
          const customTitleRecord = [...records].reverse().find(r => r.type === 'custom-title' && typeof r.customTitle === 'string');
          // Refuse lossy -Users-... hyphen dirname guessing when no cwd record exists.
          const rawCwd = text(row.cwd || (s.reader === 'claude' ? cwdRecord?.cwd : (cwdRecord?.cwd || session.cwd)), 8192);
          const resolvedCwd = rawCwd ? canonicalCwd(rawCwd) : null;
          const rawTitle = row.custom_title || customTitleRecord?.customTitle || row.title || first?.text || 'Untitled conversation';
          push(native, {
            cwd: resolvedCwd,
            title: redactField(rawTitle, 160).text || 'Untitled conversation',
            createdAt: iso(row.created_at || session.timestamp || records.find(r => r.timestamp)?.timestamp),
            updatedAt: iso(row.updated_at || st.mtimeMs),
            archived: false,
            model: text(row.model || records.find(r => r.message?.model || r.model)?.message?.model)
          }, file);
        } catch (e) {
          budget.partial = true;
          warnings.push(e.code || 'AGENT_HISTORY_FILE_UNAVAILABLE');
        }
      }
    } else if (s.reader === 'kimi') {
      const files = entries(s.home, 'sessions', 2, f => path.basename(f) === 'state.json', budget);
      for (const file of files) {
        if (budgetExpired(budget)) break;
        try {
          const stateStat = checked(s.home, file);
          budget.bytes += stateStat.size;
          if (budget.bytes > MAX_BYTES) { budget.partial = true; break; }
          const state = json(s.home, file);
          const native = path.basename(path.dirname(file));
          if (state.id !== native || !state.agents?.main) { budget.partial = true; continue; }
          const wire = path.join(path.dirname(file), 'agents', 'main', 'wire.jsonl');
          const records = fs.existsSync(wire) ? prefix(s.home, wire, budget) : [];
          const first = records.map((r, i) => message(r, 'kimi', i)).find(m => m?.kind === 'user');
          push(native, {
            cwd: canonicalCwd(text(state.cwd, 8192)),
            title: redactField(state.custom?.title || first?.text || 'Kimi conversation', 160).text || 'Kimi conversation',
            createdAt: iso(state.createdAt),
            updatedAt: iso(state.updatedAt),
            archived: state.archived === true,
            model: null
          }, wire);
        } catch (e) {
          budget.partial = true;
          warnings.push(e.code || 'AGENT_HISTORY_FILE_UNAVAILABLE');
        }
      }
    } else if (s.reader === 'hermes') {
      const values = database(
        s,
        'state.db',
        { sessions: ['id', 'cwd', 'title', 'started_at', 'model', 'archived'], messages: ['id', 'session_id', 'role', 'content', 'timestamp'] },
        db => db.prepare('SELECT id,substr(cwd,1,8192) cwd,substr(title,1,160) title,started_at,substr(model,1,256) model,archived FROM sessions WHERE length(id)<=512 ORDER BY started_at DESC LIMIT 2001').all()
      );
      for (const r of values.slice(0, MAX_THREADS)) {
        push(r.id, {
          cwd: canonicalCwd(r.cwd),
          title: redactField(r.title || 'Hermes conversation', 160).text || 'Hermes conversation',
          createdAt: iso(r.started_at),
          updatedAt: iso(r.started_at),
          archived: Boolean(r.archived),
          model: r.model
        });
      }
      if (values.length > MAX_THREADS) budget.partial = true;
    } else if (s.reader === 'opencode') {
      const relative = s.runtime === 'zcode' ? 'cli/db/db.sqlite' : 'opencode.db';
      const values = database(
        s,
        relative,
        { session: ['id', 'directory', 'title', 'time_created', 'time_updated', 'time_archived'], message: ['id', 'session_id', 'data', 'time_created'], part: ['id', 'message_id', 'session_id', 'data', 'time_created'] },
        db => db.prepare('SELECT id,substr(directory,1,8192) directory,substr(title,1,160) title,time_created,time_updated,time_archived FROM session WHERE length(id)<=512 ORDER BY time_updated DESC LIMIT 2001').all()
      );
      for (const r of values.slice(0, MAX_THREADS)) {
        push(r.id, {
          cwd: canonicalCwd(r.directory),
          title: redactField(r.title || 'Untitled conversation', 160).text || 'Untitled conversation',
          createdAt: iso(r.time_created),
          updatedAt: iso(r.time_updated),
          archived: Boolean(r.time_archived),
          model: null
        });
      }
      if (values.length > MAX_THREADS) budget.partial = true;
    } else if (s.reader === 'gemini') {
      const slugToRoot = new Map();
      const projectsJsonPath = path.join(s.home, 'projects.json');
      if (fs.existsSync(projectsJsonPath)) {
        try {
          const pj = json(s.home, projectsJsonPath);
          if (pj && typeof pj.projects === 'object' && !Array.isArray(pj.projects)) {
            for (const [rootPath, slug] of Object.entries(pj.projects)) {
              const canon = canonicalCwd(rootPath);
              if (canon && typeof slug === 'string' && slug) slugToRoot.set(slug, canon);
            }
          }
        } catch (e) {
          budget.partial = true;
          warnings.push(e.code || 'AGENT_HISTORY_INVALID_JSON');
        }
      }
      const files = entries(s.home, 'tmp', 2, f => /\/chats\/session-[^/]+\.jsonl?$/.test(f), budget);
      for (const file of files) {
        if (budgetExpired(budget)) break;
        try {
          const st = checked(s.home, file);
          const slugDir = path.dirname(path.dirname(file));
          const slug = path.basename(slugDir);
          const projectRootFile = path.join(slugDir, '.project_root');
          let resolvedCwd = null;
          if (fs.existsSync(projectRootFile)) {
            try {
              resolvedCwd = canonicalCwd(read(s.home, projectRootFile, 8192).trim());
            } catch (e) {
              budget.partial = true;
              warnings.push(e.code || 'AGENT_HISTORY_FILE_UNAVAILABLE');
            }
          }
          if (!resolvedCwd && slugToRoot.has(slug)) resolvedCwd = slugToRoot.get(slug);

          if (file.endsWith('.json')) {
            budget.bytes += st.size;
            if (budget.bytes > MAX_BYTES) { budget.partial = true; break; }
            const doc = json(s.home, file);
            const native = text(doc?.sessionId, 512) || path.basename(file, '.json');
            const msgs = Array.isArray(doc?.messages) ? doc.messages : [];
            const first = msgs.map((r, i) => message(r, 'gemini', i)).find(m => m?.kind === 'user');
            const modelMsg = msgs.find(r => typeof r?.model === 'string' && r.model);
            push(native, {
              cwd: resolvedCwd,
              title: redactField(doc?.title || first?.text || 'Gemini conversation', 160).text || 'Gemini conversation',
              createdAt: iso(doc?.startTime || st.birthtimeMs),
              updatedAt: iso(doc?.lastUpdated || st.mtimeMs),
              archived: false,
              model: text(modelMsg?.model)
            }, file);
          } else {
            const records = scanHeader(s.home, file, budget);
            const meta = records.find(r => r && (r.kind === 'main' || r.kind === 'session' || r.sessionId)) || {};
            const setMeta = [...records].reverse().find(r => r && r.$set && typeof r.$set === 'object');
            const native = text(meta.sessionId, 512) || path.basename(file, '.jsonl');
            if (records.some(r => r?.sessionId && r.sessionId !== native)) { budget.partial = true; continue; }
            const first = records.map((r, i) => message(r, 'gemini', i)).find(m => m?.kind === 'user');
            const modelRec = records.find(r => typeof r?.model === 'string' && r.model);
            push(native, {
              cwd: resolvedCwd,
              title: redactField(first?.text || 'Gemini conversation', 160).text || 'Gemini conversation',
              createdAt: iso(meta.startTime || records.find(r => r?.timestamp)?.timestamp),
              updatedAt: iso(setMeta?.$set?.lastUpdated || meta.lastUpdated || st.mtimeMs),
              archived: false,
              model: text(modelRec?.model)
            }, file);
          }
        } catch (e) {
          budget.partial = true;
          warnings.push(e.code || 'AGENT_HISTORY_FILE_UNAVAILABLE');
        }
      }
    } else if (s.reader === 'agy') {
      const dbPath = path.join(s.home, 'conversation_summaries.db');
      if (fs.existsSync(dbPath)) {
        try {
          const values = database(
            s,
            'conversation_summaries.db',
            { conversation_summaries: ['conversation_id', 'title', 'preview', 'last_modified_time', 'workspace_uris'] },
            db => db.prepare('SELECT conversation_id,substr(title,1,320) title,substr(preview,1,1024) preview,last_modified_time,substr(workspace_uris,1,8192) workspace_uris,status,substr(agent_name,1,256) agent_name,last_user_input_time FROM conversation_summaries WHERE length(conversation_id)<=512 ORDER BY last_modified_time DESC LIMIT 2001').all()
          );
          for (const r of values.slice(0, MAX_THREADS)) {
            const cwd = decodeWorkspaceUris(r.workspace_uris);
            const rawTitle = r.title || r.preview || 'Antigravity conversation';
            push(r.conversation_id, {
              cwd,
              title: redactField(rawTitle, 160).text || 'Antigravity conversation',
              createdAt: iso(r.last_user_input_time || r.last_modified_time),
              updatedAt: iso(r.last_modified_time),
              archived: false,
              model: text(r.agent_name) || null,
              _preview: redactField(r.preview || '', 1024).text || ''
            });
          }
          if (values.length > MAX_THREADS) budget.partial = true;
        } catch (e) {
          budget.partial = true;
          warnings.push(e.code || 'AGENT_HISTORY_INDEX_UNAVAILABLE');
        }
      }
    } else if (s.reader === 'grok') {
      const sessionsRoot = path.join(s.home, 'sessions');
      const files = entries(
        s.home,
        'sessions',
        2,
        f => path.basename(f) === 'summary.json' && path.relative(sessionsRoot, f).split(path.sep).length === 3,
        budget
      );
      for (const file of files) {
        if (budgetExpired(budget)) break;
        try {
          const summaryStat = checked(s.home, file);
          budget.bytes += summaryStat.size;
          if (budget.bytes > MAX_BYTES) { budget.partial = true; break; }
          const summary = json(s.home, file);
          if (!summary || typeof summary !== 'object' || Array.isArray(summary)) fail('AGENT_HISTORY_INVALID_JSON');
          const sessionDir = path.dirname(file);
          const native = path.basename(sessionDir);
          if (!native || native === '.' || native === '..' || /[/\\]/.test(native) || typeof summary.info?.id !== 'string' || summary.info.id !== native) {
            fail('AGENT_HISTORY_IDENTITY_MISMATCH');
          }
          const chatFile = path.join(sessionDir, 'chat_history.jsonl');
          let hasChat = false;
          try { fs.lstatSync(chatFile); hasChat = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
          let chatStat = null;
          let records = [];
          const summaryTitle = [summary.generated_title, summary.session_summary].find(v => typeof v === 'string' && v.trim());
          const summaryModel = text(summary.current_model_id || summary.model_id || summary.model);
          if (hasChat) {
            chatStat = checked(s.home, chatFile);
            if (chatStat.size > 0 && (!summaryTitle || !summaryModel)) {
              records = scanHeader(s.home, chatFile, budget);
            }
          }
          const first = records.map((r, i) => message(r, 'grok', i)).find(m => m?.kind === 'user');
          const modelMsg = records.find(r => typeof (r?.model_id || r?.model) === 'string' && (r.model_id || r.model));
          const rawTitle = summaryTitle || first?.text || 'Grok conversation';
          push(native, {
            cwd: canonicalCwd(text(summary.info?.cwd, 8192)),
            title: redactField(rawTitle, 160).text || 'Grok conversation',
            createdAt: iso(summary.created_at || summaryStat.birthtimeMs),
            updatedAt: iso(summary.updated_at || summary.last_active_at || (chatStat ? chatStat.mtimeMs : summaryStat.mtimeMs)),
            archived: summary.archived === true,
            model: summaryModel || text(modelMsg?.model_id || modelMsg?.model),
            _summaryFile: file
          }, hasChat ? chatFile : null);
        } catch (e) {
          if (e.code === 'AGENT_HISTORY_IDENTITY_MISMATCH') throw e;
          budget.partial = true;
          warnings.push(e.code || 'AGENT_HISTORY_FILE_UNAVAILABLE');
        }
      }
    }

    const projects = new Map();
    const seen = new Set();
    const threads = [];
    for (const row of rows) {
      if (seen.has(row.nativeId)) { budget.partial = true; continue; }
      seen.add(row.nativeId);
      const cwd = canonicalCwd(row.cwd);
      const projectCwd = cwd && isUsefulProjectCwd(cwd) ? cwd : null;
      const nativeProject = projectCwd ? hash(projectCwd).slice(0, 32) : null;
      const projectId = nativeProject ? s.id + ':project:' + nativeProject : null;
      if (projectId && !projects.has(projectId)) {
        const cleanProjName = redactField(path.basename(projectCwd) || projectCwd, 160).text || 'Project';
        projects.set(projectId, {
          id: projectId,
          nativeId: nativeProject,
          sourceId: s.id,
          sourceType: s.runtime,
          name: cleanProjName,
          roots: [projectCwd],
          threadCount: 0,
          archivedThreadCount: 0,
          membershipSource: 'native-cwd'
        });
      }
      if (projectId) projects.get(projectId)[row.archived ? 'archivedThreadCount' : 'threadCount']++;
      const { _preview, ...rest } = row;
      threads.push({
        ...rest,
        id: s.id + ':thread:' + row.nativeId,
        sourceId: s.id,
        sourceType: s.runtime,
        projectId,
        cwd,
        title: redactField(row.title || 'Untitled conversation', 160).text || 'Untitled conversation',
        model: text(row.model),
        modelProvider: null,
        modelEvidence: row.model ? 'thread-metadata' : 'unknown',
        sourceKind: 'local-history',
        historyMode: 'paginated',
        membership: projectId ? 'native-cwd' : 'unknown',
        ...(_preview ? { _preview } : {})
      });
    }
    threads.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '') || a.id.localeCompare(b.id));
    return {
      source: publicSource(s, { status: budget.partial || warnings.length ? 'partial' : 'available', threadCount: threads.length, projectCount: projects.size }),
      projects: [...projects.values()],
      threads,
      unassigned: {
        threadCount: threads.filter(t => !t.projectId && !t.archived).length,
        archivedThreadCount: threads.filter(t => !t.projectId && t.archived).length,
        unknownCount: threads.filter(t => !t.projectId).length
      },
      truncated: budget.partial,
      warnings: [...new Set(warnings)].slice(0, 12)
    };
  }

  const clean = t => { const { _file, _preview, _summaryFile, ...row } = t; return row; };

  function pageOf(items, scope, { cursor, limit = 30 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('AGENT_HISTORY_INVALID_ARGUMENT');
    let offset = 0;
    if (cursor) {
      try {
        const c = JSON.parse(Buffer.from(cursor, 'base64url').toString());
        if (c.scope !== scope || !Number.isSafeInteger(c.offset) || c.offset < 0) throw 0;
        offset = c.offset;
      } catch { fail('AGENT_HISTORY_INVALID_CURSOR'); }
    }
    return {
      items: items.slice(offset, offset + limit),
      nextCursor: offset + limit < items.length ? Buffer.from(JSON.stringify({ scope, offset: offset + limit })).toString('base64url') : null
    };
  }

  const codexSource = source => ({ ...source, capabilities: { ...source.capabilities, discover: true, handoff: true } });

  function previewSources() {
    const available = codex.previewSources().map(codexSource);
    for (const source of sources.values()) {
      if (!source.reader) continue;
      try {
        verifySource(source);
        available.push(publicSource(source));
      } catch (_) {
        // The regular source browser can still describe inaccessible homes.
      }
    }
    return available;
  }

  function listSessionPreview(id) {
    if (id.startsWith('codex-source-')) {
      const preview = codex.listSessionPreview(id);
      return { ...preview, source: codexSource(preview.source) };
    }
    return sessionPreview(catalog(sourceFor(id)), clean);
  }

  function discoverSources() {
    return [
      ...codex.discoverSources().map(codexSource),
      ...[...sources.values()].filter(s => fs.existsSync(s.home)).map(s => {
        try { return catalog(s).source; }
        catch (e) {
          return publicSource(s, {
            status: /UNSUPPORTED/.test(e.code) ? 'unsupported' : 'unavailable',
            errorCode: e.code || 'AGENT_HISTORY_UNAVAILABLE',
            threadCount: null,
            projectCount: null
          });
        }
      })
    ];
  }

  function listProjects(id) {
    if (id.startsWith('codex-source-')) return codex.listProjects(id);
    const c = catalog(sourceFor(id));
    const { threads, ...result } = c;
    return result;
  }

  function projectDirectories(sourceIds, deadlineAt = Infinity) {
    const allowed = sourceIds === undefined ? null : new Set(sourceIds);
    const { directories, truncated: codexTruncated } = codex.projectDirectories(sourceIds, deadlineAt);
    let truncated = codexTruncated;
    for (const source of sources.values()) {
      if ((allowed && !allowed.has(source.id)) || !fs.existsSync(source.home)) continue;
      if (Date.now() >= deadlineAt) { truncated = true; break; }
      try {
        const c = catalog(source, deadlineAt);
        // This catalog's projects are inferred from sessions, including archived
        // rows. Only Codex has independently registered project directories.
        const local = limitProjectDirectories(collectProjectDirectories({ sourceId: source.id, runtime: source.runtime,
          projects: [], threads: c.threads }), c.truncated);
        directories.push(...local.directories);
        truncated ||= local.truncated;
      } catch (error) {
        if (error?.code !== 'AGENT_HISTORY_UNSUPPORTED_FORMAT') truncated = true;
      }
    }
    return limitProjectDirectories(directories, truncated);
  }

  function listThreads(id, args = {}) {
    if (id.startsWith('codex-source-')) return codex.listThreads(id, args);
    const c = catalog(sourceFor(id));
    const pid = args.projectId ?? null;
    const all = args.allProjects === true;
    if (!all && pid && !c.projects.some(p => p.id === pid)) fail('AGENT_HISTORY_INVALID_ARGUMENT');
    const matched = c.threads
      .filter(t => (all || t.projectId === pid) && t.archived === (args.archived ?? false) && t.title.toLowerCase().includes(String(args.query || '').toLowerCase()))
      .map(clean);
    return { ...pageOf(matched, hash(JSON.stringify([id, all ? '*' : pid, args.archived, args.query, matched])), args), total: matched.length, warnings: c.warnings, truncated: c.truncated };
  }

  function readThread(id, tid, args = {}) {
    if (id.startsWith('codex-source-')) {
      const result = codex.readThread(id, tid, args);
      result.thread.sourceType = 'codex';
      return result;
    }
    const s = sourceFor(id);
    const c = catalog(s);
    const thread = c.threads.find(t => t.id === tid);
    if (!thread) fail('AGENT_HISTORY_THREAD_NOT_FOUND');
    let records = [];
    let partial = false;
    let revision;
    let reason = null;

    if (s.reader === 'grok') {
      const summaryStat = checked(s.home, thread._summaryFile);
      const summaryDoc = json(s.home, thread._summaryFile);
      if (!summaryDoc || typeof summaryDoc !== 'object' || Array.isArray(summaryDoc)) fail('AGENT_HISTORY_INVALID_JSON');
      if (typeof summaryDoc.info?.id !== 'string' || summaryDoc.info.id !== thread.nativeId) fail('AGENT_HISTORY_IDENTITY_MISMATCH');
      if (thread._file) {
        const st = checked(s.home, thread._file);
        revision = stamp(summaryStat) + '|' + stamp(st);
        if (st.size > MAX_BYTES) fail('AGENT_HISTORY_SOURCE_TOO_LARGE');
        const raw = read(s.home, thread._file);
        const lines = raw.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (!lines[i].trim()) continue;
          let r;
          try { r = JSON.parse(lines[i]); } catch { partial = true; continue; }
          const m = message(r, 'grok', i);
          if (m) {
            records.push(m);
            if (m.truncated || m.omitted) partial = true;
          }
        }
        if (stamp(checked(s.home, thread._file)) !== stamp(st)) fail('AGENT_HISTORY_SOURCE_CHANGED');
      } else {
        const chatFile = path.join(path.dirname(thread._summaryFile), 'chat_history.jsonl');
        let chatExists = false;
        try { fs.lstatSync(chatFile); chatExists = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
        if (chatExists) fail('AGENT_HISTORY_SOURCE_CHANGED');
        revision = stamp(summaryStat);
      }
      if (stamp(checked(s.home, thread._summaryFile)) !== stamp(summaryStat)) fail('AGENT_HISTORY_SOURCE_CHANGED');
    } else if (thread._file) {
      const st = checked(s.home, thread._file);
      revision = stamp(st);
      if (st.size > MAX_BYTES) fail('AGENT_HISTORY_SOURCE_TOO_LARGE');
      const raw = read(s.home, thread._file);

      if (s.reader === 'gemini' && thread._file.endsWith('.json')) {
        let doc;
        try { doc = JSON.parse(raw); } catch { fail('AGENT_HISTORY_INVALID_JSON'); }
        if (doc?.sessionId && doc.sessionId !== thread.nativeId) fail('AGENT_HISTORY_IDENTITY_MISMATCH');
        const msgs = Array.isArray(doc?.messages) ? doc.messages : [];
        for (let i = 0; i < msgs.length; i++) {
          const m = message(msgs[i], 'gemini', i);
          if (m) { records.push(m); if (m.truncated || m.omitted) partial = true; }
        }
      } else {
        const lines = raw.split('\n');
        // Pi stores a conversation tree. Follow the latest active branch instead
        // of mixing abandoned answers into the selected continuation.
        let branch = null;
        if (s.reader === 'pi') {
          const tree = new Map();
          let tip;
          for (const line of lines) {
            try {
              const item = JSON.parse(line);
              if (item.type !== 'session' && typeof item.id === 'string') { tree.set(item.id, item); tip = item.id; }
            } catch {}
          }
          branch = new Set();
          while (tip) {
            if (branch.has(tip)) { partial = true; break; }
            branch.add(tip);
            const item = tree.get(tip);
            if (!item) { partial = true; break; }
            tip = item.parentId;
          }
        }
        const ids = new Map();
        for (let i = 0; i < lines.length; i++) {
          if (!lines[i].trim()) continue;
          let r;
          try { r = JSON.parse(lines[i]); } catch { partial = true; continue; }
          if ((s.reader === 'buddy' || s.reader === 'claude' || s.reader === 'gemini') && r.sessionId && r.sessionId !== thread.nativeId) {
            fail('AGENT_HISTORY_IDENTITY_MISMATCH');
          }
          if (s.reader === 'pi' && r.type === 'session' && r.id !== thread.nativeId) fail('AGENT_HISTORY_IDENTITY_MISMATCH');
          if (branch && !branch.has(r.id)) continue;
          const m = message(r, s.reader, i);
          if (m) {
            if (ids.has(m.id)) records[ids.get(m.id)] = m;
            else { ids.set(m.id, records.length); records.push(m); }
            if (m.truncated || m.omitted) partial = true;
          }
        }
      }
      if (stamp(checked(s.home, thread._file)) !== revision) fail('AGENT_HISTORY_SOURCE_CHANGED');
    } else if (s.reader === 'hermes') {
      records = database(
        s,
        'state.db',
        { messages: ['id', 'session_id', 'role', 'content', 'timestamp'] },
        db => db.prepare("SELECT id,role,substr(content,1,32769) content,timestamp,length(content) size FROM messages WHERE session_id=? AND role IN ('user','assistant') ORDER BY id LIMIT 501").all(thread.nativeId)
      ).map(r => {
        const cleaned = redactSecrets(String(r.content || ''));
        return {
          id: String(r.id),
          kind: r.role,
          text: cleaned.text.slice(0, 32768),
          truncated: r.size > 32768,
          ...(cleaned.hits ? { redactions: cleaned.hits } : {}),
          timestamp: iso(r.timestamp),
          model: null,
          modelEvidence: 'unknown'
        };
      });
    } else if (s.reader === 'opencode') {
      records = database(
        s,
        s.runtime === 'zcode' ? 'cli/db/db.sqlite' : 'opencode.db',
        { message: ['id', 'session_id', 'data', 'time_created'], part: ['id', 'message_id', 'session_id', 'data', 'time_created'] },
        db => {
          let readBytes = 0;
          const rows = db.prepare('SELECT id,substr(data,1,262145) data,time_created FROM message WHERE session_id=? ORDER BY time_created,id LIMIT 501').all(thread.nativeId);
          const out = [];
          for (const r of rows) {
            let m;
            try { m = JSON.parse(r.data); } catch { partial = true; continue; }
            if (!['user', 'assistant'].includes(m.role)) continue;
            const parts = db.prepare('SELECT substr(data,1,65537) data FROM part WHERE session_id=? AND message_id=? ORDER BY time_created,id LIMIT 101').all(thread.nativeId, r.id);
            readBytes += Buffer.byteLength(r.data || '') + parts.reduce((n, p) => n + Buffer.byteLength(p.data || ''), 0);
            if (readBytes > MAX_BYTES) { partial = true; break; }
            const content = [];
            for (const p of parts) { try { content.push(JSON.parse(p.data)); } catch { partial = true; } }
            const body = contentText(content);
            if (parts.length > 100) partial = true;
            if (body.text) {
              out.push({
                id: r.id,
                kind: m.role,
                ...body,
                timestamp: iso(r.time_created),
                model: text(m.modelID || m.model?.modelID),
                modelEvidence: m.modelID || m.model?.modelID ? 'message-metadata' : 'unknown'
              });
            }
          }
          return out;
        }
      );
    } else if (s.reader === 'agy') {
      const dbFile = path.join(s.home, 'conversation_summaries.db');
      const dbStat = checked(s.home, dbFile);
      const walFile = dbFile + '-wal';
      const walStamp = fs.existsSync(walFile) ? stamp(checked(s.home, walFile)) : 'no-wal';
      revision = stamp(dbStat) + '|' + walStamp;
      records = database(
        s,
        'conversation_summaries.db',
        { conversation_summaries: ['conversation_id', 'title', 'preview', 'last_modified_time', 'workspace_uris'] },
        db => {
          const ftsCols = new Set(db.prepare('PRAGMA table_info(conversations_fts)').all().map(col => col.name));
          const hasFts = ['conversation_id', 'chunk_index', 'chunk_first_step', 'user_body', 'agent_body'].every(col => ftsCols.has(col));
          const out = [];
          if (hasFts) {
            const chunks = db.prepare(
              'SELECT chunk_index,chunk_first_step,substr(user_body,1,32769) user_body,substr(agent_body,1,32769) agent_body,last_step_created_at FROM conversations_fts WHERE conversation_id=? AND chunk_index>=0 ORDER BY chunk_index,chunk_first_step LIMIT 501'
            ).all(thread.nativeId);
            for (const row of chunks) {
              const ts = iso(row.last_step_created_at) || thread.updatedAt;
              if (typeof row.user_body === 'string' && row.user_body.trim()) {
                const cleaned = redactSecrets(row.user_body);
                out.push({
                  id: 'agy-u-' + row.chunk_index,
                  kind: 'user',
                  text: cleaned.text.slice(0, 32768),
                  truncated: row.user_body.length > 32768,
                  ...(cleaned.hits ? { redactions: cleaned.hits } : {}),
                  timestamp: ts,
                  model: null,
                  modelEvidence: 'unknown'
                });
              }
              if (typeof row.agent_body === 'string' && row.agent_body.trim()) {
                const cleaned = redactSecrets(row.agent_body);
                out.push({
                  id: 'agy-a-' + row.chunk_index,
                  kind: 'assistant',
                  text: cleaned.text.slice(0, 32768),
                  truncated: row.agent_body.length > 32768,
                  ...(cleaned.hits ? { redactions: cleaned.hits } : {}),
                  timestamp: ts,
                  model: thread.model || null,
                  modelEvidence: thread.model ? 'thread-metadata' : 'unknown'
                });
              }
            }
            if (chunks.length > 500) { partial = true; reason = 'AGENT_HISTORY_MESSAGE_LIMIT'; }
          }
          if (!out.length && thread._preview) {
            const cleaned = redactSecrets(thread._preview);
            out.push({
              id: 'agy-preview-0',
              kind: 'user',
              text: cleaned.text.slice(0, 32768),
              truncated: thread._preview.length > 32768,
              omitted: true,
              ...(cleaned.hits ? { redactions: cleaned.hits } : {}),
              timestamp: thread.updatedAt,
              model: null,
              modelEvidence: 'unknown'
            });
            partial = true;
            reason = 'AGENT_HISTORY_OMITTED_CONTENT';
          }
          return out;
        }
      );
    }

    if (records.length > 500 && !thread._file) {
      records = records.slice(0, 500);
      partial = true;
      reason = 'AGENT_HISTORY_MESSAGE_LIMIT';
    }
    if (records.some(r => r.truncated || r.omitted)) partial = true;
    const scope = hash(JSON.stringify([id, tid, revision, records]));
    const page = pageOf(records, scope, args);
    // Bounded IPC pages; the cursor must never silently skip omitted messages.
    if (Buffer.byteLength(JSON.stringify(page)) > PAGE_BYTES) fail('AGENT_HISTORY_PAGE_TOO_LARGE');
    return {
      thread: clean(thread),
      ...page,
      readOnly: true,
      warnings: c.warnings,
      coverage: {
        status: partial || page.nextCursor ? 'partial' : 'complete',
        reason: reason || (page.nextCursor ? 'AGENT_HISTORY_MORE_PAGES' : partial ? 'AGENT_HISTORY_OMITTED_CONTENT' : null),
        source: 'local-' + s.reader,
        visibleTextOnly: true,
        toolsVerified: false,
        nativeResume: false
      }
    };
  }

  return { discoverSources, previewSources, listSessionPreview, listProjects, listThreads, readThread, inspectThread, projectDirectories };
}

module.exports = { createAgentHistoryAdapter };
