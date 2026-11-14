import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const rootDir = dirname(fileURLToPath(import.meta.url));
export const manifest = JSON.parse(readFileSync(join(rootDir, 'skin.manifest.json'), 'utf8'));
export const assetsRoot = rootDir;
export const packFiles = Object.freeze({
  vector: join(rootDir, 'packs/bot-studio-vector.skin.json'),
  clay: join(rootDir, 'packs/bot-studio-clay.skin.json'),
  felt: join(rootDir, 'packs/bot-studio-felt.skin.json'),
});
export function loadPack(kind = 'vector') {
  const target = packFiles[kind] || packFiles.vector;
  return JSON.parse(readFileSync(target, 'utf8'));
}
export default { manifest, assetsRoot, packFiles, loadPack };
