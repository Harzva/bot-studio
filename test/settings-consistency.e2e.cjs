'use strict';
// The actual renderer runs against isolated reads and logged writes. A preview
// must not install a plugin, send a message, scan sessions or persist on hover.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright-core');
const {listOptionalRuntimePacks} = require('../src/optional-runtime-packs');
const {prepare,settle,capture,report,errors,unavailable} = require('./settings-ui-journey.e2e.cjs');
const out=path.resolve(process.env.OPENBOT_UI_EVIDENCE||path.join(__dirname,'..','dist','settings-consistency'));
fs.mkdirSync(out,{recursive:true});
const checks=[],geometry=[],mcpPreview=[],runtimePackAudit=[],settingsNavAudit=[],settingsHeaderAudit=[],directPlanMenuAudit=[];
const pass = label=>{checks.push(label); console.log('PASS',label);};
const inspectWidths=async(page,tag,strict=false)=>{
  await settle(page);
  const layout=await page.evaluate(()=>{
    const settings=document.getElementById('set-mask');
    const painted=node=>node.checkVisibility()&&node.getBoundingClientRect().width>0;
    const hiddenControls=[...settings.querySelectorAll('[hidden]')].filter(painted).map(e=>e.id||e.className);
    const bounds=e=>e.getBoundingClientRect();
    const gap=(a,b)=>{
      const first=document.querySelector(a),second=document.querySelector(b);
      if(!first||!second||!painted(first)||!painted(second))return null;
      const l=bounds(first),r=bounds(second);
      // Measure heading ink instead of its stretched flex box. A full-width
      // title must not disguise a gap to the corresponding button.
      if (first.matches('h2,h3,h4')) {
        const text=document.createRange();text.selectNodeContents(first);
        const ink=text.getBoundingClientRect();
        if (ink.width&&l.bottom>r.top&&l.top<r.bottom) return Math.max(0,Math.round(r.left-ink.right));
      }
      return l.bottom>r.top&&l.top<r.bottom?Math.max(0,Math.round(r.left-l.right)):null;
    };
    const pairs={
     account:gap('.multi-home-plan-auth .multi-home-plan-account','.direct-plan-open'),
     create:gap('.direct-plan-open','.direct-plan-use'),
     home:gap('#multi-codex-home-title','#multi-codex-home-status'),
     platform:gap('#platform-account-settings-title','#open-platform-account-settings'),
     scenario:gap('#bot-as-title','#bot-as-refresh'),
     extension:gap('.desktop-plugins-title-row h3','#desktop-plugin-import-file'),
     plan:gap('#direct-plan-accounts-title','#direct-plan-accounts-root .multi-home-plan-actions > button'),
     model:gap('#set-test','#set-save'),
     policy:gap('#set-perm-apply-all','#set-perm-overrides')
    };
    const clipped=[],framed=[],untitled=[],doubleMarkers=[];
    for(const summary of settings.querySelectorAll('summary')){
      if(!painted(summary)) continue;
      const shown=part=>{
        const css=getComputedStyle(summary,part);
        return css.display!=='none'&&css.content!=='none'&&css.content!=='normal';
      };
      const customMarker=summary.parentElement.matches('.direct-plan-more,.bot-as-item')||shown('::after');
      if(customMarker&&shown('::before'))doubleMarkers.push(summary.id||summary.parentElement.id||summary.parentElement.className);
    }
    for(const c of settings.querySelectorAll('button,summary,select,input,[role="switch"]')){
      if(!painted(c))continue;
      const r=bounds(c);
      if((r.left< -1||r.right>innerWidth+1)&&!c.closest('.settings-tabs'))clipped.push(c.id||c.className);
      if(c.matches('.ob-plugin-choice,.ob-plugin-sample,.ob-mcp-skin-card,[data-direct-plan-action],#set-page-more,#bot-as-refresh,#set-perm-apply-all,#set-test,#set-save,.desktop-plugin-action')){
        const style=getComputedStyle(c);
        if( ['Top','Bottom','Left','Right'].some(side=>parseFloat(style['border'+side+'Width'])>0&&style['border'+side+'Color']!=='rgba(0, 0, 0, 0)') )framed.push(c.id||c.className);
        if(!c.innerText.trim()&&!c.getAttribute('aria-label')&&!c.getAttribute('aria-labelledby'))untitled.push(c.id||c.className);
      }
    }
    const actual=document.querySelector('#set-apps-connect-layout');
    return {width:innerWidth,container:actual.clientWidth,split:actual.dataset.split,hiddenControls,pairs,clipped,framed,untitled,doubleMarkers};
  });
  geometry.push({tag,...layout});
  assert.deepEqual(layout.hiddenControls,[],tag+' hidden controls must never paint');
  assert.deepEqual(layout.clipped,[],tag+' horizontal overflow');
  assert.deepEqual(layout.framed,[],tag+' resting/hover button borders');
  assert.deepEqual(layout.doubleMarkers,[],tag+' duplicate disclosure arrows');
  assert.deepEqual(layout.untitled,[],tag+' controls without a name');
  if(strict){
    // A hidden layout has no width. Its last visible split must survive tab switching.
    if (layout.container > 0) assert.equal(layout.split,String(layout.container>=750));
    for(const [pair,gap] of Object.entries(layout.pairs)){
      if(gap!==null)assert(gap<=130,tag+' unrelated empty area in '+pair+': '+gap+'px');
    }
  }
};
async function checkApps(page){
  const id=s=>page.locator('#'+s);
  const pick=mode=>id('bot-as-'+mode+'-row');
  const active=()=>page.evaluate(()=>document.activeElement.id);
  const trigger=id('set-tab-apps');
  await trigger.click();
  await page.locator('#set-apps-connect-layout[data-split=true]').waitFor();
  await page.locator('#set-apps-plan-slot .direct-plan-open .ob-agent-bot-avatar').waitFor();
  assert.equal(await page.locator('#bot-as-settings .ob-mode-mark').count(),5);
  assert.equal(await page.locator('#bot-as-settings .ob-scenario-client').count(),7);
  assert.equal(await page.locator('#set-apps-accounts #direct-plan-accounts-root').count(),1);
  assert(await id('bot-as-pane').isHidden());
  assert((await id('set-apps-connect-layout').evaluate(el=>el.clientWidth))>=750);
  await inspectWidths(page,'apps-wide',true);
  await capture(page,'apps-wide');
  const more=page.locator('.direct-plan-more > summary');
  await more.press('ArrowDown');
  assert(await page.locator('.direct-plan-menu').isVisible());
  const popup=await page.locator('.direct-plan-menu').evaluate(el=>{
    const r=el.getBoundingClientRect();
    return {visible:el.contains(document.elementFromPoint(r.x+r.width/2,r.y+12)),x:r.x,right:r.right,width:innerWidth};
  });
  assert(popup.visible&&popup.x>=0&&popup.right<=popup.width,'account disclosure must not be clipped or behind another control');
  await capture(page,'account-menu');
  await page.keyboard.press('Escape');
  assert(await more.evaluate(node=>node===document.activeElement));
  pass('Account menu opens above adjacent content and closes with focus restored');
  for(const mode of ['subagent','api','agent-api','mcp','tool']){
    await pick(mode).press('Enter');
    const controls=id('bot-as-for-'+mode);
    await page.locator('#bot-as-pane[data-mode="'+mode+'"] #bot-as-for-'+mode).waitFor();
    assert.equal(await active(),'bot-as-for-'+mode);
    assert(await id('mcp-ui-skin-settings').isHidden());
    assert.equal(await page.locator('.bot-as-item[open]').count(),1);
    assert.equal(await page.locator('#bot-as-pane .bot-as-detail').count(),1);
    assert.equal(await controls.count(),1);
    await capture(page,'connection-'+mode);
    await controls.press('Escape');
    await id('mcp-ui-skin-settings').waitFor();
    assert.equal(await active(),'bot-as-'+mode+'-row');
    assert(await id('set-mask').isVisible());
  }
  pass('All five connection paths open in one adjacent pane, Escape returns to the exact row');
  await pick('api').click(); await id('bot-as-for-api').waitFor();
  await pick('subagent').click();
  await page.locator('#bot-as-pane[data-mode="subagent"] #bot-as-for-subagent').waitFor();
  assert.equal(await page.locator('#bot-as-pane .bot-as-detail').count(),1);
  const selected=id('bot-as-for-subagent');
  await selected.selectOption({index:1});
  const value=await selected.inputValue();
  await selected.focus();
  await page.setViewportSize({width:879,height:738});
  await page.locator('#set-apps-connect-layout[data-split=false] #bot-as-subagent #bot-as-for-subagent').waitFor();
  assert.equal(await selected.inputValue(),value);
  assert.equal(await active(),'bot-as-for-subagent');
  await capture(page,'connection-stack');
  await page.setViewportSize({width:1357,height:746});
  await page.locator('#bot-as-pane #bot-as-for-subagent').waitFor();
  assert.equal(await selected.inputValue(),value);
  assert.equal(await active(),'bot-as-for-subagent');
  await id('bot-as-pane-close').click();
  assert.equal(await active(),'bot-as-subagent-row');
  pass('Pointer switching, disclosure state, focus and selected client survive two resizes');
  await pick('mcp').click();
  await id('bot-as-pane').waitFor();
  await id('set-search').fill('外部智能体展示皮肤');
  await page.locator('.settings-search-result').filter({hasText:'应用连接'}).first().click();
  await id('mcp-ui-skin-settings').waitFor();
  assert(await id('bot-as-pane').isHidden());
  await id('set-tab-general').click();
  await id('btn-open-mcp-skin-gallery').click();
  assert(await id('mcp-ui-skin-settings').isVisible());
  pass('Search and General settings reveal the same active MCP skin controls');
}
async function checkSkin(page){
  const live=page.locator('.ob-mcp-skin-live');
  const radio=key=>page.locator('button[data-mcp-skin="'+key+'"]');
  const asyncState=()=>page.evaluate(()=>({skin:OpenBotMcpSkin.getState().skin,calls:settingsFixture.skinCalls}));
  const onSaved=key=>page.waitForFunction(key=>!OpenBotMcpSkin.getState().busy&&OpenBotMcpSkin.getState().skin===key,key);
  const selection=async key=>{
    const marks=await page.locator('#mcp-ui-skin-grid [data-mcp-skin]').evaluateAll(nodes=>nodes
      .filter(el=>{
        const line=getComputedStyle(el,'::after');
        return line.content!=='none'&&parseFloat(line.height)>=2&&parseFloat(line.width)>0&&
          line.pointerEvents==='none'&&line.backgroundColor!=='rgba(0, 0, 0, 0)';
      }).map(el=>el.dataset.mcpSkin));
    assert.deepEqual(marks,[key]);
  };
  const calls=await asyncState();
  for(const key of ['kimi','rail','terminal','studio']){
    await radio(key).hover();
    assert.equal(await live.getAttribute('data-skin'),key);
    assert.deepEqual(await asyncState(),calls);
    assert.equal(await radio('studio').getAttribute('aria-checked'),'true');
    await selection('studio');
    await capture(page,'skin-hover-'+key);
    await page.mouse.move(0,0);
    assert.equal(await live.getAttribute('data-skin'),'studio');
  }
  assert.equal(await live.locator('.ob-agent-bot-avatar').count(),2);
  pass('Four hover previews restore the committed skin without any writes');
  await radio('studio').press('ArrowRight');
  await onSaved('kimi');
  await selection('kimi');
  assert(await radio('kimi').evaluate(el=>document.activeElement===el&&el.matches(':focus-visible')&&
    (getComputedStyle(el).outlineStyle!=='none'||getComputedStyle(el).boxShadow!=='none')));
  await capture(page,'skin-keyboard-kimi');
  assert.equal(await page.locator('#set-mcp-ui-skin').inputValue(),'kimi');
  assert.equal(await radio('kimi').getAttribute('tabindex'),'0');
  assert.equal(await page.locator('.ob-mcp-skin-card[tabindex="0"]').count(),1);
  await page.evaluate(()=>{settingsFixture.failSkin=true;settingsFixture.holdSkin=true;});
  await radio('rail').click();
  await page.waitForFunction(()=>!!settingsFixture.finishSkin);
  assert(await radio('terminal').isDisabled());
  await capture(page,'skin-saving');
  await page.evaluate(()=>settingsFixture.finishSkin());
  await page.locator('.ob-mcp-skin-status[data-state=error]').waitFor();
  await onSaved('kimi');
  assert.equal(await live.getAttribute('data-skin'),'kimi');
  assert.equal(await radio('kimi').getAttribute('aria-checked'),'true');
  assert.deepEqual((await asyncState()).calls,['kimi','rail']);
  await selection('kimi');
  await capture(page,'skin-error');
  pass('Keyboard save, pending controls, single write, failure rollback and retry notice');
  await page.evaluate(()=>{
    Object.assign(settingsFixture,{failSkin:false,holdSkin:false,holdSkinRead:true});
    window.slowRead=OpenBotMcpSkin.refresh();
  });
  await page.waitForFunction(()=>!!settingsFixture.finishSkinRead);
  await page.evaluate(async()=>{
    settingsFixture.skinUpdate({mcpUiSkin:'terminal'});
    settingsFixture.finishSkinRead();
    await window.slowRead;
    settingsFixture.holdSkinRead=false;
  });
  assert.equal((await asyncState()).skin,'terminal');
  assert.equal(await live.getAttribute('data-skin'),'terminal');
  assert.equal(await page.locator('#set-mcp-ui-skin').inputValue(),'terminal');
  pass('A late read cannot overwrite a preference committed by another window');
}

