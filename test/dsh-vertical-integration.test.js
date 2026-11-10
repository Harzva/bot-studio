'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { inspectDshSpecialization, runDshVerticalTask } = require('../src/dsh-vertical');
const { resolveDshRuntimeModule } = require('../src/dsh-module');

const siblingRuntime = path.resolve(__dirname, '../../openbot-dsh/src/index.js');
const runtimeModule = process.env.OPENBOT_DSH_TEST_RUNTIME_MODULE
  || (require('node:fs').existsSync(siblingRuntime) ? pathToFileURL(siblingRuntime).href : resolveDshRuntimeModule('@openbot/bot-agent-runtime'));
const timeout = 60000;
const validOutput = { verdict: 'supported', source: 'reference:claim' };
const tool = (name, args = { claim: 'claim' }) => ({ id: 'controlled-call', type: 'function', function: { name, arguments: JSON.stringify(args) } });
const objectSchema = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

function specialization({ requiredTool = 'reference_lookup', maxSteps = 6 } = {}) {
  return { id: 'facts.specialist', title: 'Controlled fact specialist', domain: 'Fictional reference research',
    purpose: 'Evaluate a supplied claim using the approved fictional reference tool.', tasks: [
      { id: 'fact.check', title: 'Check a fictional claim', taskType: 'fact-check', instructions: 'Read the reference before selecting a verdict. Use unresolved if evidence is absent.',
        inputSchema: objectSchema({ claim: { type: 'string', minLength: 1 } }),
        outputSchema: objectSchema({ verdict: { type: 'string', enum: ['supported', 'unresolved'] }, source: { type: 'string' } }),
        capabilityIds: ['facts.research'], requiredTools: [requiredTool], limits: { maxSteps, maxErrors: 2 },
        successCriteria: [{ id: 'evidence', description: 'The verdict agrees with the actual reference result.' }] },
      { id: 'copy.review', title: 'Review a short passage', taskType: 'review', instructions: 'Return a structured review decision.',
        inputSchema: objectSchema({ text: { type: 'string' } }), outputSchema: objectSchema({ approved: { type: 'boolean' } }),
        capabilityIds: [], requiredTools: [], successCriteria: [{ id: 'decision', description: 'The decision addresses the supplied passage.' }] },
    ] };
}

async function fixture(t, configuration = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-vertical-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const modulePath = path.join(root, 'fictional-reference-plugin.mjs');
  await fs.writeFile(modulePath, `import { appendFile, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs'; import { setTimeout as wait } from 'node:timers/promises';
export const name='vertical-fixture';export const inject=['tools'];
export function apply(ctx,config){writeFileSync(config.bootFile,'booted');for(const name of ['reference_lookup','slow_lookup','failing_lookup'])ctx.effect(()=>ctx.tools.register({name,description:'Controlled fictional reference lookup.',parameters:{type:'object',properties:{claim:{type:'string'}},required:['claim'],additionalProperties:false},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},async execute(args,exec){if(name==='slow_lookup'){await writeFile(config.enteredFile,'entered');await wait(1200,undefined,{signal:exec.signal});}await appendFile(config.logFile,JSON.stringify({name,botId:config.botId,claim:args.claim})+'\\n');if(name==='failing_lookup')throw new Error('Controlled failure after a plugin effect.');return 'reference:'+args.claim;}}));}\n`);
  const catalog = [{ id: 'facts', version: '1.0.0', modulePath, capabilities: [
    { id: 'facts.research', title: 'Fictional reference lookup', tools: ['reference_lookup', 'slow_lookup', 'failing_lookup'], taskTypes: ['fact-check'] },
  ] }];
  const runtime = await import(runtimeModule);
  const options = { botId: 'bot_a', dshRuntimeModule: runtimeModule, dshRuntimeRoot: path.join(root, 'profiles'), dshPluginCatalog: catalog,
    taskId: 'fact.check', input: { claim: 'claim' } };
  const store = new runtime.BotProfileStore({ rootDir: options.dshRuntimeRoot, pluginCatalog: catalog });
  const configs = {};
  for (const botId of ['bot_a', 'bot_b']) {
    configs[botId] = { botId, logFile: path.join(root, botId + '.log'), bootFile: path.join(root, botId + '.boot'),
      enteredFile: path.join(root, botId + '.entered'), token: 'PRIVATE_VERTICAL_CONFIG_TOKEN' };
    const contract = botId === 'bot_a' ? specialization(configuration) : {
      id: 'copy.specialist', title: 'Independent copy reviewer', domain: 'Copy review', purpose: 'Review supplied text.',
      tasks: [{ ...specialization().tasks[1], id: 'fact.check' }],
    };
    await store.configure({ botId, plugins: [{ id: 'facts', config: configs[botId] }], specialization: contract });
  }
  return { root, runtime, options, store, configs, modulePath, catalog };
}

