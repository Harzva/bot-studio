'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveDshRuntimeModule } = require('../src/dsh-module');
const {
  HARNESS_CODING_TOOL_NAMES,
  HARNESS_DISCOVERY_TOOL_NAMES,
  createHarnessCodingTools,
  createHarnessDiscoveryTools,
  createHarnessCodingDependency
} = require('../src/harness-coding-tools');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function workspace(t) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-coding-test-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}
async function until(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) { if (predicate()) return; await pause(20); }
  throw new Error('Timed out waiting for subprocess evidence');
}
const dead = pid => { try { process.kill(pid, 0); return false; } catch (error) { if (error.code === 'ESRCH') return true; throw error; } };
const upstreamFs = async () => (await import(resolveDshRuntimeModule(require.resolve('@deepseek-ai/dsh-fs-local')))).LocalFileSystem;

test('definitions expose strict host-owned safe/confirm/danger tools and no delegated approval', async () => {
  const definitions = createHarnessCodingTools({ RISK: { safe: 'safe', confirm: 'confirm', danger: 'danger' }, failure: (message, code) => Object.assign(new Error(message), { code }) });
  assert.deepEqual(definitions.map(item => item.name), HARNESS_CODING_TOOL_NAMES);
  assert.deepEqual(definitions.map(item => item.risk), ['safe', 'confirm', 'danger', 'safe']);
  assert.deepEqual(definitions[3].params, { type: 'object', additionalProperties: false, required: [], properties: {} });
  for (const item of definitions) {
    assert.equal(item.delegatedSettings, undefined);
    assert.equal(item.params.additionalProperties, false);
    for (const key of ['cwd', 'botId', 'env', 'scope', 'workdir', 'run_in_background']) assert.equal(item.params.properties[key], undefined);
  }
  assert.throws(() => definitions[0].run({ file_path: 'file', botId: 'other' }, {}), { code: 'HARNESS_INVALID_ARGS' });
  assert.throws(() => definitions[0].run({ file_path: 'file' }, {}), { code: 'HARNESS_UNAVAILABLE' });
});

test('workspace metadata returns only the trusted scoped cwd and rejects model-supplied paths or revoked authority', async t => {
  const cwd = workspace(t);
  const outside = workspace(t);
  let guardCalls = 0;
  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'local-personal', cwd }), guard: () => { guardCalls++; return true; } });
  const info = await invoke('harness_workspace_info', {});
  assert.deepEqual(info, { value: { cwd } });
  assert.ok(guardCalls >= 2);
  await assert.rejects(invoke('harness_workspace_info', { cwd: outside }), { code: 'HARNESS_INVALID_ARGS' });
  const revoked = createHarnessCodingDependency({ scope: () => ({ botId: 'local-personal', cwd }), guard: () => false });
  await assert.rejects(revoked('harness_workspace_info', {}), { code: 'HARNESS_AUTHORITY_REVOKED' });
  const changedState = { botId: 'local-personal', cwd };
  let changedCalls = 0;
  const changedScope = createHarnessCodingDependency({ scope: () => changedState,
    guard: () => { if (++changedCalls === 2) changedState.botId = 'replacement'; return true; } });
  await assert.rejects(changedScope('harness_workspace_info', {}), { code: 'HARNESS_SCOPE_CHANGED' });
  assert.equal(fs.existsSync(path.join(cwd, 'file.txt')), false);
  assert.equal(fs.readdirSync(cwd).length, 0);
  assert.equal(fs.readdirSync(outside).length, 0);
});

test('real upstream read → atomic write → read → bash works without SuperTerminal or a model', async t => {
  const cwd = workspace(t);
  fs.writeFileSync(path.join(cwd, 'hello.txt'), 'before\n');
  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'local-personal', cwd }) });
  assert.equal((await invoke('harness_read', { file_path: 'hello.txt' })).value.lines[0].text, 'before');
  const actionState = {};
  const written = await invoke('harness_write', { file_path: 'hello.txt', content: 'after\nsecond\n' }, { actionState });
  assert.equal(written.actionApplied, true);
  assert.equal(actionState.actionApplied, true);
  assert.equal((await invoke('harness_read', { file_path: 'hello.txt', offset: 2, limit: 1 })).value.lines[0].text, 'second');
  const shell = await invoke('harness_bash', { command: 'printf shell; test -f hello.txt', description: 'Verify the written workspace file' });
  assert.equal(shell.value.exitCode, 0);
  assert.equal(shell.value.stdout.text, 'shell');
  assert.equal(shell.value.cwd, cwd);
  assert.equal(shell.actionApplied, true);
  await assert.rejects(invoke('harness_read', { file_path: 'missing.txt' }), /not found/);
});

