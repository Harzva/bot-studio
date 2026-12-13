'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const inspector = require('node:inspector');
const { runAgentTools } = require('../src/agent-driver');
const { HARNESS_CODING_TOOL_NAMES, createHarnessCodingDependency } = require('../src/harness-coding-tools');
const engines = ['dsh', 'pi', 'legacy'];
const call = (name, args, id) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const post = (session, method, args = {}) => new Promise((resolve, reject) => session.post(method, args, (error, value) => error ? reject(error) : resolve(value)));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const dead = pid => { try { process.kill(pid, 0); return false; } catch (error) { if (error.code === 'ESRCH') return true; throw error; } };
function fixture(t, engine) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-driver-' + engine + '-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'workspace'); fs.mkdirSync(cwd);
  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'alpha', cwd }) });
  return { root, cwd, invoke, options: { botId: 'alpha', bot: { id: 'alpha', toolsEnabled: false },
    toolsEnabled: false, context: { botId: 'alpha' }, dshRuntimeRoot: path.join(root, 'dsh'),
    allowedTools: HARNESS_CODING_TOOL_NAMES, maxSteps: 8, toolTimeoutMs: 10000,
    messages: [{ role: 'user', content: 'Perform the controlled local coding fixture' }],
    // SuperTerminal is intentionally unavailable. The official coding backend
    // never opens a terminal plugin or a persistent interactive shell.
    deps: { harnessInvoke: invoke, terminalInvoke: () => { throw new Error('Disabled SuperTerminal must not run'); } } } };
}
async function waitForFile(file) {
  for (let count = 0; count < 100; count++) { if (fs.existsSync(file)) return; await pause(20); }
  throw new Error('Child PID evidence did not arrive');
}

