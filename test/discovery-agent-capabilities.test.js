'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { collectAgentCapabilities, _internals } = require('../src/discovery-agent-capabilities');

function makeTempDir(t, prefix = 'openbot-caps-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

test('collectAgentCapabilities discovers Skills, Workflows, Automations, Commands, MCP, Plugins across multi-account Agent Homes and project roots while redacting secrets', t => {
  const root = makeTempDir(t);
  const homeDir = path.join(root, 'user-home');
  const outsideDir = path.join(root, 'outside-secret');
  const sharedAgents = path.join(homeDir, '.agents');
  const codexPrimary = path.join(homeDir, '.codex');
  const codexAccount2 = path.join(homeDir, '.codex-acct2');
  const claudeHome = path.join(homeDir, '.claude');
  const hermesHome = path.join(homeDir, '.hermes');
  const harvisHome = path.join(homeDir, '.harvis');
  const wbHome = path.join(homeDir, '.workbuddy');
  const projectDir = path.join(root, 'repos', 'demo-app');

  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  // Shared pool (~/.agents/skills) with one skill carrying an inline API key that must be redacted
  writeFile(
    path.join(sharedAgents, 'skills', 'youtube-publisher', 'SKILL.md'),
    '---\nname: youtube-publisher\ndescription: "Publish videos safely sk-secret1234567890abcdef and Bearer tok_abc"\n---\nFULL PROMPT BODY SECRET\n'
  );
  writeFile(
    path.join(sharedAgents, 'skills', 'colab-runner', 'SKILL.md'),
    '---\nname: colab-runner\ndescription: |\n  Run Colab GPU experiments.\n---\nBody\n'
  );

  // Outside symlink target MUST be rejected
  writeFile(
    path.join(outsideDir, 'evil-skill', 'SKILL.md'),
    '---\nname: evil-skill\ndescription: SHOULD_NOT_BE_READ\n---\n'
  );

  // Codex primary (via .harvis-account.json + symlinks into ~/.agents + automation + prompt + rules + agent)
  writeFile(path.join(codexPrimary, '.harvis-account.json'), JSON.stringify({ label: 'harzva' }));
  fs.mkdirSync(path.join(codexPrimary, 'skills'), { recursive: true });
  fs.symlinkSync(path.join(sharedAgents, 'skills', 'youtube-publisher'), path.join(codexPrimary, 'skills', 'youtube-publisher'));
  fs.symlinkSync(path.join(outsideDir, 'evil-skill'), path.join(codexPrimary, 'skills', 'evil-escape'));
  writeFile(path.join(codexPrimary, 'skills', 'codex-only', 'SKILL.md'), '# Codex Only Skill\n');
  writeFile(path.join(codexPrimary, 'automations', 'nightly', 'automation.toml'), 'id = "nightly"\nname = "Nightly Watchdog"\nschedule = "RRULE:FREQ=DAILY;BYHOUR=2"\nenabled = true\nprompt = "PRIVATE_AUTOMATION_PROMPT_BODY"\n');
  writeFile(path.join(codexPrimary, 'prompts', 'eco.md'), '# Eco Prompt\nSecret body');
  writeFile(path.join(codexPrimary, 'rules', 'default.rules'), 'NEVER_READ_RULES_BODY\n');
  writeFile(path.join(codexPrimary, 'AGENTS.md'), 'NEVER_READ_AGENTS_MD_BODY\n');
  writeFile(path.join(codexPrimary, 'agents', 'reviewer.toml'), 'name = "SECRET_BODY"\n');

  // Codex account 2 shares youtube-publisher and has an account-specific skill
  writeFile(path.join(codexAccount2, '.harvis-account.json'), JSON.stringify({ label: 'poom' }));
  fs.mkdirSync(path.join(codexAccount2, 'skills'), { recursive: true });
  fs.symlinkSync(path.join(sharedAgents, 'skills', 'youtube-publisher'), path.join(codexAccount2, 'skills', 'youtube-publisher'));
  writeFile(path.join(codexAccount2, 'skills', 'poom-skill', 'SKILL.md'), '---\nname: poom-skill\ndescription: Poom extra skill\n---\n');

  // Claude Code commands + shared skill + mcp/secret check
  fs.mkdirSync(path.join(claudeHome, 'skills'), { recursive: true });
  fs.symlinkSync(path.join(sharedAgents, 'skills', 'colab-runner'), path.join(claudeHome, 'skills', 'colab-runner'));
  writeFile(path.join(claudeHome, 'commands', 'release-check.md'), '# Release Check\n');
  writeFile(path.join(claudeHome, 'skills', '.env'), 'SECRET_ENV_VALUE=123\n');

  // Hermes categorized skills (depth 2) + CATEGORY DESCRIPTION.md ignored as skill
  writeFile(path.join(hermesHome, 'skills', 'creative', 'DESCRIPTION.md'), '# Creative Category\n');
  writeFile(path.join(hermesHome, 'skills', 'creative', 'baoyu-infographic', 'SKILL.md'), '---\nname: baoyu-infographic\ndescription: Draw diagrams\n---\n');

  // Harvis flat *.md skills
  writeFile(path.join(harvisHome, 'skills', 'planner.md'), '# Planner Role\nPRIVATE_PLANNER_PROMPT\n');

  // WorkBuddy mcp.json (extract server names only, NEVER env) + plugin with nested skill
  writeFile(path.join(wbHome, 'mcp.json'), JSON.stringify({
    mcpServers: {
      'gemini-api': { command: 'node', env: { API_KEY: 'SUPER_SECRET_MCP_ENV' } },
      obsidian: { command: 'node' }
    }
  }));
  writeFile(path.join(wbHome, 'plugins', 'cache', 'ignore-me.txt'), 'plumbing');
  writeFile(path.join(wbHome, 'plugins', 'wechat-bot', 'skills', 'wechat-publish', 'SKILL.md'), '---\nname: wechat-publish\ndescription: WeChat workflow\n---\n');

  // Project-level skill + GitHub workflow + OpenSpec change
  writeFile(path.join(projectDir, '.agents', 'skills', 'local-deploy', 'SKILL.md'), '---\nname: local-deploy\ndescription: Deploy this app\n---\n');
  writeFile(path.join(projectDir, '.github', 'workflows', 'ci.yml'), 'name: CI\non: push\n');
  fs.mkdirSync(path.join(projectDir, 'openspec', 'changes', 'add-agent-skills'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'openspec', 'changes', 'archive'), { recursive: true });

  const result = collectAgentCapabilities({
    homedir: homeDir,
    includeHostSharedDirs: true,
    agentHomes: [
      { runtime: 'codex', path: codexPrimary },
      { runtime: 'codex', path: codexAccount2 },
      { runtime: 'claude', path: claudeHome },
      { runtime: 'hermes', path: hermesHome },
      { runtime: 'harvis', path: harvisHome },
      { runtime: 'workbuddy', path: wbHome }
    ],
    projects: [
      { id: 'proj-demo', name: 'Demo App', canonicalPath: projectDir }
    ],
    roots: [path.join(root, 'repos')]
  });

  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /sk-secret1234567890abcdef|tok_abc|FULL PROMPT BODY SECRET|SHOULD_NOT_BE_READ|evil-skill|PRIVATE_AUTOMATION_PROMPT_BODY|NEVER_READ_RULES_BODY|NEVER_READ_AGENTS_MD_BODY|SECRET_BODY|SECRET_ENV_VALUE|PRIVATE_PLANNER_PROMPT|SUPER_SECRET_MCP_ENV/);

  assert.equal(result.summary.agentCount, 5);
  assert.equal(result.summary.agentsWithSkills, 5);

  const byRt = new Map(result.agents.map(a => [a.runtime, a]));
  const codex = byRt.get('codex');
  assert.ok(codex);
  assert.deepEqual(codex.accounts, ['harzva', 'poom']);
  assert.equal(codex.counts.skills, 3); // youtube-publisher (deduped across accounts), codex-only, poom-skill
  assert.equal(codex.counts.workflows, 2); // nightly automation + eco prompt
  assert.equal(codex.counts.rules, 2); // AGENTS.md + default.rules
  assert.equal(codex.counts.subagents, 1); // reviewer
  const ytSkill = codex.skills.find(s => s.name === 'youtube-publisher');
  assert.equal(ytSkill.sharedLink, true);
  assert.deepEqual(ytSkill.accounts, ['harzva', 'poom']);
  assert.match(ytSkill.description, /\[redacted\]/);

  const claude = byRt.get('claude');
  assert.equal(claude.counts.skills, 1);
  assert.equal(claude.counts.workflows, 1); // release-check command

  const hermes = byRt.get('hermes');
  assert.deepEqual(hermes.skills.map(s => s.name), ['baoyu-infographic']);

  const harvis = byRt.get('harvis');
  assert.deepEqual(harvis.skills.map(s => s.name), ['Planner Role']);

  const wb = byRt.get('workbuddy');
  assert.deepEqual(wb.mcpServers.map(m => m.name).sort(), ['gemini-api', 'obsidian']);
  assert.deepEqual(wb.plugins.map(p => p.name), ['wechat-bot']);
  assert.equal(wb.skills[0].name, 'wechat-publish');
  assert.equal(wb.skills[0].origin, 'plugin:wechat-bot');

  const projCaps = result.byProject['proj-demo'];
  assert.ok(projCaps);
  assert.deepEqual(projCaps.skills.map(s => s.name), ['local-deploy']);
  assert.deepEqual(projCaps.workflows.map(w => w.name).sort(), ['add-agent-skills', 'ci']);

  const sharedYt = result.catalog.find(c => c.kind === 'skill' && c.name === 'youtube-publisher');
  assert.ok(sharedYt);
  assert.equal(sharedYt.shared, true);
  assert.equal(sharedYt.sharedPool, true);
  assert.ok(sharedYt.suggestedRoles.includes('content'));
});

