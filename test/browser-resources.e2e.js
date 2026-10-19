#!/usr/bin/env node
'use strict';
// Real Chromium + Node HTTP API, with an owned model protocol/website fixture.
// No external model, website account, or production Node is used.
const assert = require('assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const executablePath = process.env.OPENBOT_TEST_BROWSER_EXECUTABLE;
assert(executablePath, 'Set OPENBOT_TEST_BROWSER_EXECUTABLE explicitly');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-lifetime-'));
const report = { platform: process.platform, architecture: process.arch, results: [], modelRequests: [], actions: {}, paidCalls: 0 };
const held = new Map(), rounds = new Map(); let fixtureBase, current, heartbeat;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await fn(); if (result) return result; await sleep(40); }
  throw new Error('Timeout: '+label);
}
function pass(name) { report.results.push({ name, ok: true }); console.log('PASS | '+name); }
const tool = (job, name, args) => ({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [
  { id: job+'_'+name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
const fixture = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://fixture');
    if (url.pathname === '/v1/chat/completions') {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw), instruction = body.messages.find(m => m.role === 'user' && typeof m.content === 'string').content;
      const botId = /BOT=([a-z0-9_]+)/.exec(instruction)[1], job = /JOB=([A-Z0-9_]+)/.exec(instruction)[1];
      const step = rounds.get(job) || 0; rounds.set(job, step+1); report.modelRequests.push({ botId, job, step });
      let response;
      if (step === 0) response = tool(job, 'screen_open', { botId, url: fixtureBase+'/page/'+botId });
      else if (job.includes('CLICK') && step === 1) response = tool(job, 'screen_click', { botId, x: 75, y: 40 });
      else if (job.includes('HOLD')) { const state = { closed: false }; held.set(job, state); res.on('close', () => { state.closed = true; }); return; }
      else response = { choices: [{ message: { role: 'assistant', content: botId+' owned browser verified' } }] };
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(response)); return;
    }
    if (url.pathname.startsWith('/action/')) {
      const id = url.pathname.split('/').pop(); report.actions[id] = (report.actions[id] || 0)+1;
      res.end('ok'); return;
    }
    const id = url.pathname.split('/').pop();
    const headers = { 'Content-Type': 'text/html; charset=utf-8' };
    if (url.pathname.startsWith('/login/')) headers['Set-Cookie'] = 'owned_login='+id+'; Max-Age=3600; HttpOnly; SameSite=Lax; Path=/';
    res.writeHead(200, headers);
    res.end('<!doctype html><title>Owned browser '+id+'</title><style>body{margin:0}button{position:absolute;left:20px;top:20px;width:180px;height:50px}</style>'+
      '<button data-count="0">Owned action</button><script>'+ (url.pathname.startsWith('/login/') ? 'localStorage.setItem("owned_login",'+JSON.stringify(id)+');' : '')+
      'document.querySelector("button").onclick=()=>{document.querySelector("button").setAttribute("data-count","1");fetch("/action/'+id+'",{method:"POST"})};</script>');
  } catch (e) { res.writeHead(500); res.end(String(e)); }
});
async function boot(idleMs = 60000) {
  const runtime = new NodeRuntime({ home, startChannels: false });
  if (!runtime.state.bots.some(b => b.id === 'bot_0')) {
    runtime.replaceState({ bots: Array.from({ length: 20 }, (_, i) => ({ id: 'bot_'+i, name: 'Bot '+i,
      model: 'owned-model', providerId: 'owned', harness: 'legacy', toolsEnabled: true, executionLocation: 'node',
      messages: [], files: [], skills: [], channels: {}, memory: { journal: [] } })), shared: { files: [], skills: [] }, primaryBotId: 'bot_0' });
    runtime.config.upsertProfile({ id: 'owned', name: 'Owned fixture', apiKey: 'fixture-only-not-a-provider-key', baseUrl: fixtureBase+'/v1', model: 'owned-model' });
  }
  const server = createNodeServer({ runtime, rateLimit: 0, execution: { executablePath, maxActiveBrowsers: 2, browserIdleMs: idleMs } });
  const bound = await server.listen(0, '127.0.0.1');
  const n = { runtime, server, execution: runtime.execution, sessionId: '', decided: new Set() };
  n.call = async (route, body) => {
    const response = await fetch('http://127.0.0.1:'+bound.port+'/api/v1/execution/'+route,
      { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer '+runtime.token, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const value = await response.json(); assert(response.ok && value.ok, JSON.stringify(value)); return value;
  };
  n.sessionId = (await n.call('session/open', { clientId: 'owned-resource-test' })).sessionId;
  n.target = screen => ({ sessionId: n.sessionId, ...Object.fromEntries(['hostId','screenDriverId','screenId','generation','inputRevision'].filter(k => screen[k] !== undefined).map(k => [k,screen[k]])) });
  n.screen = (id, command, fields = {}) => n.call('screens/'+id+'/'+command, { sessionId: n.sessionId, ...fields });
  n.open = async (id, url) => n.screen(id, 'open', { ...n.target(await n.screen(id, 'status')), url });
  n.control = async (id, command) => n.screen(id, 'control', { ...n.target(await n.screen(id, 'status')), command });
  n.submit = async (id, job) => (await n.call('tasks', { sessionId: n.sessionId, requestId: job, botId: id, mode: 'browser',
    instruction: 'BOT='+id+' JOB='+job+' 查看自己的网页并报告标题。'+(job.includes('CLICK') ? '点击最多1次。确认按钮属性data-count为1。' : '') })).task;
  n.stop = () => server.close();
  heartbeat = setInterval(async () => {
    try {
      await n.call('session/heartbeat', { sessionId: n.sessionId });
      for (const a of n.execution.pendingApprovals()) {
        if (n.decided.has(a.id)) continue; n.decided.add(a.id);
        await n.call('approvals', { sessionId: n.sessionId, id: a.id, decision: 'approve' });
      }
    } catch (e) { if (!n.stopped) n.error = e; }
  }, 60);
  n.end = async () => { n.stopped = true; clearInterval(heartbeat); await n.stop(); };
  current = n; return n;
}
async function loginCheck(n, id, expected) {
  const win = n.execution.browserWindows.windows.get(id); await win._ready;
  const cookies = await win._context.cookies(fixtureBase);
  assert.equal(cookies.find(c => c.name === 'owned_login')?.value, expected);
  assert.equal(await win._page.evaluate(() => localStorage.getItem('owned_login')), expected);
}
(async () => {
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve)); fixtureBase = 'http://127.0.0.1:'+fixture.address().port;
  let n = await boot(500);
  assert.equal(n.runtime.state.bots.length, 20); assert.equal(n.execution.resources.describe().active, 0);
  await n.open('bot_0', fixtureBase+'/login/alpha'); await n.open('bot_1', fixtureBase+'/login/beta');
  await loginCheck(n, 'bot_0', 'alpha'); await loginCheck(n, 'bot_1', 'beta');
  pass('20 Bot identities start zero browsers; two actual Chromium profiles isolate persistent cookies and localStorage');
  await sleep(1200); assert.equal(n.execution.resources.describe().active, 2);
  const overflow = await n.execution.screen('bot_2', 'open', { ...n.target(await n.screen('bot_2','status')), url: fixtureBase+'/page/bot_2' });
  assert.equal(overflow.ok, false); assert.equal(overflow.code, 'BROWSER_CAPACITY');
  const old = await n.screen('bot_0', 'capture');
  await n.control('bot_0', 'release'); await n.control('bot_1', 'release');
  await until(() => n.execution.resources.describe().reserved === 0, 'idle browsers fully exit');
  pass('Human takeover pins screens past idle timeout; explicit release permits idle process reclamation');
  await n.open('bot_0', fixtureBase+'/page/bot_0'); await loginCheck(n,'bot_0','alpha');
  const fresh = await n.screen('bot_0','status'); assert(fresh.generation > old.generation);
  await assert.rejects(n.execution.screen('bot_0','input', { ...n.target(old), action: { type:'click',x:75,y:40 } }), { code:'STALE_SCREEN' });
  pass('Reclaimed browser restores login and rejects pre-reclamation input generations');
  await n.end(); n = await boot();
  await n.open('bot_0',fixtureBase+'/page/bot_0'); await loginCheck(n,'bot_0','alpha');
  await assert.rejects(n.execution.screen('bot_0','input',{...n.target(fresh),action:{type:'click',x:75,y:40}}),{code:'STALE_SCREEN'});
  await n.open('bot_1',fixtureBase+'/page/bot_1'); await loginCheck(n,'bot_1','beta');
  const waiting = await n.submit('bot_2','QUEUED_CANCEL'); await sleep(150);
  assert.equal(n.execution.board.get(waiting.id).status,'queued');
  await n.call('tasks/'+waiting.id+'/cancel',{sessionId:n.sessionId});
  assert(!report.modelRequests.some(r=>r.job==='QUEUED_CANCEL'));
  const next = await n.submit('bot_2','AFTER_RELEASE'); await sleep(150); assert.equal(n.execution.board.get(next.id).status,'queued');
  await n.control('bot_1','release');
  await until(()=>n.execution.board.get(next.id).status==='done','queued task completes after release');
  assert.equal(n.execution.screens.status('bot_0').owner,'human');
  assert(n.execution.resources.describe().active<=2); assert.equal(n.error,undefined);
  pass('Queued cancellation invokes no model; releasing one human screen admits waiting work while another stays pinned');
  await n.end(); n=await boot();
  const first=await n.submit('bot_0','FIRST_HOLD'), second=await n.submit('bot_1','SECOND_HOLD');
  await until(()=>held.has('FIRST_HOLD')&&held.has('SECOND_HOLD'),'two tasks hold two browser slots');
  const third=await n.submit('bot_2','THIRD_READY'); await sleep(150);
  assert.equal(n.execution.board.get(third.id).status,'queued'); assert.equal(n.execution.resources.describe().active,2);
  await n.call('tasks/'+first.id+'/cancel',{sessionId:n.sessionId});
  await until(()=>held.get('FIRST_HOLD').closed,'canceled model request actually closes');
  await until(()=>n.execution.board.get(third.id).status==='done','third task uses reclaimed slot');
  assert.equal(n.execution.board.get(second.id).status,'running'); assert(n.execution.resources.describe().active<=2);
  pass('Two live tasks reserve all slots; cancellation waits for runner/process cleanup before third task admission');
  await n.call('tasks/'+second.id+'/cancel',{sessionId:n.sessionId});
  await until(()=>n.execution.board.live.size===0,'all runners stopped');
  const lost=await n.submit('bot_3','CRASH_CLICK_HOLD');
  await until(()=>held.has('CRASH_CLICK_HOLD')&&report.actions.bot_3===1,'one real browser click before crash');
  const win=n.execution.browserWindows.windows.get('bot_3');
  // A deliberately crashed browser cannot promise a CDP acknowledgement.
  // Judge the fault by the context/task/transport outcomes instead.
  void win._cdp.send('Browser.crash').catch(()=>{});
  await until(()=>n.execution.board.get(lost.id).status==='interrupted','browser crash interrupts task');
  assert.equal(n.execution.board.get(lost.id).errorCode,'BROWSER_CONTEXT_LOST');
  await until(()=>held.get('CRASH_CLICK_HOLD').closed,'crash aborts outstanding model');
  await sleep(200); assert.equal(report.actions.bot_3,1);
  const requestsBefore=report.modelRequests.length;
  const duplicate=await n.submit('bot_3','CRASH_CLICK_HOLD'); assert.equal(duplicate.id,lost.id); assert.equal(duplicate.status,'interrupted');
  pass('Actual Chromium crash interrupts task, aborts model transport, and never repeats the already-applied click');
  await n.end(); n=await boot();
  assert.equal(n.execution.board.get(lost.id).status,'interrupted');
  assert.equal((await n.submit('bot_3','CRASH_CLICK_HOLD')).status,'interrupted');
  await sleep(150); assert.equal(report.modelRequests.length,requestsBefore); assert.equal(report.actions.bot_3,1);
  await n.open('bot_0',fixtureBase+'/page/bot_0'); await loginCheck(n,'bot_0','alpha');
  pass('Reconstructed Node retains login and interrupted/deduplicated task records without replay');
  const restart=await n.submit('bot_4','RESTART_HOLD'); await until(()=>held.has('RESTART_HOLD'),'running task before restart');
  await n.end(); n=await boot(); assert.equal(n.execution.board.get(restart.id).status,'interrupted');
  assert.equal((await n.submit('bot_4','RESTART_HOLD')).status,'interrupted');
  assert.equal(rounds.get('RESTART_HOLD'),2); pass('Node shutdown/reopen marks unfinished work interrupted and retains request deduplication');
  report.ok=true;
})().catch(error=>{report.ok=false;report.error=error.stack;report.browserError=current?.execution.browserWindows?.lastError || '';
  report.tasks=current?.execution.board.tasks.map(t=>Object.fromEntries(['botId','status','errorCode','error'].map(k=>[k,t[k]])));
  report.resources=current?.execution.resources.describe();report.runs=current?.execution.history.list().runs;
  console.error(error);console.error(JSON.stringify({browserError:report.browserError,tasks:report.tasks,resources:report.resources}));process.exitCode=1;}).finally(async()=>{
  if(current&&!current.stopped)await current.end();
  fixture.closeAllConnections(); await new Promise(resolve=>fixture.close(resolve));
  fs.rmSync(home,{recursive:true,force:true});
  if(process.env.OPENBOT_BROWSER_RESOURCE_RECEIPT)fs.writeFileSync(process.env.OPENBOT_BROWSER_RESOURCE_RECEIPT,JSON.stringify(report,null,2)+'\n',{mode:0o600});
  console.log(JSON.stringify({ok:report.ok,passed:report.results.length,paidCalls:0}));
});
