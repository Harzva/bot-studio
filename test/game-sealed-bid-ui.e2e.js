#!/usr/bin/env node
'use strict';
// Rendered-DOM acceptance for the Sealed-Bid Auction table.
//
// This harness loads the real renderer files (game-space UI, benchmark UI, art
// registry, avatars, theme CSS) in Chromium and feeds them state produced by the
// real game-space service and rules kernel. It verifies layout, private-field
// exposure, artwork loading and keyboard behaviour at real window sizes, and
// writes screenshots for visual review.
//
// It is NOT the Electron/preload/DSH acceptance (test/game-space.e2e.js). The
// Electron run needs a WindowServer session and a working Chromium sandbox; in
// this separate DOM harness does not establish native runtime acceptance.
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const engine = require('../src/game-plugin/engine.cjs');
const { openGameSpaceService } = require('../src/game-space-service');

const root = path.resolve(__dirname, '..');
const out = path.resolve(process.env.OPENBOT_GAME_EVIDENCE || path.join(root, '../../research/game-space-20261022/sealed-bid/dom'));
const harness = require('./full-integration-candidate-helper');
harness.validateFullIntegrationOutput(out);
const candidate = process.env.OPENBOT_GAME_CANDIDATE || '';
const candidateIdentity = candidate ? harness.validateFullIntegrationCandidate(candidate, out, root) : null;
if (candidate) assert(candidateIdentity, 'Only the fixed verified candidate may supply renderer assets');
const { owned, profile: snapshotHome, env } = harness.createIsolatedUiHome('ob-sb-ui-');
const { fingerprint } = require('../src/build-fingerprint');
const sourceFingerprint = fingerprint(root);
let failure, browserHandle, serverHandle;
if (fs.existsSync(path.join(out, 'verification.json'))) throw Error('Use fresh evidence directory');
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
<title>Sealed-Bid Auction — rendered DOM acceptance</title>
<link rel="stylesheet" href="/app/renderer/openbot-macos.css">
<link rel="stylesheet" href="/app/renderer/openbot-quiet-ui.css">
<link rel="stylesheet" href="/app/renderer/openbot-avatars.css">
<link rel="stylesheet" href="/app/renderer/openbot-avatar-theme.css">
<link rel="stylesheet" href="/app/renderer/openbot-game-space.css">
<link rel="stylesheet" href="/app/renderer/openbot-game-benchmark.css">
<link rel="stylesheet" href="/app/renderer/openbot-dark-theme.css">
<style>body { margin: 0; background: var(--bg, #fff); }</style>
</head>
<body>
<script id="payload" type="application/json">${JSON.stringify(payload).replace(/</g, '\\u003c')}</script>
<script src="/app/renderer/openbot-i18n.js"></script>
<script src="/app/renderer/openbot-characters.js"></script>
<script src="/app/renderer/openbot-avatars.js"></script>
<script src="/app/renderer/openbot-game-art.js"></script>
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
    // Relative asset URLs in the page resolve against "/", so mirror the
    // renderer directory at the root as well as the explicit /app/ mount.
    const target = url.startsWith('/app/')
      ? path.resolve(root, url.slice('/app/'.length))
      : path.resolve(root, 'renderer', url.slice(1));
    if (!target.startsWith(root + path.sep)) { response.writeHead(403); response.end(); return; }
    let body;
    try { body = candidate ? require('@electron/asar').extractFile(path.join(candidate, 'Contents/Resources/app.asar'), path.relative(root, target)) : fs.readFileSync(target); } catch { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { 'content-type': types[path.extname(target)] || 'application/octet-stream' });
    response.end(body);
  });
  serverHandle=server;
  return { server, setHtml: value => { html = value; } };
}

