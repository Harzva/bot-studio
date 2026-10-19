// Browser regression only: real Chromium and the shipped mobile files, backed
// by a controlled loopback HTTP fixture. This is not Android/model evidence.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const web = fileURLToPath(new URL('../integrations/android-preview/web/', import.meta.url));
const executablePath = process.env.OPENBOT_BROWSER || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BOT = { id: 'fixture_brain', name: 'FixtureBrain' };
const OTHER = { id: 'fixture_other', name: 'OtherFixtureBrain' };
const OLD_TEXT = 'Fixture private history retained during an outage.';
const RECOVERED_TEXT = 'Fixture result recovered through a read-only request.';
let browser;

before(async () => {
  assert(fs.existsSync(executablePath), 'Set OPENBOT_BROWSER to an existing Chrome/Chromium executable; this test installs nothing.');
  browser = await chromium.launch({ executablePath, headless: true,
    // A real back/forward restoration must exercise pageshow on the original
    // document, rather than conceal a missing resume hook with a full reload.
    ignoreDefaultArgs: ['--disable-back-forward-cache'], args: ['--enable-features=BackForwardCache'] });
});
after(async () => { await browser?.close(); });

function turn(overrides = {}) {
  return { id: 'fixture-existing', clientRequestId: 'fixture-existing-client', botId: BOT.id, botName: BOT.name,
    status: 'done', progress: '', instruction: 'Fixture earlier instruction', text: OLD_TEXT,
    createdAt: '2026-10-19T00:00:00.000Z', updatedAt: '2026-10-19T00:00:01.000Z', ...overrides };
}

async function fixture(t, initial = {}) {
  const state = { mode: 'ok', turns: [turn()], historyBot: BOT, identityBot: BOT, loseNextPost: false,
    log: [], posts: [], cancels: [], acceptedJobs: 0, aborted: 0, heldPoll: null, ...initial };
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture');
    const record = { method: req.method, path: url.pathname, mode: state.mode };
    state.log.push(record);
    const send = (status, value) => {
      const bytes = Buffer.from(JSON.stringify(value));
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': bytes.length, 'Cache-Control': 'no-store' });
      res.end(bytes);
    };
    if (url.pathname === '/away') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Local lifecycle fixture</title><p>Controlled browser navigation fixture.</p>');
      return;
    }
    const asset = { '/': ['index.html', 'text/html; charset=utf-8'], '/mobile.js': ['app.js', 'text/javascript; charset=utf-8'],
      '/mobile.css': ['styles.css', 'text/css; charset=utf-8'] }[url.pathname];
    if (asset) {
      const bytes = fs.readFileSync(path.join(web, asset[0]));
      res.writeHead(200, { 'Content-Type': asset[1], 'Content-Length': bytes.length, 'Cache-Control': state.assetCacheControl || 'no-store' });
      res.end(bytes);
      return;
    }
    if (!url.pathname.startsWith('/api/hub/')) return send(404, { ok: false, code: 'FIXTURE_NOT_FOUND' });
    if (state.mode === 'disconnect') return req.socket.destroy();
    if (state.mode === 'hang' || state.mode === 'hang-body') {
      res.on('close', () => { if (!res.writableEnded) state.aborted++; });
      if (state.mode === 'hang-body') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
        res.write('{"ok":');
      }
      return;
    }
    if (state.mode === '401' || state.mode === '403')
      return send(Number(state.mode), { ok: false, message: 'Fixture device authorization revoked.' });
    if (req.method === 'GET' && url.pathname === '/api/hub/me')
      return send(200, { ok: true, csrf: 'fixture-csrf', user: { id: 'fixture-owner', username: 'fixture-owner' },
        deviceId: 'fixture-device', hubId: 'fixture-hub' });
    if (req.method === 'GET' && url.pathname === '/api/hub/chat/identity')
      return send(200, { ok: true, primaryBotId: state.identityBot.id, primaryBot: state.identityBot,
        primaryStatus: 'ready', available: true });
    if (req.method === 'GET' && url.pathname === '/api/hub/chat/history')
      return send(200, { ok: true, conversationId: 'main', bot: state.historyBot, turns: state.turns });
    if (req.method === 'POST' && url.pathname === '/api/hub/chat/requests') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      record.body = body;
      state.posts.push(body);
      assert.equal(req.headers['x-openbot-csrf'], 'fixture-csrf');
      assert.equal(req.headers.origin, state.origin);
      if (state.rejectPosts) return send(state.rejectStatus || 503, { ok: false, code: 'FIXTURE_REJECTED', message: 'Fixture refused this instruction before accepting it.' });
      let result = state.turns.find(item => item.clientRequestId === body.requestId);
      if (!result) {
        result = turn({ id: 'fixture-request-' + (++state.acceptedJobs), clientRequestId: body.requestId,
          instruction: body.text, text: RECOVERED_TEXT });
        state.turns.push(result);
      } else assert.equal(result.instruction, body.text, 'a reused request ID must keep the same instruction');
      if (state.loseNextPost) {
        const preHeaders = state.loseNextPost === 'pre-headers';
        state.loseNextPost = false;
        if (preHeaders) return req.socket.destroy();
        // Once response headers are received Chromium cannot transparently
        // retry the transport. A truncated response then isolates the app's
        // lost-result reconciliation, where its own POST count must stay one.
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
        res.flushHeaders();
        res.write('{"ok":');
        setTimeout(() => res.destroy(), 20);
        return;
      }
      return send(200, { ok: true, request: result });
    }
    // 取消端点：只记录「页面要停的是哪一条」，然后把那一条置为已停止。
    // 没有它，停止按钮那条路径在夹具里从来没被走过。
    if (req.method === 'POST' && url.pathname.startsWith('/api/hub/chat/requests/') && url.pathname.endsWith('/cancel')) {
      const id = decodeURIComponent(url.pathname.slice('/api/hub/chat/requests/'.length, -'/cancel'.length));
      state.cancels.push(id);
      const result = state.turns.find(item => item.id === id);
      if (result) { result.status = 'canceled'; result.progress = ''; }
      return result ? send(200, { ok: true, request: result })
        : send(404, { ok: false, code: 'FIXTURE_REQUEST_NOT_FOUND' });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/hub/chat/requests/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/hub/chat/requests/'.length));
      const result = state.turns.find(item => item.id === id);
      if (state.holdNextPoll && result) {
        state.holdNextPoll = false;
        state.heldPoll = { path: url.pathname, released: false, release() {
          this.released = true;
          send(200, { ok: true, request: { ...result, status: 'done', text: state.heldText || OLD_TEXT } });
        } };
        return;
      }
      return result ? send(200, { ok: true, request: result }) : send(404, { ok: false, code: 'FIXTURE_REQUEST_NOT_FOUND' });
    }
    return send(404, { ok: false, code: 'FIXTURE_NOT_FOUND' });
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  state.origin = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ viewport: { width: 412, height: 823 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    globalThis.browserObserved = { online: 0, pageshow: [] };
    window.addEventListener('online', () => globalThis.browserObserved.online++);
    window.addEventListener('pageshow', event => globalThis.browserObserved.pageshow.push(event.persisted));
  });
  t.after(async () => {
    await context.close();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    assert.deepEqual(errors, [], 'the shipped page must not throw an unhandled browser error');
  });
  return { state, page, context };
}

