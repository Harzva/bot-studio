'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const registry = require('../src/bot-skill-registry');
const Context = require('../src/context');
const Tasks = require('../src/tasks');

function mkTempDir(t, prefix = 'openbot-skill-reg-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSkill(baseDir, slug, content, { withScripts = false } = {}) {
  const skillDir = path.join(baseDir, slug);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), content, 'utf8');
  if (withScripts) {
    fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'scripts', 'run.py'), 'print("ok")\n', 'utf8');
  }
  return skillDir;
}

test('slugifySkill produces deterministic lowercase ASCII/CJK-safe slugs and hash16 fallback', () => {
  assert.equal(registry.slugifySkill('Omini'), 'omini');
  assert.equal(registry.slugifySkill('Code Review!'), 'code-review');
  assert.equal(registry.slugifySkill('youtube_to-bilibili v2'), 'youtube_to-bilibili-v2');
  assert.equal(registry.slugifySkill('查天气'), '查天气');
  assert.equal(registry.slugifySkill('竞品调研 (PRO)'), '竞品调研-pro');
  assert.equal(registry.slugifySkill('../../../etc/passwd'), 'etc-passwd');

  const emptySlug = registry.slugifySkill('');
  const punctSlug = registry.slugifySkill('!!!...???');
  assert.match(emptySlug, /^skill_[a-f0-9]{16}$/);
  assert.match(punctSlug, /^skill_[a-f0-9]{16}$/);
  assert.equal(registry.slugifySkill('!!!...???'), punctSlug);

  const longSlug = registry.slugifySkill('a'.repeat(150));
  assert.ok(longSlug.length <= 96);
  assert.match(longSlug, /^a+-[a-f0-9]{8}$/);
});

test('parseSkillMarkdown parses YAML frontmatter, strips bidi/NUL, enforces 1 MiB limit, and detects requiresLocalCli', () => {
  const md = [
    '\uFEFF---',
    'name: "Omini Helper\u202E"',
    'description: >-',
    '  Multi-line description',
    '  with\u0000 control chars.',
    'triggers:',
    '  - omini',
    '  - "critic review"',
    'keywords: [audit, omini]',
    'disable-model-invocation: true',
    'metadata:',
    '  version: "1.0.0"',
    '---',
    '',
    '# Omini Helper',
    'Run `scripts/omini.py` via bash terminal.',
    '```bash',
    'omini doctor',
    '```'
  ].join('\n');

  const parsed = registry.parseSkillMarkdown(md, 'fallback');
  assert.equal(parsed.name, 'Omini Helper');
  assert.equal(parsed.slug, 'omini-helper');
  assert.equal(parsed.description, 'Multi-line description with control chars.');
  assert.deepEqual(parsed.triggers, ['omini', 'critic review', 'audit']);
  assert.equal(parsed.disableModelInvocation, true);
  assert.equal(parsed.requiresLocalCli, true);
  assert.ok(!/[\u0000\u202E]/.test(parsed.body + parsed.description + parsed.name));

  // Pure non-CLI skill
  const pureDesign = registry.parseSkillMarkdown(
    '---\nname: design-guide\ndescription: Typography and color hierarchy rules.\n---\nUse generous whitespace.',
    'design-guide'
  );
  assert.equal(pureDesign.requiresLocalCli, false);
  assert.equal(pureDesign.disableModelInvocation, false);

  // Fallback slug when frontmatter has no name
  const noFm = registry.parseSkillMarkdown('Plain body without heading', 'custom-fallback');
  assert.equal(noFm.slug, 'custom-fallback');

  // 1 MiB byte cap enforcement
  const oversized = 'x'.repeat(registry.MAX_SKILL_BYTES + 1);
  assert.throws(() => registry.parseSkillMarkdown(oversized, 'too-big'), { code: 'SKILL_FILE_TOO_LARGE' });
});

