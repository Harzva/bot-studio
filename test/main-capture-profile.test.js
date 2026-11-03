'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const first = source.indexOf('function profileIdle(');
const last = source.indexOf('function profileRevision()', first);
assert(first >= 0 && last > first);
function fixture() {
  const context = { executionClosing: false, marketFleetService:null, gameSpaceService:null, gameMarket:null, gameRoomRecordingHost:null, projectWatchDesktop:null, appRecording: null, capturePluginManager: null,
    browserRecordingHost: null, desktopPluginHost: null, localDiscoveryHost: null, projectCollaborationHost: null, magpieManager: null, superterminalManager: null, supervisor: null,
    botServiceManager: null, feishuManager: null, desktopSteering: null, cloudOnboarding: null, cliBridgeHost: () => ({ isBusy: () => false }),
    streams: new Set(), toolRuns: new Set(), screenClaims: new Set(), healthChecks: new Set(), executions: new Set(),
    hub: { chains: new Set(), turns: new Set(), pendingBindings: new Set() }, board: { list: () => [] } };
  vm.createContext(context); vm.runInContext(source.slice(first, last), context);
  return context;
}
test('profile replacement stays blocked for the full recording lifecycle including pending cleanup', () => {
  const f = fixture(); assert.equal(f.profileIdle(), true);
  for (const state of ['starting', 'recording', 'stopping', 'failed']) {
    f.appRecording = { active: { state, botId: 'original', cleanupUnconfirmed: state === 'failed' } };
    assert.equal(f.profileIdle(), false, state);
  }
  f.appRecording.active = null; assert.equal(f.profileIdle(), true);
});
test('capture backend pending work prevents replacement even after the recording view clears', () => {
  const f = fixture(); let busy = true;
  f.appRecording = { active: null }; f.capturePluginManager = { busy: () => busy };
  assert.equal(f.profileIdle(), false);
  busy = false; assert.equal(f.profileIdle(), true);
});
test('plugin catalog/download/update work prevents profile replacement',()=>{
  const f=fixture();f.desktopPluginHost={manager:{busy:()=>true}};
  assert.equal(f.profileIdle(),false);assert.equal(f.profileIdle({marketCommit:true}),false);
  f.desktopPluginHost.manager.busy=()=>false;assert.equal(f.profileIdle(),true);
});
test('browser presentation reservation blocks profile replacement even before recorder readiness', () => {
  const f = fixture(); f.browserRecordingHost = { busy: true };
  assert.equal(f.profileIdle(), false); assert.equal(f.profileIdle({ marketCommit: true }), false);
  f.browserRecordingHost.busy = false; assert.equal(f.profileIdle(), true);
});
test('capture idleness does not bypass discovery or existing execution gates', () => {
  const f = fixture(); f.capturePluginManager = { busy: () => false };
  f.localDiscoveryHost = { job: { id: 'analysis' } }; assert.equal(f.profileIdle(), false);
  f.localDiscoveryHost.job = null; f.executions.add('running'); assert.equal(f.profileIdle(), false);
  f.executions.clear(); assert.equal(f.profileIdle(), true);
});
test('capture shutdown drains before game and organization services and reports cleanup errors visibly',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
 const start=source.indexOf("app.on('before-quit'");const end=source.indexOf("app.on('window-all-closed'",start);const quit=source.slice(start,end);
 const capture=quit.indexOf('await appRecording?.close()'),game=quit.indexOf('gameMarketCleanup = gameMarket?.close()'),space=quit.indexOf('await gameSpaceServicePromise'),org=quit.indexOf('orgWorkspaceServicePromise &&');
 assert(capture>0&&game>capture&&space>capture&&org>capture);
 const catchBody=quit.slice(capture,game);assert(catchBody.includes('dialog.showMessageBox'));assert(catchBody.includes('shutdownStarted = false'));
});
test('market commit exemption cannot bypass capture reservation or recording cleanup',()=>{
 const f=fixture();f.marketFleetService={isBusy:()=>true};assert(f.profileIdle({marketCommit:true}));
 f.appRecording={active:{state:'reserved'}};assert.equal(f.profileIdle({marketCommit:true}),false);
});
