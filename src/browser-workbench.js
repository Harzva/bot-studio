'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { browserCommand } = require('./browser-commands');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const TARGET = ['hostId', 'screenDriverId', 'screenId', 'generation', 'inputRevision'];
const MAX_TRANSFER = 1024 * 1024;
const targetOf = value => Object.fromEntries(TARGET.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));

function registerBrowserWorkbench({ handle, screens, manager, getWindow, bot, isRemote, remote, assertTarget, assertOpen, dialog, audit, captureUpload = () => () => {} }) {
  let embeddedBot = null;
  const detach = id => {
    const session = manager.sessions.get(id);
    // The native recorder owns presentation until physical shutdown; automatic
    // workbench layout/visibility updates must not remount or hide that window.
    if (session?.recordingLease) { if (embeddedBot === id) embeddedBot = null; return; }
    if (session?.win?.hide) session.win.hide();
    if (session) session.visible = false;
    if (embeddedBot === id) embeddedBot = null;
  };
  const detachAll = () => { if (embeddedBot) detach(embeddedBot); };
  const validate = (id, target = {}) => {
    assertOpen(); bot(id); assertTarget(id, target);
    const current = screens.status(id);
    for (const key of ['generation', 'inputRevision']) {
      if (target[key] !== undefined && current[key] !== target[key]) fail('STALE_SCREEN', '浏览器已变化，请重新读取');
    }
    return current;
  };
  const human = (id, target) => {
    const current = validate(id, target);
    if (!current.running || current.owner !== 'human') fail('SCREEN_NOT_TAKEN_OVER', '请先接管浏览器再操作');
    return current;
  };
  const safe = fn => async (...args) => {
    try {
      const request = args[1];
      if (request && ((request.scope !== undefined && request.scope !== 'personal') ||
          ['workspaceId', 'spaceId', 'orgSpaceId', 'instanceId', 'browserInstanceId'].some(key => request[key] !== undefined))) {
        fail('BROWSER_SCOPE_UNAVAILABLE', '空间实例浏览器入口尚未启用，未使用个人 Bot 的登录资料代替');
      }
      return await fn(...args);
    }
    catch (error) { return { ok: false, code: error.code || 'BROWSER_ERROR', message: error.message,
      ...(error.actionApplied ? { actionApplied: true, requiresObservation: true } : {}),
      ...(error.requiresObservation ? { requiresObservation: true } : {}) }; }
  };
  handle('browser:command', safe(async (_event, request = {}) => {
    const id = String(request.botId || ''); bot(id);
    const command = request.command;
    if (isRemote(id)) return remote.screen(id, command?.type === 'state' ? 'browser-state' : 'browser-command', { ...targetOf(request), command });
    if (command?.type === 'state') { validate(id, request); return browserCommand(screens, id, command, { actor: 'human' }); }
    const before = human(id, request);
    const target = targetOf(before);
    return browserCommand(screens, id, command, { actor: 'human', ...target, beforeDispatch: () => {
      human(id, target);
      audit({ botId: id, ...target, type: 'human-input', name: 'browser_' + command.type });
    } });
  }));
  handle('browser:embed', safe((_event, request = {}) => {
    const id = String(request.botId || ''); bot(id);
    if (manager.sessions.get(id)?.recordingLease) {
      const current = validate(id, request);
      if (embeddedBot === id) embeddedBot = null;
      return { ...current, ok: true, embedded: false, recordingActive: true };
    }
    if (request.visible === false) { detach(id); return { ok: true, embedded: false }; }
    if (isRemote(id)) return { ok: false, code: 'REMOTE_BROWSER_VIEW', message: '节点浏览器通过远端画面接管' };
    const current = human(id, request), session = manager.sessions.get(id), window = getWindow();
    if (!session?.win?.embed || !window || window.isDestroyed()) fail('BROWSER_EMBED_UNAVAILABLE', '当前浏览器无法嵌入');
    const bounds = request.bounds, content = window.getContentBounds(), zoom = window.webContents.getZoomFactor();
    if (!bounds || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key]))) fail('BAD_BROWSER_BOUNDS', '浏览器显示区域无效');
    const scaled = Object.fromEntries(Object.entries(bounds).filter(([key]) => ['x', 'y', 'width', 'height'].includes(key)).map(([key, value]) => [key, Math.round(value * zoom)]));
    if (scaled.x < 0 || scaled.y < 0 || scaled.width < 1 || scaled.height < 1 ||
        scaled.x + scaled.width > content.width || scaled.y + scaled.height > content.height) fail('BAD_BROWSER_BOUNDS', '浏览器显示区域超出工作区');
    if (embeddedBot && embeddedBot !== id) detach(embeddedBot);
    session.win.embed(window, scaled); session.visible = true; embeddedBot = id;
    return { ...current, ok: true, embedded: true };
  }));
  handle('browser:select-upload', safe(async (_event, request = {}) => {
    const id = String(request.botId || ''); bot(id);
    const remoteTarget = isRemote(id);
    const before = remoteTarget ? await remote.screen(id, 'status') : human(id, request);
    if (!before.ok || !before.running || before.owner !== 'human') fail('SCREEN_NOT_TAKEN_OVER', '请先接管浏览器再添加附件');
    const grantUpload = remoteTarget ? null : captureUpload(id);
    const result = await dialog.showOpenDialog(getWindow(), { title: '添加浏览器上传附件', properties: ['openFile'] });
    if (result.canceled || result.filePaths.length !== 1) return { ok: false, canceled: true, message: '未选择附件' };
    const source = result.filePaths[0], name = path.basename(source);
    // A picker-selected path is authorized; a renderer-provided path is never accepted.
    if (remoteTarget) {
      const stat = fs.lstatSync(source);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_TRANSFER) fail('BROWSER_TRANSFER_LIMIT', '当前节点附件传输上限为 1 MiB');
      const fd = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      let bytes;
      try { const opened = fs.fstatSync(fd); if (opened.ino !== stat.ino || opened.dev !== stat.dev) fail('BROWSER_UPLOAD_CHANGED', '附件已变化'); bytes = fs.readFileSync(fd); }
      finally { fs.closeSync(fd); }
      if (bytes.length > MAX_TRANSFER) fail('BROWSER_TRANSFER_LIMIT', '当前节点附件传输上限为 1 MiB');
      return remote.screen(id, 'browser-upload', { ...targetOf(before), expectedRunId: before.runId || '', name, data: bytes.toString('base64') });
    }
    const target = targetOf(before);
    human(id, target);
    const uploaded = await screens.registerBrowserUpload(id, source, { name }, { actor: 'human', ...target, beforeDispatch: () => human(id, target) });
    if (uploaded.ok) grantUpload(uploaded);
    return uploaded;
  }));
  handle('browser:save-download', safe(async (_event, request = {}) => {
    const id = String(request.botId || ''); bot(id);
    const fileId = request.artifactId || request.fileId;
    if (typeof fileId !== 'string' || fileId.length > 160) fail('BROWSER_ARTIFACT_DENIED', '下载附件标识无效');
    const remoteTarget = isRemote(id);
    if (!remoteTarget) validate(id, request);
    const result = remoteTarget
      ? await remote.screen(id, 'browser-download', { ...targetOf(request), artifactId: fileId })
      : await screens.readBrowserDownload(id, fileId, { actor: 'human', ...targetOf(request) });
    if (!result.ok) return result;
    const bytes = remoteTarget ? Buffer.from(result.data || '', 'base64') : result.bytes;
    if (!Buffer.isBuffer(bytes) || (remoteTarget && (bytes.length > MAX_TRANSFER ||
        crypto.createHash('sha256').update(bytes).digest('hex') !== result.sha256))) fail('BROWSER_DOWNLOAD_CHANGED', '下载内容校验失败');
    const save = await dialog.showSaveDialog(getWindow(), { title: '保存浏览器下载', defaultPath: path.basename(result.name || 'download') });
    if (save.canceled || !save.filePath) return { ok: false, canceled: true, message: '未保存附件' };
    fs.writeFileSync(save.filePath, bytes, { mode: 0o600 });
    return { ok: true, name: path.basename(save.filePath), bytes: bytes.length };
  }));
  return { detachAll };
}
module.exports = { registerBrowserWorkbench, MAX_TRANSFER };
