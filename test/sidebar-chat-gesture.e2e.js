'use strict';

// Exercise the production pointer controller and its actual dwell timer with
// reduced motion. Record the two commit callbacks without touching a real room.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');
const renderer = path.resolve(__dirname, '../renderer');

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true
  });
  try {
    const page = await browser.newPage({ viewport: { width: 850, height: 600 }, reducedMotion: 'reduce' });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('http://localhost/sidebar-test', route => route.fulfill({ contentType: 'text/html',
      body: '<style>#bot-list{margin:80px;width:220px}.bot-item,.sidebar-chat-row{position:relative;height:52px}.bot-select{position:absolute;inset:0;z-index:1;opacity:0}.avatar{display:block;width:30px;height:30px}</style><div id="bot-list"><section data-sidebar-sort-zone="group" data-group-id=""></section><div class="sidebar-chat-row" data-sidebar-chat-id="room">Room</div><div class="sidebar-chat-row">Workspace shortcut</div></div>' }));
    await page.goto('http://localhost/sidebar-test');
    await page.addStyleTag({path: path.join(renderer, 'openbot-bot-drag.css')});
    await page.addScriptTag({path: path.join(renderer, 'openbot-sidebar-sort.js')});
    await page.addScriptTag({path: path.join(renderer, 'openbot-bot-drag.js')});
    await page.evaluate(() => {
      const ids = ['a', 'b', 'c', 'tile'];
      const list = document.getElementById('bot-list');
      for (const id of ids) {
        const row = document.createElement('div');
        row.className = 'bot-item';
        row.dataset.id = id;
        row.innerHTML = '<button class="bot-select"></button><span class="bot-avatar-stack" data-bot-drag-id="' + id + '"><span class="avatar">O</span></span>' + id;
        list.firstElementChild.append(row);
      }
      const pins = document.createElement('section');
      pins.dataset.sidebarSortZone = 'pins';
      pins.append(list.querySelector('[data-id="tile"]'));
      list.append(pins);
      window.calls = [];
      window.allowed = true;
      window.personal = true;
      const chat = {canMerge: (a,b) => allowed && a !== b, canAdd: () => allowed,
        create(...args){ calls.push(['create', ...args]); }, add(...args){ calls.push(['add', ...args]); }};
      const sorter = OpenBotSidebarSort.create({
        list, getChat: () => chat, context: () => ({key: String(personal), chatEnabled: personal, visibleIds: ids, allIds: ids}),
        read: () => ({order: [], groups: [], pins: []}), write: () => calls.push(['sort']), render() {}
      });
      OpenBotBotDrag.init({ sidebarSort: sorter });
    });

    const row = id => page.locator('.bot-item[data-id="' + id + '"]');
    const room = page.locator('[data-sidebar-chat-id]');
    const calls = () => page.evaluate(() => window.calls.slice());
    const marked = kind => page.locator('[data-bot-drop-position="' + kind + '"]');
    const hint = page.locator('.ob-bot-drag__hint');
    async function point(loc, fraction = 0.5) {
      const r = await loc.boundingBox();
      await page.mouse.move(r.x + r.width / 2, r.y + r.height * fraction);
    }
    async function begin() {
      await point(row('a'));
      await page.mouse.down();
      await point(row('a'), 0.75);
      assert.equal(await page.locator('#bot-list').getAttribute('data-sidebar-dragging'), 'true');
    }
    async function waitPreview(loc, kind) {
      await point(loc);
      await marked(kind).waitFor({ timeout: 2000 });
      assert.equal(await hint.isVisible(), true, 'a motion-reduced stationary pointer shows the release hint');
    }

    await begin();
    await point(row('b'));
    await page.mouse.up();
    assert.deepEqual(await calls(), [], 'a quick center release is inert');

    await begin();
    await waitPreview(row('b'), 'merge');
    assert.deepEqual(await calls(), [], 'preview performs no writes');
    await point(row('c'), 0.1);
    assert.equal(await marked('merge').count(), 0);
    assert.equal(await marked('before').count(), 1);
    await point(row('b'));
    await page.mouse.up();
    assert.deepEqual(await calls(), [], 're-entry must earn a fresh dwell');

    await begin();
    await waitPreview(row('b'), 'merge');
    await page.evaluate(() => { window.allowed = false; });
    await page.mouse.up();
    assert.deepEqual(await calls(), [], 'capability revocation blocks a previously ready drop');

    await page.evaluate(() => { window.allowed = true; });
    await begin();
    await waitPreview(row('b'), 'merge');
    await page.mouse.up();
    const created = (await calls())[0];
    assert.deepEqual(created.slice(0,3), ['create','a','b']);
    assert.match(created[3], /^drag-[\da-f-]+$/);

    await begin();
    await waitPreview(room, 'add');
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.equal((await calls()).length, 1);
    await begin();
    await waitPreview(room, 'add');
    await page.mouse.up();
    const joined = (await calls())[1];
    assert.deepEqual(joined.slice(0,3), ['add','a','room']);
    assert.notEqual(created[3], joined[3]);

    await begin();
    await waitPreview(row('c'), 'merge');
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.mouse.up();
    assert.equal((await calls()).length, 2, 'changing windows cancels an armed merge');

    await begin();
    await waitPreview(row('c'), 'merge');
    await page.mouse.move(-5, 80);
    await point(row('c'));
    await page.mouse.up();
    assert.equal((await calls()).length, 2, 're-entering from outside the window cannot resume a cancelled gesture');

    await begin();
    await waitPreview(row('c'), 'merge');
    await page.evaluate(() => { window.personal = false; });
    await page.mouse.up();
    assert.equal((await calls()).length, 2, 'scope changes invalidate a ready drop');
    await begin();
    await point(row('b'));
    assert.equal(await marked('after').count(), 1, 'non-personal lists retain their midpoint sorting gesture');
    await page.mouse.up();
    assert.deepEqual((await calls()).at(-1), ['sort']);

    await page.evaluate(() => { window.personal = true; });
    const tile = row('tile'), box = await tile.boundingBox();
    await begin();
    await page.mouse.move(box.x + box.width * 0.15, box.y + box.height / 2);
    assert.equal(await marked('before').count(), 1, 'expanded pinned tiles sort on the horizontal axis');
    await waitPreview(tile, 'merge');
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await page.evaluate(() => { document.body.dataset.compact = 'true'; });
    await begin();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.15);
    assert.equal(await marked('before').count(), 1, 'collapsed pinned tiles sort on the vertical axis');
    await waitPreview(tile, 'merge');
    await page.mouse.up();
    assert.deepEqual((await calls()).at(-1).slice(0,3), ['create','a','tile']);
    assert.deepEqual(errors, []);
    console.log('PASS pointer dwell, cancel, edge and reduced-motion feedback, commit-time validation, unique gesture IDs, room drops, window leave and scope changes');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
