#!/usr/bin/env node
'use strict';

// Bounded visual review for primary-brain/workspace-lead marks and hierarchy
// connectors. It uses synthetic Bots/spaces, an isolated profile, no model requests, and normal
// app shutdown. OPENBOT_E2E_APP selects an exact packaged candidate for the
// same checks; it must never point at the canonical installed App.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { more } = require('./ui-helpers');
const { fingerprint } = require('../src/build-fingerprint');
const { validateConsolidatedCandidate } = require('./consolidation-candidate-helper');
const { seed, sleep, until, gracefulClose } = require('./org-chart-fixtures');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');

const root = path.resolve(__dirname, '..');
const sourceStart = fingerprint(root);
const uiLanguage = process.env.OPENBOT_E2E_LANGUAGE === 'en' ? 'en' : 'zh-CN';
const uiText = (zh, en) => uiLanguage === 'en' ? en : zh;
const selectedApp = process.env.OPENBOT_E2E_APP ? path.resolve(process.env.OPENBOT_E2E_APP) : '';
if (selectedApp) {
  const canonical = path.join(os.homedir(), 'Applications', 'OpenBot.app');
  assert(selectedApp.endsWith('.app'), 'OPENBOT_E2E_APP must identify an App bundle');
  assert.notEqual(selectedApp, canonical, 'the canonical installed App is out of scope');
  assert(fs.existsSync(selectedApp), 'the selected candidate App must exist');
  assert(fs.lstatSync(selectedApp).isDirectory() && !fs.lstatSync(selectedApp).isSymbolicLink(), 'candidate App must be a real directory');
  assert.notEqual(fs.realpathSync(selectedApp), fs.realpathSync(canonical), 'candidate must not resolve to canonical App');
  assert(fs.statSync(path.join(selectedApp, 'Contents', 'Resources', 'app.asar')).isFile(), 'candidate must contain app.asar');
}

const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-org-badge-review-')));
if (selectedApp) {
  assert(process.env.OPENBOT_E2E_OUT && path.isAbsolute(process.env.OPENBOT_E2E_OUT),
    'Packaged visual review requires an absolute owned evidence directory.');
}
const candidateIdentity = selectedApp ? validateConsolidatedCandidate(selectedApp, output, root) : null;
if (selectedApp) assert(candidateIdentity, 'Only the exact frozen consolidated candidate may run.');
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-org-badge-owned-'));
const home = path.join(owned, 'data');
const userHome = path.join(owned, 'user');
const checks = [], screenshots = [], identities = [], teardown = [], archiveProofs = [], rendererErrors = [], modelRequests = [];
let app, page, server, failure, spaces = {}, denseMembershipEdges = [], denseMembershipTrunks = [], resetMenuEvidence = [], chartConnectorEvidence = null;

function record(name) {
  checks.push({ name, ok: true });
  console.log('PASS ' + name);
}

async function invoke(method, value) {
  return page.evaluate(async ({ method, value }) => {
    try { return await window.grokbot[method](value); }
    catch (error) { return { rejected: true, message: error.message }; }
  }, { method, value });
}

async function capture(name) {
  await sleep(140);
  const file = name + '.png';
  await page.screenshot({ path: path.join(output, file) });
  screenshots.push(file);
}

async function launch() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) ||
        ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME'].includes(key)) delete env[key];
  }
  Object.assign(env, { HOME: userHome, OPENBOT_USERDATA: home, PATH: '/usr/bin:/bin' });
  const executable = selectedApp && path.join(selectedApp, 'Contents', 'MacOS', 'OpenBot');
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 35000 });
  page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => rendererErrors.push(error.message));
  await page.locator('#chat-input').waitFor();
  await page.evaluate(() => window.OpenBotI18n && window.OpenBotI18n.ready);
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1420, 960));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  const identity = await app.evaluate(({ app }) => ({ appPath: app.getAppPath(), userData: app.getPath('userData'), version: app.getVersion(), packaged: app.isPackaged }));
  assert.equal(identity.appPath, selectedApp ? path.join(selectedApp, 'Contents', 'Resources', 'app.asar') : root);
  assert.equal(identity.userData, home);
  assert.equal(identity.packaged, Boolean(selectedApp));
  if (selectedApp) {
    assert.equal(identity.version, require('../package.json').version);
    const info = await invoke('info');
    assert.equal(info.runtime.build.sourceSha256, sourceStart.sourceSha256, 'candidate must match this reviewed source tree');
    identity.sourceSha256 = info.runtime.build.sourceSha256;
  }
  identities.push(identity);
}

async function close() {
  if (!app) return;
  const closing = app;
  app = null;
  page = null;
  teardown.push(await gracefulClose(closing, output));
  const result = await waitForProfileArchive({ home, archiveRoot: home + '.unified-recovery', timeoutMs: 30000 });
  archiveProofs.push({ ok: true, result });
}

async function openChart() {
  await more(page, '#btn-org-chart');
  await page.locator('#org-workspaces-dialog').waitFor({ state: 'visible' });
  await page.locator('#org-workspaces-view-chart').click();
  await page.locator('#org-chart').waitFor({ state: 'visible' });
  await until(async () => await page.locator('.org-chart-node[data-kind="ceo"]').count() === 1, 'primary brain node');
}

function labelMatches(value, chinese, english) {
  assert(value && (value.includes(chinese) || value.includes(english)), 'expected localized role text in: ' + value);
}

function permissionIdentity(snapshot) {
  return { primaryBotId:snapshot.primaryBotId, ownerSettingsRevision:snapshot.ownerSettingsRevision,
    bots:snapshot.bots.map(bot => ({ id:bot.id, toolsEnabled:bot.toolsEnabled, containerEnabled:bot.containerEnabled,
      supervisionEnabled:bot.supervisionEnabled, permissionRevision:bot.permissionRevision,
      permissions:bot.permissions, allowedTools:bot.allowedTools, deniedTools:bot.deniedTools,
      executionLocation:bot.executionLocation, agent:bot.agent })) };
}
function organizationIdentity(snapshot) {
  return { revision:snapshot.revision, primaryBotId:snapshot.primaryBotId,
    botIds:(snapshot.bots||[]).map(bot=>bot.id).sort(),
    spaces:(snapshot.spaces||[]).map(space=>({id:space.id,name:space.name,leaderBotId:space.leaderBotId,
      memberBotIds:[...(space.memberBotIds||[])],groupConversationId:space.groupConversationId})).sort((a,b)=>a.id.localeCompare(b.id)) };
}

