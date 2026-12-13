'use strict';

// Stage a release from the same catalog pins the desktop uses. This command
// never reads a profile, creates a Git tag, or connects to the Internet.
const fs = require('node:fs');
const path = require('node:path');
const gameCatalog = require('../vendor/game-market/catalog.json');
const skinCatalog = require('../src/skin-material-packs-catalog.json');
const { BASE_URL, REPOSITORY, TAG } = require('../src/bot-studio-plugin-release');
const { readPinnedPluginFile } = require('../src/plugin-pinned-file');

const root = path.resolve(__dirname, '..');

function stagePluginRelease(output) {
  const games = gameCatalog.entries.map(game => ({
    id: game.id, kind: 'game-preview', version: game.version,
    name: path.basename(game.packageFile), bytes: game.downloadBytes, sha256: game.packageSha256,
    input: path.join(root, 'plugins/game-market', game.packageFile),
  }));
  const skins = skinCatalog.map(skin => ({
    id: skin.id, kind: 'avatar-material', version: skin.file.match(/-(\d+\.\d+\.\d+)\.json\.gz$/)?.[1],
    name: skin.file, bytes: skin.bytes, sha256: skin.sha256,
    input: path.join(root, 'plugins/skin-materials', skin.file),
  }));
  const inputs = [...games, ...skins];
  const names = new Set();
  const loaded = inputs.map(({ input, ...entry }) => {
    if (!/^[a-z0-9][a-z0-9.-]+\.(?:tgz|json\.gz)$/.test(entry.name) ||
        !entry.version || names.has(entry.name)) throw new Error('Invalid release asset name');
    names.add(entry.name);
    return { entry, bytes: readPinnedPluginFile(input, entry) };
  });
  const assets = loaded.map(({ entry }) => ({ ...entry, url: BASE_URL + entry.name }));
  const catalog = { schema: 'bot-studio.optional-assets/1', repository: REPOSITORY, tag: TAG, assets };
  const checksums = assets.map(entry => entry.sha256 + '  ' + entry.name).join('\n') + '\n';
  const outputDir = path.resolve(output);

  fs.mkdirSync(outputDir);
  for (const { entry, bytes } of loaded) fs.writeFileSync(path.join(outputDir, entry.name), bytes, { flag: 'wx' });
  fs.writeFileSync(path.join(outputDir, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n', { flag: 'wx' });
  fs.writeFileSync(path.join(outputDir, 'SHA256SUMS.txt'), checksums, { flag: 'wx' });
  fs.copyFileSync(path.join(root, 'LICENSE'), path.join(outputDir, 'LICENSE.txt'), fs.constants.COPYFILE_EXCL);
  fs.copyFileSync(path.join(root, 'plugins/skin-materials/README.md'), path.join(outputDir, 'SKIN-NOTICE.md'), fs.constants.COPYFILE_EXCL);
  return catalog;
}

if (require.main === module) {
  if (process.argv.length !== 3) {
    process.stderr.write('Usage: node scripts/prepare-bot-studio-plugin-release.js <new output directory>\n');
    process.exitCode = 1;
  } else {
    const { repository, tag, assets } = stagePluginRelease(process.argv[2]);
    console.log(JSON.stringify({ repository, tag, count: assets.length, bytes: assets.reduce((n, item) => n + item.bytes, 0) }));
  }
}

module.exports = { stagePluginRelease };
