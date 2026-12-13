#!/usr/bin/env node
'use strict';

// Headless public-room viewer regression. It loads the real viewer HTML,
// renderer modules, maps and CSS with a local synthetic roomCapture bridge.
// Private-field sentinels are deliberately present in fixture input to prove
// the public projection drops them; this does not add private-hand rendering.
// No Electron, native recording, network, or real user data is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const evidence = path.resolve(process.env.OPENBOT_ROOM_VIEWER_EVIDENCE ||
  path.join(root, '../../research/game-room-viewer-public-4game'));
const executablePath = process.env.OPENBOT_TEST_BROWSER_EXECUTABLE || chromium.executablePath();
const privateMarkers = {
  rails: ['RAILS_PRIVATE_HAND_SENTINEL', 'RAILS_PRIVATE_TICKET_SENTINEL', 'RAILS_UNSETTLED_OFFER_SENTINEL'],
  tycoon: ['TYCOON_PRIVATE_HAND_SENTINEL', 'TYCOON_HIDDEN_EVENT_ORDER_SENTINEL'],
  caravan: ['CARAVAN_PRIVATE_HAND_SENTINEL', 'CARAVAN_SECRET_CONTRACT_SENTINEL'],
  'lantern-watch': ['LANTERN_PRIVATE_HAND_SENTINEL', 'LANTERN_UNSETTLED_LAMP_COUNTS_SENTINEL']
};

function bots() {
  return [
    { id: 'a', name: '门门', avatar: 'peek', color: '#2878f2' },
    { id: 'b', name: '研发伙伴', avatar: 'orbit', color: '#7b718d' }
  ];
}

function tableFor(game) {
  const players = [
    { botId: 'a', count: 3, hand: [privateMarkers[game][0]], privateSecret: privateMarkers[game][0] },
    { botId: 'b', count: 2, hand: [privateMarkers[game][0]], privateSecret: privateMarkers[game][0] }
  ];
  const base = { players, turn: 2, phase: 'play', currentBotId: 'a' };

  if (game === 'rails') {
    players[0].trains = 37; players[0].routes = 1;
    players[0].tickets = [privateMarkers.rails[1]];
    players[1].trains = 38; players[1].routes = 0;
    players[1].tickets = [privateMarkers.rails[1]];
    return Object.assign(base, {
      market: ['红车皮', '蓝车皮', '机车'], deckCount: 18, discardCount: 1, ticketDeckCount: 8,
      routes: [{ id: 'r01', from: 'beigang', to: 'yunling', color: 'blue', length: 2, claimedBy: 'a' }],
      offer: [privateMarkers.rails[2]], hiddenTicketOrder: [privateMarkers.rails[1]]
    });
  }
  if (game === 'tycoon') {
    players[0].cash = 720; players[0].position = 1; players[0].properties = [1]; players[0].netWorth = 800;
    players[1].cash = 640; players[1].position = 4; players[1].properties = []; players[1].netWorth = 640;
    return Object.assign(base, {
      phase: 'roll',
      tiles: [{ index: 1, name: '早市摊位', kind: 'prop', group: 'market', price: 80, owner: 'a', level: 1 }],
      lastRoll: { botId: 'b', dice: [2, 3] }, eventDeckCount: 7,
      eventDeckOrder: [privateMarkers.tycoon[1]]
    });
  }
  if (game === 'caravan') {
    players[0].wagons = 32; players[0].routePoints = 3; players[0].contractCount = 1; players[0].claimed = 1;
    players[0].contracts = [{ from: 'yumeng', to: 'dunhuang', value: 9, done: false, secret: privateMarkers.caravan[1] }];
    players[1].wagons = 32; players[1].routePoints = 0; players[1].contractCount = 1; players[1].claimed = 0;
    players[1].contracts = [{ from: 'changan', to: 'luoyang', value: 12, done: false, secret: privateMarkers.caravan[1] }];
    return Object.assign(base, {
      phase: 'draw',
      season: { index: 0, hot: 'red', order: ['red', 'blue', 'black', 'white'], roundsPerSeason: 4 },
      supply: { deck: 24, discard: 0, market: ['茶', '丝'], contractDeck: 10 },
      finalTurns: null, wagonStart: 32,
      routes: [{ id: 'route-1', from: 'yumeng', to: 'dunhuang', length: 2, color: 'red', ownerBotId: 'a', points: 3 }],
      privateContractOrder: [privateMarkers.caravan[1]]
    });
  }
  players[0].score = 1; players[0].isWatchman = true; players[0].deployed = false;
  players[1].score = 0; players[1].isWatchman = false; players[1].deployed = true;
  return Object.assign(base, {
    phase: 'deploy',
    towers: [
      { index: 0, id: 'north', label: '北塔', labelEn: 'North Tower', isCandidate: true },
      { index: 1, id: 'east', label: '东塔', labelEn: 'East Tower', isCandidate: true },
      { index: 2, id: 'south', label: '南塔', labelEn: 'South Tower', isCandidate: true },
      { index: 3, id: 'west', label: '西塔', labelEn: 'West Tower', isCandidate: false }
    ],
    candidates: [
      { tower: 0, id: 'north', label: '北塔', labelEn: 'North Tower', needed: 2 },
      { tower: 1, id: 'east', label: '东塔', labelEn: 'East Tower', needed: 1 },
      { tower: 2, id: 'south', label: '南塔', labelEn: 'South Tower', needed: 2 }
    ],
    lampCounts: [2, 1, 0, 0],
    privatePlan: privateMarkers['lantern-watch'][1], privateStormChoice: privateMarkers['lantern-watch'][1],
    lastRound: null, lampsAvailable: 10
  });
}

