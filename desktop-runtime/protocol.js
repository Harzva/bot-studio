'use strict';

const VIEWPORT = Object.freeze({ width: 1280, height: 820 });
const MAX_FILE_BYTES = 1024 * 1024;
const KEYS = Object.freeze({
  Enter: 'Return', Tab: 'Tab', Escape: 'Escape', Backspace: 'BackSpace',
  Up: 'Up', Down: 'Down', Left: 'Left', Right: 'Right', Space: 'space',
  Delete: 'Delete', Home: 'Home', End: 'End', PageUp: 'Prior', PageDown: 'Next',
  'Shift+Tab': 'shift+Tab', F2: 'F2', F5: 'F5',
  'Ctrl+A': 'ctrl+a', 'Ctrl+S': 'ctrl+s', 'Ctrl+O': 'ctrl+o',
  'Ctrl+N': 'ctrl+n', 'Ctrl+W': 'ctrl+w', 'Ctrl+C': 'ctrl+c',
  'Ctrl+V': 'ctrl+v', 'Ctrl+X': 'ctrl+x', 'Ctrl+Z': 'ctrl+z',
  'Ctrl+L': 'ctrl+l', 'Ctrl+Shift+S': 'ctrl+shift+s',
  'Shift+Ctrl+S': 'ctrl+shift+s', 'Alt+Tab': 'alt+Tab', 'Alt+F4': 'alt+F4'
});
const APPS = Object.freeze(['editor', 'files', 'browser']);
const plain = value => value && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
function fail(message, code = 'BAD_DESKTOP_REQUEST') {
  throw Object.assign(new Error(message), { code });
}
function fields(value, allowed) {
  if (!plain(value) || Object.keys(value).some(key => !allowed.includes(key))) fail('桌面请求包含无效字段');
  return value;
}
function fileName(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 160 ||
      value === '.' || value === '..' || /[/\\\0-\x1f\x7f]/.test(value) || value.startsWith('.')) {
    fail('文件名无效', 'BAD_DESKTOP_FILE');
  }
  return value;
}
function action(value) {
  if (!plain(value)) fail('桌面动作无效');
  if (value.type === 'click') {
    fields(value, ['type', 'x', 'y', 'clickCount', 'button']);
    const { x, y } = value, clickCount = value.clickCount ?? 1, button = value.button ?? 'left';
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 ||
        Math.round(x) >= VIEWPORT.width || Math.round(y) >= VIEWPORT.height ||
        ![1, 2].includes(clickCount) || !['left', 'right', 'middle'].includes(button)) fail('桌面点击无效');
    return { type: 'click', x: Math.round(x), y: Math.round(y), clickCount, button };
  }
  if (value.type === 'type') {
    fields(value, ['type', 'text']);
    if (typeof value.text !== 'string' || !value.text || value.text.length > 2000 || value.text.includes('\0')) fail('桌面文本无效，一次最多 2000 字');
    return { type: 'type', text: value.text };
  }
  if (value.type === 'key') {
    fields(value, ['type', 'key']);
    if (!Object.hasOwn(KEYS, value.key)) fail('桌面不支持此快捷键');
    return { type: 'key', key: value.key };
  }
  if (value.type === 'scroll') {
    fields(value, ['type', 'dy']);
    if (!Number.isFinite(value.dy) || !value.dy || Math.abs(value.dy) > 2000) fail('桌面滚动距离无效');
    return { type: 'scroll', dy: Math.round(value.dy) };
  }
  fail('桌面不支持此动作');
}
module.exports = { VIEWPORT, MAX_FILE_BYTES, KEYS, APPS, plain, fields, fileName, action, fail };
