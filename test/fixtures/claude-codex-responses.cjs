'use strict';
// Deterministic local Responses provider for the installed App Server.
// Use only with a new CODEX_HOME and an isolated loopback HTTP server.
const assert = require('node:assert/strict');
const zlib = require('node:zlib');

const provider = 'studio_local_client_test';
const modelName = 'gpt-5.4';
const directive = '请只回复两个英文字母 OK。';
const next = (tool,args) => ({tool,args});
const setting = (actionId,args) => next('settings_manage',{actionId,json:JSON.stringify(args)});
const peer = args => next('claude_bot',args);

function send(res,num,command) {
  const id = 'm_'+num;
  const message = typeof command === 'string';
  const item = message ?
    {type:'message',role:'assistant',status:'completed',id,content:[{type:'output_text',text:command,annotations:[]}]} :
    {type:'function_call',id:'fc_'+num,call_id:'call_'+num,name:command.name,arguments:JSON.stringify(command.args),
      ...(command.namespace ? {namespace:command.namespace} : {}),status:'completed'};
  const response = {id:'resp_'+num,object:'response',created_at:Math.floor(Date.now()/1000),
    status:'in_progress',model:modelName,output:[],usage:{input_tokens:100,output_tokens:15,total_tokens:115}};
  const event = (type,fields) => res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n');
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
  event('response.created',{response});
  event('response.output_item.added',{output_index:0,item:{...item,status:'in_progress',
    ...(message ? {content:[]} : {arguments:''})}});
  const ref = {item_id:item.id,output_index:0};
  if (message) {
    const part = {...ref,content_index:0};
    event('response.content_part.added',{...part,part:{type:'output_text',text:'',annotations:[]}});
    event('response.output_text.delta',{...part,delta:command});
    event('response.output_text.done',{...part,text:command});
  } else {
    event('response.function_call_arguments.delta',{...ref,delta:item.arguments});
    event('response.function_call_arguments.done',{...ref,arguments:item.arguments});
  }
  event('response.output_item.done',{output_index:0,item});
  event('response.completed',{response:{...response,status:'completed',output:[item]}});
  res.end();
}

function toolResult(input,callId,expectRefusal=false) {
  const outputs = input.filter(e=>e.type==='function_call_output' && e.call_id===callId);
  assert.equal(outputs.length,1,'Expected a single correlated MCP result');
  const content = outputs[0].output;
  const text = Array.isArray(content) ? content.filter((x,i)=>!(i===0 && /^Wall time: [0-9.]+ seconds\s+Output:\s*$/.test(x.text)))
    .map(x=>x.text||'').join('') : content;
  // Accept only a parseable result actually returned to the native planner.
  assert(typeof text==='string','Non-text MCP result');
  const payload=text.replace(/^Wall time: [0-9.]+ seconds\s+Output:\s*/,'');
  if(expectRefusal){
    assert(payload.trim()==='user rejected MCP tool call','Native refusal did not reach the model as a refusal');
    return {refused:true};
  }
  let value;
  try { value=JSON.parse(payload); } catch {
    const reason=/unknown tool/i.test(text)?'unknown tool':/cancel|declin|rejected/i.test(text)?'not approved':
      /pipe|closed|connect/i.test(text)?'transport':/argument/i.test(text)?'schema':'unexpected format';
    throw Error('MCP response was not a JSON object, '+reason);
  }
  assert(typeof value?.ok==='boolean','Missing MCP return status');
  return value;
}
function resolveTool(tools,command) {
  const name = 'mcp__openbot_settings__'+command.tool;
  const simple = tools.find(t=>t.type==='function' && t.name===name);
  if (simple) return {name,args:command.args};
  const ns = tools.find(t=>t.type==='namespace' && ['mcp__openbot_settings','openbot_settings'].includes(t.name));
  if (ns?.tools?.some(t=>t.name===command.tool)) return {name:command.tool,namespace:ns.name,args:command.args};
  throw Error('Codex did not advertise '+command.tool);
}

