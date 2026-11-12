'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DesktopTools } = require('../src/desktop-tools');
function fixture() {
  const bot = { id: 'worker', name: 'Worker', agent: { id: 'codex', transport: 'appserver', model: 'gpt-test', codexHomeId: 'abcdef123456' },
    executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: 'gpt-test',
      codexHomeId: 'abcdef123456', codexHomeIdentity: '1:2', revision: 1, generation: 0 }, messages: [], files: [], skills: [] };
  const queued = [], ensured = [];
  const tools = new DesktopTools({ getState: () => ({ bots: [bot] }), board: { enqueue: task => queued.push(task) },
    store: { ensureWork: id => { ensured.push(id); return '/fixture/work'; } } });
  return { tools, bot, queued, ensured };
}
test('ordinary task uses the fixed Codex appserver rather than silently choosing cli', async () => {
  const f = fixture();
  const result = await f.tools.dispatch({ botId: 'worker', instruction: 'hello' });
  assert.equal(result.transport, 'appserver'); assert.equal(f.queued[0].transport, 'appserver');
  assert.equal(f.queued[0].model, 'gpt-test'); assert.equal(f.queued[0].agentId, 'codex');
});
test('explicit agent, transport, model and Home conflicts fail before task/workspace creation', async () => {
  const f = fixture();
  for (const override of [{ agentId: 'claude' }, { agentId: 'claude', executorId: 'agent:codex' },
    { executorId: 'legacy' }, { transport: 'cli' }, { codexHomeId: '123456abcdef' }, { codexHomeId: null }, { codexHomeIdentity: '9:9' }, { connectionId: 'other' }, { connectionRevision: 1 }, { model: 'other' }]) {
    await assert.rejects(f.tools.dispatch({ botId: 'worker', instruction: 'hello', ...override }), { code: 'EXECUTOR_FIXED_BINDING' });
  }
  assert.equal(f.queued.length, 0); assert.equal(f.ensured.length, 0);
});
test('missing or invalid fixed binding is never guessed', async () => {
  const f = fixture(); delete f.bot.agent; delete f.bot.executorBinding;
  await assert.rejects(f.tools.dispatch({ botId: 'worker', instruction: 'hello' }), { code: 'EXECUTOR_BINDING_INVALID' });
  assert.equal(f.queued.length, 0);
});
