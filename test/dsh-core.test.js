'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createDshHost } = require('../src/dsh-host');
const { describeAgentDriver, runAgentTools } = require('../src/agent-driver');
const { ChannelHub } = require('../src/channel-hub');

async function isolatedEnvironment(values, action) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  try { return await action(); }
  finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

async function temp(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-dsh-core-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('DSH is the no-environment default while Pi remains an explicit working option', async () => {
  await isolatedEnvironment({ OPENBOT_AGENT_ENGINE: undefined }, async () => {
    assert.equal(describeAgentDriver().id, 'dsh');
    assert.equal(describeAgentDriver('pi').id, 'pi');
    let modelCalls = 0;
    const result = await runAgentTools({ botId: 'explicit_pi', allowedTools: [],
      messages: [{ role: 'user', content: 'Controlled explicit Pi request' }],
      callModel: async () => { modelCalls++; return { content: 'Explicit Pi completed' }; },
    }, 'pi');
    assert.equal(result.engine, 'pi');
    assert.equal(result.text, 'Explicit Pi completed');
    assert.equal(result.stop, 'done');
    assert.equal(modelCalls, 1);
    assert.equal(describeAgentDriver().id, 'dsh');
  });
});

test('bundled default DSH runs two BOTs with separate persistent environments and trusted host configuration', { timeout: 90000 }, async t => {
  const root = await temp(t), rootDir = path.join(root, 'trusted-runtime'), deniedRoot = path.join(root, 'request-override');
  const untouchedFile = path.join(root, 'unrelated-private-record');
  await fs.writeFile(untouchedFile, 'fixture record must remain unchanged');
  const runtime = await import('@openbot/bot-agent-runtime');
  assert.equal(runtime.RUNTIME_VERSION, '0.6.0');
  const store = new runtime.BotProfileStore({ rootDir, pluginCatalog: [] });
  const profiles = await Promise.all(['alpha', 'beta'].map(botId => store.configure({ botId, plugins: [], workbench: { title: botId + ' workbench' } })));
  const bytes = await Promise.all(profiles.map(profile => fs.readFile(path.join(profile.envDir, 'profile.json'))));
  const host = createDshHost({ rootDir });
  const calls = new Map();
  await isolatedEnvironment({ OPENBOT_AGENT_ENGINE: undefined, OPENBOT_DSH_RUNTIME_HOME: deniedRoot,
    OPENBOT_DSH_RUNTIME_MODULE: 'data:text/javascript,throw new Error("UNTRUSTED_ENV_MODULE")' }, async () => {
    const results = await Promise.all(profiles.map(profile => host.runAgentTools({
      botId: profile.botId, context: { botId: profile.botId }, maxSteps: 1, allowedTools: [],
      dshRuntimeRoot: deniedRoot,
      dshRuntimeModule: 'data:text/javascript,throw new Error("UNTRUSTED_REQUEST_MODULE")',
      dshPluginCatalog: [{ id: 'untrusted-request-plugin', modulePath: '/not-an-admitted-plugin.mjs' }],
      messages: [{ role: 'user', content: 'BOT_ONLY_' + profile.botId }],
      callModel: async request => {
        calls.set(profile.botId, (calls.get(profile.botId) || 0) + 1);
        assert.equal(request.tools.length, 0);
        const serialized = JSON.stringify(request.messages);
        assert.ok(serialized.includes('BOT_ONLY_' + profile.botId));
        assert.equal(serialized.includes('BOT_ONLY_' + (profile.botId === 'alpha' ? 'beta' : 'alpha')), false);
        return { content: 'Completed ' + profile.botId };
      },
    })));
    assert.deepEqual(results.map(result => result.engine), ['dsh', 'dsh']);
    assert.deepEqual(results.map(result => result.text), ['Completed alpha', 'Completed beta']);
    assert.deepEqual(results.map(result => result.dsh.profileRevision), profiles.map(profile => profile.revision));
    assert.notEqual(results[0].dsh.sessionId, results[1].dsh.sessionId);
  });
  assert.deepEqual([...calls.values()], [1, 1]);
  for (const key of ['homeDir', 'dshHome', 'workDir', 'profileDir']) assert.notEqual(profiles[0][key], profiles[1][key]);
  for (let index = 0; index < profiles.length; index++) {
    assert.deepEqual(await fs.readFile(path.join(profiles[index].envDir, 'profile.json')), bytes[index]);
    assert.deepEqual(await store.get(profiles[index].botId), profiles[index]);
    await assert.rejects(fs.access(path.join(profiles[index].envDir, 'run.lock')), { code: 'ENOENT' });
  }
  await assert.rejects(fs.access(deniedRoot), { code: 'ENOENT' });
  assert.equal(await fs.readFile(untouchedFile, 'utf8'), 'fixture record must remain unchanged');
});

test('DSH loading and model failures never replay the task through Pi', { timeout: 60000 }, async t => {
  const root = await temp(t), pi = require('../src/pi-agent'), originalPi = pi.runPiAgent;
  let piCalls = 0, modelCalls = 0;
  pi.runPiAgent = async () => { piCalls++; throw new Error('Pi must not run as a fallback.'); };
  try {
    await isolatedEnvironment({ OPENBOT_AGENT_ENGINE: undefined }, async () => {
      const failedLoad = createDshHost({ rootDir: path.join(root, 'load-failure'), runtimeModule: path.join(root, 'missing-runtime.mjs') });
      await assert.rejects(failedLoad.runAgentTools({ botId: 'alpha', allowedTools: [], messages: [{ role: 'user', content: 'Run once' }],
        callModel: async () => { modelCalls++; return { content: 'Must not be called' }; } }), { code: 'DSH_RUNTIME_UNAVAILABLE' });
      assert.equal(modelCalls, 0);
      const host = createDshHost({ rootDir: path.join(root, 'model-failure') });
      await assert.rejects(host.runAgentTools({ botId: 'beta', allowedTools: [], messages: [{ role: 'user', content: 'Run once' }],
        callModel: async () => { modelCalls++; throw Object.assign(new Error('Controlled model failure'), { code: 'OWNED_GATEWAY_FAILED' }); } }),
      { code: 'OWNED_GATEWAY_FAILED' });
      assert.equal(modelCalls, 1);
      assert.equal(piCalls, 0);
    });
  } finally { pi.runPiAgent = originalPi; }
});

test('channel turns use their own BOT framework and keep native bindings separate', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-dsh-core-channel-'))), routed = [], native = [], replies = [];
  const bots = [{ id: 'default_bot', name: 'Default', model: 'owned-model' },
    { id: 'pi_bot', name: 'Optional Pi', model: 'owned-model', harness: 'pi' },
    { id: 'native_bot', name: 'Native', agent: { id: 'controlled-cli', transport: 'cli' } }];
  const hub = new ChannelHub({ dir, getState: () => ({ bots }),
    config: { effective: () => ({ apiKey: 'PRIVATE_CHANNEL_MODEL_KEY', baseUrl: 'http://127.0.0.1:9/v1' }) }, secrets: {},
    chatRunner: async (options, engine) => { routed.push({ options, engine }); return { text: 'API reply ' + options.botId, stop: 'done', calls: [] }; },
    agentRunner: async options => { native.push(options); return { text: 'Native reply' }; },
  });
  t.after(async () => { await hub.close(); await fs.rm(dir, { recursive: true, force: true }); });
  hub._typing = () => {};
  hub._queueReply = async (botId, _state, _chatId, text) => { replies.push({ botId, text }); };
  await isolatedEnvironment({ OPENBOT_AGENT_ENGINE: undefined }, async () => {
    for (const bot of bots) {
      const chatId = '42', chat = { chatId, title: 'Owned channel fixture', messages: [{ role: 'user', text: 'Only ' + bot.id, ts: Date.now() }] };
      assert.equal(hub.setAccess(bot.id, [chatId]).ok, true);
      hub.record(bot.id).chats[chatId] = chat;
      await hub._turn(bot.id, { stopped: false, controller: new AbortController() }, chat);
    }
    assert.deepEqual(routed.map(call => describeAgentDriver(call.engine).id), ['dsh', 'pi']);
  });
  assert.deepEqual(routed.map(call => call.options.botId), ['default_bot', 'pi_bot']);
  for (const { options } of routed) {
    assert.equal(options.context.botId, options.botId);
    assert.deepEqual(options.allowedTools, []);
    assert.equal(options.maxSteps, 1);
    assert.equal(JSON.stringify(options).includes('PRIVATE_CHANNEL_MODEL_KEY'), false);
  }
  assert.deepEqual(native.map(call => call.bot.id), ['native_bot']);
  assert.equal(replies.length, 3);
  assert.equal(hub.turns.size, 0);
});
