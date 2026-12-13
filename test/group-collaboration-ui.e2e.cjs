#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const evidenceRoot = path.resolve(process.env.OPENBOT_UI_EVIDENCE || '/Volumes/SanDisk/OpenBot/collaboration-boundary-20261105/evidence/ui');
const output = path.join(evidenceRoot, 'after');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const head = read('renderer/index.html').split('</head>')[0];
const styles = [...head.matchAll(/<link\b[^>]*href="([^"]+\.css)"[^>]*>|<style[^>]*>([\s\S]*?)<\/style>/g)]
  .map((match) => match[2] || read(`renderer/${match[1]}`)).join('\n');
const checks = [];
const screenshots = [];
const errors = [];

function check(name, passed) {
  assert.ok(passed, name);
  checks.push(name);
}

function emptyState(account) {
  return { account, teams:[], departments:[], members:[], rooms:[], transfers:[] };
}

function teamState(account, options = {}) {
  if (options.empty) return emptyState(account);
  const teamId = options.teamId || 'fixture-team';
  const adminId = options.adminId || account.id;
  const memberId = options.memberId || `fixture-member-${account.id}`;
  return {
    account,
    teams:[{ id:teamId, name:options.teamName || 'Example Studio', adminId, revision:1 }],
    departments:[],
    members:[{ id:memberId, teamId, accountId:account.id, name:account.name, role:adminId === account.id ? 'admin' : 'member', departmentIds:[], botId:'' }],
    rooms:[{ id:'fixture-room', teamId, name:'Team-wide group', departmentId:null }],
    transfers:[],
  };
}

function messageState(state, options = {}) {
  const accountId = state.account && state.account.id;
  const members = (state.members || []).map((member) => ({
    id:member.id,
    teamId:member.teamId,
    accountId:member.accountId,
    name:member.name,
    botId:member.botId || '',
    mode:{ enabled:options.enabled === true && member.accountId === accountId, available:options.enabled === true && member.accountId === accountId },
  }));
  const ownMode = members.find((member) => member.accountId === accountId)?.mode || { enabled:false, available:false };
  return {
    roomId:'fixture-room',
    mode:{ enabled:ownMode.enabled, available:ownMode.available },
    members,
    messages:[{ id:'fixture-message-initial', roomId:'fixture-room', actorType:'human', actorName:'Alex Example', ts:'2026-11-05T09:00:00.000Z', text:'Fixture discussion message' }],
    runs:[],
  };
}

