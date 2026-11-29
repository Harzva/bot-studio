'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { redactSecrets } = require('./secret-redactor');

// The source list is deliberately explicit. Discovery never walks a user's
// home directory and never executes a discovered command. Each adapter only
// reads the small set of non-secret metadata files listed below.
const SECRET_FILENAME_RE = /(?:^\.env(?:\.|$)|credentials?|secrets?|sand-secrets|password|auth\.json|cookies?|keychains?|id_rsa|id_ed25519|\.(?:pem|key|p12|db|sqlite)$)/i;
const PRIVATE_PATH_RE = /(?:\/(?:Users|home|Volumes|private\/var)\/[^\s"'`]+|[A-Za-z]:\\Users\\[^\s"'`]+)/g;

function appSupportRoots(home, appNames, configNames = []) {
  const dirs = [];
  for (const name of configNames) {
    dirs.push(path.join(home, `.${name}`));
    dirs.push(path.join(home, '.config', name));
  }
  for (const appName of appNames) {
    dirs.push(path.join(home, 'Library', 'Application Support', appName));
    dirs.push(path.join(home, 'AppData', 'Roaming', appName));
    dirs.push(path.join(home, 'AppData', 'Local', appName));
  }
  return [...new Set(dirs)];
}

const BOT_SOURCE_DEFINITIONS = Object.freeze([
  {
    id: 'muse',
    name: 'Muse',
    roots: home => appSupportRoots(home, ['Muse', 'muse'], ['muse']),
  },
  {
    id: 'grokbot',
    name: 'GrokBot',
    roots: home => appSupportRoots(home, ['Grok Bot', 'GrokBot', 'grok-bot-desktop', 'grokbot'], ['grokbot']),
  },
  {
    id: 'openbot',
    name: 'Bot Studio',
    roots: home => [
      path.join(home, '.openbot'),
      path.join(home, '.config', 'openbot'),
      path.join(home, 'Library', 'Application Support', 'OpenBot'),
      path.join(home, 'Library', 'Application Support', 'OpenBot Preview'),
      path.join(home, 'Library', 'Application Support', 'Bot Studio'),
      path.join(home, 'Library', 'Application Support', 'openbot'),
      path.join(home, 'AppData', 'Roaming', 'OpenBot'),
      path.join(home, 'AppData', 'Roaming', 'Bot Studio'),
      path.join(home, 'AppData', 'Local', 'OpenBot'),
    ],
    vaultContainers: home => [
      path.join(home, 'Library', 'Application Support', 'Bot Studio Vaults'),
      path.join(home, '.config', 'Bot Studio Vaults'),
      path.join(home, 'AppData', 'Roaming', 'Bot Studio Vaults'),
    ],
  },
  {
    id: 'openmanusbot',
    name: 'OpenManusBot',
    roots: home => appSupportRoots(home, ['OpenManusBot', 'OpenManus Bot', 'openmanusbot'], ['openmanusbot']),
  },
  {
    id: 'hermes',
    name: 'Hermes',
    roots: home => appSupportRoots(home, ['Hermes', 'HermesPet', 'hermes'], ['hermes']),
  },
  {
    id: 'teambot',
    name: 'TeamBot',
    roots: home => appSupportRoots(home, ['team-bot', 'TeamBot', 'teambot'], ['teambot']),
  },
  {
    id: 'wechatbot',
    name: 'WeChatBot',
    roots: home => appSupportRoots(home, ['WeChatBot', 'wechatbot'], ['wechatbot']),
  },
]);

const METADATA_FILES = Object.freeze([
  'manifest.json',
  'bot.json',
  'profile.json',
  'profiles.json',
  'bots.json',
  'config.json',
  'Bot Studio Meta Profile.json',
]);

const STATUS = Object.freeze({
  AVAILABLE: 'available',
  IMPORTED: 'imported',
  PENDING: 'pending',
  UNSUPPORTED: 'unsupported',
  NOT_DETECTED: 'not_detected',
});

function sanitizeText(value, max = 240) {
  if (typeof value !== 'string') return '';
  const cleaned = redactSecrets(value).text.replace(PRIVATE_PATH_RE, '[path]');
  return cleaned.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function text(value, max = 240) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function firstText(...values) {
  for (const value of values) {
    const result = sanitizeText(value, 8000);
    if (result) return result;
  }
  return '';
}

function isSameUid(stat) {
  if (!stat) return false;
  if (typeof process.getuid !== 'function') return true;
  return stat.uid === process.getuid();
}

function withinRoot(resolved, rootReal) {
  return resolved === rootReal || resolved.startsWith(rootReal + path.sep);
}

function candidateId(sourceId, value, index) {
  const supplied = text(value?.id || value?.botId || value?.profileId || '', 120);
  if (supplied) return supplied;
  const digest = crypto.createHash('sha256').update(JSON.stringify(value || {})).digest('hex').slice(0, 16);
  return `${sourceId}-${index}-${digest}`;
}

function looksLikeConnectionProfile(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  return Boolean(
    (item.baseUrl || item.endpoint || item.apiUrl) &&
    !item.persona &&
    !item.systemPrompt &&
    !item.prompt &&
    !Array.isArray(item.skills) &&
    !item.botId &&
    !item.executorId &&
    !item.harness &&
    !item.agent
  );
}

function asCandidateValues(value) {
  if (!value || typeof value !== 'object') return [];
  let list = [];
  if (Array.isArray(value)) {
    list = value;
  } else {
    for (const key of ['bots', 'profiles', 'items']) {
      if (Array.isArray(value[key])) {
        list = value[key];
        break;
      }
    }
    if (!list.length) {
      for (const key of ['bot', 'profile']) {
        if (value[key] && typeof value[key] === 'object' && !Array.isArray(value[key])) {
          list = [value[key]];
          break;
        }
      }
    }
    if (!list.length && (value.id || value.botId || value.profileId || value.name || value.displayName)) {
      list = [value];
    }
  }
  return list.filter(item => item && typeof item === 'object' && !looksLikeConnectionProfile(item));
}

function portableCandidate(source, raw, index, { vaultName = '' } = {}) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const name = (firstText(item.name, item.displayName, item.title) || `${source.name} BOT ${index + 1}`).slice(0, 40);
  const id = candidateId(source.id, item, index);
  const persona = firstText(item.persona, item.description, item.systemPrompt, item.prompt).slice(0, 8000);
  const executorId = sanitizeText(String(item.executorId || item.executor || item.agentId || item.harness || ''), 100);
  const model = sanitizeText(String(item.model || item.modelId || ''), 120);
  const avatar = sanitizeText(String(item.avatar || item.avatarKey || ''), 80);
  const skillCount = Array.isArray(item.skills) ? item.skills.length : 0;
  const cleanVault = sanitizeText(vaultName, 120);

  return {
    id,
    name,
    description: persona.slice(0, 600),
    ...(cleanVault ? { vaultName: cleanVault } : {}),
    ...(avatar ? { avatar } : {}),
    skillCount,
    ...(item.version !== undefined ? { version: sanitizeText(String(item.version), 80) } : {}),
    ...(item.updatedAt !== undefined ? { updatedAt: sanitizeText(String(item.updatedAt), 80) } : {}),
    ...(item.provider !== undefined ? { provider: sanitizeText(String(item.provider), 100) } : {}),
    ...(executorId ? { executorId } : {}),
    ...(model ? { model } : {}),
    ...(item.transport !== undefined ? { transport: sanitizeText(String(item.transport), 40) } : {}),
    profile: {
      name,
      ...(persona ? { persona } : {}),
      ...(model ? { model } : {}),
      ...(executorId ? { executorId } : {}),
      ...(item.transport ? { transport: sanitizeText(String(item.transport), 40) } : {}),
    },
  };
}

function safeReadText(file, rootReal, maxBytes = 2 * 1024 * 1024) {
  try {
    if (SECRET_FILENAME_RE.test(path.basename(file))) return null;
    const lst = fs.lstatSync(file);
    if (lst.isSymbolicLink() && !isSameUid(lst)) return null;
    const resolved = fs.realpathSync(file);
    if (!withinRoot(resolved, rootReal)) return null;
    if (SECRET_FILENAME_RE.test(path.basename(resolved))) return null;
    const stat = fs.lstatSync(resolved);
    if (!stat.isFile() || !isSameUid(stat)) return null;
    const len = Math.min(maxBytes, Math.max(0, Number(stat.size) || 0));
    if (stat.size > maxBytes && maxBytes >= 2 * 1024 * 1024) return null;
    const fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const buf = Buffer.allocUnsafe(len);
      let offset = 0;
      while (offset < len) {
        const n = fs.readSync(fd, buf, offset, len - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
      return { text: buf.subarray(0, offset).toString('utf8'), file: resolved };
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return null;
  }
}

function safeReadJson(file, rootReal) {
  const res = safeReadText(file, rootReal, 2 * 1024 * 1024);
  if (!res) return null;
  try {
    const parsed = JSON.parse(res.text);
    return { parsed, file: res.file };
  } catch (_) {
    return null;
  }
}

function collectRoots(paths) {
  const collected = [];
  const seenReal = new Set();
  const seenInodes = new Set();
  for (const value of paths) {
    try {
      const lst = fs.lstatSync(value);
      if (lst.isSymbolicLink() || !lst.isDirectory() || !isSameUid(lst)) continue;
      const real = fs.realpathSync(value);
      const rst = fs.lstatSync(real);
      if (!rst.isDirectory() || !isSameUid(rst)) continue;
      const inodeKey = rst.ino ? `${rst.dev}:${rst.ino}` : '';
      if (seenReal.has(real) || (inodeKey && seenInodes.has(inodeKey))) continue;
      seenReal.add(real);
      if (inodeKey) seenInodes.add(inodeKey);
      collected.push({ path: value, real });
    } catch (_) {}
  }
  return collected;
}

function rootVaultLabel(sourceId, rawPath) {
  if (sourceId !== 'openbot') return '';
  const base = path.basename(rawPath);
  if (base === 'OpenBot' || base === 'Bot Studio' || base === 'openbot') return 'Bot Studio 主资料库';
  if (base === 'OpenBot Preview') return 'Bot Studio Preview';
  return '';
}

function parseSoulSummary(rawText) {
  const withoutComments = String(rawText || '').replace(/<!--[\s\S]*?-->/g, ' ');
  const lines = withoutComments
    .split(/\r?\n/)
    .map(l => l.replace(/^#+\s*/, '').trim())
    .filter(Boolean);
  const summary = sanitizeText(lines.slice(0, 4).join(' · '), 240);
  if (!summary || /^Hermes Agent Persona$/i.test(summary)) {
    return 'Hermes 本地智能体人格配置（SOUL.md）';
  }
  return summary;
}

class BotSourceDiscovery {
  constructor({ home = os.homedir(), getState = () => ({ bots: [] }), definitions = BOT_SOURCE_DEFINITIONS, now = () => Date.now() } = {}) {
    this.home = home;
    this.getState = getState;
    this.definitions = definitions;
    this.now = now;
  }

  _isCandidateImported(definitionId, candidate, importedBots) {
    return importedBots.some(bot => {
      const origin = bot?.externalSource;
      return (origin?.sourceId === definitionId && origin?.candidateId === candidate.id)
        || (origin?.sourceId === definitionId && text(bot.name, 80) === candidate.name);
    });
  }

  _scanOpenBotVaults(definition, candidates, seenKeys, files, vaults) {
    if (typeof definition.vaultContainers !== 'function') return 0;
    const containers = collectRoots(definition.vaultContainers(this.home));
    let detectedContainers = 0;

    for (const container of containers) {
      detectedContainers++;
      let entries = [];
      try { entries = fs.readdirSync(container.real, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.name || entry.name.startsWith('.')) continue;
        const vaultDir = path.join(container.real, entry.name);
        let vst;
        try {
          vst = fs.lstatSync(vaultDir);
          if (vst.isSymbolicLink() || !vst.isDirectory() || !isSameUid(vst)) continue;
        } catch { continue; }
        const vaultReal = fs.realpathSync(vaultDir);
        if (!withinRoot(vaultReal, container.real)) continue;

        const vaultMeta = safeReadJson(path.join(vaultReal, 'vault.json'), vaultReal);
        if (vaultMeta) files.push(vaultMeta.file);
        const rawVaultName = sanitizeText(vaultMeta?.parsed?.name || entry.name, 80);
        const vaultLabel = rawVaultName
          ? (rawVaultName.startsWith('资料库') || rawVaultName.startsWith('Bot Studio') || rawVaultName.startsWith('OpenBot') ? rawVaultName : `资料库 · ${rawVaultName}`)
          : `资料库 · ${entry.name}`;
        const vaultId = sanitizeText(String(vaultMeta?.parsed?.vaultId || entry.name), 80) || entry.name;

        const vaultCandidates = [];
        for (const rel of [path.join('data', 'bots.json'), 'bots.json', 'Bot Studio Meta Profile.json']) {
          const read = safeReadJson(path.join(vaultReal, rel), vaultReal);
          if (!read) continue;
          const values = asCandidateValues(read.parsed);
          if (!values.length) continue;
          files.push(read.file);
          for (const raw of values) {
            const candidate = portableCandidate(definition, raw, candidates.length + vaultCandidates.length, { vaultName: vaultLabel });
            const key = `${vaultLabel}\0${candidate.id}\0${candidate.name}`;
            if (!seenKeys.has(key) && !vaultCandidates.some(c => c.id === candidate.id || c.name === candidate.name)) {
              seenKeys.add(key);
              vaultCandidates.push(candidate);
            }
          }
          break; // Never double-count fallback files inside the same vault
        }

        if (vaultCandidates.length > 0 || vaultMeta) {
          candidates.push(...vaultCandidates);
          vaults.push({ id: vaultId, name: vaultLabel, count: vaultCandidates.length });
        }
      }
    }
    return detectedContainers;
  }

  source(definition) {
    const candidateRootPaths = definition.roots(this.home);
    const detectedRoots = collectRoots(candidateRootPaths);
    const importedBots = Array.isArray(this.getState()?.bots) ? this.getState().bots : [];

    const candidates = [];
    const seenKeys = new Set();
    const files = [];
    const vaults = [];
    let appVersion = '';
    let signedIn;
    let hasSettingsSignal = false;

    for (const root of detectedRoots) {
      const rootLabel = rootVaultLabel(definition.id, root.path);
      const rootAdded = [];

      if (definition.id === 'grokbot') {
        const statusRead = safeReadJson(path.join(root.real, 'desktop-status.json'), root.real);
        if (statusRead && statusRead.parsed && typeof statusRead.parsed === 'object') {
          files.push(statusRead.file);
          if (typeof statusRead.parsed.appVersion === 'string' && statusRead.parsed.appVersion.trim()) {
            appVersion = sanitizeText(statusRead.parsed.appVersion, 40);
          }
          if (typeof statusRead.parsed.signedIn === 'boolean') {
            signedIn = statusRead.parsed.signedIn;
          }
        }
        const settingsRead = safeReadJson(path.join(root.real, 'settings.json'), root.real);
        if (settingsRead) {
          files.push(settingsRead.file);
          hasSettingsSignal = true;
        }
      }

      if (definition.id === 'hermes') {
        const soulRead = safeReadText(path.join(root.real, 'SOUL.md'), root.real, 2048);
        if (soulRead) {
          files.push(soulRead.file);
          const desc = parseSoulSummary(soulRead.text);
          const hermesCand = portableCandidate(definition, {
            id: 'hermes-soul',
            name: 'Hermes',
            persona: desc,
            executorId: 'hermes',
          }, candidates.length);
          const key = `\0${hermesCand.id}\0${hermesCand.name}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            candidates.push(hermesCand);
          }
        }
      }

      const rootMetaFiles = [...METADATA_FILES, path.join('data', 'bots.json')];
      let sawPrimaryBotsFile = false;
      for (const fileName of rootMetaFiles) {
        if (fileName === 'Bot Studio Meta Profile.json' && sawPrimaryBotsFile) continue;
        const read = safeReadJson(path.join(root.real, fileName), root.real);
        if (!read) continue;
        const values = asCandidateValues(read.parsed);
        if (!values.length && (fileName === 'config.json' || fileName === 'Bot Studio Meta Profile.json')) continue;
        files.push(read.file);
        if ((fileName === 'bots.json' || fileName === path.join('data', 'bots.json')) && values.length > 0) {
          sawPrimaryBotsFile = true;
        }
        for (const raw of values) {
          const candidate = portableCandidate(definition, raw, candidates.length + rootAdded.length, { vaultName: rootLabel });
          const key = `${rootLabel}\0${candidate.id}\0${candidate.name}`;
          if (!seenKeys.has(key) && !rootAdded.some(c => c.id === candidate.id || c.name === candidate.name)) {
            seenKeys.add(key);
            rootAdded.push(candidate);
          }
        }
      }

      if (rootAdded.length) {
        candidates.push(...rootAdded);
        if (rootLabel) {
          vaults.push({
            id: path.basename(root.real).toLowerCase().replace(/[^a-z0-9]+/g, '-'),
            name: rootLabel,
            count: rootAdded.length,
          });
        }
      }
    }

    const vaultContainersDetected = definition.id === 'openbot'
      ? this._scanOpenBotVaults(definition, candidates, seenKeys, files, vaults)
      : 0;

    const detectedRootsCount = detectedRoots.length + vaultContainersDetected;
    if (detectedRootsCount === 0) {
      return {
        id: definition.id,
        name: definition.name,
        status: STATUS.NOT_DETECTED,
        roots: candidateRootPaths,
        candidates: [],
        files: [],
        vaults: [],
        detectedRootsCount: 0,
      };
    }

    const primaryRoot = detectedRoots[0]?.path || candidateRootPaths[0];
    if (!candidates.length) {
      let note = `已检测到本机 ${definition.name} 应用目录，当前未发现明文 BOT 清单`;
      if (definition.id === 'grokbot' && (appVersion || signedIn !== undefined || hasSettingsSignal)) {
        const details = [
          appVersion ? `v${appVersion}` : '',
          signedIn === true ? '已登录' : (signedIn === false ? '未登录' : ''),
        ].filter(Boolean).join(' · ');
        note = `已检测到本机 GrokBot 桌面端${details ? `（${details}）` : ''}，当前未导出明文 BOT 清单`;
      }
      return {
        id: definition.id,
        name: definition.name,
        status: STATUS.UNSUPPORTED,
        root: primaryRoot,
        roots: detectedRoots.map(r => r.path),
        candidates: [],
        importedCount: 0,
        files,
        vaults,
        detectedRootsCount,
        ...(appVersion ? { appVersion } : {}),
        ...(signedIn !== undefined ? { signedIn } : {}),
        note,
      };
    }

    let importedCount = 0;
    for (const candidate of candidates) {
      const isImported = this._isCandidateImported(definition.id, candidate, importedBots);
      candidate.imported = isImported;
      if (isImported) importedCount++;
    }

    return {
      id: definition.id,
      name: definition.name,
      status: importedCount ? STATUS.IMPORTED : STATUS.AVAILABLE,
      root: primaryRoot,
      roots: detectedRoots.map(r => r.path),
      candidates,
      importedCount,
      files,
      vaults,
      detectedRootsCount,
      ...(appVersion ? { appVersion } : {}),
      ...(signedIn !== undefined ? { signedIn } : {}),
    };
  }

  snapshot() {
    const sources = this.definitions.map(definition => this.source(definition));
    return {
      version: 1,
      generatedAt: this.now(),
      sources,
      counts: {
        sources: sources.length,
        detected: sources.filter(row => row.status !== STATUS.NOT_DETECTED).length,
        available: sources.filter(row => row.status === STATUS.AVAILABLE).length,
        imported: sources.filter(row => row.status === STATUS.IMPORTED).length,
        unsupported: sources.filter(row => row.status === STATUS.UNSUPPORTED).length,
        notDetected: sources.filter(row => row.status === STATUS.NOT_DETECTED).length,
        candidates: sources.reduce((sum, row) => sum + row.candidates.length, 0),
      },
    };
  }

  candidate(sourceId, candidateIdValue) {
    const row = this.snapshot().sources.find(value => value.id === sourceId);
    const candidate = row?.candidates.find(value => value.id === candidateIdValue);
    if (!row || !candidate) throw Object.assign(new Error('未找到可导入的外部 BOT 配置'), { code: 'BOT_SOURCE_CANDIDATE_NOT_FOUND' });
    return { source: row, candidate };
  }

  importRequest(sourceId, candidateIdValue, options = {}) {
    const { source, candidate } = this.candidate(sourceId, candidateIdValue);
    const executorId = text(options.executorId, 100) || 'auto';
    const requestId = text(options.requestId, 100) || 'external_' + crypto.createHash('sha256')
      .update(source.id + '\0' + candidate.id).digest('hex');
    const request = { name: candidate.name, executorId };
    if (candidate.profile?.persona) request.persona = candidate.profile.persona;
    if (candidate.profile?.model) request.model = candidate.profile.model;
    if (requestId) request.requestId = requestId;
    return { sourceId: source.id, sourceName: source.name, candidateId: candidate.id, request, mode: 'portable-profile' };
  }
}

/**
 * Project a BotSourceDiscovery snapshot into a strictly path-free, secret-free
 * summary structure safe for reports and overview payloads.
 */
function projectDiscoveredBotSourcesForReport(snapshot) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const rawSources = Array.isArray(snap.sources) ? snap.sources : [];
  const sources = rawSources.map(src => {
    const candidates = (Array.isArray(src?.candidates) ? src.candidates : []).map(cand => ({
      id: sanitizeText(String(cand?.id || ''), 120),
      name: sanitizeText(String(cand?.name || ''), 80),
      sourceId: sanitizeText(String(src?.id || ''), 40),
      sourceName: sanitizeText(String(src?.name || ''), 80),
      ...(cand?.vaultName ? { vaultName: sanitizeText(String(cand.vaultName), 120) } : {}),
      ...(cand?.avatar ? { avatar: sanitizeText(String(cand.avatar), 80) } : {}),
      ...(cand?.executorId ? { executorId: sanitizeText(String(cand.executorId), 100) } : {}),
      ...(cand?.model ? { model: sanitizeText(String(cand.model), 120) } : {}),
      skillCount: Number.isSafeInteger(cand?.skillCount) && cand.skillCount >= 0 ? cand.skillCount : 0,
      description: sanitizeText(String(cand?.description || ''), 240),
      imported: Boolean(cand?.imported),
    }));

    const vaults = (Array.isArray(src?.vaults) ? src.vaults : []).map(v => ({
      id: sanitizeText(String(v?.id || ''), 80),
      name: sanitizeText(String(v?.name || ''), 120),
      count: Number.isSafeInteger(v?.count) && v.count >= 0 ? v.count : 0,
    }));

    return {
      id: sanitizeText(String(src?.id || ''), 40),
      name: sanitizeText(String(src?.name || ''), 80),
      status: src?.status || STATUS.NOT_DETECTED,
      ...(src?.appVersion ? { appVersion: sanitizeText(String(src.appVersion), 40) } : {}),
      ...(typeof src?.signedIn === 'boolean' ? { signedIn: src.signedIn } : {}),
      candidateCount: candidates.length,
      importedCount: Number.isSafeInteger(src?.importedCount) ? src.importedCount : candidates.filter(c => c.imported).length,
      detectedRootsCount: Number.isSafeInteger(src?.detectedRootsCount) ? src.detectedRootsCount : 0,
      ...(src?.note ? { note: sanitizeText(String(src.note), 240) } : {}),
      vaults,
      candidates,
    };
  });

  return {
    generatedAt: snap.generatedAt ?? null,
    counts: {
      sources: sources.length,
      detected: sources.filter(s => s.status !== STATUS.NOT_DETECTED).length,
      available: sources.filter(s => s.status === STATUS.AVAILABLE).length,
      imported: sources.filter(s => s.status === STATUS.IMPORTED).length,
      unsupported: sources.filter(s => s.status === STATUS.UNSUPPORTED).length,
      notDetected: sources.filter(s => s.status === STATUS.NOT_DETECTED).length,
      candidates: sources.reduce((sum, s) => sum + s.candidateCount, 0),
    },
    sources,
  };
}

module.exports = {
  BotSourceDiscovery,
  BOT_SOURCE_DEFINITIONS,
  METADATA_FILES,
  STATUS,
  projectDiscoveredBotSourcesForReport,
};
