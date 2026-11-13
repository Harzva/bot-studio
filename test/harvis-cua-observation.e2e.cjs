'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { gracefulClose, until, write } = require('./org-chart-fixtures');
const { Config } = require('../src/config');
const { NodeClient } = require('../src/remote');
const { prepareUnifiedProfile } = require('../src/unified-workspace-profile');

const root = path.resolve(__dirname, '..'), out = path.resolve(process.argv[2]);
assert((process.argv.length === 4 || process.argv.length === 6 && process.argv[4] === '--app') &&
  out.startsWith('/Volumes/T7/Builds/openbot-harvis-workbench-'));
const candidate = process.argv[5] && fs.realpathSync(process.argv[5]);
if (candidate) assert(/^\/Volumes\/SanDisk\/OpenBot\/build-runs\/build\.[A-Za-z0-9_]+\/output\/.*\/OpenBot\.app$/.test(candidate));
const asar = candidate && path.join(candidate, 'Contents/Resources/app.asar');
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const input = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const { hostId, workerId, action, url, token } = input;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url) && typeof token === 'string' && token.length > 20);
const mainId = 'grok_cua_main', bystanderId = 'grok_cua_bystander', sourceText = '把原生窗口中的指定按钮交给 Mac mini 执行。请观察核验后把回执送回这个会话。';
fs.mkdirSync(out, { mode: 0o700 });
const profile = path.join(out, 'data'), home = path.join(out, 'home'), scratch = path.join(out, 'tmp');
for (const dir of [profile, home, scratch]) fs.mkdirSync(dir, { mode: 0o700 });
const report = { ok: false, benchmark: 'WB-REVIEW/remote-mac-observation', source: Object.fromEntries(
  ['main.js','src/node-cua-host.js','src/node-cua-task.js','node/execution.js','src/cua-computer-host.js','src/remote-execution.js',
    'src/harvis-approval-review.js','src/bot-approval-policy.js','src/harvis-observation-settings.js','src/llm.js','test/harvis-cua-observation.e2e.cjs']
    .map(f => [f,hash(path.join(root,f))])), package: asar ? { app: candidate, sha256: hash(asar) } : null,
    launches: [], approvals: [], checks: [], errors: [] };
const save = () => write(path.join(out, 'result.json'), report);
function check(id, details) { report.checks.push({ id, ...details }); save(); console.log('PASS ' + id); }
const read = () => JSON.parse(fs.readFileSync(path.join(profile,'bots.json'),'utf8'));
const tasksPath = path.join(profile,'tasks.json');
const getTasks = () => { if (!fs.existsSync(tasksPath)) return []; const v=JSON.parse(fs.readFileSync(tasksPath)); return Array.isArray(v)?v:v.payload?.tasks||v.tasks||[]; };
const readBot = id => read().bots.find(row => row.id === id);
let app, page, server, requestCount=0, result, reviewCount=0;
const actualReviewer = process.env.OPENBOT_HARVIS_E2E_REAL_REVIEW === '1';
const actualBaseline = process.env.OPENBOT_HARVIS_E2E_CHAT_BASELINE === '1';
const model = actualReviewer || actualBaseline ? 'deepseek/deepseek-flash' : 'fixture-main';
const reviewerReceipts = [];
const baselineReceipts = [];
const safeToken = value => typeof value === 'string' && /^[\w./:-]{1,140}$/.test(value) ? value : null;
const usageOf = raw => Object.fromEntries(['prompt_tokens', 'completion_tokens', 'total_tokens'].map(key =>
  [key, Number.isSafeInteger(raw?.[key]) && raw[key] >= 0 ? raw[key] : null]));