test('scanSkillDirectoryReadOnly handles legitimate symlinks while guarding cycles, depth, >1MiB, and project escapes', t => {
  const root = mkTempDir(t);
  const agentsDir = path.join(root, 'agents-skills');
  const codexDir = path.join(root, 'codex-skills');
  const projectDir = path.join(root, 'project');
  const outsideDir = path.join(root, 'outside-secret');
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'skills'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'SKILL.md'), '---\nname: secret\n---\nLEAKED_SECRET\n', 'utf8');

  writeSkill(agentsDir, 'omini', '---\nname: omini\ndescription: Run local omini\n---\nUse `scripts/omini.py`', { withScripts: true });
  writeSkill(agentsDir, 'oversized', 'a'.repeat(registry.MAX_SKILL_BYTES + 50));

  // Legitimate symlink ~/.codex/skills/omini -> ~/.agents/skills/omini
  fs.symlinkSync(path.join(agentsDir, 'omini'), path.join(codexDir, 'omini'));

  // Symlink cycle: cycle-a -> cycle-b -> cycle-a
  fs.symlinkSync(path.join(codexDir, 'cycle-b'), path.join(codexDir, 'cycle-a'));
  fs.symlinkSync(path.join(codexDir, 'cycle-a'), path.join(codexDir, 'cycle-b'));

  // Excessive symlink depth (> MAX_SYMLINK_DEPTH) using intermediate hop directory
  const hopsDir = path.join(root, 'hops');
  fs.mkdirSync(hopsDir, { recursive: true });
  let hop = path.join(agentsDir, 'omini');
  for (let i = 0; i <= registry.MAX_SYMLINK_DEPTH; i++) {
    const link = path.join(hopsDir, `hop-${i}`);
    fs.symlinkSync(hop, link);
    hop = link;
  }
  fs.symlinkSync(hop, path.join(codexDir, 'deep-too-far'));

  // Dangling symlink & dot-folder
  fs.symlinkSync(path.join(root, 'does-not-exist'), path.join(codexDir, 'dangling'));
  writeSkill(codexDir, '.system', '---\nname: system\n---\nHidden');

  const codexScanned = registry.scanSkillDirectoryReadOnly(codexDir, 'agent-native');
  assert.equal(codexScanned.length, 1);
  assert.equal(codexScanned[0].slug, 'omini');
  assert.equal(codexScanned[0].requiresLocalCli, true);
  assert.equal(codexScanned[0].isSymlink, true);
  assert.ok(codexScanned.skipped.some(s => s.reason === 'SYMLINK_CYCLE'));
  assert.ok(codexScanned.skipped.some(s => s.reason === 'SYMLINK_DEPTH_EXCEEDED'));

  const poolScanned = registry.scanSkillDirectoryReadOnly(agentsDir, 'pool');
  assert.equal(poolScanned.length, 1);
  assert.ok(poolScanned.skipped.some(s => s.entry === 'oversized' && s.reason === 'FILE_TOO_LARGE'));

  // Project scan blocks symlink escaping outside project root
  fs.symlinkSync(outsideDir, path.join(projectDir, 'skills', 'evil-escape'));
  writeSkill(projectDir, path.join('skills', 'good-proj'), '---\nname: good-proj\ndescription: Project skill\n---\nSafe body');
  const projScanned = registry.scanSkillDirectoryReadOnly(path.join(projectDir, 'skills'), 'project', {
    allowedRoots: [projectDir]
  });
  assert.equal(projScanned.length, 1);
  assert.equal(projScanned[0].slug, 'good-proj');
  assert.ok(projScanned.skipped.some(s => s.entry === 'evil-escape' && s.reason === 'SYMLINK_OUTSIDE_ROOT'));
});

