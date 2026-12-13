#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright-core');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'botstudio-web.js');
const CHROME = process.env.OPENBOT_DOCS_BROWSER || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BOT_ID = 'grok-wemediabot';
const SAMPLES = [
  '整理今天的库存缺口并给我备货方案',
  '生成今日运营简报交我审批',
];

function args(argv) {
  const out = { butlerUrl: null, samples: false, task: null, workId: null, evidence: process.env.BUTLER_EVIDENCE_DIR || null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--help') out.help = true;
    else if (argv[i] === '--butler-url') out.butlerUrl = argv[++i];
    else if (argv[i] === '--samples') out.samples = true;
    else if (argv[i] === '--task') out.task = argv[++i];
    else if (argv[i] === '--work-id') out.workId = argv[++i];
    else if (argv[i] === '--out') out.evidence = argv[++i];
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  if (out.samples && out.task) throw new Error('Use --samples or --task, not both.');
  if ((out.samples || out.task) && !out.butlerUrl) throw new Error('A local --butler-url is required to send chat tasks.');
  if (out.task && (out.task.length < 1 || out.task.length > 2000)) throw new Error('--task must be 1 to 2000 characters.');
  if (out.workId && !/^job-[a-z0-9-]{1,120}$/.test(out.workId)) throw new Error('--work-id must be an existing local job id.');
  return out;
}

function safeTarget(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) || !url.port ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('The isolated WeMediaBot service must be a plain HTTP loopback origin.');
  }
  return url.origin;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise(resolve => server ? server.close(() => resolve()) : resolve());
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readBody(req, limit = 32 * 1024) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > limit) throw new Error('request_too_large');
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

async function makeFixture() {
  const approved = new Set();
  const jobPolls = new Map();
  const seenChats = [];
  const approvedCards = [
    { kind: 'work', id: 'job-review-01', title: '生成今日运营简报', brand: 'JustAgent', state: 'awaiting_review', href: 'https://invalid.test/' },
    { kind: 'work', id: 'job-blocked-02', title: '补充库存来源', brand: 'EdgeDeck', state: 'blocked', href: '/wrong' },
    { kind: 'work', id: 'job-running-03', title: '准备账号选题', brand: 'BotStudio', state: 'running', href: '/wrong' },
    { kind: 'draft', id: 'draft-04', title: '已有母稿示例', brand: 'JustAgent', href: '/wrong' },
  ];
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/api/botstudio/inbox') {
      const items = approvedCards.filter(item => !approved.has(item.id));
      return sendJson(res, 200, { ok: true, botId: BOT_ID, total: items.length, items });
    }
    if (req.method === 'POST' && u.pathname === '/api/ceo-chat') {
      const body = JSON.parse(await readBody(req));
      seenChats.push({ request_id: body.request_id, agent_id: body.agent_id, text_length: String(body.text || '').length });
      return sendJson(res, 202, { job: { id: 'job-fixture-chat', status: 'queued' } });
    }
    if (req.method === 'GET' && u.pathname === '/api/jobs/job-fixture-chat') {
      const count = (jobPolls.get('job-fixture-chat') || 0) + 1;
      jobPolls.set('job-fixture-chat', count);
      if (count < 2) return sendJson(res, 200, { job: { id: 'job-fixture-chat', status: 'running' } });
      return sendJson(res, 200, { job: { id: 'job-fixture-chat', status: 'succeeded', result: { ok: true, text: '隔离样本已完成，结果已回到 Bot Studio 会话。', model: null, external_delivery: false } } });
    }
    if (req.method === 'POST' && u.pathname === '/__fixture/approve') {
      const work = u.searchParams.get('work');
      if (!approvedCards.some(item => item.kind === 'work' && item.id === work)) return sendJson(res, 404, { ok: false });
      approved.add(work);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && u.pathname === '/') {
      const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>隔离管家工作台</title><main><h1>WeMediaBot 隔离工作台</h1><p>已打开任务 <strong id="work"></strong></p><button id="finish">完成隔离样本审批</button><p id="state" role="status"></p></main><script>const work=new URLSearchParams(location.hash.replace(/^#ceo-chat\\?/,'' )).get('work')||'';document.querySelector('#work').textContent=work;document.querySelector('#finish').onclick=async()=>{const r=await fetch('/__fixture/approve?work='+encodeURIComponent(work),{method:'POST'});if(!r.ok)throw Error('fixture approval failed');document.querySelector('#state').textContent='已完成';};</script>`;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(body);
    }
    sendJson(res, 404, { ok: false });
  });
  const port = await listen(server);
  return { server, origin: `http://127.0.0.1:${port}`, seenChats, jobPolls };
}

