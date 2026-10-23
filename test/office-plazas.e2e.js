#!/usr/bin/env node
'use strict';
// Real Electron acceptance plus explicitly marked renderer availability fixtures.
// Invoke directly; the existing suite owns isolated HOME, launch and normal quit.
const assert = require('node:assert/strict');
const path = require('node:path');
module.exports = async function plazas(ctx) {
  const {page,renderer,office,canvasPixels,current,capture,pass,output,bots,write,sleep,until} = ctx;
  await office();
  const actual = await page.evaluate(() => window.grokbot.officeAvailability());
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
  pass('PL01 real read-only officeAvailability IPC preserves exact Bot/harness/model identity and unknown observations');
  // Freeze automatic polling during renderer-only availability cases. No IPC
  // response is forged and no host health/cache/account is changed.
  await renderer(async()=>{if(officeAvailabilityRead)await officeAvailabilityRead;window.__plazaSavedAvailability=officeAvailability;window.__plazaSavedRefresh=refreshOfficeAvailability;refreshOfficeAvailability=function(){};});
  const now=Date.now();
  const availability={observedAt:new Date(now).toISOString(),harnesses:actual.harnesses,magpie:{installed:true,enabled:false,state:'stopped',modelCount:0},bots:bots.map((bot,i)=>({
    botId:bot.id,harnessId:bot.harness,harnessName:bot.harness==='pi'?'Pi Agent Core':'DeepSeek Harness',model:'owned-model-'+i,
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
  assert.deepEqual(snapshot.rooms.map(room=>room.id).sort(),['harness:agent:kimi','harness:dsh','harness:pi']);
  assert.equal(snapshot.agents.filter(agent=>agent.roomId==='harness:agent:kimi').length,0,'unoccupied Kimi lobby must not invent an installed or online Bot');
  assert.equal(snapshot.agents.filter(agent=>agent.openbot.light==='off').length,1);
  assert.equal(snapshot.agents.find(agent=>agent.id==='office-bot-0').openbot.light,'on','STOPPED Magpie cannot extinguish an independent healthy route');
  pass('PL02 fixture availability groups by Harness and exact Bot model; one depleted route alone switches off; stopped Magpie stays independent');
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
  assert.deepEqual(await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.rooms.map(room=>room.id).sort()),['harness:agent:kimi','harness:dsh']);
  await renderer(id=>{orgWorkspaceSnapshot={...orgWorkspaceSnapshot,spaces:orgWorkspaceSnapshot.spaces.filter(space=>space.id!==id)};renderOrgDrawer();},scopeId);
  assert.equal(await page.locator('[data-office-actor]').count(),0);
  assert.deepEqual(await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.agents),[]);
  assert.deepEqual(await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.rooms),[]);
  pass('PL07 real owner-created Space filters both plaza route lists; fixture deletion fails closed with zero actors');
  await renderer(()=>{state.botMode=window.__plazaSavedScope.mode;state.activeSpaceId=window.__plazaSavedScope.id;state.activeId=window.__plazaSavedScope.active;orgWorkspaceSnapshot=window.__plazaSavedScope.snapshot;officeAvailability=window.__plazaSavedAvailability;refreshOfficeAvailability=window.__plazaSavedRefresh;renderOrgDrawer();});
  await page.locator('#org-close').click();
};

if(require.main===module){process.env.OPENBOT_E2E_SUITE='office-plazas';require('./habblaud-office.e2e');}
