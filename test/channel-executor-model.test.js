'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ChannelHub } = require('../src/channel-hub');
const llm = require('../src/llm');

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-channel-model-'));
  const bot = { id: 'writer', model: '', persona: '', memory: {}, skills: [], files: [], ...options.bot };
  const effective = { apiKey: 'owned-fixture-key', baseUrl: 'http://127.0.0.1:1/v1', model: 'inherited-model' };
  const calls = [], replies = [];
  const hub = new ChannelHub({ dir, secrets: {}, getState: () => ({ bots: [bot] }),
    config: { effective: () => effective, view: () => ({ summaryModel: 'unused' }) },
    ...(options.getApiSettings ? { getApiSettings: options.getApiSettings } : {}),
    chatRunner: async request => {
      options.beforeModel?.();
      const output = await request.callModel({ messages: request.messages, signal: request.signal });
      return { text: output.content, stop: 'done', calls: [] };
    }, agentRunner: options.agentRunner });
  t.mock.method(llm, 'chatOnce', async request => { calls.push(request); return { text: 'owned completed reply' }; });
  t.mock.method(hub, '_typing', async () => {});
  t.mock.method(hub, '_queueReply', async (_botId, _st, _chatId, text) => { replies.push(text); });
  hub.setAccess(bot.id, ['4242']);
  const chat = { chatId: '4242', messages: [{ role: 'user', text: 'owned task', ts: 1 }], summary: null };
  hub.record(bot.id).chats[chat.chatId] = chat;
  const st = { stopped: false, controller: new AbortController() };
  t.after(async () => { await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { hub, bot, effective, calls, replies, dir, turn: () => hub._turn(bot.id, st, chat) };
}

for (const [override, expected] of [['   ', 'inherited-model'], ['  selected-model  ', 'selected-model']]) {
  test('channel model uses ' + (override.trim() ? 'the saved override' : 'the inherited connection model'), async t => {
    const f = fixture(t, { bot: { model: override } });
    await f.turn();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].model, expected);
    assert.equal(f.calls[0].apiKey, f.effective.apiKey);
    assert.equal(f.calls[0].baseUrl, f.effective.baseUrl);
    assert.equal(f.replies[0], 'owned completed reply');
    assert.equal(fs.readFileSync(f.hub.file, 'utf8').includes(f.effective.apiKey), false);
  });
}

test('channel passes the trusted host API snapshot to the actual model call', async t => {
  const resolved = { model: 'host-bound-model', apiKey: 'host-fixture-key', baseUrl: 'http://127.0.0.1:2/v1', temperature: 0.2 };
  let resolutions = 0;
  const f = fixture(t, {
    getApiSettings: (bot, effective) => {
      resolutions++;
      assert.equal(bot.id, 'writer'); assert.equal(effective.model, 'inherited-model');
      return resolved;
    },
    beforeModel: () => { resolved.model = 'late-resolver-mutation'; resolved.apiKey = 'late-key'; }
  });
  await f.turn();
  assert.equal(resolutions, 1);
  assert.equal(f.calls[0].model, 'host-bound-model');
  assert.equal(f.calls[0].apiKey, 'host-fixture-key');
  assert.equal(f.calls[0].temperature, 0.2);
  assert.equal(fs.readFileSync(f.hub.file, 'utf8').includes('host-fixture-key'), false);
});

test('asynchronous host API resolver fails before model dispatch', async t => {
  const f = fixture(t, { getApiSettings: async () => ({ model: 'late-model', apiKey: 'owned-key' }) });
  await f.turn();
  assert.equal(f.calls.length, 0);
  assert.match(f.replies[0], /同步/);
});

test('native channel execution does not resolve or acquire an API model', async t => {
  let runs = 0;
  const f = fixture(t, { bot: { agent: { id: 'owned-native', transport: 'cli' } },
    getApiSettings: () => { throw new Error('native channel must not read API settings'); },
    agentRunner: async request => { runs++; assert.equal(request.bot.agent.id, 'owned-native'); return { text: 'native reply' }; }
  });
  await f.turn();
  assert.equal(runs, 1); assert.equal(f.calls.length, 0); assert.equal(f.replies[0], 'native reply');
});
