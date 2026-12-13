'use strict';

// Opt-in, isolated profile. The standard run uses real Claude Code against
// the loopback fixture. --live performs one short real Magpie/OpenRouter turn.
// Model decisions and both user approvals are scripted, never production IPC.
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const assert=require('node:assert/strict');
const {createDshHost}=require('../src/dsh-host');
const {fixture,model}=require('./fixtures/claude-gateway.cjs');
const {isSettledTerminal}=require('../src/tasks');
const live=process.argv.includes('--live');
const target=process.env.OPENBOT_CLAUDE_CLI || path.join(os.homedir(),'.local/bin/claude');
const dir=fs.mkdtempSync(path.join(process.env.OPENBOT_CLAUDE_EVIDENCE || os.tmpdir(),'claude-dispatch-'));
const evidence={started:new Date().toISOString(),live,model,cli:'local',drivers:'scripted DSH calls and approvals',
  isolatedProfile:true,checks:[]};
let stage='setup';
const check=(name,value)=>{assert.ok(value,name);evidence.checks.push(name);};
async function journey(f,host,botId,tool,deps,question,steps){
  let index=0;
  const res=await host.runAgentTools({botId,context:{botId,runId:'current-'+botId},
    messages:[{role:'user',content:question}],allowedTools:[tool],maxSteps:6,deps,
    callModel:async({messages,tools})=>{
      assert.ok(tools.some(row=>row.function.name===tool),'Tool available');
      let value;
      if(index){
        const result=JSON.parse(messages.findLast(m=>m.role==='tool').content);
        if(!result.ok)throw Object.assign(Error('Tool declined'),{code:result.error?.code || result.code || 'TOOL_DECLINED'});
        value=result.data;
      }
      stage=botId+'-'+index;
      const next=steps[index++](value);
      if(!next)return {message:{role:'assistant',content:'完成。'}};
      return {message:{role:'assistant',content:'',tool_calls:[{id:'call-'+botId+'-'+index,type:'function',
        function:{name:tool,arguments:JSON.stringify(next)}}]}};
    }},'dsh');
  check(botId+' DSH loop and all tools finished',res.stop==='done'&&res.calls.length===steps.length-1&&res.calls.every(c=>c.ok));
}
async function run(){
  assert.ok(path.isAbsolute(target)&&fs.statSync(target).isFile());
  const f=await fixture(null,{live,realCli:target,dir});
  const host=createDshHost({rootDir:path.join(dir,'dsh')});
  const ask={action:'ask',instruction:'Return only the two letters OK.'};
  try{
    check('No Claude connection or provider key configured on new worker',
      !f.router.currentRoute('ink').configured && !JSON.stringify(f.worker).includes('apiKey'));
    check('No eligible peer before setup',(await f.request()({action:'list'})).bots.length===0);
    await journey(f,host,'brain','settings_manage',f.jarvis,'通过本机 Magpie 给墨墨连接 OpenRouter 上的 Claude。',[
      ()=>({actionId:'claude.route-status',json:JSON.stringify({botId:'ink'})}),
      info=>{
        check('Primary discovered selected model',!info.configured&&info.models.includes(model));
        return {actionId:'claude.route-select',json:JSON.stringify({botId:'ink',modelId:model,selection:info.selection})};
      },
      receipt=>check('Primary change approved and read back, no false model verification',receipt.committed&&
        receipt.readback?.current===model&&receipt.modelReplyVerified===false&&f.approvals.length===1)
    ]);
    check('Single worker selection survives service reopen',f.createRouter().currentRoute('ink').current===model&&
      f.router.currentRoute('extra').configured===false);
    await journey(f,host,'sprout','claude_bot',{...f.actor('sprout'),claudePeerInvoke:f.request()},
      '请墨墨只回复两个字母 OK。',[
        ()=>({action:'list'}),
        list=>{
          check('Ordinary Bot discovered connected peer',list.requiresConfirmation&&
            list.bots.length===1&&list.bots[0].name==='墨墨'&&list.bots[0].model===model);
          ask.recipient=list.bots[0].recipient;
          return ask;
        },
        data=>{
          if(!data.ok)throw Object.assign(new Error('No reply'),{code:data.code});
          check('Requesting Bot got exact short reply',data.recipient===ask.recipient&&data.name==='墨墨'&&data.model===model&&data.reply==='OK'&&
            data.taskId===f.runs[0]&&!data.truncated);
        }
    ]);
    check('Targeted user approval required',f.approvals.length===2&&f.approvals[1].userConfirmationOnly&&
      f.approvals[1].args.instruction===ask.instruction);
    check('CLI protocol evidence and executor lease were matched',f.recorded&&f.attached&&f.board.tasks.length===1&&
      isSettledTerminal(f.board.tasks[0])&&f.service.inspect('ink').state.status==='idle');
    check('Text-only workspace was removed',!fs.existsSync(f.settled.cwd)&&f.settled.cwd!==dir);
    evidence.route=f.routes[0]?.();
    check('Only one Messages request completed',f.routes.length===1&&evidence.route.messages===1&&evidence.route.completed===1);
    check('Receipt and caller are correlated',f.deliveries.length===1&&f.deliveries[0].ok&&
      f.deliveries[0].botId==='sprout'&&f.deliveries[0].conversationId==='chat:sprout');
    check('No second call from duplicate tool invocation',(await f.request()(ask)).code==='CLAUDE_PEER_DUPLICATE'&&f.routes.length===1);
    check('No private environment or bearer persisted in route file',
      !/token|bearer|api[_-]?key|auth|secret|password/i.test(fs.readFileSync(path.join(f.profiles,'claude-routes.json'),'utf8')));
    evidence.reply='OK';
  }finally{
    if(f.router.currentRoute('ink').configured)await f.choose('ink','native');
    evidence.restored=!f.router.currentRoute('ink').configured;
    evidence.runs=f.runs.length;
    await f.close();
  }
  check('Original profile route restored',evidence.restored);
  evidence.passed=true;
}
run().catch(e=>{
  evidence.passed=false;evidence.stage=stage;
  evidence.code=/^[A-Z0-9_]+$/.test(e.code)?e.code:'CHECK_FAILED';
  console.error(evidence.stage,evidence.code,e.stack?.split('\n').filter(v=>v.includes('claude-gateway-delegation')).slice(0,2));
  process.exitCode=1;
}).finally(()=>{
  evidence.finished=new Date().toISOString();fs.writeFileSync(path.join(dir,'receipt.json'),JSON.stringify(evidence,null,2)+'\n');
  console.log(dir,evidence.passed,evidence.checks.length);
});
