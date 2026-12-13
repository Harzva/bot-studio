'use strict';
// Headless production renderer + real page coordinator/services in an isolated
// profile. This is a browser integration check, not installed-App acceptance.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { openMeetingService } = require('../src/meeting-service');
const { createTemporaryBotPages } = require('../src/temporary-bot-pages');
const root = path.resolve(__dirname, '..');
const output = process.env.OPENBOT_TEMPORARY_UI_OUT;
if (!output || !path.isAbsolute(output)) throw new Error('Set an owned absolute OPENBOT_TEMPORARY_UI_OUT');
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'temporary-ui-'));
const bots = ['brain','writer','guest'].map(id => ({ id, name: id === 'guest' ? '临时顾问' : id, avatar: 'orbit', color: '#0866d5', model: 'fixture', harness: 'legacy' }));
let page, browser, organization, meetings;
const sender = {}, events = [], checks = [];
async function changed(name) { if (page && !page.isClosed()) await page.evaluate(name => window.testChanges?.[name]?.forEach(fn => fn()), name).catch(() => {}); }
async function verify(name, fn) { await fn(); checks.push(name); }
(async () => {
  organization = await openOrgWorkspaceService({ home: path.join(home, 'org'), getBots: () => bots, getPrimaryBotId: () => 'brain',
    runText: async () => { throw new Error('UI checks must not call a model'); }, onChanged: () => { changed('org'); } });
  meetings = await openMeetingService({ home: path.join(home, 'meetings'), getBots: () => bots,
    runText: async () => { throw new Error('UI checks must not call a model'); }, onChanged: () => { changed('meetings'); } });
  const space = organization.createSpace({ name: '工程空间', leaderBotId: 'writer', memberBotIds: ['writer'] }).spaces[0];
  const meeting = await meetings.create({ title: '协作会议', topic: '讨论方案', participantBotIds: ['brain','writer'], chairBotId: 'brain', requestId: 'create_ui' });
  const pages = createTemporaryBotPages({ getOrganization: () => organization, getMeetings: () => meetings, getWorkspace: () => { throw new Error('no project in this check'); } });
  browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  page = await browser.newPage({ viewport: { width: 1380, height: 900 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.exposeFunction('hostCall', async (name, args) => {
    events.push({ name, args });
    try {
      if (name === 'enter') return await pages.enter(sender, args);
      if (name === 'join') return await pages.join(sender, args);
      if (name === 'leave') return await pages.leave(sender, args);
      if (name === 'orgState') return organization.state();
      if (name === 'orgView') return organization.view(args);
      if (name === 'meetingState') return meetings.state();
      if (name === 'meetingView') return meetings.view(args);
      throw new Error(name);
    } catch(error) { return { ok: false, code: error.code, message: error.message }; }
  });
  await page.setContent('<html><head></head><body><aside id="bot-list"><div class="bot-item" style="position:relative;display:flex;width:170px;height:50px;margin:20px"><button class="bot-select" style="position:absolute;inset:0;z-index:1;opacity:0">选择顾问</button><span class="bot-avatar-stack" id="guest-source" data-bot-drag-id="guest"><span class="avatar" style="background:#dceafa">顾问</span></span><span>临时顾问</span></div></aside><button id="outside">其他页面</button><div id="mount"></div></body></html>');
  for(const file of ['openbot-org-workspaces.css','openbot-meetings.css','openbot-interactions.css','openbot-bot-drag.css']) await page.addStyleTag({ path: path.join(root,'renderer',file) });
  await page.addStyleTag({content:'body{margin:0;background:#f5f5f7;color:#222;font:14px system-ui}#mount{height:760px;margin:0 20px}[hidden]{display:none!important}'});
  for(const file of ['openbot-bot-drag.js','openbot-temporary-bots.js','openbot-org-workspaces.js','openbot-meetings.js']) await page.addScriptTag({path:path.join(root,'renderer',file)});
  await page.evaluate(({bots,space}) => {
    window.testChanges = {org:[],meetings:[]};
    window.testBridge = { temporaryBotEnter: args => hostCall('enter',args), temporaryBotJoin: args => hostCall('join',args), temporaryBotLeave: args => hostCall('leave',args),
      orgWorkspaceState: () => hostCall('orgState'), orgWorkspaceView: args => hostCall('orgView',args),
      onOrgWorkspaceChanged: fn => testChanges.org.push(fn), meetingState: () => hostCall('meetingState'), meetingView: args => hostCall('meetingView',args),
      onMeetingsChanged: fn => testChanges.meetings.push(fn) };
    window.testErrors=[];window.sourceClicks=0;document.querySelector('.bot-select').addEventListener('click',()=>sourceClicks++);
    OpenBotTemporaryBots.init({bridge:testBridge,getBots:()=>bots,onError:error=>testErrors.push(String(error))});
    OpenBotOrgWorkspaces.init({bridge:testBridge});
    OpenBotMeetings.init({bridge:testBridge});
    OpenBotOrgWorkspaces.mountInline({host:document.getElementById('mount'),spaceId:space.id,botId:'writer'});
  }, { bots, space });
  await page.locator('.bot-temporary-invite').waitFor();
  await verify('picker uses real service; guest appears only after host join', async () => {
    await page.locator('.bot-temporary-invite').click();
    await page.locator('[data-bot-candidate-id="guest"]').click();
    await page.locator('.ob-bot-drag__dialog').waitFor({state:'hidden'});
    await page.waitForFunction(() => document.querySelector('#org-workspaces-bot')?.textContent.includes('临时顾问 · 临时'));
    assert.deepEqual(organization.state().spaces[0].temporaryBotIds,['guest']);
    assert.deepEqual(organization.organizationSnapshot().spaces[0].memberBotIds,['writer']);
    await page.screenshot({path:path.join(output,'space-guest.png')});
  });
  await verify('closing the actual space page revokes; reopening cannot restore guest', async () => {
    await page.evaluate(() => OpenBotOrgWorkspaces.unmountInline());
    await page.waitForFunction(() => !Array.from(document.querySelectorAll('[data-bot-page]')).some(node=>node.getClientRects().length));
    await new Promise(resolve => setTimeout(resolve,100));
    assert.deepEqual(organization.state().spaces[0].temporaryBotIds,[]);
    await page.evaluate(space => OpenBotOrgWorkspaces.mountInline({host:document.getElementById('mount'),spaceId:space.id,botId:'writer'}),space);
    await page.locator('.bot-temporary-invite').waitFor();
    assert.deepEqual(organization.state().spaces[0].temporaryBotIds,[]);
  });
  await verify('real pointer drag invokes host once and Escape cancels without joining', async () => {
    const source = await page.locator('#guest-source').boundingBox(), target = await page.locator('[data-bot-drop-kind="space"]').boundingBox();
    const before = events.filter(event=>event.name==='join').length;
    await page.mouse.move(source.x+20,source.y+20);await page.mouse.down();await page.mouse.move(target.x+50,target.y+180,{steps:12});
    await page.keyboard.press('Escape');await page.mouse.up();
    assert.equal(events.filter(event=>event.name==='join').length,before);assert.equal(await page.evaluate(()=>sourceClicks),0);
    await page.mouse.move(source.x+20,source.y+20);await page.mouse.down();await page.mouse.move(target.x+50,target.y+180,{steps:12});
    const first=await page.locator('.ob-bot-drag__ghost').evaluate(node=>node.style.left);
    await page.mouse.move(target.x+140,target.y+190,{steps:8});await page.waitForTimeout(80);
    assert.notEqual(await page.locator('.ob-bot-drag__ghost').evaluate(node=>node.style.left),first);
    await page.screenshot({path:path.join(output,'space-drag-active.png')});
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-bot')?.textContent.includes('临时顾问 · 临时'));
    assert.equal(events.filter(event=>event.name==='join').length,before+1);
  });
  await verify('opening meeting leaves the underlying space; meeting close removes its guest', async () => {
    await page.evaluate(meetingId => OpenBotMeetings.open({meetingId}),meeting.meetingId);
    await page.locator('.ob-meetings-meeting .bot-temporary-invite').waitFor();
    assert.deepEqual(organization.state().spaces[0].temporaryBotIds,[]);
    await page.locator('.ob-meetings-meeting .bot-temporary-invite').click();
    await page.locator('[data-bot-candidate-id="guest"]').click();
    await page.locator('.ob-bot-drag__dialog').waitFor({state:'hidden'});
    assert.deepEqual(meetings.view({meetingId:meeting.meetingId}).meeting.temporaryBotIds,['guest']);
    await page.screenshot({path:path.join(output,'meeting-guest.png')});
    await page.evaluate(() => OpenBotMeetings.close());
    await new Promise(resolve => setTimeout(resolve,100));
    assert.deepEqual(meetings.view({meetingId:meeting.meetingId}).meeting.temporaryBotIds,[]);
  });
  assert.deepEqual(errors,[]);assert.deepEqual(await page.evaluate(()=>testErrors),[]);
  await pages.release(sender);
  fs.writeFileSync(path.join(output,'result.json'),JSON.stringify({ok:true,evidence:'headless browser + real isolated services, no model or installed App',checks,events,errors},null,2));
})().catch(error => {fs.writeFileSync(path.join(output,'failure.json'),JSON.stringify({message:error.message,stack:error.stack,checks,events},null,2));console.error(error);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();if(organization)await organization.close();if(meetings)await meetings.close();});
