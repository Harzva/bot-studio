#!/usr/bin/env node
'use strict';
// Rebuild the pinned Habblaud plugin runtime on the verified SanDisk volume.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const pluginRoot = path.join(root, 'plugins/virtual-office');
const vendor = path.join(pluginRoot, 'vendor/habblaud');
const upstream = process.env.HABBLAUD_SOURCE || path.join(vendor, 'upstream');
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const forbidden = /\b(?:fetch|WebSocket|EventSource|XMLHttpRequest|sendBeacon|Worker|SharedWorker|importScripts|eval|Function)\s*\(|\bimport\s*\(|\brequire\s*\(|\b(?:window|globalThis|self|navigator)\s*\[/;
async function main() {
  const volume = '/Volumes/SanDisk';
  const plist = execFileSync('/usr/sbin/diskutil', ['info', '-plist', volume]);
  const info = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', '-'], { input: plist, encoding: 'utf8' }));
  if (info.MountPoint !== volume || info.FilesystemType !== 'apfs' ||
      info.VolumeUUID !== 'D7B5671D-0661-4446-8AEF-08F7345F662B' || !info.WritableVolume) throw new Error('Verified writable SanDisk volume is required');
  fs.accessSync(volume, fs.constants.W_OK);
  const free = fs.statfsSync(volume);
  if (free.bavail * free.bsize < 10 * 1024 ** 3) throw new Error('SanDisk needs at least 10 GiB available');
  const manifest = JSON.parse(fs.readFileSync(path.join(vendor, 'SOURCE-MANIFEST.json'), 'utf8'));
  for (const item of manifest.files) if (hash(fs.readFileSync(path.join(upstream, item.path))) !== item.sha256) throw new Error('Pinned upstream hash mismatch: ' + item.path);
  const buildDirectory = path.join(volume, 'Builds/Habblaud');
  fs.mkdirSync(buildDirectory, { recursive: true });
  const run = fs.mkdtempSync(path.join(buildDirectory, 'runtime-'));
  const esbuild = require(process.env.HABBLAUD_ESBUILD || require.resolve('esbuild', { paths: [root, path.join(root, '../habblaud-build-tools')] }));
  if (esbuild.version !== '0.25.11') throw new Error('Use pinned esbuild 0.25.11 to rebuild the office runtime');
  const result = await esbuild.build({
    stdin: { contents: fs.readFileSync(path.join(vendor, 'openbot/entry.ts'), 'utf8').replace('../upstream/client/src/world/index', path.join(upstream, 'client/src/world/index')).replace('./locale', path.join(vendor, 'openbot/locale')), resolveDir: vendor, sourcefile: 'openbot-entry.ts', loader: 'ts' },
    absWorkingDir: pluginRoot, bundle: true, platform: 'browser', format: 'iife', globalName: 'OpenBotHabblaudRuntime', target: 'chrome120',
    outfile: path.join(run, 'runtime.js'), metafile: true, write: false, legalComments: 'inline',
    banner: { js: '/*! Habblaud v1.0.3 | MIT | faa1a012b5fbf632c66dc6801c5383e53a542406 | see vendor/habblaud/LICENSE */' },
    plugins: [{ name: 'openbot-local-only', setup(build) {
      build.onResolve({ filter: /(?:^|\/)world\/assets$|^\.\/assets$/ }, args => args.importer.endsWith('/world/index.ts') ? { path: path.join(vendor, 'openbot/assets.ts') } : undefined);
      build.onResolve({ filter: /(?:^|\/)i18n$/ }, () => ({ path: path.join(vendor, 'openbot/locale.ts') }));
      build.onResolve({ filter: /^openbot-actor-adapter$/ }, () => ({ path: path.join(vendor, 'openbot/actor-adapter.ts') }));
      build.onResolve({ filter: /upstream\/shared\/locales\/en$/ }, () => ({ path: path.join(upstream, 'shared/locales/en.ts') }));
      // Wallets stay in memory: agent names/task titles never persist in renderer storage.
      build.onLoad({ filter: /world\/social\/wallet\.ts$/ }, args => ({ contents: fs.readFileSync(args.path, 'utf8').replace(/export function browserStorage\(\): StorageLike \| null \{[\s\S]*?\n\}/, 'export function browserStorage(): StorageLike | null { return null; }'), loader: 'ts' }));
      // Lazy getters permit the renderer's explicit locale choice after script evaluation.
      build.onLoad({ filter: /world\/render\/overlay\.ts$/ }, args => ({ contents: fs.readFileSync(args.path, 'utf8').replace(/'(core:[^']+)': tr\('([^']+)'\),/g, "get '$1'() { return tr('$2'); },"), loader: 'ts' }));
      build.onLoad({ filter: /world\/render\/renderer\.ts$/ }, args => {
        let contents = fs.readFileSync(args.path, 'utf8');
        const importPoint = "import type { SeasonalTheme, WorldOptions } from '../api';";
        if (!contents.includes(importPoint)) throw new Error('Pinned renderer adapter hook changed: imports');
        contents = contents.replace(importPoint, "import { beginOpenBotFrame, drawOpenBotActor, drawOpenBotServiceLights } from 'openbot-actor-adapter';\n" + importPoint);
        const framePoint = '    this.iconCount = 0;\n    for (const e of ents) {';
        if (!contents.includes(framePoint)) throw new Error('Pinned renderer adapter hook changed: frame');
        contents = contents.replace(framePoint, '    beginOpenBotFrame(this.canvas);\n' + framePoint);
        const lightPoint = '    this.drawLighting(now, vx0, vy0, vx1, vy1);';
        if (!contents.includes(lightPoint)) throw new Error('Pinned renderer adapter hook changed: service lights');
        contents = contents.replace(lightPoint, lightPoint + '\n    drawOpenBotServiceLights(ctx, this.sim.chars.values(), this.heads);');
        const actorPoint = '    let sprite: Sprite | null = null;';
        if (!contents.includes(actorPoint)) throw new Error('Pinned renderer adapter hook changed: character start');
        contents = contents.replace(actorPoint, `    const officeActor = drawOpenBotActor(ctx, ch, x, y);
    if (officeActor) {
      head.bx = officeActor.bx;
      head.by = officeActor.by;
      head.bw = officeActor.bw;
      head.bh = officeActor.bh;
      head.y = officeActor.y;
    } else {
${actorPoint}`);
        const actorEnd = '    ctx.globalAlpha = 1;\n    head.x = x;';
        if (!contents.includes(actorEnd)) throw new Error('Pinned renderer adapter hook changed: character end');
        contents = contents.replace(actorEnd, '    }\n' + actorEnd);
        return { contents, loader: 'ts' };
      });
    } }],
  });
  const output = result.outputFiles[0].contents;
  const text = Buffer.from(output).toString('utf8');
  if (forbidden.test(text) || /\.src\s*=|\.open\s*\(/.test(text.replace(/^\/\*!.*\*\//, ''))) throw new Error('Network/code-loading capability found in runtime: ' + (text.match(forbidden) || text.match(/.{0,70}(?:\.src\s*=|\.open\s*\(|https?:\/\/).{0,80}/) || []));
  const inputPaths = Object.keys(result.metafile.inputs).map(p => path.resolve(pluginRoot, p));
  const shippedInputs = inputPaths.filter(p => p.startsWith(upstream + path.sep));
  if (shippedInputs.some(p => /\/server\/|\/client\/src\/(?:net|ui|main|world\/city|world\/visit)\//.test(p))) throw new Error('Forbidden upstream subsystem included');
  fs.writeFileSync(path.join(run, 'runtime.js'), output);
  fs.writeFileSync(path.join(run, 'metafile.json'), JSON.stringify(result.metafile, null, 2));
  const receipt = { upstream: 'https://github.com/marmottajr/habblaud', revision: 'faa1a012b5fbf632c66dc6801c5383e53a542406', version: '1.0.3', esbuild: esbuild.version, sha256: hash(output), bytes: output.length, localOnly: true, run, adapters: ['entry.ts', 'assets.ts', 'locale.ts', 'actor-adapter.ts'].map(name => ({ path: 'openbot/' + name, sha256: hash(fs.readFileSync(path.join(vendor, 'openbot', name))) })), inputs: shippedInputs.map(p => ({ path: path.relative(upstream, p), sha256: hash(fs.readFileSync(p)) })) };
  fs.writeFileSync(path.join(run, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  const runtimePath = 'renderer/habblaud-runtime.js';
  const pluginManifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'desktop-plugin.json'), 'utf8'));
  const expected = pluginManifest.rendererAssets.scripts.find(asset => asset.path === runtimePath);
  if (!expected || expected.bytes !== receipt.bytes || expected.sha256 !== receipt.sha256) {
    throw new Error('Rebuilt bytes differ from the pinned plugin release: ' + run);
  }
  const publishedRuntime = path.join(pluginRoot, runtimePath);
  if (!fs.existsSync(publishedRuntime) || hash(fs.readFileSync(publishedRuntime)) !== receipt.sha256) {
    fs.copyFileSync(path.join(run, 'runtime.js'), publishedRuntime);
  }
  console.log(JSON.stringify(receipt));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
