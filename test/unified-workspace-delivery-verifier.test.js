'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { verify, REQUIRED, HISTORY_REQUIRED, COLLABORATION_REQUIRED, SIDEBAR_REQUIRED, digest } = require('../scripts/verify-unified-workspace-delivery');
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-delivery-verifier-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'owned-evidence.json'); fs.writeFileSync(file, '{"fixture":true}');
  const sha256 = await digest(file), sourceSha256 = 'a'.repeat(64), finalCommit = 'b'.repeat(40);
  const entry = { path: file, sha256 }, evidence = { ...entry, kind: 'deterministic-fixture', sourceSha256 };
  const report = { schemaVersion: 1, status: 'complete', evidenceRoot: root,
    phases: Object.fromEntries(Array.from({ length: 8 }, (_, i) => ['M' + i, 'complete'])),
    source: { finalCommit, sourceSha256, uiBaselineSha256: 'c'.repeat(64) }, artifact: { ...entry, asar: entry },
    documents: Object.fromEntries(['userGuide','capabilityMatrix','performanceReport','recoveryReport','knownLimitations'].map(key => [key, entry])),
    acceptance: REQUIRED.map(id => ({ id, status: 'pass', sourceCommit: finalCommit, artifactSha256: sha256, evidence: [evidence] })),
    codexHistory: { status: 'pass', sourceSha256, artifactSha256: sha256,
      checks: HISTORY_REQUIRED.map(id => ({ id, status: 'pass', evidence: [{ ...evidence, kind: 'packaged-electron', artifactSha256: sha256, actualLocalSources: true }] })) },
    fileCollaboration: { status: 'pass', sourceSha256, artifactSha256: sha256,
      checks: COLLABORATION_REQUIRED.map(id => ({ id, status: 'pass', evidence: [{ ...evidence, kind: 'packaged-electron', artifactSha256: sha256 }] })) },
    sidebarPreferences: { status: 'pass', sourceSha256, artifactSha256: sha256,
      checks: SIDEBAR_REQUIRED.map(id => ({ id, status: 'pass', evidence: [{ ...evidence, kind: 'packaged-electron', artifactSha256: sha256 }] })) },
    finalPackageExecution: { status: 'pass', artifactSha256: sha256, sourceSha256, normalExit: true, ownedResourcesCleaned: true,
      executors: ['first-fixture','second-fixture'].map(adapterId => ({ adapterId, actual: true, status: 'pass' })) } };
  return { root, file, report };
}
test('closeout verifier accepts a complete structurally valid owned fixture', async t => {
  const { report } = await fixture(t), result = await verify(report, { checkSource: false });
  assert.equal(result.ok, true); assert.equal(result.required, 41);
  assert.equal(REQUIRED.length + HISTORY_REQUIRED.length + COLLABORATION_REQUIRED.length + SIDEBAR_REQUIRED.length, 59);
});
test('closeout verifier rejects missing, duplicate and unknown acceptance IDs', async t => {
  for (const change of [rows => rows.pop(), rows => rows.push(rows[0]), rows => rows.push({ ...rows[0], id: 'NAV99' })]) {
    const { report } = await fixture(t); change(report.acceptance);
    assert.equal((await verify(report, { checkSource: false })).ok, false);
  }
});
test('closeout verifier rejects incomplete phase and unverified required scene', async t => {
  const { report } = await fixture(t); report.phases.M7 = 'in_progress'; report.acceptance[0].status = 'not_run';
  const result = await verify(report, { checkSource: false });
  assert(result.errors.some(error => error.includes('M7'))); assert(result.errors.some(error => error.includes('NAV01: status')));
});
test('closeout verifier rejects changed evidence bytes and unavailable artifact', async t => {
  const { file, report } = await fixture(t); fs.appendFileSync(file, '\nchanged');
  assert.equal((await verify(report, { checkSource: false })).ok, false);
  fs.unlinkSync(file); assert.equal((await verify(report, { checkSource: false })).ok, false);
});
test('closeout verifier rejects earlier source, other package and out-of-root evidence', async t => {
  for (const patch of [{ sourceSha256: 'd'.repeat(64) }, { kind: 'packaged-electron', artifactSha256: 'e'.repeat(64) }, { path: '/tmp/outside-evidence.json' }]) {
    const { report } = await fixture(t); report.acceptance[0].evidence = [{ ...report.acceptance[0].evidence[0], ...patch }];
    assert.equal((await verify(report, { checkSource: false })).ok, false);
  }
});
test('closeout verifier rejects fixture executor claims, one adapter and unfinished cleanup', async t => {
  for (const modify of [e => { e.executors[1].actual = false; }, e => { e.executors[1].adapterId = e.executors[0].adapterId; }, e => { e.normalExit = false; }, e => { e.ownedResourcesCleaned = false; }]) {
    const { report } = await fixture(t); modify(report.finalPackageExecution);
    assert.equal((await verify(report, { checkSource: false })).ok, false);
  }
});
test('closeout verifier rejects missing or stale Codex history and fixture-only final history', async t => {
  for (const change of [
    report => { delete report.codexHistory; },
    report => { report.codexHistory.checks.pop(); },
    report => { report.codexHistory.checks[1].id = 'CH01'; },
    report => { report.codexHistory.checks[0].status = 'not_run'; },
    report => { report.codexHistory.sourceSha256 = 'd'.repeat(64); },
    report => { report.codexHistory.checks[0].evidence[0].artifactSha256 = 'e'.repeat(64); },
    report => { report.codexHistory.checks[7].evidence[0].actualLocalSources = false; },
    report => { report.codexHistory.checks[7].evidence[0].kind = 'deterministic-fixture'; }
  ]) {
    const { report } = await fixture(t); change(report);
    assert.equal((await verify(report, { checkSource: false })).ok, false);
  }
});
test('closeout verifier rejects absent, partial, stale or source-only file collaboration', async t => {
  for (const change of [
    report => { delete report.fileCollaboration; },
    report => { report.fileCollaboration.checks.pop(); },
    report => { report.fileCollaboration.checks[1].id = 'FC01'; },
    report => { report.fileCollaboration.checks[0].status = 'not_run'; },
    report => { report.fileCollaboration.sourceSha256 = 'd'.repeat(64); },
    report => { report.fileCollaboration.checks[0].evidence[0].artifactSha256 = 'e'.repeat(64); },
    report => { report.fileCollaboration.checks[3].evidence[0].kind = 'source-electron'; },
    report => { report.fileCollaboration.checks[0].evidence[0].path = '/tmp/outside-evidence.json'; }
  ]) {
    const { report } = await fixture(t); change(report);
    assert.equal((await verify(report, { checkSource: false })).ok, false);
  }
});