test('missing scope, traversal, absolute escape, symlink parents and extra authority arguments are denied', async t => {
  const cwd = workspace(t), outside = workspace(t);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'private');
  fs.symlinkSync(outside, path.join(cwd, 'link'));
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(cwd, 'secret-link'));
  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'local', cwd }) });
  await assert.rejects(createHarnessCodingDependency()('harness_read', { file_path: 'file' }), { code: 'HARNESS_SCOPE_REQUIRED' });
  for (const file_path of ['../secret.txt', path.join(outside, 'secret.txt'), 'link/secret.txt', 'secret-link']) {
    await assert.rejects(invoke('harness_read', { file_path }), { code: 'HARNESS_PATH_DENIED' });
    await assert.rejects(invoke('harness_write', { file_path, content: 'changed' }), { code: 'HARNESS_PATH_DENIED' });
  }
  await assert.rejects(invoke('harness_bash', { command: 'true', description: 'test', env: {} }), { code: 'HARNESS_INVALID_ARGS' });
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'private');
});

test('bash scrubs inherited secrets and shell hooks and uses a private HOME', async t => {
  const cwd = workspace(t);
  const hook = path.join(cwd, 'hook.sh');
  fs.writeFileSync(hook, 'printf unsafe > hook-ran\n');
  const previous = { BASH_ENV: process.env.BASH_ENV, OPENBOT_TEST_SECRET: process.env.OPENBOT_TEST_SECRET };
  process.env.BASH_ENV = hook;
  process.env.OPENBOT_TEST_SECRET = 'must-not-pass';
  t.after(() => { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'local', cwd }) });
  const result = await invoke('harness_bash', { command: 'printf "%s|%s|%s" "${OPENBOT_TEST_SECRET-unset}" "${BASH_ENV-unset}" "$HOME"', description: 'Check isolated execution environment' });
  assert.match(result.value.stdout.text, /^unset\|unset\|/);
  const home = result.value.stdout.text.split('|')[2];
  assert.notEqual(home, os.homedir());
  assert.equal(fs.existsSync(home), false);
  assert.equal(fs.existsSync(path.join(cwd, 'hook-ran')), false);
});

test('bounded timeout kills and joins bash descendants before returning', async t => {
  const cwd = workspace(t);
  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'local', cwd }) });
  const result = await invoke('harness_bash', { command: 'sleep 30 & echo $! > child.pid; echo $$ > parent.pid; wait', description: 'Exercise managed process timeout', timeoutMs: 300 });
  assert.equal(result.value.timedOut, true);
  assert.equal(result.actionApplied, true);
  const child = Number(fs.readFileSync(path.join(cwd, 'child.pid'), 'utf8'));
  const parent = Number(fs.readFileSync(path.join(cwd, 'parent.pid'), 'utf8'));
  await until(() => dead(child) && dead(parent));
});

test('context cancellation joins long-running command and child and records possible effects', async t => {
  const cwd = workspace(t), controller = new AbortController(), actionState = {};
  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'local', cwd }) });
  const running = invoke('harness_bash', { command: 'sleep 30 & echo $! > child.pid; echo $$ > parent.pid; wait', description: 'Exercise managed command cancellation' }, { signal: controller.signal, actionState });
  // Attach rejection immediately; the tool must settle only after cleanup.
  const rejected = assert.rejects(running, error => error.actionApplied === true && /cancel/.test(error.message));
  await until(() => fs.existsSync(path.join(cwd, 'child.pid')));
  const child = Number(fs.readFileSync(path.join(cwd, 'child.pid'), 'utf8'));
  const parent = Number(fs.readFileSync(path.join(cwd, 'parent.pid'), 'utf8'));
  controller.abort(new Error('cancel tool'));
  await rejected;
  assert.equal(actionState.actionApplied, true);
  assert.equal(dead(child), true);
  assert.equal(dead(parent), true);
});

test('upstream output remains bounded and reports truncation', async t => {
  const cwd = workspace(t);
  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'local', cwd }) });
  const result = await invoke('harness_bash', { command: 'head -c 100000 /dev/zero | tr "\\0" x', description: 'Check bounded output collection' });
  assert.equal(result.value.stdout.truncated, true);
  assert.ok(Buffer.byteLength(result.value.stdout.text) <= 32000);
});

