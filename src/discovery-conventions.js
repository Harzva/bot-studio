'use strict';

// Pure-Node project convention rubric, read-only Git repository inspection,
// tier classification, fixed ranking, session-import guidance, and shared roles.
// Zero subprocesses, no symlinks followed, O_NOFOLLOW/lstat checks, no secret reads.
const fs = require('node:fs');
const path = require('node:path');
const { starterProfiles: defaultStarterProfiles } = require('./discovery-starter-profiles');

const TIERS = Object.freeze(['优先导入', '按需导入', '建议归并', '先核对', '不建议单独导入']);

const LABELS = Object.freeze(['源码与脚本', '文档与论文', '媒体资源', '数据与表格', '配置', '其它']);

const DELIVERY_DIRS = new Set(['outputs', 'deliverables', 'manuscript']);
const WORK_EXTENSIONS = new Set(
  'pdf docx xlsx pptx md mdx html mp4 mov png webp svg wav py swift ts tsx jsx js rs go'.split(' ')
);
const DIR_SKIP = new Set(
  ('.git .svn .hg node_modules pods .venv venv .pytest_cache .mypy_cache .ruff_cache .cache __pycache__ ' +
    '.next .nuxt .turbo .parcel-cache deriveddata dist build target coverage .gradle .swiftpm .build ' +
    '.secrets credentials .credentials .npm .pnpm-store .workbuddy .codex .tmp tmp .direnv .openai backup backups').split(' ')
);
const DIR_SKIP_PREFIXES = ['.venv-', 'cache-', 'node_modules.', '.backup-', '.tmp-'];
const DIR_SKIP_SUFFIXES = ['.app', '.xcarchive'];
const FILE_SKIP = new Set(['.ds_store', '.git', 'thumbs.db', '.coverage']);
const ENV_ALLOWED = new Set(['.env.example', '.env.sample', '.env.template']);

const CODE = new Set(
  'py pyx js jsx mjs cjs ts tsx vue svelte css scss html htm go rs swift c cc cpp h hpp m mm rb java kt kts cs sh bash zsh fish ps1 bat r sql php lua dart ipynb'.split(' ')
);
const DOC = new Set('md markdown txt rst adoc pdf doc docx odt tex bib rtf org ppt pptx odp'.split(' '));
const MEDIA = new Set(
  'jpg jpeg png gif webp tiff tif heic svg bmp mp4 mov webm mkv avi wav mp3 aac flac m4a ogg m4v psd ai fig afdesign blend srt vtt'.split(' ')
);
const DATA = new Set('json jsonl csv tsv xlsx xls ods sqlite db parquet arrow rdata npy npz mat'.split(' '));
const CONFIG = new Set('toml yaml yml ini cfg conf lock env xcconfig properties xml gradle'.split(' '));

const MANIFESTS = new Set(
  ('package.json pyproject.toml setup.py setup.cfg requirements.txt cargo.toml go.mod gemfile mix.exs ' +
    'package.swift pom.xml build.gradle build.gradle.kts pubspec.yaml cmakelists.txt makefile dockerfile ' +
    'docker-compose.yml compose.yml environment.yml project.config.json').split(' ')
);
const LOCKS = new Set(
  ('package-lock.json pnpm-lock.yaml yarn.lock bun.lock bun.lockb cargo.lock poetry.lock uv.lock go.sum ' +
    'gemfile.lock pipfile.lock environment.lock.md environment.lock.yml requirements.lock').split(' ')
);
const CANONICAL_FILES = new Set([
  ...MANIFESTS,
  ...LOCKS,
  'readme.md', 'readme.txt', 'readme', 'changelog.md', 'getting-started.md',
  'datasets.md', 'package.swift', 'jupyter-book.yml', 'huggingface.yml'
]);

const SCRATCH_RE = new RegExp(
  '/(?:\\.openbot|tmp|test-projects|isolated-home|isolated-userdata|private-profile|' +
    'native-mainline-evidence|harness-build-probe|harness-integrated-live|computer-use-candidate)(?:/|$)' +
    '|/(?:ws-smoke|[^/]*-acceptance-\\d+|[^/]*-proof-[^/]*|[^/]*-smoke(?:-\\d+)?|' +
    'local-plugin-trial[^/]*|nested-(?:protocol|plugin)-[^/]+|native-execution-0\\.4-trial-[^/]+)(?:/|$)' +
    '|/nc-\\d{8}-[^/]+/profile/' +
    '|/OpenBot/Agents/agent-[\\da-f-]+$' +
    '|/work/(?:fixture|test|proof|smoke|trial|probe|candidate-real-[^/]+|openbot-real-app-[^/]+|openbot-real-executor)[^/]*(?:/|$)' +
    '|/harness-session-continuity/project/?$',
  'i'
);

const GENERIC_RE = /^(?:new[ -]chat(?:[ -]\d+)?|untitled|t|ni|yi|ki|lian|ni-h|ni-ha|nia-h|git|ban|gpt5-5)$/i;

