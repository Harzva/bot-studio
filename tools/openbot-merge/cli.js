#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const T7 = '/Volumes/T7';
const T7_UUID = 'B019D3F1-0252-492E-9BEB-5AB258838080';
const SANDISK = '/Volumes/SanDisk';
const SANDISK_UUID = 'D7B5671D-0661-4446-8AEF-08F7345F662B';
const MIN_FREE = 10 * 1024 ** 3;
const UI_DESCRIPTOR = 'renderer/ui-baseline.json';
const TESTS = [
  'test/desktop-companion.test.js',
  'test/hardware-display.test.js',
  'test/hardware-avatar-compat.test.js',
  'test/skin-market-contract.test.js',
  'test/openbot-merge-cli.test.js'
];

function usage() {
  console.log(`OpenBot merge flow

Commands:
  plan    --ours <ref> --theirs <ref> [--repo <path>] [--theirs-repo <path>] [--fetch] [--json]
  start   --ours <ref> --theirs <ref> [--theirs-repo <path>] [--branch <name>] [--worktree <path>]
          [--state <path>] [--fetch] [--no-link-deps] [--json]
  status  [--worktree <path>] [--state <path>] [--json]
  verify  [--worktree <path>] [--state <path>] [--quick] [--json]
  commit  [--worktree <path>] [--state <path>] -m <message> [--json]
  build   [--worktree <path>] [--state <path>] --entry <build-on-kulang.sh> [--json]
  cleanup [--worktree <path>] [--state <path>] [--json]

The default repository is the current Git worktree. A local feature checkout can
be supplied with --theirs-repo; its resolved commit is fetched into the formal
repository before planning or merging. No command installs or replaces the
canonical OpenBot.app.`);
}

function fail(message) {
  const error = new Error(message);
  error.cli = true;
  throw error;
}

function parseArgs(argv) {
  const command = argv[0];
  const options = { _: [] };
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      options._.push(...argv.slice(index + 1));
      break;
    }
    if (arg === '-m') {
      if (index + 1 >= argv.length) fail('-m requires a value');
      options.message = argv[++index];
      continue;
    }
    if (!arg.startsWith('--')) {
      options._.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const key = arg.slice(2, eq < 0 ? undefined : eq);
    if (eq >= 0) {
      options[key] = arg.slice(eq + 1);
    } else if (index + 1 < argv.length && !argv[index + 1].startsWith('--')) {
      options[key] = argv[++index];
    } else {
      options[key] = true;
    }
  }
  return { command, options };
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env || process.env,
    input: options.input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  });
  if (result.error) throw result.error;
  return {
    status: result.status === null ? -1 : result.status,
    signal: result.signal,
    stdout: result.stdout || '',
    stderr: result.stderr || ''
  };
}

function commandError(command, args, result) {
  const detail = [result.stderr, result.stdout].filter(Boolean).join('\n').trim();
  return new Error(`${command} ${args.join(' ')} failed (${result.status})${detail ? `\n${detail}` : ''}`);
}

function mustRun(command, args, options = {}) {
  const result = run(command, args, options);
  if (result.status !== 0) throw commandError(command, args, result);
  return result;
}

function git(args, cwd, options = {}) {
  return mustRun('git', args, { ...options, cwd }).stdout.trim();
}

function gitResult(args, cwd, options = {}) {
  return run('git', args, { ...options, cwd });
}

function repositoryRoot(cwd = process.cwd()) {
  const result = gitResult(['rev-parse', '--show-toplevel'], cwd);
  if (result.status !== 0) fail(`Not a Git worktree: ${cwd}`);
  return result.stdout.trim();
}

function resolveCommit(repo, ref) {
  const result = gitResult(['rev-parse', '--verify', `${ref}^{commit}`], repo);
  if (result.status !== 0) fail(`Unknown commit ref: ${ref}`);
  return result.stdout.trim();
}

function short(commit) {
  return commit.slice(0, 12);
}

