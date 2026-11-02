'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { runDshVerticalTask } = require('../src/dsh-vertical');

const runtimeModule = process.env.OPENBOT_DSH_TEST_RUNTIME_MODULE || pathToFileURL(path.resolve(__dirname, '../../openbot-dsh/src/index.js')).href;
const timeout = 60000;
const validOutput = { verdict: 'supported', evidence: 'Controlled approved reference.' };
const criteria = status => ({ criteria: [{ id: 'matching-verdict', status }, { id: 'approved-evidence', status }] });
const schema = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

function contract(version, { legacy = false, maxSteps = 4 } = {}) {
  return { id: 'quality.specialist', title: 'Controlled quality specialist', domain: 'Fictional reference checking',
    purpose: 'Test host-reviewed task quality without claiming model expertise.', tasks: [{
      id: 'quality.check', title: 'Check a supplied fictional reference', taskType: 'quality-check',
      instructions: 'Read the approved reference and return a structured verdict.',
      inputSchema: schema({ claim: { type: 'string' } }),
      outputSchema: schema({ verdict: { type: 'string', enum: ['supported', 'contradicted'] }, evidence: { type: 'string' } }),
      capabilityIds: ['quality.reference'], requiredTools: ['quality_lookup'],
      successCriteria: [{ id: 'matching-verdict', description: 'The verdict matches the host-reviewed claim.' },
        { id: 'approved-evidence', description: 'The quote is an approved reference.' }],
      limits: { maxSteps, maxErrors: 2 }, ...(legacy ? {} : { qualityGate: { id: 'quality.rules', version } }),
    }] };
}

async function fixture(t, config = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-quality-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const modulePath = path.join(root, 'quality-plugin.mjs');
  await fs.writeFile(modulePath, `import { writeFileSync } from 'node:fs'; import { appendFile } from 'node:fs/promises';
export const name='quality-fixture';export const inject=['tools'];
export function apply(ctx,config){writeFileSync(config.bootFile,'booted');ctx.effect(()=>ctx.tools.register({name:'quality_lookup',description:'Read a controlled fictional reference.',parameters:{type:'object',properties:{claim:{type:'string'}},required:['claim'],additionalProperties:false},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},async execute(args){await appendFile(config.logFile,JSON.stringify(args)+'\\n');return 'Controlled approved reference.';}}));}\n`);
  const catalog = [{ id: 'quality.reference', version: '1.0.0', modulePath, capabilities: [
    { id: 'quality.reference', title: 'Approved reference', tools: ['quality_lookup'], taskTypes: ['quality-check'] },
  ] }];
  const runtime = await import(runtimeModule);
  const options = { botId: 'bot_a', dshRuntimeModule: runtimeModule, dshRuntimeRoot: path.join(root, 'profiles'),
    dshPluginCatalog: catalog, taskId: 'quality.check', input: { claim: 'Controlled approved claim.' } };
  const store = new runtime.BotProfileStore({ rootDir: options.dshRuntimeRoot, pluginCatalog: catalog });
  const files = {};
  for (const [botId, version] of [['bot_a', '1.0.0'], ['bot_b', '2.0.0']]) {
    files[botId] = { bootFile: path.join(root, botId + '.boot'), logFile: path.join(root, botId + '.log') };
    await store.configure({ botId, plugins: [{ id: 'quality.reference', config: { ...files[botId], token: 'PRIVATE_PLUGIN_TOKEN' } }],
      specialization: contract(version, config) });
  }
  return { runtime, options, files, store };
}

async function noFile(file) { await assert.rejects(fs.access(file), { code: 'ENOENT' }); }
function judges(assess, version = '1.0.0') { return [{ id: 'quality.rules', version, assess }]; }
function model(final = JSON.stringify(validOutput), observe = () => {}) {
  let rounds = 0;
  return async request => {
    observe(request);
    if (++rounds === 1) return { tool_calls: [{ id: 'controlled-quality-call', type: 'function',
      function: { name: 'quality_lookup', arguments: '{"claim":"Controlled approved claim."}' } }] };
    return { content: final };
  };
}

