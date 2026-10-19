'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { runDshVerticalTask } = require('../src/dsh-vertical');

const runtimeModule = process.env.OPENBOT_DSH_TEST_RUNTIME_MODULE || pathToFileURL(path.resolve(__dirname, '../../openbot-dsh/src/index.js')).href;
const runtimeUrl = path.isAbsolute(runtimeModule) ? pathToFileURL(runtimeModule) : new URL(runtimeModule);
const approvedVerdicts = [{ sourceId: 'founding-record', text: '示例品牌A成立于2018年。', status: 'contradicted' }];

async function fixture(t) {
  const runtime = await import(runtimeModule);
  const { createBrandFactcheckBlueprint } = await import(new URL('../examples/brand-factcheck.js', runtimeUrl));
  const { createBrandFactcheckJudge } = await import(new URL('../examples/brand-factcheck-quality.js', runtimeUrl));
  const cases = JSON.parse(await fs.readFile(new URL('../examples/brand-factcheck-cases.json', runtimeUrl), 'utf8'));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-brand-quality-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const blueprint = createBrandFactcheckBlueprint({ qualityGate: true });
  const rootDir = path.join(root, 'bots');
  const profile = await new runtime.BotProfileStore({ rootDir, pluginCatalog: blueprint.pluginCatalog }).configure({ botId: 'brand_quality_bot', ...blueprint.configuration });
  const judge = createBrandFactcheckJudge({ references: [blueprint.reference], approvedVerdicts });
  const options = { botId: profile.botId, dshRuntimeRoot: rootDir, dshRuntimeModule: runtimeModule, dshPluginCatalog: blueprint.pluginCatalog,
    dshVerticalJudges: [judge], approve: async () => true };
  return { runtime, profile, cases, options };
}

// These controlled responses exercise protocol and reviewed domain rules. They
// do not estimate a real supplier model's capability or infer contradiction
// from arbitrary sentence inequality.
function modelFixture(input, transform = output => output) {
  return async ({ messages, tools }) => {
    assert.deepEqual(tools.map(tool => tool.function.name), ['brand_reference_lookup']);
    const toolMessage = messages.findLast(message => message.role === 'tool');
    if (!toolMessage) return { tool_calls: [{ id: 'reviewed-reference', type: 'function', function: {
      name: 'brand_reference_lookup', arguments: JSON.stringify({ sourceId: input.claims[0].sourceId }),
    } }] };
    const outcome = JSON.parse(toolMessage.content);
    assert.equal(outcome.ok, true);
    const record = outcome.data;
    const findings = input.claims.map(claim => ({ claimId: claim.id,
      status: !record.found ? 'unresolved' : claim.text === record.text ? 'supported'
        : approvedVerdicts.find(item => item.sourceId === claim.sourceId && item.text === claim.text)?.status ?? 'unresolved',
      sourceId: claim.sourceId, evidenceQuote: record.found ? record.text : '',
    }));
    return { content: JSON.stringify(transform({ brand: input.brand, findings })) };
  };
}

test('reviewed fictional brand criteria accept golden cases and reject schema-valid wrong verdicts and omissions', { timeout: 90000 }, async t => {
  const { runtime, profile, cases, options } = await fixture(t);
  const report = await runtime.evaluateVerticalCases({ profile, cases, execute: async ({ taskId, input, allowedTools, signal }) => {
    const result = await runDshVerticalTask({ ...options, taskId, input, allowedTools, signal, callModel: modelFixture(input) });
    assert.equal(result.ok, true);
    assert.equal(result.quality.successCriteria, 'pass');
    assert.equal(result.quality.assessment.judgeId, 'brand.factcheck.rules');
    assert.ok(result.quality.assessment.criteria.every(item => item.status === 'pass'));
    assert.equal(result.dsh.pluginCalls, 1);
    return result;
  } });
  assert.equal(report.passed, 3);
  assert.equal(report.failed, 0);
  assert.ok(report.caseResults.every(item => item.qualityGateValid === true));
  assert.equal(JSON.stringify(report).includes('示例品牌A成立于'), false);

  const contradicted = cases[1];
  const wrong = await runDshVerticalTask({ ...options, taskId: contradicted.taskId, input: contradicted.input,
    callModel: modelFixture(contradicted.input, output => ({ ...output, findings: output.findings.map(item => ({ ...item, status: 'supported' })) })),
  });
  assert.equal(wrong.quality.schemaValid, true);
  assert.equal(wrong.execution.complete, true);
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, 'VERTICAL_QUALITY_FAILED');
  assert.equal(wrong.output, undefined);
  assert.equal(wrong.quality.assessment.criteria.find(item => item.id === 'uncertainty').status, 'fail');
  assert.equal(wrong.execution.toolEffectsPossible, true);

  const multiInput = { brand: cases[0].input.brand, claims: [cases[0].input.claims[0], cases[1].input.claims[0]] };
  const omitted = await runDshVerticalTask({ ...options, taskId: cases[0].taskId, input: multiInput,
    callModel: modelFixture(multiInput, output => ({ ...output, findings: output.findings.slice(0, 1) })),
  });
  assert.equal(omitted.quality.schemaValid, true);
  assert.equal(omitted.execution.complete, true);
  assert.equal(omitted.ok, false);
  assert.equal(omitted.code, 'VERTICAL_QUALITY_FAILED');
  assert.equal(omitted.output, undefined);
  assert.equal(omitted.quality.assessment.criteria.find(item => item.id === 'claim-coverage').status, 'fail');
});
