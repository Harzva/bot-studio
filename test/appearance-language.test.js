'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Appearance } = require('../src/appearance');
const persistence = require('../src/persistence');

function fixture(t, value) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-appearance-language-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ui-appearance.json');
  if (value) fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  return { dir, file, saved: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

// An app-local nativeTheme substitute: no Electron or OS preference changes.
function nativeTheme(systemDark = false) {
  let source = 'system';
  const changes = [];
  return {
    changes,
    get themeSource() { return source; },
    set themeSource(value) { source = value; changes.push(value); },
    get shouldUseDarkColors() { return source === 'system' ? systemDark : source === 'dark'; }
  };
}

function withWriter(writeJson) {
  const sandbox = { module: { exports: {} }, require(name) {
    if (name === 'path') return path;
    assert.equal(name, './persistence');
    return { readJson: persistence.readJson, writeJson };
  } };
  const file = path.join(__dirname, '../src/appearance.js');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  return sandbox.module.exports.Appearance;
}

test('schema-1 theme-only preferences retain the theme and resolve a default language without rewriting the file', t => {
  const f = fixture(t, { schema: 1, theme: 'dark' });
  const before = fs.readFileSync(f.file);
  const native = nativeTheme();
  const preference = new Appearance(f.dir, native, { systemLocale: 'en-US' });
  assert.equal(native.themeSource, 'dark');
  assert.equal(preference.view().language, 'system');
  assert.equal(preference.view().chatFont, 'system');
  assert.equal(preference.view().chatFontSize, 14);
  assert.equal(preference.view().sidebarAvatarSize, 'medium');
  assert.equal(preference.view().activeLanguage, 'en');
  assert.equal(preference.view().requiresRestart, false);
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.deepEqual(fs.readdirSync(f.dir), ['ui-appearance.json']);
});

test('changing either preference preserves the other and keeps the running UI language fixed until restart', t => {
  const f = fixture(t, { schema: 1, theme: 'dark', language: 'zh-CN' });
  const native = nativeTheme();
  const preference = new Appearance(f.dir, native, { systemLocale: 'en-US' });
  assert.equal(preference.setLanguage('en').ok, true);
  assert.equal(f.saved().theme, 'dark');
  assert.equal(preference.view().effectiveLanguage, 'en');
  assert.equal(preference.view().activeLanguage, 'zh-CN');
  assert.equal(preference.view().requiresRestart, true);
  assert.equal(preference.set('light').ok, true);
  assert.equal(f.saved().language, 'en');
  assert.equal(f.saved().theme, 'light');
  assert.equal(preference.text('运行中的语言', 'Running language'), '运行中的语言');

  const restarted = new Appearance(f.dir, nativeTheme(), { systemLocale: 'zh-CN' });
  assert.equal(restarted.view().activeLanguage, 'en');
  assert.equal(restarted.view().requiresRestart, false);
  assert.equal(restarted.view().theme, 'light');
  assert.equal(restarted.text('运行中的语言', 'Running language'), 'Running language');
});

test('system language uses Chinese for Chinese locales and English for other locales without changing system theme behavior', t => {
  const f = fixture(t, { schema: 1, theme: 'system', language: 'system' });
  for (const [systemLocale, expected] of [['zh-CN', 'zh-CN'], ['zh-HK', 'zh-CN'], ['zh_TW', 'zh-CN'], ['en-US', 'en'], ['fr-FR', 'en']]) {
    const native = nativeTheme(true);
    const preference = new Appearance(f.dir, native, { systemLocale });
    assert.equal(preference.view().activeLanguage, expected, systemLocale);
    assert.equal(preference.view().effective, 'dark');
    assert.equal(native.themeSource, 'system');
  }
});

test('invalid theme and language selections cannot write preferences or change native theme', t => {
  const f = fixture(t, { schema: 1, theme: 'light', language: 'en' });
  const native = nativeTheme();
  const preference = new Appearance(f.dir, native, { systemLocale: 'en-US' });
  const before = fs.readFileSync(f.file);
  const calls = native.changes.length;
  for (const value of [null, undefined, {}, [], true, 1, '', 'DARK', '../dark']) {
    assert.equal(preference.set(value).ok, false);
  }
  for (const value of [null, undefined, {}, [], false, '', 'en-US', 'EN', 'zh', '../en']) {
    assert.equal(preference.setLanguage(value).ok, false);
  }
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.deepEqual(fs.readdirSync(f.dir), ['ui-appearance.json']);
  assert.equal(native.changes.length, calls);
  assert.equal(preference.view().language, 'en');
});

test('a write failure before commit preserves both persisted and running preferences', t => {
  const f = fixture(t, { schema: 1, theme: 'dark', language: 'zh-CN' });
  const FailingAppearance = withWriter(() => { throw new Error('owned write-before-commit failure'); });
  const native = nativeTheme();
  const preference = new FailingAppearance(f.dir, native, { systemLocale: 'en-US' });
  assert.equal(preference.setLanguage('en').ok, false);
  assert.equal(preference.set('light').ok, false);
  assert.equal(native.themeSource, 'dark');
  assert.equal(preference.view().language, 'zh-CN');
  assert.deepEqual(f.saved(), { schema: 1, theme: 'dark', language: 'zh-CN' });
});

test('a writer that reports failure after commit confirms disk state and remains consistent after restart', t => {
  const f = fixture(t, { schema: 1, theme: 'dark', language: 'zh-CN' });
  const AfterCommitAppearance = withWriter((file, value) => {
    persistence.writeJson(file, value);
    throw new Error('owned post-rename failure');
  });
  const native = nativeTheme();
  const preference = new AfterCommitAppearance(f.dir, native, { systemLocale: 'zh-CN' });
  assert.equal(preference.setLanguage('en').ok, true);
  assert.equal(preference.set('light').ok, true);
  assert.equal(native.themeSource, 'light');
  assert.deepEqual(f.saved(), { schema: 1, theme: 'light', language: 'en', chatFont: 'system', chatFontSize: 14, sidebarAvatarSize: 'medium' });
  const restarted = new Appearance(f.dir, nativeTheme(), { systemLocale: 'zh-CN' });
  assert.equal(restarted.view().theme, 'light');
  assert.equal(restarted.view().activeLanguage, 'en');
});

test('a recovered backup is not mistaken for confirmation that a failed write reached the current file', t => {
  const f = fixture(t, { schema: 1, theme: 'dark', language: 'zh-CN' });
  const AmbiguousAppearance = withWriter((file, value) => {
    fs.writeFileSync(file + '.bak', JSON.stringify(value));
    fs.writeFileSync(file, '{owned corrupt current file');
    throw new Error('owned failed write with recoverable backup');
  });
  const native = nativeTheme();
  const preference = new AmbiguousAppearance(f.dir, native, { systemLocale: 'zh-CN' });
  assert.equal(preference.setLanguage('en').ok, false);
  assert.equal(preference.view().language, 'zh-CN');
  assert.equal(native.themeSource, 'dark');
  assert.equal(JSON.parse(fs.readFileSync(f.file + '.bak', 'utf8')).language, 'en');
});


test('chat typography survives theme and language updates and restart', t => {
  const f = fixture(t, { schema: 1, theme: 'dark', language: 'zh-CN' });
  const preference = new Appearance(f.dir, nativeTheme(), { systemLocale: 'zh-CN' });
  const result = preference.setChatTypography({ chatFont: 'serif', chatFontSize: 18 });
  assert.deepEqual(result, { ok: true, ...preference.view() });
  assert.equal(result.requiresRestart, false);
  assert.equal(preference.set('light').ok, true);
  assert.equal(preference.setLanguage('en').ok, true);
  assert.deepEqual(f.saved(), { schema: 1, theme: 'light', language: 'en', chatFont: 'serif', chatFontSize: 18, sidebarAvatarSize: 'medium' });
  assert.equal(preference.view().chatFont, 'serif');
  assert.equal(preference.view().chatFontSize, 18);
  assert.equal(preference.view().activeLanguage, 'zh-CN');
  assert.equal(preference.view().requiresRestart, true);
  const restarted = new Appearance(f.dir, nativeTheme(), { systemLocale: 'zh-CN' });
  assert.equal(restarted.view().chatFont, 'serif');
  assert.equal(restarted.view().chatFontSize, 18);
  assert.equal(restarted.view().activeLanguage, 'en');
  assert.equal(restarted.view().requiresRestart, false);
});

test('every supported font and size combination persists and loads', t => {
  const f = fixture(t);
  const preference = new Appearance(f.dir, nativeTheme(), { systemLocale: 'en-US' });
  for (const chatFont of ['system', 'pingfang', 'serif', 'mono']) {
    for (const chatFontSize of [13, 14, 15, 16, 18, 20]) {
      const result = preference.setChatTypography({ chatFont, chatFontSize });
      assert.deepEqual(result, { ok: true, ...preference.view() });
      assert.deepEqual(f.saved(), { schema: 1, theme: 'system', language: 'system', chatFont, chatFontSize, sidebarAvatarSize: 'medium' });
      const restarted = new Appearance(f.dir, nativeTheme());
      assert.equal(restarted.view().chatFont, chatFont);
      assert.equal(restarted.view().chatFontSize, chatFontSize);
    }
  }
});

test('malformed typography and arbitrary CSS cannot write or change preferences', t => {
  const f = fixture(t, { schema: 1, theme: 'dark', language: 'en', chatFont: 'mono', chatFontSize: 16 });
  const native = nativeTheme();
  const preference = new Appearance(f.dir, native);
  const before = fs.readFileSync(f.file);
  const view = preference.view();
  const calls = native.changes.length;
  const invalid = [null, undefined, false, true, 14, 'serif', [], {}, { chatFont: 'serif' }, { chatFontSize: 18 }];
  for (const chatFont of [null, undefined, {}, [], 1, true, '', 'Serif', 'Arial', 'url(https://example.com)', 'serif; color:red']) {
    invalid.push({ chatFont, chatFontSize: 18 });
  }
  for (const chatFontSize of [null, undefined, {}, [], true, '', '14', '14px', 0, -14, 12, 17, 21, 14.5, NaN, Infinity]) {
    invalid.push({ chatFont: 'serif', chatFontSize });
  }
  invalid.push(Object.assign([], { chatFont: 'serif', chatFontSize: 18 }));
  for (const value of invalid) {
    assert.equal(preference.setChatTypography(value).ok, false, `rejected ${String(value)}`);
    assert.deepEqual(preference.view(), view);
  }
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.deepEqual(fs.readdirSync(f.dir), ['ui-appearance.json']);
  assert.equal(native.changes.length, calls);
});

test('typography write failure before commit preserves the complete state', t => {
  const initial = { schema: 1, theme: 'dark', language: 'en', chatFont: 'mono', chatFontSize: 16 };
  const f = fixture(t, initial);
  const FailingAppearance = withWriter(() => { throw new Error('before commit'); });
  const native = nativeTheme();
  const preference = new FailingAppearance(f.dir, native);
  const view = JSON.stringify(preference.view());
  assert.equal(preference.setChatTypography({ chatFont: 'serif', chatFontSize: 20 }).ok, false);
  assert.equal(JSON.stringify(preference.view()), view);
  assert.deepEqual(f.saved(), initial);
});

test('postcommit typography mismatch in either field cannot confirm a failed save', t => {
  for (const mismatch of [{ chatFont: 'mono' }, { chatFontSize: 16 }]) {
    const initial = { schema: 1, theme: 'dark', language: 'en', chatFont: 'mono', chatFontSize: 16 };
    const f = fixture(t, initial);
    const MismatchedAppearance = withWriter((file, value) => {
      persistence.writeJson(file, { ...value, ...mismatch });
      throw new Error('mismatched commit');
    });
    const preference = new MismatchedAppearance(f.dir, nativeTheme());
    const before = JSON.stringify(preference.view());
    assert.equal(preference.setChatTypography({ chatFont: 'serif', chatFontSize: 20 }).ok, false);
    assert.equal(JSON.stringify(preference.view()), before);
  }
});

test('postcommit typography success confirms all preferences and survives restart', t => {
  const f = fixture(t, { schema: 1, theme: 'dark', language: 'en' });
  const AfterCommitAppearance = withWriter((file, value) => {
    persistence.writeJson(file, value);
    throw new Error('after commit');
  });
  const preference = new AfterCommitAppearance(f.dir, nativeTheme());
  assert.equal(preference.setChatTypography({ chatFont: 'pingfang', chatFontSize: 15 }).ok, true);
  assert.deepEqual(f.saved(), { schema: 1, theme: 'dark', language: 'en', chatFont: 'pingfang', chatFontSize: 15, sidebarAvatarSize: 'medium' });
  const restarted = new Appearance(f.dir, nativeTheme());
  assert.equal(restarted.view().chatFont, 'pingfang');
  assert.equal(restarted.view().chatFontSize, 15);
});

test('sidebar avatar sizes use the real device appearance file and survive a fresh store instance', t => {
  const f = fixture(t, { schema: 1, theme: 'dark', language: 'en', chatFont: 'serif', chatFontSize: 18 });
  const preference = new Appearance(f.dir, nativeTheme());
  assert.equal(preference.view().sidebarAvatarSize, 'medium');
  for (const sidebarAvatarSize of ['small', 'medium', 'large']) {
    const result = preference.setSidebarAvatarSize(sidebarAvatarSize);
    assert.equal(result.ok, true);
    assert.equal(result.sidebarAvatarSize, sidebarAvatarSize);
    assert.equal(f.saved().sidebarAvatarSize, sidebarAvatarSize);
    assert.equal(f.saved().theme, 'dark');
    assert.equal(f.saved().chatFont, 'serif');
    assert.equal(f.saved().chatFontSize, 18);
    const reopened = new Appearance(f.dir, nativeTheme());
    assert.equal(reopened.view().sidebarAvatarSize, sidebarAvatarSize);
  }
});

test('invalid sidebar avatar sizes are rejected without changing memory or disk', t => {
  const f = fixture(t, { schema: 1, theme: 'light', language: 'en', sidebarAvatarSize: 'small' });
  const preference = new Appearance(f.dir, nativeTheme());
  const before = fs.readFileSync(f.file);
  const view = preference.view();
  for (const value of [null, undefined, {}, [], true, false, '', 'Small', 'extra-large', '../large']) {
    assert.equal(preference.setSidebarAvatarSize(value).ok, false, `rejected ${String(value)}`);
    assert.deepEqual(preference.view(), view);
  }
  assert.deepEqual(fs.readFileSync(f.file), before);
});

test('sidebar size writes preserve the existing theme, language, and typography settings', t => {
  const f = fixture(t, { schema: 1, theme: 'dark', language: 'zh-CN', chatFont: 'mono', chatFontSize: 16 });
  const preference = new Appearance(f.dir, nativeTheme());
  assert.equal(preference.setSidebarAvatarSize('large').ok, true);
  assert.deepEqual(f.saved(), { schema: 1, theme: 'dark', language: 'zh-CN', chatFont: 'mono', chatFontSize: 16, sidebarAvatarSize: 'large' });
});

test('a matching typography backup cannot confirm an unreadable current file', t => {
  const f = fixture(t, { schema: 1, theme: 'dark', language: 'en', chatFont: 'mono', chatFontSize: 16 });
  const BackupAppearance = withWriter((file, value) => {
    fs.writeFileSync(file + '.bak', JSON.stringify(value));
    fs.writeFileSync(file, '{corrupt current');
    throw new Error('failed with matching backup');
  });
  const preference = new BackupAppearance(f.dir, nativeTheme());
  const before = JSON.stringify(preference.view());
  assert.equal(preference.setChatTypography({ chatFont: 'serif', chatFontSize: 20 }).ok, false);
  assert.equal(JSON.stringify(preference.view()), before);
  const backup = JSON.parse(fs.readFileSync(f.file + '.bak', 'utf8'));
  assert.equal(backup.chatFont, 'serif');
  assert.equal(backup.chatFontSize, 20);
});