test('listSkillsForBot enforces precedence, disabledSkillIds, manualOnly pool, and isPersonalLocal isolation', t => {
  const root = mkTempDir(t);
  const homeDir = path.join(root, 'home');
  const codexHomePath = path.join(root, 'codex-home');
  const projectRoot = path.join(root, 'repo');

  writeSkill(path.join(homeDir, '.agents', 'skills'), 'omini', '---\nname: omini\ndescription: Pool omini\n---\nPool body', { withScripts: true });
  writeSkill(path.join(homeDir, '.agents', 'skills'), 'shared-override', '---\nname: shared-override\ndescription: Pool version\n---\nPool');
  writeSkill(path.join(homeDir, '.codex', 'skills'), 'omini', '---\nname: omini\ndescription: Codex native omini\n---\nNative');
  writeSkill(path.join(homeDir, '.claude', 'skills'), 'claude-only', '---\nname: claude-only\ndescription: Claude native\n---\nClaude');
  writeSkill(path.join(codexHomePath, 'skills'), 'home-native', '---\nname: home-native\ndescription: Bound Codex Home\n---\nBound');

  writeSkill(path.join(projectRoot, 'skills'), 'shared-override', '---\nname: shared-override\ndescription: Project version\n---\nProj');
  writeSkill(path.join(projectRoot, '.agents', 'skills'), 'shared-override', '---\nname: shared-override\ndescription: DotAgents version\n---\nDotAgents');
  writeSkill(path.join(projectRoot, '.agents', 'skills'), 'proj-tool', '---\nname: proj-tool\ndescription: Repo helper\n---\nRepo body');

  const bot = {
    id: 'bot_personal',
    skills: [
      { id: 'sk_1', name: 'shared-override', desc: 'Bot private override' },
      { id: 'sk_disabled', name: 'disabled-card', desc: 'Should be excluded' }
    ],
    attachedLocalSkills: ['omini'],
    disabledSkillIds: ['sk_disabled']
  };
  const state = {
    shared: {
      skills: [{ id: 'sh_1', name: 'shared-card', desc: 'From state.shared.skills' }]
    }
  };

  const personalRes = registry.listSkillsForBot({
    bot,
    state,
    projectRoots: [projectRoot],
    homeDir,
    codexHomePath,
    isPersonalLocal: true
  });

  assert.equal(personalRes.ok, true);
  assert.equal(personalRes.isPersonalLocal, true);
  assert.deepEqual(Object.keys(personalRes.layers).sort(), ['agentNative', 'enabled', 'pool']);

  const enabledSlugs = personalRes.layers.enabled.map(s => s.slug);
  assert.deepEqual(enabledSlugs, ['shared-override', 'omini', 'proj-tool']);
  assert.equal(personalRes.allBySlug['shared-override'].sourceKind, 'bot');
  assert.equal(personalRes.allBySlug['shared-override'].desc, 'Bot private override');
  assert.equal(personalRes.disabled.length, 1);
  assert.equal(personalRes.disabled[0].slug, 'disabled-card');

  // Pool items always manualOnly: true, autoDisclose: false
  assert.ok(personalRes.layers.pool.length >= 3);
  for (const p of personalRes.layers.pool) {
    assert.equal(p.manualOnly, true);
    assert.equal(p.autoDisclose, false);
  }
  assert.equal(personalRes.layers.pool.find(p => p.slug === 'omini').attached, true);
  assert.equal(personalRes.layers.pool.find(p => p.slug === 'shared-card').attached, false);

  // Agent native read-only flags & overriddenByBot
  const nativeOmini = personalRes.layers.agentNative.find(s => s.slug === 'omini');
  assert.equal(nativeOmini.readOnly, true);
  assert.equal(nativeOmini.overriddenByBot, true);
  assert.equal(personalRes.layers.agentNative.find(s => s.slug === 'claude-only').overriddenByBot, false);
  assert.ok(personalRes.shadowed.some(s => s.slug === 'shared-override' && s.layer === 'project'));

  // Organization / space Bot: pool MUST be strictly empty (zero ~/.agents/skills or state.shared.skills)
  const orgRes = registry.listSkillsForBot({
    bot: { id: 'bot_org', orgSpaceId: 'space_1', skills: [{ id: 's1', name: 'org-skill', desc: 'Org' }], attachedLocalSkills: ['omini'] },
    state,
    projectRoots: [projectRoot],
    homeDir,
    codexHomePath,
    isPersonalLocal: false
  });
  assert.equal(orgRes.isPersonalLocal, false);
  assert.deepEqual(orgRes.layers.pool, []);
  assert.equal(orgRes.allBySlug['shared-card'], undefined);
  assert.equal(orgRes.layers.enabled.some(s => s.slug === 'omini'), false);

  // Remote/node Bot: both pool and agentNative MUST be empty
  const remoteRes = registry.listSkillsForBot({
    bot: { id: 'bot_remote', executionLocation: 'remote', nodeHostId: 'node_1', skills: [] },
    state,
    projectRoots: [projectRoot],
    homeDir,
    codexHomePath,
    isPersonalLocal: false
  });
  assert.deepEqual(remoteRes.layers.pool, []);
  assert.deepEqual(remoteRes.layers.agentNative, []);
});

