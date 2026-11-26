'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { decodeGrokKey } = require('./agent-memory-migration');
const { redactSecrets } = require('./secret-redactor');
const { sameDirectoryStat } = require('./fs-identity');
const { validBotId } = require('./persistence');

const SOURCE = 'grokbot';
const ROSTER_SUFFIX = '.roster.last-roster';
const SOURCE_ID = /^grokbot_[a-f0-9]{40}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const MAX_LEGACY_BYTES = 16 * 1024 * 1024;
const MAX_ROSTER_BYTES = 1024 * 1024;
const MAX_DIRECTORY_ENTRIES = 2048;
const MAX_ROSTERS = 16;
const MAX_CANDIDATES = 500;
const MAX_APPROVED_ROOTS = 2048;

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const knownLocalPath = value => typeof value === 'string' && path.isAbsolute(value) &&
  value.length <= 4096 && !value.includes('\0') && path.normalize(value) === value;
const active = bot => isRecord(bot) && !bot.archivedAt && !bot.revokedAt && !bot.deletedAt && bot.deleted !== true;
const local = bot => !bot.nodeHostId && !bot.nodeId && !bot.workspaceInstanceId && !bot.orgSpaceId &&
  !bot.organizationId && (!bot.spaceId || bot.spaceId === 'personal') && bot.temporary !== true &&
  !['node', 'remote'].includes(bot.executionLocation);

const owner = stat => typeof process.getuid === 'function' && stat.uid === BigInt(process.getuid()) && !(stat.mode & 0o022n);
const fileStamp = stat => [stat.dev, stat.ino, stat.uid, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
function ownedDirectory(folder) {
  try {
    const stat = fs.lstatSync(folder, { bigint: true });
    return stat.isDirectory() && owner(stat) && fs.realpathSync(folder) === folder;
  } catch (_) { return false; }
}

function readSource(filename, maxBytes) {
  try {
    const stat = fs.lstatSync(filename, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || !owner(stat) || stat.size < 2n ||
        stat.size > BigInt(maxBytes) || fs.realpathSync(filename) !== filename) return null;
    const before = fileStamp(stat);
    const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (fileStamp(fs.fstatSync(fd, { bigint: true })) !== before) return null;
      const bytes = Buffer.alloc(Number(stat.size));
      for (let offset = 0; offset < bytes.length;) {
        const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (count === 0) return null;
        offset += count;
      }
      if (fileStamp(fs.fstatSync(fd, { bigint: true })) !== before ||
          fileStamp(fs.lstatSync(filename, { bigint: true })) !== before || fs.realpathSync(filename) !== filename) return null;
      return JSON.parse(bytes.toString('utf8'));
    } finally { fs.closeSync(fd); }
  } catch (_) { return null; }
}

function grokRosterFiles(directory) {
  const files = [];
  try {
    const dir = fs.opendirSync(directory);
    try {
      for (let i = 0; i < MAX_DIRECTORY_ENTRIES; i++) {
        const entry = dir.readSync();
        if (!entry) break;
        if (!entry.isFile() || !/^[a-z2-7]{1,240}\.blob$/i.test(entry.name)) continue;
        const key = decodeGrokKey(entry.name);
        if (!key.endsWith(ROSTER_SUFFIX) || key.length <= ROSTER_SUFFIX.length || /[\x00-\x1f\x7f\ufffd]/.test(key)) continue;
        const accountKey = key.slice(0, -ROSTER_SUFFIX.length);
        files.push({ file: path.join(directory, entry.name), accountKey });
      }
    } finally { dir.closeSync(); }
  } catch (_) { return []; }
  return files.sort((a, b) => a.file.localeCompare(b.file)).slice(0, MAX_ROSTERS);
}

