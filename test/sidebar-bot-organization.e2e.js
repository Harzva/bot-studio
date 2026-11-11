'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');
const { more } = require('./ui-helpers');
const { Store } = require('../src/store');
const { createSidebarGroupSuggestions } = require('../src/sidebar-group-suggestions');

const root = path.resolve(__dirname, '..');
async function waitForFixture(promise, description) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out: ' + description)), 6000); });
    return await Promise.race([promise, timeout]);
  } finally { clearTimeout(timer); }
}

// Connect the real renderer to an isolated Store and production suggestion host.
// Only the model transport is simulated. The browser cannot reach the network.
function installStateBridge() {
  const attach = bridge => {
    bridge.loadState = () => window.__loadSidebarTestState();
    bridge.saveState = next => window.__saveSidebarTestState(next);
    bridge.suggestSidebarBotGroups = input => window.__suggestSidebarTestGroups(input);
    bridge.platformAccountAction = async () => window.__shortcutAccountFailure
      ? { ok: false } : { ok: true, status: { configured: false, connected: false } };
    const roomListeners = [];
    window.__sidebarRooms = [
      { id: 'room-a', title: 'Design', kind: 'group-chat' },
      { id: 'room-b', title: 'Design', kind: 'group-chat' }
    ];
    window.__notifySidebarRooms = () => roomListeners.forEach(listener => listener());
    bridge.onMeetingsChanged = listener => { roomListeners.push(listener); return () => {}; };
    bridge.meetingState = async () => ({ ok: true, groupChats: window.__sidebarRooms,
      meetings: [{ id: 'meeting-a', title: 'Private meeting' }], bots: [] });
    const spaceListeners = [];
    window.__notifySidebarSpaces = () => spaceListeners.forEach(listener => listener());
    bridge.onOrgWorkspaceChanged = listener => { spaceListeners.push(listener); return () => {}; };
    bridge.orgWorkspaceState = async () => {
      const state = await window.__loadSidebarTestState();
      const visibleSpaces = await window.__sidebarTestSpaces();
      const spaces = [...visibleSpaces, { id: 'retired', name: 'Retired', archivedAt: '2026-09-01', leaderBotId: 'north', memberBotIds: ['north'] }]
        .filter(space => !window.__workspaceRevoked || space.id !== 'limited');
      return { ok: true, revision: 1, organizationRevision: 1, primaryBotId: 'main', bots: state.bots, spaces,
        organization: { primaryBotId: 'main', botIds: state.bots.map(bot => bot.id), spaces } };
    };
    return bridge;
  };
  let bridge = window.grokbot;
  if (bridge) attach(bridge);
  Object.defineProperty(window, 'grokbot', { configurable: true,
    get: () => bridge,
    set: next => { bridge = attach(next); }
  });
}

function legacyState() {
  const bots = [
    { id: 'main', name: 'Main desk' },
    { id: 'north', name: 'Twin', role: 'Field' },
    { id: 'south', name: 'Twin', role: 'Office' },
    { id: 'alone', name: 'Research' },
    { id: 'hidden', name: 'Hidden sentinel' }
  ].map(bot => ({ ...bot, avatar: 'peek', color: '#2878f2', model: 'grok-4',
    files: [], skills: [], channels: {}, messages: [], memory: { profile: '', journal: [] } }));
  return { version: 4, activeId: 'main', primaryBotId: 'main', bots, hiddenBotIds: ['hidden'],
    view: 'chat', shared: { files: [], skills: [] } };
}