function timestamp(date = new Date()) {
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function safePart(value) {
  return String(value).replace(/[^a-zA-Z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'merge';
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function showFile(repo, ref, file) {
  const result = gitResult(['show', `${ref}:${file}`], repo);
  return result.status === 0 ? result.stdout : null;
}

function prepareTheirs(repo, options) {
  if (!options.theirs) fail('--theirs is required');
  if (!options['theirs-repo']) return { commit: resolveCommit(repo, options.theirs), sourceRepo: null };
  const sourceRepo = repositoryRoot(path.resolve(options['theirs-repo']));
  const requested = options.theirs;
  const commit = resolveCommit(sourceRepo, requested);
  let fetched = null;
  if (gitResult(['cat-file', '-e', `${commit}^{commit}`], repo).status !== 0) {
    const refName = `refs/openbot-merge/theirs-${crypto.createHash('sha1')
      .update(`${sourceRepo}\0${commit}`).digest('hex').slice(0, 12)}`;
    fetched = refName;
    let result = gitResult(['fetch', '--no-tags', '--no-write-fetch-head', sourceRepo, `${requested}:${refName}`], repo);
    if (result.status !== 0) {
      result = gitResult(['fetch', '--no-tags', '--no-write-fetch-head', sourceRepo, commit], repo);
    }
    if (result.status !== 0) throw commandError('git fetch', [sourceRepo, requested], result);
  }
  if (gitResult(['cat-file', '-e', `${commit}^{commit}`], repo).status !== 0) {
    fail(`Fetched commit is not available locally: ${commit}`);
  }
  return { commit, sourceRepo, fetched };
}

function nameStatus(repo, base, target) {
  const text = git(['diff', '--name-status', '--find-renames', base, target], repo);
  if (!text) return [];
  return text.split('\n').filter(Boolean).map(line => {
    const fields = line.split('\t');
    if (fields[0].startsWith('R') || fields[0].startsWith('C')) {
      return { status: fields[0], oldPath: fields[1], path: fields[2] };
    }
    return { status: fields[0], path: fields[1] };
  });
}

function readVersion(repo, ref) {
  const text = showFile(repo, ref, 'package.json');
  if (!text) return null;
  try { return JSON.parse(text).version || null; } catch { return null; }
}

function mergeTree(repo, ours, theirs) {
  const result = gitResult(['merge-tree', '--write-tree', '--name-only', ours, theirs], repo);
  if (result.status !== 0 && result.status !== 1) {
    throw commandError('git merge-tree', [ours, theirs], result);
  }
  const lines = result.stdout.split(/\r?\n/);
  const tree = lines.shift() || null;
  const conflictFiles = [];
  for (const line of lines) {
    if (!line) break;
    conflictFiles.push(line);
  }
  return { clean: result.status === 0, tree, conflictFiles, messages: lines.join('\n').trim() };
}

function baselineFiles(repo, ref) {
  const text = showFile(repo, ref, UI_DESCRIPTOR);
  if (!text) return new Set();
  try { return new Set(Object.keys(JSON.parse(text).files || {})); } catch { return new Set(); }
}

function collectPlan(repo, options) {
  const oursCommit = resolveCommit(repo, options.ours || 'HEAD');
  const theirsInfo = prepareTheirs(repo, options);
  const mergeBase = git(['merge-base', oursCommit, theirsInfo.commit], repo);
  const counts = git(['rev-list', '--left-right', '--count', `${oursCommit}...${theirsInfo.commit}`], repo)
    .split(/\s+/).map(Number);
  const oursChanges = nameStatus(repo, mergeBase, oursCommit);
  const theirsChanges = nameStatus(repo, mergeBase, theirsInfo.commit);
  const oursPaths = new Set(oursChanges.map(change => change.path));
  const theirsPaths = new Set(theirsChanges.map(change => change.path));
  const overlap = [...oursPaths].filter(file => theirsPaths.has(file)).sort();
  const preview = mergeTree(repo, oursCommit, theirsInfo.commit);
  const protectedFiles = new Set([...baselineFiles(repo, oursCommit), ...baselineFiles(repo, theirsInfo.commit)]);
  const changedPaths = new Set([...oursPaths, ...theirsPaths]);
  const protectedTouched = [...changedPaths].filter(file => protectedFiles.has(file) || file === UI_DESCRIPTOR).sort();
  const packageLockChanged = changedPaths.has('package-lock.json');
  return {
    repo,
    ours: { ref: options.ours || 'HEAD', commit: oursCommit, version: readVersion(repo, oursCommit) },
    theirs: {
      ref: options.theirs,
      commit: theirsInfo.commit,
      version: readVersion(repo, theirsInfo.commit),
      sourceRepo: theirsInfo.sourceRepo,
      fetchedRef: theirsInfo.fetched
    },
    mergeBase,
    counts: { oursOnly: counts[0], theirsOnly: counts[1] },
    changed: {
      ours: oursChanges.map(change => change.path),
      theirs: theirsChanges.map(change => change.path)
    },
    overlap,
    protectedTouched,
    packageLockChanged,
    cleanMerge: preview.clean,
    conflictFiles: preview.conflictFiles,
    mergeTree: preview.tree
  };
}

function printPlan(plan) {
  console.log('OpenBot merge plan');
  console.log(`  formal : ${plan.ours.ref} ${short(plan.ours.commit)}  v${plan.ours.version || '?'}`);
  console.log(`  feature: ${plan.theirs.ref} ${short(plan.theirs.commit)}  v${plan.theirs.version || '?'}`);
  if (plan.theirs.sourceRepo) console.log(`  source : ${plan.theirs.sourceRepo}`);
  console.log(`  base   : ${short(plan.mergeBase)}`);
  console.log(`  commits: formal +${plan.counts.oursOnly}, feature +${plan.counts.theirsOnly}`);
  console.log(`  files  : formal ${plan.changed.ours.length}, feature ${plan.changed.theirs.length}, overlap ${plan.overlap.length}`);
  console.log(`  merge  : ${plan.cleanMerge ? 'clean preview' : `${plan.conflictFiles.length} conflict file(s)`}`);
  if (plan.conflictFiles.length) {
    console.log('  conflicts:');
    for (const file of plan.conflictFiles) console.log(`    - ${file}`);
  }
  if (plan.overlap.length) {
    console.log('  overlapping files:');
    for (const file of plan.overlap) console.log(`    - ${file}`);
  }
  if (plan.protectedTouched.length) {
    console.log('  reviewed UI/protected files touched:');
    for (const file of plan.protectedTouched) console.log(`    - ${file}`);
  }
  if (plan.packageLockChanged) console.log('  dependency lock changed: verify node_modules before reusing it');
  if (plan.ours.version !== plan.theirs.version) {
    console.log('  versions differ: choose the result version only after semantic merge review');
  }
  console.log('  next   : resolve per-file; never replace the formal tree wholesale');
}

function volumeFor(target) {
  const absolute = path.resolve(target);
  for (const volume of [
    { mount: T7, uuid: T7_UUID, label: 'T7' },
    { mount: SANDISK, uuid: SANDISK_UUID, label: 'SanDisk' }
  ]) {
    if (absolute === volume.mount || absolute.startsWith(`${volume.mount}/`)) return volume;
  }
  fail(`Merge worktrees must live under verified T7 or SanDisk storage: ${absolute}`);
}

function verifyVolume(target) {
  const volume = volumeFor(target);
  const info = mustRun('/usr/sbin/diskutil', ['info', '-plist', volume.mount]).stdout;
  const uuid = mustRun('/usr/bin/plutil', ['-extract', 'VolumeUUID', 'raw', '-o', '-', '-'], { input: info }).stdout.trim();
  const filesystem = mustRun('/usr/bin/plutil', ['-extract', 'FilesystemType', 'raw', '-o', '-', '-'], { input: info }).stdout.trim();
  const mount = mustRun('/usr/bin/plutil', ['-extract', 'MountPoint', 'raw', '-o', '-', '-'], { input: info }).stdout.trim();
  if (uuid !== volume.uuid || filesystem !== 'apfs' || mount !== volume.mount) {
    fail(`${volume.label} must be mounted APFS with UUID ${volume.uuid}`);
  }
  const stat = fs.statfsSync(volume.mount);
  const free = Number(stat.bavail) * Number(stat.bsize);
  if (free < MIN_FREE) fail(`${volume.label} has less than 10 GiB free`);
  return { ...volume, free };
}

function worktreePaths(worktree, options = {}) {
  const wt = path.resolve(worktree);
  let state = options.state ? path.resolve(options.state) : null;
  if (!state) {
    if (path.basename(wt) === 'source') state = path.join(path.dirname(wt), 'merge-state.json');
    else state = `${wt}.merge-state.json`;
  }
  const runDir = path.dirname(state);
  return { worktree: wt, state, runDir, evidence: path.join(runDir, 'evidence') };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(temporary, file);
}

function writeDependenciesLink(repo, worktree, information) {
  if (information['no-link-deps'] || fs.existsSync(path.join(worktree, 'node_modules'))) return null;
  const sourceModules = path.join(repo, 'node_modules');
  const sourceLock = path.join(repo, 'package-lock.json');
  const targetLock = path.join(worktree, 'package-lock.json');
  if (!fs.existsSync(path.join(sourceModules, 'electron', 'package.json')) ||
      !fs.existsSync(sourceLock) || !fs.existsSync(targetLock)) return null;
  const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (digest(sourceLock) !== digest(targetLock)) return null;
  fs.symlinkSync(sourceModules, path.join(worktree, 'node_modules'), 'dir');
  return sourceModules;
}

function startMerge(repo, options) {
  const plan = collectPlan(repo, options);
  const run = `openbot-merge-${short(plan.ours.commit)}-${short(plan.theirs.commit)}-${timestamp()}`;
  const worktree = options.worktree
    ? path.resolve(options.worktree)
    : path.join(T7, 'Builds', run, 'source');
  const paths = worktreePaths(worktree, options);
  const volume = verifyVolume(worktree);
  if (fs.existsSync(worktree)) fail(`Worktree already exists: ${worktree}`);
  fs.mkdirSync(paths.runDir, { recursive: true });
  const branch = options.branch || `integration/merge-${short(plan.ours.commit)}-${short(plan.theirs.commit)}`;
  if (gitResult(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repo).status === 0) {
    fail(`Branch already exists: ${branch}`);
  }
  mustRun('git', ['worktree', 'add', '-b', branch, worktree, plan.ours.commit], { cwd: repo });
  const linkedNodeModules = writeDependenciesLink(repo, worktree, options);
  const merge = gitResult(['-c', 'merge.conflictStyle=zdiff3', 'merge', '--no-ff', '--no-commit', plan.theirs.commit], worktree);
  if (merge.status !== 0 && merge.status !== 1) throw commandError('git merge', [plan.theirs.commit], merge);
  const mergeHead = gitResult(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], worktree).stdout.trim();
  const conflicts = git(['diff', '--name-only', '--diff-filter=U'], worktree).split('\n').filter(Boolean);
  const state = {
    schema: 1,
    startedAt: new Date().toISOString(),
    repo,
    worktree,
    branch,
    ours: plan.ours,
    theirs: plan.theirs,
    mergeBase: plan.mergeBase,
    mergeHead: mergeHead || plan.theirs.commit,
    conflicts,
    overlap: plan.overlap,
    protectedTouched: plan.protectedTouched,
    linkedNodeModules,
    volume: { label: volume.label, uuid: volume.uuid, free: volume.free },
    verification: null,
    commit: null
  };
  writeJson(paths.state, state);
  return { ...paths, state: paths.state, summary: state, plan };
}

function readState(paths, required = false) {
  const state = readJsonFile(paths.state);
  if (required && !state) fail(`Merge state not found: ${paths.state}`);
  return state;
}

function inspectWorktree(worktree, options) {
  const wt = path.resolve(worktree || process.cwd());
  const root = repositoryRoot(wt);
  const paths = worktreePaths(root, options);
  const mergeHead = gitResult(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], root).stdout.trim() || null;
  const conflicts = git(['diff', '--name-only', '--diff-filter=U'], root).split('\n').filter(Boolean);
  const porcelain = git(['status', '--porcelain=v1', '--untracked-files=all'], root).split('\n').filter(Boolean);
  const staged = [];
  const unstaged = [];
  const untracked = [];
  for (const line of porcelain) {
    if (line.startsWith('?? ')) untracked.push(line.slice(3));
    else {
      if (line[0] !== ' ') staged.push(line.slice(3));
      if (line[1] !== ' ') unstaged.push(line.slice(3));
    }
  }
  const whitespace = gitResult(['diff', '--check'], root);
  const stagedWhitespace = gitResult(['diff', '--check', '--cached'], root);
  return {
    repo: root,
    worktree: root,
    branch: git(['branch', '--show-current'], root) || null,
    head: resolveCommit(root, 'HEAD'),
    mergeHead,
    conflicts,
    staged,
    unstaged,
    untracked,
    whitespace: [stagedWhitespace.stdout, stagedWhitespace.stderr, whitespace.stdout, whitespace.stderr].filter(Boolean).join('\n').trim(),
    paths,
    state: readState(paths)
  };
}

function printStatus(status) {
  console.log('OpenBot merge status');
  console.log(`  worktree: ${status.worktree}`);
  console.log(`  branch  : ${status.branch || '(detached)'}  HEAD ${short(status.head)}`);
  console.log(`  merge   : ${status.mergeHead ? `in progress ${short(status.mergeHead)}` : 'none'}`);
  console.log(`  conflicts: ${status.conflicts.length}`);
  for (const file of status.conflicts) console.log(`    - ${file}`);
  console.log(`  staged ${status.staged.length}, unstaged ${status.unstaged.length}, untracked ${status.untracked.length}`);
  if (status.whitespace) console.log(`  diff-check: needs cleanup\n${status.whitespace}`);
  const verification = status.paths && readJsonFile(path.join(status.paths.runDir, 'verification.json'));
  if (verification) console.log(`  verification: ${verification.ok ? 'pass' : 'fail'} (${verification.mode || 'unknown'}) ${verification.completedAt || ''}`);
}

function findConflictMarkers(root, files) {
  const found = [];
  const pattern = /^(<{7}(?:\s|$)|={7}$|>{7}(?:\s|$))/;
  for (const file of files) {
    const absolute = path.join(root, file);
    if (!fs.existsSync(absolute) || !fs.lstatSync(absolute).isFile()) continue;
    const buffer = fs.readFileSync(absolute);
    if (buffer.includes(0)) continue;
    const lines = buffer.toString('utf8').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      if (pattern.test(lines[index])) found.push({ file, line: index + 1, marker: lines[index].slice(0, 20) });
    }
  }
  return found;
}

function runLogged(command, args, options) {
  const started = Date.now();
  const result = run(command, args, options);
  return {
    command: [command, ...args].join(' '),
    status: result.status,
    durationMs: Date.now() - started,
    stdout: result.stdout,
    stderr: result.stderr,
    ok: result.status === 0
  };
}

function verificationFingerprint(root) {
  return {
    head: resolveCommit(root, 'HEAD'),
    mergeHead: gitResult(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], root).stdout.trim() || null,
    stagedTree: git(['write-tree'], root)
  };
}

