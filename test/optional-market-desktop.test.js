'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  registerGameMarketIpc, registerMarketSourceIpc, registerSkinMaterialsIpc,
} = require('../src/optional-market-desktop');

test('the market imports only the file chosen for a valid catalog game', async () => {
  const handlers = new Map();
  const calls = [];
  const market = {
    entry(id) { assert.equal(id, 'rails'); return { id }; },
    import(input) { calls.push(input); return { game: { id: input.gameId } }; },
  };
  const event = {};
  registerGameMarketIpc({
    handle: (name, fn) => handlers.set(name, fn), assertOpen() {}, market,
    chooseFile(sender, kind) {
      assert.equal(sender, event);
      assert.equal(kind, 'game');
      return '/selected/rails.tgz';
    },
  });
  const result = await handlers.get('game-market:import')(event, {
    gameId: 'rails', sourcePath: '/renderer/forged.tgz', downloadUrl: 'https://untrusted.invalid/',
  });
  assert.deepEqual(result, { ok: true, data: { game: { id: 'rails' } } });
  assert.deepEqual(calls, [{ gameId: 'rails', sourcePath: '/selected/rails.tgz' }]);
  assert.equal((await handlers.get('game-market:import')(event, { gameId: 'unknown' })).ok, false);
  assert.equal(calls.length, 1);
});

test('the template market keeps its previous normalization and error envelope', async () => {
  const handlers = new Map();
  registerMarketSourceIpc({
    handle: (name, fn) => handlers.set(name, fn), assertOpen() {},
    market: {
      installTemplate: request => request,
      remove(id) { throw Object.assign(new Error('Missing ' + id), { code: 'MARKET_UNKNOWN' }); },
    },
  });
  assert.deepEqual(await handlers.get('market-source:installTemplate')({}, { entryId: 13, version: '1.2' }),
    { ok: true, data: { entryId: '13', version: '1.2' } });
  assert.deepEqual(await handlers.get('market-source:removeSource')({}, { id: 'pinned' }),
    { ok: false, code: 'MARKET_UNKNOWN', message: 'Missing pinned' });
});

test('skin status only reaches owned renderers and cancel does not mutate or publish', async () => {
  const handlers = new Map();
  const asynchronous = new Map();
  const published = [];
  const valid = { readable: true };
  const current = [{ id: 'clay', installed: false }, { id: 'felt', installed: true }];
  const materials = {
    status: () => current,
    install: () => { assert.fail('Canceled chooser must not install'); },
    uninstall: id => [{ id, installed: false }],
  };
  registerSkinMaterialsIpc({
    handle: (name, fn) => handlers.set(name, fn), assertOpen() {},
    ipcMain: {
      handle: (name, fn) => asynchronous.set(name, fn),
    },
    materials, ownsRead: event => event.readable,
    chooseFile: () => null,
    publish: packs => published.push(packs),
  });
  assert.equal(asynchronous.get('skin-materials:status')(valid), current);
  assert.deepEqual(asynchronous.get('skin-materials:status')({}), []);
  assert.deepEqual(await handlers.get('skin-materials:install')(valid, { id: 'clay', local: true }), { canceled: true });
  assert.deepEqual(await handlers.get('skin-materials:uninstall')(valid, { id: 'unknown' }),
    { ok: false, code: 'SKIN_MATERIAL_UNKNOWN' });
  assert.deepEqual(published, []);
  assert.deepEqual(await handlers.get('skin-materials:uninstall')(valid, { id: 'felt' }),
    { ok: true, packs: [{ id: 'felt', installed: false }] });
  assert.deepEqual(published, [[{ id: 'felt', installed: false }]]);
});