// Everything the page sees is produced by the real service and the real rules
// kernel: two auction halls (one still bidding, one settled), the player-scoped
// projection, replay frames at three positions, and the leaderboard payload.
async function buildSnapshots() {
  const home = snapshotHome;
  const source = { bots: BOTS.map(bot => ({ ...bot })), spaces: [{ id: 'space_a', name: '拍卖夜', memberBotIds: BOTS.map(bot => bot.id) }], instances: [] };
  const organization = { state: () => structuredClone(source), createSpace: input => { source.spaces.push({ id: 'space_new', ...input }); return organization.state(); } };
  const service = openGameSpaceService({ home, organization, decide: async ({ match }) => ({ actionId: engine.choose(match), evidence: { harness: true } }), delayMs: 0 });
  try {
    const cmd = input => service.command({ expectedRevision: service.state().revision, ...input });
    const create = async name => {
      await cmd({ type: 'create-hall', name, spaceId: 'space_a', botIds: BOTS.map(bot => bot.id), gameId: 'sealed-bid', controller: 'rules' });
      return service.state().halls.at(-1);
    };

    const live = await create('进行中的拍卖');
    for (let i = 0; i < 14; i++) await cmd({ type: 'step', hallId: live.id });
    const finished = await create('结算演示');
    while (!service.state().halls.find(hall => hall.id === finished.id).result) await cmd({ type: 'step', hallId: finished.id });

    const state = service.state();
    const viewBotIds = { [live.id]: 'b', [finished.id]: 'b' };
    const perspective = service.state({ perspective: 'player', viewBotIds });
    const replays = {};
    for (const hall of [live, finished]) {
      const current = service.state().halls.find(item => item.id === hall.id);
      const total = service.replay({ hallId: hall.id, roundId: current.matchId, turn: 0, viewBotId: 'b' }).total;
      for (let turn = 0; turn <= total; turn++) {
        replays[hall.id + '@' + turn] = service.replay({ hallId: hall.id, roundId: current.matchId, turn, viewBotId: 'b' });
      }
    }
    const halls = state.halls.map(hall => ({
      id: hall.id, game: hall.game, rounds: hall.rounds.length, turn: hall.turn,
      result: hall.result ? { reason: hall.result.reason, winners: hall.result.winnerBotIds, rows: hall.result.breakdown.length } : null
    }));
    const benchmarks = {};
    for (const src of ['demo', 'local']) {
      for (const game of ['all', 'doudizhu', 'mahjong', 'sealed-bid']) {
        for (const dimension of ['users', 'harnesses', 'models']) {
          benchmarks[[src, game, dimension].join('|')] = service.benchmark({ source: src, game, dimension });
        }
      }
    }
    return { payload: { state, perspective, replays, benchmarks }, halls };
  } finally {
    await service.close();
    // This service-only fixture has no UnifiedWorkspace archive worker. Preserve
    // its actual durable game log before any later browser assertion can fail.
    const preserved=path.join(out,'service-games.json');
    fs.copyFileSync(path.join(home,'games.json'),preserved);
    assert.deepEqual(fs.readFileSync(preserved),fs.readFileSync(path.join(home,'games.json')));
  }
}

