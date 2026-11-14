'use strict';

// Uses the workspace markup, styles and JS from this checkout with a fake IPC
// bridge. It never starts Bot Studio or enqueues an executor task.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const root = path.join(__dirname, '..', 'renderer');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const index = read('index.html');
const screen = index.slice(index.indexOf('<div id="agent-mask"'), index.indexOf('<div id="task-mask"'));
const css = [...index.split('</head>')[0].matchAll(/<link\b[^>]*href="([^"?]+\.css)"[^>]*>|<style[^>]*>([\s\S]*?)<\/style>/g)]
  .map(match => match[2] || read(match[1])).join('\n');

async function fixture(page, locale) {
  await page.route('**/*', route => route.abort());
  await page.setContent('<!doctype html><html lang="' + locale + '"><head><style>' + css +
    '</style></head><body><button id="test-open" type="button">Open</button>' + screen + '</body></html>');
  await page.addScriptTag({ content:read('openbot-agent-workspace.js') });
  await page.evaluate(locale => {
    window.OpenBotI18n = { locale, t: (zh, en) => locale === 'en' ? en : zh };
    window.calls = [];
    window.versionState = { ok:true, executors:[
      {id:'agent:opencode',name:'OpenCode',version:'2.2.1',source:'system',installed:true},
      {id:'agent:codex',name:'Codex CLI',version:'0.168.1',source:'system',installed:true},
      {id:'agent:codex-appserver',name:'Codex App Server',version:'0.169.0',source:'desktop',installed:true},
      {id:'dsh',name:'DeepSeek Harness',version:'0.2.1',source:'bundled',installed:true},
      {id:'agui:x',name:'Remote <Executor> With a Long Display Name',version:null,source:'remote',installed:null}
    ], openCode:{supported:true,availableVersion:null} };
    const read = () => structuredClone(window.versionState);
    window.emit = () => window.listener?.();
    const workspace = () => ({ ok:true, agents:[{id:'codex',name:'Codex',vendor:'OpenAI',installed:true}], bots:[{
      id:'owned', name:'Fixture Bot', agentId:'codex', installed:true, specialties:['原始职责'],
      model:'mock', reasoningEffort:null, models:[{id:'mock',name:'Fixture model',reasoningEfforts:[]}]
    }] });
    OpenBotAgentWorkspace.init({bridge:{
      agentWorkspaceSnapshot:workspace, refreshAgentWorkspace:workspace,
      executorVersionStatus:read,
      checkExecutorVersions:() => {
        calls.push(['check']);
        versionState.openCode.availableVersion = '2.3.0';
        return read();
      },
      updateOpenCode:({version}) => new Promise(resolve => {
        calls.push(['update',version]);
        versionState.openCode.updating = true;
        emit();
        window.finish = success => {
          const activeVersion = success ? version : null;
          versionState.openCode = {supported:true,activeVersion,availableVersion:success ? null : version,
            canRollback:success,error:success ? null : 'SYNTHETIC_FAILURE'};
          if (success) Object.assign(versionState.executors[0], { version, source:'managed' });
          emit();
          resolve(read());
        };
      }),
      rollbackOpenCode:() => {
        calls.push(['rollback']);
        versionState.openCode = {supported:true,availableVersion:null,canRollback:false,activeVersion:null};
        Object.assign(versionState.executors[0], { version:'2.2.1', source:'system' });
        emit();
        return read();
      },
      onExecutorVersionsChanged: callback => {
        window.listener = callback;
        return () => { window.listener = null; };
      }
    }});
    document.querySelector('#test-open').onclick = () => OpenBotAgentWorkspace.open();
  }, locale);
  await page.locator('#test-open').click();
  await page.locator('[data-aw-runtime-current]').filter({hasText:'2.2.1'}).waitFor();
}

