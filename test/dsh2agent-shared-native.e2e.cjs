'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { _electron } = require('playwright-core');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { createIsolatedUiHome, removeOwnedUiHome } = require('./full-integration-candidate-helper');
const { gracefulClose, until } = require('./org-chart-fixtures');
const { Store } = require('../src/store');
const { resolveDshRuntimeModule } = require('../src/dsh-module');
const { prepareUnifiedProfile } = require('../src/unified-workspace-profile');

const task = '/Volumes/SanDisk/OpenBot/dsh2agent-20261119';
const root = path.resolve(__dirname, '..');
const evidence = path.resolve(process.env.OPENBOT_UI_EVIDENCE || path.join(task, 'evidence/share-upgrade'));
const provider = 'dsh_smoke_provider';
const codex = 'dsh_smoke_codex';
const opencode = 'dsh_smoke_opencode';
const names = { [provider]: 'DSH smoke provider', [codex]: 'Codex smoke consumer', [opencode]: 'OpenCode smoke consumer' };
const execute = promisify(execFile);

function bot(id, agent) {
  const harness = agent ? '' : 'dsh';
  const model = agent?.model || 'dsh2agent-local-fixture';
  return {
    id, name: names[id], avatar: 'orbit', color: '#2878f2', harness, model, executionLocation: 'local',
    agent: agent || null, toolsEnabled: false, containerEnabled: false, permissionRevision: 0, settingsRevision: 0,
    executorBinding: { schema: 1, executorId: agent ? `agent:${agent.id}` : harness, transport: agent?.transport || null,
      model, revision: 0, generation: 0, ...(agent?.transport === 'appserver' ? { codexHomeMode: 'default' } : {}) },
    files: [], skills: [], channels: {}, messages: [], memory: { profile: '', journal: [] },
  };
}

async function asarDigest(file) {
  const sha = createHash('sha256');
  for await (const chunk of createReadStream(file)) sha.update(chunk);
  return sha.digest('hex');
}

async function seed(profile) {
  const bots = [bot(codex, { id: 'codex', transport: 'appserver', model: 'fixture-codex' }),
    bot(opencode, { id: 'opencode', transport: 'acp', model: 'fixture-opencode' }), bot(provider)];
  assert.equal(new Store(profile).save({ bots, activeId: codex, primaryBotId: codex, view: 'chat', botMode: 'all',
    configOpen: false, shared: { files: [], skills: [] } }).ok, true);
  await fs.writeFile(path.join(profile, 'config.json'), JSON.stringify({
    apiKey: '', baseUrl: 'http://127.0.0.1:1/v1', model: 'dsh2agent-local-fixture', profiles: [], activeProfileId: '',
  }), { mode: 0o600 });
  await prepareUnifiedProfile({ home: profile, archiveRoot: profile + '.unified-recovery', upgradeOwnerStores: true, isBoundaryHeld: () => true });
  const runtime = await import(resolveDshRuntimeModule('@openbot/bot-agent-runtime'));
  const profiles = new runtime.BotProfileStore({ rootDir: path.join(profile, 'dsh'), pluginCatalog: [] });
  await profiles.configure({ botId: provider, plugins: [] });
}

async function readCatalog(win, id) {
  const result = await win.evaluate(botId => window.grokbot.sharedDshWorkbenchCatalog(botId), id);
  assert.equal(result?.ok, true, JSON.stringify(result));
  assert.deepEqual(result.providers, [{ botId: provider, name: names[provider] }]);
  assert.equal(result.agentTools, true, `${id} must advertise the guarded MCP capability`);
  return result;
}

async function openShared(win) {
  if (!await win.locator('#bot-right-pane').isVisible()) await win.locator('#btn-bot-sessions').click();
  await win.locator('#bot-pane-tab-dsh').click();
  assert.equal(await win.locator('#bot-pane-tab-dsh').getAttribute('aria-selected'), 'true');
  const section = win.locator('#workbench-shared-dsh');
  await section.waitFor({ timeout: 15000 });
  assert.match(await section.getByRole('heading').textContent(), /共享 DSH 工作台|Shared DSH workbench/);
  await section.locator(`#workbench-shared-dsh-provider option[value="${provider}"]`).waitFor({ state: 'attached' });
  return section;
}