async function openRoleLabelSettings() {
  await page.locator('#btn-settings').click();
  await page.locator('#set-mask').waitFor({ state:'visible' });
  await page.locator('#set-bot-role-labels').scrollIntoViewIfNeeded();
  await selectRoleLabelScope('global');
}

async function selectRoleLabelScope(scope) {
  await page.locator('#set-role-label-scope').selectOption(scope);
  await page.locator(scope === 'global' ? '#set-role-label-global-save' : '#set-role-label-bot-save').waitFor({ state:'visible' });
  assert.equal(await page.locator('#role-label-global-panel').isVisible(), scope === 'global');
  assert.equal(await page.locator('#role-label-bot-panel').isVisible(), scope === 'bot');
  assert.equal(await page.locator('#set-role-label-global-save:visible, #set-role-label-bot-save:visible').count(), 1,
    'exactly one save action is visible for the selected scope');
}

async function waitForRoleLabelSave(selector, expected) {
  await until(async () => (await page.locator(selector).innerText()).includes(expected), 'role-label save confirmation');
}

async function setWindowSize(width,height) {
  await (await app.browserWindow(page)).evaluate((win,size) => win.setSize(size.width,size.height),{width,height});
  await sleep(140);
}

async function alignRoleLabelSectionToScrollportBottom() {
  return page.locator('#set-bot-role-labels').evaluate(section => {
    const scrollport=document.querySelector('.settings-panels'),port=scrollport.getBoundingClientRect(),box=section.getBoundingClientRect();
    const visibleBottom=port.top+scrollport.clientTop+scrollport.clientHeight-12;
    scrollport.scrollTop+=box.bottom-visibleBottom;
    const nextPort=scrollport.getBoundingClientRect(),next=section.getBoundingClientRect();
    return {sectionBottom:next.bottom,scrollportBottom:nextPort.top+scrollport.clientTop+scrollport.clientHeight,
      scrollTop:scrollport.scrollTop,scrollHeight:scrollport.scrollHeight,clientHeight:scrollport.clientHeight};
  });
}

async function roleLabelResetMenuGeometry(selector,expectedCount) {
  const geometry=await page.locator(selector).evaluate((menu,expectedCount) => {
    const options=menu.querySelector('.role-label-reset-options'),scrollport=menu.closest('.settings-panels');
    const port=scrollport.getBoundingClientRect(),box=options.getBoundingClientRect(),summary=menu.querySelector('summary').getBoundingClientRect(),top=port.top+scrollport.clientTop,bottom=top+scrollport.clientHeight;
    const buttons=Array.from(options.querySelectorAll('button')).map(button=>{
      const rect=button.getBoundingClientRect();return {text:button.innerText,top:rect.top,bottom:rect.bottom,left:rect.left,right:rect.right};
    });
    return {open:menu.open,opensUp:menu.classList.contains('opens-up'),viewport:{width:innerWidth,height:innerHeight},
      scrollport:{top,bottom},summary:{top:summary.top,bottom:summary.bottom},options:{top:box.top,bottom:box.bottom,left:box.left,right:box.right},buttons,
      allVisible:box.top>=top-1&&box.bottom<=bottom+1&&box.top>=-1&&box.bottom<=innerHeight+1&&
        buttons.length===expectedCount&&buttons.every(button=>button.top>=top-1&&button.bottom<=bottom+1&&button.top>=-1&&button.bottom<=innerHeight+1)};
  },expectedCount);
  return geometry;
}

async function openVisibleRoleLabelResetMenu(selector,expectedCount,screenshotName) {
  await page.locator(selector+' > summary').click();
  let geometry;
  try{await until(async()=>{geometry=await roleLabelResetMenuGeometry(selector,expectedCount);return geometry.open&&geometry.buttons.length===expectedCount&&geometry.allVisible;},'all role-label restore options inside the visible settings scrollport');}
  catch(error){geometry=geometry||await roleLabelResetMenuGeometry(selector,expectedCount);throw new Error(error.message+'; last menu geometry: '+JSON.stringify(geometry));}
  if(screenshotName){resetMenuEvidence.push({screenshot:screenshotName,...geometry});await capture(screenshotName);}
  return geometry;
}

async function assertResetMenuEscapeClosesAndReturnsFocus(selector) {
  await page.keyboard.press('Escape');
  assert.equal(await page.locator(selector).evaluate(menu=>menu.open),false,'Escape closes the reset menu');
  assert.equal(await page.locator(selector+' > summary').evaluate(summary=>document.activeElement===summary),true,
    'Escape returns focus to the reset trigger');
  assert.equal(await page.locator('#set-mask').isVisible(),true,'Escape closes only the reset menu, not Settings');
}