test('closeout verifier requires each of the six sidebar checks once, all passing', async t => {
  for (const change of [
    report => { delete report.sidebarPreferences; },
    report => { report.sidebarPreferences.status = 'not_run'; },
    report => { report.sidebarPreferences.checks.pop(); },
    report => { report.sidebarPreferences.checks[1].id = 'SV01'; },
    report => { report.sidebarPreferences.checks[1].id = 'SV99'; },
    report => { report.sidebarPreferences.checks.push(report.sidebarPreferences.checks[0]); },
    report => { report.sidebarPreferences.checks[0].status = 'not_run'; },
    report => { report.sidebarPreferences.checks[0] = null; }
  ]) {
    const { report } = await fixture(t); change(report);
    const result = await verify(report, { checkSource: false });
    assert.equal(result.ok, false); assert(result.errors.some(error => /[Ss]idebar|SV0/.test(error)));
  }
});

test('closeout verifier rejects old sidebar source or package at summary and evidence level', async t => {
  for (const change of [
    report => { report.sidebarPreferences.sourceSha256 = 'd'.repeat(64); },
    report => { report.sidebarPreferences.artifactSha256 = 'e'.repeat(64); },
    report => { report.sidebarPreferences.checks[0].evidence[0].sourceSha256 = 'd'.repeat(64); },
    report => { report.sidebarPreferences.checks[0].evidence[0].artifactSha256 = 'e'.repeat(64); },
    report => { delete report.sidebarPreferences.checks[5].evidence[0].artifactSha256; }
  ]) {
    const { report } = await fixture(t); change(report);
    const result = await verify(report, { checkSource: false });
    assert.equal(result.ok, false); assert(result.errors.some(error => /[Ss]idebar/.test(error)));
  }
});

test('closeout verifier requires actual packaged-electron evidence for SV06', async t => {
  for (const kind of ['unit', 'deterministic-fixture', 'source-electron', 'artifact-inspection', 'real-executor']) {
    const { report } = await fixture(t); report.sidebarPreferences.checks[5].evidence[0].kind = kind;
    const result = await verify(report, { checkSource: false });
    assert.equal(result.ok, false);
    assert(result.errors.some(error => error.startsWith('SV06 requires')));
  }
});

test('closeout verifier rejects missing, malformed or outside-root sidebar evidence', async t => {
  for (const change of [
    row => { delete row.evidence; }, row => { row.evidence = []; }, row => { row.evidence = {}; },
    row => { row.evidence = [null]; }, row => { row.evidence[0].kind = 'image-only'; },
    row => { row.evidence[0].path = 'relative-evidence.json'; },
    row => { row.evidence[0].path = '/tmp/outside-sidebar-evidence.json'; },
    row => { row.evidence[0].sha256 = 'invalid'; }
  ]) {
    const { report } = await fixture(t); change(report.sidebarPreferences.checks[0]);
    const result = await verify(report, { checkSource: false });
    assert.equal(result.ok, false); assert(result.errors.some(error => error.startsWith('SV01:')));
  }
});

test('closeout verifier hashes each sidebar evidence file and rejects changed, missing or symlinked files', async t => {
  for (const mode of ['changed', 'missing', 'symlink']) {
    const { root, file, report } = await fixture(t);
    const sidebarFile = path.join(root, 'sidebar-only.json'); fs.writeFileSync(sidebarFile, '{"sidebar":true}');
    report.sidebarPreferences.checks[0].evidence[0] = { ...report.sidebarPreferences.checks[0].evidence[0], path: sidebarFile, sha256: await digest(sidebarFile) };
    if (mode === 'changed') fs.appendFileSync(sidebarFile, '\nchanged');
    else { fs.unlinkSync(sidebarFile); if (mode === 'symlink') fs.symlinkSync(file, sidebarFile); }
    const result = await verify(report, { checkSource: false });
    assert.equal(result.ok, false); assert(result.errors.some(error => error.startsWith('SV01:')));
    assert(result.errors.every(error => error.startsWith('SV01:')), 'other original acceptance gates remain satisfied');
  }
});
