#!/usr/bin/env node
'use strict';

// Opt-in integration check. Use the installed Codex App Server and Claude Code
// with independent empty homes and deterministic loopback model endpoints.
// No login, vendor request, real Bot or change to either installed app.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {once} = require('node:events');
const {spawnSync} = require('node:child_process');
const {provider,configFor,modelName,directive,respond,configure,assign,refused}=require('./fixtures/claude-codex-responses.cjs');
const assert = require('node:assert/strict');

function bootstrap() {
  assert.equal(process.argv[2], '--local-clients');
  const slow=process.argv[3]==='--slow-catalog';
  assert(process.argv.length===(slow?4:3));
  const root = process.env.OPENBOT_CLAUDE_EVIDENCE;
  assert(root && path.isAbsolute(root) && fs.statSync(root).isDirectory());
  const binary = name => {
    const f = process.env['OPENBOT_TEST_'+name.toUpperCase()] || path.join(os.homedir(), '.local/bin', name);
    assert(path.isAbsolute(f));
    fs.accessSync(f, fs.constants.X_OK);
    return f;
  };
  const codex = binary('codex'), claude = binary('claude');
  const out = fs.mkdtempSync(path.join(root, 'codex-claude-'));
  const home = path.join(out,'home'), tmp = path.join(out,'tmp');
  for (const folder of [home,tmp]) fs.mkdirSync(folder, {mode:0o700});
  const env = {HOME:home,USERPROFILE:home,TMPDIR:tmp,TMP:tmp,TEMP:tmp,LANG:'en_US.UTF-8',
    PATH:'/usr/bin:/bin:/usr/sbin:/sbin',XDG_CONFIG_HOME:path.join(home,'.config'),
    XDG_CACHE_HOME:path.join(home,'.cache'),XDG_DATA_HOME:path.join(home,'.local','share'),
    CODEX_HOME:path.join(home,'.codex'),CLAUDE_CONFIG_DIR:path.join(home,'.claude'),
    OPENBOT_TEST_CODEX:codex,OPENBOT_TEST_CLAUDE:claude};
  console.log('OUTPUT '+path.basename(out));
  const r = spawnSync(process.execPath, [__filename,'--owned',out,...(slow?['--slow-catalog']:[])], {cwd:home,env,stdio:'inherit'});
  if (r.error) throw r.error;
  process.exitCode = r.status ?? 1;
}