function makeForwarder(target, allowedTasks, receipts) {
  const allowedText = new Set(allowedTasks);
  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      const inbox = req.method === 'GET' && pathname === '/api/botstudio/inbox';
      const submit = req.method === 'POST' && pathname === '/api/ceo-chat';
      const poll = req.method === 'GET' && /^\/api\/jobs\/[\w-]+$/.test(pathname);
      const detailGet = req.method === 'GET' && [
        '/api/ceo-chat', '/api/ceo-inbox', '/api/jobs', '/api/v4-execution', '/api/v4-execution/responsibilities',
        '/api/openbot/status', '/api/repositories/promo/recommendations', '/api/operator-decisions', '/api/overview', '/api/health',
      ].includes(pathname);
      const workGet = req.method === 'GET' && /^\/api\/ceo-work\/job-[a-z0-9-]+$/.test(pathname);
      const workMediaGet = req.method === 'GET' && /^\/api\/ceo-work\/job-[a-z0-9-]+\/media$/.test(pathname);
      const assetGet = req.method === 'GET' && (pathname === '/' || /\.(?:js|mjs|css|svg|png|webp|ico|woff2)$/.test(pathname));
      if (!inbox && !submit && !poll && !detailGet && !workGet && !workMediaGet && !assetGet) return sendJson(res, 403, { error: 'route_not_allowed_in_ui_sample' });

      let raw = '';
      if (submit) {
        raw = await readBody(req);
        const payload = JSON.parse(raw);
        if (typeof payload.text !== 'string' || !allowedText.has(payload.text) ||
            payload.agent_id !== 'auto' || typeof payload.request_id !== 'string') {
          return sendJson(res, 403, { error: 'task_not_in_sample_allowlist' });
        }
        if (receipts.some(item => item.request_id === payload.request_id)) return sendJson(res, 409, { error: 'duplicate_request_id' });
        receipts.push({ request_id: payload.request_id, sample: allowedTasks.indexOf(payload.text) + 1, agent_id: payload.agent_id });
      }

      const pathAndQuery = new URL(req.url, target).pathname + new URL(req.url, target).search;
      const upstream = await fetch(target + pathAndQuery, {
        method: req.method,
        headers: submit ? { 'content-type': 'application/json' } : { accept: 'application/json' },
        body: submit ? raw : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(900000),
      });
      const body = Buffer.from(await upstream.arrayBuffer());
      if (poll || workGet) {
        try {
          const data = JSON.parse(body.toString('utf8'));
          const result = data?.job?.result || {};
          if (poll) receipts.push({ poll_id: pathname.split('/').pop(), job_status: data?.job?.status || 'unknown', result_ok: result.ok === true,
            external_delivery: result.external_delivery === true, engine: String(result.engine || '').slice(0, 32) });
        } catch { receipts.push({ job_status: 'unreadable' }); }
      }
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json', 'cache-control': 'no-store' });
      res.end(body);
    } catch {
      sendJson(res, 502, { error: 'local_bridge_unavailable' });
    }
  });
  return { server, listen: async () => `http://127.0.0.1:${await listen(server)}` };
}

function waitForServer(child, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let pending = '';
    const timer = setTimeout(() => finish(new Error('Bot Studio Web did not print its bootstrap URL.')), timeoutMs);
    const finish = (err, url) => { clearTimeout(timer); child.stdout.off('data', onData); child.off('exit', onExit); err ? reject(err) : resolve(url); };
    const onData = chunk => {
      pending += chunk.toString('utf8');
      const found = pending.split(/\r?\n/).find(line => /^http:\/\//.test(line.trim()));
      if (found) finish(null, found.trim());
      if (pending.length > 4000) pending = pending.slice(-1000);
    };
    const onExit = code => finish(new Error(`Bot Studio Web exited before startup (${code}).`));
    child.stdout.on('data', onData);
    child.once('exit', onExit);
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(resolve => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill('SIGTERM');
  });
}

