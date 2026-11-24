/**
 * Bot Studio Skill System 2.0 Registry & Turn Resolver.
 *
 * Implements:
 * - Three-layer skill ownership & precedence:
 *     L1 bot (bot.skills + bot.attachedLocalSkills, excluding bot.disabledSkillIds)
 *     > L2 project (bound project <root>/skills & <root>/.agents/skills)
 *     > L2 pool (state.shared.skills + ~/.agents/skills, personal-local ONLY, manualOnly)
 *     > L3 agent-native (read-only <codexHomePath>/skills, ~/.codex/skills, ~/.claude/skills)
 * - Read-only directory scanning with symlink cycle/depth guard & realpath checks
 * - Strict non-symlink atomic runtime materialization under <userDataDir>/runtime-skills/<botId>/
 * - Progressive disclosure catalog + Top-3 auto-matching + deterministic /slug parsing
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { validBotId } = require('./persistence');

const MAX_SKILL_BYTES = 1024 * 1024; // 1 MiB
const MAX_SYMLINK_DEPTH = 8;
const MAX_SCAN_ENTRIES = 500;
const MAX_EXPLICIT_SKILLS = 10;
const MAX_AUTO_MATCHED_SKILLS = 3;
const MAX_PROMPT_BODY_CHARS = 8000;
const MANIFEST_FILE = '.openbot-skills-manifest.json';

const NON_SKILL_ROOT_SEGMENTS = new Set([
  'users', 'volumes', 'system', 'applications', 'library', 'private',
  'tmp', 'var', 'etc', 'usr', 'opt', 'bin', 'sbin', 'home', 'root', 'dev',
  'api', 'v1', 'v2', 'v3', 'http', 'https', 'localhost'
]);

const BIDI_AND_NUL_RE = /[\u0000\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const CONTROL_STRIP_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function fail(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function stripBidiAndControl(value) {
  return String(value == null ? '' : value).replace(CONTROL_STRIP_RE, '');
}

function stripBidiAndNul(value) {
  return String(value == null ? '' : value).replace(BIDI_AND_NUL_RE, '');
}

function clipText(value, maxChars) {
  const s = String(value == null ? '' : value);
  if (s.length <= maxChars) return s;
  return s.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function singleLineSummary(value, maxChars = 160) {
  const clean = stripBidiAndControl(value).replace(/\s+/g, ' ').trim();
  return clipText(clean, maxChars);
}

/**
 * Derive a deterministic lowercase ASCII/CJK-safe slug from a skill name or id.
 * Falls back to `skill_<hash16>` when the sanitized stem is empty.
 */
function slugifySkill(nameOrId) {
  const raw = stripBidiAndControl(nameOrId).normalize('NFKC').trim();
  const lowered = raw.toLowerCase();
  let slug = lowered
    .replace(/\.{2,}/g, '-')
    .replace(/[^a-z0-9_.\-\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '');
  if (!slug || slug === '.' || slug === '..') {
    const seed = raw || String(nameOrId == null ? '' : nameOrId);
    return 'skill_' + sha256Hex(seed).slice(0, 16);
  }
  if (slug.length > 96) {
    const h = sha256Hex(raw).slice(0, 8);
    slug = slug.slice(0, 87).replace(/[-_.]+$/g, '') + '-' + h;
  }
  return slug;
}

function unquoteYamlScalar(raw) {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function stripInlineYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

function parseInlineYamlList(raw) {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        cur += ch + inner[++i];
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === ',') {
      const val = unquoteYamlScalar(cur);
      if (val) items.push(val);
      cur = '';
      continue;
    }
    cur += ch;
  }
  const tail = unquoteYamlScalar(cur);
  if (tail) items.push(tail);
  return items;
}

function parseYamlFrontmatterBlock(yamlText) {
  const lines = yamlText.split('\n');
  const data = Object.create(null);
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) { i++; continue; }
    if (/^\s/.test(rawLine)) { i++; continue; } // nested mapping line outside current top-level block

    const kvMatch = rawLine.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kvMatch) { i++; continue; }

    const key = kvMatch[1];
    const rest = stripInlineYamlComment(kvMatch[2]).trim();

    if (/^[|>][+-]?$/.test(rest)) {
      const folded = rest[0] === '>';
      const chomp = rest[1] || '';
      i++;
      const blockLines = [];
      let baseIndent = null;
      while (i < lines.length) {
        const l = lines[i];
        if (!l.trim()) {
          blockLines.push('');
          i++;
          continue;
        }
        const indentMatch = l.match(/^(\s+)/);
        if (!indentMatch) break;
        const indent = indentMatch[1].length;
        if (baseIndent === null) baseIndent = indent;
        if (indent < baseIndent) break;
        blockLines.push(l.slice(baseIndent));
        i++;
      }
      while (chomp === '-' && blockLines.length && blockLines[blockLines.length - 1] === '') {
        blockLines.pop();
      }
      if (folded) {
        const paras = [];
        let curPara = [];
        for (const bl of blockLines) {
          if (!bl.trim()) {
            if (curPara.length) { paras.push(curPara.join(' ')); curPara = []; }
          } else {
            curPara.push(bl.trim());
          }
        }
        if (curPara.length) paras.push(curPara.join(' '));
        data[key] = paras.join('\n');
      } else {
        data[key] = blockLines.join('\n');
      }
      continue;
    }

    if (rest.startsWith('[') && rest.endsWith(']')) {
      data[key] = parseInlineYamlList(rest);
      i++;
      continue;
    }

    if (!rest) {
      // Could be a block list (- item) or nested object (k: v)
      i++;
      const listItems = [];
      let sawList = false;
      while (i < lines.length) {
        const l = lines[i];
        if (!l.trim() || l.trim().startsWith('#')) { i++; continue; }
        if (!/^\s+/.test(l)) break;
        const itemMatch = l.match(/^\s+-\s+(.*)$/);
        if (itemMatch) {
          sawList = true;
          const val = unquoteYamlScalar(stripInlineYamlComment(itemMatch[1]));
          if (val) listItems.push(val);
        }
        i++;
      }
      data[key] = sawList ? listItems : '';
      continue;
    }

    const scalar = unquoteYamlScalar(rest);
    if (/^(?:true|false)$/i.test(scalar)) {
      data[key] = scalar.toLowerCase() === 'true';
      i++;
    } else {
      const parts = [scalar];
      i++;
      // Handle indented multi-line plain scalar continuation (only when unquoted)
      if (!rest.startsWith('"') && !rest.startsWith("'")) {
        while (i < lines.length) {
          const cont = lines[i];
          if (!cont.trim() || cont.trim().startsWith('#')) break;
          if (!/^\s+/.test(cont)) break;
          parts.push(stripInlineYamlComment(cont).trim());
          i++;
        }
      }
      data[key] = parts.join(' ').trim();
    }
  }

  return data;
}

