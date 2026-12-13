'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { _electron } = require('playwright-core');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { Config } = require('../src/config');
const { Store } = require('../src/store');
const { newTask } = require('../src/tasks');
const { createBotKnowledge } = require('../src/bot-knowledge');
const { fingerprint } = require('../src/build-fingerprint');
const { prepareUnifiedProfile } = require('../src/unified-workspace-profile');
const { until } = require('./org-chart-fixtures');

const root = path.resolve(__dirname, '..');
const output = fs.realpathSync(process.env.OPENBOT_WIKI_EVIDENCE);
const codex = process.env.OPENBOT_WIKI_CODEX_BIN;
const owned = fs.mkdtempSync(path.join(output, 'owned-wiki-'));
const photos = [];
const author = 'wiki-author';
const reader = 'wiki-reader';
const title = '石榴交付流程';
const originalId = 'task_wiki_original';
const sameNameId = 'task_wiki_same_title';
const originalResult = '隔离验收回执：基线已核对。';
const requests = [];
const main = { app: null, mcp: null };
const profile = name => path.join(owned, name);
const scope = { spaceId: 'personal', botId: author };
const report = { owned, screenshots: photos, checks: [], sourceSha256: fingerprint(root).sourceSha256 };

const server = http.createServer(async (req, res) => {
  const input = [];
  for await (const chunk of req) input.push(chunk);
  if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
    res.writeHead(404, { Connection: 'close' });
    return res.end();
  }
  const body = JSON.parse(Buffer.concat(input).toString());
  requests.push(body);
  const docs = body.messages.flatMap(message => {
    const marker = '\n{"style":';
    const content = typeof message.content === 'string' ? message.content : '';
    const start = content.indexOf(marker);
    return start < 0 ? [] : JSON.parse(content.slice(start + 1)).documents;
  });
  const found = docs.find(doc => doc.title === title);
  const reply = found ? JSON.stringify({ id: found.id, revision: found.revision, body: found.body, wikiReferences: found.wikiReferences })
    : 'NO_WIKI_PAGE';
  if (body.stream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' });
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  } else {
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }] }));
  }
});

async function fixture(name, { withOriginal = false } = {}) {
  const dir = profile(name);
  fs.mkdirSync(dir, { mode: 0o700 });
  const config = new Config(dir);
  assert.equal(config.upsertProfile({ id: 'fixture', name: 'Local verification', model: 'local-wiki-fixture',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', apiKey: 'owned-fixture' }).ok, true);
  assert.equal(config.selectProfile('fixture').ok, true);
  const bots = [author, reader].map((id, index) => ({
    id, name: index ? 'Wiki 读取 Bot' : 'Wiki 编辑 Bot', avatar: 'pal-sprout', harness: 'dsh',
    model: 'local-wiki-fixture', providerId: 'fixture', toolsEnabled: false, agent: null, executionLocation: 'local',
    messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] },
  }));
  assert.equal(new Store(dir).save({ bots, activeId: author, primaryBotId: author, view: 'chat', configOpen: false,
    botMode: 'personal', shared: { files: [], skills: [] } }).ok, true);
  if (withOriginal) {
    const records = [originalId, sameNameId].map(id => ({ ...newTask({ id, botId: author, title: '核对交付基线',
      dispatchSource: 'user', cwd: owned }), status: 'done', endedAt: Date.now(), output: id === originalId ? originalResult : '同名任务的另一个结果' }));
    fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify({ version: 1, tasks: records }), { mode: 0o600 });
  }
  await prepareUnifiedProfile({ home: dir, archiveRoot: dir + '.unified-recovery', upgradeOwnerStores: true, isBoundaryHeld: () => true });
  return dir;
}

