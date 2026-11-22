'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/store');
const { createAgentSettingsHost } = require('../src/agent-settings-host');
const { protectRendererPreferences } = require('../src/bot-settings-state');
const { exportProfile, validateProfile, planImport } = require('../src/meta-profile');
const defaults = { sidebarViews: ['bots', 'projects'], sidebarSwitchStyle: 'tabs', sidebarNavigationMode: 'focused' };
const copy = value => structuredClone(value);

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-sidebar-preferences-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new Store(home);
  const initial = { bots: [{ id: 'brain', name: 'Brain', messages: [{ role: 'user', text: 'Keep history' }] }, { id: 'worker', name: 'Worker' }],
    primaryBotId: 'brain', shared: { files: [{ name: 'notes.md', content: 'Keep files' }], skills: [] } };
  let state = copy(initial);
  const commits = [];
  const host = createAgentSettingsHost({ home, getState: () => state, commitState(next, ctx) {
    ctx.assertAuthorized(); const saved = store.save(next);
    if (saved.ok) { state = store.load(); commits.push(copy(state)); }
    return saved;
  } });
  return { home, store, initial, commits, get state() { return state; }, set state(value) { state = value; },
    deps: (botId = 'brain', ctx = {}) => host.depsFor({ botId, spaceId: null }, ctx) };
}

test('legacy disk data gets sidebar defaults without rewriting it or changing conversations', t => {
  const f = fixture(t);
  fs.writeFileSync(f.store.file, JSON.stringify(f.initial));
  const bytes = fs.readFileSync(f.store.file);
  const loaded = f.store.load();
  assert.deepEqual(loaded.sidebarViews, defaults.sidebarViews);
  assert.equal(loaded.sidebarSwitchStyle, defaults.sidebarSwitchStyle);
  assert.equal(loaded.sidebarNavigationMode, 'focused');
  assert.deepEqual(loaded.bots, f.initial.bots.map(bot => ({ ...bot, supervisionEnabled: false })));
  assert.deepEqual(loaded.shared, f.initial.shared);
  assert.deepEqual(fs.readFileSync(f.store.file), bytes);
  loaded.sidebarViews.pop();
  assert.deepEqual(f.store.load().sidebarViews, defaults.sidebarViews, 'default arrays are independent');
});

test('host preferences save canonical selections through the existing revision and survive disk restart', async t => {
  const f = fixture(t), owner = f.deps();
  const read = await owner.settingsRead({ target: 'preferences' });
  assert.equal(read.revision, 0); assert.deepEqual(read.profile.sidebarViews, defaults.sidebarViews);
  await owner.settingsUpdate({ target: 'preferences', expectedRevision: 0,
    patch: { sidebarViews: ['projects', 'bots'], sidebarSwitchStyle: 'dropdown' } });
  const restarted = new Store(f.home).load();
  assert.deepEqual(restarted.sidebarViews, ['bots', 'projects']);
  assert.equal(restarted.sidebarSwitchStyle, 'dropdown');
  assert.equal(restarted.settingsPreferencesRevision, 1);
  assert.deepEqual(restarted.bots, f.initial.bots.map(bot => ({ ...bot, supervisionEnabled: false }))); assert.deepEqual(restarted.shared, f.initial.shared);
  await assert.rejects(owner.settingsUpdate({ target: 'preferences', expectedRevision: 0, patch: defaults }), { code: 'STALE_REVISION' });
  assert.equal(f.commits.length, 1);
  await owner.settingsUpdate({ target: 'preferences', expectedRevision: 1, patch: defaults });
  assert.deepEqual(f.state.sidebarViews, defaults.sidebarViews);
  assert.equal(f.state.sidebarSwitchStyle, 'tabs'); assert.equal(f.state.settingsPreferencesRevision, 2);
});

test('empty or invalid visibility/style edits are rejected by host and Store without changing persisted bytes', async t => {
  const f = fixture(t), owner = f.deps();
  assert.equal(f.store.save(f.initial).ok, true);
  const before = fs.readFileSync(f.store.file);
  const sparse = new Array(1), extra = ['bots']; extra.extra = 'files';
  const invalid = [[], ['unknown'], ['bots', 'bots'], 'bots', null, sparse, extra, [1], ['bots', 'projects', 'files', 'bots']].map(sidebarViews => ({ sidebarViews }));
  invalid.push(...['list', '', null, [], 1].map(sidebarSwitchStyle => ({ sidebarSwitchStyle })));
  invalid.push(...['compact', '', null, [], 1, true].map(sidebarNavigationMode => ({ sidebarNavigationMode })));
  for (const patch of invalid) {
    await assert.rejects(owner.settingsUpdate({ target: 'preferences', expectedRevision: 0, patch }), { code: 'SETTINGS_INVALID' });
    const saved = f.store.save({ ...f.initial, ...patch });
    assert.equal(saved.ok, false); assert.equal(saved.code, 'SETTINGS_INVALID');
    assert.deepEqual(fs.readFileSync(f.store.file), before);
  }
  assert.equal(f.commits.length, 0);
});

