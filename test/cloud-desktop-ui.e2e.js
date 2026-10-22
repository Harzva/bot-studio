'use strict';

// Real source Electron cloud-desktop UI acceptance. Run this explicitly with
// an owned connection file; it never substitutes a mocked renderer bridge.
//
//   OPENBOT_DESKTOP_UI_CONNECTION=/private/owned-ui-connection.json \
//   OPENBOT_DESKTOP_UI_PORT=14722 node test/cloud-desktop-ui.e2e.js
//
// The connection file is read only in memory. Tokens are never logged or
// written to the evidence receipt.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const connectionPath = process.env.OPENBOT_DESKTOP_UI_CONNECTION || '';
const evidence = path.resolve(process.env.OPENBOT_DESKTOP_UI_EVIDENCE || path.join(root, 'E', 'cloud-desktop-ui'));
const uiPort = process.env.OPENBOT_DESKTOP_UI_PORT || '14722';
const uiUrl = process.env.OPENBOT_DESKTOP_UI_URL || 'http://127.0.0.1:' + uiPort;
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cloud-desktop-ui-'));
const botId = 'ui_cloud_desktop_local';
const checks = [];
const check = (name, condition) => {
  assert.ok(condition, name);
  checks.push(name);
  console.log('PASS ' + name);
};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