async function inspectChartConnectors() {
  await until(async () => await page.locator('.org-chart-edge-oversight').count() === 3 &&
    await page.locator('.org-chart-edge-membership').count() === 5 &&
    await page.locator('.org-chart-edge-leader-gutter').count() === 3, 'curved hierarchy paths');
  return page.locator('#org-chart').evaluate(chart => {
    const read = selector => Array.from(chart.querySelectorAll(selector)).map(path => ({
      d:path.getAttribute('d') || '', marker:path.getAttribute('marker-end') || '',
      strokeWidth:parseFloat(getComputedStyle(path).strokeWidth), edgeId:path.dataset.edgeId || ''
    }));
    const membership = Array.from(chart.querySelectorAll('.org-chart-edge-membership')).map(path => {
      const group = path.closest('.org-chart-group');
      const sourceId = path.dataset.sourceNodeId, targetId = path.dataset.targetNodeId;
      const nodes = Array.from(group.querySelectorAll('.org-chart-node'));
      const source = nodes.find(node => node.dataset.nodeId === sourceId);
      const target = nodes.find(node => node.dataset.nodeId === targetId);
      const end = path.getPointAtLength(path.getTotalLength());
      const screenPoint = new DOMPoint(end.x,end.y).matrixTransform(path.getScreenCTM());
      const targetRect=target.getBoundingClientRect();
      const targetSideGap=Math.min(Math.abs(targetRect.left-screenPoint.x),Math.abs(targetRect.right-screenPoint.x));
      const targetCenterOffset=Math.abs((targetRect.top+targetRect.height/2)-screenPoint.y);
      const start=path.getPointAtLength(0),startScreen=new DOMPoint(start.x,start.y).matrixTransform(path.getScreenCTM());
      const branchSpan=Math.abs(startScreen.x-screenPoint.x),length=path.getTotalLength();
      let minY=Infinity,maxY=-Infinity;
      for(let distance=0;distance<=length;distance+=Math.max(1,length/20)){
        const point=path.getPointAtLength(Math.min(length,distance)),screen=new DOMPoint(point.x,point.y).matrixTransform(path.getScreenCTM());
        minY=Math.min(minY,screen.y);maxY=Math.max(maxY,screen.y);
      }
      const curveHeight=maxY-minY;
      let nodeCrossings = 0,labelCrossings=0,targetCrossings=0;
      const labels=Array.from(group.querySelectorAll('.org-chart-section-label')).map(label=>label.getBoundingClientRect());
      for (let distance = 8; distance < length - 8; distance += 6) {
        const point = path.getPointAtLength(distance);
        const screen = new DOMPoint(point.x,point.y).matrixTransform(path.getScreenCTM());
        labels.forEach(rect=>{if(screen.x>rect.left&&screen.x<rect.right&&screen.y>rect.top&&screen.y<rect.bottom)labelCrossings++;});
        nodes.forEach(node => {
          const rect = node.getBoundingClientRect();
          if (screen.x > rect.left && screen.x < rect.right && screen.y > rect.top && screen.y < rect.bottom) {
            if(node===target)targetCrossings++;
            else if(node!==source)nodeCrossings++;
          }
        });
      }
      return { ...readOne(path), targetSideGap, targetCenterOffset, branchSpan,curveHeight,nodeCrossings,targetCrossings,labelCrossings };
    });
    function readOne(path) { return { d:path.getAttribute('d') || '', marker:path.getAttribute('marker-end') || '',
      strokeWidth:parseFloat(getComputedStyle(path).strokeWidth), edgeId:path.dataset.edgeId || '' }; }
    const membershipTrunks=Array.from(chart.querySelectorAll('.org-chart-edge-membership-trunk')).map(path=>{
      const group=path.closest('.org-chart-group'),nodes=Array.from(group.querySelectorAll('.org-chart-node'));
      const length=path.getTotalLength();let nodeCrossings=0,labelCrossings=0;
      const labels=Array.from(group.querySelectorAll('.org-chart-section-label')).map(label=>label.getBoundingClientRect());
      for(let distance=8;distance<length-8;distance+=6){const point=path.getPointAtLength(distance),screen=new DOMPoint(point.x,point.y).matrixTransform(path.getScreenCTM());
        labels.forEach(rect=>{if(screen.x>rect.left&&screen.x<rect.right&&screen.y>rect.top&&screen.y<rect.bottom)labelCrossings++;});
        nodes.forEach(node=>{const rect=node.getBoundingClientRect();if(screen.x>rect.left&&screen.x<rect.right&&screen.y>rect.top&&screen.y<rect.bottom)nodeCrossings++;});}
      return {...readOne(path),nodeCrossings,labelCrossings};
    });
    const oversight=Array.from(chart.querySelectorAll('.org-chart-edge-oversight')).map(path=>{
      const groups=Array.from(chart.querySelectorAll('.org-chart-group')).map(group=>group.getBoundingClientRect()),length=path.getTotalLength();let groupCrossings=0;
      for(let distance=8;distance<length-8;distance+=6){const point=path.getPointAtLength(distance),screen=new DOMPoint(point.x,point.y).matrixTransform(path.getScreenCTM());
        groups.forEach(rect=>{if(screen.x>rect.left&&screen.x<rect.right&&screen.y>rect.top&&screen.y<rect.bottom)groupCrossings++;});}
      const d=path.getAttribute('d')||'',q=d.match(/\bQ\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)/);
      return {...readOne(path),turnRadius:q?Math.abs(Number(q[3])-Number(q[1])):null,groupCrossings};
    });
    return { oversight, membership, membershipTrunks,
      leaderGutters:read('.org-chart-edge-leader-gutter'), edgeIds:chart.querySelectorAll('[data-edge-id]').length,
      markerPaths:Array.from(chart.querySelectorAll('marker path')).map(path => ({fill:path.getAttribute('fill'),stroke:path.getAttribute('stroke')})) };
  });
}

