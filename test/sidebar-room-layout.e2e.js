'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {chromium} = require('playwright-core');
const {seed} = require('./settings-renderer-fixture.cjs');

const root = process.env.OPENBOT_RENDERER_ROOT || path.resolve(__dirname,'..');
const preferences = 'openbot.sidebar.organization.v1';

function fixture() {
  const rooms = [
    {id:'release',title:'Review',participantBotIds:['ui_bot','ui_other']},
    {id:'asset',title:'Review',participantBotIds:['ui_other','ui_bot']},
    {id:'private',title:'Revoked',accessible:false,participantBotIds:['ui_other','ui_bot']}
  ];
  const original = localStorage.getItem('layout-fixture-rooms');
  window.testRooms = original ? JSON.parse(original) : rooms;
  if (!localStorage.getItem('openbot.sidebar.organization.v1')) localStorage.setItem('openbot.sidebar.organization.v1',JSON.stringify({
    pins:['ui_bot'],groups:[
      {id:'studio',name:'Studio',botIds:[],pinned:true},
      {id:'eng',name:'Engineering',botIds:['ui_other']},
      {id:'ops',name:'Operations',botIds:[]},
      {id:'comms',name:'Communications',botIds:[]}
    ]
  }));
  let bridge;
  const notifications = [];
  Object.defineProperty(window,'grokbot',{configurable:true,get(){return bridge;},set(value){
    bridge=value;
    value.meetingState=async()=>({ok:true,groupChats:window.testRooms,meetings:[],bots:[
      {id:'ui_bot',unsupportedReason:''},{id:'ui_other',unsupportedReason:'no meeting executor',groupChatUnsupportedReason:''}
    ],limits:{participants:8,groupParticipants:32}});
    value.onMeetingsChanged=fn=>notifications.push(fn);
    window.refreshFixtureRooms=()=>notifications.forEach(fn=>fn());
    value.meetingGroupMerge=async input=>{
      window.testMergeCalls.push({...input});
      if (!input.verifyOnly) {
        const room={id:'merged',title:'Merged review',participantBotIds:['ui_bot','ui_other']};
        if (!window.testRooms.some(record=>record.id===room.id)) window.testRooms.push(room);
        localStorage.setItem('layout-fixture-rooms',JSON.stringify(window.testRooms));
        window.refreshFixtureRooms();
        throw new Error('Acknowledgement lost');
      }
      return {outcome:'confirmed',meetingId:'merged',title:'Merged review'};
    };
    value.meetingGroupDrop=async input=>{
      const room={id:'drag_new',title:'ui_other、ui_bot',participantBotIds:['ui_other','ui_bot']};
      if (!window.testRooms.some(record=>record.id===room.id)) window.testRooms.push(room);
      localStorage.setItem('layout-fixture-rooms',JSON.stringify(window.testRooms));
      window.refreshFixtureRooms();
      return {ok:true,meetingId:room.id,title:room.title,duplicate:false};
    };
    value.meetingGroupDissolve=async input=>{
      window.testDissolveCalls.push({...input});
      window.testRooms = window.testRooms.filter(record=>record.id!==input.meetingId);
      localStorage.setItem('layout-fixture-rooms',JSON.stringify(window.testRooms));
      window.refreshFixtureRooms();
      return {ok:true,meetingId:input.meetingId,dissolved:true,duplicate:false};
    };
    value.platformAccountAction=async()=>({ok:true,status:{configured:false,connected:false}});
  }});
  window.testMergeCalls=[];
  window.testDissolveCalls=[];
}