test('configured quality judges bind each BOT and task version without entering model or plugin data', { timeout }, async t => {
  const f = await fixture(t);
  let approvals = 0;
  const invoked = [];
  const registry = ['1.0.0', '2.0.0'].map(version => ({ id: 'quality.rules', version, assess: async args => {
    // PRIVATE_JUDGE_CALLBACK is only in host code, never in a prompt.
    assert.deepEqual(Object.keys(args).sort(), ['input', 'output', 'signal', 'task']);
    assert.ok(Object.isFrozen(args.input)); assert.ok(Object.isFrozen(args.output)); assert.ok(Object.isFrozen(args.task));
    assert.deepEqual(args.output, validOutput); invoked.push(version);
    return criteria('pass');
  } }));
  for (const [botId, version] of [['bot_a', '1.0.0'], ['bot_b', '2.0.0']]) {
    const profile = await f.store.get(botId);
    const prepared = f.runtime.prepareVerticalTask({ profile, taskId: f.options.taskId, input: f.options.input });
    const result = await runDshVerticalTask({ ...f.options, botId, dshVerticalJudges: registry,
      approve: async request => { assert.equal(request.name, 'quality_lookup'); approvals++; return true; },
      callModel: model(undefined, request => {
        const payload = JSON.stringify(request);
        assert.equal(payload.includes('PRIVATE_JUDGE_CALLBACK'), false);
        assert.equal(payload.includes('PRIVATE_PLUGIN_TOKEN'), false);
        assert.deepEqual(request.tools.map(tool => tool.function.name), ['quality_lookup']);
      }),
    });
    assert.equal(result.ok, true); assert.deepEqual(result.output, validOutput);
    assert.equal(result.quality.schemaValid, true); assert.equal(result.quality.successCriteria, 'pass');
    const assessment = result.quality.assessment;
    for (const key of ['botId', 'profileRevision', 'taskId', 'taskRevision']) assert.equal(assessment[key], prepared[key]);
    assert.equal(assessment.harnessPlanRevision, prepared.harnessPlan.revision);
    assert.equal(assessment.judgeId, 'quality.rules'); assert.equal(assessment.judgeVersion, version);
    assert.equal(assessment.status, 'pass'); assert.ok(Object.isFrozen(assessment));
    assert.equal(result.execution.toolEffectsPossible, true);
    assert.equal((await f.store.get(botId)).revision, profile.revision);
  }
  assert.deepEqual(invoked, ['1.0.0', '2.0.0']); assert.equal(approvals, 2);
});

test('a missing or wrong judge version rejects configured tasks before plugin and model startup', { timeout }, async t => {
  const f = await fixture(t);
  let models = 0, approvals = 0;
  for (const registry of [undefined, [], judges(async () => criteria('pass'), '9.0.0'), [{ id: 'other.rules', version: '1.0.0', assess: async () => criteria('pass') }]]) {
    await assert.rejects(runDshVerticalTask({ ...f.options, dshVerticalJudges: registry,
      approve: async () => { approvals++; return true; }, callModel: async () => { models++; return { content: '{}' }; } }),
    { code: 'VERTICAL_JUDGE_REQUIRED' });
  }
  assert.equal(models, 0); assert.equal(approvals, 0);
  await noFile(f.files.bot_a.bootFile); await noFile(f.files.bot_a.logFile);
});

test('schema-valid business failures and unknown judgements fail closed after actual approved tools', { timeout }, async t => {
  const f = await fixture(t);
  for (const status of ['fail', 'unknown']) {
    const rejected = { ...validOutput, verdict: 'contradicted', evidence: 'PRIVATE_REJECTED_QUALITY_OUTPUT' };
    let checked = 0;
    const result = await runDshVerticalTask({ ...f.options, dshVerticalJudges: judges(async ({ output }) => {
      checked++; assert.equal(output.evidence, rejected.evidence); return criteria(status);
    }), approve: async () => true, callModel: model(JSON.stringify(rejected)) });
    assert.equal(checked, 1); assert.equal(result.ok, false); assert.equal(result.output, undefined);
    assert.equal(result.quality.schemaValid, true); assert.equal(result.quality.successCriteria, status);
    assert.equal(result.code, status === 'fail' ? 'VERTICAL_QUALITY_FAILED' : 'VERTICAL_QUALITY_UNVERIFIED');
    assert.equal(result.execution.complete, true); assert.equal(result.execution.toolEffectsPossible, true);
    assert.equal(result.dsh.pluginCalls, 1); assert.equal(result.calls[0].ok, true);
    assert.equal(JSON.stringify(result).includes('PRIVATE_REJECTED_QUALITY_OUTPUT'), false);
  }
});