test('sidebar settings remain primary-only and recheck host revision immediately before commit', async t => {
  const f = fixture(t);
  await assert.rejects(f.deps('worker').settingsRead({ target: 'preferences' }), { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(f.deps('worker').settingsUpdate({ target: 'preferences', expectedRevision: 0, patch: { sidebarViews: ['projects'] } }), { code: 'SETTINGS_SCOPE_DENIED' });
  const racing = f.deps('brain', { hostBeforeCommit() { f.state = { ...f.state, ...defaults, sidebarViews: ['projects'], settingsPreferencesRevision: 1 }; } });
  await assert.rejects(racing.settingsUpdate({ target: 'preferences', expectedRevision: 0, patch: { sidebarViews: ['bots'] } }), { code: 'STALE_REVISION' });
  assert.deepEqual(f.state.sidebarViews, ['projects']); assert.equal(f.commits.length, 0);
});

test('renderer compares sidebar arrays by value, preserves omitted fields and advances only on actual changes', () => {
  const current = { settingsPreferencesRevision: 9, ...copy(defaults), showProgress: false };
  const same = protectRendererPreferences(copy(current), current);
  assert.equal(same.state.settingsPreferencesRevision, 9);
  const reordered = protectRendererPreferences({ ...copy(current), sidebarViews: ['projects', 'bots'] }, current);
  assert.deepEqual(reordered.state.sidebarViews, defaults.sidebarViews);
  assert.equal(reordered.state.settingsPreferencesRevision, 9);
  const changed = protectRendererPreferences({ ...copy(current), sidebarViews: ['projects'], sidebarSwitchStyle: 'dropdown' }, current);
  assert.equal(changed.state.settingsPreferencesRevision, 10);
  const oldRenderer = { settingsPreferencesRevision: 10, showProgress: false };
  const retained = protectRendererPreferences(oldRenderer, changed.state);
  assert.deepEqual(retained.state.sidebarViews, ['projects']); assert.equal(retained.state.sidebarSwitchStyle, 'dropdown');
  assert.equal(retained.state.settingsPreferencesRevision, 10);
  assert.throws(() => protectRendererPreferences({ ...copy(current), sidebarViews: [] }, current), { code: 'SETTINGS_INVALID' });
  assert.throws(() => protectRendererPreferences({ ...copy(current), sidebarSwitchStyle: 'bad' }, current), { code: 'SETTINGS_INVALID' });
});

test('queued renderer edits cannot revert acknowledged sidebar settings while its new chat persists', () => {
  const current = { settingsPreferencesRevision: 7, sidebarViews: ['projects'], sidebarSwitchStyle: 'dropdown', bots: [{ id: 'brain', messages: [] }] };
  const queued = { ...copy(defaults), settingsPreferencesRevision: 6, bots: [{ id: 'brain', messages: [{ text: 'New chat' }] }] };
  const result = protectRendererPreferences(queued, current);
  assert.equal(result.stale, true); assert.equal(result.state.settingsPreferencesRevision, 7);
  assert.deepEqual(result.state.sidebarViews, ['projects']); assert.equal(result.state.sidebarSwitchStyle, 'dropdown');
  assert.equal(result.state.bots[0].messages[0].text, 'New chat');
  assert.deepEqual(current.bots[0].messages, []); assert.deepEqual(queued.sidebarViews, defaults.sidebarViews);
});

test('Meta Profile round-trips sidebar preferences, accepts old v1 archives and preserves receiver opt-out', () => {
  const source = { bots: [], ...copy(defaults), sidebarViews: ['projects', 'bots'], sidebarSwitchStyle: 'dropdown' };
  const profile = exportProfile(source, {}, { appVersion: '0.11.0', platform: 'darwin', arch: 'arm64', device: 'Fixture' });
  assert.equal(validateProfile(profile).ok, true);
  assert.deepEqual(profile.preferences.sidebarViews, ['bots', 'projects']);
  const imported = planImport(profile, { bots: [] }, {});
  assert.equal(imported.ok, true); assert.deepEqual(imported.state.sidebarViews, ['bots', 'projects']);
  assert.equal(imported.state.sidebarSwitchStyle, 'dropdown');
  const receiver = { bots: [], sidebarViews: ['projects'], sidebarSwitchStyle: 'tabs' };
  const optOut = planImport(profile, receiver, {}, { applyPreferences: false });
  assert.equal(optOut.ok, true); assert.deepEqual(optOut.state.sidebarViews, ['projects']); assert.equal(optOut.state.sidebarSwitchStyle, 'tabs');
  const legacy = copy(profile); delete legacy.preferences.sidebarViews; delete legacy.preferences.sidebarSwitchStyle;
  assert.equal(validateProfile(legacy).ok, true);
  const existing = planImport(legacy, receiver, {}), fresh = planImport(legacy, { bots: [] }, {});
  assert.equal(existing.ok, true); assert.deepEqual(existing.state.sidebarViews, ['projects']); assert.equal(existing.state.sidebarSwitchStyle, 'tabs');
  assert.equal(fresh.ok, true); assert.deepEqual(fresh.state.sidebarViews, defaults.sidebarViews); assert.equal(fresh.state.sidebarSwitchStyle, 'tabs');
  for (const patch of [{ sidebarViews: [] }, { sidebarViews: ['bots', 'bots'] }, { sidebarViews: ['bad'] }, { sidebarSwitchStyle: 'bad' }]) {
    const invalid = copy(profile); Object.assign(invalid.preferences, patch);
    assert.equal(validateProfile(invalid).ok, false); assert.equal(planImport(invalid, receiver, {}).ok, false);
  }
  assert.deepEqual(receiver.sidebarViews, ['projects'], 'preview/import never mutates the caller snapshot');
});


test('legacy disk data with files sidebarView normalizes cleanly to 2-state views without rewriting disk bytes', t => {
  const f = fixture(t);
  const legacy = { ...f.initial, sidebarViews: ['files', 'projects'], sidebarSwitchStyle: 'dropdown' };
  fs.writeFileSync(f.store.file, JSON.stringify(legacy));
  const bytes = fs.readFileSync(f.store.file);
  const loaded = f.store.load();
  assert.equal(loaded.sidebarNavigationMode, 'focused');
  assert.deepEqual(loaded.sidebarViews, ['projects']);
  assert.equal(loaded.sidebarSwitchStyle, 'dropdown');
  assert.deepEqual(fs.readFileSync(f.store.file), bytes);

  const filesOnly = { ...f.initial, sidebarViews: ['files'] };
  fs.writeFileSync(f.store.file, JSON.stringify(filesOnly));
  assert.deepEqual(f.store.load().sidebarViews, ['bots']);

  const allThree = { ...f.initial, sidebarViews: ['bots', 'projects', 'files'] };
  fs.writeFileSync(f.store.file, JSON.stringify(allThree));
  assert.deepEqual(f.store.load().sidebarViews, ['bots', 'projects']);

  const malformedCases = [
    {
      doc: { ...f.initial, sidebarViews: ['files', 'bogus'] },
      check(loaded) {
        assert.equal(loaded.sidebarViews.includes('files'), false);
        assert.equal(loaded.sidebarViews.includes('bogus'), false);
        assert.deepEqual(loaded.sidebarViews, ['bots']);
        assert.ok(loaded.sidebarViews.length >= 1);
      },
    },
    {
      doc: { ...f.initial, sidebarViews: [] },
      check(loaded) {
        assert.deepEqual(loaded.sidebarViews, ['bots', 'projects']);
      },
    },
    {
      doc: { ...f.initial, sidebarViews: 'files' },
      check(loaded) {
        assert.deepEqual(loaded.sidebarViews, ['bots', 'projects']);
      },
    },
    {
      doc: { ...f.initial, sidebarViews: ['files'], sidebarNavigationMode: 'corrupt-mode' },
      check(loaded) {
        assert.deepEqual(loaded.sidebarViews, ['bots']);
        assert.equal(loaded.sidebarNavigationMode, 'focused');
      },
    },
    {
      doc: {
        ...f.initial,
        sidebarViews: ['projects', 'bogus'],
        sidebarSwitchStyle: 'corrupt-style',
        sidebarNavigationMode: 'corrupt-mode',
        workspacePerspectiveExperiment: 'bad-bool',
      },
      check(loaded) {
        assert.deepEqual(loaded.sidebarViews, ['projects']);
        assert.equal(loaded.sidebarSwitchStyle, 'tabs');
        assert.equal(loaded.sidebarNavigationMode, 'focused');
        assert.equal(loaded.workspacePerspectiveExperiment, false);
      },
    },
  ];
  for (const item of malformedCases) {
    fs.writeFileSync(f.store.file, JSON.stringify(item.doc));
    const rawBytes = fs.readFileSync(f.store.file);
    const loaded = f.store.load();
    item.check(loaded);
    assert.deepEqual(fs.readFileSync(f.store.file), rawBytes);
  }
});

test('layout opt-in persists and stale or older renderer cannot undo it', async t => {
  const f = fixture(t), owner = f.deps();
  await owner.settingsUpdate({ target: 'preferences', expectedRevision: 0,
    patch: { sidebarNavigationMode: 'views', sidebarViews: ['projects', 'files'], sidebarSwitchStyle: 'dropdown' } });
  const committed = new Store(f.home).load();
  assert.equal(committed.sidebarNavigationMode, 'views');
  assert.deepEqual(committed.sidebarViews, ['projects']);
  const stale = protectRendererPreferences({ ...copy(committed), sidebarNavigationMode: 'focused', settingsPreferencesRevision: 0 }, committed);
  assert.equal(stale.stale, true); assert.equal(stale.state.sidebarNavigationMode, 'views');
  const older = copy(committed); delete older.sidebarNavigationMode;
  const retained = protectRendererPreferences(older, committed);
  assert.equal(retained.state.sidebarNavigationMode, 'views');
  assert.equal(retained.state.settingsPreferencesRevision, committed.settingsPreferencesRevision);
  await owner.settingsUpdate({ target: 'preferences', expectedRevision: 1, patch: { sidebarNavigationMode: 'focused' } });
  assert.equal(new Store(f.home).load().sidebarNavigationMode, 'focused');
  assert.deepEqual(f.state.sidebarViews, ['projects']);
});

test('layout preference round-trips while old archives preserve receiver layout', () => {
  const archive = exportProfile({ bots: [], ...copy(defaults), sidebarNavigationMode: 'views' }, {},
    { appVersion: '1.0.27', platform: 'darwin', arch: 'arm64', device: 'Fixture' });
  assert.equal(validateProfile(archive).ok, true);
  assert.equal(planImport(archive, { bots: [] }, {}).state.sidebarNavigationMode, 'views');
  const receiver = { bots: [], ...copy(defaults), sidebarNavigationMode: 'views' };
  const old = copy(archive); delete old.preferences.sidebarNavigationMode;
  assert.equal(planImport(old, receiver, {}).state.sidebarNavigationMode, 'views');
  assert.equal(planImport(old, { bots: [] }, {}).state.sidebarNavigationMode, 'focused');
  const invalid = copy(archive); invalid.preferences.sidebarNavigationMode = 'invented';
  assert.equal(validateProfile(invalid).ok, false);
});

test('store.save({ sidebarViews: ["files"] }) and settingsUpdate normalize legacy files views to valid 2-state views', async t => {
  const f = fixture(t);
  const savedFilesOnly = f.store.save({ ...f.initial, sidebarViews: ['files'] });
  assert.equal(savedFilesOnly.ok, true);
  assert.deepEqual(f.store.load().sidebarViews, ['bots']);

  const savedProjectsAndFiles = f.store.save({ ...f.initial, sidebarViews: ['projects', 'files'], sidebarSwitchStyle: 'dropdown' });
  assert.equal(savedProjectsAndFiles.ok, true);
  assert.deepEqual(f.store.load().sidebarViews, ['projects']);
  assert.equal(f.store.load().sidebarSwitchStyle, 'dropdown');

  f.state = f.store.load();
  const owner = f.deps();
  await owner.settingsUpdate({
    target: 'preferences',
    expectedRevision: f.state.settingsPreferencesRevision,
    patch: { sidebarViews: ['files'], sidebarSwitchStyle: 'dropdown' },
  });
  assert.deepEqual(new Store(f.home).load().sidebarViews, ['bots']);
  assert.equal(new Store(f.home).load().sidebarSwitchStyle, 'dropdown');
});
