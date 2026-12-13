'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { gzipSync } = require('node:zlib');

function buildMaterialPack(source, id) {
  if (id !== 'clay' && id !== 'felt') throw new Error('Unknown avatar material');
  const characterSkins = Object.create(null);
  for (const name of fs.readdirSync(source).sort()) {
    const match = /^([a-z0-9][a-z0-9-]*)-(64|192)\.webp$/.exec(name);
    if (!match) throw new Error('Unexpected skin asset: ' + name);
    const [, character, tier] = match;
    const entry = characterSkins[character] ||= { [id]: {} };
    const file = fs.readFileSync(path.join(source, name));
    entry[id][tier] = 'data:image/webp;base64,' + file.toString('base64');
  }
  const characters = Object.keys(characterSkins);
  if (!characters.length || characters.some(character => Object.keys(characterSkins[character][id]).length !== 2)) {
    throw new Error('Each character needs both 64px and 192px WebP assets');
  }
  const manifest = {
    schemaVersion: 'openbot.skin-pack/1.1', id: 'openbot.skin.material.' + id,
    name: id === 'clay' ? 'Clay' : 'Felt', seriesId: 'material-' + id,
    version: '1.0.0', material: id, fallback: 'vector',
    characters, characterSkins
  };
  return gzipSync(Buffer.from(JSON.stringify(manifest) + '\n'), { level: 9 });
}

if (require.main === module) {
  const [source, destination] = process.argv.slice(2);
  if (!source || !destination) throw new Error('Usage: node build.cjs <material-directory> <output-directory>');
  fs.mkdirSync(destination, { recursive: true });
  const pins = ['clay', 'felt'].map(id => {
    const bytes = buildMaterialPack(path.join(source, id), id);
    const file = 'bot-studio-skin-' + id + '-1.0.0.json.gz';
    fs.writeFileSync(path.join(destination, file), bytes);
    return { id, file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  process.stdout.write(JSON.stringify(pins, null, 2) + '\n');
}

module.exports = { buildMaterialPack };
