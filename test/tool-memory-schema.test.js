'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { getTool, toolSchemas, runToolLoop } = require('../src/tools');
const toolCall = (name, args) => ({ message: { role: 'assistant', content: '', tool_calls: [{ id: 'schema-test', type: 'function', function: { name, arguments: JSON.stringify(args) } }] } });

test('memory model projection leaves native validation and modern storage sections intact', () => {
  const native = getTool('memory_write'), original = JSON.stringify(native.params);
  const model = toolSchemas([native])[0].function.parameters;
  assert.equal(model.properties.profile, undefined); assert.equal(model.properties.journal, undefined);
  assert.deepEqual(model.properties.section.enum, ['profile', 'journal']);
  assert.deepEqual(model.properties.operation.enum, ['remember', 'revise', 'remove']);
  assert.deepEqual(model.required, native.params.required); assert.equal(model.additionalProperties, false);
  assert.match(model.properties.sourceRefs.description, /NOT files/);
  model.properties.sourceRefs.items.properties.id.type = 'number';
  assert.equal(JSON.stringify(native.params), original);
  const read = toolSchemas([getTool('memory_read')])[0].function;
  assert.equal(read.parameters.properties.offset.minimum, 0); assert.equal(read.parameters.properties.offset.default, 0);
  assert.equal(read.parameters.properties.limit.minimum, 1); assert.equal(read.parameters.properties.limit.maximum, 20);
  assert.match(read.description, /zero-based/);
});

test('provider-facing compact bounds do not weaken host rejection before a memory effect', async () => {
  for (const [name, args] of [
    ['memory_read', { botId: 'a', limit: 21 }],
    ['memory_write', { botId: 'a', operation: 'remember', expectedRevision: 0, text: 'x'.repeat(8001) }],
    ['memory_write', { botId: 'a', operation: 'revise', expectedRevision: 0, expectedVersion: 0, recordId: 'record', text: 'updated' }],
    ['memory_write', { botId: 'a', operation: 'remember', expectedRevision: 0, text: 'updated', sourceRefs: [{ id: 'record', version: 0 }] }],
    ['memory_write', { botId: 'a', operation: 'revise', expectedRevision: 0, expectedVersion: 1, recordId: 'r'.repeat(161), text: 'updated' }],
    ['memory_write', { botId: 'a', operation: 'remove', expectedRevision: Number.MAX_SAFE_INTEGER + 1, expectedVersion: 1, recordId: 'record' }],
    ['memory_write', { botId: 'a', operation: 'remember', expectedRevision: 0, text: 'updated', sourceRefs: Array.from({ length: 9 }, (_, i) => ({ id: 'r' + i, version: 1 })) }]
  ]) {
    let effects = 0;
    const result = await runToolLoop({ messages: [{ role: 'user', content: 'Update my saved preference.' }], allowedTools: [name], maxSteps: 1, maxErrors: 1,
      approve: async () => true, deps: { readMemory: () => { effects++; }, writeMemory: () => { effects++; } }, callModel: async () => toolCall(name, args) });
    assert.equal(effects, 0); assert.equal(result.calls[0].code, 'BAD_ARGS');
  }
});

test('configured memory capability stays visible during file-only turns without causing a write', async () => {
  let round = 0;
  const result = await runToolLoop({ messages: [{ role: 'user', content: 'Read this file.' }], allowedTools: ['files_read', 'memory_read', 'memory_write'], maxSteps: 2,
    deps: { readFile: () => ({ content: '{"revision":7,"memoryWriteSchema":"available_native"}' }), writeMemory: () => assert.fail('read-only turn wrote memory') },
    callModel: async ({ tools }) => {
      assert.equal(tools.some(t => t.function.name === 'memory_write'), true);
      return round++ ? { message: { role: 'assistant', content: 'Observed source.' } } : toolCall('files_read', { botId: 'a', name: 'source.txt' });
    } });
  assert.equal(result.stop, 'done'); assert.equal(round, 2);
});

test('an empty nonzero page cannot masquerade as empty memory and the host announces the current write contract', async () => {
  let round = 0;
  const result = await runToolLoop({ messages: [{ role: 'user', content: 'Inspect my current memory.' }], allowedTools: ['memory_read', 'memory_write'], maxSteps: 3,
    deps: { readMemory: (_botId, query) => ({ revision: 2, offset: query.offset, total: 1, limit: 20,
      records: query.offset === 1 ? [] : [{ id: 'current', version: 1, deleted: false, section: 'profile', text: 'existing fact' }] }),
    writeMemory: () => assert.fail('read-only recovery must not write') },
    callModel: async ({ messages, tools }) => {
      const context = messages.find(row => row.role === 'system' && row.content.startsWith('宿主答复依据约束：')).content;
      if (round++ === 0) {
        assert.match(context, /"memoryWriteSchema":"available_read_before_write"/);
        return toolCall('memory_read', { botId: 'a', offset: 1 });
      }
      assert.match(context, /"memoryWriteSchema":"available_native"/);
      assert(tools.some(t => t.function.name === 'memory_write'));
      const data = JSON.parse(messages.filter(row => row.role === 'tool').at(-1).content).data;
      if (round === 2) {
        assert.equal(data.total, 1); assert.equal(data.records.length, 0); assert.equal(data.earlierRecordsOmitted, 1);
        assert.equal(data.restartOffset, 0); assert.match(data.warning, /not empty memory/);
        return toolCall('memory_read', { botId: 'a', offset: data.restartOffset });
      }
      assert.equal(data.records[0].text, 'existing fact');
      return { message: { role: 'assistant', content: 'The existing fact is available.' } };
    } });
  assert.equal(result.stop, 'done'); assert.equal(round, 3);
});

