#!/usr/bin/env node
'use strict';
const fs = require('fs'), path = require('path'), os = require('os');
const { _electron } = require('playwright-core');
const root = path.resolve('/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-supervisor-market');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-cfg-'));
(async () => {
  const env = { ...process.env, OPENBOT_USERDATA: home };
  delete env.NODE_OPTIONS; delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env });
  const page = await app.firstWindow();
  await page.waitForFunction(() => !!window.grokbot);
  await page.waitForTimeout(1500);
  const before = await page.evaluate(() => ({
    panelClass: document.querySelector('#config-panel').className,
    hasToggle: !!document.querySelector('#toggle-config'),
    toolsVisible: !!(n => n && n.getClientRects().length)(document.querySelector('#cfg-tools-enabled'))
  }));
  console.log('before:', JSON.stringify(before));
  await page.evaluate(() => { const t = document.querySelector('#toggle-config'); t && t.click(); });
  await page.waitForTimeout(800);
  const after = await page.evaluate(() => {
    const panel = document.querySelector('#config-panel');
    const tools = document.querySelector('#cfg-tools-enabled');
    return {
      panelClass: panel.className,
      panelLen: (panel.innerHTML || '').length,
      panelHead: (panel.textContent || '').slice(0, 120),
      toolsExists: !!tools,
      toolsRect: JSON.stringify(tools && tools.getBoundingClientRect()),
      panelRect: JSON.stringify(panel.getBoundingClientRect()),
      toolsCount: document.querySelectorAll('#cfg-tools-enabled').length,
      chain: (() => { let n = tools, out = []; while (n && n !== document.body) { const cs = getComputedStyle(n); out.push(n.id || n.className + (cs.display === 'none' ? ':NONE' : '')); n = n.parentElement; } return out.slice(0, 8).join(' < '); })()
    };
  });
  console.log('after toggle:', JSON.stringify(after));
  await page.evaluate(() => { const t = document.querySelector('#inspector-advanced-toggle'); t && t.click(); });
  await page.waitForTimeout(500);
  const adv = await page.evaluate(() => {
    const tools = document.querySelector('#cfg-tools-enabled');
    return {
      advHidden: document.querySelector('#inspector-advanced') && document.querySelector('#inspector-advanced').hidden,
      toolsRect: tools && JSON.stringify(tools.getBoundingClientRect()),
      toolsCheckVisibility: tools ? tools.checkVisibility && tools.checkVisibility() : null
    };
  });
  console.log('after advanced:', JSON.stringify(adv));
  await app.close();
})().catch(e => { console.error(e); process.exit(1); });
