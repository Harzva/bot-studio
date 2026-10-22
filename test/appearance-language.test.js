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
  assert.deepEqual(f.saved(), { schema: 1, theme: 'light', language: 'en' });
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
