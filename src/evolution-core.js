'use strict';

// Pure-function Bot Studio Evolution Kernel (T0/T1 metadata, 3-layer PII/secret
// leak scanner, AST command skeletonizer, Carbon 5-category features, temporal
// holdout counterfactual evaluator, managed persona block marker editor, and
// Day-1 starter scope selector). Strictly ZERO fs, ZERO network, ZERO global state.

const crypto = require('node:crypto');

const EVOLUTION_STAGES = Object.freeze({
  DRAFT: 'draft',
  VERIFIED: 'verified',
  MANAGED: 'managed',
  DRIFTED: 'drifted',
});

const HASH_KEY_RE = /(?:Hash|Sha256|CasRef)$/i;
const TIME_KEY_RE = /(?:At|Timestamp|Time|Ms)$/i;
const SAFE_PTR_KEYS = new Set([
  'sessionId', 'txId', 'turnIndex', 'lineRef', 'version', 'slug', 'ruleType',
  'id', 'botId', 'projectId', 'agentId', 'turnRange', 'canonicalHash',
  'frontmatterHash', 'bodyHash', 'merkleRoot', 'planHash', 'snippetHash',
]);
const HEX64_RE = /^[a-f0-9]{64}$/i;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const EPOCH_MS_MIN = 1577836800000; // 2020-01-01T00:00:00Z
const EPOCH_MS_MAX = 2524608000000; // 2050-01-01T00:00:00Z

const CN_PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const INTL_PHONE_RE = /(?<!\d)\+(?:[1-9]\d{0,2})[-.\s]?(?:\d[-.\s]?){6,12}\d(?!\d)/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,}|localhost)\b/gi;
const RFC2606_DOMAINS = new Set(['example.com', 'example.org', 'example.net', 'localhost', 'users.noreply.github.com']);
const SAFE_EMAIL_LOCALS = new Set(['foo', 'user']);

const REAL_USER_PATH_RE = /(?:\/(?:Users|home)\/([^/\s"'`<>]+)(?:\/|$)|[A-Za-z]:\\Users\\([^\\\s"'`<>]+)(?:\\|$))/g;
const SAFE_PATH_USERS = new Set(['user', 'admin', 'root', 'runner', '<user>', '[user]', 'username', '<username>']);

const URI_USERINFO_RE = /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@[^\s]+/gi;
const SENSITIVE_ASSIGN_RE = /\b(passw(?:or)?d|secret|token|api[_-]?key|authorization|cookie|bearer)\b\s*[:=]\s*['"]?([^\s'"`]{6,})/gi;
const STRONG_TOKEN_PREFIX_RE = /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16}|xox[bpas]-[0-9A-Za-z-]{10,})\b/g;
const PEM_RE = /-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----/g;

const MANAGED_START_RE = /<!--\s*\[BOT-FORGE:START(?:\s+([^\]]*))?\]\s*-->/g;
const MANAGED_END_RE = /<!--\s*\[BOT-FORGE:END\]\s*-->/g;

const SEARCH_EXIT1_CMDS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'diff', 'git-diff', 'cmp']);
const KNOWN_TOOLS = new Set([
  'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'python', 'python3', 'pytest', 'pip',
  'uv', 'git', 'cargo', 'rustc', 'go', 'swift', 'xcodebuild', 'rg', 'grep', 'diff',
  'find', 'ls', 'cat', 'head', 'tail', 'sed', 'awk', 'jq', 'docker', 'docker-compose',
  'sqlite3', 'tsc', 'eslint', 'prettier', 'vitest', 'playwright', 'jest', 'make', 'cmake',
  'bash', 'sh', 'zsh', 'curl', 'tar', 'mkdir', 'rm', 'cp', 'mv',
]);
const KNOWN_SUBCOMMANDS = new Set([
  'test', 'run', 'build', 'check', 'install', 'ci', 'init', 'status', 'diff', 'log',
  'show', 'add', 'commit', 'push', 'pull', 'fetch', 'checkout', 'switch', 'branch',
  'merge', 'rebase', 'worktree', 'exec', 'lint', 'typecheck', 'verify', 'fmt', 'clippy',
  'compose', 'up', 'down', 'ps', 'logs',
]);

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function nonNegInt(val, fallback = 0) {
  return Number.isSafeInteger(val) && val >= 0 ? val : fallback;
}

function shannonEntropy(str) {
  if (!str) return 0;
  const counts = new Map();
  for (let i = 0; i < str.length; i++) {
    counts.set(str[i], (counts.get(str[i]) || 0) + 1);
  }
  let h = 0;
  const len = str.length;
  for (const count of counts.values()) {
    const p = count / len;
    h -= p * Math.log2(p);
  }
  return h;
}

function isPlaceholderLiteral(val) {
  return /^(?:\[redacted\]|\[secret_redacted\]|\$\{[^}]+\}|<[^>]+>|\*+|null|none|undefined|changeme|example)$/i.test(val);
}

function isStandardIdentifierOrPath(token) {
  if (token.includes('/') || token.includes('\\')) return true;
  if (/^RRULE:[A-Z0-9_=;,-]+$/i.test(token)) return true; // RFC 5545 recurrence rule
  if (/^[0-9a-f]+$/i.test(token)) return true; // pure hex
  if (/^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+$/.test(token)) return true; // standard camelCase
  if (/^[a-zA-Z][a-zA-Z0-9]*(?:_[a-zA-Z0-9]+)+$/.test(token)) return true; // standard snake_case
  if (/^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(token)) return true; // standard kebab-case
  return false;
}

/**
 * 3-layer PII, real-user path, credential, and high-entropy secret scanner.
 */