async function makePage(browser, options = {}) {
  const page = await browser.newPage({
    viewport: options.viewport || { width:1440, height:940 },
    colorScheme: options.scheme || 'light',
    reducedMotion:'reduce',
  });
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.route('**/*', (route) => route.abort());
  await page.setContent(`<!doctype html><html lang="${options.language || 'zh-CN'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${styles}</style><style>
    :root { --bg:#fff; --bg-panel:#fafafa; --bg-hover:#ececf0; --bg-active:#e3e7ed; --border:#d3d3d9; --border-soft:#e8e8ec; --text:#222226; --text-2:#51515a; --text-3:#686871; --accent:#0866d5; --mac-action:#0866d5; --mac-control:#fff; --mac-scrim:rgb(25 25 30 / 24%); --danger:#bd332c; --ok:#237344; }
    @media (prefers-color-scheme: dark) { :root { --bg:#171a20; --bg-panel:#1d2128; --bg-hover:#282e38; --bg-active:#303845; --border:#373e49; --border-soft:#2b313a; --text:#e8ebef; --text-2:#b5bdc8; --text-3:#9aa3b0; --accent:#78a5ff; --mac-action:#477bd4; --mac-control:#20252d; --mac-scrim:rgb(5 6 8 / 68%); --danger:#ff8a83; --ok:#6bd695; } }
    body { display:block; min-width:0; width:100vw; height:100vh; margin:0; overflow:hidden; background:#c9c9cb; font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; }
    #opener { position:absolute; top:0; left:0; }
  </style></head><body><button id="opener" type="button">Fixture opener</button></body></html>`);

  const account = options.account || { id:'fixture-owner', name:'Alex Example' };
  const state = options.state || teamState(account, { empty:options.empty === true, adminId:options.adminId, teamName:options.teamName });
  const initialMessages = options.messages || messageState(state);
  const status = {
    configured:true,
    signedIn:true,
    identityURL:'https://identity.fixture.invalid',
    nodeURL:'https://node.fixture.invalid',
    user:account,
    network:{ available:true, localDeviceId:'fixture-device', devices:[{ id:'fixture-device', name:'Fixture Mac', platform:'darwin', online:true, executor:false, execution:{ state:'controller', readyBotCount:0 } }], hosts:[] },
  };
  await page.addScriptTag({ content:`
    window.OpenBotI18n = { locale:document.documentElement.lang, t:(zh, en) => document.documentElement.lang === 'en' ? en : zh };
    window.fixture = {
      calls:[],
      personal:${options.personal === true ? 'true' : 'false'},
      account:${JSON.stringify(account)},
      status:${JSON.stringify(status)},
      state:${JSON.stringify(state)},
      messages:${JSON.stringify(initialMessages)},
      inviteCode:${JSON.stringify(options.inviteCode || '')},
      createdInvite:null,
      boundBotId:'',
      secureStorageBlocked:${options.secureStorageBlocked === true ? 'true' : 'false'},
      delayFirstSecureStorageStatus:${options.delayFirstSecureStorageStatus === true ? 'true' : 'false'},
      delayedStatusPromise:null,
      resolveDelayedStatus:null,
      secureStorageRetryCalls:0,
      trackPollTimer:${options.trackPollTimer === true ? 'true' : 'false'},
      failNextAction:'',
      failNextCode:'',
      clone(value) { return JSON.parse(JSON.stringify(value)); },
      member() { return this.state.members.find(item => item.accountId === this.account.id) || null; },
      updateMessages() {
        const accountId = this.state.account && this.state.account.id;
        const members = (this.state.members || []).map(item => ({ id:item.id, teamId:item.teamId, accountId:item.accountId, name:item.name, botId:item.botId || '', mode:{ enabled:false, available:false } }));
        this.messages = { roomId:'fixture-room', mode:{ enabled:false, available:false }, members, messages:[{ id:'fixture-message-initial', roomId:'fixture-room', actorType:'human', actorName:'Alex Example', ts:'2026-11-05T09:00:00.000Z', text:'Fixture discussion message' }], runs:[] };
      }
    };
    window.bridge = { humanTeam(action, input) {
      const payload = input || {};
      fixture.calls.push({ action, input:payload });
      if (fixture.failNextAction === action) {
        const code = fixture.failNextCode || 'HT_UNAVAILABLE';
        fixture.failNextAction = '';
        fixture.failNextCode = '';
        return Promise.resolve({ ok:false, code });
      }
      if (action === 'retrySecureStorage') {
        fixture.secureStorageRetryCalls++;
        fixture.secureStorageBlocked = false;
        return Promise.resolve({ ok:true });
      }
      if (action === 'status' && fixture.delayFirstSecureStorageStatus && !fixture.delayedStatusPromise) {
        fixture.delayedStatusPromise = new Promise((resolve) => { fixture.resolveDelayedStatus = resolve; });
        return fixture.delayedStatusPromise;
      }
      if (action === 'status' && fixture.secureStorageBlocked) return Promise.resolve({ ok:false, code:'HT_SECURE_STORAGE_RETRY_REQUIRED', message:'安全存储未能打开，已暂停自动重试。请在需要时重试。' });
      if (action === 'status') return Promise.resolve(fixture.clone(fixture.status));
      if (action === 'state') return Promise.resolve(fixture.clone(fixture.state));
      if (action === 'messages') return Promise.resolve(fixture.clone(fixture.messages));
      if (action === 'authCapabilities') return Promise.resolve({ ok:true, passwordLogin:true, emailLogin:false, emailBinding:false });
      if (action === 'localBots') return Promise.resolve({ ok:true, bots:[{ id:'fixture-local-bot', name:'Local review Bot' }], boundBotId:fixture.boundBotId });
      if (action === 'createTeam') {
        fixture.state = { account:fixture.account, teams:[{ id:'fixture-team', name:payload.name, adminId:fixture.account.id, revision:1 }], departments:[], members:[{ id:'fixture-member-' + fixture.account.id, teamId:'fixture-team', accountId:fixture.account.id, name:fixture.account.name, role:'admin', departmentIds:[], botId:'' }], rooms:[{ id:'fixture-room', teamId:'fixture-team', name:'Team-wide group', departmentId:null }], transfers:[] };
        fixture.updateMessages();
        return Promise.resolve({ ok:true, result:{ teamId:'fixture-team', roomId:'fixture-room' } });
      }
      if (action === 'createInvite') {
        fixture.createdInvite = { id:'fixture-invite', code:'single-use-fixture-code', expiresAt:'2026-11-12T09:00:00.000Z' };
        fixture.inviteCode = fixture.createdInvite.code;
        return Promise.resolve({ ok:true, result:fixture.clone(fixture.createdInvite) });
      }
      if (action === 'previewInvite') {
        if (!payload.code || (fixture.inviteCode && payload.code !== fixture.inviteCode)) return Promise.resolve({ ok:false, code:'HT_INVITE_INVALID' });
        return Promise.resolve({ ok:true, result:{ code:payload.code, teamId:'fixture-team', teamName:'Example Studio', inviterName:'Alex Example', departments:[], expiresAt:'2026-11-12T09:00:00.000Z' } });
      }
      if (action === 'acceptInvite') {
        fixture.state = { account:fixture.account, teams:[{ id:'fixture-team', name:'Example Studio', adminId:'fixture-owner', revision:2 }], departments:[], members:[{ id:'fixture-member-' + fixture.account.id, teamId:'fixture-team', accountId:fixture.account.id, name:fixture.account.name, role:'member', departmentIds:[], botId:'' }], rooms:[{ id:'fixture-room', teamId:'fixture-team', name:'Team-wide group', departmentId:null }], transfers:[] };
        fixture.boundBotId = '';
        fixture.updateMessages();
        return Promise.resolve({ ok:true, result:{ teamId:'fixture-team' } });
      }
      if (action === 'bindLocalBot') {
        fixture.boundBotId = payload.botId;
        const member = fixture.member();
        if (member) member.botId = payload.botId;
        const roomMember = fixture.messages.members.find(item => item.accountId === fixture.account.id);
        if (roomMember) roomMember.botId = payload.botId;
        return Promise.resolve({ ok:true, result:{ botId:payload.botId } });
      }
      if (action === 'setTakeover') {
        fixture.messages.mode = { enabled:payload.enabled === true, available:payload.enabled === true };
        const own = fixture.messages.members.find(item => item.accountId === fixture.account.id);
        if (own) own.mode = { enabled:payload.enabled === true, available:payload.enabled === true };
        return Promise.resolve({ ok:true });
      }
      if (action === 'sendMessage') {
        const id = 'fixture-message-' + (fixture.messages.messages.length + 1);
        fixture.messages.messages.push({ id, roomId:payload.roomId, actorType:'human', actorName:fixture.account.name, ts:'2026-11-05T09:01:00.000Z', text:payload.text });
        if (payload.takeBack) {
          fixture.messages.mode = { enabled:false, available:false };
          const own = fixture.messages.members.find(item => item.accountId === fixture.account.id);
          if (own) own.mode = { enabled:false, available:false };
        }
        return Promise.resolve({ ok:true, result:{ messageId:id } });
      }
      if (action === 'requestAI') {
        fixture.messages.messages.push({ id:'fixture-ai-message', roomId:payload.roomId, actorType:'ai_delegate', actorName:'Local review Bot', ts:'2026-11-05T09:02:00.000Z', text:'Fixture reply' });
        return Promise.resolve({ ok:true });
      }
      return Promise.resolve({ ok:true });
    } };
    if (fixture.trackPollTimer) {
      const nativeSetInterval = window.setInterval.bind(window);
      const nativeClearInterval = window.clearInterval.bind(window);
      window.__fixturePollTimers = [];
      window.setInterval = (callback, delay, ...args) => {
        if (delay === 20000) {
          const timer = { callback, delay, cleared:false };
          window.__fixturePollTimers.push(timer);
          return timer;
        }
        return nativeSetInterval(callback, delay, ...args);
      };
      window.clearInterval = (timer) => {
        if (timer && typeof timer === 'object' && Object.prototype.hasOwnProperty.call(timer, 'cleared')) { timer.cleared = true; return; }
        nativeClearInterval(timer);
      };
    }
  `});
  await page.addScriptTag({ path:path.join(root, 'renderer/openbot-human-team.js') });
  await page.evaluate((personal) => {
    OpenBotHumanTeam.init({ bridge, personal });
    OpenBotHumanTeam.open({ opener:document.getElementById('opener') });
  }, options.personal === true);
  if (options.delayFirstSecureStorageStatus) await page.locator('.ht-loading').waitFor();
  else if (options.secureStorageBlocked) await page.locator('[data-secure-storage-panel="blocked"]').waitFor();
  else if (options.personal) await page.locator('[data-account-panel="devices"]').waitFor();
  else await page.locator('.ht-team-app').waitFor();
  return page;
}

