'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const service = require('../src/file-audit-checkpoints');
const persistence = require('../src/persistence');
const cli = path.resolve(__dirname, '../scripts/checkpoint-file-audit.js');
const fixture = path.join(__dirname, 'fixtures/checkpoint-process.js');
const secret = 'CREDENTIAL_BODY_MUST_NEVER_BE_STORED_372186';

function sha(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}
function setup(t, fileCount = 3) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'openbot-checkpoint-'));
  const root = path.join(base, 'input');
  fs.mkdirSync(root);
  const statePath = path.join(base, 'private', 'state.json');
  for (let index = fileCount - 1; index >= 0; index--) fs.writeFileSync(path.join(root, index + '.txt'), index === 0 ? secret + '\n' : 'file-' + index + '\n\0');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, root, statePath, options: { root, statePath } };
}
function read(env) { return JSON.parse(fs.readFileSync(env.statePath, 'utf8')); }
function mutate(env, fn, refreshDigest = true) {
  const state = read(env);
  fn(state);
  if (refreshDigest) { const { stateDigest, ...body } = state; state.stateDigest = sha(canonical(body)); }
  fs.writeFileSync(env.statePath, JSON.stringify(state));
}
function error(code) { return (caught) => caught instanceof service.FileAuditCheckpointError && (Array.isArray(code) ? code.includes(caught.code) : caught.code === code); }
function command(env, action, extra = []) {
  return spawnSync(process.execPath, [cli, action, '--root', env.root, '--state', env.statePath, ...extra], { encoding: 'utf8', timeout: 15000 });
}
function child(env, mode, marker) {
  const proc = spawn(process.execPath, [fixture, mode, env.root, env.statePath, marker, marker + '.release'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  proc.stdout.on('data', (chunk) => { stdout += chunk; });
  proc.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve, reject) => { proc.on('error', reject); proc.on('close', (code, signal) => resolve({ code, signal, stdout, stderr })); });
  return { proc, done };
}
async function until(predicate, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for a real child process boundary');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('fixed read-only workflow persists sorted hashes and deterministic structural summaries without contents', (t) => {
  const env = setup(t);
  const created = service.createCheckpoint(env.options);
  assert.equal(created.status, 'created');
  assert.equal(created.executedSteps, 0);
  assert.equal(created.resumable, false);
  const pending = read(env);
  assert.deepEqual(pending.manifest.map((file) => file.path), ['0.txt', '1.txt', '2.txt']);
  assert.match(pending.implementationVersion, /^openbot-file-audit-v1:[a-f0-9]{64}$/);
  assert.ok(pending.algorithmVersion);
  for (const file of pending.manifest) assert.equal(file.sha256, sha(fs.readFileSync(path.join(env.root, file.path))));
  assert.equal(service.inspectCheckpoint(env.options).confirmedSteps, 0);
  const complete = service.runCheckpoint(env.options);
  assert.equal(complete.status, 'completed');
  assert.equal(complete.executedSteps, 3);
  assert.equal(complete.report.fileCount, 3);
  assert.equal(complete.report.lineFeeds, 3);
  assert.equal(complete.report.filesWithNul, 2);
  assert.equal(complete.report.totalBytes, fs.readdirSync(env.root).reduce((total, file) => total + fs.statSync(path.join(env.root, file)).size, 0));
  assert.deepEqual(service.resumeCheckpoint(env.options), { ...complete, executedSteps: 0 });
  assert.equal(fs.readFileSync(env.statePath, 'utf8').includes(secret), false);
  assert.equal(fs.readFileSync(env.statePath + '.bak', 'utf8').includes(secret), false);
  assert.equal(JSON.stringify(complete).includes(env.root), false);
  assert.equal(fs.existsSync(env.statePath + '.lock'), false);
  assert.equal(fs.statSync(env.statePath).mode & 0o777, 0o600);
});

