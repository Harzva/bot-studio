'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { runAgentTools, describeAgentDriver } = require('../src/agent-driver');

const runtimeModule = process.env.OPENBOT_DSH_TEST_RUNTIME_MODULE || pathToFileURL(path.resolve(__dirname, '../../openbot-dsh/src/index.js')).href;
const timeout = 60000;

function tool(name, args, id = 'provider-id') {
  return { id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } };
}

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-dsh-consumer-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const options = { botId: 'bot_a', dshRuntimeRoot: path.join(root, 'profiles'), dshRuntimeModule: runtimeModule,
    messages: [{ role: 'user', content: '完成这份隔离夹具任务。' }], allowedTools: ['files_write'] };
  return { root, options };
}

test('DSH driver is explicit and invalid runtime configuration fails before model access', async t => {
  const { root, options } = await fixture(t);
  assert.equal(describeAgentDriver('dsh').version, '0.2.1-rc.2');
  assert.throws(() => describeAgentDriver('unknown-dsh'), { code: 'UNKNOWN_AGENT_ENGINE' });
  const previousEngine = process.env.OPENBOT_AGENT_ENGINE;
  delete process.env.OPENBOT_AGENT_ENGINE;
  try { assert.equal(describeAgentDriver().id, 'pi'); }
  finally { if (previousEngine !== undefined) process.env.OPENBOT_AGENT_ENGINE = previousEngine; }
  let requests = 0;
  const callModel = async () => { requests++; return { content: '不应调用' }; };
  const previousRoot = process.env.OPENBOT_DSH_RUNTIME_HOME;
  delete process.env.OPENBOT_DSH_RUNTIME_HOME;
  try {
    await assert.rejects(runAgentTools({ ...options, dshRuntimeRoot: undefined, callModel }, 'dsh'), { code: 'DSH_RUNTIME_HOME_REQUIRED' });
  } finally { if (previousRoot !== undefined) process.env.OPENBOT_DSH_RUNTIME_HOME = previousRoot; }
  await assert.rejects(runAgentTools({ ...options, botId: undefined, callModel }, 'dsh'), { code: 'DSH_BOT_ID_REQUIRED' });
  await assert.rejects(runAgentTools({ ...options, context: { botId: 'other_bot' }, callModel }, 'dsh'), { code: 'DSH_BOT_ID_MISMATCH' });
  await assert.rejects(runAgentTools({ ...options, dshRuntimeModule: path.join(root, 'missing-runtime.mjs'), callModel }, 'dsh'), { code: 'DSH_RUNTIME_UNAVAILABLE' });
  const incompatible = path.join(root, 'incompatible-runtime.mjs');
  await fs.writeFile(incompatible, 'export const DSH_VERSION="wrong"; export class BotProfileStore {} export function runDshProfile() {}\n');
  await assert.rejects(runAgentTools({ ...options, dshRuntimeModule: incompatible, callModel }, 'dsh'), { code: 'DSH_RUNTIME_VERSION_MISMATCH' });
  assert.equal(requests, 0);
});

