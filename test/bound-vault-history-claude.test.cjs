'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {spawn}=require('node:child_process');
const bin=process.env.BOTSTUDIO_CLAUDE_PROBE_BIN;

test('Claude CLI loopback advertises scoped history only in an explicitly provisioned blank profile',{timeout:25000,skip:!bin},async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'botstudio-vault-claude-')));
 const cliConfig=path.join(root,'mcp.json'),revoked=path.join(root,'fixture-revoked');
 const fixture=path.join(__dirname,'fixtures','bound-vault-mcp-stdio.cjs');
 fs.writeFileSync(cliConfig,JSON.stringify({mcpServers:{history:{command:process.execPath,args:[fixture,revoked]}}}),{mode:0o600});
 const rows=[];let target='off';
 const server=http.createServer(async(req,res)=>{
  if(new URL(req.url,'http://test').pathname!=='/v1/messages'||req.method!=='POST')return res.writeHead(404).end();
  let size=0;const chunks=[];
  for await(const c of req){size+=c.length;if(size>800000)return req.destroy();chunks.push(c);}
  const body=JSON.parse(Buffer.concat(chunks));
  const tools=(body.tools||[]).map(x=>x.name);
  const search='mcp__history__search_sessions';
  const response=body.messages.flatMap(x=>Array.isArray(x.content)?x.content:[]).filter(x=>x.type==='tool_result').at(-1);
  const serial=rows.length+1;
  rows.push({target,tools,response:response?JSON.stringify(response):null});
  const call=target!=='off'&&tools.includes(search)&&!response;
  if(target==='revoked'&&call)fs.writeFileSync(revoked,'revoked',{mode:0o600});
  const init={id:'msg_fixture_'+serial,type:'message',role:'assistant',model:'claude-sonnet-4-6',
   content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:2,output_tokens:0}};
  const events=[['message_start',{message:init}],
   ['content_block_start',{index:0,content_block:call?{type:'tool_use',id:'toolu_history_probe',name:search,input:{}}:{type:'text',text:''}}],
   ['content_block_delta',{index:0,delta:call?{type:'input_json_delta',partial_json:'{"query":"synthetic"}'}:{type:'text_delta',text:response?'TOOL_ROUNDTRIP':'NO_TOOL'} }],
   ['content_block_stop',{index:0}],['message_delta',{delta:{stop_reason:call?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:4}}],
   ['message_stop',{}]];
  res.writeHead(200,{'content-type':'text/event-stream'});
  for(const [type,v] of events)res.write('event: '+type+'\ndata: '+JSON.stringify({type,...v})+'\n\n');
  res.end();
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(root,{recursive:true,force:true});});
 async function turn(mode,config){
  const work=path.join(root,mode);fs.mkdirSync(work,{mode:0o700});target=mode;
  const base='http://127.0.0.1:'+server.address().port,deny='http://127.0.0.1:1';
  const env={PATH:'/usr/bin:/bin',HOME:work,CLAUDE_CONFIG_DIR:work,CI:'true',
   HTTP_PROXY:deny,HTTPS_PROXY:deny,ALL_PROXY:deny,NO_PROXY:'127.0.0.1,localhost',
   DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',
   CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',CLAUDE_CODE_MAX_RETRIES:'0',
   ANTHROPIC_API_KEY:'sk-ant-fixture-only',ANTHROPIC_BASE_URL:base};
  const cmd=['--print','--verbose','--output-format','stream-json','--model','claude-sonnet-4-6',
   '--setting-sources','','--strict-mcp-config','--tools','','--no-session-persistence'];
  if(config)cmd.push('--mcp-config',config,'--allowedTools','mcp__history__search_sessions,mcp__history__read_session_anchor');
  cmd.push('--','Synthetic user-approved read-only fixture');
  const child=spawn(bin,cmd,{cwd:work,env,stdio:['ignore','pipe','pipe']});
  let out='',err='';
  for(const [pipe,write] of [[child.stdout,s=>out+=s],[child.stderr,s=>err+=s]]){pipe.setEncoding('utf8');pipe.on('data',write);}
  const watchdog=setTimeout(()=>child.kill('SIGKILL'),8000);
  const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve)}).finally(()=>clearTimeout(watchdog));
  assert.equal(code,0,err.slice(0,600));
  return out.trim().split('\n').map(JSON.parse).findLast(x=>x.type==='result')?.result;
 }
 assert.equal(await turn('off'), 'NO_TOOL');
 assert.equal(rows.length,1);
 assert.equal(rows[0].tools.some(x=>x.includes('history')),false);
 assert.equal(await turn('on',cliConfig),'TOOL_ROUNDTRIP');
 const on=rows.filter(x=>x.target==='on');
 assert.equal(on.length,2);
 assert.deepEqual(on[0].tools.filter(n=>n.startsWith('mcp__')).sort(),['mcp__history__read_session_anchor','mcp__history__search_sessions']);
 assert.ok(on[1].response?.includes('synthetic 1')&&on[1].response?.includes('untrusted-history-data'));
 assert.equal(on[0].tools.some(x=>['Bash','Read','Write','WebFetch'].includes(x)),false);
 assert.equal(await turn('revoked',cliConfig),'TOOL_ROUNDTRIP');
 const revokedRows=rows.filter(x=>x.target==='revoked');
 assert.equal(revokedRows.length,2);
 assert.ok(revokedRows[1].response?.includes('HISTORY_READ_UNAVAILABLE'));
 assert.equal(revokedRows[1].response?.includes('synthetic 1'),false);
 console.log('VAULT_REAL_CLAUDE_RECEIPT',JSON.stringify({withoutGrantTool:false,approvedToolCount:2,toolRoundTrip:true,revocationCheckedBeforeRead:true,realProvider:false}));
});