test('parseExplicitSlashTokens extracts /slug at start, middle, and end while ignoring URLs, paths, and code fences', () => {
  const known = new Set(['omini', 'agent-routing', 'code-review', '查天气']);

  assert.deepEqual(registry.parseExplicitSlashTokens('/omini 帮我核对方案', known), {
    slugs: ['omini'],
    cleanedText: '帮我核对方案'
  });

  assert.deepEqual(registry.parseExplicitSlashTokens('用派Agent去做个任务 /omini', known), {
    slugs: ['omini'],
    cleanedText: '用派Agent去做个任务'
  });

  assert.deepEqual(registry.parseExplicitSlashTokens('先用 /agent-routing 再用 /omini 完成，最后 /omini 总结', known), {
    slugs: ['agent-routing', 'omini'],
    cleanedText: '先用 再用 完成，最后 总结'
  });

  assert.deepEqual(registry.parseExplicitSlashTokens('请帮忙/查天气一下', known), {
    slugs: ['查天气'],
    cleanedText: '请帮忙一下'
  });

  const noisy = [
    '参考 https://example.com/omini 和 http://localhost:3000/agent-routing',
    '路径 /Users/mac/omini 和 /Volumes/SanDisk/OpenBot/code-review',
    '行内代码 `/omini` 不算',
    '```bash',
    '/omini --help',
    '/code-review',
    '```',
    '只有末尾这句生效 /code-review'
  ].join('\n');

  const parsedNoisy = registry.parseExplicitSlashTokens(noisy, known);
  assert.deepEqual(parsedNoisy.slugs, ['code-review']);
  assert.ok(parsedNoisy.cleanedText.includes('https://example.com/omini'));
  assert.ok(parsedNoisy.cleanedText.includes('/Users/mac/omini'));
  assert.ok(parsedNoisy.cleanedText.includes('`/omini`'));
  assert.ok(!parsedNoisy.cleanedText.endsWith('/code-review'));
});

