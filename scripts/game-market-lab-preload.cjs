'use strict';
const {contextBridge,ipcRenderer}=require('electron');
const api={};for(const method of ['list','install','import','uninstall','start','step','play','stop','view'])api['gameMarket'+method[0].toUpperCase()+method.slice(1)]=r=>ipcRenderer.invoke('game-market:'+method,r);
// Other marketplace domains are explicit empty fixtures in this component lab.
api.marketTemplates=async()=>({ok:true,data:{entries:[],sources:[],failures:[]}});
api.marketInstallStatus=async()=>({ok:true,data:[]});api.supervisionList=async()=>({ok:true,data:[]});
contextBridge.exposeInMainWorld('gameLabBridge',api);