async function openCollaborationWithKeyboard(page) {
  const tab = page.locator('[data-personal-section="collaboration"]');
  await tab.waitFor();
  await tab.focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('[data-personal-section="collaboration"]')?.getAttribute('aria-current') === 'page');
}

async function capture(page, name) {
  await page.screenshot({ path:path.join(output, name), fullPage:true });
  screenshots.push(name);
}

async function noHorizontalOverflow(page) {
  return page.evaluate(() => {
    const windowRect = document.querySelector('#human-team-dialog .ht-window').getBoundingClientRect();
    const content = document.querySelector('#human-team-dialog .ht-content');
    return windowRect.left >= -1 && windowRect.right <= innerWidth + 1 && content.scrollWidth <= content.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1;
  });
}

async function createVariant(browser, variant) {
  const account = { id:'matrix-owner', name:'Alex Example' };
  const page = await makePage(browser, { personal:true, account, state:teamState(account), ...variant });
  await openCollaborationWithKeyboard(page);
  await page.locator('.ht-team-app').waitFor();
    check(`${variant.name} personal collaboration hides the enterprise team-records pane`, await page.locator('button[data-pane="collection"]').count() === 0);
  await page.locator('button[data-pane="members"]').click();
  await page.locator('[data-form="create-invite"]').waitFor();
  return page;
}

