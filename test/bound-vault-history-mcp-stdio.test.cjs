'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');

test('separate-process MCP exposes only approved read tools over stdio', {timeout:18000}, async t=>{
  const fixture=path.join(__dirname,'fixtures','bound-vault-mcp-stdio.cjs');
  const client=new Client({name:'fixture-stdio',version:'1.0.0'});
  const transport=new StdioClientTransport({command:process.execPath,args:[fixture],stderr:'pipe',env:{PATH:'/usr/bin:/bin'}});
  t.after(()=>client.close());
  await client.connect(transport);
  const listed=await client.listTools();
  assert.equal(listed.tools.length,2);
  assert.ok(listed.tools.every(x=>x.annotations.readOnlyHint===true));
  const call=(name,args)=>client.callTool({name,arguments:args});
  const search=await call('search_sessions',{query:'synthetic'});
  const hit=JSON.parse(search.content[0].text).results[0];
  assert.equal(hit.snippet,'synthetic 1');
  const read=await call('read_session_anchor',{threadId:hit.threadId,messageId:hit.messageId});
  assert.equal(JSON.parse(read.content[0].text).text,'synthetic stdio text');
  assert.equal((await call('read_session_anchor',{threadId:'unapproved',messageId:hit.messageId})).isError,true);
  assert.equal((await call('search_sessions',{query:'synthetic',spaceId:'other'})).isError,true);
});
