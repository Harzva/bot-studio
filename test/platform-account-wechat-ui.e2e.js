'use strict';
// Isolated UI, synthetic bridge; no user data or network.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');
(async () => {
 const browser = await chromium.launch({ executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
 const page = await browser.newPage();
 const requests = []; await page.route(/^https?:/i, route => { requests.push(route.request().url()); return route.abort(); });
 try {
  await page.setContent('<!doctype html><html lang="zh-CN"><body><div id="sidebar"><div class="ob-sidebar-account-footer"><div id="target"></div></div></div></body></html>');
  for (const file of ['openbot-platform-account.js', 'openbot-account-sidebar.js']) await page.addScriptTag({path: path.join(__dirname, '../renderer', file)});
  await page.evaluate(() => {
    const state = window.fixture = { configured: false, account: null, flow: null, calls: [] };
    const status = () => ({configured: state.configured, connected: !!state.account, account: state.account, flow: state.flow, sync: {state:'idle',counts:{},conflicts:[]}});
    const bridge = {platformAccountAction: async ({action,input}) => {
      state.calls.push({action,input});
      if (action === 'start') state.flow = {id:'gh-flow',userCode:'TEST-123',expiresAt:Date.now()+300000,nextPollAt:Date.now()+60000,status:'pending'};
      if (action === 'startWechat') state.flow = {id:'wx-flow',provider:'wechat',qrDataUrl:'data:image/gif;base64,R0lGODlhAQABAIAAAAUEBA==',label:'ABC123',expiresAt:Date.now()+300000,nextPollAt:Date.now()+60000,status:'pending'};
      if (action === 'cancel') state.flow = null;
      if (action === 'poll') { state.account = {id:'wechat-user',provider:'wechat',login:'',displayName:'微信用户'}; state.flow = null; }
      if (action === 'devices') return {ok:true,devices:[]};
      return {ok:true,status:status()};
    }};
    window.OpenBotAccountSidebar.mount({target:document.getElementById('target'), bridge});
  });
  const trigger=page.locator('#ob-sidebar-account-trigger'), menu=page.locator('#ob-sidebar-account-menu');
  await page.waitForFunction(() => document.querySelector('#target').dataset.accountState === 'unconfigured');
  await trigger.click();
  await menu.locator('[data-account-action="account"]').click();
  await page.locator('#openbot-platform-account').getByText('此版本尚未配置账户服务。').waitFor();
  assert.equal(await page.locator('[data-pa-key="start-wechat"]').count(),0);
  await page.locator('[data-pa-key="close"]').click();
  await page.evaluate(() => { window.fixture.configured = true; window.dispatchEvent(new Event('focus')); });
  await page.waitForFunction(() => document.querySelector('#target').dataset.accountState === 'signed-out');
  await trigger.click();
  assert.equal(await menu.locator('[data-account-action="github"]').count(),1);
  assert.equal(await menu.locator('[data-account-action="google"]:disabled').count(),1);
  await menu.locator('[data-account-action="wechat"]').click();
  const dialog=page.locator('#openbot-platform-account');
  await dialog.getByText('用微信扫码登录').waitFor();
  assert.equal(await dialog.locator('.pa-wechat-qr').count(),1);
  assert.equal(await dialog.getByText('ABC123').count(),1);
  await dialog.locator('[data-pa-key="close"]').click();
  await trigger.click();
  await menu.locator('[data-account-action="github"]').click();
  await dialog.getByText('如需切换登录方式，请先取消本次微信登录。').waitFor();
  assert.equal(await page.evaluate(() => window.fixture.calls.filter(x => x.action === 'start').length), 0);
  await dialog.locator('[data-pa-key="cancel"]').click();
  await dialog.locator('[data-pa-key="start"]').click();
  await dialog.getByText('TEST-123').waitFor();
  await dialog.locator('[data-pa-key="close"]').click();
  await trigger.click();
  await menu.locator('[data-account-action="wechat"]').click();
  await dialog.getByText('如需切换登录方式，请先取消本次 GitHub 登录。').waitFor();
  assert.equal(await page.evaluate(() => window.fixture.calls.filter(x => x.action === 'startWechat').length), 1);
  await dialog.locator('[data-pa-key="cancel"]').click();
  await dialog.locator('[data-pa-key="start-wechat"]').waitFor();
  await dialog.locator('[data-pa-key="start-wechat"]').click();
  await dialog.getByText('ABC123').waitFor();
  await dialog.locator('[data-pa-key="poll"]').click();
  await dialog.getByText('微信用户').waitFor();
  await page.waitForFunction(() => document.querySelector('#target').dataset.accountState === 'connected');
  assert.equal(await trigger.getAttribute('title'),'微信用户 · 微信');
  assert.deepEqual(requests,[]);
  console.log('PASS unconfigured state, WeChat QR, both pending-flow switches, cancel, poll, connected identity; GitHub/Google retained');
 } finally { await page.close(); await browser.close(); }
})().catch(error => { console.error(error); process.exitCode=1; });
