#!/usr/bin/env node
'use strict';
// Real source Electron/IPC/timer, isolated data and loopback models only.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const http = require('node:http');
const { _electron } = require('playwright-core');
const { seed, write, until, sleep, gracefulClose } = require('./org-chart-fixtures');
const { more } = require('./ui-helpers');
const { fingerprint } = require('../src/build-fingerprint');
const { openMeetingScheduleService, FILE_NAME } = require('../src/meeting-schedule-service');
const root = path.resolve(__dirname, '..');
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-meeting-schedules-evidence-')));
if (fs.existsSync(path.join(output, 'verification.json'))) throw Error('Use a new evidence output');
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-meeting-schedules-owned-'));
const home = path.join(owned, 'data'), userHome = path.join(owned, 'user');
const checks = [], errors = [], requests = [], screenshots = [], exits = [], identities = [];
let app, page, server, failure, modelError, originalBots, originalConfig, originalSecrets;
const sourceStart = fingerprint(root);
const ui = { modal: '#ob-meetings-dialog', new: '#ob-meetings-new', title: '#ob-meetings-new-title',
  topic: '#ob-meetings-new-topic', chair: '#ob-meetings-new-chair', timing: '#ob-meetings-new-timing',
  first: '#ob-meetings-new-start', submit: '#ob-meetings-new-submit', cancel: '#ob-meetings-schedule-cancel' };