if (!connectionPath || !fs.existsSync(connectionPath)) {
  console.error('OPENBOT_DESKTOP_UI_CONNECTION must point to an owned private connection JSON.');
  process.exitCode = 2;
} else {
  const connection = JSON.parse(fs.readFileSync(connectionPath, 'utf8'));
  const token = String(connection.token || '');
  if (!token) throw new Error('owned connection JSON has no token');
  fs.mkdirSync(evidence, { recursive: true });
  const bot = {
    id: botId,
    name: '云端桌面验收主脑',
    avatar: 'orbit',
    color: '#5b8cff',
    model: '',
    temperature: .7,
    toolsEnabled: false,
    executionLocation: 'local',
    messages: [], files: [], skills: [], persona: '', channels: {},
    memory: { profile: '', journal: [] }
  };
  fs.writeFileSync(path.join(data, 'bots.json'), JSON.stringify({
    version: 7,
    bots: [bot],
    activeId: bot.id,
    primaryBotId: bot.id,
    configOpen: false,
    view: 'chat',
    orgMinimal: false,
    shared: { files: [], skills: [] }
  }));

  let app;
  let appPid = null;
  let appExit = null;
  let remoteId = '';
  let authoredFile = '';
  const authoredText = 'OpenBot App 云桌面验收\n通过真实编辑器保存，UTF-8 中文。\n' + Date.now() + '\n';
  const errors = [];
  const receipt = { ok: false, checks, evidence, uiUrl };

  (async () => {
    const env = { ...process.env, OPENBOT_USERDATA: data };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    const executablePath = process.env.OPENBOT_E2E_APP || require(path.join(root, 'node_modules/electron'));
    const args = process.env.OPENBOT_E2E_APP ? [] : [root];
    app = await _electron.launch({ executablePath, args, cwd: root, env, timeout: 45000 });
    appPid = app.process()?.pid || null;
    app.process()?.once('exit', (code, signal) => { appExit = { code, signal }; });
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept());
    const window = await app.browserWindow(page);
    await window.evaluate(w => w.setSize(1440, 940));
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await page.waitForSelector('#btn-cloud');

    // Connect through the product's real cloud wizard to the owned node.
    await page.click('#btn-cloud');
    await page.locator('#cloud-existing').click();
    await page.locator('#cloud-node-address').fill(uiUrl);
    await page.locator('#cloud-access-token').fill(token);
    await page.locator('#cloud-test-existing').click();
    await page.locator('[data-cloud-step="connect-review"]').waitFor({ timeout: 30000 });
    const remoteCount = await page.locator('input[name="cloud-remote-bot"]').count();
    check('owned cloud node exposes at least one remote Bot', remoteCount > 0);
    await page.click('#cloud-finish-connect');
    await page.locator('[data-cloud-step="ready"]').waitFor({ timeout: 30000 });
    await page.locator('#cloud-done').click();

    const state = await page.evaluate(() => window.grokbot.loadState());
    const remote = state.bots.find(item => item.executionLocation === 'node');
    assert.ok(remote, 'cloud wizard mirrored a remote Bot');
    remoteId = remote.id;
    const row = page.locator('.bot-item[data-id="' + remoteId + '"] .bot-select');
    await row.click();
    await page.click('#btn-more');
    await page.locator('#toggle-config').click();
    const card = page.locator('[data-ob-desktop][data-bot-id="' + remoteId + '"]');
    await card.waitFor({ timeout: 30000 });
    await page.waitForTimeout(1200);

    // The card must be backed by the real desktop driver. If this fixture has
    // permission disabled, grant it through the explicit product control.
    const permission = card.locator('[data-ob-desktop-permission]');
    if (await permission.count() && (await permission.innerText()) === '开启桌面权限') {
      await permission.click();
      await page.waitForTimeout(900);
    }
    check('authorized desktop exposes an explicit revoke control',
      await card.locator('[data-ob-desktop-permission]').innerText() === '关闭桌面权限');
    check('desktop shortcut list includes Ctrl+L',
      await card.locator('[data-ob-desktop-key] option[value="Ctrl+L"]').count() === 1);

    // A running fixture may already have a view; otherwise create one through
    // the UI. No direct mocked desktopRequest is used in this test.
    const open = card.locator('[data-ob-desktop-open]');
    if (await open.count() && !(await open.isDisabled())) {
      await open.click();
    }
    await page.waitForFunction(
      id => !!document.querySelector('[data-ob-desktop][data-bot-id="' + id + '"] [data-ob-desktop-img]'),
      remoteId,
      { timeout: 20000 }
    );
    check('real cloud desktop capture is rendered in the card', await card.locator('[data-ob-desktop-img]').count() === 1);

    const control = card.locator('[data-ob-desktop-control]');
    if (await control.count() && (await control.innerText()) === '接管桌面') {
      await control.click();
      await page.waitForTimeout(900);
    }
    await page.waitForFunction(id => {
      const value = window.OpenBotDesktop.stateFor(id);
      return value.owner === 'human' && !value.busy && !value.loading && value.shot?.inputRevision === value.inputRevision &&
        !document.querySelector('[data-ob-desktop][data-bot-id="' + id + '"] [data-ob-desktop-text]')?.disabled;
    }, remoteId, { timeout:20000 });
    check('human takeover enables desktop text input', await card.locator('[data-ob-desktop-text]').isEnabled());

    const focus = card.locator('[data-ob-desktop-focus]');
    check('card exposes an in-app desktop enlargement control', await focus.count() === 1 && await focus.isEnabled());
    await focus.click();
    const modal = page.locator('[data-ob-desktop-focus-modal="' + remoteId + '"]');
    await modal.waitFor({ timeout: 10000 });
    const focusGeometry = await page.evaluate(id => {
      const cardFrame = document.querySelector('[data-ob-desktop][data-bot-id="' + id + '"] .ob-desktop-frame');
      const modalFrame = document.querySelector('[data-ob-desktop-focus-modal="' + id + '"] .ob-desktop-focus-frame');
      const image = modalFrame?.querySelector('img');
      const a = cardFrame?.getBoundingClientRect();
      const b = modalFrame?.getBoundingClientRect();
      return { cardWidth: a?.width || 0, modalWidth: b?.width || 0, imageWidth: image?.getBoundingClientRect().width || 0 };
    }, remoteId);
    check('enlarged desktop frame uses materially more width than the right card',
      focusGeometry.modalWidth > focusGeometry.cardWidth * 2 && focusGeometry.imageWidth > focusGeometry.cardWidth * 2);
    check('enlarged view keeps takeover and text controls',
      await modal.locator('[data-focus-forward="control"]').count() === 1 &&
      await modal.locator('[data-ob-desktop-focus-key]').count() === 1 &&
      await modal.locator('[data-ob-desktop-focus-text]').count() === 1);

    const focusText = modal.locator('[data-ob-desktop-focus-text]');
    const focusDraft = '放大视图草稿 UTF-8';
    await focusText.fill(focusDraft);
    await modal.locator('[data-ob-desktop-focus-key]').selectOption('Ctrl+L');
    await wait(4600);
    check('expanded text draft survives two polling refreshes', await focusText.inputValue() === focusDraft);
    check('expanded view keeps the selected Ctrl+L shortcut', await modal.locator('[data-ob-desktop-focus-key]').inputValue() === 'Ctrl+L');
    await page.screenshot({ path: path.join(evidence, 'cloud-desktop-ui-focus.png') });
    await window.evaluate(w => w.setSize(1280, 820));
    await wait(200);
    await page.screenshot({ path: path.join(evidence, 'cloud-desktop-ui-focus-1280.png') });
    await window.evaluate(w => w.setSize(1440, 940));
    await modal.locator('[data-ob-desktop-focus-close]').click();
    check('closing expanded view leaves the cloud card and frame mounted',
      await card.locator('[data-ob-desktop-img]').count() === 1 && await page.locator('[data-ob-desktop-focus-modal="' + remoteId + '"]').count() === 0);

    const draft = '云端桌面草稿\n第二行 UTF-8';
    const task = '保留这条云端任务草稿';
    const text = card.locator('[data-ob-desktop-text]');
    const taskInput = card.locator('[data-ob-desktop-task]');
    await text.fill(draft);
    await taskInput.fill(task);
    await card.locator('[data-ob-desktop-key]').selectOption('Ctrl+L');
    const caret = draft.indexOf('第二行');
    await text.focus();
    await page.evaluate(index => {
      const node = document.querySelector('[data-ob-desktop-text]');
      node.setSelectionRange(index, index);
    }, caret);
    // Polling is capped at one capture per two seconds. Wait through two
    // polls so the old replaceWith path would have visibly lost the draft.
    await wait(4600);
    const afterPoll = await page.evaluate(() => {
      const textNode = document.querySelector('[data-ob-desktop-text]');
      const taskNode = document.querySelector('[data-ob-desktop-task]');
      const keyNode = document.querySelector('[data-ob-desktop-key]');
      return {
        text: textNode?.value || '',
        task: taskNode?.value || '',
        key: keyNode?.value || '',
        activeText: document.activeElement === textNode,
        selectionStart: textNode?.selectionStart,
        selectionEnd: textNode?.selectionEnd
      };
    });
    check('desktop text draft survives two polling refreshes', afterPoll.text === draft);
    check('desktop task draft survives two polling refreshes', afterPoll.task === task);
    check('selected Ctrl+L survives two polling refreshes', afterPoll.key === 'Ctrl+L');
    check('desktop text focus and caret survive polling refreshes',
      afterPoll.activeText && afterPoll.selectionStart === caret && afterPoll.selectionEnd === caret);

    const current = () => page.evaluate(id => {
      const value = window.OpenBotDesktop.stateFor(id);
      return { busy: value.busy, inputRevision: value.inputRevision, generation: value.generation,
        running: value.running, owner: value.owner, error: value.error };
    }, remoteId);
    const inputAction = async trigger => {
      const before = await current();
      await trigger();
      await page.waitForFunction(({ id, revision }) => {
        const value = window.OpenBotDesktop.stateFor(id);
        return !value.busy && value.inputRevision > revision && value.shot?.inputRevision === value.inputRevision;
      }, { id: remoteId, revision: before.inputRevision }, { timeout: 15000 });
      assert.equal((await current()).error, '', 'real input should not leave an error');
      await wait(900);
    };
    const sendKey = key => inputAction(async () => {
      await modal.locator('[data-ob-desktop-focus-key]').selectOption(key);
      await modal.locator('[data-ob-desktop-focus-send-key]').click();
    });
    const paste = value => inputAction(async () => {
      await modal.locator('[data-ob-desktop-focus-text]').fill(value);
      await modal.locator('[data-ob-desktop-focus-send-text]').click();
    });
    await inputAction(() => card.locator('[data-ob-desktop-launch="editor"]').click());
    await card.locator('[data-ob-desktop-focus]').click();
    await modal.waitFor();
    await paste(authoredText);
    await sendKey('Ctrl+S');
    await sendKey('Ctrl+A');
    authoredFile = 'app-ui-' + Date.now() + '.txt';
    await paste('/home/desktop/Workspace/' + authoredFile);
    await sendKey('Enter');
    await page.waitForFunction(id => { const image=document.querySelector('[data-ob-desktop-focus-modal="'+id+'"] img'); return image && image.complete && image.naturalWidth===1280; },remoteId,{timeout:20000});
    await page.screenshot({ path: path.join(evidence, 'cloud-desktop-ui-focus-authored.png') });
    await modal.locator('[data-ob-desktop-focus-close]').click();
    await card.locator('[data-ob-desktop-files]').click();
    await card.locator('[data-ob-desktop-save="' + authoredFile + '"]').waitFor();
    check('App controls author and save a new UTF-8 file in the real cloud editor', true);
    await page.screenshot({ path: path.join(evidence, 'cloud-desktop-ui-authored-file.png') });

    await card.locator('[data-ob-desktop-control="release"]').click();
    await page.waitForFunction(id => window.OpenBotDesktop.stateFor(id).owner === 'agent', remoteId);
    check('handback disables manual text input', await card.locator('[data-ob-desktop-text]').isDisabled());
    await card.locator('[data-ob-desktop-permission][data-enabled="false"]').click();
    await card.locator('[data-ob-desktop-permission][data-enabled="true"]').waitFor();
    check('explicit desktop permission revocation is reflected by the real node', !(await page.evaluate(id => window.OpenBotDesktop.stateFor(id).desktopEnabled, remoteId)));
    // Restore this owned fixture for the next packaged acceptance run.
    await card.locator('[data-ob-desktop-permission][data-enabled="true"]').click();
    await card.locator('[data-ob-desktop-permission][data-enabled="false"]').waitFor();
    await card.locator('[data-ob-desktop-open]').click();
    await page.waitForFunction(id => window.OpenBotDesktop.stateFor(id).running === true, remoteId);
    await page.screenshot({ path: path.join(evidence, 'cloud-desktop-ui-real.png') });
    check('renderer reports no page errors', errors.length === 0);
    receipt.ok = true;
    receipt.remoteBotId = remoteId;
    receipt.remoteBotCount = remoteCount;
    receipt.checks = checks;
    receipt.errors = errors;
    receipt.appPid = appPid;
    receipt.appExit = appExit;
    receipt.note = 'Real owned cloud node and isolated temporary Bot store; credentials are excluded from this receipt.';
  })().catch(async error => {
    if (app) { try { const page = await app.firstWindow(); receipt.failureState = await page.evaluate(id => { const st=window.OpenBotDesktop?.stateFor(id); return {cards:document.querySelectorAll('[data-ob-desktop][data-bot-id="'+id+'"]').length, frames:document.querySelectorAll('[data-ob-desktop][data-bot-id="'+id+'"] [data-ob-desktop-img]').length, modals:document.querySelectorAll('[data-ob-desktop-focus-modal="'+id+'"]').length,state:st&&Object.fromEntries(['busy','loading','running','available','owner','generation','inputRevision','error','statusAt','captureAt','cleanupRequired'].map(k=>[k,st[k]]))}; },remoteId); await page.screenshot({path:path.join(evidence, 'cloud-desktop-ui-failure.png'),timeout:5000}); } catch (_) {} }
    receipt.error = error.stack || error.message;
    receipt.checks = checks;
    receipt.errors = errors;
    process.exitCode = 1;
  }).finally(async () => {
    if (app) await app.close().catch(error => { receipt.closeError = error.message; process.exitCode = 1; });
    // Independently read the GUI-authored file after the App releases its
    // lease. This never writes a result file directly into the cloud home.
    if (receipt.ok && authoredFile) {
      let sessionId;
      const call = async (route, body) => {
        const response = await fetch(uiUrl + '/api/v1/execution/' + route, { method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const value = await response.json();
        assert.equal(value.ok, true, value.message || value.code);
        return value;
      };
      try {
        sessionId = (await call('session/open', { clientId: 'owned-app-file-verification' })).sessionId;
        let status = await call('screens/' + remoteId + '/status', { sessionId, screenDriverId: 'linux-desktop' });
        if (!status.running) status = await call('screens/' + remoteId + '/open', { sessionId, screenDriverId:'linux-desktop', hostId:status.hostId, screenId:status.screenId, generation:status.generation, inputRevision:status.inputRevision });
        const file = await call('screens/' + remoteId + '/file-read', { sessionId, screenDriverId: 'linux-desktop',
          hostId: status.hostId, screenId: status.screenId, generation: status.generation, inputRevision: status.inputRevision, name: authoredFile });
        assert.equal(Buffer.from(file.dataBase64, 'base64').toString(), authoredText);
        assert.equal(file.sha256, crypto.createHash('sha256').update(authoredText).digest('hex'));
        check('independent cloud read confirms exact App GUI-authored UTF-8 bytes', true);
        receipt.authoredFile = { name: authoredFile, sha256: file.sha256, bytes: file.size };
      } catch (error) { receipt.ok = false; receipt.fileError = error.stack; process.exitCode = 1; }
      finally { if (sessionId) await call('session/close', { sessionId }).catch(() => {}); }
    }
    await wait(100);
    receipt.appExit = appExit;
    fs.writeFileSync(path.join(evidence, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
    fs.rmSync(data, { recursive: true, force: true });
    console.log(JSON.stringify(receipt, null, 2));
  });
}
