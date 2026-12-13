'use strict';
// Synthetic protocol peer; not a production entry point.
const fs=require('node:fs');
const {StdioServerTransport}=require('@modelcontextprotocol/sdk/server/stdio.js');
const {createBoundVaultHistoryMcpServer}=require('../../src/bound-vault-history-mcp');
const messageId='vault-history-'+'b'.repeat(40);
const binding={spaceId:'personal',threadId:'fixture-host'};
let searches=0;
const server=createBoundVaultHistoryMcpServer({
  resolveCurrentGrant:()=>process.argv[2]&&fs.existsSync(process.argv[2])?null:({historyRead:true,scopeRevision:0,binding}),
  service:{
    searchBoundImportedHistory(input,got){
      if(got!==binding||input.spaceId!=='personal')throw Error('wrong fixture binding');
      searches++;
      return {available:true,hasMore:false,results:[{threadId:'fixture-host',messageId,snippet:'synthetic '+searches,matchCount:1}]};
    },
    readBoundImportedHistoryAnchor(input,got){
      if(got!==binding||input.threadId!=='fixture-host'||input.anchor!==messageId)throw Error('outside fixture');
      return {ok:true,threadId:input.threadId,messageId,text:'synthetic stdio text',sourceType:'untrusted-history-data'};
    },
  },
});
server.connect(new StdioServerTransport()).catch(()=>{process.exitCode=1;});