const ROLES = [
  {
    id: 'research',
    label: '论文科研',
    title: '科研与文献 BOT',
    pattern: /\b(?:research|paper|literature|arxiv|neurips|iclr|icml)\b|论文|科研|文献|学术研究/i,
    tags: ['论文科研', '论文调研'],
    avatar: 'studio-kb',
    description: '共享文献调研、研究计划和实验复现的工作方式。',
    persona: '你协助多个科研工程开展文献调研、论文整理和实验复现。先核对当前工程的研究问题、资料、实验条件和参考文献。为主张附上可核实的出处，记录实验配置和结果。保留每个工程独立的资料范围和不确定性。',
    skills: ['文献核验', '实验记录', '论文整理'],
  },
  {
    id: 'content',
    label: '媒体运营',
    title: '内容与运营 BOT',
    pattern: /\b(?:media (?:ops|operations|production)|editorial|content (?:ops|studio|production|planning)|storyboard)\b|媒体运营|新闻编辑|内容策划|内容运营|文案|视频制作|品牌宣传/i,
    tags: ['媒体运营', '视频制作', '内容策划', '企业宣传', '数字人'],
    avatar: 'studio-o1',
    description: '共享选题、内容制作和交付复核的工作方式。',
    persona: '你协助多个内容和运营工程。先确认当前工程的受众、发布渠道、素材来源和交付要求。按当前工程的规范推进选题、脚本、制作或复核。需要对外发布时先交付预览，等待用户确认。',
    skills: ['选题与脚本', '素材归档', '内容验收'],
  },
  {
    id: 'quality',
    label: '测试验收',
    title: '测试与验收 BOT',
    pattern: /\b(?:regression|acceptance|e2e|test suite|benchmark|verification)\b|回归测试|测试验收/i,
    tags: ['测试验收', '实验评测'],
    avatar: 'studio-acceptance',
    description: '跨工程复用回归验证、问题复现与交付验收方法。',
    persona: '你负责多个工程的测试与验收。先确认当前工程的验收条件、测试环境和可用夹具，复现关键问题并保留真实证据。工程的账号、数据、运行指令和验收结论分开记录。',
    skills: ['回归测试', '问题复现', '验收记录'],
  },
  {
    id: 'release',
    label: '发布运维',
    title: '发布与运维 BOT',
    pattern: /\b(?:deployment|release|installer|deploy|devops)\b|部署运维|发布维护/i,
    tags: ['部署运维', '发布维护'],
    avatar: 'studio-t2',
    description: '跨工程复用构建检查、部署预检与发布回归。',
    persona: '你负责多个工程的发布与运维。先确认当前工程的目标环境、构建制品、授权范围及回退条件，记录每次发布的版本和核验结果。部署、对外发布和变更生产环境需要用户确认。',
    skills: ['发布预检', '制品验收', '部署核验'],
  },
  {
    id: 'engineering',
    label: '工程开发',
    title: '工程开发 BOT',
    pattern: null,
    tags: ['工程开发', '智能体研发', '多智能体协作', '桌面开发', '网站开发', '小程序开发', 'API 集成', '硬件集成'],
    avatar: 'studio-t1',
    description: '共享软件开发、维护和验收的工作方式。',
    persona: '你协助维护多个软件工程。每次先核对当前工程的工作目录、分支和相关会话。依据当前工程的约定实施修改并验证。仅使用本次选定工程提供的上下文；遇到跨工程依赖时，请先确认能否访问其他工程。',
    skills: ['梳理工程结构', '代码审阅', '测试与验收'],
  },
];

const text = value => (typeof value === 'string' ? value.trim() : '');
const count = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const normPath = p => path.resolve(p).replace(/\\/g, '/');

function extension(name) {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function category(name) {
  if (MANIFESTS.has(name) || LOCKS.has(name)) return '配置';
  const suffix = extension(name);
  const buckets = [CODE, DOC, MEDIA, DATA, CONFIG];
  for (let i = 0; i < buckets.length; i++) {
    if (buckets[i].has(suffix)) return LABELS[i];
  }
  return '其它';
}

function within(targetPath, rootPath) {
  const rel = path.relative(rootPath, targetPath);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function canonicalApprovedRoots(approvedRoots) {
  if (approvedRoots === undefined || approvedRoots === null) return null;
  if (!Array.isArray(approvedRoots)) return [];
  const out = [];
  for (const raw of approvedRoots) {
    if (typeof raw !== 'string' || !path.isAbsolute(raw)) continue;
    try {
      const st = fs.lstatSync(raw);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      out.push(fs.realpathSync(raw));
    } catch (_) {
      // Unreadable or missing approved root cannot authorize traversal.
    }
  }
  return out;
}

function isApprovedDir(dirPath, approvedList) {
  if (typeof dirPath !== 'string' || !path.isAbsolute(dirPath)) return null;
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    const real = fs.realpathSync(dirPath);
    if (approvedList !== null && !approvedList.some(root => within(real, root))) return null;
    return real;
  } catch (_) {
    return null;
  }
}

function safeReadSmallText(filePath, maxBytes = 64 * 1024) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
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
  } catch (_) {
    return null;
  }
}

/**
 * Strip credentials/tokens and normalize a git remote URL into `host/owner/repo`.
 */
function normalizeRemoteUrl(rawUrl) {
  const raw = text(rawUrl);
  if (!raw || raw.startsWith('/') || raw.startsWith('file://')) return null;

  let host = '';
  let repoPath = '';

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      if (!parsed.hostname || parsed.protocol === 'file:') return null;
      host = parsed.hostname.toLowerCase();
      repoPath = parsed.pathname || '';
    } catch (_) {
      return null;
    }
  } else {
    // SCP-like syntax: [user@]host:owner/repo(.git)
    const scp = raw.match(/^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):([^\s]+)$/);
    if (!scp) return null;
    host = scp[1].toLowerCase();
    repoPath = scp[2];
  }

  repoPath = repoPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
  if (!host || !repoPath) return null;
  // Never emit any credential marker if malformed input leaked `@`.
  if (host.includes('@') || repoPath.includes('@')) return null;
  return `${host}/${repoPath}`;
}

function parseOriginRemoteKey(configPath, approvedList) {
  if (!isApprovedFilePath(configPath, approvedList)) return null;
  const content = safeReadSmallText(configPath, 64 * 1024);
  if (!content) return null;

  let inOrigin = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const sectionMatch = line.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      const header = sectionMatch[1].trim();
      const remoteMatch = header.match(/^remote\s+"([^"]+)"$/i);
      inOrigin = Boolean(remoteMatch && remoteMatch[1] === 'origin');
      continue;
    }
    if (!inOrigin) continue;
    const kv = line.match(/^url\s*=\s*(.+)$/i);
    if (kv) {
      let val = kv[1].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1).trim();
      } else {
        val = val.replace(/\s+[#;].*$/, '').trim();
      }
      return normalizeRemoteUrl(val);
    }
  }
  return null;
}

function isApprovedFilePath(filePath, approvedList) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    if (approvedList === null) return true;
    const realDir = fs.realpathSync(path.dirname(filePath));
    return approvedList.some(root => within(realDir, root));
  } catch (_) {
    return false;
  }
}

