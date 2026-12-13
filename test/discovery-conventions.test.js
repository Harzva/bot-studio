'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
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
} = require('../src/discovery-conventions');
const { starterProfiles } = require('../src/discovery-starter-profiles');

function makeTmpDir(t, prefix = 'discovery-conv-') {
  const base = process.env.TMPDIR || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(filePath, content = 'x') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

test('TIERS and LABELS match the canonical template order', () => {
  assert.deepEqual(TIERS, ['优先导入', '按需导入', '建议归并', '先核对', '不建议单独导入']);
  assert.equal(Object.isFrozen(TIERS), true);
  assert.deepEqual(LABELS, ['源码与脚本', '文档与论文', '媒体资源', '数据与表格', '配置', '其它']);
});

test('normalizeRemoteUrl strips credentials, tokens, ports, and .git suffixes cleanly', () => {
  assert.equal(
    normalizeRemoteUrl('https://x-access-token:ghp_secret123456@github.com/OpenBot/Core.git'),
    'github.com/openbot/core'
  );
  assert.equal(
    normalizeRemoteUrl('git@github.com:OpenBot/Core.git'),
    'github.com/openbot/core'
  );
  assert.equal(
    normalizeRemoteUrl('ssh://git@gitlab.company.internal:2222/Team/Sub/App.git'),
    'gitlab.company.internal/team/sub/app'
  );
  assert.equal(normalizeRemoteUrl('file:///Users/mac/repo.git'), null);
  assert.equal(normalizeRemoteUrl('/local/path/repo.git'), null);
  assert.equal(normalizeRemoteUrl(''), null);
});

test('inspectGitRepositoryStatus distinguishes all 6 git states with zero subprocesses and no symlink following', t => {
  const root = makeTmpDir(t);

  // 1. Standalone Git repo with tokenized origin URL
  const repoDir = path.join(root, 'repo-main');
  writeFile(
    path.join(repoDir, '.git', 'config'),
    '[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://github.com/other/upstream.git\n[remote "origin"]\n\turl = https://user:glpat-secret999@GitHub.com/Org/Project.git\n'
  );
  writeFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  assert.deepEqual(inspectGitRepositoryStatus({ folder: repoDir }, [root]), {
    git: true,
    gitStatus: '有 Git 仓库',
    remoteKey: 'github.com/org/project',
  });

  // 2. Linked worktree pointing to main repo via gitdir + commondir
  const wtDir = path.join(root, 'repo-wt');
  const wtGitMeta = path.join(repoDir, '.git', 'worktrees', 'wt1');
  writeFile(path.join(wtGitMeta, 'gitdir'), path.join(wtDir, '.git') + '\n');
  writeFile(path.join(wtGitMeta, 'commondir'), '../..\n');
  writeFile(path.join(wtDir, '.git'), `gitdir: ${wtGitMeta}\n`);

  assert.deepEqual(inspectGitRepositoryStatus({ checkouts: [wtDir] }, [root]), {
    git: true,
    gitStatus: '有 Git，关联工作树',
    remoteKey: 'github.com/org/project',
  });

  // 3. Main repo with linked worktree (both via .git/worktrees and checkouts)
  assert.deepEqual(inspectGitRepositoryStatus({ folder: repoDir }, [root]), {
    git: true,
    gitStatus: '有 Git 仓库，含关联工作树',
    remoteKey: 'github.com/org/project',
  });
  assert.deepEqual(inspectGitRepositoryStatus({ checkouts: [repoDir, wtDir] }, [root]), {
    git: true,
    gitStatus: '有 Git 仓库，含关联工作树',
    remoteKey: 'github.com/org/project',
  });

  // 4. Child directory belonging to parent Git repository
  const subDir = path.join(repoDir, 'packages', 'sub');
  fs.mkdirSync(subDir, { recursive: true });
  assert.deepEqual(inspectGitRepositoryStatus({ folder: subDir }, [root]), {
    git: false,
    gitStatus: '属于父级 Git 仓库',
    remoteKey: null,
  });

  // 5. Directory without Git
  const noGitDir = path.join(root, 'plain-dir');
  fs.mkdirSync(noGitDir, { recursive: true });
  assert.deepEqual(inspectGitRepositoryStatus({ folder: noGitDir }, [root]), {
    git: false,
    gitStatus: '未检测到 Git',
    remoteKey: null,
  });

  // 6. Unreadable / missing / outside approvedRoots / symlink -> 待核对
  const missingDir = path.join(root, 'does-not-exist');
  assert.deepEqual(inspectGitRepositoryStatus({ folder: missingDir }, [root]), {
    git: null,
    gitStatus: '待核对',
    remoteKey: null,
  });
  assert.deepEqual(inspectGitRepositoryStatus({ folder: repoDir }, [path.join(root, 'other-approved')]), {
    git: null,
    gitStatus: '待核对',
    remoteKey: null,
  });

  const symProject = path.join(root, 'sym-project');
  fs.symlinkSync(repoDir, symProject);
  assert.deepEqual(inspectGitRepositoryStatus({ folder: symProject }, [root]), {
    git: null,
    gitStatus: '待核对',
    remoteKey: null,
  });

  const symGitRepo = path.join(root, 'sym-git-repo');
  fs.mkdirSync(symGitRepo, { recursive: true });
  fs.symlinkSync(path.join(repoDir, '.git'), path.join(symGitRepo, '.git'));
  assert.deepEqual(inspectGitRepositoryStatus({ folder: symGitRepo }, [root]), {
    git: null,
    gitStatus: '待核对',
    remoteKey: null,
  });

  // Symlinked .git/config must not be read for remoteKey
  const symConfigRepo = path.join(root, 'sym-config-repo');
  fs.mkdirSync(path.join(symConfigRepo, '.git'), { recursive: true });
  fs.symlinkSync(path.join(repoDir, '.git', 'config'), path.join(symConfigRepo, '.git', 'config'));
  assert.deepEqual(inspectGitRepositoryStatus({ folder: symConfigRepo }, [root]), {
    git: true,
    gitStatus: '有 Git 仓库',
    remoteKey: null,
  });
});

test('collectProjectConventions categorizes files, skips secrets/symlinks/nested roots, and scores 5-dimension rubric', t => {
  const root = makeTmpDir(t);
  const projA = path.join(root, 'proj-a');
  const nestedB = path.join(projA, 'packages', 'proj-b');

  // Software project A with rich rubric signals
  writeFile(path.join(projA, 'README.md'), '# Proj A');
  writeFile(path.join(projA, 'AGENTS.md'), 'rules');
  writeFile(path.join(projA, 'CHANGELOG.md'), 'v1.0.0');
  writeFile(path.join(projA, 'package.json'), '{}');
  writeFile(path.join(projA, 'package-lock.json'), '{}');
  writeFile(path.join(projA, 'src', 'index.js'), 'console.log(1);');
  writeFile(path.join(projA, 'test', 'app.test.js'), 'assert(1);');
  writeFile(path.join(projA, '.github', 'workflows', 'ci.yml'), 'on: push');
  writeFile(path.join(projA, 'releases', 'v1.0.md'), 'released');
  writeFile(path.join(projA, 'outputs', 'report.pdf'), 'non-empty-pdf');
  writeFile(path.join(projA, 'outputs', 'empty.md'), ''); // 0-byte file should not count in deliverables
  writeFile(path.join(projA, 'data', 'sample.csv'), 'a,b\n1,2\n');
  writeFile(path.join(projA, 'misc', 'notes.bin'), 'blob');
  writeFile(path.join(projA, '.env.example'), 'FOO=');

  // Skipped secrets, caches, symlinks, and nested project
  writeFile(path.join(projA, '.env'), 'SECRET=123');
  writeFile(path.join(projA, '.env.local'), 'SECRET=456');
  writeFile(path.join(projA, '.DS_Store'), 'junk');
  writeFile(path.join(projA, '.secrets', 'key.txt'), 'secret');
  writeFile(path.join(projA, 'node_modules', 'pkg', 'index.js'), 'ignored');
  writeFile(path.join(projA, '.git', 'HEAD'), 'ref: refs/heads/main');
  fs.symlinkSync(path.join(projA, 'outputs', 'report.pdf'), path.join(projA, 'outputs', 'link.pdf'));

  // Nested project B should be skipped when walking A
  writeFile(path.join(nestedB, 'src', 'b.py'), 'print(1)');
  writeFile(path.join(nestedB, 'deliverables', 'deck.pptx'), 'slides');

  // Umbrella dir
  const umbrellaDir = path.join(root, 'Documents');
  writeFile(path.join(umbrellaDir, 'notes.md'), 'hello');

  // Missing dir
  const missingDir = path.join(root, 'missing-proj');

  const projects = [
    { id: 'proj-a', path: projA, git: true },
    { id: 'proj-b', path: nestedB, git: false },
    { id: 'umbrella', path: umbrellaDir, workTags: ['资料总目录'] },
    { id: 'missing', path: missingDir },
  ];

  const map = collectProjectConventions(projects, { seconds: 10, approvedRoots: [root] });
  assert.equal(map.size, 4);

  const resA = map.get('proj-a');
  assert.equal(resA.conventions.fileStatus, 'complete');
  assert.equal(resA.files, 1); // only outputs/report.pdf (empty.md is 0 bytes, link.pdf is symlink)
  assert.equal(resA.strongEvidence, true);
  assert.equal(resA.conventions.score, 100);
  assert.equal(resA.conventions.rubric.length, 5);
  assert.deepEqual(
    resA.conventions.rubric.map(r => r.label),
    ['说明与入口', '流程可复现', '核验与验收', '结构与产物', '版本与变更']
  );
  for (const item of resA.conventions.rubric) {
    assert.equal(item.max, 20);
    assert.equal(item.points, 20);
  }
  assert.equal(resA.conventions.fileTypes['源码与脚本'], 2); // src/index.js, test/app.test.js
  assert.equal(resA.conventions.fileTypes['文档与论文'], 6); // README, AGENTS, CHANGELOG, releases/v1.0.md, outputs/report.pdf, outputs/empty.md
  assert.equal(resA.conventions.fileTypes['数据与表格'], 1); // data/sample.csv
  assert.equal(resA.conventions.fileTypes['配置'], 3); // package.json, package-lock.json, ci.yml
  assert.equal(resA.conventions.fileTypes['其它'], 2); // misc/notes.bin, .env.example
  assert.equal(resA.conventions.fileCount, 14);
  assert.ok(resA.conventions.skipped >= 7); // .git, node_modules, .secrets, proj-b, .env, .env.local, .DS_Store, link.pdf

  const resB = map.get('proj-b');
  assert.equal(resB.conventions.fileStatus, 'complete');
  assert.equal(resB.conventions.fileCount, 2);
  assert.equal(resB.files, 1);

  const resUmbrella = map.get('umbrella');
  assert.equal(resUmbrella.conventions.fileStatus, 'partial');
  assert.equal(resUmbrella.conventions.score, null);
  assert.deepEqual(resUmbrella.conventions.rubric, []);
  assert.equal(resUmbrella.conventions.fileCount, 1);
  assert.equal(resUmbrella.files, null);

  const resMissing = map.get('missing');
  assert.equal(resMissing.conventions.fileStatus, 'unavailable');
  assert.equal(resMissing.conventions.fileCount, null);
  assert.equal(resMissing.conventions.score, null);
  assert.deepEqual(resMissing.conventions.rubric, []);
  assert.equal(resMissing.files, null);
});

test('collectProjectConventions marks bounded walks as partial without losing counted floor', t => {
  const root = makeTmpDir(t);
  const bigDir = path.join(root, 'big-repo');
  for (let i = 0; i < 12; i++) {
    writeFile(path.join(bigDir, `file-${i}.js`), `const x = ${i};`);
  }
  const map = collectProjectConventions([{ id: 'big', path: bigDir }], {
    seconds: 10,
    maxEntries: 5,
    approvedRoots: [root],
  });
  const entry = map.get('big');
  assert.equal(entry.conventions.fileStatus, 'partial');
  assert.ok(entry.conventions.fileCount > 0 && entry.conventions.fileCount <= 5);
  assert.equal(entry.files, null); // partial with 0 deliverables keeps files unknown (null)
});

test('scoreProjectConventions supports research and production domain tags', () => {
  const study = scoreProjectConventions(
    { workTags: ['论文科研'], git: false },
    { '文档与论文': 3, '数据与表格': 1 },
    ['研究计划.md', 'docs/guide.md', 'experiments/run.py', 'data/datasets.md', 'paper/main.tex', 'paper/refs.bib']
  );
  assert.equal(study.score, 60);
  assert.equal(study.rubric[0].points, 20);
  assert.equal(study.rubric[1].points, 20);
  assert.equal(study.rubric[2].points, 0);
  assert.equal(study.rubric[3].points, 20);
  assert.equal(study.rubric[4].points, 0);

  const prod = scoreProjectConventions(
    { workTags: ['视频制作'], git: true },
    { '媒体资源': 2, '文档与论文': 2 },
    ['brief_v1.md', 'scripts/storyboard.md', 'deliverables/checklist.md', 'assets/cut.mp4']
  );
  assert.equal(prod.score, 60);
  assert.equal(prod.rubric[0].points, 10);
  assert.equal(prod.rubric[1].points, 20);
  assert.equal(prod.rubric[2].points, 0);
  assert.equal(prod.rubric[3].points, 20);
  assert.equal(prod.rubric[4].points, 10);
});

test('classifyProjectTier aligns with pipeline.py and rank.py rules including duplicates and null/0 handling', () => {
  // 1. Historical -> 先核对
  assert.equal(classifyProjectTier({ folder: '/x/a', main: 10, confirmed: 5, files: 3 }, 'historical').tier, '先核对');

  // 2. Umbrella & scratch -> 不建议单独导入
  assert.equal(classifyProjectTier({ folder: '/Users/mac/Documents', umbrella: true, main: 5, confirmed: 3, files: 10 }, 'live').tier, '不建议单独导入');
  assert.equal(classifyProjectTier({ folder: '/Users/mac/work/ws-smoke/demo', main: 5, confirmed: 3, files: 2 }, 'live').tier, '不建议单独导入');
  assert.equal(classifyProjectTier({ folder: '/Users/mac/proj-acceptance-12', main: 5, confirmed: 3, files: 2 }, 'live').tier, '不建议单独导入');

  // 3. Duplicate via gitCommonDir / remoteKey -> 建议归并
  const primary = { id: 'p1', name: 'MainRepo', folder: '/Users/mac/code/main-repo', main: 8, confirmed: 5, remoteKey: 'github.com/org/app', gitCommonDir: '/Users/mac/code/main-repo/.git', files: 2 };
  const worktreeDup = { id: 'p2', name: 'MainRepo WT', folder: '/Users/mac/worktrees/main-repo-feat', main: 2, confirmed: 1, remoteKey: 'github.com/org/app', gitCommonDir: '/Users/mac/code/main-repo/.git', files: 1 };
  const cloneDup = { id: 'p3', name: 'CloneRepo', folder: '/Users/mac/OpenBot/release-1.0/source', main: 12, confirmed: 10, remoteKey: 'github.com/org/app', gitCommonDir: '/Users/mac/OpenBot/release-1.0/source/.git', files: 1 };
  const context = { projects: [primary, worktreeDup, cloneDup] };

  assert.equal(classifyProjectTier(primary, 'live', context).tier, '优先导入');
  const dupRes2 = classifyProjectTier(worktreeDup, 'live', context);
  assert.equal(dupRes2.tier, '建议归并');
  assert.equal(dupRes2.duplicateName, 'MainRepo');
  const dupRes3 = classifyProjectTier(cloneDup, 'live', context);
  assert.equal(dupRes3.tier, '建议归并');
  assert.equal(dupRes3.duplicateName, 'MainRepo');

  // 4. GENERIC folder rules
  assert.equal(classifyProjectTier({ folder: '/Users/mac/new-chat', files: 0, git: false, evidence: '', main: 0 }, 'live').tier, '不建议单独导入');
  assert.equal(classifyProjectTier({ folder: '/Users/mac/untitled', files: 2, git: false, main: 1 }, 'live').tier, '先核对');
  assert.equal(classifyProjectTier({ folder: '/Users/mac/new-chat', files: 4, git: false, main: 3, confirmed: 2 }, 'live').tier, '按需导入');

  // 5. Core tiers + null vs 0 distinction
  assert.equal(classifyProjectTier({ folder: '/Users/mac/app1', main: 3, confirmed: 1, files: 1 }, 'live').tier, '优先导入');
  assert.equal(classifyProjectTier({ folder: '/Users/mac/app2', main: 2, confirmed: 2, files: 1 }, 'live').tier, '按需导入');
  assert.equal(classifyProjectTier({ folder: '/Users/mac/app3', main: 3, confirmed: 0, files: 1 }, 'live').tier, '按需导入');
  assert.equal(classifyProjectTier({ folder: '/Users/mac/app4', main: 0, confirmed: 0, git: true, files: 0 }, 'live').tier, '先核对');
  assert.equal(classifyProjectTier({ folder: '/Users/mac/app5', main: 0, confirmed: 0, git: false, files: 0 }, 'live').tier, '不建议单独导入');
  assert.equal(classifyProjectTier({ folder: '/Users/mac/app6', main: null, confirmed: null, git: false, files: null }, 'live').tier, '先核对');
});

test('rankTemplateProjects sorts by exact multi-key comparator without mutating null fields', () => {
  const rows = [
    { id: 'e', tier: '不建议单独导入', main: 0, confirmed: 0, recent: 0, latestMs: 1000, folder: '/z/a' },
    { id: 'd1', tier: '优先导入', main: 5, confirmed: 2, recent: 1, latestMs: 500, folder: '/b/Proj' },
    { id: 'd2', tier: '优先导入', main: 5, confirmed: 2, recent: 1, latestMs: 500, folder: '/b/proj' },
    { id: 'c', tier: '优先导入', main: 5, confirmed: 3, recent: 0, latestMs: 100, folder: '/c/app' },
    { id: 'nulls', tier: '先核对', main: null, confirmed: null, recent: null, latestMs: null, folder: '/a/nulls' },
    { id: 'nonzero', tier: '先核对', main: 1, confirmed: 0, recent: 0, latestMs: 0, folder: '/z/one' },
    { id: 'mid', tier: '按需导入', main: 2, confirmed: 1, recent: 2, latestMs: 900, folder: '/m/mid' },
  ];

  const ranked = rankTemplateProjects(rows);
  assert.deepEqual(
    ranked.map(r => r.id),
    ['c', 'd1', 'd2', 'mid', 'nonzero', 'nulls', 'e']
  );
  assert.deepEqual(ranked.map(r => r.rank), [1, 2, 3, 4, 5, 6, 7]);

  const nullRow = ranked.find(r => r.id === 'nulls');
  assert.equal(nullRow.main, null);
  assert.equal(nullRow.confirmed, null);
  assert.equal(nullRow.recent, null);
  assert.equal(nullRow.latestMs, null);
});

test('classifySessionImport and summarizeSessionImports preserve unknown nulls and distinguish resume vs readonly', () => {
  const resumeRow = {
    id: 'r1', tier: '优先导入', main: 5, confirmed: 3, sessionTotal: 9, files: 2,
  };
  const readonlyRow = {
    id: 'r2', tier: '先核对', main: 2, confirmed: 1, sessionTotal: 4, files: 1,
  };
  const pendingRow = {
    id: 'r3', tier: '先核对', main: null, confirmed: null, sessionTotal: null,
  };
  const historicalRow = {
    id: 'r4', tier: '优先导入', main: 4, confirmed: 2, sessionTotal: 6, files: 2,
  };

  const g1 = classifySessionImport(resumeRow, 'live');
  assert.equal(g1.mode, 'resume');
  assert.equal(g1.resumeSessions, 3);
  assert.equal(g1.readonlySessions, 6);

  const g2 = classifySessionImport(readonlyRow, 'live');
  assert.equal(g2.mode, 'readonly');
  assert.equal(g2.resumeSessions, 0);
  assert.equal(g2.readonlySessions, 4);

  const g3 = classifySessionImport(pendingRow, 'live');
  assert.equal(g3.mode, 'pending');
  assert.equal(g3.resumeSessions, null);
  assert.equal(g3.readonlySessions, null);

  const g4 = classifySessionImport(historicalRow, 'historical');
  assert.equal(g4.mode, 'pending');
  assert.equal(g4.resumeSessions, null);

  const enriched = [
    { ...resumeRow, sessionImportMode: g1.mode, resumeSessions: g1.resumeSessions, readonlySessions: g1.readonlySessions },
    { ...readonlyRow, sessionImportMode: g2.mode, resumeSessions: g2.resumeSessions, readonlySessions: g2.readonlySessions },
    { ...pendingRow, sessionImportMode: g3.mode, resumeSessions: g3.resumeSessions, readonlySessions: g3.readonlySessions },
  ];
  assert.deepEqual(summarizeSessionImports(enriched), {
    resumeProjectCount: 1,
    readonlyProjectCount: 1,
    pendingProjectCount: 1,
    resumeSessionTotal: 3,
    readonlySessionTotal: 10,
    pendingSessionTotal: null,
  });

  // No pending projects -> pendingSessionTotal stays null (not 0)
  assert.deepEqual(summarizeSessionImports(enriched.slice(0, 2)), {
    resumeProjectCount: 1,
    readonlyProjectCount: 1,
    pendingProjectCount: 0,
    resumeSessionTotal: 3,
    readonlySessionTotal: 10,
    pendingSessionTotal: null,
  });

  // Empty array -> all null
  assert.deepEqual(summarizeSessionImports([]), {
    resumeProjectCount: null,
    readonlyProjectCount: null,
    pendingProjectCount: null,
    resumeSessionTotal: null,
    readonlySessionTotal: null,
    pendingSessionTotal: null,
  });
});

test('computeSharedRoles groups only eligible tiers with >= 2 distinct projects and never overwrites existing profile', () => {
  const existingBotProfile = { id: 'custom', title: '已有工程 BOT' };
  const rows = [
    {
      id: 'p1', rank: 1, name: 'Alpha', folder: '/code/alpha', tier: '优先导入',
      gitCommonDir: '/code/alpha/.git',
      markers: ['package.json'], workTags: ['工程开发'], scripts: ['test:e2e'],
      profile: existingBotProfile,
    },
    {
      id: 'p2', rank: 2, name: 'Beta', folder: '/code/beta', tier: '按需导入',
      markers: ['pyproject.toml'], workTags: ['工程开发'],
    },
    {
      id: 'p3', rank: 3, name: 'PaperOne', folder: '/research/one', tier: '优先导入',
      workTags: ['论文科研'],
    },
    {
      // Only 1 eligible project for research because p4 is '先核对' -> research must NOT form sharedRole
      id: 'p4', rank: 4, name: 'PaperTwo', folder: '/research/two', tier: '先核对',
      workTags: ['论文科研'],
    },
    {
      // Duplicate checkout with same gitCommonDir as p1 must NOT count as a second distinct project for quality
      id: 'p5', rank: 5, name: 'Alpha WT', folder: '/wt/alpha', tier: '优先导入',
      gitCommonDir: '/code/alpha/.git', scripts: ['test:e2e'],
    },
  ];

  const sharedRoles = computeSharedRoles(rows, starterProfiles);
  assert.equal(sharedRoles.length, 1);
  assert.equal(sharedRoles[0].profileId, 'engineering');
  assert.deepEqual(sharedRoles[0].projectRanks, [1, 2]);
  assert.equal(sharedRoles[0].profile.avatarKey, 'studio-t1');

  // p1 keeps its existing profile intact while also receiving initialProfile + sharedRecommendations
  assert.deepEqual(rows[0].profile, existingBotProfile);
  assert.equal(rows[0].initialProfile.id, 'engineering');
  assert.equal(rows[0].sharedRecommendations[0].profileId, 'engineering');
  assert.equal(rows[1].initialProfile.id, 'engineering');
  assert.equal(rows[1].profile, undefined);

  // p3 and p4 do not get shared role
  assert.deepEqual(rows[2].sharedRecommendations, []);
  assert.equal(rows[2].initialProfile, undefined);
  assert.deepEqual(rows[3].sharedRecommendations, []);
});