test('real DSH executes approved OpenBot tools serially without mixing duplicate provider IDs', { timeout }, async t => {
  const { root, options } = await fixture(t);
  const order = [], events = [];
  let requests = 0;
  const result = await runAgentTools({ ...options, onEvent: event => events.push(event),
    callModel: async request => {
      requests++;
      assert.deepEqual(request.tools.map(item => item.function.name), ['files_write']);
      if (requests === 1) return { message: { content: '', reasoning_content: 'PRIVATE_REASONING_FIXTURE', tool_calls: [
        tool('files_write', { botId: 'bot_a', name: 'a.txt', content: '甲' }, 'same-provider-id'),
        tool('files_write', { botId: 'bot_a', name: 'b.txt', content: '乙' }, 'same-provider-id')
      ] }, usage: { total_tokens: 2 } };
      assert.equal(requests, 2, 'no provider replay');
      assert.equal(request.messages.find(item => item.reasoning_content)?.reasoning_content, 'PRIVATE_REASONING_FIXTURE');
      assert.deepEqual(request.messages.filter(item => item.role === 'tool').map(item => item.tool_call_id), ['same-provider-id', 'same-provider-id']);
      return { message: { content: '两个文件已交付。' }, usage: { total_tokens: 1 } };
    },
    approve: async request => { order.push('approve:' + request.args.name); return true; },
    deps: { writeFile: async input => {
      order.push('write:' + input.name);
      await fs.writeFile(path.join(root, input.name), input.content);
      return { name: input.name };
    } }
  }, 'dsh');
  assert.equal(result.engine, 'dsh');
  assert.equal(result.engineVersion, '0.2.1-rc.2');
  assert.equal(result.stop, 'done');
  assert.equal(result.text, '两个文件已交付。');
  assert.equal(result.steps, 2);
  assert.deepEqual(order, ['approve:a.txt', 'write:a.txt', 'approve:b.txt', 'write:b.txt']);
  assert.deepEqual(result.calls.map(item => [item.id, item.ok]), [['same-provider-id', true], ['same-provider-id', true]]);
  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), '甲');
  assert.equal(await fs.readFile(path.join(root, 'b.txt'), 'utf8'), '乙');
  assert.equal(JSON.stringify(events).includes('PRIVATE_REASONING_FIXTURE'), false);
  assert.match(result.dsh.profileRevision, /^[a-f0-9]{64}$/);
});

test('real DSH tool calls still obey rejection deduplication and never write denied files', { timeout }, async t => {
  const { options } = await fixture(t);
  let requests = 0, approvals = 0, writes = 0;
  const result = await runAgentTools({ ...options,
    callModel: async () => ++requests <= 2 ? { message: { content: '', tool_calls: [
      tool('files_write', { botId: 'bot_a', name: 'denied.txt', content: '不应写入' }, 'call-' + requests)
    ] } } : { content: '操作未获批准。' },
    approve: async () => { approvals++; return false; },
    deps: { writeFile: async () => { writes++; } }
  }, 'dsh');
  assert.equal(approvals, 1);
  assert.equal(writes, 0);
  assert.deepEqual(result.calls.map(item => item.code), ['DENIED', 'ALREADY_DENIED']);
});

test('opaque DSH transport preserves OpenBot validation of unknown tools and malformed arguments', { timeout }, async t => {
  const { options } = await fixture(t);
  let requests = 0, approvals = 0;
  const result = await runAgentTools({ ...options,
    callModel: async () => ++requests === 1 ? { tool_calls: [tool('not_a_tool', {}), tool('files_write', 'invalid-json', 'bad-json')] }
      : { content: '已核查参数失败。' },
    approve: async () => { approvals++; return true; }
  }, 'dsh');
  assert.deepEqual(result.calls.map(item => item.code), ['UNKNOWN_TOOL', 'BAD_ARGS']);
  assert.equal(approvals, 0);
});

test('real DSH respects the existing step budget without another provider request', { timeout }, async t => {
  const { options } = await fixture(t);
  let requests = 0;
  const result = await runAgentTools({ ...options, maxSteps: 1,
    callModel: async () => { requests++; return { tool_calls: [tool('files_write', { botId: 'bot_a', name: 'one.txt', content: '一次' })] }; },
    approve: async () => true, deps: { writeFile: async () => ({ ok: true }) }
  }, 'dsh');
  assert.equal(requests, 1);
  assert.equal(result.stop, 'max-steps');
  assert.equal(result.calls.length, 1);
});

test('two real DSH BOT consumers persist distinct profiles and independent work directories', { timeout }, async t => {
  const { options } = await fixture(t);
  const [a, b] = await Promise.all(['bot_a', 'bot_b'].map(botId => runAgentTools({ ...options, botId, allowedTools: [],
    callModel: async () => ({ content: botId + ' 已完成' }) }, 'dsh')));
  assert.equal(a.text, 'bot_a 已完成');
  assert.equal(b.text, 'bot_b 已完成');
  const { BotProfileStore } = await import(runtimeModule);
  const profiles = new BotProfileStore({ rootDir: options.dshRuntimeRoot, pluginCatalog: [] });
  const pa = await profiles.get('bot_a'), pb = await profiles.get('bot_b');
  assert.notEqual(pa.homeDir, pb.homeDir);
  assert.notEqual(pa.dshHome, pb.dshHome);
  assert.notEqual(pa.workDir, pb.workDir);
  assert.equal((await profiles.get('bot_a')).revision, a.dsh.profileRevision);
});