async function launch(dir) {
  const home = path.join(owned, 'home');
  const tmp = path.join(owned, 'tmp');
  for (const target of [home, tmp]) fs.mkdirSync(target, { mode: 0o700, recursive: true });
  const env = { HOME: home, USERPROFILE: home, TMPDIR: tmp, PATH: '/usr/bin:/bin',
    LANG: 'zh_CN.UTF-8', OPENBOT_USERDATA: dir, OPENBOT_ACCOUNT_URL: '',
    OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]', OPENBOT_CODEX_HISTORY_SOURCES: '[]' };
  main.app = await _electron.launch({ executablePath: require('electron'),
    args: [root, '--use-mock-keychain', '--disable-features=DeclarativePerformanceObserver'], cwd: root, env, timeout: 45000 });
  for (const name of ['stdout', 'stderr']) {
    const log = fs.createWriteStream(path.join(owned, path.basename(dir) + '-' + name + '.log'));
    main.app.process()[name]?.pipe(log);
  }
  const page = await until(() => main.app.windows().find(win => win.url().endsWith('/renderer/index.html')), 'main renderer', 20000);
  page.setDefaultTimeout(12000);
  await page.locator('#chat-input').waitFor();
  await (await main.app.browserWindow(page)).evaluate(window => window.setSize(1300, 940));
  assert.equal(await main.app.evaluate(({ app }) => app.getPath('userData')), dir);
  await until(() => fs.existsSync(path.join(dir, 'cli-bridge', 'endpoint.json')), 'loopback MCP bridge', 20000);
  if (codex) {
    main.mcp = await connectCodex(dir, env);
  } else {
    main.mcp = new Client({ name: 'local-wiki-acceptance', version: '1.0.0' });
    await main.mcp.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin/openbot-mcp')],
      env: { ...env, OPENBOT_USER_DATA: dir } }));
  }
  return page;
}

