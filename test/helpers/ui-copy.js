'use strict';

// Sliced renderer/main fixtures omit their module-level localization helper.
// Use the real authored-copy translator in a fixed Chinese locale so the
// existing lifecycle, permission and status assertions retain their meaning.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const window = {
  navigator: { language: 'zh-CN' },
  location: { search: '' },
  document: { documentElement: {} }
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../renderer/openbot-i18n.js'), 'utf8'), {
  window, URLSearchParams, Intl, Promise
}, { filename: 'openbot-i18n.js:fixture' });

module.exports = { tr: window.OpenBotI18n.t, uiText: window.OpenBotI18n.t };
