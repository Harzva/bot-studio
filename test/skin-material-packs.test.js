'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { gunzipSync } = require('node:zlib');
const catalog = require('../src/skin-material-packs-catalog.json');
const { BASE_URL } = require('../src/bot-studio-plugin-release');
const { createSkinMaterialPacks, SKIN_MATERIAL_SCHEME } = require('../src/skin-material-packs');

const assets = path.join(__dirname, '../plugins/skin-materials');
const source = id => path.join(assets, catalog.find(pack => pack.id === id).file);
const url = (id, name) => SKIN_MATERIAL_SCHEME + '://materials/' + id + '/' +
  catalog.find(pack => pack.id === id).sha256 + '/' + name;
const request = (service, id, name) => service.response({ method: 'GET', url: url(id, name) });

function fixture(t, fetchImpl) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skin-packs-test-')));
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }));
  const home = path.join(directory, 'materials');
  const open = () => createSkinMaterialPacks({ home, fetchImpl });
  return { directory, home, open };
}

test('fresh core has no optional material bytes or download side effect', t => {
  const { home, open } = fixture(t, () => assert.fail('Startup must not download material'));
  const service = open();
  assert.deepEqual(service.status().map(pack => [pack.id, pack.installed]), [['clay', false], ['felt', false]]);
  assert.equal(request(service, 'clay', 'studio-kb-64.webp').status, 404);
  assert.equal(fs.existsSync(home), false);
  for (const pin of catalog) assert.equal(fs.existsSync(path.join(__dirname, '../renderer/assets/skin-materials', pin.id)), false);
});

test('local imports preserve all 308 image assets, reopen cleanly and remove one palette at a time', async t => {
  const { home, open } = fixture(t);
  let service = open();
  for (const { id } of catalog) {
    await service.install(id, { sourcePath: source(id) });
    const manifest = JSON.parse(gunzipSync(fs.readFileSync(source(id))));
    assert.equal(manifest.characters.length, 77);
    for (const character of manifest.characters) {
      for (const tier of ['64', '192']) {
        const response = request(service, id, character + '-' + tier + '.webp');
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('content-type'), 'image/webp');
        assert.deepEqual(Buffer.from(await response.arrayBuffer()),
          Buffer.from(manifest.characterSkins[character][id][tier].split(',')[1], 'base64'));
      }
    }
  }
  assert.equal(fs.readdirSync(home).length, 2);
  service = open();
  assert.ok(service.status().every(pack => pack.installed));
  await service.uninstall('clay');
  assert.deepEqual(service.status().map(pack => pack.installed), [false, true]);
  assert.deepEqual(open().status().map(pack => pack.installed), [false, true]);
  assert.equal(request(service, 'clay', 'studio-kb-64.webp').status, 404);
  assert.equal(request(service, 'felt', 'studio-kb-64.webp').status, 200);
});

test('rejects foreign, corrupted and linked archives without changing the installation', async t => {
  const { directory, home, open } = fixture(t);
  const service = open();
  const corrupted = fs.readFileSync(source('clay')); corrupted[30] ^= 1;
  const bad = path.join(directory, 'altered.json.gz');
  fs.writeFileSync(bad, corrupted);
  const link = path.join(directory, 'linked.json.gz');
  fs.symlinkSync(source('clay'), link);
  await assert.rejects(service.install('clay', { sourcePath: source('felt') }), { code: 'PLUGIN_ASSET_INTEGRITY' });
  await assert.rejects(service.install('clay', { sourcePath: bad }), { code: 'PLUGIN_ASSET_INTEGRITY' });
  await assert.rejects(service.install('clay', { sourcePath: link }), { code: 'PLUGIN_ASSET_DOWNLOAD' });
  await assert.rejects(service.install('../clay', { sourcePath: source('clay') }), { code: 'SKIN_MATERIAL_INVALID' });
  assert.equal(fs.existsSync(home), false);
});

test('the protocol uses read-only pinned image lookups with no arbitrary path or cache', async t => {
  const { open } = fixture(t);
  const service = open();
  await service.install('clay', { sourcePath: source('clay') });
  const valid = url('clay', 'studio-kb-64.webp');
  assert.equal(service.response({ method: 'PUT', url: valid }).status, 405);
  assert.equal(service.response({ method: 'GET', url: valid.replace('materials', 'other-host') }).status, 404);
  assert.equal(service.response({ method: 'GET', url: valid + '?name=private' }).status, 404);
  assert.equal(service.response({ method: 'GET', url: valid.replace(/[a-f0-9]{64}/, 'f'.repeat(64)) }).status, 404);
  assert.equal(request(service, 'clay', 'unknown-64.webp').status, 404);
  assert.equal(service.response({ method: 'GET', url: valid }).headers.get('cache-control'), 'no-store');
});

test('an approved GitHub asset redirect installs exactly the same package bytes', async t => {
  const urls = [];
  const signed = 'https://release-assets.githubusercontent.com/skin-felt';
  const { open } = fixture(t, async (url, options) => {
    urls.push(url);
    assert.equal(options.redirect, 'manual');
    return url === signed ? new Response(fs.readFileSync(source('felt'))) :
      new Response(null, { status: 302, headers: { location: signed } });
  });
  const service = open();
  await service.install('felt');
  assert.deepEqual(urls, [BASE_URL + catalog[1].file, signed]);
  assert.equal(request(service, 'felt', 'opcat-192.webp').status, 200);
});

test('damaged or unsafe optional storage does not fail core startup', async t => {
  const { home, directory, open } = fixture(t);
  let service = open();
  await service.install('clay', { sourcePath: source('clay') });
  fs.writeFileSync(path.join(home, catalog[0].file), 'invalid');
  assert.equal(request(service, 'clay', 'opcat-64.webp').status, 200, 'In-memory bytes are verified at admission');
  service = open();
  assert.equal(service.status()[0].installed, false);
  await service.install('clay', { sourcePath: source('clay') });
  assert.equal(open().status()[0].installed, true);
  fs.renameSync(home, path.join(directory, 'renamed'));
  fs.symlinkSync(path.join(directory, 'renamed'), home);
  assert.equal(open().status()[0].installed, false);
  await assert.rejects(open().install('felt', { sourcePath: source('felt') }), { code: 'SKIN_MATERIAL_INVALID' });
});
