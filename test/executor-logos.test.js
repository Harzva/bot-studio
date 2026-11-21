'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { CATALOG } = require('../src/agents');
const dir = path.join(__dirname, '../renderer/assets/agent-logos');
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));

test('every built-in executor brand has a traceable local asset with the recorded original bytes', () => {
  const expected = new Set(['dsh', 'pi', 'legacy', ...CATALOG.map(row => row.id)]);
  assert.equal(manifest.schema, 1);
  // Built-in HUD-backed brands reuse the already shipped theme-aware artwork and provenance.
  const hud = path.join(dir, '../agent-hud');
  const sums = new Map(fs.readFileSync(path.join(hud, 'SHA256SUMS.txt'), 'utf8').trim().split('\n').map(line => { const [hash, name] = line.trim().split(/\s+/); return [name, hash]; }));
  for (const hudBrand of ['workbuddy', 'hermes', 'openclaw', 'zcode']) {
    assert(expected.delete(hudBrand));
    for (const theme of ['light', 'dark']) {
      const name = hudBrand + '-' + theme + '.png';
      assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(hud, name))).digest('hex'), sums.get(name));
    }
  }
  assert.match(fs.readFileSync(path.join(hud, '../../../vendor/agent-hud-artwork/README.md'), 'utf8'), /jazzenchen\/agent-hud-open/);
  assert.equal(manifest.sources.length, expected.size);
  for (const entry of manifest.sources) {
    assert(expected.delete(entry.brandId), 'unknown or duplicated asset ' + entry.brandId);
    assert.match(entry.file, /^[a-z][a-z0-9-]*\.(?:svg|png)$/);
    assert(entry.source.startsWith('https://') || entry.kind === 'own-product');
    const bytes = fs.readFileSync(path.join(dir, entry.file));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), entry.sha256);
  }
  assert.equal(expected.size, 0);
  for (const license of ['LOBE-ICONS-LICENSE.txt', 'PI-LICENSE.txt', 'AIDER-LICENSE.txt']) assert(fs.statSync(path.join(dir, license)).size > 1000);
});

test('bundled SVG logos carry no executable content or external resource references', () => {
  for (const name of fs.readdirSync(dir).filter(name => name.endsWith('.svg'))) {
    const svg = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.match(svg, /<svg\b/); assert.match(svg, /viewBox=/);
    assert.doesNotMatch(svg, /<!DOCTYPE|<!ENTITY|<(?:script|foreignObject|iframe|image|use)\b|\bon\w+\s*=|@import/i, name);
    for (const match of svg.matchAll(/(?:href\s*=\s*["']|url\(\s*["']?)([^"')\s>]+)/gi)) assert(match[1].startsWith('#'), name + ' references a remote resource');
  }
});

test('Pi and Antigravity are identified from their actual projects rather than unrelated namesakes', () => {
  const pi = manifest.sources.find(row => row.brandId === 'pi');
  assert.match(pi.source, /earendil-works\/pi-website/);
  const agy = CATALOG.find(row => row.id === 'agy');
  assert.equal(agy.name, 'Antigravity CLI'); assert.equal(agy.vendor, 'Google');
  assert.equal(agy.bin, 'agy'); assert.match(agy.site, /google-antigravity\/antigravity-cli/);
  assert.match(manifest.sources.find(row => row.brandId === 'codex').source, /codex-color\.svg/);
});