function scanPayloadForLeaks(payload, options = {}) {
  const findings = [];
  const maxFindings = Number.isSafeInteger(options.maxFindings) ? options.maxFindings : 50;

  const pushFinding = (loc, kind, sample) => {
    if (findings.length >= maxFindings) return;
    const redactedSample = typeof sample === 'string'
      ? sample.slice(0, 6) + '***' + (sample.length > 10 ? sample.slice(-2) : '')
      : '[value]';
    findings.push({ path: loc, kind, sample: redactedSample });
  };

  const scanString = (str, loc, keyName) => {
    if (!str) return;

    // Layer 1: Schema field-level whitelist
    if (keyName && HASH_KEY_RE.test(keyName) && HEX64_RE.test(str.trim())) {
      return;
    }
    if (keyName && TIME_KEY_RE.test(keyName)) {
      const trimmed = str.trim();
      if (ISO_TS_RE.test(trimmed)) return;
      if (/^\d{13}$/.test(trimmed)) {
        const ms = Number(trimmed);
        if (ms >= EPOCH_MS_MIN && ms <= EPOCH_MS_MAX) return;
      }
    }

    const isSafePtrField = Boolean(
      keyName &&
      SAFE_PTR_KEYS.has(keyName) &&
      /^[A-Za-z0-9_.:/-]{1,128}$/.test(str) &&
      !str.includes('@')
    );

    // Layer 3a: PEM & low-entropy credentials
    if (PEM_RE.test(str)) pushFinding(loc, 'pem_private_key', 'PRIVATE KEY');
    if (URI_USERINFO_RE.test(str)) pushFinding(loc, 'uri_userinfo_credential', 'uri://user:pass@');

    let m;
    SENSITIVE_ASSIGN_RE.lastIndex = 0;
    while ((m = SENSITIVE_ASSIGN_RE.exec(str)) !== null) {
      if (!isPlaceholderLiteral(m[2])) {
        pushFinding(loc, 'low_entropy_credential', m[1]);
      }
    }

    // Layer 3b: Strong token prefixes
    STRONG_TOKEN_PREFIX_RE.lastIndex = 0;
    while ((m = STRONG_TOKEN_PREFIX_RE.exec(str)) !== null) {
      pushFinding(loc, 'token_prefix', m[0]);
    }

    // Layer 2: Real local user paths
    REAL_USER_PATH_RE.lastIndex = 0;
    while ((m = REAL_USER_PATH_RE.exec(str)) !== null) {
      const user = (m[1] || m[2] || '').toLowerCase();
      if (user && !SAFE_PATH_USERS.has(user)) {
        pushFinding(loc, 'real_user_path', m[0]);
      }
    }

    if (isSafePtrField) return;

    // Layer 2: Email (excluding RFC 2606 & placeholder locals)
    EMAIL_RE.lastIndex = 0;
    while ((m = EMAIL_RE.exec(str)) !== null) {
      const full = m[0].toLowerCase();
      const [local, domain] = full.split('@');
      if (
        SAFE_EMAIL_LOCALS.has(local) ||
        RFC2606_DOMAINS.has(domain) ||
        domain.endsWith('.example.com') ||
        domain.endsWith('.example.org') ||
        domain.endsWith('.example.net')
      ) {
        continue;
      }
      pushFinding(loc, 'email_pii', full);
    }

    // Layer 2: Phone numbers (excluding 13-digit epoch ms timestamps)
    CN_PHONE_RE.lastIndex = 0;
    while ((m = CN_PHONE_RE.exec(str)) !== null) {
      pushFinding(loc, 'phone_cn_pii', m[0]);
    }
    INTL_PHONE_RE.lastIndex = 0;
    while ((m = INTL_PHONE_RE.exec(str)) !== null) {
      const digits = m[0].replace(/\D/g, '');
      if (digits.length === 13) {
        const ms = Number(digits);
        if (ms >= EPOCH_MS_MIN && ms <= EPOCH_MS_MAX) continue;
      }
      pushFinding(loc, 'phone_intl_pii', m[0]);
    }

    // Layer 3c: Unknown high-entropy ASCII strings (24-128 chars, Shannon > 4.3)
    const tokens = str.split(/\s+/);
    for (const rawTok of tokens) {
      const tok = rawTok.replace(/^['"`(\[{]+|['"`)\]},;]+$/g, '');
      if (tok.length < 24 || tok.length > 128) continue;
      if (!/^[\x21-\x7e]+$/.test(tok)) continue;
      if (isStandardIdentifierOrPath(tok)) continue;
      if (isPlaceholderLiteral(tok)) continue;
      if (shannonEntropy(tok) > 4.3) {
        pushFinding(loc, 'high_entropy_secret', tok);
      }
    }
  };

  const walk = (node, loc, keyName) => {
    if (findings.length >= maxFindings || node === null || node === undefined) return;
    if (typeof node === 'number') {
      if (keyName && TIME_KEY_RE.test(keyName) && node >= EPOCH_MS_MIN && node <= EPOCH_MS_MAX) return;
      return;
    }
    if (typeof node === 'string') {
      scanString(node, loc, keyName);
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], `${loc}[${i}]`, keyName);
      }
      return;
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        const nextLoc = loc ? `${loc}.${k}` : k;
        if (k && TIME_KEY_RE.test(k) && typeof v === 'number' && v >= EPOCH_MS_MIN && v <= EPOCH_MS_MAX) {
          continue;
        }
        walk(v, nextLoc, k);
      }
    }
  };

  walk(payload, '', '');
  return { ok: findings.length === 0, findings };
}

/**
 * Derive current evolution stage from metadata and optional drift state.
 */