function verifyMerge(worktree, options) {
  const status = inspectWorktree(worktree, options);
  const paths = status.paths;
  fs.mkdirSync(paths.evidence, { recursive: true });
  const tmp = path.join(paths.runDir, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  const changed = git(['diff', '--name-only', '-z', 'HEAD'], status.worktree).stdout.split('\0').filter(Boolean);
  const markers = findConflictMarkers(status.worktree, changed);
  const checks = [];
  checks.push({
    name: 'conflicts',
    ok: status.conflicts.length === 0 && markers.length === 0 && !status.whitespace,
    conflicts: status.conflicts,
    markers,
    whitespace: status.whitespace
  });
  if (!fs.existsSync(path.join(status.worktree, 'node_modules', 'electron', 'package.json'))) {
    checks.push({ name: 'dependencies', ok: false, error: 'node_modules missing; start with dependency linking or run npm ci' });
  } else {
    const env = { ...process.env, TMPDIR: tmp };
    const baseline = runLogged('npm', ['run', 'check:ui-baseline'], { cwd: status.worktree, env });
    checks.push({ name: 'ui-baseline', ...baseline });
    const tests = [
      ['node', ['--test', ...TESTS]],
      ['node', ['--test', ...(options.quick
        ? ['--test-name-pattern=combined local candidate|retains all', 'test/ui-baseline.test.js']
        : ['test/ui-baseline.test.js'])]]
    ];
    for (const [command, args] of tests) {
      checks.push({ name: args.includes('test/ui-baseline.test.js') ? 'ui-baseline-tests' : 'targeted-tests', ...runLogged(command, args, { cwd: status.worktree, env }) });
    }
  }
  const log = checks.map(check => {
    const heading = `===== ${check.name}: ${check.ok ? 'PASS' : 'FAIL'} =====`;
    if (check.command) return `${heading}\n$ ${check.command}\n${check.stdout}${check.stderr}`;
    return `${heading}\n${JSON.stringify(check, null, 2)}`;
  }).join('\n\n');
  const logFile = path.join(paths.evidence, `verify-${timestamp()}.log`);
  fs.writeFileSync(logFile, `${log}\n`);
  const fingerprint = verificationFingerprint(status.worktree);
  const result = {
    schema: 1,
    ok: checks.every(check => check.ok),
    mode: options.quick ? 'quick' : 'full',
    completedAt: new Date().toISOString(),
    fingerprint,
    checks: checks.map(check => ({
      name: check.name,
      ok: check.ok,
      durationMs: check.durationMs,
      command: check.command,
      conflicts: check.conflicts,
      markers: check.markers,
      whitespace: check.whitespace,
      error: check.error
    })),
    log: logFile
  };
  writeJson(path.join(paths.runDir, 'verification.json'), result);
  const state = status.state;
  if (state) {
    state.verification = { ok: result.ok, mode: result.mode, completedAt: result.completedAt, fingerprint, log: logFile };
    writeJson(paths.state, state);
  }
  result.log = logFile;
  result.status = status;
  return result;
}

function commitMerge(worktree, options) {
  const status = inspectWorktree(worktree, options);
  if (!status.mergeHead) fail('No merge is in progress');
  if (status.conflicts.length) fail(`Unresolved conflicts remain: ${status.conflicts.join(', ')}`);
  if (status.unstaged.length || status.untracked.length) {
    fail('Stage all tracked changes and review untracked files before commit');
  }
  if (!options.message) fail('-m is required');
  const verification = readJsonFile(path.join(status.paths.runDir, 'verification.json'));
  if (!verification || !verification.ok || verification.mode !== 'full') {
    fail('A passing full verification is required before commit');
  }
  const current = verificationFingerprint(status.worktree);
  if (JSON.stringify(current) !== JSON.stringify(verification.fingerprint)) {
    fail('Verified tree changed; rerun merge verify');
  }
  const result = gitResult(['commit', '-m', options.message], status.worktree);
  if (result.status !== 0) throw commandError('git commit', ['-m', options.message], result);
  const commit = resolveCommit(status.worktree, 'HEAD');
  const state = status.state;
  if (state) {
    state.commit = { sha: commit, message: options.message, committedAt: new Date().toISOString() };
    writeJson(status.paths.state, state);
  }
  return { ok: true, worktree: status.worktree, commit, message: options.message, output: result.stdout.trim() };
}

function buildCandidate(worktree, options) {
  if (!options.entry) fail('--entry is required');
  const entry = path.resolve(options.entry);
  if (!fs.existsSync(entry)) fail(`Build entry not found: ${entry}`);
  const status = inspectWorktree(worktree, options);
  if (status.mergeHead || status.staged.length || status.unstaged.length || status.untracked.length) {
    fail('Build from a clean committed merge branch');
  }
  fs.mkdirSync(status.paths.evidence, { recursive: true });
  const check = runLogged('bash', [entry, '--check', '--app-only', status.worktree], { cwd: status.worktree });
  if (!check.ok) {
    fs.writeFileSync(path.join(status.paths.evidence, `build-check-${timestamp()}.log`), `${check.stdout}${check.stderr}`);
    fail(`Build preflight failed; see ${status.paths.evidence}`);
  }
  const build = runLogged('bash', [entry, '--app-only', status.worktree], {
    cwd: status.worktree,
    env: { ...process.env, OPENBOT_BUILD_APP_ONLY: '1' }
  });
  const logFile = path.join(status.paths.evidence, `build-${timestamp()}.log`);
  fs.writeFileSync(logFile, `${check.stdout}${check.stderr}\n\n${build.stdout}${build.stderr}`);
  if (!build.ok) fail(`Build failed; see ${logFile}`);
  const match = `${build.stdout}\n${build.stderr}`.match(/App-only build completed:\s*(.+)/);
  const record = {
    schema: 1,
    ok: true,
    completedAt: new Date().toISOString(),
    commit: resolveCommit(status.worktree, 'HEAD'),
    worktree: status.worktree,
    app: match ? match[1].trim() : null,
    log: logFile
  };
  writeJson(path.join(status.paths.runDir, 'build.json'), record);
  return record;
}

function cleanup(worktree, options) {
  const status = inspectWorktree(worktree, options);
  if (status.mergeHead) fail('Cannot clean up an in-progress merge');
  if (status.staged.length || status.unstaged.length || status.untracked.length) fail('Worktree is not clean');
  mustRun('git', ['worktree', 'remove', status.worktree], { cwd: status.repo });
  return { ok: true, removed: status.worktree, evidence: status.paths.runDir };
}

function emit(value, options) {
  if (options.json) console.log(JSON.stringify(value, null, 2));
}

function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (!command || command === 'help' || options.help) return usage();
  if (command === 'plan') {
    const repo = repositoryRoot(options.repo ? path.resolve(options.repo) : process.cwd());
    if (options.fetch) mustRun('git', ['fetch', '--prune', 'origin'], { cwd: repo });
    const plan = collectPlan(repo, options);
    if (options.json) emit(plan, options); else printPlan(plan);
    return;
  }
  if (command === 'start') {
    const repo = repositoryRoot(options.repo ? path.resolve(options.repo) : process.cwd());
    if (options.fetch) mustRun('git', ['fetch', '--prune', 'origin'], { cwd: repo });
    const result = startMerge(repo, options);
    if (options.json) emit(result.summary, options);
    else {
      console.log(`Merge worktree: ${result.worktree}`);
      console.log(`Branch:         ${result.summary.branch}`);
      console.log(`State:          ${result.state}`);
      console.log(`Conflicts:      ${result.summary.conflicts.length}`);
      for (const file of result.summary.conflicts) console.log(`  - ${file}`);
      if (result.summary.linkedNodeModules) console.log(`Dependencies:   linked ${result.summary.linkedNodeModules}`);
      console.log(`Next: resolve files, git add, merge verify`);
    }
    return;
  }
  if (command === 'status') {
    const status = inspectWorktree(options.worktree, options);
    if (options.json) emit(status, options); else printStatus(status);
    return;
  }
  if (command === 'verify') {
    const result = verifyMerge(options.worktree, options);
    if (options.json) emit(result, options);
    else {
      console.log(`Verification ${result.ok ? 'PASS' : 'FAIL'} (${result.mode})`);
      for (const check of result.checks) console.log(`  ${check.ok ? 'PASS' : 'FAIL'} ${check.name}`);
      console.log(`Log: ${result.log}`);
    }
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'commit') {
    const result = commitMerge(options.worktree, options);
    if (options.json) emit(result, options); else console.log(`Committed ${result.commit}\n${result.message}`);
    return;
  }
  if (command === 'build') {
    const result = buildCandidate(options.worktree, options);
    if (options.json) emit(result, options); else console.log(`Candidate built: ${result.app || '(path not reported)'}\nLog: ${result.log}`);
    return;
  }
  if (command === 'cleanup') {
    const result = cleanup(options.worktree, options);
    if (options.json) emit(result, options); else console.log(`Removed worktree ${result.removed}\nEvidence retained: ${result.evidence}`);
    return;
  }
  fail(`Unknown command: ${command}`);
}

try {
  main();
} catch (error) {
  if (error.cli) {
    console.error(error.message);
    process.exitCode = 1;
  } else {
    throw error;
  }
}
