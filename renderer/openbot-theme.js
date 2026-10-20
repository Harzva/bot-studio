/* Device appearance: nativeTheme drives all existing prefers-color-scheme rules. */
(function () {
  'use strict';
  function mount() {
    var select = document.getElementById('set-theme');
    var status = document.getElementById('set-theme-status');
    var bridge = window.grokbot;
    var saved = 'system';
    var busy = false;
    if (!select || !status) return;
    if (!bridge || !bridge.getAppearance || !bridge.setAppearance) {
      status.textContent = '当前界面跟随系统外观；桌面版可单独选择。';
      return;
    }
    function sync(value) {
      if (!value || !['system', 'light', 'dark'].includes(value.theme)) return;
      saved = value.theme;
      select.value = saved;
    }
    bridge.getAppearance().then(function (value) {
      sync(value);
      select.disabled = false;
    }).catch(function () {
      status.textContent = '无法读取主题，请重新打开应用。';
    });
    if (bridge.onAppearanceChanged) bridge.onAppearanceChanged(function (value) { if (!busy) sync(value); });
    select.addEventListener('change', function () {
      if (busy) return;
      busy = true;
      select.disabled = true;
      status.textContent = '正在保存主题…';
      bridge.setAppearance(select.value).then(function (result) {
        if (!result || !result.ok) throw new Error(result && result.message || '主题保存失败，请重试。');
        sync(result);
        status.textContent = '立即生效，并记住本机选择。';
      }).catch(function (error) {
        select.value = saved;
        status.textContent = error.message || '主题保存失败，请重试。';
      }).finally(function () {
        busy = false;
        select.disabled = false;
      });
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
})();