(async () => {
  fs.mkdirSync(output, { recursive:true });
  const executablePath = process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ executablePath, headless:true, args:['--disable-background-networking'] });
  let ownerPage;
  let inviteePage;
  let secureStoragePage;
  let delayedStatusPage;
  try {
    secureStoragePage = await makePage(browser, {
      personal:true,
      account:{ id:'fixture-secure-storage', name:'Alex Example' },
      secureStorageBlocked:true,
      trackPollTimer:true,
      viewport:{ width:1440, height:940 },
      language:'zh-CN',
      scheme:'light',
    });
    check('secure-storage failure shows one simple retry action without technical details', await secureStoragePage.locator('[data-secure-storage-panel="blocked"]').count() === 1 && await secureStoragePage.locator('[data-action="retry-secure-storage"]').count() === 1 && await secureStoragePage.locator('[data-secure-storage-panel="blocked"]').innerText().then((text) => text.includes('安全存储未能打开，已暂停自动重试') && !/keychain|钥匙串|凭据|密钥/.test(text)));
    await secureStoragePage.evaluate(async () => { document.documentElement.lang = 'en'; await OpenBotHumanTeam.refresh(); });
    check('blocked screen localizes the retry message and button in English', await secureStoragePage.locator('[data-secure-storage-blocked="true"]').innerText().then((text) => text.includes('Automatic retries are paused') && text.includes('Retry secure storage')));
    await secureStoragePage.evaluate(async () => { document.documentElement.lang = 'zh-CN'; await OpenBotHumanTeam.refresh(); });
    check('blocked screen hides other security and account initialization controls', await secureStoragePage.locator('[data-connection-details], [data-form], [data-sso-provider], [data-account-panel]').count() === 0 && await secureStoragePage.locator('.ht-account-menu').isHidden() && await secureStoragePage.locator('.ht-sign-out').isHidden());
    check('initial secure-storage failure stops authentication and collaboration autoloads', await secureStoragePage.evaluate(() => fixture.calls.map((call) => call.action).join(',') === 'status'));
    check('secure-storage failure clears the periodic poll timer', await secureStoragePage.evaluate(() => window.__fixturePollTimers.length === 1 && window.__fixturePollTimers[0].cleared));
    await secureStoragePage.evaluate(async () => { await OpenBotHumanTeam.refresh(); window.__fixturePollTimers[0].callback(); });
    check('manual refresh and a queued poll do not initialize services while blocked', await secureStoragePage.evaluate(() => fixture.calls.length === 1));
    await secureStoragePage.evaluate(() => OpenBotHumanTeam.close());
    const callsBeforeReopen = await secureStoragePage.evaluate(() => fixture.calls.length);
    await secureStoragePage.evaluate(() => OpenBotHumanTeam.open({ opener:document.getElementById('opener') }));
    await secureStoragePage.locator('[data-secure-storage-panel="blocked"]').waitFor();
    check('closing and reopening keeps the blocked view without automatic secure-storage retry', await secureStoragePage.evaluate((before) => fixture.calls.length === before && fixture.secureStorageRetryCalls === 0 && window.__fixturePollTimers.length === 1, callsBeforeReopen));
    await secureStoragePage.evaluate(() => { fixture.failNextAction = 'retrySecureStorage'; fixture.failNextCode = 'HT_SECURE_STORAGE_RETRY_REQUIRED'; });
    await secureStoragePage.locator('[data-action="retry-secure-storage"]').click();
    await secureStoragePage.waitForFunction(() => document.querySelector('[data-secure-storage-panel="blocked"]') && !document.querySelector('[data-action="retry-secure-storage"]').disabled);
    check('failed explicit retry remains blocked and does not run background retries', await secureStoragePage.evaluate(() => fixture.secureStorageBlocked && fixture.calls.filter((call) => call.action === 'retrySecureStorage').length === 1 && fixture.calls.filter((call) => call.action === 'status').length === 1));
    check('failed retry keeps exactly one enabled explicit retry button', await secureStoragePage.locator('[data-action="retry-secure-storage"]:not([disabled])').count() === 1);
    await capture(secureStoragePage, '05-secure-storage-blocked-zh-light-1440.png');
    const callsAfterFailedRetry = await secureStoragePage.evaluate(() => fixture.calls.length);
    await secureStoragePage.evaluate(async () => { await OpenBotHumanTeam.refresh(); window.__fixturePollTimers[0].callback(); });
    check('blocked state remains quiet after a failed retry', await secureStoragePage.evaluate((before) => fixture.calls.length === before, callsAfterFailedRetry));
    await secureStoragePage.locator('[data-action="retry-secure-storage"]').click();
    await secureStoragePage.locator('[data-account-panel="devices"]').waitFor();
    check('successful explicit retry calls the secure-storage action and then refreshes account state', await secureStoragePage.evaluate(() => !fixture.secureStorageBlocked && fixture.calls.filter((call) => call.action === 'retrySecureStorage').length === 2 && fixture.calls.filter((call) => call.action === 'status').length === 2 && fixture.calls.some((call) => call.action === 'authCapabilities')));
    check('successful retry restores polling and removes the blocked action', await secureStoragePage.evaluate(() => window.__fixturePollTimers.length === 2 && !window.__fixturePollTimers[1].cleared) && await secureStoragePage.locator('[data-secure-storage-panel="blocked"]').count() === 0);
    await secureStoragePage.evaluate(() => OpenBotHumanTeam.close());

    delayedStatusPage = await makePage(browser, {
      personal:true,
      account:{ id:'fixture-delayed-storage', name:'Alex Example' },
      secureStorageBlocked:true,
      delayFirstSecureStorageStatus:true,
      viewport:{ width:1440, height:940 },
      language:'zh-CN',
      scheme:'light',
    });
    await delayedStatusPage.evaluate(() => { void OpenBotHumanTeam.refresh(); });
    await delayedStatusPage.locator('[data-secure-storage-panel="blocked"]').waitFor();
    check('concurrent initial status requests can leave one pre-block response pending', await delayedStatusPage.evaluate(() => fixture.calls.filter((call) => call.action === 'status').length === 2 && typeof fixture.resolveDelayedStatus === 'function'));
    await delayedStatusPage.locator('[data-action="retry-secure-storage"]').click();
    await delayedStatusPage.locator('[data-account-panel="devices"]').waitFor();
    await delayedStatusPage.evaluate(async () => {
      fixture.resolveDelayedStatus({ ok:false, code:'HT_SECURE_STORAGE_RETRY_REQUIRED', message:'安全存储未能打开，已暂停自动重试。请在需要时重试。' });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    check('a late pre-retry secure-storage error cannot re-block the refreshed page', await delayedStatusPage.locator('[data-account-panel="devices"]').count() === 1 && await delayedStatusPage.locator('[data-secure-storage-panel="blocked"]').count() === 0 && await delayedStatusPage.locator('.ht-status[data-tone="error"]').count() === 0);
    await delayedStatusPage.evaluate(() => OpenBotHumanTeam.close());

    const owner = { id:'fixture-owner', name:'Alex Example' };
    ownerPage = await makePage(browser, { personal:true, account:owner, empty:true, viewport:{ width:1440, height:940 }, language:'zh-CN', scheme:'light' });
    check('personal mode keeps account and device access as the initial page', await ownerPage.locator('[data-account-panel="devices"]').count() === 1);
    check('personal mode starts without exposing a team route on the account/device page', await ownerPage.locator('.ht-team-app').count() === 0);
    await openCollaborationWithKeyboard(ownerPage);
    check('Enter opens the personal group-collaboration section and keeps focus on its navigation item', await ownerPage.evaluate(() => document.activeElement.dataset.personalSection === 'collaboration'));
    await ownerPage.locator('[data-form="create-team"] [name="name"]').fill('Example Studio');
    await ownerPage.locator('[data-form="create-team"] [type="submit"]').click();
    await ownerPage.locator('.ht-team-app').waitFor();
    check('personal group creation uses the existing createTeam action', await ownerPage.evaluate(() => fixture.calls.some((call) => call.action === 'createTeam')));
    check('personal group creation feedback uses group and room language', await ownerPage.locator('.ht-status').innerText().then((text) => text.includes('小组和群聊已创建')));
    await ownerPage.locator('button[data-pane="members"]').click();
    await ownerPage.locator('[data-form="create-invite"]').waitFor();
    const ownerInviteCopy = await ownerPage.locator('[data-form="create-invite"]').locator('xpath=preceding-sibling::p[1]').innerText();
    check('personal invite copy says own account, one use, seven days, no friend relation, and no Bot sharing', ownerInviteCopy.includes('自己的 OpenBot 账号') && ownerInviteCopy.includes('单次有效') && ownerInviteCopy.includes('7 天') && ownerInviteCopy.includes('无需好友关系') && ownerInviteCopy.includes('不会复制或共享 Bot'));
    await ownerPage.locator('[data-form="create-invite"] [type="submit"]').click();
    await ownerPage.locator('input[data-focus-key="created-invite-code"]').waitFor();
    const inviteCode = await ownerPage.locator('input[data-focus-key="created-invite-code"]').inputValue();
    check('invite creation uses the existing one-time invite action', inviteCode === 'single-use-fixture-code' && await ownerPage.evaluate(() => fixture.calls.some((call) => call.action === 'createInvite')));
    await capture(ownerPage, '01-personal-invite-created-zh-light-1440.png');

    const invitee = { id:'fixture-invitee', name:'Casey Example' };
    inviteePage = await makePage(browser, { personal:true, account:invitee, empty:true, inviteCode, viewport:{ width:1440, height:940 }, language:'zh-CN', scheme:'light' });
    await openCollaborationWithKeyboard(inviteePage);
    await inviteePage.locator('[data-form="preview-invite"] [name="code"]').fill(inviteCode);
    await inviteePage.locator('[data-form="preview-invite"] [type="submit"]').click();
    await inviteePage.locator('button[data-action="accept-invite"]').waitFor();
    check('preview names the inviter and selected group before acceptance', await inviteePage.locator('.ht-invite-preview').innerText().then((text) => text.includes('Example Studio') && text.includes('Alex Example')));
    check('personal preview uses spaces and group terms when no extra space is selected', await inviteePage.locator('.ht-invite-preview').innerText().then((text) => text.includes('无额外空间')) && await inviteePage.locator('.ht-status').innerText().then((text) => text.includes('核对小组和空间')));
    check('invite preview says Bot binding and room authorization need separate consent', await inviteePage.locator('.ht-invite-preview').innerText().then((text) => text.includes('不会自动共享本机 Bot') && text.includes('分别确认')));
    check('ready invite is the primary action while creating a separate group stays collapsed', await inviteePage.locator('button[data-action="accept-invite"]').isVisible() && !await inviteePage.locator('[data-form="create-team"]').isVisible() && await inviteePage.locator('details[data-detail-key="create-personal-group"]').evaluate((node) => !node.open));
    await capture(inviteePage, '02-personal-invite-preview-zh-light-1440.png');
    await inviteePage.locator('button[data-action="accept-invite"]').click();
    await inviteePage.locator('.ht-team-app').waitFor();
    check('personal acceptance feedback says the invitee joined the group', await inviteePage.locator('.ht-status').innerText().then((text) => text.includes('已加入小组')));
    check('joining a group leaves the invitee Bot unbound and room access off', await inviteePage.evaluate(() => fixture.boundBotId === '' && fixture.messages.mode.enabled === false));
    await inviteePage.locator('[data-detail-key="local-bots"] > summary').click();
    await inviteePage.locator('[data-action="load-local-bots"]').click();
    await inviteePage.locator('[data-change="local-bot"]').waitFor();
    await inviteePage.locator('[data-change="local-bot"]').selectOption('fixture-local-bot');
    await inviteePage.locator('[data-action="bind-local-bot"]').click();
    await inviteePage.waitForFunction(() => fixture.calls.some((call) => call.action === 'bindLocalBot'));
    check('binding a local Bot does not enable room sharing', await inviteePage.evaluate(() => fixture.boundBotId === 'fixture-local-bot' && fixture.messages.mode.enabled === false && !fixture.calls.some((call) => call.action === 'setTakeover')));
    check('binding success points to each room’s own sharing setting', await inviteePage.locator('.ht-status').innerText().then((text) => text.includes('分享范围以各房间的授权状态为准')));
    await inviteePage.locator('button[data-pane="chat"]').click();
    await inviteePage.locator('[data-toggle-takeover="true"]').waitFor();
    check('personal room list and mention label distinguish a group room and an authorized Bot', await inviteePage.locator('.ht-room-list button[data-room="fixture-room"]').innerText().then((text) => text.includes('小组群')) && await inviteePage.locator('.ht-mention').innerText().then((text) => text.includes('明确 @ 已授权 Bot')));
    const scopeCopy = await inviteePage.locator('.ht-takeover-scope').innerText();
    check('room consent states owner/admin roles, membership reset, text-only scope, exclusions, and two-minute limit', scopeCopy.includes('只有你可以开启') && scopeCopy.includes('房间管理员可关闭') && scopeCopy.includes('成员变化后') && scopeCopy.includes('共同文字消息') && scopeCopy.includes('私人聊天、记忆或密钥') && scopeCopy.includes('命令行、鼠标/键盘控制或文件') && scopeCopy.includes('最长 2 分钟'));
    check('room sharing has one explicit enable action after Bot binding', await inviteePage.locator('[data-toggle-takeover="true"]').count() === 1 && await inviteePage.locator('[data-action="open-local-bot-binding"]').count() === 0);
    await capture(inviteePage, '03-room-consent-zh-light-1440.png');

    await inviteePage.evaluate(() => { fixture.failNextAction = 'setTakeover'; fixture.failNextCode = 'HT_SIGNOUT_PENDING'; });
    await inviteePage.locator('[data-toggle-takeover="true"]').click();
    await inviteePage.waitForFunction(() => document.querySelector('.ht-status[data-tone="error"]')?.textContent.includes('本机协作已暂停'));
    check('sign-out fence error explains that local collaboration is paused pending sign-out or sign-in', await inviteePage.locator('.ht-status').innerText().then((text) => text.includes('完成退出') && text.includes('重新登录')));
    await inviteePage.locator('[data-toggle-takeover="true"]').click();
    await inviteePage.waitForFunction(() => document.querySelector('[data-toggle-takeover="false"]') !== null);
    check('explicit room enable calls setTakeover for this room only', await inviteePage.evaluate(() => fixture.calls.some((call) => call.action === 'setTakeover' && call.input.enabled === true && call.input.roomId === 'fixture-room')));
    check('room enable does not call internal grant, renew, or acknowledgment actions', await inviteePage.evaluate(() => !fixture.calls.some((call) => /authorize|renew|ack/i.test(call.action))));

    await inviteePage.locator('button[data-pane="team"]').click();
    const localBotsDetails = inviteePage.locator('[data-detail-key="local-bots"]');
    if (!await localBotsDetails.evaluate((node) => node.open)) await localBotsDetails.locator('summary').click();
    await inviteePage.locator('[data-change="local-bot"]').selectOption('fixture-local-bot');
    await inviteePage.locator('[data-action="bind-local-bot"]').click();
    await inviteePage.waitForFunction(() => document.querySelector('.ht-status')?.textContent.includes('分享范围以各房间的授权状态为准'));
    check('rebinding a local Bot preserves the existing room-sharing state', await inviteePage.evaluate(() => fixture.boundBotId === 'fixture-local-bot' && fixture.messages.mode.enabled === true && fixture.messages.members.find((member) => member.accountId === fixture.account.id)?.mode.enabled === true));
    check('rebind feedback describes per-room settings without claiming revocation', await inviteePage.locator('.ht-status').innerText().then((text) => text.includes('各房间的授权状态为准') && !text.includes('已撤销') && !text.includes('已关闭')));
    await capture(inviteePage, '04-personal-rebind-keeps-room-share-zh-light-1440.png');
    await inviteePage.evaluate(() => { document.documentElement.lang = 'en'; });
    await inviteePage.locator('[data-action="bind-local-bot"]').click();
    await inviteePage.waitForFunction(() => document.querySelector('.ht-status')?.textContent.includes('Each room keeps its own sharing setting.'));
    check('English rebind feedback also points to per-room sharing settings', await inviteePage.locator('.ht-status').innerText().then((text) => text.includes('Each room keeps its own sharing setting.')) && await inviteePage.evaluate(() => fixture.messages.mode.enabled === true));
    await inviteePage.evaluate(() => { document.documentElement.lang = 'zh-CN'; });
    await inviteePage.locator('button[data-pane="chat"]').click();
    await inviteePage.waitForFunction(() => document.querySelector('[data-toggle-takeover="false"]') !== null);

    const receiptCases = [
      { state:'stop-requested-unconfirmed', reason:'execution_timeout', status:'cancelled', expected:'已请求停止，执行端未确认结束。' },
      { state:'lease-expired-unconfirmed', reason:'queue_timeout', status:'failed', expected:'执行租约已过期，结束状态未确认。' },
      { state:'stopped-acknowledged', reason:'execution_timeout', status:'cancelled', expected:'执行端已确认结束，供应商停止未确认。' },
    ];
    for (let index = 0; index < receiptCases.length; index++) {
      const item = receiptCases[index];
      await inviteePage.evaluate((receiptCase) => {
        fixture.messages.runs = [{ id:'fixture-run-' + receiptCase.state, status:receiptCase.status, executionReceipt:{ protocol:2, state:receiptCase.state, reason:receiptCase.reason, leaseExpiresAt:'2026-11-05T09:02:00.000Z', providerStopConfirmed:false } }];
      }, item);
      await inviteePage.evaluate(() => OpenBotHumanTeam.refresh());
      const receipt = inviteePage.locator(`.ht-run-receipt[data-execution-state="${item.state}"]`);
      await receipt.waitFor();
      const receiptText = await receipt.innerText();
      check(`execution receipt ${item.state} is rendered with provider stop unconfirmed`, receiptText.includes(item.expected) && await receipt.getAttribute('data-provider-stop-confirmed') === 'false');
      check(`execution receipt ${item.state} maps timeout reasons to user language`, receiptText.includes(item.reason === 'execution_timeout' ? '2 分钟上限' : '超过 60 秒'));
      if (item.state === 'stopped-acknowledged') check('executor acknowledgment does not claim provider stop was confirmed', !receiptText.includes('供应商停止已确认') && !receiptText.includes('provider stop is also confirmed'));
      await capture(inviteePage, `receipt-${item.state}-zh-light-1440.png`);
    }

    await inviteePage.locator('[data-toggle-takeover="false"]').click();
    await inviteePage.waitForFunction(() => document.querySelector('[data-toggle-takeover="true"]') !== null);
    check('room authorization can be visibly turned off with the existing setTakeover action', await inviteePage.evaluate(() => fixture.calls.some((call) => call.action === 'setTakeover' && call.input.enabled === false && call.input.roomId === 'fixture-room')));
    await inviteePage.locator('[data-form="send-message"] textarea').fill('A shared text message');
    await inviteePage.locator('[data-form="send-message"] [type="submit"]').click();
    await inviteePage.waitForFunction(() => fixture.messages.messages.some((message) => message.text === 'A shared text message'));
    check('message composer sends and reads back shared room text through existing actions', await inviteePage.evaluate(() => fixture.calls.some((call) => call.action === 'sendMessage' && call.input.text === 'A shared text message')));
    await inviteePage.locator('.ht-close').focus();
    await inviteePage.keyboard.press('Escape');
    check('Escape closes the dialog and returns focus to its opener', await inviteePage.evaluate(() => document.querySelector('#human-team-dialog').hidden && document.activeElement.id === 'opener'));

    const matrix = [
      { name:'zh-light-1440', language:'zh-CN', scheme:'light', viewport:{ width:1440, height:940 } },
      { name:'zh-light-980', language:'zh-CN', scheme:'light', viewport:{ width:980, height:760 } },
      { name:'zh-dark-1440', language:'zh-CN', scheme:'dark', viewport:{ width:1440, height:940 } },
      { name:'zh-dark-980', language:'zh-CN', scheme:'dark', viewport:{ width:980, height:760 } },
      { name:'en-light-1440', language:'en', scheme:'light', viewport:{ width:1440, height:940 } },
      { name:'en-light-980', language:'en', scheme:'light', viewport:{ width:980, height:760 } },
      { name:'en-dark-1440', language:'en', scheme:'dark', viewport:{ width:1440, height:940 } },
      { name:'en-dark-980', language:'en', scheme:'dark', viewport:{ width:980, height:760 } },
    ];
    for (const variant of matrix) {
      const page = await createVariant(browser, variant);
      const copy = await page.locator('[data-form="create-invite"]').locator('xpath=preceding-sibling::p[1]').innerText();
      check(`${variant.name} localizes personal invite copy`, variant.language === 'en' ? copy.includes('their own OpenBot account') && copy.includes('works once') && copy.includes('7 days') && copy.includes('no friend relationship') : copy.includes('自己的 OpenBot 账号') && copy.includes('单次有效') && copy.includes('7 天') && copy.includes('无需好友关系'));
      check(`${variant.name} member/invite page fits the window without horizontal overflow`, await noHorizontalOverflow(page));
      await capture(page, `matrix-members-${variant.name}.png`);
      if (variant.name === 'en-dark-980') {
        await page.locator('button[data-pane="chat"]').click();
        await page.locator('[data-action="open-local-bot-binding"]').waitFor();
        check('980 dark English chat offers one contextual route to bind before consent', await page.locator('[data-action="open-local-bot-binding"]').count() === 1 && await page.locator('[data-toggle-takeover="true"]').count() === 0);
        check('980 dark English chat consent copy fits the window without horizontal overflow', await noHorizontalOverflow(page));
        await capture(page, 'matrix-room-scope-en-dark-980.png');
      }
      await page.evaluate(() => OpenBotHumanTeam.close());
      await page.close();
    }

    const enterpriseAccount = { id:'enterprise-fixture', name:'Morgan Example' };
    const enterprise = await makePage(browser, { personal:false, account:enterpriseAccount, state:teamState(enterpriseAccount), viewport:{ width:1440, height:940 }, language:'zh-CN', scheme:'light' });
    check('enterprise mode keeps its existing team-records pane', await enterprise.locator('button[data-pane="collection"]').count() === 1);
    await enterprise.locator('button[data-pane="members"]').click();
    const enterpriseCopy = await enterprise.locator('[data-form="create-invite"]').locator('xpath=preceding-sibling::p[1]').innerText();
    check('TeamBot/non-personal enterprise invite copy stays on its existing email-verification wording', enterpriseCopy.includes('持码者先验证自己的邮箱') && !enterpriseCopy.includes('OpenBot 账号') && !enterpriseCopy.includes('好友关系'));
    await enterprise.evaluate(() => OpenBotHumanTeam.close());
    await enterprise.close();

    check('production renderer fixture had no browser errors', errors.length === 0);
    const files = ['renderer/openbot-human-team.js','renderer/openbot-human-team.css','test/group-collaboration-ui.e2e.cjs'];
    const receipt = {
      ok:true,
      scope:'isolated Playwright fixture using production human-team renderer and stylesheet; synthetic accounts only, network requests blocked, no formal App or user home used',
      checks,
      screenshots,
      errors,
      files:Object.fromEntries(files.map((file) => [file, crypto.createHash('sha256').update(read(file)).digest('hex')]))
    };
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(receipt, null, 2) + '\n');
    console.log(JSON.stringify({ ok:true, checks:checks.length, screenshots:screenshots.length, output }));
  } catch (error) {
    fs.writeFileSync(path.join(output, 'failure.json'), JSON.stringify({ error:String(error), stack:error && error.stack, checks, screenshots, errors }, null, 2) + '\n');
    throw error;
  } finally {
    if (ownerPage) { await ownerPage.evaluate(() => OpenBotHumanTeam.close()).catch(() => {}); await ownerPage.close().catch(() => {}); }
    if (inviteePage) { await inviteePage.evaluate(() => OpenBotHumanTeam.close()).catch(() => {}); await inviteePage.close().catch(() => {}); }
    if (secureStoragePage) { await secureStoragePage.evaluate(() => OpenBotHumanTeam.close()).catch(() => {}); await secureStoragePage.close().catch(() => {}); }
    if (delayedStatusPage) { await delayedStatusPage.evaluate(() => OpenBotHumanTeam.close()).catch(() => {}); await delayedStatusPage.close().catch(() => {}); }
    await browser.close();
  }
})().catch((error) => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
