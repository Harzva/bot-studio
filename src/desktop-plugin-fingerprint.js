'use strict';

// A desktop descriptor names an audited entry directly. Legacy DSH packages
// retain their original patch validation and byte-for-byte identity.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const semver = require('semver');
const contract = require('./desktop-plugin-contract');
const legacy = require('../vendor/dsh-magpie-openbot/src/bundle-fingerprint');

function invalid(message) {
  throw Object.assign(new Error(message), {code:'INVALID_BUNDLE'});
}
function file(root, relative) {
  const target = path.join(root, relative);
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024 ||
      fs.realpathSync(target) !== target) invalid('Invalid desktop plugin file');
  return fs.readFileSync(target);
}
function fingerprintBundle(root, {version} = {}) {
  if (!path.isAbsolute(root) || fs.realpathSync(root) !== root) invalid('Invalid desktop plugin directory');
  const descriptor = 'extension-descriptor.json';
  if (!fs.readdirSync(root).includes(descriptor)) return legacy.fingerprintBundle(root,{version});
  const read = rel => JSON.parse(file(root,rel).toString('utf8'));
  const pkg = read('package.json');
  const manifest = contract.validateManifest(read('desktop-plugin.json'));
  const d = contract.validateExtensionDescriptor(read(descriptor));
  if (pkg.openbot?.extensionDescriptor !== './'+descriptor || pkg.openbot?.hostApiVersion !== d.hostApiVersion ||
      d.packageName !== pkg.name || d.version !== pkg.version || d.version !== manifest.version ||
      (version !== undefined && d.version !== version) || d.id !== manifest.id ||
      d.runtimeKind !== manifest.runtime.kind || !semver.satisfies(d.hostApiVersion,manifest.hostApi) ||
      d.desktopManifest !== './desktop-plugin.json' || d.entry !== './'+manifest.entry ||
      d.extensionPoints.some(point => point.capabilities?.some(c => !manifest.capabilities.includes(c))) ||
      pkg.dsh?.bundle?.patch !== undefined) invalid('Extension descriptor differs from its desktop package');
  contract.assertNoCordisPatchInDirectory(root);
  for (const name of [d.entry,d.legacyEsmEntry,d.engine].filter(Boolean)) file(root,name.replace(/^\.\//,''));

  // Preserve the original DSH file/directory framing. Reject extra files
  // that cannot enter the store instead of excluding them from the digest.
  const hash = crypto.createHash('sha256');
  let entries = 0, bytes = 0;
  function visit(prefix) {
    for (const name of fs.readdirSync(path.join(root,prefix)).sort()) {
      if (++entries > 4000 || name === 'node_modules' || name === '.git') invalid('Invalid desktop bundle entry');
      const rel = prefix + name, stat = fs.lstatSync(path.join(root,rel));
      if (stat.isDirectory()) {
        hash.update('d:'+Buffer.byteLength(rel)+':'+rel+'\n');
        visit(rel+'/');
      } else {
        if ((bytes += stat.size) > 32 * 1024 * 1024) invalid('Desktop plugin size limit exceeded');
        const contents = file(root,rel);
        hash.update('f:'+Buffer.byteLength(rel)+':'+rel+':'+contents.length+':').update(contents);
      }
    }
  }
  visit('');
  return {bundlePath:root,packageName:pkg.name,version:pkg.version,sha256:hash.digest('hex')};
}
module.exports = {fingerprintBundle};
