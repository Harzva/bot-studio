#!/usr/bin/env node
'use strict';
// Component interaction acceptance using production renderer files. No App, account or OS clipboard.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { chromium } = require('playwright-core');
const root = path.resolve(__dirname, '..');
const output = path.resolve(process.env.OPENBOT_UI_EVIDENCE || path.join(root, '../research/ui-acceptance-20261022-01a16190/bot-handoff-polish'));
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const head = read('renderer/index.html').split('</head>')[0];
const styleSources = [...head.matchAll(/<link\b[^>]*href="([^"?]+\.css)"[^>]*>|<style[^>]*>([\s\S]*?)<\/style>/g)];
const checks = [], errors = [], screenshots = [];
const bots = [
  {id:'brain',name:'协作主脑',avatar:'pal-capsule',color:'#8cc6e3'},
  {id:'analysis',name:'分析伙伴',avatar:'pal-sprout',color:'#a1c756'},
  {id:'review',name:'校验伙伴',avatar:'pal-mochi',color:'#c3b4df'},
  {id:'research',name:'资料伙伴',avatar:'pal-moon',color:'#e8cc89'},
  {id:'organize',name:'整理伙伴',avatar:'pal-fold',color:'#e9b5c1'}
];
const titles = ['梳理登录流程与现有入口','核对功能与验收要求','整理 Windows、Mac 与移动端资料','汇总待发布版本的完成情况'];
const groups = [{id:'sent:fixture_run',direction:'sent',at:100,peerIds:bots.slice(1).map(bot=>bot.id),taskIds:['task_1','task_2','task_3','task_4'],items:bots.slice(1).map((bot,i)=>({taskId:'task_'+(i+1),peerId:bot.id,peerName:bot.name,title:titles[i],status:i===1?'running':'queued'}))}];
fs.mkdirSync(output,{recursive:true});
function check(name,value){assert.ok(value,name);checks.push(name);console.log('PASS '+name);}
async function render(page, variant='current') {
  const css = styleSources.map(m=>m[2] || (variant==='before' && m[1]==='openbot-chat-handoffs.css' ? fs.readFileSync(path.join(output,'before-openbot-chat-handoffs.css'),'utf8') : read('renderer/'+m[1]))).join('\n');
  await page.setContent('<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>'+css+'</style><style>body{display:block;min-width:0;margin:0;height:auto;overflow:auto;background:var(--bg);font-family:-apple-system,BlinkMacSystemFont,sans-serif}.acceptance-fixture{max-width:800px;margin:40px auto;padding:24px}.acceptance-fixture h1{font-size:15px;font-weight:500;color:var(--text);margin:0 0 30px}.acceptance-fixture #messages{display:flex;flex-direction:column;gap:24px;padding:0;margin:0;overflow:visible}.acceptance-fixture .msg{align-self:flex-end;padding:10px 14px;border-radius:8px;background:var(--bg-side);color:var(--text);font-size:14px}.acceptance-fixture footer{margin-top:32px;font-size:11px;color:var(--text-3)}</style></head><body><main class="acceptance-fixture"><h1>BOT 对接 · 隔离组件验收</h1><div id="messages"><div class="msg" data-chat-index="0">请给四位伙伴各派一项任务。</div></div><footer>使用合成任务；运行当前生产组件，未连接真实账号。</footer></main></body></html>');
  for(const file of ['openbot-brand.js','openbot-icons.js','openbot-produce-characters.js','openbot-characters.js','openbot-avatars.js'])await page.addScriptTag({content:read('renderer/'+file)});
  await page.addScriptTag({content:variant==='before'?fs.readFileSync(path.join(output,'before-openbot-chat-handoffs.js'),'utf8'):read('renderer/openbot-chat-handoffs.js')});
  await page.addScriptTag({content:read('renderer/openbot-chat-message-actions.js')});
  await page.evaluate(({bots,groups})=>{
    window.calls=[];
    window.opts={botId:'brain',bots,groups,messages:[{ts:99}],onOpenBot:id=>calls.push(['bot',id]),onOpenTask:id=>calls.push(['task',id]),onCopyId:id=>calls.push(['copy',id]),onOpenExchange:(peerId,taskId)=>{
      calls.push(['exchange',peerId,taskId]);
      window.exchangeOptions={sourceBot:bots[0],peerBot:bots.find(bot=>bot.id===peerId),onOpenBot:opts.onOpenBot,onOpenTask:opts.onOpenTask,onClose:()=>calls.push(['closed']),items:[{kind:'dispatch',taskId,fromBotId:'brain',at:100,text:'检查现有功能并记录实际结果。',status:'running'},{kind:'result',taskId,fromBotId:peerId,at:200,text:'本机资料检查已完成。',status:'done'}]};
      OpenBotChatHandoffs.openExchange(exchangeOptions);
    }};
    window.remount=()=>OpenBotChatHandoffs.mount(document.querySelector('#messages'),opts);
    remount();
  },{bots,groups});
  await page.locator('[data-handoff-toggle]').click();
}
async function shot(page,name){await page.mouse.move(0,0);await page.locator('h1').click();await page.screenshot({path:path.join(output,name+'.png'),fullPage:true});screenshots.push(name+'.png');}