test('cancellation before atomic publication preserves old file and joins staging cleanup', async t => {
  const cwd = workspace(t), controller = new AbortController();
  fs.writeFileSync(path.join(cwd, 'file.txt'), 'before');
  const original = fs.fsyncSync;
  fs.fsyncSync = function (fd) {
    const result = original(fd);
    if (fs.fstatSync(fd).isFile()) controller.abort(new Error('cancel staged write'));
    return result;
  };
  t.after(() => { fs.fsyncSync = original; });
  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'local', cwd }), signal: controller.signal });
  await assert.rejects(invoke('harness_write', { file_path: 'file.txt', content: 'after' }), /cancel staged write/);
  assert.equal(fs.readFileSync(path.join(cwd, 'file.txt'), 'utf8'), 'before');
  assert.deepEqual(fs.readdirSync(cwd), ['file.txt']);
});

test('late cancellation after atomic commit reports actionApplied and keeps committed data', async t => {
  const cwd = workspace(t), controller = new AbortController();
  let applied = false;
  const actionState = { get actionApplied() { return applied; }, set actionApplied(value) {
    applied = value; if (value) controller.abort(new Error('cancel after commit'));
  } };
  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'local', cwd }), signal: controller.signal });
  await assert.rejects(invoke('harness_write', { file_path: 'file.txt', content: 'committed' }, { actionState }), error => error.actionApplied === true);
  assert.equal(actionState.actionApplied, true);
  assert.equal(fs.readFileSync(path.join(cwd, 'file.txt'), 'utf8'), 'committed');
  assert.deepEqual(fs.readdirSync(cwd), ['file.txt']);
});

test('authority revocation and scope identity changes fail closed before execution', async t => {
  const cwd = workspace(t), state = { botId: 'local', cwd };
  let calls = 0;
  const invoke = createHarnessCodingDependency({ scope: () => state, guard: () => { if (++calls === 2) state.botId = 'replacement'; } });
  await assert.rejects(invoke('harness_write', { file_path: 'file.txt', content: 'no' }), { code: 'HARNESS_SCOPE_CHANGED' });
  assert.equal(fs.existsSync(path.join(cwd, 'file.txt')), false);
  await assert.rejects(createHarnessCodingDependency({ scope: () => state, guard: () => false })('harness_read', { file_path: 'file.txt' }), { code: 'HARNESS_AUTHORITY_REVOKED' });
});

test('provider teardown failure carries AGENT_CLEANUP_FAILED and preserves possible effects', async t => {
  const cwd = workspace(t);
  const LocalSubprocessRuntime = (await import(resolveDshRuntimeModule(require.resolve('@deepseek-ai/dsh-subprocess-local')))).LocalSubprocessRuntime;
  const original = LocalSubprocessRuntime.prototype.spawn;
  LocalSubprocessRuntime.prototype.spawn = function (...args) {
    const handle = original.apply(this, args);
    return { ...handle, waitForExit: async () => {
      await handle.waitForExit();
      throw new Error('Controlled provider range observation failure');
    } };
  };
  t.after(() => { LocalSubprocessRuntime.prototype.spawn = original; });
  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'local', cwd }) });
  await assert.rejects(invoke('harness_bash', { command: 'printf committed > file.txt', description: 'Exercise managed range observation failure' }), error =>
    error.code === 'AGENT_CLEANUP_FAILED' && error.actionApplied === true);
  assert.equal(fs.readFileSync(path.join(cwd, 'file.txt'), 'utf8'), 'committed');
});

test('a file parent replaced during provider preparation is rejected before publication outside the workspace', async t => {
  const cwd = workspace(t), outside = workspace(t), parent = path.join(cwd, 'folder');
  fs.mkdirSync(parent);
  const original = fs.fsyncSync;
  let moved = false;
  fs.fsyncSync = function (fd) {
    const result = original(fd);
    if (!moved && fs.fstatSync(fd).isFile()) {
      moved = true;
      fs.renameSync(parent, path.join(cwd, 'original-folder'));
      fs.symlinkSync(outside, parent);
    }
    return result;
  };
  t.after(() => { fs.fsyncSync = original; });
  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'local', cwd }) });
  await assert.rejects(invoke('harness_write', { file_path: 'folder/file.txt', content: 'must stay inside' }));
  assert.equal(fs.existsSync(path.join(outside, 'file.txt')), false);
  assert.deepEqual(fs.readdirSync(path.join(cwd, 'original-folder')), []);
});

