'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { chromium } = require('playwright-core');
const { createPlatformAccountServer } = require('../src/platform-account-server');

const evidence = process.env.OPENBOT_GUEST_ROOM_WEB_EVIDENCE;
const chrome = process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const token = () => randomBytes(32).toString('base64url');

function syntheticOwner(directory, name = '林青') {
  const database = new DatabaseSync(path.join(directory, 'platform-account.sqlite'));
  const owner = randomUUID(), device = randomUUID(), key = token(), now = Date.now();
  const digest = createHash('sha256').update(key).digest('hex');
  try {
    database.prepare('INSERT INTO accounts (id, display_name, login) VALUES (?, ?, ?)').run(owner, name, 'fixture-' + owner);
    database.prepare('INSERT INTO devices (id, owner, name, created_at) VALUES (?, ?, ?, ?)').run(device, owner, 'Synthetic browser owner', now);
    database.prepare('INSERT INTO sessions (digest, device_id, expires_at) VALUES (?, ?, ?)')
      .run(digest, device, now + 86400000);
  } finally {
    database.close();
  }
  return key;
}

test('guest page joins, sends, resumes after disconnect, observes and loses revoked access', async t => {
  assert.ok(evidence && path.isAbsolute(evidence) && fs.realpathSync(evidence) === evidence,
    'Set OPENBOT_GUEST_ROOM_WEB_EVIDENCE to a fresh absolute evidence directory');
  assert.deepEqual(fs.readdirSync(evidence), []);
  const directory = path.join(evidence, 'authority');
  const authority = await createPlatformAccountServer({ directory, guestRooms:true });
  t.after(() => authority.close());
  const key = syntheticOwner(directory);
  const origin = authority.url;
  const endpoint = origin + '/v1/rooms/';
  async function owner(action, body, accountKey = key) {
    const response = await fetch(endpoint + action, { method:'POST', cache:'no-store',
      headers:{ 'Content-Type':'application/json', Authorization:'Bearer ' + accountKey }, body:JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  }
  const { room } = await owner('create', { kind:'chat', title:'资料审阅协作室', displayName:'林青', operationId:randomUUID() });
  const roomUrl = origin + '/r/' + room.id;
  async function invitation(role) {
    const inviteId = randomUUID(), proof = token();
    await owner('invite', { roomId:room.id, inviteId, token:proof, role, allowAgent:role === 'member', hours:1, operationId:randomUUID() });
    return roomUrl + '#invite=' + inviteId + '&token=' + proof;
  }
  const sendOwner = text => owner('send', { roomId:room.id, text, operationId:randomUUID() });
  await sendOwner('加入前的消息');
  const browser = await chromium.launch({ executablePath:chrome });
  t.after(() => browser.close());
  const guest = await browser.newContext({ viewport:{ width:390, height:844 }, deviceScaleFactor:1, isMobile:true, hasTouch:true });
  const page = await guest.newPage();
  page.setDefaultTimeout(12000);
  const pageErrors = [], network = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('request', request => network.push({ url:request.url(), auth:request.headers().authorization }));
  const response = await page.goto(await invitation('member'));
  assert.equal(response.headers()['referrer-policy'], 'no-referrer');
  assert.match(response.headers()['content-security-policy'], /script-src 'sha256-/);
  await page.locator('#join-name').fill('闻远');
  await page.screenshot({ path:path.join(evidence, 'join-light-390.png') });

  const redeemPattern = '**/v1/rooms/redeem';
  let firstRedemption;
  await page.route(redeemPattern, async route => {
    firstRedemption = route.request().postDataJSON();
    // Let the real authority commit, while dropping its response and cookie before Chromium sees either.
    const accepted = await fetch(endpoint + 'redeem', { method:'POST',
      headers:{ 'Content-Type':'application/json', Origin:origin }, body:JSON.stringify(firstRedemption) });
    assert.equal(accepted.status, 200);
    await route.abort();
  }, { times:1 });
  await page.getByRole('button', { name:'加入房间' }).click();
  await page.getByText('加入结果暂未确认，请重试。').waitFor();
  await page.reload();
  await page.getByText('可以继续上次加入。').waitFor();
  assert.equal(await page.locator('#join-name').inputValue(), '闻远');
  await page.route(redeemPattern, async route => {
    assert.deepEqual(route.request().postDataJSON(), firstRedemption);
    await route.continue();
  }, { times:1 });
  await page.getByRole('button', { name:'继续加入' }).click();
  await page.getByRole('heading', { name:'资料审阅协作室' }).waitFor();
  assert.equal(page.url(), roomUrl);
  assert.equal(await page.evaluate(() => sessionStorage.length), 0);
  assert.equal(await page.evaluate(() => document.cookie), '');
  const cookies = await guest.cookies(endpoint + 'events');
  assert.equal(cookies.length, 1);
  assert.equal(cookies[0].httpOnly, true);
  assert.equal(cookies[0].sameSite, 'Strict');
  assert.equal(cookies[0].path, '/v1/rooms/');
  assert.equal((await owner('details', { roomId:room.id })).members.filter(row => row.displayName === '闻远').length, 1);

  const ownerMessage = '<img src="x" onerror="alert(0)">\n周四可对读方法部分。';
  await sendOwner(ownerMessage);
  await page.getByText('周四可对读方法部分。', { exact:false }).waitFor();
  assert.equal(await page.locator('#room-messages img').count(), 0);
  assert.equal(await page.getByText('加入前的消息').count(), 0);
  await page.locator('#message-draft').fill('我来核对样本说明。');
  await page.locator('#message-draft').dispatchEvent('keydown', { key:'Enter', isComposing:true });
  const beforeSubmit = await owner('events', { roomId:room.id });
  assert.equal(beforeSubmit.events.length, 2);
  await page.locator('#message-draft').press('Enter');
  await page.getByText('我来核对样本说明。', { exact:true }).waitFor();
  assert.equal(await page.locator('#message-draft').inputValue(), '');

  await guest.setOffline(true);
  await page.getByText('连接中断，正在尝试恢复。').waitFor();
  await sendOwner('我把第二节留给你。');
  await guest.setOffline(false);
  await page.getByText('我把第二节留给你。').waitFor();
  await page.locator('#room-status').waitFor({ state:'hidden' });
  assert.equal(await page.getByText('我来核对样本说明。', { exact:true }).count(), 1);

  await page.reload();
  await page.getByText('我把第二节留给你。').waitFor();
  assert.equal(page.url(), roomUrl);
  assert.equal(await page.locator('#room-messages li').count(), 3);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.screenshot({ path:path.join(evidence, 'chat-light-390.png') });

  await owner('bots/bind', { roomId:room.id, operationId:randomUUID(), deviceBotId:'fixture-owner-bot', displayName:'校对 Bot' });
  await page.getByRole('button', { name:'Bot', exact:true }).click();
  const listPattern = '**/v1/rooms/bots/list';
  const botRows = page.locator('.bot-rows');
  await botRows.getByText('校对 Bot', { exact:true }).waitFor();
  await page.getByRole('button', { name:'消息', exact:true }).click();
  await page.route(listPattern, route => route.fulfill({ status:503, json:{ error:'fixture_unavailable' } }), { times:1 });
  await page.getByRole('button', { name:'Bot', exact:true }).click();
  await page.getByText('暂时无法读取 Bot。').waitFor();
  await botRows.getByText('校对 Bot', { exact:true }).waitFor();
  await page.getByRole('button', { name:'生成 Bot 连接链接' }).click();
  const field = page.getByRole('textbox', { name:'Bot 连接链接' });
  await field.waitFor();
  const link = new URL(await field.inputValue());
  assert.equal(link.origin + link.pathname, roomUrl);
  const proof = new URLSearchParams(link.hash.slice(1));
  await page.screenshot({ path:path.join(evidence, 'guest-bot-pairing-390.png'), mask:[field] });
  const guestDevice = syntheticOwner(directory, '闻远');
  const pairing = { roomId:room.id, operationId:randomUUID(), pairingId:proof.get('pair'), token:proof.get('token'),
    deviceBotId:'fixture-guest-bot', displayName:'文献 Bot' };
  const ownBot = (await owner('bots/redeem', pairing, guestDevice)).binding;
  await page.getByText('文献 Bot · 你的 Bot', { exact:true }).waitFor();
  assert.equal(await field.isVisible(), false);
  await page.getByLabel('发给').selectOption(ownBot.id);
  const question = page.getByLabel('问题');
  await question.fill('核对第二节来源。');
  await question.evaluate(field => field.setSelectionRange(2, 5));
  await page.route(listPattern, async route => {
    const response = await route.fetch();
    const result = await response.json();
    result.bindings.push({ id:'fixture-extra-bot', memberId:'fixture-extra-member', displayName:'合成更新 Bot' });
    await route.fulfill({ response, json:result });
  }, { times:1 });
  await botRows.getByText('合成更新 Bot', { exact:true }).waitFor();
  assert.deepEqual(await question.evaluate(field => ({
    focused:document.activeElement === field, selection:[field.selectionStart, field.selectionEnd], value:field.value
  })), { focused:true, selection:[2, 5], value:'核对第二节来源。' });
  await page.getByRole('button', { name:'发送给 Bot' }).click();
  await page.getByText('核对第二节来源。', { exact:true }).waitFor();
  const job = (await owner('bots/claim', { roomId:room.id, bindingId:ownBot.id, operationId:randomUUID() }, guestDevice)).job;
  assert.ok(job?.leaseId);
  await owner('bots/complete', { roomId:room.id, jobId:job.id, leaseId:job.leaseId, operationId:randomUUID(), text:'第二节来源已核对。' }, guestDevice);
  await page.getByText('第二节来源已核对。', { exact:true }).waitFor();
  await page.getByText('文献 Bot · Bot', { exact:true }).waitFor();

  const observer = await browser.newContext({ colorScheme:'dark', viewport:{ width:390, height:844 }, deviceScaleFactor:1, isMobile:true, hasTouch:true });
  const observerPage = await observer.newPage();
  observerPage.on('pageerror', error => pageErrors.push(error.message));
  await observerPage.goto(await invitation('spectator'));
  await observerPage.locator('#join-name').fill('许宁');
  await observerPage.getByRole('button', { name:'加入房间' }).click();
  await observerPage.getByText('许宁 · 只读观众').waitFor();
  assert.equal(await observerPage.locator('#send-form').isVisible(), false);
  await sendOwner('这段讨论也可以给旁听者看。');
  await observerPage.getByText('这段讨论也可以给旁听者看。').waitFor();
  await observerPage.screenshot({ path:path.join(evidence, 'observer-dark-390.png') });

  const members = (await owner('details', { roomId:room.id })).members;
  await owner('revoke/member', { roomId:room.id, memberId:members.find(row => row.displayName === '闻远').id, operationId:randomUUID() });
  await page.getByText('房间权限已结束。请向房主索取新的邀请。').waitFor();
  assert.equal(await page.locator('#room-messages li').count(), 0);
  assert.equal(await page.locator('#send-form').isVisible(), false);
  assert.equal(await page.locator('#room-status').evaluate(node => node === document.activeElement), true);
  await page.goto(await invitation('member'));
  await page.locator('#join-name').fill('闻远再加入');
  await page.getByRole('button', { name:'加入房间' }).click();
  await page.getByText('闻远再加入 · 游客').waitFor();
  assert.equal(await page.locator('#room-messages li').count(), 0);
  assert.deepEqual(pageErrors, []);
  assert.ok(network.every(entry => new URL(entry.url).origin === origin && !entry.url.includes('#') && !entry.auth));

  fs.writeFileSync(path.join(evidence, 'acceptance.json'), JSON.stringify({ ok:true,
    environment:'actual loopback account server and Chromium mobile viewport',
    checks:['anonymous join', 'durable retry after dropped acceptance', 'HTTP-only scoped cookie',
      'no pre-join chat history', 'literal message content', 'IME confirmation does not send',
      'both owner and guest send', 'offline poll recovers without duplicates', 'refresh restores only authorized session',
      'Bot roster recovers from transient failure with the same bindings', 'Bot roster updates preserve the focused draft and selection',
      'guest pairs a distinct account device and requests a Bot with an attributed response',
      'spectator reads with no composer', 'revocation clears open chat and focuses notice',
      'new invite can rejoin a revoked guest in the same tab without exposing earlier history'] }, null, 2), { mode:0o600 });
});
