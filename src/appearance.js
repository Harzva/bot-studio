'use strict';

const path = require('path');
const { readJson, writeJson } = require('./persistence');
const THEMES = new Set(['system', 'light', 'dark']);

// This is a device preference, separate from Bot identities and model credentials.
class Appearance {
  constructor(dir, nativeTheme) {
    this.file = path.join(dir, 'ui-appearance.json');
    this.nativeTheme = nativeTheme;
    const loaded = readJson(this.file, { schema: 1, theme: 'system' }, value =>
      value && value.schema === 1 && THEMES.has(value.theme));
    this.warning = loaded.warning;
    this.nativeTheme.themeSource = loaded.value.theme;
  }

  view() {
    return { theme: this.nativeTheme.themeSource, effective: this.nativeTheme.shouldUseDarkColors ? 'dark' : 'light' };
  }

  set(theme) {
    if (!THEMES.has(theme)) return { ok: false, message: '请选择跟随系统、浅色或深色。', ...this.view() };
    try {
      writeJson(this.file, { schema: 1, theme });
    } catch (_) {
      // The shared atomic writer can throw after rename (for example chmod).
      // Confirm the actual file before claiming the requested value was lost.
      const actual = readJson(this.file, null, value => value && value.schema === 1 && THEMES.has(value.theme));
      if (actual.warning || !actual.value || actual.value.theme !== theme) {
        return { ok: false, message: '主题保存失败，请检查数据目录权限与磁盘空间。', ...this.view() };
      }
    }
    this.nativeTheme.themeSource = theme;
    return { ok: true, ...this.view() };
  }
}

module.exports = { Appearance };
