'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { validBotId } = require('./persistence');
const { parseSkillMarkdown, scanSkillDirectoryReadOnly, slugifySkill } = require('./bot-skill-registry');

const MAX_STAGE_JSON_BYTES = 2 * 1024 * 1024;
const MAX_PERSONA_CHARS = 7950;
const MAX_BOT_SKILLS = 30;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

const DEFAULT_STAGE_CANDIDATES = Object.freeze([
  '/Volumes/SanDisk/Builds/bot-forge/multisource-20261125/botstudio-stage',
  '/Volumes/SanDisk/Builds/bot-forge/latest-stage'
]);

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function clipText(value, maxChars) {
  const s = String(value == null ? '' : value);
  if (s.length <= maxChars) return s;
  return s.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value == null ? '' : value), 'utf8').digest('hex');
}

function sanitizeSkillId(raw, prefix = 'bf') {
  const input = String(raw == null ? '' : raw).normalize('NFKC').trim();
  const hash8 = sha256Hex(input || prefix).slice(0, 8);
  let ascii = input
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  const hasNonAscii = /[^\x20-\x7e]/.test(input);
  if (!ascii || !/^[A-Za-z0-9]/.test(ascii)) {
    const cleanPrefix = String(prefix || 'bf').replace(/[^A-Za-z0-9]/g, '') || 'bf';
    ascii = `${cleanPrefix}-${hash8}`;
  } else if (hasNonAscii) {
    ascii = `${ascii.slice(0, 68).replace(/[-_]+$/g, '')}-${hash8}`;
  }
  if (ascii.length > 80) {
    ascii = `${ascii.slice(0, 71).replace(/[-_]+$/g, '')}-${hash8}`;
  }
  return ascii;
}

function readBoundedRegularJson(filePath, maxBytes = MAX_STAGE_JSON_BYTES) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw fail('BOT_FORGE_STAGE_UNREADABLE', '无法读取暂存文件');
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw fail('BOT_FORGE_UNSAFE_STAGE_FILE', '拒绝读取非常规或符号链接暂存文件');
  }
  if (st.size > maxBytes) {
    throw fail('BOT_FORGE_STAGE_TOO_LARGE', '暂存清单超出大小限制');
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function isValidStageDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim() || dirPath.includes('\0')) return false;
  const resolved = path.resolve(dirPath.trim());
  try {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const patchSt = fs.lstatSync(path.join(resolved, 'staged-bots-patch.json'));
    return !patchSt.isSymbolicLink() && patchSt.isFile();
  } catch (_) {
    return false;
  }
}

function resolveDefaultStageDir(explicitDir = '') {
  if (typeof explicitDir === 'string' && explicitDir.trim()) {
    if (explicitDir.includes('\0')) throw fail('BOT_FORGE_INVALID_STAGE_DIR', '暂存目录路径无效');
    const resolved = path.resolve(explicitDir.trim());
    if (!isValidStageDir(resolved)) {
      throw fail('BOT_FORGE_STAGE_NOT_FOUND', '所选目录中未找到有效的 staged-bots-patch.json');
    }
    return resolved;
  }

  const candidates = [];
  if (typeof process.env.OPENBOT_BOT_FORGE_STAGE_DIR === 'string' && process.env.OPENBOT_BOT_FORGE_STAGE_DIR.trim()) {
    candidates.push(process.env.OPENBOT_BOT_FORGE_STAGE_DIR.trim());
  }
  candidates.push(...DEFAULT_STAGE_CANDIDATES);

  for (const dir of candidates) {
    if (isValidStageDir(dir)) return path.resolve(dir);
  }
  return '';
}

function snapshotPathForBot(userDataDir, botId) {
  if (typeof userDataDir !== 'string' || !userDataDir.trim() || !validBotId(botId)) return '';
  return path.join(path.resolve(userDataDir), 'bot-forge-snapshots', `${botId}.json`);
}