test('create/run/inspect/resume CLI requires explicit paths and safe pause requires explicit resume', (t) => {
  const env = setup(t);
  const missing = spawnSync(process.execPath, [cli, 'create'], { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stderr).error.code, 'EXPLICIT_PATHS_REQUIRED');
  assert.equal(command(env, 'create').status, 0);
  const paused = command(env, 'run', ['--max-steps', '1']);
  assert.equal(paused.status, 0, paused.stderr);
  assert.equal(JSON.parse(paused.stdout).status, 'paused');
  assert.equal(JSON.parse(command(env, 'inspect').stdout).confirmedSteps, 1);
  assert.equal(JSON.parse(command(env, 'run').stderr).error.code, 'EXPLICIT_RESUME_REQUIRED');
  const resumed = command(env, 'resume');
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).executedSteps, 2);
  assert.equal(JSON.parse(resumed.stdout).status, 'completed');
  for (const args of [['--root', env.root], ['--max-steps', '0'], ['--max-steps', '-1'], ['--tool', 'write']]) {
    const bad = command(env, 'inspect', args);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, '');
  }
  assert.equal(paused.stdout.includes(secret) || resumed.stdout.includes(secret), false);
});

test('process A safely confirms one file and exits; independent process B executes only the two remaining steps', async (t) => {
  const env = setup(t);
  service.createCheckpoint(env.options);
  const markerA = path.join(env.base, 'process-a');
  const a = child(env, 'safe-pause', markerA);
  const resultA = await a.done;
  assert.equal(resultA.code, 0, resultA.stderr);
  assert.equal(JSON.parse(resultA.stdout).status, 'paused');
  const first = read(env).steps[0];
  const markerB = path.join(env.base, 'process-b');
  const b = child(env, 'resume', markerB);
  const resultB = await b.done;
  assert.equal(resultB.code, 0, resultB.stderr);
  assert.equal(JSON.parse(resultB.stdout).executedSteps, 2);
  assert.notEqual(a.proc.pid, b.proc.pid);
  assert.deepEqual(read(env).steps[0], first);
  const summaryA = fs.readFileSync(markerA + '.summary-scans', 'utf8').trim().split('\n').map(JSON.parse);
  const summaryB = fs.readFileSync(markerB + '.summary-scans', 'utf8').trim().split('\n').map(JSON.parse);
  const validationB = fs.readFileSync(markerB + '.hash-reads', 'utf8').trim().split('\n').map(JSON.parse);
  t.diagnostic(JSON.stringify({ summaryScansA: summaryA, summaryScansB: summaryB, hashReadsB: validationB }));
  assert.deepEqual(summaryA.map((row) => row.sha256), [first.result.sha256]);
  assert.deepEqual(summaryB.map((row) => row.sha256), read(env).manifest.slice(1).map((file) => file.sha256));
  assert.equal(summaryB.filter((row) => row.sha256 === first.result.sha256).length, 0);
  for (const file of read(env).manifest) assert.ok(validationB.some((row) => row.sha256 === file.sha256 && row.role === 'input-validation-sha'));
  const observedA = fs.readFileSync(markerA + '.executed', 'utf8').trim().split('\n').map(JSON.parse);
  const observedB = fs.readFileSync(markerB + '.executed', 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(observedA.length, 1);
  assert.deepEqual(observedB.map((row) => row.step), ['file-1', 'file-2']);
  const startedA = fs.readFileSync(markerA + '.started', 'utf8').trim().split('\n').map(JSON.parse);
  const startedB = fs.readFileSync(markerB + '.started', 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(startedA.map((row) => row.step), ['file-0']);
  assert.deepEqual(startedB.map((row) => row.step), ['file-1', 'file-2']);
  t.diagnostic(JSON.stringify({ processA: { pid: a.proc.pid, code: resultA.code, started: startedA, confirmed: observedA }, processB: { pid: b.proc.pid, code: resultB.code, started: startedB, confirmed: observedB }, preservedFirstResultDigest: first.resultDigest }));
  assert.equal(service.inspectCheckpoint(env.options).status, 'completed');
});

test('a backup symlink inserted after path checking never redirects a checkpoint write outside its state files', (t) => {
  const env = setup(t);
  service.createCheckpoint(env.options);
  const outside = path.join(env.base, 'outside.txt');
  const sentinel = 'OUTSIDE_SENTINEL_UNCHANGED';
  fs.writeFileSync(outside, sentinel);
  const prior = fs.readFileSync(env.statePath);
  const original = persistence.writeJson;
  let injected = false;
  persistence.writeJson = (file, state) => {
    if (!injected) { injected = true; fs.symlinkSync(outside, env.statePath + '.bak'); }
    return original(file, state);
  };
  let result;
  try { result = service.runCheckpoint({ ...env.options, maxSteps: 0 }); }
  finally { persistence.writeJson = original; }
  t.diagnostic(JSON.stringify({ injectedAfterCheck: injected, outsideUnchanged: fs.readFileSync(outside, 'utf8') === sentinel, status: result.status }));
  assert.equal(injected, true);
  assert.equal(fs.readFileSync(outside, 'utf8'), sentinel);
  assert.equal(fs.lstatSync(env.statePath + '.bak').isSymbolicLink(), false);
  assert.deepEqual(fs.readFileSync(env.statePath + '.bak'), prior);
  assert.equal(fs.statSync(env.statePath + '.bak').mode & 0o777, 0o600);
  assert.equal(result.status, 'paused');
});

test('a killed process at the durable running boundary is refused without replay or rewriting to pending', async (t) => {
  const env = setup(t);
  service.createCheckpoint(env.options);
  service.runCheckpoint({ ...env.options, maxSteps: 0 });
  const marker = path.join(env.base, 'crashed');
  const crashed = child(env, 'crash-running', marker);
  const outcome = await crashed.done;
  assert.equal(outcome.signal, 'SIGKILL');
  assert.equal(read(env).status, 'running');
  assert.equal(read(env).steps[0].status, 'running');
  const before = fs.readFileSync(env.statePath);
  const refused = command(env, 'resume');
  assert.equal(refused.status, 1);
  assert.ok(['STALE_LOCK_MISMATCH', 'UNCERTAIN_EXECUTION'].includes(JSON.parse(refused.stderr).error.code));
  assert.deepEqual(fs.readFileSync(env.statePath), before);
  assert.equal(fs.existsSync(marker + '.executed'), false);
  t.diagnostic(JSON.stringify({ killedPid: crashed.proc.pid, signal: outcome.signal, refused: JSON.parse(refused.stderr).error.code, stateBytesUnchanged: true, confirmedAfterCrash: false }));
});

test('two independent resume processes have one live writer and no repeated execution', async (t) => {
  const env = setup(t);
  service.createCheckpoint(env.options);
  service.runCheckpoint({ ...env.options, maxSteps: 0 });
  const marker = path.join(env.base, 'owner');
  const owner = child(env, 'hold-running', marker);
  t.after(() => { if (owner.proc.exitCode === null && owner.proc.signalCode === null) owner.proc.kill('SIGKILL'); });
  await until(() => fs.existsSync(marker));
  const competitor = command(env, 'resume');
  assert.equal(competitor.status, 1, competitor.stdout);
  assert.equal(JSON.parse(competitor.stderr).error.code, 'LOCKED');
  fs.writeFileSync(marker + '.release', 'go');
  const result = await owner.done;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).executedSteps, 3);
  assert.equal(read(env).status, 'completed');
  assert.equal(fs.readFileSync(marker + '.executed', 'utf8').trim().split('\n').length, 3);
  const starts = fs.readFileSync(marker + '.started', 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(starts.map((row) => row.step), ['file-0', 'file-1', 'file-2']);
  t.diagnostic(JSON.stringify({ ownerPid: owner.proc.pid, competitorPid: competitor.pid, competitorRefused: JSON.parse(competitor.stderr).error.code, ownerExit: result.code, started: starts }));
});

test('a dead owner lock is recoverable only when its token, pid, revision and state bytes match', async (t) => {
  const env = setup(t);
  service.createCheckpoint(env.options);
  const a = child(env, 'dead-paused-lock', path.join(env.base, 'dead-owner'));
  const result = await a.done;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.existsSync(env.statePath + '.lock'), true);
  const recovered = command(env, 'resume');
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).executedSteps, 2);
  assert.equal(fs.existsSync(env.statePath + '.lock'), false);
  t.diagnostic(JSON.stringify({ deadOwnerPid: a.proc.pid, deadOwnerExit: result.code, recoveryPid: recovered.pid, recoveredSteps: JSON.parse(recovered.stdout).executedSteps }));
});

