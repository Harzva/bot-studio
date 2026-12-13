'use strict';

const path = require('path');
const { readJson, writeJson } = require('./persistence');
const THEMES = new Set(['system', 'light', 'dark']);
const LANGUAGES = new Set(['system', 'zh-CN', 'en']);
const CHAT_FONTS = new Set(['system', 'pingfang', 'serif', 'mono']);
const CHAT_FONT_SIZES = new Set([13, 14, 15, 16, 18, 20]);
const SIDEBAR_AVATAR_SIZES = new Set(['small', 'medium', 'large']);
const valid = value => value && value.schema === 1 && THEMES.has(value.theme) &&
  (value.language === undefined || LANGUAGES.has(value.language)) &&
  (value.chatFont === undefined || CHAT_FONTS.has(value.chatFont)) &&
  (value.chatFontSize === undefined || CHAT_FONT_SIZES.has(value.chatFontSize)) &&
  (value.sidebarAvatarSize === undefined || SIDEBAR_AVATAR_SIZES.has(value.sidebarAvatarSize));

// This is a device preference, separate from Bot identities and model credentials.
class Appearance {
  constructor(dir, nativeTheme, options = {}) {
    this.file = path.join(dir, 'ui-appearance.json');
    this.nativeTheme = nativeTheme;
    const loaded = readJson(this.file, { schema: 1, theme: 'system', language: 'system' }, valid);
    this.warning = loaded.warning;
    this.systemLanguage = /^zh\b|^zh[-_]/i.test(options.systemLocale || 'zh-CN') ? 'zh-CN' : 'en';
    this.language = loaded.value.language || 'system';
    this.chatFont = loaded.value.chatFont || 'system';
    this.chatFontSize = loaded.value.chatFontSize || 14;
    this.sidebarAvatarSize = loaded.value.sidebarAvatarSize || 'medium';
    this.activeLanguage = this.resolvedLanguage();
    this.nativeTheme.themeSource = loaded.value.theme;
  }

  view() {
    return { theme: this.nativeTheme.themeSource, effective: this.nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
      language: this.language, effectiveLanguage: this.resolvedLanguage(), activeLanguage: this.activeLanguage,
      chatFont: this.chatFont, chatFontSize: this.chatFontSize,
      sidebarAvatarSize: this.sidebarAvatarSize,
      requiresRestart: this.activeLanguage !== this.resolvedLanguage() };
  }

  resolvedLanguage() { return this.language === 'system' ? this.systemLanguage : this.language; }

  text(zh, en) { return this.activeLanguage === 'en' ? en : zh; }

  set(theme) {
    if (!THEMES.has(theme)) return { ok: false, message: this.text('请选择跟随系统、浅色或深色。', 'Choose System, Light, or Dark.'), ...this.view() };
    return this.save(theme, this.language);
  }

  setLanguage(language) {
    if (!LANGUAGES.has(language)) return { ok: false, message: this.text('请选择支持的界面语言。', 'Choose a supported interface language.'), ...this.view() };
    return this.save(this.nativeTheme.themeSource, language);
  }

  setChatTypography(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        !CHAT_FONTS.has(value.chatFont) || !CHAT_FONT_SIZES.has(value.chatFontSize)) {
      return { ok: false, message: this.text('请选择支持的聊天字体和字号。', 'Choose a supported chat font and size.'), ...this.view() };
    }
    return this.save(this.nativeTheme.themeSource, this.language, value.chatFont, value.chatFontSize);
  }

  setSidebarAvatarSize(value) {
    if (!SIDEBAR_AVATAR_SIZES.has(value)) return { ok: false, message: this.text('请选择小、中或大。', 'Choose small, medium, or large.'), ...this.view() };
    return this.save(this.nativeTheme.themeSource, this.language, this.chatFont, this.chatFontSize, value);
  }

  save(theme, language, chatFont = this.chatFont, chatFontSize = this.chatFontSize, sidebarAvatarSize = this.sidebarAvatarSize) {
    try {
      writeJson(this.file, { schema: 1, theme, language, chatFont, chatFontSize, sidebarAvatarSize });
    } catch (_) {
      // The shared atomic writer can throw after rename (for example chmod).
      // Confirm the actual file before claiming the requested value was lost.
      const actual = readJson(this.file, null, valid);
      if (actual.warning || !actual.value || actual.value.theme !== theme || actual.value.language !== language ||
          actual.value.chatFont !== chatFont || actual.value.chatFontSize !== chatFontSize ||
          actual.value.sidebarAvatarSize !== sidebarAvatarSize) {
        return { ok: false, message: this.text('外观偏好保存失败，请检查数据目录权限与磁盘空间。', 'Could not save appearance preferences. Check storage permissions and free space.'), ...this.view() };
      }
    }
    this.language = language;
    this.chatFont = chatFont;
    this.chatFontSize = chatFontSize;
    this.sidebarAvatarSize = sidebarAvatarSize;
    this.nativeTheme.themeSource = theme;
    return { ok: true, ...this.view() };
  }
}

module.exports = { Appearance };
