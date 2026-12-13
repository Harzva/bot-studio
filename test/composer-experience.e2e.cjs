'use strict';
// Full renderer, synthetic bridge, network denied; never launches Electron or a model.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {chromium}=require('playwright-core');
const {seed,denyRendererNetwork}=require('./settings-renderer-fixture.cjs');
const {more}=require('./ui-helpers');
const root=process.env.OPENBOT_UI_ROOT||path.resolve(__dirname,'..');
const out=process.env.OPENBOT_COMPOSER_EVIDENCE;
assert(out,'Set OPENBOT_COMPOSER_EVIDENCE to an owned output directory');fs.mkdirSync(out,{recursive:true});
const before=process.env.OPENBOT_COMPOSER_BEFORE==='1',checks=[],errors=[],requests=[],editingEvidence=[];
const sourceSHA=crypto.createHash('sha256').update(fs.readFileSync(path.join(root,'renderer/openbot-chat-layout.js'))).digest('hex');
let browser;
async function check(name,fn){try{await fn();checks.push({name,ok:true});}catch(e){checks.push({name,ok:false,error:e.message});}console.log(JSON.stringify(checks.at(-1)));}
(async()=>{
  browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  const page=await browser.newPage({viewport:{width:1440,height:940},reducedMotion:'reduce'});page.setDefaultTimeout(5000);
  await denyRendererNetwork(page,requests);
  await seed(page,{root,errors});
  await page.waitForFunction(legacy=>window.__fixture.state.activeId==='ui_bot'&&document.querySelector(legacy?'#composer-focus':'#menu-chat-focus'),before);
  const layout=kind=>before?page.locator('#composer-'+kind).click():more(page,kind==='focus'?'#menu-chat-focus':'#menu-input-size');
  const input=page.locator('#chat-input');
  const state=()=>page.evaluate(()=>({expanded:document.body.dataset.inputExpanded==='true',focus:document.body.dataset.chatFocus==='true'}));
  const settle=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const snapshot=()=>input.evaluate(el=>({value:el.value,start:el.selectionStart,end:el.selectionEnd,direction:el.selectionDirection,scroll:el.scrollTop,active:document.activeElement===el}));
  const prepare=async()=>{await input.fill(Array.from({length:70},(_,i)=>'第'+(i+1)+'段：长草稿的需求边界与验收细节。').join('\n'));await settle();await input.evaluate(el=>{el.focus();el.setSelectionRange(400,450,'backward');el.scrollTop=180;});return snapshot();};
  const sameDraft=(a,b)=>{assert.equal(b.value,a.value);assert.equal(b.start,a.start);assert.equal(b.end,a.end);assert.equal(b.direction,a.direction);assert.ok(Math.abs(b.scroll-a.scroll)<=1,`scroll ${a.scroll} → ${b.scroll}`);assert.equal(b.active,true);};
  await check('Focus action enters and exits with draft selection, scroll and input focus',async()=>{
    const original=await prepare();await layout('focus');await settle();sameDraft(original,await snapshot());
    await layout('focus');await settle();sameDraft(original,await snapshot());
  });
  await check('Expand and collapse preserve long draft selection and scroll',async()=>{
    if((await state()).focus)await layout('focus');
    const original=await prepare();await layout('expand');await settle();sameDraft(original,await snapshot());
    await layout('expand');await settle();sameDraft(original,await snapshot());
  });
  await check('Escape collapses first, then leaves focus, preserving long draft',async()=>{
    if(!(await state()).focus)await layout('focus');
    if(!(await state()).expanded)await layout('expand');
    const original=await prepare();await page.keyboard.press('Escape');await settle();assert.deepEqual(await state(),{expanded:false,focus:true});sameDraft(original,await snapshot());
    await page.keyboard.press('Escape');await settle();assert.deepEqual(await state(),{expanded:false,focus:false});sameDraft(original,await snapshot());
  });
  await page.screenshot({path:path.join(out,before?'before-composer.png':'after-composer.png')});
  if(!before){
    await check('Shift+Enter inserts a newline without a dispatch',async()=>{await input.fill('第一行');await input.press('End');await input.press('Shift+Enter');await input.type('第二行');assert.equal(await input.inputValue(),'第一行\n第二行');});
    await check('Typing at the end follows the caret; middle edits preserve the reading position',async()=>{
      await prepare();await input.evaluate(el=>{el.setSelectionRange(el.value.length,el.value.length);el.scrollTop=el.scrollHeight;});
      const original=await input.inputValue();await page.keyboard.type('末');await page.keyboard.press('Shift+Enter');await settle();
      let measured=await input.evaluate(el=>({value:el.value,start:el.selectionStart,end:el.selectionEnd,scroll:el.scrollTop,max:el.scrollHeight-el.clientHeight,lineHeight:parseFloat(getComputedStyle(el).lineHeight)}));
      editingEvidence.push({position:'tail',length:measured.value.length,start:measured.start,end:measured.end,scroll:measured.scroll,max:measured.max,lineHeight:measured.lineHeight});
      assert.equal(measured.value,original+'末\n');assert.equal(measured.start,measured.value.length);assert.equal(measured.end,measured.value.length);assert.ok(measured.max-measured.scroll<=measured.lineHeight,JSON.stringify(editingEvidence.at(-1)));
      const middle=await input.evaluate(el=>{const index=el.value.indexOf('第20段');el.setSelectionRange(index,index);el.scrollTop=19*parseFloat(getComputedStyle(el).lineHeight);return {value:el.value,index,scroll:el.scrollTop};});
      await page.keyboard.type('中');await settle();measured=await snapshot();
      editingEvidence.push({position:'middle',beforeScroll:middle.scroll,afterScroll:measured.scroll,start:measured.start,end:measured.end});
      assert.equal(measured.value,middle.value.slice(0,middle.index)+'中'+middle.value.slice(middle.index));assert.equal(measured.start,middle.index+1);assert.equal(measured.end,middle.index+1);assert.ok(Math.abs(measured.scroll-middle.scroll)<=40,`Middle edit scroll ${middle.scroll} → ${measured.scroll}`);
    });
    await check('Non-IME Enter retains the existing send-key prevention with an empty draft',async()=>{
      await input.fill('');const result=await input.evaluate(el=>{const e=new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true});el.dispatchEvent(e);return e.defaultPrevented;});assert.equal(result,true);assert.equal(await input.inputValue(),'');
    });
    await check('Additional modifiers and IME leave layout untouched',async()=>{
      if(!(await state()).focus)await layout('focus');if(!(await state()).expanded)await layout('expand');await input.focus();
      for(const options of [{shiftKey:true},{ctrlKey:true},{metaKey:true},{altKey:true},{isComposing:true},{keyCode:229}]){
        const prevented=await input.evaluate((el,options)=>{const e=new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true,...options});el.dispatchEvent(e);return e.defaultPrevented;},options);assert.equal(prevented,false);assert.deepEqual(await state(),{expanded:true,focus:true});
      }
      await input.dispatchEvent('compositionstart');await input.press('Escape');assert.equal((await state()).expanded,true);
      await input.dispatchEvent('compositionend');await input.press('Escape');assert.equal((await state()).expanded,false);
      await layout('expand');await input.dispatchEvent('compositionstart');await input.blur();await input.focus();await input.press('Escape');assert.equal((await state()).expanded,false);
    });
    await check('A previously handled Escape has priority, including recording controls',async()=>{
      await layout('expand');await input.evaluate(el=>el.addEventListener('keydown',function handled(e){if(e.key==='Escape'){e.preventDefault();el.removeEventListener('keydown',handled);}}));
      await input.press('Escape');assert.deepEqual(await state(),{expanded:true,focus:true});
    });
    await check('More menu and context dialog consume Escape without collapsing the composer',async()=>{
      await page.locator('#btn-more').click();await page.keyboard.press('Escape');assert.equal(await page.locator('#more-menu').isVisible(),false);assert.deepEqual(await state(),{expanded:true,focus:true});
      await more(page,'#btn-ctx');await page.keyboard.press('Escape');assert.equal(await page.locator('#ctx-mask').isVisible(),false);assert.deepEqual(await state(),{expanded:true,focus:true});
    });
    await check('Visible overlays take priority even if input still owns focus',async()=>{
      await page.locator('#btn-more').click();await input.focus();await input.press('Escape');assert.equal(await page.locator('#more-menu').isVisible(),false);assert.deepEqual(await state(),{expanded:true,focus:true});
      await more(page,'#btn-ctx');await input.focus();await input.press('Escape');assert.equal(await page.locator('#ctx-mask').isVisible(),false);assert.deepEqual(await state(),{expanded:true,focus:true});
    });
    await check('Escape outside composer leaves layout untouched',async()=>{await page.locator('#btn-more').focus();await page.keyboard.press('Escape');assert.deepEqual(await state(),{expanded:true,focus:true});});
    await check('Workspace drawer owns Escape while the composer is focused',async()=>{await page.locator('#btn-organize').click();assert.equal(await page.locator('#org-drawer').isVisible(),true);await input.focus();await input.press('Escape');assert.equal(await page.locator('#org-drawer').isVisible(),false);assert.deepEqual(await state(),{expanded:true,focus:true});});
    await check('Pending stop presentation blocks layout exit from the composer',async()=>{
      await input.focus();await page.locator('#btn-send').evaluate(el=>el.classList.add('stop'));await page.keyboard.press('Escape');assert.deepEqual(await state(),{expanded:true,focus:true});await page.locator('#btn-send').evaluate(el=>el.classList.remove('stop'));
    });
    await check('Keyboard activation in More returns typing to textarea',async()=>{await page.locator('#btn-more').press('Enter');
      for(let i=0;i<18&&!await page.locator('#menu-chat-focus').evaluate(el=>document.activeElement===el);i++)await page.keyboard.press('ArrowDown');
      assert.ok(await page.locator('#menu-chat-focus').evaluate(el=>el===document.activeElement&&el.matches(':focus-visible')));
      await page.screenshot({path:path.join(out,'more-menu-keyboard.png')});
      await page.keyboard.press('Enter');await settle();assert.equal((await snapshot()).active,true);await input.fill('回到草稿输入。');await page.screenshot({path:path.join(out,'after-keyboard-composer.png')});});
    await check('Fixture remains free of model task dispatches and approvals',async()=>{assert.equal(await page.evaluate(()=>window.__fixture.dispatches.length+window.__fixture.tasks.length+window.__fixture.approvals.length),0);});
    await prepare();
    if(!(await state()).focus)await layout('focus');
    if(!(await state()).expanded)await layout('expand');
    await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});
    for(const width of [1440,980,640]){
      await page.setViewportSize({width,height:940});await settle();
      await page.screenshot({path:path.join(out,`after-long-focus-expanded-dark-${width}.png`)});
    }
    await check('Up recalls only the current Bot’s latest user input; Enter sends it once',async()=>{
      const historyPage=await browser.newPage({viewport:{width:980,height:940}});
      await denyRendererNetwork(historyPage,requests);
      try{
        await seed(historyPage,{root,errors,composerHistory:true});
        const editor=historyPage.locator('#chat-input');
        await editor.press('ArrowUp');
        const previous='上一条输入\n带有第二行';
        assert.equal(await editor.inputValue(),previous);
        assert.equal(await editor.evaluate(el=>el.selectionStart),previous.length);
        assert.equal(await historyPage.evaluate(()=>window.__fixture.chats.length),0);
        await editor.fill('未完成的草稿');
        await editor.press('ArrowUp');
        assert.equal(await editor.inputValue(),'未完成的草稿');
        await editor.fill('');
        await editor.press('Shift+ArrowUp');
        assert.equal(await editor.inputValue(),'');
        await editor.dispatchEvent('compositionstart');
        await editor.press('ArrowUp');
        assert.equal(await editor.inputValue(),'');
        await editor.dispatchEvent('compositionend');
        await historyPage.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        await historyPage.getByRole('button',{name:/切换到 未修改伙伴/}).click();
        await editor.press('ArrowUp');
        assert.equal(await editor.inputValue(),'另一个 Bot 的输入');
        await historyPage.getByRole('button',{name:/切换到 门门/}).click();
        await editor.press('ArrowUp');
        assert.equal(await editor.inputValue(),previous);
        await editor.press('Enter');
        await historyPage.waitForFunction(()=>window.__fixture.chats.length===1);
        const calls=await historyPage.evaluate(()=>window.__fixture.chats);
        assert.equal(calls[0].botId,'ui_bot');
        assert.deepEqual(calls[0].messages.at(-1),{role:'user',content:previous});
        assert.equal(await editor.inputValue(),'');
        await historyPage.screenshot({path:path.join(out,'composer-history-send.png')});
      }finally{await historyPage.close();}
    });
  }
  const result={scope:'Headless Chromium, complete renderer with in-memory bridge; no native App, real model, profile, stop or recording session. Pending/recording priority is verified via defaultPrevented and pending stop presentation, not a live run.',sourceSHA,before,checks,editingEvidence,errors,blockedRequests:requests};
  fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify(result,null,2)+'\n');process.exitCode=checks.some(c=>!c.ok)||errors.length||requests.length?1:0;
})().catch(e=>{fs.writeFileSync(path.join(out,'fatal.json'),JSON.stringify({error:e.stack,checks,errors},null,2));console.error(e);process.exitCode=1;}).finally(async()=>{await browser?.close();});