for (const engine of engines) {
  test(engine + ': actual existing loop executes real read → write → read → bash with toolsEnabled=false', { timeout: 30000 }, async t => {
    const f = fixture(t, engine), approvals = [], seen = [];
    fs.writeFileSync(path.join(f.cwd, 'file.txt'), 'before\n');
    const sequence = [
      call('harness_read', { file_path: 'file.txt' }, 'read-before'),
      call('harness_write', { file_path: 'file.txt', content: 'after\n' }, 'write'),
      call('harness_read', { file_path: 'file.txt' }, 'read-after'),
      call('harness_bash', { command: 'printf executed > bash-result.txt; printf command-ok', description: 'Write a controlled fixture receipt' }, 'bash')
    ];
    const session = new inspector.Session(); session.connect();
    try {
      await post(session, 'Profiler.enable');
      await post(session, 'Profiler.startPreciseCoverage', { callCount: true, detailed: true });
      let index = 0;
      const result = await runAgentTools({ ...f.options,
        approve: async request => { approvals.push(request); return true; },
        callModel: async request => {
          seen.push(request);
          assert.deepEqual(request.tools.map(item => item.function.name), HARNESS_CODING_TOOL_NAMES);
          assert.equal(request.tools.some(item => item.function.name === 'terminal_manage'), false);
          if (index === 1) assert.match(request.messages.filter(message => message.role === 'tool').at(-1).content, /before/);
          if (index === 2) assert.equal(fs.readFileSync(path.join(f.cwd, 'file.txt'), 'utf8'), 'after\n');
          if (index === 3) assert.match(request.messages.filter(message => message.role === 'tool').at(-1).content, /after/);
          return index < sequence.length ? { tool_calls: [sequence[index++]] } : { content: 'Controlled coding completed' };
        }
      }, engine);
      assert.equal(result.engine, engine);
      assert.equal(result.stop, 'done');
      assert.equal(result.text, 'Controlled coding completed');
      assert.deepEqual(result.calls.map(row => [row.name, row.ok]), sequence.map(row => [row.function.name, true]));
      assert.deepEqual(approvals.map(row => [row.name, row.risk]), [['harness_write', 'confirm'], ['harness_bash', 'danger']]);
      assert.equal(approvals.at(-1).args.command, sequence.at(-1).function.arguments && JSON.parse(sequence.at(-1).function.arguments).command);
      assert.equal(fs.readFileSync(path.join(f.cwd, 'bash-result.txt'), 'utf8'), 'executed');
      assert.equal(seen.length, 5);
      const coverage = await post(session, 'Profiler.takePreciseCoverage');
      if (engine === 'dsh') {
        // DSH runs in its installed SDK child process, outside this inspector.
        // Its own durable v4 session is stronger evidence than parent imports.
        assert.equal(result.dsh.modelCalls, 5);
        assert.equal(result.dsh.toolCalls, 4);
        const logs = fs.readdirSync(path.join(f.root, 'dsh'), { recursive: true }).filter(file => file.endsWith('session.v4.jsonl'));
        assert.equal(logs.length, 1);
        const rows = fs.readFileSync(path.join(f.root, 'dsh', logs[0]), 'utf8').trim().split('\n').map(line => JSON.parse(line));
        assert.equal(rows[0].id, result.dsh.sessionId);
        assert.equal(rows.filter(row => row.type === 'step/start').length, 5);
        assert.equal(rows.filter(row => row.type === 'tool/call').length, 4);
        assert.equal(rows.at(-1).type, 'turn/end');
      } else {
        const pattern = engine === 'pi' ? /\/pi-agent-core\/dist\/agent-loop\.js$/ : /\/src\/tools\.js$/;
        const actualLoop = coverage.result.filter(item => pattern.test(item.url));
        assert.ok(actualLoop.length, 'Actual installed loop source must be sampled');
        const executed = actualLoop.flatMap(item => item.functions.filter(fn => fn.ranges.some(range => range.count > 0)).map(fn => fn.functionName));
        assert.ok(executed.some(name => engine === 'pi' ? /executeTool/.test(name) : name === 'runToolLoop'), 'Actual loop must schedule tools: ' + executed.join(', '));
      }
    } finally { await post(session, 'Profiler.stopPreciseCoverage').catch(() => {}); session.disconnect(); }
  });

  test(engine + ': missing trusted dependency hides every coding schema', { timeout: 30000 }, async t => {
    const f = fixture(t, engine);
    const result = await runAgentTools({ ...f.options, deps: {}, callModel: async request => {
      assert.deepEqual(request.tools, []);
      return { content: 'No host coding capability' };
    } }, engine);
    assert.equal(result.stop, 'done');
    assert.equal(result.calls.length, 0);
  });

  test(engine + ': denying exact command approval causes no backend dispatch or effects', { timeout: 30000 }, async t => {
    const f = fixture(t, engine), requested = [];
    let models = 0, invocations = 0;
    const command = 'printf forbidden > denied.txt';
    const result = await runAgentTools({ ...f.options,
      deps: { ...f.options.deps, harnessInvoke: (...args) => { invocations++; return f.invoke(...args); } },
      approve: async request => { requested.push(request); return false; },
      callModel: async () => models++ === 0 ? { tool_calls: [call('harness_bash', { command, description: 'Try the denied fixture command' }, 'denied')] } : { content: 'Command was denied' }
    }, engine);
    assert.equal(result.stop, 'done');
    assert.equal(requested.length, 1);
    assert.equal(requested[0].args.command, command);
    assert.equal(requested[0].risk, 'danger');
    assert.equal(invocations, 0);
    assert.equal(fs.existsSync(path.join(f.cwd, 'denied.txt')), false);
    assert.equal(result.calls[0].code, 'DENIED');
  });

  test(engine + ': cancellation of an actual Bash child joins cleanup before driver settles', { timeout: 30000 }, async t => {
    const f = fixture(t, engine), controller = new AbortController(), dependencies = [];
    let models = 0, backendSettled = false;
    const running = runAgentTools({ ...f.options, signal: controller.signal,
      trackDependency: promise => { dependencies.push(Promise.resolve(promise).catch(() => {})); },
      deps: { ...f.options.deps, harnessInvoke: async (...args) => { try { return await f.invoke(...args); } finally { backendSettled = true; } } },
      approve: async () => true,
      callModel: async () => {
        assert.equal(models++, 0, 'Canceled turn must not request another model response');
        return { tool_calls: [call('harness_bash', { command: 'sleep 30 & echo $! > child.pid; echo $$ > parent.pid; wait', description: 'Exercise managed child cancellation' }, 'cancel')] };
      }
    }, engine);
    const result = running.then(value => ({ value }), error => ({ error }));
    t.after(async () => { controller.abort(); await Promise.allSettled(dependencies); });
    await waitForFile(path.join(f.cwd, 'parent.pid'));
    const child = Number(fs.readFileSync(path.join(f.cwd, 'child.pid'), 'utf8'));
    const parent = Number(fs.readFileSync(path.join(f.cwd, 'parent.pid'), 'utf8'));
    controller.abort();
    const outcome = await result;
    assert.equal(outcome.error?.code, 'ABORTED');
    assert.equal(backendSettled, true, 'Driver must await the started coding dependency after cancellation');
    assert.equal(dead(parent), true, 'Bash must be gone before driver rejects');
    assert.equal(dead(child), true, 'Bash child must be gone before driver rejects');
    await Promise.allSettled(dependencies);
  });

  if (engine !== 'dsh') test(engine + ': common tool timeout joins the real coding child before returning tool-timeout', { timeout: 30000 }, async t => {
    const f = fixture(t, engine), dependencies = [];
    let backendSettled = false;
    const result = await runAgentTools({ ...f.options, toolTimeoutMs: 100,
      trackDependency: promise => { dependencies.push(Promise.resolve(promise).catch(() => {})); },
      deps: { ...f.options.deps, harnessInvoke: async (...args) => { try { return await f.invoke(...args); } finally { backendSettled = true; } } },
      approve: async () => true,
      callModel: async () => ({ tool_calls: [call('harness_bash', { command: 'sleep 30 & echo $! > child.pid; echo $$ > parent.pid; wait', description: 'Exercise outer tool timeout' }, 'timeout')] })
    }, engine);
    assert.equal(result.stop, 'tool-timeout');
    assert.equal(result.calls[0].code, 'TIMEOUT');
    assert.equal(result.calls[0].actionApplied, true);
    assert.equal(backendSettled, true);
    assert.equal(dead(Number(fs.readFileSync(path.join(f.cwd, 'parent.pid'), 'utf8'))), true);
    assert.equal(dead(Number(fs.readFileSync(path.join(f.cwd, 'child.pid'), 'utf8'))), true);
    await Promise.allSettled(dependencies);
  });
}

