'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DSH_VERSION,
  DSH_RUNTIME_VERSION,
  PROXY_TOOL,
  PINNED_DSH_PACKAGES,
  resolveDshCandidateModule,
  validateDshRuntimeContract,
  isProfileUnlocked,
  relinkManagedBundlesIfUnlocked,
  describeDshCoreStatus
} = require('../src/dsh-core-compat');
const { runThreeStepCanary } = require('../scripts/upgrade-dsh-core');

test('exposes centralized DSH 0.2.2-rc.5 / Runtime 0.6.0 metadata and validates runtime contract', () => {
  assert.equal(DSH_VERSION, '0.2.2-rc.5');
  assert.equal(DSH_RUNTIME_VERSION, '0.6.0');
  assert.equal(PROXY_TOOL, 'openbot_policy_execute');
  assert.equal(Object.keys(PINNED_DSH_PACKAGES).length, 9);
  assert.equal(describeDshCoreStatus().badgeLabel, 'DSH Core 0.2.2-rc.5 · Runtime 0.6.0');

  assert.throws(
    () => validateDshRuntimeContract({ DSH_VERSION: '0.2.2', RUNTIME_VERSION: '0.6.0' }),
    { code: 'DSH_RUNTIME_VERSION_MISMATCH' }
  );
  assert.throws(
    () => validateDshRuntimeContract({ DSH_VERSION, RUNTIME_VERSION: DSH_RUNTIME_VERSION }),
    { code: 'DSH_RUNTIME_VERSION_MISMATCH' }
  );
});

test('candidate module resolution preserves options > OPENBOT_DSH_RUNTIME_MODULE > OPENBOT_DSH_CANDIDATE_MODULE precedence', t => {
  const prevRt = process.env.OPENBOT_DSH_RUNTIME_MODULE;
  const prevCand = process.env.OPENBOT_DSH_CANDIDATE_MODULE;
  t.after(() => {
    if (prevRt === undefined) delete process.env.OPENBOT_DSH_RUNTIME_MODULE;
    else process.env.OPENBOT_DSH_RUNTIME_MODULE = prevRt;
    if (prevCand === undefined) delete process.env.OPENBOT_DSH_CANDIDATE_MODULE;
    else process.env.OPENBOT_DSH_CANDIDATE_MODULE = prevCand;
  });

  delete process.env.OPENBOT_DSH_RUNTIME_MODULE;
  process.env.OPENBOT_DSH_CANDIDATE_MODULE = '/tmp/candidate-dsh';
  assert.equal(resolveDshCandidateModule({}), '/tmp/candidate-dsh');

  process.env.OPENBOT_DSH_RUNTIME_MODULE = '/tmp/runtime-dsh';
  assert.equal(resolveDshCandidateModule({}), '/tmp/runtime-dsh');
  assert.equal(resolveDshCandidateModule({ dshRuntimeModule: '/tmp/explicit-dsh' }), '/tmp/explicit-dsh');
});

test('relinkManagedBundlesIfUnlocked requires BOTH run.lock and configure.lock absent and updates symlinks cleanly', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dsh-relink-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const envDir = path.join(root, 'bot_a');
  const profileDir = path.join(envDir, 'home', 'dsh', 'profiles', 'bot_a');
  const bundleV1 = path.join(root, 'bundles', 'pkg-v1');
  const bundleV2 = path.join(root, 'bundles', 'pkg-v2');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(bundleV1, { recursive: true });
  fs.mkdirSync(bundleV2, { recursive: true });
  fs.mkdirSync(path.join(profileDir, 'node_modules'), { recursive: true });
  fs.symlinkSync(bundleV1, path.join(profileDir, 'node_modules', 'demo-pkg'), 'dir');

  const recordFile = path.join(profileDir, '.openbot-managed-bundles.json');
  fs.writeFileSync(recordFile, JSON.stringify({
    schema: 1,
    links: { 'demo-pkg': bundleV2 }
  }), 'utf8');

  // Locked by run.lock -> refused
  fs.writeFileSync(path.join(envDir, 'run.lock'), '123', 'utf8');
  assert.equal(isProfileUnlocked(envDir).unlocked, false);
  assert.throws(() => relinkManagedBundlesIfUnlocked({ envDir, profileDir }), { code: 'DSH_RUNTIME_LOCKED' });
  fs.unlinkSync(path.join(envDir, 'run.lock'));

  // Locked by configure.lock -> refused
  fs.writeFileSync(path.join(envDir, 'configure.lock'), '123', 'utf8');
  assert.equal(isProfileUnlocked(envDir).unlocked, false);
  assert.throws(() => relinkManagedBundlesIfUnlocked({ envDir, profileDir }), { code: 'DSH_RUNTIME_LOCKED' });
  fs.unlinkSync(path.join(envDir, 'configure.lock'));

  // Unlocked -> relinks cleanly
  const res = relinkManagedBundlesIfUnlocked({ envDir, profileDir });
  assert.equal(res.ok, true);
  assert.equal(res.relinked[0].status, 'updated');
  assert.equal(fs.readlinkSync(path.join(profileDir, 'node_modules', 'demo-pkg')), bundleV2);
});

test('3-step call-time DI canary executes live PROXY_TOOL and Cordis workingDirectory injection', async () => {
  const result = await runThreeStepCanary();
  assert.equal(result.ok, true);
  assert.equal(result.step1Contract.dshVersion, DSH_VERSION);
  assert.equal(result.step1Contract.runtimeVersion, DSH_RUNTIME_VERSION);
  assert.equal(result.step3CallTimeDi.probeOutput.ok, true);
  assert.equal(result.step3CallTimeDi.probeOutput.hasAgent, true);
  assert.equal(result.step3CallTimeDi.probeOutput.cwd, result.step3CallTimeDi.workDir);
});

test('relinkManagedBundlesIfUnlocked rejects corrupt JSON with DSH_BUNDLE_RECORD_INVALID and creates 0o700 dirs', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dsh-corrupt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profileDir = path.join(dir, 'profile');
  const envDir = path.join(dir, 'env');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(envDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, '.openbot-managed-bundles.json'), '{bad json');

  assert.throws(
    () => relinkManagedBundlesIfUnlocked({ profileDir, envDir }),
    err => err && err.code === 'DSH_BUNDLE_RECORD_INVALID'
  );

  const targetDir = path.join(dir, 'bundle-target');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, '.openbot-managed-bundles.json'), JSON.stringify({
    schema: 1,
    links: { '@org/test-plugin': targetDir }
  }));
  const res = relinkManagedBundlesIfUnlocked({ profileDir, envDir });
  assert.equal(res.ok, true);
  assert.equal(fs.statSync(path.join(profileDir, 'node_modules')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(profileDir, 'node_modules', '@org')).mode & 0o777, 0o700);
});
