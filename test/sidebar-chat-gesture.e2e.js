'use strict';

// Exercise trusted pointer events against the production controllers with normal and reduced motion.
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
    const page = await browser.newPage({ viewport: { width: 850, height: 600 }, reducedMotion: 'no-preference' });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('http://localhost/sidebar-test', route => route.fulfill({ contentType: 'text/html',
      body: '<style>#bot-list{margin:80px;width:220px}.bot-item,.sidebar-chat-row{position:relative;height:52px}.bot-select{position:absolute;inset:0;z-index:1;opacity:0}.avatar{display:block;width:30px;height:30px}</style><div id="bot-list"><section class="bot-list-group" data-sidebar-sort-zone="group" data-group-id="" data-group-layout="list"></section><div class="sidebar-chat-row" data-sidebar-chat-id="room">Room</div><div class="sidebar-chat-row">Workspace shortcut</div></div>' }));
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
        row.innerHTML = '<button class="bot-select"></button><span class="bot-avatar-stack" data-bot-drag-id="' + id + '"><span class="avatar">O</span></span><span class="bname">' + id + '</span>';
        list.firstElementChild.append(row);
      }
      const pins = document.createElement('section');
      pins.dataset.sidebarSortZone = 'pins';
      pins.dataset.sidebarPinRail = '';
      pins.append(list.querySelector('[data-id="tile"]'));
      list.append(pins);
      window.calls = [];
      window.lastSortedOrg = null;
      window.allowed = true;
      window.personal = true;
      const chat = {canMerge: (a,b) => allowed && a !== b, canAdd: () => allowed,
        create(...args){ calls.push(['create', ...args]); }, add(...args){ calls.push(['add', ...args]); }};
      chat.getRooms = () => ['room', 'second'].map(id => ({id, name: id}));
      chat.canMergeRooms = (a, b) => allowed && a !== b;
      chat.mergeRooms = (...args) => { calls.push(['merge-rooms', ...args]); return true; };
      chat.moveRoom = (...args) => { calls.push(['move-room', ...args]); return true; };
      const sorter = OpenBotSidebarSort.create({
        list, getChat: () => chat, context: () => ({key: String(personal), chatEnabled: personal, visibleIds: ids, allIds: ids}),
        read: () => ({order: [], groups: [], pins: []}), write: org => { window.lastSortedOrg = org; calls.push(['sort']); }, render() {}
      });
      OpenBotBotDrag.init({ sidebarSort: sorter, onDrop: () => { calls.push(['guest']); } });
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
    const list = page.locator('#bot-list');
    const workspace = page.getByText('Workspace shortcut', {exact:true});
    async function begin(intent = 'chat', id = 'a') {
      const origin = intent === 'chat' ? row(id).locator('.avatar') : row(id);
      await point(origin);
      await page.mouse.down();
      await point(row(id), 0.85);
      assert.equal(await list.getAttribute('data-sidebar-drag-intent'), intent);
    }
    async function preview(loc, kind, fraction = 0.5) {
      await point(loc, fraction);
      assert.equal(await loc.getAttribute('data-bot-drop-position'), kind);
      const chatTarget = kind === 'merge' || kind === 'add' || kind === 'merge-rooms';
      assert.equal(await hint.isVisible(), chatTarget);
      await page.waitForFunction(expected => {
        const ribbon = document.querySelector('.ob-bot-drag__tether');
        const body = ribbon.querySelector('.ob-bot-drag__tether-body');
        return expected
          ? !ribbon.hasAttribute('hidden') && body.getTotalLength() > 0
          : ribbon.hasAttribute('hidden') && !body.getAttribute('d');
      }, chatTarget && !await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches));
    }

    // Starting on the avatar commits on release, anywhere on an eligible row.
    await begin();
    await preview(row('b'), 'merge', 0.1);
    await preview(row('c'), 'merge', 0.9);
    assert.deepEqual(await calls(), [], 'preview performs no writes');
    await point(workspace);
    assert.equal(await marked('merge').count(), 0, 'leaving the target clears the preview');
    await page.mouse.up();
    assert.deepEqual(await calls(), [], 'release over a workspace shortcut is inert');

    await begin();
    await preview(row('b'), 'merge');
    await page.evaluate(() => { window.allowed = false; });
    await page.mouse.up();
    assert.deepEqual(await calls(), [], 'capability revocation blocks the drop');

    await page.evaluate(() => { window.allowed = true; });
    await begin();
    await preview(row('b'), 'merge');
    await page.mouse.up();
    const created = (await calls())[0];
    assert.deepEqual(created.slice(0,3), ['create','a','b']);
    assert.match(created[3], /^drag-[\da-f-]+$/);

    await begin();
    await preview(room, 'add');
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.equal((await calls()).length, 1);
    await begin();
    await preview(room, 'add');
    await page.mouse.up();
    const joined = (await calls())[1];
    assert.deepEqual(joined.slice(0,3), ['add','a','room']);
    assert.notEqual(created[3], joined[3]);

    await begin();
    await preview(row('c'), 'merge');
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.mouse.up();
    assert.equal((await calls()).length, 2, 'changing windows cancels an avatar drag');

    await begin();
    await preview(row('c'), 'merge');
    await page.mouse.move(-5, 80);
    await point(row('c'));
    await page.mouse.up();
    assert.equal((await calls()).length, 2, 're-entering cannot resume a cancelled gesture');

    await begin();
    await preview(row('c'), 'merge');
    await page.evaluate(() => { window.personal = false; });
    await page.mouse.up();
    assert.equal((await calls()).length, 2, 'scope changes invalidate a preview');
    await begin();
    await preview(row('b'), null);
    await page.mouse.up();
    assert.equal((await calls()).length, 2, 'an unavailable chat never falls back to sorting');
    await begin('sort');
    await preview(row('b'), 'after');
    await page.mouse.up();
    assert.deepEqual((await calls()).at(-1), ['sort']);

    await begin('sort');
    const cardTarget = await row('b').boundingBox();
    await page.mouse.move(cardTarget.x + cardTarget.width - 8, cardTarget.y + cardTarget.height / 2);
    assert.deepEqual(await row('b').evaluate(node => ({
      position: node.dataset.botDropPosition,
      layout: node.dataset.botDropLayout,
      edge: node.dataset.botDropEdge
    })), {position:'after', layout:'grid', edge:'right'});
    assert.equal(await page.locator('#bot-list > .bot-list-group').getAttribute('data-bot-drop-layout-preview'), 'grid');
    assert.equal(await page.locator('.ob-bot-drag__ghost').getAttribute('data-layout'), 'card');
    assert.equal(await page.locator('.ob-bot-drag__ghost-label').innerText(), 'a');
    assert.match(await hint.innerText(), /卡片排列|card layout/);
    const callsBeforeCardDrop = (await calls()).length;
    await page.mouse.up();
    assert.equal((await calls()).length, callsBeforeCardDrop + 1, 'card preview writes only on release');
    assert.deepEqual((await calls()).at(-1), ['sort']);
    assert.equal(await page.evaluate(() => window.lastSortedOrg.groupLayouts['@ungrouped']), 'grid');

    await page.evaluate(() => { window.personal = true; });
    const tile = row('tile'), box = await tile.boundingBox();
    const callsBeforeNameDrag = (await calls()).length;
    await begin('sort');
    await page.mouse.move(box.x + box.width * 0.15, box.y + box.height / 2);
    assert.equal(await tile.getAttribute('data-bot-drop-position'), 'before', 'pin rails use the horizontal axis');
    await preview(room, null);
    await page.mouse.up();
    assert.equal((await calls()).length, callsBeforeNameDrag, 'name drags never add members to a room');
    await begin('sort', 'tile');
    await point(row('b').locator('.avatar'));
    await page.waitForTimeout(500);
    assert.equal(await row('b').getAttribute('data-bot-drop-position'), 'before', 'a name drag stays a sort over an avatar');
    await preview(row('b'), 'after', 0.55);
    await page.mouse.up();
    assert.deepEqual((await calls()).at(-1), ['sort']);
    await page.evaluate(() => { document.body.dataset.compact = 'true'; });
    await begin('chat', 'tile');
    await preview(row('c'), 'merge');
    await page.mouse.up();
    assert.deepEqual((await calls()).at(-1).slice(0,3), ['create','tile','c']);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await begin('chat', 'tile');
    await preview(row('c'), 'merge');
    await page.keyboard.press('Escape'); await page.mouse.up();
    await page.emulateMedia({reducedMotion: 'no-preference'});
    await page.evaluate(() => {
      document.querySelector('[data-compact]')?.removeAttribute('data-compact');
      const source = document.querySelector('[data-sidebar-chat-id]');
      source.dataset.sidebarRoomHome = 'home';
      source.innerHTML = '<button data-shortcut="room"><span class="sidebar-room-avatars" style="display:inline-block;width:36px;height:36px">A</span><span>First room</span></button>';
      const target = source.cloneNode(true);
      target.dataset.sidebarChatId = 'second';
      source.after(target);
    });
    const first = page.locator('[data-sidebar-chat-id="room"]');
    const second = page.locator('[data-sidebar-chat-id="second"]');
    const before = (await calls()).length;
    await point(first.locator('.sidebar-room-avatars'));
    await page.mouse.down();
    await preview(second, 'merge-rooms');
    assert.equal((await calls()).length, before);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.equal((await calls()).length, before);
    await point(first.locator('.sidebar-room-avatars'));
    await page.mouse.down();
    await preview(second, 'merge-rooms');
    await page.mouse.up();
    assert.deepEqual((await calls()).at(-1).slice(0, 3), ['merge-rooms','room','second']);
    await point(first.getByText('First room'));
    await page.mouse.down();
    await preview(second, null);
    await point(row('b'));
    assert.equal(await list.locator('[data-sidebar-sort-zone="group"]').getAttribute('data-bot-drop-position'), 'inside');
    assert.equal(await page.locator('.ob-bot-drag__tether').isVisible(), false);
    await page.mouse.up();
    assert.deepEqual((await calls()).at(-1), ['move-room','room','']);
    await page.evaluate(() => OpenBotSidebarRoomMerge.openPicker('room', document.querySelector('[data-shortcut="room"]')));
    const picker = page.locator('#sidebar-room-merge-picker');
    await picker.getByRole('button', {name:'second'}).press('Enter');
    await picker.waitFor({state:'detached'});
    assert.deepEqual((await calls()).at(-1).slice(0, 3), ['merge-rooms','room','second']);
    assert.deepEqual(errors, []);
    console.log('PASS avatar and name origins, immediate preview, card-layout drop persistence, cancellation, scope and capability revalidation, pin and compact sources, stable intent across boundaries');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
