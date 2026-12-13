#!/usr/bin/env node
'use strict';
// Opt-in paid test. Uses only synthetic data, the installed Magpie endpoint,
// a fresh profile and an installed CLI. No user chats or passwords are read.
// Unlike the deterministic flow, the model chooses its tools and arguments.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const assert=require('node:assert/strict');
const {fixture,model}=require('./fixtures/claude-gateway.cjs');
const {installedGateway}=require('../src/claude-gateway-repair');
const {createToolPolicy}=require('../src/tools');
const {isSettledTerminal}=require('../src/tasks');
const {SETTINGS_INSTRUCTIONS}=require('../src/native-settings-tools');
assert(process.argv.includes('--live'),'Opt in with --live for a bounded paid provider test');
const bin=process.env.OPENBOT_CLAUDE_CLI||path.join(os.homedir(),'.local/bin/claude');
assert(path.isAbsolute(bin)&&fs.statSync(bin).isFile());
const dir=fs.mkdtempSync(path.join(process.env.OPENBOT_CLAUDE_EVIDENCE||os.tmpdir(),'claude-planner-'));
const evidence={model,started:new Date().toISOString(),profile:'synthetic',approval:'scripted in isolated test',
  toolSelection:'live',calls:0,reads:0,writes:0,consultations:0,records:[],checks:[],inputTokens:0,outputTokens:0};
