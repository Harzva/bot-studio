'use strict';
const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('openbotPet',{
  state:()=>ipcRenderer.invoke('companion:pet-state'),
  open:botId=>ipcRenderer.invoke('companion:pet-open',typeof botId==='string'?botId:undefined),
  hide:()=>ipcRenderer.invoke('companion:pet-hide'),
  dock:edge=>ipcRenderer.invoke('companion:pet-dock',edge),
  expand:expanded=>ipcRenderer.invoke('companion:pet-expand',expanded),
  move:(dx,dy,mode)=>ipcRenderer.invoke('companion:pet-move',dx,dy,mode==='move'?'move':mode==='fling'?'fling':(mode==='end'||mode===true)),
  attention:action=>ipcRenderer.invoke('companion:pet-attention',typeof action==='string'?action:'touch'),
  onUpdate:cb=>{if(typeof cb!=='function')return ()=>{};const handler=(_event,state)=>cb(state);ipcRenderer.on('companion:pet-update',handler);return ()=>ipcRenderer.removeListener('companion:pet-update',handler);}
});
