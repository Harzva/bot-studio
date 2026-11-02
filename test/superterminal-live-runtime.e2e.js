'use strict';

// Explicit real-provider acceptance. Uses only synthetic workspaces and reads
// the selected existing provider in memory; never copies credentials to evidence.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');

async function runLiveTerminalAcceptance({ moduleRoot, evidenceRoot, providerHome, profileId = 'deepseek', engines = ['dsh', 'pi', 'legacy'] }) {
  assert(path.isAbsolute(moduleRoot) && path.isAbsolute(evidenceRoot) && path.isAbsolute(providerHome));
  assert(evidenceRoot.startsWith('/Volumes/酷狼/Benchmark/OpenBot/runs/superterminal-history-install-20261023/'));
  assert(!fs.existsSync(evidenceRoot), 'Use a fresh evidence directory; never retry a prior live run implicitly.');
  fs.mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });
  const load = createRequire(path.join(moduleRoot, 'package.json'));
  const { Config } = load('./src/config');
  const { chatOnce } = load('./src/llm');
  const { createDshHost } = load('./src/dsh-host');
  const { createSuperterminalHost } = load('./src/superterminal-host');
  const { createSuperterminalDependency } = load('./src/superterminal-tools');
  const connection = new Config(providerHome).effective(profileId);
  assert(connection.apiKey && connection.model, 'The selected configured provider must have a key and model.');
  const report = { schemaVersion: 1, startedAt: new Date().toISOString(), moduleRoot,
    provider: { profileId, configuredModel: connection.model, host: new URL(connection.baseUrl).hostname },
    mode: 'actual provider + production tool runtimes + real PTY; no desktop UI',
    limits: { engines, maxModelRequestsPerEngine: 18, timeoutMsPerEngine: 240000, maxTokensPerResponse: 1000 },
    runs: [], ok: false };
  const save = () => fs.writeFileSync(path.join(evidenceRoot, 'result.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  save();
  for (const engine of engines) {
    assert(['dsh', 'pi', 'legacy'].includes(engine));
    const home = path.join(evidenceRoot, engine), workspace = path.join(home, 'workspace');
    fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
    const marker = 'OPENBOT_TERM_' + crypto.randomBytes(8).toString('hex');
    const command = `printf '%s\\n' '${marker}' >> terminal-proof.txt; cat terminal-proof.txt`;
    const run = { engine, workspace, marker, requests: [], operations: [], approvals: [], ok: false };
    report.runs.push(run); save();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Bounded live acceptance timeout')), 240000);
    const host = createSuperterminalHost({ home: path.join(home, 'terminal-host'), terminalHomeRoot: path.join(home, 'terminal-homes') });
    const scope = { botId: 'live-' + engine, cwd: workspace };
    try {
      await host.install(); await host.enable();
      const invoke = createSuperterminalDependency({ host: () => host, scope: () => scope, isPrimary: () => false,
        guard: () => controller.signal.throwIfAborted(), signal: controller.signal,
        approve: request => {
          const args = request.args, operation = args.operation;
          const permitted = operation === 'settingsUpdate' ? args.rows === 31 && args.cols === 110 && args.defaultLauncher === 'shell' :
            operation === 'open' ? args.launcher === 'shell' && args.requestId === 'verify-' + engine :
            operation === 'write' ? args.data === command + '\r' :
            operation === 'rerun' ? args.command === command : ['claim', 'close'].includes(operation);
          run.approvals.push({ operation, allowed: permitted }); save();
          return permitted;
        } });
      const runtime = createDshHost({ rootDir: path.join(home, 'runtime') });
      const result = await runtime.runAgentTools({ botId: scope.botId, context: { botId: scope.botId, runId: 'live-terminal' },
        signal: controller.signal, allowedTools: ['terminal_manage'], maxSteps: 22,
        messages: [{ role: 'system', content: 'You are testing a real OpenBot terminal tool. Use only terminal_manage. Each next call must use the IDs, lease, revision and sequence actually returned. Never claim success without tool evidence. Do not access other files or services. On an uncertain write/rerun, stop without resubmitting.' },
          { role: 'user', content: `The terminal plugin is already installed and enabled. In this isolated BOT workspace, perform this exact acceptance task using terminal_manage:\n1. Read settings, then settingsUpdate using returned expectedRevision to rows=31, cols=110, defaultLauncher="shell".\n2. Open shell with requestId="verify-${engine}" (omit rows/cols so your defaults apply), then claim its input.\n3. Write exactly this single command followed by the carriage-return character \\r: ${command}\n4. Read terminal output and use commands to find its succeeded record.\n5. Rerun that record once using the next sequence returned by write. Check commands until there are two succeeded copies. Do not write it again.\n6. Close the terminal using your lease.\n7. Briefly report the actual settings and outcome. Use JSON strings for the json parameter. Do not install/configure globally or run any other command.` }],
        callModel: async request => {
          assert(run.requests.length < 18, 'Live request budget exhausted');
          const entry = { index: run.requests.length + 1, startedAt: new Date().toISOString() };
          run.requests.push(entry); save();
          const answer = await chatOnce({ ...connection, messages: request.messages, tools: request.tools,
            maxTokens: 1000, timeoutMs: 45000, signal: controller.signal });
          entry.reportedModel = answer.model; entry.usage = answer.usage; entry.endedAt = new Date().toISOString();
          entry.toolNames = answer.tool_calls.map(call => call.function.name); save();
          return answer;
        },
        deps: { terminalInvoke: async (input, context) => {
          const item = { operation: input.operation }; run.operations.push(item);
          try { const value = await invoke(input, context); item.ok = true; save(); return value; }
          catch (error) { item.ok = false; item.code = error.code || 'ERROR'; save(); throw error; }
        } }
      }, engine);
      run.stop = result.stop; run.reply = String(result.text || '').slice(0, 700);
      assert.equal(result.stop, 'done');
      const witness = fs.readFileSync(path.join(workspace, 'terminal-proof.txt'), 'utf8');
      assert.equal(witness, marker + '\n' + marker + '\n', 'Real command must execute exactly twice, including one rerun.');
      assert.equal(run.operations.filter(item => item.operation === 'write' && item.ok).length, 1);
      assert.equal(run.operations.filter(item => item.operation === 'rerun' && item.ok).length, 1);
      assert.equal(run.operations.filter(item => item.operation === 'close' && item.ok).length, 1);
      assert.equal((await host.status()).activeTerminals, 0);
      const settings = await host.invoke(scope, 'settings', {});
      assert.deepEqual(settings.settings, { rows: 31, cols: 110, defaultLauncher: 'shell' });
      run.settings = settings.settings; run.witnessSha256 = crypto.createHash('sha256').update(witness).digest('hex');
      run.ok = true;
    } catch (error) {
      run.error = { code: error.code || 'ACCEPTANCE_FAILED', message: String(error.message).split(connection.apiKey).join('[redacted]').slice(0, 600) };
    } finally {
      clearTimeout(timer); controller.abort();
      await host.close(); run.closedAt = new Date().toISOString(); save();
    }
    process.stdout.write(JSON.stringify({ engine, ok: run.ok, requests: run.requests.length, error: run.error?.message }) + '\n');
  }
  report.ok = report.runs.length === engines.length && report.runs.every(run => run.ok);
  report.finishedAt = new Date().toISOString(); save();
  return { ok: report.ok, evidence: path.join(evidenceRoot, 'result.json'), runs: report.runs.map(({ engine, ok, requests }) => ({ engine, ok, requests: requests.length })) };
}

module.exports = { runLiveTerminalAcceptance };
if (require.main === module) {
  assert.equal(process.env.OPENBOT_TERMINAL_LIVE, '1', 'Explicit real-provider opt-in is required.');
  runLiveTerminalAcceptance({ moduleRoot: path.resolve(__dirname, '..'), evidenceRoot: process.env.OPENBOT_TERMINAL_LIVE_EVIDENCE,
    providerHome: path.join(process.env.HOME, 'Library/Application Support/openbot') })
    .then(result => { process.stdout.write(JSON.stringify(result) + '\n'); if (!result.ok) process.exitCode = 1; })
    .catch(error => { process.stderr.write(String(error.message) + '\n'); process.exitCode = 1; });
}