// Each generator consumes only what the local model received from the MCP
// result. Do not copy a target selection or recipient from the fixture itself.
function* configure(model,mark,final='CONNECTED') {
  const targets = yield setting('settings.describe',{domain:'targets'});
  const candidates = targets?.data?.items?.filter(x=>x.target==='class' && x.name==='墨墨');
  mark('Primary found the requested Bot in the local directory',targets.ok && candidates?.length===1);
  const botId=candidates[0].botId;
  const response = yield setting('claude.route-status',{botId});
  mark('Primary received the installed router model list',response.ok && response.data.models.includes(model));
  mark('Unconfigured target opens without a provider credential',!response.data.current);
  const select = response.data.selection;
  mark('Status returned a selection for this exact target',typeof select==='string' && select.length>0);
  const written = yield setting('claude.route-select',{botId,modelId:model,selection:select});
  mark('Primary selected the route with host approval and actual readback',written.ok && written.data.readback.current===model);
  return final;
}
function* assign(model,mark,instruction=directive,formatted=false) {
  const list = yield peer({action:'list'});
  const bots=list?.data?.bots;
  mark('Ordinary Bot found exactly one eligible Claude Bot',list.ok && bots?.length===1 && bots[0].name==='墨墨' && bots[0].model===model);
  const result = yield peer({action:'ask',recipient:bots[0].recipient,instruction});
  mark('Authenticated MCP callback carried the CLI result to the ordinary Bot',
    result.ok && result.data.reply==='OK' && result.data.recipient===bots[0].recipient);
  return formatted ? '墨墨回复了 '+result.data.reply+'。' : result.data.reply;
}

function* refused(mark) {
  const reply=yield setting('settings.describe',{domain:'targets'});
  mark('Native refusal reached the local provider without returning the directory',reply.refused===true);
  return 'DECLINED';
}

function configFor(base) {
  assert.match(base,/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  const config=['model = '+JSON.stringify(modelName),'model_provider = '+JSON.stringify(provider),
    'cli_auth_credentials_store = "file"','web_search = "disabled"','analytics.enabled = false',
    'check_for_update_on_startup = false','[model_providers.'+provider+']','name = "Studio local test"',
    'base_url = '+JSON.stringify(base),'wire_api = "responses"','requires_openai_auth = false',
    'supports_websockets = false','request_max_retries = 0','stream_max_retries = 0',''].join('\n');
  return config;
}

async function respond(req,res,current,num,origin) {
  assert(current && !current.terminal && num<=10,'Unexpected model request');
  assert.equal(req.method,'POST');
  assert.equal(req.url?.split('?')[0],'/v1/responses');
  assert(!req.headers.authorization,'Local provider must not receive authorization');
  let size=0;const chunks=[];
  for await (const p of req) {size+=p.length;assert(size<4*1024*1024);chunks.push(p);}
  let bytes=Buffer.concat(chunks);
  if(req.headers['content-encoding']==='zstd')bytes=zlib.zstdDecompressSync(bytes,{maxOutputLength:8*1024*1024});
  const body=JSON.parse(bytes);
  assert(body.stream===true && body.model===modelName && Array.isArray(body.input));
  assert(!bytes.includes(origin),'Router location unexpectedly present in planner context');
  const result=current.id ? toolResult(body.input,current.id,current.expectRefusal) : undefined;
  const step=current.steps.next(result);
  current.report.requests++;
  if(step.done) {current.terminal=step.value;send(res,num,step.value);return;}
  if(!current.report.advertised) {
    const own=body.tools.filter(t=>t.name?.includes('openbot_settings') || t.type==='tool_search');
    current.report.advertised=own.map(t=>({type:t.type,name:t.name,tools:t.tools?.map(x=>x.name)}));
  }
  const call=resolveTool(body.tools,step.value);
  current.report.tools.push(step.value.tool==='claude_bot'?'claude_bot.'+call.args.action:call.args.actionId);
  current.id='call_'+num;
  send(res,num,call);
}

module.exports={respond,provider,configFor,modelName,directive,configure,assign,refused};