test('materializeBotSkills writes atomic non-symlink copies, tracks manifestHash, prunes removed slugs, and refuses symlinks', t => {
  const userDataDir = mkTempDir(t);
  const res1 = registry.materializeBotSkills({
    botId: 'bot_mat',
    userDataDir,
    skills: [
      { slug: 'alpha', name: 'Alpha', body: '# Alpha\nDo A', layer: 'bot', sourceKind: 'bot' },
      { slug: 'beta', name: 'Beta', body: '# Beta\nDo B', layer: 'project', sourceKind: 'project', requiresLocalCli: true }
    ]
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.materialized.length, 2);
  assert.match(res1.manifestHash, /^[a-f0-9]{64}$/);

  const alphaMd = path.join(res1.rootDir, 'alpha', 'SKILL.md');
  assert.equal(fs.lstatSync(alphaMd).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(alphaMd).isFile(), true);
  const manifest = JSON.parse(fs.readFileSync(res1.manifestPath, 'utf8'));
  assert.equal(manifest.manifestHash, res1.manifestHash);
  assert.ok(manifest.entries.alpha && manifest.entries.beta);

  // Re-running with identical input produces identical manifestHash
  const resSame = registry.materializeBotSkills({
    botId: 'bot_mat',
    userDataDir,
    skills: [
      { slug: 'alpha', name: 'Alpha', body: '# Alpha\nDo A', layer: 'bot', sourceKind: 'bot' },
      { slug: 'beta', name: 'Beta', body: '# Beta\nDo B', layer: 'project', sourceKind: 'project', requiresLocalCli: true }
    ]
  });
  assert.equal(resSame.manifestHash, res1.manifestHash);

  // Empty skills on fresh userDataDir creates no directories/files and returns manifestHash: null
  const freshUserData = mkTempDir(t, 'openbot-empty-mat-');
  const resEmpty = registry.materializeBotSkills({ botId: 'bot_zero', userDataDir: freshUserData, skills: [] });
  assert.deepEqual(resEmpty, {
    ok: true,
    rootDir: null,
    manifestPath: null,
    manifestHash: null,
    materialized: [],
    pruned: []
  });
  assert.equal(fs.existsSync(path.join(freshUserData, 'runtime-skills')), false);

  // Removing beta prunes runtime-skills/<botId>/beta
  const resPruned = registry.materializeBotSkills({
    botId: 'bot_mat',
    userDataDir,
    skills: [{ slug: 'alpha', name: 'Alpha', body: '# Alpha\nDo A', layer: 'bot', sourceKind: 'bot' }]
  });
  assert.deepEqual(resPruned.pruned, ['beta']);
  assert.equal(fs.existsSync(path.join(res1.rootDir, 'beta')), false);
  assert.notEqual(resPruned.manifestHash, res1.manifestHash);

  // Symlink planted under runtime-skills is strictly refused
  const outside = path.join(userDataDir, 'outside-target');
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(res1.rootDir, 'evil-link'));
  assert.throws(() => registry.materializeBotSkills({
    botId: 'bot_mat',
    userDataDir,
    skills: [{ slug: 'alpha', name: 'Alpha', body: '# Alpha\nDo A' }]
  }), { code: 'SKILL_MATERIALIZE_SYMLINK_REFUSED' });

  // Pruning down to 0 skills removes manifest + empty botRoot and returns null manifestHash/rootDir
  fs.unlinkSync(path.join(res1.rootDir, 'evil-link'));
  const resPrunedToZero = registry.materializeBotSkills({ botId: 'bot_mat', userDataDir, skills: [] });
  assert.deepEqual(resPrunedToZero.pruned, ['alpha']);
  assert.equal(resPrunedToZero.manifestHash, null);
  assert.equal(resPrunedToZero.rootDir, null);
  assert.equal(resPrunedToZero.manifestPath, null);
  assert.equal(fs.existsSync(res1.rootDir), false);
});

