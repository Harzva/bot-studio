'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {chromium} = require('playwright-core');
const {seed} = require('./settings-renderer-fixture.cjs');

const root = process.env.OPENBOT_RENDERER_ROOT || path.resolve(__dirname, '..');
const evidence = process.env.OPENBOT_REMOTE_SIGNAL_EVIDENCE ||
  '/Volumes/T7/Builds/openbot-sidebar-remote-feedback-r161/evidence/remote-signal';

(async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'r161-remote-signal-'));
  fs.mkdirSync(evidence, {recursive:true});
  const context = await chromium.launchPersistentContext(path.join(scratch, 'chrome'), {
    executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless:true,
    viewport:{width:1280,height:850},
    colorScheme:'light',
    userAgent:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36 Electron/39.0.0'
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  await page.route(/^https?:/i, route => route.abort());
  try {
    await seed(page, {root, language:'zh-CN', errors});
    await page.evaluate(() => {
      const base = structuredClone(window.__fixture.state.bots[0]);
      const bot = (id, name, avatar, color, nodeHostId, executionLocation='node') => ({
        ...structuredClone(base), id, name, avatar, color, nodeHostId, executionLocation,
        createdAt:Date.now(), messages:[], channels:{}, model:'fixture'
      });
      const bots = [
        bot('remote-main','远程主脑','peek','#5b8cff','host-main'),
        bot('remote-offline','离线远端','sprout','#0ea5a4','host-offline'),
        bot('remote-unconnected','未连接远端','pebble','#f59e0b','host-unconnected'),
        bot('remote-unread','状态未读取','wink','#ec4899','host-unread'),
        bot('local-worker','本机伙伴','nook','#64748b','', 'local')
      ];
      const next = Object.assign(structuredClone(window.__fixture.state), {bots, activeId:'remote-main', primaryBotId:'remote-main'});
      window.__fixture.state = next;
      localStorage.setItem('openbot.sidebar.organization.v1', JSON.stringify({
        pins:['remote-main'],
        groups:[{id:'remote-status',name:'远端伙伴',botIds:['remote-offline','remote-unconnected','remote-unread','local-worker'],pins:[]}],
        hiddenGroups:[]
      }));
      const checkedAt = Date.now();
      window.__remoteSignalTestSnapshot = {defaultNodeId:'host-main', statusRevision:1, nodes:[
        {nodeId:'host-main',hostId:'host-main',name:'连接节点',connected:true,connectionHealth:{state:'online',checkedAt}},
        {nodeId:'host-offline',hostId:'host-offline',name:'失败节点',connected:false,connectionHealth:{state:'offline',checkedAt}},
        {nodeId:'host-unconnected',hostId:'host-unconnected',name:'未连接节点',connected:false,connectionHealth:{state:'unknown',checkedAt:null}}
      ]};
      window.grokbot.nodeExecutionStatus = async () => {
        window.__fixture.remoteSignalReadCount = (window.__fixture.remoteSignalReadCount || 0) + 1;
        return window.__remoteSignalTestSnapshot;
      };
      window.__fixture.stateChanged(next);
    });
    await page.waitForFunction(() => window.__fixture.remoteSignalReadCount >= 1);
    await page.evaluate(() => window.__fixture.stateChanged(window.__fixture.state));

    const row = id => page.locator('#bot-list .bot-item[data-id="' + id + '"]');
    const badge = id => row(id).locator('.bot-node-signal');
    await page.waitForFunction(() => document.querySelectorAll('#bot-list .bot-node-signal').length === 4);
    await page.waitForTimeout(80);

    assert.equal(await badge('remote-main').getAttribute('data-signal'), 'online');
    assert.equal(await badge('remote-offline').getAttribute('data-signal'), 'offline');
    assert.equal(await badge('remote-unconnected').getAttribute('data-signal'), 'unknown');
    assert.equal(await badge('remote-unread').getAttribute('data-signal'), 'unknown');
    assert.equal(await row('local-worker').locator('.bot-node-signal').count(), 0, 'local Bots keep a clean avatar');
    assert.equal(await row('remote-main').locator('.bot-primary-corner').count(), 1, 'primary Bot marker stays visible');
    const avatarAccentCount = await page.locator('#bot-list .bot-item .ob-avatar').evaluateAll(nodes =>
      new Set(nodes.map(node => node.style.getPropertyValue('--ob-accent'))).size);
    assert(avatarAccentCount >= 4, 'state badges are compared over several avatar colors');

    const styleFor = id => badge(id).evaluate(el => {
      const css = getComputedStyle(el);
      return {
        width:css.width,
        height:css.height,
        background:css.backgroundColor,
        borderWidth:css.borderTopWidth,
        ariaHidden:el.getAttribute('aria-hidden'),
        barsDash:getComputedStyle(el.querySelector('.signal-bars')).strokeDasharray,
        breakGlyph:getComputedStyle(el.querySelector('.signal-break')).display,
        unknownMark:getComputedStyle(el.querySelector('.signal-unknown-mark')).display
      };
    });
    const onlineStyle = await styleFor('remote-main');
    const offlineStyle = await styleFor('remote-offline');
    const unknownStyle = await styleFor('remote-unconnected');
    assert.equal(onlineStyle.width, '16px');
    assert.equal(onlineStyle.height, '16px');
    assert.equal(onlineStyle.background, 'rgb(20, 122, 72)');
    assert.equal(offlineStyle.background, 'rgb(180, 35, 50)');
    assert.equal(unknownStyle.background, offlineStyle.background, 'unknown and disconnected states remain clearly red');
    assert.equal(onlineStyle.breakGlyph, 'none');
    assert.notEqual(offlineStyle.breakGlyph, 'none');
    assert.notEqual(unknownStyle.unknownMark, 'none');
    assert.notEqual(unknownStyle.barsDash, 'none', 'unknown remains recognizable as a signal, not a standalone error mark');
    assert.equal(await row('remote-main').locator('.bot-select').getAttribute('aria-description').then(value => value.includes('远端节点连接正常')), true);
    assert.equal(await row('remote-offline').locator('.bot-select').getAttribute('aria-description').then(value => value.includes('远端节点连接失败')), true);
    assert.equal(await row('remote-unconnected').locator('.bot-select').getAttribute('aria-description').then(value => value.includes('远端节点未连接')), true);
    assert.equal(await row('remote-unread').locator('.bot-select').getAttribute('aria-description').then(value => value.includes('远端节点状态尚未读取')), true);
    assert.equal(await row('remote-main').locator('.bot-select').getAttribute('title').then(value => value.includes('远端节点连接正常')), true, 'hover title explains the connection state in Chinese');

    const primaryCorner = await row('remote-main').locator('.bot-primary-corner').boundingBox();
    const signalCorner = await badge('remote-main').boundingBox();
    await page.screenshot({path:path.join(evidence,'remote-signal-normal.png')});
    assert(primaryCorner && signalCorner);
    const markersSeparated = primaryCorner.y + primaryCorner.height <= signalCorner.y ||
      signalCorner.y + signalCorner.height <= primaryCorner.y ||
      primaryCorner.x + primaryCorner.width <= signalCorner.x || signalCorner.x + signalCorner.width <= primaryCorner.x;
    assert(markersSeparated,
      'primary marker and connection badge stay in separate avatar corners');
    await page.evaluate(() => {
      const node = window.__remoteSignalTestSnapshot.nodes.find(item => item.nodeId === 'host-main');
      node.connected = false;
      node.connectionHealth = {state:'offline',checkedAt:Date.now()};
      window.__remoteSignalTestSnapshot.statusRevision += 1;
    });
    const beforeFailedRefresh = await page.evaluate(() => window.__fixture.remoteSignalReadCount || 0);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(before => window.__fixture.remoteSignalReadCount > before, beforeFailedRefresh);
    await page.evaluate(() => window.__fixture.stateChanged(window.__fixture.state));
    await page.waitForFunction(() => document.querySelector('#bot-list .bot-item[data-id="remote-main"] .bot-node-signal')?.dataset.signal === 'offline');
    assert.notEqual(await badge('remote-main').evaluate(el => getComputedStyle(el.querySelector('.signal-break')).display), 'none',
      'a status refresh changes the radio bars into the failure silhouette');

    await page.locator('#sidebar').evaluate(el => {
      el.style.width = '88px';
      el.style.flexBasis = '88px';
      el.dataset.compact = 'true';
    });
    await page.waitForTimeout(120);
    assert.equal(await badge('remote-main').evaluate(el => getComputedStyle(el).width), '16px', 'pinned signal remains visible in compact mode');
    assert.equal(await badge('remote-offline').evaluate(el => getComputedStyle(el).width), '16px', 'regular signal remains visible in compact mode');
    await page.screenshot({path:path.join(evidence,'remote-signal-compact.png')});

    await page.emulateMedia({colorScheme:'dark'});
    await page.evaluate(() => {
      const node = window.__remoteSignalTestSnapshot.nodes.find(item => item.nodeId === 'host-main');
      node.connected = true;
      node.connectionHealth = {state:'online',checkedAt:Date.now()};
      window.__remoteSignalTestSnapshot.statusRevision += 1;
    });
    const beforeOnlineRefresh = await page.evaluate(() => window.__fixture.remoteSignalReadCount || 0);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(before => window.__fixture.remoteSignalReadCount > before, beforeOnlineRefresh);
    await page.evaluate(() => window.__fixture.stateChanged(window.__fixture.state));
    await page.waitForFunction(() => document.querySelector('#bot-list .bot-item[data-id="remote-main"] .bot-node-signal')?.dataset.signal === 'online');
    await page.locator('#sidebar').evaluate(el => {
      el.style.removeProperty('width');
      el.style.removeProperty('flex-basis');
      delete el.dataset.compact;
    });
    await page.waitForTimeout(120);
    await page.screenshot({path:path.join(evidence,'remote-signal-dark.png')});

    const errorsText = errors.join('\n');
    assert.equal(errors.length, 0, errorsText);
    console.log(JSON.stringify({
      passed:true,
      statuses:{online:onlineStyle.background,offline:offlineStyle.background,unconnected:unknownStyle.background},
      evidence,
      screenshots:['remote-signal-normal.png','remote-signal-compact.png','remote-signal-dark.png']
    }, null, 2));
  } finally {
    await context.close();
    fs.rmSync(scratch, {recursive:true, force:true});
  }
})().catch(error => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
