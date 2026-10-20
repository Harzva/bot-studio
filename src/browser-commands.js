'use strict';

// Shared by the trusted workbench and authenticated Node channel. Callers
// remain responsible for session authentication, scope and durable auditing.
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
async function browserState(screens, botId, options = { actor: 'human' }) {
  const initial = screens.status(botId);
  if (!initial.ok || !initial.running) return { ...initial, tabs: [], files: [], dialog: null };
  const tabs = await screens.browserTabs(botId, options);
  if (!tabs.ok) return tabs;
  const files = await screens.browserFiles(botId, options);
  if (!files.ok) return files;
  const current = screens.status(botId);
  if (current.generation !== tabs.generation || current.inputRevision !== tabs.inputRevision ||
      current.generation !== files.generation || current.inputRevision !== files.inputRevision) {
    return { ok: false, code: 'STALE_SCREEN', message: '浏览器状态已变化，请重新读取' };
  }
  return { ...current, sessionId: tabs.sessionId, browserKey: tabs.browserKey,
    tabs: tabs.tabs || [], activeTabId: tabs.activeTabId, files: files.files || [], dialog: tabs.dialog || null };
}
function commandAction(command) {
  if (!command || typeof command !== 'object' || Array.isArray(command)) fail('BAD_BROWSER_COMMAND', '浏览器命令无效');
  if (['back', 'forward', 'reload'].includes(command.type)) return { type: 'tab', command: command.type };
  if (['tab', 'new-tab', 'close-tab'].includes(command.type)) {
    const operation = { tab: 'select', 'new-tab': 'new', 'close-tab': 'close' }[command.type];
    const pageId = command.pageId || command.tabId;
    if (operation !== 'new' && (typeof pageId !== 'string' || pageId.length > 160)) fail('BAD_BROWSER_COMMAND', '标签页标识无效');
    if (command.url !== undefined) {
      let url; try { url = new URL(command.url); } catch (_) { fail('BAD_URL', '浏览器地址无效'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) fail('BAD_URL', '浏览器只允许不含凭据的 http/https 地址');
    }
    return { type: 'tab', command: operation, ...(pageId ? { pageId } : {}), ...(command.url ? { url: command.url } : {}) };
  }
  if (command.type === 'dialog') {
    if (typeof command.accept !== 'boolean') fail('BAD_BROWSER_COMMAND', '对话框处理方式无效');
    const promptText = command.promptText ?? command.text;
    if (promptText !== undefined && (typeof promptText !== 'string' || promptText.length > 2000)) fail('BAD_BROWSER_COMMAND', '对话框输入过长');
    return { type: 'dialog', accept: command.accept, ...(promptText === undefined ? {} : { promptText }) };
  }
  if (command.type === 'upload') {
    const artifactId = command.artifactId || command.fileId;
    if (typeof artifactId !== 'string' || typeof command.ref !== 'string' || artifactId.length > 160 || command.ref.length > 160) fail('BAD_BROWSER_COMMAND', '请选择当前会话已登记的附件与网页字段');
    return { type: 'upload', artifactId, ref: command.ref, ...(command.snapshotId ? { snapshotId: command.snapshotId } : {}) };
  }
  fail('BAD_BROWSER_COMMAND', '未开放此浏览器命令');
}
async function browserCommand(screens, botId, command, options = { actor: 'human' }) {
  if (command?.type === 'state') return browserState(screens, botId, options);
  const action = commandAction(command);
  const before = screens.status(botId);
  if (!before.running || before.owner !== 'human') return { ok: false, code: 'SCREEN_NOT_TAKEN_OVER', message: '请先接管浏览器再操作' };
  const result = await screens.browserAct(botId, action, options);
  if (!result.ok) return result;
  const state = await browserState(screens, botId, options);
  if (!state.ok) return { ...result, requiresObservation: true, stateError: state.code };
  return { ...result, ...state };
}
module.exports = { browserState, commandAction, browserCommand };