(async () => {
  if (fs.existsSync(path.join(output, 'verification.json'))) throw new Error('Use a fresh output directory; prior evidence must remain intact');
  fs.mkdirSync(output, { recursive: true, mode: 0o700 });
  try {
    server = http.createServer((req, res) => {
      modelRequests.push({ method: req.method, path: req.url });
      req.resume();
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"error":{"message":"This visual review must not call a model"}}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    fs.mkdirSync(userHome, { recursive: true, mode: 0o700 });
    seed(home, 'http://127.0.0.1:' + server.address().port + '/v1');
    fs.writeFileSync(path.join(home, 'ui-appearance.json'), JSON.stringify({ schema:1, theme:'light', language:uiLanguage }) + '\n', { mode:0o600 });
    await launch();

    const sidebarPrimary = page.locator('#bot-list .bot-item[data-id="brain"] .primary-mark');
    await sidebarPrimary.waitFor({ state: 'visible' });
    assert.equal(await sidebarPrimary.innerText(), uiText('主 BOT', 'Memory BOT'));
    labelMatches(await sidebarPrimary.getAttribute('title'), '主 BOT', 'Memory BOT');
    assert.equal(await page.locator('#bot-list .bot-item[data-id="brain"] .bot-primary-corner').count(), 1);
    await capture(uiLanguage + '-01-primary-bot-sidebar-light');
    record('global primary mark is visible, named, and attached to the configured primary Bot');

    const baselineState = await invoke('loadState');
    const baselinePermissions = permissionIdentity(baselineState);
    await openRoleLabelSettings();
    await page.locator('#set-role-label-primary-zh').fill('主脑');
    await page.locator('#set-role-label-primary-en').fill('Memory Core');
    await page.locator('#set-role-label-leader-zh').fill('空间组长');
    await page.locator('#set-role-label-leader-en').fill('Workspace lead');
    await page.locator('#set-role-label-member-zh').fill('协作成员');
    await page.locator('#set-role-label-member-en').fill('Collaborator');
    await page.locator('#set-role-label-scope').selectOption('bot');
    assert.equal(await page.locator('#set-role-label-scope').inputValue(), 'global', 'unsaved global edits must block scope changes');
    assert.equal(await page.locator('#set-role-label-leader-en').inputValue(), 'Workspace lead');
    await setWindowSize(1420,800);
    await alignRoleLabelSectionToScrollportBottom();
    const globalResetMenu='#role-label-global-panel .role-label-reset-menu';
    let resetMenuGeometry=await openVisibleRoleLabelResetMenu(globalResetMenu,1,uiLanguage+'-02b-global-reset-menu-wide');
    assert(resetMenuGeometry.options.bottom<=resetMenuGeometry.scrollport.bottom+1,JSON.stringify(resetMenuGeometry));
    await assertResetMenuEscapeClosesAndReturnsFocus(globalResetMenu);
    await openVisibleRoleLabelResetMenu(globalResetMenu,1);
    await page.locator('#set-role-label-primary-en').click();
    assert.equal(await page.locator(globalResetMenu).evaluate(menu=>menu.open),false,'outside pointer closes the reset menu');
    assert.equal(await page.locator('#set-role-label-primary-en').evaluate(input=>document.activeElement===input),true,
      'outside pointer leaves focus on its clicked control');
    await openVisibleRoleLabelResetMenu(globalResetMenu,1);
    await page.locator('#set-role-label-global-reset').click();
    assert.equal(await page.locator('#set-role-label-primary-en').inputValue(),'','restoring unchanged global defaults clears an unsaved draft');
    assert.equal(await page.locator('#set-role-label-primary-en').evaluate(input=>document.activeElement===input),false);
    assert.equal(await page.locator(globalResetMenu+' > summary').evaluate(summary=>document.activeElement===summary),true,
      'reset action returns focus to the trigger');
    record('global restore menu flips into the visible scrollport and supports Escape, outside close, focus return, and same-value draft reset');
    for (const [selector,value] of [
      ['#set-role-label-primary-zh','主脑'],['#set-role-label-primary-en','Memory Core'],
      ['#set-role-label-leader-zh','空间组长'],['#set-role-label-leader-en','Workspace lead'],
      ['#set-role-label-member-zh','协作成员'],['#set-role-label-member-en','Collaborator']
    ]) await page.locator(selector).fill(value);
    await page.locator('#set-role-label-scope').selectOption('bot');
    assert.equal(await page.locator('#set-role-label-scope').inputValue(), 'global', 'unsaved global edits must block scope changes');
    assert.equal(await page.locator('#set-role-label-leader-en').inputValue(), 'Workspace lead');
    await page.locator('#set-role-label-global-save').click();
    await waitForRoleLabelSave('#set-role-label-global-status', uiText('默认称呼已保存', 'Global labels saved'));
    await capture(uiLanguage + '-02a-role-label-global-editor-light');
    let persisted = await invoke('loadState');
    assert.deepEqual(persisted.botRoleLabels, {
      primary:{zh:'主脑',en:'Memory Core'}, leader:{zh:'空间组长',en:'Workspace lead'},
      member:{zh:'协作成员',en:'Collaborator'}
    });
    assert.equal(await page.locator('#bot-list .bot-item[data-id="brain"] .primary-mark').innerText(), uiText('主脑', 'Memory Core'));
    record('global role labels save both languages and immediately update the primary marker');
    await setWindowSize(1420,960);
    await page.keyboard.press('Escape');
    await page.locator('#set-mask').waitFor({ state:'hidden' });

    await openChart();
    for (const spec of [
      { name: '工程空间', leaderBotId: 'devlead', memberBotIds: ['devlead', 'verify', 'build'] },
      { name: '设计空间', leaderBotId: 'designlead', memberBotIds: ['designlead', 'verify', 'visual'] },
      { name: '主脑协作', leaderBotId: 'brain', memberBotIds: ['brain', 'verify'] }
    ]) {
      const result = await invoke('orgWorkspaceCreate', spec);
      assert(!result.rejected, JSON.stringify(result));
    }
    const state = await invoke('orgWorkspaceState');
    assert.equal(state.primaryBotId, 'brain');
    assert.equal(state.spaces.length, 3);
    spaces = Object.fromEntries(state.spaces.map(space => [space.name, space.id]));
    await until(async () => await page.locator('.org-chart-node[data-kind="leader"]').count() === 3, 'three workspace leads');

    const connectorEvidence = await inspectChartConnectors();
    chartConnectorEvidence = connectorEvidence;
    assert.equal(connectorEvidence.oversight.length, 3);
    assert.equal(connectorEvidence.membership.length, 5);
    assert.equal(connectorEvidence.membershipTrunks.length, 6, 'each membership group uses a root route and a continuous row trunk');
    assert.equal(connectorEvidence.leaderGutters.length, 3);
    assert.equal(connectorEvidence.edgeIds, 8, 'rendered relation IDs still match the source projection without duplication');
    assert(connectorEvidence.oversight.concat(connectorEvidence.membership, connectorEvidence.leaderGutters)
      .every(edge => /\bC\b/.test(edge.d) && edge.marker.startsWith('url(#')),
      JSON.stringify(connectorEvidence));
    assert(connectorEvidence.oversight.concat(connectorEvidence.leaderGutters).every(edge=>edge.strokeWidth>=1.5&&edge.strokeWidth<=1.6),JSON.stringify(connectorEvidence));
    assert(connectorEvidence.membership.every(edge => edge.strokeWidth>=1.7&&edge.strokeWidth<=1.8&&edge.targetSideGap >= 2.5 && edge.targetSideGap <= 5.5 && edge.targetCenterOffset <= 1 && edge.nodeCrossings === 0 && edge.targetCrossings===0 && edge.labelCrossings===0),
      JSON.stringify(connectorEvidence.membership));
    assert(connectorEvidence.membership.every(edge=>edge.branchSpan>=16&&edge.curveHeight>=2.5),
      'member branches stay at least 16px long with a visible curve: '+JSON.stringify(connectorEvidence.membership));
    assert(connectorEvidence.membershipTrunks.every(path=>path.strokeWidth>=1.7&&path.strokeWidth<=1.8&&path.nodeCrossings===0&&path.labelCrossings===0),JSON.stringify(connectorEvidence.membershipTrunks));
    assert(connectorEvidence.oversight.every(path=>path.groupCrossings===0),JSON.stringify(connectorEvidence.oversight));
    const roundedOversight=connectorEvidence.oversight.filter(path=>path.turnRadius!==null);
    assert(roundedOversight.length>0&&roundedOversight.every(path=>path.turnRadius>=10&&path.turnRadius<=14),
      'lower-row oversight turns use a 10–14px quadratic corner: '+JSON.stringify(connectorEvidence.oversight));
    assert(connectorEvidence.markerPaths.length >= 4 && connectorEvidence.markerPaths.every(marker => marker.fill === 'none' && marker.stroke === 'context-stroke'),
      JSON.stringify(connectorEvidence.markerPaths));
    record('oversight IDs stay intact; 1.75px member branches span at least 16px with visible curvature and unobscured paths; lower-row Q turns use 10–14px corners');

    const denseSpaceResult = await invoke('orgWorkspaceCreate', {
      name:'多成员曲线验收', leaderBotId:'devlead', memberBotIds:['devlead'].concat(Array.from({length:12}, (_, index) => 'extra' + index))
    });
    assert(!denseSpaceResult.rejected, JSON.stringify(denseSpaceResult));
    const denseSpace = (await invoke('orgWorkspaceState')).spaces.find(space => space.name === '多成员曲线验收');
    const denseGroup = page.locator('.org-chart-group[data-space-id="' + denseSpace.id + '"]');
    await until(async () => await denseGroup.locator('.org-chart-node[data-kind="member"]').count() === 12 &&
      await denseGroup.locator('.org-chart-edge-membership').count() === 12, 'twelve member relationship paths');
    const denseEvidence = await denseGroup.evaluate(group => {
      const paths = Array.from(group.querySelectorAll('.org-chart-edge-membership'));
      const nodes = Array.from(group.querySelectorAll('.org-chart-node'));
      function crossings(path, excluded) {
        const length=path.getTotalLength(); let nodeCrossings=0;
        for (let distance=8; distance<length-8; distance+=5) {
          const local=path.getPointAtLength(distance),point=new DOMPoint(local.x,local.y).matrixTransform(path.getScreenCTM());
          nodes.forEach(node=>{
            if(excluded&&excluded.includes(node))return;
            const rect=node.getBoundingClientRect();
            if(point.x>rect.left&&point.x<rect.right&&point.y>rect.top&&point.y<rect.bottom)nodeCrossings++;
          });
        }
        return nodeCrossings;
      }
      const edges=paths.map(path => {
        const source = nodes.find(node => node.dataset.nodeId === path.dataset.sourceNodeId);
        const target = nodes.find(node => node.dataset.nodeId === path.dataset.targetNodeId);
        const start=path.getPointAtLength(0),end=path.getPointAtLength(path.getTotalLength()),box=path.getBBox();
        return { target:target && target.dataset.botId, d:path.getAttribute('d'),strokeWidth:parseFloat(getComputedStyle(path).strokeWidth),branchSpan:Math.abs(start.x-end.x),curveHeight:box.height,nodeCrossings:crossings(path,[source,target]),targetCrossings:crossings(path,[source]) };
      });
      const trunks=Array.from(group.querySelectorAll('.org-chart-edge-membership-trunk')).map(path=>({
        kind:path.classList.contains('org-chart-edge-membership-trunk-root')?'root':'row-trunk',d:path.getAttribute('d'),strokeWidth:parseFloat(getComputedStyle(path).strokeWidth),nodeCrossings:crossings(path,[])
      }));
      return {edges,trunks};
    });
    denseMembershipEdges = denseEvidence.edges;
    denseMembershipTrunks = denseEvidence.trunks;
    assert.equal(denseEvidence.edges.length, 12);
    assert(denseEvidence.edges.every(edge => edge.nodeCrossings === 0 && edge.targetCrossings===0 && edge.strokeWidth>=1.7&&edge.strokeWidth<=1.8&&edge.branchSpan>=16&&edge.curveHeight>=2.5), JSON.stringify(denseEvidence.edges));
    assert(denseEvidence.trunks.length >= 2 && denseEvidence.trunks.every(trunk => trunk.nodeCrossings === 0&&trunk.strokeWidth>=1.7&&trunk.strokeWidth<=1.8), JSON.stringify(denseEvidence.trunks));
    await capture(uiLanguage + '-11-many-members-curved-paths-light');
    await denseGroup.locator('.org-chart-node[data-kind="member"][data-bot-id="extra11"]').scrollIntoViewIfNeeded();
    await capture(uiLanguage + '-12-many-members-last-row-light');
    record('twelve member links remain individually traceable across wrapped rows without crossing other Bot cards');

    const organizationBeforeCosmeticEdit = organizationIdentity(await invoke('orgWorkspaceState'));
    await page.keyboard.press('Escape');
    await page.locator('#org-workspaces-dialog').waitFor({ state:'hidden' });
    await openRoleLabelSettings();
    await setWindowSize(980,720);
    await selectRoleLabelScope('bot');
    await page.locator('#set-role-label-bot').selectOption('brain');
    await page.locator('#set-role-label-bot-leader-zh').fill('协作主脑');
    await page.locator('#set-role-label-bot-leader-en').fill('Brain lead');
    await page.locator('#set-role-label-bot-member-zh').fill('临时成员');
    await page.locator('#set-role-label-bot-member-en').fill('Temporary member');
    await page.locator('#set-role-label-scope').selectOption('global');
    assert.equal(await page.locator('#set-role-label-scope').inputValue(), 'bot', 'unsaved BOT edits must block scope changes');
    assert.equal(await page.locator('#set-role-label-bot-leader-en').inputValue(), 'Brain lead');
    await page.locator('#set-role-label-bot-save').click();
    await waitForRoleLabelSave('#set-role-label-bot-status', uiText('此 BOT 的标签已保存', 'BOT labels saved'));
    persisted = await invoke('loadState');
    let primaryBotRecord = persisted.bots.find(bot => bot.id === 'brain');
    assert.deepEqual(primaryBotRecord.roleLabelOverrides, {
      leader:{zh:'协作主脑',en:'Brain lead'}, member:{zh:'临时成员',en:'Temporary member'}
    });
    const englishResolved = await page.evaluate(({ saved, bot }) => ({
      primary:window.OpenBotRoleLabels.resolveRoleLabel(saved,bot,'primary','en'),
      leader:window.OpenBotRoleLabels.resolveRoleLabel(saved,bot,'leader','en'),
      member:window.OpenBotRoleLabels.resolveRoleLabel(saved,bot,'member','en')
    }), { saved:persisted, bot:primaryBotRecord });
    assert.deepEqual(englishResolved, { primary:'Memory Core', leader:'Brain lead', member:'Temporary member' });
    assert.equal(await page.locator('#set-role-label-bot-member-zh').getAttribute('placeholder'), uiText('继承：协作成员', 'Inherit: 协作成员'));
    assert.equal(await page.locator('#set-role-label-bot-leader-en').getAttribute('placeholder'), uiText('继承：Workspace lead', 'Inherit: Workspace lead'));
    await alignRoleLabelSectionToScrollportBottom();
    const botResetMenu='#role-label-bot-panel .role-label-reset-menu';
    resetMenuGeometry=await openVisibleRoleLabelResetMenu(botResetMenu,3,uiLanguage+'-02c-bot-reset-menu-980');
    assert(resetMenuGeometry.opensUp||resetMenuGeometry.options.bottom<resetMenuGeometry.scrollport.bottom-36,
      'compact BOT menu must visibly flip or scroll into the settings port: '+JSON.stringify(resetMenuGeometry));
    await assertResetMenuEscapeClosesAndReturnsFocus(botResetMenu);
    await openVisibleRoleLabelResetMenu(botResetMenu,3);
    await page.locator('#set-role-label-bot-leader-zh').fill('未保存组长草稿');
    await page.locator('[data-role-label-reset="member"]').click();
    await until(async()=>{const status=await page.locator('#set-role-label-bot-status').innerText();return status.includes(uiText('其他修改尚未保存','other edits remain unsaved'));},'single-role restore confirmation while unrelated edits remain draft');
    assert.equal(await page.locator(botResetMenu+' > summary').evaluate(summary=>document.activeElement===summary),true,
      'reset action returns focus after the save refresh');
    persisted = await invoke('loadState');
    primaryBotRecord = persisted.bots.find(bot => bot.id === 'brain');
    assert.deepEqual(primaryBotRecord.roleLabelOverrides, { leader:{zh:'协作主脑',en:'Brain lead'} });
    assert.equal(await page.locator('#set-role-label-bot-leader-zh').inputValue(),'未保存组长草稿',
      'restoring one role preserves unrelated unsaved role drafts');
    await page.locator('#set-role-label-scope').selectOption('global');
    assert.equal(await page.locator('#set-role-label-scope').inputValue(),'bot','a preserved draft still blocks scope changes');
    assert.equal(await page.locator('#set-role-label-bot-leader-zh').inputValue(),'未保存组长草稿');
    await page.locator('#set-role-label-bot-save').click();
    await waitForRoleLabelSave('#set-role-label-bot-status', uiText('此 BOT 的标签已保存', 'BOT labels saved'));
    persisted=await invoke('loadState');primaryBotRecord=persisted.bots.find(bot=>bot.id==='brain');
    assert.deepEqual(primaryBotRecord.roleLabelOverrides,{leader:{zh:'未保存组长草稿',en:'Brain lead'}},
      'the unrelated draft is saved only after the explicit save action');
    await page.locator('#set-role-label-bot-leader-zh').fill('协作主脑');
    await page.locator('#set-role-label-bot-save').click();
    await waitForRoleLabelSave('#set-role-label-bot-status', uiText('此 BOT 的标签已保存', 'BOT labels saved'));
    persisted=await invoke('loadState');primaryBotRecord=persisted.bots.find(bot=>bot.id==='brain');
    assert.deepEqual(primaryBotRecord.roleLabelOverrides,{leader:{zh:'协作主脑',en:'Brain lead'}});
    assert.deepEqual(permissionIdentity(persisted), baselinePermissions, 'role-label edits must not alter authority or permissions');
    assert.deepEqual(organizationIdentity(await invoke('orgWorkspaceState')), organizationBeforeCosmeticEdit,
      'role-label edits must not change organization identity or membership');
    assert.equal(await page.locator('#set-role-label-bot-member-zh').inputValue(), '');
    assert.equal(await page.locator('#set-role-label-bot-member-zh').getAttribute('placeholder'), uiText('继承：协作成员', 'Inherit: 协作成员'));
    await page.locator('#set-role-label-bot-member-zh').fill('未保存草稿');
    await alignRoleLabelSectionToScrollportBottom();
    await openVisibleRoleLabelResetMenu(botResetMenu,3);
    await page.locator('[data-role-label-reset="member"]').click();
    assert.equal(await page.locator('#set-role-label-bot-member-zh').inputValue(),'',
      'same-value restore clears its unsaved draft from the visible editor');
    await capture(uiLanguage + '-02-role-label-settings-custom-light');
    record('per-BOT bilingual overrides save, restore-to-inherit works, and role/permission records remain unchanged');
    await page.keyboard.press('Escape');
    await page.locator('#set-mask').waitFor({ state:'hidden' });

    await close();
    await launch();
    persisted = await invoke('loadState');
    assert.deepEqual(persisted.botRoleLabels, {
      primary:{zh:'主脑',en:'Memory Core'}, leader:{zh:'空间组长',en:'Workspace lead'},
      member:{zh:'协作成员',en:'Collaborator'}
    });
    primaryBotRecord = persisted.bots.find(bot => bot.id === 'brain');
    assert.deepEqual(primaryBotRecord.roleLabelOverrides, { leader:{zh:'协作主脑',en:'Brain lead'} });
    await until(async () => await page.locator('#bot-list .bot-item[data-id="brain"] .primary-mark').innerText() === uiText('主脑', 'Memory Core'), 'persisted primary label after restart');
    record('global and per-BOT labels persist across a normal application restart');

    await openChart();
    const primary = page.locator('.org-chart-node[data-kind="ceo"][data-bot-id="brain"]');
    const primaryMark = primary.locator('.org-chart-avatar-role-mark-primary');
    assert.equal(await primaryMark.count(), 1);
    labelMatches(await primaryMark.getAttribute('title'), '主脑', 'Memory Core');
    labelMatches(await primary.getAttribute('aria-label'), '主脑', 'Memory Core');

    const lead = page.locator('.org-chart-node[data-kind="leader"][data-bot-id="devlead"][data-space-id="' + spaces['工程空间'] + '"]');
    const leadMark = lead.locator('.org-chart-avatar-role-mark-space-lead');
    assert.equal(await leadMark.count(), 1);
    labelMatches(await leadMark.getAttribute('title'), '空间组长', 'Workspace lead');
    labelMatches(await lead.getAttribute('aria-label'), '空间组长', 'Workspace lead');
    assert.equal(await lead.locator('.org-chart-avatar-role-mark-primary').count(), 0);

    const dualRole = page.locator('.org-chart-node[data-kind="leader"][data-bot-id="brain"][data-space-id="' + spaces['主脑协作'] + '"]');
    assert.equal(await dualRole.locator('.org-chart-avatar-role-mark-primary').count(), 1);
    assert.equal(await dualRole.locator('.org-chart-avatar-role-mark-space-lead').count(), 1);
    labelMatches(await dualRole.getAttribute('aria-label'), '主脑', 'Memory Core');
    labelMatches(await dualRole.getAttribute('aria-label'), '协作主脑', 'Brain lead');

    const member = page.locator('.org-chart-node[data-kind="member"][data-bot-id="verify"][data-space-id="' + spaces['工程空间'] + '"]');
    assert.equal(await member.locator('.org-chart-avatar-role-mark').count(), 0, 'ordinary members receive no leadership mark');
    assert((await member.locator('.org-chart-node-role').innerText()).includes(uiText('协作成员', 'Collaborator')));
    assert.equal(await page.locator('.org-chart-avatar-role-mark-bronze, .org-chart-avatar-role-mark-performance').count(), 0);
    record('subdued gold primary and silver lead icons follow persisted identity fields; role names stay textual and no rank is invented');

    await capture(uiLanguage + '-03-role-graph-wide-light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await capture(uiLanguage + '-04-role-graph-wide-dark');
    await setWindowSize(980,820);
    await capture(uiLanguage + '-04b-role-graph-980-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await capture(uiLanguage + '-05-role-graph-980-light');
    await lead.click();
    const detailMark = page.locator('#org-chart-node-detail .org-chart-avatar-role-mark-space-lead');
    await detailMark.waitFor({ state: 'visible' });
    labelMatches(await page.locator('#org-chart-node-detail .org-chart-detail-role').innerText(), '空间组长', 'Workspace lead');
    assert.equal(await page.locator('#org-chart-node-detail .org-chart-detail-role').getAttribute('title'), await page.locator('#org-chart-node-detail .org-chart-detail-role').innerText());
    await capture(uiLanguage + '-06-space-lead-detail-980-light');
    await dualRole.click();
    await page.locator('#org-chart-node-detail .org-chart-avatar-role-mark-primary').waitFor({ state: 'visible' });
    await page.locator('#org-chart-node-detail .org-chart-avatar-role-mark-space-lead').waitFor({ state: 'visible' });
    await capture(uiLanguage + '-07-primary-bot-also-group-lead-detail-980-light');
    record('wide, dark, and compact corner marks render, and detail view preserves scoped dual labels');

    await page.keyboard.press('Escape');
    await page.locator('#org-workspaces-dialog').waitFor({ state: 'hidden' });
    await openRoleLabelSettings();
    const longLabel = uiLanguage === 'en' ? 'WorkspaceGroupLead'.repeat(2) + 'Name' : '空间协作负责人'.repeat(5) + '组长角色名';
    assert.equal(longLabel.length, 40);
    const longLabelSelector = uiLanguage === 'en' ? '#set-role-label-leader-en' : '#set-role-label-leader-zh';
    await page.locator(longLabelSelector).fill(longLabel);
    await page.locator('#set-role-label-global-save').click();
    await waitForRoleLabelSave('#set-role-label-global-status', uiText('默认称呼已保存', 'Global labels saved'));
    const settingsGeometry = await page.locator('#set-bot-role-labels').evaluate(section => {
      const bounds=element=>{const box=element.getBoundingClientRect();return {left:box.left,right:box.right,width:box.width};};
      const panel=document.querySelector('#set-panel-general').getBoundingClientRect();
      const buttons=Array.from(section.querySelectorAll('.role-label-actions .btn')).map(bounds);
      const input=section.querySelector('[data-role-label-global="leader:' + (document.documentElement.lang==='en'?'en':'zh') + '"]');
      return {viewportWidth:window.innerWidth,panelRight:panel.right,sectionRight:section.getBoundingClientRect().right,input:bounds(input),buttons};
    });
    assert(settingsGeometry.sectionRight <= settingsGeometry.viewportWidth && settingsGeometry.buttons.every(button => button.left >= 0 && button.right <= settingsGeometry.viewportWidth), JSON.stringify(settingsGeometry));
    await capture(uiLanguage + '-08-role-label-40chars-settings-980');
    await page.keyboard.press('Escape');
    await page.locator('#set-mask').waitFor({ state: 'hidden' });
    await openChart();
    await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 820));
    const longLead = page.locator('.org-chart-node[data-kind="leader"][data-bot-id="devlead"][data-space-id="' + spaces['工程空间'] + '"]');
    const longRole = longLead.locator('.org-chart-node-role');
    await until(async () => (await longRole.innerText()) === longLabel, '40-character role label in chart');
    assert.equal(await longRole.getAttribute('title'), longLabel);
    assert((await longLead.getAttribute('aria-label')).includes(longLabel));
    assert.equal(await longLead.locator('.org-chart-avatar-role-mark-space-lead').getAttribute('title'), longLabel);
    const geometry = await longLead.evaluate(node => {
      const card=node.getBoundingClientRect(), avatar=node.querySelector('.org-chart-avatar').getBoundingClientRect(), role=node.querySelector('.org-chart-node-role');
      return { cardWidth:card.width, avatarWidth:avatar.width, avatarRightInsideCard:avatar.right<=card.right,
        roleWidth:role.getBoundingClientRect().width, roleScrollWidth:role.scrollWidth, roleClientWidth:role.clientWidth };
    });
    assert(geometry.avatarRightInsideCard && geometry.cardWidth < 520 && geometry.avatarWidth === 38, JSON.stringify(geometry));
    assert(geometry.roleScrollWidth > geometry.roleClientWidth, JSON.stringify(geometry));
    const summaryGeometry = await page.locator('.org-chart-summary-title').evaluate(element => ({
      text:element.textContent, title:element.title, textOverflow:getComputedStyle(element).textOverflow,
      scrollWidth:element.scrollWidth, clientWidth:element.clientWidth, right:element.getBoundingClientRect().right,
      fitLeft:document.querySelector('#org-chart-fit').getBoundingClientRect().left
    }));
    assert.equal(summaryGeometry.title, summaryGeometry.text, JSON.stringify(summaryGeometry));
    assert.equal(summaryGeometry.textOverflow, 'ellipsis', JSON.stringify(summaryGeometry));
    assert(summaryGeometry.scrollWidth > summaryGeometry.clientWidth && summaryGeometry.right <= summaryGeometry.fitLeft,
      JSON.stringify(summaryGeometry));
    await capture(uiLanguage + '-09-role-label-40chars-chart-980-light');
    record('40-character role labels stay ellipsized within the existing card and summary, keep controls in place, and expose full titles');
    await page.keyboard.press('Escape');
    await page.locator('#org-workspaces-dialog').waitFor({ state: 'hidden' });
    await more(page, '#btn-team-mode');
    await page.locator('#team-mode-dialog').waitFor({ state: 'visible' });
    await page.locator('#team-panel-tasks').waitFor({ state: 'visible' });
    const handoffTitle = await page.locator('#team-mode-title').innerText();
    const handoffSubtitle = await page.locator('#team-mode-subtitle').innerText();
    const memberTab = await page.locator('#team-tab-people').innerText();
    labelMatches(handoffTitle, '本人 / AI 接班', 'Human / AI handoff');
    assert(handoffSubtitle.includes('已有 BOT') || handoffSubtitle.includes('existing BOT'));
    assert(handoffSubtitle.includes('不提供真人团队账号登录') || handoffSubtitle.includes('Human team account sign-in is not available here'));
    assert.equal(memberTab, uiText('成员 BOT', 'Member BOTs'));
    await capture(uiLanguage + '-10-human-ai-handoff-copy-light');
    record('handoff surface distinguishes existing BOT profiles from human team accounts');

    assert.equal(rendererErrors.length, 0, JSON.stringify(rendererErrors));
    assert.equal(modelRequests.length, 0, JSON.stringify(modelRequests));
    record('visual inspection triggers no model calls and no renderer errors');
    await close();
    assert(teardown.every(item => item.graceful && item.exitCode === 0 && item.signalCode === null), JSON.stringify(teardown));
    assert.equal(fingerprint(root).sourceSha256, sourceStart.sourceSha256, 'source must remain frozen during acceptance');
    record('reviewed App exits normally and source stays frozen');
  } catch (error) {
    failure = error;
    console.error(error.stack);
  } finally {
    try { await close(); } catch (error) { failure ||= error; }
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    let ownedProfileRemoved = false;
    if (!failure && teardown.length && teardown.every(item => item.graceful && item.exitCode === 0 && item.signalCode === null)) {
      try {
        assert(owned.startsWith(path.join(os.tmpdir(), 'openbot-org-badge-owned-')));
        assert(fs.lstatSync(owned).isDirectory() && !fs.lstatSync(owned).isSymbolicLink());
        fs.rmSync(owned, { recursive: true, force: false });
        ownedProfileRemoved = true;
      } catch (error) { failure ||= error; }
    }
    const receipt = {
      ok: !failure,
      sourceSha256: sourceStart.sourceSha256,
      selectedApp: selectedApp || null,
      packaged: Boolean(selectedApp),
      identities,
      screenshots,
      resetMenuEvidence,
      chartConnectorEvidence,
      denseMembershipEdges,
      denseMembershipTrunks,
      checks,
      modelRequestCount: modelRequests.length,
      modelRequests,
      rendererErrors,
      teardown,
      archiveProofs,
      ownedProfileRemoved,
      error: failure?.stack || null
    };
    fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
    console.log('Evidence: ' + output);
    if (failure) process.exitCode = 1;
  }
})();