function hasLinkedWorktreeEntries(gitDirPath) {
  const worktreesDir = path.join(gitDirPath, 'worktrees');
  try {
    const st = fs.lstatSync(worktreesDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const entries = fs.readdirSync(worktreesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const gitdirFile = path.join(worktreesDir, entry.name, 'gitdir');
      try {
        const fst = fs.lstatSync(gitdirFile);
        if (!fst.isSymbolicLink() && fst.isFile()) return true;
      } catch (_) {}
    }
  } catch (_) {}
  return false;
}

function inspectSingleCheckoutGit(folder, approvedList) {
  const realFolder = isApprovedDir(folder, approvedList);
  if (!realFolder) return { readable: false, kind: null, remoteKey: null };

  const gitPath = path.join(realFolder, '.git');
  let gitStat = null;
  try {
    gitStat = fs.lstatSync(gitPath);
  } catch (err) {
    if (err.code !== 'ENOENT') return { readable: true, kind: null, remoteKey: null };
  }

  if (gitStat) {
    if (gitStat.isSymbolicLink()) return { readable: false, kind: null, remoteKey: null };
    if (gitStat.isDirectory()) {
      const commonDir = resolveCommonDir(gitPath, approvedList) || gitPath;
      const isWorktree = commonDir !== gitPath;
      const hasWorktrees = !isWorktree && hasLinkedWorktreeEntries(gitPath);
      const remoteKey = parseOriginRemoteKey(path.join(commonDir, 'config'), approvedList);
      return {
        readable: true,
        kind: isWorktree ? 'worktree' : 'repo',
        hasWorktrees,
        remoteKey,
      };
    }
    if (gitStat.isFile()) {
      const pointer = safeReadSmallText(gitPath, 4096);
      const match = pointer && pointer.match(/^gitdir:\s*([^\r\n]+)\s*$/im);
      if (!match) return { readable: true, kind: null, remoteKey: null };
      const rawGitDir = path.resolve(realFolder, match[1].trim());
      const realGitDir = isApprovedDir(rawGitDir, approvedList);
      if (realGitDir) {
        const commonDir = resolveCommonDir(realGitDir, approvedList);
        const isWorktree = Boolean((commonDir && commonDir !== realGitDir) || /[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.test(realGitDir));
        const configDir = commonDir || realGitDir;
        const remoteKey = parseOriginRemoteKey(path.join(configDir, 'config'), approvedList);
        return { readable: true, kind: isWorktree ? 'worktree' : 'repo', hasWorktrees: false, remoteKey };
      }
      // Pointer exists inside approved folder, pointing to a worktree gitdir outside approvedRoots.
      const normalizedPointer = rawGitDir.replace(/\\/g, '/');
      if (/\/\.git\/worktrees\/[^/]+$/.test(normalizedPointer)) {
        return { readable: true, kind: 'worktree', hasWorktrees: false, remoteKey: null };
      }
      return { readable: true, kind: 'repo', hasWorktrees: false, remoteKey: null };
    }
    return { readable: true, kind: null, remoteKey: null };
  }

  // Walk up parent directories to detect whether folder belongs to a parent Git repo.
  let current = path.dirname(realFolder);
  while (current && current !== path.dirname(current)) {
    if (approvedList !== null && !approvedList.some(root => within(current, root))) break;
    const parentReal = isApprovedDir(current, approvedList);
    if (!parentReal) break;
    const parentGit = path.join(parentReal, '.git');
    try {
      const pst = fs.lstatSync(parentGit);
      if (!pst.isSymbolicLink() && (pst.isDirectory() || pst.isFile())) {
        if (pst.isFile()) {
          const ptr = safeReadSmallText(parentGit, 4096);
          if (!ptr || !/^gitdir:\s*[^\r\n]+/im.test(ptr)) {
            current = path.dirname(parentReal);
            continue;
          }
        }
        return { readable: true, kind: 'inherited', hasWorktrees: false, remoteKey: null };
      }
    } catch (_) {}
    current = path.dirname(parentReal);
  }

  return { readable: true, kind: 'none', hasWorktrees: false, remoteKey: null };
}

function resolveCommonDir(gitDir, approvedList) {
  const commonFile = path.join(gitDir, 'commondir');
  if (!isApprovedFilePath(commonFile, approvedList)) return null;
  const raw = safeReadSmallText(commonFile, 4096);
  if (!raw || !raw.trim()) return null;
  const resolved = path.resolve(gitDir, raw.trim());
  return isApprovedDir(resolved, approvedList);
}

/**
 * Inspect Git repository status and sanitized origin remoteKey using pure FS reads.
 */
function inspectGitRepositoryStatus(project, approvedRoots) {
  const approvedList = canonicalApprovedRoots(approvedRoots);
  const candidates = [];
  if (typeof project === 'string') {
    if (path.isAbsolute(project)) candidates.push(project);
  } else if (project && typeof project === 'object') {
    const rawList = [
      ...(Array.isArray(project.checkouts) ? project.checkouts : []),
      ...(Array.isArray(project.checkoutPaths) ? project.checkoutPaths : []),
      project.folder,
      project.path,
      project.canonicalPath,
    ];
    for (const item of rawList) {
      const clean = text(item);
      if (clean && path.isAbsolute(clean) && !candidates.includes(clean)) candidates.push(clean);
    }
  }

  const statuses = new Set();
  let anyReadable = false;
  let hasLinkedWorktrees = false;
  let remoteKey = null;

  for (const folder of candidates) {
    const res = inspectSingleCheckoutGit(folder, approvedList);
    if (!res.readable) continue;
    anyReadable = true;
    if (res.kind && res.kind !== 'none') statuses.add(res.kind);
    if (res.hasWorktrees) hasLinkedWorktrees = true;
    if (!remoteKey && res.remoteKey) remoteKey = res.remoteKey;
  }

  if (!anyReadable) {
    return { git: null, gitStatus: '待核对', remoteKey: null };
  }
  if (statuses.has('repo')) {
    const withWorktree = statuses.has('worktree') || hasLinkedWorktrees;
    return {
      git: true,
      gitStatus: withWorktree ? '有 Git 仓库，含关联工作树' : '有 Git 仓库',
      remoteKey,
    };
  }
  if (statuses.has('worktree')) {
    return { git: true, gitStatus: '有 Git，关联工作树', remoteKey };
  }
  if (statuses.has('inherited')) {
    return { git: false, gitStatus: '属于父级 Git 仓库', remoteKey: null };
  }
  return { git: false, gitStatus: '未检测到 Git', remoteKey: null };
}

function normalizeMarks(marks) {
  if (!marks) return [];
  const list = [];
  for (const item of marks) {
    if (Array.isArray(item)) {
      if (item.length) list.push(item.map(part => String(part).toLowerCase()));
    } else if (typeof item === 'string' && item.trim()) {
      const parts = item.trim().toLowerCase().split(/[\\/]+/).filter(Boolean);
      if (parts.length) list.push(parts);
    }
  }
  return list;
}

/**
 * Score a project across the 5-dimension convention rubric (20 points each, max 100).
 */
function scoreProjectConventions(row, fileTypes = {}, marks = []) {
  const safeRow = row && typeof row === 'object' ? row : {};
  const types = fileTypes && typeof fileTypes === 'object' ? fileTypes : {};
  const tags = new Set([...(safeRow.workTags || []), ...(safeRow.tags || [])]);
  const study = ['论文科研', '论文调研', '市场调研', '技术调研', '产业调研'].some(t => tags.has(t));
  const production = ['视频制作', '内容策划', '媒体运营', '企业宣传', '数字人', '培训设计', '商业策划', '产品策划'].some(t => tags.has(t));

  const tuples = normalizeMarks(marks);
  const top = new Set(tuples.filter(p => p.length > 0 && p.length <= 2).map(p => p[p.length - 1]));
  const names = new Set(tuples.filter(p => p.length > 0).map(p => p[p.length - 1]));

  const known = (pool, values) => {
    const hits = [];
    for (const val of pool) {
      if (values.has(val)) hits.push(val);
    }
    if (!hits.length) return false;
    hits.sort();
    return hits[0];
  };

  const find = (regex, paths = names) => {
    const matches = new Set();
    for (const val of paths) {
      if (regex.test(val)) matches.add(val);
    }
    if (!matches.size) return false;
    return known(matches, CANONICAL_FILES) || true;
  };

  const folder = (prefixes, endings = null) => {
    const look = new Set(prefixes);
    const matches = [];
    for (const p of tuples) {
      if (p.length < 2) continue;
      if (endings && !endings.has(extension(p[p.length - 1]))) continue;
      for (let i = 0; i < p.length - 1; i++) {
        if (look.has(p[i])) matches.push(p[i]);
      }
    }
    if (!matches.length) return false;
    matches.sort();
    return matches[0] + '/';
  };

  const dimension = (label, pairs) => {
    const evidence = [];
    for (const [check, comment] of pairs) {
      if (check) {
        evidence.push(comment + (typeof check === 'string' ? `（${check}）` : ''));
      }
    }
    return {
      label,
      points: 10 * evidence.length,
      max: 20,
      evidence: evidence.length ? evidence.join('；') : '扫描范围内未发现相关标记',
    };
  };

  let docs = find(/^readme(?:[.\-_]|$)|^getting-started|项目概述|开发接入指南/i, top);
  docs = docs || ((study || production) && find(/产品方案|研究计划|交付说明|^brief[._-]|^execution.plan/i, top));
  const standards = known(top, new Set(['agents.md', 'contributing.md', 'claude.md', 'security.md', 'governance.md']))
    || folder(['docs', 'documentation'], DOC)
    || find(/规范|指南|^style.guide|^protocol/i, top);

  const runnable = known(names, MANIFESTS) || find(/^start[-_.]|^run[-_.](?![0-9])|^build[-_.].*\.(sh|py|ps1)$/i);
  const scheme = study && (folder(['experiments', 'analysis', 'methods', 'annotation']) || find(/methodolog|protocol|实验方案|实验计划|研究方法/i));
  const schedule = production && (folder(['scripts', 'storyboard', 'process']) || find(/^script|storyboard|workflow|脚本|分镜|排期|教案/i));

  const deps = known(names, LOCKS) || find(/^(requirements(?:-[a-z]+)?\.txt|environment\.(yml|yaml)|\.env\.(example|template|sample)|setup\.(sh|ps1)|install\.(sh|ps1))$/i);
  const repeat = study && (folder(['data', 'datasets', 'annotation', 'benchmarks']) || find(/^datasets\.md$|数据字典|标注指南/i));
  const handoff = production && (find(/交付|验收|素材清单|执行清单|^delivery[._-]|^asset.index|^checklist/i) || folder(['deliverables']));

  const testMark = folder(['test', 'tests', '__tests__', 'spec', 'specs'], CODE)
    || find(/(^test_[a-z0-9].*\.(py|go)$|\.(test|spec)\.(js|ts|cjs|mjs|tsx|jsx)$|_test\.go$)/i);
  const evals = folder(['benchmark', 'benchmarks', 'verification', 'qa', 'validation'])
    || find(/^acceptance(?!-prompt)|验收报告|质检记录|评测报告|^evaluation[._-]|评测结果|^test.plan/i);
  const hasGhWorkflows = tuples.some(p => p.length >= 2 && p[0] === '.github' && p[1] === 'workflows');
  const workflows = (hasGhWorkflows ? '.github/workflows/' : false)
    || find(/^(\.gitlab-ci|azure-pipelines|jenkinsfile|\.travis|playwright\.config|vitest\.config|codecov)([._-]|$)/i);
  const proof = folder(['evidence', 'reports', 'verification', 'results'])
    || find(/测试报告|验收记录|^verification[._-]|^result[s]?[._-]|质量检查|review.report/i);

  let source = folder(['src', 'app', 'apps', 'backend', 'frontend', 'renderer', 'crates', 'packages', 'lib'], CODE);
  source = source
    || (study && folder(['paper', 'experiments', 'analysis', 'research', 'annotation']))
    || (production && folder(['assets', 'deliverables', 'output', 'outputs', 'media', 'releases']))
    || (!study && !production && Boolean(types['源码与脚本']) && folder(['outputs', 'prototype', 'examples'], CODE));

  let companion = folder(['examples', 'docs', 'docs-src', 'assets', 'output', 'outputs', 'deliverables', 'releases', 'fixtures', 'schemas']);
  companion = companion
    || (study && (find(/\.(bib|tex)$/i) || folder(['annotations', 'data', 'results'])))
    || (production && Boolean(types['媒体资源']) && Boolean(types['文档与论文']));

  const git = Boolean(safeRow.git);
  const changes = find(/^changelog(?:[._-]|$)|^history[._-]|^release.notes|变更记录|更新日志|修订记录/i, top);
  const delivery = folder(['releases', 'release', 'versions'])
    || find(/^version(?:[._-]|$)|^release[-_.](?!plan)|发布记录|版本记录|发布清单/i);

  const rubric = [
    dimension('说明与入口', [
      [docs, '有说明或项目入口文档'],
      [standards, '有协作、开发或操作规范'],
    ]),
    dimension('流程可复现', [
      [runnable || scheme || schedule, '有工程清单、入口脚本或领域工作流程'],
      [deps || repeat || handoff, '有依赖锁定、数据说明或交付清单'],
    ]),
    dimension('核验与验收', [
      [testMark || evals, '有测试、评测或验收材料'],
      [workflows || proof, '有自动核验配置或验证结果'],
    ]),
    dimension('结构与产物', [
      [source, '有分区组织的源码、论文或生产材料'],
      [companion, '有配套素材、说明、数据或交付目录'],
    ]),
    dimension('版本与变更', [
      [git || changes, git ? '已核实 Git' : '有变更或修订记录'],
      [delivery || (git && changes), '有版本、发布或交付留痕'],
    ]),
  ];

  const score = rubric.reduce((sum, item) => sum + item.points, 0);
  return { score, rubric };
}

function inventoryWalk(rootReal, umbrella, nestedProjectRoots, globalDeadlineMs, options) {
  const limit = Number.isSafeInteger(options.maxEntries) && options.maxEntries > 0
    ? options.maxEntries : (umbrella ? 15_000 : 70_000);
  const depth = Number.isSafeInteger(options.maxDepth) && options.maxDepth > 0
    ? options.maxDepth : (umbrella ? 2 : 18);
  const perProjectMs = Number.isFinite(options.perProjectSeconds) && options.perProjectSeconds > 0
    ? options.perProjectSeconds * 1000 : 3000;
  const deadline = Math.min(globalDeadlineMs, Date.now() + perProjectMs);

  const counts = Object.fromEntries(LABELS.map(label => [label, 0]));
  const stats = { visited: 0, skipped: 0, deliverables: 0, errors: 0, bounded: false, rootError: false };
  const marksMap = new Map();
  const pending = [[rootReal, []]];

  while (pending.length) {
    const [folder, parents] = pending.pop();
    let dir = null;
    try {
      dir = fs.opendirSync(folder);
      while (true) {
        if (stats.visited >= limit || ((stats.visited & 255) === 0 && Date.now() >= deadline)) {
          stats.bounded = true;
          return { counts, stats, marks: [...marksMap.values()] };
        }
        const entry = dir.readSync();
        if (!entry) break;
        stats.visited += 1;
        const name = entry.name.toLowerCase();
        const relative = [...parents, name];
        const entryPath = path.join(folder, entry.name);

        try {
          if (entry.isSymbolicLink()) {
            stats.skipped += 1;
            continue;
          }
          const st = fs.lstatSync(entryPath);
          if (st.isSymbolicLink()) {
            stats.skipped += 1;
          } else if (st.isDirectory()) {
            if (
              DIR_SKIP.has(name) ||
              DIR_SKIP_PREFIXES.some(prefix => name.startsWith(prefix)) ||
              DIR_SKIP_SUFFIXES.some(suffix => name.endsWith(suffix)) ||
              nestedProjectRoots.has(normPath(entryPath))
            ) {
              stats.skipped += 1;
            } else if (relative.length > depth) {
              stats.bounded = true;
              stats.skipped += 1;
            } else {
              pending.push([entryPath, relative]);
            }
          } else if (st.isFile()) {
            if (FILE_SKIP.has(name) || name === '.env' || (name.startsWith('.env.') && !ENV_ALLOWED.has(name))) {
              stats.skipped += 1;
            } else {
              counts[category(name)] += 1;
              if (
                parents.length > 0 &&
                DELIVERY_DIRS.has(parents[0]) &&
                parents.length <= 3 &&
                WORK_EXTENSIONS.has(extension(name)) &&
                st.size > 0
              ) {
                stats.deliverables += 1;
              }
              if (relative.length <= 4) {
                marksMap.set(relative.join('\0'), relative);
              }
            }
          } else {
            stats.skipped += 1;
          }
        } catch (_) {
          stats.errors += 1;
        }
      }
    } catch (_) {
      stats.errors += 1;
      if (parents.length === 0) stats.rootError = true;
    } finally {
      if (dir) {
        try { dir.closeSync(); } catch (_) {}
      }
    }
  }

  return { counts, stats, marks: [...marksMap.values()] };
}

function unmeasuredResult(project) {
  return {
    conventions: {
      fileCount: null,
      fileStatus: 'unavailable',
      score: null,
      fileTypes: {},
      rubric: [],
      skipped: 0,
      note: '目录当前不可读取或未在预算内完成扫描。',
    },
    files: count(project?.files),
    strongEvidence: Boolean(project?.strongEvidence),
  };
}

/**
 * Collect bounded recursive file-metadata conventions across projects.
 */
function collectProjectConventions(projects, options = { seconds: 20 }) {
  const result = new Map();
  if (!Array.isArray(projects) || !projects.length) return result;

  const opts = options && typeof options === 'object' ? options : { seconds: 20 };
  const seconds = Number.isFinite(opts.seconds) && opts.seconds > 0 ? opts.seconds : 20;
  const deadline = Date.now() + seconds * 1000;
  const approvedList = canonicalApprovedRoots(opts.approvedRoots);

  const projectRoots = new Set();
  for (const project of projects) {
    const rawPath = text(project?.path || project?.folder || project?.canonicalPath);
    if (rawPath && path.isAbsolute(rawPath)) {
      projectRoots.add(normPath(rawPath));
      try { projectRoots.add(normPath(fs.realpathSync(rawPath))); } catch (_) {}
    }
  }

  for (const project of projects) {
    if (!project || typeof project !== 'object') continue;
    const rawPath = text(project.path || project.folder || project.canonicalPath);
    const key = text(project.id) || rawPath;
    if (!key) continue;

    if (Date.now() >= deadline || !rawPath || !path.isAbsolute(rawPath)) {
      result.set(key, unmeasuredResult(project));
      continue;
    }

    const rootReal = isApprovedDir(rawPath, approvedList);
    if (!rootReal) {
      result.set(key, unmeasuredResult(project));
      continue;
    }

    const umbrella = Boolean(project.umbrella || (project.workTags || []).includes('资料总目录'));
    const { counts, stats, marks } = inventoryWalk(rootReal, umbrella, projectRoots, deadline, opts);
    if (stats.rootError) {
      result.set(key, unmeasuredResult(project));
      continue;
    }

    let gitFlag = typeof project.git === 'boolean' ? project.git : null;
    if (gitFlag === null) {
      try {
        const gitSt = fs.lstatSync(path.join(rootReal, '.git'));
        gitFlag = !gitSt.isSymbolicLink() && (gitSt.isDirectory() || gitSt.isFile());
      } catch (_) {
        gitFlag = false;
      }
    }

    const rowForScore = { ...project, git: gitFlag };
    const { score, rubric } = umbrella ? { score: null, rubric: [] } : scoreProjectConventions(rowForScore, counts, marks);
    const partial = Boolean(umbrella || stats.bounded || stats.errors > 0);
    const note = partial ? '文件数和标记只覆盖已检查范围。' : '已统计本工程范围内的文件元数据。';
    const fileCount = LABELS.reduce((sum, label) => sum + counts[label], 0);
    const files = (stats.deliverables > 0 || !partial) ? stats.deliverables : count(project.files);

    const topDirs = new Set(marks.filter(parts => parts.length > 1).map(parts => parts[0]));
    const strongDirs = ['src', 'source', 'app', 'apps', 'renderer', 'lib', 'firmware', 'crates'];
    const strongEvidence = Boolean(
      stats.deliverables > 0 ||
      (gitFlag && (strongDirs.some(dir => topDirs.has(dir)) || marks.length > 1))
    );

    result.set(key, {
      conventions: {
        fileCount,
        score,
        fileStatus: partial ? 'partial' : 'complete',
        fileTypes: counts,
        rubric,
        skipped: stats.skipped,
        note,
      },
      files,
      strongEvidence,
    });
  }

  return result;
}

function projectFolder(project) {
  return text(project?.folder || project?.canonicalPath || project?.path);
}

function findPreferredProject(items) {
  const sorted = [...items].sort((a, b) => {
    const fa = projectFolder(a).replace(/\\/g, '/');
    const fb = projectFolder(b).replace(/\\/g, '/');
    const nonMainA = /\/OpenBot\/release-/.test(fa) || /\/OpenBot\/[^/]+\/source$/.test(fa) ? 1 : 0;
    const nonMainB = /\/OpenBot\/release-/.test(fb) || /\/OpenBot\/[^/]+\/source$/.test(fb) ? 1 : 0;
    if (nonMainA !== nonMainB) return nonMainA - nonMainB;
    const mainDiff = (count(b?.main) ?? 0) - (count(a?.main) ?? 0);
    if (mainDiff !== 0) return mainDiff;
    const confDiff = (count(b?.confirmed) ?? 0) - (count(a?.confirmed) ?? 0);
    if (confDiff !== 0) return confDiff;
    if (fa.length !== fb.length) return fa.length - fb.length;
    const fal = fa.toLowerCase();
    const fbl = fb.toLowerCase();
    if (fal !== fbl) return fal < fbl ? -1 : 1;
    return fa < fb ? -1 : fa > fb ? 1 : 0;
  });
  return sorted[0] || null;
}

function buildDuplicateLookup(projects) {
  const byCommonDir = new Map();
  const byRemote = new Map();
  for (const item of projects) {
    if (!item || typeof item !== 'object') continue;
    const folder = projectFolder(item).replace(/\\/g, '/');
    const isUmbrella = Boolean(item.umbrella || (item.workTags || []).includes('资料总目录'));
    if (isUmbrella || SCRATCH_RE.test(folder)) continue;
    const commonDir = text(item.gitCommonDir);
    if (commonDir) {
      const list = byCommonDir.get(commonDir) || [];
      list.push(item);
      byCommonDir.set(commonDir, list);
    }
    const remote = text(item.remoteKey);
    if (remote) {
      const list = byRemote.get(remote) || [];
      list.push(item);
      byRemote.set(remote, list);
    }
  }
  const preferredByCommonDir = new Map();
  for (const [key, items] of byCommonDir) {
    if (items.length > 1) preferredByCommonDir.set(key, findPreferredProject(items));
  }
  const preferredByRemote = new Map();
  for (const [key, items] of byRemote) {
    if (items.length > 1) preferredByRemote.set(key, findPreferredProject(items));
  }
  return { preferredByCommonDir, preferredByRemote };
}

function sameProjectEntry(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const idA = text(a.id);
  const idB = text(b.id);
  if (idA && idB) return idA === idB;
  const fa = projectFolder(a);
  const fb = projectFolder(b);
  return Boolean(fa && fb && fa === fb);
}

function resolveStrongEvidence(project, context) {
  if (typeof context?.strongEvidence === 'boolean') return context.strongEvidence;
  if (typeof context?.strong === 'boolean') return context.strong;
  if (typeof project?.strongEvidence === 'boolean') return project.strongEvidence;
  if (typeof project?.resumeEvidence === 'boolean') return project.resumeEvidence;

  const files = count(project?.files ?? context?.files);
  const git = typeof project?.git === 'boolean' ? project.git : (typeof context?.git === 'boolean' ? context.git : null);
  const markers = new Set(
    [...(project?.markers || []), ...(project?.manifests || []), ...(project?.summary?.manifests || [])]
      .map(item => text(item).toLowerCase())
      .filter(Boolean)
  );
  const hasManifest = [...markers].some(m => MANIFESTS.has(m));
  const components = count(project?.components) ?? 0;
  return Boolean((files !== null && files > 0) || (git === true && (hasManifest || components > 0)) || project?.type === 'software');
}

/**
 * Classify a project into one of the 5 import tiers.
 */
function classifyProjectTier(project, status = 'live', context = {}) {
  const safeProject = project && typeof project === 'object' ? project : {};
  const ctx = context && typeof context === 'object' ? context : {};
  const folder = projectFolder(safeProject).replace(/\\/g, '/');
  const main = count(safeProject.main ?? safeProject.metrics?.mainSessions);
  const confirmed = count(safeProject.confirmed);
  const workFiles = count(safeProject.files ?? ctx.files);
  const git = typeof safeProject.git === 'boolean' ? safeProject.git : (typeof ctx.git === 'boolean' ? ctx.git : null);
  const evidence = text(safeProject.evidence || ctx.evidence) || (safeProject.artifacts ? 'artifacts' : '');
  const strong = resolveStrongEvidence(safeProject, ctx);

  if (status === 'historical') {
    return { tier: '先核对', reason: '历史候选，需重新核对目录与工作状态。', duplicateName: '' };
  }

  const explicit = safeProject.tier;
  const explicitReason = text(safeProject.tierReason || safeProject.reason);
  if (TIERS.includes(explicit) && explicitReason) {
    return { tier: explicit, reason: explicitReason, duplicateName: text(safeProject.duplicateName) };
  }

  const isUmbrella = Boolean(safeProject.umbrella || (safeProject.workTags || []).includes('资料总目录'));
  if (isUmbrella || (folder && SCRATCH_RE.test(folder))) {
    return { tier: '不建议单独导入', reason: '属于资料总目录、临时工作或验收范围。', duplicateName: '' };
  }

  // Duplicate detection via gitCommonDir / remoteKey or explicit markers.
  let preferred = ctx.preferredProject || null;
  if (!preferred) {
    const lookup = ctx.preferredByCommonDir || ctx.preferredByRemote
      ? ctx
      : Array.isArray(ctx.projects)
        ? buildDuplicateLookup(ctx.projects)
        : Array.isArray(context)
          ? buildDuplicateLookup(context)
          : null;
    if (lookup) {
      const commonDir = text(safeProject.gitCommonDir);
      const remoteKey = text(safeProject.remoteKey);
      const candidate = (commonDir && lookup.preferredByCommonDir?.get(commonDir))
        || (remoteKey && lookup.preferredByRemote?.get(remoteKey))
        || null;
      if (candidate && !sameProjectEntry(candidate, safeProject)) {
        preferred = candidate;
      }
    }
  } else if (sameProjectEntry(preferred, safeProject)) {
    preferred = null;
  }

  const duplicateName = text(safeProject.duplicateName || ctx.duplicateName || preferred?.name || (preferred ? path.basename(projectFolder(preferred)) : ''));
  if (safeProject.duplicate || ctx.duplicate || duplicateName) {
    return {
      tier: '建议归并',
      reason: duplicateName
        ? `与 ${duplicateName} 使用同一 Git 远端或仓库。先核对分支成果，再关联到主工程。`
        : '存在经采集器核验的共同工程身份。',
      duplicateName,
    };
  }

  const baseName = path.posix.basename(folder || '');
  const isGeneric = Boolean(baseName && GENERIC_RE.test(baseName));
  if (isGeneric && workFiles === 0 && git === false && !evidence) {
    return { tier: '不建议单独导入', reason: '通用目录缺少可续作的独立工程材料。', duplicateName: '' };
  }
  if (isGeneric && git === false && main !== null && main <= 1 && workFiles !== null && workFiles <= 3) {
    return { tier: '先核对', reason: '通用目录，先核对独立源码和已有产物。', duplicateName: '' };
  }
  if (isGeneric && git === false && main && workFiles) {
    return { tier: '按需导入', reason: '通用目录留有可按需取回的工作产物。', duplicateName: '' };
  }

  if (strong && (main ?? 0) >= 3 && (confirmed ?? 0) >= 1) {
    return { tier: '优先导入', reason: '有重复主会话、明确用户来源和工程材料。', duplicateName: '' };
  }
  if (strong && (main ?? 0) >= 1) {
    return { tier: '按需导入', reason: '有可续作的工程材料及主会话。', duplicateName: '' };
  }
  if ((main ?? 0) > 0 || strong || git === true || Boolean(evidence)) {
    return { tier: '先核对', reason: '已有工程结构或会话线索，现有证据适合先核对工程边界。', duplicateName: '' };
  }
  if (main === 0) {
    return { tier: '不建议单独导入', reason: '当前记录缺少主会话和独立工程材料。', duplicateName: '' };
  }
  return { tier: '先核对', reason: '主会话和工程材料覆盖待确认。', duplicateName: '' };
}

/**
 * Sort project rows by tier and activity metrics and assign rank = 1..N.
 * Null numeric fields sort as 0 without mutating stored null values.
 */
function rankTemplateProjects(rows) {
  if (!Array.isArray(rows)) return [];
  const tierIndex = row => {
    const idx = TIERS.indexOf(row?.tier);
    return idx === -1 ? TIERS.length : idx;
  };
  const numeric = val => (Number.isFinite(val) ? val : 0);

  const ordered = [...rows].sort((a, b) => {
    const td = tierIndex(a) - tierIndex(b);
    if (td !== 0) return td;
    const md = numeric(b?.main) - numeric(a?.main);
    if (md !== 0) return md;
    const cd = numeric(b?.confirmed) - numeric(a?.confirmed);
    if (cd !== 0) return cd;
    const rd = numeric(b?.recent) - numeric(a?.recent);
    if (rd !== 0) return rd;
    const ld = numeric(b?.latestMs) - numeric(a?.latestMs);
    if (ld !== 0) return ld;

    const fa = projectFolder(a);
    const fb = projectFolder(b);
    const fal = fa.toLowerCase();
    const fbl = fb.toLowerCase();
    if (fal !== fbl) return fal < fbl ? -1 : 1;
    if (fa !== fb) return fa < fb ? -1 : 1;
    return 0;
  });

  return ordered.map((row, idx) => {
    const rank = idx + 1;
    if (row && typeof row === 'object' && !Object.isFrozen(row)) {
      row.rank = rank;
      return row;
    }
    return { ...row, rank };
  });
}

/**
 * Classify how a project's sessions can be imported (resume / readonly / pending).
 */
function classifySessionImport(row, status = 'live', strong = null) {
  const safeRow = row && typeof row === 'object' ? row : {};
  const sessionTotal = count(safeRow.sessionTotal ?? safeRow.sessions ?? safeRow.metrics?.sessionCount);
  const main = count(safeRow.main ?? safeRow.metrics?.mainSessions);
  const confirmed = count(safeRow.confirmed);

  const isStrong = typeof strong === 'boolean' ? strong : (() => {
    const markers = new Set(
      [...(safeRow.markers || []), ...(safeRow.manifests || []), ...(safeRow.summary?.manifests || [])]
        .map(item => text(item).toLowerCase())
        .filter(Boolean)
    );
    const hasManifest = [...markers].some(m => MANIFESTS.has(m));
    return Boolean(
      (count(safeRow.files) ?? 0) > 0 ||
      (safeRow.git === true && hasManifest) ||
      safeRow.type === 'software' ||
      safeRow.resumeEvidence ||
      safeRow.strongEvidence
    );
  })();

  if (sessionTotal === null || status === 'historical' || status === 'unavailable') {
    return {
      mode: 'pending',
      label: '待核对',
      reason: '会话来源或当前工程边界尚未完整采集。',
      resumeSessions: null,
      readonlySessions: null,
    };
  }

  if (
    main !== null &&
    confirmed !== null &&
    main > 0 &&
    confirmed > 0 &&
    isStrong &&
    TIERS.slice(0, 2).includes(safeRow.tier)
  ) {
    const resumeSessions = confirmed;
    return {
      mode: 'resume',
      label: '支持 Resume',
      reason: '有明确用户来源主会话和工程材料，可在导入工程下保留可续作入口。',
      resumeSessions,
      readonlySessions: Math.max(0, sessionTotal - resumeSessions),
    };
  }

  return {
    mode: 'readonly',
    label: '只读导入',
    reason: '会话可作为历史证据查看，当前证据不足以安全恢复为可续作会话。',
    resumeSessions: 0,
    readonlySessions: sessionTotal,
  };
}

function sumKnown(values) {
  let sum = 0;
  let any = false;
  for (const val of values) {
    if (Number.isSafeInteger(val)) {
      sum += val;
      any = true;
    }
  }
  return any ? sum : null;
}

/**
 * Aggregate project and session totals across session-import guidance modes.
 */
function summarizeSessionImports(rows) {
  if (!Array.isArray(rows) || !rows.length) {
    return {
      resumeProjectCount: null,
      readonlyProjectCount: null,
      pendingProjectCount: null,
      resumeSessionTotal: null,
      readonlySessionTotal: null,
      pendingSessionTotal: null,
    };
  }

  const normalized = rows.map(row => {
    if (row && typeof row === 'object' && typeof row.sessionImportMode === 'string') {
      return row;
    }
    const guidance = classifySessionImport(row);
    return {
      ...row,
      sessionImportMode: guidance.mode,
      resumeSessions: guidance.resumeSessions,
      readonlySessions: guidance.readonlySessions,
    };
  });

  return {
    resumeProjectCount: normalized.filter(r => r.sessionImportMode === 'resume').length,
    readonlyProjectCount: normalized.filter(r => r.sessionImportMode === 'readonly').length,
    pendingProjectCount: normalized.filter(r => r.sessionImportMode === 'pending').length,
    resumeSessionTotal: sumKnown(normalized.map(r => r.resumeSessions)),
    readonlySessionTotal: sumKnown(normalized.map(r => r.readonlySessions)),
    pendingSessionTotal: sumKnown(
      normalized.filter(r => r.sessionImportMode === 'pending').map(r => count(r.sessionTotal))
    ),
  };
}

function matchProjectRoles(project) {
  const folder = projectFolder(project);
  const combinedName = [text(project?.name), folder ? path.basename(folder) : '']
    .filter(Boolean)
    .join(' ')
    .replace(/[_-]/g, ' ');
  const tags = new Set([...(project?.tags || []), ...(project?.workTags || [])]);
  const markers = new Set(
    [
      ...(project?.markers || []),
      ...(project?.manifests || []),
      ...(project?.summary?.manifests || []),
    ].map(item => text(item).toLowerCase()).filter(Boolean)
  );
  const scripts = new Set([...(project?.scripts || []), ...(project?.summary?.scripts || [])]);

  const matches = new Map();
  for (const role of ROLES) {
    let evidence = role.tags.find(tag => tags.has(tag)) || '';
    if (!evidence && role.pattern && role.pattern.test(combinedName)) {
      evidence = `项目名称含${role.label}线索`;
    }
    if (!evidence && role.id === 'engineering') {
      const softwareManifests = ['package.json', 'pyproject.toml', 'cargo.toml', 'go.mod', 'pom.xml', 'gemfile', 'package.swift'];
      if (softwareManifests.some(m => markers.has(m))) evidence = '有软件工程清单';
      else if (project?.type === 'software') evidence = '已识别的软件工程';
    }
    if (!evidence && role.id === 'content' && project?.type === 'content-candidate') {
      evidence = '已识别的内容工程';
    }
    if (!evidence && role.id === 'quality') {
      if (['test:e2e', 'test:acceptance', 'test:regression'].some(s => scripts.has(s))) {
        evidence = '有明确的端到端、回归或验收脚本';
      }
    }
    if (!evidence && role.id === 'release') {
      if (['dockerfile', 'compose.yaml', 'docker-compose.yml'].some(m => markers.has(m))) {
        evidence = '有容器构建或部署清单';
      }
    }
    if (evidence) matches.set(role.id, evidence);
  }
  return matches;
}

function roleIdentity(project, fallbackIndex) {
  if (Array.isArray(project?.existingProjects) && project.existingProjects.length === 1 && project.existingProjects[0]?.id) {
    return 'project:' + project.existingProjects[0].id;
  }
  if (text(project?.gitCommonDir)) return 'git:' + text(project.gitCommonDir);
  const folder = projectFolder(project);
  if (folder) return 'root:' + normPath(folder);
  if (text(project?.id)) return 'scan:' + text(project.id);
  return 'idx:' + fallbackIndex;
}

/**
 * Group eligible (优先导入/按需导入) projects into shared BOT roles when >= 2 distinct
 * projects match a role, attaching `sharedRecommendations` and `initialProfile` per row.
 */
function computeSharedRoles(rows, starterProfiles) {
  if (!Array.isArray(rows) || !rows.length) return [];

  const profilePool = Array.isArray(starterProfiles) && starterProfiles.length
    ? starterProfiles : defaultStarterProfiles;
  const specById = new Map(profilePool.filter(p => p && p.id).map(p => [p.id, p]));
  const roleOrder = new Map(ROLES.map((r, idx) => [r.id, idx]));
  const roleMetaById = new Map(ROLES.map(r => [r.id, r]));

  const memberships = new Map();
  rows.forEach((project, idx) => {
    if (!project || typeof project !== 'object') return;
    project.sharedRecommendations = [];
    if (!TIERS.slice(0, 2).includes(project.tier)) return;
    const identity = roleIdentity(project, idx);
    for (const [roleId, reason] of matchProjectRoles(project)) {
      const list = memberships.get(roleId) || [];
      list.push({ project, reason, identity });
      memberships.set(roleId, list);
    }
  });

  const groups = [];
  const groupCounts = new Map();
  const profileById = new Map();

  for (const [roleId, members] of memberships) {
    const distinctCount = new Set(members.map(m => m.identity)).size;
    if (distinctCount < 2) continue;

    const meta = roleMetaById.get(roleId);
    const spec = specById.get(roleId) || meta;
    const evidence = [...new Set(members.map(m => m.reason))];
    const profile = {
      id: roleId,
      title: spec?.name || spec?.title || meta?.title || roleId,
      avatarKey: spec?.avatar || spec?.avatarKey || meta?.avatar || '',
      description: spec?.description || meta?.description || '',
      executor: '自动选择',
      systemPrompt: spec?.persona || spec?.systemPrompt || meta?.persona || '',
      context: ['打开工程时读取该工程的工作目录、约定及相关历史。'],
      skills: (spec?.skills || meta?.skills || []).map(skill =>
        typeof skill === 'string'
          ? { name: skill, reason: '能力建议' }
          : { name: skill.name, reason: skill.reason || '能力建议' }
      ),
      evidence: '工程共同能力 · ' + evidence.join('、'),
    };
    profileById.set(roleId, profile);
    groupCounts.set(roleId, members.length);
    groups.push({
      profileId: roleId,
      projectRanks: members.map(m => m.project.rank).filter(r => Number.isSafeInteger(r)),
      projectIds: members.map(m => text(m.project.id)).filter(Boolean),
      evidence,
      profile,
    });

    for (const { project, reason } of members) {
      project.sharedRecommendations.push({ profileId: roleId, evidence: [reason] });
    }
  }

  for (const project of rows) {
    if (!project || typeof project !== 'object') continue;
    project.sharedRecommendations.sort(
      (a, b) => (roleOrder.get(a.profileId) ?? 99) - (roleOrder.get(b.profileId) ?? 99)
    );
    if (project.sharedRecommendations.length) {
      project.initialProfile = profileById.get(project.sharedRecommendations[0].profileId);
    }
  }

  groups.sort((a, b) => {
    const lenDiff = (groupCounts.get(b.profileId) || 0) - (groupCounts.get(a.profileId) || 0);
    if (lenDiff !== 0) return lenDiff;
    return a.profileId < b.profileId ? -1 : a.profileId > b.profileId ? 1 : 0;
  });

  return groups;
}

module.exports = {
  TIERS,
  LABELS,
  inspectGitRepositoryStatus,
  collectProjectConventions,
  scoreProjectConventions,
  classifyProjectTier,
  rankTemplateProjects,
  classifySessionImport,
  summarizeSessionImports,
  computeSharedRoles,
  normalizeRemoteUrl,
};
