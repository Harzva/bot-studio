'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');

const root = process.env.OPENBOT_UI_ROOT || path.resolve(__dirname, '..');
const out = process.env.OPENBOT_THREE_TABS_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-three-tabs-'));
fs.mkdirSync(out, { recursive: true });

let browser;
const checks = [];
function check(name, ok) {
  assert.ok(ok, name);
  checks.push(name);
}

async function visibleSignature(page) {
  return page.evaluate(() => {
    const panel = document.getElementById('set-panel-apps');
    const isVis = (el) => {
      if (!el || el.hidden || el.tagName === 'DIALOG') return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const topItems = [];
    const gridApps = [];
    for (const child of panel.children) {
      if (!isVis(child)) continue;
      if (child.classList.contains('apps-grid')) {
        for (const card of child.children) {
          if (isVis(card)) {
            if (card.id === 'human-escalation-section') topItems.push(card.id);
            else gridApps.push(card.dataset.app || card.id || card.className);
          }
        }
      } else {
        topItems.push(child.id || (child.className + ':' + (child.dataset.appsGroup || 'none')));
        if (child.matches('#set-apps-accounts, #set-apps-connect-layout, #set-apps-connection-sources, #desktop-plugin-manager-section')) {
          for (const entry of child.children) if (entry.id && isVis(entry)) topItems.push(entry.id);
        }
      }
    }
    return {
      title: document.getElementById('set-page-title').textContent.trim(),
      labelledBy: panel.getAttribute('aria-labelledby'),
      selectedTabs: Array.from(document.querySelectorAll('[data-settings-tab][aria-selected="true"]')).map((b) => b.id),
      topItems,
      gridApps,
      scrollHeight: panel.scrollHeight
    };
  });
}

(async () => {
  browser = await chromium.launch({
    executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true
  });
  const errors = [];
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    reducedMotion: 'reduce'
  });
  // Isolated UI test only. Preload the actual plugin renderer and have
  // the same desktop surface lifecycle announce its local availability.
  // No shell, terminal session, network, signing or registry is involved.
  await page.addInitScript({path:path.join(root,'plugins/superterminal/renderer/openbot-superterminal.js')});
  await page.addInitScript(()=>{
    const listeners=[];
    let bridge;
    Object.defineProperty(window,'grokbot',{configurable:true,get(){return bridge;},set(api){
      bridge=api;
      if(!api)return;
      api.desktopPluginRendererAssets=async id=>id==='superterminal'&&window.terminalFixtureAvailable
        ?{ok:true,bundle:{releaseDigest:'renderer-fixture',epoch:1,styles:[],scripts:[]}}:{ok:false};
      api.onDesktopPluginChanged=listener=>{listeners.push(listener);return ()=>{};};
      window.enableTerminalFixture=()=>{
        window.terminalFixtureAvailable=true;
        for(const listener of listeners)listener({id:'superterminal'});
      };
    }});
  });
  await seed(page, { root, errors });
  // Wait past openbot-skin-market.js 100ms autoMount timer
  await page.waitForTimeout(220);

  check(
    'Boot completes without renderer errors and renders workspace, sidebar bots, header, and chat composer',
    errors.length === 0 &&
      (await page.locator('#workspace').isVisible()) &&
      (await page.locator('#bot-list .bot-item').count()) >= 2 &&
      (await page.locator('#bot-header').isVisible()) &&
      (await page.locator('#chat-input').isVisible())
  );

  await page.click('#btn-settings');
  await page.locator('#set-mask').waitFor({ state: 'visible' });
  await page.click('#set-back');
  await page.locator('#set-mask').waitFor({ state: 'hidden' });
  check('Settings Back button closes Settings cleanly', await page.locator('#set-mask').isHidden());

  await page.click('#btn-settings');
  await page.locator('#set-mask').waitFor({ state: 'visible' });

  // Production intentionally hides integrations without an action. Verify
  // that default first. Then exercise the complete legacy directory with its
  // own supported opt-in; it must still categorize all 27 entries correctly.
  const catalog=page.locator('#set-panel-apps .apps-grid [data-app]');
  const installed=await catalog.evaluateAll(nodes=>nodes.map(n=>n.dataset.app).sort());
  assert.deepEqual(installed,['aliyundrive','baidu-netdisk','feishu','quark-drive','telegram','weixin']);
  await page.fill('#set-search','钉钉');
  check('Cold default search does not offer planned placeholders',await page.locator('#set-search-list button').count()===0);
  await page.fill('#set-search','');
  const planned=await page.evaluate(()=>window.OpenBotAppCatalog.mount(document.querySelector('#set-panel-apps .apps-grid'),{includePlanned:true}));
  check('Full directory opt-in makes all legacy entries available for category testing',planned===21 && await catalog.count()===27);

  // Cold-start search from General tab BEFORE visiting any of the 3 sub-tabs:
  // dynamically mounted catalog channel cards (e.g. DingTalk) must already route to 消息与设备.
  await page.fill('#set-search', '钉钉');
  const coldDingCategory = await page
    .locator('#set-search-list button .settings-result-category')
    .first()
    .textContent();
  await page.locator('#set-search-list button').filter({ hasText: '钉钉' }).first().click();
  check(
    'Cold-start Settings search from General routes catalog messaging card (钉钉) directly to 消息与设备',
    coldDingCategory === '消息与设备' &&
      (await page.locator('#set-tab-channels').getAttribute('aria-selected')) === 'true' &&
      (await page.locator('.apps-grid [data-app="dingtalk"]').isVisible())
  );

  await page.click('#set-tab-apps');
  const appsSig = await visibleSignature(page);
  await page.screenshot({ path: path.join(out, '01-tab-apps-light.png') });

  await page.click('#set-tab-plugins');
  check('An unavailable SuperTerminal stays out of the plugin list',await page.locator('#superterminal-section').isHidden());
  await page.evaluate(()=>window.enableTerminalFixture());
  await page.locator('#superterminal-section:not([data-apps-unavailable])').waitFor({state:'visible',timeout:5000});
  const pluginsSig = await visibleSignature(page);
  await page.screenshot({ path: path.join(out, '02-tab-plugins-light.png') });

  await page.click('#set-tab-channels');
  const channelsSig = await visibleSignature(page);
  await page.screenshot({ path: path.join(out, '03-tab-channels-light.png') });

  check(
    'Each of the three tabs sets its own page title, aria-labelledby, and single aria-selected tab',
    appsSig.title === '应用连接' &&
      appsSig.labelledBy === 'set-tab-apps' &&
      JSON.stringify(appsSig.selectedTabs) === JSON.stringify(['set-tab-apps']) &&
      pluginsSig.title === '插件与组件' &&
      pluginsSig.labelledBy === 'set-tab-plugins' &&
      JSON.stringify(pluginsSig.selectedTabs) === JSON.stringify(['set-tab-plugins']) &&
      channelsSig.title === '消息与设备' &&
      channelsSig.labelledBy === 'set-tab-channels' &&
      JSON.stringify(channelsSig.selectedTabs) === JSON.stringify(['set-tab-channels'])
  );

  fs.writeFileSync(path.join(out,'section-signatures.json'),JSON.stringify({appsSig,pluginsSig,channelsSig},null,2));
  const overlapAppsPlugins = appsSig.topItems.filter((x) => pluginsSig.topItems.includes(x));
  const overlapAppsChannels = appsSig.topItems.filter((x) => channelsSig.topItems.includes(x));
  const overlapPluginsChannels = pluginsSig.topItems.filter((x) => channelsSig.topItems.includes(x));
  const overlapGrid = appsSig.gridApps.filter((x) => channelsSig.gridApps.includes(x));

  check(
    'Visible sections and app cards across Apps, Plugins, and Channels are non-empty and strictly disjoint',
    appsSig.topItems.length >= 6 &&
      pluginsSig.topItems.length >= 7 &&
      channelsSig.topItems.length >= 7 &&
      overlapAppsPlugins.length === 0 &&
      overlapAppsChannels.length === 0 &&
      overlapPluginsChannels.length === 0 &&
      overlapGrid.length === 0 &&
      pluginsSig.gridApps.length === 0
  );

  check(
    'Apps tab shows account/service/AG-UI/Codex sections plus the 19 productivity/dev/cloud-drive cards',
    appsSig.topItems.includes('agui-connections') &&
      appsSig.topItems.includes('bot-service-settings') &&
      appsSig.topItems.includes('multi-codex-home-section') &&
      appsSig.topItems.includes('apps-integrations-heading') &&
      appsSig.gridApps.length === 19 &&
      appsSig.gridApps.includes('github') &&
      appsSig.gridApps.includes('notion') &&
      appsSig.gridApps.includes('baidu-netdisk') &&
      !appsSig.gridApps.includes('telegram') &&
      !appsSig.topItems.includes('skin-market-mount-point')
  );

  check(
    'Plugins tab shows desktop plugins, Magpie, SuperTerminal, DSH Hub, Office, Skin Workshop, and Algorithm Lab while hiding unavailable JEV',
    pluginsSig.topItems.includes('magpie-interconnect-section') &&
      pluginsSig.topItems.includes('desktop-plugin-manager-section') &&
      pluginsSig.topItems.includes('superterminal-section') &&
      pluginsSig.topItems.includes('dsh-hub-settings-section') &&
      pluginsSig.topItems.includes('office-runtime-section') &&
      pluginsSig.topItems.includes('skin-market-mount-point') &&
      pluginsSig.topItems.includes('algorithm-lab-section') &&
      !pluginsSig.topItems.includes('jev-settings')
  );

  check(
    'Channels tab shows hardware inventory, mobile web, native voice, NAS, and the 8 messaging channel cards',
    channelsSig.topItems.includes('apps-hardware') &&
      channelsSig.topItems.includes('apps-software-title') &&
      channelsSig.topItems.includes('mobile-web-section') &&
      channelsSig.topItems.includes('native-voice-section') &&
      channelsSig.topItems.includes('nas-app-section') &&
      channelsSig.topItems.includes('apps-channels-heading') &&
      channelsSig.topItems.includes('human-escalation-section') &&
      JSON.stringify([...channelsSig.gridApps].sort()) ===
        JSON.stringify(['discord', 'dingtalk', 'feishu', 'qq', 'slack', 'teams', 'telegram', 'weixin'].sort())
  );

  const domOrderOk = await page.evaluate(() => {
    const dp = document.getElementById('desktop-plugin-manager-section');
    const nas = document.getElementById('nas-app-section');
    const magpie = document.getElementById('magpie-interconnect-section');
    const st = document.getElementById('superterminal-section');
    const hw = document.getElementById('apps-hardware');
    const sw = document.getElementById('apps-software-title');
    const tgt = document.querySelector('#set-panel-apps .apps-target');
    return (
      dp.contains(magpie) && Boolean(magpie.compareDocumentPosition(st) & Node.DOCUMENT_POSITION_FOLLOWING) &&
      dp.nextElementSibling === nas &&
      nas.nextElementSibling === st &&
      Boolean(hw.compareDocumentPosition(sw) & Node.DOCUMENT_POSITION_FOLLOWING) &&
      Boolean(sw.compareDocumentPosition(tgt) & Node.DOCUMENT_POSITION_FOLLOWING)
    );
  });
  check('Required DOM sibling adjacency and hardware-before-software invariants remain intact', domOrderOk);

  // Verify tab hover vs selected visual distinction in Light and Dark schemes
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.click('#set-tab-apps');
    await page.hover('#set-tab-channels');
    await page.waitForTimeout(150);
    const tabStyles = await page.evaluate(() => {
      const sel = getComputedStyle(document.getElementById('set-tab-apps'));
      const hov = getComputedStyle(document.getElementById('set-tab-channels'));
      const idle = getComputedStyle(document.getElementById('set-tab-plugins'));
      return {
        selBg: sel.backgroundColor,
        selWeight: sel.fontWeight,
        hovBg: hov.backgroundColor,
        hovWeight: hov.fontWeight,
        idleBg: idle.backgroundColor
      };
    });
    check(
      'Selected and hovered Settings tabs remain visually distinct in ' + scheme + ' theme',
      tabStyles.selBg !== tabStyles.hovBg &&
        Number(tabStyles.selWeight) > Number(tabStyles.hovWeight) &&
        tabStyles.hovBg !== tabStyles.idleBg
    );
  }
  await page.emulateMedia({ colorScheme: 'light' });

  // Cross-tab pathway links
  await page.click('#set-tab-apps');
  if (!await page.locator('.apps-other-connections[open]').count()) await page.locator('#apps-other-summary').press('Enter');
  check('Expanded connections expose DSH navigation',await page.locator('#apps-path-dsh-hub').isVisible());
  await page.click('#apps-path-dsh-hub');
  check(
    'Clicking DSH Market pathway from Apps switches to Plugins tab and reveals DSH Hub section',
    (await page.locator('#set-tab-plugins').getAttribute('aria-selected')) === 'true' &&
      (await page.locator('#dsh-hub-settings-section').isVisible())
  );

  await page.click('#set-tab-apps');
  if (!await page.locator('.apps-other-connections[open]').count()) await page.locator('#apps-other-summary').press('Enter');
  check('Expanded connections expose messaging navigation',await page.locator('#apps-path-channels').isVisible());
  await page.click('#apps-path-channels');
  check(
    'Clicking Messaging Channels pathway from Apps switches to Channels tab and reveals Channels heading',
    (await page.locator('#set-tab-channels').getAttribute('aria-selected')) === 'true' &&
      (await page.locator('#apps-channels-heading').isVisible())
  );

  // Search routing across all 3 split tabs
  await page.fill('#set-search', '百度云');
  await page.locator('.settings-search-result').filter({ hasText: '百度网盘' }).click();
  check(
    'Searching Baidu Netdisk routes to Apps tab and reveals Baidu Netdisk card',
    (await page.locator('#set-tab-apps').getAttribute('aria-selected')) === 'true' &&
      (await page.locator('#set-panel-apps [data-app="baidu-netdisk"]').isVisible())
  );

  await page.fill('#set-search', 'SuperTerminal');
  await page.locator('.settings-search-result').filter({ hasText: 'SuperTerminal' }).first().click();
  check(
    'Searching SuperTerminal routes to Plugins tab and reveals SuperTerminal card',
    (await page.locator('#set-tab-plugins').getAttribute('aria-selected')) === 'true' &&
      (await page.locator('#superterminal-section').isVisible())
  );

  await page.fill('#set-search', 'Telegram');
  await page.locator('.settings-search-result').filter({ hasText: 'Telegram' }).first().click();
  check(
    'Searching Telegram routes to Channels tab and reveals Telegram card',
    (await page.locator('#set-tab-channels').getAttribute('aria-selected')) === 'true' &&
      (await page.locator('#set-panel-apps [data-app="telegram"]').isVisible())
  );

  await page.keyboard.press('Escape');
  await page.locator('#set-mask').waitFor({ state: 'hidden' });
  check('Zero renderer errors throughout full interaction flow', errors.length === 0);

  fs.writeFileSync(
    path.join(out, 'three-tabs-verification.json'),
    JSON.stringify({ ok: true, checksCount: checks.length, checks }, null, 2) + '\n'
  );
  console.log('PASS settings-three-tabs-split: ' + checks.length + ' checks (' + out + ')');
})()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (browser) await browser.close();
  });