async function noFile(file) { await assert.rejects(fs.access(file), { code: 'ENOENT' }); }

function modelWithTool(name = 'reference_lookup', final = JSON.stringify(validOutput), inspect = () => {}) {
  let rounds = 0;
  return async request => {
    inspect(request, ++rounds);
    if (rounds === 1) return { tool_calls: [tool(name)] };
    return { content: typeof final === 'function' ? final(request) : final };
  };
}

test('specializations are public, read-only and independent for each BOT', { timeout }, async t => {
  const f = await fixture(t);
  const a = await inspectDshSpecialization(f.options), b = await inspectDshSpecialization({ ...f.options, botId: 'bot_b' });
  assert.equal(a.id, 'facts.specialist');
  assert.equal(b.id, 'copy.specialist');
  assert.notDeepEqual(a.tasks[0].outputSchema, b.tasks[0].outputSchema);
  assert.notEqual(a.profileRevision, b.profileRevision);
  assert.ok(Object.isFrozen(a.tasks[0]));
  const publicData = JSON.stringify({ a, b });
  for (const privateValue of [f.modulePath, f.options.dshRuntimeRoot, 'PRIVATE_VERTICAL_CONFIG_TOKEN']) assert.equal(publicData.includes(privateValue), false);
  for (const config of Object.values(f.configs)) await noFile(config.bootFile);
  const result = await runDshVerticalTask({ ...f.options, botId: 'bot_b', input: { text: 'Controlled passage' },
    callModel: async ({ tools }) => { assert.deepEqual(tools, []); return { content: '{"approved":true}' }; } });
  assert.equal(result.ok, true);
  assert.deepEqual(result.output, { approved: true });
  assert.equal(result.provenance.botId, 'bot_b');
  assert.equal(result.quality.successCriteria, 'not independently judged');
  await noFile(f.configs.bot_a.bootFile);
});

test('invalid input, unknown tasks and absent BOTs fail before plugin or model startup', { timeout }, async t => {
  const f = await fixture(t);
  let models = 0, approvals = 0;
  const options = { ...f.options, callModel: async () => { models++; return { content: '{}' }; }, approve: async () => { approvals++; return true; } };
  for (const input of [undefined, { claim: 42 }, { claim: '' }, { claim: 'claim', ignored: true }, { claim: () => {} }]) {
    await assert.rejects(runDshVerticalTask({ ...options, input }), error => error.code === 'VERTICAL_INPUT_INVALID' && !JSON.stringify(error.errors).includes('ignored'));
  }
  await assert.rejects(runDshVerticalTask({ ...options, taskId: 'undeclared.task' }), { code: 'VERTICAL_TASK_NOT_FOUND' });
  await assert.rejects(runDshVerticalTask({ ...options, botId: 'missing_bot' }), { code: 'PROFILE_NOT_FOUND' });
  assert.equal(models, 0); assert.equal(approvals, 0);
  await noFile(f.configs.bot_a.bootFile);
  await noFile(path.join(f.options.dshRuntimeRoot, 'missing_bot'));
});

