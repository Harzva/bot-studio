'use strict';

// Pure-function Control Plane Sync Engine: canonical skill hashing, secret
// detection, topology classification, Merkle/delta computation, 3-way pinning
// reconciliation, and deterministic sync plans. Strictly ZERO node:fs usage.

const crypto = require('node:crypto');
const evolutionCore = require('./evolution-core');

const SYNC_POLICIES = Object.freeze(['live-ref', 'pinned', 'forked-override']);
const EVOLUTION_PROPOSAL_KINDS = Object.freeze(['import', 'promote-manual', 'evolution-upgrade', 'drift-resolve']);
const DRIFT_STRATEGIES = Object.freeze(['keep-managed', 'take-external', 'fork-draft']);
const SYNC_STATES = Object.freeze([
  'IN_SYNC',
  'LIVE_UPDATED',
  'UPSTREAM_AHEAD',
  'LOCAL_AHEAD',
  'CONFLICT',
  'CONVERGED',
  'UPSTREAM_NOTE',
  'BLOCKED_UNSAFE_UPSTREAM',
  'SOURCE_UNAVAILABLE',
  'MISSING_SOURCE',
]);

const HASH_ALGORITHM = 'sha256';
const NORMALIZED_BY = 'crlf-bom-trim-v1';
const MAX_SKILL_BYTES = 1024 * 1024;
const MAX_DIFF_PREVIEW_LINES = 24;

const PEM_PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----/;
const BEARER_TOKEN_RE = /\bBearer\s+(?!\[redacted\]|\$\{[^}]+\}|<[^>]+>|\*+)[A-Za-z0-9._~+\/-]{4,}/i;
const OPENAI_ANTHROPIC_RE = /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}/;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})/;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{16,}/;
const AWS_ACCESS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/;
const SLACK_TOKEN_RE = /\bxox[bpas]-[0-9A-Za-z-]{10,}/;
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/;

const SENSITIVE_FM_KEY_RE = /secret|token|password|api[_-]?key|private[_-]?key|credential/i;
const PLACEHOLDER_VALUE_RE = /^(?:""|''|null|~|none|undefined|true|false|\*+|<[^>]+>|\[redacted\]|\$\{[^}]+\}|\$[A-Z0-9_]+|\{\{[^}]+\}\}|changeme|example|placeholder|your[_-].+|todo)$/i;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(item => canonicalJson(item === undefined ? null : item)).join(',') + ']';
  }
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

/**
 * Normalize line endings, strip UTF-8 BOM, trim trailing horizontal whitespace
 * per line, and guarantee a single trailing newline for non-empty content.
 */
function canonicalizeSkillContent(raw) {
  if (raw === null || raw === undefined) return '';
  let text = typeof raw === 'string' ? raw : String(raw);
  if (text.startsWith('\uFEFF')) text = text.slice(1);
  if (!text) return '';
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  text = text
    .split('\n')
    .map(line => line.replace(/[ \t]+$/, ''))
    .join('\n');
  if (!text) return '';
  return text.replace(/\n*$/, '\n');
}

/**
 * Split normalized (or raw) markdown skill text into YAML frontmatter and body.
 */
function splitFrontmatterAndBody(normalized) {
  const text = canonicalizeSkillContent(normalized);
  if (!text) return { frontmatter: '', body: '' };
  const emptyFm = text.match(/^---\n---\n?([\s\S]*)$/);
  if (emptyFm) {
    return { frontmatter: '', body: emptyFm[1] || '' };
  }
  const fm = text.match(/^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/);
  if (fm) {
    return { frontmatter: fm[1], body: fm[2] || '' };
  }
  return { frontmatter: '', body: text };
}

/**
 * Compute deterministic SHA-256 hashes for full canonical content, frontmatter, and body.
 */
function computeSkillContentHashes(raw) {
  const canonical = canonicalizeSkillContent(raw);
  const { frontmatter, body } = splitFrontmatterAndBody(canonical);
  return {
    canonicalHash: sha256Hex(canonical),
    frontmatterHash: sha256Hex(frontmatter),
    bodyHash: sha256Hex(body),
    hashAlgorithm: HASH_ALGORITHM,
    normalizedBy: NORMALIZED_BY,
    byteLength: Buffer.byteLength(canonical, 'utf8'),
  };
}

