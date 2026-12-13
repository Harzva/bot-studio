#!/usr/bin/env node
'use strict';

// Mandatory pre-swap step for the first upgrade from a bundled-engine App.
// The caller owns App installation/backup. This tool only verifies or copies
// the pinned engine into the selected profile's persistent component store.
const fs = require('node:fs');
const path = require('node:path');
const { OfficeRuntimeManager } = require('../src/office-runtime-manager');
const { defaultRelease, verifyEngineSync } = require('../src/office-runtime-integrity');
const { componentRootForProfile, physicalLocation } = require('../src/office-runtime-paths');
const { smokeOfficeEngine } = require('../src/office-runtime-smoke');

async function preserve({ app, profile, checkOnly = false }) {
  if (!path.isAbsolute(app || '') || !path.isAbsolute(profile || '')) throw new Error('--from-app and --profile must be absolute paths.');
  app = physicalLocation(app);
  if (!app.endsWith('.app') || !fs.lstatSync(app).isDirectory()) throw new Error('A physical existing App bundle is required.');
  profile = physicalLocation(profile);
  if (!fs.existsSync(profile) || !fs.lstatSync(profile).isDirectory()) throw new Error('The selected profile must already exist before preserving an upgrade.');
  const root = componentRootForProfile(profile);
  const manager = new OfficeRuntimeManager({ root, smoke: smokeOfficeEngine });
  try {
    const existing = manager.status();
    if (existing.ok) return { ok: true, readyForAppReplacement: true, reused: true, root, version: defaultRelease.version, packageFile: manager.resolvePackage() };
    if (existing.sourceState === 'invalid' || existing.state === 'invalid') throw new Error('Existing Office component is invalid; preserve the App and resolve component recovery before replacement.');
    const source = path.join(app, 'Contents/Resources/app.asar.unpacked/node_modules', defaultRelease.name);
    physicalLocation(source);
    const old = verifyEngineSync(source);
    if (!old.ok) throw new Error('The old App does not contain this verified compatible Office engine. App replacement must wait for component preparation.');
    if (checkOnly) return { ok: true, readyForAppReplacement: false, canPreserveOffline: true, root, version: defaultRelease.version };
    await manager.migratePackage(source);
    const checked = manager.status();
    if (!checked.ok) throw new Error('Preserved Office engine did not pass final verification. Do not replace the App.');
    return { ok: true, readyForAppReplacement: true, reused: false, copiedFrom: app, root, version: defaultRelease.version,
      inventorySha256: defaultRelease.inventorySha256, packageFile: manager.resolvePackage() };
  } finally { await manager.close(); }
}

async function main() {
  const args = process.argv.slice(2), values = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--check' && values.checkOnly === undefined) values.checkOnly = true;
    else if ((flag === '--from-app' || flag === '--profile') && args[i + 1] && !args[i + 1].startsWith('--')) {
      const key = flag === '--from-app' ? 'app' : 'profile';
      if (values[key] !== undefined) throw new Error('Duplicate option: ' + flag);
      values[key] = args[++i];
    } else throw new Error('Usage: preserve-office-runtime.js --from-app /absolute/OpenBot.app --profile /absolute/profile [--check]');
  }
  console.log(JSON.stringify(await preserve(values), null, 2));
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { preserve };