test('approved real DSH tasks bind contracts and schema-valid output without claiming semantic quality', { timeout }, async t => {
  const f = await fixture(t), profile = await f.store.get('bot_a');
  const prepared = f.runtime.prepareVerticalTask({ profile, taskId: f.options.taskId, input: f.options.input });
  let approvals = 0;
  const result = await runDshVerticalTask({ ...f.options, allowedTools: ['files_write', 'reference_lookup', 'slow_lookup', 'failing_lookup'],
    dshTaskType: 'caller-cannot-override', dshCapabilityIds: [],
    messages: [{ role: 'user', content: 'Caller content must not replace the contract input.' }],
    approve: async request => { approvals++; assert.equal(request.name, 'reference_lookup'); return true; },
    callModel: modelWithTool('reference_lookup', request => {
      const receipt = JSON.parse(request.messages.find(message => message.role === 'tool').content);
      assert.equal(receipt.ok, true);
      return JSON.stringify({ verdict: 'supported', source: receipt.data });
    }, ({ tools, messages }) => {
      assert.deepEqual(tools.map(item => item.function.name).sort(), ['failing_lookup', 'reference_lookup', 'slow_lookup']);
      const prompt = messages.filter(item => item.role === 'system').map(item => item.content).join('\n');
      assert.match(prompt, /Fictional reference research/); assert.match(prompt, /outputSchema/); assert.match(prompt, /successCriteria/);
      assert.equal(JSON.stringify(messages).includes('Caller content must not replace'), false);
      assert.equal(JSON.stringify(messages).includes('PRIVATE_VERTICAL_CONFIG_TOKEN'), false);
      assert.equal(JSON.stringify(messages).includes(f.modulePath), false);
    }) });
  assert.equal(result.ok, true);
  assert.deepEqual(result.output, validOutput);
  assert.equal(result.stop, 'done'); assert.equal(approvals, 1);
  assert.deepEqual(result.calls.map(call => [call.name, call.ok]), [['reference_lookup', true]]);
  for (const key of ['botId', 'profileRevision', 'taskId', 'taskRevision']) assert.equal(result.provenance[key], prepared[key]);
  assert.equal(result.provenance.harnessPlanRevision, prepared.harnessPlan.revision);
  assert.deepEqual(result.quality, { schemaValid: true, successCriteria: 'not independently judged' });
  assert.equal(result.execution.complete, true); assert.equal(result.execution.toolEffectsPossible, true);
  assert.equal(result.messages, undefined);
  assert.equal((await f.store.get('bot_a')).revision, profile.revision);
  assert.deepEqual(JSON.parse((await fs.readFile(f.configs.bot_a.logFile, 'utf8')).trim()), { botId: 'bot_a', name: 'reference_lookup', claim: 'claim' });
  await noFile(f.configs.bot_b.logFile);
});

test('free text, fenced JSON and schema-invalid final output never become successful task results', { timeout }, async t => {
  const f = await fixture(t);
  for (const content of ['Looks good.', '```json\n{"approved":true}\n```', '{"approved":"yes"}', '{"approved":true,"extra":"sensitive rejected output"}']) {
    const result = await runDshVerticalTask({ ...f.options, taskId: 'copy.review', input: { text: 'Controlled passage' }, callModel: async () => ({ content }) });
    assert.equal(result.ok, false); assert.equal(result.code, 'VERTICAL_OUTPUT_INVALID');
    assert.equal(result.quality.schemaValid, false); assert.equal(result.execution.complete, true);
    assert.equal(result.output, undefined);
    assert.ok(result.validationErrors.length);
    assert.equal(JSON.stringify(result).includes('sensitive rejected output'), false);
  }
  const effected = await runDshVerticalTask({ ...f.options, approve: async () => true, callModel: modelWithTool('reference_lookup', 'Not JSON after an approved tool effect.') });
  assert.equal(effected.code, 'VERTICAL_OUTPUT_INVALID'); assert.equal(effected.calls[0].ok, true);
  assert.equal(effected.execution.toolEffectsPossible, true); assert.equal(effected.dsh.pluginCalls, 1);
  assert.equal((await fs.readFile(f.configs.bot_a.logFile, 'utf8')).trim().split('\n').length, 1);
});

test('required task tools fail closed under host restrictions and must actually complete with approval', { timeout }, async t => {
  const f = await fixture(t);
  let models = 0;
  for (const allowedTools of [[], ['files_write'], ['slow_lookup']]) {
    await assert.rejects(runDshVerticalTask({ ...f.options, allowedTools, callModel: async () => { models++; return { content: JSON.stringify(validOutput) }; } }), { code: 'VERTICAL_TASK_SCOPE_UNAVAILABLE' });
  }
  assert.equal(models, 0); await noFile(f.configs.bot_a.bootFile);
  const skipped = await runDshVerticalTask({ ...f.options, callModel: async () => ({ content: JSON.stringify(validOutput) }) });
  assert.equal(skipped.code, 'VERTICAL_TASK_INCOMPLETE'); assert.equal(skipped.quality.schemaValid, true);
  assert.deepEqual(skipped.execution.missingRequiredTools, ['reference_lookup']);
  const denied = await runDshVerticalTask({ ...f.options, approve: async () => false, callModel: modelWithTool() });
  assert.equal(denied.code, 'VERTICAL_TASK_INCOMPLETE'); assert.equal(denied.quality.schemaValid, true);
  assert.equal(denied.calls[0].code, 'DENIED'); assert.equal(denied.dsh.pluginCalls, 0);
  assert.equal(denied.execution.toolEffectsPossible, false); await noFile(f.configs.bot_a.logFile);
});