function deriveStage(meta = {}, driftState = null) {
  const driftStr = typeof driftState === 'string' ? driftState : (driftState?.syncTopology || driftState?.state || '');
  if (
    driftState === true ||
    driftState?.drifted === true ||
    driftStr === 'drifted' ||
    ['CONFLICT', 'UPSTREAM_AHEAD', 'LOCAL_AHEAD', 'BLOCKED_UNSAFE_UPSTREAM'].includes(driftStr)
  ) {
    return EVOLUTION_STAGES.DRIFTED;
  }
  if (
    meta?.managed === true ||
    meta?.stage === EVOLUTION_STAGES.MANAGED ||
    meta?.managedMode === 'manual' ||
    Boolean(meta?.txId || meta?.managedAt)
  ) {
    return EVOLUTION_STAGES.MANAGED;
  }
  if (
    meta?.stage === EVOLUTION_STAGES.VERIFIED ||
    meta?.holdout?.passed === true ||
    meta?.holdout?.status === 'passed'
  ) {
    return EVOLUTION_STAGES.VERIFIED;
  }
  return EVOLUTION_STAGES.DRAFT;
}

/**
 * Normalize evolution metadata into canonical T0/T1 schema with pointer-only evidenceRefs.
 */
function normalizeEvolutionMeta(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const tier = src.tier === 'T1' || src.qualityTier === 'T1-Semantic' ? 'T1' : 'T0';
  const qualityTier = tier === 'T1' ? 'T1-Semantic' : 'T0-Deterministic';
  const version = [0, 1, 2].includes(src.version) ? src.version : (tier === 'T1' ? 1 : 0);
  const managedMode = src.managedMode === 'manual' ? 'manual' : 'auto';
  const funnelIn = src.funnel && typeof src.funnel === 'object' ? src.funnel : {};
  const funnel = {
    rawSessions: nonNegInt(funnelIn.rawSessions, 0),
    l1Patterns: nonNegInt(funnelIn.l1Patterns, 0),
    l2Rules: nonNegInt(funnelIn.l2Rules, 0),
  };

  const evidenceRefs = (Array.isArray(src.evidenceRefs) ? src.evidenceRefs : [])
    .filter(ref => ref && typeof ref === 'object')
    .slice(0, 64)
    .map(ref => {
      const rawHash = typeof ref.snippetHash === 'string' ? ref.snippetHash.trim() : '';
      const snippetHash = HEX64_RE.test(rawHash)
        ? rawHash.toLowerCase()
        : sha256Hex(`${ref.sessionId || ''}:${ref.turnRange || ''}:${ref.lineRef || ''}`);
      return {
        sessionId: String(ref.sessionId || '').replace(/[\r\n]/g, '').slice(0, 80),
        agentId: String(ref.agentId || '').replace(/[\r\n]/g, '').slice(0, 40),
        turnRange: String(ref.turnRange || '0-0').replace(/[\r\n]/g, '').slice(0, 32),
        snippetHash,
        lineRef: String(ref.lineRef || 'L1').replace(/[\r\n]/g, '').slice(0, 32),
      };
    });

  const holdout = src.holdout && typeof src.holdout === 'object' ? { ...src.holdout } : null;
  const stage = Object.values(EVOLUTION_STAGES).includes(src.stage)
    ? deriveStage({ ...src, holdout, managedMode }, src.stage === EVOLUTION_STAGES.DRIFTED ? 'drifted' : null)
    : deriveStage({ ...src, holdout, managedMode }, null);

  return {
    stage,
    tier,
    version,
    funnel,
    evidenceRefs,
    holdout,
    managedMode,
    qualityTier,
    updatedAt: typeof src.updatedAt === 'string' && src.updatedAt ? src.updatedAt : new Date().toISOString(),
  };
}

/**
 * Format 3+1 status pill and 32px collapsible 3-second metric bar summary.
 */
function formatThreeSecondMetricBar(metaInput = {}) {
  const meta = normalizeEvolutionMeta(metaInput);
  const { stage, funnel, holdout, evidenceRefs } = meta;

  let pillLabel = '草案 · 本地';
  let tone = 'slate';
  let primaryCtaLabel = '深度精炼并体检';

  if (stage === EVOLUTION_STAGES.VERIFIED) {
    const pct = Number.isFinite(holdout?.coverageRate)
      ? Math.round(holdout.coverageRate * 100)
      : 100;
    pillLabel = `已验 · ${pct}%`;
    tone = 'emerald';
    primaryCtaLabel = '导入并纳管';
  } else if (stage === EVOLUTION_STAGES.MANAGED) {
    pillLabel = '已纳管';
    tone = 'navy';
    primaryCtaLabel = '查看 / 同步';
  } else if (stage === EVOLUTION_STAGES.DRIFTED) {
    pillLabel = '待对齐';
    tone = 'amber';
    primaryCtaLabel = '解决漂移';
  }

  let holdoutSummary = '未评测';
  if (holdout) {
    if (holdout.status === 'passed') {
      const liftStr = Number.isFinite(holdout.lift) ? `${holdout.lift.toFixed(1)}x` : '-';
      holdoutSummary = `命中 ${holdout.contrastHits}/${holdout.frictionCount} · 误伤 0% · Lift ${liftStr}`;
    } else if (holdout.status === 'insufficient_holdout') {
      holdoutSummary = '样本不足（仅草案预览）';
    } else {
      holdoutSummary = '未通过门禁';
    }
  }

  return {
    stage,
    pillLabel,
    tone,
    primaryCtaLabel,
    compactSummary: `漏斗 ${funnel.rawSessions} 会话 → ${funnel.l1Patterns} 证据 · Holdout ${holdoutSummary}`,
    mobileSummary: `${funnel.rawSessions} 会话 → ${funnel.l1Patterns} 证据 · ${holdout?.status === 'passed' ? 'FPR 0%' : holdoutSummary}`,
    expandedMetrics: {
      rawSessions: funnel.rawSessions,
      l1Patterns: funnel.l1Patterns,
      l2Rules: funnel.l2Rules,
      evidenceCount: evidenceRefs.length,
      holdout,
    },
  };
}

