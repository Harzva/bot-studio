'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('desktop and public guide share stable links, translations and supported actions', () => {
  const read = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const desktop = read('renderer/bot-as-scenarios.js');
  assert.equal(read('website/public/bot-as-anything/scenarios.js'), desktop);
  const context = {};
  vm.runInNewContext(desktop, context);
  const modes = context.BotAsScenarios;
  assert.deepEqual(Array.from(modes, mode => mode.id), ['subagent', 'api', 'agent-api', 'mcp', 'tool']);
  assert.deepEqual(Array.from(modes[0].scenarios, item => item.id), ['codex', 'gemini', 'antigravity']);
  assert.equal(modes.reduce((sum, mode) => sum + mode.scenarios.length, 0), 15);
  for (const mode of modes) {
    assert.ok(mode.interaction && mode.interactionEn);
    assert.equal(new Set(mode.scenarios.map(item => item.id)).size, mode.scenarios.length);
    for (const item of mode.scenarios) {
      assert.match(item.id, /^[a-z0-9-]+$/);
      assert.ok(item.description && item.instruction && item.status && item.english.instruction);
      assert.ok(['', 'codex', 'gemini', 'antigravity', 'chat', 'feishu', 'weixin', 'grants', 'service', 'bridge', 'tools'].includes(item.action));
    }
  }
});