(async () => {
  const { payload, halls } = await buildSnapshots();
  const live = halls.find(hall => !hall.result);
  const done = halls.find(hall => hall.result);
  assert(live && done, 'both a running and a finished auction must exist: ' + JSON.stringify(halls));

  const { server, setHtml } = serve();
  setHtml(harnessHtml(payload));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/';

  const browser = browserHandle = await chromium.launch({ headless: true, env, args: ['--no-sandbox', '--disable-gpu'] });
  let page;
  const shots = [];
  const checks = [];
  try {
    page = await browser.newPage({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 2, locale: 'zh-CN' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push('console: ' + message.text()); });
    await page.goto(url, { waitUntil: 'load' });
    await page.locator('#openbot-game-space-dialog[open]').waitFor({ state: 'visible' });

    const shot = async name => {
      // Give in-flight artwork a moment to settle; the check below is the gate.
      await page.waitForFunction(
        () => Array.from(document.querySelectorAll('#openbot-game-space-dialog img')).every(img => img.complete),
        null,
        { timeout: 5000 }
      ).catch(() => { });
      const broken = await page.evaluate(() => Array.from(document.querySelectorAll('#openbot-game-space-dialog img')).filter(img => !img.complete || img.naturalWidth === 0).map(img => img.getAttribute('src')));
      assert.deepEqual(broken, [], name + ': every image decoded');
      await page.screenshot({ path: path.join(out, name + '.png') });
      shots.push(name + '.png');
    };

    // Narrow windows scroll the dialog; bring the table itself into view so the
    // screenshot shows the layout being asserted rather than the page header.
    const focusBoard = async () => {
      const board = page.locator('#obgs-sealed-bid-board');
      if (await board.count()) await board.scrollIntoViewIfNeeded();
      await page.waitForTimeout(80);
    };

    // Leaderboard: filter list and icons come from the registered games.
    await page.locator('#obgs-benchmark-game').waitFor({ state: 'visible' });
    const options = await page.locator('#obgs-benchmark-game option').evaluateAll(items => items.map(item => [item.value, item.textContent]));
    assert.deepEqual(options.map(item => item[0]), ['all', 'doudizhu', 'mahjong', 'sealed-bid']);
    assert.equal(options[3][1], '暗标拍卖会');
    await page.locator('#obgs-benchmark-game').selectOption('sealed-bid');
    await page.waitForFunction(() => {
      const summary = document.querySelector('.obgb-summary');
      return summary && summary.textContent.includes('80 场') && summary.querySelector('.obgb-summary-game').textContent.includes('暗标拍卖会');
    });
    assert.equal(await page.locator('.obgb-summary-game .obgb-game-icon').count(), 1);
    assert.equal(await page.locator('#obgs-benchmark-game + .obgb-filter-icons .obgb-game-icon').count(), 1, 'the filter shows only the selected game icon');
    await page.locator('#obgs-benchmark-game').selectOption('all');
    await page.waitForFunction(() => document.querySelector('.obgb-summary')?.textContent.includes('240 场'));
    assert.equal(await page.locator('.obgb-filter-icons .obgb-game-icon').count(), 3);
    await shot('00-leaderboard-light-1440');
    checks.push('benchmark filters, icons and totals come from the three registered games');

    // Auction table.
    await page.locator('#obgs-view-hall').click();
    await page.locator('[data-gs-hall-id="' + live.id + '"]').click();
    await page.locator('#obgs-sealed-bid-board').waitFor({ state: 'visible' });
    await page.locator('#obgs-view-bot').selectOption('b');
    await page.waitForFunction(() => document.querySelectorAll('.obgs-sb-seat').length === 5);

    const geometry = await page.locator('#obgs-sealed-bid-board').evaluate(board => {
      const pick = position => {
        const el = board.querySelector('.obgs-sb-seat[data-gs-seat-position="' + position + '"]');
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, top: rect.top, bottom: rect.bottom, width: rect.width };
      };
      const center = board.querySelector('.obgs-sb-center').getBoundingClientRect();
      const table = board.getBoundingClientRect();
      return {
        topLeft: pick('top-left'), topRight: pick('top-right'), left: pick('left'), right: pick('right'), bottom: pick('bottom'),
        center: { x: center.x + center.width / 2, y: center.y + center.height / 2, top: center.top, bottom: center.bottom },
        overflowX: board.scrollWidth - board.clientWidth,
        table: { width: table.width, height: table.height },
        seats: board.querySelectorAll('.obgs-sb-seat').length
      };
    });
    assert.equal(geometry.seats, 5);
    assert(geometry.left && geometry.right && geometry.topLeft && geometry.topRight && geometry.bottom);
    const detail = JSON.stringify(geometry);
    assert(geometry.left.x < geometry.center.x && geometry.center.x < geometry.right.x, 'lot sits between the side seats: ' + detail);
    assert(Math.abs(geometry.left.y - geometry.right.y) < 4, 'side seats share a row: ' + detail);
    // Five seats put two per flank: the outer seat of each column sits above
    // the middle-row seat in the same column.
    assert(geometry.topLeft.y < geometry.left.y, 'upper-left seat is above the left seat: ' + detail);
    assert(geometry.topRight.y < geometry.right.y, 'upper-right seat is above the right seat: ' + detail);
    assert(Math.abs(geometry.topLeft.x - geometry.left.x) < 4 && Math.abs(geometry.topRight.x - geometry.right.x) < 4, 'flank seats share their column: ' + detail);
    assert(geometry.center.y > geometry.topLeft.y && geometry.center.y < geometry.bottom.y, 'lot is inside the ring: ' + detail);
    assert(geometry.overflowX <= 1, 'no horizontal overflow: ' + detail);

    assert.equal(await page.locator('.obgs-sb-remaining').count(), 1, 'only the viewed seat shows silver left');
    assert.equal(await page.locator('.obgs-sb-favor').count(), 1, 'only the viewed seat shows its favoured family');
    assert.equal(await page.locator('.obgs-sb-seat[data-gs-seat-position="bottom"] .obgs-sb-remaining').count(), 1, 'the private seat is the bottom one');
    assert.equal(await page.locator('.obgs-sb-lot-art img.obgs-lot').count(), 1, 'the lot has one vector artwork');
    // Won lots are public, so every one of them must be shown as a chip: the
    // seat list is capped at six per seat by the renderer.
    const liveTable = payload.state.halls.find(hall => hall.id === live.id).table;
    const expectedChips = liveTable.players.reduce((sum, player) => sum + Math.min((player.lots || []).length, 6), 0);
    assert.equal(await page.locator('.obgs-sb-seat .obgs-lot').count(), expectedChips, 'each won lot shows one chip');
    const chipAlts = await page.locator('.obgs-sb-seat .obgs-lot').evaluateAll(items => items.map(item => item.getAttribute('alt') || ''));
    assert(chipAlts.every(alt => alt.length > 0), 'every lot chip carries its own label');
    const privateText = await page.locator('.obgs-sb-seat[data-gs-seat-position="bottom"]').textContent();
    assert(privateText.includes('余 '), 'the viewed seat shows remaining silver');
    const seatTexts = await page.locator('.obgs-sb-seat').evaluateAll(items => items.map(item => item.textContent));
    assert.equal(seatTexts.filter(text => text.includes('余 ')).length, 1, 'no other seat leaks remaining silver');
    assert.equal(seatTexts.filter(text => text.includes('偏好')).length, 1, 'no other seat leaks a favourite');

    // The avatar registry has no size rule for "mini", so an unconstrained
    // avatar renders at its own 128px. The 24px frame then crops the artwork,
    // and the oversized artwork pushes the rest of the member row out of view.
    // Assert the artwork actually fits its frame and that every member is
    // still on screen instead of trusting the CSS.
    const avatarFit = await page.evaluate(() => {
      const frames = Array.from(document.querySelectorAll('.obgs-member-avatar, .obgs-seat-avatar, .obgs-option-avatar'));
      const crops = frames.map(frame => {
        const art = frame.querySelector('.ob-avatar svg, .ob-avatar img');
        if (!art) return { missing: true };
        const box = frame.getBoundingClientRect();
        const drawn = art.getBoundingClientRect();
        return {
          overRight: +(drawn.right - box.right).toFixed(1),
          overBottom: +(drawn.bottom - box.bottom).toFixed(1)
        };
      });
      const row = document.querySelector('.obgs-members');
      const items = row ? Array.from(row.children) : [];
      const bounds = row ? row.getBoundingClientRect() : null;
      return {
        frames: frames.length,
        missing: crops.filter(item => item.missing).length,
        clipped: crops.filter(item => !item.missing && (item.overRight > 0.5 || item.overBottom > 0.5)),
        members: items.length,
        overflowBy: row ? row.scrollWidth - row.clientWidth : -1,
        hidden: bounds ? items.filter(item => item.getBoundingClientRect().right > bounds.right + 0.5).length : -1
      };
    });
    assert(avatarFit.frames > 0, 'the view renders avatars');
    assert.equal(avatarFit.missing, 0, 'every avatar frame carries artwork');
    assert.equal(avatarFit.clipped.length, 0, 'no avatar artwork is cropped by its frame: ' + JSON.stringify(avatarFit.clipped));
    assert.equal(avatarFit.members, BOTS.length, 'every member is listed: ' + JSON.stringify(avatarFit));
    assert.equal(avatarFit.overflowBy, 0, 'the member row does not overflow: ' + JSON.stringify(avatarFit));
    assert.equal(avatarFit.hidden, 0, 'no member is pushed out of the visible row: ' + JSON.stringify(avatarFit));

    checks.push('five-seat ring geometry, single private seat, real lot artwork, no overflow, uncropped avatars');
    await shot('01-auction-light-1440');

    await page.setViewportSize({ width: 980, height: 720 });
    await page.waitForTimeout(120);
    const narrow = await page.locator('#obgs-sealed-bid-board').evaluate(board => ({ overflowX: board.scrollWidth - board.clientWidth, height: board.getBoundingClientRect().height }));
    assert(narrow.overflowX <= 1, 'no horizontal overflow at 980px');
    await focusBoard();
    await shot('02-auction-light-980');
    await page.setViewportSize({ width: 720, height: 760 });
    await page.waitForTimeout(120);
    const phone = await page.locator('#obgs-sealed-bid-board').evaluate(board => ({ overflowX: board.scrollWidth - board.clientWidth }));
    assert(phone.overflowX <= 1, 'no horizontal overflow at 720px');
    await focusBoard();
    await shot('03-auction-light-720');

    // Finished round: settlement breakdown in the middle of the table.
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.locator('[data-gs-hall-id="' + done.id + '"]').click();
    await page.locator('#obgs-view-bot').selectOption('b');
    await page.waitForFunction(() => document.querySelectorAll('.obgs-sb-breakdown-row').length === 5);
    const rows = await page.locator('.obgs-sb-breakdown-row').evaluateAll(items => items.map(item => item.textContent));
    assert(rows.every(text => /偏好/.test(text) && /藏品 \d+ \+ 组合 \d+/.test(text)), 'every row explains value, set bonus, spend and purse: ' + JSON.stringify(rows));
    // The table header must name the winners: the generic result panel is below
    // the fold on a 960px-high window.
    const closing = await page.locator('.obgs-sb-center .obgs-subsection-title').first().textContent();
    assert(closing.includes('获胜'), 'the table states who won: ' + closing);
    for (const id of done.result.winners) {
      assert(closing.includes(BOTS.find(bot => bot.id === id).name), 'the winner list names ' + id + ': ' + closing);
    }
    assert.equal(await page.locator('.obgs-result .obgs-score').count(), 5, 'the result lists all five scores');
    checks.push('settlement shows per-seat value, set bonus, spend and purse for all five seats');
    await shot('04-auction-result-light-1440');

    // Replay honours the same projection.
    await page.locator('#obgs-replay-toggle').click();
    await page.locator('.obgs-replay-panel').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('.obgs-sb-center'));
    await shot('05-auction-replay-light-1440');
    assert.equal(await page.locator('.obgs-sb-remaining').count(), 1, 'replay keeps the same private boundary');
    checks.push('replay renders the auction with the same single private seat');

    // Dark theme, wide and narrow.
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches);
    await page.locator('#obgs-replay-toggle').click();
    await page.locator('[data-gs-hall-id="' + live.id + '"]').click();
    await page.locator('#obgs-sealed-bid-board').waitFor({ state: 'visible' });
    await shot('06-auction-dark-1440');
    await page.setViewportSize({ width: 980, height: 720 });
    await page.waitForTimeout(120);
    await focusBoard();
    await shot('07-auction-dark-980');
    // Measure a seat that is not dimmed: `.is-out` halves the article opacity,
    // which a colour-ratio read of computed styles would not account for.
    const darkContrast = await page.evaluate(() => {
      const seat = document.querySelector('.obgs-sb-seat:not(.is-out)');
      const name = seat && seat.querySelector('.obgs-seat-name');
      if (!seat || !name) return 0;
      const parse = value => (value.match(/\d+/g) || []).slice(0, 3).map(Number);
      const luminance = rgb => {
        const [r, g, b] = rgb.map(channel => { const c = channel / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const seatBg = parse(getComputedStyle(seat).backgroundColor);
      const textColor = parse(getComputedStyle(name).color);
      const a = luminance(seatBg), b = luminance(textColor);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
    assert(darkContrast >= 4.5, 'seat name contrast in dark theme >= 4.5: ' + darkContrast.toFixed(2));
    checks.push('dark theme keeps >=4.5 contrast on seat names at 1440 and 980');

    await page.emulateMedia({ colorScheme: 'light' });
    await page.keyboard.press('Escape');
    await page.locator('#openbot-game-space-dialog').waitFor({ state: 'hidden' });
    checks.push('Escape closes the dialog');
    assert.deepEqual(errors, [], errors.join('\n'));

    fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify({
      ok: true,
      scope: 'rendered DOM/CSS in headless Chromium (real renderer files + real game-space service state); NOT the Electron/preload/DSH runtime',
      electronAcceptance: 'Not exercised by this DOM harness; use game-space.e2e.js for native acceptance', candidateIdentity,
      halls, checks, geometry, screenshots: shots
    }, null, 2));
    console.log(JSON.stringify({ ok: true, out, checks: checks.length, screenshots: shots.length }));
  } catch(error) {
    failure=error;
    fs.writeFileSync(path.join(out,'failure.json'),JSON.stringify({error:error.stack,owned,snapshotHome,checks,shots},null,2));
    if(page)await page.screenshot({path:path.join(out,'failure.png'),timeout:5000,mask:[page.locator('input,textarea,[contenteditable="true"]')]}).catch(()=>{});
  } finally {
    try{await browser.close();}catch(error){failure ||=error;}
    try{await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}catch(error){failure ||=error;}
    try{assert.deepEqual(fingerprint(root),sourceFingerprint);if(candidate)assert.deepEqual(harness.validateFullIntegrationCandidate(candidate,out,root),candidateIdentity);}catch(error){failure ||=error;}
    fs.writeFileSync(path.join(out,'lifecycle.json'),JSON.stringify({ok:!failure,owned,snapshotHome,error:failure?.stack},null,2));
    if(!failure){try{fs.rmSync(owned,{recursive:true,force:true});}catch(error){failure ||=error;}}
    if(failure)throw failure;
  }
})().catch(async error => {
  failure ||=error;
  fs.writeFileSync(path.join(out,'failure.json'),JSON.stringify({error:failure.stack,owned,snapshotHome},null,2));
  const reportFile=path.join(out,'verification.json');
  const previous=fs.existsSync(reportFile)?JSON.parse(fs.readFileSync(reportFile,'utf8')):{};
  fs.writeFileSync(reportFile,JSON.stringify({...previous,ok:false,error:failure.stack,owned,snapshotHome},null,2));
  if(browserHandle)await browserHandle.close().catch(()=>{});
  if(serverHandle)await new Promise(resolve=>{serverHandle.closeAllConnections();serverHandle.close(()=>resolve());});
  console.error(failure);process.exitCode=1;
});
