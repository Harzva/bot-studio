'use strict';

// Core-reviewed source/provenance allowlist for passive watch and pure clocks.
// Verified pure-clock 0.2.1 and zero-area compatibility 0.2.2 builds:
// research/app-use-wechat-20261025/native-pure-clock-v13-r1/verification.json
// research/app-use-wechat-20261025/native-zero-area-v14-r1/build-result.json.
// Ordinary Mac features do not use this list. Plugin metadata cannot add hashes.
const PURE_CLOCK_HELPER_SHA256 = Object.freeze([
  '00bba08aef1de844b13b8f0b41694499988b7c7f98ad420df1525d627e1fa2f8',
  'e9dc41a00d2b1c3ceb11958d6ee0569708dbeddf2d424d1b15b173c3d17f732d'
]);

// Structured semantic evidence has a separate admission boundary. No helper has
// completed its source, binary and real-fixture acceptance yet. Advertising the
// optional protocol feature cannot authorize semantic observations.
const STRUCTURED_AX_HELPER_SHA256 = Object.freeze([]);

module.exports = Object.freeze({ PURE_CLOCK_HELPER_SHA256, STRUCTURED_AX_HELPER_SHA256 });
