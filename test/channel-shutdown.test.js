'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChannelHub } = require('../src/channel-hub');
const tg = require('../src/telegram');
const llm = require('../src/llm');

const TOKEN = '123456789:' + 'B'.repeat(35);
const INFO = { id: 123, username: 'shutdown_fixture', firstName: 'Fixture' };
const tick = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function reached(promise, label) {
  let timer;
  try {
    await Promise.race([promise, new Promise((_resolve, reject) => {
      // The default API turn now starts the real DSH subprocess before it
      // reaches the controlled model boundary; keep shutdown assertions exact.
      timer = setTimeout(() => reject(new Error('fixture did not reach ' + label)), 10000);
    })]);
  } finally { clearTimeout(timer); }
}

function waitingForAbort(_token, opts) {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(Object.assign(new Error('fixture aborted'), { code: 'ABORTED' }));
    if (opts.signal.aborted) abort();
    else opts.signal.addEventListener('abort', abort, { once: true });
  });
}

function update(id = 1) {
  return { update_id: id, message: { chat: { id: 4242 }, from: { first_name: 'Fixture' }, text: 'local fixture' } };
}

// All network/model boundaries are controlled promises. They deliberately ignore
// abort in selected tests: aborting is not proof that a writer has actually left.
async function fixture(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-channel-close-'));
  const original = { getMe: tg.getMe, getUpdates: tg.getUpdates, sendMessage: tg.sendMessage,
    sendChatAction: tg.sendChatAction, chatOnce: llm.chatOnce };
  const releases = [];
  const hold = value => {
    const gate = deferred();
    releases.push(() => gate.resolve(value));
    return gate;
  };
  tg.getMe = async () => INFO;
  tg.getUpdates = waitingForAbort;
  tg.sendMessage = async () => ({ message_id: 1 });
  tg.sendChatAction = async () => true;
  llm.chatOnce = async () => { throw new Error('Unexpected model fixture call'); };
  const bot = { id: 'bot_shutdown', model: 'local-fixture', persona: '', memory: {}, skills: [], files: [] };
  const values = new Map();
  const secrets = { get: id => values.get(id) || '', set: (id, _kind, value) => { values.set(id, value); return true; },
    remove: id => { values.delete(id); return true; } };
  const config = { effective: () => ({ apiKey: 'local-fixture', baseUrl: 'http://127.0.0.1:1/v1' }),
    view: () => ({ summaryModel: 'local-fixture' }) };
  const hub = new ChannelHub({ dir, config, secrets, getState: () => ({ bots: [bot] }) });
  try {
    assert.strictEqual(hub.setAccess(bot.id, ['4242']).ok, true);
    await fn({ hub, bot, hold, secrets, dir });
  } finally {
    releases.forEach(release => release());
    await hub.close();
    Object.assign(tg, { getMe: original.getMe, getUpdates: original.getUpdates,
      sendMessage: original.sendMessage, sendChatAction: original.sendChatAction });
    llm.chatOnce = original.chatOnce;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function pending(promise) {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  await tick();
  assert.strictEqual(settled, false, 'close reported completion before its real task settled');
}

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fixture(fn); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ' :: ' + error.message); }
  };

  await check('channel close waits for a non-cooperative poll and permanently rejects restart/bind/sync', async ({ hub, bot, hold, secrets }) => {
    const poll = hold([]), entered = deferred();
    let calls = 0, signal;
    tg.getUpdates = (_token, opts) => { calls++; signal = opts.signal; entered.resolve(); return poll.promise; };
    hub.start(bot.id, TOKEN, INFO);
    await reached(entered.promise, 'poll');
    const closing = hub.close();
    assert.strictEqual(hub.close(), closing, 'close must return the identical Promise');
    assert.strictEqual(signal.aborted, true);
    secrets.set(bot.id, 'telegram', TOKEN);
    assert.strictEqual(hub.start(bot.id, TOKEN, INFO), false);
    assert.deepStrictEqual(hub.sync([bot]), []);
    assert.strictEqual((await hub.bind(bot.id, TOKEN)).code, 'CHANNEL_CLOSED');
    await pending(closing);
    poll.resolve([]);
    await closing;
    await tick();
    assert.strictEqual(calls, 1, 'closed hub started another poll');
    assert.strictEqual(hub.close(), closing);
  });

  await check('channel close waits for the agent and its final receipt persistence', async ({ hub, bot, hold, dir }) => {
    const agent = hold({ text: 'late agent result' }), entered = deferred();
    let polls = 0, sends = 0, signal;
    bot.agent = { id: 'local-fixture' };
    hub.agentRunner = opts => { signal = opts.signal; entered.resolve(); return agent.promise; };
    tg.getUpdates = () => { polls++; return Promise.resolve([update()]); };
    tg.sendMessage = async () => { sends++; return { message_id: 1 }; };
    hub.start(bot.id, TOKEN, INFO);
    await reached(entered.promise, 'agent');
    const closing = hub.close();
    assert.strictEqual(signal.aborted, true);
    await pending(closing);
    agent.resolve({ text: 'late agent result' });
    await closing;
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8'));
    assert.strictEqual(saved.bots[bot.id].receipts['1'].status, 'done', 'close did not wait for final receipt write');
    assert.strictEqual(sends, 0, 'aborted agent sent a late reply');
    assert.strictEqual(polls, 1);
    const content = fs.readFileSync(path.join(dir, 'channels.json'), 'utf8');
    await tick();
    assert.strictEqual(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8'), content);
  });

  await check('channel close waits for a pending bind without saving late credentials', async ({ hub, bot, hold, secrets }) => {
    const identity = hold(INFO), entered = deferred();
    let polls = 0, signal;
    tg.getMe = (_token, opts) => { signal = opts.signal; entered.resolve(); return identity.promise; };
    tg.getUpdates = () => { polls++; return Promise.resolve([]); };
    const binding = hub.bind(bot.id, TOKEN);
    await reached(entered.promise, 'binding getMe');
    const closing = hub.close();
    assert.strictEqual(signal.aborted, true);
    await pending(closing);
    identity.resolve(INFO);
    assert.strictEqual((await binding).code, 'CHANNEL_CLOSED');
    await closing;
    assert.strictEqual(secrets.get(bot.id, 'telegram'), '');
    assert.strictEqual(hub.record(bot.id).info, null);
    assert.strictEqual(polls, 0);
  });

  await check('channel close waits for detached restored identity lookup and aborts it', async ({ hub, bot, hold }) => {
    const identity = hold(INFO), entered = deferred();
    let signal;
    tg.getMe = (_token, opts) => { signal = opts.signal; entered.resolve(); return identity.promise; };
    hub.start(bot.id, TOKEN);
    await reached(entered.promise, 'restored getMe');
    const closing = hub.close();
    assert.strictEqual(signal.aborted, true);
    await pending(closing);
    identity.resolve(INFO);
    await closing;
    assert.strictEqual(hub.record(bot.id).info, null);
  });

  await check('channel close waits for outbox delivery and never polls after the flush settles', async ({ hub, bot, hold, dir }) => {
    const delivery = hold({ message_id: 1 }), entered = deferred();
    let polls = 0, signal;
    hub.record(bot.id).outbox = [{ id: 'held-reply', chatId: 4242, text: 'fixture reply', status: 'queued' }];
    tg.sendMessage = (_token, _chat, _text, opts) => { signal = opts.signal; entered.resolve(); return delivery.promise; };
    tg.getUpdates = (token, opts) => { polls++; return waitingForAbort(token, opts); };
    hub.start(bot.id, TOKEN, INFO);
    await reached(entered.promise, 'outbox send');
    const closing = hub.close();
    assert.strictEqual(signal.aborted, true);
    await pending(closing);
    delivery.resolve({ message_id: 1 });
    await closing;
    assert.strictEqual(polls, 0, 'shutdown flush launched a new poll');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8'));
    assert.deepStrictEqual(saved.bots[bot.id].outbox, [], 'close missed late outbox persistence');
  });

  await check('channel close waits for detached summary and ignores its aborted late result', async ({ hub, bot, hold }) => {
    const summary = hold({ text: 'late summary' }), entered = deferred();
    let polls = 0, signal, modelCalls = 0;
    hub.record(bot.id).chats['4242'] = { chatId: 4242, title: 'Fixture', updatedAt: 1, summary: null,
      messages: Array.from({ length: 20 }, (_item, i) => ({ role: i % 2 ? 'bot' : 'user', text: 'old ' + i, ts: i })) };
    tg.getUpdates = (token, opts) => ++polls === 1 ? Promise.resolve([update()]) : waitingForAbort(token, opts);
    llm.chatOnce = opts => {
      modelCalls++;
      if (opts.maxTokens !== 400) return Promise.resolve({ text: 'local reply' });
      signal = opts.signal;
      entered.resolve();
      return summary.promise;
    };
    hub.start(bot.id, TOKEN, INFO);
    await reached(entered.promise, 'background summary');
    await tick();
    assert.strictEqual(hub.record(bot.id).receipts['1'].status, 'done');
    assert.strictEqual(polls, 2, 'summary fixture must be detached from the next poll');
    const closing = hub.close();
    assert.strictEqual(signal.aborted, true);
    await pending(closing);
    summary.resolve({ text: 'late summary' });
    await closing;
    assert.strictEqual(modelCalls, 2);
    assert.strictEqual(hub.record(bot.id).chats['4242'].summary, null);
  });

  await check('channel stopAll remains resumable before permanent close', async ({ hub, bot }) => {
    hub.start(bot.id, TOKEN, INFO);
    await tick();
    hub.stopAll();
    assert.strictEqual(hub.start(bot.id, TOKEN, INFO), true);
    await hub.close();
    assert.strictEqual(hub.start(bot.id, TOKEN, INFO), false);
  });

  return results;
}

module.exports = { run };

if (require.main === module) {
  const watchdog = setTimeout(() => { console.error('FAIL | channel shutdown fixture did not finish'); process.exit(1); }, 30000);
  run().then(results => {
    clearTimeout(watchdog);
    console.log(results.join('\n'));
    process.exitCode = results.some(result => result.startsWith('FAIL')) ? 1 : 0;
  }, error => { clearTimeout(watchdog); console.error(error); process.exitCode = 1; });
}