async function checkMcpPreviewStack(page,tag){
  await page.locator('#set-tab-apps').click();
  const layout=page.locator('#set-apps-connect-layout');
  await layout.waitFor();
  const split=await layout.getAttribute('data-split');
  const live=page.locator('#mcp-ui-skin-settings .ob-mcp-skin-live');
  await live.waitFor();
  assert(await live.isVisible(),tag+' MCP task preview must stay visible');
  await page.locator('#mcp-ui-skin-settings').scrollIntoViewIfNeeded();
  const initialCalls=await page.evaluate(()=>settingsFixture.skinCalls.slice());
  for(const skin of ['studio','kimi','rail','terminal']){
    const option=page.locator('#mcp-ui-skin-grid [data-mcp-skin="'+skin+'"]');
    await option.hover();
    await page.waitForFunction(skin=>document.querySelector('.ob-mcp-skin-live')?.dataset.skin===skin,skin);
    const sample=await live.evaluate(el=>{
      const box=e=>{const r=e.getBoundingClientRect();return{x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height}};
      const rows=[...el.querySelectorAll('.ob-mcp-live-task')].map(task=>{
        const identity=task.querySelector('.ob-agent-bot-identity');
        const name=task.querySelector('.ob-agent-bot-name');
        const state=task.querySelector(':scope > small');
        const progress=task.querySelector('.ob-mcp-live-progress');
        return {task:box(task),identity:box(identity),name:box(name),state:box(state),progress:box(progress),
          identityText:identity.innerText.trim(),nameText:name?.innerText.trim()||identity.innerText.trim(),stateText:state.innerText.trim(),
          identityVisible:identity.checkVisibility(),stateVisible:state.checkVisibility(),nameFits:!name||name.scrollWidth<=name.clientWidth+1,
          stateFits:state.scrollWidth<=state.clientWidth+1};
      });
      return {box:box(el),header:el.querySelector('.ob-mcp-live-head strong').innerText,
        width:el.clientWidth,rows,theme:getComputedStyle(el).colorScheme};
    });
    assert.equal(sample.rows.length,2,tag+' exactly two preview tasks');
    for(const row of sample.rows){
      assert(row.nameText.length>0&&row.stateText.length>0,tag+' task identity and status must both be present');
      assert(row.identityVisible&&row.stateVisible,tag+' identity/status must be visible');
      assert(row.task.width>0&&row.nameFits&&row.stateFits,tag+' identity/status must fit the task row');
      assert(row.task.x>=0&&row.task.right<=page.viewportSize().width+1,tag+' task must remain in viewport');
      const overlap=Math.max(0,Math.min(row.identity.bottom,row.state.bottom)-Math.max(row.identity.y,row.state.y));
      const sameLine=overlap>=Math.min(row.identity.height,row.state.height)*0.6;
      if(sameLine){
        const gap=row.state.x>=row.identity.right?row.state.x-row.identity.right:row.identity.x-row.state.right;
        assert(gap>=4,tag+' identity and status must not touch');
      }else assert(row.identity.bottom<=row.state.y+1,tag+' stacked status must follow its identity');
    }
    assert.deepEqual(await page.evaluate(()=>settingsFixture.skinCalls),initialCalls,tag+' hover preview must not persist');
    const record={tag,viewport:page.viewportSize(),split,skin,...sample};
    mcpPreview.push(record);
    await capture(page,'mcp-preview-'+tag+'-'+skin);
    await page.mouse.move(0,0);
  }
  pass(tag+' MCP task preview identities/status stay readable in all four client styles');
}