test('judge exceptions and malformed criteria return payload-free unknown results', { timeout }, async t => {
  const f = await fixture(t);
  const variants = [
    { assess: async () => { throw new Error('PRIVATE_JUDGE_EXCEPTION'); }, code: 'VERTICAL_JUDGE_ERROR' },
    { assess: async () => ({ criteria: [{ id: 'matching-verdict', status: 'pass' }], debug: 'PRIVATE_JUDGE_RESPONSE' }), code: 'VERTICAL_JUDGE_INVALID' },
  ];
  for (const variant of variants) {
    const result = await runDshVerticalTask({ ...f.options, dshVerticalJudges: judges(variant.assess), approve: async () => true, callModel: model() });
    assert.equal(result.ok, false); assert.equal(result.code, 'VERTICAL_QUALITY_UNVERIFIED'); assert.equal(result.output, undefined);
    assert.equal(result.quality.successCriteria, 'unknown'); assert.equal(result.quality.assessment.code, variant.code);
    assert.equal(JSON.stringify(result).includes('PRIVATE_JUDGE_EXCEPTION'), false);
    assert.equal(JSON.stringify(result).includes('PRIVATE_JUDGE_RESPONSE'), false);
  }
});

test('failed execution, refused approval and invalid output never invoke a quality judge', { timeout }, async t => {
  const f = await fixture(t);
  let checked = 0;
  const registry = judges(async () => { checked++; return criteria('pass'); });
  const skipped = await runDshVerticalTask({ ...f.options, dshVerticalJudges: registry, callModel: async () => ({ content: JSON.stringify(validOutput) }) });
  assert.equal(skipped.code, 'VERTICAL_TASK_INCOMPLETE'); assert.equal(skipped.quality.schemaValid, true);
  const denied = await runDshVerticalTask({ ...f.options, dshVerticalJudges: registry, approve: async () => false, callModel: model() });
  assert.equal(denied.code, 'VERTICAL_TASK_INCOMPLETE'); assert.equal(denied.execution.toolEffectsPossible, false);
  const malformed = await runDshVerticalTask({ ...f.options, dshVerticalJudges: registry, approve: async () => true, callModel: model('{"verdict":"unsupported"}') });
  assert.equal(malformed.code, 'VERTICAL_OUTPUT_INVALID'); assert.equal(malformed.execution.toolEffectsPossible, true);
  assert.equal(checked, 0);
  for (const result of [skipped, denied, malformed]) assert.equal(result.quality.assessment, undefined);
});

test('legacy tasks keep their old success shape and ignore unrelated judge registries', { timeout }, async t => {
  const f = await fixture(t, { legacy: true });
  let checked = 0;
  const result = await runDshVerticalTask({ ...f.options, dshVerticalJudges: judges(async () => { checked++; return criteria('fail'); }),
    approve: async () => true, callModel: model() });
  assert.equal(result.ok, true); assert.deepEqual(result.output, validOutput); assert.equal(checked, 0);
  assert.deepEqual(result.quality, { schemaValid: true, successCriteria: 'not independently judged' });
});

test('cancellation during host quality assessment propagates and does not rerun applied tools', { timeout }, async t => {
  const f = await fixture(t), controller = new AbortController();
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  let checked = 0;
  const running = runDshVerticalTask({ ...f.options, signal: controller.signal,
    dshVerticalJudges: judges(async ({ signal }) => {
      checked++; entered();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return criteria('pass');
    }), approve: async () => true, callModel: model() });
  await Promise.race([ready, running]); controller.abort();
  await assert.rejects(running, error => error.code === 'ABORTED' && error.toolEffectsPossible === true
    && error.actionApplied === false && error.provenance.botId === 'bot_a');
  assert.equal(checked, 1);
  assert.equal((await fs.readFile(f.files.bot_a.logFile, 'utf8')).trim().split('\n').length, 1);
  await noFile(path.join(f.options.dshRuntimeRoot, 'bot_a', 'run.lock'));
});

test('a judge-originated cancellation keeps completed tool evidence and hides callback messages', { timeout }, async t => {
  const f = await fixture(t);
  await assert.rejects(runDshVerticalTask({ ...f.options,
    dshVerticalJudges: judges(async () => { throw Object.assign(new Error('PRIVATE_JUDGE_ABORT_PAYLOAD'), { name: 'AbortError' }); }),
    approve: async () => true, callModel: model(),
  }), error => error.code === 'ABORTED' && error.toolEffectsPossible === true
    && error.provenance.botId === 'bot_a' && !error.message.includes('PRIVATE_JUDGE_ABORT_PAYLOAD'));
  assert.equal((await fs.readFile(f.files.bot_a.logFile, 'utf8')).trim().split('\n').length, 1);
});