async function ready(page) {
  await page.locator('#chat-screen').waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForFunction(() => !document.getElementById('send-button').disabled, undefined, { timeout: 15000 });
}

async function until(condition, message, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!condition() && Date.now() < deadline) await delay(20);
  assert(condition(), message);
}

test('Hub recovery without a browser online event reconnects read-only and retains displayed history', { timeout: 25000 }, async t => {
  const { page, state } = await fixture(t, { turns: [turn({ status: 'running', progress: 'Fixture task running' })] });
  await page.goto(state.origin);
  await ready(page);
  state.mode = 'disconnect';
  await page.waitForFunction(() => document.getElementById('network-badge').classList.contains('offline'), undefined, { timeout: 12000 });
  assert((await page.locator('#history').textContent()).includes(OLD_TEXT));
  assert.equal(await page.evaluate(() => navigator.onLine), true, 'Hub loss must not toggle the browser network');
  state.turns = [turn({ text: RECOVERED_TEXT })];
  state.mode = 'ok';
  await page.getByText(RECOVERED_TEXT, { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
  await ready(page);
  assert.equal(await page.evaluate(() => browserObserved.online), 0);
  assert.equal(state.posts.length, 0, 'reconnection must only read existing state');
});

test('an initial connection failure has an explicit retry without replacing device pairing', { timeout: 20000 }, async t => {
  const { page, state } = await fixture(t, { mode: 'disconnect' });
  await page.goto(state.origin);
  const retry = page.locator('#retry-button');
  await retry.waitFor({ state: 'visible' });
  state.mode = 'ok';
  await retry.click();
  await ready(page);
  assert((await page.locator('#history').textContent()).includes(OLD_TEXT));
  assert.equal(state.posts.length, 0);
  assert(!state.log.some(item => item.path.includes('/pairing/')), 'retry must not create a new pairing');
  assert.equal(await page.evaluate(() => browserObserved.online), 0);
});

for (const mode of ['hang', 'hang-body']) test(`an unresponsive Hub ${mode === 'hang' ? 'connection' : 'JSON body after HTTP headers'} times out and can retry`, { timeout: 35000 }, async t => {
  const { page, state } = await fixture(t, { mode });
  await page.goto(state.origin);
  await page.locator('#retry-button').waitFor({ state: 'visible', timeout: 20000 });
  assert(state.aborted > 0, 'the page must abort the stalled fetch, not leave it running');
  state.mode = 'ok';
  await page.locator('#retry-button').click();
  await ready(page);
  assert.equal(state.posts.length, 0);
});

test('a lost submit response is reconciled by clientRequestId with exactly one POST', { timeout: 20000 }, async t => {
  const { page, state } = await fixture(t, { loseNextPost: true });
  await page.goto(state.origin);
  await ready(page);
  const readsBefore = state.log.filter(item => item.path === '/api/hub/chat/history').length;
  const instruction = 'Fixture lost-response instruction: execute once.';
  await page.locator('#message-input').fill(instruction);
  await page.locator('#send-button').click();
  await page.getByText(RECOVERED_TEXT, { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(state.posts.length, 1);
  assert.equal(state.posts[0].conversationId, 'main');
  assert.equal(state.posts[0].text, instruction);
  assert(state.posts[0].requestId);
  assert.equal(await page.getByText(instruction, { exact: true }).count(), 1, 'client and server turns must merge');
  assert(state.log.filter(item => item.path === '/api/hub/chat/history').length > readsBefore);
  assert.equal(state.turns.find(item => item.instruction === instruction).clientRequestId, state.posts[0].requestId);
  assert.equal(state.acceptedJobs, 1);
  await page.reload();
  await ready(page);
  assert.equal(await page.getByText(instruction, { exact: true }).count(), 1);
  assert.equal(state.posts.length, 1, 'page reload must not replay the accepted instruction');
});

test('a pre-header transport loss keeps one client request ID and one accepted job', { timeout: 20000 }, async t => {
  const { page, state } = await fixture(t, { loseNextPost: 'pre-headers' });
  await page.goto(state.origin);
  await ready(page);
  const instruction = 'Fixture pre-header transport loss: one logical instruction.';
  await page.locator('#message-input').fill(instruction);
  await page.locator('#send-button').click();
  await page.getByText(RECOVERED_TEXT, { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
  assert(state.posts.length >= 1);
  assert.equal(new Set(state.posts.map(item => item.requestId)).size, 1);
  assert(state.posts.every(item => item.text === instruction && item.conversationId === 'main'));
  assert.equal(state.acceptedJobs, 1, 'the fixture must deduplicate transport attempts by clientRequestId');
  assert.equal(await page.getByText(instruction, { exact: true }).count(), 1);
  t.diagnostic(JSON.stringify({ transportPostAttempts: state.posts.length, distinctClientRequestIds: 1, acceptedJobs: state.acceptedJobs,
    boundary: 'Chromium may retry before response headers; the app retains the same instruction ID.' }));
});

for (const status of ['401', '403']) test(`authorization ${status} clears private history from the DOM`, { timeout: 20000 }, async t => {
  const { page, state } = await fixture(t, { turns: [turn({ status: 'running' })] });
  await page.goto(state.origin);
  await ready(page);
  await page.locator('#message-input').fill('Fixture unsent private draft');
  state.mode = status;
  await page.locator('#auth-screen').waitFor({ state: 'visible', timeout: 12000 });
  assert.equal(await page.locator('#history').textContent(), '');
  assert.equal(await page.locator('#message-input').inputValue(), '');
  assert(!(await page.locator('body').textContent()).includes(OLD_TEXT));
  assert.equal(await page.locator('#chat-screen').isVisible(), false);
  assert.equal(state.posts.length, 0);
});

for (const status of ['401', '403']) test(`a late successful GET cannot revive private DOM after authorization ${status}`, { timeout: 20000 }, async t => {
  const secret = 'Fixture delayed private response must never revive.';
  const { page, state } = await fixture(t, { turns: [turn({ status: 'running' })], holdNextPoll: true,
    heldText: secret, rejectPosts: true });
  await page.goto(state.origin);
  await ready(page);
  await until(() => state.heldPoll, 'the actual browser poll must be held before revocation');
  // A separate submission gets an explicit 503 without accepting a job. The
  // actual visible reconnect control then performs a second GET while the
  // earlier poll remains pending. No app state or synthetic events are used.
  await page.locator('#message-input').fill('Fixture instruction rejected before acceptance.');
  await page.locator('#send-button').click();
  await page.locator('#reconnect-button').waitFor({ state: 'visible' });
  state.mode = status;
  await page.locator('#reconnect-button').click();
  await page.locator('#auth-screen').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#history').textContent(), '');
  const responseReceived = page.waitForResponse(response => new URL(response.url()).pathname === state.heldPoll.path && response.status() === 200);
  state.heldPoll.release();
  const response = await responseReceived;
  await response.finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.locator('#history').textContent(), '');
  assert(!(await page.locator('body').textContent()).includes(secret));
  assert(!(await page.locator('body').textContent()).includes(OLD_TEXT));
  assert.equal(await page.locator('#auth-screen').isVisible(), true);
  assert.equal(await page.locator('#chat-screen').isVisible(), false);
  assert.equal(state.posts.length, 1);
  assert.equal(state.acceptedJobs, 0);
});

for (const mismatch of ['history', 'turn']) test(`an inconsistent primary ${mismatch} snapshot never renders another Bot's text`, { timeout: 20000 }, async t => {
  const secret = 'Fixture cross-Bot content that must never enter the DOM.';
  const { page, state } = await fixture(t, { historyBot: mismatch === 'history' ? OTHER : BOT,
    turns: [turn({ botId: OTHER.id, botName: OTHER.name, text: secret })] });
  await page.goto(state.origin);
  await page.locator('#loading-screen').waitFor({ state: 'hidden', timeout: 12000 });
  assert(!(await page.locator('body').textContent()).includes(secret));
  assert(!(await page.locator('body').textContent()).includes(OTHER.name));
  assert.equal(await page.locator('#send-button').isEnabled(), false);
  assert.equal(state.posts.length, 0);
});

test('a real back-forward page restoration reads the updated Hub without submitting again', { timeout: 20000 }, async t => {
  // The bootstrap's no-store policy may deliberately cause a full navigation.
  // Only this controlled fixture allows caching so the actual browser can
  // exercise the shipped pageshow handler on a persisted original document.
  const { page, state } = await fixture(t, { assetCacheControl: 'max-age=60' });
  await page.goto(state.origin);
  await ready(page);
  await page.evaluate(() => { globalThis.originalDocumentMarker = 'fixture-original-document'; });
  await page.goto(state.origin + '/away');
  state.turns = [turn({ text: RECOVERED_TEXT })];
  await page.goBack({ waitUntil: 'commit' });
  await page.getByText(RECOVERED_TEXT, { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(await page.evaluate(() => globalThis.originalDocumentMarker), 'fixture-original-document',
    'this case must resume the original page rather than pass through a reload');
  assert((await page.evaluate(() => browserObserved.pageshow)).includes(true), 'Chromium must report a native persisted pageshow');
  assert.equal(state.posts.length, 0);
  assert.equal(await page.evaluate(() => browserObserved.online), 0);
});

test('the composer grows with a long instruction and stops at its ceiling', { timeout: 20000 }, async t => {
  const { page, state } = await fixture(t);
  await page.goto(state.origin);
  await ready(page);
  const input = page.locator('#message-input');
  const oneRow = await input.evaluate(node => node.getBoundingClientRect().height);
  await input.fill('第一行\n第二行\n第三行\n第四行\n第五行\n第六行\n第七行');
  const grown = await input.evaluate(node => node.getBoundingClientRect().height);
  assert(grown > oneRow + 10, 'a multi-line instruction must actually expand the composer, not scroll inside one row');
  assert(grown <= 152, 'the composer must stop at its ceiling instead of covering the conversation');
  // 清空后收回一行，别把撑开的高度留在屏幕上。
  await input.fill('');
  assert(Math.abs((await input.evaluate(node => node.getBoundingClientRect().height)) - oneRow) < 2);
  assert.equal(state.posts.length, 0);
});

test('polling re-renders keep the reader position, and a new submission pins to the newest turn', { timeout: 25000 }, async t => {
  const many = Array.from({ length: 14 }, (_, index) => turn({
    id: 'fixture-bulk-' + index, clientRequestId: 'fixture-bulk-client-' + index,
    instruction: 'Fixture instruction ' + index, status: index === 13 ? 'running' : 'done',
    updatedAt: '2026-10-19T00:00:' + String(index).padStart(2, '0') + '.000Z' }));
  const { page, state } = await fixture(t, { turns: many });
  await page.goto(state.origin);
  await ready(page);
  const readsBefore = state.log.filter(item => item.path === '/api/hub/chat/requests/fixture-bulk-13').length;
  const scrolled = await page.evaluate(() => {
    const root = document.scrollingElement;
    root.scrollTop = Math.min(320, root.scrollHeight - root.clientHeight - 1);
    return root.scrollTop;
  });
  assert(scrolled > 100, 'the fixture must be tall enough to scroll for this case to mean anything');
  await until(() => state.log.filter(item => item.path === '/api/hub/chat/requests/fixture-bulk-13').length > readsBefore,
    'a real poll must have happened while the reader was scrolled up', 8000);
  const afterPoll = await page.evaluate(() => document.scrollingElement.scrollTop);
  assert(Math.abs(afterPoll - scrolled) <= 2, 'a poll re-render must not jump the reader back to the top');
  await page.locator('#message-input').fill('Fixture pinned submission.');
  await page.locator('#send-button').click();
  await page.waitForFunction(() => {
    const root = document.scrollingElement;
    return root.scrollHeight - root.scrollTop - root.clientHeight < 72;
  }, undefined, { timeout: 8000 });
  assert.equal(state.posts.length, 1, 'the composer must still submit exactly once');
});

test('history is not a live region; turn state is announced separately and only once per change', { timeout: 20000 }, async t => {
  const { page, state } = await fixture(t, { turns: [turn({ status: 'running', progress: 'Fixture progress' })] });
  await page.goto(state.origin);
  await ready(page);
  const live = await page.evaluate(() => ({
    historyLive: document.getElementById('history').getAttribute('aria-live'),
    historyRole: document.getElementById('history').getAttribute('role'),
    progressLive: document.getElementById('progress-live').getAttribute('aria-live'),
    progressRole: document.getElementById('progress-live').getAttribute('role'),
    announced: document.getElementById('progress-live').textContent,
  }));
  assert.equal(live.historyLive, null, 'the rebuilt conversation must not be a live region');
  assert.equal(live.historyRole, 'group');
  assert.equal(live.progressLive, 'polite');
  assert.equal(live.progressRole, 'status');
  assert.match(live.announced, /执行中|Fixture progress/, 'the active turn state must reach the dedicated live region');
  assert.equal(await page.locator('#submit-status').getAttribute('aria-live'), 'polite');
  assert.equal(state.posts.length, 0);
});

test('a refused instruction stays on screen and is resent with a new request ID', { timeout: 25000 }, async t => {
  // 400 是服务端明确没接：可以换编号重发。5xx/断线才是「结果未知」。
  const { page, state } = await fixture(t, { rejectPosts: true, rejectStatus: 400 });
  await page.goto(state.origin);
  await ready(page);
  const instruction = 'Fixture refused instruction that must stay readable.';
  await page.locator('#message-input').fill(instruction);
  await page.locator('#send-button').click();
  const retry = page.locator('.retry-turn');
  await retry.waitFor({ state: 'visible', timeout: 8000 });
  assert.equal(await page.getByText(instruction, { exact: true }).count(), 1, '被拒的交办不能被清屏，用户得能看见自己写了什么');
  assert.equal(state.acceptedJobs, 0);
  assert.equal(state.posts.length, 1);

  state.rejectPosts = false;
  await retry.click();
  await page.getByText(RECOVERED_TEXT, { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(state.acceptedJobs, 1);
  assert.equal(state.posts.length, 2);
  assert.equal(new Set(state.posts.map(item => item.requestId)).size, 2, '重发必须换新编号，不能复用被拒的那次');
  assert.equal(state.posts[1].text, instruction);
  assert.equal(await page.getByText(instruction, { exact: true }).count(), 1, '重发是原地替换，屏幕上不该出现两个一样的句子');
  assert.equal(await page.locator('.retry-turn').count(), 0, '重发成功后不该还留着重发入口');
});

test('a 5xx submit stays 待核查 and never offers a resend', { timeout: 25000 }, async t => {
  // 结果未知时换编号重发可能造成重复执行，所以这条路径必须没有重发入口。
  const { page, state } = await fixture(t, { rejectPosts: true });
  await page.goto(state.origin);
  await ready(page);
  const instruction = 'Fixture instruction with an unknown submit outcome.';
  await page.locator('#message-input').fill(instruction);
  await page.locator('#send-button').click();
  await page.locator('.status-chip', { hasText: '待核查' }).waitFor({ state: 'visible', timeout: 8000 });
  assert.equal(await page.locator('.retry-turn').count(), 0, '结果未知的回合不能给重发按钮');
  assert.equal(await page.getByText(instruction, { exact: true }).count(), 1);
  assert.equal(state.acceptedJobs, 0);
  assert.match(await page.locator('#submit-status').textContent(), /待核查/);
});

test('an active turn without text shows a decorative working bubble, not a text row', { timeout: 25000 }, async t => {
  const { page, state } = await fixture(t, { turns: [turn({ status: 'running', progress: '', text: '' })] });
  await page.goto(state.origin);
  await ready(page);
  const bubble = page.locator('[data-working="true"]');
  await bubble.waitFor({ state: 'visible', timeout: 8000 });
  assert.equal(await bubble.locator('i').count(), 3);
  assert.equal(await bubble.getAttribute('role'), 'img');
  assert.equal(await bubble.getAttribute('aria-label'), '主 Bot 正在处理');
  assert(await bubble.locator('i').evaluateAll(nodes => nodes.every(node => node.getAttribute('aria-hidden') === 'true')),
    '三个点是装饰，不能各自被读屏念出来');
  // 正文回来后气泡必须撤掉，不能变成一直转的幽灵。
  state.turns = [turn({ status: 'done', text: RECOVERED_TEXT })];
  await page.getByText(RECOVERED_TEXT, { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(await page.locator('[data-working="true"]').count(), 0);
});

test('a date separator appears only when the calendar day changes', { timeout: 20000 }, async t => {
  const stamp = (value) => ({ createdAt: value, updatedAt: value });
  const turns = [
    turn({ id: 'day-a', clientRequestId: 'day-a', instruction: 'Day A first', ...stamp('2020-01-02T08:00:00.000Z') }),
    turn({ id: 'day-b', clientRequestId: 'day-b', instruction: 'Day A second', ...stamp('2020-01-02T08:30:00.000Z') }),
    turn({ id: 'day-c', clientRequestId: 'day-c', instruction: 'Day B first', ...stamp('2020-01-04T08:00:00.000Z') }),
  ];
  const { page, state } = await fixture(t, { turns });
  await page.goto(state.origin);
  await ready(page);
  const separators = page.locator('.day-separator');
  assert.equal(await separators.count(), 2, '同一天的两条只能有一条日期分隔，跨天才加一条');
  const labels = await separators.allTextContents();
  assert(labels.every(label => label.trim().length > 0));
  assert.notEqual(labels[0], labels[1], '两个分隔必须标的是不同的日子');
  assert(labels.every(label => label.includes('2020')), '跨年的日期要带年份，否则看起来像今年');
  assert.equal(await separators.first().getAttribute('role'), 'heading');
  assert.equal(state.posts.length, 0);
});

test('the jump control appears when scrolled away and returns to the newest turn', { timeout: 25000 }, async t => {
  const many = Array.from({ length: 16 }, (_, index) => turn({
    id: 'fixture-jump-' + index, clientRequestId: 'fixture-jump-client-' + index,
    instruction: 'Fixture jump instruction ' + index,
    updatedAt: '2026-10-19T00:00:' + String(index).padStart(2, '0') + '.000Z' }));
  const { page, state } = await fixture(t, { turns: many });
  await page.goto(state.origin);
  await ready(page);
  const jump = page.locator('#jump-latest');
  assert.equal(await jump.isVisible(), false, '贴在最新一屏时不该出现「回到最新」');
  await page.evaluate(() => { document.scrollingElement.scrollTop = 0; });
  await jump.waitFor({ state: 'visible', timeout: 8000 });
  await jump.click();
  await page.waitForFunction(() => {
    const root = document.scrollingElement;
    return root.scrollHeight - root.scrollTop - root.clientHeight < 72;
  }, undefined, { timeout: 8000 });
  assert.equal(await jump.isVisible(), false, '回到最新之后按钮要收起');
  assert.equal(state.posts.length, 0, '回到最新不能触发任何提交');
});

test('a bot result renders a safe Markdown subset while user text stays literal', { timeout: 20000 }, async t => {
  const answer = [
    '# 结论',
    '正文里有 **重点** 和 `inline code`。',
    '- 第一条',
    '- 第二条',
    '1. 步骤一',
    '2. 步骤二',
    '> 引用一句',
    '---',
    '```js',
    'const a = 1;',
    '```',
  ].join('\n');
  const { page, state } = await fixture(t, { turns: [turn({ instruction: '原话里的 **星号** 不该变粗', text: answer })] });
  await page.goto(state.origin);
  await ready(page);
  const bot = page.locator('.turn-bubble.md');
  assert.equal(await bot.count(), 1, '主 Bot 的气泡必须走 Markdown 渲染');
  assert.equal(await bot.locator('strong').textContent(), '重点');
  assert.equal(await bot.locator('code.md-code').textContent(), 'inline code');
  assert.equal((await bot.locator('.md-pre code').textContent()).trim(), 'const a = 1;');
  assert.equal(await bot.locator('ul.md-list li').count(), 2);
  assert.equal(await bot.locator('ol.md-list li').count(), 2);
  assert.equal(await bot.locator('.md-quote').textContent(), '引用一句');
  assert.equal(await bot.locator('.md-rule').count(), 1);
  const heading = bot.locator('.md-heading');
  assert.equal(await heading.textContent(), '结论');
  assert.equal(await heading.getAttribute('role'), 'heading');
  assert.equal(await heading.getAttribute('aria-level'), '4');

  // 用户说的话保持字面：Rakazo 的 MessageCaption 也是这么分的。
  const userBubble = page.locator('.turn-user .turn-bubble');
  assert((await userBubble.textContent()).includes('**星号**'), '用户原话里的星号必须原样留着');
  assert.equal(await userBubble.locator('strong').count(), 0);
  assert.equal(state.posts.length, 0);
});

test('raw HTML inside a result is shown as text and never parsed', { timeout: 20000 }, async t => {
  const payload = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>';
  const { page, state } = await fixture(t, { turns: [turn({ text: payload })] });
  await page.goto(state.origin);
  await ready(page);
  assert.equal(await page.locator('#history img').count(), 0, '结果里的 img 不能被创建成元素');
  assert.equal(await page.locator('#history script').count(), 0);
  assert.equal(await page.evaluate(() => globalThis.__xss), undefined, '结果里的脚本不能执行');
  assert((await page.locator('.turn-bubble.md').textContent()).includes('<img src=x'), '原文必须原样显示出来');
  assert.equal(state.posts.length, 0);
});

test('a disconnection shows an alert notice above the conversation and hides it on recovery', { timeout: 25000 }, async t => {
  const { page, state } = await fixture(t, { turns: [turn({ status: 'running', progress: 'Fixture task running' })] });
  await page.goto(state.origin);
  await ready(page);
  const notice = page.locator('#link-notice');
  assert.equal(await notice.isVisible(), false, '连着的时候不该有提示条');
  state.mode = 'disconnect';
  await notice.waitFor({ state: 'visible', timeout: 12000 });
  assert.equal(await notice.getAttribute('role'), 'alert');
  assert.equal(await notice.getAttribute('aria-live'), 'assertive');
  assert.match(await notice.textContent(), /Hub|离线/);
  // 提示条是进流的：不能盖在列表第一行上（最初做成浮层时实测压住了日期分隔）。
  const overlap = await page.evaluate(() => {
    const rect = document.getElementById('link-notice').getBoundingClientRect();
    const first = document.querySelector('#history > *');
    if (!first) return 0;
    const other = first.getBoundingClientRect();
    const vertical = Math.min(rect.bottom, other.bottom) - Math.max(rect.top, other.top);
    const horizontal = Math.min(rect.right, other.right) - Math.max(rect.left, other.left);
    return vertical > 0 && horizontal > 0 ? vertical : 0;
  });
  assert.equal(overlap, 0, '提示条不能压在对话内容上');
  state.mode = 'ok';
  await notice.waitFor({ state: 'hidden', timeout: 15000 });
  assert.equal(await notice.textContent(), '');
  assert.equal(state.posts.length, 0, '断连提示不能触发提交');
});

test('a long code line scrolls inside its block instead of widening the page', { timeout: 20000 }, async t => {
  const long = 'x'.repeat(240);
  const { page, state } = await fixture(t, { turns: [turn({ text: '结果：\n```\n' + long + '\n```' })] });
  await page.goto(state.origin);
  await ready(page);
  const overflow = await page.evaluate(() => {
    const root = document.documentElement;
    const pre = document.querySelector('.md-pre');
    return { pageX: root.scrollWidth - root.clientWidth, preX: pre.scrollWidth - pre.clientWidth };
  });
  assert(overflow.pageX <= 1, '整页不该被长代码行撑出横向滚动');
  assert(overflow.preX > 0, '代码块自己要能横向滚，而不是把内容裁掉');
  assert.equal(state.posts.length, 0);
});

test('an unfinished instruction survives a reload but is cleared when authorization ends', { timeout: 30000 }, async t => {
  // 用一个执行中的回合，这样刷完页仍有轮询在跑 —— 401 只能由一次真实请求暴露出来。
  const { page, state } = await fixture(t, { turns: [turn({ status: 'running', progress: 'Fixture task running' })] });
  await page.goto(state.origin);
  await ready(page);
  const input = page.locator('#message-input');
  await input.fill('写到一半的长交办');
  await page.waitForTimeout(450); // 草稿写入有 250ms 防抖
  // 先直接看落盘结果：只靠 reload 观察的话，pagehide 那条兜底也会写进去，
  // 防抖写入本身就没被验证到（变异实测过：关掉防抖保存仍然全绿）。
  assert.equal(await page.evaluate(() => localStorage.getItem('openbot.mobile.draft')), '写到一半的长交办',
    '输入后要真的落到本机，不能只靠 pagehide 兜底');
  await page.reload();
  await ready(page);
  assert.equal(await input.inputValue(), '写到一半的长交办', '刷新后草稿不能丢');

  state.mode = '401';
  await page.waitForFunction(() => !document.getElementById('auth-screen').hidden, undefined, { timeout: 15000 });
  assert.equal(await page.evaluate(() => localStorage.getItem('openbot.mobile.draft')), null,
    '授权失效后本机不能留着用户写的私有文本');
  await page.reload();
  await page.locator('#auth-screen').waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(await page.locator('#message-input').inputValue(), '', '重新打开也不能把失效设备的草稿恢复出来');
});

test('a long result opens a selectable text sheet that copies the whole answer', { timeout: 25000 }, async t => {
  const answer = '# 标题\n- 甲\n- 乙\n\n' + 'x'.repeat(400);
  const { page, state, context } = await fixture(t, { turns: [turn({ text: answer })] });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: state.origin });
  await page.goto(state.origin);
  await ready(page);
  const opener = page.locator('.sheet-open');
  assert.equal(await opener.count(), 1, '长结果才给「全文」入口');
  await opener.click();
  const sheet = page.locator('#text-sheet');
  await sheet.waitFor({ state: 'visible', timeout: 5000 });
  const dialog = sheet.locator('.sheet');
  assert.equal(await dialog.getAttribute('role'), 'dialog');
  assert.equal(await dialog.getAttribute('aria-modal'), 'true');
  assert.equal(await page.locator('#sheet-body').textContent(), answer,
    '面板里必须是完整原文，不是渲染后的碎片 —— 这也正是加它的原因：气泡里选不跨段');
  await page.locator('#sheet-copy').click();
  await page.waitForFunction(() => document.getElementById('sheet-status').textContent === '已复制', undefined, { timeout: 5000 });
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), answer, '复制出来的必须是完整原文');
  await page.locator('#sheet-close').click();
  await sheet.waitFor({ state: 'hidden', timeout: 5000 });
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('sheet-open')), true,
    '关闭后焦点要回到触发按钮');
  assert.equal(state.posts.length, 0);
});

test('a short result does not add a full-text control', { timeout: 20000 }, async t => {
  const { page, state } = await fixture(t, { turns: [turn({ text: '很短的一句结果。' })] });
  await page.goto(state.origin);
  await ready(page);
  assert.equal(await page.locator('.sheet-open').count(), 0, '短消息不该多出一个控件');
  assert.equal(state.posts.length, 0);
});

test('resending a refused instruction does not clear what the user is typing', { timeout: 25000 }, async t => {
  // deliver 清空输入框必须只发生在「首次发送」；重发顺手清掉正在打的下一句是回归。
  const { page, state } = await fixture(t, { rejectPosts: true, rejectStatus: 400 });
  await page.goto(state.origin);
  await ready(page);
  await page.locator('#message-input').fill('这条会被拒绝');
  await page.locator('#send-button').click();
  const retry = page.locator('.retry-turn');
  await retry.waitFor({ state: 'visible', timeout: 8000 });
  await page.locator('#message-input').fill('我正在打下一句');
  state.rejectPosts = false;
  await retry.click();
  await page.getByText(RECOVERED_TEXT, { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(await page.locator('#message-input').inputValue(), '我正在打下一句', '重发不能顺手清掉用户正在打的字');
  assert.equal(state.acceptedJobs, 1);
});

test('authorization loss closes the full-text sheet so the answer does not stay on screen', { timeout: 25000 }, async t => {
  const answer = '# 私有结论\n- 甲\n- 乙\n\n' + 'y'.repeat(400);
  const { page, state } = await fixture(t, { turns: [turn({ status: 'running', progress: 'Fixture task running', text: answer })] });
  await page.goto(state.origin);
  await ready(page);
  await page.locator('.sheet-open').first().click();
  await page.locator('#text-sheet').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await page.locator('#sheet-body').textContent(), answer);
  state.mode = '401';
  await page.locator('#auth-screen').waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(await page.locator('#text-sheet').isVisible(), false, '授权失效后面板必须收起');
  assert.equal(await page.locator('#sheet-body').textContent(), '', '面板里不能留下结果正文');
  assert(!(await page.locator('body').textContent()).includes('私有结论'));
  assert(!(await page.locator('body').textContent()).includes('yyyyyyyyyy'));
});

// Hub 允许同一会话同时 3 条任务在跑（src/hub-chat-preview.js 的 quota 是 busy>=3 才拒）。
// 所以「屏幕上有两条在跑」不是理论情形，下面两条用例就是守这个场景。
function runningPair() {
  return [
    turn({ id: 'fixture-old-running', clientRequestId: 'fixture-old-running-client', status: 'running',
      text: '', progress: '第一条还在跑', createdAt: '2026-10-19T00:00:00.000Z', updatedAt: '2026-10-19T00:00:02.000Z' }),
    turn({ id: 'fixture-new-running', clientRequestId: 'fixture-new-running-client', status: 'running',
      text: '', progress: '第二条还在跑', createdAt: '2026-10-19T00:05:00.000Z', updatedAt: '2026-10-19T00:05:02.000Z' }),
  ];
}

test('the composer stop cancels the newest running turn, not the oldest one', { timeout: 25000 }, async t => {
  const { page, state } = await fixture(t, { turns: runningPair() });
  await page.goto(state.origin);
  await ready(page);
  const stop = page.locator('#stop-button');
  await stop.waitFor({ state: 'visible', timeout: 8000 });
  await stop.click();
  await until(() => state.cancels.length >= 1, '点输入条的停止必须真的发出一条取消请求', 8000);
  assert.deepEqual(state.cancels, ['fixture-new-running'],
    '输入条的停止要停最新那条在跑的交办：停在最早那条等于把用户正在等的那条留在屏幕上继续跑');
});

test('a finished turn hands polling to the next running turn instead of stopping dead', { timeout: 30000 }, async t => {
  const { page, state } = await fixture(t, { turns: runningPair() });
  const reads = id => state.log.filter(item => item.method === 'GET' && item.path === '/api/hub/chat/requests/' + id).length;
  await page.goto(state.origin);
  await ready(page);
  await until(() => reads('fixture-new-running') > 0, '最新那条在跑的回合必须被轮询到', 8000);
  // 最新那条跑完了，旧那条还在跑：轮询要接力过去，否则旧那条永远停在「执行中」。
  state.turns = state.turns.map(item => item.id === 'fixture-new-running' ? { ...item, status: 'done', text: RECOVERED_TEXT } : item);
  await until(() => reads('fixture-old-running') > 0, '一条终结后轮询要交给下一条还在跑的回合', 12000);
  assert(reads('fixture-new-running') > 0, '两条都必须被轮询过');
  // 接力不能变成空转：正常节奏是 1.6 秒一次，3.2 秒里最多两次。
  const settled = reads('fixture-old-running');
  await delay(3200);
  const extra = reads('fixture-old-running') - settled;
  assert(extra <= 3, `接力后轮询要按 1.6 秒节奏走，不该空转（3.2 秒里多读了 ${extra} 次）`);
});

test('the composer stop is tall enough and far enough from send to survive a stray thumb', { timeout: 20000 }, async t => {
  const { page, state } = await fixture(t, { turns: [turn({ status: 'running', progress: 'Fixture task running' })] });
  await page.goto(state.origin);
  await ready(page);
  const stop = page.locator('#stop-button');
  await stop.waitFor({ state: 'visible', timeout: 8000 });
  const stopBox = await stop.boundingBox();
  const sendBox = await page.locator('#send-button').boundingBox();
  const gap = sendBox.x - (stopBox.x + stopBox.width);
  // 4px 时真机上只有 8 物理像素：想发下一句、手一偏就把正在跑的任务停了。
  assert(gap >= 11.5, `停止与发送之间至少要 12px，现在只有 ${gap.toFixed(1)}px`);
  assert(stopBox.height >= 37.5, `停止按钮要够高（现在 ${stopBox.height.toFixed(1)}px），不然只是个小字`);
});

test('polling does not hand over to a pending_check turn, which would spin between two unknowns', { timeout: 30000 }, async t => {
  // pending_check 的含义就是「别再查了，等用户手动刷新」。如果接力把它也算进去，
  // 两条待核查回合会每 1.6 秒互相踢一次，永远停不下来。
  const turns = [
    turn({ id: 'fixture-unknown', clientRequestId: 'fixture-unknown-client', status: 'pending_check',
      text: '', progress: '提交结果待核查', createdAt: '2026-10-19T00:00:00.000Z', updatedAt: '2026-10-19T00:00:02.000Z' }),
    turn({ id: 'fixture-live', clientRequestId: 'fixture-live-client', status: 'running',
      text: '', progress: '还在跑', createdAt: '2026-10-19T00:05:00.000Z', updatedAt: '2026-10-19T00:05:02.000Z' }),
  ];
  const { page, state } = await fixture(t, { turns });
  const reads = id => state.log.filter(item => item.method === 'GET' && item.path === '/api/hub/chat/requests/' + id).length;
  await page.goto(state.origin);
  await ready(page);
  await until(() => reads('fixture-live') > 0, '在跑的那条必须先被轮询到', 8000);
  state.turns = state.turns.map(item => item.id === 'fixture-live' ? { ...item, status: 'done', text: RECOVERED_TEXT } : item);
  // 等到终结结果真的画到屏幕上（接力就在这一拍发生），再给两个轮询间隔看有没有去碰待核查那条。
  await page.getByText(RECOVERED_TEXT, { exact: true }).waitFor({ state: 'visible', timeout: 8000 });
  await delay(3200);
  assert.equal(reads('fixture-unknown'), 0,
    '待核查的回合不该被轮询接力——两条待核查会互相踢、每 1.6 秒白转一次且停不下来');
});

test('the conversation follows the device text-size setting instead of pinning pixels', { timeout: 25000 }, async t => {
  // Android 的系统字号设置会落到 Chrome 的默认字号上（16px → 16×倍率）。
  // 这里用 CDP 直接把默认字号设成 24px，等价于用户把系统字号调到 1.5 倍。
  // 页面原来的字号全是 px，用户调了字号页面一个字都不变 —— 这条用例守的就是这件事。
  const { page, state, context } = await fixture(t);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Page.setFontSizes', { fontSizes: { standard: 24, fixed: 24 } });
  await page.goto(state.origin);
  await ready(page);
  const sizeOf = (selector) => page.locator(selector).first()
    .evaluate(node => parseFloat(getComputedStyle(node).fontSize));
  const body = await sizeOf('.turn-bot .md-p');
  const meta = await sizeOf('.turn-meta');
  const send = await sizeOf('#send-button');
  assert(body >= 21, `默认字号 24px 下正文应约为 22.5px，现在 ${body}px —— 说明字号又被写死成 px 了`);
  assert(meta >= 15, `状态行应跟着放大到约 16.5px，现在 ${meta}px`);
  assert(send >= 18, `发送按钮文案应跟着放大到约 19.5px，现在 ${send}px`);
});

// 轮询每 1.6 秒跑一次，而 renderTurns 会把整段对话 replaceChildren 重建。
// 用户正在长按选中一段结果准备复制时，下一次轮询就把它抹掉了。
// 这条用例盯的是**用户看得见的结果**（选区还在不在），不是实现细节。
test('a text selection survives a poll that only changes another turn', { timeout: 25000 }, async t => {
  const turns = [
    turn({ id: 'fixture-old-done', clientRequestId: 'fixture-old-done-client', status: 'done',
      text: 'SELECTABLE-OLD-TEXT 这一段是用户正在选中的内容，长度足够跨行显示，方便判断选区是否被重建抹掉。',
      createdAt: '2026-10-19T00:00:00.000Z', updatedAt: '2026-10-19T00:00:02.000Z' }),
    turn({ id: 'fixture-live-run', clientRequestId: 'fixture-live-run-client', status: 'running',
      text: '', progress: '第 1 步', createdAt: '2026-10-19T00:05:00.000Z', updatedAt: '2026-10-19T00:05:02.000Z' }),
  ];
  const { page, state } = await fixture(t, { turns });
  await page.goto(state.origin);
  await ready(page);
  const selected = await page.evaluate(() => {
    const node = [...document.querySelectorAll('.turn-bot')]
      .map(row => row.querySelector('.md-p'))
      .find(p => p && p.textContent.includes('SELECTABLE-OLD-TEXT'));
    if (!node) return '';
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return selection.toString();
  });
  assert(selected.includes('SELECTABLE-OLD-TEXT'), '用例前提：页面上必须真的建立起了选区');
  // 另一条回合的进度变化 —— 与被选中的那段文字毫无关系。
  state.turns = state.turns.map(item => item.id === 'fixture-live-run' ? { ...item, progress: '第 2 步' } : item);
  await page.waitForFunction(() => document.body.textContent.includes('第 2 步'), undefined, { timeout: 12000 });
  const after = await page.evaluate(() => getSelection().toString());
  assert.equal(after, selected, '只改另一条回合的进度，不该把用户正在选中的文字抹掉');
});

test('a poll that changes one turn keeps every other turn node untouched', { timeout: 25000 }, async t => {
  // 和上一条互补：那条盯用户看得见的选区，这条盯「没有整段重建」这个直接原因。
  // 给 40 条历史，改最末一条的进度，前面 39 条必须是同一批 DOM 节点。
  const turns = Array.from({ length: 40 }, (_, i) => turn({
    id: 'fixture-node-' + i, clientRequestId: 'fixture-node-client-' + i,
    instruction: '第 ' + i + ' 条指令', status: i === 39 ? 'running' : 'done', text: i === 39 ? '' : '第 ' + i + ' 条结果',
    progress: i === 39 ? '第 1 步' : '',
    createdAt: '2026-10-19T00:00:' + String(i % 60).padStart(2, '0') + '.000Z',
    updatedAt: '2026-10-19T00:00:' + String(i % 60).padStart(2, '0') + '.000Z',
  }));
  const { page, state } = await fixture(t, { turns });
  await page.goto(state.origin);
  await ready(page);
  // 给每个节点打上不可伪造的标记，轮询后逐个核对。
  const count = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('#history .turn')];
    nodes.forEach((node, i) => { node.__probe = 'probe-' + i; });
    return nodes.length;
  });
  assert.equal(count, 40);
  state.turns = state.turns.map(item => item.id === 'fixture-node-39' ? { ...item, progress: '第 2 步' } : item);
  await page.waitForFunction(() => document.body.textContent.includes('第 2 步'), undefined, { timeout: 12000 });
  const survivors = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('#history .turn')];
    return nodes.slice(0, 39).filter((node, i) => node.__probe === 'probe-' + i).length;
  });
  assert.equal(survivors, 39, '只有内容变了的那一条该重建，其余 39 条必须还是原来那些节点');
});
