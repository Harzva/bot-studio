'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { pathToFileURL } = require('node:url');
const { writeJson } = require('../src/persistence');
const { defaults } = require('../src/jev-advisor');
const { runAgentTools } = require('../src/agent-driver');
const modulePath = path.resolve(__dirname, '../src/jev-dsh-plugin.mjs');
function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owned-jev-dsh-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'advice'); fs.mkdirSync(dir, { mode: 0o700 });
  writeJson(path.join(dir, 'settings.json'), { ...defaults(), apiKey: 'NEVER_IN_PLUGIN_OUTPUT', enabled: true });
  const receipt = { id: 'receipt-a', botId: 'a', configRevision: 0, mode: 'advisory', ok: true,
    createdAt: 1000, model: 'jev-1.13.0', inputDigest: 'a'.repeat(64),
    advice: { routing: { choice: 'coding', recommendation: 'coding', confidence: 1 } } };
  writeJson(path.join(dir, 'receipts.json'), [receipt, { ...receipt, id: 'receipt-b', botId: 'b' }, { ...receipt, id: 'old-revision', configRevision: 2 }]);
  return { home, dir };
}
test('DSH adapter exposes only current BOT/current configuration advice, never credentials', async t => {
  const { dir } = fixture(t), { readAdvice } = await import(pathToFileURL(modulePath));
  const value = readAdvice({ botId: 'a', adviceDirectory: dir });
  assert.equal(value.receipts.length, 1); assert.equal(value.receipts[0].id, 'receipt-a');
  assert.equal(value.referenceOnly, true); assert(!JSON.stringify(value).includes('NEVER_IN_PLUGIN_OUTPUT'));
  writeJson(path.join(dir, 'settings.json'), { ...defaults(), enabled: false, apiKey: 'private' });
  assert.equal(readAdvice({ botId: 'a', adviceDirectory: dir }).receipts.length, 0);
});
test('real DSH runtime registers and dispatches the read-only plugin through host policy', { timeout: 60000 }, async t => {
  const { home, dir } = fixture(t), runtime = await import('@openbot/bot-agent-runtime');
  const catalog = [{ id: 'jev', version: '0.1.0', modulePath,
    capabilities: [{ id: 'jev.advice', title: 'JEV 辅助判断记录', tools: ['jev_advice_read'] }] }];
  const rootDir = path.join(home, 'profiles');
  await new runtime.BotProfileStore({ rootDir, pluginCatalog: catalog }).configure({ botId: 'a', plugins: [{ id: 'jev', config: { adviceDirectory: dir } }] });
  let rounds = 0, approvals = 0;
  const result = await runAgentTools({ botId: 'a', dshRuntimeRoot: rootDir, dshPluginCatalog: catalog,
    dshNodeExecutable: process.execPath, allowedTools: ['jev_advice_read'],
    messages: [{ role: 'user', content: '读取已有建议，仅作参考。' }],
    approve: async () => { approvals++; return true; },
    callModel: async request => {
      assert(!JSON.stringify(request).includes('NEVER_IN_PLUGIN_OUTPUT'));
      return ++rounds === 1 ? { tool_calls: [{ id: 'j1', type: 'function', function: { name: 'jev_advice_read', arguments: '{}' } }] }
        : { content: '只读建议已查看。' };
    } }, 'dsh');
  assert.equal(result.stop, 'done'); assert.equal(result.dsh.pluginCalls, 1); assert.equal(approvals, 1);
  assert(!JSON.stringify(result).includes('NEVER_IN_PLUGIN_OUTPUT'));
});