async function checkSettingsHeader(page,tag){
  await page.locator('#set-tab-plugins').click();
  const more=page.locator('#set-page-more');
  await more.waitFor({state:'visible'});
  await settle(page);
  const layout=await page.evaluate(()=>{
    const rect=node=>{const r=node.getBoundingClientRect();return{x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height}};
    const head=document.querySelector('.settings-page-head');
    const title=head.querySelector('h2');
    const options=head.querySelector('.settings-page-options');
    const detail=document.querySelector('#set-display-detail');
    const more=document.querySelector('#set-page-more');
    const titleBox=rect(title),optionsBox=rect(options),headBox=rect(head),detailBox=rect(detail),moreBox=rect(more);
    const range=document.createRange();range.selectNodeContents(title);
    const lines=[...range.getClientRects()].map(r=>({x:r.x,right:r.right,y:r.y,bottom:r.bottom}));
    return {viewport:innerWidth,head:headBox,title:titleBox,titleText:title.innerText,lines,options:optionsBox,
      detail:detailBox,more:moreBox,titleFits:title.scrollWidth<=title.clientWidth+1,
      headFits:headBox.x>=0&&headBox.right<=innerWidth+1,
      controlsFit:[detailBox,moreBox].every(box=>box.x>=0&&box.right<=innerWidth+1),
      titleOptionsOverlap:titleBox.x<optionsBox.right-1&&optionsBox.x<titleBox.right-1&&titleBox.y<optionsBox.bottom-1&&optionsBox.y<titleBox.bottom-1,
      detailMoreOverlap:detailBox.x<moreBox.right-1&&moreBox.x<detailBox.right-1&&detailBox.y<moreBox.bottom-1&&moreBox.y<detailBox.bottom-1,
      overflowNodes:[...document.querySelectorAll('#set-mask .settings-main *')].filter(el=>el.clientWidth>0&&el.scrollWidth>el.clientWidth+1)
        .slice(0,16).map(el=>({id:el.id,cls:typeof el.className==='string'?el.className:'',scroll:el.scrollWidth,client:el.clientWidth,
          x:Math.round(el.getBoundingClientRect().x),right:Math.round(el.getBoundingClientRect().right)}))};
  });
  assert(layout.headFits,tag+' settings header must stay within the viewport');
  assert(layout.controlsFit,tag+' settings header actions must stay within the viewport');
  assert(layout.titleFits,tag+' translated page title must wrap without horizontal clipping');
  assert(!layout.titleOptionsOverlap,tag+' page title may not collide with header actions');
  assert(!layout.detailMoreOverlap,tag+' display mode and More actions may not overlap');
  await more.hover();
  const hover=await more.evaluate(el=>({background:getComputedStyle(el).backgroundColor,
    border:getComputedStyle(el).borderTopWidth,visible:el.checkVisibility()}));
  assert(hover.visible&&hover.border==='0px'&&hover.background!=='rgba(0, 0, 0, 0)',tag+' More hover must be visible without a border');
  await capture(page,'settings-header-'+tag+'-hover');
  await page.locator('#set-display-detail').focus();
  await page.keyboard.press('Tab');
  const focus=await more.evaluate(el=>({active:document.activeElement===el,focusVisible:el.matches(':focus-visible'),
    outline:getComputedStyle(el).outlineStyle,outlineWidth:getComputedStyle(el).outlineWidth,
    rect:(()=>{const r=el.getBoundingClientRect();return{x:r.x,right:r.right}})()}));
  assert(focus.active&&focus.focusVisible&&(focus.outline!=='none'||focus.outlineWidth!=='0px'),tag+' More keyboard focus must remain visible');
  assert(focus.rect.x>=0&&focus.rect.right<=page.viewportSize().width+1,tag+' focused More action must stay in viewport');
  await capture(page,'settings-header-'+tag+'-keyboard');
  settingsHeaderAudit.push({tag,...layout,hover,focus});
  pass(tag+' settings title/actions fit; hover and keyboard focus remain visible');
}

