#!/usr/bin/env node
'use strict';
// Real Electron acceptance plus explicitly marked renderer availability fixtures.
// Invoke directly; the existing suite owns isolated HOME, launch and normal quit.
const assert = require('node:assert/strict');
const path = require('node:path');
module.exports = async function plazas(ctx) {
  const {page,app,renderer,office,canvasPixels,current,capture,pass,output,bots,write,sleep,until} = ctx;
  // WorldApi exposes no camera coordinates. Read its documented selection and
  // actor projection APIs; do not reach into the runtime's debug camera/sim.
  const framing=async index=>page.evaluate(index=>{
    const {world,canvas,store}=window.__officeWorlds[index];
    return {selection:world.getSelection(),width:canvas.clientWidth,height:canvas.clientHeight,
      agents:store.snapshot.agents.map(agent=>({id:agent.id,roomId:agent.roomId,point:world.screenPositionOf(agent.id)}))};
  },index);
  const settledFraming=async index=>{await sleep(750);return framing(index);};
  const overviewFraming=async index=>{
    await page.locator('[data-habblaud-action="fit"]').click();
    const frame=await settledFraming(index);
    assert(frame.agents.some(agent=>agent.point),'actual Fit control must project owned actors');
    return frame;
  };
  const assertHallFraming=(focused,overview,roomId,label)=>{
    assert.deepEqual(focused.selection,{type:'room',id:roomId},label+': actual world selects the intended hall');
    const threshold=Math.max(32,Math.hypot(focused.width,focused.height)*0.06);
    const changes=focused.agents.filter(agent=>{
      const before=overview.agents.find(value=>value.id===agent.id)?.point,after=agent.point;
      return Boolean(before)!==Boolean(after)||(before&&after&&Math.hypot(before.x-after.x,before.y-after.y)>threshold);
    }).map(agent=>agent.id);
    assert(changes.length,label+': actual actor screen projections must leave the fitted overview');
    const occupants=focused.agents.filter(agent=>agent.roomId===roomId);
    if(occupants.length)assert(occupants.some(agent=>agent.point&&agent.point.x>=0&&agent.point.y>=0&&agent.point.x<=focused.width&&agent.point.y<=focused.height),label+': at least one owned hall occupant is actually in frame');
    return {surface:'WorldApi.getSelection + screenPositionOf; actual Fit control; no camera/debug access',roomId,focused,overview,changedActorIds:changes,threshold};
  };
  await office();
  const declarations=new (require('../src/executor-catalog').ExecutorCatalog)({env:{PATH:'/usr/bin:/bin'}}).describeAll();
  const catalogIds=declarations.map(row=>row.id).sort();
  let actual = await page.evaluate(() => window.grokbot.officeAvailability());
  write(path.join(output,'plazas-real-ipc.json'),actual);
  assert.deepEqual(actual.bots.map(bot=>bot.botId).sort(),bots.map(bot=>bot.id).sort());
  for(const route of actual.bots) {
    const bot=bots.find(bot=>bot.id===route.botId);
    assert.equal(route.harnessId,bot.harness);
    assert.equal(route.model,bot.model);
    assert.equal(route.light,'unknown','unobserved fixture routes must remain unknown');
    assert.equal(route.health.state,'unknown');
    assert.equal(route.quota.state,'unknown');
    assert.equal('connectionRef' in route,false,'no invented account ownership');
  }
  assert.deepEqual(actual.harnesses.map(row=>row.id).sort(),catalogIds,'passive IPC must expose the complete declaration catalog');
  assert(catalogIds.includes('pi')&&catalogIds.includes('agent:pi'));
  write(path.join(output,'halls-authoritative-catalog.json'),declarations);
  pass('PL01 real read-only officeAvailability IPC preserves exact Bot/harness/model identity and unknown observations');
  const mountedWorld=await current(),mountedActive=await renderer(()=>state.activeId);
  const mountedRoom='harness:'+actual.bots.find(bot=>bot.botId===mountedActive).harnessId;
  const mountedFrame=await settledFraming(mountedWorld);
  const mountedOverview=await overviewFraming(mountedWorld);
  write(path.join(output,'halls-initial-mount-framing.json'),assertHallFraming(mountedFrame,mountedOverview,mountedRoom,'initial mounted hall after the runtime first RAF'));
  // Run actual binding changes before freezing renderer display fixtures. Only the
  // timing of one real office:availability IPC response is altered.
  const switchThroughPicker=async executorId=>{
    await page.evaluate(()=>window.OpenBotExecutorSwitch.open());
    const overlay=page.locator('[data-executor-switch-overlay]');
    await overlay.waitFor({state:'visible'});
    await page.locator('[data-executor-switch-search]').fill(executorId==='pi'?'Pi Agent Core':'DeepSeek Harness');
    await page.locator('[data-executor-switch-options] [data-executor-id="'+executorId+'"]').click();
    await page.locator('[data-executor-switch-model]').fill('owned-no-network');
    await until(()=>page.locator('[data-executor-switch-submit]').isEnabled(),'real executor picker ready to switch to '+executorId);
    await page.locator('[data-executor-switch-submit]').click();
    await until(async()=>{const value=await page.evaluate(()=>window.grokbot.inspectExecutor('office-bot-0'));return value.ok&&value.binding.executorId===executorId&&value.binding.model==='owned-no-network'&&value.state.status==='idle';},'actual executors:switch settles on '+executorId);
    await page.waitForFunction(id=>{
      const overlay=document.querySelector('[data-executor-switch-overlay]');
      const selected=overlay?.querySelector('[data-executor-id="'+id+'"]');
      const status=overlay?.querySelector('.ob-executor-switch-status');
      const submit=overlay?.querySelector('[data-executor-switch-submit]');
      return selected?.getAttribute('aria-selected')==='true'&&/执行器已切换|Executor switched/.test(status?.textContent||'')&&!/正在保存|Saving/.test(submit?.textContent||'');
    },executorId);
    await page.keyboard.press('Escape');await overlay.waitFor({state:'hidden'});
  };
  await page.locator('#bot-list .bot-item[data-id="office-bot-0"] .bot-select').click();
  await renderer(async()=>{refreshOfficeAvailability(true);if(officeAvailabilityRead)await officeAvailabilityRead;});
  const switchingWorld=await current();
  const focusBeforeSwitch=await page.evaluate(index=>window.__officeWorlds[index].selections.length,switchingWorld);
  const beforeBot=await page.evaluate(async()=>{const state=await window.grokbot.loadState();const bot=state.bots.find(bot=>bot.id==='office-bot-0');return {id:bot.id,harness:bot.harness,model:bot.model,avatar:bot.avatar,settingsRevision:bot.settingsRevision||0};});
  const avatarBefore=beforeBot.avatar;
  const bindingBefore=await page.evaluate(()=>window.grokbot.inspectExecutor('office-bot-0'));
  assert.equal(bindingBefore.binding.executorId,'dsh');assert.equal(bindingBefore.state.status,'idle');
  await app.evaluate(({ipcMain})=>{
    const channel='office:availability',original=ipcMain._invokeHandlers.get(channel);
    if(typeof original!=='function')throw new Error('Expected real office availability IPC handler');
    const delay=globalThis.__officeAvailabilityDelay={original,armed:true,captured:null,release:null,released:false};
    ipcMain.removeHandler(channel);ipcMain.handle(channel,async(event,...args)=>{
      const response=await original(event,...args);
      if(delay.armed){delay.armed=false;delay.captured=response;await new Promise(resolve=>delay.release=resolve);delay.released=true;}
      return response;
    });
  });
  try {
    await renderer(()=>{refreshOfficeAvailability(true);if(!officeAvailabilityRead)throw new Error('Expected a real pending availability read');window.__oldAvailabilitySettled=false;window.__oldAvailabilityRead=officeAvailabilityRead;officeAvailabilityRead.finally(()=>{window.__oldAvailabilitySettled=true;});});
    await until(()=>app.evaluate(()=>!!globalThis.__officeAvailabilityDelay.captured),'owned fixture holds a real pre-switch IPC response');
    const delayed=await app.evaluate(()=>globalThis.__officeAvailabilityDelay.captured);
    const delayedBot=delayed.bots.find(bot=>bot.botId==='office-bot-0');
    assert.equal(delayedBot.harnessId,'dsh');assert.equal(delayedBot.bindingRevision,beforeBot.settingsRevision);
    write(path.join(output,'halls-delayed-real-ipc-before-switch.json'),{fixture:'only transport timing delayed; response is actual handler output',response:delayed});
    const switchOverview=await overviewFraming(switchingWorld);
    await switchThroughPicker('pi');
    await until(()=>page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.agents.find(agent=>agent.id==='office-bot-0')?.roomId==='harness:pi'),'actual binding change moves existing actor to Pi hall');
    assert.equal(await current(),switchingWorld,'real executor switch must not replace the world');
    assert.equal(await app.evaluate(()=>globalThis.__officeAvailabilityDelay.released),false,'actor moves while the old DSH response is still held');
    const switchedFraming=assertHallFraming(await settledFraming(switchingWorld),switchOverview,'harness:pi','PL11 real executor switch');
    const beforeRelease=await page.evaluate(index=>window.__officeWorlds[index].publications.length,switchingWorld);
    await app.evaluate(()=>globalThis.__officeAvailabilityDelay.release());
    await until(()=>app.evaluate(()=>globalThis.__officeAvailabilityDelay.released),'old transport fixture response released');
    await until(()=>page.evaluate(()=>window.__oldAvailabilitySettled),'delayed pre-switch promise actually settled in renderer');
    await until(()=>renderer(()=>officeAvailability?.bots.find(bot=>bot.botId==='office-bot-0')?.harnessId==='pi'),'fresh office cache remains on Pi after old DSH response');
    const finalBinding=await page.evaluate(()=>window.grokbot.inspectExecutor('office-bot-0'));
    const persistedAfter=await page.evaluate(async()=>{const state=await window.grokbot.loadState();const bot=state.bots.find(bot=>bot.id==='office-bot-0');return {id:bot.id,harness:bot.harness,model:bot.model,avatar:bot.avatar,settingsRevision:bot.settingsRevision||0};});
    assert.equal(persistedAfter.avatar,avatarBefore);assert.equal(persistedAfter.harness,'pi');assert.equal(persistedAfter.model,beforeBot.model);
    assert(persistedAfter.settingsRevision>beforeBot.settingsRevision,'actual switch advances persisted Bot settingsRevision');
    assert(finalBinding.binding.revision>bindingBefore.binding.revision,'actual switch advances executor binding revision');
    const fresh=await renderer(()=>officeAvailability);
    assert.equal(fresh.bots.find(bot=>bot.botId==='office-bot-0').bindingRevision,persistedAfter.settingsRevision);
    const actor=await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.agents.find(agent=>agent.id==='office-bot-0'));
    assert.equal(actor.roomId,'harness:pi');assert.equal(actor.openbot.avatar,avatarBefore);
    assert.equal(await page.locator('[data-office-actor="office-bot-0"]').count(),1,'same Bot has exactly one accessible actor after switching');
    assert.equal(await renderer(()=>state.bots.find(bot=>bot.id==='office-bot-0').avatar),avatarBefore);
    assert.equal(await current(),switchingWorld);
    const history=await page.evaluate(index=>window.__officeWorlds[index].publications,switchingWorld);
    const movedAt=history.findIndex(item=>item.agents.some(agent=>agent.id==='office-bot-0'&&agent.roomId==='harness:pi'));
    assert(movedAt>=0);assert(history.length>beforeRelease,'fresh real availability publishes after delayed delivery settles');assert(history.slice(movedAt).every(item=>item.agents.find(agent=>agent.id==='office-bot-0')?.roomId==='harness:pi'),'released old DSH response cannot move the actor back');
    assert(await page.evaluate(({index,start})=>window.__officeWorlds[index].selections.slice(start).some(call=>call.selection.type==='room'&&call.selection.id==='harness:pi'&&(call.kind==='focusRoom'||call.options?.focus===true)),{index:switchingWorld,start:focusBeforeSwitch}),'same Bot binding switch must newly focus its Pi hall');
    write(path.join(output,'halls-real-switch-proof.json'),{beforeBot,bindingBefore,bindingAfter:finalBinding,persistedAfter,framing:switchedFraming,freshAvailability:fresh,delayedAvailability:delayed,beforeReleasePublicationCount:beforeRelease,avatarBefore,avatarAfter:actor.openbot.avatar,worldUnchanged:true,history,focusCallsAfterSwitch:await page.evaluate(({index,start})=>window.__officeWorlds[index].selections.slice(start),{index:switchingWorld,start:focusBeforeSwitch}),fixture:'only first office:availability IPC delivery delayed; executors:switch and all response contents are actual'});
    await capture('halls-04-real-executor-switch-pi');
    pass('PL11 actual DSH→Pi switch preserves Bot SVG/world, focuses its new hall and rejects the delayed old binding response');
  } finally {
    await app.evaluate(({ipcMain})=>{const delay=globalThis.__officeAvailabilityDelay;if(!delay)return;delay.release?.();ipcMain.removeHandler('office:availability');ipcMain.handle('office:availability',delay.original);delete globalThis.__officeAvailabilityDelay;});
  }
  await switchThroughPicker('dsh');
  await until(()=>renderer(()=>state.bots.find(bot=>bot.id==='office-bot-0')?.harness==='dsh'),'real UI restores the original fixture route');
  await renderer(async()=>{if(officeAvailabilityRead)await officeAvailabilityRead;refreshOfficeAvailability(true);if(officeAvailabilityRead)await officeAvailabilityRead;});
  actual=await page.evaluate(()=>window.grokbot.officeAvailability());
  assert.equal(actual.bots.find(bot=>bot.botId==='office-bot-0').harnessId,'dsh');
  assert.equal(await current(),switchingWorld,'restoring the owned route keeps the existing world');
  write(path.join(output,'halls-real-switch-restored.json'),{binding:await page.evaluate(()=>window.grokbot.inspectExecutor('office-bot-0')),availability:actual,restoredVia:'actual unified executor picker before renderer-only display fixtures'});
  // Freeze automatic polling during renderer-only availability cases. No IPC
  // response is forged and no host health/cache/account is changed.
  await renderer(async()=>{if(officeAvailabilityRead)await officeAvailabilityRead;window.__plazaSavedAvailability=officeAvailability;window.__plazaSavedRefresh=refreshOfficeAvailability;refreshOfficeAvailability=function(){};});
  const now=Date.now();
  const availability={observedAt:new Date(now).toISOString(),harnesses:actual.harnesses.map(hall=>hall.id==='agent:kimi'?{...hall,installed:'no',configured:'no'}:hall),magpie:{installed:true,enabled:false,state:'stopped',modelCount:0},bots:bots.map((bot,i)=>({
    ...actual.bots.find(route=>route.botId===bot.id),botId:bot.id,harnessId:bot.harness,harnessName:bot.harness==='pi'?'Pi Agent Core':'DeepSeek Harness',model:'owned-model-'+i,
    health:{state:i===5?'stale':i===6?'unknown':'healthy',checkedAt:new Date(now-1000).toISOString(),expiresAt:new Date(i===5?now-1:now+60000).toISOString()},
    quota:{state:i===1?'depleted':i===2?'low':'unknown',remainingPercent:i===1?0:i===2?8:null,observedAt:new Date(now).toISOString(),resetAt:null},
    light:i===1?'off':i===2||i===5?'dim':i===6?'unknown':'on',reason:i===1?'quota-depleted':i===2?'quota-low':i===5?'health-stale':i===6?'not-observed':'health-healthy'
  }))};
  const publish=value=>renderer(value=>{officeAvailability=value;renderOrgDrawer();},value);
  write(path.join(output,'plazas-fixture-availability.json'),{source:'explicit renderer-only fixture; no host cache or IPC modified',availability});
  await publish(availability);
  const snapshot=await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot);
  write(path.join(output,'plazas-fixture-projection.json'),snapshot);
  for(const agent of snapshot.agents) {
    const route=availability.bots.find(bot=>bot.botId===agent.id);
    assert.equal(agent.roomId,'harness:'+route.harnessId);
    assert.equal(agent.openbot.harnessId,route.harnessId);assert.equal(agent.openbot.model,route.model);
    assert.equal(agent.openbot.light,route.light);
    assert.equal(agent.openbot.health.checkedAt,Date.parse(route.health.checkedAt));
    assert.equal(agent.openbot.health.expiresAt,Date.parse(route.health.expiresAt));
  }
  assert.deepEqual(snapshot.rooms.map(room=>room.id).sort(),catalogIds.map(id=>'harness:'+id).sort());
  for(const room of snapshot.rooms){assert.equal(room.openbot.harnessId,room.id.slice(8));assert.equal(room.openbot.readiness,'unknown');assert.equal(room.openbot.occupants,snapshot.agents.filter(agent=>agent.roomId===room.id).length);}
  assert.equal(snapshot.agents.length,bots.length,'declared empty halls must not create fictional Bots');
  assert.equal(snapshot.agents.filter(agent=>agent.roomId==='harness:agent:kimi').length,0,'unoccupied Kimi lobby must not invent an installed or online Bot');
  assert.equal(snapshot.agents.filter(agent=>agent.openbot.light==='off').length,1);
  assert.equal(snapshot.agents.find(agent=>agent.id==='office-bot-0').openbot.light,'on','STOPPED Magpie cannot extinguish an independent healthy route');
  pass('PL02 fixture availability groups by Harness and exact Bot model; one depleted route alone switches off; stopped Magpie stays independent');
  const hallWorld=await current();
  const halls=page.locator('button[data-office-halls]'),directory=page.locator('[data-office-hall-directory]'),search=page.locator('[data-office-hall-search]');
  const emptyHallOverview=await overviewFraming(hallWorld);
  await halls.click();await directory.waitFor({state:'visible'});
  assert.deepEqual(await page.locator('[data-office-hall-list] [data-office-hall]').evaluateAll(rows=>rows.map(row=>row.dataset.harnessId).sort()),catalogIds);
  for(const id of ['pi','agent:pi'])assert.equal(await page.locator('button[data-office-hall="harness:'+id+'"]').count(),1);
  const emptyRoom=snapshot.rooms.find(room=>room.id==='harness:agent:kimi');
  assert(emptyRoom&&emptyRoom.openbot.occupants===0&&emptyRoom.openbot.installed==='no','explicit renderer-only Kimi fixture is an unoccupied, not-installed native hall');
  const target=page.locator('button[data-office-hall="'+emptyRoom.id+'"]');
  assert.equal(await target.getAttribute('data-office-occupants'),'0');
  assert(['no','unknown'].includes(await target.getAttribute('data-office-installed')),'no or unknown installation must not be advertised as yes');
  assert.equal(await target.getAttribute('data-office-configured'),'no');
  assert.equal(await target.getAttribute('data-office-readiness'),'unknown');
  write(path.join(output,'halls-empty-selection.json'),{room:emptyRoom,installationClaim:emptyRoom.openbot.installed==='no'?'explicit renderer fixture not-installed':'unknown-not-assumed-uninstalled'});
  const unknownRoom=snapshot.rooms.find(room=>room.openbot.kind==='native'&&room.openbot.installed==='unknown');
  if(unknownRoom){const unknownRow=page.locator('button[data-office-hall="'+unknownRoom.id+'"]');assert.equal(await unknownRow.getAttribute('data-office-installed'),'unknown');assert.equal(await unknownRow.getAttribute('data-office-configured'),unknownRoom.openbot.configured);}
  await capture('halls-01-complete-directory');
  await search.fill(emptyRoom.name);await target.waitFor({state:'visible'});
  await search.focus();for(let tab=0;tab<8&&await page.evaluate(()=>document.activeElement.dataset.officeHall)!==emptyRoom.id;tab++)await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.officeHall),emptyRoom.id);
  await page.keyboard.press('Enter');
  await until(()=>page.evaluate(({index,id})=>window.__officeWorlds[index].selections.some(call=>call.selection.type==='room'&&call.selection.id===id&&(call.kind==='focusRoom'||call.options?.focus===true)),{index:hallWorld,id:emptyRoom.id}),'keyboard hall navigation calls actual room focus');
  write(path.join(output,'halls-empty-keyboard-framing.json'),assertHallFraming(await settledFraming(hallWorld),emptyHallOverview,emptyRoom.id,'PL08 keyboard empty-hall navigation'));
  if(await directory.isVisible()){await page.keyboard.press('Escape');assert.equal(await halls.evaluate(node=>document.activeElement===node),true);}
  await directory.waitFor({state:'hidden'});
  await halls.click();await search.fill('NO_SYNTHETIC_HALL_MATCH');
  assert.equal(await page.locator('[data-office-hall-list] [data-office-hall]:visible').count(),0);
  await search.fill('');await page.keyboard.press('Escape');
  await directory.waitFor({state:'hidden'});assert.equal(await halls.evaluate(node=>document.activeElement===node),true);
  assert.equal(await current(),hallWorld);
  pass('PL08 complete passive hall catalog includes separate Pi Core/CLI and empty unknown halls; searchable keyboard navigation focuses rooms and Escape restores opener');
  for(const [botId,roomId] of [['office-bot-4','harness:pi'],['office-bot-0','harness:dsh']]){
    const botOverview=await overviewFraming(hallWorld);
    const start=await page.evaluate(index=>window.__officeWorlds[index].selections.length,hallWorld);
    await page.locator('#bot-list .bot-item[data-id="'+botId+'"] .bot-select').click();
    await until(()=>page.evaluate(({index,start,id})=>window.__officeWorlds[index].selections.slice(start).some(call=>call.selection.type==='room'&&call.selection.id===id&&(call.kind==='focusRoom'||call.options?.focus===true)),{index:hallWorld,start,id:roomId}),'active Bot change focuses its actual hall');
    assert.equal(await current(),hallWorld,'active Bot navigation keeps the existing world');
    write(path.join(output,'halls-active-'+botId+'-framing.json'),assertHallFraming(await settledFraming(hallWorld),botOverview,roomId,'PL09 active Bot '+botId));
  }
  await capture('halls-02-active-bot-room');
  pass('PL09 actual sidebar Bot switches focus the corresponding occupied hall without reloading the world');
  const worldIndex=await current();
  await page.locator('button[data-office-plaza="models"]').click();
  assert.equal(await current(),worldIndex,'plaza switches retain the actual world');
  for(const route of availability.bots) {
    const row=page.locator('[data-office-actor="'+route.botId+'"]');
    assert.equal(await row.count(),1);
    assert.equal(await row.evaluate(node=>node.closest('[data-model-group]')?.dataset.modelGroup),route.model,'Bot must be grouped under its exact assigned model');
  }
  await capture('plaza-01-models-routes');
  await page.locator('button[data-office-plaza="harness"]').click();
  assert.equal(await current(),worldIndex);
  pass('PL03 both Harness and model plazas retain the live world and render exact route identities');
  const beforeCanvas=await page.locator('#org-body canvas').evaluate(canvas=>{window.__plazaCanvas=canvas;return canvas.dataset.officeActorRenderer;});
  assert.equal(beforeCanvas,'openbot-svg');
  const svgProof=await page.evaluate(()=>({sources:window.__officeSvgSources||[],draws:window.__officeSvgDraws||0}));
  assert(svgProof.sources.length>=bots.length,'owned Bot avatar SVG assets must be loaded');
  assert(svgProof.draws>=bots.length,'actual canvas must draw the owned SVG avatar assets');
  write(path.join(output,'plaza-svg-proof.json'),svgProof);
  await page.emulateMedia({reducedMotion:'no-preference'});
  await renderer(()=>renderOrgDrawer());
  await sleep(700);
  const positions=[];
  for(let i=0;i<30;i++) {positions.push(await page.evaluate(()=>Array.from({length:8},(_,i)=>window.__officeWorlds.at(-1).world.screenPositionOf('office-bot-'+i))));await sleep(300);}
  write(path.join(output,'plaza-actor-positions.json'),positions);
  assert(positions[0].some((point,i)=>point&&positions.some(frame=>frame[i]&&(Math.abs(frame[i].x-point.x)>2||Math.abs(frame[i].y-point.y)>2))),'at least one actual SVG Bot actor must walk in the stable camera');
  pass('PL04 actual Bot SVG sprites are drawn and at least one actor changes screen position with motion enabled');
  await page.emulateMedia({reducedMotion:'reduce'});await renderer(()=>renderOrgDrawer());await sleep(250);
  const opener=page.locator('button[data-office-games]');
  await opener.focus();await page.keyboard.press('Enter');
  await page.locator('#openbot-game-space-dialog').waitFor({state:'visible'});
  assert.equal(await page.evaluate(()=>window.__plazaCanvas===document.querySelector('#org-body canvas')),true);
  assert.equal(await current(),worldIndex);
  await capture('plaza-03-existing-games-dialog');
  await page.locator('#obgs-close').click();
  await page.locator('#openbot-game-space-dialog').waitFor({state:'hidden'});
  assert.equal(await page.evaluate(()=>document.activeElement.hasAttribute('data-office-games')),true);
  assert.equal(await page.evaluate(()=>window.__plazaCanvas===document.querySelector('#org-body canvas')),true);
  const pixels=await canvasPixels();assert(pixels.colors>100&&pixels.opaque>1000);
  pass('PL05 office Games uses the real existing dialog, retains the canvas/world, and restores opener focus');
  const changed=JSON.parse(JSON.stringify(availability));changed.bots[1].quota.state='available';changed.bots[1].quota.remainingPercent=75;changed.bots[1].light='on';changed.bots[1].reason='quota-available';changed.bots[3].health.state='unavailable';changed.bots[3].light='off';changed.bots[3].reason='health-unavailable';
  await page.locator('[data-office-actor="office-bot-2"]').focus();
  await publish(changed);
  assert.equal(await current(),worldIndex);
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.officeActor),'office-bot-2');
  assert.equal(await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.agents.find(a=>a.id==='office-bot-1').openbot.light),'on');
  assert.equal(await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.agents.find(a=>a.id==='office-bot-3').openbot.light),'off');
  assert.equal(await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.agents.find(a=>a.id==='office-bot-0').openbot.light),'on');
  pass('PL06 availability updates keep the live canvas and keyboard focus while changing only the affected route');
  await capture('plaza-02-harness-health');
  const scoped=await page.evaluate(()=>window.grokbot.orgWorkspaceCreate({name:'Owned plaza scope',leaderBotId:'office-bot-0',memberBotIds:['office-bot-0','office-bot-1']}));
  const scopeId=scoped.spaces.at(-1).id;
  await renderer(({snapshot,id})=>{window.__plazaSavedScope={mode:state.botMode,id:state.activeSpaceId,active:state.activeId,snapshot:orgWorkspaceSnapshot};orgWorkspaceSnapshot=snapshot;state.botMode='space';state.activeSpaceId=id;state.activeId='office-bot-0';renderOrgDrawer();},{snapshot:scoped,id:scopeId});
  await page.locator('button[data-office-plaza="models"]').click();
  assert.deepEqual(await page.locator('[data-office-actor]').evaluateAll(rows=>rows.map(row=>row.dataset.officeActor).sort()),['office-bot-0','office-bot-1']);
  assert(!(await page.locator('#org-body').innerText()).includes('owned-model-7'));
  assert.deepEqual(await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.rooms.map(room=>room.id).sort()),catalogIds.map(id=>'harness:'+id).sort());
  await renderer(id=>{orgWorkspaceSnapshot={...orgWorkspaceSnapshot,spaces:orgWorkspaceSnapshot.spaces.map(space=>space.id===id?{...space,memberBotIds:[]}:space)};renderOrgDrawer();},scopeId);
  assert.equal(await page.locator('[data-office-actor]').count(),0);
  assert.deepEqual(await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.agents),[]);
  assert.deepEqual(await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.rooms.map(room=>room.id).sort()),catalogIds.map(id=>'harness:'+id).sort());
  await page.locator('button[data-office-plaza="harness"]').click();await page.locator('button[data-office-halls]').click();
  assert.equal(await page.locator('[data-office-hall-list] [data-office-hall]').count(),catalogIds.length);
  await capture('halls-03-valid-empty-space-directory');await page.keyboard.press('Escape');
  const zeroGlobal=await page.evaluate(harnesses=>window.OpenBotHabblaudProjection.create()({bots:[],availability:{harnesses},spaceMode:false}),actual.harnesses);
  assert.equal(zeroGlobal.agents.length,0);assert.deepEqual(zeroGlobal.rooms.map(room=>room.id).sort(),catalogIds.map(id=>'harness:'+id).sort());
  write(path.join(output,'halls-empty-global-projection.json'),{fixture:'pure renderer projection; no fake global deletion UI',snapshot:zeroGlobal});
  pass('PL10 valid empty Space retains declaration-only empty halls with no invented Bots');
  await renderer(id=>{orgWorkspaceSnapshot={...orgWorkspaceSnapshot,spaces:orgWorkspaceSnapshot.spaces.filter(space=>space.id!==id)};renderOrgDrawer();},scopeId);
  assert.equal(await page.locator('[data-office-actor]').count(),0);
  assert.deepEqual(await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.agents),[]);
  assert.deepEqual(await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.rooms),[]);
  pass('PL07 real owner-created Space filters both plaza route lists; fixture deletion fails closed with zero actors');
  await renderer(()=>{state.botMode=window.__plazaSavedScope.mode;state.activeSpaceId=window.__plazaSavedScope.id;state.activeId=window.__plazaSavedScope.active;orgWorkspaceSnapshot=window.__plazaSavedScope.snapshot;officeAvailability=window.__plazaSavedAvailability;refreshOfficeAvailability=window.__plazaSavedRefresh;renderOrgDrawer();});
  await page.locator('#org-close').click();
};

if(require.main===module){process.env.OPENBOT_E2E_SUITE='office-plazas';require('./habblaud-office.e2e');}
