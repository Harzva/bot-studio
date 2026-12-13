'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mcpHud', {
  state: () => ipcRenderer.invoke('mcp-hud:state'),
  setExpanded: (expanded) => ipcRenderer.invoke('mcp-hud:set-expanded', Boolean(expanded)),
  setPinned: (pinned) => ipcRenderer.invoke('mcp-hud:set-pinned', Boolean(pinned)),
  hide: () => ipcRenderer.invoke('mcp-hud:hide'),
  move: (dx, dy, phase) => {
    if (dx && typeof dx === 'object') {
      return ipcRenderer.invoke(
        'mcp-hud:move',
        Number(dx.dx) || 0,
        Number(dx.dy) || 0,
        typeof dx.phase === 'string' ? dx.phase : 'move'
      );
    }
    return ipcRenderer.invoke(
      'mcp-hud:move',
      Number(dx) || 0,
      Number(dy) || 0,
      typeof phase === 'string' ? phase : 'move'
    );
  },
  focusBot: (botId) => ipcRenderer.invoke('mcp-hud:focus-bot', typeof botId === 'string' ? botId : ''),
  openMain: (botId) => ipcRenderer.invoke('mcp-hud:open-main', typeof botId === 'string' ? botId : undefined),
  cancelTask: (taskId) => ipcRenderer.invoke('mcp-hud:cancel-task', typeof taskId === 'string' ? taskId : ''),
  onUpdate: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('mcp-hud:update', listener);
    return () => ipcRenderer.removeListener('mcp-hud:update', listener);
  },
});
