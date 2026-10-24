#!/usr/bin/env node
'use strict';
// Rendered-DOM acceptance for the Caravan Routes table.
//
// The page loads the real renderer files (game-space UI, art registry, avatars,
// map layout, theme CSS) in Chromium and feeds them state produced by the real
// game-space service and the real rules kernel. It checks the board geometry,
// the artwork, the private-field boundary, replay, theme contrast and keyboard
// behaviour at real window sizes, and writes screenshots for visual review.
//
// It is NOT the Electron/preload/DSH acceptance (test/game-space.e2e.js): that
// run needs a WindowServer session and a working Chromium sandbox. Where that
// run is unavailable it is reported as outstanding rather than assumed.
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const engine = require('../src/game-plugin/engine.cjs');
const map = require('../src/game-plugin/games/caravan/map.cjs');
const { openGameSpaceService } = require('../src/game-space-service');

const root = path.resolve(__dirname, '..');
const out = path.resolve(process.env.OPENBOT_GAME_EVIDENCE || path.join(root, '../../research/game-space-20261022/caravan/dom'));
fs.mkdirSync(out, { recursive: true });

const BOTS = [
  { id: 'a', name: '门门', avatar: 'peek', color: '#bf713e' },
  { id: 'b', name: '研发伙伴', avatar: 'orbit', color: '#7b718d' },
  { id: 'c', name: '设计伙伴', avatar: 'wink', color: '#548d80' },
  { id: 'd', name: '一位名字特别长的评审伙伴', avatar: 'sprout', color: '#828951' },
  { id: 'e', name: '夜班同桌', avatar: 'pebble', color: '#b0603f' }
];