function splitCommandSegments(cmd) {
  return String(cmd || '')
    .split(/\s*(?:&&|\|\||;|\|)\s*/)
    .map(s => s.trim())
    .filter(Boolean);
}

/**
 * Constructive whitelist AST collapse for shell commands; strips all PII/secrets/literals.
 */
function skeletonizeCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return '<empty>';
  const segments = splitCommandSegments(cmd);
  const outSegments = [];

  for (const seg of segments.slice(0, 6)) {
    const tokens = seg.match(/(?:"[^"]*"|'[^']*'|\S+)/g) || [];
    const mapped = [];
    let idx = 0;

    // Collapse leading ENV=VAL assignments
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      const key = tokens[idx].split('=')[0];
      const safeEnv = /^(?:NODE_ENV|CI|TMPDIR|LANG|LC_ALL|FORCE_COLOR|NO_COLOR)$/i.test(key) ? key : '<ENV>';
      mapped.push(`${safeEnv}=<VAL>`);
      idx++;
    }

    if (idx < tokens.length) {
      const rawBin = tokens[idx].replace(/^['"]|['"]$/g, '');
      const baseBin = rawBin.includes('/') || rawBin.includes('\\')
        ? rawBin.split(/[\\/]/).pop().toLowerCase()
        : rawBin.toLowerCase();
      const exe = KNOWN_TOOLS.has(baseBin) ? baseBin : '<cmd>';
      mapped.push(exe);
      idx++;

      for (; idx < tokens.length && mapped.length < 10; idx++) {
        const tok = tokens[idx];
        if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))) {
          mapped.push('<STR>');
        } else if (/^--?[A-Za-z0-9][A-Za-z0-9_-]*$/.test(tok)) {
          mapped.push(tok);
        } else if (/^--[A-Za-z0-9][A-Za-z0-9_-]*=/.test(tok)) {
          mapped.push(`${tok.split('=')[0]}=<VAL>`);
        } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(tok)) {
          mapped.push('<URL>');
        } else if (tok.startsWith('/') || /^[A-Za-z]:\\/.test(tok)) {
          const extMatch = tok.match(/\.([a-z0-9]{1,8})$/i);
          mapped.push(extMatch ? `<ABS_PATH:${extMatch[1].toLowerCase()}>` : '<ABS_PATH>');
        } else if (tok.includes('/') || tok.includes('\\')) {
          const extMatch = tok.match(/\.([a-z0-9]{1,8})$/i);
          mapped.push(extMatch ? `<REL_PATH:${extMatch[1].toLowerCase()}>` : '<REL_PATH>');
        } else if (/^\d+(?:\.\d+)?$/.test(tok)) {
          mapped.push('<NUM>');
        } else if (KNOWN_SUBCOMMANDS.has(tok.toLowerCase())) {
          mapped.push(tok.toLowerCase());
        } else if (/^[A-Za-z0-9_-]+\.[a-z0-9]{1,6}$/i.test(tok)) {
          const ext = tok.split('.').pop().toLowerCase();
          mapped.push(`<FILE:${ext}>`);
        } else {
          mapped.push('<ARG>');
        }
      }
    }

    if (mapped.length) outSegments.push(mapped.join(' '));
  }

  return outSegments.join(' | ') || '<cmd>';
}

function getEpisodeSteps(ep) {
  if (!ep || typeof ep !== 'object') return [];
  if (Array.isArray(ep.steps)) return ep.steps;
  if (Array.isArray(ep.commands)) return ep.commands;
  if (Array.isArray(ep.events)) return ep.events;
  if (ep.cmd || ep.command || ep.skeleton) {
    return [{
      cmd: ep.cmd || ep.command,
      skeleton: ep.skeleton,
      exitCode: ep.exitCode,
      errorCode: ep.errorCode || ep.trapCode,
      kind: ep.kind,
    }];
  }
  return [];
}

function stepExeName(step) {
  const sk = step?.skeleton || skeletonizeCommand(step?.cmd || step?.command || '');
  const parts = sk.split(/\s+/);
  for (const p of parts) {
    if (!p.includes('=') && p !== '|') return p;
  }
  return '<cmd>';
}

function isSearchExit1(step) {
  return step?.exitCode === 1 && SEARCH_EXIT1_CMDS.has(stepExeName(step));
}

function isTestCommand(step) {
  const sk = step?.skeleton || skeletonizeCommand(step?.cmd || step?.command || '');
  return /\b(?:test|pytest|vitest|playwright|jest)\b/.test(sk);
}

/**
 * Partition episodes into { friction, smooth, ambiguous } filtering out
 * normal rg/grep/diff exit=1 and normal TDD red-green cycles.
 */
