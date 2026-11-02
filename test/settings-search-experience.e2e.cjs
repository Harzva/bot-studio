'use strict';
// Full renderer, native browser keyboard, isolated deterministic bridge. No Electron/model/profile.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {chromium}=require('playwright-core');
const {seed}=require('./settings-renderer-fixture.cjs');
const {appAction}=require('./ui-helpers');
const root=process.env.OPENBOT_UI_ROOT||path.resolve(__dirname,'..');
assert(process.env.OPENBOT_SEARCH_EVIDENCE,'Set OPENBOT_SEARCH_EVIDENCE to an owned evidence directory');
const out=path.resolve(process.env.OPENBOT_SEARCH_EVIDENCE);fs.mkdirSync(out,{recursive:true});
const checks=[],errors=[],blockedRequests=[],audits=[];let browser;
const inputs=['renderer/openbot-dialogs.js','renderer/index.html','renderer/openbot-settings.css','test/settings-renderer-fixture.cjs','test/settings-search-experience.e2e.cjs'];
const hashes=()=>Object.fromEntries(inputs.map(f=>[f,crypto.createHash('sha256').update(fs.readFileSync(path.join(root,f))).digest('hex')]));
const before=hashes();
const write=(name,value)=>fs.writeFileSync(path.join(out,name),JSON.stringify(value,null,2)+'\n');
async function step(language,name,fn){await fn();checks.push({language,name,ok:true});console.log('PASS '+language+' '+name);}
async function audit(page,name){
  if(!process.env.AXE_CORE_PATH)return;
  const result=await page.evaluate(async()=>axe.run(document.querySelector('.settings-modal'),{resultTypes:['violations','passes','incomplete','inapplicable']}));
  write(name+'.axe.json',result);
  const violations=result.violations.filter(v=>/^(label|button-name|select-name|input-button-name|input-image-alt|aria-|duplicate-id-aria|heading-order|landmark-unique|color-contrast)/.test(v.id));
  audits.push({name,violations:violations.map(v=>({id:v.id,targets:v.nodes.map(n=>n.target)})),incomplete:result.incomplete.map(v=>({id:v.id,count:v.nodes.length}))});
  assert.deepEqual(violations.map(v=>v.id),[],name+' semantic/contrast violations');
}
async function focused(locator){assert.equal(await locator.evaluate(e=>document.activeElement===e),true);}
(async()=>{
  browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  for(const language of ['zh-CN','en']){
    const t=(zh,en)=>language==='en'?en:zh;
    const page=await browser.newPage({viewport:{width:1440,height:940},reducedMotion:'reduce'});page.setDefaultTimeout(3500);
    await page.route(/^https?:/,r=>{blockedRequests.push(r.request().url());return r.abort();});await seed(page,{root,language,errors});if(process.env.AXE_CORE_PATH)await page.addScriptTag({path:process.env.AXE_CORE_PATH});
    const search=page.getByRole('searchbox',{name:t('搜索设置','Search settings'),exact:true});
    const dialog=page.getByRole('dialog',{name:t('设置','Settings'),exact:true});
    await step(language,'Closed settings do not intercept Ctrl/Cmd+F',async()=>{
      for(const key of ['Control+f','Meta+f']){
        const prevented=await page.evaluate(key=>{const e=new KeyboardEvent('keydown',{key:'f',ctrlKey:key==='Control+f',metaKey:key==='Meta+f',bubbles:true,cancelable:true});document.dispatchEvent(e);return e.defaultPrevented;},key);assert.equal(prevented,false);
      }
    });
    await appAction(page,'#btn-settings');
    await step(language,'Bilingual terms match existing categorized results; result layout captured',async()=>{
      for(const query of ['聊天','chat']){await search.fill(query);const names=await page.locator('#set-search-list button').allTextContents();assert.ok(names.length>1);assert.equal(await page.locator('#set-search-list button').count(),await page.locator('#set-search-list .settings-result-category').count());}
      await page.screenshot({path:path.join(out,language+'-search-results.png')});fs.writeFileSync(path.join(out,language+'-search-results.aria.yml'),await dialog.ariaSnapshot());await audit(page,language+'-search-results');
    });
    await step(language,'Input arrows enter first/last; result arrows wrap; Home/End; Enter opens actual target',async()=>{
      const buttons=page.locator('#set-search-list button');await search.press('ArrowDown');await focused(buttons.first());
      await page.keyboard.press('ArrowUp');await focused(buttons.last());await page.keyboard.press('ArrowDown');await focused(buttons.first());
      await page.keyboard.press('End');await focused(buttons.last());await page.keyboard.press('Home');await focused(buttons.first());
      await search.focus();await search.press('ArrowUp');await focused(buttons.last());
      await search.focus();await search.press('Enter');assert.equal(await search.inputValue(),'');
      assert.equal(await page.locator('#set-search-results').isVisible(),false);
      assert.ok(await page.evaluate(()=>{const a=document.activeElement;return !!a&&!!a.closest('[data-setting]');}));
    });
    await step(language,'Result Escape clears and returns to search; second Escape closes',async()=>{
      await search.fill('chat');await search.press('ArrowDown');await page.keyboard.press('Escape');await focused(search);assert.equal(await search.inputValue(),'');assert.equal(await dialog.isVisible(),true);
      await page.keyboard.press('Escape');assert.equal(await dialog.isVisible(),false);await appAction(page,'#btn-settings');
    });
    await step(language,'Clear button tracks raw input, clears and returns focus; native input empty state',async()=>{
      const clear=page.getByRole('button',{name:t('清除搜索','Clear search'),exact:true});
      assert.equal(await clear.isVisible(),false);await search.fill('chat');assert.equal(await clear.isVisible(),true);await clear.click();await focused(search);assert.equal(await search.inputValue(),'');assert.equal(await clear.isVisible(),false);
      await search.fill(' ');assert.equal(await clear.isVisible(),false); // whitespace resets section as before
      await search.fill('chat');await search.fill('');assert.equal(await clear.isVisible(),false);assert.equal(await page.locator('#set-search-results').isVisible(),false);
    });
    await step(language,'Empty results retain search and Escape two-stage behavior',async()=>{
      await search.fill('zzzz-no-such-setting-963');assert.equal(await page.locator('#set-search-list button').count(),0);assert.match(await page.getByRole('status').filter({hasText:t('没有找到相关设置','No settings found')}).textContent(),/没有找到|No settings found/);
      await search.press('Enter');await focused(search);await search.press('ArrowDown');await focused(search);await search.press('ArrowUp');await focused(search);
      await page.screenshot({path:path.join(out,language+'-search-empty.png')});await audit(page,language+'-search-empty');await search.press('Escape');assert.equal(await dialog.isVisible(),true);await focused(search);
    });
    await step(language,'Ctrl/Cmd+F selects existing query from another dialog control; extra modifiers and plain F untouched',async()=>{
      for(const key of ['Control+f','Meta+f']){await search.fill('chat');await page.locator('#set-search-list button').first().focus();await page.keyboard.press(key);await focused(search);assert.deepEqual(await search.evaluate(e=>[e.selectionStart,e.selectionEnd]),[0,4]);}
      for(const mods of [{},{ctrlKey:true,shiftKey:true},{ctrlKey:true,altKey:true}]){assert.equal(await page.evaluate(mods=>{const e=new KeyboardEvent('keydown',{key:'f',...mods,bubbles:true,cancelable:true});document.activeElement.dispatchEvent(e);return e.defaultPrevented;},mods),false);}
      await search.press('Escape');
    });
    await step(language,'IME Enter/arrows/shortcut do not navigate, IME Escape does not close',async()=>{
      await search.fill('chat');
      for(const key of ['Enter','ArrowDown','ArrowUp','Escape','f']){
        const result=await search.evaluate((el,key)=>{const e=new KeyboardEvent('keydown',{key,isComposing:true,ctrlKey:key==='f',bubbles:true,cancelable:true});el.dispatchEvent(e);return {prevented:e.defaultPrevented,query:el.value,focused:document.activeElement===el};},key);
        assert.equal(result.prevented,false);assert.equal(result.query,'chat');assert.equal(result.focused,true);assert.equal(await dialog.isVisible(),true);
      }
      await search.dispatchEvent('compositionstart');await search.press('Enter');assert.equal(await search.inputValue(),'chat');await search.press('Escape');assert.equal(await dialog.isVisible(),true);await search.dispatchEvent('compositionend');await search.fill('chat');await search.press('Escape');assert.equal(await search.inputValue(),'');
    });
    await step(language,'Prevented keys and nested/external modal shortcuts are respected; blur ends IME guard',async()=>{
      await search.fill('chat');
      await search.evaluate(el=>{el.__prevent=e=>{if(e.key==='ArrowDown')e.preventDefault();};el.addEventListener('keydown',el.__prevent);});
      await search.press('ArrowDown');await focused(search);await search.evaluate(el=>el.removeEventListener('keydown',el.__prevent));
      for(const nested of [true,false]){
        await page.evaluate(nested=>{const d=document.createElement('div');d.id='fixture-modal';d.setAttribute('role','dialog');d.setAttribute('aria-modal','true');d.innerHTML='<button>Fixture modal action</button>';(nested?document.querySelector('.settings-modal'):document.body).append(d);},nested);
        const button=page.getByRole('button',{name:'Fixture modal action',exact:true});await button.focus();
        assert.equal(await button.evaluate(el=>{const e=new KeyboardEvent('keydown',{key:'f',ctrlKey:true,bubbles:true,cancelable:true});el.dispatchEvent(e);return e.defaultPrevented;}),false);await focused(button);
        await search.evaluate(el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true})));assert.equal(await search.inputValue(),'chat');
        await page.locator('#fixture-modal').evaluate(e=>e.remove());
      }
      await search.focus();await search.dispatchEvent('compositionstart');await page.locator('#set-search-list button').first().focus();await search.focus();await search.press('ArrowDown');await focused(page.locator('#set-search-list button').first());await page.keyboard.press('Escape');
    });
    await step(language,'Settings focus trap wraps first/last with search results and after clear',async()=>{
      for(const query of ['chat','']){await search.fill(query);const ids=await dialog.evaluate(d=>Array.from(d.querySelectorAll('button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),a[href],summary,[tabindex]')).filter(e=>e.tabIndex>=0&&e.checkVisibility()).map(e=>{if(!e.id)e.id='fixture-focus-'+Math.random().toString(16).slice(2);return e.id;}));assert.ok(ids.length>1);
        const first=page.locator('[id="'+ids[0]+'"]'),last=page.locator('[id="'+ids.at(-1)+'"]');await first.focus();await page.keyboard.press('Shift+Tab');await focused(last);await page.keyboard.press('Tab');await focused(first);
      }
    });
    await step(language,'Target font result preserves specific control localization and no dispatches',async()=>{
      await search.fill('chat font');const target=page.getByRole('button',{name:t('聊天文字 常规','Chat text General'),exact:true});await target.press('Enter');await focused(page.getByRole('combobox',{name:t('字体','Font'),exact:true}));assert.equal(await page.evaluate(()=>window.__fixture.dispatches.length+window.__fixture.tasks.length+window.__fixture.approvals.length),0);
    });
    if(language==='en')for(const [width,colorScheme] of [[980,'dark'],[640,'light']]){
      await step(language,width+' '+colorScheme+' focused long result fits viewport',async()=>{
        await page.setViewportSize({width,height:940});await page.emulateMedia({colorScheme});await search.fill('chat');
        const first=page.locator('#set-search-list button').first();await first.locator('.settings-search-result-label').evaluate(e=>e.textContent='Long setting title / 设置名称 '.repeat(12));await search.press('ArrowDown');await focused(first);
        const fit=await page.evaluate(()=>{const d=document.querySelector('.settings-modal'),b=document.querySelector('#set-search-list button'),c=b.querySelector('.settings-result-category'),range=document.createRange();range.selectNodeContents(c);const category=c.getBoundingClientRect(),button=b.getBoundingClientRect(),text=range.getBoundingClientRect();return {page:document.documentElement.scrollWidth<=innerWidth,dialog:d.getBoundingClientRect().right<=innerWidth,result:b.scrollWidth<=b.clientWidth,categoryInside:category.right<=button.right,textInside:text.right<=category.right+.5,geometry:{category:category.toJSON(),button:button.toJSON(),text:text.toJSON()}};});write(width+'-'+colorScheme+'-geometry.json',fit);assert.equal(fit.page&&fit.dialog&&fit.result&&fit.categoryInside&&fit.textInside,true);
        await page.screenshot({path:path.join(out,width+'-'+colorScheme+'-search-long-focused.png')});await audit(page,width+'-'+colorScheme+'-search-long-focused');
      });
    }
    await page.close();
  }
  assert.deepEqual(errors,[]);assert.deepEqual(hashes(),before);
})().catch(e=>{checks.push({name:'fatal',ok:false,error:e.stack});console.error(e);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();write('verification.json',{scope:'Full actual renderer, isolated deterministic in-memory desktop bridge and headless Chromium keyboard. No native/Electron/model/persistence acceptance.',checks,audits,errors,blockedRequests,sourceInputs:before,sourceInputsAtEnd:hashes()});});