test('a dead lock with mismatched credentials is retained and never removed as somebody else\'s lock', async (t) => {
  for (const credential of ['token', 'pid', 'revision', 'stateSha256']) await t.test(credential, async (t) => {
    const env = setup(t);
    service.createCheckpoint(env.options);
    const owner = child(env, 'dead-paused-lock', path.join(env.base, 'dead-owner'));
    const result = await owner.done;
    assert.equal(result.code, 0, result.stderr);
    const lockPath = env.statePath + '.lock';
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (credential === 'token') lock.token = '0'.repeat(32);
    if (credential === 'pid') lock.pid = 2147483647;
    if (credential === 'revision') lock.revision++;
    if (credential === 'stateSha256') lock.stateSha256 = '0'.repeat(64);
    fs.writeFileSync(lockPath, JSON.stringify(lock));
    const beforeLock = fs.readFileSync(lockPath);
    const beforeState = fs.readFileSync(env.statePath);
    const refused = command(env, 'resume');
    assert.equal(refused.status, 1);
    assert.equal(JSON.parse(refused.stderr).error.code, 'STALE_LOCK_MISMATCH');
    assert.deepEqual(fs.readFileSync(lockPath), beforeLock);
    assert.deepEqual(fs.readFileSync(env.statePath), beforeState);
  });
});