function cleanText(value, limit) {
  if (typeof value !== 'string') return '';
  return redactSecrets(value.slice(0, limit * 2)).text
    .replace(/(?:\/(?:Users|Volumes|home|private\/var)\/|[A-Za-z]:\\(?:Users|Documents and Settings)\\)[^\r\n\t"'<>|\x60，。；]*/gi, '[本机路径]')
    .replace(/[\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .trim().slice(0, limit).toWellFormed();
}

function safeProfileText(value, limit) {
  if (typeof value !== 'string') return '';
  const candidate = value.slice(0, limit * 2);
  if (/\x60{3}|~~~|\$\(|<script\b|javascript:|(?:^|[\s\x60])(?:sudo|curl|wget|bash|zsh|powershell|osascript|ssh|scp|npx)\s+\S|(?:^|[\n\x60])\s*(?:#!|(?:export\s+\w+=)|(?:node|python3?|pip3?)\s+\S)/im.test(candidate)) return '';
  return cleanText(candidate, limit);
}

function skillMetadata(raw, botId) {
  if (!Array.isArray(raw)) return [];
  const skills = new Map();
  for (const [index, item] of raw.slice(0, 30).entries()) {
    if (!isRecord(item)) continue;
    const name = safeProfileText(item.name, 40).replace(/\s+/g, ' ');
    if (!name) continue;
    const nativeId = validBotId(item.id) ? item.id : index;
    const id = 'grok_skill_' + digest([botId, nativeId]).slice(0, 32);
    if (!skills.has(id)) skills.set(id, { id, name, desc: safeProfileText(item.desc, 600) });
  }
  return [...skills.values()];
}

function publicName(value) {
  return cleanText(value, 40).replace(/\s+/g, ' ');
}

function safeAvatar(value) {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value) ? value : '';
}

function legacyProfile(bot, id, name) {
  const avatar = safeAvatar(bot.avatar);
  const persona = safeProfileText(bot.persona, 8000);
  const title = safeProfileText(bot.title, 80).replace(/\s+/g, ' ');
  const section = safeProfileText(bot.section, 80).replace(/\s+/g, ' ');
  const color = typeof bot.color === 'string' && /^#[a-f0-9]{6}$/i.test(bot.color) ? bot.color : '';
  const skills = skillMetadata(bot.skills, id);
  return { name, ...(avatar ? { avatar } : {}), ...(persona ? { persona } : {}),
    ...(title ? { title } : {}), ...(section ? { section } : {}), ...(color ? { color } : {}), ...(skills.length ? { skills } : {}) };
}

function approvedRoots(projects) {
  const roots = new Map();
  let checks = 0;
  const add = (projectId, rootPath, identity) => {
    if (checks >= MAX_APPROVED_ROOTS || !knownLocalPath(rootPath) || rootPath === path.parse(rootPath).root) return;
    checks++;
    try {
      const stat = fs.lstatSync(rootPath, { bigint: true });
      if (!stat.isDirectory() || fs.realpathSync(rootPath) !== rootPath || (identity && !sameDirectoryStat(identity, stat))) return;
      if (!roots.has(rootPath)) roots.set(rootPath, new Set());
      roots.get(rootPath).add(projectId);
    } catch (_) {}
  };
  for (const project of Array.isArray(projects) ? projects : []) {
    if (typeof project?.id !== 'string' || !PROJECT_ID.test(project.id)) continue;
    for (const root of Array.isArray(project.roots) ? project.roots : []) {
      if (root?.status === 'ready') add(project.id, root.path);
    }
    if (Array.isArray(project.checkoutPaths) && Array.isArray(project.checkoutIdentities)) {
      const selected = new Set(project.checkoutPaths);
      for (const identity of project.checkoutIdentities) {
        if (selected.has(identity?.path)) add(project.id, identity.path, identity);
      }
    }
  }
  return roots;
}

function legacyMatches(bot, roots) {
  const paths = [
    typeof bot.workspace === 'string' ? bot.workspace : bot.workspace?.canonicalPath || bot.workspace?.path,
    bot.workspaceBinding?.root, bot.workspaceBinding?.rootPath, bot.agentWorkspaceProfile?.root,
    bot.agentWorkspaceProfile?.rootPath, bot.projectRoot, bot.cwd, bot.worktreePath,
  ];
  const matches = [];
  for (const rootPath of new Set(paths)) {
    const projectIds = roots.get(rootPath);
    if (projectIds?.size === 1) matches.push({ projectId: [...projectIds][0], rootPath });
  }
  return matches.sort((a, b) => a.projectId.localeCompare(b.projectId) || a.rootPath.localeCompare(b.rootPath));
}

function importedSources(bots) {
  const result = new Map();
  for (const bot of Array.isArray(bots) ? bots : []) {
    if (!active(bot) || !local(bot) || bot.unsupportedReason || !validBotId(bot.id)) continue;
    const source = bot.localDiscoverySource;
    if (source?.schema === 1 && source.source === SOURCE && typeof source.id === 'string' &&
        SOURCE_ID.test(source.id) && !result.has(source.id)) result.set(source.id, bot.id);
  }
  return result;
}

function candidates({ appData, bots = [], projects = [] } = {}) {
  if (!knownLocalPath(appData) || !ownedDirectory(appData)) return [];
  const roots = approvedRoots(projects);
  const imported = importedSources(bots);
  const entries = new Map(), duplicates = new Set();
  const add = (id, profile, kind, matchedRoots) => {
    if (entries.has(id)) { duplicates.add(id); return; }
    if (entries.size >= MAX_CANDIDATES) return;
    const projectIds = [...new Set(matchedRoots.map(match => match.projectId))];
    const configAvailable = kind === 'legacy-config' && Object.keys(profile).length > 1;
    const row = { id, name: profile.name, ...(profile.avatar ? { avatar: profile.avatar } : {}),
      source: SOURCE, sourceLabel: kind === 'legacy-config' ? 'Grok Bot Desktop' : 'Grok Bot',
      projectIds, configAvailable,
      ...(projectIds.length ? { matchKind: 'path', reason: '本机工作目录与工程一致' } : {}),
      ...(imported.has(id) ? { alreadyImportedBotId: imported.get(id) } : {}) };
    const provenance = { schema: 1, source: SOURCE, id };
    entries.set(id, { row, profile, provenance, matchedRoots, revision: digest([profile, matchedRoots]) });
  };
  const legacy = path.join(appData, 'grok-bot-desktop');
  if (ownedDirectory(legacy)) {
    const document = readSource(path.join(legacy, 'bots.json'), MAX_LEGACY_BYTES);
    for (const bot of Array.isArray(document?.bots) ? document.bots.slice(0, MAX_CANDIDATES) : []) {
      if (!active(bot) || !local(bot) || bot.unsupportedReason || !validBotId(bot.id) || bot.id.trim() !== bot.id) continue;
      const name = publicName(bot.name);
      if (!name) continue;
      const id = 'grokbot_' + digest([SOURCE, 'legacy-config', bot.id]).slice(0, 40);
      add(id, legacyProfile(bot, id, name), 'legacy-config', legacyMatches(bot, roots));
    }
  }
  const grok = path.join(appData, 'Grok Bot');
  const rosterDirectory = path.join(grok, 'sand-client-persistence');
  if (ownedDirectory(grok) && ownedDirectory(rosterDirectory)) {
    for (const { file, accountKey } of grokRosterFiles(rosterDirectory)) {
      const rows = readSource(file, MAX_ROSTER_BYTES)?.value?.rows;
      const records = Array.isArray(rows) ? rows : isRecord(rows) ? Object.values(rows) : [];
      for (const bot of records.slice(0, MAX_CANDIDATES)) {
        if (!active(bot) || typeof bot.id !== 'string' || !NATIVE_ID.test(bot.id) || bot.id.trim() !== bot.id) continue;
        const name = publicName(bot.name);
        if (!name) continue;
        const id = 'grokbot_' + digest([SOURCE, 'local-roster', accountKey, bot.id]).slice(0, 40);
        const avatar = safeAvatar(bot.avatar);
        // The roster schema establishes identity, without a portable definition or project binding.
        add(id, { name, ...(avatar ? { avatar } : {}) }, 'local-roster', []);
      }
    }
  }
  return [...entries.entries()].filter(([id]) => !duplicates.has(id)).map(([, entry]) => entry);
}

function discoverGrokBots(input) {
  return candidates(input).map(({ row, matchedRoots }) => ({ ...row, ...(matchedRoots.length ? { matchedRoots } : {}) }));
}

function readGrokBotCandidate(input) {
  if (typeof input?.id !== 'string' || !SOURCE_ID.test(input.id)) return null;
  return candidates(input).find(entry => entry.row.id === input.id) || null;
}

module.exports = { discoverGrokBots, readGrokBotCandidate };
