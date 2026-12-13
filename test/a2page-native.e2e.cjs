'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { createIsolatedUiHome } = require('./full-integration-candidate-helper');
const { gracefulClose, until } = require('./org-chart-fixtures');
const { Store } = require('../src/store');
const { prepareUnifiedProfile } = require('../src/unified-workspace-profile');

const root = path.resolve(__dirname, '..');
const task = '/Volumes/SanDisk/OpenBot/a2page-console-20261118';
const out = process.env.OPENBOT_PAGES_EVIDENCE;
const candidate = process.env.OPENBOT_PAGES_CANDIDATE;
const sourceRun = process.env.OPENBOT_PAGES_SOURCE === '1';
const catalogId = 'https://github.com/Harzva/A2Page/catalogs/page-v1';
const primary = 'pages_primary_fixture';
const other = 'pages_other_fixture';

function pageReply(isUpdate) {
  return 'Here is the requested page.\n\n```a2page\n' + JSON.stringify({
    title: 'Release follow-up',
    surface: {
      version: '1.0',
      createSurface: {
        surfaceId: 'page',
        catalogId,
        components: [
          { id: 'root', component: 'Column', children: ['summary', 'check'] },
          { id: 'summary', component: 'Text', text: isUpdate ? 'Risks first: verify fallback' : 'Meeting decisions' },
          { id: 'check', component: 'CheckBox', label: 'Verify release owner', value: { '@path': '/verified' } },
        ],
        dataModel: { verified: false },
      },
    },
  }) + '\n```';
}

function mockModel(requests) {
  return http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    if (!/\/chat\/completions$/.test(request.url)) {
      response.writeHead(404).end();
      return;
    }
    const { messages, stream, model } = JSON.parse(raw);
    const user = messages.findLast(message => message.role === 'user')?.content || '';
    const creation = user.startsWith('Create a meeting follow-up page');
    const revision = user.startsWith('Put launch risks first');
    requests.push({ model, creation, revision, hasPreviousPage: user.includes('Meeting decisions') });
    const text = user.startsWith('Return broken page syntax') ? 'No page markup for this test.' : pageReply(revision);
    if (stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: ' + JSON.stringify({ id: 'local-fixture', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] }) + '\n\n');
      response.write('data: ' + JSON.stringify({ id: 'local-fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
      response.end('data: [DONE]\n\n');
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: 'local-fixture', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
    }
  });
}

function seedBot(id, name) {
  return { id, name, avatar: 'orbit', color: '#2878f2', toolsEnabled: false,
    harness: 'legacy', model: 'owned-page-fixture-model', executionLocation: 'local', agent: null, messages: [],
    files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } };
}

