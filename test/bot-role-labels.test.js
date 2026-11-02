'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const {normalizeRoleLabels,resolveRoleLabel}=require('../src/bot-role-labels');
const {Store}=require('../src/store');
const {applyClassSettings,protectRendererBotSettings,protectRendererPreferences}=require('../src/bot-settings-state');
const {snapshotBotSettings,normalizeBotSettings,openWorkspaceBotInstances}=require('../src/workspace-bot-instance');
function home(t){const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'bot-labels-'));fs.chmodSync(dir,0o700);t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
test('cosmetic labels resolve language-specific overrides, global and built-ins, including browser parity',()=>{
 const state={botRoleLabels:{primary:{en:'Coordinator'},member:{zh:'同伴'}}},bot={roleLabelOverrides:{primary:{zh:'主脑'}}};
 assert.equal(resolveRoleLabel(state,bot,'primary','zh'),'主脑');assert.equal(resolveRoleLabel(state,bot,'primary','en'),'Coordinator');assert.equal(resolveRoleLabel(state,bot,'leader','en'),'Group lead');assert.equal(resolveRoleLabel({},null,'primary','en'),'Primary BOT');
 const context=vm.createContext({});vm.runInContext(fs.readFileSync(require.resolve('../src/bot-role-labels'),'utf8'),context);assert.equal(vm.runInContext("OpenBotRoleLabels.resolveRoleLabel({botRoleLabels:{member:{en:'Peer'}}},{},'member','en')",context),'Peer');
});
test('strict data validation rejects unknown keys/accessors/control text and permits clearing inheritance',()=>{
 for(const value of [{owner:{zh:'x'}},{primary:{fr:'x'}},{primary:{zh:''}},{primary:{en:'x'.repeat(41)}},{primary:{zh:'a\nb'}},{primary:{zh:'a\u202eb'}},[],{get primary(){throw Error('must not execute');}}])assert.throws(()=>normalizeRoleLabels(value),{code:'BOT_ROLE_LABELS_INVALID'});
 assert.deepEqual(normalizeRoleLabels({primary:{zh:null,en:'  Guide  '},leader:null}),{primary:{en:'Guide'}});assert.deepEqual(normalizeRoleLabels(null),{});
 // Markup is stored as data; rendering must escape it rather than silently changing custom labels.
 assert.equal(normalizeRoleLabels({member:{en:'<Peer>'}}).member.en,'<Peer>');
});
test('store survives reopen; class CAS, stale/omitted renderer and reset never alter authority',t=>{
 const dir=home(t),store=new Store(dir);const initial={bots:[{id:'brain',name:'Brain',settingsRevision:0,permissionRevision:7,supervisionEnabled:true}],primaryBotId:'brain',botRoleLabels:{primary:{en:'Global'}}};
 let next=applyClassSettings(initial,{botId:'brain',expectedRevision:0,patch:{roleLabelOverrides:{primary:{en:'Self'}}}});assert.equal(next.bots[0].permissionRevision,7);assert.equal(next.primaryBotId,'brain');assert.throws(()=>applyClassSettings(next,{botId:'brain',expectedRevision:0,patch:{roleLabelOverrides:null}}),{code:'STALE_REVISION'});
 assert.equal(store.save(next).ok,true);const reopened=new Store(dir).load();assert.equal(resolveRoleLabel(reopened,reopened.bots[0],'primary','en'),'Self');
 const stale=protectRendererBotSettings({...initial},next);assert(stale.stale);assert.equal(stale.state.bots[0].roleLabelOverrides.primary.en,'Self');
 const legacy={...next,bots:[{...next.bots[0]}]};delete legacy.bots[0].roleLabelOverrides;assert.deepEqual(protectRendererBotSettings(legacy,next).state.bots[0].roleLabelOverrides,next.bots[0].roleLabelOverrides);
 next=applyClassSettings(next,{botId:'brain',expectedRevision:1,patch:{roleLabelOverrides:null}});assert.equal(resolveRoleLabel(next,next.bots[0],'primary','en'),'Global');assert.equal(next.bots[0].permissionRevision,7);
 const current={...next,settingsPreferencesRevision:2},incoming={...next,settingsPreferencesRevision:1,botRoleLabels:{primary:{en:'Stale'}}};assert.equal(protectRendererPreferences(incoming,current).state.botRoleLabels.primary.en,'Global');const omitted={...current};delete omitted.botRoleLabels;assert.deepEqual(protectRendererPreferences(omitted,current).state.botRoleLabels,current.botRoleLabels);assert.throws(()=>protectRendererPreferences({...current,botRoleLabels:{unknown:{zh:'bad'}}},current));
});
test('old full instance profiles load without labels; independent instance override persists and clears to global',t=>{
 const dir=home(t),bot={id:'worker',name:'Worker'};const store=openWorkspaceBotInstances({home:dir});const a=store.ensure({spaceId:'one',botId:'worker',bot}),b=store.ensure({spaceId:'two',botId:'worker',bot});const legacy=snapshotBotSettings(bot);delete legacy.roleLabelOverrides;assert.doesNotThrow(()=>normalizeBotSettings(legacy));
 const saved=store.save({spaceId:'one',botId:'worker',expectedRevision:a.revision,patch:{roleLabelOverrides:{member:{en:'Special'}}}});assert.equal(store.get('two','worker').revision,b.revision);assert.equal(resolveRoleLabel({},saved.profile,'member','en'),'Special');
 const reopened=openWorkspaceBotInstances({home:dir});const reset=reopened.save({spaceId:'one',botId:'worker',expectedRevision:saved.revision,patch:{roleLabelOverrides:null}});assert.equal(resolveRoleLabel({botRoleLabels:{member:{en:'Global peer'}}},reset.profile,'member','en'),'Global peer');assert.equal(reset.instanceId,a.instanceId);
});
