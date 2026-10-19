'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const catalog = require('../renderer/openbot-app-catalog');
const root = path.resolve(__dirname, '..');
const assets = path.join(root, 'renderer/assets/app-logos');
const manifest = JSON.parse(fs.readFileSync(path.join(assets, 'manifest.json'), 'utf8'));
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

test('catalog contains 24 distinct, immutable named services and preserves original channel identities', () => {
  assert.equal(catalog.entries.length, 24);
  assert.equal(new Set(catalog.entries.map(item => item.id)).size, 24);
  assert.equal(new Set(catalog.entries.map(item => item.name)).size, 24);
  assert.deepEqual(catalog.existingIds, ['telegram', 'weixin', 'feishu']);
  assert(Object.isFrozen(catalog));
  assert(Object.isFrozen(catalog.entries));
  assert(Object.isFrozen(catalog.existingIds));
  for (const item of catalog.entries) {
    assert(Object.isFrozen(item));
    assert.match(item.id, /^[a-z][a-z0-9-]+$/);
    assert(item.name.length && item.description.length && item.category.length);
  }
});

test('only original supported channels have adapter availability; new services cannot claim to be connected', () => {
  assert.deepEqual(catalog.entries.filter(item => item.supportLevel !== 'planned').map(item => item.id), catalog.existingIds);
  assert.equal(catalog.entries.find(item => item.id === 'telegram').supportLevel, 'desktop-channel');
  for (const id of ['weixin', 'feishu']) assert.equal(catalog.entries.find(item => item.id === id).supportLevel, 'node-adapter');
  for (const item of catalog.entries.filter(item => item.supportLevel === 'planned')) {
    assert.equal(item.status, '待接入');
    assert(!Object.hasOwn(item, 'connected'));
    assert(!Object.hasOwn(item, 'authorized'));
    assert(!Object.hasOwn(item, 'oauthUrl'));
  }
  assert.deepEqual(Object.keys(catalog).sort(), ['applyExistingLogos', 'entries', 'existingIds', 'mount']);
});

test('every entry has a unique local brand asset with matching provenance digest', () => {
  assert.equal(manifest.runtimeNetworkRequests, false);
  assert.equal(manifest.logos.length, catalog.entries.length);
  const hashes = new Set();
  for (const item of catalog.entries) {
    assert.match(item.logo, /^assets\/app-logos\/[a-z0-9-]+\.(?:svg|png)$/);
    const record = manifest.logos.find(logo => logo.id === item.id);
    assert(record, item.id + ' provenance');
    assert.equal(item.logo, 'assets/app-logos/' + record.file);
    assert.equal(record.name, item.name);
    const bytes = fs.readFileSync(path.join(assets, record.file));
    assert.equal(bytes.length, record.bytes);
    assert.equal(digest(bytes), record.sha256);
    assert.match(record.sourceSha256, /^[a-f0-9]{64}$/);
    assert(!hashes.has(record.sha256), item.id + ' must have its own logo, not a reused placeholder');
    hashes.add(record.sha256);
  }
});

