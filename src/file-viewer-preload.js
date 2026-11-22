/**
 * 文件查看窗口的preload。请求合法性（发送方必须是查看窗口）由 main.js 校验。
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('openbotViewer', {
  onOpen: (cb) => {
    if (typeof cb !== 'function') return;
    ipcRenderer.on('viewer:open', (_event, payload) => cb(payload));
  },
  reveal: () => ipcRenderer.invoke('viewer:reveal'),
  systemOpen: () => ipcRenderer.invoke('viewer:system-open'),
  readResource: (uri, encoding = 'utf8') => ipcRenderer.invoke('viewer:resource-read', { uri, encoding }),
  writeResource: input => ipcRenderer.invoke('viewer:resource-write', input)
});
