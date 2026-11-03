'use strict';
const methods=new Set(['overview','open-connection','open-desktop','open-workspace']);
exports.createPlugin=async()=>({
  async invoke(method,input,context){
    if(!methods.has(method))throw new Error('Unsupported NAS method');
    return context.call('nas.'+method,input);
  },
  // Closing the plugin only cancels its host invocation. Shared NAS nodes and
  // BOT desktops belong to the host and stay running.
  async close(){}
});
