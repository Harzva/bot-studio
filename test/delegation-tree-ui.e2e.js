'use strict';

// Drive the installed renderer through the same workspace commands as the desktop.
// All tasks, Bot profiles and conversations belong to a fresh local test profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { Config } = require('../src/config');
const { spawnSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { createIsolatedUiHome } = require('./full-integration-candidate-helper');

const repo = path.resolve(__dirname, '..');
const bundle = process.argv[2] && path.resolve(process.argv[2]);
const out = path.resolve(process.env.OPENBOT_DELEGATION_E2E_OUT || path.join(repo, '..', 'evidence'));
const stage = process.env.OPENBOT_DELEGATION_STAGE || (bundle ? 'packaged' : 'source');
const wanted = '直接派出 3 项（含下游共 5 项）';
const owned = createIsolatedUiHome('delegation-tree-');
const names = ['总控 Bot', '分析 Bot', '构建 Bot', '通知 Bot', '扫描 Bot', '审计 Bot'];
const bots = names.map((name, i) => ({
  id: 'delegationbot' + i, name, providerId: 'delegation-e2e', model:'local-fixture', avatar: 'sprout', color: '#52765f', harness: 'legacy',
  messages: [], files: [], skills: [], toolsEnabled: false, channels: {}, memory: { profile: '', journal: [] }
}));
assert.equal(new Store(owned.profile).save({version: 6, bots, primaryBotId: bots[0].id, activeId: bots[0].id,
  view: 'chat', botMode: 'all', shared: { files: [], skills: [] }}).ok, true);
fs.mkdirSync(out, {recursive:true});
fs.writeFileSync(path.join(owned.profile, 'ui-appearance.json'), JSON.stringify({schema:1, theme:'light', language:'zh-CN'}));
const report = {stage, checks: [], screenshots: [], pageErrors: []};

const requests = [];
const provider = http.createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') { response.writeHead(404).end(); return; }
  try {
    let text = '';
    for await (const chunk of request) text += chunk;
    const payload = JSON.parse(text);
    requests.push(payload.messages || []);
    const message = {role:'assistant', content:'已收到任务上下文。'};
    if (payload.stream) {
      response.writeHead(200, {'Content-Type':'text/event-stream'});
      response.end('data: ' + JSON.stringify({id:'owned', model:'local-fixture',choices:[{index:0,delta:message,finish_reason:null}]}) +
        '\n\ndata: ' + JSON.stringify({id:'owned',choices:[{index:0,delta:{},finish_reason:'stop'}]}) + '\n\ndata: [DONE]\n\n');
    } else {
      response.writeHead(200, {'Content-Type':'application/json'});
      response.end(JSON.stringify({id:'owned', model:'local-fixture',choices:[{index:0,message,finish_reason:'stop'}]}));
    }
  } catch (_) { if (!response.destroyed) response.writeHead(400).end(); }
});
async function run() {
  await new Promise(resolve => provider.listen(0,'127.0.0.1',resolve));
  const config = new Config(owned.profile);
  assert(config.upsertProfile({id:'delegation-e2e',name:'本地验收', baseUrl:'http://127.0.0.1:'+provider.address().port+'/v1',
    apiKey:'owned-local-test',model:'local-fixture'}).ok);
  assert(config.selectProfile('delegation-e2e').ok);
  const executable = bundle ? path.join(bundle, 'Contents/MacOS/Bot Studio') : (process.env.OPENBOT_DELEGATION_TEST_ELECTRON || require('electron'));
  const app = await _electron.launch({cwd: repo, executablePath: executable,
    args: [...(bundle ? [] : [repo]), '--use-mock-keychain', '--user-data-dir=' + owned.profile],
    env: {...owned.env, OPENBOT_NO_FOREGROUND: '1', OPENBOT_DISABLE_BG_DISCOVERY: '1', OPENBOT_CODEX_HISTORY_SOURCES: '[]'},
    timeout: 240000});
  let page;
  try {
    for (let i=0;i<1200 && !page;i++) {
      page=app.windows().find(p=>p.url().endsWith('/renderer/index.html'));
      if(!page) await new Promise(resolve=>setTimeout(resolve,200));
    }
    if (!page) {
      report.windows = await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().map(w => ({
        id: w.id, url: w.webContents.getURL(), crashed: w.webContents.isCrashed()
      })));
      throw new Error('The task window did not open: ' + JSON.stringify(report.windows));
    }
    page.setDefaultTimeout(90000);
    const win=await app.browserWindow(page);
    await win.evaluate(w=>w.setSize(1390,900));
    report.url=page.url();
    report.identity=await app.evaluate(({app})=>({packaged:app.isPackaged, profile:app.getPath('userData'), appPath:app.getAppPath()}));
    assert.equal(report.identity.profile,owned.profile);
    assert.equal(report.identity.packaged,Boolean(bundle));
    if(bundle) assert.equal(report.identity.appPath,path.join(bundle,'Contents/Resources/app.asar'));
    page.on('pageerror',error=>report.pageErrors.push(error.message));
    await page.waitForFunction(()=>document.readyState!=='loading' && typeof window.grokbot?.unifiedWorkspaceCommand==='function');
    const scope={spaceId:'personal',scopeRevision:1};
    const bridge=async(method,input={})=>{
      const result=await page.evaluate(async ({method,input})=>window.grokbot[method](input),{method,input:{...scope,...input}});
      assert.notEqual(result?.ok,false,JSON.stringify(result)); return result;
    };
    const command=(action,input)=>bridge('unifiedWorkspaceCommand',{action,operationId:crypto.randomUUID(),...input});
    const state=await bridge('unifiedWorkspaceState');
    const botRef=i=>({type:'BotInstanceRef',id:state.bots.find(b=>b.botId===bots[i].id).id});
    const project=(await command('createProject',{name:'发布协作',description:'桌面委派导航验收'})).entity;
    await command('relate',{subjectRef:botRef(0),predicate:'bot_owns_project',objectRef:{type:'Project',id:project.id}});
    const root=(await command('createTask',{goal:'发布巡检',ownerBotRef:botRef(0),primaryProjectId:project.id})).entity;
    const delegate=(parent,bot,goal)=>command('delegateTask',{taskId:parent.id,assigneeBotRef:botRef(bot),goal});
    const analysis=await delegate(root,1,'风险分析');
    const build=await delegate(root,2,'构建检查');
    const notify=await delegate(root,3,'发布通知');
    const snap=async(name)=>{
      const file=stage+'-'+name+'.png'; await page.screenshot({path:path.join(out,file)});report.screenshots.push(file);
    };
    const summary=id=>page.locator('[data-ouw-delegation-summary="'+id+'"]:visible');
    const tree=()=>page.locator('[data-ouw-delegation-tree]:visible');
    const check=name=>report.checks.push(name);
    const rootHeader=summary(root.id);
    // Reopen the app shell to prove that the workspace, not a renderer-only mock, owns the records.
    await page.reload();
    await page.waitForLoadState('domcontentloaded');
    const sessionRow=page.locator([
      '[data-bot-related-thread="'+analysis.returnThreadId+'"]:visible',
      '[data-ouw-experiment-task-thread="'+analysis.returnThreadId+'"]:visible',
      '[data-ouw-thread-id="'+analysis.returnThreadId+'"]:visible'
    ].join(',')).first();
    await sessionRow.click();
    await rootHeader.waitFor();
    const count=rootHeader.locator('[data-ouw-delegation-count]');
    assert.equal((await count.innerText()).trim(),'直接派出 3 项');
    assert.equal(await tree().count(),0);
    check('3 directly delegated tasks with no grandchildren render exactly 直接派出 3 项; tree starts closed');
    const recipients=rootHeader.locator('[data-ouw-delegation-child]:visible');
    const more=rootHeader.locator('[data-ouw-delegation-children-toggle]');
    assert.equal(await recipients.count(),2);
    await more.click();
    assert.equal(await recipients.count(),3);
    assert(await rootHeader.locator('[data-ouw-delegation-child="'+notify.entity.id+'"]').isVisible());
    await more.click();
    assert.equal(await recipients.count(),2);
    check('two direct recipients are visible by default; More reveals the third and closes again');
    await snap('three-direct');
    const scan=await delegate(analysis.entity,4,'配置扫描');
    const audit=await delegate(analysis.entity,5,'权限审计');
    await page.waitForFunction(({id,wanted})=>[...document.querySelectorAll('[data-ouw-delegation-summary]')].some(n=>n.dataset.ouwDelegationSummary===id && n.offsetWidth && n.querySelector('[data-ouw-delegation-count]')?.textContent.trim()===wanted),{id:root.id,wanted});
    assert.equal(await tree().count(),0);
    check('live summary counts 3 direct and 5 total descendants, excluding the current root');
    await snap('three-plus-two');
    const sidebar=page.locator('#sidebar');
    if(await sidebar.count()) assert.doesNotMatch(await sidebar.innerText(),/直接派出|含下游共/);
    assert.equal(await page.locator('[data-ouw-delegation-count]:visible').count(),1);
    check('only the current task header carries the delegation count');
    await rootHeader.locator('[data-ouw-delegation-tree-toggle]').click();
    await tree().waitFor();
    const node=id=>tree().locator('[data-ouw-delegation-node="'+id+'"]');
    const parentId=locator=>locator.evaluate(el=>el.parentElement.closest('[data-ouw-delegation-node]')?.getAttribute('data-ouw-delegation-node')||null);
    const expected=[[analysis.entity,root],[build.entity,root],[notify.entity,root],[scan.entity,analysis.entity],[audit.entity,analysis.entity]];
    await node(audit.entity.id).waitFor();
    assert.equal(await tree().locator('[data-ouw-delegation-node]').count(),6);
    for(const [child,parent] of expected)assert.equal(await parentId(node(child.id)),parent.id);
    check('on-demand tree contains six task instances with all five correct parent-child edges');
    await snap('expanded-tree');
    await rootHeader.locator('[data-ouw-delegation-tree-toggle]').click();
    await rootHeader.locator('[data-ouw-delegation-child="'+analysis.entity.id+'"]').click();
    const middle=summary(analysis.entity.id); await middle.waitFor();
    assert.equal((await middle.locator('[data-ouw-delegation-count]').innerText()).trim(),'直接派出 2 项');
    assert.match(await middle.locator('[data-ouw-delegation-parent="'+root.id+'"]').innerText(),/总控/);
    const leafButton=middle.locator('[data-ouw-delegation-child="'+audit.entity.id+'"]');
    assert.match(await leafButton.innerText(),/审计/);
    await snap('upstream-downstream');
    await leafButton.click();
    const leaf=summary(audit.entity.id);await leaf.waitFor();
    assert.match(await leaf.locator('[data-ouw-delegation-parent="'+analysis.entity.id+'"]').innerText(),/分析/);
    assert.doesNotMatch(await leaf.innerText(),/直接派出 0 项/);
    await leaf.locator('[data-ouw-delegation-parent="'+analysis.entity.id+'"]').click();
    await middle.waitFor();
    await middle.locator('[data-ouw-delegation-parent="'+root.id+'"]').click();
    await rootHeader.waitFor(); assert.equal((await count.innerText()).trim(),wanted);
    check('root → analysis → audit → analysis → root navigation keeps the exact task identity and executor');
    // A second task under the same Bot must not enter this tree.
    const unrelated=(await command('createTask',{goal:'单独巡检',ownerBotRef:botRef(0),primaryProjectId:project.id})).entity;
    await delegate(unrelated,1,'另一份风险分析');
    const inScope=await bridge('unifiedWorkspaceDelegation',{taskId:root.id,tree:true});
    assert(!JSON.stringify(inScope).includes(unrelated.id));
    assert.equal((await count.innerText()).trim(),wanted);
    check('same-Bot unrelated task stays outside the current delegation tree');
    await command('sendThread',{threadId:analysis.thread.id,text:'验收：请确认当前任务。'});
    let context;
    for(let i=0;i<450&&!context;i++){
      const messages=requests.flat();
      for(const msg of messages){
        const input=typeof msg.content==='string'?msg.content:'';
        const match=input.match(/当前任务的委派关系[^\n{]*({[^\n]+})/);
        if(match){try { context=JSON.parse(match[1]); }catch(_){} }
      }
      if(!context)await new Promise(resolve=>setTimeout(resolve,200));
    }
    assert(context,'the isolated provider must actually receive the task delegation context');
    assert.equal(context.currentTaskId,analysis.entity.id);
    assert.equal(context.delegatedBy.taskId,root.id);
    assert.deepEqual(new Set(context.delegatedTo.map(child=>child.taskId)),new Set([scan.entity.id,audit.entity.id]));
    report.agentContext=context;
    check('the model request for the middle Agent contains its exact assigning task and two delegated recipients');
    await require('./delegation-approval-ui-check')({page,win,owned,bridge,scope,root,rootHeader,sessionRow,
      leaf:audit,botId:bots[5].id,executor:botRef(5),snap,check});
    assert.deepEqual(report.pageErrors, []);
    report.ok=true;
    console.log(JSON.stringify({stage,ok:true,checks:report.checks}));
  } catch(error) {
    report.error=error.message;
    if(page){
      await page.screenshot({path:path.join(out,stage+'-navigation-diagnostic.png')}).catch(()=>{});
      report.visibleRows=await page.locator('[data-ouw-thread-id]:visible,[data-ouw-experiment-task-thread]:visible,[data-bot-related-project]:visible').evaluateAll(items=>items.slice(0,30).map(x=>[x.tagName,x.className,x.textContent.substring(0,75)] )).catch(()=>[]);
    }
    throw error;
  } finally {
    fs.writeFileSync(path.join(out,stage+'-tree-ui.json'),JSON.stringify(report,null,2)+'\n');
    const proc=app.process();
    const clean=setTimeout(()=>{
      const command=spawnSync('ps',['-p',String(proc.pid),'-o','command='],{encoding:'utf8'}).stdout?.trim();
      if(command?.startsWith(executable+' ')&&command.includes('--user-data-dir='+owned.profile)) proc.kill('SIGKILL');
    },20000);
    try{await app.close();}finally{clearTimeout(clean);}
  }
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>provider.close());
