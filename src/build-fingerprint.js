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
function fingerprint(base = root, kind = 'desktop', { rejectSymlinks = false } = {}) {
  let paths = kind === 'desktop' ? DESKTOP_PATHS : kind === 'node' ? NODE_PATHS : null;
  if (!paths) throw new Error('Unsupported source fingerprint scope');
  // Legacy source fixtures have no bundled package. New distributions must hash
  // the portable archive as an input and must not silently omit a missing one.
  const pkg = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
  if (kind === 'desktop' && pkg.openbotMobileWeb === 1) {
    for (const name of ['index.html', 'app.js', 'styles.css']) {
      const file = path.join(base, 'mobile-web', name);
      if (!fs.lstatSync(file).isFile()) throw new Error('Mobile web requires a regular asset: ' + name);
    }
    paths = [...paths, 'mobile-web'];
  }
  if (fs.existsSync(path.join(base, 'vendor')) || /^file:vendor\//.test(pkg.dependencies?.['@openbot/bot-agent-runtime'] || '')) paths = [...paths, 'vendor'];
  // The desktop Feishu feature ships this exact existing transport closure.
  // Older fixture/distribution schemas without the dependency retain their digest.
  if (kind === 'desktop' && pkg.dependencies?.['@larksuiteoapi/node-sdk']) paths = [...paths,
    'integrations/client.mjs', 'integrations/channels/feishu.mjs', 'integrations/channels/feishu-phone.mjs', 'integrations/channels/delivery-store.mjs'];
  // Optional TeamAI source CLI metadata is shipped, never its mutable node_modules.
  if (fs.existsSync(path.join(base, 'integrations/teamai/package.json'))) paths = [...paths, ...['package.json','package-lock.json','PROVENANCE.json','TEAMAI-LICENSE.txt'].map(n => 'integrations/teamai/' + n)];
  if (kind === 'desktop' && fs.existsSync(path.join(base, 'native/browser-ocr.swift'))) paths = [...paths, 'native/browser-ocr.swift'];
  if (kind === 'desktop' && fs.existsSync(path.join(base, 'native/app-audio-bridge.swift'))) paths = [...paths, 'native/app-audio-bridge.swift'];
  if (kind === 'desktop' && fs.existsSync(path.join(base, 'native/app-rpa-helper.swift'))) paths = [...paths, 'native/app-rpa-helper.swift'];
  if (kind === 'desktop' && fs.existsSync(path.join(base, 'src/office-runtime-packaging.js'))) paths = [...paths, 'bin/openbot-office.cjs'];
  if (kind === 'desktop' && fs.existsSync(path.join(base, 'bin/openbot'))) paths = [...paths, 'bin/openbot'];
  if (kind === 'desktop' && fs.existsSync(path.join(base, 'bin/openbot-mcp'))) paths = [...paths, 'bin/openbot-mcp'];
  if (kind === 'node' && fs.existsSync(path.join(base, 'src/context.js'))) {
    paths = [...paths, ...NODE_SHARED_RENDERER_PATHS];
  }
  const files = {};
  const skipExternalizedCua = kind === 'desktop' && fs.existsSync(path.join(base, 'src/optional-runtime-packs-release.json'));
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

module.exports = { fingerprint, hash };