const record = name => { checks.push(name); console.log('PASS ' + name); };
const localMinute = date => { const p = n => String(n).padStart(2, '0'); return date.getFullYear()+'-'+p(date.getMonth()+1)+'-'+p(date.getDate())+'T'+p(date.getHours())+':'+p(date.getMinutes()); };
const isoMinute = value => new Date(Math.floor(value / 60000) * 60000).toISOString();
async function invoke(method, input) { return page.evaluate(({ method, input }) => window.grokbot[method](input), { method, input }); }
const state = () => invoke('meetingScheduleState');
async function shot(name) { await page.screenshot({ path: path.join(output, name+'.png') }); screenshots.push(name+'.png'); }
async function launch(label) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_|ELECTRON_RUN_AS_NODE|NODE_OPTIONS)/.test(k) || /(?:API_KEY|TOKEN|SECRET|PASSWORD|BASE_URL)$/.test(k)) delete env[k];
  Object.assign(env, { HOME: userHome, OPENBOT_USERDATA: home, PATH: '/usr/bin:/bin' });
  app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env, timeout: 45000 });
  page = await app.firstWindow(); page.setDefaultTimeout(10000); page.on('pageerror', e => errors.push(e.message));
  await page.locator('#chat-input').waitFor();
  await (await app.browserWindow(page)).evaluate(w => w.setSize(1440, 940));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  const identity = await app.evaluate(({ app }) => ({ home: app.getPath('userData'), path: app.getAppPath(), pid: process.pid, packaged: app.isPackaged }));
  assert.equal(identity.home, home); assert.equal(identity.path, root); assert.equal(identity.packaged, false); identities.push({ label, ...identity });
}
async function close(label) {
  if (!app) return;
  const running = app, pid = running.process().pid;
  const proof = await gracefulClose(running, output);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  exits.push({ label, ...proof }); app = null; page = null;
}
async function openRoom() {
  await more(page, '#btn-meetings'); await page.locator(ui.modal).waitFor({ state: 'visible' });
  await until(async () => !(await page.locator('#ob-meetings-status').innerText()).includes('正在读取'), 'room initial state');
}
async function fillNew(title, repeat, startsAt) {
  await page.locator(ui.new).click(); await page.locator(ui.title).fill(title);
  await page.locator(ui.topic).fill('OWNED_SCHEDULE_TOPIC: 请各自提出一个建议，再由主持人形成方案。');
  for (const botId of ['verify','build']) await page.locator('.ob-meetings-participant-option input[value="'+botId+'"]').check();
  await page.locator(ui.chair).selectOption('verify'); await page.locator(ui.timing).selectOption(repeat);
  await page.locator(ui.first).fill(localMinute(new Date(startsAt)));
}
async function createUI(title, repeat, startsAt) {
  await fillNew(title, repeat, startsAt); await page.locator(ui.submit).click();
  const created = await until(async () => (await state()).schedules.find(s => s.title === title), 'schedule created '+title);
  await until(async () => await page.locator('#ob-meetings-schedule-detail h3').textContent().catch(()=>null) === title, 'created schedule detail '+title);
  return created;
}
function respond(res, body, answer) {
  if (body.stream) { res.writeHead(200, {'Content-Type':'text/event-stream'}); res.end('data: '+JSON.stringify({choices:[{delta:{content:answer},finish_reason:'stop'}],usage:{prompt_tokens:5,completion_tokens:3,total_tokens:8}})+'\n\ndata: [DONE]\n\n'); }
  else { res.writeHead(200, {'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{message:{role:'assistant',content:answer},finish_reason:'stop'}],usage:{prompt_tokens:5,completion_tokens:3,total_tokens:8}})); }
}
async function model() {
  server = http.createServer(async (req,res) => {
    try {
      let raw='';for await(const chunk of req)raw+=chunk; const body=JSON.parse(raw);const wire=JSON.stringify(body.messages||[]);
      assert.equal(req.method,'POST');assert.equal(req.url,'/v1/chat/completions');assert.equal(req.headers.authorization,'Bearer OWNED_GRAPH_LOOPBACK_KEY');assert(!body.tools?.length);
      assert(!/OWNED_PRIVATE_(?:CHAT|MEMORY|SUMMARY|FILE|SKILL)_/.test(wire));
      let context;for(const m of body.messages||[]) {try{const value=JSON.parse(m.content);if(value.meeting&&Array.isArray(value.transcript))context=value;}catch{}}
      assert(context);const botId=/当前发言 Bot：([A-Za-z0-9_-]+)/.exec(wire)?.[1];assert(['verify','build'].includes(botId));
      const summary=wire.includes('你是本会主持人');const answer=summary?'OWNED_SCHEDULE_FINAL_PROPOSAL':'OWNED_SCHEDULE_REPLY_'+botId;
      requests.push({meetingId:context.meeting.id,botId,summary,model:body.model,answer});respond(res,body,answer);
    } catch(e) {modelError ||= e;if(!res.headersSent)res.writeHead(500,{'Content-Type':'application/json'});res.end('{"error":{"message":"owned schedule fixture failed"}}');}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
}
(async()=>{
  try {
    await model();fs.mkdirSync(userHome,{recursive:true,mode:0o700});seed(home,'http://127.0.0.1:'+server.address().port+'/v1');
    const data=JSON.parse(fs.readFileSync(path.join(home,'bots.json')));for(const bot of data.bots)bot.messages=[{role:'user',text:'OWNED_PRIVATE_CHAT_'+bot.id,ts:100}];write(path.join(home,'bots.json'),data);
    write(path.join(home,'secrets.json'),{});originalBots=data.bots;originalConfig=fs.readFileSync(path.join(home,'config.json'));originalSecrets=fs.readFileSync(path.join(home,'secrets.json'));
    await launch('initial');assert(!fs.existsSync(path.join(home,'meeting-schedules')));await openRoom();
    assert.deepEqual((await state()).schedules,[]);assert(!fs.existsSync(path.join(home,'meeting-schedules')));assert.equal(requests.length,0);
    assert(!/临时召集/.test(await page.locator('#ob-meetings-subtitle').innerText()));record('room opens without creating schedule storage or starting a Bot');
    const future=Date.now()+86400000*3;
    await fillNew('每周方案评审','weekly',isoMinute(future));await shot('01-weekly-form-light');
    await page.locator('#ob-meetings-close').click();await openRoom();await page.locator(ui.new).click();
    assert.equal(await page.locator(ui.title).inputValue(),'每周方案评审');assert.equal(await page.locator(ui.timing).inputValue(),'weekly');
    assert.equal(await page.locator(ui.first).inputValue(),localMinute(new Date(isoMinute(future))));
    await page.locator(ui.submit).click();const weekly=await until(async()=>(await state()).schedules.find(s=>s.title==='每周方案评审'),'weekly persisted');
    assert.equal(weekly.repeat,'weekly');assert.equal(weekly.timeZone,Intl.DateTimeFormat().resolvedOptions().timeZone);assert.equal(weekly.startsAt,isoMinute(future));assert.equal(requests.length,0);
    await until(async()=>await page.locator('#ob-meetings-schedule-detail h3').textContent().catch(()=>null)==='每周方案评审','weekly detail mounted');
    record('weekly draft survives closing/reopening and persists time zone and first occurrence without model calls');
    const monthly=await createUI('每月复盘','monthly',isoMinute(future+86400000));assert.equal(monthly.repeat,'monthly');
    await page.locator(ui.cancel).click();await until(async()=>(await state()).schedules.find(s=>s.id===monthly.id).status==='cancelled','monthly cancel durable');
    await page.emulateMedia({colorScheme:'dark'});await shot('02-monthly-cancelled-dark');record('monthly appointment is configured and cancelled through the real UI');
    await fillNew('过去时间保留草稿','once',isoMinute(Date.now()-86400000));
    const before=(await state()).schedules.length;await page.locator(ui.submit).click();await until(async()=>
      /未来|晚于|之后/.test(await page.locator('#ob-meetings-status').innerText()) ||
      await page.locator(ui.first).evaluate(e=>!e.checkValidity()&&Boolean(e.validationMessage)), 'past time rejected');
    assert.equal(await page.locator(ui.title).inputValue(),'过去时间保留草稿');assert.equal((await state()).schedules.length,before);record('past time fails explicitly without losing draft or creating a schedule');
    await page.locator(ui.timing).selectOption('now');await page.locator(ui.submit).click();
    await until(async()=>(await invoke('meetingState')).meetings.some(m=>m.title==='过去时间保留草稿'),'immediate meeting after invalid schedule draft');
    assert.equal(requests.length,0);record('switching an invalid appointment draft to immediate meeting does not leave a hidden invalid time control blocking submit');
    const due=isoMinute(Math.ceil((Date.now()+20000)/60000)*60000);
    await fillNew('到点自动开会','once',due);await page.locator(ui.submit).click();
    const once=await until(async()=>(await state()).schedules.find(s=>s.title==='到点自动开会'),'once schedule created');assert.equal(once.repeat,'once');assert.equal(once.startsAt,due);
    await shot('03-once-scheduled-dark');console.log('WAIT_REAL_SCHEDULE '+due);
    const finished=await until(async()=>{const s=(await state()).schedules.find(s=>s.id===once.id);return s.occurrences.find(o=>o.status==='completed')?s:false;},'real host timer discussion and summary',130000);
    const occurrence=finished.occurrences.find(o=>o.status==='completed');const room=await invoke('meetingView',{meetingId:occurrence.meetingId});
    assert.equal(room.meeting.status,'closed');assert.equal(room.proposal.text,'OWNED_SCHEDULE_FINAL_PROPOSAL');assert.equal(room.messages.filter(m=>m.role==='assistant').length,2);
    assert.equal(requests.length,3);assert.deepEqual(requests.map(r=>[r.botId,r.summary]),[['verify',false],['build',false],['verify',true]]);assert.equal(new Set(requests.map(r=>r.meetingId)).size,1);assert(!modelError);record('actual wall-clock host timer starts a distinct meeting, two Bot utterances and one chair summary archive');
    await page.locator('[data-schedule-id="'+once.id+'"]').click();await shot('04-once-completed-dark');
    await (await app.browserWindow(page)).evaluate(w=>w.setSize(980,780));await shot('05-compact-schedule-dark');
    assert(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
    await close('before-restart');await launch('restored');await openRoom();
    const restored=await state();assert.equal(restored.schedules.find(s=>s.id===weekly.id).status,'active');assert.equal(restored.schedules.find(s=>s.id===monthly.id).status,'cancelled');assert.deepEqual(restored.schedules.find(s=>s.id===once.id).occurrences,finished.occurrences);
    await sleep(1500);assert.equal(requests.length,3);record('normal restart restores weekly and cancelled plans and does not repeat a completed meeting');
    const cdp=await app.context().newCDPSession(page);await cdp.send('Emulation.setTimezoneOverride',{timezoneId:'America/Los_Angeles'});
    await page.locator('[data-schedule-id="'+weekly.id+'"]').click();
    const expectedZoned=await page.evaluate(s=>new Date(s.nextAt).toLocaleString([],{year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',timeZone:s.timeZone}),weekly);
    assert((await page.locator('#ob-meetings-schedule-detail').innerText()).includes(expectedZoned));
    assert((await page.locator('.ob-meetings-schedule-timezone').innerText()).includes(weekly.timeZone));
    assert.equal((await state()).schedules.find(s=>s.id===weekly.id).startsAt,weekly.startsAt);
    await cdp.send('Emulation.setTimezoneOverride',{timezoneId:''});await cdp.detach();record('changing renderer time zone preserves the appointment display time and labelled stored time zone');
    await close('before-missed-fixture');
    // A controlled overdue appointment created via the real service API while
    // Electron is stopped. This is not a claim of physical sleep/crash testing.
    const fakeNow=Date.now()-86400000;
    const missedService=await openMeetingScheduleService({home:path.join(home,'meeting-schedules'),now:()=>fakeNow,getBots:()=>originalBots,runMeeting:async()=>{throw Error('Fixture must not dispatch');}});
    const missed=await missedService.create({title:'离线错过会议',topic:'OWNED_MISSED_SCHEDULE',participantBotIds:['verify','build'],chairBotId:'verify',repeat:'once',startsAt:isoMinute(fakeNow+60000),timeZone:'Asia/Shanghai',requestId:'owned-controlled-missed'});await missedService.close();
    await launch('overdue-recovery');await openRoom();const missedPlan=(await state()).schedules.find(s=>s.id===missed.scheduleId);assert(missedPlan.occurrences.some(o=>o.status==='missed'&&!o.meetingId));assert.equal(requests.length,3);
    await page.locator('[data-schedule-id="'+missed.scheduleId+'"]').click();await shot('06-missed-schedule-light');record('controlled overdue restart records missed occurrence without catch-up or another model call');
    const saved=JSON.parse(fs.readFileSync(path.join(home,'bots.json')));assert.deepEqual(saved.bots.map(b=>({id:b.id,messages:b.messages,memory:b.memory})),originalBots.map(b=>({id:b.id,messages:b.messages,memory:b.memory})));
    assert(fs.readFileSync(path.join(home,'config.json')).equals(originalConfig));assert(fs.readFileSync(path.join(home,'secrets.json')).equals(originalSecrets));assert(!fs.existsSync(path.join(home,'org-workspaces')));assert.equal(errors.length,0);assert(!modelError);record('ordinary Bot history, private memory and configuration bytes remain unchanged; no organization created');
    assert.deepEqual(fingerprint(root),sourceStart);
  }catch(e){failure=e;console.error(e.stack);if(page){
    await shot('failure').catch(()=>{});
    try { write(path.join(output,'failure-state.json'), await page.evaluate(()=>({
      schedules:window.OpenBotMeetings.getSchedules(),
      main:document.querySelector('#ob-meetings-main')?.innerText,
      dialog:document.querySelector('#ob-meetings-dialog')?.innerText,
      selected:[...document.querySelectorAll('[aria-current="true"]')].map(e=>({id:e.id,...e.dataset}))
    }))); } catch(_) {}
  }}
  finally{
    if(app)try{await close('final');}catch(e){failure ||= e;console.error('Normal exit failed; no signals used',e.message);}
    if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    if(!app)fs.rmSync(owned,{recursive:true,force:true});
    const receipt={ok:!failure,sourceSha256:sourceStart.sourceSha256,inputs:Object.keys(sourceStart.files).length,checks,passed:checks.length,errors,modelError:modelError?.message,requests,screenshots,identities,exits,ownedProfilesRemoved:!fs.existsSync(owned),sourceFrozen:JSON.stringify(fingerprint(root))===JSON.stringify(sourceStart),installedAppTouched:false,paidModelCalls:0,failure:failure?.message};
    write(path.join(output,'verification.json'),receipt);console.log(JSON.stringify({ok:receipt.ok,passed:receipt.passed,failure:receipt.failure}));if(failure)process.exitCode=1;
  }
})();