test('external state edits and silent incorrect saves cannot become acknowledged confirmations', async (t) => {
  for (const mode of ['external-edit', 'incorrect-save']) await t.test(mode, (t) => {
    const env = setup(t);
    service.createCheckpoint(env.options);
    const original = persistence.writeJson;
    let injected = false;
    persistence.writeJson = (file, state) => {
      original(file, state);
      if (!injected && state.status === 'running') {
        injected = true;
        if (mode === 'incorrect-save') fs.writeFileSync(file, JSON.stringify({ ...state, revision: state.revision + 1 }));
        else {
          const lockPath = env.statePath + '.lock';
          const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          fs.writeFileSync(lockPath, JSON.stringify({ ...lock, token: '0'.repeat(32) }));
        }
      }
    };
    try {
      assert.throws(() => service.runCheckpoint(env.options), error(mode === 'incorrect-save' ? 'STATE_WRITE_FAILED' : 'LOCK_LOST'));
    } finally { persistence.writeJson = original; }
    assert.equal(injected, true);
    assert.equal(read(env).steps.filter((step) => step.status === 'confirmed').length, 0);
  });
});

test('content changes, additions and deletions each reject a paused checkpoint', async (t) => {
  for (const change of ['content', 'addition', 'deletion']) await t.test(change, (t) => {
    const env = setup(t);
    service.createCheckpoint(env.options);
    service.runCheckpoint({ ...env.options, maxSteps: 1 });
    if (change === 'content') fs.appendFileSync(path.join(env.root, '1.txt'), 'modified');
    if (change === 'addition') fs.writeFileSync(path.join(env.root, 'new.txt'), 'added');
    if (change === 'deletion') fs.unlinkSync(path.join(env.root, '2.txt'));
    assert.throws(() => service.resumeCheckpoint(env.options), error('INPUT_CHANGED'));
    assert.equal(read(env).confirmedSteps, undefined);
    assert.equal(read(env).steps.filter((step) => step.status === 'confirmed').length, 1);
  });
});

