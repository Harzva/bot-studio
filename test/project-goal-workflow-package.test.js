'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  makeGoalWorkflowPackage,
  normalizeGoalWorkflowPackage,
  parseGoalWorkflowPackage,
  readGoalWorkflowPackage,
  writeGoalWorkflowPackage,
  goalWorkflowDefaults,
  MAX_GOAL_WORKFLOW_PACKAGE_BYTES,
} = require('../src/project-goal-workflow-package');

const expected = Object.freeze({
  schema: 'botstudio.goal-workflow/1',
  id: 'botstudio-goal-status-retry',
  version: 1,
  checkId: 'goal-status-retry',
  reviewer: 'agy',
});
const invalid = { code: 'GOAL_WORKFLOW_INVALID_PACKAGE' };
const invalidFile = { code: 'GOAL_WORKFLOW_FILE_FAILED' };
const exists = { code: 'GOAL_WORKFLOW_FILE_EXISTS' };

function fixture(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-workflow-package-')));
  t.after(() => fs.rmSync(folder, { force: true, recursive: true }));
  return folder;
}

test('the manifest is a portable value and resolves to fixed host defaults', () => {
  const manifest = makeGoalWorkflowPackage();
  assert.deepEqual(manifest, expected);
  const reversed = Object.fromEntries(Object.entries(manifest).reverse());
  const normalized = normalizeGoalWorkflowPackage(reversed);
  assert.deepEqual(normalized, expected);
  assert.notEqual(normalized, reversed);
  manifest.version = 2;
  assert.deepEqual(makeGoalWorkflowPackage(), expected);
  const defaults = goalWorkflowDefaults(normalized);
  assert.deepEqual(Object.keys(defaults), ['goal', 'prompt', 'acceptanceCriteria', 'check']);
  assert.deepEqual(defaults.check, { kind: 'regression', checkId: 'goal-status-retry' });
  assert.match(defaults.prompt, /renderer\/openbot-session-health\.js/u);
  assert.match(defaults.acceptanceCriteria, /3 次状态读取和 0 次写入操作/u);
  assert.doesNotMatch(defaults.acceptanceCriteria, /agy/u);
});

test('manifest validation is exact and rejects attempts to inject local execution settings', () => {
  for (const [key, value] of Object.entries({
    prompt: 'override', workspacePath: '/tmp', account: 'account', command: 'node',
    url: 'https://example.invalid', token: 'token', autoRepair: true,
  })) assert.throws(() => normalizeGoalWorkflowPackage({ ...expected, [key]: value }), invalid);
  assert.throws(() => normalizeGoalWorkflowPackage({ ...expected, schema: 'botstudio.goal-workflow/2' }), invalid);
  assert.throws(() => normalizeGoalWorkflowPackage({ ...expected, version: '1' }), invalid);
  assert.throws(() => normalizeGoalWorkflowPackage({ ...expected, reviewer: 'Kimi' }), invalid);
  assert.throws(() => goalWorkflowDefaults({ ...expected, checkId: 'arbitrary-check' }), invalid);
  assert.throws(() => normalizeGoalWorkflowPackage(Object.create(expected)), invalid);
  const accessor = { ...expected, get reviewer() { assert.fail('accessors must never run'); } };
  assert.throws(() => normalizeGoalWorkflowPackage(accessor), invalid);
});

test('byte parser accepts formatted UTF-8 JSON and rejects malformed, oversized and ambiguous input', () => {
  const text = JSON.stringify(expected, null, 2);
  assert.deepEqual(parseGoalWorkflowPackage(Buffer.from('\r\n' + text + '\n')), expected);
  assert.throws(() => parseGoalWorkflowPackage(text), invalid);
  assert.throws(() => parseGoalWorkflowPackage(Buffer.from(text.slice(0, -1))), invalid);
  assert.throws(() => parseGoalWorkflowPackage(Buffer.concat([Buffer.from(text), Buffer.from([255])])), invalid);
  assert.throws(() => parseGoalWorkflowPackage(Buffer.alloc(MAX_GOAL_WORKFLOW_PACKAGE_BYTES + 1, 32)), invalid);
  const duplicate = text.replace('"version": 1', '"version": 7, "version": 1');
  assert.throws(() => parseGoalWorkflowPackage(Buffer.from(duplicate)), invalid);
  const duplicateEscaped = text.replace('"reviewer": "agy"', '"rev\\u0069ewer": "agy", "reviewer": "agy"');
  assert.throws(() => parseGoalWorkflowPackage(Buffer.from(duplicateEscaped)), invalid);
});

test('export and import round-trip a canonical manifest with private permissions', async t => {
  const folder = fixture(t);
  const file = path.join(folder, 'goal.workflow.json');
  assert.deepEqual(await writeGoalWorkflowPackage(file), expected);
  assert.deepEqual(readGoalWorkflowPackage(file), expected);
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(expected, null, 2) + '\n');
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  assert.deepEqual(fs.readdirSync(folder), ['goal.workflow.json']);
});

test('import refuses links, directories and files beyond the byte limit', t => {
  const folder = fixture(t);
  const file = path.join(folder, 'goal.json');
  fs.writeFileSync(file, JSON.stringify(expected));
  const link = path.join(folder, 'link.json');
  const alias = path.join(folder, 'alias');
  const hardLink = path.join(folder, 'hardlink.json');
  fs.symlinkSync(file, link);
  fs.symlinkSync(folder, alias);
  fs.linkSync(file, hardLink);
  assert.throws(() => readGoalWorkflowPackage(link), invalidFile);
  assert.throws(() => readGoalWorkflowPackage(path.join(alias, 'goal.json')), invalidFile);
  assert.throws(() => readGoalWorkflowPackage(hardLink), invalid);
  assert.throws(() => readGoalWorkflowPackage(folder), invalidFile);
  const oversized = path.join(folder, 'oversized.json');
  fs.writeFileSync(oversized, JSON.stringify(expected).padEnd(MAX_GOAL_WORKFLOW_PACKAGE_BYTES + 1));
  assert.throws(() => readGoalWorkflowPackage(oversized), invalid);
});

test('export never replaces an existing file and refuses symlink paths', async t => {
  const folder = fixture(t);
  const original = path.join(folder, 'goal.json');
  fs.writeFileSync(original, 'unknown existing record');
  const link = path.join(folder, 'link.json');
  const alias = path.join(folder, 'alias');
  fs.symlinkSync(original, link);
  fs.symlinkSync(folder, alias);
  await assert.rejects(writeGoalWorkflowPackage(original), exists);
  await assert.rejects(writeGoalWorkflowPackage(link), invalidFile);
  await assert.rejects(writeGoalWorkflowPackage(path.join(alias, 'new.json')), invalidFile);
  assert.equal(fs.readFileSync(original, 'utf8'), 'unknown existing record');
  assert.deepEqual(fs.readdirSync(folder).sort(), ['alias', 'goal.json', 'link.json']);
});

test('concurrent exports publish one complete manifest to a new destination', async t => {
  const folder = fixture(t);
  const file = path.join(folder, 'goal.json');
  const results = await Promise.allSettled([writeGoalWorkflowPackage(file), writeGoalWorkflowPackage(file)]);
  assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, exists.code);
  assert.deepEqual(readGoalWorkflowPackage(file), expected);
  assert.deepEqual(fs.readdirSync(folder), ['goal.json']);
});