function normalizeTriggerList(value) {
  const out = [];
  const seen = new Set();
  const pushItem = item => {
    const clean = stripBidiAndControl(item).trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  if (Array.isArray(value)) {
    value.forEach(v => { if (typeof v === 'string') pushItem(v); });
  } else if (typeof value === 'string') {
    value.split(/[,，、;；\n]/).forEach(pushItem);
  }
  return out;
}

function detectRequiresLocalCli(text, options = {}) {
  if (options && options.hasScriptsDir === true) return true;
  const content = String(text || '');
  if (!content.trim()) return false;
  if (/(?:^|[\s`"'(\[])scripts\/[A-Za-z0-9._-]+/m.test(content)) return true;
  if (/```(?:bash|sh|zsh|shell|console|terminal|powershell|cmd)\b/i.test(content)) return true;
  if (/\b(?:cli|bash|zsh|shell|terminal|command[- ]line)\b/i.test(content)) return true;
  if (/(?:本机命令|命令行|终端权限|终端执行|运行脚本|调用脚本|执行脚本)/.test(content)) return true;
  if (/(?:~\/\.local\/bin|\/usr\/local\/bin|\bpython3?\s+[-./A-Za-z0-9_]|\bnpx?\s+[A-Za-z0-9@._-])/.test(content)) return true;
  return false;
}

function extractFirstHeading(body) {
  const match = String(body || '').match(/^#{1,3}[ \t]+(.+?)[ \t]*$/m);
  return match ? match[1].trim() : '';
}

/**
 * Parse SKILL.md markdown with optional YAML frontmatter.
 * Enforces 1 MiB byte cap and strips bidi/NUL control characters.
 */
function parseSkillMarkdown(raw, fallbackSlug = '', options = {}) {
  let rawStr;
  if (Buffer.isBuffer(raw)) {
    if (raw.length > MAX_SKILL_BYTES) {
      throw fail('SKILL_FILE_TOO_LARGE', 'SKILL.md 超出 1 MiB 大小限制');
    }
    rawStr = raw.toString('utf8');
  } else {
    rawStr = String(raw == null ? '' : raw);
    if (Buffer.byteLength(rawStr, 'utf8') > MAX_SKILL_BYTES) {
      throw fail('SKILL_FILE_TOO_LARGE', 'SKILL.md 超出 1 MiB 大小限制');
    }
  }

  const normalized = stripBidiAndNul(rawStr)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  let frontmatter = Object.create(null);
  let body = normalized;
  const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/);
  if (fmMatch) {
    frontmatter = parseYamlFrontmatterBlock(fmMatch[1]);
    body = fmMatch[2] || '';
  }

  body = stripBidiAndControl(body).trim();
  const heading = extractFirstHeading(body);
  const rawName = typeof frontmatter.name === 'string' && frontmatter.name.trim()
    ? frontmatter.name.trim()
    : (heading || String(fallbackSlug || '').trim());
  const name = stripBidiAndControl(rawName).trim() || slugifySkill(fallbackSlug);
  const explicitSlug = typeof frontmatter.slug === 'string' && frontmatter.slug.trim() ? frontmatter.slug.trim() : '';
  const slug = slugifySkill(explicitSlug || (typeof frontmatter.name === 'string' && frontmatter.name.trim() ? frontmatter.name : fallbackSlug) || name);

  const description = typeof frontmatter.description === 'string'
    ? stripBidiAndControl(frontmatter.description).trim()
    : '';
  const summaryRaw = typeof frontmatter.summary === 'string' && frontmatter.summary.trim()
    ? frontmatter.summary.trim()
    : (description || body.replace(/^#{1,6}\s+.*$/gm, '').trim());
  const summary = singleLineSummary(summaryRaw, 180);

  const triggers = normalizeTriggerList([
    ...normalizeTriggerList(frontmatter.triggers),
    ...normalizeTriggerList(frontmatter.keywords)
  ]);

  const rawDisable = frontmatter['disable-model-invocation'] !== undefined
    ? frontmatter['disable-model-invocation']
    : (frontmatter.disableModelInvocation !== undefined
      ? frontmatter.disableModelInvocation
      : frontmatter.disable_model_invocation);
  const disableModelInvocation = rawDisable === true || (typeof rawDisable === 'string' && /^(?:true|yes|1)$/i.test(rawDisable.trim()));

  const explicitLocalCli = frontmatter['requires-local-cli'] !== undefined
    ? frontmatter['requires-local-cli']
    : frontmatter.requiresLocalCli;
  const requiresLocalCli = typeof explicitLocalCli === 'boolean'
    ? explicitLocalCli
    : detectRequiresLocalCli([description, body].filter(Boolean).join('\n'), {
        hasScriptsDir: Boolean(options && options.hasScriptsDir)
      });

  return {
    slug,
    name,
    description,
    summary,
    triggers,
    disableModelInvocation,
    requiresLocalCli,
    body,
    rawMarkdown: normalized,
    rawByteLength: Buffer.byteLength(rawStr, 'utf8'),
    frontmatter: { ...frontmatter },
    sha256: sha256Hex(normalized)
  };
}

function isPathInsideRoot(candidateRealPath, rootRealPath) {
  if (!candidateRealPath || !rootRealPath) return false;
  return candidateRealPath === rootRealPath || candidateRealPath.startsWith(rootRealPath + path.sep);
}

/**
 * Resolve symlinks hop-by-hop with explicit cycle and depth guards (read-only).
 */
function resolveSymlinkSafe(targetPath, options = {}) {
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : MAX_SYMLINK_DEPTH;
  const allowSymlinks = options.allowSymlinks !== false;
  let current = path.resolve(targetPath);
  const visitedPaths = new Set();
  const visitedInodes = new Set();

  for (let depth = 0; depth <= maxDepth; depth++) {
    let lstat;
    try {
      lstat = fs.lstatSync(current);
    } catch (err) {
      return { ok: false, reason: err.code || 'STAT_FAILED', path: current };
    }

    const inodeKey = `${lstat.dev}:${lstat.ino}`;
    if (visitedPaths.has(current) || visitedInodes.has(inodeKey)) {
      return { ok: false, reason: 'SYMLINK_CYCLE', path: current };
    }
    visitedPaths.add(current);
    visitedInodes.add(inodeKey);

    if (!lstat.isSymbolicLink()) {
      let realPath;
      try {
        realPath = fs.realpathSync(current);
      } catch (err) {
        return { ok: false, reason: err.code || 'REALPATH_FAILED', path: current };
      }
      if (Array.isArray(options.allowedRoots) && options.allowedRoots.length) {
        const inside = options.allowedRoots.some(root => isPathInsideRoot(realPath, root));
        if (!inside) {
          return { ok: false, reason: 'SYMLINK_OUTSIDE_ROOT', path: realPath };
        }
      }
      return { ok: true, realPath, stat: lstat, symlinkHops: depth };
    }

    if (!allowSymlinks) {
      return { ok: false, reason: 'SYMLINK_REFUSED', path: current };
    }
    if (depth === maxDepth) {
      return { ok: false, reason: 'SYMLINK_DEPTH_EXCEEDED', path: current };
    }

    let linkTarget;
    try {
      linkTarget = fs.readlinkSync(current);
    } catch (err) {
      return { ok: false, reason: err.code || 'READLINK_FAILED', path: current };
    }
    current = path.resolve(path.dirname(current), linkTarget);
  }

  return { ok: false, reason: 'SYMLINK_DEPTH_EXCEEDED', path: current };
}

function readBoundedRegularFile(filePath, maxBytes = MAX_SKILL_BYTES) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, reason: 'NOT_REGULAR_FILE' };
    }
    if (stat.size > maxBytes) {
      return { ok: false, reason: 'FILE_TOO_LARGE' };
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { ok: true, buffer: buf.subarray(0, offset), bytes: offset };
  } catch (err) {
    return { ok: false, reason: err.code || 'READ_FAILED' };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

/**
 * Safely scan `<dirPath>/<slug>/SKILL.md` in read-only mode.
 * Supports legitimate skill symlinks (e.g. ~/.codex/skills/* -> ~/.agents/skills/*)
 * with explicit cycle/depth guard and realpath verification. Never writes or mutates.
 */
function scanSkillDirectoryReadOnly(dirPath, sourceKind = 'local', options = {}) {
  const skipped = [];
  const attachMeta = list => {
    Object.defineProperty(list, 'skipped', { value: skipped, enumerable: false });
    return list;
  };

  if (typeof dirPath !== 'string' || !dirPath.trim() || dirPath.includes('\0')) {
    return attachMeta([]);
  }

  let allowedRoots = null;
  if (Array.isArray(options.allowedRoots) && options.allowedRoots.length) {
    allowedRoots = [];
    for (const r of options.allowedRoots) {
      try { allowedRoots.push(fs.realpathSync(r)); } catch (_) {}
    }
  }

  const baseResolved = resolveSymlinkSafe(dirPath, {
    maxDepth: options.maxSymlinkDepth ?? MAX_SYMLINK_DEPTH,
    allowSymlinks: options.allowBaseSymlink !== false,
    allowedRoots
  });
  if (!baseResolved.ok || !baseResolved.stat.isDirectory()) {
    return attachMeta([]);
  }

  let entries;
  try {
    entries = fs.readdirSync(baseResolved.realPath, { withFileTypes: true });
  } catch (_) {
    return attachMeta([]);
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  const limit = Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : MAX_SCAN_ENTRIES;
  const results = [];
  const seenSlugs = new Set();

  for (const entry of entries) {
    if (results.length >= limit) break;
    const rawName = entry.name;
    if (!rawName || rawName === '.' || rawName === '..' || rawName.startsWith('.') || rawName === 'node_modules') {
      continue;
    }
    if (rawName.includes('/') || rawName.includes('\\') || rawName.includes('\0')) {
      continue;
    }

    const entryPath = path.join(baseResolved.realPath, rawName);
    const dirResolved = resolveSymlinkSafe(entryPath, {
      maxDepth: options.maxSymlinkDepth ?? MAX_SYMLINK_DEPTH,
      allowSymlinks: options.allowSymlinks !== false,
      allowedRoots
    });
    if (!dirResolved.ok || !dirResolved.stat.isDirectory()) {
      if (!dirResolved.ok) skipped.push({ entry: rawName, reason: dirResolved.reason });
      continue;
    }

    const skillMdCandidate = path.join(dirResolved.realPath, 'SKILL.md');
    const mdResolved = resolveSymlinkSafe(skillMdCandidate, {
      maxDepth: options.maxSymlinkDepth ?? MAX_SYMLINK_DEPTH,
      allowSymlinks: options.allowSymlinks !== false,
      allowedRoots
    });
    if (!mdResolved.ok || !mdResolved.stat.isFile()) {
      if (!mdResolved.ok && mdResolved.reason !== 'ENOENT') {
        skipped.push({ entry: rawName, reason: mdResolved.reason });
      }
      continue;
    }

    const readRes = readBoundedRegularFile(mdResolved.realPath, MAX_SKILL_BYTES);
    if (!readRes.ok) {
      skipped.push({ entry: rawName, reason: readRes.reason });
      continue;
    }

    let hasScriptsDir = false;
    try {
      const scriptsResolved = resolveSymlinkSafe(path.join(dirResolved.realPath, 'scripts'), {
        maxDepth: options.maxSymlinkDepth ?? MAX_SYMLINK_DEPTH,
        allowSymlinks: options.allowSymlinks !== false,
        allowedRoots
      });
      hasScriptsDir = scriptsResolved.ok && scriptsResolved.stat.isDirectory();
    } catch (_) {}

    let parsed;
    try {
      parsed = parseSkillMarkdown(readRes.buffer, rawName, { hasScriptsDir });
    } catch (err) {
      skipped.push({ entry: rawName, reason: err.code || 'PARSE_ERROR' });
      continue;
    }

    const dirSlug = slugifySkill(rawName);
    if (seenSlugs.has(dirSlug)) continue;
    seenSlugs.add(dirSlug);

    const aliases = [];
    if (parsed.slug && parsed.slug !== dirSlug) aliases.push(parsed.slug);
    const nameSlug = slugifySkill(parsed.name);
    if (nameSlug && nameSlug !== dirSlug && !aliases.includes(nameSlug)) aliases.push(nameSlug);

    results.push({
      id: dirSlug,
      slug: dirSlug,
      name: parsed.name || dirSlug,
      description: parsed.description,
      summary: parsed.summary,
      triggers: parsed.triggers,
      aliases,
      disableModelInvocation: parsed.disableModelInvocation,
      requiresLocalCli: parsed.requiresLocalCli,
      hasScriptsDir,
      body: parsed.body,
      rawMarkdown: parsed.rawMarkdown,
      sha256: parsed.sha256,
      bytes: readRes.bytes,
      sourceKind,
      path: skillMdCandidate,
      realPath: mdResolved.realPath,
      dirPath: entryPath,
      realDirPath: dirResolved.realPath,
      isSymlink: entry.isSymbolicLink() || dirResolved.symlinkHops > 0 || mdResolved.symlinkHops > 0
    });
  }

  return attachMeta(results);
}

function isNonPersonalOrRemoteBot(bot) {
  if (!bot || typeof bot !== 'object') return false;
  if (bot.executionLocation === 'remote' || bot.executionLocation === 'node') return true;
  if (typeof bot.nodeHostId === 'string' && bot.nodeHostId.trim()) return true;
  if (bot.orgSpaceId || bot.spaceId || bot.temporary === true || bot.workspaceInstanceId) return true;
  return false;
}

function isRemoteOrNodeBot(bot) {
  if (!bot || typeof bot !== 'object') return false;
  return bot.executionLocation === 'remote' || bot.executionLocation === 'node' || Boolean(typeof bot.nodeHostId === 'string' && bot.nodeHostId.trim());
}

function normalizeBotSkillRecord(item, index) {
  if (!item || typeof item !== 'object') return null;
  const rawName = stripBidiAndControl(item.name || item.slug || item.id || '').trim();
  const rawId = stripBidiAndControl(item.id || '').trim();
  const rawSlug = stripBidiAndControl(item.slug || '').trim();
  if (!rawName && !rawSlug && !rawId) return null;

  const slug = slugifySkill(rawSlug || rawName || rawId);
  const name = rawName || rawSlug || rawId || slug;
  const rawDesc = typeof item.desc === 'string' ? item.desc : (typeof item.description === 'string' ? item.description : '');
  const trimmedDesc = stripBidiAndNul(rawDesc).trim();

  let parsed = null;
  if (/^---\r?\n/.test(trimmedDesc) && Buffer.byteLength(trimmedDesc, 'utf8') <= MAX_SKILL_BYTES) {
    try {
      parsed = parseSkillMarkdown(trimmedDesc, slug);
    } catch (_) {
      parsed = null;
    }
  }

  const body = typeof item.body === 'string'
    ? stripBidiAndControl(item.body).trim()
    : (parsed ? parsed.body : stripBidiAndControl(trimmedDesc));
  const description = parsed ? parsed.description : stripBidiAndControl(trimmedDesc);
  const summary = typeof item.summary === 'string' && item.summary.trim()
    ? singleLineSummary(item.summary, 180)
    : (parsed ? parsed.summary : singleLineSummary(description || body, 180));
  const triggers = normalizeTriggerList([
    ...(parsed ? parsed.triggers : []),
    ...normalizeTriggerList(item.triggers),
    ...normalizeTriggerList(item.keywords)
  ]);

  const disableModelInvocation = Boolean(
    item.disableModelInvocation === true ||
    item['disable-model-invocation'] === true ||
    (parsed && parsed.disableModelInvocation)
  );
  const requiresLocalCli = typeof item.requiresLocalCli === 'boolean'
    ? item.requiresLocalCli
    : (parsed ? parsed.requiresLocalCli : detectRequiresLocalCli([name, description, body].join('\n')));

  const aliases = [];
  if (rawId && !/^(?:skill_|sk_|s_)\d+$/.test(rawId)) {
    const idSlug = slugifySkill(rawId);
    if (idSlug !== slug) aliases.push(idSlug);
  }
  const nameSlug = slugifySkill(name);
  if (nameSlug !== slug && !aliases.includes(nameSlug)) aliases.push(nameSlug);

  const rawMarkdown = typeof item.rawMarkdown === 'string' && item.rawMarkdown.trim()
    ? stripBidiAndNul(item.rawMarkdown)
    : buildCanonicalSkillMarkdown({ name, description: description || summary, triggers, disableModelInvocation, requiresLocalCli, body: body || description });

  return {
    id: rawId || slug || ('skill_' + (index + 1)),
    slug,
    name,
    description,
    desc: description,
    summary,
    triggers,
    aliases,
    disableModelInvocation,
    requiresLocalCli,
    body,
    rawMarkdown,
    sha256: sha256Hex(rawMarkdown),
    layer: 'bot',
    sourceKind: 'bot',
    manualOnly: false,
    autoDisclose: !disableModelInvocation,
    disabled: false,
    attached: false
  };
}

function normalizeSharedSkillRecord(item, index) {
  const base = normalizeBotSkillRecord(item, index);
  if (!base) return null;
  return {
    ...base,
    layer: 'pool',
    sourceKind: 'pool',
    poolOrigin: 'shared-state',
    manualOnly: true,
    autoDisclose: false
  };
}

function quoteYamlDouble(value) {
  return '"' + stripBidiAndControl(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, ' ') + '"';
}

function buildCanonicalSkillMarkdown(skill) {
  const fm = [
    '---',
    `name: ${quoteYamlDouble(skill.name || skill.slug || 'skill')}`,
    `description: ${quoteYamlDouble(skill.description || skill.summary || skill.name || '')}`
  ];
  if (Array.isArray(skill.triggers) && skill.triggers.length) {
    fm.push(`triggers: [${skill.triggers.map(quoteYamlDouble).join(', ')}]`);
  }
  if (skill.disableModelInvocation === true) {
    fm.push('disable-model-invocation: true');
  }
  fm.push('---');
  const body = stripBidiAndControl(skill.body || skill.description || skill.summary || '').trim();
  return fm.join('\n') + '\n\n' + (body ? body + '\n' : '');
}

function normalizeProjectRoots(projectRoots) {
  if (!Array.isArray(projectRoots)) return [];
  const out = [];
  const seen = new Set();
  for (const item of projectRoots) {
    const rawPath = typeof item === 'string'
      ? item
      : (item && typeof item === 'object' ? (item.canonicalPath || item.rootPath || item.path || '') : '');
    if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) continue;
    let resolved;
    try {
      const r = fs.realpathSync(rawPath.trim());
      if (!fs.statSync(r).isDirectory()) continue;
      resolved = r;
    } catch (_) {
      continue;
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

function buildDisabledLookup(bot) {
  const rawIds = Array.isArray(bot && bot.disabledSkillIds) ? bot.disabledSkillIds : [];
  const rawSet = new Set();
  const slugSet = new Set();
  for (const entry of rawIds) {
    if (typeof entry !== 'string' || !entry.trim()) continue;
    const trimmed = stripBidiAndControl(entry).trim();
    rawSet.add(trimmed);
    slugSet.add(slugifySkill(trimmed));
  }
  return {
    rawIds: Array.from(rawSet),
    has(skill) {
      if (!skill) return false;
      if (skill.id && (rawSet.has(skill.id) || slugSet.has(slugifySkill(skill.id)))) return true;
      if (skill.slug && (rawSet.has(skill.slug) || slugSet.has(skill.slug))) return true;
      return false;
    }
  };
}

/**
 * List the 3-layer skill inventory for a Bot.
 * Precedence: bot (L1) > project (L2) > pool (L2, personal-local only, manualOnly) > agent-native (L3 read-only).
 */
function listSkillsForBot({
  bot = {},
  state = {},
  userDataDir = '',
  projectRoots = [],
  homeDir = undefined,
  codexHomePath = '',
  isPersonalLocal = undefined
} = {}) {
  const safeBot = bot && typeof bot === 'object' ? bot : {};
  const botId = typeof safeBot.id === 'string' ? safeBot.id : '';
  const remoteOrNode = isRemoteOrNodeBot(safeBot);
  const personalLocal = typeof isPersonalLocal === 'boolean'
    ? (isPersonalLocal && !remoteOrNode)
    : !isNonPersonalOrRemoteBot(safeBot);

  const effectiveHome = homeDir === undefined
    ? os.homedir()
    : (typeof homeDir === 'string' && homeDir.trim() ? homeDir.trim() : '');

  const disabledLookup = buildDisabledLookup(safeBot);
  const enabled = [];
  const disabled = [];
  const pool = [];
  const agentNativeMap = new Map();
  const allBySlug = Object.create(null);
  const shadowed = [];
  const disabledSlugs = new Set();

  function recordShadowed(loser, winner) {
    shadowed.push({
      slug: loser.slug,
      name: loser.name,
      layer: loser.layer,
      sourceKind: loser.sourceKind,
      ...(loser.agentOrigin ? { agentOrigin: loser.agentOrigin } : {}),
      ...(loser.path ? { path: loser.path } : {}),
      shadowedBy: {
        slug: winner.slug,
        name: winner.name,
        layer: winner.layer,
        sourceKind: winner.sourceKind
      }
    });
  }

  // Scan L2 pool first into a temporary map so L1 bot.attachedLocalSkills can resolve against it
  // ONLY when personalLocal === true. Never expose pool when personalLocal === false.
  const poolCandidates = [];
  const poolBySlug = new Map();
  if (personalLocal) {
    if (effectiveHome) {
      const agentsDir = path.join(effectiveHome, '.agents', 'skills');
      const diskPool = scanSkillDirectoryReadOnly(agentsDir, 'pool', {});
      for (const s of diskPool) {
        const entry = {
          ...s,
          layer: 'pool',
          sourceKind: 'pool',
          poolOrigin: 'agents-dir',
          manualOnly: true,
          autoDisclose: false,
          attached: false,
          disabled: false,
          overriddenByBot: false
        };
        poolCandidates.push(entry);
        if (!poolBySlug.has(entry.slug)) poolBySlug.set(entry.slug, entry);
      }
    }
    const sharedSkills = Array.isArray(state?.shared?.skills) ? state.shared.skills : [];
    for (let i = 0; i < sharedSkills.length; i++) {
      const sharedEntry = normalizeSharedSkillRecord(sharedSkills[i], i);
      if (!sharedEntry) continue;
      if (poolBySlug.has(sharedEntry.slug)) {
        recordShadowed(sharedEntry, poolBySlug.get(sharedEntry.slug));
        continue;
      }
      const entry = {
        ...sharedEntry,
        attached: false,
        disabled: false,
        overriddenByBot: false
      };
      poolCandidates.push(entry);
      poolBySlug.set(entry.slug, entry);
    }
  }

  // L1a: bot.skills
  const botSkillsRaw = Array.isArray(safeBot.skills) ? safeBot.skills : [];
  const enabledSlugs = new Set();
  for (let i = 0; i < botSkillsRaw.length; i++) {
    const skill = normalizeBotSkillRecord(botSkillsRaw[i], i);
    if (!skill) continue;
    if (disabledLookup.has(skill)) {
      disabled.push({ ...skill, disabled: true, enabled: false });
      disabledSlugs.add(skill.slug);
      continue;
    }
    if (allBySlug[skill.slug]) {
      recordShadowed(skill, allBySlug[skill.slug]);
      continue;
    }
    allBySlug[skill.slug] = skill;
    enabled.push(skill);
    enabledSlugs.add(skill.slug);
  }

  // L1b: bot.attachedLocalSkills (personalLocal ONLY)
  const attachedRaw = personalLocal && Array.isArray(safeBot.attachedLocalSkills) ? safeBot.attachedLocalSkills : [];
  const attachedSlugs = new Set();
  for (const item of attachedRaw) {
    const rawSlug = typeof item === 'string' ? item : (item && typeof item === 'object' ? (item.slug || item.id || item.name || '') : '');
    if (!rawSlug || !String(rawSlug).trim()) continue;
    const slug = slugifySkill(rawSlug);
    attachedSlugs.add(slug);

    const poolMatch = poolBySlug.get(slug);
    let attachedEntry = null;
    if (poolMatch) {
      attachedEntry = {
        ...poolMatch,
        layer: 'bot',
        sourceKind: 'attached-local',
        attached: true,
        manualOnly: false,
        autoDisclose: !poolMatch.disableModelInvocation,
        disabled: false
      };
    } else if (item && typeof item === 'object' && (item.body || item.desc || item.description)) {
      const normalized = normalizeBotSkillRecord({ ...item, slug }, 0);
      if (normalized) {
        attachedEntry = {
          ...normalized,
          layer: 'bot',
          sourceKind: 'attached-local',
          attached: true,
          manualOnly: false,
          autoDisclose: !normalized.disableModelInvocation,
          disabled: false
        };
      }
    }
    if (!attachedEntry) continue;

    if (disabledLookup.has(attachedEntry)) {
      if (!disabledSlugs.has(attachedEntry.slug)) {
        disabled.push({ ...attachedEntry, disabled: true, enabled: false });
        disabledSlugs.add(attachedEntry.slug);
      }
      continue;
    }
    if (allBySlug[attachedEntry.slug]) {
      recordShadowed(attachedEntry, allBySlug[attachedEntry.slug]);
      continue;
    }
    allBySlug[attachedEntry.slug] = attachedEntry;
    enabled.push(attachedEntry);
    enabledSlugs.add(attachedEntry.slug);
  }

  // L2: bound project skills (<root>/skills & <root>/.agents/skills)
  const roots = remoteOrNode ? [] : normalizeProjectRoots(projectRoots);
  for (const rootPath of roots) {
    for (const relDir of ['skills', path.join('.agents', 'skills')]) {
      const scanned = scanSkillDirectoryReadOnly(path.join(rootPath, relDir), 'project', {
        allowedRoots: [rootPath]
      });
      for (const s of scanned) {
        const projectEntry = {
          ...s,
          layer: 'project',
          sourceKind: 'project',
          projectRoot: rootPath,
          manualOnly: false,
          autoDisclose: !s.disableModelInvocation,
          disabled: false,
          attached: false
        };
        if (disabledLookup.has(projectEntry)) {
          if (!disabledSlugs.has(projectEntry.slug)) {
            disabled.push({ ...projectEntry, disabled: true, enabled: false });
            disabledSlugs.add(projectEntry.slug);
          }
          continue;
        }
        if (allBySlug[projectEntry.slug]) {
          recordShadowed(projectEntry, allBySlug[projectEntry.slug]);
          continue;
        }
        allBySlug[projectEntry.slug] = projectEntry;
        enabled.push(projectEntry);
        enabledSlugs.add(projectEntry.slug);
      }
    }
  }

  // Finalize L2 pool view (always manualOnly: true, autoDisclose: false)
  for (const candidate of poolCandidates) {
    const isAttached = attachedSlugs.has(candidate.slug);
    const isDisabled = disabledLookup.has(candidate) || disabledSlugs.has(candidate.slug);
    const winner = allBySlug[candidate.slug];
    const poolItem = {
      ...candidate,
      attached: isAttached,
      disabled: isDisabled,
      overriddenByBot: Boolean(winner && (winner.layer === 'bot' || winner.layer === 'project')),
      manualOnly: true,
      autoDisclose: false
    };
    pool.push(poolItem);
    if (winner) {
      if (winner !== poolItem) recordShadowed(poolItem, winner);
    } else if (!isDisabled) {
      allBySlug[poolItem.slug] = poolItem;
    }
  }

  // L3: read-only agent-native skills (<codexHomePath>/skills, ~/.codex/skills, ~/.claude/skills)
  if (!remoteOrNode) {
    const nativeSources = [];
    const seenNativeDirs = new Set();
    const addNativeDir = (dirPath, agentOrigin) => {
      if (typeof dirPath !== 'string' || !dirPath.trim() || dirPath.includes('\0')) return;
      let realDir;
      try {
        realDir = fs.realpathSync(dirPath.trim());
        if (!fs.statSync(realDir).isDirectory()) return;
      } catch (_) {
        return;
      }
      if (seenNativeDirs.has(realDir)) return;
      seenNativeDirs.add(realDir);
      nativeSources.push({ dirPath: realDir, agentOrigin });
    };

    if (typeof codexHomePath === 'string' && codexHomePath.trim()) {
      addNativeDir(path.join(codexHomePath.trim(), 'skills'), 'codex-home');
    }
    if (effectiveHome) {
      addNativeDir(path.join(effectiveHome, '.codex', 'skills'), 'codex');
      addNativeDir(path.join(effectiveHome, '.claude', 'skills'), 'claude');
    }

    for (const src of nativeSources) {
      const scanned = scanSkillDirectoryReadOnly(src.dirPath, 'agent-native', {});
      for (const s of scanned) {
        const winner = allBySlug[s.slug];
        const overriddenByBot = Boolean(winner && (winner.layer === 'bot' || winner.layer === 'project'));
        const nativeItem = {
          ...s,
          layer: 'agent-native',
          sourceKind: 'agent-native',
          agentOrigin: src.agentOrigin,
          runtimes: [src.agentOrigin],
          nativePaths: [s.path],
          readOnly: true,
          manualOnly: true,
          autoDisclose: false,
          overriddenByBot,
          overridden: overriddenByBot,
          overriddenBy: overriddenByBot ? { layer: winner.layer, sourceKind: winner.sourceKind, name: winner.name } : null
        };
        const existingNative = agentNativeMap.get(s.slug);
        if (existingNative) {
          if (!existingNative.runtimes.includes(src.agentOrigin)) {
            existingNative.runtimes.push(src.agentOrigin);
          }
          if (!existingNative.nativePaths.includes(s.path)) {
            existingNative.nativePaths.push(s.path);
          }
          recordShadowed(nativeItem, existingNative);
        } else {
          agentNativeMap.set(s.slug, nativeItem);
          if (winner) {
            recordShadowed(nativeItem, winner);
          } else {
            allBySlug[s.slug] = nativeItem;
          }
        }
      }
    }
  }

  const agentNative = Array.from(agentNativeMap.values());
  const catalogHash = sha256Hex(JSON.stringify({
    botId,
    personalLocal,
    userDataDir: userDataDir || '',
    enabled: enabled.map(s => [s.slug, s.layer, s.sourceKind, s.sha256]),
    disabled: disabled.map(s => [s.slug, s.layer]),
    pool: pool.map(s => [s.slug, s.sha256, s.attached, s.disabled]),
    agentNative: agentNative.map(s => [s.slug, s.runtimes, s.sha256, s.overriddenByBot])
  }));

  return {
    ok: true,
    botId,
    isPersonalLocal: personalLocal,
    layers: { enabled, pool, agentNative },
    disabled,
    disabledSkillIds: disabledLookup.rawIds,
    allBySlug,
    shadowed,
    catalogHash
  };
}

function normalizeKnownSlugSet(knownSlugs) {
  if (knownSlugs === null || knownSlugs === undefined) return null;
  const set = new Set();
  const add = val => {
    if (typeof val !== 'string' || !val.trim()) return;
    set.add(slugifySkill(val));
    set.add(val.trim().toLowerCase());
  };
  if (knownSlugs instanceof Set || Array.isArray(knownSlugs)) {
    for (const v of knownSlugs) add(v);
  } else if (typeof knownSlugs === 'object') {
    for (const k of Object.keys(knownSlugs)) add(k);
  }
  return set;
}

/**
 * Mask fenced code blocks (` ``` ` / `~~~`), inline code spans (`` `...` ``),
 * and URLs (`https://...`, `http://...`, `file://...`) with spaces of equal length
 * so indices match the original string verbatim.
 */
function maskNonSlashRegions(text) {
  const len = text.length;
  const chars = text.split('');
  const maskRange = (start, end) => {
    for (let idx = start; idx < end && idx < len; idx++) {
      if (chars[idx] !== '\n' && chars[idx] !== '\r') chars[idx] = ' ';
    }
  };

  // 1. Fenced code blocks
  const fenceRe = /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g;
  let m;
  while ((m = fenceRe.exec(text)) !== null) {
    maskRange(m.index + m[1].length, m.index + m[0].length);
  }

  // 2. Inline code spans on remaining unmasked text
  let work = chars.join('');
  const inlineRe = /`+[^`\n]*`+/g;
  while ((m = inlineRe.exec(work)) !== null) {
    maskRange(m.index, m.index + m[0].length);
  }

  // 3. URLs (scheme://...)
  work = chars.join('');
  const urlRe = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>()[\]{}"']+/g;
  while ((m = urlRe.exec(work)) !== null) {
    maskRange(m.index, m.index + m[0].length);
  }

  return chars.join('');
}

function isValidSlashBoundaryBefore(maskedText, slashIdx) {
  if (slashIdx === 0) return true;
  const prev = maskedText[slashIdx - 1];
  if (/[\s([{}"'（【「《〈“‘，、；：]/.test(prev)) return true;
  // Allow CJK immediately before `/slug` (e.g. `做任务/omini`), never ASCII word/path chars
  if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(prev)) return true;
  return false;
}

function isValidSlashBoundaryAfter(maskedText, endIdx) {
  if (endIdx >= maskedText.length) return true;
  const next = maskedText[endIdx];
  if (next === '/' || next === '\\') return false;
  if (/[\s.,;:!?)\]}>"'，。；：！？）】」》〉”’、]/.test(next)) return true;
  // Allow CJK immediately after `/slug` (e.g. `/omini请分析`)? Prefer space or punctuation,
  // but if CJK follows `/slug` directly (`用/omini帮我`) allow it since '/' wasn't a path segment!
  if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(next)) return true;
  return false;
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

function matchSlashCandidate(rawToken, knownSet) {
  const exactSlug = slugifySkill(rawToken);
  if (!knownSet) {
    if (NON_SKILL_ROOT_SEGMENTS.has(exactSlug)) return null;
    if (/\.(?:js|mjs|cjs|ts|tsx|jsx|md|json|txt|py|sh|zsh|css|html|yml|yaml|png|jpg|jpeg|svg|pdf|log)$/i.test(rawToken)) {
      return null;
    }
    return { slug: exactSlug, len: rawToken.length };
  }
  if (knownSet.has(exactSlug) || knownSet.has(rawToken.toLowerCase())) {
    return { slug: exactSlug, len: rawToken.length };
  }
  const lowered = rawToken.toLowerCase();
  let best = null;
  for (const cand of knownSet) {
    if (!cand || cand.length >= lowered.length) continue;
    if (!lowered.startsWith(cand)) continue;
    const nextChar = rawToken[cand.length];
    if (!nextChar || !CJK_CHAR_RE.test(nextChar)) continue;
    if (!best || cand.length > best.len) {
      best = { slug: slugifySkill(cand), len: cand.length };
    }
  }
  return best;
}

/**
 * Extract explicit `/slug` skill invocations at start, middle, or end of `text`.
 * Ignores URLs, filesystem paths (`/Users/...`, `/Volumes/...`, `/a/b`), and code fences.
 */
function parseExplicitSlashTokens(text, knownSlugs = null) {
  const input = String(text == null ? '' : text);
  if (!input.trim()) return { slugs: [], cleanedText: input };

  const knownSet = normalizeKnownSlugSet(knownSlugs);
  if (knownSet && knownSet.size === 0) {
    return { slugs: [], cleanedText: input };
  }

  const masked = maskNonSlashRegions(input);
  const tokenRe = /\/([A-Za-z0-9\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af][A-Za-z0-9._\-\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]{0,119})/g;
  const removals = [];
  const slugs = [];
  const seen = new Set();

  let match;
  while ((match = tokenRe.exec(masked)) !== null) {
    const slashIdx = match.index;
    const rawToken = match[1].replace(/\.+$/, '');
    if (!rawToken) continue;
    if (!isValidSlashBoundaryBefore(masked, slashIdx)) continue;

    // Ignore multi-segment filesystem paths such as `/Users/mac/foo` or `/Volumes/SanDisk`
    const fullEndIdx = slashIdx + 1 + rawToken.length;
    if (masked[fullEndIdx] === '/' || masked[fullEndIdx] === '\\') continue;

    const matched = matchSlashCandidate(rawToken, knownSet);
    if (!matched) continue;
    const endIdx = slashIdx + 1 + matched.len;
    if (!isValidSlashBoundaryAfter(masked, endIdx)) continue;

    if (!seen.has(matched.slug)) {
      seen.add(matched.slug);
      slugs.push(matched.slug);
    }
    removals.push([slashIdx, endIdx]);
  }

  if (!removals.length) {
    return { slugs: [], cleanedText: input };
  }

  let cleaned = '';
  let cursor = 0;
  for (const [start, end] of removals) {
    cleaned += input.slice(cursor, start);
    cursor = end;
  }
  cleaned += input.slice(cursor);

  cleaned = cleaned
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+(\n)/g, '$1')
    .replace(/(\n)[ \t]+/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { slugs, cleanedText: cleaned };
}

function assertNoSymlinkSegmentsUnder(baseRealDir, relativeSegments) {
  let cursor = baseRealDir;
  for (let i = 0; i < relativeSegments.length; i++) {
    const seg = relativeSegments[i];
    if (typeof seg !== 'string' || !seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      throw fail('SKILL_MATERIALIZE_INVALID_PATH', '技能落盘路径段无效');
    }
    cursor = path.join(cursor, seg);
    let stat;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      if (err.code === 'ENOENT') return { exists: false, path: cursor, stat: null };
      throw fail('SKILL_MATERIALIZE_IO_ERROR', '检查技能目录失败', { code: err.code });
    }
    if (stat.isSymbolicLink()) {
      throw fail('SKILL_MATERIALIZE_SYMLINK_REFUSED', `拒绝 runtime-skills 下的符号链接路径段: ${seg}`, { path: cursor });
    }
    if (i < relativeSegments.length - 1 && !stat.isDirectory()) {
      throw fail('SKILL_MATERIALIZE_INVALID_PATH', `中间路径不是目录: ${seg}`, { path: cursor });
    }
  }
  return { exists: true, path: cursor, stat: fs.lstatSync(cursor) };
}

function ensureCleanDirectorySegments(baseRealDir, relativeSegments) {
  let cursor = baseRealDir;
  for (const seg of relativeSegments) {
    if (typeof seg !== 'string' || !seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      throw fail('SKILL_MATERIALIZE_INVALID_PATH', '技能目录段无效');
    }
    cursor = path.join(cursor, seg);
    let stat;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      if (err.code === 'ENOENT') {
        fs.mkdirSync(cursor, { mode: 0o755 });
        stat = fs.lstatSync(cursor);
      } else {
        throw fail('SKILL_MATERIALIZE_IO_ERROR', '创建技能目录失败');
      }
    }
    if (stat.isSymbolicLink()) {
      throw fail('SKILL_MATERIALIZE_SYMLINK_REFUSED', `拒绝 runtime-skills 下的符号链接目录: ${seg}`, { path: cursor });
    }
    if (!stat.isDirectory()) {
      throw fail('SKILL_MATERIALIZE_INVALID_PATH', `目标路径不是目录: ${seg}`, { path: cursor });
    }
  }
  return cursor;
}

function writeAtomicRegularFileNoSymlink(baseRealDir, relativeSegments, contentBuf) {
  const dirSegs = relativeSegments.slice(0, -1);
  const fileName = relativeSegments[relativeSegments.length - 1];
  const targetDir = ensureCleanDirectorySegments(baseRealDir, dirSegs);
  const existing = assertNoSymlinkSegmentsUnder(baseRealDir, relativeSegments);

  if (existing.exists && existing.stat) {
    if (existing.stat.isSymbolicLink() || !existing.stat.isFile() || existing.stat.nlink !== 1) {
      throw fail('SKILL_MATERIALIZE_SYMLINK_REFUSED', '目标 SKILL.md 不是独立常规文件', { path: existing.path });
    }
    const existingRead = readBoundedRegularFile(existing.path, MAX_SKILL_BYTES);
    if (existingRead.ok && sha256Hex(existingRead.buffer) === sha256Hex(contentBuf)) {
      return { path: existing.path, sha256: sha256Hex(contentBuf), bytes: contentBuf.length, unchanged: true };
    }
  }

  const tmpPath = path.join(targetDir, `.${fileName}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o644);
    fs.writeSync(fd, contentBuf, 0, contentBuf.length);
    fs.fchmodSync(fd, 0o644);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    assertNoSymlinkSegmentsUnder(baseRealDir, relativeSegments);
    fs.renameSync(tmpPath, existing.path);
    return { path: existing.path, sha256: sha256Hex(contentBuf), bytes: contentBuf.length, unchanged: false };
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
}

/**
 * Atomically copy active Bot skills into `<userDataDir>/runtime-skills/<botId>/<slug>/SKILL.md`
 * with `.openbot-skills-manifest.json`. Strictly refuses symlink segments under `runtime-skills/`
 * and prunes removed slugs.
 */
function materializeBotSkills({ botId, userDataDir, skills = [] } = {}) {
  if (!validBotId(botId)) {
    throw fail('SKILL_MATERIALIZE_INVALID_BOT', 'Bot ID 无效，无法物化技能目录');
  }
  if (typeof userDataDir !== 'string' || !userDataDir.trim() || userDataDir.includes('\0') || !path.isAbsolute(userDataDir)) {
    throw fail('SKILL_MATERIALIZE_INVALID_PATH', 'userDataDir 必须是绝对路径');
  }

  let userDataStat;
  try {
    userDataStat = fs.lstatSync(userDataDir);
  } catch (err) {
    if (err.code === 'ENOENT') {
      fs.mkdirSync(userDataDir, { recursive: true, mode: 0o755 });
      userDataStat = fs.lstatSync(userDataDir);
    } else {
      throw fail('SKILL_MATERIALIZE_IO_ERROR', '无法访问 userDataDir');
    }
  }
  if (userDataStat.isSymbolicLink() || !userDataStat.isDirectory()) {
    throw fail('SKILL_MATERIALIZE_SYMLINK_REFUSED', 'userDataDir 不能是符号链接或非目录');
  }

  const realUserDataDir = fs.realpathSync(userDataDir);

  const deduped = [];
  const seenSlugs = new Set();
  for (const skill of (Array.isArray(skills) ? skills : [])) {
    if (!skill || typeof skill !== 'object') continue;
    const slug = slugifySkill(skill.slug || skill.name || skill.id);
    if (!slug || slug === '.' || slug === '..' || slug.includes('/') || slug.includes('\\') || slug.includes('\0')) {
      throw fail('SKILL_MATERIALIZE_INVALID_SLUG', '技能 slug 无效');
    }
    if (seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);

    const rawMarkdown = typeof skill.rawMarkdown === 'string' && skill.rawMarkdown.trim()
      ? stripBidiAndNul(skill.rawMarkdown)
      : buildCanonicalSkillMarkdown({ ...skill, slug });
    const contentBuf = Buffer.from(rawMarkdown, 'utf8');
    if (contentBuf.length > MAX_SKILL_BYTES) {
      throw fail('SKILL_FILE_TOO_LARGE', `技能 ${slug} 的 SKILL.md 超出 1 MiB 限制`);
    }
    deduped.push({ skill, slug, contentBuf });
  }

  const pruneDirEntries = (botRoot, { removeManifest = false } = {}) => {
    const pruned = [];
    const existingEntries = fs.readdirSync(botRoot, { withFileTypes: true });
    const assertSubtreeClean = dir => {
      for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
        const childPath = path.join(dir, child.name);
        const st = fs.lstatSync(childPath);
        if (st.isSymbolicLink()) {
          throw fail('SKILL_MATERIALIZE_SYMLINK_REFUSED', `拒绝 runtime-skills 下的符号链接: ${child.name}`, { path: childPath });
        }
        if (st.isDirectory()) assertSubtreeClean(childPath);
      }
    };
    for (const entry of existingEntries) {
      const entryCheck = assertNoSymlinkSegmentsUnder(realUserDataDir, ['runtime-skills', botId, entry.name]);
      if (entry.name === MANIFEST_FILE) {
        if (removeManifest) {
          fs.unlinkSync(entryCheck.path);
        }
        continue;
      }
      if (entry.name.startsWith('.') && entry.name.endsWith('.tmp')) continue;
      if (!seenSlugs.has(entry.name)) {
        if (entryCheck.stat && entryCheck.stat.isDirectory()) {
          assertSubtreeClean(entryCheck.path);
          fs.rmSync(entryCheck.path, { recursive: true, force: true });
        } else {
          fs.unlinkSync(entryCheck.path);
        }
        pruned.push(entry.name);
      }
    }
    return pruned;
  };

  if (deduped.length === 0) {
    const existingBotRoot = assertNoSymlinkSegmentsUnder(realUserDataDir, ['runtime-skills', botId]);
    if (!existingBotRoot.exists) {
      return { ok: true, rootDir: null, manifestPath: null, manifestHash: null, materialized: [], pruned: [] };
    }
    if (!existingBotRoot.stat || !existingBotRoot.stat.isDirectory()) {
      throw fail('SKILL_MATERIALIZE_INVALID_PATH', '目标技能根目录不是目录', { path: existingBotRoot.path });
    }
    const pruned = pruneDirEntries(existingBotRoot.path, { removeManifest: true });
    try {
      if (fs.readdirSync(existingBotRoot.path).length === 0) {
        fs.rmdirSync(existingBotRoot.path);
      }
    } catch (_) {}
    return { ok: true, rootDir: null, manifestPath: null, manifestHash: null, materialized: [], pruned };
  }

  const botRoot = ensureCleanDirectorySegments(realUserDataDir, ['runtime-skills', botId]);
  const pruned = pruneDirEntries(botRoot, { removeManifest: false });

  const materialized = [];
  const manifestEntries = Object.create(null);
  for (const item of deduped) {
    const written = writeAtomicRegularFileNoSymlink(
      realUserDataDir,
      ['runtime-skills', botId, item.slug, 'SKILL.md'],
      item.contentBuf
    );
    const meta = {
      slug: item.slug,
      name: String(item.skill.name || item.slug),
      layer: item.skill.layer || 'bot',
      sourceKind: item.skill.sourceKind || 'bot',
      path: written.path,
      dirPath: path.dirname(written.path),
      sha256: written.sha256,
      bytes: written.bytes,
      requiresLocalCli: Boolean(item.skill.requiresLocalCli)
    };
    materialized.push(meta);
    manifestEntries[item.slug] = {
      slug: meta.slug,
      name: meta.name,
      layer: meta.layer,
      sourceKind: meta.sourceKind,
      sha256: meta.sha256,
      bytes: meta.bytes,
      requiresLocalCli: meta.requiresLocalCli
    };
  }

  const sortedManifestEntries = Object.fromEntries(
    Object.keys(manifestEntries).sort().map(k => [k, manifestEntries[k]])
  );
  const manifestHash = sha256Hex(JSON.stringify({
    schema: 1,
    botId,
    entries: sortedManifestEntries
  }));

  const manifestPayload = JSON.stringify({
    schema: 1,
    botId,
    manifestHash,
    entries: sortedManifestEntries
  }, null, 2) + '\n';
  writeAtomicRegularFileNoSymlink(
    realUserDataDir,
    ['runtime-skills', botId, MANIFEST_FILE],
    Buffer.from(manifestPayload, 'utf8')
  );

  return {
    ok: true,
    rootDir: botRoot,
    manifestPath: path.join(botRoot, MANIFEST_FILE),
    manifestHash,
    materialized,
    pruned
  };
}

function tokenizeForSkillMatch(text) {
  const clean = stripBidiAndControl(text).normalize('NFKC').toLowerCase();
  const tokens = new Set();
  const asciiWords = clean.match(/[a-z0-9][a-z0-9._-]{1,}/g) || [];
  for (const w of asciiWords) {
    tokens.add(w);
    for (const part of w.split(/[._-]+/)) {
      if (part.length >= 2) tokens.add(part);
    }
  }
  const cjkRuns = clean.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]{2,}/g) || [];
  for (const run of cjkRuns) {
    tokens.add(run);
    for (let i = 0; i <= run.length - 2 && i < 64; i++) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return { clean, tokens };
}

function scoreSkillAgainstQuery(skill, queryInfo) {
  if (!queryInfo || !queryInfo.clean) return 0;
  let score = 0;
  const { clean, tokens } = queryInfo;

  const slug = String(skill.slug || '').toLowerCase();
  const name = String(skill.name || '').toLowerCase();
  if (slug && clean.includes(slug)) score += 10;
  if (name && name !== slug && clean.includes(name)) score += 10;

  for (const alias of (Array.isArray(skill.aliases) ? skill.aliases : [])) {
    const a = String(alias || '').toLowerCase();
    if (a && clean.includes(a)) score += 8;
  }

  for (const trig of (Array.isArray(skill.triggers) ? skill.triggers : [])) {
    const t = String(trig || '').toLowerCase().trim();
    if (t && clean.includes(t)) score += 9;
  }

  const hay = [skill.name, skill.summary, ...(skill.triggers || [])].filter(Boolean).join(' ');
  const hayTokens = tokenizeForSkillMatch(hay).tokens;
  let overlap = 0;
  for (const tok of hayTokens) {
    if (tokens.has(tok)) overlap++;
  }
  if (overlap > 0) score += Math.min(overlap * 2, 8);

  return score;
}

function normalizeExplicitSkillList(explicitSkills) {
  if (!Array.isArray(explicitSkills)) return [];
  const out = [];
  const seen = new Set();
  for (const item of explicitSkills) {
    if (out.length >= MAX_EXPLICIT_SKILLS) break;
    const raw = typeof item === 'string'
      ? item
      : (item && typeof item === 'object' ? (item.slug || item.id || item.name || '') : '');
    if (typeof raw !== 'string') continue;
    const trimmed = stripBidiAndControl(raw).trim();
    if (!trimmed || trimmed.length > 120) continue;
    const slug = slugifySkill(trimmed);
    if (seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  return out;
}

function inferBotHasExecutionTools(bot) {
  if (!bot || typeof bot !== 'object') return false;
  if (bot.agent && typeof bot.agent.id === 'string' && bot.agent.id.trim()) return true;
  if (bot.toolsEnabled === true || bot.containerEnabled === true || bot.desktopEnabled === true) return true;
  if (bot.workspaceBinding && typeof bot.workspaceBinding.workspaceId === 'string') return true;
  return false;
}

function formatTurnPromptBlock({ catalogForPrompt, autoMatched, explicitResolved, capabilityAdvisories }) {
  const sections = [];

  if (catalogForPrompt.length) {
    const indexLines = catalogForPrompt.map(s => {
      const triggersText = Array.isArray(s.triggers) && s.triggers.length
        ? ` [触发词: ${s.triggers.slice(0, 5).join('、')}]`
        : '';
      const summaryText = s.summary ? `：${s.summary}` : '';
      return `- ${s.name} (/${s.slug})${summaryText}${triggersText}`;
    });
    sections.push('## 可用技能\n' + indexLines.join('\n'));
  }

  if (autoMatched.length) {
    const blocks = autoMatched.map(s => {
      const body = clipText(stripBidiAndControl(s.body || s.description || s.summary || '').trim(), MAX_PROMPT_BODY_CHARS);
      return `### ${s.name} (/${s.slug})\n${body || s.summary || ''}`.trim();
    });
    sections.push('## 本轮自动匹配技能正文\n' + blocks.join('\n\n'));
  }

  if (explicitResolved.length) {
    const blocks = explicitResolved.map(s => {
      const body = clipText(stripBidiAndControl(s.body || s.description || s.summary || '').trim(), MAX_PROMPT_BODY_CHARS);
      return `### ${s.name} (/${s.slug})\n${body || s.summary || ''}`.trim();
    });
    sections.push('## 本轮显式指定技能（高优先级）\n' + blocks.join('\n\n'));
  }

  if (capabilityAdvisories.length) {
    const advLines = capabilityAdvisories.map(a => `- ${a.message}`);
    sections.push(
      '## 技能执行能力提示\n' +
      '当前 Bot 未开启本机终端/命令执行工具，严禁假装已执行本机命令或虚构工具回执；请如实说明能力边界，给出纯文字思路或建议转交本机可执行 Bot 处理。\n' +
      advLines.join('\n')
    );
  }

  return sections.join('\n\n');
}

/**
 * Resolve all skills active for a single conversation/task turn.
 * Only parses `/slug` tokens from the current turn's `userText` (never historical messages).
 */
function resolveTurnSkills({
  bot = {},
  state = {},
  userDataDir = '',
  projectRoots = [],
  homeDir = undefined,
  codexHomePath = '',
  isPersonalLocal = undefined,
  userText = '',
  explicitSkills = [],
  botHasExecutionTools = undefined
} = {}) {
  const listing = listSkillsForBot({
    bot,
    state,
    userDataDir,
    projectRoots,
    homeDir,
    codexHomePath,
    isPersonalLocal
  });

  // 1. Progressive-disclosure catalog excludes manualOnly (pool) & disableModelInvocation & disabled skills
  const catalogForPrompt = listing.layers.enabled.filter(
    s => s.autoDisclose !== false && !s.disableModelInvocation && !s.manualOnly
  );

  // 2. Explicit /slug resolution from current turn ONLY (plus UI explicitSkills capsules).
  // Non-personal-local (org/space/remote/node) Bots must never invoke host pool or host-native skills.
  const visibleEntries = listing.isPersonalLocal
    ? Object.values(listing.allBySlug)
    : listing.layers.enabled;
  const visibleSlugs = new Set(visibleEntries.map(s => s.slug));
  const slashParsed = parseExplicitSlashTokens(userText, visibleSlugs);
  const requestedExplicitSlugs = [];
  const seenExplicit = new Set();
  for (const s of [...normalizeExplicitSkillList(explicitSkills), ...slashParsed.slugs]) {
    if (requestedExplicitSlugs.length >= MAX_EXPLICIT_SKILLS) break;
    if (seenExplicit.has(s)) continue;
    seenExplicit.add(s);
    requestedExplicitSlugs.push(s);
  }

  const explicitResolved = [];
  for (const slug of requestedExplicitSlugs) {
    if (!visibleSlugs.has(slug)) continue;
    const found = listing.allBySlug[slug];
    if (!found) continue;
    if (listing.disabled.some(d => d.slug === slug)) continue;
    explicitResolved.push({
      ...found,
      invocation: 'explicit',
      mode: 'explicit',
      sourceLayer: found.layer
    });
  }
  const explicitSlugSet = new Set(explicitResolved.map(s => s.slug));

  // 3. Auto-match Top 3 against catalogForPrompt (never pool, never agentNative)
  const querySource = slashParsed.slugs.length > 0 ? slashParsed.cleanedText : String(userText || '');
  const queryInfo = tokenizeForSkillMatch(querySource);
  const scored = [];
  for (let i = 0; i < catalogForPrompt.length; i++) {
    const skill = catalogForPrompt[i];
    if (explicitSlugSet.has(skill.slug)) continue;
    const score = scoreSkillAgainstQuery(skill, queryInfo);
    if (score > 0) {
      scored.push({ skill, score, idx: i });
    }
  }
  scored.sort((a, b) => {
    const layerRank = l => (l === 'bot' ? 0 : 1);
    const rDiff = layerRank(a.skill.layer) - layerRank(b.skill.layer);
    if (rDiff !== 0) return rDiff;
    if (b.score !== a.score) return b.score - a.score;
    return a.idx - b.idx;
  });
  const autoMatched = scored.slice(0, MAX_AUTO_MATCHED_SKILLS).map(item => ({
    ...item.skill,
    invocation: 'auto',
    mode: 'auto',
    score: item.score,
    sourceLayer: item.skill.layer
  }));

  // 4. Materialize active skills + explicit turn skills under <userDataDir>/runtime-skills/<botId>/
  const toMaterialize = [];
  const matSeen = new Set();
  for (const s of [...listing.layers.enabled, ...explicitResolved]) {
    if (matSeen.has(s.slug)) continue;
    matSeen.add(s.slug);
    toMaterialize.push(s);
  }

  let materializedResult = { rootDir: null, manifestHash: null, materialized: [], pruned: [] };
  if (typeof userDataDir === 'string' && userDataDir.trim() && validBotId(listing.botId)) {
    materializedResult = materializeBotSkills({
      botId: listing.botId,
      userDataDir,
      skills: toMaterialize
    });
  }

  const materializedBySlug = new Map(materializedResult.materialized.map(m => [m.slug, m]));
  const extraSkillRoots = materializedResult.materialized.length > 0 && materializedResult.rootDir
    ? [materializedResult.rootDir]
    : [];

  const codexSkillInputs = [];
  for (const s of explicitResolved) {
    const mat = materializedBySlug.get(s.slug);
    const targetPath = mat ? mat.path : (s.path || '');
    if (targetPath) {
      codexSkillInputs.push({ type: 'skill', name: s.name || s.slug, slug: s.slug, path: targetPath });
    }
  }

  // 5. Capability advisories (e.g. /omini on tool-less pure-chat Bot)
  const hasTools = typeof botHasExecutionTools === 'boolean'
    ? botHasExecutionTools
    : inferBotHasExecutionTools(bot);
  const capabilityAdvisories = [];
  if (!hasTools) {
    for (const s of [...explicitResolved, ...autoMatched]) {
      if (s.requiresLocalCli) {
        capabilityAdvisories.push({
          slug: s.slug,
          name: s.name,
          code: 'SKILL_REQUIRES_LOCAL_CLI',
          reason: 'requires_local_cli',
          requiresLocalCli: true,
          botHasExecutionTools: false,
          message: `技能「${s.name}」(/${s.slug}) 需要本机命令行或脚本执行权限；当前纯对话 Bot 未开启本机执行工具，只能作文字思路参考或转给本机可执行 Bot。`
        });
      }
    }
  }

  // 6. Receipts
  const receipts = [
    ...explicitResolved.map(s => ({
      slug: s.slug,
      name: s.name,
      mode: 'explicit',
      invocation: 'explicit',
      sourceLayer: s.layer,
      sourceKind: s.sourceKind,
      delivery: 'prompt',
      requiresLocalCli: Boolean(s.requiresLocalCli),
      label: `已显式加载 /${s.slug}`
    })),
    ...autoMatched.map(s => ({
      slug: s.slug,
      name: s.name,
      mode: 'auto',
      invocation: 'auto',
      sourceLayer: s.layer,
      sourceKind: s.sourceKind,
      delivery: 'prompt',
      requiresLocalCli: Boolean(s.requiresLocalCli),
      label: `自动匹配：${s.name}`
    }))
  ];

  // 7. Prompt block
  const promptBlock = formatTurnPromptBlock({
    catalogForPrompt,
    autoMatched,
    explicitResolved,
    capabilityAdvisories
  });

  return {
    botId: listing.botId,
    isPersonalLocal: listing.isPersonalLocal,
    catalogHash: listing.catalogHash,
    skillManifestHash: materializedResult.manifestHash,
    catalogForPrompt,
    autoMatched,
    explicitResolved,
    cleanedUserText: slashParsed.cleanedText,
    extraSkillRoots,
    codexSkillInputs,
    capabilityAdvisories,
    receipts,
    promptBlock
  };
}

module.exports = {
  MAX_SKILL_BYTES,
  MAX_SYMLINK_DEPTH,
  MAX_EXPLICIT_SKILLS,
  MAX_AUTO_MATCHED_SKILLS,
  slugifySkill,
  stripBidiAndControl,
  stripBidiAndNul,
  parseSkillMarkdown,
  detectRequiresLocalCli,
  scanSkillDirectoryReadOnly,
  listSkillsForBot,
  parseExplicitSlashTokens,
  materializeBotSkills,
  resolveTurnSkills
};