async function verifyRefreshRecovery(page) {
  const failures = [];
  async function verify(name, image, operation) {
    try {
      check(name, await operation());
    } catch (error) {
      failures.push(name + ': ' + error.message);
      console.error('FAIL ' + name);
    }
    await page.screenshot({ path: path.join(output, image + '.png'), fullPage: true });
    screenshots.push(image + '.png');
  }
  await render(page);
  const firstTask = page.locator('[data-handoff-task="task_1"]');
  await firstTask.locator('[data-handoff-open-bot="analysis"]').focus();
  await verify('A disabled focused avatar returns focus to its task group', '08-unavailable-avatar-focus', async () => {
    await page.evaluate(() => { opts.groups[0].items[0].deleted = true; remount(); });
    return page.evaluate(() => document.activeElement.matches('[data-handoff-toggle]'));
  });

  await firstTask.locator('[data-handoff-open-exchange]').focus();
  await page.keyboard.press('Enter');
  await page.locator('[data-kind="result"] [data-handoff-exchange-task]').focus();
  await verify('Exchange refresh preserves focus on the same result record', '09-exchange-result-focus', async () => {
    await page.evaluate(() => OpenBotChatHandoffs.openExchange(exchangeOptions));
    return page.evaluate(() => document.activeElement.closest('[data-kind]')?.dataset.kind === 'result');
  });
  await page.keyboard.press('Escape');

  await page.evaluate(() => {
    const [item] = opts.groups[0].items;
    opts.groups = [{ id: 'sent:single', direction: 'sent', at: 100, peerIds: [item.peerId],
      taskIds: [item.taskId], items: [{ ...item, deleted: false }] }];
    remount();
  });
  await page.locator('[data-handoff-toggle]').click();
  await verify('Expanding a single task shows only one exchange action', '10-single-exchange-action', async () =>
    page.locator('[data-handoff-direct-exchange]:visible, [data-handoff-open-exchange]:visible').count().then(count => count === 1));
  await page.locator('[data-handoff-toggle]').click();

  await page.locator('[data-handoff-direct-exchange]').focus();
  await page.keyboard.press('Enter');
  await verify('Closing exchange restores the corresponding task action after a direct opener changes', '11-replaced-exchange-opener', async () => {
    await page.evaluate(() => {
      const group = opts.groups[0];
      group.items.push({ ...group.items[0], taskId: 'task_added', title: '追加任务' });
      group.taskIds.push('task_added');
      remount();
    });
    await page.keyboard.press('Escape');
    return page.evaluate(() => document.activeElement.dataset.handoffOpenExchangeTask === 'task_1' &&
      document.activeElement.closest('[data-handoff-details]').hidden === false);
  });
  assert.deepEqual(failures, [], 'Handoff recovery regressions');
}

