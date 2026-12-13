'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const agentMemoryMigration = require('../src/agent-memory-migration');

const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');

function fixture({ failFinalSave, failApply }) {
  const handlers = new Map();
  const createdIds = new Set();
  const context = {
    assertExecutionOpen() {},
    config: { data: { activeProfileId: 'deepseek' }, effective: () => ({ model: 'deepseek-chat' }) },
    currentState: {
      activeId: 'bot_old',
      bots: [{ id: 'bot_old', name: '既有 Bot', providerId: 'deepseek', model: 'deepseek-chat', messages: [], summary: null }]
    },
    crypto,
    structuredClone,
    agentMemoryMigration,
    memoryMigrator: () => ({
      read: () => ({ session: { title: '迁移会话' }, messages: [{ role: 'user', text: '原始消息' }] }),
      convert: () => ({
        redactions: 0,
        messages: [{
          id: 'msg_imported_1', role: 'user', text: '原始消息',
          importedFrom: { sourceId: 'grok', sessionId: 'session-1', key: 'grok|session-1|1' }
        }]
      })
    }),
    botCreation: {
      async create({ name }) {
        const botId = 'bot_' + crypto.randomUUID();
        createdIds.add(botId);
        const next = structuredClone(context.currentState);
        next.bots.unshift({ id: botId, name, providerId: '', model: '', messages: [], summary: null });
        next.activeId = botId;
        context.currentState = next;
        return { ok: true, botId };
      }
    },
    applyImportedState(next) {
      if (failApply) {
        return { ok: false, code: 'EACCES', message: '无法准备机器人空间：permission denied' };
      }
      if (failFinalSave && next.bots.some(bot => createdIds.has(bot.id))) {
        return { ok: false, message: '磁盘写入失败' };
      }
      context.currentState = next;
      return { ok: true };
    },
    sendWorkbench() {}
  };
  context.handle = (name, fn) => handlers.set(name, fn);
  const start = source.indexOf("  handle('memory-migration:apply'");
  const end = source.indexOf("  handle('workspace-plan:action'", start);
  assert.ok(start > 0 && end > start);
  vm.runInNewContext(source.slice(start, end), context);
  return {
    context,
    invoke: request => handlers.get('memory-migration:apply')({}, request)
  };
}

const request = {
  sourceId: 'grok', sessionIds: ['session-1'], providerId: 'deepseek', model: 'deepseek-chat',
  target: { mode: 'new' }
};

test('actual main memory import rolls back created Bots when the final save fails', async () => {
  const f = fixture({ failFinalSave: true });
  const result = await f.invoke(request);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MEMORY_IMPORT_FAILED');
  assert.equal(f.context.currentState.bots.length, 1);
  assert.equal(f.context.currentState.bots[0].id, 'bot_old');
  assert.equal(f.context.currentState.activeId, 'bot_old');
  assert.deepEqual(f.context.currentState.bots[0].messages, []);
});

test('actual main memory import keeps the created Bot and messages on success', async () => {
  const f = fixture({ failFinalSave: false });
  const result = await f.invoke(request);
  assert.equal(result.ok, true);
  assert.equal(result.created.length, 1);
  assert.equal(result.created[0].messages, 1);
  assert.equal(f.context.currentState.bots.length, 2);
  const created = f.context.currentState.bots.find(bot => bot.id === result.created[0].botId);
  assert.equal(created.messages.length, 1);
  assert.equal(created.providerId, 'deepseek');
  assert.equal(created.model, 'deepseek-chat');
});

test('actual main memory import leaves the existing Bot untouched when applying fails', async () => {
  const f = fixture({ failApply: true });
  const result = await f.invoke({ ...request, target: { mode: 'existing', botId: 'bot_old' } });
  assert.equal(result.ok, false);
  assert.equal(f.context.currentState.bots.length, 1);
  assert.equal(f.context.currentState.bots[0].id, 'bot_old');
  assert.deepEqual(f.context.currentState.bots[0].messages, []);
  assert.equal(f.context.currentState.bots[0].providerId, 'deepseek');
  assert.equal(f.context.currentState.bots[0].model, 'deepseek-chat');
});