async function bindFromUi(win, id) {
  assert.equal((await readCatalog(win, id)).providerBotId, null);
  const section = await openShared(win);
  const picker = section.locator('#workbench-shared-dsh-provider');
  assert.equal(await picker.inputValue(), '');
  await picker.selectOption(provider);
  assert.equal((await readCatalog(win, id)).providerBotId, null, 'draft choice must not grant access');
  await section.locator('#workbench-shared-dsh-bind').click();
  await section.getByText(/这个工作台暂无可调用的动作|No callable actions on this workbench/).waitFor();
  assert.equal((await readCatalog(win, id)).providerBotId, provider);
  const view = await win.evaluate(botId => window.grokbot.sharedDshWorkbenchView(botId), id);
  assert.equal(view?.ok, true, JSON.stringify(view));
  assert.equal(view.workbench.botId, provider);
  assert.match(view.workbench.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(view.workbench.panels, []);
  return view.workbench;
}

async function main() {
  assert.equal(root, path.join(task, 'source'));
  const [candidate, expectedAsar] = process.argv.slice(2);
  const fromSource = candidate === '--source';
  if (!fromSource) {
    assert.match(candidate || '', /^\/Volumes\/SanDisk\/OpenBot\/build-runs\/build\.[^/]+\/output(?:\.noindex)?\/(?:[^/]+\/)*Bot Studio\.app$/,
      'Pass the absolute managed candidate App or --source');
    assert.equal(await fs.realpath(candidate), candidate, 'candidate must identify its real managed path');
  } else assert.equal(expectedAsar, undefined);
  const temp = process.env.TMPDIR;
  assert((temp === path.join(task, 'tmp') || temp?.startsWith(path.join(task, 'tmp') + '/')) && path.resolve(temp) === temp,
    'TMPDIR must be owned SanDisk scratch');
  assert.equal(await fs.realpath(temp), temp);
  const resources = path.join(candidate, 'Contents/Resources');
  const executablePath = fromSource ? require('electron') : path.join(candidate, 'Contents/MacOS/Bot Studio');
  const appPath = fromSource ? root : path.join(resources, 'app.asar');
  const bin = fromSource ? path.join(root, 'bin') : path.join(resources, 'app.asar.unpacked/bin');
  const cli = path.join(bin, 'openbot'), mcp = path.join(bin, 'openbot-mcp');
  const files = [executablePath, cli, mcp];
  if (!fromSource) files.push(appPath);
  for (const file of files) assert((await fs.lstat(file)).isFile(), file);
  const asarSha256 = fromSource ? null : await asarDigest(appPath);
  if (expectedAsar) assert.equal(asarSha256, expectedAsar, 'candidate ASAR hash');
  assert(evidence.startsWith(path.join(task, 'evidence') + '/'));
  await fs.mkdir(evidence, { recursive: true });
  assert.equal(await fs.realpath(evidence), evidence, 'evidence directory must not resolve through a link');
  const output = await fs.mkdtemp(path.join(evidence, fromSource ? 'source-smoke-' : 'packaged-smoke-'));
  const { owned, profile, env } = createIsolatedUiHome('dsh2agent-shared-native-');
  assert(profile.startsWith(temp + '/'));
  const errors = [], shutdown = [];
  let app, win, passed = false;

  async function start() {
    const args = [...(fromSource ? [root] : []), '--use-mock-keychain', '--disable-background-networking'];
    app = await _electron.launch({ executablePath, args, cwd: root, env, timeout: 45000 });
    const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), profile: app.getPath('userData'), packaged: app.isPackaged }));
    assert.deepEqual(identity, { path: appPath, profile, packaged: !fromSource });
    win = await until(() => app.windows().find(window => window.url().endsWith('/renderer/index.html')), 'workspace window', 30000);
    win.on('pageerror', error => errors.push(error.message));
    await win.locator('#chat-input').waitFor({ timeout: 20000 });
    return identity;
  }
  async function stop() {
    const closing = app;
    app = null;
    const result = await gracefulClose(closing, output, { timeoutMs: 60000 });
    assert.equal(result.graceful, true);
    shutdown.push(result);
  }
  async function command(file, args) {
    return (await execute(process.execPath, [file, ...args], {
      cwd: root, env: { ...env, OPENBOT_USER_DATA: profile }, timeout: 15000, maxBuffer: 512 * 1024,
    })).stdout;
  }

  try {
    await seed(profile);
    const identity = await start();
    const firstView = await bindFromUi(win, codex);
    assert.equal((await readCatalog(win, opencode)).providerBotId, null, 'Codex grant must stay scoped');
    await win.getByRole('button', { name: /(?:切换到|Switch to) OpenCode smoke consumer/ }).click();
    const secondView = await bindFromUi(win, opencode);
    assert.deepEqual(secondView, firstView, 'two consumer executors must read the same DSH workbench');
    await win.screenshot({ path: path.join(output, 'plugins-shared-workbench.png'), animations: 'disabled' });

    await until(() => fs.access(path.join(profile, 'cli-bridge/endpoint.json')).then(() => true, () => false), 'isolated CLI bridge');
    const doctor = JSON.parse(await command(cli, ['workbench', 'doctor', '--json']));
    assert.equal(doctor.ok, true, JSON.stringify(doctor));
    assert.equal(doctor.home, profile);
    assert.deepEqual(doctor.providers, [{ botId: provider, name: names[provider] }]);
    assert.deepEqual(JSON.parse(await command(cli, ['workbench', 'list', provider, '--json'])).workbench, firstView);
    const unsubmittedId = randomUUID();
    await assert.rejects(command(cli, ['workbench', 'status', unsubmittedId, '--json']), error => {
      assert.match(error.stderr, /DSH2AGENT_REQUEST_NOT_FOUND/);
      return true;
    });
    assert.match(await command(mcp, ['--help']), /--dsh2agent/);
    const mcpClient = new Client({ name: 'dsh2agent-native-smoke', version: '1' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [mcp, '--dsh2agent'], cwd: root,
      env: { ...env, OPENBOT_USER_DATA: profile } });
    let mcpTools;
    try {
      await mcpClient.connect(transport, { timeout: 15000 });
      mcpTools = (await mcpClient.listTools(undefined, { timeout: 15000 })).tools.map(tool => tool.name).sort();
      assert.deepEqual(mcpTools, ['dsh_workbench_invoke', 'dsh_workbench_list', 'dsh_workbench_status']);
      const listed = await mcpClient.callTool({ name: 'dsh_workbench_list', arguments: { botId: provider } }, undefined, { timeout: 15000 });
      assert.equal(listed.isError || false, false, JSON.stringify(listed));
      assert.deepEqual(JSON.parse(listed.content[0].text).workbench, firstView);
      const missing = await mcpClient.callTool({ name: 'dsh_workbench_status', arguments: { requestId: unsubmittedId } }, undefined, { timeout: 15000 });
      assert.equal(missing.isError, true, JSON.stringify(missing));
      assert.match(missing.content[0].text, /DSH2AGENT_REQUEST_NOT_FOUND/);
    } finally {
      await mcpClient.close();
      await transport.close();
    }

    await stop();
    assert.deepEqual(await start(), identity);
    for (const id of [codex, opencode]) assert.equal((await readCatalog(win, id)).providerBotId, provider);
    const section = await openShared(win);
    await section.locator('#workbench-shared-dsh-unbind').click();
    await section.getByText(/已解除授权|Access revoked/).waitFor();
    const remaining = await Promise.all([codex, opencode].map(async id => (await readCatalog(win, id)).providerBotId));
    assert.equal(remaining.filter(id => id === provider).length, 1);
    assert.equal(remaining.filter(id => id === null).length, 1);
    assert.deepEqual(errors, []);
    await stop();
    await fs.writeFile(path.join(output, 'receipt.json'), JSON.stringify({ candidate, asarSha256, identity, shutdown,
      bindingsPersistAcrossRestart: true, consumerIsolation: true, provider, workbenchRevision: firstView.revision,
      cli: { doctor: doctor.ok, list: true, missingStatusRejected: true },
      mcp: { toolNames: mcpTools, missingStatusRejected: true }, rendererErrors: errors,
      fixture: { modelCallsRequested: 0, pluginActions: 0 },
    }, null, 2) + '\n');
    passed = true;
    console.log(`DSH2Agent UI, HTTP CLI and stdio MCP smoke passed: ${output}`);
  } catch (error) {
    if (app && win) await win.screenshot({ path: path.join(output, 'failure.png'), timeout: 5000 }).catch(() => {});
    await fs.writeFile(path.join(output, 'failure.json'), JSON.stringify({ candidate, profile, message: error.message, rendererErrors: errors }, null, 2) + '\n');
    throw error;
  } finally {
    if (app) await stop();
    if (passed) removeOwnedUiHome(owned);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
