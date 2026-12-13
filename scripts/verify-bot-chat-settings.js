#!/usr/bin/env node
'use strict';

// Exercise the actual renderer with synthetic state in a clean browser. Real
// logins, provider calls, native app launches and releases are separate checks.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {fingerprint} = require('../src/build-fingerprint');

const repo = path.resolve(__dirname, '..');
const base = process.env.OPENBOT_UI_EVIDENCE;
assert(base && path.isAbsolute(base), 'Set OPENBOT_UI_EVIDENCE to an absolute, writable directory');
const executable = process.env.OPENBOT_TEST_CHROMIUM ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : require('playwright-core').chromium.executablePath());
fs.accessSync(executable, fs.constants.X_OK);
// Native drag hit testing may require a full Chromium build on macOS.
const dragExecutable = process.env.OPENBOT_TEST_DRAG_CHROMIUM || executable;
fs.accessSync(dragExecutable, fs.constants.X_OK);
const axe = process.env.AXE_CORE_PATH || require.resolve('axe-core/axe.min.js');
assert(path.isAbsolute(axe) && fs.statSync(axe).isFile(), 'Provide axe-core for accessibility tests');
fs.mkdirSync(base, {recursive:true,mode:0o700});
const root = fs.mkdtempSync(path.join(base,'bot-chat-settings-'));
console.log('Evidence',root);
const cases = [
  ['isolated-renderer-network.e2e.cjs'],
  ['direct-plan-accounts-ui.e2e.cjs'],
  ['multi-codex-home-ui.e2e.js'],
  ['multi-codex-plan-ui.e2e.js'],
  ['system-permissions-ui.e2e.js'],
  ['settings-three-tabs-split.e2e.js'],
  ['settings-search-experience.e2e.cjs'],
  ['settings-consistency.e2e.cjs'],
  ['settings-consistency.e2e.cjs','mcp-preview',{CHECK_ONLY:'mcp-preview'}],
  ['settings-consistency.e2e.cjs','optional-packs',{CHECK_ONLY:'optional-packs'}],
  ['settings-consistency.e2e.cjs','settings-header',{CHECK_ONLY:'settings-header'}],
  ['desktop-plugin-n8n-ui.e2e.js','n8n-labels',{OPENBOT_N8N_CHROMIUM_LABELS:'1'}],
  ['primary-action-contrast.e2e.cjs'],
  ['desktop-bridge-status-ui.e2e.cjs'],
  ['agui-connections-ui.test.js'],
  ['bot-service-readiness-ui.e2e.cjs'],
  ['executor-picker-responsive.e2e.cjs'],
  ['desktop-plugins-ui.e2e.cjs'],
  ['memory-migration-ui.e2e.js'],
  ['feedback-proposals-ui.e2e.js'],
  ['release39-team-planner-ui.e2e.js'],
  ['semantic-settings-audit.e2e.cjs','settings-zh'],
  ['semantic-settings-audit.e2e.cjs','settings-en-dark',{
    OPENBOT_TEST_LANGUAGE:'en',OPENBOT_TEST_COLOR_SCHEME:'dark',OPENBOT_TEST_VIEWPORT_WIDTH:'980',OPENBOT_TEST_AGENT_BRANCH:'1'
  }],
  ['agent-brand-paint.e2e.cjs'],
  ['chat-connection-status.e2e.cjs'],
  ['codex-backup-controls.e2e.cjs'],
  ['chat-account-recovery.e2e.cjs'],
  ['chat-message-controls.e2e.cjs'],
  ['chat-history-viewport.e2e.cjs'],
  ['claude-gateway-ui.e2e.cjs'],
  ['claude-approval-review.e2e.cjs'],
  ['chat-handoffs-compact.e2e.js'],
  ['conversation-recall.e2e.cjs'],
  ['session-context-attach-ui.e2e.cjs','session-context-attach-ui',{OPENBOT_TEST_CHROMIUM:dragExecutable}],
  ['inspector-navigation.e2e.cjs'],
  ['composer-experience.e2e.cjs'],
  ['chat-surface-accessibility.e2e.cjs'],
  ['native-handoff-ui.e2e.cjs'],
  ['personal-session-details.e2e.cjs'],
  ['host-navigation-state.e2e.cjs'],
  ['sidebar-entry-tooltip.e2e.js'],
  ['rail-shortcuts-ui.e2e.cjs'],
  ['skill-system-ui.test.js']
];
// Some tests accept a group selector. A typo can make the child exit zero
// after running only the default page. Require each requested combination.
function verifyCoverage(name,dir) {
  const read = file => JSON.parse(fs.readFileSync(path.join(dir,file),'utf8'));
  const requireGrid = (seen,dimensions) => {
    const expected=dimensions.reduce((rows,axis)=>rows.flatMap(row=>axis.map(value=>[...row,value])),[[]]);
    const keys=new Set(seen.map(row=>JSON.stringify(row)));
    for(const row of expected) assert(keys.has(JSON.stringify(row)),name+' missing '+row.join(' / '));
    return expected.length;
  };
  if(['settings-consistency','mcp-preview','optional-packs','settings-header'].includes(name)){
    const {errors,unavailable,report,knownIssues=[]}=read('checks.json');
    assert.deepEqual(errors,[]);
    assert.deepEqual(unavailable,[]);
    assert.deepEqual(knownIssues,[]);
    assert(report.length && report.every(r=>r.overflow===0 && !r.outliers.length),'Offscreen settings controls');
  }
  if(name==='settings-header' || name==='optional-packs'){
    const {settingsHeaderAudit,runtimePackAudit}=read('checks.json');
    assert(settingsHeaderAudit.every(x=>x.headFits && x.titleFits && x.controlsFit &&
      !x.titleOptionsOverlap && !x.detailMoreOverlap && x.focus.active && x.focus.focusVisible),'Invalid header or keyboard focus');
    if(name==='settings-header'){
      const tags=['320-en-light','360-en-dark','420-en-light','420-zh-CN-dark','448-en-dark','520-zh-CN-light',
        '540-en-dark','541-en-light','600-zh-CN-dark','760-en-light','980-zh-CN-dark','1440-en-light'];
      return requireGrid(settingsHeaderAudit.map(x=>[x.tag]),[tags.map(t=>'header-'+t)]);
    }
    const tags=[420,980,1440].flatMap(width=>['zh-CN','en'].flatMap(lang=>['light','dark'].map(theme=>'optional-'+width+'-'+lang+'-'+theme)));
    requireGrid(settingsHeaderAudit.map(x=>[x.tag]),[tags]);
    requireGrid(runtimePackAudit.filter(x=>x.keyboardCheck).map(x=>[x.tag]),[
      ['optional-420-zh-CN-dark','optional-980-zh-CN-light','optional-1440-en-dark']
    ]);
    const packs=require('../src/optional-runtime-packs').listOptionalRuntimePacks().map(p=>p.id);
    assert(packs.length>=4,'Missing optional packs');
    return requireGrid(runtimePackAudit.flatMap(r=>r.optionalPacks.map(x=>[r.tag,x.packId])),[tags,packs]);
  }
  if(name==='n8n-labels'){
    const runs=fs.readdirSync(dir).filter(n=>n.startsWith('n8n-labels-chromium-'));
    assert.equal(runs.length,1,'Expected one n8n Chromium run');
    const data=read(path.join(runs[0],'labels-report.json'));
    assert(data.ok && data.pageErrors.length===0 && data.externalRequests.length===0,'Incomplete n8n labels run');
    assert(data.checks.some(x=>x.width===420 && x.touch?.tapped && x.touch.focusAfterTap && x.touch.height>=44),'Missing n8n touch control');
    assert(data.screenshots.length>=13 && data.screenshots.every(shot=>
      require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(dir,runs[0],shot.name))).digest('hex')===shot.sha256),
      'Missing or stale n8n screenshots');
    return requireGrid(data.checks.map(x=>[x.width,x.stage||x.selectedTail]),[
      [420,980,1440],['accessible-options','selected-label-visibility','east-tail-canary']
    ]);
  }
  if(name==='mcp-preview'){
    const {mcpPreview}=read('checks.json');
    return requireGrid(mcpPreview.map(x=>[x.tag,x.skin]),[
      [420,980,1440].flatMap(width=>['zh-CN','en'].flatMap(lang=>['light','dark'].map(theme=>'mcp-'+width+'-'+lang+'-'+theme))),
      ['studio','kimi','rail','terminal']
    ]);
  }
  if(name==='primary-action-contrast'){
    const {samples}=read('report.json');
    return requireGrid(samples.map(x=>[x.mode,x.component,x.state]),[
      ['system-light','system-dark','explicit-light','explicit-dark'],
      ['bridge','plugin','skin','feedback'],['default','hover','focus']
    ]);
  }
  if(name==='bot-service-readiness-ui'){
    const {checks}=read('report.json');
    return requireGrid(checks.map(x=>[x.width+'-'+x.language,x.name]),[
      ['1440-zh-CN','980-en','420-zh-CN'],['unpublished','invalid','running','withdrawn','removed','refresh-failed']
    ]);
  }
  if(name==='session-context-attach-ui'){
    const {runs,keyboard,touch,checks}=read('verification.json');
    requireGrid(runs.map(x=>[x.width]),[[1440,980,820,420]]);
    assert(checks.length>=32,'Missing drag or citation cases');
    assert(keyboard.mode==='keyboard' && touch.mode==='touch' && checks.every(row=>row.ok),'Missing successful keyboard or touch evidence');
    assert(checks.some(row=>row.ok && row.name.includes('Escape')),'Missing cancelled drag evidence');
    return checks.length;
  }
}
const report = {
  scope:'Isolated renderer with deterministic fixtures. No real account or release verification.',
  source:fingerprint().sourceSha256, started:new Date().toISOString(),results:[]
};
const writeReport = () => fs.writeFileSync(path.join(root,'report.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});
writeReport();
for (const [file,name=file.split('.')[0],extra] of cases) {
  const dir=path.join(root,name);
  fs.mkdirSync(dir,{mode:0o700});
  const home=path.join(dir,'home'),tmp=path.join(dir,'tmp');
  for(const p of [home,tmp])fs.mkdirSync(p,{mode:0o700});
  const env = {
    HOME:home,USERPROFILE:home,TMPDIR:tmp,TEMP:tmp,TMP:tmp,PATH:process.env.PATH,
    LANG:'en_US.UTF-8',AXE_CORE_PATH:axe,OPENBOT_TEST_CHROMIUM:executable,
    OPENBOT_UI_EVIDENCE:dir,OPENBOT_UI_EVIDENCE_DIR:dir,OPENBOT_THREE_TABS_EVIDENCE:dir,OPENBOT_SEARCH_EVIDENCE:dir,
    OPENBOT_SEMANTIC_EVIDENCE:dir,OPENBOT_COMPOSER_EVIDENCE:dir,OPENBOT_CHAT_SURFACE_EVIDENCE:dir,
    OPENBOT_INSPECTOR_NAV_EVIDENCE:dir,OPENBOT_FEEDBACK_UI_EVIDENCE:dir,DISCOVERY_TEST_CHROME:executable,
    OPENBOT_SESSION_CONTEXT_UI_EVIDENCE:dir,
    OPENBOT_TOOLTIP_EVIDENCE:dir,OPENBOT_PRIMARY_CONTRAST_EVIDENCE:dir,
    OPENBOT_MEMORY_UI_EVIDENCE:dir,OPENBOT_MEMORY_UI_CHROME:executable,OPENBOT_TEST_OUTPUT:dir,...extra
  };
  if(name==='n8n-labels')env.TMPDIR=env.TMP=env.TEMP=dir;
  if(process.platform==='win32')env.SystemRoot=process.env.SystemRoot;
  const fd=fs.openSync(path.join(dir,'run.log'),'wx',0o600);
  let result;
  try {
    result=spawnSync(process.execPath,[...(file.endsWith('.test.js')?['--test']:[]),path.join('test',file)],{
      env,cwd:repo,stdio:['ignore',fd,fd]
    });
  } finally {fs.closeSync(fd);}
  let ok=result.status===0&&!result.error&&!result.signal;
  let verifiedCases, evidenceError;
  if(ok) {
    try {
      verifiedCases=verifyCoverage(name,dir);
      if(file.endsWith('.test.js')||file==='sidebar-entry-tooltip.e2e.js') {
        const output=fs.readFileSync(path.join(dir,'run.log'),'utf8');
        assert.match(output,/\bpass [1-9]\d*\b/,'No passed tests reported');
        assert.doesNotMatch(output,/\b(?:fail|cancelled|skipped) [1-9]\d*\b/,'Incomplete test run');
      }
    } catch (e) {
      ok=false;
      evidenceError=String(e.message).slice(0,300);
      console.error(name,evidenceError);
    }
  }
  report.results.push({file,name,ok,code:result.status,signal:result.signal,error:result.error?.code,verifiedCases,evidenceError});
  console.log(ok?'PASS':'FAIL',name);
  writeReport();
}
report.sourceAtEnd=fingerprint().sourceSha256;
report.finished=new Date().toISOString();
report.ok=report.source===report.sourceAtEnd&&report.results.every(row=>row.ok);
writeReport();
if(!report.ok)process.exitCode=1;
