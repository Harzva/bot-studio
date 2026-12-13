'use strict';

// Imported by the actual-package Electron main-process acceptance runner.
// No standalone/source fallback, provider/model request, GUI or real profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const BASE = '/Volumes/酷狼/Benchmark/OpenBot/runs/superterminal-history-install-20261023';

function physicalDirectory(directory) {
  assert(path.isAbsolute(directory));
  let current = path.parse(directory).root;
  for (const component of directory.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const entry = fs.lstatSync(current);
    assert(entry.isDirectory() && !entry.isSymbolicLink(), 'Evidence ancestors must be physical directories');
  }
  assert.equal(fs.realpathSync(directory), directory);
}

async function runPackagedMcpAcceptance({ moduleRoot, evidenceRoot }) {
  assert.equal(process.type, 'browser', 'Run inside the actual Electron main process');
  assert(process.versions.electron, 'Electron runtime required');
  assert(path.isAbsolute(moduleRoot) && moduleRoot === path.resolve(moduleRoot));
  assert(moduleRoot.endsWith('/Contents/Resources/app.asar'), 'Only the actual packaged ASAR is accepted');
  const bundle = moduleRoot.slice(0, -'/Contents/Resources/app.asar'.length);
  assert.notEqual(bundle, path.join(os.homedir(), 'Applications', 'OpenBot.app'), 'Canonical App is forbidden');
  assert.notEqual(fs.realpathSync(bundle), path.join(os.homedir(), 'Applications', 'OpenBot.app'), 'Canonical alias is forbidden');
  const load = createRequire(path.join(moduleRoot, 'package.json'));
  const { app } = load('electron');
  assert.equal(app.getAppPath(), moduleRoot, 'Modules must come from the running package');
  assert.equal(fs.realpathSync(process.execPath), fs.realpathSync(app.getPath('exe')));
  assert(path.isAbsolute(evidenceRoot) && evidenceRoot === path.resolve(evidenceRoot));
  assert.equal(path.dirname(evidenceRoot), BASE, 'Use a fresh direct physical evidence child');
  physicalDirectory(BASE);
  assert(!fs.existsSync(evidenceRoot), 'Never implicitly repeat an existing run');
  fs.mkdirSync(evidenceRoot, { mode: 0o700 });
  physicalDirectory(evidenceRoot);
  const resolvedModules = {};
  const packaged = name => {
    const resolved = load.resolve(name);
    assert(resolved.startsWith(moduleRoot + '/'), 'Module resolved outside the running ASAR: ' + name);
    resolvedModules[name] = resolved;
    return load(name);
  };
  const report = { schemaVersion: 1, ok: false, startedAt: new Date().toISOString(), moduleRoot,
    provenance: { actualPackagedApp: true, processType: process.type, electronVersion: process.versions.electron,
      executable: process.execPath, pid: process.pid, modules: resolvedModules,
      execution: 'Production host/dependency/native MCP bridge + packaged MCP SDK + Electron RUN_AS_NODE proxy + real local PTY',
      modelRequests: 0, guiActions: 0, realProfilesUsed: false, transport: 'stdio proxy to private local Unix socket' },
    operations: [], approvals: [], cleanup: {}, limitations: ['Bounded isolated MCP/PTY acceptance; no all-App-state or provider-model acceptance.'] };
  const save = () => fs.writeFileSync(path.join(evidenceRoot, 'result.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  save();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Packaged MCP acceptance deadline')), 45000);
  const bounded = (promise, milliseconds = 8000) => {
    let timeout;
    return Promise.race([promise, new Promise((_, reject) => {
      timeout = setTimeout(() => {
        const error = new Error('Bounded MCP operation timed out; delivery uncertain, no retry');
        controller.abort(error); reject(error);
      }, milliseconds);
    })]).finally(() => clearTimeout(timeout));
  };
  let host, bridge, client, transport, terminal, lease, commandId, nextSequence;
  let writeApproved = false, rerunApproved = false, completed = false, calls = 0;
  const workspace = path.join(evidenceRoot, 'workspace');
  const home = path.join(evidenceRoot, 'isolated-home');
  const marker = 'PACKAGED_MCP_' + crypto.randomBytes(12).toString('hex');
  const command = `printf '%s\\n' '${marker}' >> mcp-proof.txt; cat mcp-proof.txt`;
  const scope = { botId: 'packaged-mcp-worker', cwd: workspace };
  const guard = () => controller.signal.throwIfAborted();
  try {
    const { createSuperterminalHost } = packaged('./src/superterminal-host');
    const { createSuperterminalDependency } = packaged('./src/superterminal-tools');
    const { createNativeSettingsTools } = packaged('./src/native-settings-tools');
    const { Client } = packaged('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = packaged('@modelcontextprotocol/sdk/client/stdio.js');
    fs.mkdirSync(workspace, { mode: 0o700 }); fs.mkdirSync(home, { mode: 0o700 });
    host = createSuperterminalHost({ home, terminalHomeRoot: path.join(evidenceRoot, 'terminal-homes') });
    await bounded(host.install()); await bounded(host.enable());
    const otherScope = { botId: 'packaged-mcp-other', cwd: workspace };
    const otherBefore = await bounded(host.invoke(otherScope, 'settings', {}));
    const invoke = createSuperterminalDependency({ host: () => host, scope: () => scope, isPrimary: () => false,
      guard, signal: controller.signal, approve: request => {
        const a = request.args, operation = a.operation;
        const permitted = operation === 'settingsUpdate' ? a.rows === 37 && a.cols === 113 && a.defaultLauncher === 'shell' :
          operation === 'open' ? a.requestId === 'packaged-mcp-open' && a.launcher === 'shell' && a.rows === undefined && a.cols === undefined :
          operation === 'claim' ? a.terminalId === terminal?.id && a.viewerId === 'packaged-mcp' :
          operation === 'write' ? !writeApproved && a.terminalId === terminal?.id && a.lease === lease && a.sequence === nextSequence && a.data === command + '\r' :
          operation === 'rerun' ? !rerunApproved && a.terminalId === terminal?.id && a.lease === lease && a.sequence === nextSequence && a.commandId === commandId && a.command === command :
          operation === 'close' && a.terminalId === terminal?.id && a.lease === lease;
        report.approvals.push({ operation, allowed: permitted });
        if (permitted && operation === 'write') writeApproved = true;
        if (permitted && operation === 'rerun') rerunApproved = true;
        save(); return permitted;
      } });
    bridge = await bounded(createNativeSettingsTools({ botId: scope.botId, runId: 'actual-package-mcp', guard,
      signal: controller.signal, nodePath: process.execPath, toolTimeoutMs: 7000,
      getDeps: () => ({ terminalInvoke: invoke }), sessionScope: scope }));
    const server = bridge.mcpServers[0];
    assert.equal(server.command, process.execPath);
    const serverEnv = Object.fromEntries(server.env.map(({ name, value }) => [name, value]));
    assert.equal(serverEnv.ELECTRON_RUN_AS_NODE, '1', 'Require the production Electron child environment');
    // Do not serialize the bridge capability environment/key into evidence.
    report.provenance.nodeEnv = { ELECTRON_RUN_AS_NODE: serverEnv.ELECTRON_RUN_AS_NODE };
    client = new Client({ name: 'openbot-packaged-terminal-acceptance', version: '1' }, { capabilities: {} });
    transport = new StdioClientTransport({ command: server.command, args: server.args,
      env: { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ...serverEnv }, stderr: 'pipe' });
    await bounded(client.connect(transport));
    const tools = await bounded(client.listTools());
    report.toolNames = tools.tools.map(tool => tool.name);
    assert(report.toolNames.includes('terminal_manage'));
    const call = async (operation, args = {}, expectOk = true) => {
      guard(); assert(++calls <= 60, 'Bounded MCP call budget exhausted');
      const item = { operation, startedAt: new Date().toISOString(), ok: false };
      report.operations.push(item); save();
      const response = await bounded(client.callTool({ name: 'terminal_manage', arguments: { operation, json: JSON.stringify(args) } }, undefined,
        { timeout: 7000, signal: controller.signal }));
      const part = response.content.find(value => value.type === 'text');
      assert(part && typeof part.text === 'string');
      const body = JSON.parse(part.text);
      item.ok = body.ok === true; item.code = body.code; item.finishedAt = new Date().toISOString(); save();
      if (expectOk) assert.equal(body.ok, true, JSON.stringify(body));
      return body;
    };
    const status = (await call('status')).data;
    assert.equal(status.installed, true); assert.equal(status.enabled, true);
    const before = (await call('settings')).data;
    await call('settingsUpdate', { expectedRevision: before.revision, rows: 37, cols: 113, defaultLauncher: 'shell' });
    const settings = (await call('settings')).data;
    assert.deepEqual(settings.settings, { rows: 37, cols: 113, defaultLauncher: 'shell' });
    const otherAfter = await bounded(host.invoke(otherScope, 'settings', {}));
    assert.deepEqual(otherAfter.settings, otherBefore.settings, 'Other BOT defaults must be unaffected');
    const denied = await call('configure', { expectedRevision: settings.revision, rows: 33 }, false);
    assert.equal(denied.ok, false); assert.match(JSON.stringify(denied), /TERMINAL_FORBIDDEN/);
    assert.deepEqual((await call('settings')).data.settings, settings.settings);
    terminal = (await call('open', { requestId: 'packaged-mcp-open', launcher: 'shell' })).data;
    assert.equal(terminal.rows, 37); assert.equal(terminal.cols, 113);
    const control = (await call('claim', { terminalId: terminal.id, viewerId: 'packaged-mcp' })).data;
    lease = control.lease; nextSequence = control.nextSequence;
    const until = async predicate => {
      for (let attempt = 0; attempt < 12; attempt++) {
        const snapshot = (await call('commands', { terminalId: terminal.id, lastN: 50 })).data;
        if (predicate(snapshot)) return snapshot;
        await new Promise(resolve => setTimeout(resolve, 150)); guard();
      }
      throw new Error('Command journal did not settle within bounded read-only polling');
    };
    await until(snapshot => snapshot.status === 'ready');
    const written = (await call('write', { terminalId: terminal.id, lease, sequence: nextSequence, data: command + '\r' })).data;
    nextSequence = written.nextSequence;
    const first = await until(snapshot => snapshot.records.filter(record => record.status === 'succeeded').length === 1);
    commandId = first.records.find(record => record.status === 'succeeded').id;
    const found = (await call('commands', { terminalId: terminal.id, query: marker, status: 'succeeded' })).data;
    assert.equal(found.records.length, 1); assert.equal(found.records[0].id, commandId);
    let output = '', offset = 0;
    for (let attempt = 0; attempt < 8 && !output.split(/\r?\n/).includes(marker); attempt++) {
      const read = (await call('read', { terminalId: terminal.id, offset })).data;
      assert.equal(read.gap, false, 'Unexpected PTY history gap');
      output += read.data; offset = read.nextOffset;
      if (!output.split(/\r?\n/).includes(marker)) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert(output.split(/\r?\n/).includes(marker), 'Observe actual PTY output, separately from the command text');
    await call('rerun', { terminalId: terminal.id, commandId, lease, sequence: nextSequence });
    const finalCommands = await until(snapshot => snapshot.records.filter(record => record.status === 'succeeded').length === 2);
    assert.equal(finalCommands.records.filter(record => record.command === command && record.status === 'succeeded').length, 2);
    const witness = fs.readFileSync(path.join(workspace, 'mcp-proof.txt'), 'utf8');
    assert.equal(witness, marker + '\n' + marker + '\n', 'Exactly one write and one rerun must execute');
    await call('close', { terminalId: terminal.id, lease });
    assert.equal((await bounded(host.status())).activeTerminals, 0);
    assert.throws(() => process.kill(terminal.pid, 0), 'Closed terminal PID must be absent');
    assert.equal(report.operations.filter(item => item.operation === 'write').length, 1);
    assert.equal(report.operations.filter(item => item.operation === 'rerun').length, 1);
    report.settings = settings.settings; report.otherBotSettingsUnchanged = true;
    report.witness = { lines: 2, sha256: crypto.createHash('sha256').update(witness).digest('hex') };
    report.terminal = { id: terminal.id, pid: terminal.pid, rows: terminal.rows, cols: terminal.cols, closed: true, activeTerminals: 0 };
    completed = true;
  } catch (error) {
    report.error = { code: error.code || 'PACKAGED_MCP_FAILED', message: String(error.message).slice(0, 700) };
  } finally {
    clearTimeout(timer); controller.abort();
    for (const [name, resource] of [['client', client || transport], ['bridge', bridge], ['host', host]]) {
      if (!resource) continue;
      try { await bounded(Promise.resolve(resource.close()), 5000); report.cleanup[name] = 'closed'; }
      catch (error) { report.cleanup[name] = 'failed'; report.cleanup.error = String(error.message).slice(0, 300); completed = false; }
    }
    report.ok = completed;
    report.finishedAt = new Date().toISOString(); save();
  }
  return { ok: report.ok, evidence: path.join(evidenceRoot, 'result.json'), moduleRoot, calls };
}

module.exports = { runPackagedMcpAcceptance };