function partitionEpisodes(episodes = []) {
  const list = Array.isArray(episodes) ? episodes : [];
  const friction = [];
  const smooth = [];
  const ambiguous = [];

  for (const ep of list) {
    if (!ep || typeof ep !== 'object') continue;
    const steps = getEpisodeSteps(ep);
    const nonSearchFailures = steps.filter(s => Number.isFinite(s?.exitCode) && s.exitCode !== 0 && !isSearchExit1(s));

    // Check normal TDD red-green cycle: at most 1 test failure followed by a passing test step
    let isNormalTdd = false;
    if (nonSearchFailures.length === 1 && isTestCommand(nonSearchFailures[0])) {
      const failIdx = steps.indexOf(nonSearchFailures[0]);
      const laterTestPass = steps.slice(failIdx + 1).some(s => isTestCommand(s) && s?.exitCode === 0);
      if (laterTestPass && !ep.userRollback && !ep.reverted) {
        isNormalTdd = true;
      }
    }

    // Check same-origin retry loop (>= 2 failures of same skeleton)
    const failCounts = new Map();
    for (const s of nonSearchFailures) {
      const sk = s.skeleton || skeletonizeCommand(s.cmd || s.command || '');
      failCounts.set(sk, (failCounts.get(sk) || 0) + 1);
    }
    const hasRetryLoop = [...failCounts.values()].some(c => c >= 2) || (Number(ep.retryCount) || 0) >= 2;

    const hasBoundaryTrap = Boolean(
      ep.trapCode ||
      (!isNormalTdd && nonSearchFailures.some(s => Boolean(s.errorCode || s.trapCode || s.exitCode > 1)))
    );
    const hasUserRollback = Boolean(ep.userRollback || ep.reverted || ep.userCorrection);

    if (hasRetryLoop || hasBoundaryTrap || hasUserRollback || ep.outcome === 'friction') {
      friction.push(ep);
    } else if (
      isNormalTdd ||
      ep.outcome === 'smooth' ||
      ep.outcome === 'success' ||
      (steps.length > 0 && nonSearchFailures.length === 0 && steps.every(s => s.exitCode === 0 || isSearchExit1(s) || s.exitCode === undefined))
    ) {
      // Distinguish completely empty/unknown steps from actually smooth runs
      const hasVerifiedSuccess = isNormalTdd || ep.outcome === 'smooth' || ep.outcome === 'success' ||
        steps.some(s => s.exitCode === 0 || isSearchExit1(s));
      if (hasVerifiedSuccess) smooth.push(ep);
      else ambiguous.push(ep);
    } else {
      ambiguous.push(ep);
    }
  }

  return { friction, smooth, ambiguous };
}

/**
 * Extract Carbon's 5 zero-PII structured feature categories from episodes & repoContext.
 */
function extractStructuredFeatures(episodes = [], repoContext = {}) {
  const deltaMap = new Map();
  const thrashMap = new Map();
  const discoveryMap = new Map();
  const trapMap = new Map();

  for (const ep of Array.isArray(episodes) ? episodes : []) {
    if (!ep || typeof ep !== 'object') continue;
    const steps = getEpisodeSteps(ep);
    let searchStreak = [];

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const sk = s.skeleton || skeletonizeCommand(s.cmd || s.command || '');
      const exe = stepExeName(s);
      const exitCode = Number.isFinite(s.exitCode) ? s.exitCode : null;

      // 1) Action-Delta pairs across consecutive failed -> next steps
      if (i > 0) {
        const prev = steps[i - 1];
        const prevSk = prev.skeleton || skeletonizeCommand(prev.cmd || prev.command || '');
        const prevExit = Number.isFinite(prev.exitCode) ? prev.exitCode : null;
        if (prevExit !== null && prevExit !== 0 && !isSearchExit1(prev)) {
          const deltaKey = `${prevSk}=>${sk}:${prevExit}->${exitCode}`;
          const rec = deltaMap.get(deltaKey) || {
            fromSkeleton: prevSk,
            toSkeleton: sk,
            exitCodeFrom: prevExit,
            exitCodeTo: exitCode,
            count: 0,
          };
          rec.count++;
          deltaMap.set(deltaKey, rec);
        }
      }

      // 3) Compiler / test thrash signatures
      if (exitCode !== null && exitCode !== 0 && !isSearchExit1(s)) {
        const thrashKey = `${sk}:${s.errorCategory || s.errorCode || 'nonzero'}`;
        const rec = thrashMap.get(thrashKey) || {
          skeleton: sk,
          errorCategory: String(s.errorCategory || s.errorCode || 'nonzero').slice(0, 40),
          repeatCount: 0,
        };
        rec.repeatCount++;
        thrashMap.set(thrashKey, rec);
      }

      // 4) Redundant discovery chains (>= 3 read-only search/list steps in a row)
      if (['rg', 'grep', 'find', 'ls', 'cat', 'head'].includes(exe)) {
        searchStreak.push(sk);
      } else {
        if (searchStreak.length >= 3) {
          const chainKey = searchStreak.slice(0, 4).join(' -> ');
          const rec = discoveryMap.get(chainKey) || { chainSkeleton: chainKey, length: searchStreak.length, count: 0 };
          rec.count++;
          discoveryMap.set(chainKey, rec);
        }
        searchStreak = [];
      }

      // 5) Boundary trap signatures
      const trap = s.trapCode || s.errorCode || ep.trapCode;
      if (trap && !isSearchExit1(s)) {
        const safeTrap = String(trap).replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 48);
        const trapKey = `${sk}:${safeTrap}`;
        const rec = trapMap.get(trapKey) || { skeleton: sk, trapCode: safeTrap, count: 0 };
        rec.count++;
        trapMap.set(trapKey, rec);
      }
    }

    if (searchStreak.length >= 3) {
      const chainKey = searchStreak.slice(0, 4).join(' -> ');
      const rec = discoveryMap.get(chainKey) || { chainSkeleton: chainKey, length: searchStreak.length, count: 0 };
      rec.count++;
      discoveryMap.set(chainKey, rec);
    }
  }

  const ctx = repoContext && typeof repoContext === 'object' ? repoContext : {};
  const repoEnvProfile = {
    manifests: (Array.isArray(ctx.manifests) ? ctx.manifests : []).map(m => String(m).slice(0, 48)).slice(0, 10),
    languages: (Array.isArray(ctx.languages) ? ctx.languages : []).map(l => String(l).slice(0, 32)).slice(0, 8),
    packageManager: typeof ctx.packageManager === 'string' ? ctx.packageManager.slice(0, 32) : '',
    testFrameworks: (Array.isArray(ctx.testFrameworks) ? ctx.testFrameworks : []).map(t => String(t).slice(0, 32)).slice(0, 6),
    hasGit: Boolean(ctx.hasGit),
    runtime: typeof ctx.runtime === 'string' ? ctx.runtime.slice(0, 32) : '',
  };

  return {
    actionDeltaPairs: [...deltaMap.values()].sort((a, b) => b.count - a.count).slice(0, 20),
    repoEnvProfile,
    compilerThrashSignatures: [...thrashMap.values()].filter(t => t.repeatCount >= 2).sort((a, b) => b.repeatCount - a.repeatCount).slice(0, 15),
    redundantDiscoveryChains: [...discoveryMap.values()].sort((a, b) => b.count - a.count).slice(0, 10),
    boundaryTrapSignatures: [...trapMap.values()].sort((a, b) => b.count - a.count).slice(0, 15),
  };
}