async function verifyMessageActionRenderRecovery(page) {
  await page.evaluate(()=>{
    const host=document.createElement('div');host.id='message-actions-fixture';
    host.style.cssText='position:relative;width:720px;min-height:140px;margin:24px;padding:24px;overflow:visible';
    document.body.append(host);
    const fixture={botId:'bot-a',messages:[
      {id:'stable-message-id',role:'bot',text:'稳定的原始回复',sessionId:'session-a'},
      {id:'other-message-id',role:'bot',text:'另一条回复',sessionId:'session-a'}
    ]};
    function markup(){return fixture.messages.map((message,index)=>'<div class="msg bot" data-chat-index="'+index+'" data-chat-bot-id="'+fixture.botId+'"><div class="msg-body">'+message.text+'</div>'+OpenBotChatMessageActions.markup(message,index,fixture.botId)+'</div>').join('');}
    fixture.render=()=>{host.innerHTML=markup();};fixture.render();
    OpenBotChatMessageActions.init(host,{resolveMessage:node=>fixture.messages[Number(node.dataset.chatIndex)],onCopy:text=>{window.__messageActionCopied=text;}});
    window.__messageActionFixture=fixture;
  });
  const trigger=page.locator('#message-actions-fixture .msg[data-chat-index="0"] .chat-message-more');
  async function open(){await trigger.focus();await page.keyboard.press('ArrowDown');await page.waitForFunction(()=>{
    const node=document.querySelector('#message-actions-fixture .chat-message-menu');
    return !!node&&!node.hidden&&document.activeElement?.dataset?.chatAction==='copy';
  });}
  async function rerender(){await page.evaluate(()=>window.__messageActionFixture.render());await page.waitForTimeout(25);}
  await open();await rerender();
  check('Same message id and exact text preserve an open message menu and its focused item after render',await page.evaluate(()=>{
    const more=document.querySelector('#message-actions-fixture .chat-message-more');
    const menu=document.querySelector('#message-actions-fixture .chat-message-menu');
    return more?.getAttribute('aria-expanded')==='true'&&menu&&!menu.hidden&&document.activeElement?.dataset?.chatAction==='copy';
  }));
  await page.locator('h1').click();
  check('Clicking chat whitespace closes the open message menu',await page.locator('#message-actions-fixture .chat-message-menu').first().evaluate(node=>node.hidden));
  await open();
  const otherTrigger=page.locator('#message-actions-fixture .msg[data-chat-index="1"] .chat-message-more');
  await otherTrigger.focus();await page.keyboard.press('ArrowDown');
  check('Opening another message closes the previous menu and focuses the new message action',await page.evaluate(()=>{
    const menus=document.querySelectorAll('#message-actions-fixture .chat-message-menu');
    const triggers=document.querySelectorAll('#message-actions-fixture .chat-message-more');
    return menus[0].hidden&&triggers[1].getAttribute('aria-expanded')==='true'&&document.activeElement?.dataset?.chatAction==='copy';
  }));
  await page.keyboard.press('Escape');await open();await page.keyboard.press('Enter');
  check('Reopening the original menu copies its exact text and restores focus',await page.evaluate(()=>
    window.__messageActionCopied==='稳定的原始回复'&&document.activeElement?.closest('.msg')?.dataset.chatIndex==='0'));
  await page.keyboard.press('Escape');await rerender();
  const firstMessageMenu=page.locator('#message-actions-fixture .msg[data-chat-index="0"] .chat-message-menu');
  check('Explicit Escape close stays closed through a later render',await firstMessageMenu.evaluate(node=>node.hidden));
  await open();await page.evaluate(()=>{window.__messageActionFixture.botId='bot-b';window.__messageActionFixture.render();});await page.waitForTimeout(25);
  check('Switching Bot never reopens the previous Bot menu',await firstMessageMenu.evaluate(node=>node.hidden));
  await page.evaluate(()=>{window.__messageActionFixture.botId='bot-a';window.__messageActionFixture.render();});await open();
  await page.evaluate(()=>{window.__messageActionFixture.messages[0].sessionId='session-b';window.__messageActionFixture.render();});await page.waitForTimeout(25);
  check('Switching session never reopens the previous session menu',await firstMessageMenu.evaluate(node=>node.hidden));
  await page.evaluate(()=>{window.__messageActionFixture.messages[0].sessionId='session-a';window.__messageActionFixture.render();});await open();
  await page.evaluate(()=>{window.__messageActionFixture.messages[0].text='更新后的原始回复';window.__messageActionFixture.render();});await page.waitForTimeout(25);
  check('Changed message text never reopens the stale menu',await firstMessageMenu.evaluate(node=>node.hidden));
}