for (const driver of ['legacy', 'dsh']) test(driver + ' keeps native write visible while requiring the observed CAS receipt', async t => {
  let round = 0, writes = 0, approvals = 0;
  const options = { botId: 'a', context: { botId: 'a', runId: 'progressive-contract' }, messages: [{ role: 'user', content: 'Correct my saved preference from this source.' }],
    allowedTools: ['files_read', 'memory_read', 'memory_write'], maxSteps: 3,
    approve: async () => { approvals++; return true; },
    deps: { readFile: () => ({ content: 'new preference' }), readMemory: () => ({ revision: 7, records: [{ id: 'r', version: 1, text: 'old', deleted: false }] }),
      writeMemory: (_botId, command) => { assert.equal(command.expectedRevision, 7); writes++; return { ok: true, revision: 8 }; } },
    callModel: async ({ tools }) => {
      const write = tools.find(t => t.function.name === 'memory_write');
      if (round++ === 0) {
        assert(write); assert.equal(write.function.parameters.properties.profile, undefined);
        return { message: { role: 'assistant', content: '', tool_calls: [
          toolCall('files_read', { botId: 'a', name: 'source.txt' }).message.tool_calls[0],
          { ...toolCall('memory_read', { botId: 'a' }).message.tool_calls[0], id: 'memory-read' }
        ] } };
      }
      assert(write); assert.equal(write.function.parameters.properties.profile, undefined);
      return round === 2 ? toolCall('memory_write', { botId: 'a', operation: 'revise', expectedRevision: 7, expectedVersion: 1, recordId: 'r', text: 'new preference' })
        : { message: { role: 'assistant', content: 'Updated.' } };
    } };
  let result;
  if (driver === 'legacy') result = await runToolLoop(options);
  else {
    const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mem-schema-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    result = await require('../src/dsh-host').createDshHost({ rootDir: root }).runAgentTools(options, 'dsh');
  }
  assert.equal(result.stop, 'done'); assert.equal(round, 3); assert.equal(writes, 1); assert.equal(approvals, 1);
});

test('a successful legacy read exposes its original write contract', async () => {
  let round = 0, writes = 0;
  const result = await runToolLoop({ messages: [{ role: 'user', content: 'Save this preference.' }], allowedTools: ['memory_read', 'memory_write'], maxSteps: 3,
    approve: async () => true, deps: { readMemory: () => ({ profile: 'old', journal: [] }), writeMemory: () => { writes++; return { ok: true }; } },
    callModel: async ({ tools }) => {
      if (round++ === 0) return toolCall('memory_read', { botId: 'a' });
      const write = tools.find(t => t.function.name === 'memory_write');
      assert.deepEqual(write.function.parameters, getTool('memory_write').params);
      return round === 2 ? toolCall('memory_write', { botId: 'a', profile: 'new' }) : { message: { role: 'assistant', content: 'Saved.' } };
    } });
  assert.equal(result.stop, 'done'); assert.equal(writes, 1);
});

test('direct calls before any read keep full validation and approval authority', async () => {
  let approvals = 0, writes = 0;
  const result = await runToolLoop({ messages: [{ role: 'user', content: 'Remember my preference.' }], allowedTools: ['memory_read', 'memory_write'], maxSteps: 1, maxErrors: 1,
    approve: async () => { approvals++; return false; }, deps: { writeMemory: () => { writes++; } },
    callModel: async ({ tools }) => { assert(tools.some(t => t.function.name === 'memory_write')); return toolCall('memory_write', { botId: 'a', profile: 'new' }); } });
  assert.equal(approvals, 1); assert.equal(writes, 0); assert.equal(result.calls[0].code, 'DENIED');
});

test('programmatic legacy caller still reaches its original approved host branch', async () => {
  let observed, approved = 0;
  const result = await runToolLoop({ messages: [{ role: 'user', content: 'Remember this preference.' }], allowedTools: ['memory_write'], maxSteps: 2,
    approve: async () => { approved++; return true; }, deps: { writeMemory: (_id, patch) => { observed = patch; return { ok: true }; } },
    callModel: async ({ messages }) => messages.some(row => row.role === 'tool') ? { message: { role: 'assistant', content: 'Saved.' } } : toolCall('memory_write', { botId: 'a', profile: 'prefers coffee' }) });
  assert.equal(result.stop, 'done'); assert.deepEqual(observed, { profile: 'prefers coffee' }); assert.equal(approved, 1);
});