async function owned(out) {
  const delayed=process.argv[4]==='--slow-catalog';
  const {fixture,model} = require('./fixtures/claude-gateway.cjs');
  const {CodexAppServerClient} = require('../src/codex-app-server');
  const {createNativeSettingsTools,createCodexToolAuthorizationScope,SETTINGS_INSTRUCTIONS} = require('../src/native-settings-tools');
  const {isSettledTerminal} = require('../src/tasks');
  assert.equal(process.cwd(),fs.realpathSync(path.join(out,'home')));
  assert.equal(os.homedir(),path.join(out,'home'));
  assert.equal(fs.realpathSync(os.tmpdir()),fs.realpathSync(path.join(out,'tmp')));
  assert(!fs.existsSync(process.env.CODEX_HOME) && !fs.existsSync(process.env.CLAUDE_CONFIG_DIR));
  const receipt = {started:new Date().toISOString(),mode:'installed-clients',provider:'loopback',
    planning:'deterministic',approval:'synthetic',checks:[],turns:[],passed:false};
  const mark = (title,ok) => {assert(ok,title);receipt.checks.push(title);console.log('PASS '+title);};
  const f = await fixture(null,{realCli:process.env.OPENBOT_TEST_CLAUDE});
  let current, failed, num=0;
  const server = http.createServer(async(req,res)=>{
    try {
      if(!current && receipt.unavailable)receipt.unavailable.requests++;
      assert(!failed && current && ++num<=10,'Unexpected planner call');
      await respond(req,res,current,num,f.origin);
    } catch (error) {
      failed??=error;
      res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'Local check failed'}}));
    }
  });
  async function unavailableCatalog() {
    // Keep the installed client and real personal bridge. Only the tool
    // process for this test exits before completing its handshake.
    assert.equal(process.platform,'darwin');
    const botId='brain';
    const home=path.join(out,'codex-unavailable'),cwd=path.join(out,'work-unavailable');
    for (const p of [home,cwd]) fs.mkdirSync(p,{mode:0o700});
    fs.writeFileSync(path.join(home,'config.toml'),configFor('http://127.0.0.1:'+server.address().port+'/v1'),
      {mode:0o600,flag:'wx'});
    const info=receipt.unavailable={dispatches:0,requests:0,approvals:0,calls:0,bindings:0};
    const refuse=async()=>{info.approvals++;return {ok:false};};
    const sessionScope=createCodexToolAuthorizationScope({id:botId,agent:{id:'codex'}},
      {transport:'appserver',primaryBotId:botId});
    const bridge=await createNativeSettingsTools({botId,sessionScope,signal:f.signal.signal,
      nodePath:'/usr/bin/false',runId:'unavailable',guard:()=>{},
      getDeps:()=>({approveTool:refuse,claudePeerInvoke:refuse})});
    try {
      const {runCodexWorkspaceTurn}=require('../src/codex-workspace-executor');
      const {evaluateChatFailoverDecision}=require('../src/smart-route-engine');
      await assert.rejects(runCodexWorkspaceTurn({
        bin:process.env.OPENBOT_TEST_CODEX,cwd,prompt:'Local test only.',signal:f.signal.signal,
        env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,LANG:process.env.LANG,
          CODEX_HOME:home,CODEX_SQLITE_HOME:home},
        model:modelName,expectedModelProvider:provider,beforeExecute:()=>{},
        onDispatch:()=>{info.dispatches++;},onSession:()=>{info.bindings++;},
        mcpServers:bridge.mcpServers,nativeSettingsSessionIdentity:bridge.sessionIdentity
      }),error=>{
        info.code=error.code;
        info.outcomeKnown=error.outcomeUnknown===false;
        info.canFailOver=evaluateChatFailoverDecision({bot:{id:botId,agent:{id:'codex',transport:'appserver'}},
          error,taskText:'Connect Claude.'}).eligible;
        return info.code==='CODEX_SETTINGS_UNAVAILABLE'&&info.outcomeKnown&&
          /Bot Studio.*未发送/.test(error.message)&&!/openbot_settings|handshak/i.test(error.message);
      });
      info.calls=bridge.calls;
      mark('Failed catalog reports an unsent task without an account change',!info.canFailOver&&info.outcomeKnown);
      mark('No model request, session binding, tool or permission on startup failure',
        !failed && !info.requests && !info.approvals && !info.dispatches && !info.bindings && !info.calls &&
        !f.runs.length && !f.counts.turn && !fs.existsSync(path.join(home,'auth.json')));
    } finally { await bridge.close(); }
  }
  async function turn(botId,steps,question,expected) {
    const runId='current-'+botId, cwd=path.join(out,'work-'+botId);
    const home=path.join(out,'codex-'+botId);
    for(const dir of [cwd,home])fs.mkdirSync(dir,{mode:0o700});
    const base='http://127.0.0.1:'+server.address().port+'/v1';
    fs.writeFileSync(path.join(home,'config.toml'),configFor(base),{mode:0o600,flag:'wx'});
    const report={actor:botId,requests:0,tools:[],mcp:[],lookups:[]};
    receipt.turns.push(report);
    current={steps,report};
    const sessionScope=createCodexToolAuthorizationScope({id:botId,agent:{id:'codex'}},
      {transport:'appserver',primaryBotId:f.state.primaryBotId});
    let nodePath=process.execPath;
    const ready=path.join(cwd,'catalog-delay.json');
    if(delayed){
      // Hold only this test's tool provider beyond the optional shared
      // catalog grace period. Use the actual proxy, transport and deadlines.
      assert.equal(process.platform,'darwin');
      assert(!/\s/.test(process.execPath));
      nodePath=path.join(cwd,'delayed-node');
      const body=['#!'+process.execPath,"'use strict';",'const start=Date.now();',
        'setTimeout(()=>{',
        '  require("node:fs").writeFileSync('+JSON.stringify(ready)+',JSON.stringify({ms:Date.now()-start}),{mode:0o600,flag:"wx"});',
        '  process.argv.splice(1,1);require("node:module").runMain();',
        '},1900);',''].join('\n');
      fs.writeFileSync(nodePath,body,{mode:0o700,flag:'wx'});
    }
    const bridge=await createNativeSettingsTools({botId,runId,nodePath,sessionScope,
      guard:()=>assert(!failed),signal:f.signal.signal,onEvent:()=>{},
      getDeps:(signal,guard)=>({...f.actor(botId),claudePeerInvoke:f.request(botId,{spaceId:null},{signal,guard}),
        approveTool:async req=>{
          const scope=botId==='brain'?'connect':'delegate';
          if (req.name!=='codex_claude_access' || !req.userConfirmationOnly || req.signal.aborted ||
              req.claudeReview?.kind!=='codex-access' || req.claudeReview.fromId!==botId ||
              req.claudeReview.scope!==scope || current.report.lookups.length) return {ok:false};
          current.report.lookups.push(scope);
          if(current.expectRefusal)return {ok:false,approvalId:'isolated-refusal'};
          return {ok:true,approvalId:'isolated-lookup-'+botId};
        }})});
    let client;
    try {
      client=new CodexAppServerClient({bin:process.env.OPENBOT_TEST_CODEX,cwd,credentialStore:'file',
        env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,LANG:process.env.LANG,
          CODEX_HOME:home,CODEX_SQLITE_HOME:home},mcpServers:bridge.mcpServers,nativeSettingsSessionIdentity:bridge.sessionIdentity});
      const info=await client.initialize();
      report.codex=info.version;
      await client.attach({model:modelName,expectedModelProvider:provider});
      if(delayed){
        report.catalogReadyAtAttach=fs.existsSync(ready);
        if(report.catalogReadyAtAttach) report.catalogDelayMs=JSON.parse(fs.readFileSync(ready,'utf8')).ms;
      }
      mark(botId+' attached to the isolated Codex App Server',info.transport==='appserver' && !!info.version);
      const result=await client.runTurn({text:SETTINGS_INSTRUCTIONS+'\n'+question,signal:f.signal.signal,
        nativeSettingsSessionIdentity:bridge.sessionIdentity,
        onNotification:event=>{
          const item=event.params?.item;
          if(event.method==='item/completed' && item?.type==='mcpToolCall')
            report.mcp.push({server:item.server,tool:item.tool,status:item.status});
        }});
      if(failed) throw failed;
      if(delayed){
        report.catalogDelayMs=JSON.parse(fs.readFileSync(ready,'utf8')).ms;
        mark(botId+' saw the real delayed settings catalog on its first request',
          report.catalogDelayMs>=1800 && report.advertised?.length>0 && report.requests===report.tools.length+1);
      }
      mark(botId+' completed its native turn',result.nativeTurnStatus==='completed' &&
        current.terminal===expected && result.text.trim()===expected);
      mark(botId+' executed exactly the requested tool calls',
        report.mcp.length===report.tools.length && report.mcp.every(x=>x.server==='openbot_settings' && x.status==='completed'));
      mark(botId+' asked for discovery once in this turn',report.lookups.length===1);
      if(botId==='brain'){
        const priorCalls=bridge.calls;
        const denial={actor:botId,codex:info.version,requests:0,tools:[],lookups:[],mcp:[],requiredDecision:'refuse'};
        receipt.turns.push(denial);
        current={report:denial,steps:refused(mark),expectRefusal:true};
        const next=await client.runTurn({text:'再查一下本地 Bot 目录。',signal:f.signal.signal,
          nativeSettingsSessionIdentity:bridge.sessionIdentity,
          onNotification:event=>{
            const item=event.params?.item;
            if(event.method==='item/completed' && item?.type==='mcpToolCall')
              denial.mcp.push({server:item.server,tool:item.tool,status:item.status});
          }});
        if(failed)throw failed;
        mark('Next turn in the very same native thread offered a fresh lookup decision',denial.lookups.length===1 &&
          denial.mcp.length===1 && denial.mcp[0].status==='failed' && denial.requests===2);
        mark('Declining did not run the settings tool or start a Claude request',bridge.calls===priorCalls &&
          !f.runs.length && f.counts.turn===0 && next.nativeTurnStatus==='completed' && next.text.trim()==='DECLINED');
      }
      mark(botId+' did not create a login',!fs.existsSync(path.join(home,'auth.json')));
    } finally {
      try { await client?.close(); } finally { await bridge.close();current=null; }
    }
  }
  try {
    server.listen(0,'127.0.0.1');await once(server,'listening');
    if(delayed)await unavailableCatalog();
    await turn('brain',configure(model,mark),'贾维斯，请把墨墨接到本机 Magpie 的 OpenRouter Claude。','CONNECTED');
    mark('Only the chosen Claude Bot retained the route after reopen',f.createRouter().currentRoute('ink').current===model &&
      !f.createRouter().currentRoute('extra').current && f.approvals.length===1 && !f.runs.length);
    await turn('sprout',assign(model,mark),'青禾，请让墨墨只回复 OK。','OK');
    const [task]=f.board.tasks;
    mark('Both connection and one text request had their own approval', f.approvals.length===2);
    mark('One task and one response returned to the requesting conversation',f.counts.turn===1 &&
      f.runs.length===1 && f.deliveries.length===1 && f.deliveries[0].ok &&
      f.deliveries[0].botId==='sprout' && f.deliveries[0].conversationId==='chat:sprout');
    mark('Claude Code completion was checked before accepting the result',
      task?.status==='done' && f.attached && f.recorded && isSettledTerminal(task));
    mark('Exactly the approved text was submitted',task.instruction===directive && task.botId==='ink' &&
      task.parentRunId==='current-sprout');
    receipt.passed=true;
  } catch (error) {
    const cause=failed||error;
    receipt.failure={type:cause.name,code:cause.code||null,where:cause.stack?.split('\n').filter(s=>s.includes('claude-codex-client.e2e.cjs:')).slice(0,2).map(s=>s.split('.cjs:').pop().split(')')[0])};
    console.error('FAIL',cause.name,cause.code||'',receipt.failure.where,
      /^(Codex did not advertise|MCP response|Missing MCP|Non-text MCP)/.test(cause.message)?cause.message.slice(0,88):'');
    process.exitCode=1;
  } finally {
    server.closeAllConnections();await new Promise(done=>server.close(done));
    await f.close();
    receipt.ended=new Date().toISOString();
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify(receipt,null,2)+'\n',{mode:0o600,flag:'wx'});
  }
}
if(process.argv[2]==='--owned') owned(process.argv[3]).catch(e=>{console.error(e.code||e.name);process.exitCode=1;});
else bootstrap();
