'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSettingsTools } = require('../src/agent-settings-tools');
const { SETTINGS_CAPABILITIES } = require('../src/agent-settings-service');
const { describeRoute, MAX_JSON_BYTES } = require('../src/agent-settings-adapter');
const { createAgentSettingsService } = require('../src/agent-settings-service');
const { describeOwnerSettingsAction } = require('../src/agent-settings-owner-actions');
const { createToolPolicy } = require('../src/tools');
const tools = createSettingsTools({ RISK: { safe: 0, confirm: 1 }, failure: (message, code) => Object.assign(new Error(message), { code }) });
const manage = tools.find(tool => tool.name === 'settings_manage');

test('every declared settings action has exactly one unified route to the existing dependency', async () => {
  const received = [], context = Object.freeze({ marker: 'host-bound-context' });
  const deps = Object.fromEntries(['Describe', 'Read', 'Update', 'Import', 'Plugins', 'Memory', 'Shared', 'Files', 'Action'].map(name =>
    ['settings' + name, async (args, ctx) => { received.push({ name, args, ctx }); return { items: [] }; }]));
  for (const cap of SETTINGS_CAPABILITIES) {
    await manage.run({ actionId: cap.id, json: '{"fixture":"unchanged"}' }, deps, context);
    const got = received.at(-1);
    assert.equal(got.ctx, context);
    if (cap.adapter === 'ownerAction') {
      assert.deepEqual(got, { name: 'Action', args: { actionId: cap.id, args: { fixture: 'unchanged' } }, ctx: context });
    } else {
      const [group, action] = cap.id.split('.');
      const schema = describeRoute(cap.id, tools);
      if (['class', 'instance', 'workspace', 'preferences'].includes(group)) {
        assert.equal(got.name.toLowerCase(), action); assert.equal(got.args.target, group);
        assert.equal(schema.properties.target, undefined);
      } else {
        assert.equal(got.name.toLowerCase(), group === 'instance-files' ? 'files' : group);
        assert.equal(got.args.action, action); assert.equal(schema.properties.action, undefined);
      }
    }
  }
  assert.equal(received.length, SETTINGS_CAPABILITIES.length);
  const out = await manage.run({ actionId: 'settings.describe' }, deps, context);
  assert.equal(out.entrypoint.tool, 'settings_manage'); assert.equal(received.at(-1).args.limit, 5);
});

test('unified envelope rejects prototype injection, ambiguous routes, invalid JSON and oversize input before calling a dependency', async () => {
  const deps = new Proxy({}, { get() { assert.fail('invalid request reached a dependency'); } });
  for (const input of [null, {}, { actionId: 'settings_manage' }, { actionId: 'appearance:set' },
    { actionId: 'class.read', actor: 'primary' }, { actionId: 'class.read', json: '{"target":"preferences"}' },
    { actionId: 'plugins.list', json: '{"action":"install"}' }, { actionId: 'class.read', json: 'null' },
    { actionId: 'class.read', json: '[]' }, { actionId: 'class.read', json: 'invalid' },
    { actionId: 'class.read', json: '{"__proto__":{"role":"primary"}}' },
    { actionId: 'class.read', json: JSON.stringify({ a: '中'.repeat(MAX_JSON_BYTES / 2) }) },
    { actionId: 'class.read', json: { botId: 'brain' } },
    { actionId: 'class.read', get json() { assert.fail('accessor executed'); } }]) {
    await assert.rejects(manage.run(input, deps, {}, tools), { code: 'SETTINGS_INVALID' });
  }
});

test('exact discovery supplies argument schemas for direct routes and preserves unsupported status', async () => {
  const original = { items: [{ id: 'class.update', status: 'allowed' }, { id: 'state.reset', status: 'unsupported', reason: 'not connected' }] };
  const out = await manage.run({ actionId: 'settings.describe', json: '{"actionId":"class.update"}' }, { settingsDescribe: async () => original });
  assert(out.items[0].argsSchema.required.includes('expectedRevision'));
  assert.equal(out.items[0].argsSchema.properties.target, undefined);
  assert.equal(out.items[1].status, 'unsupported'); assert.equal(out.items[1].reason, 'not connected');
  assert.equal(original.items[0].argsSchema, undefined, 'adapter never mutates host results');
});

test('every discoverable schema reaches the model intact, including credential definitions and nested enums', async () => {
  const ownerAction = Object.assign(() => {}, { supports: () => true, describe: describeOwnerSettingsAction });
  const service = createAgentSettingsService({ getState: () => ({ primaryBotId: 'brain', bots: [{ id: 'brain' }] }), ownerAction, approve: async () => true });
  const deps = service.depsFor({ botId: 'brain', spaceId: null });
  for (const cap of SETTINGS_CAPABILITIES) {
    const policy = createToolPolicy({ allowedTools: ['settings_manage'], deps, callModel: async () => '' });
    const [call] = policy.acceptReply({ tool_calls: [{ id: cap.id, type: 'function', function: { name: 'settings_manage',
      arguments: JSON.stringify({ actionId: 'settings.describe', json: JSON.stringify({ actionId: cap.id }) }) } }] });
    const result = await policy.executeCall(call), feedback = JSON.parse(result.content);
    assert.equal(feedback.ok, true, cap.id);
    assert.deepEqual(feedback.data.items[0].argsSchema, describeRoute(cap.id, tools), cap.id);
  }
});

test('oversized unified results stay valid JSON and retain the committed-write warning', async () => {
  const policy = createToolPolicy({ allowedTools: ['settings_manage'], callModel: async () => '', deps: {
    settingsAction: async () => ({ committed: true, readbackAction: 'appearance.read', readback: 'x'.repeat(20000) }) } });
  const [call] = policy.acceptReply({ tool_calls: [{ id: 'large', type: 'function', function: { name: 'settings_manage', arguments: '{"actionId":"appearance.theme","json":"{\\"theme\\":\\"dark\\"}"}' } }] });
  const result = JSON.parse((await policy.executeCall(call)).content);
  assert.equal(result.data.committed, true); assert.equal(result.data.readbackRequired, true);
  assert.equal(result.data.resultTruncated, true); assert.equal(result.data.readbackAction, 'appearance.read');
});