test('missing/changed versions, fake tools, unknown steps and inconsistent results are refused even with a refreshed state digest', async (t) => {
  const cases = [
    ['missing implementation', (state) => { delete state.implementationVersion; }, 'INVALID_STATE'],
    ['changed implementation', (state) => { state.implementationVersion += '-changed'; }, 'VERSION_MISMATCH'],
    ['missing algorithm', (state) => { state.algorithmVersion = ''; }, 'VERSION_MISMATCH'],
    ['changed algorithm', (state) => { state.algorithmVersion += '-changed'; }, 'VERSION_MISMATCH'],
    ['fake writing tool', (state) => { state.steps[1].tool = 'file.write'; }, 'INVALID_STEP'],
    ['unknown boundary', (state) => { state.status = 'unknown'; state.steps[1].status = 'unknown'; state.steps[1].errorCode = 'STEP_FAILED'; }, 'UNCERTAIN_EXECUTION'],
    ['untrusted public error text', (state) => { state.status = 'unknown'; state.steps[1].status = 'unknown'; state.steps[1].errorCode = secret; }, 'INVALID_STEP'],
    ['running boundary', (state) => { state.status = 'running'; state.steps[1].status = 'running'; }, 'UNCERTAIN_EXECUTION'],
    ['wrong result hash', (state) => { state.steps[0].resultDigest = '0'.repeat(64); }, 'RESULT_MISMATCH'],
    ['result SHA disagrees with manifest despite matching result hash', (state) => { state.steps[0].result.sha256 = '0'.repeat(64); state.steps[0].resultDigest = sha(canonical(state.steps[0].result)); }, 'RESULT_MISMATCH'],
    ['invalid summary shape with matching hash', (state) => { state.steps[0].result.summary.lineFeeds = state.steps[0].result.sizeBytes + 1; state.steps[0].resultDigest = sha(canonical(state.steps[0].result)); }, 'RESULT_MISMATCH'],
    ['out of order confirmation', (state) => { [state.steps[0].status, state.steps[1].status] = ['pending', 'confirmed']; }, 'INVALID_STEP'],
  ];
  for (const [name, change, expected] of cases) await t.test(name, (t) => {
    const env = setup(t);
    service.createCheckpoint(env.options);
    service.runCheckpoint({ ...env.options, maxSteps: 1 });
    mutate(env, change);
    const before = fs.readFileSync(env.statePath);
    assert.throws(() => service.resumeCheckpoint(env.options), error(expected));
    assert.deepEqual(fs.readFileSync(env.statePath), before);
  });
});

test('primary corruption never silently loads a valid backup, and state/report digests detect tampering', async (t) => {
  for (const mode of ['corrupt', 'stateDigest', 'reportDigest']) await t.test(mode, (t) => {
    const env = setup(t);
    service.createCheckpoint(env.options);
    service.runCheckpoint(env.options);
    assert.ok(fs.existsSync(env.statePath + '.bak'));
    if (mode === 'corrupt') fs.writeFileSync(env.statePath, '{broken');
    else if (mode === 'stateDigest') mutate(env, (state) => { state.revision++; }, false);
    else mutate(env, (state) => { state.report.lineFeeds++; });
    assert.throws(() => service.inspectCheckpoint(env.options), error(mode === 'corrupt' ? 'STATE_CORRUPT' : mode === 'stateDigest' ? 'STATE_DIGEST_MISMATCH' : 'RESULT_MISMATCH'));
  });
});

test('symlink roots, inputs, state and backup paths, in-root state and nonregular entries are rejected', async (t) => {
  for (const mode of ['root-symlink', 'input-symlink', 'state-symlink', 'backup-symlink', 'state-inside', 'fifo']) await t.test(mode, (t) => {
    const env = setup(t);
    let options = env.options;
    if (mode === 'root-symlink') { const link = path.join(env.base, 'root-link'); fs.symlinkSync(env.root, link); options = { ...options, root: link }; }
    if (mode === 'input-symlink') fs.symlinkSync(path.join(env.root, '0.txt'), path.join(env.root, 'linked'));
    if (mode === 'state-symlink' || mode === 'backup-symlink') {
      fs.mkdirSync(path.dirname(env.statePath));
      fs.symlinkSync(path.join(env.root, '0.txt'), env.statePath + (mode === 'backup-symlink' ? '.bak' : ''));
    }
    if (mode === 'state-inside') options = { ...options, statePath: path.join(env.root, 'state.json') };
    if (mode === 'fifo') {
      const made = spawnSync('mkfifo', [path.join(env.root, 'pipe')]);
      assert.equal(made.status, 0);
    }
    assert.throws(() => service.createCheckpoint(options), error(mode === 'state-inside' ? 'STATE_INSIDE_INPUT' : 'UNSAFE_PATH'));
  });
});

