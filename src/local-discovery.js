'use strict';

// Discovery deliberately uses no subprocesses, project code, config evaluation or databases.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sameDevInoIdentity, sameDirectoryStat } = require('./fs-identity');
const MAX_DISCOVERY_ROOTS = 128;
const DEFAULT_LIMITS = Object.freeze({ maxDepth: 7, maxEntries: 20000, maxBytes: 4 * 1024 * 1024, maxFileBytes: 32768, maxProjects: 500, maxPackages: 100 });
const SKIP = /^(?:\.git|node_modules|bower_components|vendor|\.cache|caches?|cache|\.run|\.pytest_cache|pytest-of-.*|build|dist|out|target|coverage|\.next|\.nuxt|\.venv|venv|__pycache__|backups?|archives?|backup[-_].*|.*[-_]backup|archive[-_].*|\.trash|\.npm|\.yarn|\.pnpm-store|sessions?|conversations?|chats?|logs?)$/i;
const SECRET = /(?:^\.env(?:\.|$)|credentials?|secrets?|tokens?|password|auth\.json|cookies?|keychain|id_rsa|id_ed25519|\.pem$|\.key$|\.p12$)/i;
const MANIFESTS = new Set(['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'Package.swift', 'pubspec.yaml', 'project.config.json']);
const RULES = /^(?:AGENTS|CLAUDE|GEMINI|MEMORY|HANDOFF|CONTINUITY|OPENBOT-CURRENT)\.md$/i;
const CONFIGS = new Set(['.codex', '.claude', '.cursor', '.openai', '.kimi', '.kimi-code', '.codebuddy', '.pi', '.opencode', '.gemini', '.hermes', '.workbuddy', '.zcode']);
const HOME_FILES = /^(?:AGENTS\.md|CLAUDE\.md|GEMINI\.md|MEMORY\.md|memory|memories|skills|rules|automations|projects|config\.toml|settings\.json|state.*\.sqlite(?:3)?|memory.*\.(?:sqlite(?:3)?|db))$/i;
const PACKAGE_NAMES = new Set(['Bot-Studio-Profile.json', 'openbot-meta-profile.json', 'exported-meta-profile.json', 'workspace-profiles.json']);
const PACKAGE_NAME = /(?:profile[-_. ]?package|bot[-_. ]?profile|(?:bot|profile)[-_ ]?export|meta[-_. ]?profile|配置包.*BOT|BOT.*配置包)/i;
const PROFILE_PACKAGE_SCHEMAS = new Set(['botstudio.profile-package/1', 'openbot.meta-profile/1', 'openbot.meta-profile-export/1']);
const id = (kind, text) => `${kind}_${crypto.createHash('sha256').update(text).digest('hex').slice(0, 20)}`;
const within = (file, root) => file === root || file.startsWith(root + path.sep);
function safeText(value, max = 160) {
  if (typeof value !== 'string') return '';
  return value.replace(/(?:sk-|ghp_|github_pat_|AIza)[A-Za-z0-9_-]{12,}/g, '[redacted]')
    .replace(/(?:api[_ -]?key|token|password|secret|authorization)\s*[:=]\s*[\"']?[^\"'\r\n]+/ig, '[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/ig, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
    .replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, max).trim();
}
function isProfilePackageName(name) {
  return typeof name === 'string' && name.toLowerCase().endsWith('.json') && !SECRET.test(name) && (PACKAGE_NAMES.has(name) || PACKAGE_NAME.test(name));
}
function profileNameList(profiles) {
  if (!Array.isArray(profiles)) return [];
  const names = [];
  for (const profile of profiles) {
    if (!profile || typeof profile !== 'object') continue;
    const value = safeText(profile.name || profile.title || profile.id, 160);
    if (value) names.push(value);
  }
  return [...new Set(names)].slice(0, 100);
}
function profileIdList(profiles) {
  if (!Array.isArray(profiles)) return [];
  return [...new Set(profiles.map(profile => {
    const value = profile && typeof profile === 'object' ? profile.id : null;
    return typeof value === 'string' && value.trim() ? id('profile', value.trim()) : null;
  }).filter(Boolean))].slice(0, 100);
}
function packageProjection(file, document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return null;
  const schema = typeof document.schema === 'string' ? document.schema : null;
  if (!PROFILE_PACKAGE_SCHEMAS.has(schema)) {
    if (document.status !== '共享角色配置草案' || !Array.isArray(document.profiles)) return null;
  }
  const payload = schema === 'botstudio.profile-package/1' && document.profile && typeof document.profile === 'object'
    ? document.profile : document;
  const profiles = Array.isArray(payload.profiles) ? payload.profiles : null;
  const bots = Array.isArray(payload.bots) ? payload.bots : null;
  return {
    name: safeText(path.basename(file), 180),
    schema: schema || '共享角色配置草案',
    profileCount: profiles ? profiles.length : null,
    profileNames: profileNameList(profiles),
    profileIds: profileIdList(profiles),
    botCount: bots ? bots.length : null
  };
}
function vaultProjection(file, document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return null;
  const count = Number.isSafeInteger(document.bots) && document.bots >= 0
    ? document.bots : Array.isArray(document.bots) ? document.bots.length : null;
  if (count === null) return null;
  const profiles = Array.isArray(document.profiles) ? document.profiles : null;
  return {
    name: safeText(document.name || path.basename(path.dirname(file)) || 'Vault', 160) || 'Vault',
    count,
    profileCount: profiles ? profiles.length : null
  };
}

async function scanLocalDiscovery(options = {}) {
  if (!Array.isArray(options.roots) || !options.roots.length || options.roots.length > MAX_DISCOVERY_ROOTS || options.roots.some(p => typeof p !== 'string' || !path.isAbsolute(p))) {
    throw new TypeError(`roots must contain 1–${MAX_DISCOVERY_ROOTS} explicitly authorized absolute paths`);
  }
  const limits = { ...DEFAULT_LIMITS };
  for (const [key, value] of Object.entries(options.limits || {})) {
    if (!(key in limits) || !Number.isSafeInteger(value) || value < 0 || value > DEFAULT_LIMITS[key] * 10) throw new TypeError(`Invalid discovery limit: ${key}`);
    limits[key] = value;
  }
  const coverage = { directoriesVisited: 0, entriesVisited: 0, filesRead: 0, bytesRead: 0, skipped: {}, exceptions: [], limitsReached: [], complete: true };
  const inventory = { schemaVersion: 'openbot.local-discovery/1', id: '', generatedAt: new Date().toISOString(), roots: [...new Set(options.roots.map(p => path.resolve(p)))], projects: [], evidence: [], skills: [], memorySources: [], agentSources: [], packages: [], botVaults: null, rosterSnapshotCount: null, discoveredRows: 0, packageCoverage: null, coverage, status: 'complete' };
  const suppliedHistoryRoots = options.historyRoots || [];
  if (!Array.isArray(suppliedHistoryRoots) || suppliedHistoryRoots.length > MAX_DISCOVERY_ROOTS || suppliedHistoryRoots.some(root =>
    !inventory.roots.includes(root?.path) || !root.dev || !root.ino || !root.birthtime)) {
    throw new TypeError('historyRoots require explicitly authorized root paths and directory identities');
  }
  const historyRoots = new Map(suppliedHistoryRoots.map(root => [root.path, root]));
  const suppliedMetadataSources = options.metadataSources ?? options.metadataRoots ?? [];
  if (!Array.isArray(suppliedMetadataSources) || suppliedMetadataSources.length > 32 || suppliedMetadataSources.some(source =>
    !source || typeof source.path !== 'string' || !path.isAbsolute(source.path))) {
    throw new TypeError('metadataSources require an array of at most 32 explicit absolute paths');
  }
  const approvedMetadata = [], approvedHomes = [];
  const seen = new Set(), projectMap = new Map(), skillSet = new Set(), sourceSet = new Set(), evidenceById = new Map();
  const packageMap = new Map(), vaultMap = new Map();
  const useIndexedEvidence = (() => {
    try { return require('./algorithm-lab').isAlgorithmSwitchEnabled('memoryTrieTopK', options && options.algorithmLab); }
    catch (_) { return false; }
  })();
  const approved = [], rootAliases = [];
  const skip = reason => { coverage.skipped[reason] = (coverage.skipped[reason] || 0) + 1; };
  const limited = reason => { if (!coverage.limitsReached.includes(reason)) coverage.limitsReached.push(reason); coverage.complete = false; };
  const aborted = () => !!options.signal?.aborted;
  const exception = (p, code) => { if (coverage.exceptions.length < 100) coverage.exceptions.push({ path: p, code }); coverage.complete = false; };
  const addEvidence = (kind, locator, details) => {
    const evidence = { id: id('evidence', kind + '\0' + locator), kind, path: locator, observedAt: inventory.generatedAt, ...details };
    if (useIndexedEvidence) {
      if (!evidenceById.has(evidence.id)) { evidenceById.set(evidence.id, evidence); inventory.evidence.push(evidence); }
    } else {
      if (!inventory.evidence.some(e => e.id === evidence.id)) { evidenceById.set(evidence.id, evidence); inventory.evidence.push(evidence); }
    }
    return evidence.id;
  };
  for (const root of inventory.roots) {
    if (aborted()) break;
    try {
      const stat = await fs.lstat(root, { bigint: true });
      if (stat.isSymbolicLink()) { skip('symlink'); exception(root, 'SYMLINK_ROOT'); continue; }
      if (!stat.isDirectory()) { exception(root, 'NOT_DIRECTORY'); continue; }
      const canonical = await fs.realpath(root);
      const historyRoot = historyRoots.get(root);
      if (historyRoot && (canonical !== root || !sameDirectoryStat(historyRoot, stat))) {
        exception(root, 'HISTORY_ROOT_CHANGED');
        continue;
      }
      approved.push(canonical); rootAliases.push([root, canonical]);
    } catch (error) { exception(root, error.code || 'IO_ERROR'); }
  }
  async function readMetadata(file, { metadata = false, allowAgentHome = false } = {}) {
    if (aborted()) return null;
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) { skip('symlinkOrNonFile'); return null; }
      const maxFileBytes = metadata && approvedMetadata.some(root => within(file, root))
        ? Math.max(limits.maxFileBytes, 4 * 1024 * 1024) : limits.maxFileBytes;
      if (stat.size > maxFileBytes) { limited('maxFileBytes'); return null; }
      if (coverage.bytesRead + stat.size > limits.maxBytes) { limited('maxBytes'); return null; }
      const real = await fs.realpath(file);
      const allowedHome = allowAgentHome && approvedHomes.some(root => within(real, root));
      if (!approved.some(root => within(real, root)) && !approvedMetadata.some(root => within(real, root)) && !allowedHome) { skip('outsideRoots'); return null; }
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const buffer = Buffer.alloc(Math.min(maxFileBytes, stat.size));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        coverage.bytesRead += bytesRead; coverage.filesRead++;
        if ((await handle.stat()).size !== stat.size || bytesRead > maxFileBytes) { limited('fileChanged'); return null; }
        return buffer.subarray(0, bytesRead).toString('utf8');
      } finally { await handle.close(); }
    } catch (error) { exception(file, error.code || 'IO_ERROR'); return null; }
  }
  async function readJsonMetadata(file, options = false) {
    const readOptions = typeof options === 'boolean' ? { metadata: options } : (options || {});
    const raw = await readMetadata(file, readOptions);
    if (raw === null) return null;
    try {
      const value = JSON.parse(raw);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch (_) { return null; }
  }
  async function collectPackage(file, options = false) {
    if (packageMap.size >= limits.maxPackages || packageMap.has(file) || !isProfilePackageName(path.basename(file))) return;
    const projected = packageProjection(file, await readJsonMetadata(file, options));
    if (projected) packageMap.set(file, projected);
  }
  async function collectVault(file, label = '', options = false) {
    if (vaultMap.has(file)) return;
    const projected = vaultProjection(file, await readJsonMetadata(file, options));
    if (!projected) return;
    if (label && path.basename(file).toLowerCase() === 'bots.json') projected.name = safeText(label, 160) || projected.name;
    vaultMap.set(file, projected);
  }
  async function collectMetadataSource(source) {
    const root = path.resolve(source.path);
    try {
      const stat = await fs.lstat(root, { bigint: true });
      if (stat.isSymbolicLink() || !stat.isDirectory()) { skip('metadataSourceInvalid'); exception(root, stat.isSymbolicLink() ? 'SYMLINK_METADATA_SOURCE' : 'NOT_DIRECTORY_METADATA_SOURCE'); return; }
      if (source.identity && !sameDevInoIdentity(source.identity, stat)) { skip('metadataSourceChanged'); exception(root, 'METADATA_SOURCE_CHANGED'); return; }
      const real = await fs.realpath(root);
      approvedMetadata.push(real);
      const stream = await fs.opendir(root);
      for await (const entry of stream) {
        if (aborted()) break;
        if (coverage.entriesVisited >= limits.maxEntries) { limited('maxEntries'); break; }
        coverage.entriesVisited++;
        if (entry.isSymbolicLink() || !entry.isFile() || SECRET.test(entry.name)) continue;
        const file = path.join(root, entry.name);
        if (isProfilePackageName(entry.name)) await collectPackage(file, true);
        if (entry.name === 'vault.json' || entry.name === 'bots.json') await collectVault(file, source.label || source.name || '', true);
      }
    } catch (error) { exception(root, error.code || 'IO_ERROR'); }
  }
  async function gitIdentity(dir, entry) {
    const gitPath = path.join(dir, '.git');
    if (entry?.isSymbolicLink()) { skip('symlink'); return null; }
    if (entry?.isDirectory()) return gitPath;
    if (!entry?.isFile()) return null;
    const pointer = await readMetadata(gitPath);
    const match = pointer?.match(/^gitdir:\s*([^\r\n]+)\s*$/);
    if (!match) return null;
    let gitDir = path.resolve(dir, match[1]);
    for (const [alias, canonical] of rootAliases) if (within(gitDir, alias)) { gitDir = canonical + gitDir.slice(alias.length); break; }
    // Worktree pointer is enough to identify its common repository, without reading outside scope.
    const parts = gitDir.split(path.sep), index = parts.lastIndexOf('worktrees');
    if (index > 0 && parts[index - 1] === '.git') return parts.slice(0, index).join(path.sep);
    let common = null;
    if (approved.some(root => within(gitDir, root))) {
      try {
        const stat = await fs.lstat(gitDir);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          const commonStat = await fs.lstat(path.join(gitDir, 'commondir'));
          if (commonStat.isFile() && !commonStat.isSymbolicLink()) common = await readMetadata(path.join(gitDir, 'commondir'));
        }
      } catch (error) { if (error.code !== 'ENOENT') exception(gitDir, error.code || 'IO_ERROR'); }
    }
    return common ? path.resolve(gitDir, common.trim()) : gitDir;
  }
  const pending = [];
  const previousCache = options.previousCache && typeof options.previousCache === 'object' ? options.previousCache : null;
  const nextCache = options.cacheOut && typeof options.cacheOut === 'object' ? Object.create(null) : null;
  async function visit(dir, depth, parentSoftware = null) {
    if (aborted()) return;
    if (seen.has(dir)) return; seen.add(dir);
    let directoryIdentity, dirStatKey = '';
    try {
      const stat = await fs.lstat(dir, { bigint: true });
      directoryIdentity = { path: dir, dev: String(stat.dev), ino: String(stat.ino),
        birthtime: String(stat.birthtimeNs || stat.birthtimeMs) };
      dirStatKey = [String(stat.dev), String(stat.ino), String(stat.mtimeNs || stat.mtimeMs), String(stat.ctimeNs || stat.ctimeMs)].join(':');
      if (stat.isSymbolicLink() || !stat.isDirectory()) { skip('symlinkOrNonDirectory'); return; }
      const real = await fs.realpath(dir);
      if (!approved.some(root => within(real, root))) { skip('outsideRoots'); return; }
      const historyRoot = historyRoots.get(dir);
      if (historyRoot && (real !== dir || !sameDirectoryStat(historyRoot, stat))) {
        exception(dir, 'HISTORY_ROOT_CHANGED');
        return;
      }
    } catch (error) { exception(dir, error.code || 'IO_ERROR'); return; }
    if (coverage.entriesVisited >= limits.maxEntries) { limited('maxEntries'); return; }
    let entries = [];
    try {
      // Streaming iteration bounds memory even for a directory containing millions of names.
      const stream = await fs.opendir(dir);
      for await (const entry of stream) {
        if (aborted()) break;
        if (coverage.entriesVisited >= limits.maxEntries) { limited('maxEntries'); break; }
        coverage.entriesVisited++; entries.push(entry);
      }
    } catch (error) { exception(dir, error.code || 'IO_ERROR'); return; }
    coverage.directoriesVisited++;
    if (aborted()) return;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const byName = new Map(entries.map(e => [e.name, e]));
    const entriesSig = crypto.createHash('sha256').update(entries.map(e => `${e.name}:${e.isDirectory() ? 'd' : e.isFile() ? 'f' : e.isSymbolicLink() ? 'l' : 'o'}`).join('\n')).digest('hex');
    const gitEntry = byName.get('.git');
    let gitFileStatKey = '';
    if (gitEntry?.isFile() && !gitEntry.isSymbolicLink()) {
      try {
        const gs = await fs.lstat(path.join(dir, '.git'), { bigint: true });
        gitFileStatKey = `${gs.size}:${gs.mtimeNs || gs.mtimeMs}`;
      } catch (_) {}
    }
    const metaStatParts = [];
    for (const entry of entries) {
      if (entry.isFile() && !entry.isSymbolicLink() && (MANIFESTS.has(entry.name) || /^readme(?:\.md|\.txt)?$/i.test(entry.name) || RULES.test(entry.name) || entry.name === 'SKILL.md' || isProfilePackageName(entry.name) || entry.name === 'bots.json' || entry.name === 'vault.json')) {
        try {
          const ms = await fs.lstat(path.join(dir, entry.name), { bigint: true });
          metaStatParts.push(`${entry.name}:${ms.size}:${ms.mtimeNs || ms.mtimeMs}`);
        } catch (_) {}
      }
    }
    const metaFileStatKey = metaStatParts.join('|');
    const cachedDir = previousCache && Object.prototype.hasOwnProperty.call(previousCache, dir) ? previousCache[dir] : null;
    const cacheHit = !!(cachedDir && cachedDir.dirStatKey === dirStatKey && cachedDir.entriesSig === entriesSig && cachedDir.gitFileStatKey === gitFileStatKey && cachedDir.metaFileStatKey === metaFileStatKey && cachedDir.isApprovedRoot === approved.includes(dir));
    const evidenceRefs = [], manifests = [], markers = [];
    let name = '', title = '', commonDir = null, selectedLayoutEntries = null;
    const dirEvidenceRecords = [], dirMemoryRecords = [], dirSkillRecords = [], dirPackageRecords = [], dirVaultRecords = [];
    if (cacheHit) {
      name = cachedDir.name || '';
      title = cachedDir.title || '';
      commonDir = cachedDir.commonDir || null;
      manifests.push(...(cachedDir.manifests || []));
      markers.push(...(cachedDir.markers || []));
      selectedLayoutEntries = cachedDir.selectedLayoutEntries || null;
      for (const rec of (cachedDir.cachedEvidence || [])) {
        const refId = addEvidence(rec.kind, rec.locator, rec.details);
        evidenceRefs.push(refId);
        dirEvidenceRecords.push(rec);
      }
      for (const mem of (cachedDir.cachedMemorySources || [])) {
        const ev = addEvidence('memory-entry', mem.locator, { filename: mem.filename, confidence: 0.8 });
        evidenceRefs.push(ev);
        const sourceId = id('memory', mem.locator);
        if (!sourceSet.has(sourceId)) { sourceSet.add(sourceId); inventory.memorySources.push({ id: sourceId, path: mem.locator, kind: 'project-rules', evidenceRefs: [ev], bodyRead: false }); }
        dirMemoryRecords.push(mem);
      }
      for (const sk of (cachedDir.cachedSkillRecords || [])) {
        const skillId = id('skill', sk.locator), ev = addEvidence('skill-entry', sk.locator, { filename: 'SKILL.md', confidence: 0.9 });
        if (!skillSet.has(skillId)) { skillSet.add(skillId); inventory.skills.push({ id: skillId, name: sk.name, path: sk.locator, evidenceRefs: [ev], bodyRead: false }); }
        dirSkillRecords.push(sk);
      }
      for (const packageRecord of (cachedDir.cachedPackageRecords || [])) {
        if (packageRecord && packageRecord.locator && packageRecord.value) {
          packageMap.set(packageRecord.locator, packageRecord.value);
          dirPackageRecords.push(packageRecord);
        }
      }
      for (const vaultRecord of (cachedDir.cachedVaultRecords || [])) {
        if (vaultRecord && vaultRecord.locator && vaultRecord.value) {
          vaultMap.set(vaultRecord.locator, vaultRecord.value);
          dirVaultRecords.push(vaultRecord);
        }
      }
    } else {
      commonDir = await gitIdentity(dir, gitEntry);
      if (commonDir) {
        const gitLoc = path.join(dir, '.git');
        evidenceRefs.push(addEvidence('git-common-dir', gitLoc, { commonDir, confidence: 1 }));
        dirEvidenceRecords.push({ kind: 'git-common-dir', locator: gitLoc, details: { commonDir, confidence: 1 } });
      }
      for (const entry of entries) {
        if (aborted()) return;
        if (SECRET.test(entry.name)) { skip('sensitive'); continue; }
        if (entry.isSymbolicLink()) { skip('symlink'); continue; }
        const locator = path.join(dir, entry.name);
        if (entry.isFile() && isProfilePackageName(entry.name)) {
          const before = packageMap.get(locator);
          await collectPackage(locator);
          const value = packageMap.get(locator);
          if (!before && value) dirPackageRecords.push({ locator, value });
        }
        if (entry.isFile() && (entry.name === 'bots.json' || entry.name === 'vault.json')) {
          const before = vaultMap.get(locator);
          await collectVault(locator);
          const value = vaultMap.get(locator);
          if (!before && value) dirVaultRecords.push({ locator, value });
        }
        if (MANIFESTS.has(entry.name) && entry.isFile()) {
          const raw = await readMetadata(locator);
          if (raw !== null) {
            manifests.push(entry.name);
            if (entry.name.endsWith('.json')) {
              try { const obj = JSON.parse(raw); name ||= safeText(obj.name || obj.projectname); } catch { /* Invalid manifests remain observable markers. */ }
            } else name ||= safeText(raw.match(/^\s*(?:name\s*=|module)\s*["']?([^"'\r\n]+)/m)?.[1]);
            evidenceRefs.push(addEvidence('manifest', locator, { format: entry.name, confidence: 0.95 }));
            dirEvidenceRecords.push({ kind: 'manifest', locator, details: { format: entry.name, confidence: 0.95 } });
          }
        }
        if (/^readme(?:\.md|\.txt)?$/i.test(entry.name) && entry.isFile()) {
          const raw = await readMetadata(locator);
          const readmeTitle = safeText(raw?.match(/^#\s+([^\r\n]+)/m)?.[1]);
          title ||= readmeTitle;
          if (readmeTitle) {
            evidenceRefs.push(addEvidence('readme-title', locator, { title: readmeTitle, confidence: 0.6 }));
            dirEvidenceRecords.push({ kind: 'readme-title', locator, details: { title: readmeTitle, confidence: 0.6 } });
          }
        }
        if (RULES.test(entry.name) && entry.isFile()) {
          const ev = addEvidence('memory-entry', locator, { filename: entry.name, confidence: 0.8 }); evidenceRefs.push(ev);
          const sourceId = id('memory', locator);
          if (!sourceSet.has(sourceId)) { sourceSet.add(sourceId); inventory.memorySources.push({ id: sourceId, path: locator, kind: 'project-rules', evidenceRefs: [ev], bodyRead: false }); }
          dirMemoryRecords.push({ locator, filename: entry.name });
        }
        if (CONFIGS.has(entry.name) && entry.isDirectory()) {
          markers.push(entry.name); evidenceRefs.push(addEvidence('agent-config-marker', locator, { marker: entry.name, confidence: 0.65 }));
          dirEvidenceRecords.push({ kind: 'agent-config-marker', locator, details: { marker: entry.name, confidence: 0.65 } });
        }
        if (entry.name === 'SKILL.md' && entry.isFile()) {
          const skillId = id('skill', locator), ev = addEvidence('skill-entry', locator, { filename: 'SKILL.md', confidence: 0.9 });
          const skName = safeText(path.basename(dir));
          if (!skillSet.has(skillId)) { skillSet.add(skillId); inventory.skills.push({ id: skillId, name: skName, path: locator, evidenceRefs: [ev], bodyRead: false }); }
          dirSkillRecords.push({ locator, name: skName });
        }
      }
    }
    // README-only folders are candidates only when rules/config or a content-oriented structure corroborates them.
    const contentLayout = entries.some(e => e.isDirectory() && /^(?:articles|drafts|content|research|publications)$/i.test(e.name));
    // Explicitly selected source/content collections need not have a package
    // manifest (Swift Sources, firmware, Python tools, numbered memory folders).
    // Only entry names are observed; no source or memory body is loaded.
    const selectedLayout = approved.includes(dir) && entries.filter(e =>
      e.isDirectory() && /^(?:Sources|src|app|firmware|hermes|\d+_(?:Core|Memory|Project_Capsules))$/i.test(e.name) ||
      e.isFile() && /\.(?:py|swift|ts|js|rs|ino)$/.test(e.name) && !SECRET.test(e.name));
    if (cacheHit && selectedLayoutEntries && selectedLayoutEntries.length && (title || selectedLayoutEntries.length >= 2)) {
      evidenceRefs.push(addEvidence('selected-project-layout', dir, { entries: selectedLayoutEntries, confidence: 0.7 }));
    } else if (!cacheHit && selectedLayout?.length && (title || selectedLayout.length >= 2)) {
      selectedLayoutEntries = selectedLayout.map(e => safeText(e.name)).slice(0, 20);
      evidenceRefs.push(addEvidence('selected-project-layout', dir, { entries: selectedLayoutEntries, confidence: 0.7 }));
    }
    if (nextCache && !aborted()) {
      nextCache[dir] = {
        dirStatKey, entriesSig, gitFileStatKey, metaFileStatKey, isApprovedRoot: approved.includes(dir),
        name, title, commonDir, manifests: [...manifests], markers: [...markers],
        selectedLayoutEntries,
        cachedEvidence: dirEvidenceRecords,
        cachedMemorySources: dirMemoryRecords,
        cachedSkillRecords: dirSkillRecords,
        cachedPackageRecords: dirPackageRecords,
        cachedVaultRecords: dirVaultRecords
      };
    }
    const qualifies = commonDir || manifests.length || (title && (markers.length || evidenceRefs.some(ref => (useIndexedEvidence ? evidenceById.get(ref) : inventory.evidence.find(e => e.id === ref))?.kind === 'memory-entry') || contentLayout)) || selectedLayout?.length && (title || selectedLayout.length >= 2);
    let descendantSoftware = parentSoftware;
    if (qualifies) {
      if (!commonDir && manifests.length && parentSoftware) {
        // A manifest identifies a module inside the nearest software project;
        // only its own Git boundary creates another repository project.
        const componentId = id('component', dir);
        if (!parentSoftware.components.some(component => component.id === componentId)) parentSoftware.components.push({
          id: componentId, name: name || title || safeText(path.basename(dir)), path: dir, type: 'software', manifests,
          agentMarkers: markers, evidenceRefs
        });
        parentSoftware.evidenceRefs = [...new Set([...parentSoftware.evidenceRefs, ...evidenceRefs])];
        parentSoftware.agentMarkers = [...new Set([...parentSoftware.agentMarkers, ...markers])];
      } else {
        const identity = commonDir || dir, projectId = id('project', identity);
        let project = projectMap.get(projectId);
        if (project) {
          if (commonDir === path.join(dir, '.git')) project.canonicalPath = dir;
          if (!project.checkoutPaths.includes(dir)) { project.checkoutPaths.push(dir); project.checkoutIdentities.push(directoryIdentity); }
          project.evidenceRefs = [...new Set([...project.evidenceRefs, ...evidenceRefs])];
          project.agentMarkers = [...new Set([...project.agentMarkers, ...markers])];
          project.manifests = [...new Set([...project.manifests, ...manifests])];
        } else if (inventory.projects.length >= limits.maxProjects) { limited('maxProjects'); descendantSoftware = null; }
        else {
          project = { id: projectId, name: name || title || safeText(path.basename(dir)), type: commonDir || manifests.length ? 'software' : 'content-candidate', canonicalPath: commonDir && commonDir !== path.join(dir, '.git') ? null : dir, checkoutPaths: [dir], checkoutIdentities: [directoryIdentity], gitCommonDir: commonDir, manifests, agentMarkers: markers, components: [], confidence: commonDir ? 1 : manifests.length ? 0.95 : 0.6, evidenceRefs, ownership: 'unknown' };
          projectMap.set(projectId, project); inventory.projects.push(project);
          const refSet = useIndexedEvidence ? new Set(evidenceRefs) : null;
          if (typeof options.onBatch === 'function') await options.onBatch({ projects: [JSON.parse(JSON.stringify(project))], evidence: inventory.evidence.filter(e => refSet ? refSet.has(e.id) : evidenceRefs.includes(e.id)) });
        }
        if (project) descendantSoftware = project.type === 'software' ? project : null;
      }
    } else if (parentSoftware && markers.length) {
      parentSoftware.agentMarkers = [...new Set([...parentSoftware.agentMarkers, ...markers])];
      parentSoftware.evidenceRefs = [...new Set([...parentSoftware.evidenceRefs, ...evidenceRefs])];
    }
    if (historyRoots.get(dir)?.scanChildren === false) return;
    for (const entry of entries) {
      if (aborted()) return;
      if (!entry.isDirectory() || SECRET.test(entry.name)) continue;
      if (SKIP.test(entry.name)) { skip('excludedDirectory'); continue; }
      if (CONFIGS.has(entry.name)) { skip('agentConfigBody'); continue; }
      if (depth >= limits.maxDepth) { limited('maxDepth'); continue; }
      pending.push({dir:path.join(dir, entry.name),depth:depth+1,parentSoftware:descendantSoftware});
    }
  }
  for (const source of suppliedMetadataSources) await collectMetadataSource(source);
  // Breadth-first traversal visits all selected roots before a large first
  // repository can consume the shared scan budget.
  for (const dir of approved.sort((a, b) => a.length - b.length || a.localeCompare(b))) pending.push({dir,depth:0,parentSoftware:null});
  for (let index=0;index<pending.length;index++) {
    if (aborted()) break;
    const {dir:root,depth,parentSoftware}=pending[index];
    const ancestor = parentSoftware || inventory.projects.filter(project => project.type === 'software' && project.checkoutPaths.some(checkout => root !== checkout && within(root, checkout)))
      .sort((a, b) => Math.max(...b.checkoutPaths.map(p => p.length)) - Math.max(...a.checkoutPaths.map(p => p.length)))[0] || null;
    await visit(root, depth, ancestor);
  }
  // Explicit history roots are direct evidence of a working directory, even
  // when the usual project markers are missing or the metadata budget ran out.
  const projectsByCheckout = new Map();
  const softwareByCheckout = new Map();
  for (const project of inventory.projects) {
    for (const checkout of project.checkoutPaths) {
      projectsByCheckout.set(checkout, project);
      if (project.type === 'software') softwareByCheckout.set(checkout, project);
    }
    for (const component of project.components) projectsByCheckout.set(component.path, project);
  }
  function historyAncestor(dir) {
    for (let parent = path.dirname(dir); parent !== dir; dir = parent, parent = path.dirname(dir)) {
      const project = softwareByCheckout.get(parent);
      if (project) return project;
    }
    return null;
  }
  for (const [dir, root] of historyRoots) {
    if (aborted()) break;
    if (!approved.includes(dir)) continue;
    let stat;
    try {
      stat = await fs.lstat(dir, { bigint: true });
      if (await fs.realpath(dir) !== dir || !sameDirectoryStat(root, stat)) {
        exception(dir, 'HISTORY_ROOT_CHANGED');
        continue;
      }
    } catch (error) {
      exception(dir, error.code || 'IO_ERROR');
      continue;
    }
    const existing = projectsByCheckout.get(dir) || (!root.selectedManually && historyAncestor(dir));
    if (!existing && inventory.projects.length >= limits.maxProjects) { limited('maxProjects'); continue; }
    const marker = safeText(root.runtime, 40);
    const evidenceRef = addEvidence('agent-history-workdir', dir, { confidence: 0.8,
      ...(marker ? { marker } : {}),
      ...(Number.isSafeInteger(root.sessionCount) && root.sessionCount > 0 ? { sessionCount: root.sessionCount } : {}) });
    if (existing) {
      existing.evidenceRefs.push(evidenceRef);
      continue;
    }
    const checkoutIdentity = { path: dir, dev: String(stat.dev), ino: String(stat.ino),
      birthtime: String(stat.birthtimeNs || stat.birthtimeMs) };
    const project = { id: id('project', dir), name: safeText(path.basename(dir)) || 'Project', type: 'history-candidate',
      canonicalPath: dir, checkoutPaths: [dir], checkoutIdentities: [checkoutIdentity], gitCommonDir: null,
      manifests: [], agentMarkers: [], components: [], confidence: 0.8, evidenceRefs: [evidenceRef], ownership: 'unknown' };
    inventory.projects.push(project);
    if (typeof options.onBatch === 'function') await options.onBatch({
      projects: [structuredClone(project)],
      evidence: inventory.evidence.filter(evidence => evidence.id === evidenceRef)
    });
  }
  // Homes are separate explicit authorization, and only immediate whitelisted entry metadata is exposed.
  if (!Array.isArray(options.agentHomes || []) || (options.agentHomes || []).length > 32) throw new TypeError('agentHomes must be an array of at most 32 explicit sources');
  for (const home of options.agentHomes || []) {
    if (aborted()) break;
    if (!home || typeof home.path !== 'string' || !path.isAbsolute(home.path)) throw new TypeError('agentHomes require explicit absolute paths');
    try {
      const stat = await fs.lstat(home.path, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) { skip('symlinkOrNonDirectoryHome'); continue; }
      if (home.identity && !sameDevInoIdentity(home.identity, stat)) { skip('agentHomeChanged'); continue; }
      const realHome = await fs.realpath(home.path);
      approvedHomes.push(realHome);
      const metadata = [], homePackages = [], homeVaults = [];
      const stream = await fs.opendir(home.path);
      for await (const entry of stream) {
        if (aborted()) break;
        if (coverage.entriesVisited >= limits.maxEntries) { limited('maxEntries'); break; }
        coverage.entriesVisited++;
        if (entry.isSymbolicLink() || SECRET.test(entry.name)) continue;
        const locator = path.join(home.path, entry.name);
        if (entry.isFile() && isProfilePackageName(entry.name)) {
          const before = packageMap.get(locator);
          await collectPackage(locator, { allowAgentHome: true });
          const value = packageMap.get(locator);
          if (!before && value) { homePackages.push(value); }
        }
        if (entry.isFile() && (entry.name === 'bots.json' || entry.name === 'vault.json')) {
          const before = vaultMap.get(locator);
          await collectVault(locator, home.vaultName || home.label || '', { allowAgentHome: true });
          const value = vaultMap.get(locator);
          if (!before && value) homeVaults.push(value);
        }
        if (!HOME_FILES.test(entry.name)) continue;
        metadata.push({ filename: entry.name, kind: entry.isDirectory() ? 'directory' : 'file' });
        if (entry.name === 'skills' && entry.isDirectory()) {
          const walkSkills = async (dir, depth) => {
            if (aborted()) return;
            const children = await fs.opendir(dir);
            for await (const child of children) {
              if (aborted()) break;
              if (coverage.entriesVisited >= limits.maxEntries) { limited('maxEntries'); break; }
              coverage.entriesVisited++;
              if (child.isSymbolicLink() || SECRET.test(child.name) || SKIP.test(child.name)) continue;
              const locator = path.join(dir, child.name);
              if (child.isFile() && child.name === 'SKILL.md') {
                const skillId = id('skill', locator), ev = addEvidence('skill-entry', locator, { filename: 'SKILL.md', confidence: 0.9 });
                if (!skillSet.has(skillId)) { skillSet.add(skillId); inventory.skills.push({ id: skillId, name: safeText(path.basename(dir)), path: locator, evidenceRefs: [ev], bodyRead: false }); }
              } else if (child.isDirectory()) {
                if (depth >= Math.min(limits.maxDepth, 3)) limited('agentSkillsDepth');
                else await walkSkills(locator, depth + 1);
              }
            }
          };
          await walkSkills(path.join(home.path, entry.name), 0);
        }

        if (/^MEMORY\.md$/i.test(entry.name) || /^(?:memory|memories)$/i.test(entry.name)) {
          const locator = path.join(home.path, entry.name), ev = addEvidence('agent-memory-entry', locator, { confidence: 0.8 });
          const sourceId = id('memory', locator);
          if (!sourceSet.has(sourceId)) { sourceSet.add(sourceId); inventory.memorySources.push({ id: sourceId, path: locator, kind: 'agent-memory-index', evidenceRefs: [ev], bodyRead: false }); }
        }
      }
      const agent = { id: id('agent', home.path), runtime: safeText(home.runtime || 'unknown'), path: home.path, metadata,
        historyCapabilities: { discover: true, readerAvailable: Boolean(home.reader), handoffAvailable: Boolean(home.reader), nativeResume: false },
        profileCount: homePackages.length ? homePackages.reduce((sum, row) => sum + (Number.isSafeInteger(row.profileCount) ? row.profileCount : 0), 0) : null,
        packageProfileCount: homePackages.length ? homePackages.reduce((sum, row) => sum + (Number.isSafeInteger(row.profileCount) ? row.profileCount : 0), 0) : null,
        botCount: homeVaults.length ? homeVaults.reduce((sum, row) => sum + (Number.isSafeInteger(row.count) ? row.count : 0), 0) : null,
        evidence: [...new Set([...homePackages.map(() => 'profile-package'), ...homeVaults.map(() => 'bot-vault')])],
        bodyRead: false, ownership: 'unknown' };
      inventory.agentSources.push(agent);
    } catch (error) { exception(home.path, error.code || 'IO_ERROR'); }
  }
  inventory.packages = [...packageMap.values()];
  inventory.botVaults = vaultMap.size || (options.agentHomes || []).length || suppliedMetadataSources.length ? [...vaultMap.values()] : null;
  inventory.rosterSnapshotCount = vaultMap.size
    ? [...vaultMap.values()].reduce((sum, row) => sum + (Number.isSafeInteger(row.count) ? row.count : 0), 0)
    : null;
  inventory.discoveredRows = coverage.directoriesVisited;
  inventory.packageCoverage = coverage.complete && packageMap.size < limits.maxPackages ? 'complete' : 'partial';
  inventory.metadataCoverage = suppliedMetadataSources.length ? (coverage.complete ? 'complete' : 'partial') : null;
  if (aborted()) { inventory.status = 'aborted'; coverage.complete = false; }
  else if (!coverage.complete) inventory.status = 'partial';
  inventory.id = id('scan', JSON.stringify({ roots: inventory.roots, generatedAt: inventory.generatedAt, projects: inventory.projects.map(p => p.id), packages: inventory.packages.map(p => p.name) }));
  if (nextCache && !aborted()) options.cacheOut.cache = nextCache;
  return inventory;
}

module.exports = { scanLocalDiscovery, DEFAULT_LIMITS, MAX_DISCOVERY_ROOTS, safeText };
