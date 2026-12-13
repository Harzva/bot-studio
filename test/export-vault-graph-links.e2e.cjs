'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const { exportGraph } = require('../scripts/export-vault-graph-links.cjs');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-links-fixture-'));
  let browser;
  try {
    const graph = path.join(root, 'graph'), staged = path.join(root, 'staged'), output = path.join(root, 'out/index.html');
    fs.mkdirSync(graph);
    fs.writeFileSync(path.join(graph,'graph.html'), '<!doctype html><html><head><script defer src="./graph-app.js"></script></head><body><button id="select">Select</button><div id="inspector-content"></div></body></html>');
    fs.writeFileSync(path.join(graph,'graph-app.js'), `const inspect = document.querySelector('#inspector-content');
      window.show = id => { inspect.innerHTML = '<div class="session-dossier"><p class="session-id-value"></p></div>'; inspect.querySelector('p').textContent = id; };
      document.querySelector('#select').addEventListener('click', () => show('both'));
      show('one');`);
    const names = {a:'Design', b:'Research <Library>'};
    for (const [vaultId,name] of Object.entries(names)) {
      const folder = path.join(staged, vaultId);
      fs.mkdirSync(folder,{recursive:true});
      const ids = vaultId === 'a' ? ['both','one'] : ['both'];
      fs.writeFileSync(path.join(folder,'imported-history-index.json'), JSON.stringify({vaultId, name, sessions:ids.map((s,i) => ({
        sourceConversationId:s, threadId:'thread_'+(vaultId + i).repeat(20), title:'PRIVATE_FIXTURE_DO_NOT_INCLUDE', transcript:'PRIVATE_FIXTURE_DO_NOT_INCLUDE'
      }))}));
    }
    assert.deepEqual(exportGraph({graph,staged,output}), {vaults:2,indexedSessions:2,mappedDestinations:3,ambiguousSessions:1});
    assert.ok(!fs.readFileSync(output,'utf8').includes('PRIVATE_FIXTURE_DO_NOT_INCLUDE'));
    browser = await chromium.launch({executablePath:process.env.CHROME_EXECUTABLE || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      headless:true, args:['--disable-background-networking']});
    const page = await browser.newPage({offline:true});
    await page.addInitScript(() => {
      window.protocolClicks = [];
      // Intercept navigation before the browser could invoke a real app.
      document.addEventListener('click', ev => {
        const link = ev.target.closest('a');
        if (link && link.protocol === 'botstudio:') { protocolClicks.push({uri:link.href, trusted:ev.isTrusted}); ev.preventDefault(); }
      });
    });
    await page.goto(pathToFileURL(output).href);
    const links = page.locator('[data-vault-destinations] a');
    await links.first().waitFor();
    assert.equal(await links.count(),1);
    assert.equal(await page.evaluate(() => protocolClicks.length),0);
    await page.locator('#select').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('[data-vault-destinations] a').length === 2);
    assert.equal(await page.evaluate(() => protocolClicks.length),0);
    assert.deepEqual(await links.allTextContents(),['在 Design 中打开','在 Research <Library> 中打开']);
    await links.nth(1).click();
    assert.deepEqual(await page.evaluate(() => protocolClicks), [{uri:'botstudio://vault/b/thread/thread_' + 'b0'.repeat(20),trusted:true}]);
    await page.evaluate(() => show('absent'));
    await page.waitForFunction(() => document.querySelector('[data-vault-destinations]')?.textContent.includes('尚未映射'));
    assert.equal(await links.count(),0);
    console.log('PASS graph assets load, unique/ambiguous/unmapped choices, exact destination, keyboard selection never launches, explicit trusted click only; synthetic fixture');
  } finally {
    if (browser) await browser.close();
    fs.rmSync(root,{recursive:true,force:true});
  }
}
main().catch(error => { console.error(error); process.exitCode=1; });