test('fixed file, byte and state limits reject before execution; empty input and zero-step pause are bounded', async (t) => {
  await t.test('oversized input file', (t) => {
    const env = setup(t, 0);
    const fd = fs.openSync(path.join(env.root, 'huge'), 'w'); fs.ftruncateSync(fd, service.LIMITS.maxFileBytes + 1); fs.closeSync(fd);
    assert.throws(() => service.createCheckpoint(env.options), error('INPUT_LIMIT'));
  });
  await t.test('too many input files', (t) => {
    const env = setup(t, 0);
    for (let index = 0; index <= service.LIMITS.maxFiles; index++) fs.writeFileSync(path.join(env.root, String(index)), '');
    assert.throws(() => service.createCheckpoint(env.options), error('INPUT_LIMIT'));
  });
  await t.test('total input bytes', (t) => {
    const env = setup(t, 0);
    for (let index = 0; index < 5; index++) {
      const fd = fs.openSync(path.join(env.root, String(index)), 'w'); fs.ftruncateSync(fd, service.LIMITS.maxFileBytes); fs.closeSync(fd);
    }
    assert.throws(() => service.createCheckpoint(env.options), error('INPUT_LIMIT'));
  });
  await t.test('directory depth', (t) => {
    const env = setup(t, 0);
    fs.mkdirSync(path.join(env.root, ...Array(service.LIMITS.maxDepth + 1).fill('nested')), { recursive: true });
    assert.throws(() => service.createCheckpoint(env.options), error('INPUT_LIMIT'));
  });
  await t.test('oversized state', (t) => {
    const env = setup(t); service.createCheckpoint(env.options);
    const fd = fs.openSync(env.statePath, 'w'); fs.ftruncateSync(fd, service.LIMITS.maxStateBytes + 1); fs.closeSync(fd);
    assert.throws(() => service.inspectCheckpoint(env.options), error('STATE_LIMIT'));
  });
  await t.test('empty inventory', (t) => {
    const env = setup(t, 0); service.createCheckpoint(env.options);
    const result = service.runCheckpoint({ ...env.options, maxSteps: 0 });
    assert.equal(result.status, 'completed'); assert.equal(result.report.fileCount, 0);
  });
  await t.test('safe zero-step pause', (t) => {
    const env = setup(t); service.createCheckpoint(env.options);
    assert.equal(service.runCheckpoint({ ...env.options, maxSteps: 0 }).status, 'paused');
    assert.equal(service.resumeCheckpoint({ ...env.options, maxSteps: 0 }).executedSteps, 0);
    assert.throws(() => service.resumeCheckpoint({ ...env.options, maxSteps: -1 }), error('INVALID_MAX_STEPS'));
  });
});

test('persistence save failures stop at uncertainty and never report a false confirmation', (t) => {
  const env = setup(t); service.createCheckpoint(env.options);
  const original = persistence.writeJson;
  persistence.writeJson = (file, state) => {
    if (state.status === 'paused' && state.steps.some((step) => step.status === 'confirmed')) throw new Error('injected private failure');
    original(file, state);
  };
  try { assert.throws(() => service.runCheckpoint(env.options), error('STATE_WRITE_FAILED')); }
  finally { persistence.writeJson = original; }
  assert.equal(read(env).status, 'running');
  assert.equal(read(env).steps[0].result, null);
  assert.throws(() => service.resumeCheckpoint(env.options), error('UNCERTAIN_EXECUTION'));
});