function sessionTimeMs(session) {
  if (!session || typeof session !== 'object') return 0;
  for (const val of [session.updatedAtMs, session.createdAtMs, session.timestampMs]) {
    if (Number.isFinite(val) && val > 0) return val;
  }
  for (const str of [session.updatedAt, session.createdAt, session.when]) {
    if (typeof str === 'string' && str) {
      const ms = Date.parse(str);
      if (Number.isFinite(ms) && ms > 0) return ms;
    }
  }
  return 0;
}

/**
 * Chronologically split sessions into train / holdout sets.
 */
function splitTemporalHoldout(sessions = [], ratio = 0.2) {
  const list = Array.isArray(sessions) ? [...sessions] : [];
  list.sort((a, b) => sessionTimeMs(a) - sessionTimeMs(b));
  if (list.length < 5) {
    return { trainSessions: list, holdoutSessions: [], sufficient: false };
  }
  const r = Math.min(0.5, Math.max(0.05, Number(ratio) || 0.2));
  const holdoutCount = Math.min(list.length - 1, Math.max(1, Math.round(list.length * r)));
  const splitIdx = list.length - holdoutCount;
  return {
    trainSessions: list.slice(0, splitIdx),
    holdoutSessions: list.slice(splitIdx),
    sufficient: true,
  };
}

function matchClause(matcher, target) {
  if (!matcher || !target) return false;
  if (typeof matcher === 'function') return Boolean(matcher(target));
  if (Array.isArray(matcher)) return matcher.some(item => matchClause(item, target));

  const targetText = typeof target === 'string'
    ? target
    : [
      target.skeleton,
      target.cmd,
      target.command,
      target.trapCode,
      target.errorCode,
      target.kind,
      target.tag,
      target.context,
      ...(Array.isArray(target.tags) ? target.tags : []),
      ...(Array.isArray(target.manifests) ? target.manifests : []),
      ...getEpisodeSteps(target).map(s => `${s.skeleton || skeletonizeCommand(s.cmd || '')} ${s.trapCode || s.errorCode || ''}`),
    ].filter(Boolean).join(' ');

  if (matcher instanceof RegExp) return matcher.test(targetText);
  if (typeof matcher === 'string') {
    const clean = matcher.trim();
    if (!clean) return false;
    if (clean === '*' || clean === '.*') return true;
    return targetText.toLowerCase().includes(clean.toLowerCase());
  }
  if (typeof matcher === 'object') {
    if (matcher.trapCode && String(target.trapCode || target.errorCode || '') !== String(matcher.trapCode)) {
      return false;
    }
    if (matcher.skeleton && !targetText.toLowerCase().includes(String(matcher.skeleton).toLowerCase())) {
      return false;
    }
    if (matcher.pattern) {
      const re = matcher.pattern instanceof RegExp ? matcher.pattern : new RegExp(String(matcher.pattern), 'i');
      if (!re.test(targetText)) return false;
    }
    return Boolean(matcher.trapCode || matcher.skeleton || matcher.pattern);
  }
  return false;
}

/**
 * 3-second pure-Node counterfactual holdout evaluation enforcing 4 hard inequalities
 * plus small-sample protection.
 */
