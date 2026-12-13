'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// These routes all take one input. The channel is chosen in the preload
// world. Neither the route selector nor a raw IPC event may reach the page.
const bindings = {
  recallConversations:'unified-workspace:recall-conversations',
  formDraftSuggest:'forms:suggest-draft',
  mcpHudSetEnabled:'mcp-hud:set-enabled', mcpHudShow:'mcp-hud:show',
  mcpAppListApps:'mcp-app:list-apps', mcpAppOpenView:'mcp-app:open-view',
  mcpAppShowView:'mcp-app:show-view', mcpAppHideView:'mcp-app:hide-view',
  mcpAppCloseView:'mcp-app:close-view', mcpAppRpc:'mcp-app:rpc',
  inspectExecutor:'executors:inspect', inspectExecutorSettings:'executors:inspect-settings',
  getExecutorAssets:'executors:assets', listExecutorModels:'executors:models',
  getExecutorConfiguration:'executors:configuration', initializeExecutor:'executors:initialize',
  authenticateExecutor:'executors:authenticate', configureExecutor:'executors:configure',
  switchExecutor:'executors:switch', stopExecutor:'executors:stop', resolveExecutor:'executors:resolve',
  listBotShortcuts:'bot-shortcuts:list', addBotShortcutFiles:'bot-shortcuts:add-files',
  addBotShortcutUrl:'bot-shortcuts:add-url', addBotShortcutFeature:'bot-shortcuts:add-feature',
  renameBotShortcut:'bot-shortcuts:rename', moveBotShortcut:'bot-shortcuts:move',
  removeBotShortcut:'bot-shortcuts:remove', openBotShortcut:'bot-shortcuts:open',
  claudeRouteCurrent:'claude-route:current', claudeRouteStatus:'claude-route:status',
  claudeRouteSelect:'claude-route:select'
};

function fixture() {
  const exposed = Object.create(null);
  const ipcRenderer = new EventEmitter();
  const contextBridge = {exposeInMainWorld(key,value){ exposed[key] = value; }};
  const source = fs.readFileSync(path.join(__dirname,'../preload.js'),'utf8');
  vm.runInNewContext(source,{
    require(name){ assert.equal(name,'electron'); return {ipcRenderer,contextBridge}; },
    process:{platform:'darwin',argv:[]}
  });
  return {api:exposed.grokbot,ipcRenderer};
}

test('all 32 one-input desktop bindings retain their fixed channel and discard extra arguments',async()=>{
  const {api,ipcRenderer}=fixture();
  const calls=[], receipt={ok:true};
  assert.equal(Object.keys(bindings).length,32);
  assert.equal(api.requestFor,undefined);
  assert.equal(api.ipcRenderer,undefined);
  ipcRenderer.invoke=async(...args)=>{ calls.push(args); return receipt; };
  for(const [method,channel] of Object.entries(bindings)) {
    const input=Object.freeze({id:'example',channel:'ignored'});
    assert.equal(await api[method](input,'extra'),receipt,method);
    assert.deepEqual(calls.splice(0),[[channel,input]],method);
  }
});

test('Claude route listeners receive just the change and can unsubscribe independently',()=>{
  const {api,ipcRenderer}=fixture();
  const seen=[], event={sender:{}}, detail=Object.freeze({botId:'example',revision:2});
  const close=api.onClaudeRouteChanged((...args)=>seen.push(args));
  const other=api.onClaudeRouteChanged(()=>seen.push('other'));
  ipcRenderer.emit('claude-route:changed',event,detail);
  close();
  close();
  ipcRenderer.emit('claude-route:changed',event,detail);
  other();
  assert.deepEqual(seen,[[detail],'other','other']);
  assert.equal(ipcRenderer.listenerCount('claude-route:changed'),0);
});