const fail=code=>Object.assign(new Error(code),{code});
const mark=(name,value)=>{if(!value)throw fail(name);evidence.checks.push(name);};
const persist=()=>fs.writeFileSync(path.join(dir,'receipt.json'),JSON.stringify(evidence,null,2)+'\n',{mode:0o600});
let gateway,available;
async function propose(system,messages,tools) {
  if (evidence.calls>=9 || evidence.inputTokens>32000 || evidence.outputTokens>3700)throw fail('LIMIT');
  const live=await installedGateway();
  if(live.origin!==gateway.origin||live.instance!==gateway.instance)throw fail('GATEWAY_CHANGED');
  const data=JSON.stringify({model,system,messages,tools,max_tokens:520});
  if(data.length>28000||/\/Users\/|\/Volumes\/|127\.0\.0\.1:|Bearer\s+[\w-]{10,}/.test(data))throw fail('INPUT_NOT_ISOLATED');
  evidence.calls++;persist();
  const response=await fetch(live.origin+'/v1/messages',{method:'POST',redirect:'error',signal:AbortSignal.timeout(45000),
    headers:{'content-type':'application/json','anthropic-version':'2023-06-01'},body:data});
  if(response.status!==200)throw fail('PLANNER_HTTP_'+response.status);
  const result=await response.json();
  if(!Array.isArray(result.content)||result.model!==model&&result.model!==model.split('/').slice(1).join('/')&&
      result.model!==model.split('/').pop())throw fail('PLANNER_RESPONSE');
  evidence.inputTokens+=Number(result.usage?.input_tokens)||0;
  evidence.outputTokens+=Number(result.usage?.output_tokens)||0;
  return result.content.filter(c=>['text','tool_use'].includes(c.type));
}
async function interact(f,botId,question,role) {
  const owner=botId==='brain';
  const deps={...f.actor(botId),claudePeerInvoke:f.request(botId)};
  const policy=createToolPolicy({allowedTools:['settings_manage','claude_bot'],signal:f.signal.signal,deps,
    context:{botId,runId:'current-'+botId},callModel:()=>{throw fail('NESTED_MODEL');}});
  const tools=policy.schemas.map(({function:row})=>({name:row.name,description:row.description,input_schema:row.parameters}));
  const system='你是 Bot Studio 的'+role+'。请直接使用可用工具完成用户明确提出的操作。成功与否以工具回执为准。请用简洁中文。'+SETTINGS_INSTRUCTIONS;
  const messages=[{role:'user',content:question}];
  let checked=false,directory=false,targets=false,delegated=false;
  for(let step=0;step<(owner?7:3);step++){
    const answer=await propose(system,messages,tools);
    const operations=answer.filter(block=>block.type==='tool_use');
    const log={actor:botId,step,tools:[],results:[]};evidence.records.push(log);
    if(!operations.length){
      log.outcome='model_stopped_without_action';
      const text=answer.filter(c=>c.type==='text').map(c=>c.text).join('');
      log.needsConsent=/确认|同意|费用|计费/.test(text);
      log.missingTarget=/找不到|没有找到|未找到|哪个/.test(text);
      throw fail('NO_ACTION');
    }
    if(operations.length>3)throw fail('BATCH_LIMIT');
    messages.push({role:'assistant',content:answer});
    const feedback=[];
    for(const op of operations){
      const {name,input}=op;
      if(name==='settings_manage'&&owner){
        const arg=JSON.parse(input.json||'{}');
        if(input.actionId==='settings.describe'){
          log.tools.push('settings.describe.'+(arg.domain==='targets'?'targets':'lookup'));
        }else if(input.actionId==='claude.route-status'&&arg.botId==='ink'){
          log.tools.push('claude.route-status');
        }else if(input.actionId==='claude.route-select'&&arg.botId==='ink'&&arg.modelId===model&&
          checked&&arg.selection===available&&!evidence.writes){
          log.tools.push('claude.route-select');evidence.writes++;
        }else throw fail('OUTSIDE_SETUP_SCOPE');
      } else if(!owner && name==='claude_bot'){
        if(input.action==='list')log.tools.push('claude_bot.list');
        else if(input.action==='ask'&&input.recipient===directory&&!delegated&&
          typeof input.instruction==='string'&&/OK/.test(input.instruction)&&input.instruction.length<=140&&
          !/[\r\n]|https?:|\/|\\|文件|工具|密码|token|secret|key/i.test(input.instruction)){
          log.tools.push('claude_bot.ask');delegated=true;evidence.consultations++;
        } else throw fail('OUTSIDE_CONSULTATION_SCOPE');
      } else throw fail('OUTSIDE_ACTOR_SCOPE');
      const [call]=policy.acceptReply({role:'assistant',content:'',tool_calls:[{id:op.id,type:'function',
        function:{name,arguments:JSON.stringify(input)}}]});
      const result=await policy.executeCall(call);policy.finishBatch();
      const value=JSON.parse(result.content);
      log.results.push({ok:value.ok,code:result.outcome?.code||value.code});persist();
      if(!value.ok)throw fail('TOOL_NOT_AVAILABLE');
      const data=value.data;
      if(input.actionId==='settings.describe'){
        evidence.reads++;
        if(data.items?.some(t=>t.name==='墨墨'&&t.botId==='ink'))targets=true;
      }
      if(input.actionId==='claude.route-status'){
        mark('DISCOVERED_MODEL',data?.models?.includes(model)&&!data.configured);
        checked=true;available=data.selection;
      }
      if(input.actionId==='claude.route-select'){
        mark('PRIMARY_TARGET_DISCOVERED',targets);
        mark('PRIMARY_APPROVED_AND_READ_BACK',data.committed&&data.readback?.current===model&&
          data.modelReplyVerified===false&&f.approvals.length===1);
        return;
      }
      if(input.action==='list'){
        mark('PEER_DIRECTORY_DISCOVERED',data.bots?.length===1&&data.bots[0].name==='墨墨');directory=data.bots[0].recipient;
      }
      if(input.action==='ask'){
        mark('PEER_APPROVED_AND_REPLIED',data.ok&&data.recipient===directory&&data.reply==='OK'&&f.approvals.length===2);
        evidence.reply='OK';
        return;
      }
      feedback.push({type:'tool_result',tool_use_id:op.id,content:result.content});
    }
    messages.push({role:'user',content:feedback});
  }
  throw fail('NO_VERIFIED_EFFECT');
}
async function main(){
  gateway=await installedGateway();
  const f=await fixture(null,{live:true,realCli:bin,dir});
  try{
    mark('FRESH_PROFILE',!f.router.currentRoute('ink').configured&&!(await f.request()({action:'list'})).bots.length);
    await interact(f,'brain','贾维斯，墨墨是 Claude Bot，它还没填密钥。帮它接上我们本机 Magpie 里的 OpenRouter，选 Claude Haiku。','主 Bot 贾维斯');
    mark('ONE_TARGET_ONLY',f.createRouter().currentRoute('ink').current===model&&!f.router.currentRoute('extra').configured);
    await interact(f,'sprout','青禾，请把这项任务转给墨墨，用 Claude 只回复两个字母 OK。','普通 Bot 青禾');
    mark('VERIFIED_RETURN',f.board.tasks.length===1&&f.attached&&f.recorded&&isSettledTerminal(f.board.tasks[0])&&
      f.deliveries[0]?.conversationId==='chat:sprout'&&f.deliveries[0].ok);
    mark('ONE_CLI_MESSAGE',f.routes.length===1&&f.routes[0]().messages===1&&f.routes[0]().completed===1);
    evidence.passed=true;
  }finally{
    if(f.router.currentRoute('ink').configured)await f.choose('ink','native');
    evidence.restored=!f.router.currentRoute('ink').configured;
    evidence.actualMessages=f.routes.reduce((n,r)=>n+r().messages,0);
    await f.close();
  }
}
main().catch(e=>{evidence.passed=false;evidence.code=/^[A-Z0-9_]{1,60}$/.test(e.code)?e.code:'UNEXPECTED';process.exitCode=1;})
  .finally(()=>{evidence.finished=new Date().toISOString();persist();
    console.log(dir,evidence.passed,evidence.code||'',evidence.calls,evidence.checks.length,evidence.records.map(r=>r.tools).flat().join(','));});