async function main() {
  const cfg = args(process.argv.slice(2));
  if (cfg.help) {
    console.log('Usage: node web-replica/verify/butler-chat-browser.e2e.cjs [--out DIR] [--butler-url http://127.0.0.1:PORT] [--samples | --task TEXT] [--work-id job-…]');
    console.log('--samples sends the two approved local tasks once. --task sends one explicitly supplied task. --work-id selects an existing work card without submitting a task. Without a URL, a local fixture exercises chat, approval clicks and refresh.');
    return;
  }
  process.umask(0o077);
  const evidence = path.resolve(cfg.evidence || fs.mkdtempSync(path.join(os.tmpdir(), 'botstudio-inbox-')));
  fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
  fs.chmodSync(evidence, 0o700);
  const runId = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const runtimeRoot = path.join(evidence, `runtime-${runId}`);
  const profileName = `butler-${runId}`;
  const dataDir = path.join(runtimeRoot, 'profiles', profileName);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dataDir, 'bots.json'), JSON.stringify({
    version: 1,
    activeId: BOT_ID,
    bots: [{ id: BOT_ID, name: 'WeMediaBot', avatar: 'nova', messages: [] }],
  }), { mode: 0o600 });

  const taskList = cfg.samples ? SAMPLES : cfg.task ? [cfg.task] : [];
  const evidenceCalls = [];
  let fixture = null;
  let forwarder = null;
  if (cfg.butlerUrl) {
    const target = safeTarget(cfg.butlerUrl);
    forwarder = makeForwarder(target, taskList, evidenceCalls);
    var butlerOrigin = await forwarder.listen();
  } else {
    fixture = await makeFixture();
    butlerOrigin = fixture.origin;
  }

  let webChild = null;
  let browser = null;
  const pageErrors = [];
  const externalHosts = new Set();
  const report = { runId, profileName, webOrigin: null, butlerPort: new URL(butlerOrigin).port,
    taskMode: cfg.samples ? 'approved-local-samples' : cfg.task ? 'explicit-local-task' : cfg.butlerUrl ? 'existing-service-read-only' : 'fixture',
    submittedSamples: [], inbox: null, click: null, viewport: null, pageErrorCount: 0, externalHosts: [] };
  try {
    webChild = spawn(process.execPath, [BIN, '--profile', profileName, '--no-open', '--port', '0', '--print-url'], {
      cwd: ROOT,
      env: { ...process.env, BOTSTUDIO_WEB_RUNTIME_ROOT: runtimeRoot, BOTSTUDIO_WEB_BOT_SERVICES: '1', BUTLER_URL: butlerOrigin },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderrTail = '';
    webChild.stderr.on('data', chunk => { stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000); });
    const bootstrapUrl = await waitForServer(webChild);
    report.webOrigin = new URL(bootstrapUrl).origin;

    browser = await chromium.launch({ executablePath: CHROME, headless: true, chromiumSandbox: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, hasTouch: true, reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.setDefaultTimeout(fixture ? 20000 : 900000);
    page.on('pageerror', () => pageErrors.push('pageerror'));
    page.on('request', req => {
      try {
        const url = new URL(req.url());
        if (url.hostname && !['127.0.0.1', 'localhost'].includes(url.hostname)) externalHosts.add(url.hostname);
      } catch {}
    });

    await page.goto(bootstrapUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('#app-shell', { timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.__BOTSTUDIO_WEB__?.store) && window.__BOTSTUDIO_WEB__.store.getState().bots.some(bot => bot.id === 'grok-wemediabot'), null, { timeout: 30000 });
    await page.locator('.bot-inbox__card').first().waitFor({ state: 'visible', timeout: 30000 });

    const initialCards = await page.locator('.bot-inbox__card').count();
    const cardData = await page.locator('.bot-inbox__card').evaluateAll(nodes => nodes.map(node => ({
      href: node.getAttribute('href'), state: node.dataset.state || null, textLength: node.innerText.length,
    })));
    report.inbox = { initialCards, workCards: cardData.filter(card => card.state).length, states: cardData.map(card => card.state).filter(Boolean) };

    await page.screenshot({ path: path.join(evidence, 'bot-studio-inbox-desktop.png'), fullPage: false });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(160);
    report.viewport = await page.evaluate(() => ({ width: innerWidth, documentWidth: document.documentElement.scrollWidth,
      inboxWidth: Math.round(document.querySelector('.bot-inbox').getBoundingClientRect().width),
      horizontalCards: getComputedStyle(document.querySelector('.bot-inbox__list')).overflowX }));
    if (report.viewport.documentWidth > report.viewport.width) throw new Error('The Bot Studio UI overflows a 390px viewport.');
    await page.screenshot({ path: path.join(evidence, 'bot-studio-inbox-390.png'), fullPage: false });
    if (fixture) {
      const list = page.locator('.bot-inbox__list');
      const cards = list.locator('.bot-inbox__card');
      const bounds = await list.boundingBox();
      const dimensions = await list.evaluate(el => ({ width:el.clientWidth, content:el.scrollWidth }));
      if (!(bounds && dimensions.content > dimensions.width && initialCards >= 3)) throw new Error('Missing multi-card narrow layout');
      const client = await context.newCDPSession(page);
      const touch = (type, fraction) => client.send('Input.dispatchTouchEvent', {type,
        touchPoints:type === 'touchEnd' ? [] : [{ x:bounds.x + bounds.width * fraction, y:bounds.y + bounds.height / 2 }] });
      await touch('touchStart', 0.87);
      for (let i=1; i<=9; i++) {
        await touch('touchMove', 0.87 - i * 0.08);
        await page.waitForTimeout(25);
      }
      await touch('touchEnd');
      await client.detach();
      await page.waitForFunction(() => document.querySelector('.bot-inbox__list')?.scrollLeft > 32);
      report.viewport.touchMoved = true;
      await cards.first().focus();
      for (let index=1;index<initialCards;index++) {
        await page.keyboard.press('Tab');
        if (!await cards.nth(index).evaluate(el => el === document.activeElement)) throw new Error('Inbox keyboard order interrupted');
      }
      await page.waitForFunction(() => {
        const list = document.querySelector('.bot-inbox__list');
        const box = list.getBoundingClientRect();
        const last = list.lastElementChild.getBoundingClientRect();
        return last.left >= box.left - 1 && last.right <= box.right + 1;
      });
      report.viewport.tabbedToLast = true;
      await page.screenshot({ path:path.join(evidence,'bot-studio-inbox-390-last.png'), fullPage:false });
      await cards.first().focus();
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    if (taskList.length) {
      const input = page.locator('.composer-pill__input');
      for (const task of taskList) {
        const before = await page.locator('.chat-msg--assistant').count();
        await input.fill(task);
        await input.press('Enter');
        await page.waitForFunction((previous) => document.querySelectorAll('.chat-msg--assistant').length > previous && !document.querySelector('.chat-stream-bar'), before, { timeout: 900000 });
        const length = await page.locator('.chat-msg--assistant').last().innerText().then(text => text.trim().length);
        if (!length) throw new Error('Bot Studio returned an empty assistant message.');
        report.submittedSamples.push({ sample: SAMPLES.indexOf(task) + 1 || null, taskLength: task.length, replyLength: length,
          replySha256: crypto.createHash('sha256').update(await page.locator('.chat-msg--assistant').last().innerText()).digest('hex') });
      }
      await page.locator('.bot-inbox__action').filter({ hasText: '刷新' }).click();
      await page.locator('.bot-inbox__card--work').first().waitFor({ state: 'visible', timeout: 30000 });
      const refreshed = await page.locator('.bot-inbox__card--work').evaluateAll(nodes => nodes.map(node => node.dataset.state || ''));
      report.inbox.afterTasks = { workCards: refreshed.length, states: refreshed };
    } else if (fixture) {
      const input = page.locator('.composer-pill__input');
      const before = await page.locator('.chat-msg--assistant').count();
      await input.fill('把本轮三个隔离样本整理成核对清单');
      await input.press('Enter');
      await page.waitForFunction(previous => document.querySelectorAll('.chat-msg--assistant').length > previous && !document.querySelector('.chat-stream-bar'), before, { timeout: 30000 });
      if (fixture.seenChats.length !== 1 || fixture.jobPolls.get('job-fixture-chat') < 2) throw new Error('The isolated chat sample did not poll the original task to completion.');
      report.submittedSamples.push({ fixture: true, requestCount: fixture.seenChats.length, jobPollCount: fixture.jobPolls.get('job-fixture-chat') });
    }

    const workCard = cfg.workId
      ? page.locator(`.bot-inbox__card--work[href$="${cfg.workId}"]`)
      : page.locator('.bot-inbox__card--work').first();
    const workCount = await page.locator('.bot-inbox__card--work').count();
    if (!workCount) throw new Error('The WeMediaBot inbox has no work card to open.');
    const workTitle = (await workCard.locator('.bot-inbox__card-title').innerText()).trim();
    const destination = await workCard.getAttribute('href');
    if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/#ceo-chat\?work=[\w.-]{1,160}$/.test(destination || '')) throw new Error('The work card did not produce an approved local CEO work deep link.');
    const workId = new URL(destination).hash.split('work=')[1];
    const [popup] = await Promise.all([page.waitForEvent('popup'), workCard.click()]);
    const popupErrors = [];
    popup.on('pageerror', error => popupErrors.push(`page:${error.name}`));
    popup.on('console', message => { if (message.type() === 'error') popupErrors.push('console'); });
    popup.on('response', response => { if (response.status() >= 400) popupErrors.push(`http:${response.status()}:${new URL(response.url()).pathname}`); });
    await popup.waitForLoadState('domcontentloaded', { timeout: 30000 });
    if (!popup.url().endsWith(`/#ceo-chat?work=${workId}`)) throw new Error('Clicking the work card did not enter its exact task.');
    if (fixture) {
      await popup.waitForFunction(() => document.querySelector('#work')?.textContent === new URLSearchParams(location.hash.split('?')[1] || '').get('work'), null, { timeout: 10000 });
    } else {
      const detail = popup.locator(`.ceo-work-card[data-work-source="thread"].is-expanded[data-work-card="${workId}"] .ceo-work-summary strong`);
      try { await detail.waitFor({ state: 'visible', timeout: 30000 }); }
      catch (originalError) {
        const state = await popup.evaluate(() => ({ title: document.title, workbenchLoaded: Boolean(document.querySelector('.ceo-chat')), bodyLength: document.body?.innerText?.length || 0, hash: location.hash }));
        const shot = path.join(evidence, 'butler-work-detail-diagnostic.png');
        await popup.screenshot({ path: shot, fullPage: false }).catch(() => {});
        throw new Error(`WeMediaBot work detail selector failed (${originalError.name}: ${String(originalError.message).split('\n')[0]}). ${JSON.stringify({ state, errors: popupErrors.slice(0, 10), screenshot: shot })}`);
      }
      if (!(await detail.innerText()).includes(workTitle)) throw new Error('The WeMediaBot page opened a different work item.');
    }
    await popup.screenshot({ path: path.join(evidence, 'wemedia-work-detail.png'), fullPage: false });
    report.click = { workId, title: workTitle, destination: popup.url(), titleVisible: true, fixture: Boolean(fixture) };

    if (fixture) {
      await popup.getByRole('button', { name: '完成隔离样本审批' }).click();
      await popup.getByRole('status').filter({ hasText: '已完成' }).waitFor({ state: 'visible', timeout: 5000 });
      await popup.close();
      await page.getByRole('button', { name: '刷新' }).click();
      await page.waitForFunction(() => !document.querySelector('.bot-inbox__card[href*="work=job-review-01"]'), null, { timeout: 10000 });
      report.click.fixtureApprovalAndRefresh = 'passed';
    } else {
      await popup.close();
      await page.getByRole('button', { name: '刷新' }).click();
      await page.waitForFunction(() => !document.querySelector('.bot-inbox__status')?.textContent?.includes('正在同步'), null, { timeout: 10000 });
      report.click.returnRefresh = 'passed';
    }

    const latestInbox = await page.evaluate(async () => {
      const response = await fetch('/api/v1/bots/grok-wemediabot/inbox', { headers: { accept: 'application/json' } });
      if (!response.ok) throw new Error('inbox_recheck_failed');
      return response.json();
    });
    const latestCards = await page.locator('.bot-inbox__card').count();
    if (latestCards !== latestInbox.items.length) throw new Error('The returned Bot Studio cards differ from the refreshed API result.');
    report.inbox.afterInteraction = { apiTotal: latestInbox.total, apiVisibleItems: latestInbox.items.length, renderedCards: latestCards,
      workCards: latestInbox.items.filter(item => item.kind === 'work').length, cardRefreshMatched: true };

    if (externalHosts.size) throw new Error(`Unexpected non-local browser requests: ${[...externalHosts].join(',')}`);
    report.pageErrorCount = pageErrors.length;
    report.externalHosts = [...externalHosts];
    if (pageErrors.length) throw new Error(`Browser reported ${pageErrors.length} page errors.`);
    if (forwarder && evidenceCalls.filter(row => row.request_id).length !== taskList.length) throw new Error('The isolated bridge did not receive every approved chat sample once.');
    report.forwardedReceipts = evidenceCalls;
    const resultPath = path.join(evidence, 'butler-browser-result.json');
    fs.writeFileSync(resultPath, JSON.stringify(report, null, 2), { mode: 0o600 });
    fs.chmodSync(resultPath, 0o600);
    console.log(JSON.stringify({ ok: true, result: resultPath, screenshots: ['bot-studio-inbox-desktop.png', 'bot-studio-inbox-390.png'],
      profileName, webPort: new URL(bootstrapUrl).port, butlerPort: report.butlerPort, taskMode: report.taskMode,
      submittedSamples: report.submittedSamples.length, workCards: report.inbox.workCards, click: report.click, viewport: report.viewport,
      externalHosts: report.externalHosts, pageErrorCount: report.pageErrorCount }));
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopChild(webChild);
    await close(fixture?.server);
    await close(forwarder?.server);
  }
}

main().catch(err => {
  console.error(`${err.name}: ${String(err.message || err).slice(0, 1000)}`);
  process.exitCode = 1;
});