test('official read semantics use the anchored file inode when its directory is replaced during the read', async t => {
  const cwd = workspace(t), outside = workspace(t), parent = path.join(cwd, 'folder');
  fs.mkdirSync(parent); fs.writeFileSync(path.join(parent, 'file.txt'), 'authorized');
  fs.writeFileSync(path.join(outside, 'file.txt'), 'outside-private');
  const LocalFileSystem = await upstreamFs(), original = LocalFileSystem.prototype.readText;
  let actual;
  LocalFileSystem.prototype.readText = async function (...args) {
    assert.match(String(args[0].targetKey), /\/(?:dev|proc\/self)\/fd\/\d+$/);
    fs.renameSync(parent, path.join(cwd, 'original-folder')); fs.symlinkSync(outside, parent);
    actual = await original.apply(this, args);
    return actual;
  };
  t.after(() => { LocalFileSystem.prototype.readText = original; });
  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'local', cwd }) });
  await assert.rejects(invoke('harness_read', { file_path: 'folder/file.txt' }), /directory.*replaced/i);
  assert.equal(actual, 'authorized');
});

test('anchored aliases retain official streaming caps and binary/UTF-8 rejection', async t => {
  const cwd = workspace(t), invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'local', cwd }) });
  fs.writeFileSync(path.join(cwd, 'large.txt'), Buffer.alloc(10485761, 97));
  const read = await invoke('harness_read', { file_path: 'large.txt', limit: 1 });
  assert.equal(read.value.totalLines, 1);
  assert.match(read.value.lines[0].text, /line truncated/);
  assert.ok(read.value.lines[0].text.length < 2100);
  fs.writeFileSync(path.join(cwd, 'binary.txt'), Buffer.from([65, 0, 66]));
  await assert.rejects(invoke('harness_read', { file_path: 'binary.txt' }), /binary file/);
  fs.writeFileSync(path.join(cwd, 'invalid.txt'), Buffer.from([255]));
  await assert.rejects(invoke('harness_read', { file_path: 'invalid.txt' }), /invalid UTF-8/);
});

test('discovery tools keep HARNESS_CODING_TOOL_NAMES invariant and expose safe schemas', () => {
  assert.deepEqual(HARNESS_CODING_TOOL_NAMES, ['harness_read', 'harness_write', 'harness_bash', 'harness_workspace_info']);
  assert.deepEqual(HARNESS_DISCOVERY_TOOL_NAMES, ['harness_list_dir', 'harness_search']);
  const defs = createHarnessDiscoveryTools({
    RISK: { safe: 'safe', confirm: 'confirm', danger: 'danger' },
    failure: (message, code) => Object.assign(new Error(message), { code })
  });
  assert.deepEqual(defs.map(item => item.name), HARNESS_DISCOVERY_TOOL_NAMES);
  assert.deepEqual(defs.map(item => item.risk), ['safe', 'safe']);
  for (const item of defs) {
    assert.equal(item.params.additionalProperties, false);
    for (const key of ['cwd', 'botId', 'env', 'scope']) assert.equal(item.params.properties[key], undefined);
  }
  assert.throws(() => defs[0].run({}, {}), { code: 'HARNESS_UNAVAILABLE' });
  assert.throws(() => defs[1].run({ query: '' }, {}), { code: 'HARNESS_INVALID_ARGS' });
});