(async()=>{
  const executablePath=process.env.OPENBOT_TEST_CHROMIUM || '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
  const browser = await chromium.launch({executablePath,headless:true});
  let page;
  try{
    page=await browser.newPage({viewport:{width:1440,height:900},colorScheme:'light',reducedMotion:'reduce'});
    page.on('pageerror',error=>errors.push(String(error)));
    await page.route('**/*',route=>route.abort());
    if(fs.existsSync(path.join(output,'before-openbot-chat-handoffs.js'))){await render(page,'before');await shot(page,'01-before-zh-light');}
    await render(page);
    check('One combined list: four tasks, no separate partner/task headings',await page.locator('.chat-handoff-task-list > li').count()===4 && await page.locator('.chat-handoff-peer-list,.chat-handoff-detail-heading').count()===0);
    check('Every task displays both BOT avatars with unchanged statuses',await page.locator('[data-handoff-task] [data-handoff-open-bot]').count()===8 && await page.locator('.chat-handoff-task-status').allTextContents().then(x=>x.join(',')==='排队中,运行中,排队中,排队中'));
    await shot(page,'02-after-zh-light');
    const row=page.locator('[data-handoff-task="task_1"]');
    check('No avatar border/background or framed list after all production styles',await row.locator('[data-handoff-open-bot]').evaluateAll(nodes=>nodes.every(n=>{let s=getComputedStyle(n);return s.borderTopWidth==='0px'&&s.backgroundColor==='rgba(0, 0, 0, 0)'})) && await page.locator('[data-handoff-details]').evaluate(n=>getComputedStyle(n).borderTopWidth==='0px'&&getComputedStyle(n).boxShadow==='none'));
    check('Secondary controls hidden at rest; copy ID inside closed More',await row.locator('.chat-handoff-task-actions').evaluate(n=>getComputedStyle(n).opacity==='0') && !await row.locator('[data-handoff-copy-id]').isVisible());
    check('Primary exchange is visible and clickable before hover',await row.locator('[data-handoff-open-exchange]').evaluate(button=>{
      const r=button.getBoundingClientRect();
      return getComputedStyle(button).opacity==='1' && button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    }));
    await row.locator('[data-handoff-open-bot="brain"]').click();
    await row.locator('[data-handoff-open-bot="analysis"]').click();
    check('Both avatars open their exact BOT identities',JSON.stringify(await page.evaluate(()=>calls.slice(-2)))===JSON.stringify([['bot','brain'],['bot','analysis']]));
    await page.locator('[data-handoff-task="task_2"] [data-handoff-open-bot="brain"]').focus();
    await page.evaluate(()=>{opts.groups[0].items[1].status='waiting';remount()});
    check('Live refresh preserves the specific task avatar focus',await page.evaluate(()=>document.activeElement.closest('[data-handoff-task]').dataset.handoffTask==='task_2'));
    await row.hover();
    check('Hover reveals task and exchange icons',await row.locator('.chat-handoff-task-actions').evaluate(n=>getComputedStyle(n).opacity==='1'));
    await row.locator('[data-handoff-open-task]').click();
    check('Task detail opens the exact task',JSON.stringify(await page.evaluate(()=>calls.at(-1)))==='["task","task_1"]');
    const more=row.locator('summary');
    await more.hover();
    check('More stays visible and interactive when the pointer reaches it',await more.evaluate(node=>{
      const actions=node.closest('.chat-handoff-task-actions');
      const style=getComputedStyle(actions);
      return node.getClientRects().length>0&&style.opacity==='1'&&style.pointerEvents==='auto'&&getComputedStyle(node).pointerEvents==='auto';
    }));
    await more.click();
    check('More opens by pointer after the task row is hovered',await row.locator('details').getAttribute('open')!==null);
    await more.click();
    await more.focus();await page.keyboard.press('Enter');
    check('More opens with keyboard',await row.locator('details').getAttribute('open')!==null);
    await page.evaluate(()=>{opts.groups[0].items[0].status='running';remount()});
    check('Live updates preserve open menu and keyboard focus',await row.locator('details').getAttribute('open')!==null && await page.evaluate(()=>document.activeElement.matches('summary')));
    await page.evaluate(()=>{
      const container=document.getElementById('messages');
      const interaction=OpenBotChatHandoffs.captureInteraction?.(container);
      // The chat renderer reconstructs the conversation on a new host snapshot.
      container.querySelectorAll('[data-chat-handoff-section],[data-chat-handoff]').forEach(row=>row.remove());
      OpenBotChatHandoffs.mount(container,{...opts,interaction});
    });
    check('A full conversation repaint preserves the exact open task menu and its keyboard focus',
      await more.evaluate(el=>el.closest('details').open&&document.activeElement===el));
    await page.keyboard.press('Tab');await page.keyboard.press('Enter');
    check('Copy passes exact ID, closes menu and restores focus',JSON.stringify(await page.evaluate(()=>calls.at(-1)))==='["copy","task_1"]' && await row.locator('details').getAttribute('open')===null && await page.evaluate(()=>document.activeElement.matches('summary')));
    await more.click();await page.keyboard.press('Escape');
    check('Escape closes More without collapsing task list',await row.locator('details').getAttribute('open')===null && await page.locator('[data-handoff-details]').isVisible());
    await more.click();await page.locator('h1').click();
    check('Outside click dismisses More',await row.locator('details').getAttribute('open')===null);
    await row.hover();await row.locator('[data-handoff-open-exchange]').click();
    check('One exchange entry per task; dialog has one close action',await row.locator('[data-handoff-open-exchange]').count()===1 && await page.locator('[data-chat-handoff-exchange-close]').count()===1);
    await page.screenshot({path:path.join(output,'03-exchange-zh-light.png')});screenshots.push('03-exchange-zh-light.png');
    await page.keyboard.press('Shift+Tab');
    check('Dialog keyboard stays inside exchange',await page.evaluate(()=>document.querySelector('[role="dialog"]').contains(document.activeElement)));
    await page.locator('.chat-handoff-exchange-pair [data-handoff-exchange-bot="analysis"]').focus();
    await page.evaluate(()=>OpenBotChatHandoffs.openExchange(exchangeOptions));
    check('Exchange refresh retains avatar keyboard focus',await page.evaluate(()=>document.activeElement.dataset.handoffExchangeBot==='analysis'));
    await page.keyboard.press('Escape');
    check('Closing exchange restores invoking icon',await page.evaluate(()=>document.activeElement.matches('[data-handoff-open-exchange]')));
    await row.locator('[data-handoff-open-exchange]').click();await page.locator('.chat-handoff-exchange-pair [data-handoff-exchange-bot="analysis"]').click();
    check('Exchange avatar closes dialog and opens BOT',await page.locator('[role="dialog"]').count()===0 && JSON.stringify(await page.evaluate(()=>calls.at(-1)))==='["bot","analysis"]');
    await page.evaluate(()=>{opts.groups[0].items[0].deleted=true;remount()});
    check('Removed BOT cannot be opened; retained task history remains available',await row.locator('[data-handoff-open-bot="analysis"]').isDisabled() && await row.locator('[data-handoff-open-exchange]').isEnabled());
    await page.evaluate(()=>{opts.groups[0].items[0].deleted=false;opts.groups[0].items.push({...opts.groups[0].items[0],taskId:'task_extra',title:'同一个 BOT 的第二项任务'});opts.groups[0].taskIds.push('task_extra');remount()});
    check('One BOT with multiple tasks retains every task once',await page.locator('[data-handoff-task]').count()===5 && await page.locator('[data-handoff-task="task_extra"]').count()===1);
    await page.setViewportSize({width:980,height:760});
    await page.evaluate(()=>{document.documentElement.lang='en';opts.bots[1].name='Research and analysis partner with a long display name';opts.groups[0].items[0].title='Review the existing integration and verify all retained results before release';remount()});
    await shot(page,'04-after-en-980-light');
    await page.emulateMedia({colorScheme:'dark'});await shot(page,'05-after-en-980-dark');
    check('Long names/tasks do not overflow viewport',await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await page.setViewportSize({width:390,height:720});await shot(page,'06-component-390-dark');
    check('Narrow component layout does not overflow',await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await page.setViewportSize({width:980,height:760});await page.emulateMedia({colorScheme:'light'});
    await more.focus();await page.keyboard.press('Enter');
    check('An identical task in a different Bot cannot inherit the menu, expansion or focus',await page.evaluate(()=>{
      const container=document.getElementById('messages');
      const interaction=OpenBotChatHandoffs.captureInteraction(container);
      container.querySelectorAll('[data-chat-handoff-section],[data-chat-handoff]').forEach(row=>row.remove());
      OpenBotChatHandoffs.mount(container,{...opts,interaction,botId:'other'});
      return interaction.openMenus.length===1&&!container.querySelector('details[open],[data-handoff-toggle][aria-expanded="true"]')&&!container.contains(document.activeElement);
    }));
    await page.evaluate(()=>{document.documentElement.lang='zh-CN';opts.botId='analysis';opts.groups=[{...opts.groups[0],id:'received:fixture',direction:'received',peerIds:['brain'],taskIds:['task_1'],items:[{taskId:'task_1',peerId:'brain',title:'梳理登录流程',status:'running'}]}];remount()});
    await page.locator('[data-handoff-direct-exchange]').focus();await page.keyboard.press('Enter');
    check('Single incoming handoff still opens exchange directly',JSON.stringify(await page.evaluate(()=>calls.at(-1)))==='["exchange","brain","task_1"]');
    await page.keyboard.press('Escape');await page.locator('[data-handoff-toggle]').click();
    check('Incoming pair direction is sender to current BOT',JSON.stringify(await page.locator('.chat-handoff-task .chat-handoff-pair button').evaluateAll(nodes=>nodes.map(n=>n.dataset.handoffOpenBot)))==='["brain","analysis"]');
    await page.evaluate(()=>{opts.groups[0].items[0].executionEvent={schema:1,type:'task.snapshot',phase:'result-pending'};remount()});
    check('Authoritative result-pending updates never show completed',await page.locator('.chat-handoff-task-status').innerText()==='结果尚未保存');
    await page.evaluate(()=>{opts.groups=[];remount()});
    check('Empty update removes only handoff rows',await page.locator('[data-chat-handoff]').count()===0 && await page.locator('.msg').count()===1);
    const touch=await browser.newPage({viewport:{width:390,height:720},hasTouch:true,isMobile:true,reducedMotion:'reduce'});
    touch.on('pageerror',error=>errors.push(String(error)));
    await touch.route('**/*',route=>route.abort());await render(touch);
    const touchRow=touch.locator('[data-handoff-task="task_1"]');
    check('Touch uses 390 CSS pixels without horizontal overflow',await touch.evaluate(()=>innerWidth===390&&document.documentElement.scrollWidth<=innerWidth));
    check('Touch reveals actions without hover',await touchRow.locator('.chat-handoff-task-actions').evaluate(n=>getComputedStyle(n).opacity==='1'));
    await touchRow.locator('summary').tap();await touchRow.locator('[data-handoff-copy-id]').tap();
    check('Touch More menu performs the exact action',JSON.stringify(await touch.evaluate(()=>calls.at(-1)))==='["copy","task_1"]');
    await touch.evaluate(()=>{getSelection().removeAllRanges();document.activeElement.blur()});
    await touch.screenshot({path:path.join(output,'07-component-touch-390.png'),fullPage:true});screenshots.push('07-component-touch-390.png');await touch.close();
    await verifyRefreshRecovery(page);
    await verifyMessageActionRenderRecovery(page);
    check('No renderer exceptions',errors.length===0);
    fs.writeFileSync(path.join(output,'component-results.json'),JSON.stringify({status:'passed',scope:'isolated production renderer component; not packaged App acceptance',checks,screenshots,errors,files:Object.fromEntries(['renderer/openbot-chat-handoffs.js','renderer/openbot-chat-handoffs.css'].map(f=>[f,crypto.createHash('sha256').update(read(f)).digest('hex')])),generatedAt:new Date().toISOString()},null,2)+'\n');
  }catch(error){if(page)await page.screenshot({path:path.join(output,'failure.png'),fullPage:true}).catch(()=>{});fs.writeFileSync(path.join(output,'component-failure.json'),JSON.stringify({error:String(error),checks,errors},null,2));throw error;}
  finally{await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
