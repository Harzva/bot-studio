'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {codexAppServerBinary}=require('../src/codex-app-server-runtime');

test('App Server prefers the installed desktop binary without changing PATH CLI discovery',()=>{
 const selected='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
 assert.equal(codexAppServerBinary({PATH:''},{home:'/owned-home',platform:'darwin',exists:p=>p===selected}),selected);
});
test('an explicit host binary override has no silent fallback when missing',()=>{
 assert.equal(codexAppServerBinary({OPENBOT_CODEX_APP_SERVER_BIN:'/owned/missing'},{exists:()=>false}),'');
 assert.equal(codexAppServerBinary({OPENBOT_CODEX_APP_SERVER_BIN:'/owned/fixture'},{exists:()=>true}),'/owned/fixture');
 assert.equal(codexAppServerBinary({OPENBOT_CODEX_APP_SERVER_BIN:'relative'},{exists:()=>true}),'');
});
test('non-mac hosts do not inspect macOS bundles',()=>{
 assert.equal(codexAppServerBinary({PATH:''},{platform:'linux',exists:()=>{throw new Error('must not inspect bundles');}}),'');
});
