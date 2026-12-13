import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
const { CliBridge } = require(join(repoRoot, 'src', 'cli-bridge.js'));
const { OpenBotClient, OpenBotBridgeUnavailableError, OpenBotApiError } = await import('../src/index.js');

const options = { timeout: 20000 };

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'openbot-sdk-'));
  class Scripted {
    async execute(options) {
      if (options.messages[0].text.includes('SLOW')) {
        await new Promise((resolve, reject) => options.signal.addEventListener('abort',
          () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })), { once: true }));
      }
      return { text: `SDK_RESULT(${options.botId}): ` + options.messages[0].text, stop: 'done', usage: { total_tokens: 3 } };
    }
    async close() {}
  }
  const bridge = new CliBridge({ home,
    getState: () => ({ version: 6, primaryBotId: 'b1', bots: [
      { id: 'b1', name: 'Lily', providerId: 'p', model: 'deepseek-flash', harness: 'dsh', executionLocation: 'local', messages: [], memory: { profile: '', journal: [] }, files: [], skills: [] },
      { id: 'b2', name: 'Codex Bot', harness: '', agent: { id: 'codex' }, executionLocation: 'local', messages: [], memory: { profile: '', journal: [] }, files: [], skills: [] }] }),
    config: { effective: () => ({ apiKey: 'x', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }) },
    availabilityForBot: bot => bot.agent?.id ? 'CLI_ACP_UNSUPPORTED' : '',
    loadExecutor: () => Scripted });
  const status = await bridge.start();
  const token = await readFile(join(home, 'cli-bridge', 'token'), 'utf8');
  after(async () => { await bridge.close(); await rm(home, { recursive: true, force: true }); });
  return { bridge, home, port: status.port, token: token.trim() };
}

test('client resolves the bridge from the profile home and dispatches to terminal', options, async t => {
  const f = await fixture(t);
  const client = new OpenBotClient({ home: f.home });
  const bots = await client.bots();
  assert.equal(bots.find(bot => bot.name === 'Lily').available, true);
  const detail = await client.bot('Lily');
  assert.equal(detail.harness, 'dsh');
  const task = await client.dispatch({ bot: 'Lily', text: '整理周报' });
  assert.equal(task.status, 'completed');
  assert.equal(task.result.text, 'SDK_RESULT(b1): 整理周报');
  const polled = await client.task(task.id);
  assert.equal(polled.status, 'completed');
  const list = await client.tasks({ status: 'completed' });
  assert.ok(list.length >= 1);
  const st = await client.status();
  assert.equal(st.ok, true);
  assert.equal(st.appVersion, 'unknown');
});

test('direct baseUrl+token connection and explicit no-wait dispatch', options, async t => {
  const f = await fixture(t);
  const client = new OpenBotClient({ baseUrl: `http://127.0.0.1:${f.port}`, token: f.token });
  const task = await client.dispatch({ bot: 'Lily', text: '不等待', wait: false });
  assert.equal(task.status, 'running');
  const settled = await client.waitForTerminal(task.id, 10);
  assert.equal(settled.status, 'completed');
  const slow = await client.dispatch({ bot: 'Lily', text: 'SLOW 任务', wait: false });
  await client.cancel(slow.id);
  const canceled = await client.waitForTerminal(slow.id, 10);
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.result, undefined);
});

test('wait timeout is reported as wait-timeout without stopping the real task', options, async t => {
  const f = await fixture(t);
  const client = new OpenBotClient({ home: f.home });
  const task = await client.dispatch({ bot: 'Lily', text: 'SLOW 任务', waitSeconds: 1 });
  assert.equal(task.status, 'wait-timeout');
  assert.match(task.note, /不要重复派发/);
  await client.cancel(task.id);
});

test('errors carry the bridge code; unavailable home fails clearly', options, async t => {
  const f = await fixture(t);
  const client = new OpenBotClient({ home: f.home });
  await assert.rejects(() => client.dispatch({ bot: 'Codex Bot', text: 'x' }),
    error => error instanceof OpenBotApiError && error.code === 'CLI_ACP_UNSUPPORTED');
  const empty = await mkdtemp(join(tmpdir(), 'openbot-sdk-empty-'));
  try {
    const dead = new OpenBotClient({ home: empty });
    await assert.rejects(() => dead.bots(), OpenBotBridgeUnavailableError);
  } finally { await rm(empty, { recursive: true, force: true }); }
});
