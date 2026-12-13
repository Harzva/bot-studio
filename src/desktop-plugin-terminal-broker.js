'use strict';

const {inputs,outputs,capabilities}=require('./desktop-plugin-terminal-protocol');
const {canonical,validateValue}=require('./desktop-plugin-contract');
const failure=message=>Object.assign(new Error(message),{code:'DESKTOP_PLUGIN_TERMINAL_SCOPE'});
function createDesktopTerminalBroker({native,resolveScope}={}){
  if(!native||typeof resolveScope!=='function')throw new TypeError('Native terminal host and scope resolver are required');
  const owners=new Map();
  function checkedScope(ctx){
    ctx.assertCurrent();const actual=resolveScope(ctx.scope.botId);
    if(ctx.pluginId!=='superterminal'||!actual||actual.botId!==ctx.scope.botId||actual.cwd!==ctx.scope.cwd)throw failure('BOT terminal workspace or extension owner changed');
    return actual;
  }
  return Object.fromEntries(Object.keys(inputs).map(op=>['terminal.'+op,{capability:capabilities[op],input:inputs[op],output:outputs[op],async invoke(input,ctx){
    const scope=checkedScope(ctx),key=ctx.pluginId+':'+ctx.epoch;
    if(!owners.has(key)){
      // The lease owns backend initialization as well as native PTYs. An idle
      // initialized backend drains during update without appearing as live work.
      const close=ctx.own(async()=>{await (native.suspend?native.suspend():native.disable());owners.delete(key);},{busy:()=>native.isBusy()});owners.set(key,close);
    }
    if(!(await native.status()).installed){checkedScope(ctx);await native.install();}
    checkedScope(ctx);if(!(await native.status()).enabled)await native.enable({signal:ctx.signal,guard:()=>checkedScope(ctx)});
    checkedScope(ctx);
    const result=await native.invoke(scope,op==='settings-update'?'settingsUpdate':op,input,{signal:ctx.signal,guard:()=>checkedScope(ctx)});
    checkedScope(ctx);
    if(op==='commands'){
      // Keep a bounded IPC transcript, with explicit truncation. The native
      // journal remains intact and is never an execution/retry instruction.
      while(Buffer.byteLength(JSON.stringify(result))>512*1024&&result.records.length){result.records.shift();result.truncated=true;}
    }
    canonical(result);return validateValue(outputs[op],result);
  }}]));
}
module.exports={createDesktopTerminalBroker};