function evaluateHoldoutContract(candidateContract = {}, holdoutEpisodes = [], options = {}) {
  const partitioned = Array.isArray(holdoutEpisodes)
    ? partitionEpisodes(holdoutEpisodes)
    : (holdoutEpisodes && typeof holdoutEpisodes === 'object'
      ? { friction: holdoutEpisodes.friction || [], smooth: holdoutEpisodes.smooth || [] }
      : { friction: [], smooth: [] });

  const friction = partitioned.friction || [];
  const smooth = partitioned.smooth || [];

  if (friction.length < 3 || smooth.length < 10) {
    return {
      passed: false,
      status: 'insufficient_holdout',
      frictionCount: friction.length,
      smoothCount: smooth.length,
      contrastHits: 0,
      minContrastHits: Math.max(2, Math.ceil(friction.length * 0.15)),
      coverageRate: 0,
      recoveryFalseHits: 0,
      smoothFalsePositives: 0,
      fpr: 0,
      pSmoothAct: 0,
      fricActivations: 0,
      smoothActivations: 0,
      lift: 0,
      skillTokens: Number.isFinite(candidateContract?.skillTokens) ? candidateContract.skillTokens : 0,
      peakTokenRatio: 0,
      amortizedTokens: 0,
      checks: { contrastPassed: false, fprPassed: false, specificityPassed: false, tokenPassed: false },
      reasons: ['insufficient_holdout'],
    };
  }

  const activationTrigger = candidateContract?.activationTrigger;
  const guardSignature = candidateContract?.guardSignature;

  let contrastHits = 0;
  let recoveryFalseHits = 0;
  let fricActivations = 0;

  for (const ep of friction) {
    const preContext = ep.preContext ?? ep;
    const failedAttempt = ep.failedAttempt ?? getEpisodeSteps(ep).find(s => s.exitCode !== 0 && !isSearchExit1(s)) ?? ep;
    const recoveryAttempt = ep.recoveryAttempt ?? getEpisodeSteps(ep).find(s => s.exitCode === 0) ?? null;

    const act = matchClause(activationTrigger, preContext);
    if (act) fricActivations++;
    const hitFail = matchClause(guardSignature, failedAttempt);
    const hitRec = recoveryAttempt ? matchClause(guardSignature, recoveryAttempt) : false;

    if (hitRec) recoveryFalseHits++;
    if (act && hitFail && !hitRec) contrastHits++;
  }

  // Broad rules that hit any recoveryAttempt have counterfactual contrast coverage zeroed.
  if (recoveryFalseHits > 0) {
    contrastHits = 0;
  }

  const minContrastHits = Math.max(2, Math.ceil(friction.length * 0.15));
  const coverageRate = friction.length > 0 ? contrastHits / friction.length : 0;
  const contrastPassed = contrastHits >= minContrastHits;

  let smoothActivations = 0;
  let smoothFalsePositives = 0;
  for (const ep of smooth) {
    const preContext = ep.preContext ?? ep;
    const attempt = ep.attempt ?? ep.failedAttempt ?? ep;
    const act = matchClause(activationTrigger, preContext);
    if (act) smoothActivations++;
    if (act && matchClause(guardSignature, attempt)) smoothFalsePositives++;
  }

  const fpr = smoothFalsePositives / smooth.length;
  const fprPassed = smoothFalsePositives === 0;

  const pSmoothAct = smoothActivations / smooth.length;
  const pFricLaplace = (fricActivations + 1) / (friction.length + 2);
  const pSmoothLaplace = (smoothActivations + 1) / (smooth.length + 2);
  const lift = pFricLaplace / pSmoothLaplace;
  const specificityPassed = pSmoothAct <= 0.25 && lift >= 1.8;

  const contentLen = typeof candidateContract?.content === 'string' ? candidateContract.content.length : 0;
  const skillTokens = Number.isFinite(candidateContract?.skillTokens)
    ? candidateContract.skillTokens
    : Math.ceil(contentLen / 4);
  const baselineTokens = Number.isFinite(options?.episodeBaselineTokens)
    ? options.episodeBaselineTokens
    : (Number.isFinite(candidateContract?.baselineTokens) ? candidateContract.baselineTokens : 12000);
  const peakTokenRatio = baselineTokens > 0 ? skillTokens / baselineTokens : 1;
  const pAllAct = (fricActivations + smoothActivations) / (friction.length + smooth.length);
  const amortizedTokens = pAllAct * skillTokens;
  const tokenPassed = skillTokens < 1500 && peakTokenRatio < 0.15 && amortizedTokens <= 250;

  const reasons = [];
  if (!contrastPassed) reasons.push(recoveryFalseHits > 0 ? 'broad_rule_hit_recovery' : 'low_contrast_coverage');
  if (!fprPassed) reasons.push('smooth_false_positive');
  if (!specificityPassed) reasons.push(pSmoothAct > 0.25 ? 'excessive_smooth_trigger' : 'low_lift');
  if (!tokenPassed) reasons.push('token_budget_exceeded');

  const passed = contrastPassed && fprPassed && specificityPassed && tokenPassed;
  return {
    passed,
    status: passed ? 'passed' : 'failed',
    frictionCount: friction.length,
    smoothCount: smooth.length,
    contrastHits,
    minContrastHits,
    coverageRate,
    recoveryFalseHits,
    smoothFalsePositives,
    fpr,
    pSmoothAct,
    fricActivations,
    smoothActivations,
    lift,
    skillTokens,
    peakTokenRatio,
    amortizedTokens,
    checks: { contrastPassed, fprPassed, specificityPassed, tokenPassed },
    reasons,
  };
}

/**
 * Parse managed persona block bounded by [BOT-FORGE:START] ... [BOT-FORGE:END].
 */
function parseManagedPersonaBlock(personaText = '') {
  const text = typeof personaText === 'string' ? personaText : String(personaText ?? '');
  const starts = [];
  const ends = [];

  MANAGED_START_RE.lastIndex = 0;
  let m;
  while ((m = MANAGED_START_RE.exec(text)) !== null) {
    starts.push({ index: m.index, endIndex: m.index + m[0].length, attrs: m[1] || '' });
  }
  MANAGED_END_RE.lastIndex = 0;
  while ((m = MANAGED_END_RE.exec(text)) !== null) {
    ends.push({ index: m.index, endIndex: m.index + m[0].length });
  }

  if (starts.length !== ends.length || starts.length > 1) {
    return { ok: false, code: 'ERR_MANAGED_MARKER_CORRUPTED', corrupted: true, hasBlock: false };
  }
  if (starts.length === 0) {
    return { ok: true, hasBlock: false, prefix: text, managedContent: '', suffix: '', managedHash: null, txId: null };
  }

  const s = starts[0];
  const e = ends[0];
  if (s.endIndex > e.index) {
    return { ok: false, code: 'ERR_MANAGED_MARKER_CORRUPTED', corrupted: true, hasBlock: false };
  }

  const hashMatch = s.attrs.match(/\bhash="([^"]+)"/);
  const txMatch = s.attrs.match(/\btx="([^"]+)"/);
  const rawInner = text.slice(s.endIndex, e.index);
  const managedContent = rawInner.replace(/^\r?\n/, '').replace(/\r?\n$/, '');

  return {
    ok: true,
    hasBlock: true,
    prefix: text.slice(0, s.index),
    managedContent,
    suffix: text.slice(e.endIndex),
    managedHash: hashMatch ? hashMatch[1] : sha256Hex(managedContent),
    txId: txMatch ? txMatch[1] : null,
  };
}

