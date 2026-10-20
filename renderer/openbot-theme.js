/* Device preferences; UI language is fixed at launch to preserve active work. */
(function () {
  'use strict';
  function tr(zh, en) { return window.OpenBotI18n ? window.OpenBotI18n.t(zh, en) : zh; }
  function mount() {
    var theme = document.getElementById('set-theme');
    var themeStatus = document.getElementById('set-theme-status');
    var language = document.getElementById('set-language');
    var languageStatus = document.getElementById('set-language-status');
    var bridge = window.grokbot;
    var savedTheme = 'system', savedLanguage = 'system';
    var themeBusy = false, languageBusy = false;
    if (!theme || !themeStatus) return;
    if (!bridge || !bridge.getAppearance || !bridge.setAppearance) {
      themeStatus.textContent = tr('当前界面跟随系统外观；桌面版可单独选择。', 'This page follows the system theme. Choose a theme in the desktop app.');
      return;
    }
    function sync(value) {
      if (!value) return;
      if (!themeBusy && ['system', 'light', 'dark'].includes(value.theme)) { savedTheme = value.theme; theme.value = savedTheme; }
      if (language && !languageBusy && ['system', 'zh-CN', 'en'].includes(value.language)) { savedLanguage = value.language; language.value = savedLanguage; }
      if (languageStatus) languageStatus.textContent = value.requiresRestart
        ? tr('重启 OpenBot 后应用新的界面语言；正在执行的任务不会因选择语言而重启。', 'Restart OpenBot to apply your language choice. Selecting a language does not restart active work.')
        : tr('只改变界面语言，保留 Bot 名称、对话、记忆和文件原文。', 'Changes the interface only. Bot names, conversations, memories, and files stay as written.');
    }
    bridge.getAppearance().then(function (value) {
      sync(value); theme.disabled = false;
      if (language && bridge.setLanguage) language.disabled = false;
    }).catch(function () { themeStatus.textContent = tr('无法读取外观偏好，请重新打开应用。', 'Could not read appearance preferences. Reopen the app.'); });
    if (bridge.onAppearanceChanged) bridge.onAppearanceChanged(sync);
    theme.addEventListener('change', function () {
      if (themeBusy) return;
      themeBusy = true; theme.disabled = true;
      themeStatus.textContent = tr('正在保存主题…', 'Saving theme…');
      bridge.setAppearance(theme.value).then(function (result) {
        if (!result || !result.ok) throw new Error(result && result.message || tr('主题保存失败，请重试。', 'Could not save the theme. Try again.'));
        savedTheme = result.theme; theme.value = savedTheme;
        themeStatus.textContent = tr('立即生效，并记住本机选择。', 'Applies immediately and is saved on this device.');
        sync(result);
      }).catch(function (error) { theme.value = savedTheme; themeStatus.textContent = error.message; })
        .finally(function () { themeBusy = false; theme.disabled = false; });
    });
    if (language && bridge.setLanguage) language.addEventListener('change', function () {
      if (languageBusy) return;
      languageBusy = true; language.disabled = true;
      languageStatus.textContent = tr('正在保存语言…', 'Saving language…');
      bridge.setLanguage(language.value).then(function (result) {
        if (!result || !result.ok) throw new Error(result && result.message || tr('语言保存失败，请重试。', 'Could not save the language. Try again.'));
        savedLanguage = result.language; language.value = savedLanguage; sync(result);
      }).catch(function (error) { language.value = savedLanguage; languageStatus.textContent = error.message; })
        .finally(function () { languageBusy = false; language.disabled = false; });
    });
  }
  function start() { Promise.resolve(window.OpenBotI18n && window.OpenBotI18n.ready).then(mount); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