test('_internals.redactSafeText and inferRolesForAsset sanitize and categorize cleanly', () => {
  assert.equal(
    _internals.redactSafeText('Bearer abc.def token=xyz sk-1234567890abcdef hello'),
    'Bearer [redacted] [redacted] [redacted] hello'
  );
  assert.equal(
    _internals.redactSafeText('Run /Users/alice/projects/app and C:\\Users\\bob\\repo'),
    'Run /Users/[user]/projects/app and C:\\Users\\[user]\\repo'
  );
  assert.ok(_internals.inferRolesForAsset('colab-experiment-runner', 'Run GPU tasks', 'skill').includes('research'));
  assert.ok(_internals.inferRolesForAsset('shadcn', 'UI engineering', 'skill').includes('engineering'));
});

test('collectAgentCapabilities uses fair per-runtime and project slices so a large first runtime cannot starve later agents or projects', t => {
  const root = makeTempDir(t, 'openbot-caps-slice-');
  const homeDir = path.join(root, 'home');
  const codexHome = path.join(homeDir, '.codex');
  const claudeHome = path.join(homeDir, '.claude');
  const projectDir = path.join(root, 'repos', 'app');

  for (let i = 0; i < 40; i++) {
    writeFile(path.join(codexHome, 'skills', `codex-skill-${String(i).padStart(2, '0')}`, 'SKILL.md'), `# Codex Skill ${i}\n`);
  }
  for (let i = 0; i < 4; i++) {
    writeFile(path.join(claudeHome, 'skills', `claude-skill-${i}`, 'SKILL.md'), `# Claude Skill ${i}\n`);
  }
  writeFile(path.join(projectDir, '.agents', 'skills', 'proj-skill', 'SKILL.md'), '# Project Skill\n');

  const result = collectAgentCapabilities({
    homedir: homeDir,
    includeHostSharedDirs: false,
    agentHomes: [
      { runtime: 'codex', path: codexHome },
      { runtime: 'claude', path: claudeHome }
    ],
    projects: [{ id: 'p1', name: 'App', canonicalPath: projectDir }],
    roots: [path.join(root, 'repos')],
    maxFiles: 60
  });

  assert.equal(result.summary.partial, true);
  const byRt = new Map(result.agents.map(a => [a.runtime, a]));
  assert.ok(byRt.get('codex'));
  assert.ok(byRt.get('codex').counts.skills < 40, 'first runtime should stop cleanly at its per-runtime slice');
  assert.equal(byRt.get('claude')?.counts.skills, 4, 'second runtime should still be completely scanned');
  assert.equal(result.byProject.p1?.skills.length, 1, 'project skills should still be scanned via dedicated slice');
});

