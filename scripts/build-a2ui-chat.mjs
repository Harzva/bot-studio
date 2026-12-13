import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const outfile = path.join(root, 'renderer/openbot-a2ui-chat.bundle.js');
const result = await build({
  absWorkingDir: root,
  entryPoints: ['renderer/openbot-a2ui-chat.mjs'],
  outfile,
  bundle: true,
  format: 'iife',
  target: 'chrome120',
  minify: true,
  legalComments: 'linked',
  write: false,
  metafile: true,
});
const packages = new Set();
for (const name of Object.keys(result.metafile.inputs)) {
  const match = name.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  if (match) packages.add(match[1]);
}
const legalOutput = result.outputFiles.find(file => file.path.endsWith('.LEGAL.txt'));
const notices = [legalOutput?.text ?? ''];
for (const name of [...packages].sort()) {
  const dir = path.join(root, name);
  const license = (await fs.readdir(dir)).find(file => /^license(?:\.(?:md|txt))?$/i.test(file));
  assert(license, 'Missing bundled dependency license: ' + name);
  notices.push(name + '\n' + await fs.readFile(path.join(dir, license), 'utf8'));
}
const files = [
  [outfile, result.outputFiles.find(file => file.path === outfile).contents],
  [outfile + '.LEGAL.txt', Buffer.from(notices.join('\n\n'))],
];
for (const [file, contents] of files) {
  if (process.argv.includes('--check')) {
    assert(Buffer.from(contents).equals(await fs.readFile(file)), 'Stale generated A2UI asset: ' + path.basename(file));
  } else {
    await fs.writeFile(file, contents);
  }
}
