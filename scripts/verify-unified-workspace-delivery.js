#!/usr/bin/env node
'use strict';

// Closing a goal is gated by the complete, fixed acceptance set and the exact
// released bytes. A collection of source tests or placeholder statuses cannot
// accidentally satisfy this verifier.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { fingerprint } = require('../src/build-fingerprint');
const REQUIRED = Object.freeze(['NAV01','NAV02','NAV03','NAV04','NAV05','NAV06','REL01','REL02','REL03','REL04',
  'SCOPE01','SCOPE02','SCOPE03','FILE01','FILE02','FILE03','SEARCH01','SEARCH02','SEARCH03','SEARCH04','SEARCH05','SEARCH06',
  'EXEC01','EXEC02','EXEC03','EXEC04','EXEC05','MODEL01','MODEL02','CTX01','CTX02','CTX03','MIG01','MIG02','MIG03','MIG04','CONS01','REG01','PKG01','PKG02','DOC01']);
const HASH = /^[a-f0-9]{64}$/;
const HISTORY_REQUIRED = Object.freeze(Array.from({ length: 8 }, (_, i) => 'CH' + String(i + 1).padStart(2, '0')));
const COLLABORATION_REQUIRED = Object.freeze(['FC01', 'FC02', 'FC03', 'FC04']);
const SIDEBAR_REQUIRED = Object.freeze(['SV01', 'SV02', 'SV03', 'SV04', 'SV05', 'SV06']);
async function digest(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function verify(report, { sourceRoot = path.resolve(__dirname, '..'), checkSource = true } = {}) {
  const errors = [], add = message => errors.push(message);
  if (report.schemaVersion !== 1) add('Unsupported verification schema');
  if (report.status !== 'complete') add('Delivery status is not complete');
  for (let i = 0; i <= 7; i++) if (report.phases?.['M' + i] !== 'complete') add('M' + i + ' is not complete');
  const rows = Array.isArray(report.acceptance) ? report.acceptance : [], counts = new Map();
  for (const row of rows) counts.set(row.id, (counts.get(row.id) || 0) + 1);
  for (const id of REQUIRED) if (counts.get(id) !== 1) add(id + ' must occur exactly once');
  for (const id of counts.keys()) if (!REQUIRED.includes(id)) add('Unknown acceptance ID: ' + id);
  const sourceSha = report.source?.sourceSha256, artifactSha = report.artifact?.sha256;
  if (!HASH.test(sourceSha || '')) add('Missing final source fingerprint');
  if (!HASH.test(artifactSha || '')) add('Missing final installer fingerprint');
  if (!HASH.test(report.source?.uiBaselineSha256 || '')) add('Missing final UI baseline digest');
  const fileChecks = new Map();
  async function verifyFile(entry, label, withinEvidence = false) {
    if (!entry || !path.isAbsolute(entry.path || '') || !HASH.test(entry.sha256 || '')) { add(label + ': missing absolute path/digest'); return; }
    if (withinEvidence) {
      const relative = path.relative(report.evidenceRoot || '', entry.path);
      if (!path.isAbsolute(report.evidenceRoot || '') || relative.startsWith('..') || path.isAbsolute(relative)) { add(label + ': evidence is outside declared private root'); return; }
    }
    try {
      const stat = fs.lstatSync(entry.path);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('not a regular file');
      let actual = fileChecks.get(entry.path);
      if (!actual) { actual = await digest(entry.path); fileChecks.set(entry.path, actual); }
      if (actual !== entry.sha256) add(label + ': bytes do not match the recorded digest');
    } catch (error) { add(label + ': evidence unavailable: ' + error.code); }
  }
  for (const row of rows) {
    if (row.status !== 'pass') add(row.id + ': status is ' + row.status);
    if (row.sourceCommit !== report.source?.finalCommit) add(row.id + ': source commit mismatch');
    if (row.artifactSha256 !== artifactSha) add(row.id + ': artifact mismatch');
    if (!Array.isArray(row.evidence) || !row.evidence.length) add(row.id + ': no evidence');
    for (const entry of row.evidence || []) {
      if (entry.sourceSha256 !== sourceSha) add(row.id + ': evidence source mismatch');
      if (!['unit','deterministic-fixture','source-electron','packaged-electron','real-executor','installed-app','artifact-inspection'].includes(entry.kind)) add(row.id + ': unknown evidence class');
      if (['packaged-electron','real-executor','artifact-inspection'].includes(entry.kind) && entry.artifactSha256 !== artifactSha) add(row.id + ': packaged evidence has another artifact identity');
      await verifyFile(entry, row.id, true);
    }
  }
  const history = report.codexHistory;
  if (history?.status !== 'pass' || history?.sourceSha256 !== sourceSha || history?.artifactSha256 !== artifactSha) add('Codex history must pass on the final source and package');
  const historyChecks = Array.isArray(history?.checks) ? history.checks : [];
  if (historyChecks.length !== HISTORY_REQUIRED.length || HISTORY_REQUIRED.some(id => historyChecks.filter(row => row.id === id).length !== 1)) add('Codex history requires exactly CH01–CH08');
  for (const row of historyChecks) {
    if (row.status !== 'pass') add(row.id + ': history status is ' + row.status);
    if (!Array.isArray(row.evidence) || !row.evidence.length) add(row.id + ': no history evidence');
    for (const entry of row.evidence || []) {
      if (entry.sourceSha256 !== sourceSha) add(row.id + ': history source mismatch');
      if (!['unit','deterministic-fixture','source-electron','packaged-electron'].includes(entry.kind)) add(row.id + ': unknown history evidence class');
      if (entry.kind === 'packaged-electron' && entry.artifactSha256 !== artifactSha) add(row.id + ': history package mismatch');
      await verifyFile(entry, row.id, true);
    }
  }
  if (!historyChecks.find(row => row.id === 'CH08')?.evidence?.some(entry => entry.kind === 'packaged-electron' && entry.actualLocalSources === true)) add('CH08 requires actual local history in the final package');
  const collaboration = report.fileCollaboration;
  if (collaboration?.status !== 'pass' || collaboration?.sourceSha256 !== sourceSha || collaboration?.artifactSha256 !== artifactSha) add('File collaboration must pass on the final source and package');
  const collaborationChecks = Array.isArray(collaboration?.checks) ? collaboration.checks : [];
  if (collaborationChecks.length !== COLLABORATION_REQUIRED.length || COLLABORATION_REQUIRED.some(id => collaborationChecks.filter(row => row.id === id).length !== 1)) add('File collaboration requires exactly FC01–FC04');
  for (const row of collaborationChecks) {
    if (row.status !== 'pass') add(row.id + ': collaboration status is ' + row.status);
    if (!Array.isArray(row.evidence) || !row.evidence.length) add(row.id + ': no collaboration evidence');
    for (const entry of row.evidence || []) {
      if (entry.sourceSha256 !== sourceSha) add(row.id + ': collaboration source mismatch');
      if (!['unit','deterministic-fixture','source-electron','packaged-electron','real-executor'].includes(entry.kind)) add(row.id + ': unknown collaboration evidence class');
      if (['packaged-electron','real-executor'].includes(entry.kind) && entry.artifactSha256 !== artifactSha) add(row.id + ': collaboration package mismatch');
      await verifyFile(entry, row.id, true);
    }
  }
  if (!collaborationChecks.find(row => row.id === 'FC04')?.evidence?.some(entry => entry.kind === 'packaged-electron')) add('FC04 requires file collaboration in the final package');
  const sidebar = report.sidebarPreferences;
  if (sidebar?.status !== 'pass' || sidebar?.sourceSha256 !== sourceSha || sidebar?.artifactSha256 !== artifactSha) add('Sidebar preferences must pass on the final source and package');
  const sidebarChecks = Array.isArray(sidebar?.checks) ? sidebar.checks : [];
  if (sidebarChecks.length !== SIDEBAR_REQUIRED.length || SIDEBAR_REQUIRED.some(id => sidebarChecks.filter(row => row?.id === id).length !== 1)) add('Sidebar preferences require exactly SV01–SV06');
  for (const row of sidebarChecks) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) { add('Invalid sidebar acceptance row'); continue; }
    if (row.status !== 'pass') add(row.id + ': sidebar status is ' + row.status);
    const evidence = Array.isArray(row.evidence) ? row.evidence : [];
    if (!evidence.length) add(row.id + ': no sidebar evidence');
    for (const entry of evidence) {
      if (entry?.sourceSha256 !== sourceSha) add(row.id + ': sidebar source mismatch');
      if (!['unit','deterministic-fixture','source-electron','packaged-electron'].includes(entry?.kind)) add(row.id + ': unknown sidebar evidence class');
      if (entry?.kind === 'packaged-electron' && entry.artifactSha256 !== artifactSha) add(row.id + ': sidebar package mismatch');
      await verifyFile(entry, row.id, true);
    }
  }
  const sidebarPackageEvidence = sidebarChecks.find(row => row?.id === 'SV06')?.evidence;
  if (!Array.isArray(sidebarPackageEvidence) || !sidebarPackageEvidence.some(entry => entry?.kind === 'packaged-electron')) add('SV06 requires sidebar preferences and creator avatars in the final package');
  await verifyFile(report.artifact, 'installer');
  await verifyFile(report.artifact?.asar, 'ASAR');
  for (const key of ['userGuide', 'capabilityMatrix', 'performanceReport', 'recoveryReport', 'knownLimitations']) await verifyFile(report.documents?.[key], key);
  const execution = report.finalPackageExecution;
  if (execution?.artifactSha256 !== artifactSha || execution?.sourceSha256 !== sourceSha || execution?.status !== 'pass' ||
      !Array.isArray(execution?.executors) || new Set(execution.executors.filter(value => value.actual === true && value.status === 'pass').map(value => value.adapterId)).size < 2) add('Final package must complete the real two-executor chain');
  if (!execution?.normalExit || execution?.ownedResourcesCleaned !== true) add('Final package normal exit/cleanup evidence is missing');
  if (checkSource) {
    try {
      if (execFileSync('git', ['status','--porcelain'], { cwd: sourceRoot, encoding: 'utf8' }).trim()) add('Source checkout is not clean');
      if (!/^[a-f0-9]{40}$/.test(report.source?.finalCommit || '')) add('Missing final product commit');
      else execFileSync('git', ['merge-base','--is-ancestor',report.source.finalCommit,'HEAD'], { cwd: sourceRoot });
      if (fingerprint(sourceRoot).sourceSha256 !== sourceSha) add('Current product source fingerprint differs');
      if (await digest(path.join(sourceRoot, 'renderer/ui-baseline.json')) !== report.source?.uiBaselineSha256) add('UI baseline differs');
      execFileSync(process.execPath, [path.join(sourceRoot,'scripts/check-ui-baseline.js')], { cwd: sourceRoot, stdio: 'pipe' });
    } catch (error) { add('Source/baseline check failed: ' + (error.code || error.status || error.message)); }
  }
  return { ok: errors.length === 0, required: REQUIRED.length, passed: rows.filter(row => row.status === 'pass').length, checkedFiles: fileChecks.size, errors };
}
if (require.main === module) {
  const file = path.resolve(process.argv[2] || path.join(__dirname, '../docs/unified-workspace-verification.json'));
  Promise.resolve().then(() => JSON.parse(fs.readFileSync(file, 'utf8'))).then(report => verify(report)).then(result => {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n'); process.exitCode = result.ok ? 0 : 1;
  }).catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
}
module.exports = { verify, REQUIRED, HISTORY_REQUIRED, COLLABORATION_REQUIRED, SIDEBAR_REQUIRED, digest };
