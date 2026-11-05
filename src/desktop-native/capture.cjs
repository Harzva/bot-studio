'use strict';
const {MacAppCapture}=require('./lib/app-observation-macos.cjs');
const {WinAppCapture}=require('./lib/app-observation-win32.cjs');
const {MacRecordingBackend}=require('./lib/app-recording-native.cjs');
const {verifiedHelper}=require('../desktop-plugin-helper');

// The optional package supplies signed external executables/data; only these
// host-owned definitions receive Electron objects or approval/lifecycle callbacks.
function createNativeCapture({record,electron,getWindow,getRecordingWindow=getWindow,isDemoBusy=()=>false,closeDemo=async()=>{}}){
  const capture=process.platform==='win32'?new WinAppCapture({electron}):new MacAppCapture({electron,scriptPath:verifiedHelper(record,'application-observer')});
  const recording=new MacRecordingBackend({electron,capture,getWindow:getRecordingWindow,helperPath:verifiedHelper(record,'recording')});
  let closed=false,closing;
  return {
    capture,recording,
    get busy(){return capture.busy||recording.active||recording.blocked||isDemoBusy();},
    async captureSelf(window,{signal,guard=()=>{}}={}){
      const check=async()=>{
        if(closed||signal?.aborted)throw new Error('Capture closed');await guard();
        if(window!==getWindow()||window?.isDestroyed()||!window?.isVisible()||window?.isMinimized())throw new Error('Host window unavailable');
      };
      await check();const image=await window.webContents.capturePage();await check();
      if(!image||image.isEmpty())throw new Error('Captured image is empty');
      return {image,metadata:{sourceLabel:'OpenBot',targetName:'OpenBot'}};
    },
    async loadDemoComponents(){
      if(closed)throw new Error('Capture closed');
      const [action,director,adapters,timing]=await Promise.all([import('./demo/action/index.mjs'),import('./demo/director/index.mjs'),import('./demo/adapters/index.mjs'),import('./demo/timing.mjs')]);
      if(closed)throw new Error('Capture closed');
      return {components:{...action,...director,...adapters,...timing},helperPath:verifiedHelper(record,'demo-ax')};
    },
    close(){
      if(closing)return closing;closed=true;
      closing=(async()=>{
        await closeDemo();const results=await Promise.allSettled([recording.close(),capture.close()]);
        const errors=results.filter(r=>r.status==='rejected').map(r=>r.reason);if(errors.length)throw new AggregateError(errors,'Capture cleanup incomplete');
      })();closing.catch(()=>{closing=null;});return closing;
    }
  };
}
module.exports={createNativeCapture};