test('task ceilings narrow caller budgets and an exhausted task cannot claim completion', { timeout }, async t => {
  const f = await fixture(t, { maxSteps: 1 });
  let models = 0, approvals = 0;
  const result = await runDshVerticalTask({ ...f.options, maxSteps: 32, approve: async () => { approvals++; return true; },
    callModel: async () => { models++; return { tool_calls: [tool('reference_lookup')] }; } });
  assert.equal(result.ok, false); assert.equal(result.code, 'VERTICAL_TASK_INCOMPLETE');
  assert.equal(result.stop, 'max-steps'); assert.equal(models, 1); assert.equal(approvals, 1);
  assert.equal(result.calls[0].ok, true); assert.equal(result.execution.toolEffectsPossible, true);
  assert.equal(result.quality.successCriteria, 'not independently judged');
});

test('a failed plugin may have applied effects and its valid JSON cannot erase failure evidence', { timeout }, async t => {
  const f = await fixture(t, { requiredTool: 'failing_lookup' });
  const result = await runDshVerticalTask({ ...f.options, approve: async () => true, callModel: modelWithTool('failing_lookup') });
  assert.equal(result.ok, false); assert.equal(result.code, 'VERTICAL_TASK_INCOMPLETE');
  assert.equal(result.quality.schemaValid, true); assert.equal(result.calls[0].ok, false);
  assert.equal(result.calls[0].code, 'DSH_PLUGIN_ERROR'); assert.equal(result.dsh.pluginCalls, 1);
  assert.equal(result.execution.toolEffectsPossible, true); assert.equal(result.actionApplied, false);
  assert.equal(JSON.parse((await fs.readFile(f.configs.bot_a.logFile, 'utf8')).trim()).name, 'failing_lookup');
});

test('profile changes at the second read or inside the runner are rejected before boot or model calls', { timeout }, async t => {
  for (const mutateBeforeRead of [true, false]) {
    const f = await fixture(t);
    const runtimeUrl = path.isAbsolute(runtimeModule) ? pathToFileURL(runtimeModule).href : runtimeModule;
    const stub = 'data:text/javascript,' + encodeURIComponent(`export * from ${JSON.stringify(runtimeUrl)};import * as runtime from ${JSON.stringify(runtimeUrl)};
let reads=0;export class BotProfileStore extends runtime.BotProfileStore{async get(botId){const profile=await super.get(botId);if(++reads===2){const specialization=structuredClone(profile.specialization);specialization.tasks[0].instructions='Changed while preparing this task.';await this.configure({botId,plugins:profile.configuration.plugins,capabilityIds:profile.configuration.capabilityIds,specialization});${mutateBeforeRead ? 'return super.get(botId);' : ''}}return profile;}}`);
    let models = 0, approvals = 0;
    await assert.rejects(runDshVerticalTask({ ...f.options, dshRuntimeModule: stub,
      callModel: async () => { models++; return { content: JSON.stringify(validOutput) }; }, approve: async () => { approvals++; return true; } }),
    { code: mutateBeforeRead ? 'DSH_WORKBENCH_STALE' : 'PROFILE_CHANGED' });
    assert.equal(models, 0); assert.equal(approvals, 0); await noFile(f.configs.bot_a.bootFile);
  }
});

test('cancellation stops an approved vertical task before its delayed effect and releases the runner lock', { timeout }, async t => {
  const f = await fixture(t, { requiredTool: 'slow_lookup' }), controller = new AbortController();
  const running = runDshVerticalTask({ ...f.options, signal: controller.signal, approve: async () => true, callModel: modelWithTool('slow_lookup') });
  const entered = (async () => {
    for (let index = 0; index < 250; index++) {
      try { await fs.access(f.configs.bot_a.enteredFile); return; } catch (error) { if (error.code !== 'ENOENT') throw error; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Vertical plugin never entered controlled task.');
  })();
  await Promise.race([entered, running]); controller.abort();
  await assert.rejects(running, { code: 'ABORTED' });
  await new Promise(resolve => setTimeout(resolve, 1300));
  await noFile(f.configs.bot_a.logFile);
  await noFile(path.join(f.options.dshRuntimeRoot, 'bot_a', 'run.lock'));
});
