'use strict';

// Explicitly opt in: this starts the installed official CLI, never a fixture.
// It uses new empty file-backed Homes and permits no login or model RPCs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { CodexAppServerClient } = require('../src/codex-app-server');
const { CodexHomeServerPool } = require('../src/codex-home-servers');

const BINARY = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const EVIDENCE_ROOT = '/Volumes/酷狼/Benchmark/OpenBot/runs/multi-codex-home-20261023/real-servers';
const enabled = process.env.OPENBOT_RUN_REAL_CODEX_HOME_SERVERS === '1';
const hashFile = filename => crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };

test('real official CLI isolates two empty unauthenticated Homes and owns only their processes', { skip: !enabled, timeout: 60000 }, async () => {
  // Do not create a false mountpoint when the evidence volume is absent.
  assert(fs.existsSync('/Volumes/酷狼'));
  fs.mkdirSync(EVIDENCE_ROOT, { recursive: true });
  const runDir = fs.mkdtempSync(path.join(EVIDENCE_ROOT, 'run-'));
  fs.chmodSync(runDir, 0o700);
  const receiptFile = path.join(runDir, 'receipt.json');
  const binaryRealpath = fs.realpathSync(BINARY);
  const binarySha256 = hashFile(binaryRealpath);
  const tmpdir = path.join(runDir, 'tmp'); fs.mkdirSync(tmpdir, { mode: 0o700 });
  const homes = {};
  for (const id of ['empty-one', 'empty-two']) {
    const home = path.join(runDir, id); fs.mkdirSync(home, { mode: 0o700 });
    const stat = fs.statSync(home);
    homes[id] = { id, path: fs.realpathSync(home), identity: stat.dev + ':' + stat.ino, credentialStore: 'file' };
    assert.deepEqual(fs.readdirSync(home), []);
  }
  const report = {
    schema: 1, startedAt: new Date().toISOString(), success: false,
    binary: { requestedPath: BINARY, realpath: binaryRealpath, sha256: binarySha256 },
    scope: { realOfficialProcesses: true, realLogin: false, realAuthenticatedAccount: false, modelRequest: false, userHomeRead: false, install: false },
    homes: Object.values(homes).map(home => ({ ...home, initiallyEmpty: true })),
    launches: [], outgoingRpc: [], checkpoints: [], closeEvidence: []
  };
  const save = () => fs.writeFileSync(receiptFile, JSON.stringify(report, null, 2), { mode: 0o600 });
  const checkpoints = report.checkpoints;
  const instances = [];
  class ObservedRealClient extends CodexAppServerClient {
    constructor(options) {
      super({ ...options, requestTimeoutMs: 15000, spawn: (bin, args, opts) => {
        assert.equal(bin, binaryRealpath);
        assert.deepEqual(args, ['app-server', '-c', 'cli_auth_credentials_store="file"']);
        const home = Object.values(homes).find(candidate => candidate.path === opts.cwd);
        assert(home, 'owned fresh cwd required');
        assert.equal(opts.env.HOME, home.path);
        assert.equal(opts.env.CODEX_HOME, home.path);
        assert.equal(opts.env.CODEX_SQLITE_HOME, home.path);
        const forbidden = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_ACCESS_TOKEN', 'CODEX_CONFIG_OVERRIDE', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY'];
        for (const key of forbidden) assert(!Object.hasOwn(opts.env, key), key + ' must be scrubbed');
        const child = spawn(bin, args, opts);
        report.launches.push({ id: home.id, pid: child.pid, bin, args, cwd: opts.cwd,
          pinnedEnvironment: { HOME: opts.env.HOME, CODEX_HOME: opts.env.CODEX_HOME, CODEX_SQLITE_HOME: opts.env.CODEX_SQLITE_HOME },
          forbiddenAmbientKeysAbsent: forbidden.every(key => !Object.hasOwn(opts.env, key)), detached: opts.detached });
        save(); return child;
      } });
      instances.push(this);
    }
    write(message) {
      assert(['initialize', 'initialized', 'account/read'].includes(message.method), 'only initialize/account read RPCs authorized');
      if (message.method === 'account/read') assert.deepEqual(message.params, { refreshToken: false });
      report.outgoingRpc.push({ pid: this.child?.pid || null, method: message.method,
        ...(message.method === 'account/read' ? { params: { refreshToken: false } } : {}) });
      return super.write(message);
    }
  }
  const pool = new CodexHomeServerPool({ resolveHome: id => homes[id], resolveBinary: () => BINARY,
    Client: ObservedRealClient, envFactory: ({ path: home }) => ({
      HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', TMPDIR: tmpdir,
      // Known fake markers prove ambient credentials are filtered before spawn.
      OPENAI_API_KEY: 'FAKE_AMBIENT_NEVER_VALID', OPENAI_BASE_URL: 'https://invalid.example',
      CODEX_ACCESS_TOKEN: 'FAKE_AMBIENT_NEVER_VALID', CODEX_CONFIG_OVERRIDE: 'FAKE_AMBIENT_NEVER_VALID',
      ANTHROPIC_API_KEY: 'FAKE_AMBIENT_NEVER_VALID', GEMINI_API_KEY: 'FAKE_AMBIENT_NEVER_VALID'
    }) });
  let firstPid, secondPid;
  save();
  try {
    const [first, second] = await Promise.all([pool.start('empty-one'), pool.start('empty-two')]);
    firstPid = first.pid; secondPid = second.pid;
    assert(Number.isInteger(firstPid) && Number.isInteger(secondPid)); assert.notEqual(firstPid, secondPid);
    assert(alive(firstPid)); assert(alive(secondPid));
    checkpoints.push({ name: 'parallel-start', distinctLivePids: [firstPid, secondPid], status: pool.status() }); save();
    const accounts = await Promise.all([pool.readAccount('empty-one'), pool.readAccount('empty-two')]);
    for (const result of accounts) assert.deepEqual(result, { account: null, requiresOpenaiAuth: true });
    checkpoints.push({ name: 'isolated-account-read', results: accounts, bothUnauthenticated: true, refreshToken: false }); save();
    await pool.stop('empty-one');
    assert(!alive(firstPid)); assert(alive(secondPid));
    const remaining = await pool.readAccount('empty-two');
    assert.deepEqual(remaining, { account: null, requiresOpenaiAuth: true });
    checkpoints.push({ name: 'stop-one', stoppedPid: firstPid, stoppedPidAlive: false,
      remainingPid: secondPid, remainingPidAlive: true, remainingAccount: remaining }); save();
    await pool.close();
    assert(!alive(firstPid)); assert(!alive(secondPid)); assert.deepEqual(pool.status(), []);
    assert.equal(hashFile(binaryRealpath), binarySha256);
    for (const home of Object.values(homes)) assert(!fs.existsSync(path.join(home.path, 'auth.json')), 'login/auth file must not be created');
    report.closeEvidence = instances.map(client => client.closeEvidence);
    checkpoints.push({ name: 'close-all', pids: [firstPid, secondPid], allOwnedProcessesExited: true,
      status: pool.status(), binaryUnchanged: true, authFilesAbsent: true });
    report.success = true;
  } catch (error) {
    report.failure = { code: error.code || null, name: error.name, message: error.message };
    throw error;
  } finally {
    try { await pool.close(); } finally {
      report.completedAt = new Date().toISOString();
      report.finalOwnedProcessAlive = [firstPid, secondPid].filter(Number.isInteger).map(pid => ({ pid, alive: alive(pid) }));
      report.closeEvidence = instances.map(client => client.closeEvidence || null);
      save();
    }
  }
  // Retain only isolated synthetic Home artifacts as inspectable evidence.
  console.log('Real-server evidence: ' + receiptFile);
});