function unquoteScalar(raw) {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s.replace(/\s+#.*$/, '').trim();
}

/**
 * Detect embedded secrets/credentials in raw skill text or YAML frontmatter.
 */
function detectSecretMaterial(raw) {
  const text = typeof raw === 'string' ? raw : String(raw ?? '');
  if (!text) return { safe: true, reasons: [] };

  const reasons = [];
  if (PEM_PRIVATE_KEY_RE.test(text)) reasons.push('pem_private_key');
  if (BEARER_TOKEN_RE.test(text)) reasons.push('bearer_token');
  if (OPENAI_ANTHROPIC_RE.test(text)) reasons.push('api_token_sk');
  if (GITHUB_TOKEN_RE.test(text)) reasons.push('github_token');
  if (GOOGLE_API_KEY_RE.test(text)) reasons.push('google_api_key');
  if (AWS_ACCESS_KEY_RE.test(text)) reasons.push('aws_access_key');
  if (SLACK_TOKEN_RE.test(text)) reasons.push('slack_token');
  if (JWT_TOKEN_RE.test(text)) reasons.push('jwt_token');

  const { frontmatter } = splitFrontmatterAndBody(text);
  if (frontmatter) {
    for (const line of frontmatter.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const kv = line.match(/^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
      if (!kv) continue;
      const key = kv[1];
      if (!SENSITIVE_FM_KEY_RE.test(key)) continue;
      const rawVal = kv[2].trim();
      if (!rawVal || rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') continue;
      const val = unquoteScalar(rawVal);
      if (!val || PLACEHOLDER_VALUE_RE.test(val)) continue;
      reasons.push(`frontmatter_secret:${key}`);
    }
  }

  return {
    safe: reasons.length === 0,
    reasons: [...new Set(reasons)],
  };
}

function redactDiffLine(line) {
  return String(line || '')
    .replace(/-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----[\s\S]*/g, '[redacted-private-key]')
    .replace(/(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|AIza|AKIA|xox[bpas]-)[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/(?:api[_ -]?key|token|password|secret|private[_ -]?key|credential|authorization)\s*[:=]\s*["']?[^\s"'\r\n]+/ig, '[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/ig, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted]');
}

/**
 * Compare two skill contents across frontmatter and body with redacted line preview.
 */
function diffSkillSections(baseRaw, nextRaw) {
  const baseNorm = canonicalizeSkillContent(baseRaw);
  const nextNorm = canonicalizeSkillContent(nextRaw);
  const baseParts = splitFrontmatterAndBody(baseNorm);
  const nextParts = splitFrontmatterAndBody(nextNorm);

  const frontmatterChanged = sha256Hex(baseParts.frontmatter) !== sha256Hex(nextParts.frontmatter);
  const bodyChanged = sha256Hex(baseParts.body) !== sha256Hex(nextParts.body);
  const changed = baseNorm !== nextNorm;

  if (!changed) {
    return {
      changed: false,
      frontmatterChanged: false,
      bodyChanged: false,
      addedLines: 0,
      removedLines: 0,
      previewLines: [],
    };
  }

  const a = baseNorm ? baseNorm.slice(0, -1).split('\n') : [];
  const b = nextNorm ? nextNorm.slice(0, -1).split('\n') : [];

  let addedLines = 0;
  let removedLines = 0;
  const previewLines = [];
  const pushPreview = prefix => line => {
    if (previewLines.length < MAX_DIFF_PREVIEW_LINES) {
      previewLines.push(`${prefix} ${redactDiffLine(line).slice(0, 160)}`);
    }
  };

  if (a.length * b.length <= 20000) {
    // Classic LCS DP for clean minimal line diffs on normal skill files
    const m = a.length;
    const n = b.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        removedLines++;
        pushPreview('-')(a[i]);
        i++;
      } else {
        addedLines++;
        pushPreview('+')(b[j]);
        j++;
      }
    }
    while (i < m) {
      removedLines++;
      pushPreview('-')(a[i++]);
    }
    while (j < n) {
      addedLines++;
      pushPreview('+')(b[j++]);
    }
  } else {
    // Bounded prefix/suffix diff for very large files
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let endA = a.length - 1;
    let endB = b.length - 1;
    while (endA >= start && endB >= start && a[endA] === b[endB]) {
      endA--;
      endB--;
    }
    for (let i = start; i <= endA; i++) {
      removedLines++;
      pushPreview('-')(a[i]);
    }
    for (let j = start; j <= endB; j++) {
      addedLines++;
      pushPreview('+')(b[j]);
    }
  }

  return {
    changed,
    frontmatterChanged,
    bodyChanged,
    addedLines,
    removedLines,
    previewLines,
  };
}

/**
 * Classify multi-agent asset variants by physical source identity (physicalIdHash / inodeKey)
 * and canonical content hash.
 */
function classifyAssetTopology(variants) {
  const list = Array.isArray(variants) ? variants.filter(v => v && typeof v === 'object') : [];
  if (!list.length) {
    return {
      syncTopology: 'single-source',
      uniquePhysicalCount: 0,
      uniqueContentCount: 0,
      leadingVariant: null,
      driftedRuntimes: [],
    };
  }

  // Group variants sharing either physicalIdHash or inodeKey (symlink or hardlink)
  const parent = list.map((_, idx) => idx);
  const find = idx => {
    while (parent[idx] !== idx) {
      parent[idx] = parent[parent[idx]];
      idx = parent[idx];
    }
    return idx;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const byPhys = new Map();
  const byInode = new Map();
  list.forEach((v, idx) => {
    const phys = typeof v.physicalIdHash === 'string' ? v.physicalIdHash : '';
    const inode = typeof v.inodeKey === 'string' ? v.inodeKey : '';
    if (phys) {
      if (byPhys.has(phys)) union(byPhys.get(phys), idx);
      else byPhys.set(phys, idx);
    }
    if (inode) {
      if (byInode.has(inode)) union(byInode.get(inode), idx);
      else byInode.set(inode, idx);
    }
  });

  const uniquePhysicalCount = new Set(list.map((_, idx) => find(idx))).size;
  const contentCounts = new Map();
  for (const v of list) {
    if (v.canonicalHash) {
      contentCounts.set(v.canonicalHash, (contentCounts.get(v.canonicalHash) || 0) + 1);
    }
  }
  const uniqueContentCount = contentCounts.size;

  const sortedVariants = [...list].sort((a, b) => {
    const freqDiff = (contentCounts.get(b.canonicalHash) || 0) - (contentCounts.get(a.canonicalHash) || 0);
    if (freqDiff !== 0) return freqDiff;
    const mtimeDiff = (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0);
    if (mtimeDiff !== 0) return mtimeDiff;
    const sharedDiff = Number(Boolean(a.sharedLink)) - Number(Boolean(b.sharedLink));
    if (sharedDiff !== 0) return sharedDiff;
    const ra = String(a.runtime || '');
    const rb = String(b.runtime || '');
    return ra < rb ? -1 : ra > rb ? 1 : 0;
  });
  const leadingVariant = sortedVariants[0] || null;

  let syncTopology = 'single-source';
  if (uniqueContentCount > 1) {
    syncTopology = 'drifted';
  } else if (list.length <= 1) {
    syncTopology = 'single-source';
  } else if (uniquePhysicalCount === 1) {
    syncTopology = 'shared-live';
  } else {
    syncTopology = 'replicated-synced';
  }

  const driftedRuntimes = uniqueContentCount > 1 && leadingVariant
    ? [...new Set(
      list
        .filter(v => v.canonicalHash && v.canonicalHash !== leadingVariant.canonicalHash && v.runtime)
        .map(v => String(v.runtime))
    )].sort()
    : [];

  return {
    syncTopology,
    uniquePhysicalCount,
    uniqueContentCount,
    leadingVariant,
    driftedRuntimes,
  };
}

/**
 * Deterministically compute a Merkle snapshot over agent assets and catalog entries,
 * deliberately excluding volatile timestamps such as mtimeMs.
 */
function computeControlPlaneMerkle(capabilities) {
  const caps = capabilities && typeof capabilities === 'object' ? capabilities : {};
  const agents = Array.isArray(caps.agents) ? caps.agents : [];
  const catalog = Array.isArray(caps.catalog) ? caps.catalog : [];

  const agentRoots = {};
  const sortedAgents = [...agents]
    .filter(a => a && typeof a === 'object' && a.runtime)
    .sort((a, b) => String(a.runtime).localeCompare(String(b.runtime)));

  for (const agent of sortedAgents) {
    const bucketNames = ['skills', 'workflows', 'rules', 'subagents', 'mcpServers', 'plugins'];
    const items = [];
    for (const bucket of bucketNames) {
      const list = Array.isArray(agent[bucket]) ? agent[bucket] : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        items.push({
          bucket,
          kind: String(item.kind || ''),
          slug: String(item.identity?.slug || item.name || '').toLowerCase(),
          physicalIdHash: String(item.identity?.physicalIdHash || ''),
          inodeKey: String(item.identity?.inodeKey || ''),
          canonicalHash: String(item.content?.canonicalHash || ''),
          frontmatterHash: String(item.content?.frontmatterHash || ''),
          bodyHash: String(item.content?.bodyHash || ''),
          origin: String(item.origin || 'user'),
          sharedLink: Boolean(item.sharedLink),
        });
      }
    }
    items.sort((a, b) => (a.bucket + ':' + a.slug).localeCompare(b.bucket + ':' + b.slug));
    agentRoots[String(agent.runtime)] = sha256Hex(canonicalJson(items));
  }

  const assetHashes = {};
  const sortedCatalog = [...catalog]
    .filter(entry => entry && typeof entry === 'object' && entry.name)
    .sort((a, b) => (`${a.kind}:${a.name.toLowerCase()}`).localeCompare(`${b.kind}:${b.name.toLowerCase()}`));

  for (const entry of sortedCatalog) {
    const key = `${entry.kind || 'asset'}:${String(entry.name).toLowerCase()}`;
    const variants = (Array.isArray(entry.variants) ? entry.variants : [])
      .map(v => ({
        runtime: String(v.runtime || ''),
        name: String(v.name || ''),
        origin: String(v.origin || 'user'),
        sharedLink: Boolean(v.sharedLink),
        physicalIdHash: String(v.physicalIdHash || ''),
        inodeKey: String(v.inodeKey || ''),
        canonicalHash: String(v.canonicalHash || ''),
      }))
      .sort((a, b) => (a.runtime + ':' + a.name).localeCompare(b.runtime + ':' + b.name));

    assetHashes[key] = sha256Hex(canonicalJson({
      kind: String(entry.kind || ''),
      name: String(entry.name).toLowerCase(),
      syncTopology: String(entry.syncTopology || 'single-source'),
      canonicalHash: String(entry.canonicalHash || ''),
      sharedPool: Boolean(entry.sharedPool),
      variants,
    }));
  }

  const merkleRoot = sha256Hex(canonicalJson({ agentRoots, assetHashes }));
  return { merkleRoot, agentRoots, assetHashes };
}

function asMerkleSnapshot(input) {
  if (!input || typeof input !== 'object') {
    return { merkleRoot: '', agentRoots: {}, assetHashes: {} };
  }
  if (typeof input.merkleRoot === 'string' && input.assetHashes && typeof input.assetHashes === 'object') {
    return input;
  }
  return computeControlPlaneMerkle(input);
}

/**
 * Compute structural delta between two control-plane Merkle snapshots.
 */
function computeControlPlaneDelta(prevSnapshot, nextSnapshot, { epoch = 1, revision = 1 } = {}) {
  const prev = asMerkleSnapshot(prevSnapshot);
  const next = asMerkleSnapshot(nextSnapshot);
  const keys = new Set([...Object.keys(prev.assetHashes || {}), ...Object.keys(next.assetHashes || {})]);

  const changedAssets = [];
  let added = 0;
  let removed = 0;
  let modified = 0;

  for (const key of [...keys].sort()) {
    const prevHash = prev.assetHashes?.[key] || null;
    const nextHash = next.assetHashes?.[key] || null;
    if (!prevHash && nextHash) {
      added++;
      changedAssets.push({ key, change: 'added', prevHash: null, nextHash });
    } else if (prevHash && !nextHash) {
      removed++;
      changedAssets.push({ key, change: 'removed', prevHash, nextHash: null });
    } else if (prevHash !== nextHash) {
      modified++;
      changedAssets.push({ key, change: 'modified', prevHash, nextHash });
    }
  }

  const changed = prev.merkleRoot !== next.merkleRoot || changedAssets.length > 0;
  return {
    epoch,
    revision,
    changed,
    changedAssets,
    summary: {
      added,
      removed,
      modified,
      totalChanged: changedAssets.length,
      prevMerkleRoot: prev.merkleRoot || null,
      nextMerkleRoot: next.merkleRoot || null,
    },
  };
}

/**
 * 3-way reconciliation for a single bot skill attachment (`live-ref`, `pinned`, `forked-override`).
 */
function reconcileBotSkillBinding(attachment, context = {}) {
  const legacy = typeof attachment === 'string';
  const spec = legacy ? { slug: attachment, syncPolicy: 'live-ref' } : (attachment && typeof attachment === 'object' ? attachment : {});
  const slug = String(spec.slug || spec.name || '').trim();
  const policy = legacy ? 'live-ref' : (SYNC_POLICIES.includes(spec.syncPolicy) ? spec.syncPolicy : 'live-ref');

  const ctx = context && typeof context === 'object' ? context : {};
  const observed = ctx.observed && typeof ctx.observed === 'object' ? ctx.observed : null;

  const baseContentHash = legacy ? null : (spec.baseContentHash || null);
  const materializedHash = legacy ? null : (spec.materializedHash || null);

  let observedHash = null;
  let observedRaw = null;
  let observedByteLength = 0;
  if (observed) {
    if (typeof observed.raw === 'string') {
      observedRaw = observed.raw;
      observedByteLength = Buffer.byteLength(observedRaw, 'utf8');
      observedHash = observed.canonicalHash || computeSkillContentHashes(observedRaw).canonicalHash;
    } else {
      observedHash = observed.canonicalHash || null;
      observedByteLength = Number.isFinite(observed.byteLength) ? observed.byteLength : 0;
    }
  }

  let desiredHash = null;
  if (policy === 'pinned') {
    desiredHash = spec.pinnedContentHash
      || (typeof spec.pinnedBody === 'string' ? computeSkillContentHashes(spec.pinnedBody).canonicalHash : null)
      || baseContentHash
      || null;
  } else if (policy === 'forked-override') {
    desiredHash = ctx.botOverrideHash || spec.desiredHash || baseContentHash || null;
  } else {
    desiredHash = observedHash || materializedHash || baseContentHash || null;
  }

  const baseOut = {
    slug,
    legacy,
    policy,
    status: spec.status || 'active',
    overridesManual: Boolean(spec.overridesManual),
    baseManualHash: spec.baseManualHash || null,
    baseContentHash,
    desiredHash,
    observedHash,
    materializedHash,
    changedSections: null,
    unsafeReasons: [],
    conflict: null,
    pendingCandidate: null,
  };

  // 0) Terminal / promoted lifecycle statuses skip live runtime sync
  if (spec.status === 'promoted_to_manual' || spec.status === 'unlinked_by_user') {
    return {
      ...baseOut,
      state: spec.status,
      skipRuntime: true,
      summary: spec.status === 'promoted_to_manual'
        ? '技能已晋升为 BOT 手工技能（promoted_to_manual），由用户直接维护。'
        : '技能已由用户解除关联（unlinked_by_user）。',
    };
  }

  // 0b) Manual override drift protection when evolved attachment overrides a manual skill
  if (spec.overridesManual === true && spec.baseManualHash) {
    const currentManualHash = ctx.currentManualHash || ctx.botOverrideHash || null;
    const currentManualBodyHash = ctx.currentManualBodyHash || null;
    const matchesBase = Boolean(
      currentManualHash === spec.baseManualHash ||
      (currentManualBodyHash && currentManualBodyHash === spec.baseManualHash)
    );
    if (currentManualHash && !matchesBase) {
      return {
        ...baseOut,
        state: 'CONFLICT',
        conflict: 'manual-edited',
        manualEdited: true,
        currentManualHash,
        fallbackTarget: 'manual',
        pendingCandidate: ctx.rsiCandidate || spec.pendingCandidate || null,
        summary: '检测到同名手工技能已被用户修改，触发 Drift 保护并回退使用用户手改版。',
      };
    }
  }

  // 1) SOURCE_UNAVAILABLE
  if (ctx.runtimeInstalled === false || ctx.transientMissing === true) {
    return {
      ...baseOut,
      state: 'SOURCE_UNAVAILABLE',
      summary: ctx.transientMissing
        ? '上游来源暂不可访问，保留当前绑定快照。'
        : '指定的本地 Agent 运行时未安装或未授权，来源暂不可用。',
    };
  }

  // 2) MISSING_SOURCE
  if (!observed || (observedHash === null && observedRaw === null)) {
    return {
      ...baseOut,
      state: 'MISSING_SOURCE',
      summary: '未在来源目录找到对应技能。',
    };
  }

  // 3) BLOCKED_UNSAFE_UPSTREAM
  const unsafeReasons = Array.isArray(observed.unsafeReasons) ? [...observed.unsafeReasons] : [];
  let unsafe = observed.unsafe === true;
  if (observedByteLength > MAX_SKILL_BYTES) {
    unsafe = true;
    unsafeReasons.push('max_bytes_exceeded');
  }
  if (observedRaw !== null) {
    const scan = detectSecretMaterial(observedRaw);
    if (!scan.safe) {
      unsafe = true;
      unsafeReasons.push(...scan.reasons);
    }
  }
  if (unsafe) {
    return {
      ...baseOut,
      state: 'BLOCKED_UNSAFE_UPSTREAM',
      unsafeReasons: [...new Set(unsafeReasons)],
      summary: '上游技能包含敏感凭据或超过安全大小上限，已阻止自动同步。',
    };
  }

  const diffSourceBase = typeof ctx.baseRaw === 'string'
    ? ctx.baseRaw
    : (typeof spec.pinnedBody === 'string' ? spec.pinnedBody : null);
  const changedSections = (observedRaw !== null && diffSourceBase !== null)
    ? diffSkillSections(diffSourceBase, observedRaw)
    : null;

  // 4) forked-override
  if (policy === 'forked-override') {
    const rsiCandidate = ctx.rsiCandidate || spec.pendingCandidate || (
      observedHash && baseContentHash && observedHash !== baseContentHash
        ? {
            kind: 'rsi-candidate',
            observedHash,
            changedSections: changedSections || null,
            autoApplied: false,
          }
        : null
    );
    if (observedHash && baseContentHash && observedHash !== baseContentHash) {
      return {
        ...baseOut,
        state: 'UPSTREAM_NOTE',
        changedSections,
        pendingCandidate: rsiCandidate,
        autoApplied: false,
        summary: '当前使用 BOT 本地覆写版本；上游来源或演化候选已挂载为 pendingCandidate，绝不自动覆盖线上版本。',
      };
    }
    return {
      ...baseOut,
      state: 'IN_SYNC',
      pendingCandidate: ctx.rsiCandidate || spec.pendingCandidate || null,
      autoApplied: false,
      summary: '本地覆写与基线一致。',
    };
  }

  // 5) live-ref
  if (policy === 'live-ref') {
    if (materializedHash && observedHash && observedHash !== materializedHash) {
      return {
        ...baseOut,
        state: 'LIVE_UPDATED',
        changedSections,
        summary: '上游技能已更新，已随最新安全版本刷新。',
      };
    }
    return {
      ...baseOut,
      state: 'IN_SYNC',
      summary: '与上游引用保持一致。',
    };
  }

  // 6) pinned (3-way B=baseContentHash, L=desiredHash, R=observedHash)
  const B = baseContentHash;
  const L = desiredHash;
  const R = observedHash;
  let state = 'IN_SYNC';
  let summary = '固定快照与上游版本一致。';

  if (B) {
    if (L !== B && R !== B && L !== R) {
      state = 'CONFLICT';
      summary = '本地固定快照与上游版本同时相对基线发生分歧，需要确认合并或保留一侧。';
    } else if (L !== B && R !== B && L === R) {
      state = 'CONVERGED';
      summary = '本地固定快照与上游版本各自变更但内容已收敛一致。';
    } else if (L === B && R !== B) {
      state = 'UPSTREAM_AHEAD';
      summary = '上游技能已有新版本，当前仍安全锁定于固定快照。';
    } else if (L !== B && R === B) {
      state = 'LOCAL_AHEAD';
      summary = '本地固定快照包含未同步到上游的调整。';
    } else if (L === R) {
      state = 'IN_SYNC';
    }
  } else {
    if (L === R) {
      state = 'IN_SYNC';
    } else {
      state = 'UPSTREAM_AHEAD';
      summary = '上游技能与当前固定快照不一致（缺少基线哈希）。';
    }
  }

  return {
    ...baseOut,
    state,
    changedSections: state === 'IN_SYNC' ? null : changedSections,
    summary,
  };
}

/**
 * Reconcile all attached skills across all bots against scanned capabilities.
 */
function reconcileAllBotSkills(bots, capabilities, { installedRuntimes } = {}) {
  const botList = Array.isArray(bots) ? bots : [];
  const caps = capabilities && typeof capabilities === 'object' ? capabilities : {};
  const agents = Array.isArray(caps.agents) ? caps.agents : [];
  const catalog = Array.isArray(caps.catalog) ? caps.catalog : [];

  const installedSet = installedRuntimes
    ? new Set([...installedRuntimes].map(r => String(r).toLowerCase()))
    : new Set(agents.filter(a => !a.isSharedPool && a.runtime).map(a => String(a.runtime).toLowerCase()));

  // Build lookup: (runtime + slug) -> asset, and (slug) -> catalog/pool asset
  const byRuntimeAndSlug = new Map();
  const sharedBySlug = new Map();
  for (const agent of agents) {
    const rt = String(agent.runtime || '').toLowerCase();
    for (const item of agent.skills || []) {
      const slug = String(item.identity?.slug || item.name || '').toLowerCase();
      if (!slug) continue;
      const obs = {
        canonicalHash: item.content?.canonicalHash || null,
        frontmatterHash: item.content?.frontmatterHash || null,
        bodyHash: item.content?.bodyHash || null,
        byteLength: item.stat?.size || 0,
      };
      if (agent.isSharedPool) {
        if (!sharedBySlug.has(slug)) sharedBySlug.set(slug, obs);
      } else {
        byRuntimeAndSlug.set(`${rt}:${slug}`, obs);
      }
    }
  }
  for (const entry of catalog) {
    if (entry.kind !== 'skill') continue;
    const slug = String(entry.name || '').toLowerCase();
    if (!sharedBySlug.has(slug) && entry.canonicalHash) {
      sharedBySlug.set(slug, { canonicalHash: entry.canonicalHash });
    }
  }

  const byState = Object.fromEntries(SYNC_STATES.map(s => [s, 0]));
  const byBot = {};
  let totalBindings = 0;

  for (const bot of botList) {
    if (!bot || typeof bot !== 'object' || !bot.id) continue;
    const attachments = Array.isArray(bot.attachedLocalSkills) ? bot.attachedLocalSkills : [];
    const botSkillOverrides = new Map(
      (Array.isArray(bot.skills) ? bot.skills : [])
        .filter(s => s && typeof s === 'object' && (s.id || s.name))
        .map(s => [String(s.id || s.name).toLowerCase(), s])
    );

    const bindings = [];
    for (const att of attachments) {
      const slug = (typeof att === 'string' ? att : (att?.slug || att?.name || '')).trim().toLowerCase();
      if (!slug) continue;
      const sourceRt = typeof att === 'object' && att?.sourceRuntime ? String(att.sourceRuntime).toLowerCase() : '';
      const runtimeInstalled = sourceRt ? installedSet.has(sourceRt) : true;
      const observed = sourceRt
        ? (byRuntimeAndSlug.get(`${sourceRt}:${slug}`) || null)
        : (sharedBySlug.get(slug) || null);
      const override = botSkillOverrides.get(slug);
      const botOverrideHash = override && typeof override.body === 'string'
        ? computeSkillContentHashes(override.body).canonicalHash
        : null;

      const rec = reconcileBotSkillBinding(att, {
        observed,
        botOverrideHash,
        runtimeInstalled,
      });
      bindings.push(rec);
      totalBindings++;
      byState[rec.state] = (byState[rec.state] || 0) + 1;
    }

    byBot[bot.id] = {
      botId: bot.id,
      bindings,
    };
  }

  return {
    summary: {
      totalBots: Object.keys(byBot).length,
      totalBindings,
      inSync: byState.IN_SYNC,
      liveUpdated: byState.LIVE_UPDATED,
      upstreamAhead: byState.UPSTREAM_AHEAD,
      localAhead: byState.LOCAL_AHEAD,
      conflict: byState.CONFLICT,
      converged: byState.CONVERGED,
      upstreamNote: byState.UPSTREAM_NOTE,
      blocked: byState.BLOCKED_UNSAFE_UPSTREAM,
      unavailable: byState.SOURCE_UNAVAILABLE,
      missing: byState.MISSING_SOURCE,
      byState,
    },
    byBot,
  };
}

const PLAN_ACTION_TYPES = new Set(['upgrade-bot-pin', 'promote-to-shared-pool', 'align-agent-copy']);

function normalizePlanAction(action) {
  if (!action || typeof action !== 'object') return {};
  const copy = { ...action };
  delete copy._transient;
  return copy;
}

/**
 * Build a deterministic sync plan with canonical action hashing and safety checks.
 */
function buildSyncPlan(actions, context = {}) {
  const list = Array.isArray(actions) ? actions.map(normalizePlanAction) : [];
  const ctx = context && typeof context === 'object' ? context : {};
  const blockReasons = [];
  let requiresApproval = Boolean(ctx.requiresApproval);
  let riskLevel = 'low';

  if (list.length > 0) {
    riskLevel = 'medium';
  }

  for (let i = 0; i < list.length; i++) {
    const action = list[i];
    if (!PLAN_ACTION_TYPES.has(action.type)) {
      blockReasons.push(`unsupported_action_type:${action.type || 'unknown'}`);
      continue;
    }
    if (action.type === 'promote-to-shared-pool' || action.type === 'align-agent-copy') {
      requiresApproval = true;
      riskLevel = 'high';
    } else if (action.type === 'upgrade-bot-pin') {
      requiresApproval = true;
    }
    const raw = typeof action.raw === 'string' ? action.raw : (typeof action.content === 'string' ? action.content : null);
    if (raw !== null) {
      if (Buffer.byteLength(raw, 'utf8') > MAX_SKILL_BYTES) {
        blockReasons.push(`max_bytes_exceeded:${action.slug || i}`);
      }
      const scan = detectSecretMaterial(raw);
      if (!scan.safe) {
        blockReasons.push(`unsafe_secret_material:${action.slug || i}:${scan.reasons.join(',')}`);
      }
    }
    if (action.externalVolume === true && !ctx.allowExternalVolumeWrite) {
      riskLevel = 'high';
      blockReasons.push(`external_volume_write_denied:${action.slug || i}`);
    }
  }

  const planHash = sha256Hex(canonicalJson(list));
  return {
    schemaVersion: 'openbot.control-plane-sync-plan/1',
    createdAt: ctx.createdAt || new Date().toISOString(),
    planHash,
    riskLevel,
    requiresApproval,
    blocked: blockReasons.length > 0,
    blockReasons: [...new Set(blockReasons)],
    actions: list,
  };
}

/**
 * Timing-safe verification of planHash against both computed actions hash and expectedPlanHash.
 */
function verifyPlanHash(plan, expectedPlanHash) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.actions)) return false;
  if (typeof plan.planHash !== 'string' || typeof expectedPlanHash !== 'string') return false;
  const computed = sha256Hex(canonicalJson(plan.actions.map(normalizePlanAction)));
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(plan.planHash, 'utf8');
  const c = Buffer.from(expectedPlanHash, 'utf8');
  if (a.length !== b.length || a.length !== c.length) return false;
  return crypto.timingSafeEqual(a, b) && crypto.timingSafeEqual(a, c);
}

/**
 * Build an evolution / governance proposal unified across:
 *   'import' | 'promote-manual' | 'evolution-upgrade' | 'drift-resolve'
 * Fail-closed: runs `scanPayloadForLeaks` and `detectSecretMaterial` BEFORE signing `planHash`.
 */
function buildEvolutionProposal({
  kind,
  assetId,
  botId,
  driftStrategy = null,
  gateSummary = null,
  skillPayload = null,
  personaBlock = null,
  baseManualHash = null,
  expectedManagedPersonaHash = null,
  createdAt = null,
} = {}) {
  const blockReasons = [];
  const normKind = typeof kind === 'string' ? kind.trim() : '';
  const normAssetId = typeof assetId === 'string' ? assetId.trim() : '';
  const normBotId = typeof botId === 'string' ? botId.trim() : '';
  const normDriftStrategy = typeof driftStrategy === 'string' && driftStrategy.trim()
    ? driftStrategy.trim()
    : null;

  if (!EVOLUTION_PROPOSAL_KINDS.includes(normKind)) {
    blockReasons.push(`unsupported_proposal_kind:${normKind || 'unknown'}`);
  }
  if (!normAssetId) {
    blockReasons.push('missing_asset_id');
  }
  if (!normBotId) {
    blockReasons.push('missing_bot_id');
  }
  if (normKind === 'drift-resolve' && !DRIFT_STRATEGIES.includes(normDriftStrategy)) {
    blockReasons.push(`invalid_drift_strategy:${normDriftStrategy || 'none'}`);
  } else if (normDriftStrategy && !DRIFT_STRATEGIES.includes(normDriftStrategy)) {
    blockReasons.push(`invalid_drift_strategy:${normDriftStrategy}`);
  }

  const candidateToScan = {
    kind: normKind,
    assetId: normAssetId,
    botId: normBotId,
    driftStrategy: normDriftStrategy,
    gateSummary: gateSummary || null,
    skillPayload: skillPayload || null,
    personaBlock: personaBlock || null,
    baseManualHash: baseManualHash || null,
    expectedManagedPersonaHash: expectedManagedPersonaHash || null,
  };

  const leakScan = evolutionCore.scanPayloadForLeaks(candidateToScan);
  const leakFindings = Array.isArray(leakScan?.findings) ? leakScan.findings : [];
  if (!leakScan || leakScan.ok !== true) {
    blockReasons.push(`leak_scan_failed:${leakFindings.map(f => f.type || f.reason || 'leak').join(',') || 'pii_or_secret'}`);
  }

  const rawTexts = [];
  if (typeof personaBlock === 'string') rawTexts.push(personaBlock);
  if (skillPayload && typeof skillPayload === 'object') {
    for (const k of ['rawMarkdown', 'body', 'desc', 'description', 'pinnedBody', 'pinnedRawMarkdown']) {
      if (typeof skillPayload[k] === 'string' && skillPayload[k]) {
        rawTexts.push(skillPayload[k]);
      }
    }
  }
  for (const txt of rawTexts) {
    if (Buffer.byteLength(txt, 'utf8') > MAX_SKILL_BYTES) {
      blockReasons.push('max_bytes_exceeded');
    }
    const sec = detectSecretMaterial(txt);
    if (!sec.safe) {
      blockReasons.push(`unsafe_secret_material:${sec.reasons.join(',')}`);
    }
  }

  const isHighRisk = normKind === 'promote-manual' || (normKind === 'drift-resolve' && normDriftStrategy === 'take-external');
  const riskLevel = isHighRisk ? 'high' : 'medium';
  const timestamp = typeof createdAt === 'string' && createdAt ? createdAt : new Date().toISOString();

  if (blockReasons.length > 0) {
    return {
      schemaVersion: 'openbot.evolution-proposal/1',
      createdAt: timestamp,
      kind: normKind,
      assetId: normAssetId,
      botId: normBotId,
      driftStrategy: normDriftStrategy,
      gateSummary: gateSummary || null,
      baseManualHash: baseManualHash || null,
      expectedManagedPersonaHash: expectedManagedPersonaHash || null,
      riskLevel: 'high',
      requiresApproval: true,
      blocked: true,
      blockReasons: [...new Set(blockReasons)],
      leakFindings,
      actions: [],
      planHash: null,
    };
  }

  const action = normalizePlanAction({
    type: `evolution-${normKind}`,
    kind: normKind,
    assetId: normAssetId,
    botId: normBotId,
    driftStrategy: normDriftStrategy,
    skillPayload: skillPayload ? { ...skillPayload } : null,
    personaBlock: typeof personaBlock === 'string' ? personaBlock : null,
    baseManualHash: baseManualHash || null,
    expectedManagedPersonaHash: expectedManagedPersonaHash || null,
  });
  const actions = [action];
  const planHash = sha256Hex(canonicalJson(actions));

  return {
    schemaVersion: 'openbot.evolution-proposal/1',
    createdAt: timestamp,
    kind: normKind,
    assetId: normAssetId,
    botId: normBotId,
    driftStrategy: normDriftStrategy,
    gateSummary: gateSummary || null,
    baseManualHash: baseManualHash || null,
    expectedManagedPersonaHash: expectedManagedPersonaHash || null,
    riskLevel,
    requiresApproval: true,
    blocked: false,
    blockReasons: [],
    leakFindings: [],
    actions,
    planHash,
  };
}

module.exports = {
  SYNC_POLICIES,
  SYNC_STATES,
  EVOLUTION_PROPOSAL_KINDS,
  DRIFT_STRATEGIES,
  canonicalizeSkillContent,
  splitFrontmatterAndBody,
  computeSkillContentHashes,
  detectSecretMaterial,
  classifyAssetTopology,
  computeControlPlaneMerkle,
  computeControlPlaneDelta,
  diffSkillSections,
  reconcileBotSkillBinding,
  reconcileAllBotSkills,
  buildSyncPlan,
  verifyPlanHash,
  buildEvolutionProposal,
};
