'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const LIMIT = 1024 * 1024;
const FIELDS = ['hostId', 'screenDriverId', 'screenId', 'generation', 'inputRevision'];
const target = value => Object.fromEntries(FIELDS.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

// Files cross this boundary only through the native picker or a checked desktop
// Workspace name. No renderer-provided local path is ever opened or written.
function registerDesktopWorkbench({ handle, remote, bot, isRemote, assertOpen, getWindow, dialog }) {
  function validate(request) {
    assertOpen();
    const id = String(request?.botId || '');
    bot(id);
    if (!isRemote(id)) fail('DESKTOP_REMOTE_REQUIRED', '完整桌面仅在已配置的云节点运行');
    if (request.screenDriverId !== undefined && request.screenDriverId !== 'linux-desktop') fail('SCREEN_TARGET_MISMATCH', '桌面目标不匹配');
    if (['workspaceId', 'spaceId', 'orgSpaceId', 'instanceId'].some(key => request[key] !== undefined) ||
        request.scope !== undefined && request.scope !== 'personal') fail('DESKTOP_SCOPE_UNAVAILABLE', '空间桌面实例尚未开放');
    return id;
  }
  const safe = fn => async (_event, request = {}) => {
    try { return await fn(validate(request), request); }
    catch (error) {
      return { ok: false, code: error.code || 'DESKTOP_ERROR', message: error.message,
        ...(error.actionApplied ? { actionApplied: true, actionOutcome: error.actionOutcome || 'unknown', requiresObservation: true } : {}) };
    }
  };
  const context = request => ({ ...target(request), screenDriverId: 'linux-desktop' });
  handle('desktop:request', safe((id, request) => {
    if (!['status', 'open', 'capture', 'preview', 'control', 'input', 'launch', 'close', 'permission', 'files'].includes(request.operation)) fail('BAD_ARGS', '桌面操作无效');
    // Preview stays pinned to the personal linux-desktop target and never
    // opens sockets, actors or endpoints to renderer-provided fields.
    if (request.operation === 'preview' && Object.keys(request).some(key => !['botId', 'operation', ...FIELDS].includes(key))) fail('BAD_ARGS', '桌面预览请求包含未开放字段');
    const { operation, ...body } = request;
    return remote.screen(id, operation, { ...body, screenDriverId: 'linux-desktop' });
  }));
  handle('desktop:select-file', safe(async (id, request) => {
    const connection = remote.statusForBot ? remote.statusForBot(id) : remote.status();
    if (!connection.connected) fail('REMOTE_DISCONNECTED', '请先连接执行节点');
    const checkConnection = () => {
      const current = remote.statusForBot ? remote.statusForBot(id) : remote.status();
      if (!current.connected || current.epoch !== connection.epoch || current.host?.id !== connection.host?.id) {
        fail('STALE_SCREEN', '节点连接已变化，请刷新桌面后重新选择文件');
      }
    };
    const before = await remote.screen(id, 'status', context(request));
    checkConnection();
    if (!before.ok) return before;
    if (!before.running || before.owner !== 'human') fail('SCREEN_NOT_TAKEN_OVER', '请先接管桌面再添加文件');
    // Require the frame the user saw, including after the native picker closes.
    for (const key of FIELDS) if (request[key] !== before[key]) fail('STALE_SCREEN', '桌面已变化，请刷新后选择文件');
    const picked = await dialog.showOpenDialog(getWindow(), { title: '添加到云桌面工作目录', properties: ['openFile'] });
    if (picked.canceled || picked.filePaths.length !== 1) return { ok: false, canceled: true, message: '未选择文件' };
    validate(request);
    checkConnection();
    const source = picked.filePaths[0], stat = fs.lstatSync(source);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > LIMIT) fail('DESKTOP_TRANSFER_LIMIT', '请选择不超过 1 MiB 的普通文件');
    const fd = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    let bytes;
    try {
      const opened = fs.fstatSync(fd);
      if (opened.ino !== stat.ino || opened.dev !== stat.dev) fail('DESKTOP_FILE_CHANGED', '所选文件已变化');
      bytes = Buffer.alloc(LIMIT + 1);
      let offset = 0, count;
      do { count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset); offset += count; }
      while (count && offset < bytes.length);
      if (offset > LIMIT) fail('DESKTOP_TRANSFER_LIMIT', '文件超过 1 MiB');
      bytes = bytes.subarray(0, offset);
    } finally { fs.closeSync(fd); }
    checkConnection();
    return remote.screen(id, 'file-write', { ...context(before), name: path.basename(source),
      dataBase64: bytes.toString('base64'), sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
  }));
  handle('desktop:save-file', safe(async (id, request) => {
    if (typeof request.name !== 'string' || request.name !== path.basename(request.name) || request.name.length > 240) fail('BAD_DESKTOP_FILE', '文件名无效');
    const result = await remote.screen(id, 'file-read', { ...context(request), name: request.name });
    if (!result.ok) return result;
    const bytes = Buffer.from(result.dataBase64 || '', 'base64');
    if (bytes.length > LIMIT || bytes.length !== result.size ||
        crypto.createHash('sha256').update(bytes).digest('hex') !== result.sha256) fail('DESKTOP_FILE_CHANGED', '下载内容校验失败');
    const save = await dialog.showSaveDialog(getWindow(), { title: '保存云桌面文件', defaultPath: path.basename(result.name || request.name) });
    if (save.canceled || !save.filePath) return { ok: false, canceled: true, message: '未保存文件' };
    fs.writeFileSync(save.filePath, bytes, { mode: 0o600 });
    return { ok: true, name: path.basename(save.filePath), bytes: bytes.length, sha256: result.sha256 };
  }));
}

module.exports = { registerDesktopWorkbench };
