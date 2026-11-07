'use strict';
const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('openbotPet',{
  state:()=>ipcRenderer.invoke('companion:pet-state'),
  open:botId=>ipcRenderer.invoke('companion:pet-open',typeof botId==='string'?botId:undefined),
  hide:()=>ipcRenderer.invoke('companion:pet-hide'),
  recallAll:()=>ipcRenderer.invoke('companion:pet-recall-all'),
  dock:edge=>ipcRenderer.invoke('companion:pet-dock',edge),
  expand:expanded=>ipcRenderer.invoke('companion:pet-expand',expanded),
  move:(dx,dy,mode)=>ipcRenderer.invoke('companion:pet-move',dx,dy,mode==='move'?'move':mode==='fling'?'fling':(mode==='end'||mode===true)),
  attention:action=>ipcRenderer.invoke('companion:pet-attention',typeof action==='string'?action:'touch'),
  feedFile:data=>ipcRenderer.invoke('companion:pet-feed-file',data),
  triggerChase:()=>ipcRenderer.invoke('companion:pet-trigger-chase'),
  onUpdate:cb=>{if(typeof cb!=='function')return ()=>{};const handler=(_event,state)=>cb(state);ipcRenderer.on('companion:pet-update',handler);return ()=>ipcRenderer.removeListener('companion:pet-update',handler);}
});