/**
 * Safely replace (or append) the managed persona block while preserving all user-edited regions.
 */
function replaceManagedPersonaBlock(personaText = '', { expectedManagedHash, newContent = '', txId = '' } = {}) {
  const parsed = parseManagedPersonaBlock(personaText);
  if (!parsed.ok) {
    return { ok: false, code: parsed.code, error: '受管人设标记异常，已拒绝写入' };
  }
  if (
    parsed.hasBlock &&
    expectedManagedHash !== undefined &&
    expectedManagedHash !== null &&
    parsed.managedHash !== expectedManagedHash
  ) {
    return { ok: false, code: 'ERR_MANAGED_HASH_MISMATCH', error: '受管人设区已被修改，哈希校验不匹配' };
  }

  const cleanContent = String(newContent ?? '').replace(/\r\n/g, '\n').trim();
  const newHash = sha256Hex(cleanContent);
  const safeTxId = String(txId || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 96);
  const block = `<!-- [BOT-FORGE:START hash="${newHash}" tx="${safeTxId}"] -->\n${cleanContent}\n<!-- [BOT-FORGE:END] -->`;

  let nextPersona;
  if (parsed.hasBlock) {
    nextPersona = parsed.prefix + block + parsed.suffix;
  } else {
    const base = String(personaText ?? '').replace(/\r\n/g, '\n');
    nextPersona = base ? `${base.replace(/\n+$/, '')}\n\n${block}\n` : `${block}\n`;
  }

  return {
    ok: true,
    persona: nextPersona,
    managedHash: newHash,
    txId: safeTxId,
  };
}

/**
 * Day-1 smart pre-selection: pick Top 2 most active Agents + Top 5 Projects within recent 14 days.
 */
function pickStarterScope(discoverySummary = {}, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const windowDays = Number.isFinite(options.windowDays) && options.windowDays > 0 ? options.windowDays : 14;
  const cutoffMs = nowMs - windowDays * 86400 * 1000;

  const projects = Array.isArray(discoverySummary?.projects) ? discoverySummary.projects : [];
  const analyticsMap = discoverySummary?.agentAnalytics && typeof discoverySummary.agentAnalytics === 'object'
    ? discoverySummary.agentAnalytics
    : {};
  const agentsList = Array.isArray(discoverySummary?.agents)
    ? discoverySummary.agents
    : (Array.isArray(discoverySummary?.agentCapabilities?.agents) ? discoverySummary.agentCapabilities.agents : []);
  const coverage = Array.isArray(discoverySummary?.agentCoverage) ? discoverySummary.agentCoverage : [];

  const agentScores = new Map();
  const addAgentScore = (rt, score) => {
    const key = String(rt || '').trim().toLowerCase();
    if (!key || key === 'shared') return;
    agentScores.set(key, (agentScores.get(key) || 0) + (Number(score) || 0));
  };

  for (const [rt, data] of Object.entries(analyticsMap)) {
    if (!data || typeof data !== 'object') continue;
    const recent = Number(data.recent14d ?? data.recentSessions ?? data.composition?.main ?? data.totalSessions) || 0;
    addAgentScore(data.runtime || rt, recent);
  }
  for (const cov of coverage) {
    if (!cov || typeof cov !== 'object') continue;
    addAgentScore(cov.runtime || cov.name, Number(cov.recent14d ?? cov.sessions ?? cov.total) || 0);
  }
  for (const ag of agentsList) {
    if (!ag || ag.isSharedPool) continue;
    addAgentScore(ag.runtime, Number(ag.recent14d ?? ag.sessionCount ?? ag.counts?.skills) || 1);
  }
  for (const p of projects) {
    if (!p || typeof p !== 'object') continue;
    const isRecent = Number(p.latestMs || p.metrics?.lastActiveAt || 0) >= cutoffMs;
    const weight = isRecent ? 2 : 0.25;
    for (const ag of p.metrics?.activeAgents || []) {
      addAgentScore(ag?.runtime || ag?.name, (Number(ag?.sessions) || 1) * weight);
    }
  }

  const agentIds = [...agentScores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 2)
    .map(([id]) => id);

  const projectScores = [];
  for (const p of projects) {
    if (!p || !p.id || p.tier === '不建议单独导入') continue;
    const latestMs = Number(p.latestMs ?? p.metrics?.lastActiveAt ?? 0) || 0;
    const inWindow = latestMs >= cutoffMs;
    const main = Number(p.main ?? p.metrics?.mainSessions ?? 0) || 0;
    const recent = Number(p.recent ?? p.metrics?.recentSessionsCount ?? 0) || 0;
    const sessionTotal = Number(p.sessionTotal ?? p.metrics?.sessionCount ?? 0) || 0;
    const score = (inWindow ? 1000 : 0) + recent * 20 + main * 10 + sessionTotal;
    projectScores.push({ id: p.id, score, latestMs });
  }
  projectScores.sort((a, b) => b.score - a.score || b.latestMs - a.latestMs || String(a.id).localeCompare(String(b.id)));
  const projectIds = projectScores.slice(0, 5).map(item => item.id);

  return {
    projectIds,
    agentIds,
    windowDays,
    cutoffMs,
    summary: `已自动预选近 ${windowDays} 天最活跃 ${agentIds.length} 个 Agent 与 ${projectIds.length} 个工程`,
  };
}

module.exports = {
  EVOLUTION_STAGES,
  normalizeEvolutionMeta,
  deriveStage,
  formatThreeSecondMetricBar,
  scanPayloadForLeaks,
  skeletonizeCommand,
  extractStructuredFeatures,
  partitionEpisodes,
  splitTemporalHoldout,
  evaluateHoldoutContract,
  parseManagedPersonaBlock,
  replaceManagedPersonaBlock,
  pickStarterScope,
};