async function checkSettingsNavigation(page,tag){
  const english=tag.includes('-en-');
  const expected=english?['General','API connection','App connections','Plugins & components','Channels & devices','Data and sync']
    :['常规','模型接入','应用连接','插件与组件','消息与设备','数据与同步'];
  const ids=['set-tab-general','set-tab-model','set-tab-apps','set-tab-plugins','set-tab-channels','set-tab-data'];
  const nav=page.locator('.settings-tabs');
  const tabs=page.locator('.settings-tabs [data-settings-tab]');
  await nav.waitFor({state:'visible'});
  assert.equal(await tabs.count(),6,tag+' all six settings destinations remain available');
  for(let index=0;index<expected.length;index++){
    const tab=page.getByRole('tab',{name:expected[index],exact:true});
    assert.equal(await tab.count(),1,tag+' full accessible name for '+expected[index]);
    await tab.click();
    assert.equal(await page.locator('#'+ids[index]).getAttribute('aria-selected'),'true',tag+' route '+expected[index]+' is selectable');
  }
  const geometry=await nav.evaluate(el=>{
    const rect=node=>{const r=node.getBoundingClientRect();return{x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height}};
    return [...el.querySelectorAll('[data-settings-tab]')].map(tab=>{
      const label=tab.querySelector(':scope > span:not([data-settings-icon])');
      const r=rect(tab),l=rect(label);
      return {id:tab.id,label:label.innerText.trim(),selected:tab.getAttribute('aria-selected')==='true',tab:r,labelRect:l,
        labelFits:label.scrollWidth<=label.clientWidth+1&&label.scrollHeight<=label.clientHeight+1,
        focusName:tab.getAttribute('aria-label')||tab.innerText.trim()};
    });
  });
  assert.equal(geometry.length,6,tag+' all six route rows have measured geometry');
  for(const row of geometry){
    assert(row.label&&row.labelFits,tag+' route label remains fully visible: '+row.id);
    assert(row.tab.x>=0&&row.tab.right<=page.viewportSize().width+1,tag+' route row remains within the viewport: '+row.id);
    assert(row.tab.height>=(page.viewportSize().width<=680?44:34),tag+' route row meets its touch or desktop target: '+row.id);
  }
  for(let first=0;first<geometry.length;first++)for(let second=first+1;second<geometry.length;second++){
    const a=geometry[first].tab,b=geometry[second].tab;
    assert(a.right<=b.x+1||b.right<=a.x+1||a.bottom<=b.y+1||b.bottom<=a.y+1,
      tag+' settings route rows may not overlap: '+geometry[first].id+'/'+geometry[second].id);
  }
  const general=page.locator('#set-tab-general');
  await general.hover();
  const hover=await general.evaluate(el=>({visible:el.checkVisibility(),background:getComputedStyle(el).backgroundColor,
    border:getComputedStyle(el).borderTopWidth}));
  assert(hover.visible&&hover.border==='0px'&&hover.background!=='rgba(0, 0, 0, 0)',tag+' route hover is visible without a border');
  await capture(page,'settings-nav-'+tag+'-hover');
  await general.focus();
  await page.keyboard.press('ArrowRight');
  const keyboard=await page.locator('#set-tab-model').evaluate(el=>({active:document.activeElement===el,
    selected:el.getAttribute('aria-selected')==='true',focusVisible:el.matches(':focus-visible'),
    outline:getComputedStyle(el).outlineStyle,outlineWidth:getComputedStyle(el).outlineWidth}));
  assert(keyboard.active&&keyboard.selected&&keyboard.focusVisible&&
    (keyboard.outline!=='none'||keyboard.outlineWidth!=='0px'),tag+' arrow-key route navigation and focus remain visible');
  await capture(page,'settings-nav-'+tag+'-keyboard');
  settingsNavAudit.push({tag,expected,geometry,hover,keyboard});
  pass(tag+' all six settings routes are readable, selectable, touch-sized and keyboard reachable');
  await page.locator('#set-tab-plugins').click();
}

