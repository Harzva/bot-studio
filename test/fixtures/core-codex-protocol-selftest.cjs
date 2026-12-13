#!/usr/bin/env node
'use strict';

// Local protocol-layer check only: no Electron, provider, login, or App launch.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { CodexHomeRuntime } = require('../../src/codex-home-runtime');
const root = '/Volumes/SanDisk/OpenBot/upgrade-execution-20261112-01a1ce33';
assert.equal(fs.realpathSync(process.env.TMPDIR || ''), path.join(root, 'tmp'));
const output = fs.mkdtempSync(path.join(root, 'evidence', 'codex-c1-protocol-'));
const cwd = path.join(output, 'work'), homePath = path.join(output, 'home');
for (const dir of [cwd, homePath]) fs.mkdirSync(dir, { mode: 0o700 });
const stat = fs.statSync(homePath), home = { id: 'abcdef012345', path: homePath, identity: `${stat.dev}:${stat.ino}`, credentialStore: 'file' };
const nonce = crypto.randomBytes(6).toString('hex'), answer = kind => `C1RES:${nonce}:${kind}`;
const config = { nonce, log: path.join(output, 'protocol.jsonl'), cwd, filename: 'artifact.txt', content: 'owned protocol fixture\n',
  answers: { WRITE: answer('WRITE'), FOLLOW: answer('FOLLOW'), NEXT: answer('NEXT') }, staleText: answer('STALE_MUST_NOT_APPEAR') };
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
config.contentSha256 = sha(config.content); config.command = 'fixture-write ' + JSON.stringify(path.join(cwd, config.filename)) + ' sha256=' + config.contentSha256;
const configFile = path.join(homePath, '.core-codex-fixture.json');
fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
const bin = fs.realpathSync(path.join(__dirname, 'core-codex-app-server.cjs'));
const runtime = new CodexHomeRuntime({ dir: path.join(output, 'sessions'), resolveHome: async () => home });
const opts = { sessionKey: 'desktop:fixture', botId: 'fixture', bin, cwd, homeId: home.id, codexHome: home,
  codexHomeIdentity: home.identity, env: { HOME: output, PATH: process.env.PATH, CODEX_C1_CONFIG: configFile }, beforeExecute: () => true };
const rows = () => fs.readFileSync(config.log, 'utf8').trim().split('\n').map(JSON.parse);
const waitFor = async pred => { for (let i = 0; i < 500; i++) { if (pred()) return; await new Promise(r => setTimeout(r, 20)); } throw new Error('timed out'); };
const run = (kind, extra = {}) => runtime.run({ ...opts, prompt: `C1:${nonce}:${kind}` + (kind === 'FOLLOW' ? ' ' + answer('WRITE') : ''), ...extra });
(async () => {
  const report = { ok: false, output, checks: [], failures: [] };
  try {
    const write = await run('WRITE', { onPermission: ({ toolCall }) => {
      assert.equal(toolCall.kind, 'item/commandExecution/requestApproval');
      assert.deepEqual(toolCall.locations, [{ command: config.command, cwd, reason: 'Owned fixture writes one exact artifact after a single approval', grantRoot: null }]);
      return 'accept';
    } });
    assert.equal(write.text, answer('WRITE')); assert.equal(fs.readFileSync(path.join(cwd, config.filename), 'utf8'), config.content);
    report.checks.push('exact approval and file');
    const follow = await run('FOLLOW'); assert.equal(follow.sessionId, write.sessionId); assert.notEqual(follow.turnId, write.turnId);
    report.checks.push('same thread follow-up');
    const controller = new AbortController(), held = run('HOLD', { signal: controller.signal });
    await waitFor(() => rows().some(row => row.event === 'turn-accepted' && row.kind === 'HOLD')); controller.abort();
    await assert.rejects(held, error => error.code === 'ABORTED' && error.outcomeUnknown === false && error.nativeTurnStatus === 'interrupted');
    report.checks.push('interrupt terminal');
    const next = await run('NEXT'); assert.equal(next.text, answer('NEXT')); assert.equal(next.sessionId, write.sessionId);
    assert(rows().some(row => row.event === 'late-old-turn')); report.checks.push('late old turn ignored');
    fs.writeFileSync(path.join(homePath, '.core-codex-resume-fail'), 'owned');
    const before = rows(); await assert.rejects(run('RECOVERY'));
    const after = rows(); assert(after.some(row => row.event === 'resume-rejected'));
    assert.equal(after.filter(row => row.event === 'turn-accepted').length, 4);
    assert.equal(after.filter(row => row.event === 'request' && row.method === 'thread/start').length, 1);
    assert.equal(after.filter(row => row.event === 'forbidden-cli').length, before.filter(row => row.event === 'forbidden-cli').length);
    assert.equal(after.filter(row => row.event === 'fixture-error').length, 0); report.checks.push('resume failure has no new turn/thread/CLI');
    const trapConfig = path.join(output, 'cli-trap.json'), trapLog = path.join(output, 'cli-trap.jsonl');
    fs.writeFileSync(trapConfig, JSON.stringify({ ...config, log: trapLog }), { mode: 0o600 });
    const trap = spawnSync(bin, ['exec', '--version'], { env: { PATH: process.env.PATH, CODEX_C1_CONFIG: trapConfig } });
    assert.equal(trap.status, 71);
    assert(fs.readFileSync(trapLog, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(row => row.event === 'forbidden-cli'));
    report.checks.push('CLI fallback trap rejects exec even with --version');
    report.ok = true;
  } catch (error) { report.failures.push({ message: error.message, stack: error.stack }); }
  finally { await runtime.closeAll(); report.protocol = fs.existsSync(config.log) ? rows() : []; fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    console.log(JSON.stringify({ ok: report.ok, output, checks: report.checks, failures: report.failures })); process.exitCode = report.ok ? 0 : 1; }
})();
