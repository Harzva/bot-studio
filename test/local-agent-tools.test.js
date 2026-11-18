'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  LOCAL_AGENT_TOOL_NAMES,
  createLocalAgentDependency,
  sanitizedEnv
} = require('../src/local-agent-tools');
const toolLib = require('../src/tools');

test('sanitizedEnv removes CODEX_HOME and CFFIXED_USER_HOME while preserving PATH/HOME', () => {
  const out = sanitizedEnv({
    HOME: '/Users/mac',
    PATH: '/usr/bin',
    CODEX_HOME: '/tmp/poison',
    CFFIXED_USER_HOME: '/tmp/cf'
  });
  assert.equal(out.HOME, '/Users/mac');
  assert.equal(out.PATH, '/usr/bin');
  assert.equal(Object.hasOwn(out, 'CODEX_HOME'), false);
  assert.equal(Object.hasOwn(out, 'CFFIXED_USER_HOME'), false);
});

test('local_agent tools are registered and respect invocation contracts', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-local-agent-cwd-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const names = new Set(toolLib.TOOLS.map(item => item.name));
  for (const name of LOCAL_AGENT_TOOL_NAMES) {
    assert.equal(names.has(name), true);
  }

  let ranWith = null;
  const fakeAgents = [
    { id: 'gemini', name: 'Gemini CLI', vendor: 'Google', installed: true, version: '0.1', transports: { cli: true, acp: true }, path: '/usr/local/bin/gemini' },
    { id: 'codex', name: 'Codex CLI', vendor: 'OpenAI', installed: true, version: '0.99', transports: { cli: true, acp: false }, path: '/usr/local/bin/codex' },
    { id: 'aider', name: 'Aider', vendor: 'Aider', installed: false, version: '', transports: { cli: true, acp: false }, path: '' }
  ];

  const invoke = createLocalAgentDependency({
    botId: 'bot-1',
    cwdProvider: () => cwd,
    detectAgentsImpl: async () => fakeAgents,
    getSpecImpl: id => fakeAgents.find(a => a.id === id) ? { id, name: id.toUpperCase(), cli: { bin: id } } : null,
    runAgentImpl: async opts => {
      ranWith = opts;
      assert.equal(Object.hasOwn(opts.env, 'CODEX_HOME'), false);
      return { text: '  delegated answer  ', model: 'codex-mini', transport: 'cli' };
    }
  });

  const listed = await invoke({ operation: 'list' });
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.usableCliAgentIds, ['gemini', 'codex']);

  // auto should select codex ahead of gemini
  const res = await invoke({ operation: 'run', agentId: 'auto', prompt: 'Summarize architecture' });
  assert.equal(res.ok, true);
  assert.equal(res.agentId, 'codex');
  assert.equal(res.text, 'delegated answer');
  assert.equal(res.cwd, cwd);
  assert.equal(ranWith.transport, 'cli');

  // Unavailable agent fails cleanly
  await assert.rejects(
    invoke({ operation: 'run', agentId: 'aider', prompt: 'hi' }),
    err => err.code === 'LOCAL_AGENT_NOT_INSTALLED'
  );
});
