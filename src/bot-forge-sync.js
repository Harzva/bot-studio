'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { validBotId } = require('./persistence');
const { parseSkillMarkdown, scanSkillDirectoryReadOnly, slugifySkill } = require('./bot-skill-registry');
const {
  EVOLUTION_STAGES,
  normalizeEvolutionMeta,
  deriveStage,
  scanPayloadForLeaks,
  evaluateHoldoutContract,
  parseManagedPersonaBlock,
  replaceManagedPersonaBlock
} = require('./evolution-core');
const {
  detectSecretMaterial,
  computeSkillContentHashes,
  verifyPlanHash
} = require('./control-plane-sync');
const {
  applyEvolutionTransaction,
  rollbackEvolutionTransaction
} = require('./control-plane-fs');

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

function redactTraceText(text, maxLen = 140) {
  const collapsed = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const redacted = collapsed
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[PRIVATE_KEY_REDACTED]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[bpas]-[A-Za-z0-9-]{10,})\b/g, '[SECRET_REDACTED]')
    .replace(/(\/(?:Users|home)\/)[^/\s'"]+/g, '$1[USER]');
  return clipText(redacted, maxLen);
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

function readBoundedRegularText(filePath, maxBytes = MAX_STAGE_JSON_BYTES) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (_) {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) {
    return null;
  }
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (_) {
    return null;
  }
}

function readOptionalBoundedRegularJson(filePath, maxBytes = MAX_STAGE_JSON_BYTES) {
  const raw = readBoundedRegularText(filePath, maxBytes);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function findLatestBenchmarkSummary(runRoot) {
  if (!runRoot) return null;
  const parentDir = path.dirname(runRoot);
  let entries;
  try {
    entries = fs.readdirSync(parentDir);
  } catch (_) {
    return null;
  }
  const candidates = entries
    .filter(name => /^closed-loop-exp-/.test(name))
    .sort((a, b) => b.localeCompare(a));

  for (const name of candidates) {
    const expDir = path.join(parentDir, name);
    try {
      const st = fs.lstatSync(expDir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
    } catch (_) {
      continue;
    }
    const doc = readOptionalBoundedRegularJson(path.join(expDir, 'eval-summary.json'));
    if (!doc || !Array.isArray(doc.arms) || !doc.arms.length) continue;
    const arms = doc.arms.slice(0, 8).map(arm => ({
      name: redactTraceText(arm?.name || '', 40),
      label: redactTraceText(arm?.label || arm?.name || '', 60),
      avgScore: Number.isFinite(Number(arm?.avgScore)) ? Number(arm.avgScore) : 0,
      fullPassCount: Number.isFinite(Number(arm?.fullPassCount)) ? Number(arm.fullPassCount) : 0,
      taskCount: Array.isArray(arm?.tasks) ? arm.tasks.length : (Number(arm?.taskCount) || 0),
      checksPassed: Number.isFinite(Number(arm?.checksPassed)) ? Number(arm.checksPassed) : 0,
      checksTotal: Number.isFinite(Number(arm?.checksTotal)) ? Number(arm.checksTotal) : 0
    }));
    const hv2 = doc.harnessV2 && typeof doc.harnessV2 === 'object'
      ? {
          version: Number(doc.harnessV2.version) || 2,
          activePersona: Number(doc.harnessV2.activePersona) || 0,
          activeRules: Number(doc.harnessV2.activeRules) || 0,
          activeSkills: Number(doc.harnessV2.activeSkills) || 0
        }
      : null;
    return {
      suiteId: redactTraceText(doc.suiteId || name, 80),
      generatedAt: doc.generatedAt || null,
      harnessV2: hv2,
      arms
    };
  }
  return null;
}

function loadDistillationEvolution({ stageDir, roleId = '', userDataDir = '', botId = '' } = {}) {
  const emptyGovernance = { hasSnapshot: false, modeOctal: null, capturedAt: null };
  let governance = emptyGovernance;
  const snapFile = snapshotPathForBot(userDataDir, botId);
  if (snapFile) {
    try {
      const st = fs.lstatSync(snapFile);
      if (!st.isSymbolicLink() && st.isFile()) {
        const snapDoc = readOptionalBoundedRegularJson(snapFile);
        governance = {
          hasSnapshot: true,
          modeOctal: '0' + (st.mode & 0o777).toString(8),
          capturedAt: snapDoc?.capturedAt || null
        };
      }
    } catch (_) {
      governance = emptyGovernance;
    }
  }

  if (typeof stageDir !== 'string' || !stageDir.trim()) {
    return { available: false, runId: '', funnel: null, evidenceSummary: null, roleTrace: null, benchmark: null, governance };
  }
  const resolvedStage = path.resolve(stageDir);
  const runRoot = path.dirname(resolvedStage);

  let funnel = null;
  const idxDoc = readOptionalBoundedRegularJson(path.join(runRoot, 'refined', 'index.json'));
  if (idxDoc && typeof idxDoc === 'object' && Number.isFinite(Number(idxDoc.sessionCount))) {
    const bySource = Object.create(null);
    if (Array.isArray(idxDoc.sessions)) {
      for (const sess of idxDoc.sessions) {
        const src = redactTraceText(sess?.sourceAgent || 'unknown', 40) || 'unknown';
        bySource[src] = (bySource[src] || 0) + 1;
      }
    }
    funnel = {
      sessionCount: Number(idxDoc.sessionCount) || 0,
      totalRawBytes: Number(idxDoc.totalRawBytes) || 0,
      totalL1Bytes: Number(idxDoc.totalL1Bytes) || 0,
      totalL2Bytes: Number(idxDoc.totalL2Bytes) || 0,
      overallL1ReductionPct: Number(idxDoc.overallL1ReductionPct) || 0,
      overallL2ReductionPct: Number(idxDoc.overallL2ReductionPct) || 0,
      totalEstL1Tokens: Number(idxDoc.totalEstL1Tokens) || 0,
      totalEstL2Tokens: Number(idxDoc.totalEstL2Tokens) || 0,
      totalSecretsRedacted: Number(idxDoc.totalSecretsRedacted) || 0,
      bySource: { ...bySource }
    };
  }

  let evidenceSummary = null;
  const evRaw = readBoundedRegularText(path.join(runRoot, 'forge', 'evidence.jsonl'));
  if (evRaw) {
    const bySignalType = Object.create(null);
    let totalAtoms = 0;
    for (const line of evRaw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed);
        totalAtoms += 1;
        const stype = redactTraceText(rec?.signalType || rec?.kind || 'other', 40) || 'other';
        bySignalType[stype] = (bySignalType[stype] || 0) + 1;
      } catch (_) {
        // Ignore malformed optional evidence line.
      }
    }
    if (totalAtoms > 0) {
      evidenceSummary = { totalAtoms, bySignalType: { ...bySignalType } };
    }
  }

  let roleTrace = null;
  const upgradesDoc = readOptionalBoundedRegularJson(path.join(runRoot, 'forge', 'botstudio-upgrades.json'));
  const normalizedRoleId = typeof roleId === 'string' ? roleId.trim() : '';
  if (upgradesDoc && Array.isArray(upgradesDoc.upgrades) && normalizedRoleId) {
    const up = upgradesDoc.upgrades.find(item => item && item.botId === normalizedRoleId);
    if (up && up.metaProfilePatch) {
      const rules = (Array.isArray(up.metaProfilePatch.rulesDelta) ? up.metaProfilePatch.rulesDelta : [])
        .slice(0, 8)
        .map(r => ({
          id: redactTraceText(r?.id || '', 60),
          text: redactTraceText(r?.text || '', 160),
          kind: redactTraceText(r?.kind || '', 40),
          confidence: Number.isFinite(Number(r?.confidence)) ? Number(r.confidence) : null,
          evidence: (Array.isArray(r?.evidenceRefs) ? r.evidenceRefs : []).slice(0, 3).map(ev => ({
            atomId: redactTraceText(ev?.atomId || '', 60),
            sourceAgent: redactTraceText(ev?.sourceAgent || '', 40),
            sessionId: redactTraceText(String(ev?.sessionId || '').slice(0, 12), 16),
            lineRef: Number.isFinite(Number(ev?.lineRef)) ? Number(ev.lineRef) : null,
            turnIndex: Number.isFinite(Number(ev?.turnIndex)) ? Number(ev.turnIndex) : null,
            signalType: redactTraceText(ev?.signalType || '', 40),
            excerpt: redactTraceText(ev?.excerpt || '', 140)
          }))
        }));
      const skills = (Array.isArray(up.metaProfilePatch.skillsToAttach) ? up.metaProfilePatch.skillsToAttach : [])
        .slice(0, 8)
        .map(sk => ({
          id: redactTraceText(sk?.id || sk?.slug || '', 60),
          name: redactTraceText(sk?.name || sk?.id || '', 80),
          confidence: Number.isFinite(Number(sk?.confidence)) ? Number(sk.confidence) : null,
          evidenceCount: Array.isArray(sk?.evidenceRefs) ? sk.evidenceRefs.length : 0
        }));
      roleTrace = {
        roleId: redactTraceText(normalizedRoleId, 80),
        roleName: redactTraceText(up.botName || normalizedRoleId, 80),
        rules,
        skills
      };
    }
  }

  const benchmark = findLatestBenchmarkSummary(runRoot);
  return {
    available: Boolean(funnel || evidenceSummary || roleTrace || benchmark),
    runId: redactTraceText(path.basename(runRoot), 80),
    funnel,
    evidenceSummary,
    roleTrace,
    benchmark,
    governance
  };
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
      hasRollbackSnapshot: hasRollback,
      evolution: null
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
      hasRollbackSnapshot: hasRollback,
      evolution: loadDistillationEvolution({ stageDir: resolvedStageDir, roleId: '', userDataDir, botId: bot.id })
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
    hasRollbackSnapshot: hasRollback,
    evolution: loadDistillationEvolution({ stageDir: resolvedStageDir, roleId: selected.roleId, userDataDir, botId: bot.id })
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

/**
 * T1 distillation & 3-second static holdout evaluation.
 * Never accesses raw session bodies (enforces `scanPayloadForLeaks` fail-closed gate)
 * and degrades gracefully to `no-key` / `offline` without throwing.
 */
async function distillAndEvaluateT1({
  t0Draft = {},
  holdoutEpisodes = [],
  botContext = {},
  llmCompiler = null,
  offline = false
} = {}) {
  const draft = t0Draft && typeof t0Draft === 'object' ? t0Draft : {};
  const leakScan = scanPayloadForLeaks({
    t0Draft: draft,
    holdoutEpisodes: Array.isArray(holdoutEpisodes) ? holdoutEpisodes : [],
    botContext: botContext && typeof botContext === 'object' ? botContext : {}
  });
  const findings = Array.isArray(leakScan?.findings) ? [...leakScan.findings] : [];
  if (!leakScan || leakScan.ok !== true) {
    return {
      ok: false,
      blocked: true,
      code: 'ERR_EVOLUTION_LEAK_DETECTED',
      findings,
      degraded: null,
      asset: null,
      evolutionMeta: null,
      holdout: null
    };
  }

  const textFields = [draft.rawMarkdown, draft.body, draft.content, draft.description, draft.personaBlock]
    .filter(v => typeof v === 'string' && v);
  for (const txt of textFields) {
    const sec = detectSecretMaterial(txt);
    if (!sec.safe) {
      return {
        ok: false,
        blocked: true,
        code: 'ERR_SECRET_MATERIAL_DETECTED',
        findings: sec.reasons.map(r => ({ type: r })),
        degraded: null,
        asset: null,
        evolutionMeta: null,
        holdout: null
      };
    }
  }

  const candidateContract = draft.contract || draft.candidateContract || {
    activationTrigger: draft.activationTrigger || null,
    guardSignature: draft.guardSignature || null,
    content: draft.rawMarkdown || draft.body || ''
  };
  const baseHoldout = evaluateHoldoutContract(candidateContract, holdoutEpisodes);

  const buildAssetAndMeta = ({ assetOverride = null, tier = 'T0', holdoutResult = baseHoldout, version = 0 } = {}) => {
    const src = assetOverride && typeof assetOverride === 'object' ? assetOverride : draft;
    const baseMeta = {
      ...(draft.evolutionMeta && typeof draft.evolutionMeta === 'object' ? draft.evolutionMeta : {}),
      ...(src.evolutionMeta && typeof src.evolutionMeta === 'object' ? src.evolutionMeta : {}),
      tier,
      qualityTier: tier === 'T1' ? 'T1-Semantic' : 'T0-Deterministic',
      version,
      holdout: holdoutResult
    };
    const evolutionMeta = normalizeEvolutionMeta(baseMeta);
    const asset = {
      ...draft,
      ...(assetOverride && typeof assetOverride === 'object' ? assetOverride : {}),
      slug: slugifySkill(src.slug || draft.slug || src.name || draft.name || 'evolved-skill'),
      evolutionMeta
    };
    return { asset, evolutionMeta };
  };

  const isOffline = offline === true || botContext?.offline === true;
  if (isOffline || typeof llmCompiler !== 'function') {
    const { asset, evolutionMeta } = buildAssetAndMeta({ tier: 'T0', holdoutResult: baseHoldout, version: 0 });
    return {
      ok: true,
      degraded: isOffline ? 'offline' : 'no-key',
      asset,
      evolutionMeta,
      holdout: baseHoldout
    };
  }

  try {
    const compiled = await llmCompiler({
      t0Draft: draft,
      structuredFeatures: draft.structuredFeatures || null,
      botContext,
      holdout: baseHoldout
    });
    const compiledLeak = scanPayloadForLeaks(compiled || {});
    if (!compiledLeak.ok) {
      return {
        ok: false,
        blocked: true,
        code: 'ERR_COMPILER_LEAK_DETECTED',
        findings: compiledLeak.findings || [],
        degraded: null,
        asset: null,
        evolutionMeta: null,
        holdout: baseHoldout
      };
    }
    const compiledContract = compiled?.contract || compiled?.candidateContract || candidateContract;
    const finalHoldout = compiledContract !== candidateContract
      ? evaluateHoldoutContract(compiledContract, holdoutEpisodes)
      : baseHoldout;
    const { asset, evolutionMeta } = buildAssetAndMeta({
      assetOverride: compiled,
      tier: 'T1',
      holdoutResult: finalHoldout,
      version: 1
    });
    return {
      ok: true,
      degraded: null,
      asset,
      evolutionMeta,
      holdout: finalHoldout
    };
  } catch (err) {
    const msg = String(err?.message || err?.code || '');
    const degradedMode = /key|auth|401|403|credential|no-key/i.test(msg) ? 'no-key' : 'offline';
    const { asset, evolutionMeta } = buildAssetAndMeta({ tier: 'T0', holdoutResult: baseHoldout, version: 0 });
    return {
      ok: true,
      degraded: degradedMode,
      asset,
      evolutionMeta,
      holdout: baseHoldout,
      reason: redactTraceText(msg, 120)
    };
  }
}

function previewUnifiedSync({
  bot,
  vaultRoot = '',
  userDataDir = '',
  stageDir = '',
  roleIdOverride = '',
  proposal = null,
  expectedPlanHash = null
} = {}) {
  if (!bot || typeof bot !== 'object' || !validBotId(bot.id)) {
    throw fail('INVALID_BOT_ID', 'Bot 无效，无法预览统一同步');
  }
  const effectiveVaultRoot = vaultRoot || userDataDir;
  const managedBlock = parseManagedPersonaBlock(typeof bot.persona === 'string' ? bot.persona : '');

  if (proposal && typeof proposal === 'object') {
    const validHash = expectedPlanHash ? verifyPlanHash(proposal, expectedPlanHash) : verifyPlanHash(proposal, proposal.planHash);
    const act = Array.isArray(proposal.actions) ? proposal.actions[0] : null;
    const personaBlock = act?.personaBlock || null;
    const personaPreview = typeof personaBlock === 'string'
      ? replaceManagedPersonaBlock(bot.persona || '', {
          expectedManagedHash: act?.expectedManagedPersonaHash ?? proposal.expectedManagedPersonaHash,
          newContent: personaBlock,
          txId: 'preview'
        })
      : { ok: true, persona: bot.persona || '', managedHash: managedBlock.managedHash || null };

    return {
      ok: Boolean(validHash && !proposal.blocked && personaPreview.ok),
      mode: 'evolution-proposal',
      kind: proposal.kind || act?.kind || 'import',
      botId: bot.id,
      planHash: proposal.planHash || null,
      planHashValid: validHash,
      blocked: Boolean(proposal.blocked),
      blockReasons: Array.isArray(proposal.blockReasons) ? proposal.blockReasons : [],
      slots: {
        manualSkillsCount: Array.isArray(bot.skills) ? bot.skills.length : 0,
        attachedLocalSkillsCount: Array.isArray(bot.attachedLocalSkills) ? bot.attachedLocalSkills.length : 0
      },
      managedBlock,
      personaPreview
    };
  }

  const bfPreview = previewBotForgeSync({ bot, stageDir, userDataDir: effectiveVaultRoot, roleIdOverride });
  return {
    ...bfPreview,
    mode: 'bot-forge',
    slots: {
      manualSkillsCount: Array.isArray(bot.skills) ? bot.skills.length : 0,
      attachedLocalSkillsCount: Array.isArray(bot.attachedLocalSkills) ? bot.attachedLocalSkills.length : 0
    },
    managedBlock
  };
}

function buildManualSkillFromPayload(payload, slug) {
  const id = ID_RE.test(payload?.id) ? payload.id : sanitizeSkillId(payload?.id || slug, 'skill');
  const name = clipText(String(payload?.name || payload?.pinnedName || slug).trim(), 39);
  const desc = payload?.rawMarkdown || payload?.pinnedRawMarkdown || payload?.desc || payload?.description || payload?.body || payload?.pinnedBody || name;
  return {
    id,
    slug,
    name,
    desc: clipText(String(desc).trim(), 580)
  };
}

function applyProposalMutationToBot(existingBot, proposal, txId) {
  const nextBot = structuredClone(existingBot);
  if (!Array.isArray(nextBot.skills)) nextBot.skills = [];
  if (!Array.isArray(nextBot.attachedLocalSkills)) nextBot.attachedLocalSkills = [];

  const actions = Array.isArray(proposal.actions) ? proposal.actions : [];
  let personaBlock = null;
  let expectedManagedPersonaHash;

  for (const act of actions) {
    const kind = act.kind || proposal.kind;
    const sp = act.skillPayload && typeof act.skillPayload === 'object' ? act.skillPayload : {};
    const slug = slugifySkill(sp.slug || act.assetId || sp.name || 'skill');

    if (typeof act.personaBlock === 'string') {
      personaBlock = act.personaBlock;
    }
    if (act.expectedManagedPersonaHash !== undefined) {
      expectedManagedPersonaHash = act.expectedManagedPersonaHash;
    }

    if (kind === 'promote-manual') {
      const attIdx = nextBot.attachedLocalSkills.findIndex(a => a && typeof a === 'object' && slugifySkill(a.slug || a.name || a.id) === slug);
      const att = attIdx >= 0 ? nextBot.attachedLocalSkills[attIdx] : null;
      const manualEntry = buildManualSkillFromPayload(att ? { ...att, ...sp } : sp, slug);
      const existIdx = nextBot.skills.findIndex(s => s && slugifySkill(s.slug || s.id || s.name) === slug);
      if (existIdx >= 0) nextBot.skills[existIdx] = manualEntry;
      else nextBot.skills.push(manualEntry);

      const promotedMeta = {
        ...(att || {}),
        slug,
        status: 'promoted_to_manual',
        promotedAtRev: (Number.isInteger(existingBot.metaRev) ? existingBot.metaRev : 0) + 1,
        promotedSkillId: manualEntry.id,
        promotedSkill: manualEntry
      };
      if (attIdx >= 0) nextBot.attachedLocalSkills[attIdx] = promotedMeta;
      else nextBot.attachedLocalSkills.push(promotedMeta);
      continue;
    }

    if (kind === 'import' || kind === 'evolution-upgrade') {
      const rawContent = sp.rawMarkdown || sp.pinnedRawMarkdown || sp.body || sp.pinnedBody || sp.description || sp.desc || '';
      const contentHash = rawContent ? computeSkillContentHashes(rawContent).canonicalHash : (sp.pinnedContentHash || sp.baseContentHash || null);
      const attIdx = nextBot.attachedLocalSkills.findIndex(a => a && typeof a === 'object' && slugifySkill(a.slug || a.name || a.id) === slug);
      const prevAtt = attIdx >= 0 ? nextBot.attachedLocalSkills[attIdx] : {};
      const nextAtt = {
        ...prevAtt,
        slug,
        sourceRuntime: sp.sourceRuntime ?? prevAtt.sourceRuntime ?? null,
        sourceKind: sp.sourceKind ?? prevAtt.sourceKind ?? 'evolution',
        syncPolicy: sp.syncPolicy || prevAtt.syncPolicy || 'pinned',
        status: 'active',
        baseContentHash: sp.baseContentHash ?? prevAtt.baseContentHash ?? contentHash,
        pinnedContentHash: sp.pinnedContentHash ?? contentHash,
        pinnedName: sp.pinnedName || sp.name || prevAtt.pinnedName || slug,
        pinnedDescription: sp.pinnedDescription ?? sp.description ?? sp.desc ?? prevAtt.pinnedDescription ?? '',
        pinnedBody: sp.pinnedBody ?? sp.body ?? prevAtt.pinnedBody ?? '',
        ...(typeof (sp.pinnedRawMarkdown || sp.rawMarkdown) === 'string'
          ? { pinnedRawMarkdown: sp.pinnedRawMarkdown || sp.rawMarkdown }
          : {}),
        ...(act.baseManualHash || sp.baseManualHash ? { overridesManual: true, baseManualHash: act.baseManualHash || sp.baseManualHash } : {}),
        evolutionMeta: normalizeEvolutionMeta({
          ...(prevAtt.evolutionMeta || {}),
          ...(sp.evolutionMeta || {}),
          stage: EVOLUTION_STAGES.MANAGED,
          txId
        }),
        lastSyncedAt: new Date().toISOString()
      };
      if (attIdx >= 0) nextBot.attachedLocalSkills[attIdx] = nextAtt;
      else nextBot.attachedLocalSkills.push(nextAtt);
      continue;
    }

    if (kind === 'drift-resolve') {
      const strategy = act.driftStrategy || proposal.driftStrategy;
      const attIdx = nextBot.attachedLocalSkills.findIndex(a => a && typeof a === 'object' && slugifySkill(a.slug || a.name || a.id) === slug);
      const prevAtt = attIdx >= 0 ? { ...nextBot.attachedLocalSkills[attIdx] } : { slug, syncPolicy: 'pinned' };
      const manualIdx = nextBot.skills.findIndex(s => s && slugifySkill(s.slug || s.id || s.name) === slug);
      const manualSkill = manualIdx >= 0 ? nextBot.skills[manualIdx] : null;
      const curManualHash = manualSkill ? computeSkillContentHashes(String(manualSkill.rawMarkdown || manualSkill.body || manualSkill.desc || '')).canonicalHash : null;

      if (strategy === 'keep-managed') {
        if (curManualHash) prevAtt.baseManualHash = act.baseManualHash || curManualHash;
        prevAtt.pendingCandidate = null;
        prevAtt.lastSyncedAt = new Date().toISOString();
      } else if (strategy === 'take-external') {
        const rawContent = sp.rawMarkdown || sp.pinnedRawMarkdown || sp.body || sp.pinnedBody || '';
        const newHash = rawContent ? computeSkillContentHashes(rawContent).canonicalHash : (sp.pinnedContentHash || prevAtt.pinnedContentHash || null);
        prevAtt.syncPolicy = 'pinned';
        prevAtt.baseContentHash = sp.baseContentHash || newHash;
        prevAtt.pinnedContentHash = newHash;
        if (sp.pinnedName || sp.name) prevAtt.pinnedName = sp.pinnedName || sp.name;
        if (sp.pinnedDescription !== undefined || sp.description !== undefined) prevAtt.pinnedDescription = sp.pinnedDescription ?? sp.description;
        if (sp.pinnedBody !== undefined || sp.body !== undefined) prevAtt.pinnedBody = sp.pinnedBody ?? sp.body;
        if (typeof (sp.pinnedRawMarkdown || sp.rawMarkdown) === 'string') prevAtt.pinnedRawMarkdown = sp.pinnedRawMarkdown || sp.rawMarkdown;
        if (curManualHash) prevAtt.baseManualHash = curManualHash;
        prevAtt.pendingCandidate = null;
        prevAtt.lastSyncedAt = new Date().toISOString();
      } else if (strategy === 'fork-draft') {
        prevAtt.syncPolicy = 'forked-override';
        prevAtt.pendingCandidate = null;
        prevAtt.lastSyncedAt = new Date().toISOString();
      }
      if (attIdx >= 0) nextBot.attachedLocalSkills[attIdx] = prevAtt;
      else nextBot.attachedLocalSkills.push(prevAtt);
    }
  }

  return {
    bot: nextBot,
    personaBlock,
    expectedManagedPersonaHash
  };
}

/**
 * Unified WAL-backed sync application across both bot-forge stages and control-plane evolution proposals.
 */
async function applyUnifiedSync({
  vaultRoot = '',
  userDataDir = '',
  botId = '',
  bot = null,
  txId = '',
  operationId = null,
  proposal = null,
  expectedPlanHash = null,
  stageDir = '',
  roleIdOverride = '',
  includePersona = true,
  selectedSkillIds = null,
  expectedManagedPersonaHash = undefined
} = {}) {
  const effectiveVaultRoot = vaultRoot || userDataDir;
  const effectiveBotId = botId || bot?.id;
  const effectiveTxId = txId || operationId || `tx-${crypto.randomBytes(6).toString('hex')}`;
  if (!validBotId(effectiveBotId)) throw fail('INVALID_BOT_ID', 'Bot ID 无效');

  if (proposal && typeof proposal === 'object') {
    if (proposal.blocked) {
      throw fail('PROPOSAL_BLOCKED', `提案被安全门禁拦截: ${(proposal.blockReasons || []).join(', ')}`);
    }
    const targetHash = expectedPlanHash || proposal.planHash;
    if (!verifyPlanHash(proposal, targetHash)) {
      throw fail('PLAN_HASH_MISMATCH', '提案 planHash 校验失败');
    }
    const firstAct = Array.isArray(proposal.actions) ? proposal.actions[0] : null;
    const receipt = await applyEvolutionTransaction({
      vaultRoot: effectiveVaultRoot,
      botId: effectiveBotId,
      txId: effectiveTxId,
      expectedManagedPersonaHash,
      mutateBot: currentBot => applyProposalMutationToBot(currentBot, proposal, effectiveTxId),
      eventMeta: {
        kind: `unified-${proposal.kind || firstAct?.kind || 'evolution'}`,
        assetId: proposal.assetId || firstAct?.assetId || null,
        slug: firstAct?.skillPayload?.slug || proposal.assetId || null
      }
    });
    return {
      ...receipt,
      mode: 'evolution-proposal',
      kind: proposal.kind || firstAct?.kind || null
    };
  }

  // Bot-forge stage apply routed through the exact same WAL transaction engine
  const receipt = await applyEvolutionTransaction({
    vaultRoot: effectiveVaultRoot,
    botId: effectiveBotId,
    txId: effectiveTxId,
    expectedManagedPersonaHash,
    mutateBot: currentBot => {
      const preview = previewBotForgeSync({
        bot: currentBot,
        stageDir,
        userDataDir: effectiveVaultRoot,
        roleIdOverride
      });
      if (!preview.found) {
        throw fail(preview.reason || 'BOT_FORGE_STAGE_NOT_FOUND', '当前暂存目录未包含可应用于此 Bot 的升级补丁');
      }
      const selectedSet = Array.isArray(selectedSkillIds)
        ? new Set(selectedSkillIds.map(x => sanitizeSkillId(x, 'skill')))
        : null;
      const incomingSkills = preview.skills.filter(sk => !selectedSet || selectedSet.has(sk.id));
      const mergedSkills = [];
      const byId = new Map();
      for (const prev of Array.isArray(currentBot.skills) ? currentBot.skills : []) {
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
      for (const inc of incomingSkills) {
        const id = ID_RE.test(inc.id) ? inc.id : sanitizeSkillId(inc.id, 'skill');
        const name = clipText(String(inc.name).trim(), 39);
        const desc = clipText(String(inc.desc || inc.name).trim(), 580);
        const prev = byId.get(id);
        if (prev) {
          prev.name = name;
          prev.desc = desc;
        } else if (mergedSkills.length < MAX_BOT_SKILLS) {
          const copy = { id, name, desc };
          byId.set(id, copy);
          mergedSkills.push(copy);
        }
      }
      const nextBot = { ...currentBot, skills: mergedSkills };
      const cleanBlock = includePersona === false
        ? undefined
        : String(preview.persona.blockPreview || '')
            .replace(/<!--\s*BOT-FORGE:BEGIN[^>]*-->\r?\n?/g, '')
            .replace(/\r?\n?<!--\s*BOT-FORGE:END[^>]*-->/g, '')
            .trim();
      return {
        bot: nextBot,
        personaBlock: cleanBlock,
        expectedManagedPersonaHash
      };
    },
    eventMeta: {
      kind: 'unified-bot-forge',
      assetId: roleIdOverride || effectiveBotId
    }
  });

  return {
    ...receipt,
    mode: 'bot-forge'
  };
}

/**
 * Unified WAL rollback restoring both skill slots and managed persona block atomically.
 */
async function rollbackUnifiedSync({
  vaultRoot = '',
  userDataDir = '',
  botId = '',
  txId = '',
  operationId = null,
  preserveUnmanagedPersonaEdits = true
} = {}) {
  const effectiveVaultRoot = vaultRoot || userDataDir;
  const targetTxId = txId || operationId;
  return rollbackEvolutionTransaction({
    vaultRoot: effectiveVaultRoot,
    botId,
    txId: targetTxId,
    preserveUnmanagedPersonaEdits
  });
}

module.exports = {
  MAX_PERSONA_CHARS,
  MAX_BOT_SKILLS,
  DEFAULT_STAGE_CANDIDATES,
  sanitizeSkillId,
  redactTraceText,
  resolveDefaultStageDir,
  hasBotRollbackSnapshot,
  loadDistillationEvolution,
  previewBotForgeSync,
  applyBotForgeSync,
  rollbackBotForgeSync,
  distillAndEvaluateT1,
  previewUnifiedSync,
  applyUnifiedSync,
  rollbackUnifiedSync
};
