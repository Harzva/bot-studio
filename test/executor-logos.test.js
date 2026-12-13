'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { CATALOG } = require('../src/agents');
const AgentBrand = require('../renderer/openbot-agent-brand');
const dir = path.join(__dirname, '../renderer/assets/agent-logos');
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));

test('licensed executor marks have traceable assets and missing marks never use Bot avatar artwork', () => {
  const expected = new Set(['dsh', 'pi', 'legacy', 'openai', ...CATALOG.map(row => row.id)]);
  assert.equal(manifest.schema, 1);
  // Bot avatar artwork is not an executor brand. Until licensed product marks
  // are available, these catalog rows intentionally use the neutral fallback.
  for (const missingBrand of ['zcode']) {
    assert(expected.delete(missingBrand));
    assert.equal(AgentBrand.brandId(missingBrand), 'generic');
  }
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
  assert.equal(agy.name, 'Antigravity'); assert.equal(agy.vendor, 'Google');
  assert.equal(agy.bin, 'agy'); assert.match(agy.site, /google-antigravity\/antigravity-cli/);
  assert.match(manifest.sources.find(row => row.brandId === 'codex').source, /codex-color\.svg/);
});