test('vendored SVGs have no executable content or external fetches; official PNG is bounded', () => {
  for (const logo of manifest.logos) {
    const bytes = fs.readFileSync(path.join(assets, logo.file));
    assert(bytes.length > 100 && bytes.length < 200000, logo.id + ' asset size');
    if (logo.file.endsWith('.png')) {
      assert.equal(logo.id, 'feishu');
      assert(bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
      assert.equal(bytes.toString('ascii', 12, 16), 'IHDR');
      assert(bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(16) <= 2048);
      assert(bytes.readUInt32BE(20) > 0 && bytes.readUInt32BE(20) <= 2048);
      assert.equal(logo.sourceSha256, logo.sha256);
      continue;
    }
    const text = bytes.toString('utf8');
    assert.match(text, /^<svg\b/);
    assert.match(text, /^<svg\b[^>]*\sxmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(text, /viewBox="[^"]+"/);
    assert.doesNotMatch(text, /<(?:script|foreignObject|image|iframe|object|embed|a|style|animate\w*|set)\b/i);
    assert.doesNotMatch(text, /<!DOCTYPE|<!ENTITY|\son\w+\s*=|\sstyle\s*=|javascript:|data:/i);
    for (const [, value] of text.matchAll(/(?:\b(?:xlink:)?href|\bsrc)\s*=\s*["']([^"']+)["']/gi)) {
      assert.match(value, /^#[a-zA-Z0-9_-]+$/, logo.id + ' reference must stay inside its own SVG');
    }
    for (const [, value] of text.matchAll(/url\(\s*["']?([^\s)"']+)/gi)) {
      assert.match(value, /^#[a-zA-Z0-9_-]+$/, logo.id + ' paint reference must be internal');
    }
  }
});

test('upstream assets are pinned and carry their license texts plus per-logo source references', () => {
  const notices = fs.readFileSync(path.join(root, 'docs/app-logo-sources.md'), 'utf8');
  for (const [file, expected] of [
    ['SIMPLE-ICONS-LICENSE.txt', /CC0 1\.0 Universal/],
    ['SVGL-LICENSE.txt', /MIT License/],
    ['ANT-DESIGN-LICENSE.txt', /MIT LICENSE/]
  ]) assert.match(fs.readFileSync(path.join(assets, file), 'utf8'), expected);
  for (const logo of manifest.logos) {
    const url = new URL(logo.sourceUrl);
    assert.equal(url.protocol, 'https:');
    assert(!url.username && !url.password);
    assert(notices.includes(logo.file));
    if (logo.upstreamVersion.startsWith('simple-icons@')) assert.equal(logo.upstreamVersion, 'simple-icons@16.35.0');
    else if (logo.upstreamVersion.startsWith('pheralb/svgl@')) assert.match(logo.upstreamVersion, /^pheralb\/svgl@[a-f0-9]{40}$/);
    else if (logo.upstreamVersion.startsWith('@ant-design/')) assert.equal(logo.upstreamVersion, '@ant-design/icons-svg@4.6.0');
    else assert.equal(logo.id, 'feishu');
  }
  assert.match(notices, /商标权/);
});

test('developer links use official HTTPS domains without embedded account credentials', () => {
  const hosts = new Set(['core.telegram.org', 'developers.weixin.qq.com', 'open.feishu.cn', 'open.dingtalk.com',
    'q.qq.com', 'docs.slack.dev', 'discord.com', 'learn.microsoft.com', 'developers.notion.com', 'docs.obsidian.md',
    'docs.github.com', 'docs.gitlab.com', 'developers.google.com', 'developer.todoist.com', 'www.dropbox.com',
    'developers.zoom.us', 'linear.app', 'developer.atlassian.com', 'developers.figma.com']);
  for (const item of catalog.entries) {
    const url = new URL(item.guideUrl);
    assert.equal(url.protocol, 'https:');
    assert(hosts.has(url.hostname), item.id + ' official developer host');
    assert(!url.username && !url.password && !url.search);
  }
});

test('browser module loads without network, credentials, storage or an Electron bridge', () => {
  const deny = () => { throw new Error('Catalog attempted an effect while loading'); };
  const browser = { fetch: deny, localStorage: new Proxy({}, { get: deny }), grokbot: new Proxy({}, { get: deny }) };
  const context = vm.createContext({ window: browser, fetch: deny, XMLHttpRequest: deny });
  vm.runInContext(fs.readFileSync(path.join(root, 'renderer/openbot-app-catalog.js'), 'utf8'), context);
  assert.equal(JSON.stringify(browser.OpenBotAppCatalog.entries), JSON.stringify(catalog.entries));
  assert.equal(browser.OpenBotAppCatalog.mount(null), 0);
  assert.equal(browser.OpenBotAppCatalog.applyExistingLogos(null), 0);
  assert(Object.isFrozen(browser.OpenBotAppCatalog));
});
