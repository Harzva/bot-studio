'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  CANONICAL_CLI_TARGETS,
  STATE_RELATIVE_PATH,
  listCanonicalSkills,
  syncCanonicalSkills
} = require('../src/canonical-skill-sync');

function mkProject(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-skill-sync-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

test('projects <root>/skills/<id>/SKILL.md to all 4 CLI targets and tracks SHA-256 in .openbot/skill-install-state.json', t => {
  const root = mkProject(t);
  const skillDir = path.join(root, 'skills', 'code-review');
  fs.mkdirSync(skillDir, { recursive: true });
  const body = '# Code Review\nCheck invariants carefully.\n';
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), body, 'utf8');

  const res = syncCanonicalSkills({ root });
  assert.equal(res.ok, true);
  assert.equal(res.skillsCount, 1);
  assert.equal(res.created.length, 4);
  assert.equal(res.conflicts.length, 0);

  for (const target of CANONICAL_CLI_TARGETS) {
    const outPath = path.join(root, target, 'code-review', 'SKILL.md');
    assert.equal(fs.readFileSync(outPath, 'utf8'), body);
  }

  const statePath = path.join(root, STATE_RELATIVE_PATH);
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(state.schema, 1);
  assert.equal(state.entries['code-review'].sourceSha256, sha(body));
  for (const target of CANONICAL_CLI_TARGETS) {
    assert.equal(state.entries['code-review'].targets[target].sha256, sha(body));
  }
  assert.equal(fs.statSync(statePath).mode & 0o777, 0o600);

  // Second run without edits is cleanly unchanged
  const second = syncCanonicalSkills({ root });
  assert.equal(second.ok, true);
  assert.equal(second.unchanged.length, 4);
  assert.equal(second.created.length, 0);
});

