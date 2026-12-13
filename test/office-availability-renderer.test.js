'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const projection = require('../plugins/virtual-office/renderer/openbot-habblaud-projection');

// Execute the production cache controller, with only the DOM and IPC boundary
// replaced. In particular the promise/epoch logic is not copied into the test.
const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
const start = html.indexOf('var officeAvailability = null;');
const end = html.indexOf('var boardNotices = ', start);
assert(start >= 0 && end > start);
function harness() {
  const requests = [];
  const drawer = {hidden:false, classList:{contains:() => drawer.hidden}};
  const context = vm.createContext({
    window:{OpenBotHabblaudProjection:projection, grokbot:{officeAvailability() {
      return new Promise((resolve,reject) => requests.push({resolve,reject}));
    }}},
    document:{hidden:false}, orgTab:'office', $:() => drawer, renders:0,
    state:{bots:[{id:'a',harness:'dsh',settingsRevision:1}]},
    renderOrgDrawer() { context.renders++; },
  });
  vm.runInContext(html.slice(start,end), context);
  return {context,requests,drawer};
}
const value = (harnessId, revision) => ({harnesses:[{id:'dsh'},{id:'pi'}],bots:[{botId:'a',harnessId,bindingRevision:revision}]});
test('a delayed old-binding response cannot overwrite current observations; fresh read follows it', async () => {
  const {context:c,requests} = harness();
  c.officeAvailability = value('dsh',1);
  c.refreshOfficeAvailability(true);
  const first = c.officeAvailabilityRead;
  c.invalidateOfficeAvailability([{id:'a',harness:'pi',settingsRevision:2}]);
  assert.equal(c.officeAvailability.bots.length,0);
  assert.equal(c.officeAvailability.harnesses.length,2,'directory remains available during switch');
  c.refreshOfficeAvailability(true);
  assert.equal(requests.length,1,'only one read may be in flight');
  requests[0].resolve(value('dsh',1));
  await first;
  assert.equal(c.officeAvailability.bots.length,0);
  assert.equal(c.renders,0,'stale response is never published');
  assert.equal(requests.length,2);
  const second = c.officeAvailabilityRead;
  requests[1].resolve(value('pi',2));
  await second;
  assert.equal(c.officeAvailability.bots[0].harnessId,'pi');
  assert.equal(c.renders,1);
});
test('failure of an old request cannot erase the catalog or stop the fresh binding read', async () => {
  const {context:c,requests} = harness();
  c.officeAvailability = value('dsh',1);
  c.refreshOfficeAvailability(true);
  const first = c.officeAvailabilityRead;
  c.invalidateOfficeAvailability([{id:'a',harness:'pi',settingsRevision:2}]);
  requests[0].reject(new Error('old request failed'));
  await first;
  assert.equal(c.officeAvailability.harnesses.length,2);
  assert.equal(c.renders,0);
  assert.equal(requests.length,2);
  const second = c.officeAvailabilityRead;
  requests[1].resolve(value('pi',2)); await second;
  assert.equal(c.officeAvailability.bots[0].bindingRevision,2);
});
test('closing the drawer during a switch defers the fresh read until the office is reopened', async () => {
  const {context:c,requests,drawer} = harness();
  c.refreshOfficeAvailability(true);
  const first = c.officeAvailabilityRead;
  c.invalidateOfficeAvailability([{id:'a',harness:'pi',settingsRevision:2}]); drawer.hidden = true;
  requests[0].resolve(value('dsh',1)); await first;
  assert.equal(requests.length,1); assert.equal(c.officeAvailability,null);
  drawer.hidden = false; c.refreshOfficeAvailability(false);
  assert.equal(requests.length,2);
  const next = c.officeAvailabilityRead;
  requests[1].resolve(value('pi',2)); await next;
  assert.equal(c.officeAvailability.bots[0].harnessId,'pi');
});
test('switching another Bot preserves an unchanged inherited engine and its observations', () => {
  const {context:c} = harness();
  const inherited = {id:'b',settingsRevision:3};
  c.state.bots.push(inherited);
  c.officeAvailability = {bots:[...value('dsh',1).bots,{botId:'b',bindingRevision:3,harnessId:'pi',model:'inherited-model',light:'on'}]};
  c.invalidateOfficeAvailability([{id:'a',harness:'pi',settingsRevision:2},inherited]);
  const snapshot=projection.create()({bots:[inherited],availability:c.officeAvailability});
  assert.equal(snapshot.agents[0].roomId,'harness:pi');
  assert.equal(snapshot.agents[0].openbot.model,'inherited-model');
  assert.equal(snapshot.agents[0].openbot.light,'on');
});
test('connection invalidation keeps resolved inherited hall identity but removes old model and light', () => {
  const {context:c} = harness();
  c.state.bots=[{id:'a',settingsRevision:1}];
  c.officeAvailability={bots:[{...value('pi',1).bots[0],model:'old-model',light:'on',quota:{state:'available'}}]};
  c.invalidateOfficeAvailability();
  const snapshot=projection.create()({bots:c.state.bots,availability:c.officeAvailability});
  assert.equal(snapshot.agents[0].roomId,'harness:pi');
  assert.equal(snapshot.agents[0].openbot.model,'');
  assert.equal(snapshot.agents[0].openbot.light,'unknown');
  assert.equal(snapshot.agents[0].openbot.quota.state,'unknown');
});
test('actual shared-config application rejects a delayed old route even when masked credentials look unchanged', async () => {
  const {context:c,requests} = harness();
  c.cfg={model:'old-model',apiKeyMasked:'same-mask',profiles:[]};
  c.invalidateRuntimeHealth=()=>{}; c.tr=zh=>zh;
  // Use the production revision counter even in this DOM-free cache test.
  const counterStart=html.indexOf('var modelConfigState = ');
  const counterEnd=html.indexOf('window.OpenBotBridge = bridge;',counterStart);
  assert(counterStart>=0&&counterEnd>counterStart);
  c.bridge={...c.window.grokbot,getConfig:()=>{}};
  vm.runInContext(html.slice(counterStart,counterEnd),c);
  assert.equal(c.modelConfigState,'loading');
  const pendingConfigRead=++c.modelConfigRead;
  const headers=[];
  c.refreshHeaderConnection=()=>headers.push(c.cfg.model);
  const configStart=html.indexOf('function normalizeProfile(p){');
  const configEnd=html.indexOf('function profileById(id){',configStart);
  assert(configStart>=0&&configEnd>configStart);
  vm.runInContext(html.slice(configStart,configEnd),c);
  c.officeAvailability={...value('dsh',1),bots:[{...value('dsh',1).bots[0],model:'old-model',light:'on'}]};
  c.refreshOfficeAvailability(true);
  const oldRead=c.officeAvailabilityRead;
  c.applyConfigView({model:'new-model',apiKeyMasked:'same-mask'});
  assert.equal(c.modelConfigRead,pendingConfigRead+1);
  assert.equal(c.modelConfigState,'ready');
  assert.deepEqual(headers,['new-model']);
  const rendersAfterConfig=c.renders;
  requests[0].resolve({bots:[{...value('dsh',1).bots[0],model:'old-model',light:'on'}]});
  await oldRead;
  assert.equal(c.cfg.model,'new-model');
  assert.equal(c.officeAvailability.bots[0].model,undefined);
  assert.equal(c.officeAvailability.bots[0].light,undefined);
  assert.equal(c.renders,rendersAfterConfig,'old response was never rendered');
  assert.equal(requests.length,2);
  const freshRead=c.officeAvailabilityRead;
  requests[1].resolve({bots:[{...value('dsh',1).bots[0],model:'new-model',light:'unknown'}]});
  await freshRead;
  assert.equal(c.officeAvailability.bots[0].model,'new-model');
});
