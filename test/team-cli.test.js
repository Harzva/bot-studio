'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { plan, executionEnvironment, runtimeInfo, run } = require('../src/team-cli-adapter');
const { parse } = require('../node/team-cli');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-team-unit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.teamai'));
  fs.writeFileSync(path.join(dir, '.teamai/config.yaml'), JSON.stringify({scope:'project',projectRoot:fs.realpathSync(dir)}));
  return dir;
}
function fakeRuntime(dir, source) {
  const pkg = path.join(dir, 'node_modules/teamai-cli');
  fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
  const yaml = path.join(dir, 'node_modules/yaml'); fs.mkdirSync(yaml, {recursive:true});
  fs.writeFileSync(path.join(yaml, 'index.js'), 'exports.parse = JSON.parse;');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'teamai-cli', version: '0.22.0', bin: { teamai: 'dist/index.js' } }));
  fs.writeFileSync(path.join(pkg, 'dist/index.js'), source);
  return dir;
}
test('strict public CLI grammar and help', () => {
  assert.equal(parse(['sync', '--help']).help, true);
  assert.deepEqual(parse(['list', 'skills', '--workspace', '/tmp/team', '--json']), {
    input: { action: 'list', type: 'skills', workspace: '/tmp/team' }, json: true });
  for (const args of [['sync', '--force'], ['sync', '--workspace'], ['sync', '--workspace', '/tmp', '--workspace', '/x'], ['sync', '--json', '--json']]) {
    assert.throws(() => parse(args));
  }
});
test('only selected capabilities are exposed, no raw passthrough', t => {
  const workspace = fixture(t);
  for (const action of ['push', 'workflow', 'session', 'update', 'env', 'uninstall', 'script']) assert.throws(() => plan({ action, workspace }));
  assert.deepEqual(plan({ action: 'preview', workspace }).argv, ['--dry-run', 'pull']);
  assert.deepEqual(plan({ action: 'sync', workspace }).argv, ['pull']);
  assert.deepEqual(plan({ action: 'list', workspace, type: 'skills' }).argv, ['list', 'skills', '--source', 'repo']);
  assert.deepEqual(plan({ action: 'recall', workspace, query: '-not-an-option' }).argv, ['recall', '--', '-not-an-option']);
  assert.throws(() => plan({ action: 'list', workspace, type: 'env' }));
  assert.throws(() => plan({ action: 'sync', workspace, repo: '.' }));
  assert.throws(() => plan({ action: 'sync', workspace, force: true }));
});
test('explicit workspace and credential-free repository arguments', t => {
  const workspace = fixture(t);
  assert.throws(() => plan({ action: 'sync' }));
  assert.throws(() => plan({ action: 'sync', workspace: '.' }));
  assert.throws(() => plan({ action: 'sync', workspace: '/' }));
  for (const repo of ['--force', 'https://token@github.com/org/repo', 'https://github.com/org/repo?token=secret', 'https://github.com/org/repo#x']) {
    assert.throws(() => plan({ action: 'init', workspace, repo }));
  }
  assert.deepEqual(plan({ action: 'init', workspace, repo: '.', agent: 'openbot' }).argv,
    ['init', '.', '--scope', 'project', '--no-inherit-user-scope', '--agent', 'openbot']);
});
test('backend environment excludes personal credentials and tool relocations', () => {
  const env = executionEnvironment('/team/private', { PATH: '/usr/bin', CODEX_HOME: '/personal/codex', HOME: '/personal',
    GITHUB_TOKEN: 'private', GH_TOKEN: 'private2', OPENAI_API_KEY: 'private3', NODE_OPTIONS: '--require evil',
    TEAMAI_API_TOKEN: 'private4', OPENBOT_TEAM_GITHUB_TOKEN: 'explicit-team-token' });
  assert.equal(env.HOME, '/team/private');
  assert.equal(env.GITHUB_TOKEN, 'explicit-team-token');
  for (const key of ['CODEX_HOME', 'GH_TOKEN', 'OPENAI_API_KEY', 'NODE_OPTIONS', 'TEAMAI_API_TOKEN']) assert.equal(env[key], undefined);
  assert.equal(env.TEAMAI_HOOKS_DISABLED, '1');
});
test('missing or wrong runtime is reported before workspace writes', async t => {
  const workspace = fixture(t), runtimeDir = path.join(workspace, 'missing');
  await assert.rejects(run({ action: 'sync', workspace }, { runtimeDir }), { code: 'BACKEND_MISSING' });
  assert.equal(fs.existsSync(path.join(workspace, '.openbot-team')), false);
  fakeRuntime(runtimeDir, '');
  const p = path.join(runtimeDir, 'node_modules/teamai-cli/package.json');
  fs.writeFileSync(p, JSON.stringify({ name: 'teamai-cli', version: '999', bin: { teamai: 'dist/index.js' } }));
  assert.throws(() => runtimeInfo(runtimeDir), { code: 'BACKEND_VERSION' });
});
test('real subprocess result keeps failures, unicode and redacts explicit token', async t => {
  const workspace = fixture(t), runtimeDir = fakeRuntime(path.join(workspace, 'runtime'),
    `console.log('中文 ' + process.env.GITHUB_TOKEN); console.error('fixture failure'); process.exitCode=7;`);
  const result = await run({ action: 'status', workspace }, { runtimeDir, env: { OPENBOT_TEAM_GITHUB_TOKEN: 'test-secret' } });
  assert.equal(result.ok, false); assert.equal(result.exitCode, 7);
  assert.equal(result.stdout.trim(), '中文 [REDACTED]'); assert.match(result.stderr, /fixture failure/);
});
test('timeout, output limit and cancellation terminate the backend', async t => {
  const workspace = fixture(t), runtimeDir = fakeRuntime(path.join(workspace, 'runtime'), 'setInterval(()=>{},1000);');
  const timeout = await run({ action: 'status', workspace }, { runtimeDir, timeoutMs: 80 });
  assert.equal(timeout.ok, false); assert.equal(timeout.error, 'TIMEOUT');
  const controller = new AbortController();
  const task = run({ action: 'status', workspace }, { runtimeDir, signal: controller.signal });
  setTimeout(() => controller.abort(), 80);
  assert.equal((await task).error, 'CANCELLED');
  fakeRuntime(runtimeDir, "process.stdout.write('x'.repeat(10000)); setInterval(()=>{},1000);");
  const limited = await run({ action: 'status', workspace }, { runtimeDir, maxBytes: 100 });
  assert.equal(limited.error, 'OUTPUT_LIMIT');
});
test('private runtime home cannot be redirected with a symlink', async t => {
  const workspace = fixture(t), other = fixture(t);
  const runtimeDir = fakeRuntime(path.join(other, 'runtime'), '');
  fs.symlinkSync(other, path.join(workspace, '.openbot-team'));
  await assert.rejects(run({ action: 'status', workspace }, { runtimeDir }), { code: 'UNSAFE_STATE_PATH' });
  assert.equal(fs.existsSync(path.join(other, 'home')), false);
});
test('pre-cancelled request creates no team directory; existing init is not overwritten', async t => {
  const workspace = fixture(t), runtimeDir = fakeRuntime(path.join(workspace, 'runtime'), '');
  const controller = new AbortController(); controller.abort();
  await assert.rejects(run({ action: 'status', workspace }, { runtimeDir, signal: controller.signal }), { code: 'CANCELLED' });
  assert.equal(fs.existsSync(path.join(workspace, '.openbot-team')), false);
  fs.mkdirSync(path.join(workspace, '.teamai'), {recursive:true}); fs.writeFileSync(path.join(workspace, '.teamai/config.yaml'), 'existing');
  await assert.rejects(run({ action: 'init', workspace, repo: '.' }, { runtimeDir }), { code: 'ALREADY_INITIALIZED' });
  assert.equal(fs.readFileSync(path.join(workspace, '.teamai/config.yaml'), 'utf8'), 'existing');
});

test('a nested workspace cannot fall back to its parent setup', async t => {
  const workspace = fixture(t), runtimeDir = fakeRuntime(path.join(workspace, 'runtime'), '');
  const nested = path.join(workspace, 'nested'); fs.mkdirSync(nested);
  await assert.rejects(run({action:'status',workspace:nested},{runtimeDir}),{code:'NOT_INITIALIZED'});
  const config = path.join(workspace, '.teamai/config.yaml');
  fs.writeFileSync(config, JSON.stringify({scope:'project',projectRoot:nested}));
  await assert.rejects(run({action:'status',workspace},{runtimeDir}),{code:'WORKSPACE_MISMATCH'});
});