function snapshotFor(game) {
  const hallId = 'fixture-' + game;
  return {
    appearance: 'light', language: 'zh-CN',
    scope: { viewBotId: 'public-spectator', spaceId: 'fixture-space', hallId, matchId: 'fixture-match-' + game, initiatorBotId: 'a' },
    status: { active: null, message: '公共观战已连接' },
    bots: bots(),
    publicHall: {
      id: hallId, name: '公共观战 · ' + game, game, status: 'running', controller: 'rules',
      botIds: ['a', 'b'], bots: bots(), messages: [], table: tableFor(game)
    }
  };
}

async function run() {
  fs.mkdirSync(evidence, { recursive: true });
  const browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, colorScheme: 'light', reducedMotion: 'reduce' });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.addInitScript(initial => {
    const fixture = { current: initial, changed: null };
    fixture.emit = snapshot => { fixture.current = snapshot; if (fixture.changed) fixture.changed(snapshot); };
    window.__roomCaptureFixture = fixture;
    window.roomCapture = {
      snapshot: async () => fixture.current,
      stop: async () => ({ ok: true }),
      onChanged: callback => { fixture.changed = callback; return () => { fixture.changed = null; }; }
    };
  }, snapshotFor('rails'));

  try {
    await page.goto(pathToFileURL(path.join(root, 'renderer/game-room-viewer.html')).href);
    await page.locator('#ogrv-title').waitFor({ state: 'visible' });
    await page.locator('.obgs-rails-map').waitFor({ state: 'attached' });
    const modules = await page.evaluate(() => ({
      rails: Boolean(window.OpenBotGameRails && window.OpenBotGameRailsMap),
      tycoon: Boolean(window.OpenBotGameTycoon && window.OpenBotGameTycoonMap),
      caravan: Boolean(window.OpenBotCaravanMap)
    }));
    assert.deepEqual(modules, { rails: true, tycoon: true, caravan: true }, 'viewer loads every external new-game renderer dependency');

    const checks = [];
    const shots = [];
    const cases = [
      { game: 'rails', selector: '.obgs-rails-map', extra: async () => {
        assert.equal(await page.locator('.obgs-rails-map .obgs-rails-city').count(), 18, 'Rails map contains all 18 cities');
        assert.equal(await page.locator('.obgs-rails-map .obgs-rail-band').count(), 33, 'Rails map contains all 33 routes');
        assert.equal(await page.locator('.obgs-rails-market').count(), 1);
        assert.equal(await page.locator('.obgs-rails-own-hand, .obgs-rails-offer').count(), 0, 'public Rails view has no player hand or ticket offer');
      } },
      { game: 'tycoon', selector: '.obgt-ring', extra: async () => {
        assert.equal(await page.locator('.obgt-tile').count(), 24, 'Tycoon board contains all 24 tiles');
        assert.equal(await page.locator('.obgt-standing').count(), 2);
        const avatarsFitTokens = await page.locator('.obgt-token').evaluateAll(tokens => tokens.every(token => {
          const bounds = token.getBoundingClientRect();
          const avatar = token.querySelector('.obgt-token-avatar .ob-avatar');
          if (!avatar) return false;
          const face = avatar.getBoundingClientRect();
          return face.width <= bounds.width + 1 && face.height <= bounds.height + 1;
        }));
        assert.equal(avatarsFitTokens, true, 'Tycoon token avatars fit inside their 24px token bounds');
      } },
      { game: 'caravan', selector: '#obgs-caravan-board .obgs-cv-map', extra: async () => {
        assert.equal(await page.locator('#obgs-caravan-board .obgs-cv-city').count(), 16, 'Caravan map renders city labels');
        assert.equal(await page.locator('#obgs-caravan-board').count(), 1);
        assert.equal(await page.locator('#obgs-caravan-board .obgs-cv-stat.is-private, #obgs-caravan-board .obgs-hand').count(), 0,
          'public Caravan view excludes private contracts and face-up hand contents');
      } },
      { game: 'lantern-watch', selector: '#obgs-lantern-watch-board .obgs-lw-field', extra: async () => {
        assert.equal(await page.locator('#obgs-lantern-watch-board .obgs-lw-tower').count(), 4, 'Lantern Watch renders all four towers');
        assert.equal(await page.locator('#obgs-lantern-watch-board .obgs-lw-lamp').count(), 0,
          'unsettled public view does not reveal actual lamp counts');
      } }
    ];

    for (const item of cases) {
      const snapshot = snapshotFor(item.game);
      await page.evaluate(value => window.__roomCaptureFixture.emit(value), snapshot);
      await page.locator(item.selector).waitFor({ state: 'attached' });
      assert.equal(await page.locator('#ogrv-error').isVisible(), false, item.game + ' viewer has no public-snapshot error');
      assert.equal(await page.locator('#ogrv-board .obgs-discard-area').count(), 0,
        item.game + ' uses its dedicated renderer, not the generic card/discard fallback');
      await item.extra();

      const safeHall = await page.evaluate(publicHall => {
        const scratch = document.createElement('div');
        return window.OpenBotGameSpace.renderSpectator(scratch, publicHall);
      }, snapshot.publicHall);
      const safeJson = JSON.stringify(safeHall);
      const boardHtml = await page.locator('#ogrv-board').innerHTML();
      for (const marker of privateMarkers[item.game]) {
        assert.equal(safeJson.includes(marker), false, item.game + ' sanitizer drops ' + marker);
        assert.equal(boardHtml.includes(marker), false, item.game + ' public DOM excludes ' + marker);
      }
      assert.deepEqual(pageErrors, [], 'public viewer has no renderer exceptions for ' + item.game);
      const shot = 'public-viewer-' + item.game + '.png';
      await page.screenshot({ path: path.join(evidence, shot), fullPage: true });
      shots.push(shot);
      checks.push(item.game + ': dedicated board renders; public view omits private hand and unsettled secret fields');
    }

    const report = {
      ok: true, checks, screenshots: shots,
      fixture: 'Local synthetic roomCapture bridge with the real game-room-viewer.html, renderer JS/CSS, maps and assets. Private sentinels only test sanitizer rejection; no Electron, native recording, network, or real private data.',
      browser: executablePath,
      viewport: '1440x960; headless Chromium',
      nativeAcceptance: false,
      evidence
    };
    fs.writeFileSync(path.join(evidence, 'public-viewer-verification.json'), JSON.stringify(report, null, 2));
    console.log('PASS public game-room viewer: ' + checks.length + ' game checks');
    console.log(evidence);
  } finally {
    await page.close();
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
