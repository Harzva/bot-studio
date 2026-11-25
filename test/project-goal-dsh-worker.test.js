
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjectGoalDshCapability, runProjectGoalDshTurn } = require('../src/project-goal-dsh-worker');

function fixture(t, file = 'approved.txt') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-dsh-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(worktree, { mode: 0o700 });
  const dshRuntimeRoot = path.join(root, 'runtime');
  const controller = new AbortController();
  let current = true;
  const issue = () => createProjectGoalDshCapability({ lease: { worktreePath: worktree }, check: { file, contains: 'approved' },
    assertCurrent: () => current, signal: controller.signal });
  return { root, worktree, artifact: path.join(worktree, file), dshRuntimeRoot, controller, issue,
    options: { botId: 'fixture-dsh-worker', prompt: 'Write the approved file.', dshRuntimeRoot, signal: controller.signal },
    revoke: () => { current = false; },
  };
}

const invoke = (name, args) => ({
  finishReason: 'tool_calls',
  tool_calls: [{ id: 'fixture-call', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});
const finish = (text = 'Wrote the approved file.') => ({ finishReason: 'stop', text });

test('Goal uses the real pinned DSH runtime, with only approved literal tools and a clean native terminal', { timeout: 30000 }, async t => {
  const f = fixture(t, 'nested/approved.txt');
  const order = [];
  const turns = [];
  const result = await runProjectGoalDshTurn({ ...f.options, capability: f.issue(),
    onDispatch: () => order.push('durable-dispatch'),
    beforeTurnStart: () => order.push('before-model'),
    onSession: async ({ sessionId }) => order.push('native:' + sessionId),
    callModel: async request => {
      order.push('provider');
      turns.push(request);
      assert.deepEqual(request.tools.map(tool => tool.function.name), ['goal_read_artifact', 'goal_write_artifact']);
      if (turns.length === 1) {
        assert.deepEqual(request.messages.map(message => message.role), ['system', 'user']);
        return invoke('goal_read_artifact', {});
      }
      if (turns.length === 2) {
        assert.deepEqual(JSON.parse(request.messages.at(-1).content), { exists: false });
        return invoke('goal_write_artifact', { text: 'approved literal output\n' });
      }
      assert.deepEqual(JSON.parse(request.messages.at(-1).content), { written: true });
      return finish();
    },
  });
  assert.equal(result.nativeTurnStatus, 'completed');
  assert.deepEqual(result.terminal, { kind: 'dsh-runtime-completed', sessionId: result.sessionId });
  assert.deepEqual(order, ['durable-dispatch', 'before-model', 'provider', 'provider', 'provider', 'native:' + result.sessionId]);
  assert.equal(fs.readFileSync(f.artifact, 'utf8'), 'approved literal output\n');
  assert.deepEqual(fs.readdirSync(f.dshRuntimeRoot), []);
});

test('Goal existing artifact requires a read and matching file version before replacement', { timeout: 30000 }, async t => {
  const f = fixture(t);
  fs.writeFileSync(f.artifact, 'original');
  let attempts = 0;
  const failFirst = await runProjectGoalDshTurn({ ...f.options, capability: f.issue(),
    callModel: async () => { attempts++; return attempts === 1 ? invoke('goal_write_artifact', { text: 'approved' }) : finish(); },
  }).then(() => null, error => error);
  assert.match(failFirst.code, /^GOAL_DSH_/);
  assert.equal(failFirst.outcomeUnknown, true);
  assert.equal(fs.readFileSync(f.artifact, 'utf8'), 'original');
  const result = await runProjectGoalDshTurn({ ...f.options, capability: f.issue(),
    callModel: async request => {
      if (request.messages.length === 2) return invoke('goal_read_artifact', {});
      if (request.messages.length === 4) {
        assert.equal(JSON.parse(request.messages.at(-1).content).text, 'original');
        return invoke('goal_write_artifact', { text: 'replacement approved' });
      }
      return finish();
    },
  });
  assert.equal(result.nativeTurnStatus, 'completed');
  assert.equal(fs.readFileSync(f.artifact, 'utf8'), 'replacement approved');
});

for (const name of ['bash', 'browser_open', 'memory_search', 'goal_write_artifact']) {
  test('Goal denies an external tool or provider-selected path before any artifact effect: ' + name, { timeout: 30000 }, async t => {
    const f = fixture(t);
    await assert.rejects(runProjectGoalDshTurn({ ...f.options, capability: f.issue(),
      callModel: async () => invoke(name, { text: 'approved', path: '../outside.txt' }) }),
    { code: 'GOAL_DSH_TOOL_DENIED', outcomeUnknown: true });
    assert.equal(fs.existsSync(f.artifact), false);
    assert.equal(fs.existsSync(path.join(f.root, 'outside.txt')), false);
  });
}

test('Goal symlink and hardlink artifacts fail closed even after valid model tool syntax', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const outside = path.join(f.root, 'outside');
  fs.writeFileSync(outside, 'private');
  for (const create of [fs.symlinkSync, fs.linkSync]) {
    create(outside, f.artifact);
    await assert.rejects(runProjectGoalDshTurn({ ...f.options, capability: f.issue(),
      callModel: async () => invoke('goal_read_artifact', {}) }),
    { code: 'GOAL_DSH_ARTIFACT_UNSAFE', outcomeUnknown: true });
    fs.unlinkSync(f.artifact);
  }
  assert.equal(fs.readFileSync(outside, 'utf8'), 'private');
});

test('Goal unknown result after publication retains its action-applied receipt and cannot replay the permit', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const capability = f.issue();
  const options = { ...f.options, capability, callModel: async ({ messages }) => {
    if (messages.length === 2) return invoke('goal_write_artifact', { text: 'approved' });
    f.revoke();
    return finish();
  } };
  await assert.rejects(runProjectGoalDshTurn(options), error => error.outcomeUnknown === true && error.actionApplied === true);
  assert.equal(fs.readFileSync(f.artifact, 'utf8'), 'approved');
  await assert.rejects(runProjectGoalDshTurn(options), { code: 'GOAL_DSH_AUTHORITY_REQUIRED' });
});



test('Goal recognized secret canary is never returned to the worker model or edited', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const secret = 'api_key=canary_not_a_real_credential_12345678';
  fs.writeFileSync(f.artifact, secret);
  let requests = 0;
  await assert.rejects(runProjectGoalDshTurn({ ...f.options, capability: f.issue(),
    callModel: async ({ messages }) => {
      requests++;
      assert.doesNotMatch(JSON.stringify(messages), /canary_not_a_real_credential/);
      return invoke('goal_read_artifact', {});
    },
  }), { code: 'GOAL_DSH_RECOGNIZED_SECRET', outcomeUnknown: true });
  assert.equal(requests, 1);
  assert.equal(fs.readFileSync(f.artifact, 'utf8'), secret);
});
