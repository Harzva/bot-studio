'use strict';
const methods=new Set(['status','connect','disconnect','search','read','save','export-reflection','export-index','open','search-notes','sync','auto-sync','session-save','session-read','session-search']);
exports.createPlugin=()=>({async invoke(method,input,context){
 if(!methods.has(method))throw Error('Unknown Obsidian method');
 context.signal?.throwIfAborted();
 const reply=await context.call('obsidian.'+method,input);
 context.signal?.throwIfAborted();
 return JSON.parse(reply.json);
}});