test('collectAgentCapabilities resolves platform-specific Antigravity desktop paths on darwin, win32, and linux', t => {
  for (const plat of ['darwin', 'win32', 'linux']) {
    const root = makeTempDir(t, `openbot-caps-${plat}-`);
    const homeDir = path.join(root, 'home');
    const agyHome = path.join(homeDir, '.gemini', 'antigravity-cli');
    fs.mkdirSync(agyHome, { recursive: true });

    let env = {};
    if (plat === 'darwin') {
      writeFile(
        path.join(homeDir, 'Library', 'Application Support', 'Antigravity Google', 'home', '.gemini', 'antigravity', 'skills', 'mac-agy-skill', 'SKILL.md'),
        '# Mac Agy Skill\n'
      );
    } else if (plat === 'win32') {
      const appData = path.join(root, 'custom-appdata');
      env = { APPDATA: appData };
      writeFile(
        path.join(appData, 'Antigravity Google', 'home', '.gemini', 'antigravity', 'skills', 'win-appdata-skill', 'SKILL.md'),
        '# Win AppData Skill\n'
      );
      writeFile(
        path.join(homeDir, 'AppData', 'Roaming', 'Antigravity Google', 'home', '.gemini', 'antigravity', 'builtin', 'skills', 'win-roaming-skill', 'SKILL.md'),
        '# Win Roaming Builtin Skill\n'
      );
    } else {
      const xdg = path.join(root, 'custom-xdg');
      env = { XDG_CONFIG_HOME: xdg };
      writeFile(
        path.join(xdg, 'Antigravity Google', 'home', '.gemini', 'antigravity', 'skills', 'linux-xdg-skill', 'SKILL.md'),
        '# Linux XDG Skill\n'
      );
      writeFile(
        path.join(homeDir, '.config', 'Antigravity Google', 'home', '.gemini', 'config', 'skills', 'linux-dotconfig-skill', 'SKILL.md'),
        '# Linux DotConfig Skill\n'
      );
    }
    writeFile(path.join(homeDir, '.antigravity', 'skills', 'common-agy-skill', 'SKILL.md'), '# Common Agy Skill\n');

    const res = collectAgentCapabilities({
      homedir: homeDir,
      includeHostSharedDirs: true,
      agentHomes: [{ runtime: 'agy', path: agyHome }],
      platform: plat,
      env
    });
    const agy = res.agents.find(a => a.runtime === 'agy');
    assert.ok(agy, `${plat} should detect agy`);
    const skillNames = agy.skills.map(s => s.name);
    assert.ok(skillNames.includes('Common Agy Skill'), `${plat} should include ~/.antigravity`);
    if (plat === 'darwin') assert.ok(skillNames.includes('Mac Agy Skill'));
    if (plat === 'win32') {
      assert.ok(skillNames.includes('Win AppData Skill'));
      assert.ok(skillNames.includes('Win Roaming Builtin Skill'));
    }
    if (plat === 'linux') {
      assert.ok(skillNames.includes('Linux XDG Skill'));
      assert.ok(skillNames.includes('Linux DotConfig Skill'));
    }
  }
});