test('canceling a real DSH model wait aborts the existing gateway and does not replay it', { timeout }, async t => {
  const { options } = await fixture(t);
  const controller = new AbortController();
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  let requests = 0, aborted = false;
  const running = runAgentTools({ ...options, signal: controller.signal, allowedTools: [], callModel: async request => {
    requests++; entered();
    return new Promise((resolve, reject) => request.signal.addEventListener('abort', () => {
      aborted = true;
      reject(Object.assign(new Error('gateway canceled'), { code: 'ABORTED' }));
    }, { once: true }));
  } }, 'dsh');
  await started;
  controller.abort();
  await assert.rejects(running, { code: 'ABORTED' });
  assert.equal(aborted, true);
  assert.equal(requests, 1);
  const { BotProfileStore } = await import(runtimeModule);
  await new BotProfileStore({ rootDir: options.dshRuntimeRoot, pluginCatalog: [] }).configure({ botId: 'bot_a', plugins: [] });
});

test('a DSH runtime deadline cancels pending OpenBot approval before a late approval can write', { timeout }, async t => {
  const { options } = await fixture(t);
  let entered, approveLater;
  const approvalEntered = new Promise(resolve => { entered = resolve; });
  let writes = 0;
  const running = runAgentTools({ ...options, dshTimeoutMs: 4000,
    callModel: async () => ({ tool_calls: [tool('files_write', { botId: 'bot_a', name: 'late.txt', content: '绝不能晚写入' })] }),
    approve: async () => { entered(); return new Promise(resolve => { approveLater = resolve; }); },
    deps: { writeFile: async () => { writes++; } }
  }, 'dsh');
  await Promise.race([approvalEntered, running]);
  await assert.rejects(running, error => ['ABORTED', 'DSH_TIMEOUT'].includes(error.code));
  assert.equal(writes, 0);
  approveLater(true);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(writes, 0, 'a late approval after the DSH deadline cannot produce effects');
  const { BotProfileStore } = await import(runtimeModule);
  await new BotProfileStore({ rootDir: options.dshRuntimeRoot, pluginCatalog: [] }).configure({ botId: 'bot_a', plugins: [] });
});

test('an existing damaged or incomplete BOT profile is rejected without replacing its descriptor', async t => {
  const { options } = await fixture(t);
  const { BotProfileStore } = await import(runtimeModule);
  const store = new BotProfileStore({ rootDir: options.dshRuntimeRoot, pluginCatalog: [] });
  const profile = await store.configure({ botId: 'bot_a', plugins: [] });
  const descriptor = path.join(options.dshRuntimeRoot, 'bot_a', 'profile.json');
  const tampered = JSON.stringify({ ...profile, workDir: '/outside-the-bot-profile' });
  await fs.writeFile(descriptor, tampered);
  let requests = 0;
  await assert.rejects(runAgentTools({ ...options, callModel: async () => { requests++; return { content: '不应调用' }; } }, 'dsh'), { code: 'PROFILE_TAMPERED' });
  assert.equal(await fs.readFile(descriptor, 'utf8'), tampered);
  assert.equal(requests, 0);
  const valid = JSON.stringify(profile);
  await fs.writeFile(descriptor, valid);
  await fs.rm(profile.workDir, { recursive: true });
  await assert.rejects(runAgentTools({ ...options, callModel: async () => { requests++; return { content: '不应调用' }; } }, 'dsh'), { code: 'PROFILE_INCOMPLETE' });
  assert.equal(await fs.readFile(descriptor, 'utf8'), valid);
  await fs.mkdir(profile.workDir);
  await fs.unlink(descriptor);
  await assert.rejects(runAgentTools({ ...options, callModel: async () => { requests++; return { content: '不应调用' }; } }, 'dsh'), { code: 'PROFILE_INCOMPLETE' });
  await assert.rejects(fs.access(descriptor), { code: 'ENOENT' });
  assert.equal(requests, 0);
});