async function checkDirectPlanMenu(page,tag){
  await page.locator('#set-tab-model').click();
  const more=page.locator('#direct-plan-accounts-root .multi-home-plan-auth .direct-plan-more').first();
  await more.waitFor({state:'visible'});
  const trigger=more.locator(':scope > summary');
  const menu=more.locator(':scope > .direct-plan-menu');
  const expected=tag.includes('-en-')?['Manage usage','Sign out']:['管理用量','退出账号'];
  const closed=await menu.evaluate(el=>({visible:el.checkVisibility(),display:getComputedStyle(el).display,
    rect:(()=>{const r=el.getBoundingClientRect();return{x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height}})(),
    buttons:[...el.querySelectorAll('button')].map(button=>({visible:button.checkVisibility(),tabIndex:button.tabIndex}))}));
  assert(!(await more.getAttribute('open')),'closed account menu must not be marked open');
  assert(!closed.visible&&closed.display==='none'&&closed.rect.width===0&&closed.rect.height===0,
    tag+' closed account actions must not paint or create offscreen layout boxes');
  assert(closed.buttons.every(button=>!button.visible),tag+' closed account actions must not be painted');
  await trigger.focus();
  await page.keyboard.press('Tab');
  const nextFocus=await page.evaluate(()=>({active:document.activeElement?.innerText?.trim()||'',
    inClosedPlanMenu:!!document.activeElement?.closest('.direct-plan-more:not([open]) .direct-plan-menu')}));
  assert(!nextFocus.inClosedPlanMenu,tag+' Tab must skip closed account actions');
  await trigger.click();
  await page.waitForFunction(()=>document.querySelector('#direct-plan-accounts-root .multi-home-plan-auth .direct-plan-more')?.open===true);
  await menu.waitFor({state:'visible'});
  assert.equal(await menu.locator('button').count(),2,tag+' account menu exposes both expected actions');
  const opened=await menu.evaluate(el=>{
    const rect=node=>{const r=node.getBoundingClientRect();return{x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height}};
    const box=rect(el),buttons=[...el.querySelectorAll('button')].map(button=>{
      const b=rect(button),x=b.x+b.width/2,y=b.y+b.height/2,hit=document.elementFromPoint(x,y);
      return {name:button.innerText.trim(),rect:b,visible:button.checkVisibility(),tabIndex:button.tabIndex,
        pointerHits:!!hit&&(hit===button||button.contains(hit)),focusable:button.matches(':enabled')};
    });
    return {rect:box,visible:el.checkVisibility(),buttons};
  });
  assert(opened.visible&&opened.rect.x>=0&&opened.rect.right<=page.viewportSize().width+1,
    tag+' open account popover must fit the viewport');
  assert.equal(opened.buttons.length,2,tag+' open menu has two action targets');
  for(let index=0;index<opened.buttons.length;index++){
    const button=opened.buttons[index];
    assert.equal(button.name,expected[index],tag+' menu action label '+index);
    assert(button.visible&&button.pointerHits&&button.focusable,tag+' menu action must be painted and hit-testable: '+button.name);
    assert(button.rect.x>=0&&button.rect.right<=page.viewportSize().width+1,tag+' menu action must stay within viewport: '+button.name);
    if(page.viewportSize().width<=600)assert(button.rect.height>=44,tag+' menu action must meet touch target size: '+button.name);
  }
  const firstAction=menu.locator('button').first();
  await firstAction.hover();
  const hover=await firstAction.evaluate(el=>({background:getComputedStyle(el).backgroundColor,border:getComputedStyle(el).borderTopWidth}));
  assert(hover.border==='0px'&&hover.background!=='rgba(0, 0, 0, 0)',tag+' account action hover is visible without borders');
  if(page.viewportSize().width<=420){
    await page.screenshot({path:path.join(out,'direct-plan-menu-hover-'+tag+'.png'),animations:'disabled',caret:'hide'});
  }
  await trigger.focus();
  await page.keyboard.press('ArrowDown');
  const actionFocus=await menu.locator('button').first().evaluate(el=>({active:document.activeElement===el,
    visible:el.matches(':focus-visible'),outline:getComputedStyle(el).outlineStyle,
    outlineWidth:getComputedStyle(el).outlineWidth}));
  assert(actionFocus.active&&actionFocus.visible&&(actionFocus.outline!=='none'||actionFocus.outlineWidth!=='0px'),
    tag+' keyboard can enter and see account menu actions');
  if(page.viewportSize().width<=420){
    await page.screenshot({path:path.join(out,'direct-plan-menu-open-'+tag+'.png'),animations:'disabled',caret:'hide'});
  }
  await page.keyboard.press('Escape');
  assert(!(await more.getAttribute('open')),tag+' Escape closes the account menu');
  assert(await trigger.evaluate(el=>el===document.activeElement),tag+' closing restores focus to the same summary');
  assert(!(await menu.evaluate(el=>el.checkVisibility())),tag+' closed menu content is not painted');
  const audit={tag,closed,nextFocus,opened,hover,actionFocus,closedAfterEscape:true,focusRestored:true};
  directPlanMenuAudit.push(audit);
  pass(tag+' account actions stay hidden when closed and fit/hit-test/restore focus when open');
  await page.locator('#set-tab-plugins').click();
  return audit;
}

