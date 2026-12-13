#!/usr/bin/env node
'use strict';

// The application and its transport are separate signed objects. Match the
// pinned app leaf, but use a distinct identifier for the distribution image.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { loadLocalSigningConfig, pinnedDesignatedRequirement } = require('./sign-mac-preserving-cua');
const { fileIdentity, assertUnchangedDmg } = require('./verify-dmg-identity');

function installerPolicy(config, appId) {
  if (!config || !Array.isArray(config.bundleIdentifiers) ||
      !config.bundleIdentifiers.includes(appId) || appId !== 'app.openbot.desktop') {
    throw new Error('Bot Studio requires its authorized application signing identity');
  }
  const identifier = appId + '.installer';
  return {
    identifier,
    applicationRequirement: pinnedDesignatedRequirement(config, appId),
    designatedRequirement: pinnedDesignatedRequirement(config, identifier),
  };
}

function codesign(args) {
  execFileSync('/usr/bin/codesign', args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 180000 });
}

function verifyInstaller(file, expectedSha256, config) {
  const policy = installerPolicy(config, 'app.openbot.desktop');
  const image = path.resolve(file);
  const before = fileIdentity(image);
  if (before.sha256 !== expectedSha256) throw new Error('DMG differs from the verified installer');
  codesign(['--verify', '--strict', '--test-requirement', '=' + policy.designatedRequirement, image]);
  assertUnchangedDmg(before, fileIdentity(image));
  return {
    mode: 'local-leaf-certificate', certificateSha256: config.certificateSha256,
    identifier: policy.identifier, requirement: policy.designatedRequirement,
    sha256: before.sha256,
  };
}

function signInstaller(app, dmg) {
  const config = loadLocalSigningConfig();
  // Preserve the developer build path. The distribution check below requires
  // a pinned identity and will reject a development disk image.
  if (!config) return { mode: 'unsigned-development-image', releasable: false };
  const bundle = path.resolve(app), image = path.resolve(dmg);
  const policy = installerPolicy(config, 'app.openbot.desktop');
  if (!fs.lstatSync(bundle).isDirectory() || !image.endsWith('.dmg')) throw new Error('Expected a built app and staged DMG');
  const before = fileIdentity(image);
  if (before.nlink !== 1 || before.uid !== process.getuid()) throw new Error('Expected a privately staged installer');
  codesign(['--verify', '--deep', '--strict', '--test-requirement', '=' + policy.applicationRequirement, bundle]);
  assertUnchangedDmg(before, fileIdentity(image));
  // No force, ad-hoc fallback or identity selection by display name.
  codesign(['--timestamp=none', '--sign', config.certificateSha1, '--identifier', policy.identifier,
    '--requirements', '=designated => ' + policy.designatedRequirement, image]);
  return verifyInstaller(image, fileIdentity(image).sha256, config);
}

module.exports = { installerPolicy, verifyInstaller, signInstaller };
if (require.main === module) {
  try {
    if (process.argv.length !== 4) throw new Error('Usage: node scripts/sign-mac-installer.js APP STAGED_DMG');
    console.log(JSON.stringify(signInstaller(process.argv[2], process.argv[3])));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
