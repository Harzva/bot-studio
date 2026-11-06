'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');
const { more } = require('./ui-helpers');
const { Store } = require('../src/store');

const root = path.resolve(__dirname, '..');

// Install only the state IPC port. The complete renderer starts normally,
// reads a legacy profile, handles real clicks and reloads the saved profile.
function installStateBridge() {
  const attach = bridge => {
    bridge.loadState = () => window.__loadSidebarTestState();
    bridge.saveState = next => window.__saveSidebarTestState(next);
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
      const spaces = [{ id: 'limited', name: 'Limited scope', leaderBotId: 'north', memberBotIds: ['north', 'hidden'] },
        { id: 'retired', name: 'Retired', archivedAt: '2026-09-01', leaderBotId: 'north', memberBotIds: ['north'] }].filter(space => !window.__workspaceRevoked || space.id !== 'limited');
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
  const store = new Store(profile);
  // Write the on-disk shape predating pin and group preferences.
  fs.writeFileSync(store.file, JSON.stringify(legacyState()));
  const page = await browser.newPage({
    viewport: { width: 1280, height: 860 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36 Electron/39.0.0'
  });
  page.setDefaultTimeout(4500);
  const errors = [], requests = [];
  await page.route(/^https?:/i, route => {
    requests.push(route.request().url());
    return route.abort();
  });
  await page.exposeFunction('__loadSidebarTestState', () => store.load());
  await page.exposeFunction('__saveSidebarTestState', next => store.save(next));
  await page.addInitScript(installStateBridge);
  await seed(page, { root, language: 'en', errors });

  const sidebar = page.locator('#sidebar');
  const list = sidebar.locator('#bot-list');
  const pins = sidebar.locator('#sidebar-pinned-bots');
  const row = id => sidebar.locator('.bot-item[data-id="' + id + '"]');
  const pinned = id => pins.locator('.sidebar-pinned-bot[data-id="' + id + '"]');
  const groups = list.locator('.bot-list-group[data-group-id]');
  const groupNamed = name => groups.filter({ has: page.getByRole('heading', { name, exact: true }) });
  const editor = page.locator('#sidebar-bot-group-editor');
  const choice = editor.locator('#sidebar-group-choice');
  const nameInput = editor.locator('#sidebar-group-name');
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
    await sidebar.locator('#ob-sidebar-account-trigger').click();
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
    assert.equal(await list.locator(':scope > :first-child').getAttribute('id'), 'sidebar-chat-shortcuts');
    await page.locator('#chat-input').fill('personal draft sentinel');
    await sidebar.locator('#btn-sidebar-create').click();
    await sidebar.locator('[data-sidebar-create="group-chat"]').click();
    await page.locator('#ob-group-chat-new-form').waitFor();
    await row('north').locator('.bot-select').click();
    await page.locator('#ob-group-chat-new-form').waitFor({ state: 'hidden' });
    await row('main').locator('.bot-select').focus();
    await row('main').locator('.bot-select').press('Enter');
    assert.equal(await page.locator('#chat-input').inputValue(), 'personal draft sentinel');
    await page.evaluate(() => {
      window.__shortcutOpens = [];
      window.OpenBotMeetings.open = options => window.__shortcutOpens.push([options.newGroupChat || false, options.meetingId || '', !!options.opener]);
    });
    await room('room-b').click();
    await sidebar.locator('#btn-sidebar-create').click();
    await sidebar.locator('[data-sidebar-create="group-chat"]').click();
    assert.deepEqual(await page.evaluate(() => window.__shortcutOpens), [[false, 'room-b', true], [true, '', true]]);
    const picker = page.locator('#sidebar-workspace-picker');
    async function pinWorkspace() {
      await sidebar.locator('#btn-sidebar-create').click();
      await sidebar.locator('[data-sidebar-create="workspace"]').click();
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
      await sidebar.locator('#btn-sidebar-create').click();
      await page.screenshot({ path: path.join(process.env.OPENBOT_SIDEBAR_CHAT_EVIDENCE, 'source-sidebar-menu.png') });
      await sidebar.locator('[data-sidebar-create="bot"]').press('Escape');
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
    await sidebar.locator('#btn-sidebar-create').click();
    await sidebar.locator('[data-sidebar-create="group-chat"]').click();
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

    await row('south').locator('.bot-select').click();
    await row('south').and(page.locator('.active')).waitFor();
    await setPinned('north', true);
    assert.equal(await deliveryGroup.locator('[data-id="north"]').count(), 0);
    await setPinned('alone', true);
    assert.deepEqual(await pins.locator('[data-id="north"], [data-id="alone"]').evaluateAll(rows => rows.map(row => row.dataset.id)), ['north', 'alone']);
    await pinned('north').locator('.bot-select').click();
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

    await sidebar.locator('#btn-search-bots').click();
    const search = sidebar.locator('#sidebar-bot-search');
    await search.fill('Twin');
    assert.deepEqual((await allVisibleIds()).sort(), ['north', 'south']);
    await search.fill('Hidden sentinel');
    assert.deepEqual(await allVisibleIds(), []);
    await search.press('Escape');
    await search.waitFor({ state: 'hidden' });
    assert.deepEqual((await allVisibleIds()).sort(), ['alone', 'main', 'north', 'south']);

    await sidebar.locator('#btn-sidebar-create').click();
    await sidebar.locator('[data-sidebar-create="group"]').click();
    await nameInput.fill('Empty workspace');
    await editor.locator('form [type=submit]').click();
    await groupNamed('Empty workspace').waitFor();
    assert.equal(await groupNamed('Empty workspace').locator('.bot-item').count(), 0);

    await sidebar.locator('#btn-sidebar-create').click();
    await sidebar.locator('[data-sidebar-create="bot"]').click();
    await page.locator('#modal-mask #m-name').waitFor();
    await page.locator('#m-cancel').click();
    await page.locator('#modal-mask').waitFor({ state: 'hidden' });
    await sidebar.locator('#btn-sidebar-create').waitFor();

    await setPinned('south', true);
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
    await toggleHiddenView();
    assert.deepEqual(await allVisibleIds(), ['hidden'], 'Hidden Space view contains only hidden members');
    await toggleHiddenView();
    assert.deepEqual(store.load().bots.map(bot => bot.id), ['main', 'north', 'south', 'alone', 'hidden']);
    assert.equal(store.load().primaryBotId, 'main');
    assert.deepEqual(store.load().hiddenBotIds, ['hidden']);
    const sideEffects = await page.evaluate(() => {
      const f = window.__fixture;
      return [f.tasks.length, f.dispatches.length, f.approvals.length];
    });
    assert.deepEqual(sideEffects, [0, 0, 0]);
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, []);
    console.log('PASS full renderer: profile-local group chat shortcuts, exact-target opening, scoped workspace links, account failure/revocation, R9 pins, groups, reload, search, hidden, Jarvis and Space scopes.');
  } finally {
    await page.close();
  }
}

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-sidebar-organization-'));
  const browser = await chromium.launch({
    executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true
  });
  try { await scenario(browser, profile); }
  finally { await browser.close(); fs.rmSync(profile, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