(async () => {
  const browser = await chromium.launch({ executablePath:process.env.OPENBOT_TEST_CHROMIUM, headless:true });
  const evidence = process.env.OPENBOT_UI_EVIDENCE;
  const errors = [];
  if (evidence) fs.mkdirSync(evidence,{recursive:true});
  async function shot(page, name) {
    if (evidence) await page.screenshot({path:path.join(evidence,name+'.png')});
  }
  try {
    const page = await browser.newPage({viewport:{width:1440,height:900},colorScheme:'light'});
    page.on('pageerror', error => errors.push(String(error)));
    await fixture(page, 'zh-CN');
    const check = page.locator('[data-aw-runtime-check]');
    const update = page.locator('[data-aw-runtime-update]');
    const rollback = page.locator('[data-aw-runtime-rollback]');
    const status = page.locator('[data-aw-runtime-status]');
    assert.equal(await update.isVisible(), false);
    await check.focus();
    await page.keyboard.press('Enter');
    await update.waitFor();
    assert.deepEqual(await page.evaluate(() => calls), [['check']]);
    assert.match(await update.innerText(), /2\.3\.0/);
    assert.match(await status.innerText(), /有新版/);
    await page.locator('.aw-version-details summary').click();
    const rows = await page.locator('[data-aw-runtime-rows]').innerText();
    assert.match(rows, /Codex CLI[\s\S]*0\.168\.1[\s\S]*Codex App Server[\s\S]*0\.169\.0/);
    assert.match(rows, /Remote <Executor>[\s\S]*远端管理/);
    await shot(page,'01-versions-offer-light');

    await update.focus();
    await page.keyboard.press('Enter');
    assert.match(await status.innerText(), /正在更新/);
    await page.keyboard.press('Enter');
    assert.deepEqual(await page.evaluate(() => calls), [['check'],['update','2.3.0']]);
    await page.evaluate(() => finish(false));
    await status.filter({hasText:'未完成'}).waitFor();
    assert.match(await page.locator('[data-aw-runtime-current]').innerText(), /2\.2\.1/);
    assert.equal(await update.evaluate(node => document.activeElement === node), true);
    await shot(page,'02-versions-failure-light');

    await update.click();
    await page.evaluate(() => finish(true));
    await rollback.waitFor();
    assert.match(await page.locator('[data-aw-runtime-current]').innerText(), /2\.3\.0.*Bot Studio 管理/);
    assert.equal(await rollback.evaluate(node => document.activeElement === node), true);
    await rollback.click();
    await rollback.waitFor({state:'hidden'});
    assert.match(await page.locator('[data-aw-runtime-current]').innerText(), /2\.2\.1/);
    assert.equal(await check.evaluate(node => document.activeElement === node), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => window.listener), null);
    assert.equal(await page.locator('#test-open').evaluate(node => document.activeElement === node), true);

    const narrow = await browser.newPage({viewport:{width:980,height:760},colorScheme:'dark'});
    narrow.on('pageerror', error => errors.push(String(error)));
    await fixture(narrow, 'en');
    await narrow.locator('[data-aw-bot="owned"] [data-aw-details] summary').click();
    const draft = narrow.locator('[data-aw-specialties]');
    await draft.fill('draft must survive');
    await narrow.evaluate(() => { versionState.openCode.availableVersion = '2.3.0'; emit(); });
    await narrow.locator('[data-aw-runtime-update]').waitFor();
    assert.equal(await draft.inputValue(), 'draft must survive');
    assert.equal(await draft.evaluate(node => document.activeElement === node), true);
    assert.deepEqual(await narrow.evaluate(() => calls), []);
    await narrow.locator('.aw-version-details summary').focus();
    await narrow.keyboard.press('Enter');
    await narrow.evaluate(() => emit());
    assert.equal(await narrow.locator('.aw-version-details summary').evaluate(node => node.parentElement.open && document.activeElement === node), true);
    await shot(narrow,'03-versions-980-dark');
    await narrow.setViewportSize({width:390,height:720});
    assert.equal(await narrow.locator('.aw-body').evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
    await shot(narrow,'04-versions-narrow-dark');
    const body = narrow.locator('#agent-mask .aw-body');
    const bottom = narrow.locator('[data-aw-chat]');
    await bottom.scrollIntoViewIfNeeded();
    assert.ok(await body.evaluate(node => node.scrollTop > 0));
    assert.ok((await bottom.boundingBox()).y + (await bottom.boundingBox()).height <=
      (await body.boundingBox()).y + (await body.boundingBox()).height + 1);
    await shot(narrow,'05-versions-narrow-scrolled');
    assert.deepEqual(errors, []);
    console.log('PASS version/source rows, manual and background offers, click-only activation, duplicate guard, failure, rollback, focus, narrow layout');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