test('common coding feedback keeps valid JSON, read continuation and command status when output is long', { timeout: 30000 }, async t => {
  const f = fixture(t, 'legacy');
  fs.writeFileSync(path.join(f.cwd, 'long.txt'), Array.from({ length: 300 }, (_, index) => `line ${index + 1}: ${'read-data '.repeat(12)}`).join('\n'));
  let index = 0;
  const values = [];
  const result = await runAgentTools({ ...f.options, approve: async () => true,
    callModel: async request => {
      if (index) {
        const encoded = request.messages.findLast(message => message.role === 'tool').content;
        assert.ok(encoded.length <= toolResultBudget(), 'Coding feedback stays within common model budget');
        const parsed = JSON.parse(encoded);
        assert.equal(parsed.ok, true);
        values.push(parsed.data);
      }
      if (index++ === 0) return { tool_calls: [call('harness_read', { file_path: 'long.txt', offset: 10, limit: 100 }, 'long-read')] };
      if (index === 2) return { tool_calls: [call('harness_bash', { command: 'head -c 5000 /dev/zero | tr "\\0" x; exit 7', description: 'Inspect a long command receipt' }, 'long-bash')] };
      return { content: 'Long receipts inspected' };
    }
  }, 'legacy');
  assert.equal(result.stop, 'done');
  const read = values[0].value || values[0];
  const bash = values[1].value || values[1];
  assert.equal(read.offset, 10);
  assert.equal(read.totalLines, 300);
  assert.ok(read.truncated || read.resultTruncated || values[0].resultTruncated, 'Read feedback must disclose omitted content');
  assert.equal(bash.exitCode, 7);
  assert.equal(bash.timedOut, false);
  assert.ok(bash.stdout.truncated || bash.resultTruncated || values[1].resultTruncated, 'Command feedback must disclose omitted output');
});
function toolResultBudget() { return require('../src/tools').LIMITS.maxResultChars; }

test('common coding cleanup failure aborts the turn instead of requesting another model reply', async t => {
  const f = fixture(t, 'legacy');
  let models = 0;
  await assert.rejects(runAgentTools({ ...f.options, approve: async () => true,
    deps: { harnessInvoke: async () => { throw Object.assign(new Error('Controlled unresolved cleanup'), { code: 'AGENT_CLEANUP_FAILED', actionApplied: true }); } },
    callModel: async () => {
      assert.equal(models++, 0, 'Cleanup failure must block another model step');
      return { tool_calls: [call('harness_bash', { command: 'true', description: 'Exercise cleanup failure propagation' }, 'cleanup')] };
    }
  }, 'legacy'), error => error.code === 'AGENT_CLEANUP_FAILED' && error.actionApplied === true);
});
