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

async function fixture(t) {
  const runtime = await import(runtimeModule);
  const { createBrandFactcheckBlueprint } = await import(new URL('../examples/brand-factcheck.js', runtimeUrl));
  const cases = JSON.parse(await fs.readFile(new URL('../examples/brand-factcheck-cases.json', runtimeUrl), 'utf8'));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-vertical-brand-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const blueprint = createBrandFactcheckBlueprint();
  const rootDir = path.join(root, 'bots');
  const profile = await new runtime.BotProfileStore({ rootDir, pluginCatalog: blueprint.pluginCatalog }).configure({ botId: 'brand_bot', ...blueprint.configuration });
  const options = { botId: profile.botId, dshRuntimeRoot: rootDir, dshRuntimeModule: runtimeModule, dshPluginCatalog: blueprint.pluginCatalog };
  return { runtime, profile, cases, options };
}

// This deterministic fixture checks the plumbing and the golden oracle. It
// does not benchmark DeepSeek or claim semantic understanding of arbitrary text.
function modelFixture(input, { wrongVerdict = false } = {}) {
  return async ({ messages, tools }) => {
    assert.deepEqual(tools.map(tool => tool.function.name), ['brand_reference_lookup']);
    const toolMessage = messages.findLast(message => message.role === 'tool');
    if (!toolMessage) return { tool_calls: [{ id: 'reference-call', type: 'function',
      function: { name: 'brand_reference_lookup', arguments: JSON.stringify({ sourceId: input.claims[0].sourceId }) } }] };
    const outcome = JSON.parse(toolMessage.content);
    assert.equal(outcome.ok, true);
    const record = outcome.data, claim = input.claims[0];
    return { content: JSON.stringify({ brand: input.brand, findings: [{
      claimId: claim.id,
      status: wrongVerdict ? 'supported' : !record.found ? 'unresolved' : claim.text === record.text ? 'supported' : 'contradicted',
      sourceId: record.sourceId, evidenceQuote: record.found ? record.text : '',
    }] }) };
  };
}

test('fictional brand golden cases exercise real DSH evidence tools and exact output oracles', { timeout: 90000 }, async t => {
  const { runtime, profile, cases, options } = await fixture(t);
  let approvals = 0, pluginCalls = 0;
  const report = await runtime.evaluateVerticalCases({ profile, cases, execute: async ({ taskId, input, allowedTools, signal }) => {
    const result = await runDshVerticalTask({ ...options, taskId, input, allowedTools, signal,
      approve: async request => { approvals++; assert.equal(request.name, 'brand_reference_lookup'); return true; },
      callModel: modelFixture(input),
    });
    assert.equal(result.ok, true);
    assert.equal(result.quality.successCriteria, 'not independently judged');
    pluginCalls += result.dsh.pluginCalls;
    return result;
  } });
  assert.equal(report.total, 3);
  assert.equal(report.passed, 3);
  assert.equal(report.failed, 0);
  assert.equal(report.executionCount, 3);
  assert.equal(approvals, 3);
  assert.equal(pluginCalls, 3);
  assert.equal(JSON.stringify(report).includes('示例品牌A成立于'), false, 'compact reports do not persist task inputs or outputs');
});

test('schema-valid but incorrect brand verdict fails the business case oracle', { timeout: 60000 }, async t => {
  const { runtime, profile, cases, options } = await fixture(t);
  let acceptedByContract = false;
  const report = await runtime.evaluateVerticalCases({ profile, cases: [cases[1]], execute: async ({ taskId, input, allowedTools, signal }) => {
    const result = await runDshVerticalTask({ ...options, taskId, input, allowedTools, signal, approve: async () => true,
      callModel: modelFixture(input, { wrongVerdict: true }),
    });
    acceptedByContract = result.ok;
    assert.equal(result.quality.schemaValid, true);
    return result;
  } });
  assert.equal(acceptedByContract, true, 'schema and tool evidence do not independently judge semantic correctness');
  assert.equal(report.passed, 0);
  assert.equal(report.failed, 1);
  assert.equal(report.caseResults[0].expectationMatched, false);
});
