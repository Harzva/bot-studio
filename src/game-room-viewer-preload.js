'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('roomCapture',Object.freeze({
  snapshot:()=>ipcRenderer.invoke('game-room-viewer:snapshot'),
  stop:()=>ipcRenderer.invoke('game-room-viewer:stop'),
  onChanged:callback=>{
    if(typeof callback!=='function')throw new TypeError('callback required');
    const listener=(_event,value)=>callback(value);ipcRenderer.on('game-room-viewer:changed',listener);
    return ()=>ipcRenderer.removeListener('game-room-viewer:changed',listener);
  }
}));