async function checkOptionalPackRows(page,tag,keyboardCheck=false){
  await page.locator('#set-tab-plugins').click();
  const root=page.locator('#desktop-plugins-root');
  await root.waitFor();
  await page.waitForFunction(()=>{
    const refresh=document.querySelector('#desktop-plugins-root .desktop-plugins-refresh');
    return !!refresh&&!refresh.disabled;
  });
  await checkSettingsNavigation(page,tag);
  await checkSettingsHeader(page,tag);
  const fixturePacks=listOptionalRuntimePacks().map(pack=>({
    packId:pack.id,name:pack.name,description:pack.description,version:pack.version,
    estimatedSavingsBytes:pack.estimatedSavingsBytes,downloadAvailable:true,
    installed:false,verified:false,bundled:false,state:'not-installed'
  }));
  await page.evaluate(packs=>{
    const audit=window.__runtimePackFixture={statusCalls:0};
    Object.assign(window.grokbot,{
      optionalPacksStatus:async()=>{audit.statusCalls++;return {ok:true,packs};},
      optionalPacksInstall:async()=>({ok:false,message:'Visual fixture actions are disabled.'}),
      optionalPacksUninstall:async()=>({ok:false,message:'Visual fixture actions are disabled.'}),
      optionalPacksCancel:async()=>({ok:false,message:'Visual fixture actions are disabled.'})
    });
    return window.OpenBotDesktopPlugins.readList();
  },fixturePacks);
  await page.waitForFunction(()=>window.__runtimePackFixture?.statusCalls>0);
  await page.waitForFunction(()=>document.querySelectorAll('.desktop-optional-packs .desktop-optional-pack-row').length===4);
  const packs=page.locator('.desktop-optional-packs');
  await packs.locator('.desktop-optional-pack-row').nth(3).waitFor();
  await packs.scrollIntoViewIfNeeded();
  await settle(page);
  const geometry=await packs.evaluate(el=>{
    const rect=node=>{const r=node.getBoundingClientRect();return{x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height}};
    return [...el.querySelectorAll('.desktop-optional-pack-row')].map(row=>{
      const title=row.querySelector('.desktop-plugin-row-top>strong');
      const state=row.querySelector('.desktop-plugin-state');
      const meta=row.querySelector('.desktop-plugin-meta');
      const description=row.querySelector('.desktop-plugin-description:not([data-state="error"])');
      const error=row.querySelector('.desktop-plugin-description[data-state="error"]');
      const actions=row.querySelector('.desktop-plugin-actions');
      const button=actions?.querySelector('button');
      const fit=node=>!node||node.scrollWidth<=node.clientWidth+1;
      return {packId:row.dataset.packId,row:rect(row),title:rect(title),titleText:title.innerText,
        state:rect(state),stateText:state.innerText,meta:rect(meta),description:rect(description),error:error?rect(error):null,
        actions:rect(actions),button:rect(button),buttonText:button?.innerText,
        stateFits:fit(state),metaFits:fit(meta),descriptionFits:fit(description)};
    });
  });
  assert.equal(geometry.length,4,tag+' exactly four synthetic optional pack rows');
  for(const row of geometry){
    assert(row.titleText&&row.stateText&&row.description&&row.button,tag+' title/status/description/action must stay visible for '+row.packId);
    assert(row.row.width>0&&row.title.width>0&&row.state.width>0&&row.button.width>0,tag+' row geometry must be nonzero for '+row.packId);
    assert(row.title.right+4<=row.state.x||row.state.right+4<=row.title.x,tag+' title/status may not collide for '+row.packId);
    assert(row.state.bottom<=row.button.y+1,tag+' status should sit directly above its action for '+row.packId);
    assert(Math.abs(row.state.right-row.button.right)<=3,tag+' state and action should share an edge for '+row.packId);
    if(row.description.y<row.actions.bottom&&row.actions.y<row.description.bottom){
      assert(row.description.right+4<=row.actions.x||row.actions.right+4<=row.description.x,
        tag+' package description must stay clear of its action for '+row.packId);
    }
    assert(row.stateFits&&row.metaFits&&row.descriptionFits,tag+' long copy must wrap without clipping for '+row.packId);
    assert(row.row.x>=0&&row.row.right<=page.viewportSize().width+1,tag+' row must stay in viewport for '+row.packId);
    assert.equal(row.buttonText,tag.includes('zh-CN')?'安装扩展包':'Install pack');
  }
  if(tag.includes('420')){
    const minHeight=Math.min(...geometry.map(row=>row.button.height));
    assert(minHeight>=44,tag+' touch target height must be at least 44px');
  }
  const beforeCalls=await page.evaluate(()=>settingsFixture.pluginCalls.slice());
  await capture(page,'optional-packs-'+tag);
  if(keyboardCheck){
    await page.locator('#desktop-plugin-tab-discover').focus();
    let reached=false;
    for(let index=0;index<120;index++){
      await page.keyboard.press('Tab');
      if(await page.locator('.desktop-optional-pack-row button').first().evaluate(el=>el===document.activeElement)){reached=true;break;}
    }
    assert(reached,tag+' Tab order must reach the first optional-pack action');
    const focus=await page.locator('.desktop-optional-pack-row button').first().evaluate(el=>{
      const s=getComputedStyle(el),r=el.getBoundingClientRect();
      return {visible:el.checkVisibility(),focusVisible:el.matches(':focus-visible'),outline:s.outlineStyle,
        outlineWidth:s.outlineWidth,x:r.x,y:r.y,right:r.right,bottom:r.bottom};
    });
    assert(focus.visible&&focus.focusVisible&&(focus.outline!=='none'||focus.outlineWidth!=='0px'),tag+' keyboard focus must be visible');
    await capture(page,'optional-packs-'+tag+'-keyboard');
  }
  assert.deepEqual(await page.evaluate(()=>settingsFixture.pluginCalls),beforeCalls,tag+' visual test must not install or mutate packs');
  runtimePackAudit.push({tag,optionalPacks:geometry,keyboardCheck});
  pass(tag+' optional runtime pack state/action rows stay grouped and readable');
}

