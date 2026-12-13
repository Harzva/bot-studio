'use strict';
const path = require('node:path');
const { pruneDesktopPayload } = require('../src/desktop-package-policy');

const result = pruneDesktopPayload(path.resolve(__dirname, '..'), { requireLegacyPrune: true });
const legacyFiles = result.pruning
  ? Object.values(result.pruning.packages).flatMap(p => Object.values(p.directories)).reduce((s, d) => s + Object.keys(d).length, 0)
  : 0;
const legacyBytes = result.pruning
  ? Object.values(result.pruning.packages).flatMap(p => Object.values(p.directories)).reduce((s, d) => s + Object.values(d).reduce((a, b) => a + b.bytes, 0), 0)
  : 0;
const slimSummary = result.slimming.retainedSummary;
console.log(
  `Desktop payload: pruned ${legacyFiles.toLocaleString('en-US')} reviewed files (${legacyBytes.toLocaleString('en-US')} bytes) ` +
  `and slimmed ${slimSummary.savedFiles.toLocaleString('en-US')} unused artifacts/subpackages (${slimSummary.savedBytes.toLocaleString('en-US')} bytes).`
);