test('updates unmodified managed copies, refuses user-edited or unmanaged files without force, and allows force: true', t => {
  const root = mkProject(t);
  const skillPath = path.join(root, 'skills', 'deploy-check', 'SKILL.md');
  fs.mkdirSync(path.dirname(skillPath), { recursive: true });
  fs.writeFileSync(skillPath, 'v1\n', 'utf8');

  // Pre-existing unmanaged file in .claude/skills
  const unmanagedPath = path.join(root, '.claude', 'skills', 'deploy-check', 'SKILL.md');
  fs.mkdirSync(path.dirname(unmanagedPath), { recursive: true });
  fs.writeFileSync(unmanagedPath, 'custom unmanaged\n', 'utf8');

  const first = syncCanonicalSkills({ root });
  assert.equal(first.ok, false);
  assert.equal(first.code, 'SKILL_SYNC_CONFLICT');
  assert.equal(first.created.length, 3);
  assert.equal(first.conflicts.length, 1);
  assert.equal(first.conflicts[0].targetDir, '.claude/skills');
  assert.equal(first.conflicts[0].reason, 'unmanaged');
  assert.equal(fs.readFileSync(unmanagedPath, 'utf8'), 'custom unmanaged\n');

  // User edits managed .codex/skills copy, while .agents/skills and .dsh/skills stay managed
  const codexCopy = path.join(root, '.codex', 'skills', 'deploy-check', 'SKILL.md');
  fs.writeFileSync(codexCopy, 'user edited\n', 'utf8');
  fs.writeFileSync(skillPath, 'v2\n', 'utf8');

  const second = syncCanonicalSkills({ root });
  assert.equal(second.ok, false);
  assert.equal(second.updated.length, 2); // .agents & .dsh safely updated
  assert.equal(second.conflicts.length, 2); // .codex (modified) & .claude (unmanaged)
  assert.equal(second.conflicts.find(c => c.targetDir === '.codex/skills').reason, 'modified');
  assert.equal(fs.readFileSync(codexCopy, 'utf8'), 'user edited\n');
  assert.equal(fs.readFileSync(path.join(root, '.agents', 'skills', 'deploy-check', 'SKILL.md'), 'utf8'), 'v2\n');

  const forced = syncCanonicalSkills({ root, force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.overwritten.length, 2);
  assert.equal(fs.readFileSync(codexCopy, 'utf8'), 'v2\n');
  assert.equal(fs.readFileSync(unmanagedPath, 'utf8'), 'v2\n');
});

test('strictly refuses symlinks on root and every relative source or target segment', t => {
  const base = mkProject(t);
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret', 'utf8');

  // 1. Symlink root
  const symRoot = path.join(base, 'sym-root');
  fs.symlinkSync(outside, symRoot);
  assert.throws(() => syncCanonicalSkills({ root: symRoot }), { code: 'SKILL_SYNC_SYMLINK_REFUSED' });

  // 2. Symlink inside source skills/<id>/SKILL.md
  const p1 = path.join(base, 'p1');
  fs.mkdirSync(path.join(p1, 'skills', 'evil'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(p1, 'skills', 'evil', 'SKILL.md'));
  assert.throws(() => listCanonicalSkills({ root: p1 }), { code: 'SKILL_SYNC_SYMLINK_REFUSED' });

  // 3. Symlink inside target .codex
  const p2 = path.join(base, 'p2');
  fs.mkdirSync(path.join(p2, 'skills', 'clean'), { recursive: true });
  fs.writeFileSync(path.join(p2, 'skills', 'clean', 'SKILL.md'), 'clean\n', 'utf8');
  fs.symlinkSync(outside, path.join(p2, '.codex'));
  assert.throws(() => syncCanonicalSkills({ root: p2 }), { code: 'SKILL_SYNC_SYMLINK_REFUSED' });

  // 4. Symlink inside .openbot/skill-install-state.json
  const p3 = path.join(base, 'p3');
  fs.mkdirSync(path.join(p3, 'skills', 'clean'), { recursive: true });
  fs.writeFileSync(path.join(p3, 'skills', 'clean', 'SKILL.md'), 'clean\n', 'utf8');
  fs.mkdirSync(path.join(p3, '.openbot'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(p3, '.openbot', 'skill-install-state.json'));
  assert.throws(() => syncCanonicalSkills({ root: p3 }), { code: 'SKILL_SYNC_SYMLINK_REFUSED' });
});

test('strictly rejects homedir, ~/.codex, $CODEX_HOME, chatgpt-plan-homes, and auth.json paths', t => {
  const base = mkProject(t);
  assert.throws(() => syncCanonicalSkills({ root: os.homedir() }), { code: 'SKILL_SYNC_FORBIDDEN_ROOT' });
  const dotCodex = path.join(base, '.codex');
  fs.mkdirSync(dotCodex, { recursive: true });
  assert.throws(() => syncCanonicalSkills({ root: dotCodex }), { code: 'SKILL_SYNC_FORBIDDEN_ROOT' });

  const planHome = path.join(base, 'chatgpt-plan-homes', 'slot1');
  fs.mkdirSync(planHome, { recursive: true });
  assert.throws(() => syncCanonicalSkills({ root: planHome }), { code: 'SKILL_SYNC_FORBIDDEN_ROOT' });

  const codexHomes = path.join(base, 'team.codex-homes', 'slot1');
  fs.mkdirSync(codexHomes, { recursive: true });
  assert.throws(() => syncCanonicalSkills({ root: codexHomes }), { code: 'SKILL_SYNC_FORBIDDEN_ROOT' });

  const prefixedChatgptPlan = path.join(base, 'openbot.chatgpt-plan');
  fs.mkdirSync(prefixedChatgptPlan, { recursive: true });
  assert.throws(() => syncCanonicalSkills({ root: prefixedChatgptPlan }), { code: 'SKILL_SYNC_FORBIDDEN_ROOT' });

  const prefixedChatgptPlanSlot = path.join(base, 'Bot Studio.chatgpt-plan', 'slot1');
  fs.mkdirSync(prefixedChatgptPlanSlot, { recursive: true });
  assert.throws(() => syncCanonicalSkills({ root: prefixedChatgptPlanSlot }), { code: 'SKILL_SYNC_FORBIDDEN_ROOT' });

  const authDir = path.join(base, 'dir', 'auth.json');
  fs.mkdirSync(authDir, { recursive: true });
  assert.throws(() => syncCanonicalSkills({ root: authDir }), { code: 'SKILL_SYNC_FORBIDDEN_ROOT' });

  const authNested = path.join(base, 'auth.json', 'nested-ws');
  fs.mkdirSync(authNested, { recursive: true });
  assert.throws(() => syncCanonicalSkills({ root: authNested }), { code: 'SKILL_SYNC_FORBIDDEN_ROOT' });

  const prev = process.env.CODEX_HOME;
  const customCodexHome = path.join(base, 'custom-codex-home');
  fs.mkdirSync(customCodexHome, { recursive: true });
  process.env.CODEX_HOME = customCodexHome;
  t.after(() => {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
  });
  assert.throws(() => syncCanonicalSkills({ root: customCodexHome }), { code: 'SKILL_SYNC_FORBIDDEN_ROOT' });
});

test('blocks bare .codex-homes and ancestor-symlink escapes to forbidden roots without blocking normal ancestor symlinks', t => {
  const base = mkProject(t);

  // Bare .codex-homes (no prefix before dot)
  const bareCodexHomes = path.join(base, '.codex-homes', 'slot1');
  fs.mkdirSync(bareCodexHomes, { recursive: true });
  assert.throws(() => syncCanonicalSkills({ root: bareCodexHomes }), { code: 'SKILL_SYNC_FORBIDDEN_ROOT' });
  assert.throws(() => listCanonicalSkills({ root: bareCodexHomes }), { code: 'SKILL_SYNC_FORBIDDEN_ROOT' });

  // Ancestor symlink pointing into team.codex-homes
  const teamCodexHomes = path.join(base, 'team.codex-homes');
  fs.mkdirSync(path.join(teamCodexHomes, 'slot1'), { recursive: true });
  const innocentLink = path.join(base, 'innocent-link');
  fs.symlinkSync(teamCodexHomes, innocentLink);
  assert.throws(() => syncCanonicalSkills({ root: path.join(innocentLink, 'slot1') }), { code: 'SKILL_SYNC_FORBIDDEN_ROOT' });

  // Ancestor symlink pointing into .codex
  const dotCodex = path.join(base, '.codex');
  fs.mkdirSync(path.join(dotCodex, 'sub'), { recursive: true });
  const codexParentLink = path.join(base, 'codex-parent-link');
  fs.symlinkSync(dotCodex, codexParentLink);
  assert.throws(() => syncCanonicalSkills({ root: path.join(codexParentLink, 'sub') }), { code: 'SKILL_SYNC_FORBIDDEN_ROOT' });

  // Ancestor symlink pointing into auth.json directory
  const authDir = path.join(base, 'auth.json');
  fs.mkdirSync(path.join(authDir, 'nested'), { recursive: true });
  const authParentLink = path.join(base, 'auth-parent-link');
  fs.symlinkSync(authDir, authParentLink);
  assert.throws(() => syncCanonicalSkills({ root: path.join(authParentLink, 'nested') }), { code: 'SKILL_SYNC_FORBIDDEN_ROOT' });

  // Ancestor symlink pointing into $CODEX_HOME
  const prev = process.env.CODEX_HOME;
  const customCodexHome = path.join(base, 'custom-env-codex');
  fs.mkdirSync(path.join(customCodexHome, 'sub'), { recursive: true });
  process.env.CODEX_HOME = customCodexHome;
  t.after(() => {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
  });
  const envLink = path.join(base, 'env-codex-link');
  fs.symlinkSync(customCodexHome, envLink);
  assert.throws(() => syncCanonicalSkills({ root: path.join(envLink, 'sub') }), { code: 'SKILL_SYNC_FORBIDDEN_ROOT' });

  // Non-forbidden ancestor symlink (like macOS /tmp -> /private/tmp) remains allowed
  const realParent = path.join(base, 'real-parent');
  const projectDir = path.join(realParent, 'safe-project');
  fs.mkdirSync(path.join(projectDir, 'skills', 'hello'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'skills', 'hello', 'SKILL.md'), '# Hello\n', 'utf8');
  const wsLink = path.join(base, 'ws-link');
  fs.symlinkSync(realParent, wsLink);
  const okRes = syncCanonicalSkills({ root: path.join(wsLink, 'safe-project') });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.created.length, 4);
});
