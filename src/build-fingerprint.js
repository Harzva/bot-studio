'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const root = path.resolve(__dirname, '..');
const DESKTOP_PATHS = Object.freeze(['main.js', 'preload.js', 'package.json', 'package-lock.json', 'LICENSE', 'THIRD_PARTY_LICENSES.txt', 'src', 'renderer', 'node', 'desktop-runtime', 'cloud-resources']);
// The Node runtime imports these shared presentation-independent modules even
// though it doesn't ship or run the Electron renderer.
const NODE_SHARED_RENDERER_PATHS = Object.freeze([
  'renderer/openbot-personality.js', 'renderer/openbot-agent-avatars.js', 'renderer/openbot-studio-avatars.js',
  'renderer/openbot-characters.js', 'renderer/openbot-produce-characters.js',
  'renderer/openbot-cat-characters.js', 'renderer/openbot-ai-characters.js'
]);
const NODE_PATHS = Object.freeze(['package.json', 'package-lock.json', 'src', 'node', 'desktop-runtime']);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// Desktop's input order and aggregate are the existing build-manifest format.
// Node bundles have a deliberately separate scope: they contain no renderer or
// desktop entrypoint and their digest must not be compared as the same tree.
// The public exporter resolves this same ordered input list against tracked
// names. Selecting inputs must not execute code from the source being exported.
function fingerprintInputs(kind, pkg, exists, regularFile) {
  let paths = kind === 'desktop' ? DESKTOP_PATHS : kind === 'node' ? NODE_PATHS : null;
  if (!paths) throw new Error('Unsupported source fingerprint scope');
  // Legacy source fixtures have no bundled package. New distributions must hash
  // the portable archive as an input and must not silently omit a missing one.
  if (kind === 'desktop' && pkg.openbotMobileWeb === 1) {
    for (const name of ['index.html', 'app.js', 'styles.css']) {
      if (!regularFile('mobile-web/' + name)) throw new Error('Mobile web requires a regular asset: ' + name);
    }
    paths = [...paths, 'mobile-web'];
  }
  if (exists('vendor') || /^file:vendor\//.test(pkg.dependencies?.['@openbot/bot-agent-runtime'] || '')) paths = [...paths, 'vendor'];
  // The desktop Feishu feature ships this exact existing transport closure.
  // Older fixture/distribution schemas without the dependency retain their digest.
  if (kind === 'desktop' && pkg.dependencies?.['@larksuiteoapi/node-sdk']) paths = [...paths,
    'integrations/client.mjs', 'integrations/channels/feishu.mjs', 'integrations/channels/feishu-phone.mjs', 'integrations/channels/delivery-store.mjs'];
  // Optional TeamAI source CLI metadata is shipped, never its mutable node_modules.
  if (exists('integrations/teamai/package.json')) paths = [...paths, ...['package.json','package-lock.json','PROVENANCE.json','TEAMAI-LICENSE.txt'].map(n => 'integrations/teamai/' + n)];
  if (kind === 'desktop' && exists('native/browser-ocr.swift')) paths = [...paths, 'native/browser-ocr.swift'];
  if (kind === 'desktop' && exists('native/app-audio-bridge.swift')) paths = [...paths, 'native/app-audio-bridge.swift'];
  if (kind === 'desktop' && exists('native/app-rpa-helper.swift')) paths = [...paths, 'native/app-rpa-helper.swift'];
  if (kind === 'desktop' && exists('src/office-runtime-packaging.js')) paths = [...paths, 'bin/openbot-office.cjs'];
  if (kind === 'desktop' && exists('bin/openbot')) paths = [...paths, 'bin/openbot'];
  if (kind === 'desktop' && exists('bin/openbot-mcp')) paths = [...paths, 'bin/openbot-mcp'];
  if (kind === 'node' && exists('src/context.js')) {
    paths = [...paths, ...NODE_SHARED_RENDERER_PATHS];
  }
  const skipExternalizedCua = kind === 'desktop' && exists('src/optional-runtime-packs-release.json');
  return { paths, skipExternalizedCua };
}

function fingerprint(base = root, kind = 'desktop', { rejectSymlinks = false } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
  const { paths, skipExternalizedCua } = fingerprintInputs(kind, pkg,
    name => fs.existsSync(path.join(base, name)),
    name => fs.lstatSync(path.join(base, name)).isFile());
  const files = {};
  const visit = name => {
    if (skipExternalizedCua && name === 'vendor/cua-driver/cua-driver') return;
    const target = path.join(base, name);
    const noLinks = rejectSymlinks || name === 'vendor' || name.startsWith('vendor/');
    const stat = noLinks ? fs.lstatSync(target) : fs.statSync(target);
    if (noLinks && stat.isSymbolicLink()) throw new Error('Source fingerprint cannot follow a symbolic link');
    if (stat.isDirectory()) fs.readdirSync(target).sort().forEach(child => visit(name + '/' + child));
    else files[name] = hash(fs.readFileSync(target));
  };
  paths.forEach(visit);
  return { files, sourceSha256: hash(JSON.stringify(files)) };
}

module.exports = { fingerprint, fingerprintInputs, hash };