async function checkPlugins(page){
 const id=key=>page.locator('#'+key);
 await id('set-tab-plugins').click();
 const manager=id('desktop-plugins-root');
 const preview=id('desktop-plugin-preview');
 const search=id('desktop-plugin-search');
 const discover=id('desktop-plugin-tab-discover');
 const installed=id('desktop-plugin-tab-installed');
 await preview.waitFor();
 assert.equal(await discover.getAttribute('aria-selected'),'true');
 assert.equal(await manager.locator('.ob-plugin-choice').count(),12);
 assert.equal(await installed.locator('.ob-plugin-count').innerText(),'4');
 await inspectWidths(page,'plugins',true);
 await capture(page,'plugins-ready');
 const ids=await page.evaluate(()=>settingsFixture.plugins.map(p=>p.id));
 assert.equal(new Set(ids).size,16);
 const choose=key=>manager.locator('[data-show-plugin="'+key+'"]');
 await choose('obsidian').click();
 assert.equal(await preview.getAttribute('data-plugin-id'),'obsidian');
 await preview.locator('.ob-plugin-sample').press('Enter');
 await capture(page,'plugins-obsidian');
 const stateBefore=await page.evaluate(()=>settingsFixture.pluginCalls.slice());
 await search.fill('笔记库');
 await preview.waitFor();
 assert.equal(await preview.getAttribute('data-plugin-id'),'obsidian');
 await search.fill('not a plugin');
 assert(await manager.locator('.desktop-plugins-empty').isVisible());
 await search.press('Escape');
 assert.equal(await search.inputValue(),'');
 assert(await id('set-mask').isVisible());
 await discover.press('ArrowRight');
 assert.equal(await installed.getAttribute('aria-selected'),'true');
 assert.equal(await manager.locator('#desktop-plugin-list-installed > .desktop-plugin-row').count(),4);
 assert.equal(await manager.locator('[data-show-plugin]').count(),0);
 assert.equal(await page.evaluate(()=>document.activeElement.id),'desktop-plugin-tab-installed');
 await capture(page,'plugins-installed');
 await search.fill('superterminal');
 assert.equal(await manager.locator('#desktop-plugin-list-installed > .desktop-plugin-row').count(),1);
 await installed.press('Home');
 assert.equal(await search.inputValue(),'');
 assert.deepEqual(await page.evaluate(()=>settingsFixture.pluginCalls),stateBefore);
 pass('Market name and purpose search, clear, keyboard tab switching and live counts');
 // Only the catalog changes. The preview code may not invent an installable ID.
 await page.evaluate(async()=>{
  for(const p of settingsFixture.plugins)Object.assign(p,{installed:false,enabled:false,state:'not-installed',version:null});
  await OpenBotDesktopPlugins.readList();
 });
 for(const key of ids){
  await choose(key).press('Enter');
  assert.equal(await preview.getAttribute('data-plugin-id'),key);
  const sample=preview.locator('button.ob-plugin-sample');
  assert(await sample.isVisible(),key+' has a preview');
  assert.equal(await manager.locator('.ob-plugin-choice[aria-pressed=true]').count(),1);
  assert.equal(await choose(key).getAttribute('aria-pressed'),'true');
  assert.equal(await preview.locator('[data-desktop-plugin-operation=install]').getAttribute('data-plugin-id'),key);
  const before=await sample.innerText();
  await sample.press('Space');
  assert.equal(await sample.getAttribute('data-step'),'1');
  assert.notEqual(await sample.innerText(),before);
  const mark=preview.locator('.ob-plugin-story .ob-plugin-mark');
  assert.equal(await mark.locator('img,svg').count(),1);
  if(['team-planner','botbar','virtual-office'].includes(key)) assert.equal(await sample.locator('.ob-agent-bot-avatar').count(),3);
  await preview.evaluate(e=>e.scrollIntoView({block:'start'}));
  await capture(page,'plugin-'+key);
 }
 assert.deepEqual(await page.evaluate(()=>settingsFixture.pluginCalls.filter(action=>!['list','refresh'].includes(action))),[]);
 pass('All 16 plugin scenarios have two renderable steps and stay isolated from installation and host actions');
 await page.evaluate(async()=>{
  settingsFixture.plugins[0].changing=true;
  settingsFixture.plugins[0].state='downloading';
  settingsFixture.plugins.push({id:'sample-other',name:'Example <strong>text</strong>',availableVersion:'0.1.0',installed:false,enabled:false});
  await OpenBotDesktopPlugins.readList();
 });
 await search.fill('sample-other');
 const cancel=manager.locator('[data-desktop-plugin-operation="cancel-download"]');
 assert(await cancel.isVisible());
 assert.equal(await preview.locator('h4').innerText(),'Example <strong>text</strong>');
 assert.equal(await preview.locator('h4 strong,.ob-plugin-sample').count(),0);
 await capture(page,'plugin-cancel');
 pass('An active download remains cancellable while filtering and unknown entries receive no invented showcase');
}
async function checkMigration(page){
 const id=s=>page.locator('#'+s);
 const phase=async name=>page.locator('#mem-migrate-root[data-phase="'+name+'"]').waitFor();
 await id('set-tab-data').click();
 await phase('idle');
 const scan=id('mem-migrate-scan');
 assert.equal(await page.evaluate(()=>settingsFixture.scanReads||0),0);
 assert(!await id('mem-migrate-source').isVisible());
 assert(!await id('mem-migrate-apply').isVisible());
 await page.evaluate(()=>settingsFixture.scanMode='hold');
 await scan.press('Enter');
 await phase('scanning');
 assert(await scan.isDisabled());
 await capture(page,'scan-running');
 await page.evaluate(()=>settingsFixture.finishScan());
 await page.locator('#mem-migrate-root[data-phase=ready][data-busy=false] .mem-session input').first().check();
 await id('mem-migrate-mode').selectOption('existing');
 await id('mem-migrate-existing').selectOption('ui_bot');
 assert(await page.locator('#mem-migrate-bot-mark .ob-agent-bot-avatar').isVisible());
 assert(await page.locator('#mem-migrate-source-mark [data-brand=codex]').isVisible());
 assert(await id('mem-migrate-apply').isEnabled());
 await capture(page,'scan-selected');
 await page.evaluate(()=>settingsFixture.scanMode='fail');
 await scan.click();
 await phase('error');
 assert(await id('mem-migrate-status').isVisible());
 assert(await id('mem-migrate-apply').isDisabled() && !await id('mem-migrate-apply').isVisible());
 assert.equal(await page.locator('.mem-session').count(),0);
 await capture(page,'scan-failed');
 await page.evaluate(()=>settingsFixture.scanMode='empty');
 await scan.press('Space');
 await phase('empty');
 assert(await scan.isEnabled());
 assert(!await id('mem-migrate-source').isVisible());
 assert(!await id('mem-migrate-magpie').isVisible());
 await capture(page,'scan-empty');
 await page.evaluate(()=>settingsFixture.scanMode='normal');
 await scan.click();await phase('ready');
 await page.locator('.mem-session').first().waitFor();
 assert.equal(await page.locator('.mem-session input:checked').count(),0);
 assert.equal(await page.evaluate(()=>settingsFixture.scanReads),4);
 pass('Migration scans only on demand and drops stale source, avatar, selection and actions on failures');
}
async function pressure(page,tag){
 await page.locator('#set-tab-apps').click();
 await page.locator('#set-apps-plan-slot .direct-plan-open').waitFor();
 const initial=await page.locator('.direct-plan-open').innerText();
 await page.evaluate(()=>{
   const row=document.querySelector('#set-apps-plan-slot .multi-home-plan-auth');
   row.querySelector('h4').textContent='Design Research 产品设计与运营联络团队 · VeryLongLocalAccountWithoutSpacesInDisplayName@demo.invalid';
   row.querySelector('.ob-agent-bot-name').textContent='设计研究与知识管理工作区助手 · A long bot name';
 });
 await inspectWidths(page,tag+'-long-account',true);
 assert(await page.locator('.direct-plan-open .ob-agent-bot-name').first().evaluate(node=>
   node.scrollWidth<=node.clientWidth+1&&node.scrollHeight<=node.clientHeight+1&&getComputedStyle(node).textOverflow!=='ellipsis'
 ),'long linked Bot identity must remain readable');
 await capture(page,tag+'-long-account');
 assert(initial.length>0);
 await page.locator('#bot-as-api-row').press('Enter');
 await page.locator('#bot-as-for-api').waitFor();
 await page.locator('#bot-as-for-api').evaluate(control=>control.scrollIntoView({block:'center'}));
 await inspectWidths(page,tag+'-connection',true);
 await capture(page,tag+'-connection');
 await page.locator('#bot-as-api-row').press('Escape');
 for(const area of ['general','model','plugins','channels','data']){
   await page.locator('#set-tab-'+area).click();
   await inspectWidths(page,tag+'-'+area,true);
   await capture(page,tag+'-'+area);
 }
}
(async()=>{
const browser=await chromium.launch({headless:true,executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',args:['--disable-background-networking']});
try{
 const groups=(process.env.CHECK_ONLY||'apps,skin,plugins,memory,narrow,en,zoom').split(',');
 for(const [tag,width,height,c,u,z] of [['desktop',1357,746,'light','zh-CN',1],['narrow',390,844,'dark','zh-CN',1],['en',580,789,'dark','en',1],['zoom',1290,875,'light','en',1.35]]){
   if(tag!=='desktop'&&!groups.includes(tag))continue;
   if(tag==='desktop'&&!groups.some(g=>['apps','skin','plugins','memory'].includes(g)))continue;
   const page=await browser.newPage({viewport:{width,height},colorScheme:c,locale:u,hasTouch:width<600,reducedMotion:'reduce',serviceWorkers:'block'});
   page.setDefaultTimeout(12000);
   try{
     await prepare(page,{language:u,plan:false,connected:true});
     if(z!==1)await page.evaluate(z=>document.documentElement.style.zoom=z,z);
     if(tag==='desktop'){
       if(groups.includes('apps'))await checkApps(page);
       if(groups.includes('skin')){await page.locator('#set-tab-apps').click();await checkSkin(page);}
       if(groups.includes('plugins'))await checkPlugins(page);
       if(groups.includes('memory'))await checkMigration(page);
     }else await pressure(page,tag);
   }catch(e){await capture(page,'failure-'+tag).catch(()=>{});throw e;}
   finally{await page.close();}
 }
 if(groups.includes('mcp-preview')){
   for(const [width,height] of [[420,844],[980,760],[1440,900]]){
     for(const language of ['zh-CN','en']){
       for(const colorScheme of ['light','dark']){
         const tag='mcp-'+width+'-'+language+'-'+colorScheme;
         const page=await browser.newPage({viewport:{width,height},colorScheme,locale:language,
           hasTouch:width<=600,reducedMotion:'reduce',serviceWorkers:'block'});
         page.setDefaultTimeout(12000);
         try{
           await prepare(page,{language,plan:false,connected:true});
           await checkMcpPreviewStack(page,tag);
         }catch(e){await capture(page,'failure-'+tag).catch(()=>{});throw e;}
         finally{await page.close();}
       }
     }
   }
 }
 if(groups.includes('optional-packs')){
   const layouts=[
     ...[980,1440].flatMap(width=>['en','zh-CN'].flatMap(language=>['light','dark'].map(colorScheme=>({width,height:width===980?760:900,language,colorScheme,touch:false})))),
     ...['en','zh-CN'].flatMap(language=>['light','dark'].map(colorScheme=>({width:420,height:844,language,colorScheme,touch:true})))
   ];
   for(const layout of layouts){
     const {width,height,language,colorScheme,touch}=layout;
     const tag='optional-'+width+'-'+language+'-'+colorScheme;
     const page=await browser.newPage({viewport:{width,height},colorScheme,locale:language,
       hasTouch:touch,reducedMotion:'reduce',serviceWorkers:'block'});
     page.setDefaultTimeout(12000);
     const keyboardCheck=width===420&&language==='zh-CN'&&colorScheme==='dark'||
       width===980&&language==='zh-CN'&&colorScheme==='light'||
       width===1440&&language==='en'&&colorScheme==='dark';
     try{
       await prepare(page,{language,plan:false,connected:true});
       await checkOptionalPackRows(page,tag,keyboardCheck);
     }catch(e){await capture(page,'failure-'+tag).catch(()=>{});throw e;}
     finally{await page.close();}
   }
 }
 if(groups.includes('settings-header')){
   const layouts=[
     {width:320,height:780,language:'en',colorScheme:'light',touch:true},
     {width:360,height:780,language:'en',colorScheme:'dark',touch:true},
     {width:420,height:844,language:'en',colorScheme:'light',touch:true},
     {width:420,height:844,language:'zh-CN',colorScheme:'dark',touch:true},
     {width:448,height:844,language:'en',colorScheme:'dark',touch:true},
     {width:520,height:844,language:'zh-CN',colorScheme:'light',touch:true},
     {width:540,height:844,language:'en',colorScheme:'dark',touch:true},
     {width:541,height:844,language:'en',colorScheme:'light',touch:true},
     {width:600,height:844,language:'zh-CN',colorScheme:'dark',touch:false},
     {width:760,height:844,language:'en',colorScheme:'light',touch:false},
     {width:980,height:760,language:'zh-CN',colorScheme:'dark',touch:false},
     {width:1440,height:900,language:'en',colorScheme:'light',touch:false}
   ];
   const selectedWidths=process.env.SETTINGS_HEADER_WIDTHS?.split(',').map(value=>Number(value)).filter(Number.isFinite);
   for(const layout of selectedWidths?.length?layouts.filter(item=>selectedWidths.includes(item.width)):layouts){
     const {width,height,language,colorScheme,touch}=layout;
     const tag='header-'+width+'-'+language+'-'+colorScheme;
     const page=await browser.newPage({viewport:{width,height},colorScheme,locale:language,
       hasTouch:touch,reducedMotion:'reduce',serviceWorkers:'block'});
     page.setDefaultTimeout(12000);
     try{
       await prepare(page,{language,plan:false,connected:true});
       await checkSettingsNavigation(page,tag);
       if([320,360,420,980,1440].includes(width))await checkDirectPlanMenu(page,tag);
       await checkSettingsHeader(page,tag);
     }catch(e){await capture(page,'failure-'+tag).catch(()=>{});throw e;}
     finally{await page.close();}
   }
 }
 assert.deepEqual(errors,[]);
 assert.deepEqual(unavailable,[]);
 for(const m of report){assert.equal(m.overflow,0,m.name+' overflow');assert.deepEqual(m.outliers,[],m.name+' outliers');}
 pass('No renderer exceptions, unexpected network requests, overflows or offscreen controls');
}finally{
 fs.writeFileSync(path.join(out,'checks.json'),JSON.stringify({checks,geometry,mcpPreview,runtimePackAudit,settingsNavAudit,settingsHeaderAudit,directPlanMenuAudit,knownIssues:[],errors,unavailable,report},null,2));
 await browser.close();
}
})().catch(err=>{console.error(err);process.exitCode=1;});