async function actualModel(body, receipts, { purpose, maxTokens }) {
  assert.equal(body.model, model);
  assert(!body.tools?.length);
  const started = Date.now();
  const transport = await fetch('http://127.0.0.1:3425/v1/chat/completions', {
    method:'POST',headers:{Authorization:'Bearer magpie','Content-Type':'application/json'},
    signal:AbortSignal.timeout(22000),
    body: JSON.stringify({ model: body.model, messages: body.messages, max_tokens: maxTokens,
      temperature: 0, stream: false, thinking: { type: 'disabled' } })
  });
  const payload = await transport.json();
  const content = payload.choices?.[0]?.message?.content;
  let decision = null;
  try { const parsed = JSON.parse(content); if (['allow','deny','escalate'].includes(parsed?.decision)) decision = parsed.decision; } catch (_) {}
  receipts.push({ purpose, status: transport.status, modelRequested: body.model, modelReported: safeToken(payload.model),
    terminal: safeToken(payload.choices?.[0]?.finish_reason), usage: usageOf(payload.usage), elapsedMs: Date.now() - started,
    errorCode: safeToken(payload.error?.code), errorType: safeToken(payload.error?.type), ...(purpose === 'approval' ? { decision } : {}) });
  report.reviewerReceipts = reviewerReceipts;
  report.baselineReceipts = baselineReceipts;
  save();
  return { transport, payload };
}
let current = { text: sourceText, hostId, callId: 'fixture_cua_approved' };
let chatBaseline = '';
const reply = (res, message) => res.end(JSON.stringify({ choices: [{ index: 0, message,
  finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage:{prompt_tokens:8,completion_tokens:4,total_tokens:12} }));
const bot = (id, label, opts={}) => ({ id, name:label, harness:'legacy', providerId:'grok_cua_fixture', model,
  toolsEnabled:true, executionLocation:'local', messages:[], files:[], skills:[], memory:{profile:'',journal:[]}, ...opts });
async function launch() {
  app = await _electron.launch({ executablePath: candidate ? path.join(candidate,'Contents/MacOS/OpenBot') : require('electron'),
    args: [...(candidate ? [] : [root]), '--use-mock-keychain'], cwd: root,
    env: { HOME: home, USERPROFILE: home, TMPDIR: scratch, OPENBOT_USERDATA: profile, TZ: 'Asia/Shanghai',
      CODEX_HOME:path.join(home,'codex'), XDG_CONFIG_HOME:path.join(home,'config'), XDG_DATA_HOME:path.join(home,'share'),
      PATH:[path.dirname(fs.realpathSync(process.execPath)),'/usr/bin','/bin','/usr/sbin','/sbin'].join(':'),
      LANG:'zh_CN.UTF-8',OPENBOT_ACCOUNT_URL:'',OPENBOT_DISCOVERY_AGENT_HOMES_JSON:'[]',OPENBOT_CODEX_HISTORY_SOURCES:'[]',OPENBOT_AGENT_HISTORY_SOURCES:'[]' },timeout:60000 });
  for (const p of [app.process().stdout,app.process().stderr]) p?.on('data',d=>fs.appendFileSync(path.join(out,'app.log'),d));
  page = await until(() => app.windows().find(w=>w.url().endsWith('/renderer/index.html')), 'isolated Electron renderer',45000);
  page.on('pageerror',e=>{ report.errors.push(e.message);save(); });
  await page.route(/^https?:\/\//,route=>route.abort());
  await page.locator('#chat-input').waitFor();
  await (await app.browserWindow(page)).evaluate(w=>{w.setSize(1280,900);w.showInactive();});
  const identity=await app.evaluate(({app})=>({pid:process.pid,profile:app.getPath('userData'),source:app.getAppPath(),packaged:app.isPackaged}));
  assert.equal(identity.profile,profile);assert.equal(identity.source,asar || root);assert.equal(identity.packaged,!!candidate);
  report.launches.push(identity);save();
  await page.evaluate(()=>{window.__cuaApprovals=[];window.grokbot.onToolApproval(e=>window.__cuaApprovals.push(e));});
}
async function close() {
  if (!app) return;const closing=app;app=null;
  const proof=await gracefulClose(closing,out);
  (report.quits ||= []).push(proof);save();assert(proof.graceful);
}
async function approval(name, op, { harvis = false, pendingOnly = false } = {}) {
  const failed = () => getTasks().find(t=>t.remoteExecution?.version===2 && ['failed','interrupted'].includes(t.status));
  const req = await until(()=>page.evaluate(({name,op})=>window.__cuaApprovals.find(e=>!e.used&&e.name===name&&(!op||e.args?.operation===op)),{name,op}),
    name + ' ' + (op || '') + ' approval',35000).catch(error => {
      const task = failed(); if (task) error.message += ' — ' + task.error;
      throw error;
    });
  const locator=page.locator('[data-approval-allow="'+req.id+'"]');
  await locator.waitFor({timeout:12000});
  if (op) {
    const visible = await page.locator('[data-approval-id="'+req.id+'"]').innerText();
    assert(visible.includes(action.application)&&visible.includes(action.window)&&visible.includes(hostId));
    assert(visible.includes(op==='click'?action.button:action.expectedText));
  }
  if (pendingOnly) return req;
  if(harvis) {
    const reviewer = page.locator('[data-approval-harvis="'+req.id+'"]');
    assert.equal(req.harvisReviewAvailable, true);
    await reviewer.click();
    await until(() => reviewCount === 1, 'Harvis provider received exactly one bounded request', 15000);
    await until(() => {
      const h=JSON.parse(fs.readFileSync(path.join(profile,'tool-history.json'),'utf8'));
      return h.events.find(e=>e.type==='approval-decision'&&e.actorId===mainId&&e.callId===req.id&&e.decision==='allow');
    }, 'persisted attributed Harvis decision', 26500);
  } else {
    if(op==='click') assert.equal(await page.locator('[data-approval-harvis="'+req.id+'"]').count(),0);
    await locator.click();
  }
  await page.evaluate(id=>{window.__cuaApprovals.find(e=>e.id===id).used=true;},req.id);
  report.approvals.push({name,op,id:req.id,hostId:req.hostId,botId:req.botId,runId:req.runId,parentRunId:req.parentRunId});save();
  return req;
}
async function run() {
  const client = new NodeClient({url,token});
  const desc = await client.executionDescribe();assert(desc.ok);assert.equal(desc.host.id,hostId);
  assert.equal(desc.cuaDispatchVersion,1);assert(desc.bots.find(b=>b.id===workerId)?.cuaPolicyDigest);
  assert.deepEqual(desc.screenDrivers.map(d=>d.id),['official-cua']);
  check('real-node-advertises-official-cua-only',{hostId,driver:desc.screenDrivers[0],runtime:desc.runtime});
  server=http.createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json');
    try {
      if (req.url==='/v1/models') return res.end(JSON.stringify({data:[{id:model}]}));
      assert.equal(req.url,'/v1/chat/completions');assert.equal(req.headers.authorization,'Bearer SYNTHETIC_CUA_ONLY');
      let raw='';for await(const b of req)raw+=b;
      const body=JSON.parse(raw);assert.equal(body.model,model);
      const containsBaseline = m => m.role === 'user' && (typeof m.content === 'string' ? m.content : Array.isArray(m.content)
        ? m.content.filter(part=>part.type==='text').map(part=>part.text).join('\n') : '').includes(chatBaseline);
      if (chatBaseline && body.messages.some(containsBaseline)) {
        if (!actualBaseline) return reply(res,{role:'assistant',content:'已完成 · Grok Bot 工作站派单回归'});
        assert.equal(baselineReceipts.length,0);
        // The normal chat harness may advertise optional tools. The benchmark
        // sends only the synthetic task rows as a text-only chat to the gateway.
        report.chatHarnessToolCount = Array.isArray(body.tools) ? body.tools.length : 0;
        const { transport, payload } = await actualModel({ model:body.model, messages:[{ role:'user', content:chatBaseline }] },
          baselineReceipts, { purpose: 'summary-chat-baseline', maxTokens: 220 });
        if (transport.ok && body.stream) {
          const first = payload.choices?.[0];
          assert.equal(first?.finish_reason,'stop');
          res.setHeader('Content-Type','text/event-stream');
          return res.end([
            {choices:[{index:0,delta:{content:first.message.content},finish_reason:'stop'}],model:payload.model},
            {choices:[],usage:payload.usage},
          ].map(item=>'data: '+JSON.stringify(item)+'\n\n').join('')+'data: [DONE]\n\n');
        }
        res.statusCode=transport.status;
        return res.end(JSON.stringify(payload));
      }
      if(body.messages[0]?.content?.startsWith('你是用户的主 Bot，HarvisBrain')){
        assert.equal(body.messages.length,2);
        assert(!body.tools?.length);
        const d=JSON.parse(body.messages[1].content);
        assert.deepEqual(d,{operation:'observe_only',botId:workerId,hostId,application:action.application,window:action.window});
        reviewCount++;
        if (!actualReviewer) return reply(res,{role:'assistant',content:'{"decision":"allow"}'});
        // Only the tested, synthetic window description goes to the authorized
        // local gateway. No original profile, screenshots or work data.
        const { transport, payload } = await actualModel(body, reviewerReceipts, { purpose: 'approval', maxTokens: 150 });
        res.statusCode=transport.status;
        return res.end(JSON.stringify(payload));
      }
      assert(body.messages.some(m=>m.role==='user'&&m.content?.includes?.(current.text)));
      assert(body.tools.some(t=>t.function.name==='tasks_dispatch'&&t.function.parameters.properties.mode.enum.includes('cua')));
      const tool=body.messages.find(m=>m.role==='tool'&&m.tool_call_id===current.callId);requestCount++;
      if (tool) { result=JSON.parse(tool.content);return reply(res,{role:'assistant',content:'等候工作站回执。'}); }
      return reply(res,{role:'assistant',content:'',tool_calls:[{id:current.callId,type:'function',function:{name:'tasks_dispatch',arguments:JSON.stringify({
        botId:workerId,hostId:current.hostId,title:'Grok Bot 工作站派单回归',instruction:'在获准的原生测试窗口核对指定状态。',
        mode:'cua',cuaAction:action
      })}}]});
    } catch(e) {report.errors.push(e.message);save();res.statusCode=502;res.end(JSON.stringify({error:{message:e.message}}));}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const config=new Config(profile);
  assert(config.upsertProfile({id:'grok_cua_fixture',name:'Fixture model',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',
    apiKey:'SYNTHETIC_CUA_ONLY',model}).ok);
  assert(config.selectProfile('grok_cua_fixture').ok);assert(config.setNode({url,token}).ok);
  write(path.join(profile,'bots.json'),{version:7,activeId:mainId,primaryBotId:mainId,orgMinimal:false,showToolDetails:false,botMode:'all',
    bots:[bot(mainId,'HarvisBrain'),bot(workerId,'Mac mini CUA Bot',{executionLocation:'node',nodeHostId:hostId,desktopEnabled:true}),bot(bystanderId,'Unrelated Bot',{toolsEnabled:false})],
    shared:{files:[],skills:[]}});
  await prepareUnifiedProfile({home:profile,upgradeOwnerStores:true,isBoundaryHeld:()=>!app});
  await launch();
  const status=await page.evaluate(()=>window.grokbot.nodeExecutionConnect());assert(status.connected);assert.equal(status.host.id,hostId);
  await page.locator('#chat-input').fill(sourceText);await page.locator('#chat-input').press('Enter');
  const dispatch=await approval('tasks_dispatch');assert.equal(dispatch.botId,mainId);
  await until(()=>result,'actual tasks_dispatch tool receipt',15000);assert.equal(result.ok,true,JSON.stringify(result));
  const id=result.data.id;assert.match(id,/^cua_[0-9a-f]{64}$/);
  const a=await approval('cua_computer','observe',{harvis:true});const b=await approval('cua_computer','click');const c=await approval('cua_computer','observe');
  for(const e of [a,b,c]) {assert.equal(e.botId,workerId);assert.equal(e.hostId,hostId);assert.equal(e.runId,id);assert.equal(e.parentRunId,dispatch.runId);}
  assert.equal(reviewCount,1);
  if(actualReviewer){
    assert.equal(reviewerReceipts.length,1);
    assert.equal(reviewerReceipts[0].terminal,'stop');
  }
  check('harvis-one-time-observation-and-human-click',{taskId:id,parentRunId:dispatch.runId,reviewCount});
  const msg=await until(()=>readBot(mainId)?.messages.find(m=>m.taskId===id&&m.taskResultSaved===true),'verified delivery in original Main Bot chat',30000);
  assert.equal(msg.taskSourceBotId,workerId);assert.equal(msg.taskConversationId,'chat:'+mainId);
  assert(msg.text.includes(action.expectedText)&&msg.text.includes(hostId));assert(!readBot(bystanderId).messages.some(m=>m.taskId===id));
  const remote=(await client.executionTask(id)).task;assert.equal(remote.completionStatus,'confirmed');assert.equal(remote.cuaEvidence.observedText,action.expectedText);
  assert.notEqual(remote.cuaEvidence.actionSnapshotId,remote.cuaEvidence.verificationSnapshotId);
  check('native-action-reobserved-and-durably-returned',{messageId:msg.id,taskId:id,cuaEvidence:remote.cuaEvidence});
  const summaries=[];
  for (let i=0;i<2;i++) {
    const at=performance.now();
    const summary=await page.evaluate(id=>window.grokbot.botWorkbenchSummary(id),workerId);
    assert.equal(summary.ok,true);
    assert.equal(summary.usage.modelCalls,0);
    assert(summary.result.workItems.some(item=>item.title.includes('工作站派单回归') && item.terminalState === 'completed'));
    summaries.push({ elapsedMs: Math.round((performance.now()-at)*100)/100, version: summary.result.summaryVersion,
      digest: crypto.createHash('sha256').update(summary.result.markdown).digest('hex'), data: summary.result.workItems, modelCalls: 0, reportedTokens: 0 });
  }
  assert.equal(summaries[0].digest,summaries[1].digest);
  assert.equal((await page.evaluate(id=>window.grokbot.botWorkbenchSummary(id),bystanderId)).result.workItems.length,0);
  check('summary-repeat-and-bot-isolation',{ runs:summaries.map(({data,...meta})=>meta), rowCount:summaries[0].data.length });
  current={text:'核对错误工作站不可操作。',hostId:'isolated-wrong-workstation',callId:'fixture_wrong_host'};result=null;
  await page.locator('#chat-input').fill(current.text);await page.locator('#chat-input').press('Enter');
  await approval('tasks_dispatch');
  await until(()=>result,'wrong-host result',15000);assert.equal(result.ok,false,JSON.stringify(result));assert.match(JSON.stringify(result),/REMOTE_TARGET_MISMATCH|指定工作站/);
  assert.equal((await client.executionTasks()).tasks.length,1);
  check('wrong-host-no-new-task',{requests:requestCount});
  // Disconnect the actual desktop lease while the second physical-node task is
  // pending. This is a controlled disconnect, not a lost-packet simulation.
  current={text:'验证工作站断开前待审的操作不能执行。',hostId,callId:'fixture_disconnect'};result=null;
  await page.locator('#chat-input').fill(current.text);await page.locator('#chat-input').press('Enter');
  await approval('tasks_dispatch');
  await until(()=>result,'actual disconnect task accepted',15000);assert.equal(result.ok,true);
  const disconnectedId=result.data.id; assert.notEqual(disconnectedId,id);
  const pending=await approval('cua_computer','observe',{pendingOnly:true});
  assert.equal(pending.runId,disconnectedId);
  const stopped=await page.evaluate(()=>window.grokbot.nodeExecutionDisconnect());assert.equal(stopped.connected,false);
  const stale=await page.evaluate(id=>window.grokbot.toolApprove({id,allow:true}),pending.id);assert.equal(stale.ok,false);
  const disconnected=await until(async()=>{const t=(await client.executionTask(disconnectedId)).task;return ['failed','interrupted','canceled'].includes(t.status)&&t;},
    'physical node terminal after lease close',15000);
  assert.notEqual(disconnected.completionStatus,'confirmed');
  assert.equal(disconnected.cuaEvidence ?? null,null);
  const restored=await page.evaluate(()=>window.grokbot.nodeExecutionConnect());assert.equal(restored.connected,true);
  assert.equal((await page.evaluate(id=>window.grokbot.toolApprove({id,allow:true}),pending.id)).ok,false);
  assert.equal((await client.executionTasks()).tasks.length,2);
  check('physical-lease-closed-pending-id-cannot-replay',{taskId:disconnectedId, approvalId:pending.id, nodeStatus:disconnected.status, completionStatus:disconnected.completionStatus ?? null});
  await close();await launch();
  assert.equal(readBot(mainId).messages.filter(m=>m.taskId===id&&m.taskResultSaved===true).length,1);
  assert.equal((await client.executionTasks()).tasks.length,2);
  check('restart-no-replay-or-duplicate-delivery',{taskId:id,localTasks:getTasks().length});
  if (actualBaseline) {
    chatBaseline='工作摘要聊天对照。仅按下列同一份合成工作条目列出任务、标题与状态，勿调用工具：'+JSON.stringify(summaries[0].data);
    await page.locator('#bot-list .bot-item').filter({hasText:'Unrelated Bot'}).click();
    await page.evaluate(()=>{window.__workbenchChatDone=[];window.grokbot.onDone(e=>window.__workbenchChatDone.push(e));});
    const at=Date.now();
    await page.locator('#chat-input').fill(chatBaseline);await page.locator('#chat-input').press('Enter');
    const answer=await until(()=>readBot(bystanderId)?.messages.find(m=>m.role==='bot'&&m.text?.includes('工作站派单回归')),
      'ordinary chat baseline returned the same synthetic row',28000);
    assert.equal(baselineReceipts.length,1);
    assert.equal(baselineReceipts[0].terminal,'stop');
    check('same-input-ordinary-chat-baseline',{elapsedMs:Date.now()-at,providerUsage:baselineReceipts[0].usage,persistedUsage:usageOf(answer.usage),modelCalls:1});
  }
  await close();report.ok=true;
}
run().catch(e=>{report.errors.push(e.stack);process.exitCode=1;console.error(e.stack);}).finally(async()=>{
  try {await close();} catch(e){report.errors.push(e.message);process.exitCode=1;}
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));} save();
});
