'use strict';
const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('openbotSkinMaterials', {
  status: () => ipcRenderer.invoke('skin-materials:status'),
  onChanged(callback) {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('skin-materials:changed', listener);
    return () => ipcRenderer.removeListener('skin-materials:changed', listener);
  }
});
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
  meetingPanel:open=>ipcRenderer.invoke('companion:meeting-panel',Boolean(open)),
  meetingTargets:()=>ipcRenderer.invoke('companion:meeting-targets'),
  meetingStart:input=>ipcRenderer.invoke('companion:meeting-start',input&&typeof input==='object'?input:{}),
  meetingStop:()=>ipcRenderer.invoke('companion:meeting-stop'),
  meetingMode:(mode,outputDeviceUid)=>ipcRenderer.invoke('companion:meeting-mode',typeof mode==='string'?mode:'copilot',typeof outputDeviceUid==='string'?outputDeviceUid:null),
  meetingAskCue:prompt=>ipcRenderer.invoke('companion:meeting-ask-cue',typeof prompt==='string'?prompt:''),
  meetingShareLink:input=>ipcRenderer.invoke('companion:meeting-share-link',input&&typeof input==='object'?input:{}),
  meetingLiveDemo:input=>ipcRenderer.invoke('companion:meeting-live-demo',input&&typeof input==='object'?input:{}),
  meetingStopTakeover:()=>ipcRenderer.invoke('companion:meeting-stop-takeover'),
  meetingSwitchBot:botId=>ipcRenderer.invoke('companion:meeting-switch-bot',typeof botId==='string'?botId:''),
  meetingQuickAttach:input=>ipcRenderer.invoke('companion:meeting-quick-attach',input&&typeof input==='object'?input:{}),
  meetingPlaybookDemo:input=>ipcRenderer.invoke('companion:meeting-playbook-demo',input&&typeof input==='object'?input:{}),
  meetingVoiceCall:botId=>ipcRenderer.invoke('companion:meeting-voice-call',typeof botId==='string'?botId:''),
  meetingCloud:input=>ipcRenderer.invoke('companion:meeting-cloud',input&&typeof input==='object'?input:{}),
  openPermissionGuide:service=>ipcRenderer.invoke('companion:open-permission-guide',typeof service==='string'?service:'screen_capture'),
  onSystemPermissionsChanged:cb=>{if(typeof cb!=='function')return ()=>{};const handler=(_event,status)=>cb(status);ipcRenderer.on('system-permissions:changed',handler);return ()=>ipcRenderer.removeListener('system-permissions:changed',handler);},
  onUpdate:cb=>{if(typeof cb!=='function')return ()=>{};const handler=(_event,state)=>cb(state);ipcRenderer.on('companion:pet-update',handler);return ()=>ipcRenderer.removeListener('companion:pet-update',handler);}
});
