'use strict';
// Reproducible owner-only retrieval using the complete renderer and the actual
// UnifiedWorkspaceService. Desktop IPC is simulated here. No live chat is sent.
const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {createFixture}=require('./fixtures/conversation-recall.cjs');
const {seed,denyRendererNetwork}=require('./settings-renderer-fixture.cjs');
const {more}=require('./ui-helpers');
const output=process.env.OPENBOT_UI_EVIDENCE;
assert(output,'Provide an isolated output directory.');
fs.mkdirSync(output,{recursive:true});
const screenshot=async(page,name)=>{
  await page.evaluate(()=>document.fonts.ready);
  await page.waitForTimeout(220);
  const rects=await page.evaluate(()=>{
    const dialog=document.querySelector('dialog.ob-recall[open]');
    if(!dialog)return [];
    const {width,height}=dialog.getBoundingClientRect();
    const controls=[...dialog.querySelectorAll('input,button,select,summary')].filter(node=>node.checkVisibility());
    return [width,height,dialog.scrollWidth-dialog.clientWidth,
      controls.filter(c=>{const box=c.getBoundingClientRect();return box.left<0||box.right>innerWidth+1}).map(n=>n.className),
      [...dialog.querySelectorAll('label, p, .ob-recall-list, .ob-recall-foot')].filter(n=>n.clientWidth>0 && n.scrollWidth-n.clientWidth>2).map(n=>n.className)];
  });
  await page.screenshot({path:path.join(output,name+'.png')});
  if(rects.length){
    assert(rects[2]<2,JSON.stringify(rects));
    assert.deepEqual(rects.slice(3),[[],[]],name);
  }
  console.log('PASS',name,JSON.stringify(rects.slice(0,2)));
};
let browser,f;
const errors=[],actions=[],failures=[],net=[];
let slow=false;
async function newPage(plain=false,language='zh-CN',scheme='light'){
  const page=await browser.newPage({viewport:{width:1320,height:782},locale:language,colorScheme:scheme,reducedMotion:'reduce'});
  page.setDefaultTimeout(12000);
  await denyRendererNetwork(page,net);
  await page.exposeFunction('fixtureRecall',async(method,input)=>{
    if(!['state','command','detail','recallConversations'].includes(method))throw Error('unsupported');
    try{
      if(method==='command'){
        actions.push(input.action);
        if(!['saveDraft','savePreferences','setPreferences','saveUiPreferences'].includes(input.action))
          throw Object.assign(Error('fixture blocks all other mutations'),{code:'UNEXPECTED_ACTION'});
      }
      if(method==='recallConversations'&&slow)await new Promise(r=>setTimeout(r,650));
      const r=await f.service[method](input);
      return {ok:true,spaceId:input.spaceId,scopeRevision:input.scopeRevision,...r};
    }catch(err){
      failures.push([method,err.code || 'ERR',String(err.message).slice(0,160)]);
      return {ok:false,spaceId:input.spaceId,scopeRevision:input.scopeRevision,code:err.code||'ERR'};
    }
  });
  await seed(page,{language,errors,recallFixture:plain?'personal':'workspace'});
  await page.waitForSelector('#btn-more');
  return page;
}