async function connectCodex(dir, env) {
  const codexHome = dir + '-codex-test';
  fs.mkdirSync(codexHome, { mode: 0o700 });
  fs.writeFileSync(path.join(codexHome, 'config.toml'), [
    'model_provider = "wiki_fixture"',
    '[model_providers.wiki_fixture]', 'name = "Local fixture"', 'base_url = "http://127.0.0.1:1/v1"', 'wire_api = "responses"',
    '[analytics]', 'enabled = false', '[mcp_servers.bot_studio]',
    'command = ' + JSON.stringify(process.execPath),
    'args = ' + JSON.stringify([path.join(root, 'bin/openbot-mcp')]),
    '[mcp_servers.bot_studio.env]', 'OPENBOT_USER_DATA = ' + JSON.stringify(dir),
  ].join('\n') + '\n', { mode: 0o600 });
  // The native app-server calls the MCP tool directly using an ephemeral
  // session; no model turn, account login or real Codex data is involved.
  const child = spawn(codex, ['app-server'], { cwd: dir, env: { ...env, CODEX_HOME: codexHome },
    stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.pipe(fs.createWriteStream(path.join(codexHome, 'stderr.log')));
  const pending = new Map();
  let sequence = 0;
  const rejectOutstanding = error => { for (const settle of pending.values()) settle(error); };
  child.on('error', rejectOutstanding);
  child.on('exit', code => rejectOutstanding(new Error('Isolated Codex exited: ' + code)));
  readline.createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    if (message.id !== undefined && !message.method) pending.get(message.id)?.(message.error, message.result);
  });
  const send = value => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => pending.get(id)?.(new Error('Codex app-server timed out: ' + method)), 25000);
    pending.set(id, (error, result) => {
      clearTimeout(timer);
      pending.delete(id);
      if (error) reject(new Error(method + ' failed: ' + (error.message || JSON.stringify(error))));
      else resolve(result);
    });
    send({ id, method, params });
  });
  const close = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(resolve => child.once('close', resolve));
    const timeout = setTimeout(() => child.kill(), 5000);
    child.stdin.end();
    try { await exited; } finally { clearTimeout(timeout); }
  };
  try {
    await call('initialize', { clientInfo: { name: 'bot-studio-wiki-mcp-verification', version: '1.0.0' },
      capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    const { thread } = await call('thread/start', { cwd: dir, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only' });
    report.mcpClient = 'Native Codex app-server → local stdio MCP; no model turn';
    return { close, callTool: ({ name, arguments: args }) => call('mcpServer/tool/call',
      { threadId: thread.id, server: 'bot_studio', tool: name, arguments: args }) };
  } catch (error) {
    await close();
    throw error;
  }
}

async function stop() {
  if (main.mcp) { await main.mcp.close(); main.mcp = null; }
  if (main.app) { await main.app.close(); main.app = null; }
}

async function mcp(name, args) {
  const result = await main.mcp.callTool({ name: 'openbot_knowledge_' + name, arguments: args });
  assert.ok(!result.isError, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}

async function screenshot(page, name) {
  const file = path.join(output, name + '.png');
  await page.screenshot({ path: file, animations: 'disabled' });
  photos.push(file);
}

async function command(page, action, args) {
  const result = await page.evaluate(({ scope, action, args }) => window.grokbot.botKnowledge({ ...scope, action, ...args }), { scope, action, args });
  assert.ok(result.ok, JSON.stringify(result));
  return result;
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const first = await fixture('author-library', { withOriginal: true });
    const second = await fixture('other-library');
    const page = await launch(first);
    const rail = page.locator('#bot-right-pane');
    if (!await rail.isVisible()) await page.locator('#btn-bot-sessions, #btn-bot-files, #btn-workspace-associations').filter({ visible: true }).first().click();
    await page.locator('#bot-pane-tab-knowledge').click();
    const panel = page.locator('#bot-knowledge-panel');
    const editor = page.locator('#ob-knowledge-edit');
    const begin = async (name, body) => {
      await panel.locator('[data-knowledge-action=new]').click();
      await editor.locator('[name=title]').fill(name);
      await editor.locator('[name=body]').fill(body);
      await editor.locator('[name=status]').selectOption('published');
    };
    const publish = async () => {
      await editor.locator('[data-knowledge-action=save]').click();
      await editor.waitFor({ state: 'hidden' });
    };
    const link = async id => {
      const select = editor.locator('[name=wiki-reference]');
      await select.locator('option[value="' + id + '"]').waitFor({ state: 'attached' });
      await select.selectOption(id);
      await editor.locator('[name=body]').evaluate(field => field.setSelectionRange(field.value.length, field.value.length));
      await editor.locator('[data-wiki-action=insert]').click();
    };
    await begin('石榴发布决策', '批准验收流程，保存原回执。\n\n');
    await editor.locator('summary').focus();
    await page.keyboard.press('Enter');
    await link('task/' + originalId);
    await publish();
    const decision = (await command(page, 'list', { query: '石榴发布决策' })).entries[0];
    await begin(title, '# 石榴交付流程\n逐项核对基线，然后记录决策。\n\n');
    await editor.locator('summary').click();
    await link('page/' + decision.id);
    await editor.locator('[name=body]').press('End');
    await editor.locator('[name=body]').press('Enter');
    await link('task/' + originalId);
    await screenshot(page, 'wiki-reference-editor');
    await publish();
    const workflow = (await command(page, 'list', { query: title })).entries.find(entry => entry.title === title);
    await panel.locator('[data-knowledge-entry="' + workflow.id + '"]').click();
    await editor.locator('summary').click();
    await editor.locator('[data-wiki-open="' + originalId + '"]').click();
    const receipt = page.getByRole('region', { name: /原任务回执|Original task receipt/ });
    await receipt.waitFor();
    assert.equal(await receipt.locator('code').innerText(), originalId);
    assert.equal(await receipt.locator('blockquote').innerText(), originalResult);
    await screenshot(page, 'wiki-original-receipt');
    await receipt.locator('[data-wiki-action=close-receipt]').press('Enter');
    assert.equal(await editor.locator('[data-wiki-open="' + originalId + '"]').evaluate(node => document.activeElement === node), true);
    await editor.locator('[data-wiki-open="' + decision.id + '"]').click();
    await editor.locator('[name=title]').fill('石榴发布决策（已改名）');
    await publish();
    report.checks.push('Native editor opens the exact original task and follows a stable decision ID after rename.');

    const candidate = (await mcp('search', { query: title })).pages.find(entry => entry.id === workflow.id);
    assert.equal(candidate.revision, workflow.revision);
    const { page: viaMcp } = await mcp('read', { id: candidate.id });
    assert.equal(viaMcp.wikiReferences.find(ref => ref.type === 'page').title, '石榴发布决策（已改名）');
    assert.deepEqual(viaMcp.wikiReferences.find(ref => ref.type === 'task'), { type: 'task', id: originalId, status: 'done' });
    const add = async (library, status, title, body) => (await command(page, 'save',
      { library, status, kind: 'knowledge', title, body, expectedRevision: 0 })).entry;
    const draft = await add('shared', 'draft', '藏书阁 秘密草稿', '草稿正文。');
    const onlyAuthor = await add('bot', 'published', '藏书阁 私有正文', '私有正文。');
    const withdrawn = await add('shared', 'published', '藏书阁 已撤回', '撤回正文。');
    await command(page, 'withdraw', { id: withdrawn.id, expectedRevision: withdrawn.revision });
    for (const entry of [draft, onlyAuthor, withdrawn]) assert.equal((await mcp('read', { id: entry.id })).page, null);
    assert.deepEqual((await mcp('search', { query: '藏书阁' })).pages, []);
    const forged = await page.evaluate(scope => window.grokbot.botKnowledge({ ...scope,
      action: 'save', library: 'shared', kind: 'knowledge', status: 'published', title: '伪造回执',
      body: '[声称是原回执](botstudio://wiki/task/task_unauthorized)' }), scope);
    assert.equal(forged.code, 'WIKI_REFERENCE_INVALID');
    report.checks.push('The live bridge hides draft, withdrawn and private pages and the host rejects a forged receipt.');
    const selection = page.locator('.bot-item[data-id="' + reader + '"] button.bot-select').filter({ visible: true }).first();
    await selection.press('Enter');
    await page.waitForFunction(id => document.querySelector('.bot-item.active')?.dataset.id === id ||
      document.querySelector('#bot-header .hd-name')?.textContent.includes('Wiki 读取 Bot'), reader);
    const botReply = await page.evaluate(async ({ reader, title }) => {
      const api = window.grokbot;
      const state = await api.loadState();
      const readBot = state.bots.find(bot => bot.id === reader);
      const id = 'wiki-acceptance-turn';
      readBot.messages.push({ id, role: 'user', text: title, ts: Date.now() });
      const saved = await api.saveState(state);
      if (!saved.ok) return saved;
      let done, error;
      const result = new Promise(resolve => {
        done = api.onDone(event => { if (event.streamId === id) resolve(event); });
        error = api.onError(event => { if (event.streamId === id) resolve(event); });
      });
      try {
        const start = await api.chat({ botId: reader, streamId: id, sourceMessageId: id, messages: [{ role: 'user', content: title }] });
        return start.ok ? await result : start;
      } finally { done(); error(); }
    }, { reader, title });
    const projection = ({ id, revision, body, wikiReferences }) => ({ id, revision, body, wikiReferences });
    assert.ok(botReply.text, JSON.stringify(botReply));
    assert.deepEqual(JSON.parse(botReply.text), projection(viaMcp));
    report.samePage = projection(viaMcp);
    report.providerRequests = requests.length;
    report.checks.push('Stdio MCP and the real Bot desktop chat path delivered identical Markdown, revision and original receipt.');
    await stop();

    const wikiDir = path.join(second, 'bot-knowledge');
    fs.mkdirSync(wikiDir, { mode: 0o700 });
    const local = createBotKnowledge({ file: path.join(wikiDir, 'knowledge.sqlite') });
    const different = local.command(scope, { action: 'save', library: 'shared', kind: 'knowledge', title,
      body: '另一个隔离资料库的同名页面。', status: 'published' }).entry;
    local.close();
    await launch(second);
    assert.deepEqual((await mcp('search', { query: title })).pages.map(entry => entry.id), [different.id]);
    assert.equal((await mcp('read', { id: workflow.id })).page, null);
    report.checks.push('A separate live profile resolves only its own same-name page and refuses the first profile’s ID.');
    assert.equal(fingerprint(root).sourceSha256, report.sourceSha256);
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    report.error = error.stack;
    if (main.app) {
      const window = main.app.windows().find(win => win.url().endsWith('/renderer/index.html'));
      if (window) await screenshot(window, 'wiki-failure').catch(() => {});
    }
    throw error;
  } finally {
    const reportFile = codex ? 'wiki-codex-acceptance.json' : 'wiki-acceptance.json';
    fs.writeFileSync(path.join(output, reportFile), JSON.stringify(report, null, 2) + '\n');
    await stop();
    server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