test('collectAgentCapabilities attaches sanitized fingerprints, topology, diffSummary, merkleRoot, and never leaks raw paths', t => {
  const root = makeTempDir(t, 'openbot-caps-fp-');
  const homeDir = path.join(root, 'user-home');
  const sharedAgents = path.join(homeDir, '.agents');
  const codexHome = path.join(homeDir, '.codex');
  const claudeHome = path.join(homeDir, '.claude');
  const kimiHome = path.join(homeDir, '.kimi');

  // 1. shared-live: codex & claude symlink to the same ~/.agents/skills/shared-skill
  writeFile(path.join(sharedAgents, 'skills', 'shared-skill', 'SKILL.md'), '---\nname: shared-skill\ndescription: Shared\n---\nHello\n');
  fs.mkdirSync(path.join(codexHome, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(claudeHome, 'skills'), { recursive: true });
  fs.symlinkSync(path.join(sharedAgents, 'skills', 'shared-skill'), path.join(codexHome, 'skills', 'shared-skill'));
  fs.symlinkSync(path.join(sharedAgents, 'skills', 'shared-skill'), path.join(claudeHome, 'skills', 'shared-skill'));

  // 2. replicated-synced: codex & kimi have separate files with identical canonical content (CRLF vs LF)
  writeFile(path.join(codexHome, 'skills', 'synced-skill', 'SKILL.md'), '---\nname: synced-skill\ndescription: Synced\n---\nSame body\n');
  writeFile(path.join(kimiHome, 'skills', 'synced-skill', 'SKILL.md'), '\uFEFF---\r\nname: synced-skill  \r\ndescription: Synced\r\n---\r\nSame body  \r\n');

  // 3. drifted: codex & claude have different content + secret in claude body must be redacted in diffSummary
  writeFile(path.join(codexHome, 'skills', 'drifted-skill', 'SKILL.md'), '---\nname: drifted-skill\n---\nLine A\n');
  writeFile(path.join(claudeHome, 'skills', 'drifted-skill', 'SKILL.md'), '---\nname: drifted-skill\n---\nLine B sk-secret1234567890abcdef\n');

  const res = collectAgentCapabilities({
    homedir: homeDir,
    includeHostSharedDirs: true,
    agentHomes: [
      { runtime: 'codex', path: codexHome },
      { runtime: 'claude', path: claudeHome },
      { runtime: 'kimi', path: kimiHome },
    ],
  });

  // Never leak real filesystem paths or raw secrets anywhere
  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes(root), false);
  assert.equal(serialized.includes('sk-secret1234567890abcdef'), false);

  assert.equal(res.summary.sharedLiveCount, 1);
  assert.equal(res.summary.replicatedSyncedCount, 1);
  assert.equal(res.summary.driftCount, 1);
  assert.match(res.summary.merkleRoot, /^[0-9a-f]{64}$/);

  const codex = res.agents.find(a => a.runtime === 'codex');
  const sharedAsset = codex.skills.find(s => s.name === 'shared-skill');
  assert.equal(sharedAsset.identity.slug, 'shared-skill');
  assert.equal(sharedAsset.identity.runtime, 'codex');
  assert.match(sharedAsset.identity.physicalIdHash, /^[0-9a-f]{64}$/);
  assert.match(sharedAsset.identity.inodeKey, /^\d+:\d+$/);
  assert.equal(sharedAsset.content.hashAlgorithm, 'sha256');
  assert.equal(sharedAsset.content.normalizedBy, 'crlf-bom-trim-v1');
  assert.ok(Number.isFinite(sharedAsset.stat.mtimeMs));

  const sharedCat = res.catalog.find(c => c.name === 'shared-skill');
  assert.equal(sharedCat.syncTopology, 'shared-live');
  assert.equal(sharedCat.variants.length, 2);
  assert.equal(sharedCat.diffSummary, null);

  const syncedCat = res.catalog.find(c => c.name === 'synced-skill');
  assert.equal(syncedCat.syncTopology, 'replicated-synced');
  assert.equal(syncedCat.diffSummary, null);

  const driftedCat = res.catalog.find(c => c.name === 'drifted-skill');
  assert.equal(driftedCat.syncTopology, 'drifted');
  assert.ok(driftedCat.diffSummary);
  assert.equal(driftedCat.diffSummary.changed, true);
  assert.equal(driftedCat.diffSummary.bodyChanged, true);
  assert.ok(driftedCat.diffSummary.previewLines.some(l => l.includes('[redacted]')));
});
