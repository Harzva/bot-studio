'use strict';
const {contextBridge, ipcRenderer} = require('electron');
contextBridge.exposeInMainWorld('openbotBotBar', {
  state: () => ipcRenderer.invoke('botbar:state'),
  open: id => ipcRenderer.invoke('botbar:open', id),
  section: value => ipcRenderer.invoke('botbar:section', value),
  panel: value => ipcRenderer.invoke('botbar:panel', value),
  refreshCollaboration: () => ipcRenderer.invoke('botbar:collaboration-refresh'),
  task: input => ipcRenderer.invoke('botbar:task', input),
  collaborate: input => ipcRenderer.invoke('botbar:collaborate', input),
  hide: () => ipcRenderer.invoke('botbar:hide'),
  configure: input => ipcRenderer.invoke('botbar:configure', input),
  expand: value => ipcRenderer.invoke('botbar:expand', value),
  dock: edge => ipcRenderer.invoke('botbar:dock', edge),
  dragStart: point => ipcRenderer.invoke('botbar:drag-start', point),
  dragMove: point => ipcRenderer.invoke('botbar:drag-move', point),
  dragEnd: cancel => ipcRenderer.invoke('botbar:drag-end', cancel),
  onUpdate(callback) {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('botbar:update', listener);
    return () => ipcRenderer.removeListener('botbar:update', listener);
  }
});
