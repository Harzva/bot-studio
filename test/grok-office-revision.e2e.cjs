'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const http = require('node:http');
const { _electron } = require('playwright-core');
const { gracefulClose, until, write } = require('./org-chart-fixtures');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');
const { Store } = require('../src/store');
const root = path.resolve(__dirname, '..');
const out = process.argv[2];
assert(process.argv.length === 3 && out && path.resolve(out) === out && out.startsWith('/Volumes/T7/Builds/'));
assert.equal(fs.realpathSync(path.dirname(out)), path.dirname(out));
fs.mkdirSync(out, { mode: 0o700 });
const dirs = Object.fromEntries(['profile','home','tmp','artifact'].map(name => {
  const dir = path.join(out, name); fs.mkdirSync(dir, { mode: 0o700 }); return [name, dir];
}));
const botId = 'grok_office_artist';
const model = process.env.GROK_OFFICE_MODEL || 'mistral/mistral-large-4';
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const report = { ok:false, root, model, turns:[], calls:[], errors:[], approvals:[], sourceCommit:require('node:child_process').execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim() };
const save = () => write(path.join(out,'result.json'),report);
const work = new Store(dirs.profile).spaceDir(botId);
const prompt = [
  '做一份办公室俯视平面设计。用文件工具保存 plan.svg（当前工作区）；不要做立体。SVG viewBox="0 0 12 8"，房间 12×8，四个区域用 x/y/width/height 双引号的 <rect>，加可读英文标签：reception 左前 x<6 y<4，workstations 右前 x>=6 y<4，meeting 右后 x>=6 y>=4，lounge 左后 x<6 y>=4。保留海军蓝 #17324D、青绿 #56B8AE、橡木 #D4A071、暖灰 #E9ECE8。给家具留空间。回复真实文件名即可。',
  '我纠正一下：我说的是一眼能认出是办公室的 3D 模型，不是俯视平面图或立体错觉。先读刚才的 plan.svg，保留四区位置、英文标签、四种配色，不能重写平面。用文件工具分别写 office.obj 与 office.mtl（Wavefront，无贴图，mtllib office.mtl）。Z 向上，X 0–12 Y 0–8；左前接待柜台、右前工位桌和座位、右后会议桌和座位、左后沙发和隔断，都有高度、能从两面看。材料名含 desk/table、chair/seat、partition，Kd 包含原四色。用简单闭合长方体搭建，每次工具调用只写一个文件；不要把网格写到聊天里。不用 Bash、浏览器、网络、安装或其他目录。'
];
let app,page,relay,turn=0;
const declaredFiles = new Set(['plan.svg','office.obj','office.mtl']);
const api = 'http://127.0.0.1:3425/v1/chat/completions';
async function gateway(req,res) {
  try {
    assert.equal(req.url,'/v1/chat/completions');
    assert(report.calls.length<16, 'provider call cap');
    const chunks=[];let bytes=0;for await(const chunk of req){bytes+=chunk.length;assert(bytes<=500000);chunks.push(chunk);}
    const input = JSON.parse(Buffer.concat(chunks));
    assert.equal(input.model,model);
    assert(!input.stream);
    const last = input.messages.filter(x=>x.role==='user').at(-1);
    assert(typeof last.content==='string' && last.content.includes(prompt[turn-1]), 'expected owned synthetic prompt');
    const allowed = new Set(turn===1?['harness_write']:['harness_read','harness_write']);
    const tools = input.tools.filter(t=>allowed.has(t.function?.name));
    assert.equal(tools.length,allowed.size);
    const providerMessages = input.messages.filter(x=>x.role!=='system');
    providerMessages.unshift({role:'system',content:'仅用允许的文件工具。每次调用处理一个文件并等待真实回执。第一回合只写 plan.svg；第二回合先读原 plan.svg，再写 MTL 和 OBJ。聊天只报实际文件。'});
    const sent={turn, inputMessages:providerMessages.length, offered:tools.map(t=>t.function.name), priorUserTurns:providerMessages.filter(x=>x.role==='user').length,
      toolReplies:providerMessages.filter(x=>x.role==='tool').map(x=>({id:x.tool_call_id,sha256:sha(x.content)}))};
    report.calls.push(sent); save();
    const upstream = await fetch(api,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer magpie'},
      body:JSON.stringify({...input,messages:providerMessages,tools,max_tokens:10000}),signal:AbortSignal.timeout(110000)});
    sent.status=upstream.status;
    const text=await upstream.text();
    const reply=JSON.parse(text);
    sent.finishReason=reply.choices?.[0]?.finish_reason||null;
    sent.toolCalls=(reply.choices?.[0]?.message?.tool_calls||[]).map(x=>({id:x.id,name:x.function?.name,args:JSON.parse(x.function?.arguments||'{}')}));
    for(const call of sent.toolCalls)validateTool(call.name,call.args);
    if(!upstream.ok) { sent.providerError=String(reply.error?.message||'').slice(0,200); }
    save();
    res.writeHead(upstream.status,{'Content-Type':'application/json'});res.end(text);
  } catch(e) {
    report.errors.push(e.message);save();
    if(!res.headersSent)res.writeHead(502,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:e.message}}));
  }
}
async function launch() {
  app=await _electron.launch({executablePath:require('electron'),args:[root,'--use-mock-keychain'],cwd:root,
    env:{HOME:dirs.home,USERPROFILE:dirs.home,TMPDIR:dirs.tmp+'/',OPENBOT_USERDATA:dirs.profile,
      PATH:[path.dirname(fs.realpathSync(process.execPath)),'/usr/local/bin','/opt/homebrew/bin','/usr/bin','/bin','/usr/sbin','/sbin'].join(':'),
      LANG:'zh_CN.UTF-8',OPENBOT_DISCOVERY_AGENT_HOMES_JSON:'[]',OPENBOT_CODEX_HISTORY_SOURCES:'[]',OPENBOT_AGENT_HISTORY_SOURCES:'[]'},timeout:60000});
  const log=path.join(out,'electron.log');
  for (const stream of [app.process().stdout,app.process().stderr]) stream?.on('data',b=>fs.appendFileSync(log,b));
  page=await until(()=>app.windows().find(w=>w.url().endsWith('/renderer/index.html')),'owned native chat',45000);
  page.on('pageerror',e=>report.errors.push(e.message));
  await page.route(/^https?:\/\//,r=>r.abort());
  await page.locator('#chat-input').waitFor();
  await page.evaluate(()=>{window.__approvalRows=[];window.grokbot.onToolApproval(r=>window.__approvalRows.push(r));});
  const actual=await app.evaluate(({app})=>({source:app.getAppPath(),profile:app.getPath('userData'),pid:process.pid}));
  assert.equal(actual.source,root);assert.equal(actual.profile,dirs.profile);report.identity=actual; save();
}
function validateTool(name,args) {
  if(name==='harness_write') {
    assert(declaredFiles.has(args.file_path));
    assert(typeof args.content==='string' && args.content.length<=90000);
    if(turn===1) assert.equal(args.file_path,'plan.svg');
    else assert.notEqual(args.file_path,'plan.svg');
    return;
  }
  if(name==='harness_read' && turn===2 && args.file_path==='plan.svg') return;
  throw new Error('Unapproved operation '+name);
}
async function send(index) {
  turn=index+1;
  const handled=new Set();
  const editor=page.locator('#chat-input');await editor.fill(prompt[index]);await editor.press('Enter');
  const messages=()=>JSON.parse(fs.readFileSync(path.join(dirs.profile,'bots.json'),'utf8')).bots[0].messages;
  const answer=await until(async()=>{
    const rows=await page.evaluate(()=>window.__approvalRows);
    for(const row of rows) {
      if(handled.has(row.id)||report.approvals.some(x=>x.id===row.id)) continue;
      assert.equal(row.botId,botId);
      const providerCall=report.calls.filter(x=>x.turn===turn).flatMap(x=>x.toolCalls||[]).findLast(x=>x.name===row.name&&!x.approvalBound);
      assert(providerCall,'approval corresponds to a real provider call');
      validateTool(row.name,providerCall.args); providerCall.approvalBound=row.id;
      handled.add(row.id);report.approvals.push({id:row.id,name:row.name,turn,callId:providerCall.id});save();
      const button=page.locator('[data-approval-allow="'+row.id+'"]');await button.waitFor();await button.click();
    }
    const list=messages();const at=list.findIndex(x=>x.text===prompt[index]&&x.role==='user');
    return at>=0 && list.slice(at+1).find(x=>x.role==='bot'&&x.runId);
  },'model and real artifact tool completion '+turn,220000);
  await page.waitForFunction(()=>!document.querySelector('#btn-send').classList.contains('stop'));
  report.turns.push({turn,botId,conversation:'chat:'+botId,runId:answer.runId,reply:answer.text,
    files:Object.fromEntries([...declaredFiles].filter(n=>fs.existsSync(path.join(work,n))).map(n=>[n,sha(fs.readFileSync(path.join(work,n)))]))});save();
}
async function main() {
  relay=http.createServer(gateway);
  await new Promise(resolve=>relay.listen(0,'127.0.0.1',resolve));
  const bot={id:botId,name:'Office design Bot',avatar:'orbit',color:'#54bff3',harness:'dsh',providerId:'office_benchmark',model,toolsEnabled:false,
    executionLocation:'local',agent:null,messages:[],files:[],skills:[],memory:{profile:'',journal:[]},createdAt:100,
    executorBinding:{schema:1,executorId:'dsh',transport:null,model,revision:0,generation:0},executorState:{status:'idle'}};
  write(path.join(dirs.profile,'bots.json'),{version:7,bots:[bot],primaryBotId:botId,activeId:botId,botMode:'all',view:'chat',shared:{files:[],skills:[]}});
  write(path.join(dirs.profile,'config.json'),{activeProfileId:'office_benchmark',profiles:[{id:'office_benchmark',name:'Owned bounded Magpie relay',
    baseUrl:'http://127.0.0.1:'+relay.address().port+'/v1',apiKey:'SYNTHETIC_RELAY_ONLY',model}]});
  write(path.join(dirs.profile,'ui-appearance.json'),{schema:1,theme:'light',language:'zh-CN'});
  await require('../src/unified-workspace-profile').prepareUnifiedProfile({home:dirs.profile,upgradeOwnerStores:true,isBoundaryHeld:()=>!app});
  await launch();
  await send(0);
  assert.deepEqual(Object.keys(report.turns[0].files),['plan.svg']);
  await send(1);
  assert.equal(report.turns[0].files['plan.svg'],report.turns[1].files['plan.svg']);
  assert(report.turns[1].files['office.obj'] && report.turns[1].files['office.mtl']);
  assert.notEqual(report.turns[0].runId,report.turns[1].runId);
  for(const n of declaredFiles) fs.copyFileSync(path.join(work,n),path.join(dirs.artifact,n),fs.constants.COPYFILE_EXCL);
  const hist=JSON.parse(fs.readFileSync(path.join(dirs.profile,'tool-history.json'),'utf8'));
  assert(hist.events.some(e=>e.type==='result' && e.ok && e.name==='harness_read' && e.runId===report.turns[1].runId));
  assert(hist.events.some(e=>e.type==='result' && e.ok && ['harness_write','harness_bash'].includes(e.name) && e.runId===report.turns[1].runId));
  report.successfulToolReceipts=hist.events.filter(e=>e.type==='result'&&e.ok&&e.name.startsWith('harness_'));
  await page.screenshot({path:path.join(out,'owned-chat.png')});
  assert.deepEqual(report.errors,[]);
  report.ok=true;
}
main().catch(e=>{report.errors.push(e.stack||e.message);console.error(e);process.exitCode=1;}).finally(async()=>{
  if(app)try{const pid=app.process().pid;report.quit=await gracefulClose(app,out,{timeoutMs:55000});report.archive=await preserveProfileArchive({home:dirs.profile,output:out,pid});}
  catch(e){report.ok=false;report.errors.push(e.message);process.exitCode=1;}
  if(relay){relay.closeAllConnections();await new Promise(resolve=>relay.close(resolve));}
  save();
});