test('resolveTurnSkills handles progressive disclosure, Top-3 autoMatch, explicit /slug, isolation, and tool-less advisories', t => {
  const root = mkTempDir(t);
  const homeDir = path.join(root, 'home');
  const userDataDir = path.join(root, 'userdata');

  writeSkill(path.join(homeDir, '.agents', 'skills'), 'omini', '---\nname: omini\ndescription: Local Omini CLI\n---\nRun `omini ask` in terminal.', { withScripts: true });
  writeSkill(path.join(homeDir, '.agents', 'skills'), 'pool-secret', '---\nname: pool-secret\ndescription: Never auto-disclosed\n---\nSecret pool instructions');

  const bot = {
    id: 'bot_turn',
    skills: [
      { id: 's1', name: 'k8s-deploy', desc: '---\nname: k8s-deploy\ndescription: Kubernetes deploy helper\ntriggers: [kubectl, deploy]\n---\nRun kubectl rollout status.' },
      { id: 's2', name: 'db-migrate', desc: '---\nname: db-migrate\ndescription: Database schema migrations\ntriggers: [sql, migrate]\n---\nRun schema diff first.' },
      { id: 's3', name: 'perf-trace', desc: '---\nname: perf-trace\ndescription: Flamegraph CPU profiling\ntriggers: [profile, cpu]\n---\nCapture flamegraph.' },
      { id: 's4', name: 'release-notes', desc: '---\nname: release-notes\ndescription: Generate changelog\ntriggers: [changelog, release]\n---\nGroup commits by feat/fix.' },
      { id: 's5', name: 'hidden-manual', desc: '---\nname: hidden-manual\ndescription: Manual only skill\ndisable-model-invocation: true\n---\nManual body.' }
    ]
  };

  // 1. Auto-match Top-3 without touching unattached pool
  const autoTurn = registry.resolveTurnSkills({
    bot,
    userDataDir,
    homeDir,
    isPersonalLocal: true,
    userText: 'Please deploy kubectl, migrate sql, profile cpu, and write release changelog',
    botHasExecutionTools: true
  });
  assert.equal(autoTurn.catalogForPrompt.some(s => s.slug === 'pool-secret'), false);
  assert.equal(autoTurn.catalogForPrompt.some(s => s.slug === 'hidden-manual'), false);
  assert.equal(autoTurn.autoMatched.length, 3);
  assert.equal(autoTurn.explicitResolved.length, 0);
  assert.equal(autoTurn.extraSkillRoots.length, 1);
  assert.ok(autoTurn.promptBlock.includes('## 可用技能'));
  assert.ok(autoTurn.promptBlock.includes('## 本轮自动匹配技能正文'));
  assert.ok(!autoTurn.promptBlock.includes('Secret pool instructions'));

  // 2. Explicit `/omini` at end on pure-chat tool-less Bot -> injects omini + capability advisory
  const pureChatTurn = registry.resolveTurnSkills({
    bot,
    userDataDir,
    homeDir,
    isPersonalLocal: true,
    userText: '用派Agent去做个任务 /omini',
    botHasExecutionTools: false
  });
  assert.deepEqual(pureChatTurn.explicitResolved.map(s => s.slug), ['omini']);
  assert.equal(pureChatTurn.cleanedUserText, '用派Agent去做个任务');
  assert.equal(pureChatTurn.capabilityAdvisories.length, 1);
  assert.equal(pureChatTurn.capabilityAdvisories[0].code, 'SKILL_REQUIRES_LOCAL_CLI');
  assert.equal(pureChatTurn.receipts.some(r => r.slug === 'omini' && r.mode === 'explicit'), true);
  assert.ok(pureChatTurn.promptBlock.includes('## 本轮显式指定技能（高优先级）'));
  assert.ok(pureChatTurn.promptBlock.includes('## 技能执行能力提示'));

  // 3. Explicit capsule without /slug in text + zero history replay
  const capsuleTurn = registry.resolveTurnSkills({
    bot,
    userDataDir,
    homeDir,
    isPersonalLocal: true,
    userText: '继续刚才的话题',
    explicitSkills: [{ slug: 'omini', name: 'omini' }],
    botHasExecutionTools: true
  });
  assert.deepEqual(capsuleTurn.explicitResolved.map(s => s.slug), ['omini']);
  assert.equal(capsuleTurn.capabilityAdvisories.length, 0);
  assert.equal(capsuleTurn.codexSkillInputs.length, 1);
  assert.equal(capsuleTurn.codexSkillInputs[0].type, 'skill');
  assert.ok(fs.existsSync(capsuleTurn.codexSkillInputs[0].path));

  // 4. Slash-only prompt "/omini" leaves cleanedText empty and does NOT auto-match unrelated skills mentioning "omini"
  const botWithOminiMention = {
    id: 'bot_slash_only',
    skills: [
      { id: 's_mention', name: 'gateway-notes', desc: '---\nname: gateway-notes\ndescription: Notes about omini gateway\ntriggers: [omini]\n---\nGateway notes.' }
    ]
  };
  const slashOnlyTurn = registry.resolveTurnSkills({
    bot: botWithOminiMention,
    userDataDir,
    homeDir,
    isPersonalLocal: true,
    userText: '/omini',
    botHasExecutionTools: true
  });
  assert.deepEqual(slashOnlyTurn.explicitResolved.map(s => s.slug), ['omini']);
  assert.equal(slashOnlyTurn.cleanedUserText, '');
  assert.deepEqual(slashOnlyTurn.autoMatched, []);

  // 5. 0-skill Bot returns null skillManifestHash and [] extraSkillRoots (warmKey invariance)
  const zeroSkillUserData = mkTempDir(t, 'openbot-zero-turn-');
  const zeroTurn = registry.resolveTurnSkills({
    bot: { id: 'bot_zero_turn', skills: [] },
    userDataDir: zeroSkillUserData,
    homeDir,
    isPersonalLocal: true,
    userText: 'hello world',
    botHasExecutionTools: true
  });
  assert.equal(zeroTurn.skillManifestHash, null);
  assert.deepEqual(zeroTurn.extraSkillRoots, []);
  assert.equal(fs.existsSync(path.join(zeroSkillUserData, 'runtime-skills')), false);

  // 6. Org Bot cannot invoke host ~/.agents/skills/omini even via /omini
  const orgTurn = registry.resolveTurnSkills({
    bot: { id: 'bot_org_1', orgSpaceId: 'space_1', skills: [] },
    userDataDir,
    homeDir,
    isPersonalLocal: false,
    userText: '帮我运行 /omini',
    explicitSkills: ['omini'],
    botHasExecutionTools: true
  });
  assert.deepEqual(orgTurn.explicitResolved, []);
  assert.deepEqual(orgTurn.extraSkillRoots, []);
  assert.deepEqual(orgTurn.codexSkillInputs, []);
  assert.equal(orgTurn.promptBlock, '');
});