test('harness_list_dir lists inside cwd, skips .git/node_modules/symlinks, enforces depth/max_entries and rejects traversal', async t => {
  const cwd = workspace(t);
  const outside = workspace(t);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside-secret');
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.mkdirSync(path.join(cwd, 'src', 'nested'));
  fs.mkdirSync(path.join(cwd, '.git'));
  fs.mkdirSync(path.join(cwd, 'node_modules'));
  fs.writeFileSync(path.join(cwd, 'README.md'), 'hello');
  fs.writeFileSync(path.join(cwd, 'src', 'index.js'), 'console.log(1);\n');
  fs.writeFileSync(path.join(cwd, 'src', 'nested', 'deep.js'), 'deep\n');
  fs.writeFileSync(path.join(cwd, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(cwd, 'node_modules', 'pkg.js'), 'module.exports = 1;\n');
  fs.symlinkSync(outside, path.join(cwd, 'escape-dir'));
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(cwd, 'escape-file'));

  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'local-personal', cwd }) });

  const rootList = await invoke('harness_list_dir', {});
  assert.equal(rootList.value.cwd, cwd);
  assert.equal(rootList.value.dir, '.');
  assert.equal(rootList.value.truncated, false);
  const paths = rootList.value.entries.map(entry => entry.path);
  assert.ok(paths.includes('README.md'));
  assert.ok(paths.includes('src'));
  assert.ok(paths.includes(path.join('src', 'index.js')));
  assert.ok(paths.includes(path.join('src', 'nested')));
  assert.equal(paths.includes(path.join('src', 'nested', 'deep.js')), false);
  assert.equal(paths.some(item => item.includes('.git') || item.includes('node_modules') || item.includes('escape-')), false);

  const emptyDirList = await invoke('harness_list_dir', { dir_path: '', max_depth: 3 });
  assert.ok(emptyDirList.value.entries.some(entry => entry.path === path.join('src', 'nested', 'deep.js')));

  const subList = await invoke('harness_list_dir', { dir_path: 'src', max_depth: 1 });
  assert.equal(subList.value.dir, 'src');
  assert.deepEqual(subList.value.entries.map(e => e.path), [path.join('src', 'index.js'), path.join('src', 'nested')]);

  const capped = await invoke('harness_list_dir', { dir_path: '.', max_depth: 3, max_entries: 2 });
  assert.equal(capped.value.entries.length, 2);
  assert.equal(capped.value.truncated, true);

  for (const bad of ['../outside', path.join(outside, 'x'), 'escape-dir', 'escape-file']) {
    await assert.rejects(invoke('harness_list_dir', { dir_path: bad }), { code: 'HARNESS_PATH_DENIED' });
  }
});

test('harness_search searches UTF-8 text files inside cwd, skips .git/node_modules/symlinks/large/binary and enforces boundaries', async t => {
  const cwd = workspace(t);
  const outside = workspace(t);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'needle outside\n');
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.mkdirSync(path.join(cwd, '.git'));
  fs.mkdirSync(path.join(cwd, 'node_modules'));
  fs.writeFileSync(path.join(cwd, 'src', 'app.js'), 'const Needle = 1;\nconst other = 2;\nconst needleTwo = 3;\n');
  fs.writeFileSync(path.join(cwd, '.git', 'config'), 'needle in git\n');
  fs.writeFileSync(path.join(cwd, 'node_modules', 'dep.js'), 'needle in node_modules\n');
  fs.writeFileSync(path.join(cwd, 'binary.bin'), Buffer.from([110, 101, 101, 100, 108, 101, 0, 1]));
  fs.writeFileSync(path.join(cwd, 'huge.txt'), 'needle\n'.repeat(100000));
  fs.symlinkSync(outside, path.join(cwd, 'link-dir'));
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(cwd, 'link-file'));

  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'local-personal', cwd }) });

  const ci = await invoke('harness_search', { query: 'needle' });
  assert.equal(ci.value.query, 'needle');
  assert.equal(ci.value.dir, '.');
  assert.equal(ci.value.filesScanned, 1);
  assert.equal(ci.value.truncated, false);
  assert.deepEqual(ci.value.matches, [
    { file: path.join('src', 'app.js'), line: 1, text: 'const Needle = 1;' },
    { file: path.join('src', 'app.js'), line: 3, text: 'const needleTwo = 3;' }
  ]);

  const cs = await invoke('harness_search', { query: 'Needle', dir_path: 'src', case_sensitive: true });
  assert.deepEqual(cs.value.matches, [
    { file: path.join('src', 'app.js'), line: 1, text: 'const Needle = 1;' }
  ]);

  const capped = await invoke('harness_search', { query: 'needle', max_matches: 1 });
  assert.equal(capped.value.matches.length, 1);
  assert.equal(capped.value.truncated, true);

  for (const bad of ['../outside', path.join(outside, 'secret.txt'), 'link-dir', 'link-file']) {
    await assert.rejects(invoke('harness_search', { query: 'needle', dir_path: bad }), { code: 'HARNESS_PATH_DENIED' });
  }

  const revoked = createHarnessCodingDependency({ scope: () => ({ botId: 'local-personal', cwd }), guard: () => false });
  await assert.rejects(revoked('harness_search', { query: 'needle' }), { code: 'HARNESS_AUTHORITY_REVOKED' });
});
