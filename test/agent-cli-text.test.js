'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getSpec, runAgent } = require('../src/agents');

// Real owned child processes exercise decoding, streaming and failure cleanup.
// No provider binary, account, credential or network request is involved.
function fixture(t, body, { text = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cli-text-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'agent.cjs');
  fs.writeFileSync(file, body);
  const spec = structuredClone(getSpec('kimi'));
  spec.cli.args = [file, ...spec.cli.args];
  if (!text) delete spec.cli.output;
  return { dir, spec, run: options => runAgent({ spec, bin: process.execPath,
    cwd: dir, prompt: 'owned-text-fixture', timeoutMs: 5000, ...options }) };
}

test('Kimi text adapter passes its actual output-format and prompt arguments to the process', async t => {
  const x = fixture(t, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  const spec = getSpec('kimi');
  assert.equal(spec.cli.output, 'text');
  assert.deepEqual(spec.cli.args, ['-p', '{prompt}', '--output-format', 'text']);
  const result = await x.run();
  assert.deepEqual(JSON.parse(result.text), ['-p', 'owned-text-fixture', '--output-format', 'text']);
  assert.equal(result.transport, 'cli');
});

test('plain JSON and event-shaped JSON remain literal model text, including error-looking content', async t => {
  const text = ' {"answer":42}\n{"type":"error","message":"model example only"}\n{"type":"item.completed","item":{"type":"agent_message","text":"literal event"}}\n';
  const x = fixture(t, 'process.stdout.write(' + JSON.stringify(text) + ');');
  const deltas = [];
  const result = await x.run({ onDelta: chunk => deltas.push(chunk) });
  assert.equal(result.text, text);
  assert.equal(deltas.join(''), text);
});

test('text streaming preserves whitespace, line breaks and UTF-8 split across writes without a line buffer', async t => {
  const text = '  开始🙂\n\n  {"value": "测试"}\n尾部  \n';
  const bytes = [...Buffer.from(text)];
  const body = 'const bytes=Buffer.from(' + JSON.stringify(bytes) + ');let i=0;' +
    'function next(){if(i===bytes.length)return;process.stdout.write(bytes.subarray(i,i+1));i++;setTimeout(next,1);}next();';
  const x = fixture(t, body); const deltas = [];
  const result = await x.run({ maxBufferBytes: 4, onDelta: chunk => deltas.push(chunk) });
  assert.equal(result.text, text); assert.equal(deltas.join(''), text);
  assert(deltas.length > 1, 'actual streaming must deliver multiple chunks');
});

test('text output still rejects byte overflow and nonzero exit after partial content', async t => {
  const overflow = fixture(t, 'process.stdout.write("测试测试");');
  await assert.rejects(overflow.run({ maxOutputBytes: 8 }), /输出超过上限/);
  const failure = fixture(t, 'process.stdout.write("partial result");process.stderr.write("owned failure");process.exitCode=7;');
  await assert.rejects(failure.run(), /code 7.*owned failure/);
});

test('text output obeys pre-execution guard, cancellation and timeout', async t => {
  const x = fixture(t, 'process.stdout.write("started");setInterval(()=>{},1000);');
  let spawns = 0;
  await assert.rejects(x.run({ beforeExecute: () => { throw new Error('owned guard denied'); },
    spawn: () => { spawns++; throw new Error('must not spawn'); } }), /owned guard denied/);
  assert.equal(spawns, 0);
  const controller = new AbortController();
  await assert.rejects(x.run({ signal: controller.signal, onDelta: () => controller.abort() }), /已停止/);
  await assert.rejects(x.run({ timeoutMs: 80 }), /智能体超时/);
});

test('unmarked adapters keep normal NDJSON extraction and protocol error semantics', async t => {
  const success = fixture(t, 'process.stdout.write(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"parsed result"}})+"\\n");', { text: false });
  assert.equal((await success.run()).text, 'parsed result');
  const failure = fixture(t, 'process.stdout.write(JSON.stringify({type:"error",message:"owned protocol failure"})+"\\n");', { text: false });
  await assert.rejects(failure.run(), /owned protocol failure/);
});

test('Codex CLI retains native thread and usage receipts without inventing resume or actual model', async t => {
  const events = [{ type: 'thread.started', thread_id: 'native-thread-123' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'real protocol-shaped fixture' } },
    { type: 'turn.completed', usage: { input_tokens: 12, cached_input_tokens: 4, output_tokens: 3, unsafe: 'ignored' } }];
  const x = fixture(t, 'process.stdout.write(' + JSON.stringify(events.map(value => JSON.stringify(value)).join('\n') + '\n') + ');', { text: false });
  x.spec.id = 'codex';
  const result = await x.run();
  assert.equal(result.sessionId, 'native-thread-123'); assert.equal(result.sessionEvidence, 'codex-thread-started');
  assert.equal(result.sessionMode, 'oneshot'); assert.equal(result.resumed, false); assert.equal(result.reportedModel, undefined);
  assert.deepEqual(result.usage, { input_tokens: 12, cached_input_tokens: 4, output_tokens: 3, evidence: 'codex-turn-completed' });
  x.spec.id = 'kimi'; assert.equal((await x.run()).sessionId, null);
});

test('Codex native session receipt survives an actual child failure without making the execution successful', async t => {
  const x = fixture(t, 'process.stdout.write(JSON.stringify({type:"thread.started",thread_id:"failed-native-thread"})+"\\n");process.stderr.write("failed");process.exitCode=2;', { text: false });
  x.spec.id = 'codex';
  await assert.rejects(x.run(), error => error.nativeEvidence?.sessionId === 'failed-native-thread' && /code 2/.test(error.message));
});

test('Gemini CLI parses pretty-printed JSON response field and reports JSON error cleanly', async t => {
  const gemOkSpec = structuredClone(getSpec('gemini'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-gemini-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const okFile = path.join(dir, 'gem-ok.cjs');
  fs.writeFileSync(okFile, 'process.stdout.write(JSON.stringify({ session_id: "g1", response: "Gemini parsed response", stats: { models: {} } }, null, 2));');
  gemOkSpec.cli.args = [okFile, ...gemOkSpec.cli.args];
  const res = await runAgent({ spec: gemOkSpec, bin: process.execPath, cwd: dir, prompt: 'hello', timeoutMs: 5000 });
  assert.equal(res.text, 'Gemini parsed response');

  const gemErrSpec = structuredClone(getSpec('gemini'));
  const errFile = path.join(dir, 'gem-err.cjs');
  fs.writeFileSync(errFile, 'process.stdout.write(JSON.stringify({ error: { type: "QuotaError", message: "Gemini quota exceeded" } }, null, 2));');
  gemErrSpec.cli.args = [errFile, ...gemErrSpec.cli.args];
  await assert.rejects(
    runAgent({ spec: gemErrSpec, bin: process.execPath, cwd: dir, prompt: 'hello', timeoutMs: 5000 }),
    /Gemini quota exceeded/
  );
});