function hasBotRollbackSnapshot(userDataDir, botId) {
  const file = snapshotPathForBot(userDataDir, botId);
  if (!file) return false;
  try {
    const st = fs.lstatSync(file);
    return !st.isSymbolicLink() && st.isFile();
  } catch (_) {
    return false;
  }
}

function writeSnapshotAtomicNoSymlink(userDataDir, bot) {
  const file = snapshotPathForBot(userDataDir, bot.id);
  if (!file) return null;
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirSt = fs.lstatSync(dir);
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    throw fail('BOT_FORGE_UNSAFE_SNAPSHOT_DIR', '快照目录异常');
  }
  if (fs.existsSync(file)) {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw fail('BOT_FORGE_UNSAFE_SNAPSHOT_FILE', '快照目标异常');
    }
  }
  const payload = {
    schema: 1,
    botId: bot.id,
    capturedAt: new Date().toISOString(),
    previousPersona: typeof bot.persona === 'string' ? bot.persona : '',
    previousSkills: Array.isArray(bot.skills) ? JSON.parse(JSON.stringify(bot.skills)) : [],
    previousDisabledSkillIds: Array.isArray(bot.disabledSkillIds) ? [...bot.disabledSkillIds] : []
  };
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

function mergePersonaWithBlock(existingPersona, roleId, personaBlock, maxChars = MAX_PERSONA_CHARS) {
  const raw = typeof existingPersona === 'string' ? existingPersona : '';
  const escapedId = String(roleId || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const blockRe = new RegExp(`<!--\\s*BOT-FORGE:BEGIN\\s+${escapedId}\\s*-->[\\s\\S]*?<!--\\s*BOT-FORGE:END\\s+${escapedId}\\s*-->\\n?`, 'g');
  const base = raw.replace(blockRe, '').trimEnd();
  const block = String(personaBlock || '').trim();
  if (!block) return clipText(base, maxChars);

  const sep = base ? '\n\n' : '';
  const available = maxChars - base.length - sep.length;
  if (available < 48) return clipText(base, maxChars);
  if (block.length <= available) {
    return `${base}${sep}${block}`;
  }

  // Trim trailing bullets within the bot-forge block so the closing marker remains intact
  const lines = block.split('\n');
  const endMarker = lines[lines.length - 1];
  const kept = [];
  for (let i = 0; i < lines.length - 1; i++) {
    const trial = [...kept, lines[i], endMarker].join('\n');
    if (trial.length <= available) kept.push(lines[i]);
    else break;
  }
  if (kept.length <= 1) return clipText(base, maxChars);
  return `${base}${sep}${[...kept, endMarker].join('\n')}`;
}

function buildPersonaBlockFallback(mapping, parsedSkills) {
  const roleId = mapping.roleId;
  const begin = `<!-- BOT-FORGE:BEGIN ${roleId} -->`;
  const end = `<!-- BOT-FORGE:END ${roleId} -->`;
  const lines = [begin, `## [bot-forge] ${mapping.roleName || roleId}`];
  if (mapping.mcpCapabilitySummary) {
    lines.push(`职责路由：${clipText(mapping.mcpCapabilitySummary, 220)}`);
  }
  for (const sk of parsedSkills || []) {
    lines.push(`- [技能] ${sk.name}: ${clipText(sk.summary || sk.description || '', 120)}`);
  }
  lines.push(end);
  return lines.join('\n');
}

function loadStagedRoleSkills({ stageDir, mapping, mcpRouting = {} }) {
  const results = [];
  const seenIds = new Set();
  const rtDir = path.join(stageDir, 'runtime-skills', mapping.targetBotId);
  const scanned = fs.existsSync(rtDir)
    ? scanSkillDirectoryReadOnly(rtDir, 'bot', { allowedRoots: [stageDir] })
    : [];
  const scannedBySlug = new Map(scanned.map(s => [s.slug, s]));
  const scannedBySanitizedId = new Map(scanned.map(s => [sanitizeSkillId(s.slug, 'skill'), s]));

  const patchList = Array.isArray(mapping.skillsPatch) ? mapping.skillsPatch : [];
  for (const item of patchList) {
    if (!item || !item.id || !item.name) continue;
    const id = ID_RE.test(item.id) ? item.id : sanitizeSkillId(item.id, 'skill');
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const md = scannedBySanitizedId.get(id) || scannedBySlug.get(slugifySkill(item.name));
    results.push({
      id,
      slug: md?.slug || slugifySkill(item.name || id),
      name: clipText(String(item.name).trim(), 39),
      desc: clipText(String(item.desc || item.name).trim(), 580),
      triggers: Array.isArray(md?.triggers) ? md.triggers : []
    });
  }

  for (const md of scanned) {
    const id = sanitizeSkillId(md.slug, 'skill');
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const trigText = md.triggers?.length ? ` [关键词: ${md.triggers.slice(0, 5).join(', ')}]` : '';
    results.push({
      id,
      slug: md.slug,
      name: clipText(String(md.name || md.slug).trim(), 39),
      desc: clipText((String(md.description || md.summary || md.name || '').trim() + trigText).trim(), 580),
      triggers: Array.isArray(md.triggers) ? md.triggers : []
    });
  }

  // Fallback for tests or partial stages with direct SKILL.md under project-skills
  if (results.length === 0 && Array.isArray(mcpRouting.skills)) {
    for (const ref of mcpRouting.skills) {
      const slug = slugifySkill(ref.slug || ref.name);
      const projSkillFile = path.join(stageDir, 'project-skills', '.agents', 'skills', slug, 'SKILL.md');
      if (!fs.existsSync(projSkillFile)) continue;
      try {
        const md = parseSkillMarkdown(fs.readFileSync(projSkillFile, 'utf8'), slug);
        const id = sanitizeSkillId(slug, 'skill');
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        results.push({
          id,
          slug: md.slug,
          name: clipText(md.name || slug, 39),
          desc: clipText(md.description || md.summary || md.name || slug, 580),
          triggers: md.triggers || []
        });
      } catch (_) {}
    }
  }

  return results;
}

/**
 * Strictly read-only preview of bot-forge upgrades for a single Bot.
 */
function previewBotForgeSync({ bot, stageDir = '', userDataDir = '', roleIdOverride = '' } = {}) {
  if (!bot || typeof bot !== 'object' || !validBotId(bot.id)) {
    throw fail('INVALID_BOT_ID', 'Bot 无效，无法检查升级预览');
  }

  const hasRollback = hasBotRollbackSnapshot(userDataDir, bot.id);
  const resolvedStageDir = resolveDefaultStageDir(stageDir);
  if (!resolvedStageDir) {
    return {
      ok: true,
      found: false,
      reason: 'NO_STAGE_DIR',
      stageDir: '',
      generatedAt: null,
      botId: bot.id,
      roleId: '',
      roleName: '',
      strategy: '',
      mcpCapabilitySummary: '',
      persona: {
        beforeLength: typeof bot.persona === 'string' ? bot.persona.length : 0,
        afterLength: typeof bot.persona === 'string' ? bot.persona.length : 0,
        maxChars: MAX_PERSONA_CHARS,
        changed: false,
        blockPreview: ''
      },
      skills: [],
      availableRoles: [],
      hasRollbackSnapshot: hasRollback
    };
  }

  const patchDoc = readBoundedRegularJson(path.join(resolvedStageDir, 'staged-bots-patch.json'));
  const mcpDoc = readBoundedRegularJson(path.join(resolvedStageDir, 'mcp-subagent-routing.json')) || {};
  const roleMappings = Array.isArray(patchDoc?.roleMappings) ? patchDoc.roleMappings : [];
  const routes = Array.isArray(mcpDoc?.routes) ? mcpDoc.routes : [];

  const availableRoles = roleMappings.map(m => ({
    roleId: m.roleId,
    roleName: m.roleName || m.roleId,
    targetBotId: m.targetBotId || ''
  }));

  let selected = null;
  if (typeof roleIdOverride === 'string' && roleIdOverride.trim()) {
    selected = roleMappings.find(m => m.roleId === roleIdOverride.trim()) || null;
  } else {
    selected = roleMappings.find(m => m.targetBotId === bot.id) || null;
  }

  if (!selected) {
    return {
      ok: true,
      found: false,
      reason: 'ROLE_NOT_MATCHED',
      stageDir: resolvedStageDir,
      generatedAt: patchDoc?.generatedAt || null,
      botId: bot.id,
      roleId: '',
      roleName: '',
      strategy: '',
      mcpCapabilitySummary: '',
      persona: {
        beforeLength: typeof bot.persona === 'string' ? bot.persona.length : 0,
        afterLength: typeof bot.persona === 'string' ? bot.persona.length : 0,
        maxChars: MAX_PERSONA_CHARS,
        changed: false,
        blockPreview: ''
      },
      skills: [],
      availableRoles,
      hasRollbackSnapshot: hasRollback
    };
  }

  const mcpRoute = routes.find(r => r.roleId === selected.roleId) || {};
  const stagedSkills = loadStagedRoleSkills({ stageDir: resolvedStageDir, mapping: selected, mcpRouting: mcpRoute });
  const rawPersonaBlock = (typeof selected.personaBlock === 'string' && selected.personaBlock.trim())
    ? selected.personaBlock.trim()
    : buildPersonaBlockFallback({ ...selected, mcpCapabilitySummary: selected.mcpCapabilitySummary || mcpRoute.whenToCall || '' }, stagedSkills);

  const beforePersona = typeof bot.persona === 'string' ? bot.persona : '';
  const nextPersona = mergePersonaWithBlock(beforePersona, selected.roleId, rawPersonaBlock, MAX_PERSONA_CHARS);

  const existingSkillById = new Map();
  for (const s of Array.isArray(bot.skills) ? bot.skills : []) {
    if (!s || !s.id) continue;
    existingSkillById.set(String(s.id), s);
    existingSkillById.set(sanitizeSkillId(s.id, 'skill'), s);
  }

  const skillsDiff = stagedSkills.map(sk => {
    const prev = existingSkillById.get(sk.id);
    const status = !prev
      ? 'new'
      : ((prev.name !== sk.name || (prev.desc || prev.description || '') !== sk.desc) ? 'update' : 'unchanged');
    return {
      ...sk,
      status
    };
  });

  return {
    ok: true,
    found: true,
    stageDir: resolvedStageDir,
    generatedAt: patchDoc?.generatedAt || null,
    botId: bot.id,
    roleId: selected.roleId,
    roleName: selected.roleName || selected.roleId,
    strategy: selected.strategy || '',
    mcpCapabilitySummary: selected.mcpCapabilitySummary || mcpRoute.whenToCall || '',
    persona: {
      beforeLength: beforePersona.length,
      afterLength: nextPersona.length,
      maxChars: MAX_PERSONA_CHARS,
      changed: nextPersona !== beforePersona,
      blockPreview: rawPersonaBlock
    },
    skills: skillsDiff,
    availableRoles,
    hasRollbackSnapshot: hasRollback
  };
}

/**
 * Apply confirmed bot-forge upgrades for a single Bot with atomic rollback snapshot.
 */
function applyBotForgeSync({
  bot,
  stageDir = '',
  userDataDir = '',
  roleIdOverride = '',
  includePersona = true,
  selectedSkillIds = null
} = {}) {
  const preview = previewBotForgeSync({ bot, stageDir, userDataDir, roleIdOverride });
  if (!preview.found) {
    throw fail(preview.reason || 'BOT_FORGE_STAGE_NOT_FOUND', '当前暂存目录未包含可应用于此 Bot 的升级补丁');
  }

  writeSnapshotAtomicNoSymlink(userDataDir, bot);

  const existingPersona = typeof bot.persona === 'string' ? bot.persona : '';
  const nextPersona = includePersona === false
    ? existingPersona
    : mergePersonaWithBlock(existingPersona, preview.roleId, preview.persona.blockPreview, MAX_PERSONA_CHARS);

  const selectedSet = Array.isArray(selectedSkillIds)
    ? new Set(selectedSkillIds.map(x => sanitizeSkillId(x, 'skill')))
    : null;

  const incomingSkills = preview.skills.filter(sk => !selectedSet || selectedSet.has(sk.id));
  const mergedSkills = [];
  const byId = new Map();

  for (const prev of Array.isArray(bot.skills) ? bot.skills : []) {
    if (!prev || typeof prev !== 'object' || !prev.id || !prev.name) continue;
    const entry = {
      id: ID_RE.test(prev.id) ? prev.id : sanitizeSkillId(prev.id, 'skill'),
      name: clipText(String(prev.name).trim(), 39),
      desc: clipText(String(prev.desc || prev.description || '').trim(), 580)
    };
    if (!byId.has(entry.id) && mergedSkills.length < MAX_BOT_SKILLS) {
      byId.set(entry.id, entry);
      mergedSkills.push(entry);
    }
  }

  let addedSkillsCount = 0;
  let updatedSkillsCount = 0;
  for (const inc of incomingSkills) {
    const id = ID_RE.test(inc.id) ? inc.id : sanitizeSkillId(inc.id, 'skill');
    const name = clipText(String(inc.name).trim(), 39);
    const desc = clipText(String(inc.desc || inc.name).trim(), 580);
    const prev = byId.get(id);
    if (prev) {
      if (prev.name !== name || prev.desc !== desc) {
        prev.name = name;
        prev.desc = desc;
        updatedSkillsCount += 1;
      }
    } else if (mergedSkills.length < MAX_BOT_SKILLS) {
      const copy = { id, name, desc };
      byId.set(id, copy);
      mergedSkills.push(copy);
      addedSkillsCount += 1;
    }
  }

  return {
    ok: true,
    patch: {
      persona: nextPersona,
      skills: mergedSkills
    },
    summary: {
      roleId: preview.roleId,
      personaUpdated: nextPersona !== existingPersona,
      addedSkillsCount,
      updatedSkillsCount,
      totalSkills: mergedSkills.length
    },
    hasRollbackSnapshot: hasBotRollbackSnapshot(userDataDir, bot.id)
  };
}

/**
 * Restore the Bot's pre-sync persona & skills from the saved rollback snapshot.
 */
function rollbackBotForgeSync({ botId, userDataDir } = {}) {
  if (!validBotId(botId)) throw fail('INVALID_BOT_ID', 'Bot ID 无效');
  const file = snapshotPathForBot(userDataDir, botId);
  const snap = readBoundedRegularJson(file);
  if (!snap || snap.botId !== botId) {
    throw fail('BOT_FORGE_NO_SNAPSHOT', '未找到可回退的 bot-forge 升级快照');
  }
  const patch = {
    persona: typeof snap.previousPersona === 'string' ? snap.previousPersona : '',
    skills: Array.isArray(snap.previousSkills) ? snap.previousSkills : [],
    disabledSkillIds: Array.isArray(snap.previousDisabledSkillIds) ? snap.previousDisabledSkillIds : []
  };
  try { fs.unlinkSync(file); } catch (_) {}
  return {
    ok: true,
    botId,
    capturedAt: snap.capturedAt || null,
    patch,
    hasRollbackSnapshot: false
  };
}

module.exports = {
  MAX_PERSONA_CHARS,
  MAX_BOT_SKILLS,
  DEFAULT_STAGE_CANDIDATES,
  sanitizeSkillId,
  resolveDefaultStageDir,
  hasBotRollbackSnapshot,
  previewBotForgeSync,
  applyBotForgeSync,
  rollbackBotForgeSync
};