test('src/context.js remains pure browser-safe UMD and performs progressive disclosure + explicitSkillBlock', () => {
  const srcContext = fs.readFileSync(path.join(__dirname, '..', 'src', 'context.js'), 'utf8');
  assert.equal(/\brequire\s*\(\s*['"]node:/.test(srcContext), false, 'context.js must not import node:*');

  const sandbox = { console };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'bot-directory-context.js'), 'utf8'), sandbox);
  vm.runInContext(srcContext, sandbox);
  assert.equal(typeof sandbox.GrokContext.assemble, 'function');

  const bigBody = (tag) => `---\nname: ${tag}\ndescription: Summary for ${tag}\ntriggers: [${tag}]\n---\n` + `DETAILED_BODY_${tag} `.repeat(30);
  const bot = {
    id: 'b_ctx',
    persona: 'Helpful',
    disabledSkillIds: ['skip-me'],
    skills: [
      { id: 'tiny', name: '查天气', desc: '查实时天气' },
      { id: 'skip-me', name: 'skip-me', desc: 'NEVER_APPEAR' },
      { id: 'k1', name: 'alpha-skill', desc: bigBody('alpha') },
      { id: 'k2', name: 'beta-skill', desc: bigBody('beta') },
      { id: 'k3', name: 'gamma-skill', desc: bigBody('gamma') },
      { id: 'k4', name: 'delta-skill', desc: bigBody('delta') }
    ],
    messages: [{ role: 'user', text: 'Please use alpha and beta today' }]
  };

  const assembled = sandbox.GrokContext.assemble(bot, {
    returnEvidence: true,
    explicitSkillBlock: '## 本轮显式指定技能（高优先级）\n### omini (/omini)\nExplicit instruction body'
  });

  const sys0 = assembled.messages[0].content;
  assert.ok(sys0.includes('## 可用技能'));
  assert.ok(sys0.includes('查天气 (/查天气)：查实时天气'));
  assert.ok(sys0.includes('DETAILED_BODY_alpha'));
  assert.ok(sys0.includes('DETAILED_BODY_beta'));
  assert.equal(sys0.includes('DETAILED_BODY_gamma'), false, 'unmatched large body must stay collapsed');
  assert.equal(sys0.includes('DETAILED_BODY_delta'), false, 'unmatched large body must stay collapsed');
  assert.equal(sys0.includes('NEVER_APPEAR'), false, 'disabled skill must be excluded');

  assert.ok(assembled.messages.some(m => m.role === 'system' && m.content.includes('Explicit instruction body')));
  assert.ok(assembled.layers.some(l => l.key === 'skills'));
  assert.ok(assembled.layers.some(l => l.key === 'explicitSkills'));
  assert.ok(assembled.evidence.some(e => e.key === 'skills' && e.sourceObject && e.sourceObject.kind === 'skill'));
  assert.ok(assembled.evidence.some(e => e.key === 'explicitSkills'));
});

