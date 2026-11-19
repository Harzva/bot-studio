'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright-core');

const source = path.join(__dirname, '..');
const evidence = process.env.OPENBOT_UI_EVIDENCE || path.join(source, '../evidence/share-upgrade');
const origin = 'http://127.0.0.1:8719';
const revisionA = 'a'.repeat(64);
const revisionB = 'b'.repeat(64);

async function setup(browser, english, width) {
  const page = await browser.newPage({ viewport: { width, height: 840 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.route(origin + '/', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
    <meta charset="utf-8"><style>
      :root{--text:${english ? '#f4f4f5' : '#18181b'};--bg:${english ? '#202024' : '#fff'};--bg-field:${english ? '#2a2a2e' : '#f7f7f8'};--border-soft:${english ? '#444449' : '#d4d4d8'};--focus:#3a87e6}
      body{margin:0;background:var(--bg);color:var(--text);font:13px system-ui,sans-serif;color-scheme:${english ? 'dark' : 'light'}}
      .btn{font:inherit;padding:4px 8px;border:1px solid var(--border-soft);border-radius:6px;background:var(--bg-field);color:inherit}
      .btn:disabled{opacity:.55}.cfg-note{color:${english ? '#c3c3cc' : '#55555c'};font-size:12px}
      #bot-workbench-panel{width:100%;box-sizing:border-box}
    </style><div id="bot-workbench-panel"></div>` }));
  await page.goto(origin + '/');
  await page.addStyleTag({ path: path.join(source, 'renderer/openbot-bot-workbench-pane.css') });
  await page.addScriptTag({ path: path.join(source, 'renderer/openbot-bot-workbench-pane.js') });
  await page.evaluate(({ english, revisionA, revisionB }) => {
    const providers = [{ botId: 'records', name: english ? 'Research DSH' : '调研 DSH' },
      { botId: 'operations', name: english ? 'Operations DSH' : '运营 DSH' }];
    const bots = {
      codex: { id: 'codex', executionLocation: 'local', agent: { id: 'codex', transport: 'appserver' } },
      opencode: { id: 'opencode', executionLocation: 'local', agent: { id: 'opencode', transport: 'acp' } },
      local: { id: 'local', executionLocation: 'local', harness: 'dsh' },
      remote: { id: 'remote', executionLocation: 'remote' },
      instance: { id: 'instance', executionLocation: 'local', workspaceInstanceId: 'instance-1' },
    };
    const bindings = { opencode: 'records', local: 'records' };
    const calls = { bind: [], view: [], invoke: [], status: [] };
    let holdView;
    let holdStatus;
    let heldView;
    let heldStatus;
    let nextTerminal;
    let bindOutcome;
    const terminal = new Map();
    function catalog(botId) {
      return { ok: true, providerBotId: bindings[botId] || null, providers, agentTools: botId !== 'local' };
    }
    const bridge = {
      async sharedDshWorkbenchCatalog(botId) { return catalog(botId); },
      async sharedDshWorkbenchBind(botId, providerBotId) {
        calls.bind.push([botId, providerBotId]);
        const outcome = bindOutcome;
        bindOutcome = null;
        if (outcome !== 'refused') bindings[botId] = providerBotId;
        if (outcome) throw new Error('Binding response lost');
        return catalog(botId);
      },
      async sharedDshWorkbenchView(botId) {
        const provider = bindings[botId];
        calls.view.push([botId, provider]);
        const response = { ok: true, workbench: {
          botId: provider, revision: provider === 'records' ? revisionA : revisionB,
          panels: [{ id: `${provider}/journal`, title: provider === 'records' ? 'Journal' : 'Operations',
            actions: [
              { id: 'record', title: 'Record a note', inputSchema: { type: 'object',
                properties: { value: { type: 'string' } }, required: ['value'] } },
              { id: 'label', title: 'Label a note', inputSchema: { type: 'object' } },
            ] }],
        } };
        if (holdView === botId) {
          holdView = null;
          return new Promise(resolve => { heldView = () => resolve(response); });
        }
        return response;
      },
      async sharedDshWorkbenchInvoke(botId, req) {
        calls.invoke.push({ botId, ...req });
        if (nextTerminal?.rejected) {
          const code = nextTerminal.rejected;
          nextTerminal = null;
          return { ok: false, code };
        }
        const base = { requestId: req.requestId, botId: bindings[botId] };
        terminal.set(req.requestId, { ...base, ...(nextTerminal || { status: 'completed', result: { value: req.arguments.value } }) });
        nextTerminal = null;
        return { ok: true, receipt: { ...base, status: 'accepted' } };
      },
      async sharedDshWorkbenchStatus(botId, requestId) {
        calls.status.push([botId, requestId]);
        const response = { ok: true, receipt: terminal.get(requestId) };
        if (holdStatus === botId) {
          holdStatus = null;
          return new Promise(resolve => { heldStatus = () => resolve(response); });
        }
        return response;
      },
    };
    const ui = window.OpenBotBotWorkbenchPane.mount({
      root: document.querySelector('#bot-workbench-panel'), bridge, tr: (zh, en) => english ? en : zh,
    });
    window.fixture = {
      calls, show: id => ui.render(bots[id], true),
      holdView(id) { holdView = id; }, releaseView() { heldView(); },
      holdStatus(id) { holdStatus = id; }, releaseStatus() { heldStatus(); },
      next(status) { nextTerminal = status; },
      setStatus(id, status) { terminal.set(id, { ...terminal.get(id), ...status }); },
      loseBindResponse(outcome) { bindOutcome = outcome; },
    };
  }, { english, revisionA, revisionB });
  return { page, errors };
}

function elements(page) {
  const prefix = '#workbench-shared-dsh';
  return { section: page.locator(prefix), provider: page.locator(`${prefix}-provider`), action: page.locator(`${prefix}-action`),
    run: page.locator(`${prefix}-run`), bind: page.locator(`${prefix}-bind`), unbind: page.locator(`${prefix}-unbind`),
    input: page.locator(`${prefix}-arguments`), error: page.locator(`${prefix}-arguments-error`),
    status: page.locator(`${prefix}-run-status`) };
}

test('shared workbench sidebar binds explicitly, submits one original receipt, and fences late reads', async t => {
  const browser = await chromium.launch({ headless: true,
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  fs.mkdirSync(evidence, { recursive: true });
  const { page, errors } = await setup(browser, false, 308);
  const { section, provider, action, run, bind, unbind, input, error, status } = elements(page);
  await page.evaluate(() => fixture.show('codex'));
  await provider.locator('option[value="records"]').waitFor({ state: 'attached' });
  await section.getByLabel('提供工作台的 Bot', { exact: true }).selectOption('records');
  assert.equal(await provider.inputValue(), 'records');
  assert.equal(await run.isVisible(), false);
  assert.deepEqual(await page.evaluate(() => fixture.calls.view), []);
  await bind.focus();
  assert.equal(await page.locator(':focus').getAttribute('id'), 'workbench-shared-dsh-bind');
  await bind.press('Enter');
  await action.waitFor();
  assert.match(await section.innerText(), /对话中使用/);
  assert.match(await action.locator('option').first().textContent(), /Journal \/ Record a note/);
  await input.fill('[]');
  await run.click();
  assert.match(await error.textContent(), /有效的 JSON 对象/);
  assert.equal(await input.getAttribute('aria-invalid'), 'true');
  assert.equal(await input.getAttribute('aria-describedby'), await error.getAttribute('id'));
  assert.equal(await input.evaluate(node => document.activeElement === node), true);
  await section.screenshot({ path: path.join(evidence, 'shared-workbench-json-error.png') });
  await input.fill('{"value":"fixture from Codex"}');
  assert.equal(await error.isVisible(), false);
  assert.equal(await input.getAttribute('aria-invalid'), 'false');
  assert.equal(await input.getAttribute('aria-describedby'), null);
  await run.click();
  await page.getByText('动作已完成。', { exact: true }).waitFor();
  const original = (await page.evaluate(() => fixture.calls.invoke))[0];
  assert.equal(original.botId, 'codex');
  assert.equal(original.panelId, 'records/journal');
  assert.equal(original.workbenchRevision, revisionA);
  assert.deepEqual(original.arguments, { value: 'fixture from Codex' });
  assert.deepEqual(await page.evaluate(() => fixture.calls.status), [['codex', original.requestId]]);
  await section.screenshot({ path: path.join(evidence, 'shared-workbench-zh-light.png') });

  await input.fill('[]');
  await run.click();
  assert.equal(await error.isVisible(), true);
  assert.match(await status.textContent(), /动作已完成/);
  await action.selectOption('1');
  assert.equal(await error.isVisible(), false);
  assert.equal(await status.isVisible(), false);
  assert.equal(await input.getAttribute('aria-invalid'), 'false');
  await action.selectOption('0');

  await page.evaluate(() => fixture.holdStatus('codex'));
  await input.fill('{"value":"late response only for Codex"}');
  await run.click();
  await page.waitForFunction(() => fixture.calls.status.length === 2);
  await page.evaluate(() => fixture.show('opencode'));
  await action.waitFor();
  assert.equal(await provider.inputValue(), 'records');
  await page.evaluate(() => fixture.releaseStatus());
  await input.fill('{"value":"fixture from OpenCode"}');
  await run.click();
  await page.getByText('动作已完成。', { exact: true }).waitFor();
  const third = (await page.evaluate(() => fixture.calls.invoke))[2];
  assert.equal(third.botId, 'opencode');
  assert.equal(third.panelId, original.panelId);
  assert.equal(third.actionId, original.actionId);
  assert.doesNotMatch(await section.innerText(), /late response only for Codex/);

  await page.evaluate(() => fixture.loseBindResponse('refused'));
  await provider.selectOption('operations');
  await bind.click();
  await section.getByText(/授权未按请求更改/).waitFor();
  await action.waitFor();
  assert.equal(await provider.inputValue(), 'records');
  assert.match(await action.locator('option').first().textContent(), /Journal/);

  await page.evaluate(() => fixture.loseBindResponse('applied'));
  await unbind.click();
  await section.getByText('已解除授权。', { exact: true }).waitFor();
  assert.equal(await run.isVisible(), false);
  assert.equal((await page.evaluate(() => fixture.calls.bind)).at(-1)[1], null);

  await page.evaluate(() => fixture.show('remote'));
  assert.equal(await section.isVisible(), false);
  await page.evaluate(() => fixture.show('instance'));
  assert.equal(await section.isVisible(), false);
  assert.deepEqual(errors, []);

  const english = await setup(browser, true, 280);
  const en = elements(english.page);
  await english.page.evaluate(() => { fixture.holdView('opencode'); fixture.show('opencode'); });
  await english.page.waitForFunction(() => fixture.calls.view.length === 1);
  await en.provider.selectOption('operations');
  await en.bind.click();
  await en.action.waitFor();
  await english.page.evaluate(() => fixture.releaseView());
  assert.match(await en.action.locator('option').first().textContent(), /Operations \/ Record a note/);
  await english.page.evaluate(() => fixture.next({ status: 'failed', code: 'DSH_WORKBENCH_STALE' }));
  await en.input.fill('{"value":"stale"}');
  await en.run.click();
  await english.page.getByText('Workbench updated. Choose the action again.', { exact: true }).waitFor();
  assert.equal((await english.page.evaluate(() => fixture.calls.invoke)).length, 1);
  await english.page.evaluate(() => fixture.next({ status: 'unknown' }));
  await en.input.fill('{"value":"uncertain"}');
  await en.run.click();
  await english.page.getByText('Result uncertain. Check the original receipt.', { exact: true }).waitFor();
  assert.equal(await en.run.isDisabled(), true);
  const unknownId = await english.page.evaluate(() => fixture.calls.invoke[1].requestId);
  await en.action.selectOption('1');
  await english.page.evaluate(() => fixture.next({ rejected: 'CLI_BUSY' }));
  await en.run.click();
  await en.section.getByText(/This request was not accepted/).waitFor();
  assert.equal(await en.run.isEnabled(), true);
  assert.equal(await en.section.getByRole('button', { name: 'Check receipt' }).isVisible(), false);
  await en.run.click();
  await en.section.getByText('Action completed.', { exact: true }).waitFor();
  await en.action.selectOption('0');
  assert.equal(await en.run.isDisabled(), true);
  assert.match(await en.section.innerText(), new RegExp(unknownId));
  await en.section.screenshot({ path: path.join(evidence, 'shared-workbench-original-receipt.png') });
  await english.page.evaluate(id => fixture.setStatus(id, { status: 'accepted' }), unknownId);
  await en.section.getByRole('button', { name: 'Check receipt' }).click();
  await en.section.getByText(/Waiting for desktop approval/).waitFor();
  assert.equal(await en.run.isDisabled(), true);
  assert.match(await en.section.innerText(), new RegExp(unknownId));
  await english.page.evaluate(id => fixture.setStatus(id, { status: 'completed', result: { value: 'original result' } }), unknownId);
  await en.section.getByRole('button', { name: 'Check receipt' }).click();
  await en.section.getByText(/original result/).waitFor();
  assert.equal(await en.run.isEnabled(), true);
  assert.match(await en.section.innerText(), new RegExp(unknownId));
  const traffic = await english.page.evaluate(() => fixture.calls);
  assert.equal(traffic.invoke.length, 4);
  assert.deepEqual(traffic.status.at(-1), ['opencode', unknownId]);
  assert.equal(await en.section.evaluate(node => node.scrollWidth <= node.clientWidth), true);
  await en.section.screenshot({ path: path.join(evidence, 'shared-workbench-en-dark.png') });
  assert.deepEqual(english.errors, []);
});
