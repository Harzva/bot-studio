'use strict';
// A grant is tied to the originating main window and renderer document.
function createOpenScreenWindowLease(window,getCurrentWindow){
  if(!window||window.isDestroyed()||!window.webContents||window.webContents.isDestroyed())throw Object.assign(new Error('窗口不可用'),{code:'OPENSCREEN_WINDOW'});
  const contents=window.webContents,controller=new AbortController();
  const abort=()=>controller.abort();
  const navigation=(_event,_url,_inPlace,isMainFrame)=>{if(isMainFrame!==false)abort();};
  contents.on('did-start-navigation',navigation);contents.on('render-process-gone',abort);contents.on('destroyed',abort);window.on('closed',abort);window.on('close',abort);
  function guard(){controller.signal.throwIfAborted();if(getCurrentWindow()!==window||window.isDestroyed()||window.webContents!==contents||contents.isDestroyed()) {abort();controller.signal.throwIfAborted();}}
  function dispose(){contents.removeListener('did-start-navigation',navigation);contents.removeListener('render-process-gone',abort);contents.removeListener('destroyed',abort);window.removeListener('closed',abort);window.removeListener('close',abort);}
  return {signal:controller.signal,guard,dispose};
}
async function runOpenScreenProcess({window,getCurrentWindow,host,scope,invoke,guard,approve}){
  const lease=createOpenScreenWindowLease(window,getCurrentWindow);let grant;
  try{lease.guard();grant=await host.prepareOutput(scope,{signal:lease.signal});lease.guard();if(!grant)return {canceled:true};
    const result=await invoke({signal:lease.signal,guard:()=>{lease.guard();guard();},approve:async details=>{lease.guard();const accepted=await approve(window,details);lease.guard();return accepted;}});
    lease.guard();return result;
  }finally{if(grant)host.discardOutput(grant);lease.dispose();}
}
module.exports={createOpenScreenWindowLease,runOpenScreenProcess};