test('src/tasks.js supports progressive skill disclosure and task.explicitSkills / options.explicitSkillBlock', () => {
  const bigDesc = (name, kw) => `---\nname: ${name}\ndescription: Desc ${name}\ntriggers: [${kw}]\n---\n` + `LONG_TASK_BODY_${name} `.repeat(30);
  const bot = {
    id: 'bot_task',
    name: 'Worker',
    persona: 'Concise',
    disabledSkillIds: ['disabled-skill'],
    skills: [
      { id: 'tiny', name: '竞品调研', desc: '按定价/功能/渠道对比' },
      { id: 'd1', name: 'disabled-skill', desc: 'SHOULD_NOT_SHOW' },
      { id: 'l1', name: 'sql-audit', desc: bigDesc('sql-audit', 'postgres') },
      { id: 'l2', name: 'css-audit', desc: bigDesc('css-audit', 'stylesheet') }
    ]
  };
  const task = Tasks.newTask({
    botId: 'bot_task',
    title: '检查 postgres 查询',
    instruction: '优化慢 SQL',
    explicitSkills: [{ slug: 'omini', name: 'omini', body: 'RUN_OMINI_EXPLICIT' }]
  });

  const prompt = Tasks.composeDispatchPrompt({ bot, task });
  assert.ok(prompt.includes('竞品调研'));
  assert.ok(prompt.includes('LONG_TASK_BODY_sql-audit'));
  assert.equal(prompt.includes('LONG_TASK_BODY_css-audit'), false);
  assert.equal(prompt.includes('SHOULD_NOT_SHOW'), false);
  assert.ok(prompt.includes('本轮显式指定技能（高优先级）'));
  assert.ok(prompt.includes('RUN_OMINI_EXPLICIT'));

  // publicTask must not expose explicit skill body
  const pub = Tasks.publicTask(task);
  assert.equal(JSON.stringify(pub).includes('RUN_OMINI_EXPLICIT'), false);

  const withBlock = Tasks.composeDispatchPrompt({
    bot,
    task: Tasks.newTask({ botId: 'bot_task', title: 't', instruction: 'i' }),
    explicitSkillBlock: 'CUSTOM_EXPLICIT_SKILL_BLOCK'
  });
  assert.ok(withBlock.includes('CUSTOM_EXPLICIT_SKILL_BLOCK'));
});

test('read-only live host skill directory smoke check (never mutates ~/.agents or ~/.codex)', () => {
  const realHome = '/Users/mac';
  const ominiMd = path.join(realHome, '.agents', 'skills', 'omini', 'SKILL.md');
  if (!fs.existsSync(ominiMd)) return;

  const personal = registry.listSkillsForBot({
    bot: { id: 'smoke_bot', skills: [] },
    homeDir: realHome,
    isPersonalLocal: true
  });
  const ominiPool = personal.layers.pool.find(s => s.slug === 'omini');
  assert.ok(ominiPool, 'live ~/.agents/skills/omini should be discovered in personal pool');
  assert.equal(ominiPool.requiresLocalCli, true);
  assert.equal(ominiPool.manualOnly, true);
  assert.equal(ominiPool.autoDisclose, false);
  assert.ok(personal.layers.agentNative.some(s => s.slug === 'omini'));

  const orgIsolated = registry.listSkillsForBot({
    bot: { id: 'smoke_org', orgSpaceId: 'sp_smoke', skills: [] },
    homeDir: realHome,
    isPersonalLocal: false
  });
  assert.deepEqual(orgIsolated.layers.pool, []);
});
