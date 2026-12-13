'use strict';

// Real settings surface. Only the service IPC replies are synthetic.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { seed, denyRendererNetwork } = require('./settings-renderer-fixture.cjs');
const output = process.env.OPENBOT_UI_EVIDENCE;
assert(output && path.isAbsolute(output), 'Set OPENBOT_UI_EVIDENCE to an isolated directory');
fs.mkdirSync(output, { recursive: true });
const errors = [], externalRequests = [], checks = [];
let browser;

async function exercise(language, width) {
  const page = await browser.newPage({
    viewport: { width, height: width === 1440 ? 900 : 810 },
    colorScheme: language === 'en' ? 'dark' : 'light', reducedMotion: 'reduce'
  });
  page.setDefaultTimeout(6000);
  await denyRendererNetwork(page, externalRequests);
  await seed(page, { language, errors });
  await page.evaluate(() => {
    const fixture = window.localService = {
      port: 4818, running: false, publications: [], starts: 0, stops: 0, saves: 0
    };
    const status = () => ({
      ok: true, running: fixture.running, port: fixture.port,
      url: fixture.running ? 'http://127.0.0.1:' + fixture.port : '',
      bots: [{ id: 'ui_bot', name: '门门', available: true }],
      publications: structuredClone(fixture.publications), metrics: {}
    });
    Object.assign(window.grokbot, {
      botServiceStatus: async () => {
        if (fixture.failRefresh) throw new Error('synthetic, temporarily disconnected');
        return status();
      },
      botServiceConfigure: async ({port}) => {
        fixture.port = port;
        fixture.saves++;
        return status();
      },
      botServicePublish: async ({botId}) => {
        if (botId !== 'ui_bot') return {ok:false};
        fixture.publications = [{id:'pub', botId, name:'门门', botName:'门门', available:true, grants:[]}];
        return status();
      },
      botServiceStart: async () => {
        fixture.starts++;
        if (!fixture.publications.length) return {ok:false,code:'PUBLICATION_REQUIRED'};
        fixture.running = true;
        return status();
      },
      botServiceStop: async () => {
        fixture.stops++;
        fixture.running = false;
        return status();
      }
    });
  });
  const el = id => page.locator('#bot-service-' + id);
  const note = el('port-note'), port = el('port'), start = el('start'), stop = el('stop');
  const frame = async name => {
    await el('settings').evaluate(x => x.scrollIntoView({block:'start'}));
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(160);
    const info = await el('settings').evaluate(x => ({
      overflow:x.scrollWidth-x.clientWidth, note:document.getElementById('bot-service-port-note').innerText,
      starts:window.localService.starts, stops:window.localService.stops, saves:window.localService.saves,
      focus:document.activeElement?.id
    }));
    await page.screenshot({path:path.join(output,name+'-'+language+'-'+width+'.png')});
    assert(info.overflow <= 1, JSON.stringify(info));
    checks.push({language,width,name,...info});
    return info;
  };
  await page.locator('#btn-settings').click();
  await page.locator('#set-tab-apps').click();
  await page.locator('#bot-service-bot-select option[value="ui_bot"]').waitFor({state:'attached'});
  const empty = await frame('unpublished');
  assert(await start.isDisabled(), 'Start should be unavailable until a publication exists');
  assert.match(empty.note, language === 'en' ? /publish/i : /发布/);
  assert.equal(await start.getAttribute('aria-describedby'),'bot-service-port-note');
  assert.equal(empty.starts,0);
  await el('bot-select').selectOption('ui_bot');
  assert(await start.isDisabled(), 'A selection alone cannot start the service');
  await el('publish-button').click();
  await page.locator('#bot-service-start:enabled').waitFor();
  assert.doesNotMatch(await note.innerText(), /发布|publish/i);
  for (const invalid of ['80','65536','4818.5','']) {
    await port.fill(invalid);
    assert.equal(await port.getAttribute('aria-invalid'),'true');
    assert(await el('configure').isDisabled());
    assert(await start.isDisabled(), 'An invalid draft must not silently start the saved port');
    assert.match(await note.innerText(), /1024.*65535/);
  }
  await frame('invalid');
  await port.fill('5966');
  assert(await start.isDisabled());
  assert.equal(await port.getAttribute('aria-invalid'),'false');
  assert.match(await note.innerText(),language === 'en' ? /save/i : /保存/);
  await el('refresh').click();
  assert.equal(await port.inputValue(),'5966');
  assert(await start.isDisabled());
  await el('configure').press('Enter');
  await page.locator('#bot-service-start:enabled').waitFor();
  await start.press('Enter');
  await page.locator('#bot-service-stop:enabled').waitFor();
  const running = await frame('running');
  assert(await port.isDisabled());
  assert.equal(running.focus,'bot-service-stop');
  assert.equal(running.starts,1);
  assert.equal(running.saves,1);
  assert.match(await el('state').innerText(),/5966/);
  await stop.press('Enter');
  await page.locator('#bot-service-start:enabled').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id),'bot-service-start');
  // A different surface withdraws the publication after this page has loaded.
  await page.evaluate(() => {window.localService.publications=[];});
  await start.press('Enter');
  await page.locator('#bot-service-message[data-state="error"]').waitFor();
  const stale = await frame('withdrawn');
  assert(await start.isDisabled(), 'Withdrawn publication must not leave an enabled stale start action');
  assert.match(await el('message').innerText(), language === 'en' ? /publish|publication/i : /发布/);
  assert.doesNotMatch(await el('message').innerText(), /PUBLICATION_REQUIRED/);
  assert.equal(stale.starts,2, 'No automatic retry');
  assert.equal(stale.focus,'bot-service-bot-select');
  assert(await el('bot-select').isEnabled());
  await el('refresh').click();
  await page.locator('#bot-service-start:disabled').waitFor();
  const last=await frame('removed');
  assert.match(last.note, language === 'en' ? /publish/i : /发布/);
  assert.equal(last.stops,1);
  assert.equal(last.starts,2);
  assert(await start.isDisabled());
  await el('bot-select').selectOption('ui_bot');
  await el('publish-button').click();
  await page.locator('#bot-service-start:enabled').waitFor();
  await page.evaluate(() => {
    window.localService.publications = [];
    window.localService.failRefresh = true;
  });
  await start.press('Enter');
  await page.locator('#bot-service-message[data-state="error"]').waitFor();
  const failed = await frame('refresh-failed');
  assert.equal(failed.focus, 'bot-service-refresh');
  assert.equal(failed.starts, 3);
  assert.match(await el('message').innerText(), language === 'en' ? /refresh/i : /刷新/);
  assert(await start.isDisabled());
  assert(await el('publish-button').isDisabled());
  await page.evaluate(() => {window.localService.failRefresh = false;});
  await el('refresh').press('Enter');
  await page.locator('#bot-service-message[data-state="idle"]').waitFor({state:'attached'});
  assert.match(await note.innerText(),language === 'en' ? /publish/i : /发布/);
  assert(await start.isDisabled());
  assert(await el('bot-select').isEnabled());
  await page.close();
}

(async () => {
  browser = await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM,headless:true});
  try {
    for (const args of [['zh-CN',1440],['en',980],['zh-CN',420]]) await exercise(...args);
    assert.deepEqual(errors,[]);
    assert.deepEqual(externalRequests,[]);
    fs.writeFileSync(path.join(output,'report.json'),JSON.stringify({
      ok:true,scope:'Production renderer, synthetic service IPC, no listener',checks,errors,externalRequests
    },null,2)+'\n');
    console.log('PASS',checks.length,'states across three widths');
  } finally {
    await browser.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
