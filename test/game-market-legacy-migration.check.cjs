'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { GameMarketService } = require('../src/game-market');
const current = require('../vendor/game-market/catalog.json').entries;

test('all eight installed 0.1.0 market games remain playable after the external catalog upgrade', { timeout: 120000 }, async t => {
  const legacyCatalogRoot = process.env.GAME_MARKET_LEGACY_CATALOG;
  assert(legacyCatalogRoot && path.isAbsolute(legacyCatalogRoot), 'Point GAME_MARKET_LEGACY_CATALOG at the frozen predecessor catalog and packages');
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'game-market-legacy-'));
  const home = path.join(dir, 'home');
  const noDownloads = () => assert.fail('Installed games and the frozen predecessor need no fetch');
  const old = new GameMarketService({ home, catalogRoot: legacyCatalogRoot, fetchImpl: noDownloads });
  t.after(async () => { await old.close(); });
  assert.equal(old.list().games.length, 8);
  for (const entry of old.list().games) {
    assert.equal(entry.version, '0.1.0');
    await old.install({ gameId: entry.id });
    old.stop({ runId: old.start({ gameId: entry.id }).id });
  }
  await old.close();

  const receipts = fs.readFileSync(old.receiptsFile);
  const existingHistory = fs.readFileSync(old.historyFile);
  const market = new GameMarketService({ home, fetchImpl: noDownloads });
  t.after(() => market.close());
  assert.deepEqual(fs.readFileSync(market.historyFile), existingHistory);
  for (const entry of current) {
    const row = market.list().games.find(game => game.id === entry.id);
    assert.equal(row.version, '0.1.1');
    assert.equal(row.state, 'installed');
    assert.equal(row.installed.version, '0.1.0');
    assert.notEqual(row.installed.packageSha256, entry.packageSha256);
    assert.equal((await market.install({ gameId: entry.id })).alreadyInstalled, true);
    const preview = market.start({ gameId: entry.id, seed: 7 });
    const result = await market.play({ runId: preview.id });
    assert.equal(result.status, 'finished');
    const history = market.history().find(row => row.id === result.id);
    assert.equal(history.version, '0.1.0');
    assert.equal(history.rulesVersion, market.load(entry.id).descriptor.rulesVersion);
  }
  assert.deepEqual(fs.readFileSync(market.receiptsFile), receipts);
  assert.equal(market.history().length, 16);
});