(async()=>{
  const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'r16-layout-'));
  const options={executablePath:process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,viewport:{width:1280,height:850},
    userAgent:'Mozilla/5.0 Chrome/142.0.0.0 Safari/537.36 Electron/39.0.0'};
  let context;
  try {
    async function open() {
      context=await chromium.launchPersistentContext(path.join(scratch,'chrome'),options);
      const page=await context.newPage();
      page.setDefaultTimeout(4500);
      await page.route(/^https?:/,route=>route.abort());
      await page.addInitScript(fixture);
      const errors=[];
      await seed(page,{root,errors,language:'en'});
      return {page,errors};
    }
    const first=await open();
    const {page,errors}=first;
    const row=id=>page.locator('[data-sidebar-chat-id="'+id+'"]');
    const group=id=>page.locator('.bot-list-group[data-group-id="'+id+'"]');
    const menu=page.locator('#sidebar-layout-menu');
    const action=name=>menu.getByRole('menuitem',{name,exact:true});
    const groupOrder=()=>page.locator('.bot-list-group[data-group-id]').evaluateAll(elems=>elems.map(el=>el.dataset.groupId).filter(Boolean));
    const current=()=>page.evaluate(key=>JSON.parse(localStorage.getItem(key)),preferences);
    const editor=page.locator('#sidebar-bot-group-editor');
    const filter=page.locator('#sidebar-group-filter');
    async function collect(value) {
      await page.locator('#btn-sidebar-filter').click();
      await filter.getByRole('checkbox',{name:'Pin chats together'}).setChecked(value);
      await filter.press('Escape');
    }
    async function move(id,home) {
      await row(id).locator('.sidebar-chat-link').press('Shift+F10');
      await action('Move to group…').click();
      await editor.locator('select').selectOption(home);
      await editor.locator('[type=submit]').click();
      await editor.waitFor({state:'hidden'});
    }
    await row('release').waitFor();
    const originals = await page.evaluate(()=>JSON.stringify(window.testRooms));
    assert.equal(await group('').locator('[data-sidebar-chat-id]').count(),2);
    assert.equal(await row('private').count(),0);
    const face = page.locator('.bot-item[data-id="ui_other"] .bot-avatar-stack .ob-avatar').first();
    const target = row('release').locator('[data-shortcut=room]');
    const origin = await face.boundingBox(), destination = await target.boundingBox();
    assert(origin && destination);
    await page.mouse.move(origin.x + origin.width / 2, origin.y + origin.height / 2);
    await page.mouse.down();
    await page.mouse.move(destination.x + destination.width / 2, destination.y + destination.height / 2, {steps:8});
    assert.equal(await row('release').getAttribute('data-bot-drop-position'), null);
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('already in the chat'));
    assert.equal(await page.evaluate(() => JSON.stringify(window.testRooms)),originals);
    await move('release','eng');
    await move('asset','ops');
    assert.equal(await group('eng').locator('[data-sidebar-chat-id="release"]').count(),1,
      JSON.stringify([await current(),await page.locator('[data-sidebar-chat-id]').evaluateAll(items=>items.map(item=>[item.dataset.sidebarChatId,item.parentElement.dataset.sidebarRoomSlot])),errors]));
    await group('eng').locator('[data-collapse-sidebar-group]').click();
    await page.locator('#btn-sidebar-filter').click();
    await filter.getByRole('checkbox',{name:'Operations',exact:true}).uncheck();
    await filter.press('Escape');
    assert.equal(await row('release').count()+await row('asset').count(),0);
    await collect(true);
    await row('release').waitFor();
    assert.equal(await page.locator('#sidebar-pinned-bots + #sidebar-chat-shortcuts [data-sidebar-chat-id]').count(),2);
    assert.equal(await row('private').count(),0);
    await move('release','comms');
    assert.equal((await current()).roomHomes.release,'comms');
    if(process.env.OPENBOT_SIDEBAR_CHAT_EVIDENCE)await page.screenshot({path:path.join(process.env.OPENBOT_SIDEBAR_CHAT_EVIDENCE,'r16-collected.png')});
    await page.locator('[data-sidebar-collected-more]').click();
    await action('Stop pinning chats together').click();
    await group('comms').locator('[data-sidebar-chat-id="release"]').waitFor();
    assert.equal(await row('asset').count(),0);
    await page.locator('#btn-sidebar-filter').click();
    await filter.getByRole('checkbox',{name:'Operations',exact:true}).check();
    await filter.press('Escape');
    await row('asset').waitFor();
    await group('studio').locator('[data-collapse-sidebar-group]').click({button:'right'});
    assert.equal(await action('Move up').isDisabled(),true);
    assert.equal(await action('Move down').isDisabled(),true);
    await menu.press('Escape');
    await group('ops').locator('[data-collapse-sidebar-group]').press('Alt+ArrowUp');
    assert.deepEqual(await groupOrder(),['studio','ops','eng','comms']);
    await group('ops').locator('[data-group-drag]').dragTo(group('comms'),{targetPosition:{x:24,y:36}});
    assert.deepEqual(await groupOrder(),['studio','eng','comms','ops']);
    await group('ops').locator('[data-collapse-sidebar-group]').press('Shift+F10');
    await action('Dissolve group…').click();
    await editor.getByRole('button',{name:'Dissolve group'}).click();
    await group('').locator('[data-sidebar-chat-id="asset"]').waitFor();
    assert.equal((await current()).roomHomes.asset,undefined);
    assert.equal(await page.evaluate(()=>JSON.stringify(window.testRooms)),originals);
    await row('asset').locator('.sidebar-chat-link').press('Shift+F10');
    await action('Merge chats…').click();
    const picker=page.locator('#sidebar-room-merge-picker');
    // Only the other authorized room is eligible, even with the same visible title.
    assert.equal(await picker.locator('.ob-bot-drag__candidate').count(),1);
    await picker.locator('.ob-bot-drag__candidate').click();
    await picker.waitFor({state:'detached'});
    await group('comms').locator('[data-sidebar-chat-id="merged"]').waitFor();
    const calls=await page.evaluate(()=>window.testMergeCalls);
    assert.deepEqual(calls.map(input=>[input.sourceRoomId,input.targetRoomId,input.requestId,!!input.verifyOnly]),[
      ['asset','release',calls[0].requestId,false],['asset','release',calls[0].requestId,true]]);
    assert.equal(await page.evaluate(()=>JSON.stringify(window.testRooms.filter(record=>record.id!=='merged'))),originals);
    assert.equal(await row('merged').count(),1);
    await collect(true);
    const layout=await current();
    assert.equal(layout.roomHomes.release,'comms');
    assert.equal(layout.roomHomes.merged,'comms');
    assert.deepEqual(errors,[]);
    await context.close();
    const cold=await open();
    await cold.page.locator('#sidebar-chat-shortcuts [data-sidebar-chat-id="merged"]').waitFor();
    assert.equal(await cold.page.locator('[data-sidebar-chat-id]').count(),3);
    assert.deepEqual(await cold.page.evaluate(key=>JSON.parse(localStorage.getItem(key)),preferences),layout);
    assert.deepEqual(await cold.page.evaluate(()=>window.testMergeCalls),[]);
    // Verify bottom placement default, 1-click hide/show all, and dissolve modal.
    await cold.page.locator('#btn-sidebar-filter').click();
    await cold.page.locator('#sidebar-group-filter [data-sidebar-collect-rooms]').setChecked(false);
    await cold.page.locator('#sidebar-group-filter').press('Escape');
    const cMenu = cold.page.locator('#sidebar-layout-menu');
    const cAction = name => cMenu.getByRole('menuitem', {name, exact:true});
    await cold.page.locator('[data-sidebar-chat-id="asset"] .sidebar-chat-link').press('Shift+F10');
    await cAction('Hide all group chats').click();
    await cold.page.locator('[data-sidebar-rooms-hidden-bar]').waitFor({state:'visible'});
    assert.equal(await cold.page.locator('[data-sidebar-chat-id]').count(),0);
    await cold.page.locator('[data-sidebar-show-all-rooms]').click();
    await cold.page.locator('[data-sidebar-chat-id="asset"]').waitFor({state:'visible'});
    await cold.page.locator('[data-sidebar-chat-id="asset"] .sidebar-chat-link').press('Shift+F10');
    await cAction('Dissolve chat…').click();
    const dissolveDialog = cold.page.locator('dialog#sidebar-room-dissolve-dialog[open]');
    await dissolveDialog.waitFor({state:'visible'});
    await cold.page.locator('#sidebar-room-dissolve-confirm').click();
    await dissolveDialog.waitFor({state:'hidden'});
    assert.equal(await cold.page.locator('[data-sidebar-chat-id="asset"]').count(),0);
    assert.equal((await cold.page.evaluate(()=>window.testDissolveCalls)).length,1);
    assert.deepEqual(cold.errors,[]);
    console.log('PASS functional room homes, duplicate names, collapsed and hidden groups, collection, editing while collected, revoke filtering, menu/keyboard/drag ordering, pin boundaries, dissolving group, bottom group chats default, hide all/show chats, dissolve group chat, durable recovery after lost merge acknowledgement, source histories, clean Chromium restart.');
  } finally {
    if (context) await context.close();
    fs.rmSync(scratch,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
