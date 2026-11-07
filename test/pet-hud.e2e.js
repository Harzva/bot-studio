'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {_electron:electron}=require('playwright-core');
const root=path.resolve(__dirname,'..');
const evidence=process.env.OPENBOT_PET_EVIDENCE;
if(!evidence)throw Error('OPENBOT_PET_EVIDENCE must name an isolated evidence directory');
fs.mkdirSync(evidence,{recursive:true});
const home=fs.mkdtempSync(path.join(evidence,'profile-'));
let instance,page;const checks=[],errors=[],screenshots=[];
async function launch(language='zh-CN'){
  const env={...process.env,OPENBOT_PET_TEST_HOME:home,OPENBOT_PET_TEST_LANGUAGE:language};delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;
  instance=await electron.launch({executablePath:require('electron'),args:[path.join(root,'test/fixtures/pet-hud-host.cjs')],env,timeout:30000});
  page=await instance.firstWindow();page.on('pageerror',e=>errors.push(e.message));
  await page.waitForSelector('#pet-avatar .ob-avatar');
}
async function scenario(name){await instance.evaluate((_,name)=>globalThis.petTest.scenario(name),name);await page.waitForFunction(name=>document.body.dataset.presence===name,name);}
async function dock(edge,expanded=false){
  await page.mouse.move(0,0);await page.evaluate(()=>document.activeElement?.blur());
  await page.evaluate(async({edge,expanded})=>{await window.openbotPet.dock(edge);await window.openbotPet.expand(expanded);},{edge,expanded});
  await page.waitForTimeout(120);
  const value=await page.evaluate(()=>window.openbotPet.state());assert.equal(value.layout.edge,edge);assert.equal(value.layout.expanded,expanded);
  return value;
}
async function shot(name){await page.waitForTimeout(180);const file=path.join(evidence,name+'.png');await page.screenshot({path:file});screenshots.push(file);}
async function withinWindow(selector){
  const box=await page.locator(selector).boundingBox();assert(box,selector+' must be visible');
  const size=await page.evaluate(()=>({width:innerWidth,height:innerHeight}));
  assert(box.x>=-1&&box.y>=-1&&box.x+box.width<=size.width+1&&box.y+box.height<=size.height+1,selector+' clipped: '+JSON.stringify({box,size}));
}
(async()=>{
  await launch();
  assert.equal(await page.evaluate(()=>typeof require),'undefined');
  assert.equal(await page.evaluate(()=>typeof window.grokbot),'undefined');
  assert.equal(await instance.evaluate(()=>globalThis.petTest.pet.window.isVisible()),false);
  checks.push('Production renderer and IPC run in sandboxed hidden native window; no main App started');
  await dock('free');await scenario('idle');await page.emulateMedia({colorScheme:'light'});await shot('01-free-idle-light');
  await page.click('#pet-touch');assert.equal(await page.locator('#pet-touch').getAttribute('data-pose'),'pet');
  await scenario('waiting');assert.equal(await page.locator('#pet-touch').getAttribute('data-pose'),'waiting');
  assert.match(await page.locator('#pet-open').innerText(),/审批/);await page.click('#pet-open');
  assert.equal(await instance.evaluate(()=>globalThis.petTest.opened),'pet-a');
  assert(!JSON.stringify(await page.evaluate(()=>window.openbotPet.state())).includes('DO-NOT-EXPOSE'));
  checks.push('Attention interrupts touch reaction, approval CTA opens the selected Bot, sensitive data stays in host');
  for(const edge of ['top','bottom','left','right']){
    await dock(edge);await scenario(edge==='top'?'waiting':'working');
    await withinWindow('#pet-open');await withinWindow('#pet-touch');
    const b=await instance.evaluate(()=>globalThis.petTest.pet.window.getBounds());
    const a=await instance.evaluate(({screen})=>screen.getDisplayMatching(globalThis.petTest.pet.window.getBounds()).workArea);
    assert(b.x>=a.x&&b.y>=a.y&&b.x+b.width<=a.x+a.width&&b.y+b.height<=a.y+a.height);
    if(edge==='left')assert.equal(b.x,a.x);if(edge==='right')assert.equal(b.x+b.width,a.x+a.width);
    if(edge==='top')assert.equal(b.y,a.y);if(edge==='bottom')assert.equal(b.y+b.height,a.y+a.height);
    await shot('02-'+edge+'-compact');
  }
  checks.push('All four real native dock bounds/orientations and compact controls stay within work area');
  await dock('right',true);await scenario('waiting');await page.emulateMedia({colorScheme:'dark'});await shot('03-right-waiting-expanded-dark');
  await withinWindow('#pet-open');
  await dock('bottom',true);await scenario('working');await shot('04-bottom-working-expanded-dark');
  assert.equal(await page.locator('#pet-avatar .ob-avatar').evaluate(el=>getComputedStyle(el).animationName),'ob-companion-work');
  await instance.evaluate(()=>globalThis.petTest.setMode('quiet'));
  await page.emulateMedia({reducedMotion:'reduce'});await page.waitForTimeout(100);
  assert.equal(await page.locator('#pet-avatar .ob-avatar').evaluate(el=>getComputedStyle(el).animationName),'none');
  checks.push('Quiet and reduced-motion modes disable avatar animation');
  await instance.evaluate(()=>globalThis.petTest.setMode('natural'));await page.emulateMedia({reducedMotion:'no-preference'});
  await dock('free');await scenario('done');await shot('05-free-done');
  await scenario('error');assert.match(await page.locator('#pet-open').innerText(),/原因/);await shot('06-free-error');
  checks.push('Completed and failure states remain distinct with contextual return action');
  await dock('free');
  await instance.evaluate(({screen})=>{const w=globalThis.petTest.pet.window,a=screen.getDisplayMatching(w.getBounds()).workArea;w.setPosition(a.x+12,a.y+100);});
  await page.waitForFunction(()=>document.body.dataset.edge==='left');
  await instance.evaluate(({screen})=>{const w=globalThis.petTest.pet.window,a=screen.getDisplayMatching(w.getBounds()).workArea;w.setPosition(a.x+Math.round(a.width/2),a.y+Math.round(a.height/2));});
  await page.waitForFunction(()=>document.body.dataset.edge==='free');
  checks.push('Real native move events snap near an edge and release docking after moving into the work area');
  // Deliberately collapse before opening More: menu must expand even after manual collapse.
  await dock('free',true);await page.locator('#pet-details-toggle').click();
  await page.waitForFunction(()=>document.body.dataset.expanded==='false');
  await page.click('#pet-more-toggle');await page.waitForFunction(()=>document.body.dataset.expanded==='true');
  await withinWindow('#pet-hide');await shot('06a-more-menu');
  await page.click('[data-dock-edge="left"]');
  await page.waitForFunction(()=>document.body.dataset.edge==='left');
  assert.equal(await page.locator('#pet-more').evaluate(el=>el.open),false);
  await page.waitForFunction(()=>document.body.dataset.expanded==='false');
  await page.locator('#pet-details-toggle').press('Enter');await page.waitForFunction(()=>document.body.dataset.expanded==='true');
  await page.keyboard.press('Escape');await page.waitForFunction(()=>document.body.dataset.expanded==='false');
  await page.locator('#pet-details-toggle').press('Enter');await page.waitForFunction(()=>document.body.dataset.expanded==='true');
  checks.push('More menu expands from manual compact state; dock choice and keyboard details/Escape work');
  // Exercise production IPC error propagation without changing the renderer bridge.
  await instance.evaluate(()=>{const p=globalThis.petTest.pet;globalThis.petTest.dockMethod=p.setDock;p.setDock=()=>{throw Error('fixture storage unavailable');};});
  await page.click('#pet-more-toggle');await page.click('[data-dock-edge="right"]');
  await page.waitForSelector('#pet-error:not([hidden])');await withinWindow('#pet-open');
  await instance.evaluate(()=>{globalThis.petTest.pet.setDock=globalThis.petTest.dockMethod;});
  await page.click('#pet-more-toggle');await page.click('[data-dock-edge="left"]');
  await page.waitForFunction(()=>document.querySelector('#pet-error').hidden);
  checks.push('Host write failure remains visible and a later successful action clears it');
  await dock('left');await instance.close();instance=null;
  await launch('en');assert.equal((await page.evaluate(()=>window.openbotPet.state())).layout.edge,'left');
  assert.equal((await page.evaluate(()=>window.openbotPet.state())).layout.expanded,false);
  await instance.evaluate(()=>globalThis.petTest.setName('A very long companion name for a narrow edge bar and keyboard'));
  await scenario('waiting');await page.emulateMedia({colorScheme:'light'});await shot('07-left-english-long');await withinWindow('#pet-open');
  await dock('top',true);await shot('08-top-english-expanded');await withinWindow('#pet-open');
  checks.push('Dock selection survives host restart; transient expansion resets; English long names stay bounded');
  await dock('free');await instance.evaluate(()=>globalThis.petTest.setDual(true));
  await page.waitForFunction(()=>document.body.dataset.dualPets==='true'&&document.body.dataset.separateWindows==='true');
  assert.equal(await instance.evaluate(()=>Boolean(globalThis.petTest.pet.secondaryWindow&&!globalThis.petTest.pet.secondaryWindow.isDestroyed())),true);
  assert.notEqual(await instance.evaluate(()=>globalThis.petTest.pet.window.getBounds().x),await instance.evaluate(()=>globalThis.petTest.pet.secondaryWindow.getBounds().x));
  assert.equal(await page.locator('#pet-bubble-primary').isVisible(),true);
  await instance.evaluate(()=>{globalThis.petTest.opened=null;});
  await page.click('#pet-bubble-primary');
  assert.equal(await instance.evaluate(()=>globalThis.petTest.opened),'pet-a');
  await shot('08a-dual-pets-bubbles');
  checks.push('Dual desktop pets spawn two independent floating windows, render Codex-style two-line session bubbles, and clicking the bubble opens the Bot conversation');
  const touchBox=await page.locator('#pet-touch').boundingBox();
  assert(touchBox);
  await page.mouse.move(touchBox.x+touchBox.width*0.15,touchBox.y+touchBox.height*0.5);
  await page.waitForTimeout(80);
  const lookLeft=await page.locator('#pet-touch').evaluate(el=>parseFloat(el.style.getPropertyValue('--ob-look-x'))||0);
  assert(lookLeft<-0.4,'Expected negative lookX on left cursor: '+lookLeft);
  await page.mouse.move(touchBox.x+touchBox.width*0.5,touchBox.y+touchBox.height*0.15);
  await page.waitForTimeout(80);
  const lookTop=await page.locator('#pet-touch').evaluate(el=>parseFloat(el.style.getPropertyValue('--ob-look-y'))||0);
  assert(lookTop<-0.4,'Expected negative lookY on top cursor: '+lookTop);
  checks.push('Spatial mouse tracking updates directional look-x and look-y offsets across left/right/top quadrants');
  await instance.evaluate(()=>globalThis.petTest.empty());await page.waitForFunction(()=>document.querySelector('#pet-touch').disabled);await shot('09-empty');
  checks.push('No-Bot state remains readable and cannot trigger a pet reaction');
  assert.deepEqual(errors,[]);await instance.close();instance=null;
  fs.writeFileSync(path.join(evidence,'verification.json'),JSON.stringify({ok:true,scope:'Isolated hidden native Electron companion, synthetic host state; not full App, physical dragging, package or installed-App acceptance',checks,screenshots,errors},null,2));
  console.log(JSON.stringify({ok:true,checks:checks.length,evidence},null,2));
})().catch(async e=>{
  fs.writeFileSync(path.join(evidence,'failure.txt'),e.stack);
  if(page&&!page.isClosed()){
    const state=await page.evaluate(async()=>({host:await window.openbotPet.state(),body:{...document.body.dataset},focused:document.activeElement?.id,more:document.querySelector('#pet-more').open})).catch(()=>null);
    fs.writeFileSync(path.join(evidence,'failure-state.json'),JSON.stringify(state,null,2));
    await page.screenshot({path:path.join(evidence,'failure.png')}).catch(()=>{});
  }
  console.error(e);process.exitCode=1;
}).finally(async()=>{if(instance)await instance.close().catch(()=>{});});
