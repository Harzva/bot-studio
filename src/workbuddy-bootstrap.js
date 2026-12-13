'use strict';

const path = require('node:path');
const bootstrapFile = path.join(__dirname, '../vendor/codexhost-workbuddy-bootstrap/preload.cjs');
const preload = require(bootstrapFile);

// This guard runs in the selected WorkBuddy Electron, before accessing its
// native storage binding. A future vendor update needs explicit verification.
function verifyNativeInstallation() {
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  const fail = () => { throw Error('WORKBUDDY_NATIVE_STORAGE_UNVERIFIED: WorkBuddy changed; verify native credential compatibility before continuing'); };
  const runtime = fs.realpathSync(process.execPath);
  const contents = path.dirname(path.dirname(runtime));
  const cli = path.join(contents, 'Resources/app.asar.unpacked/cli');
  const entry = path.join(cli, 'bin/codebuddy');
  if (fs.realpathSync(process.argv[1]) !== entry) fail();
  const expected = [
    [runtime, '61a272736dfac172749d9ec581a31b5f23a5012f083075a4848f856bebfba0db'],
    [entry, '426186a82e36466d5be485f335ced1b0d664539c53b72a5f10ba3a267e60dab6'],
    [path.join(cli, 'dist/codebuddy-lite-wb.mjs'), '5cebda9a075c17a5eefa302342a5b2e1c236455cee05b09fac11244600f91465'],
    [path.join(cli, 'product.json'), '2495b11cc30f1abd786e79eb2ae34bce85f9bd49ce83503ec79c8f4b23526359'],
    [path.join(cli, 'package.json'), '3a58eeb08d1622c295786e2b11435d0b1188af962c48220e6dd9ebd75cb18de4'],
  ];
  for (const [file, hash] of expected) {
    if (fs.realpathSync(file) !== file || !fs.statSync(file).isFile() ||
        crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== hash) fail();
  }
}

function getWorkBuddyStartup() {
  return '(' + verifyNativeInstallation.toString() + ')();\n' + preload + '\nrequire(process.argv[1]);';
}

module.exports = { getWorkBuddyStartup, bootstrapFile, guardFile: __filename };