async function main(){
  f=await createFixture();
  const initial=f.addThread('十二月交付排期');
  f.append(initial,'蓝鲸项目的交付日期定了吗？','12 月 18 日交付。先确认片头，再导出成片。');
  f.append(f.addThread('无法访问的资料',f.other),'蓝鲸项目的交付日期是另一周。');
  const project=f.project('蓝鲸短片');
  f.append(f.addThread('配色提案',f.jarvis,project,'agent:codex'),'封面主色用海蓝，强调色留给标题。');
  f.append(f.addThread('终版确认',f.jarvis,project,'agent:claude'),'封面主色改为墨青。','已确认，沿用白色标题和浅灰字幕。');
  f.append(f.addThread('他人笔记',f.other,project),'封面主色不应出现。');
  const target=f.addThread('新会话',f.jarvis,project,'agent:gemini');
  f.append(target,'我们来整理短片的发布素材。');
  f.append(f.addThread('现场记录'),'前段材料。'.repeat(80)+'渲染标记 <strong>以原文展示</strong>。'+'附录。'.repeat(120));
  f.vault(f.addThread('历史归档'),['无花果系列怎么拍？','暖色背景，上午自然光。']);
  await f.restart();
  browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM,headless:true,args:['--disable-background-networking','--disable-extensions']});
  const page=await newPage(true);
  const input=page.locator('#chat-input'),dialog=page.locator('dialog.ob-recall[open]');
  const question='贾维斯，上次我们定的交付日期是什么？';
  await input.fill(question);await input.press('Enter');
  await dialog.locator('.ob-recall-reply').waitFor();
  assert.match(await dialog.textContent(),/12 月 18 日/);
  assert.doesNotMatch(await dialog.textContent(),/另一周|无法访问的资料/);
  assert.equal(await dialog.locator('.ob-recall-hit').count(),1);
  const faces=await page.evaluate(()=>['#btn-avatar','.ob-recall-avatar'].map(selector=>document.querySelector(selector+' .ob-avatar')?.className.match(/ob-avatar--[^ ]+/)?.[0]));
  assert(faces[0]&&faces[1]===faces[0],JSON.stringify(faces));
  await screenshot(page,'ask');
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.equal(await input.inputValue(),question);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'chat-input');
  await input.fill('原有草稿');
  await more(page,'#btn-recall');
  const field=dialog.locator('input[type=search]');
  await field.fill('渲染标记');await field.press('Enter');
  await dialog.locator('summary').click();
  await dialog.locator('.ob-recall-origin p').filter({hasText:'渲染标记'}).waitFor();
  assert.equal(await dialog.locator('.ob-recall-origin p strong').count(),0);
  await screenshot(page,'exact');
  await field.fill('完全无关词');await field.press('Enter');
  await dialog.getByText(/没有找到/).waitFor();
  await screenshot(page,'empty');
  await field.fill('封面主色');await field.press('Enter');
  await dialog.getByText(/没有找到/).waitFor();
  const scope=dialog.locator('.ob-recall-collection');
  await scope.selectOption({label:'蓝鲸短片'});
  await dialog.locator('.ob-recall-reply').waitFor();
  assert.equal(await dialog.locator('.ob-recall-hit').count(),2);
  await screenshot(page,'personal-project');
  await scope.selectOption('');
  await dialog.getByText(/没有找到/).waitFor();
  await field.fill('无花果');await field.press('Enter');
  await dialog.locator('.ob-recall-reply').waitFor();
  assert.match(await dialog.textContent(),/上午自然光/);
  await dialog.locator('select.ob-recall-mode').selectOption('skill');
  await dialog.locator('.ob-recall-primary').click();
  await dialog.waitFor({state:'hidden'});
  const draft=await input.inputValue();
  assert(draft.startsWith('原有草稿'));
  assert.match(draft,/技能草稿/);assert.match(draft,/上午自然光/);
  await screenshot(page,'skill-draft');
  await input.fill('/recall 蓝鲸');await input.press('Enter');
  await dialog.locator('.ob-recall-reply').waitFor();
  f.cmd('archive',{ref:{type:'Thread',id:initial.id}});
  await dialog.locator('.ob-recall-primary').click();
  await dialog.getByText(/来源已更新/).waitFor();
  assert.equal(await input.inputValue(),'/recall 蓝鲸');
  await screenshot(page,'archived');
  await dialog.locator('.ob-recall-close').click();
  slow=true;
  await more(page,'#btn-recall');
  await dialog.waitFor();
  await screenshot(page,'loading');
  await field.fill('无花果');
  await field.press('Enter');
  await page.keyboard.press('Escape');
  if(await dialog.count())await page.keyboard.press('Escape');
  await page.waitForTimeout(800);
  assert.equal(await dialog.count(),0);
  assert.equal(await page.evaluate(()=>window.__fixture.chats.length),0);
  slow=false;
  await page.close();
  const work=await newPage();
  await work.getByText(target.title,{exact:true}).filter({visible:true}).first().click();
  const box=work.locator('.ouw-composer-input');
  await box.waitFor();
  const modal=work.locator('dialog.ob-recall[open]');
  await box.fill('请帮我把之前关于封面主色的会话整理成摘要');
  await work.locator('[data-ouw-thread-send]').click();
  await modal.locator('.ob-recall-reply').waitFor();
  assert.equal(await modal.locator('.ob-recall-collection').isVisible(),false);
  assert.equal(await modal.locator('.ob-recall-hit').count(),2);
  assert.equal(await modal.locator('select.ob-recall-mode').inputValue(),'summary');
  assert.match(await modal.textContent(),/Claude/);
  assert.match(await modal.textContent(),/Codex/);
  assert.doesNotMatch(await modal.textContent(),/不应出现/);
  assert.equal(await modal.locator('.ob-recall-brand').count(),2);
  assert.equal(await modal.locator('input:checked').count(),0);
  await modal.locator('input[type=checkbox]').first().focus();
  await work.keyboard.press('Space');
  await modal.locator('.ob-recall-quote').last().click();
  await screenshot(work,'project');
  if(process.env.AXE_CORE_PATH){
    await work.addScriptTag({path:process.env.AXE_CORE_PATH});
    const issues=await work.evaluate(async()=>(await window.axe.run(document.querySelector('dialog.ob-recall'),{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa']}})).violations.map(v=>[v.id,v.nodes.map(n=>n.target)]));
    assert.deepEqual(issues,[]);
  }
  await work.setViewportSize({width:510,height:625});
  await screenshot(work,'project-narrow');
  await work.setViewportSize({width:440,height:580});
  await work.evaluate(()=>document.documentElement.style.zoom='1.35');
  await screenshot(work,'project-zoom');
  await modal.locator('.ob-recall-primary').click();
  await modal.waitFor({state:'hidden'});
  const next=await box.inputValue();
  assert.match(next,/终版确认/);assert.match(next,/配色提案/);assert.match(next,/墨青/);
  assert.match(next,/待确认项/);
  assert(!actions.includes('sendThread'));
  console.log('PASS personal and workspace retrieval only wrote to an editable draft');
  await work.close();
  const en=await newPage(true,'en','dark');
  await en.locator('#chat-input').fill('Find past conversations about 无花果');
  await en.locator('#chat-input').press('Enter');
  await en.locator('dialog.ob-recall .ob-recall-reply').waitFor();
  await screenshot(en,'english-dark');
  await en.keyboard.press('Escape');
  await en.locator('#chat-input').fill('Find previous messages about AmberSky');
  await en.locator('#chat-input').press('Enter');
  await en.locator('.ob-recall-direct').waitFor();
  assert.equal(await en.evaluate(()=>window.__fixture.chats.length),0);
  await screenshot(en,'no-results-direct');
  await en.close();
  assert.deepEqual(errors,[]);
  assert.deepEqual(net,[]);
  assert.deepEqual(failures.filter(([,code])=>code!=='UW_RECALL_CHANGED'),[]);
  console.log('PASS no unexpected requests, no model calls or writes beyond the workspace draft');
}
main().catch(async e=>{
  console.error(e.stack);
  for (const page of browser?.contexts().flatMap(c=>c.pages())||[]){
    await page.screenshot({path:path.join(output,'failed.png')}).catch(()=>{});
    console.error(await page.evaluate(()=>({dialog:document.querySelector('dialog.ob-recall')?.innerText.slice(0,150),ws:window.unifiedWorkspaceController?.getState?.()?.currentRef,composer:document.querySelector('.ouw-composer-top')?.innerText?.slice(0,130)})).catch(()=>{}));
  }
  process.exitCode=1;
}).finally(async()=>{
  console.log(JSON.stringify({errors,actions:actions.slice(0,12),failures,net}));
  if(browser)await browser.close();
  if(f)await f.close();
});
