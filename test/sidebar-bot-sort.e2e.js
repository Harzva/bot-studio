'use strict';

const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');
const { more } = require('./ui-helpers');

const key = 'openbot.sidebar.organization.v1';
const initialLayout = {
  pins: ['main'], groups: [
    { id: 'build', name: 'Build', botIds: ['worker', 'spare'] },
    { id: 'team', name: 'Team', botIds: ['editor'], pinned: true },
    { id: 'vacant', name: 'Vacant', botIds: [], collapsed: true }
  ], hiddenGroups: []
};
const botNames = { main: 'Main', a: 'Find A', b: 'Find B', outside: 'Sentinel', c: 'Find C',
  worker: 'Worker', spare: 'Spare', editor: 'Editor', quiet: 'Hidden' };

async function scenario(browser) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 880 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36 Electron/39.0.0' });
  page.setDefaultTimeout(4500);
  const errors = [];
  await page.route(/^https?:/i, route => route.abort());
  await page.addInitScript(({ names, key, layout }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(layout));
    const attach = bridge => {
      window.testGuestJoins = [];
      window.testCompanionRequests = [];
      bridge.temporaryBotEnter = async () => ({ token: 'test' });
      bridge.temporaryBotLeave = async () => ({ ok: true });
      bridge.temporaryBotJoin = async payload => { window.testGuestJoins.push(payload); return { ok: true }; };
      const companionKey = 'sidebar-companion-test';
      const readCompanion = () => {
        try {
          const saved = JSON.parse(localStorage.getItem(companionKey) || 'null');
          if (saved && typeof saved === 'object' && Array.isArray(saved.pinnedBots)) return saved;
        } catch (_) {}
        return { enabled: true, pinnedBots: [{ botId: 'outside', avatar: 'orbit' }] };
      };
      const companionStatus = companion => ({
        enabled: companion.enabled === true,
        available: true,
        ...(companion.pinnedBots[0] ? { botId: companion.pinnedBots[0].botId, botAvatar: companion.pinnedBots[0].avatar || null } : {}),
        pinnedBotIds: companion.pinnedBots.map(entry => entry.botId),
        pinnedBots: companion.pinnedBots
      });
      bridge.desktopCompanionStatus = async () => companionStatus(readCompanion());
      bridge.setDesktopCompanion = async (enabled, options) => {
        window.testCompanionRequests.push({ enabled, options: structuredClone(options || null) });
        const companion = readCompanion();
        companion.enabled = !!enabled;
        if (options && Array.isArray(options.pinnedBots)) {
          companion.pinnedBots = options.pinnedBots.map(entry => ({ ...entry }));
        } else if (options && options.action === 'pin') {
          const avatar = options.avatar || null;
          companion.pinnedBots = companion.pinnedBots.filter(entry => !(entry.botId === options.botId && (entry.avatar || null) === avatar));
          companion.pinnedBots.push({ botId: options.botId, ...(avatar ? { avatar } : {}) });
        } else if (options && options.action === 'unpin') {
          companion.pinnedBots = companion.pinnedBots.filter(entry => entry.botId !== options.botId);
        }
        localStorage.setItem(companionKey, JSON.stringify(companion));
        return companionStatus(companion);
      };
      const originalLoad = bridge.loadState;
      let initialized = false;
      bridge.loadState = async () => {
        const state = await originalLoad();
        if (!initialized) {
          const template = state.bots[0];
          if (localStorage.getItem('sort-test-deep-list')) {
            for (let i = 0; i < 30; i++) names['long-' + i] = 'List member ' + i;
          }
          state.bots = Object.entries(names).map(([id, name]) => ({ ...structuredClone(template), id, name }));
          Object.assign(state, { activeId: 'main', primaryBotId: 'main', hiddenBotIds: ['quiet'] });
          initialized = true;
        }
        return state;
      };
      const spaces = [{ id: 'limited', name: 'Limited', leaderBotId: 'a', memberBotIds: ['a', 'c', 'worker'] }];
      bridge.orgWorkspaceState = async () => {
        const s = await bridge.loadState();
        return { ok: true, revision: 1, bots: s.bots, spaces, primaryBotId: 'main',
          organization: { spaces, botIds: s.bots.map(b => b.id), primaryBotId: 'main' } };
      };
      return bridge;
    };
    let bridge = window.grokbot;
    if (bridge) attach(bridge);
    Object.defineProperty(window, 'grokbot', { configurable: true, get: () => bridge, set: next => { bridge = attach(next); } });
  }, { names: botNames, key, layout: initialLayout });
  await seed(page, { language: 'en', errors });

  const list = page.locator('#bot-list');
  const row = id => list.locator('.bot-item[data-id="' + id + '"]');
  const group = id => list.locator('[data-sidebar-sort-zone="group"][data-group-id="' + id + '"]');
  const pins = list.locator('#sidebar-pinned-bots');
  const ids = loc => loc.locator('.bot-item').evaluateAll(nodes => nodes.map(n => n.dataset.id));
  const saved = () => page.evaluate(k => JSON.parse(localStorage.getItem(k)), key);

  async function begin(id) {
    await row(id).scrollIntoViewIfNeeded();
    const name = await row(id).locator('.bot-name-text').boundingBox();
    const fallback = name ? null : await row(id).boundingBox();
    assert(name || fallback, 'the source Bot has a visible drag surface');
    const x = name ? name.x + name.width / 2 : fallback.x + 2;
    const y = name ? name.y + name.height / 2 : fallback.y + fallback.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 9, y, { steps: 3 });
    await list.locator('[data-sidebar-sort-zone]').first().waitFor({state: 'attached'});
    assert.equal(await list.getAttribute('data-sidebar-drag-intent'), 'sort', 'the visible name starts sorting for ' + id);
  }

  async function hoverTarget(target, position = 'inside', horizontal = false) {
    const box = await target.boundingBox();
    assert(box, 'the active drop target is visible');
    const frac = position === 'before' ? 0.20 : position === 'after' ? 0.80 : 0.5;
    await page.mouse.move(box.x + box.width * (horizontal ? frac : 0.5), box.y + box.height * (horizontal ? 0.5 : frac), {steps: 8});
  }

  async function move(id, target, position = 'inside', horizontal = false) {
    await begin(id);
    await hoverTarget(target, position, horizontal);
    assert.equal(await list.locator('[data-bot-drop-position="' + position + '"]').count(), 1, 'the real hit target and insertion edge match');
    await page.mouse.up();
    assert.equal(await list.getAttribute('data-sidebar-dragging'), null);
  }

  try {
    await row('main').waitFor();
    assert.deepEqual(await ids(group('')), ['a', 'b', 'outside', 'c']);
    await move('c', row('a'), 'before');
    assert.deepEqual(await ids(group('')), ['c', 'a', 'b', 'outside']);
    await move('spare', row('worker'), 'before');
    assert.deepEqual(await ids(group('build')), ['spare', 'worker']);
    await move('worker', row('editor'), 'after');
    assert.deepEqual(await ids(group('team')), ['editor', 'worker']);
    assert.deepEqual(await ids(group('build')), ['spare']);
    await move('spare', group('vacant').locator('.bot-group-heading-row'));
    assert.equal(await row('spare').count(), 0, 'collapsed destination stays collapsed');
    await group('vacant').locator('[data-collapse-sidebar-group]').click();
    assert.deepEqual(await ids(group('vacant')), ['spare']);
    await move('spare', row('b'), 'after');
    assert.deepEqual(await ids(group('')), ['c', 'a', 'b', 'spare', 'outside']);

    await move('editor', row('main'), 'before', true);
    assert.deepEqual(await ids(pins), ['editor', 'main']);
    assert.deepEqual((await saved()).groups.find(g => g.id === 'team').botIds, ['editor', 'worker'], 'pinning preserves the underlying group');
    await move('main', row('editor'), 'before', true);
    assert.deepEqual(await ids(pins), ['main', 'editor']);
    await move('editor', row('worker'), 'after');
    assert.deepEqual(await ids(group('team')), ['worker', 'editor']);
    assert.equal((await saved()).groups.find(g => g.id === 'team').pinned, true);
    assert.equal((await saved()).pins.includes('editor'), false);
    await move('main', row('spare'), 'after');
    assert.equal(await pins.count(), 0);
    await move('main', list.locator('[data-sidebar-empty-drop][data-sidebar-sort-zone="pins"]'));
    assert.deepEqual(await ids(pins), ['main']);

    assert.equal(await list.locator('.bot-item.active').getAttribute('data-id'), 'main', 'dragging never switches conversations');
    const beforeFilter = await saved();
    await page.locator('#btn-search-bots').click();
    await page.locator('#sidebar-bot-search').fill('Find');
    assert.deepEqual(await ids(group('')), ['c', 'a', 'b']);
    await move('b', row('c'), 'before');
    assert.deepEqual(await ids(group('')), ['b', 'c', 'a']);
    const scoped = await saved();
    assert.deepEqual(scoped.order.filter(id => !['a','b','c'].includes(id)), beforeFilter.order.filter(id => !['a','b','c'].includes(id)));
    assert.equal(scoped.order.indexOf('outside'), beforeFilter.order.indexOf('outside'));
    await page.locator('#sidebar-bot-search').press('Escape');
    await page.reload();
    await row('a').waitFor();
    assert.deepEqual(await saved(), scoped);
    assert.deepEqual(await ids(group('team')), ['worker', 'editor']);
    assert.equal(await row('quiet').count(), 0);
    assert.deepEqual(await ids(group('')), ['b', 'c', 'a', 'spare', 'outside']);

    // Hold an ordinary renderer refresh until the pointer is released. A change
    // to the search projection must instead invalidate that same gesture.
    await begin('a');
    await page.locator('#sidebar-bot-search').dispatchEvent('input');
    assert.equal(await list.getAttribute('data-sidebar-dragging'), 'true', 'background rendering preserves the active pointer');
    await page.evaluate(() => {
      const bar = document.querySelector('#sidebar-bot-searchbar');
      bar.hidden = false;
      const search = document.querySelector('#sidebar-bot-search');
      search.value = 'Worker';
      search.dispatchEvent(new Event('input', {bubbles:true}));
    });
    assert.equal(await row('a').count(), 0);
    await hoverTarget(row('worker'), 'after');
    await page.mouse.up();
    assert.deepEqual(await saved(), scoped);
    await page.locator('#sidebar-bot-search').press('Escape');

    await begin('a');
    await hoverTarget(row('c'), 'before');
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.deepEqual(await saved(), scoped);
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.setData('text/plain', 'outside');
      const target = document.querySelector('[data-group-id="team"]');
      for (const type of ['dragover', 'drop']) target.dispatchEvent(new DragEvent(type, { bubbles: true, dataTransfer: data }));
    });
    assert.deepEqual(await saved(), scoped, 'an external data-transfer payload cannot rearrange Bots');
    await more(page, '#btn-space-mode');
    await page.locator('#space-mode-menu [data-space-mode-select="limited"]').click();
    await page.waitForFunction(() => !document.querySelector('#bot-list [data-id="outside"]'));
    assert.deepEqual((await ids(list)).sort(), ['a', 'c', 'worker']);
    await move('a', row('c'), 'before');
    const spaceLayout = await saved();
    assert.equal(spaceLayout.order.indexOf('b'), scoped.order.indexOf('b'));
    assert.equal(spaceLayout.order.indexOf('outside'), scoped.order.indexOf('outside'));
    await move('a', row('worker'), 'after');
    await move('c', row('worker'), 'before');
    const empty = list.locator('[data-sidebar-empty-drop][data-group-id=""]');
    await move('worker', empty);
    assert.deepEqual(await ids(group('')), ['worker']);
    assert.deepEqual((await ids(list)).sort(), ['a', 'c', 'worker']);
    assert.deepEqual(await page.evaluate(() => window.testGuestJoins), []);

    await page.evaluate(() => localStorage.setItem('sort-test-deep-list', '1'));
    await page.reload();
    await row('long-29').waitFor({state:'attached'});
    await begin('long-0');
    const bounds = await list.boundingBox();
    const beforeScroll = await list.evaluate(node => node.scrollTop);
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height - 3, {steps: 12});
    await page.waitForFunction(top => document.querySelector('#bot-list').scrollTop > top + 150, beforeScroll);
    await page.waitForFunction(() => {
      const row = document.querySelector('#bot-list [data-id="long-29"]').getBoundingClientRect();
      const list = document.querySelector('#bot-list').getBoundingClientRect();
      return row.bottom <= list.bottom && row.bottom >= list.top;
    }, null, {timeout:6000});
    await hoverTarget(row('long-29'), 'after');
    await page.mouse.up();
    assert.deepEqual((await ids(group(''))).slice(-2), ['long-29','long-0']);
    const railLayout = structuredClone(initialLayout);
    const buildGroup = railLayout.groups.find(g => g.id === 'build');
    buildGroup.botIds.push('outside');
    buildGroup.pins = ['worker', 'spare'];
    await page.evaluate(({key, railLayout}) => {
      localStorage.removeItem('sort-test-deep-list');
      localStorage.setItem(key, JSON.stringify(railLayout));
    }, {key, railLayout});
    await page.reload();
    const rail = group('build').locator('[data-sidebar-pin-rail]');
    await rail.waitFor();
    assert.deepEqual(await ids(rail), ['worker','spare']);
    await move('spare', row('worker'), 'before', true);
    assert.deepEqual(await ids(rail), ['spare','worker']);
    assert.deepEqual((await saved()).pins, ['main'], 'group pin sorting leaves global pins in place');
    await move('outside', row('worker'), 'after', true);
    assert.deepEqual(await ids(rail), ['spare','worker','outside']);
    await move('worker', row('editor'), 'before');
    assert.deepEqual(await ids(rail), ['spare','outside']);
    assert.deepEqual(await ids(group('team')), ['worker','editor']);
    assert.equal((await saved()).groups.find(g => g.id === 'build').pins.includes('worker'), false);
    await page.reload();
    await rail.waitFor();
    assert.deepEqual(await ids(rail), ['spare','outside'], 'group tile order persists through reload');

    // Group cards are a local layout choice. List stays the default; the header
    // action or a right-edge drop promotes exactly one group and persists it.
    const cardLayout = { pins: ['main'], groups: [
      { id: 'build', name: 'Build', botIds: ['worker', 'spare'] },
      { id: 'team', name: 'Team', botIds: ['editor'] },
      { id: 'empty', name: 'Empty', botIds: [] }
    ], hiddenGroups: [] };
    const setOrg = async layout => page.evaluate(({ key, layout }) => {
      localStorage.removeItem('sort-test-deep-list');
      localStorage.setItem(key, JSON.stringify(layout));
    }, { key, layout });
    const setSidebarWidth = async width => page.evaluate(value => {
      if (value === null) localStorage.removeItem('openbot.sidebar.width.v1');
      else localStorage.setItem('openbot.sidebar.width.v1', String(value));
    }, width);
    const columns = async id => group(id).evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').filter(Boolean).length);
    await setOrg(cardLayout);
    await setSidebarWidth(null);
    await page.reload();
    await group('build').waitFor();
    assert.equal(await group('build').getAttribute('data-group-layout'), 'list', 'existing groups keep the list default');
    const layoutToggle = group('build').locator('[data-toggle-sidebar-group-layout]');
    await layoutToggle.click();
    assert.equal(await group('build').getAttribute('data-group-layout'), 'grid');
    assert.equal((await saved()).groupLayouts.build, 'grid');
    assert.equal(await layoutToggle.evaluate(node => node === document.activeElement && node.dataset.currentLayout === 'grid'), true);
    assert.equal(await columns('build'), 2, 'default width uses two card columns');
    await page.reload();
    await group('build').waitFor();
    assert.equal(await group('build').getAttribute('data-group-layout'), 'grid', 'header choice survives reload');
    await setSidebarWidth(320);
    await page.reload();
    await group('build').waitFor();
    assert.equal(await columns('build'), 3, 'wide sidebar uses three card columns');
    await setSidebarWidth(113);
    await page.reload();
    await group('build').waitFor();
    assert.equal(await columns('build'), 1, 'narrow but expanded sidebar uses one card column');
    assert.equal(await group('build').locator('.bot-group-heading-row').isHidden(), true, 'single-column mode omits the group heading');
    assert.equal(await row('worker').locator('.meta').isHidden(), true, 'single-column mode shows avatars without Bot metadata');
    assert.equal(await row('worker').locator('.bot-avatar-stack').isVisible(), true, 'the Bot avatar remains visible');
    const mainAvatar = await row('main').locator('.bot-avatar-stack').boundingBox();
    const workerAvatar = await row('worker').locator('.bot-avatar-stack').boundingBox();
    const editorAvatar = await row('editor').locator('.bot-avatar-stack').boundingBox();
    assert(Math.abs((mainAvatar.x + mainAvatar.width / 2) - (workerAvatar.x + workerAvatar.width / 2)) <= 1, 'pinned and grouped Bot avatars share one horizontal axis');
    assert(Math.abs((workerAvatar.x + workerAvatar.width / 2) - (editorAvatar.x + editorAvatar.width / 2)) <= 1, 'grid and list groups share one avatar axis');
    if (process.env.OPENBOT_SIDEBAR_EVIDENCE) {
      await page.screenshot({ path: process.env.OPENBOT_SIDEBAR_EVIDENCE, clip: await page.locator('#sidebar').boundingBox() });
    }
    await page.mouse.move(workerAvatar.x + workerAvatar.width / 2, workerAvatar.y + workerAvatar.height / 2);
    await page.mouse.down();
    await page.mouse.move(workerAvatar.x + workerAvatar.width / 2 + 9, workerAvatar.y + workerAvatar.height / 2, { steps: 3 });
    assert.equal(await list.getAttribute('data-sidebar-drag-intent'), 'sort', 'an avatar-only row starts sorting from the avatar itself');
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.equal(await group('build').locator('[data-pin-sidebar-group-companions]').isHidden(), true, 'the hidden group heading takes its pet action with it');
    assert.equal(await group('empty').locator('[data-pin-sidebar-group-companions]').count(), 0, 'empty groups do not render a pet action');
    await begin('outside');
    const narrowRow = await row('worker').boundingBox();
    await page.mouse.move(narrowRow.x + narrowRow.width - 8, narrowRow.y + narrowRow.height / 2, { steps: 8 });
    assert.equal(await group('build').getAttribute('data-bot-drop-layout-preview'), null, 'narrow rows keep ordinary insertion');
    assert.equal(await page.locator('.ob-bot-drag__ghost').getAttribute('data-layout'), null);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await setSidebarWidth(null);
    await page.reload();
    await group('build').waitFor();
    await group('build').locator('[data-toggle-sidebar-group-layout]').click();
    assert.equal(await group('build').getAttribute('data-group-layout'), 'list');

    await begin('outside');
    const listRow = await row('worker').boundingBox();
    await page.mouse.move(listRow.x + listRow.width - 10, listRow.y + listRow.height / 2, { steps: 8 });
    assert.equal(await group('build').getAttribute('data-bot-drop-layout-preview'), 'grid');
    assert.equal(await row('worker').getAttribute('data-bot-drop-layout'), 'grid');
    assert.equal(await row('worker').getAttribute('data-bot-drop-edge'), 'right');
    assert.equal(await page.locator('.ob-bot-drag__ghost').getAttribute('data-layout'), 'card');
    assert.match(await page.locator('.ob-bot-drag__hint').innerText(), /card layout/i);
    assert.equal((await saved()).groupLayouts?.build || 'list', 'list', 'preview alone never writes the layout');
    await page.mouse.up();
    assert.equal(await group('build').getAttribute('data-group-layout'), 'grid');
    assert.equal((await saved()).groupLayouts.build, 'grid');
    assert.deepEqual(await ids(group('build')), ['worker', 'outside', 'spare']);
    await page.reload();
    await group('build').waitFor();
    assert.equal(await group('build').getAttribute('data-group-layout'), 'grid', 'drop choice survives reload');
    assert.deepEqual(await ids(group('build')), ['worker', 'outside', 'spare'], 'dropped order survives reload');
    await begin('spare');
    await hoverTarget(row('worker'), 'before', true);
    assert.equal(await group('build').getAttribute('data-bot-drop-layout-preview'), null, 'ordinary card insertion does not show a card slot');
    assert.equal(await page.locator('.ob-bot-drag__ghost').getAttribute('data-layout'), null);
    await page.mouse.up();
    assert.deepEqual(await ids(group('build')), ['spare', 'worker', 'outside']);
    await page.locator('#btn-toggle-sidebar').click();
    assert.equal(await page.locator('#sidebar').getAttribute('data-compact'), 'true');
    assert.equal(await group('build').locator('[data-toggle-sidebar-group-layout]').isHidden(), true, 'compact rail hides the card toggle');
    assert.equal(await group('build').evaluate(node => getComputedStyle(node).display), 'flex', 'compact rail keeps a single icon column');
    await page.locator('#btn-toggle-sidebar').click();
    assert.equal(await page.locator('#sidebar').getAttribute('data-compact'), 'false');

    // Whole-group pet pinning is one atomic companion update. It includes
    // every visible group member, preserves unrelated pets and unpins only
    // that group on the second press.
    await page.evaluate(() => localStorage.setItem('sidebar-companion-test', JSON.stringify({enabled:true,
      pinnedBots:[{botId:'editor',avatar:'orbit'}]})));
    await page.reload();
    const companionButton = group('build').locator('[data-pin-sidebar-group-companions]');
    await companionButton.waitFor();
    assert.equal(await companionButton.getAttribute('data-group-companion-count'), '3');
    assert.equal(await companionButton.getAttribute('aria-pressed'), 'false');
    assert.match(await companionButton.getAttribute('aria-label'), /Pin “Build” · 3 pets to the desktop/);
    assert.match(await companionButton.getAttribute('title'), /Pin “Build” · 3 pets to the desktop/);
    await companionButton.click();
    await page.waitForFunction(() => document.querySelector('[data-group-id="build"] [data-pin-sidebar-group-companions]')?.getAttribute('aria-pressed') === 'true');
    let companionRequests = await page.evaluate(() => window.testCompanionRequests);
    assert.equal(companionRequests.length, 1, 'one group action sends one companion request');
    assert.equal(companionRequests[0].enabled, true);
    assert.equal(Object.hasOwn(companionRequests[0].options, 'action'), false, 'batch pinning never uses the single-Bot action');
    assert.deepEqual(companionRequests[0].options.pinnedBots.map(entry => entry.botId), ['editor', 'worker', 'spare', 'outside']);
    assert.equal(companionRequests[0].options.singleOnly, false);
    await page.reload();
    await group('build').locator('[data-pin-sidebar-group-companions]').waitFor();
    await page.waitForFunction(() => document.querySelector('[data-group-id="build"] [data-pin-sidebar-group-companions]')?.getAttribute('aria-pressed') === 'true');
    assert.equal(await page.evaluate(() => window.testCompanionRequests.length), 0, 'a reload restores the persisted batch state');
    await companionButton.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('[data-group-id="build"] [data-pin-sidebar-group-companions]')?.getAttribute('aria-pressed') === 'false');
    await page.waitForFunction(() => document.activeElement?.dataset.pinSidebarGroupCompanions === 'build');
    companionRequests = await page.evaluate(() => window.testCompanionRequests);
    assert.deepEqual(companionRequests[0].options.pinnedBots.map(entry => entry.botId), ['editor'], 'unpin removes only the group pets and keeps another group');
    assert.equal(companionRequests[0].enabled, true);

    await page.locator('#btn-search-bots').click();
    await page.locator('#sidebar-bot-search').fill('Spare');
    await page.waitForFunction(() => document.querySelector('[data-group-id="build"] [data-pin-sidebar-group-companions]')?.getAttribute('data-group-companion-count') === '3');
    await group('build').locator('[data-pin-sidebar-group-companions]').click();
    await page.waitForFunction(() => document.querySelector('[data-group-id="build"] [data-pin-sidebar-group-companions]')?.getAttribute('aria-pressed') === 'true');
    companionRequests = await page.evaluate(() => window.testCompanionRequests);
    assert.deepEqual(companionRequests.at(-1).options.pinnedBots.map(entry => entry.botId), ['editor', 'worker', 'spare', 'outside'], 'search filters the rows, not the whole-group action');
    await page.locator('#sidebar-bot-search').press('Escape');
    await more(page, '#btn-space-mode');
    await page.locator('#space-mode-menu [data-space-mode-select="limited"]').click();
    await page.waitForFunction(() => document.querySelector('[data-group-id="build"] [data-pin-sidebar-group-companions]')?.getAttribute('data-group-companion-count') === '1');
    await group('build').locator('[data-pin-sidebar-group-companions]').press('Space');
    await page.waitForFunction(() => document.querySelector('[data-group-id="build"] [data-pin-sidebar-group-companions]')?.getAttribute('aria-pressed') === 'false');
    await page.waitForFunction(() => document.activeElement?.dataset.pinSidebarGroupCompanions === 'build');
    companionRequests = await page.evaluate(() => window.testCompanionRequests);
    assert.deepEqual(companionRequests.at(-1).options.pinnedBots.map(entry => entry.botId), ['editor', 'spare', 'outside'], 'Space mode only changes its visible member');

    const setCompanion = async count => page.evaluate(({count}) => {
      localStorage.setItem('sidebar-companion-test', JSON.stringify({enabled:true,
        pinnedBots:Array.from({length:count}, (_, index) => ({botId:'fixture-pet-'+index,avatar:'orbit'}))}));
    }, {count});
    await setCompanion(31);
    await page.reload();
    await more(page, '#btn-space-mode');
    await page.locator('#space-mode-menu [data-space-mode-all]').click();
    await group('build').locator('[data-pin-sidebar-group-companions]').waitFor();
    assert.equal(await page.evaluate(() => window.testCompanionRequests.length), 0);
    await group('build').locator('[data-pin-sidebar-group-companions]').click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('32'));
    assert.equal(await page.evaluate(() => window.testCompanionRequests.length), 0, 'an over-capacity group is rejected without a partial write');
    await setCompanion(29);
    await page.reload();
    await group('build').locator('[data-pin-sidebar-group-companions]').waitFor();
    await group('build').locator('[data-pin-sidebar-group-companions]').click();
    await page.waitForFunction(() => document.querySelector('[data-group-id="build"] [data-pin-sidebar-group-companions]')?.getAttribute('aria-pressed') === 'true');
    companionRequests = await page.evaluate(() => window.testCompanionRequests);
    assert.equal(companionRequests.length, 1);
    assert.equal(companionRequests[0].options.pinnedBots.length, 32, 'the exact 32-pet boundary is allowed');
    await page.locator('#btn-toggle-sidebar').click();
    assert.equal(await group('build').locator('[data-pin-sidebar-group-companions]').isHidden(), true, 'compact rail hides the group pet action');
    await page.locator('#btn-toggle-sidebar').click();
    assert.equal(await list.locator('.bot-list-group--ungrouped [data-pin-sidebar-group-companions]').count(), 0, 'ungrouped rows do not get a group action');
    assert.deepEqual(errors, []);
    console.log('PASS real pointer drag, groups, collapsed headers, empty lanes, pin tiles, filtered Space/search, Escape, foreign drop, reload, long-list edge scrolling, persisted card layouts and atomic group pet pinning');
  } finally { await page.close(); }
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true
  });
  try { await scenario(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