async function main() {
  assert.equal(root, task + '/source');
  assert(out?.startsWith(task + '/') && process.env.TMPDIR?.startsWith(task + '/'));
  if (!sourceRun) {
    assert(candidate?.startsWith('/Volumes/SanDisk/OpenBot/build-runs/') && candidate.endsWith('/Bot Studio.app'));
    assert.equal(await fs.realpath(candidate), candidate);
  }
  const { env, profile } = createIsolatedUiHome('a2page-native-');
  assert(profile.startsWith(task + '/'));
  const requests = [], errors = [];
  const server = mockModel(requests);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  let app;
  async function launch() {
    app = await _electron.launch({
      executablePath: sourceRun ? require('electron') : path.join(candidate, 'Contents/MacOS/Bot Studio'),
      args: [...(sourceRun ? [root] : []), '--use-mock-keychain'], cwd: root, env, timeout: 45000,
    });
    const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), profile: app.getPath('userData'), packaged: app.isPackaged }));
    assert.deepEqual(identity, { path: sourceRun ? root : candidate + '/Contents/Resources/app.asar', profile, packaged: !sourceRun });
    const win = await until(() => app.windows().find(window => window.url().endsWith('/renderer/index.html')), 'workspace window', 30000);
    win.on('pageerror', error => errors.push(error.message));
    await win.locator('#chat-input').waitFor({ timeout: 20000 });
    return { win, identity };
  }
  async function close() {
    const child = app;
    app = null;
    assert.equal((await gracefulClose(child, out, { timeoutMs: 60000 })).graceful, true);
  }
  try {
    const bots = [seedBot(primary, 'Meeting Page Bot'), seedBot(other, 'Another Page Bot')];
    assert.equal(new Store(profile).save({ bots, activeId: primary, view: 'chat', botMode: 'all', shared: { files: [], skills: [] } }).ok, true);
    await fs.writeFile(path.join(profile, 'config.json'), JSON.stringify({
      apiKey: 'OWNED_LOOPBACK_FIXTURE_KEY',
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
      model: 'owned-page-fixture-model', profiles: [], activeProfileId: '',
    }));
    await prepareUnifiedProfile({ home: profile, archiveRoot: profile + '.unified-recovery', upgradeOwnerStores: true, isBoundaryHeld: () => true });
    const { win, identity } = await launch();
    const storeProbe = await app.evaluate(async ({ app, ipcMain }) => {
      const name = 'llm:chat';
      const handler = ipcMain._invokeHandlers.get(name);
      globalThis.pagesAdmission = [];
      ipcMain.removeHandler(name);
      ipcMain.handle(name, async (event, input) => {
        const log = { request: input.botPageRequest };
        globalThis.pagesAdmission.push(log);
        try {
          const result = await handler(event, input);
          log.receipt = { ok: result?.ok, code: result?.code, message: result?.message };
          return result;
        } catch (error) {
          log.error = { code: error.code, message: error.message };
          throw error;
        }
      });
      const requireFromApp = process.mainModule.require('node:module').createRequire(app.getAppPath() + '/package.json');
      const store = requireFromApp('./src/bot-page-store').createBotPageStore({ home: app.getPath('userData'), assertBot() {} });
      const direct = (() => {
        try { return typeof requireFromApp('a2page').createPageService; }
        catch (error) { return { code: error.code, message: error.message }; }
      })();
      const dynamic = await store.get('fixture-probe', 'missing').catch(error => ({ code: error.code, message: error.message }));
      return { direct, dynamic };
    });
    assert.equal(storeProbe.direct, 'function', JSON.stringify(storeProbe));
    assert.equal(storeProbe.dynamic?.code, 'PAGE_NOT_FOUND', JSON.stringify(storeProbe));
    await win.evaluate(() => {
      window.__pageTerminalEvidence = [];
      window.grokbot.onDone(payload => window.__pageTerminalEvidence.push({
        messageId: payload.messageId, settledOutcome: payload.settledOutcome,
        botPage: payload.botPage, botPageError: payload.botPageError, outputGuard: payload.outputGuard,
      }));
    });
    const panel = win.locator('#bot-pages-panel');
    const request = panel.locator('textarea');
    const submit = panel.locator('button[type="submit"]');
    const cards = win.locator('#messages .ob-page-chat-card');
    await win.locator('#chat-input').fill('/page Create a meeting follow-up page');
    await win.locator('#chat-input').press('Enter');
    await request.waitFor();
    assert.equal(await request.inputValue(), 'Create a meeting follow-up page');
    assert.equal(requests.length, 0);
    await submit.click();
    await cards.first().waitFor({ timeout: 45000 }).catch(async error => {
      const admission = await app.evaluate(() => globalThis.pagesAdmission);
      const terminal = await win.evaluate(() => window.__pageTerminalEvidence);
      const panelText = await panel.innerText();
      throw new Error(JSON.stringify({ storeProbe, admission, requests, terminal, panelText, errors }), { cause: error });
    });
    const list = () => win.evaluate(botId => window.grokbot.listBotPages(botId), primary);
    const first = (await list()).items[0];
    assert.equal(first.revision, 1);
    await panel.getByText('Meeting decisions').waitFor();
    const check = panel.getByRole('checkbox', { name: 'Verify release owner' });
    await check.check();
    assert.equal(await check.isChecked(), true);
    await request.fill('Put launch risks first');
    await submit.click();
    await cards.nth(1).waitFor({ timeout: 35000 });
    await panel.getByText('Risks first: verify fallback').waitFor();
    const revised = (await list()).items[0];
    assert.equal(revised.id, first.id);
    assert.equal(revised.revision, 2);
    assert.equal(requests.filter(row => row.creation).length, 1);
    assert.equal(requests.filter(row => row.revision && row.hasPreviousPage).length, 1);
    await assert.rejects(win.evaluate(({ botId, id }) => window.grokbot.openBotPage(botId, id), { botId: other, id: revised.id }));
    assert.deepEqual((await win.evaluate(id => window.grokbot.listBotPages(id), other)).items, []);
    await request.fill('Return broken page syntax');
    await submit.click();
    await win.getByText('No page markup for this test.', { exact: true }).waitFor({ timeout: 35000 });
    await win.waitForFunction(() => document.querySelector('#ob-page-request')?.value === 'Return broken page syntax');
    assert.equal((await list()).items[0].revision, 2);
    await request.fill('');
    await win.screenshot({ path: path.join(out, 'page-console.png'), animations: 'disabled' });
    await close();

    const restarted = (await launch()).win;
    const firstCard = restarted.locator('#messages .ob-page-chat-card button').first();
    await firstCard.waitFor({ timeout: 25000 });
    await firstCard.click();
    await restarted.locator('#bot-pages-panel').getByText('Risks first: verify fallback').waitFor();
    const after = await restarted.evaluate(id => window.grokbot.listBotPages(id), primary);
    assert.equal(after.items.length, 1);
    assert.equal(after.items[0].id, revised.id);
    assert.equal(after.items[0].revision, 2);
    assert.equal(Object.keys(after.references).length, 2);
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(out, 'electron-pages.json'), JSON.stringify({
      identity, mockModelRequests: requests, revision: 2, oldCardOpenedLatestAfterRestart: true,
      ownerIsolation: true, invalidReplyPreserved: true, noRendererErrors: true,
    }, null, 2));
    await close();
  } finally {
    if (app) await close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