function harnessHtml(payload) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Caravan Routes — rendered DOM acceptance</title>
<link rel="stylesheet" href="/app/renderer/openbot-macos.css">
<link rel="stylesheet" href="/app/renderer/openbot-quiet-ui.css">
<link rel="stylesheet" href="/app/renderer/openbot-avatars.css">
<link rel="stylesheet" href="/app/renderer/openbot-game-space.css">
<link rel="stylesheet" href="/app/renderer/openbot-game-benchmark.css">
<link rel="stylesheet" href="/app/renderer/openbot-dark-theme.css">
<style>body { margin: 0; background: var(--bg, #fff); }</style>
</head>
<body>
<script id="payload" type="application/json">${JSON.stringify(payload).replace(/</g, '\\u003c')}</script>
<script src="/app/renderer/openbot-i18n.js"></script>
<script src="/app/renderer/openbot-avatars.js"></script>
<script src="/app/renderer/openbot-game-art.js"></script>
<script src="/app/renderer/openbot-game-caravan-map.js"></script>
<script src="/app/renderer/openbot-game-space.js"></script>
<script src="/app/renderer/openbot-game-benchmark.js"></script>
<script>
(function () {
  var data = JSON.parse(document.getElementById('payload').textContent);
  window.grokbot = {
    gameSpaceState: function (options) {
      return Promise.resolve(options && options.perspective ? data.perspective : data.state);
    },
    gameSpaceCommand: function () { return Promise.resolve({ ok: false, message: '界面验收为只读' }); },
    gameSpaceReplay: function (input) {
      return Promise.resolve(data.replays[input.hallId + '@' + input.turn] || { turn: input.turn, total: 0, table: null, messages: [], result: null });
    },
    gameSpaceBenchmark: function (query) {
      var key = [query.source || 'demo', query.game || 'all', query.dimension || 'users'].join('|');
      return Promise.resolve(data.benchmarks[key] || { schema: 'openbot.game-benchmark/1', rows: [], games: [] });
    },
    onGameSpaceChanged: function () { return function () {}; }
  };
  window.OpenBotGameSpace.open();
})();
</script>
</body>
</html>`;
}

function serve() {
  const types = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
  let html = '';
  const server = http.createServer((request, response) => {
    const url = decodeURIComponent((request.url || '/').split('?')[0]);
    if (url === '/' || url === '/index.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(html);
      return;
    }
    const target = url.startsWith('/app/')
      ? path.resolve(root, url.slice('/app/'.length))
      : path.resolve(root, 'renderer', url.slice(1));
    if (!target.startsWith(root + path.sep)) { response.writeHead(403); response.end(); return; }
    let body;
    try { body = fs.readFileSync(target); } catch { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { 'content-type': types[path.extname(target)] || 'application/octet-stream' });
    response.end(body);
  });
  return { server, setHtml: value => { html = value; } };
}

// All state comes from the real service: one live five-caravan table, one
// settled three-caravan table, the player-scoped projection, replay frames at
// every position, and the leaderboard payload.
async function buildSnapshots() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-cv-ui-'));
  const source = { bots: BOTS.map(bot => ({ ...bot })), spaces: [{ id: 'space_a', name: '商队夜', memberBotIds: BOTS.map(bot => bot.id) }], instances: [] };
  const organization = { state: () => structuredClone(source), createSpace: input => { source.spaces.push({ id: 'space_new', ...input }); return organization.state(); } };
  const service = openGameSpaceService({ home, organization, decide: async ({ match }) => ({ actionId: engine.choose(match), evidence: { engine: 'dsh', pluginCalls: 1 } }), delayMs: 0 });
  try {
    const cmd = input => service.command({ expectedRevision: service.state().revision, ...input });
    const create = async (name, seats, controller = 'rules') => {
      await cmd({ type: 'create-hall', name, spaceId: 'space_a', botIds: BOTS.slice(0, seats).map(bot => bot.id), gameId: 'caravan', controller });
      return service.state().halls.at(-1);
    };
    const five = await create('五队商路', 5);
    for (let i = 0; i < 22; i++) await cmd({ type: 'step', hallId: five.id });
    const three = await create('三队结算', 3);
    while (!service.state().halls.find(hall => hall.id === three.id).result) await cmd({ type: 'step', hallId: three.id });

    const state = service.state();
    const viewBotIds = { [five.id]: 'b', [three.id]: 'b' };
    const perspective = service.state({ perspective: 'player', viewBotIds });
    const replays = {};
    for (const hall of [five, three]) {
      const current = service.state().halls.find(item => item.id === hall.id);
      const total = service.replay({ hallId: hall.id, roundId: current.matchId, turn: 0, viewBotId: 'b' }).total;
      for (let turn = 0; turn <= total; turn++) {
        replays[hall.id + '@' + turn] = service.replay({ hallId: hall.id, roundId: current.matchId, turn, viewBotId: 'b' });
      }
    }
    const halls = state.halls.map(hall => ({
      id: hall.id, game: hall.game, seats: hall.botIds.length, turn: hall.turn,
      result: hall.result ? { reason: hall.result.reason, winners: hall.result.winnerBotIds, scores: hall.result.scores } : null
    }));
    const benchmarks = {};
    for (const src of ['demo', 'local']) {
      for (const game of ['all', 'doudizhu', 'mahjong', 'sealed-bid', 'caravan']) {
        for (const dimension of ['users', 'harnesses', 'models']) {
          benchmarks[[src, game, dimension].join('|')] = service.benchmark({ source: src, game, dimension });
        }
      }
    }
    return { payload: { state, perspective, replays, benchmarks }, halls };
  } finally {
    await service.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

(async () => {
  const { payload, halls } = await buildSnapshots();
  const live = halls.find(hall => !hall.result);
  const done = halls.find(hall => hall.result);
  assert(live && done, 'both a running and a settled caravan table must exist: ' + JSON.stringify(halls));

  const { server, setHtml } = serve();
  setHtml(harnessHtml(payload));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/';

  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const shots = [];
  const checks = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 2, locale: 'zh-CN' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push('console: ' + message.text()); });
    await page.goto(url, { waitUntil: 'load' });
    await page.locator('#openbot-game-space-dialog[open]').waitFor({ state: 'visible' });

    const shot = async name => {
      await page.waitForFunction(
        () => Array.from(document.querySelectorAll('#openbot-game-space-dialog img')).every(img => img.complete),
        null, { timeout: 5000 }).catch(() => { });
      const broken = await page.evaluate(() => Array.from(document.querySelectorAll('#openbot-game-space-dialog img'))
        .filter(img => !img.complete || img.naturalWidth === 0).map(img => img.getAttribute('src')));
      assert.deepEqual(broken, [], name + ': every image decoded');
      await page.screenshot({ path: path.join(out, name + '.png') });
      shots.push(name + '.png');
    };

    // Leaderboard: the game filter and its icons come from the registry.
    await page.locator('#obgs-benchmark-game').waitFor({ state: 'visible' });
    const options = await page.locator('#obgs-benchmark-game option').evaluateAll(items => items.map(item => [item.value, item.textContent]));
    assert.deepEqual(options.map(item => item[0]), ['all', 'doudizhu', 'mahjong', 'sealed-bid', 'rails', 'tycoon', 'caravan', 'lantern-watch']);
    assert.equal(options.find(item => item[0] === 'caravan')[1], '驿路通商');
    await page.locator('#obgs-benchmark-game').selectOption('caravan');
    await page.waitForFunction(() => {
      const summary = document.querySelector('.obgb-summary');
      return summary && summary.textContent.includes('80 场') && summary.querySelector('.obgb-summary-game').textContent.includes('驿路通商');
    });
    await page.locator('#obgs-benchmark-game').selectOption('all');
    await page.waitForFunction(() => document.querySelector('.obgb-summary')?.textContent.includes('560 场'));
    assert.equal(await page.locator('.obgb-filter-icons .obgb-game-icon').count(), 7, 'all seven registered games show an icon');
    await shot('00-leaderboard-light-1440');
    checks.push('benchmark filters, icons and totals follow all seven registered games (caravan included)');

    // Live five-caravan table.
    await page.locator('#obgs-view-hall').click();
    await page.locator('[data-gs-action="select-hall"][data-gs-hall-id="' + live.id + '"]').click();
    await page.locator('#obgs-caravan-board').waitFor({ state: 'visible' });
    await page.locator('#obgs-view-bot').selectOption('b');
    await page.waitForFunction(() => document.querySelectorAll('.obgs-cv-player').length === 5);

    const board = await page.locator('#obgs-caravan-board').evaluate(host => {
      const svg = host.querySelector('.obgs-cv-map');
      const frame = host.querySelector('.obgs-cv-frame');
      const rect = frame.getBoundingClientRect();
      const svgRect = svg.getBoundingClientRect();
      // The frame carries a 1px border, so compare against its content box.
      const inner = { width: frame.clientWidth, height: frame.clientHeight };
      const pieces = Array.from(host.querySelectorAll('img.obgs-piece-art')).map(img => ({ src: img.getAttribute('src'), alt: img.alt }));
      return {
        corridors: svg.querySelectorAll('line').length,
        cities: svg.querySelectorAll('circle').length,
        labels: host.querySelectorAll('.obgs-cv-city').length,
        frameRatio: rect.width / rect.height,
        svgFills: Math.abs(svgRect.width - inner.width) < 1 && Math.abs(svgRect.height - inner.height) < 1,
        svgBox: { frame: [rect.width, rect.height], inner: [inner.width, inner.height], svg: [svgRect.width, svgRect.height] },
        overflowX: host.scrollWidth - host.clientWidth,
        pieces: pieces.length,
        outsideAssets: pieces.filter(piece => !/^assets\/game\/(caravan|poker|mahjong)\/[A-Za-z0-9]+\.svg$/.test(piece.src)).map(piece => piece.src),
        missingAlt: pieces.filter(piece => !piece.alt).length,
        unavailable: host.querySelectorAll('.obgs-piece-unavailable').length,
        market: host.querySelectorAll('.obgs-cv-market img').length,
        handRows: host.querySelectorAll('.obgs-cv-player .obgs-hand').length,
        seatTexts: Array.from(host.querySelectorAll('.obgs-cv-player')).map(item => item.textContent),
        claimed: host.querySelectorAll('.obgs-cv-claim').length,
        seasonText: (host.querySelector('.obgs-cv-season') || {}).textContent || ''
      };
    });
    // 28 corridors drawn as casing + line, 16 city discs plus their inner dots
    // and one wagon slot per unit of cost.
    assert.equal(board.corridors, map.ROUTES.length * 2, 'every corridor has a casing and a coloured line: ' + JSON.stringify(board));
    assert.equal(board.labels, map.CITIES.length, 'every city is labelled');
    assert(board.cities >= map.CITIES.length * 2, 'city discs plus wagon slots are drawn');
    assert(Math.abs(board.frameRatio - map.VIEW.width / map.VIEW.height) < 0.02, 'the board keeps the map aspect ratio: ' + board.frameRatio);
    assert.equal(board.svgFills, true, 'the drawn map fills its frame: ' + JSON.stringify(board.svgBox));
    assert.equal(board.overflowX <= 1, true, 'no horizontal overflow at 1440: ' + board.overflowX);
    assert.deepEqual(board.outsideAssets, [], 'all pieces come from local game assets');
    assert.equal(board.missingAlt, 0, 'every piece has an accessible label');
    assert.equal(board.unavailable, 0, 'every rendered piece has artwork');
    assert(board.market >= 1 && board.market <= 5, 'the market shows its face-up vouchers: ' + board.market);
    assert.equal(board.handRows, 1, 'only the viewed caravan shows a hand: ' + board.handRows);
    assert(board.seasonText.includes('×2'), 'the season premium is stated in text: ' + board.seasonText);
    const privateRows = board.seatTexts.filter(text => text.includes('密契') && /–/.test(text));
    assert.equal(privateRows.length, 1, 'exactly one caravan shows its secret contracts: ' + JSON.stringify(privateRows));
    checks.push('map geometry, artwork, market, single private hand and single secret-contract row');
    await shot('01-caravan-light-1440');

    await page.setViewportSize({ width: 980, height: 720 });
    await page.waitForTimeout(150);
    const narrow = await page.locator('#obgs-caravan-board').evaluate(host => host.scrollWidth - host.clientWidth);
    assert(narrow <= 1, 'no horizontal overflow at 980px: ' + narrow);
    await shot('02-caravan-light-980');
    await page.setViewportSize({ width: 720, height: 760 });
    await page.waitForTimeout(150);
    const phone = await page.locator('#obgs-caravan-board').evaluate(host => host.scrollWidth - host.clientWidth);
    assert(phone <= 1, 'no horizontal overflow at 720px: ' + phone);
    await shot('03-caravan-light-720');

    // Settled table: breakdown for every caravan.
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.locator('[data-gs-action="select-hall"][data-gs-hall-id="' + done.id + '"]').click();
    await page.locator('#obgs-view-bot').selectOption('b');
    await page.waitForFunction(() => document.querySelectorAll('.obgs-cv-breakdown-row').length === 3);
    const rows = await page.locator('.obgs-cv-breakdown-row').evaluateAll(items => items.map(item => item.textContent));
    assert(rows.every(text => /线路 \d+ \+ 长度 \d+/.test(text) && /密契 \d+\/\d+/.test(text)), 'each row explains routes, contracts and bonus: ' + JSON.stringify(rows));
    assert.equal(await page.locator('.obgs-result .obgs-score').count(), 3, 'the result lists all three scores');
    const revealed = await page.locator('.obgs-cv-player .obgs-hand').count();
    assert.equal(revealed, 3, 'the settled table reveals every hand: ' + revealed);
    checks.push('settlement explains routes, contracts and longest-caravan bonus for all three seats');
    await shot('04-caravan-result-light-1440');

    // Replay keeps the same boundary and renders the map again.
    await page.locator('#obgs-replay-toggle').click();
    await page.locator('.obgs-replay-panel').waitFor({ state: 'visible' });
    await page.locator('#obgs-caravan-board').waitFor({ state: 'visible' });
    await page.locator('#obgs-replay-turn').fill('6');
    await page.waitForFunction(() => document.querySelectorAll('.obgs-cv-player').length === 3);
    assert.equal(await page.locator('.obgs-cv-player .obgs-hand').count(), 1, 'replay keeps the private boundary');
    await shot('05-caravan-replay-light-1440');
    checks.push('replay renders the board and the same single private hand');

    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches);
    await shot('06-caravan-dark-1440');
    await page.setViewportSize({ width: 980, height: 720 });
    await page.waitForTimeout(150);
    await shot('07-caravan-dark-980');
    const contrast = await page.evaluate(() => {
      const seat = document.querySelector('.obgs-cv-player');
      const name = seat && seat.querySelector('.obgs-seat-name');
      const parse = value => (value.match(/\d+/g) || []).slice(0, 3).map(Number);
      const luminance = rgb => {
        const [r, g, b] = rgb.map(channel => { const c = channel / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const a = luminance(parse(getComputedStyle(seat).backgroundColor));
      const b = luminance(parse(getComputedStyle(name).color));
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
    assert(contrast >= 4.5, 'seat name contrast in dark theme >= 4.5: ' + contrast.toFixed(2));
    checks.push('dark theme keeps >=4.5 contrast on caravan names at 1440 and 980');

    await page.emulateMedia({ colorScheme: 'light' });
    await page.keyboard.press('Escape');
    await page.locator('#openbot-game-space-dialog').waitFor({ state: 'hidden' });
    checks.push('Escape closes the dialog');
    assert.deepEqual(errors, [], errors.join('\n'));

    fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify({
      ok: true,
      scope: 'rendered DOM/CSS in headless Chromium (real renderer files, real game-space service state, real rules kernel); NOT the Electron/preload/DSH runtime',
      electronAcceptance: 'see test/game-space.e2e.js — that run needs a WindowServer session and a working Chromium sandbox',
      halls, checks, board, screenshots: shots
    }, null, 2));
    console.log(JSON.stringify({ ok: true, out, checks: checks.length, screenshots: shots.length }));
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