async function scenario(browser, profile) {
  fs.mkdirSync(profile, { mode: 0o700 });
  const store = new Store(profile);
  // Write the on-disk shape predating pin and group preferences.
  fs.writeFileSync(store.file, JSON.stringify(legacyState()));
  const page = await browser.newPage();
  page.setDefaultTimeout(4500);
  const errors = [], requests = [];
  await page.route(/^https?:/i, route => {
    requests.push(route.request().url());
    return route.abort();
  });
  const spaces = [{ id: 'limited', name: 'Limited scope', leaderBotId: 'north', memberBotIds: ['north', 'hidden'] }];
  const suggestions = [], modelCalls = [];
  let changedRole = false, revoked = false, revokeSpaceMembership = false, failTransport = false;
  let afterAllSave, holdSpaceSave;
  const suggestionHost = createSidebarGroupSuggestions({
    getState() {
      const current = store.load();
      if (changedRole) current.bots.find(bot => bot.id === 'north').role = 'Changed after review';
      if (revoked) current.hiddenBotIds = [...current.hiddenBotIds, 'north'];
      return current;
    },
    getOrganization: () => ({ revision: 1, spaces: revokeSpaceMembership ?
      spaces.map(space => ({ ...space, memberBotIds: space.memberBotIds.filter(id => id !== 'north') })) : spaces }),
    assertOpen() {},
    getApi(bot) {
      assert.equal(bot.id, 'main');
      return { apiKey: 'isolated-fixture', model: 'fixture', baseUrl: 'http://127.0.0.1:1' };
    },
    chatOnce: async request => {
      const roster = JSON.parse(request.messages.at(-1).content).bots;
      modelCalls.push(roster);
      if (failTransport) throw new Error('Synthetic transport failure');
      const groups = roster.length === 1 ? [{ name: 'Only this space', botIds: roster.map(bot => bot.id) }] :
        [{ name: 'Delivery crew', botIds: roster.filter(bot => bot.name === 'Main desk' || bot.role === 'Field').map(bot => bot.id) },
         { name: 'Operations', botIds: roster.filter(bot => bot.name !== 'Main desk' && bot.role !== 'Field').map(bot => bot.id) }];
      return { text: JSON.stringify({ groups }) };
    }
  });
  await page.exposeFunction('__sidebarTestSpaces', () => spaces);
  await page.exposeFunction('__suggestSidebarTestGroups', input => { suggestions.push(input); return suggestionHost.suggest(input); });
  await page.exposeFunction('__loadSidebarTestState', () => store.load());
  await page.exposeFunction('__saveSidebarTestState', async next => {
    if (next.botMode === 'space' && holdSpaceSave) {
      const held = holdSpaceSave;
      holdSpaceSave = null;
      held.started();
      await held.release;
    }
    const saved = store.save(next);
    if (next.botMode === 'all' && next.activeId === 'south' && saved.ok) afterAllSave?.();
    return saved;
  });
  await page.addInitScript(installStateBridge);
  await seed(page, { root, language: 'en', errors });

  const sidebar = page.locator('#sidebar');
  const rail = page.locator('#app-rail');
  const list = sidebar.locator('#bot-list');
  const pins = sidebar.locator('#sidebar-pinned-bots');
  const row = id => sidebar.locator('.bot-item[data-id="' + id + '"]');
  const pinned = id => pins.locator('.sidebar-pinned-bot[data-id="' + id + '"]');
  const groups = list.locator('.bot-list-group[data-group-id]');
  const groupNamed = name => groups.filter({ has: page.getByRole('heading', { name, exact: true }) });
  const editor = page.locator('#sidebar-bot-group-editor');
  const choice = editor.locator('#sidebar-group-choice');
  const nameInput = editor.locator('#sidebar-group-name');
  const suggestButton = rail.locator('#btn-sidebar-suggest');
  const preview = page.locator('#sidebar-group-preview');
  const previewApply = preview.locator('[data-sg-apply]');
  const previewStatus = preview.locator('[data-sg-status]');
  const filterButton = rail.locator('#btn-sidebar-filter');
  const filter = rail.locator('#sidebar-group-filter');
  const savedLayout = () => page.evaluate(() => JSON.parse(localStorage.getItem('openbot.sidebar.organization.v1')));
  const allVisibleIds = () => sidebar.locator('.bot-item:visible').evaluateAll(rows => rows.map(row => row.dataset.id));
  async function chooseAction(id, action) {
    const target = row(id);
    await target.hover();
    await target.locator('[data-ouw-bot-relations-menu-id]').click();
    const menu = target.getByRole('menu');
    assert.equal(await menu.locator('[data-ouw-bot-relations]').count(), 2, 'Both original Sessions and Files actions should remain');
    await menu.locator('[data-sidebar-action="' + action + '"]').click();
  }
  async function toggleHiddenView() {
    await page.locator('#app-rail #ob-sidebar-account-trigger').click();
    await page.locator('#ob-sidebar-account-menu #btn-hidden-bots').click();
  }
  async function setPinned(id, desired) {
    if (await pinned(id).count() !== Number(desired)) await chooseAction(id, 'pin');
    await pinned(id).waitFor({ state: desired ? 'visible' : 'detached' });
    assert.equal(await row(id).count(), 1, 'Each Bot has one sidebar representation');
  }
  async function groupBot(id, value, name) {
    await chooseAction(id, 'group');
    await editor.waitFor({ state: 'visible' });
    await choice.selectOption(value);
    if (value === 'new') await nameInput.fill(name);
    await editor.locator('form [type=submit]').click();
    await editor.waitFor({ state: 'hidden' });
  }

  try {
    await row('main').waitFor();
    const room = id => list.locator('[data-shortcut="room"][data-record-id="' + id + '"]');
    const spaceLink = list.locator('[data-shortcut="space"][data-record-id="limited"]');
    await room('room-a').waitFor();
    assert.equal(await list.getByText('Private meeting').count(), 0);
    assert.equal(await list.locator(':scope > :first-child').getAttribute('id'), 'sidebar-pinned-bots');
    assert.equal(await list.locator('#sidebar-pinned-bots + #sidebar-chat-shortcuts').count(),1);
    await page.locator('#chat-input').fill('personal draft sentinel');
    await rail.locator('#btn-sidebar-create').click();
    await rail.locator('[data-sidebar-create="group-chat"]').click();
    await page.locator('#ob-group-chat-new-form').waitFor();
    await row('north').locator('.bot-select').click({position:{x:12,y:12}});
    await page.locator('#ob-group-chat-new-form').waitFor({ state: 'hidden' });
    await row('main').locator('.bot-select').focus();
    await row('main').locator('.bot-select').press('Enter');
    assert.equal(await page.locator('#chat-input').inputValue(), 'personal draft sentinel');
    await page.evaluate(() => {
      window.__shortcutOpens = [];
      window.OpenBotMeetings.open = options => window.__shortcutOpens.push([options.newGroupChat || false, options.meetingId || '', !!options.opener]);
    });
    await room('room-b').click();
    await rail.locator('#btn-sidebar-create').click();
    await rail.locator('[data-sidebar-create="group-chat"]').click();
    assert.deepEqual(await page.evaluate(() => window.__shortcutOpens), [[false, 'room-b', true], [true, '', true]]);
    const picker = page.locator('#sidebar-workspace-picker');
    async function pinWorkspace() {
      await rail.locator('#btn-sidebar-create').click();
      await rail.locator('[data-sidebar-create="workspace"]').click();
      await picker.locator('select').selectOption('limited');
      assert.equal(await picker.locator('option[value="retired"]').count(), 0);
      await picker.locator('[type=submit]').click();
      await spaceLink.waitFor();
    }
    // Drag the actual focused switcher option through Chromium's native HTML drag events.
    async function dragWorkspace() {
      await more(page, '#btn-space-mode');
      const source = page.locator('#space-mode-menu [data-space-mode-select="limited"]');
      await source.dragTo(list, { targetPosition: { x: 24, y: 22 } });
      await page.locator('#space-mode-menu').waitFor({ state: 'hidden' });
      await spaceLink.waitFor();
    }
    await dragWorkspace();
    await dragWorkspace();
    assert.equal(await spaceLink.count(), 1);
    if (process.env.OPENBOT_SIDEBAR_CHAT_EVIDENCE) {
      await page.screenshot({ path: path.join(process.env.OPENBOT_SIDEBAR_CHAT_EVIDENCE, 'source-sidebar-shortcuts.png') });
      await rail.locator('#btn-sidebar-create').click();
      await page.screenshot({ path: path.join(process.env.OPENBOT_SIDEBAR_CHAT_EVIDENCE, 'source-sidebar-menu.png') });
      await rail.locator('[data-sidebar-create="bot"]').press('Escape');
    }
    await page.evaluate(() => { window.__workspaceRevoked = true; window.__notifySidebarSpaces(); });
    await spaceLink.waitFor({ state: 'detached' });
    await page.evaluate(() => { window.__workspaceRevoked = false; window.__notifySidebarSpaces(); });
    await spaceLink.waitFor();
    await list.locator('[data-shortcut="remove"]').click({ force: true });
    await spaceLink.waitFor({ state: 'detached' });
    await pinWorkspace();
    const switchAccount = id => page.evaluate(id => document.dispatchEvent(new CustomEvent('openbot:platform-account-status', {
      detail: { configured: true, connected: !!id, account: id ? { id } : null }
    })), id);
    await page.evaluate(() => {
      window.__shortcutAccountFailure = true;
      document.dispatchEvent(new CustomEvent('openbot:platform-account-closed'));
    });
    await spaceLink.waitFor({ state: 'detached' });
    await room('room-a').click();
    assert.equal(await page.evaluate(() => window.__shortcutOpens.at(-1)[1]), 'room-a');
    await rail.locator('#btn-sidebar-create').click();
    await rail.locator('[data-sidebar-create="group-chat"]').click();
    assert.deepEqual(await page.evaluate(() => window.__shortcutOpens.at(-1)), [true, '', true]);
    await page.evaluate(() => {
      document.dispatchEvent(new CustomEvent('openbot:platform-account-status', { detail: {} }));
      window.__shortcutAccountFailure = false;
    });
    assert.equal(await spaceLink.count(), 0);
    await page.evaluate(() => {
      const original = window.grokbot.platformAccountAction;
      window.__restoreAccount = () => { window.grokbot.platformAccountAction = original; };
      window.grokbot.platformAccountAction = async () => ({ ok: true, status: {
        configured: true, connected: true, account: { id: 'externally-switched', provider: 'github', login: 'fixture' }
      } });
    });
    await switchAccount('');
    await spaceLink.waitFor();
    await spaceLink.click();
    await spaceLink.waitFor({ state: 'detached' });
    assert.equal(await page.locator('body').getAttribute('data-bot-mode'), 'all');
    await page.evaluate(() => window.__restoreAccount());
    await switchAccount('other-account');
    await spaceLink.waitFor({ state: 'detached' });
    await switchAccount('');
    await spaceLink.waitFor();
    await page.evaluate(() => { window.__sidebarRooms = window.__sidebarRooms.slice(1); window.__notifySidebarRooms(); });
    await room('room-a').waitFor({ state: 'detached' });
    await room('room-b').waitFor();
    assert.deepEqual((await allVisibleIds()).sort(), ['alone', 'main', 'north', 'south']);
    assert.equal(await row('hidden').count(), 0);
    assert.deepEqual(await pins.locator('.bot-item').evaluateAll(rows => rows.map(row => row.dataset.id)), ['main'],
      'A legacy profile should use its actual primary Bot as its only initial shortcut');
    await setPinned('main', false);
    await page.reload();
    await row('main').waitFor();
    assert.equal(await pins.locator('.bot-item').count(), 0, 'An explicitly emptied pin list must survive restart');

    // Two real, same-named Bot IDs. All navigation and changes go through
    // rendered buttons, including the action menu on a pinned shortcut.
    await setPinned('north', false);
    await setPinned('south', false);
    await setPinned('alone', false);
    await groupBot('north', 'new', 'Delivery crew');
    const deliveryGroup = groupNamed('Delivery crew');
    await deliveryGroup.locator('[data-id="north"]').waitFor();
    const deliveryId = await deliveryGroup.getAttribute('data-group-id');
    assert(deliveryId);
    await groupBot('south', deliveryId);
    assert.deepEqual(await deliveryGroup.locator('.bot-item').evaluateAll(rows => rows.map(row => row.dataset.id)), ['north', 'south']);

    await row('south').locator('.bot-select').click({position:{x:12,y:12}});
    await row('south').and(page.locator('.active')).waitFor();
    await setPinned('north', true);
    assert.equal(await deliveryGroup.locator('[data-id="north"]').count(), 0);
    await setPinned('alone', true);
    assert.deepEqual(await pins.locator('[data-id="north"], [data-id="alone"]').evaluateAll(rows => rows.map(row => row.dataset.id)), ['north', 'alone']);
    await pinned('north').locator('.bot-select').click({position:{x:12,y:12}});
    await pinned('north').and(page.locator('.active')).waitFor();
    await page.reload();
    await pinned('north').waitFor();
    await pinned('alone').waitFor();
    await deliveryGroup.locator('[data-id="south"]').waitFor();
    assert.equal(await row('north').count(), 1);
    await setPinned('north', false);
    await deliveryGroup.locator('[data-id="north"]').waitFor();
    await groupBot('north', '');
    assert.equal(await deliveryGroup.locator('[data-id="north"]').count(), 0);
    await row('north').waitFor();

    await rail.locator('#btn-search-bots').click();
    const search = sidebar.locator('#sidebar-bot-search');
    await search.fill('Twin');
    assert.deepEqual((await allVisibleIds()).sort(), ['north', 'south']);
    await search.fill('Hidden sentinel');
    assert.deepEqual(await allVisibleIds(), []);
    await search.press('Escape');
    await search.waitFor({ state: 'hidden' });
    assert.deepEqual((await allVisibleIds()).sort(), ['alone', 'main', 'north', 'south']);

    await rail.locator('#btn-sidebar-create').click();
    await rail.locator('[data-sidebar-create="group"]').click();
    await nameInput.fill('Empty workspace');
    await editor.locator('form [type=submit]').click();
    await groupNamed('Empty workspace').waitFor();
    assert.equal(await groupNamed('Empty workspace').locator('.bot-item').count(), 0);

    await rail.locator('#btn-sidebar-create').click();
    await rail.locator('[data-sidebar-create="bot"]').click();
    await page.locator('#modal-mask #m-name').waitFor();
    await page.locator('#m-cancel').click();
    await page.locator('#modal-mask').waitFor({ state: 'hidden' });
    await rail.locator('#btn-sidebar-create').waitFor();

    // All controls are exercised through the production sidebar. One hidden
    // group and folded members must never hide or duplicate an individual pin.
    await groupBot('north', 'new', 'Operations');
    const opsId = await groupNamed('Operations').getAttribute('data-group-id');
    const opsGroup = list.locator('[data-group-id="' + opsId + '"]');
    await opsGroup.locator('[data-edit-sidebar-group]').click();
    await page.getByRole('menuitem', {name:'Rename',exact:true}).click();
    await editor.getByRole('checkbox', { name: 'Pin group' }).check();
    await editor.getByRole('button', { name: 'Save' }).click();
    await editor.waitFor({ state: 'hidden' });
    assert.equal(await groups.first().getAttribute('data-group-id'), opsId);
    assert.equal(await opsGroup.locator('.bot-group-pin').count(), 1);
    const fold = opsGroup.getByRole('button', { name: /Operations/ }).first();
    await fold.focus();
    await fold.press('Enter');
    assert.equal(await fold.getAttribute('aria-expanded'), 'false');
    assert.equal(await opsGroup.locator('.bot-item').count(), 0);
    await setPinned('south', true);
    const showGroup = name => filter.getByRole('checkbox', { name, exact: true });
    await filterButton.click();
    await showGroup('Delivery crew').uncheck();
    for (const name of ['Empty workspace', 'Ungrouped']) {
      await showGroup(name).focus();
      await showGroup(name).press('Space');
      assert.equal(await showGroup(name).isChecked(), false);
    }
    assert.deepEqual(await allVisibleIds(), ['alone', 'south']);
    assert.equal(await groups.count(), 1);
    await showGroup('Delivery crew').focus();
    await showGroup('Delivery crew').press('Space');
    assert.equal(await groups.count(), 2);
    const tree = await list.ariaSnapshot();
    const firstPin = tree.indexOf('Pinned Bots');
    const groupHeading = tree.indexOf('Pinned group, Operations');
    assert.ok(firstPin >= 0 && groupHeading > firstPin, 'Accessibility order puts individual pins before pinned groups');
    assert.equal((tree.match(/button "Pinned group, Operations"/g) || []).length, 1);
    assert.equal(await pinned('south').count(), 1);
    assert.equal(await row('south').count(), 1);
    assert.equal(await deliveryGroup.locator('[data-id="south"]').count(), 0);
    await showGroup('Delivery crew').press('Escape');
    await filter.waitFor({ state: 'hidden' });
    assert.equal(await filterButton.evaluate(el => el === document.activeElement), true);
    await page.reload();
    await pinned('south').waitFor();
    assert.equal(await groups.count(), 2);
    assert.equal(await groups.first().getAttribute('data-group-id'), opsId);
    assert.equal(await fold.getAttribute('aria-expanded'), 'false');
    await filterButton.click();
    assert.equal(await showGroup('Operations').isChecked(), true);
    assert.equal(await showGroup('Delivery crew').isChecked(), true);
    assert.equal(await showGroup('Empty workspace').isChecked(), false);
    assert.equal(await showGroup('Ungrouped').isChecked(), false);
    await showGroup('Ungrouped').press('Escape');

    // Model calls use every authorized Bot irrespective of selected/folded groups;
    // renderer actions and backend validation are real, model answers are synthetic.
    const beforeSuggestions = await savedLayout();
    async function openSuggestions() {
      await suggestButton.click();
      await preview.waitFor({ state: 'visible' });
      await preview.locator('[data-sg-apply]:enabled, [data-sg-retry]:visible').first().waitFor();
      assert.equal(await previewApply.isEnabled(), true, await previewStatus.innerText());
      assert.match(await previewStatus.innerText(), /Main desk/);
    }
    await openSuggestions();
    assert.deepEqual(suggestions.at(-1).botIds, ['main', 'north', 'south', 'alone']);
    assert.deepEqual(modelCalls.at(-1).map(bot => bot.name), ['Main desk', 'Twin', 'Twin', 'Research']);
    assert.deepEqual(await preview.locator('[data-sg-list] h3').allTextContents(), ['Delivery crew', 'Operations']);
    assert.deepEqual(await preview.locator('[data-sg-list] li').allTextContents(), ['Main desk', 'Twin (north)', 'Twin (south)', 'Research']);
    await preview.getByRole('button', { name: 'Cancel' }).click();
    await preview.waitFor({ state: 'hidden' });
    assert.deepEqual(await savedLayout(), beforeSuggestions);
    assert.equal(suggestions.filter(request => request.validateOnly).length, 0);

    failTransport = true;
    await suggestButton.click();
    const retry = preview.locator('[data-sg-retry]');
    await retry.waitFor({ state: 'visible' });
    assert.equal(await previewApply.isEnabled(), false);
    assert.equal(await preview.locator('[data-sg-list] li').count(), 0);
    assert.deepEqual(await savedLayout(), beforeSuggestions);
    failTransport = false;
    await retry.click();
    await preview.locator('[data-sg-apply]:enabled').waitFor();
    changedRole = true;
    const modelCountBeforeCheck = modelCalls.length;
    await previewApply.click();
    await retry.waitFor({ state: 'visible' });
    assert.match(await previewStatus.innerText(), /changed/i);
    assert.equal(suggestions.at(-1).validateOnly, true);
    assert.equal(modelCalls.length, modelCountBeforeCheck, 'Confirmation verifies without a second model call');
    assert.deepEqual(await savedLayout(), beforeSuggestions);
    changedRole = false;
    await retry.click();
    await preview.locator('[data-sg-apply]:enabled').waitFor();
    revoked = true;
    const callsBeforeRevoke = modelCalls.length;
    await previewApply.click();
    await retry.waitFor({ state: 'visible' });
    assert.equal(modelCalls.length, callsBeforeRevoke);
    assert.equal(await preview.locator('[data-sg-list] li').count(), 0);
    assert.deepEqual(await savedLayout(), beforeSuggestions, 'a newly hidden Bot invalidates the entire confirmation');
    revoked = false;
    await retry.click();
    await preview.locator('[data-sg-apply]:enabled').waitFor();
    await previewApply.click();
    await preview.waitFor({ state: 'hidden' });
    const applied = await savedLayout();
    assert.equal(suggestions.at(-1).expectedBrainId, 'main');
    assert.deepEqual(applied.pins, beforeSuggestions.pins);
    assert.deepEqual(applied.hiddenGroups, beforeSuggestions.hiddenGroups);
    assert.deepEqual(applied.groups.find(g => g.id === opsId).botIds, ['south', 'alone']);
    assert.deepEqual(applied.groups.find(g => g.id === deliveryId).botIds, ['main', 'north']);
    assert.equal(applied.groups.find(g => g.id === opsId).collapsed, true);
    await page.reload();
    await pinned('south').waitFor();
    assert.deepEqual(await savedLayout(), applied);
    assert.deepEqual((await allVisibleIds()).sort(), ['alone', 'main', 'north', 'south']);
    assert.equal(await row('south').count(), 1);

    await toggleHiddenView();
    assert.deepEqual(await allVisibleIds(), ['hidden']);
    await toggleHiddenView();
    await pinned('south').waitFor();
    await more(page, '#btn-jarvis-toggle');
    await sidebar.waitFor({ state: 'hidden' });
    assert.deepEqual(await list.locator('.bot-item').evaluateAll(rows => rows.map(row => row.dataset.id)), ['main']);
    await more(page, '#btn-jarvis-toggle');
    await pinned('south').waitFor();
    await spaceLink.click();
    await spaceLink.waitFor({ state: 'detached' });
    assert.equal(await list.locator('[data-shortcut="room"]').count(), 0);
    assert.deepEqual(await allVisibleIds(), ['north'], 'Pinned nonmembers must not leak into a selected Space');
    // A queued write can finish after closing the dialog and moving to a
    // different scope. Release it only once the new scope is live.
    const limited = page.locator('#space-mode-menu [data-space-mode-select="limited"]');
    const leaveSpace = async () => { await more(page, '#btn-space-mode'); await page.locator('#space-mode-menu [data-space-mode-all]').click(); };
    await leaveSpace();
    let started, release;
    const began = new Promise(resolve => { started = resolve; });
    holdSpaceSave = { started, release: new Promise(resolve => { release = resolve; }) };
    await more(page, '#btn-space-mode');
    await limited.click();
    const requestsBeforeScopeChange = suggestions.length;
    await suggestButton.click();
    await waitForFixture(began, 'space save must start');
    await preview.locator('[data-sg-cancel]').click();
    await leaveSpace();
    assert.equal(await row('main').count(), 1);
    release();
    await openSuggestions();
    assert.equal(suggestions.length, requestsBeforeScopeChange + 1);
    assert.deepEqual(suggestions.at(-1).scope, { mode: 'all', spaceId: '' });
    await preview.locator('[data-sg-cancel]').click();
    await more(page, '#btn-space-mode');
    await limited.click();
    await openSuggestions();
    assert.deepEqual(suggestions.at(-1).botIds, ['north']);
    assert.deepEqual(await preview.locator('[data-sg-list] li').allTextContents(), ['Twin']);
    const layoutBeforeRevocation = await savedLayout(), inferenceBeforeRevocation = modelCalls.length;
    revokeSpaceMembership = true;
    await previewApply.click();
    await retry.waitFor({ state: 'visible' });
    assert.equal(modelCalls.length, inferenceBeforeRevocation);
    assert.equal(await preview.locator('[data-sg-list] li').count(), 0);
    assert.deepEqual(await savedLayout(), layoutBeforeRevocation, 'revoked Space membership must reject even without a bumped revision');
    revokeSpaceMembership = false;
    await retry.click();
    await preview.locator('[data-sg-apply]:enabled').waitFor();
    await previewApply.click();
    await preview.waitFor({ state: 'hidden' });
    const inSpace = await savedLayout();
    assert.deepEqual(inSpace.groups.find(g => g.id === deliveryId).botIds, ['main']);
    assert.deepEqual(inSpace.groups.find(g => g.id === opsId).botIds, ['south', 'alone']);
    assert.deepEqual(inSpace.groups.find(g => g.name === 'Only this space').botIds, ['north']);
    await toggleHiddenView();
    assert.equal(await suggestButton.isEnabled(), false);
    assert.deepEqual(await allVisibleIds(), ['hidden'], 'Hidden Space view contains only hidden members');
    await toggleHiddenView();
    assert.deepEqual(store.load().bots.map(bot => bot.id), ['main', 'north', 'south', 'alone', 'hidden']);
    assert.equal(store.load().primaryBotId, 'main');
    assert.deepEqual(store.load().hiddenBotIds, ['hidden']);
    const finalSave = new Promise(resolve => { afterAllSave = resolve; });
    await leaveSpace();
    await pinned('south').locator('.bot-select').click({position:{x:12,y:12}});
    await waitForFixture(finalSave, 'final all-scope selection must persist before exit');
    assert.equal(store.load().botMode, 'all');
    const sideEffects = await page.evaluate(() => {
      const f = window.__fixture;
      return [f.tasks.length, f.dispatches.length, f.approvals.length];
    });
    assert.deepEqual(sideEffects, [0, 0, 0]);
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, []);
    console.log('PASS full renderer: exact-ID individual and group pins, single/multiple group filters, collapse, reload, draft cancel, provider failure, stale validation, apply and isolated Space membership. Synthetic model transport, zero network requests.');
    return inSpace;
  } finally {
    await suggestionHost.close();
    await page.close();
  }
}

