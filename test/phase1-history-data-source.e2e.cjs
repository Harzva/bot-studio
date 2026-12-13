'use strict';
// Current user-facing Data settings route, not the old project-sidebar path.
// All filesystem state used by Electron and both Codex homes is synthetic.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {_electron,chromium}=require('playwright-core');
const {Store}=require('../src/store');
const root=path.resolve(__dirname,'..');
const evidence=process.env.OPENBOT_HISTORY_DATA_AUTHORITATIVE_EVIDENCE;
assert.ok(evidence && path.isAbsolute(evidence));
fs.mkdirSync(evidence,{mode:0o700});
const tempHome=path.join(evidence,'home');
const profile=path.join(evidence,'profile');
const fixtureRootPath=path.join(evidence,'authorized-fictional-project');
const homes=['codex-a','codex-b'].map(x=>path.join(tempHome,x));
for(const dir of [tempHome,profile,fixtureRootPath])fs.mkdirSync(dir,{mode:0o700});
function createCodexHome(home, suffix) {
  // The adapter canonicalizes source homes before validating that rollout
  // files stay inside the selected source. Store fixture paths in that same
  // canonical form (macOS temp paths may otherwise traverse /var -> /private).
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  home = fs.realpathSync(home);
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true, mode: 0o700 });
  const state = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  state.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(61,1);
    CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER);
    CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT);
    CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,project_id TEXT,title TEXT,name TEXT,created_at INTEGER,updated_at INTEGER,model TEXT,model_provider TEXT,cwd TEXT,source TEXT,history_mode TEXT,archived INTEGER);
    INSERT INTO projects VALUES('shared-project','Shared fixture project',0);
    INSERT INTO project_roots VALUES('shared-project',0,'${fixtureRootPath.replaceAll("'", "''")}');`);
  const history = new DatabaseSync(path.join(home, 'thread_history_1.sqlite'));
  history.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(8,1);
    CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,rollout_ordinal INTEGER,created_at_ms INTEGER,item_json TEXT,item_type TEXT,updated_at_ordinal INTEGER DEFAULT 0);
    CREATE TABLE thread_history_projection_state(thread_id TEXT,next_rollout_byte_offset INTEGER,next_rollout_ordinal INTEGER);`);
  const insertThread = state.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const nowSeconds = Math.floor(Date.now() / 1000);
  function addThread(id, title, { projectId = 'shared-project', archived = 0, model = 'fixture-model' } = {}) {
    const rolloutPath = path.join(home, 'sessions', `rollout-${id}.jsonl`);
    const rollout = JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n';
    fs.writeFileSync(rolloutPath, rollout, { mode: 0o600 });
    insertThread.run(id, rolloutPath, projectId, title, title, nowSeconds - 100, nowSeconds + 100 - id.length,
      model, 'fixture-provider', fixtureRootPath, 'cli', 'paginated', archived);
    return { id, rolloutPath, rollout };
  }

  const first = addThread(`thread-${suffix}-00`, 'Session 00 · fixture conversation');
  for (let index = 1; index < 31; index += 1) addThread(`thread-${suffix}-${String(index).padStart(2, '0')}`, `Session ${String(index).padStart(2, '0')} · fixture conversation`, { model: index % 2 ? 'fixture-model' : null });
  const archived = addThread(`thread-${suffix}-archived`, 'Archived fixture conversation', { archived: 1 });
  const projectless = addThread(`thread-${suffix}-projectless`, 'Explicitly projectless fixture conversation', { projectId: null });
  const unknown = addThread(`thread-${suffix}-unknown`, 'Unknown membership fixture conversation', { projectId: null });
  const archivedUnassigned = addThread(`thread-${suffix}-archived-unassigned`, 'Archived projectless fixture conversation', { projectId: null, archived: 1 });
  const desktopState = {
    'projectless-thread-ids': [projectless.id, archivedUnassigned.id],
    'irrelevant_secret': 'MUST_NOT_BE_EXPORTED'
  };
  fs.writeFileSync(path.join(home, '.codex-global-state.json'), JSON.stringify(desktopState), { mode: 0o600 });

  history.prepare('INSERT INTO thread_history_projection_state VALUES(?,?,?)').run(first.id, Buffer.byteLength(first.rollout), 3);
  const insertItem = history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)');
  insertItem.run(first.id, 'turn-fixture', 'item-user', 1, Date.now(), JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: `Human history fixture ${suffix}. <script>window.__codexFixtureScriptRan=true</script>` }] }), 'userMessage', 1);
  insertItem.run(first.id, 'turn-fixture', 'item-assistant', 2, Date.now() + 1, JSON.stringify({ type: 'agentMessage', text: `Assistant history fixture ${suffix}.` }), 'agentMessage', 2);
  state.close(); history.close();
  return { first, archived, projectless, unknown, archivedUnassigned };
}

homes.forEach((home,i)=>createCodexHome(home,'home'+(i+1)));
const before = snapshot();
function snapshot() {
  const read = dir => fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name)).flatMap(entry=>{
    const p=path.join(dir,entry.name);
    return entry.isDirectory()?read(p):[[p,createHash('sha256').update(fs.readFileSync(p)).digest('hex')]];
  });
  return homes.flatMap(read);
}
const bots = ['fixture-a','fixture-b'].map((id,i)=>({id,name:'History Bot '+(i+1),avatar:'orbit',model:'fixture-no-provider',
  harness:'legacy',toolsEnabled:false,messages:[],files:[],skills:[],channels:{},memory:{profile:'',journal:[]}}));
assert.ok(new Store(profile).save({bots,activeId:bots[0].id,primaryBotId:bots[0].id,configOpen:false,botMode:'all',view:'chat'}).ok);
fs.writeFileSync(path.join(profile,'config.json'),'{}\n',{mode:0o600});
fs.writeFileSync(path.join(profile,'ui-appearance.json'),JSON.stringify({schema:1,theme:'dark',language:'en'}),{mode:0o600});
const deny='http://127.0.0.1:1';
const env={HOME:tempHome,PATH:process.env.PATH,TMPDIR:tempHome,OPENBOT_USERDATA:profile,
  OPENBOT_NO_FOREGROUND:'1', OPENBOT_DISABLE_BG_DISCOVERY:'1',
  ...(process.env.BOTSTUDIO_DESKTOP_NATIVE_FIXTURE==='1' ? Object.fromEntries(
    ['BOTSTUDIO_DESKTOP_NATIVE_FIXTURE','BOTSTUDIO_DESKTOP_FIXTURE_NODE','BOTSTUDIO_DESKTOP_MANAGED_FIXTURE','BOTSTUDIO_CLAUDE_PROBE_BIN','BOTSTUDIO_CLAUDE_PROBE_SDK','BOTSTUDIO_HANDOFF_CODEX_BIN']
      .map(key=>[key,process.env[key]])) : {}),
  OPENBOT_CODEX_HISTORY_SOURCES:JSON.stringify(homes),
  OPENBOT_AGENT_HISTORY_SOURCES:JSON.stringify(homes.map(home=>({runtime:'codex',path:home,label:'Codex · '+path.basename(home)}))),
  HTTP_PROXY:deny,HTTPS_PROXY:deny,ALL_PROXY:deny};
const report={ok:false,checks:[],timingMs:{launchToComposer:[],claudeHandoff:null,interruptedCodexRetry:null,lostReceiptRetry:null}};
const startupSignals={
  profilePreflightFailed:/startup profile preflight failed/i,
  childFatal:/FATAL:|UnhandledPromiseRejection/,
  rendererDebugReady:/DevTools listening/,
  nodeDebugReady:/Debugger listening/,
  startupRejection:/unhandled rejection/i,
};
const mainRenderer=require('node:url').pathToFileURL(path.join(root,'renderer','index.html')).href;
function getOwnDebuggerEndpoint() {
  const [port]=fs.readFileSync(path.join(profile,'DevToolsActivePort'),'utf8').trim().split('\n');
  assert.match(port,/^\d{1,5}$/);
  return 'http://127.0.0.1:'+port;
}
async function summarizeBrowserTargets() {
  try {
    const rows=await fetch(getOwnDebuggerEndpoint()+'/json/list',{signal:AbortSignal.timeout(2000)}).then(r=>r.json());
    return {profilesPrepared:fs.existsSync(path.join(profile,'.unified-workspace-profile.json')),
      renderedMain:rows.some(row=>row.type==='page'&&row.url===mainRenderer),
      pageTargets:rows.filter(row=>row.type==='page').length};
  } catch(e) { return {targetProbeUnavailable:true}; }
}
const save=()=>fs.writeFileSync(path.join(evidence,'receipt.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});
function pass(name){report.checks.push(name);console.log('PASS '+name);save();}
(async()=>{
 let app;
 async function startApp() {
  const started=performance.now();
  fs.rmSync(path.join(profile,'DevToolsActivePort'),{force:true});
  app=await _electron.launch({executablePath:require('electron'),args:[root,'--use-mock-keychain'],cwd:root,env,timeout:40000});
  report.startupSignals={};
  for(const stream of [app.process().stdout,app.process().stderr])stream?.on('data',chunk=>{
    for(const [key,re] of Object.entries(startupSignals))if(re.test(String(chunk)))report.startupSignals[key]=true;
  });
  // Target discovery is separate from ElectronApplication's window event.
  // On this Electron/Playwright pair the latter can miss the actual workbench.
  const deadline=Date.now()+(Number(process.env.OPENBOT_E2E_WINDOW_TIMEOUT_MS)||140000);
  let page, debuggerBrowser;
  while (!page && Date.now()<deadline && app.process().exitCode===null) {
    page=app.windows().find(candidate=>candidate.url()===mainRenderer);
    if (!page && !debuggerBrowser && (await summarizeBrowserTargets()).renderedMain) {
      debuggerBrowser=await chromium.connectOverCDP(getOwnDebuggerEndpoint(),{timeout:5000});
    }
    if (!page && debuggerBrowser) {
      page=debuggerBrowser.contexts().flatMap(context=>context.pages()).find(candidate=>candidate.url()===mainRenderer);
      if (page) report.rendererAttach='owned-loopback-cdp';
    }
    if (!page) await new Promise(resolve=>setTimeout(resolve,175));
  }
  report.ownedStartup=await Promise.race([
    app.evaluate(({app,BrowserWindow})=>({ready:app.isReady(),windows:BrowserWindow.getAllWindows().length,
      userData:app.getPath('userData'),packaged:app.isPackaged})).then(result=>({ready:result.ready,
      windows:result.windows,ownedProfile:result.userData===profile,packaged:result.packaged})).catch(()=>({mainProbeUnavailable:true})),
    new Promise(resolve=>{const id=setTimeout(()=>resolve({mainProbeTimedOut:true}),5000);id.unref();}),
  ]);
  if (!page) {
    report.browserStartup=await summarizeBrowserTargets();
    throw Error('No isolated workbench renderer target');
  }
  assert.deepEqual([report.ownedStartup.ready,report.ownedStartup.packaged,report.ownedStartup.ownedProfile],[true,false,true]);
  page.setDefaultTimeout(10000);
  await app.evaluate(({ipcMain,session})=>{
    session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(_d,cb)=>cb({cancel:true}));
    const channel='unified-workspace:agent-history',map=ipcMain._invokeHandlers,original=map.get(channel);
    if(typeof original!=='function')throw Error('No real source IPC');
    globalThis.__phase1Reads=[];
    map.set(channel,function(event,input){__phase1Reads.push(input.action);return original.call(this,event,input);});
  });
  await page.locator('#chat-input').waitFor();
  report.timingMs.launchToComposer.push(Math.round(performance.now()-started));
  return page;
 }
 async function closeApp() {
  if(!app)return true;
  const child=app.process();
  const timer=new Promise(resolve=>{const id=setTimeout(()=>resolve(false),6500);id.unref();});
  const closed=await Promise.race([app.close().then(()=>true,()=>false),timer]);
  if(!closed && child.exitCode===null && child.signalCode===null) {
    child.kill('SIGTERM');
    await new Promise(resolve=>setTimeout(resolve,850));
    if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL');
    report.ownedFixtureStopped=true;
  }
  app=null;
  return closed;
 }
 try {
  let page=await startApp();
  const readActions=()=>app.evaluate(()=>globalThis.__phase1Reads);
  const accidental=await page.evaluate(()=>window.grokbot.sessionHandoffPrepare({spaceId:'personal',
    sourceThreadId:'synthetic-not-an-active-thread',nativeTarget:'claude',previewDigest:'a'.repeat(64)}));
  assert.equal(accidental.ok,false);
  assert.equal(accidental.code,'UW_NATIVE_HANDOFF_UNAVAILABLE');
  pass('real IPC: disabled native App entry rejects rather than silently planning a summary handoff');
  if (process.env.BOTSTUDIO_DESKTOP_NATIVE_FIXTURE==='1') {
    const scope={spaceId:'personal'};
    const proof=()=>JSON.parse(fs.readFileSync(path.join(evidence,'native-app-proof.json'),'utf8'));
    const approve=(target)=>fs.writeFileSync(path.join(evidence,'native-app-approved-target'),target+'\n',{mode:0o600});
    const call=(request)=>page.evaluate(input=>window.grokbot.sessionHandoffNative(input),{...scope,...request});
    approve('claude');
    const rejected=await call({action:'preview',sourceThreadId:'wrong-thread',operationId:'desktop-wrong-source'});
    assert.equal(rejected.ok,false);
    const sourceThreadId=proof().sourceThreadId;
    assert.equal(typeof sourceThreadId,'string');
    const preview=async label=>{
      const result=await call({action:'preview',sourceThreadId,operationId:'desktop-preview-'+label});
      assert.equal(result.ok,true,JSON.stringify(result));return result.preview;
    };
    const prepare=async (label,v)=>call({action:'prepare',sourceThreadId,previewDigest:v.digest,operationId:'desktop-prepare-'+label});
    const v=await preview('initial');
    assert.equal(v.target,'claude');
    assert.ok(v.report.retainedMessages>=2);
    assert.equal(proof().providerRequests,0);
    const forbidden=await call({action:'preview',sourceThreadId,operationId:'desktop-arg',nativeTarget:'codex'});
    assert.equal(forbidden.code,'INVALID_ARGUMENT');
    approve('codex');
    assert.equal((await prepare('stale',v)).code,'UW_NATIVE_HANDOFF_SOURCE_CHANGED');
    approve('claude');
    const prepared=await prepare('cancel',await preview('cancel'));
    assert.equal(prepared.ok,true,JSON.stringify(prepared));
    fs.writeFileSync(path.join(evidence,'native-app-restart-pending'),prepared.transaction.id+'\n',{mode:0o600});
    assert.equal(await closeApp(),true,'Fixture did not gracefully close before restart');
    page=await startApp();
    const canceled=await call({action:'cancel',transactionId:prepared.transaction.id,operationId:'desktop-cancel-op'});
    assert.equal(proof().restartAwaitedExplicitAction,true);
    assert.equal(proof().restartDidNotWrite,true);
    pass('App restart: persisted pending transaction waits for an explicit action and does not initialize a native target');
    assert.equal(canceled.transaction.status,'canceled');
    assert.equal(proof().cancelNoWrite,true);
    pass('App IPC: preview read-only, stale approval rejected and cancellation creates no native target');
    const mountCard=(dropPrepare=false)=>page.evaluate(async ({threadId,dropPrepare})=>{
      const mount=document.createElement('div');mount.id='native-electron-fixture-card';
      document.getElementById('chat-panel').insertBefore(mount,document.getElementById('chat-panel').firstChild);
      const live=window.grokbot;
      let loseFirstReceipt=true;
      const bridge={
        sessionHandoffNativeEnabled:()=>live.sessionHandoffNativeEnabled(),
        sessionHandoffNative:async req=>{
          const receipt=await live.sessionHandoffNative(req);
          if(req.action==='prepare'&&receipt?.ok===true&&dropPrepare){dropPrepare=false;throw Error('Injected loss of prepare receipt');}
          if(req.action==='send'&&receipt?.accepted===true&&loseFirstReceipt){loseFirstReceipt=false;throw Error('Injected loss of send receipt');}
          return receipt;
        }
      };
      await window.OpenBotNativeHandoff.mount(mount,bridge).update({threadId,spaceId:'personal'});
    },{threadId:sourceThreadId,dropPrepare});
    await mountCard(true);
    const controls=()=>{
      const panel=page.locator('#native-electron-fixture-card');
      return {panel,show:panel.getByRole('button',{name:'Preview native handoff',exact:true}),
        yes:panel.getByRole('button',{name:'Confirm native handoff',exact:true}),notice:panel.getByRole('status')};
    };
    const expectReview = async (container, target) => {
      const summary = container.locator('.ob-nh-summary');
      await summary.getByText(target, { exact: true }).waitFor();
      await summary.getByText(/Retained \d+.*Omitted \d+.*Redacted \d+/).waitFor();
      await container.getByText('Read-only preview. No target session has been created.', { exact: true }).waitFor();
    };
    let {panel,show,yes,notice}=controls();
    await show.waitFor();
    const unavailable = panel.locator('button').filter({ hasText: /^Confirm native handoff$/ });
    assert.equal(await unavailable.isDisabled(),true);
    assert.equal(await unavailable.isHidden(),true);
    await show.click();
    await expectReview(panel, 'Claude Code');
    await yes.click();
    await notice.getByText('Not confirmed by the host. Retry manually; nothing is replayed automatically.').waitFor();
    approve('codex');
    await panel.getByRole('button',{name:'Cancel native handoff',exact:true}).click();
    await notice.getByText('Native handoff canceled.').waitFor();
    assert.equal(proof().cancelNoWrite,true);
    assert.equal(proof().providerRequests,0);
    pass('App prepare receipt loss: resolve by original operation and cancel despite target choice changing');
    approve('claude');
    await show.click();
    await expectReview(panel, 'Claude Code');
    await notice.getByText('Read-only preview. No target session has been created.').waitFor();
    assert.equal(proof().providerRequests,0);
    await panel.screenshot({path:path.join(evidence,'native-app-preview.png')});
    const claudeStart=performance.now();
    await yes.click();
    await notice.getByText('Native handoff confirmed. The logical conversation is unchanged.').waitFor();
    report.timingMs.claudeHandoff=Math.round(performance.now()-claudeStart);
    assert.equal(proof().providerRequests,0);
    pass('App visible controls: real preview shows the target and loss counts; explicit click confirms');
    const draft=panel.getByRole('textbox',{name:'New message in the same conversation'});
    const send=panel.getByRole('button',{name:'Send to same conversation',exact:true});
    await draft.fill('Desktop explicit follow-up');
    await send.click();
    await panel.getByText('No receipt. Draft kept; retry manually.',{exact:true}).waitFor();
    assert.equal(await draft.inputValue(),'Desktop explicit follow-up');
    assert.equal(proof().providerRequests,1);
    const retryStart=performance.now();
    await send.click();
    await panel.getByText('Message sent to the same conversation.',{exact:true}).waitFor();
    report.timingMs.lostReceiptRetry=Math.round(performance.now()-retryStart);
    assert.equal(await draft.inputValue(),'');
    assert.equal(proof().providerRequests,1);
    assert.equal(proof().priorHistoryAtTarget,true);
    assert.equal(proof().explicitMessageDone,true);
    pass('App IPC: actual Claude resume; explicit message and same-operation replay dispatch only once');
    approve('codex');
    await show.click();
    await expectReview(panel, 'Codex');
    await yes.click();
    await notice.getByText('Not confirmed by the host. Retry manually; nothing is replayed automatically.').waitFor();
    assert.equal(proof().fileWrittenBeforeDatabaseCommit,true);
    assert.equal(proof().nativeRoundTrip,false);
    assert.equal(await closeApp(),true,'Fixture did not gracefully close after the interruption');
    page=await startApp();
    const readBack=await call({action:'preview',sourceThreadId:'not-approved',operationId:'desktop-recover-on-restart'});
    assert.equal(readBack.ok,false);
    assert.equal(proof().postWriteRestartDidNotCommit,true);
    assert.equal(proof().nativeRoundTrip,false);
    await mountCard();
    ({panel,notice}=controls());
    const codexRetryStart=performance.now();
    await panel.getByRole('button',{name:'Continue confirmed handoff',exact:true}).click();
    await notice.getByText('Native handoff confirmed. The logical conversation is unchanged.').waitFor();
    report.timingMs.interruptedCodexRetry=Math.round(performance.now()-codexRetryStart);
    assert.equal(proof().retryReusedWrittenTarget,true);
    pass('App interruption: same published native target reused only after explicit retry following restart');
    assert.equal(proof().nativeRoundTrip,true);
    assert.equal(proof().providerRequests,1);
    pass('App IPC: actual Codex readback with same logical Thread, same Bot and both history segments');
    approve('claude');
    await panel.getByRole('button',{name:'Preview native handoff',exact:true}).click();
    await expectReview(panel, 'Claude Code');
    await panel.getByRole('button',{name:'Confirm native handoff',exact:true}).click();
    await notice.getByText('Not confirmed by the host. Retry manually; nothing is replayed automatically.').waitFor();
    await panel.getByRole('button',{name:'Cancel native handoff',exact:true}).click();
    if(process.env.BOTSTUDIO_DESKTOP_MANAGED_FIXTURE==='1'){
      await notice.getByText('Handoff canceled. The app-created preparation was preserved separately, not deleted.').waitFor();
      assert.equal(proof().afterWriteCancelQuarantined,true);
      pass('App managed cancellation after write: verified artifact is preserved separately byte-for-byte and original driver remains');
    }else{
      await notice.getByText('Handoff canceled. A prepared native file may remain; nothing was automatically deleted.').waitFor();
      assert.equal(proof().afterWriteCancelNoBlindDeletion,true);
      pass('App cancellation after write: original driver remains; retained file explicitly reported, never blindly deleted');
    }
    assert.equal(proof().afterWriteCancelKeptOriginalDriver,true);
    assert.equal(proof().providerRequests,1);
    report.ok=true;
    return;
  }
  assert.deepEqual(await page.evaluate(()=>window.grokbot.sessionHandoffNativeEnabled()),{ok:true,enabled:false});
  assert.equal(await page.locator('#ob-native-handoff-mount').isHidden(),true);
  const unconfigured=await page.evaluate(()=>window.grokbot.sessionHandoffNative({action:'preview',spaceId:'personal',
    sourceThreadId:'synthetic-not-an-active-thread',operationId:'fixture-preview'}));
  assert.equal(unconfigured.ok,false);
  assert.equal(unconfigured.code,'UW_NATIVE_HANDOFF_UNAVAILABLE');
  pass('real IPC: the separate native channel is disabled without a host authorizer');
  const history=page.locator('#set-imported-history');
  const data=page.locator('#set-imported-history-mount');
  const show=async()=>{
    const settings=page.locator('#set-mask');
    if(!await settings.isVisible())await page.locator('#btn-settings').click();
    await page.locator('#set-tab-data').click();
    await history.waitFor();
    if(await history.getAttribute('open')===null)await history.locator('summary').click();
  };
  await show();
  const connect=data.getByRole('button',{name:'Connect agent histories',exact:true});
  await connect.waitFor();
  assert.deepEqual(await readActions(),[]);
  assert.equal(await page.locator('#sidebar [data-ouw-codex-source]').count(),0);
  pass('real IPC: no history scan until explicit consent');
  await connect.click();
  await data.locator('.ouw-codex-project-open').nth(1).waitFor();
  const sources=await data.locator('[data-ouw-codex-source]').evaluateAll(rows=>rows.map(x=>x.dataset.ouwCodexSource));
  assert.equal(new Set(sources).size,2);
  const beforeThreads=await page.evaluate(async()=>((await window.grokbot.unifiedWorkspaceState({spaceId:'personal',scopeRevision:1})).threads||[]).map(x=>x.id).sort());
  await data.locator('.ouw-codex-project-open').first().click();
  await page.locator('#set-mask').waitFor({state:'hidden'});
  const active=page.locator('.ouw-page:not([hidden])');
  const rows=active.locator('.ouw-codex-thread-row');
  await page.waitForFunction(()=>document.querySelectorAll('.ouw-page:not([hidden]) .ouw-codex-thread-row').length===30);
  const more=active.getByRole('button',{name:/load more|next page|more sessions/i});
  if(await more.count()){
    await more.first().click();
    await page.waitForFunction(()=>document.querySelectorAll('.ouw-page:not([hidden]) .ouw-codex-thread-row').length===31);
  } else if(await active.locator('.ouw-codex-page-more').count()){
    await active.locator('.ouw-codex-page-more').click();
    await page.waitForFunction(()=>document.querySelectorAll('.ouw-page:not([hidden]) .ouw-codex-thread-row').length===31);
  } else throw Error('No real pagination action');
  pass('real IPC: independent stores and native history pagination');
  await rows.filter({hasText:'Session 00'}).click();
  await active.locator('.ouw-codex-message').nth(1).waitFor();
  const text=await active.innerText();
  assert.match(text,/Human history fixture/);
  assert.match(text,/Assistant history fixture/);
  assert.equal(await page.evaluate(()=>window.__codexFixtureScriptRan===true),false);
  assert.equal(await active.getByRole('button',{name:/^(send|resume|run)$/i}).count(),0);
  const afterThreads=await page.evaluate(async()=>((await window.grokbot.unifiedWorkspaceState({spaceId:'personal',scopeRevision:1})).threads||[]).map(x=>x.id).sort());
  assert.deepEqual(afterThreads,beforeThreads);
  await page.screenshot({path:path.join(evidence,'data-history-readonly.png')});
  pass('real IPC: opening external history is read-only and creates no Bot-owned thread');
  await show();
  await data.getByRole('button',{name:'Hide agent histories',exact:true}).click();
  await connect.waitFor();
  assert.equal(await data.locator('[data-ouw-codex-source]').count(),0);
  assert.deepEqual(snapshot(),before);
  pass('real IPC: opt-out hides sources and leaves every source byte unchanged');
  report.ok=true;
 } catch(e){report.failure=String(e?.stack||e);process.exitCode=1;console.error(report.failure);}
 finally {
   await closeApp();
   save();
   if(report.ownedFixtureStopped)process.exit(process.exitCode || 1);
 }
})();