(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-sidebar-organization-'));
  const profile = path.join(work, 'owned-store');
  const browserProfile = path.join(work, 'chromium');
  const options = {
    executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
    viewport: { width: 1280, height: 860 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36 Electron/39.0.0'
  };
  let context;
  try {
    context = await chromium.launchPersistentContext(browserProfile, options);
    const expected = await scenario(context, profile);
    await context.close();
    context = await chromium.launchPersistentContext(browserProfile, options);
    const page = await context.newPage();
    const store = new Store(profile), errors = [];
    await page.route(/^https?:/i, route => route.abort());
    await page.exposeFunction('__loadSidebarTestState', () => store.load());
    await page.exposeFunction('__saveSidebarTestState', next => store.save(next));
    await page.exposeFunction('__sidebarTestSpaces', () => [{ id: 'limited', name: 'Limited scope', leaderBotId: 'north', memberBotIds: ['north', 'hidden'] }]);
    await page.addInitScript(installStateBridge);
    await seed(page, { root, language: 'en', errors });
    await page.locator('#bot-list .bot-item[data-id="north"]').waitFor();
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('openbot.sidebar.organization.v1'))), expected);
    assert.deepEqual(await page.locator('#bot-list .bot-item:visible').evaluateAll(rows => rows.map(el => el.dataset.id).sort()), ['alone', 'main', 'north', 'south']);
    assert.deepEqual(errors, []);
    console.log('PASS clean Chromium process restart: saved groups, filters, collapsed and pinned choices persisted in the isolated profile.');
  } finally {
    try { await context?.close(); }
    finally { fs.rmSync(work, { recursive: true, force: true }); }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
