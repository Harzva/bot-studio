'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  readBotStudioReport, buildProjectDraft, buildWorkflowDraft, parseTemplateId,
} = require('../src/desktop-plugin-n8n-drafts');

const report = {
  schema: 'template-v1-report-data/1',
  audit: { generatedAt: '2026-11-26 15:50' },
  rows: [
    { folder: '/Users/example/work/project', name: 'Bot Studio', rank: 1, tier: '优先导入', evidence: 'package.json' },
    { id: 'project-2', name: 'Workspaces', rank: 2, tier: '可导入', evidence: 'project.config.json' },
  ],
};

test('Bot Studio JSON and exact HTML payload give path-free projects with stable IDs', () => {
  const json = JSON.stringify(report);
  const block = `<script type="application/json" id="report-data">${json}</script>`;
  const parsed = readBotStudioReport(json);
  const html = `<!doctype html><!-- ${block} --><textarea>${block}</textarea>
    <script>throw new Error('must not run');</script>${block}`;
  assert.deepEqual(readBotStudioReport(html), parsed);
  assert.equal(parsed.generatedAt, report.audit.generatedAt);
  assert.deepEqual(Object.keys(parsed.projects[0]), ['id', 'name', 'rank', 'tier', 'evidence']);
  assert.doesNotMatch(JSON.stringify(parsed), /Users\/example/);
  const updated = structuredClone(report);
  updated.rows[0].folder = '/Users/example/work/../work/project/';
  updated.rows[0].rank = 3;
  updated.rows[1].rank = 1;
  assert.deepEqual(readBotStudioReport(JSON.stringify(updated)).projects.map(row => row.id), parsed.projects.map(row => row.id));

  assert.throws(() => readBotStudioReport(block.replace('id="report-data"', 'data-id="report-data"')), /missing/);
  assert.throws(() => readBotStudioReport(block.replace('application/json', 'text/javascript')), /missing/);
  assert.throws(() => readBotStudioReport(block + block), /multiple/);
  assert.throws(() => readBotStudioReport('{"schema":"other","rows":[]}'), /Unsupported/);
});

test('a discovery starter is manual and source values stay inert in the note', () => {
  const evidence = '={{ $env.SECRET }} [link](https://example.com) <b>bold</b>';
  const input = {
    project: { name: 'Example', rank: 3, tier: 'Maybe', evidence },
    generatedAt: '2026-11-26 15:50',
  };
  const draft = buildProjectDraft(input);
  assert.deepEqual(draft, buildProjectDraft(input));
  assert.deepEqual(Object.keys(draft), ['name', 'nodes', 'connections', 'settings']);
  assert.deepEqual(draft.nodes.map(node => node.type), ['n8n-nodes-base.manualTrigger', 'n8n-nodes-base.stickyNote']);
  assert.deepEqual(draft.nodes[0].parameters, {});
  assert.match(draft.nodes[1].parameters.content, /Evidence: =&#123;&#123;/);
  assert.doesNotMatch(draft.nodes[1].parameters.content, /\{\{|<b>|\[link\]\(/);
  assert.deepEqual(draft.connections, {});
});

test('import preserves wiring and graph parameters without carrying source instance metadata', () => {
  const workflow = {
    id: 'source-workflow', name: 'Prior workflow', active: true, pinData: { pin: true },
    versionId: 'source-version', staticData: { global: { state: true } }, executionData: {},
    settings: { timezone: 'UTC', errorWorkflow: 'source-error-workflow', callerIds: 'source-parent' },
    nodes: [{
      id: 'graph-node', name: 'Bot Studio source', type: 'n8n-nodes-base.webhook', typeVersion: 2,
      position: [0, 0], parameters: { path: 'test' }, webhookId: 'source-hook', credentials: { auth: { id: 'source-secret' } },
    }, {
      id: 'next-node', name: 'Next node', type: 'n8n-nodes-base.noOp', typeVersion: 1,
      position: [250, 0], parameters: {},
    }],
    connections: { 'Bot Studio source': { main: [[{ node: 'Next node', type: 'main', index: 0 }]] } },
  };
  const draft = buildWorkflowDraft({ name: 'Copied workflow', workflow, source: 'Imported template 123' });
  assert.deepEqual(Object.keys(draft), ['name', 'nodes', 'connections', 'settings']);
  assert.equal(draft.name, 'Copied workflow');
  assert.deepEqual(draft.connections, workflow.connections);
  assert.notEqual(draft.connections, workflow.connections);
  assert.deepEqual(draft.nodes[0].parameters, { path: 'test' });
  assert.deepEqual(draft.settings, { timezone: 'UTC' });
  assert.equal(draft.nodes[2].name, 'Bot Studio source 2');
  assert.match(draft.nodes[2].parameters.content, /Imported template 123/);
  assert.doesNotMatch(JSON.stringify(draft), /source-(workflow|version|hook|secret|parent|error-workflow)|pinData|staticData|executionData/);
  assert.equal(workflow.nodes[0].webhookId, 'source-hook');
});

test('template input only accepts positive IDs or exact official template URLs', () => {
  for (const input of [123, '123', 'https://n8n.io/workflows/123/', 'https://n8n.io/workflows/123-template-name/']) {
    assert.equal(parseTemplateId(input), 123);
  }
  for (const input of [0, -12, 12.5, Infinity, '123abc', '001', '9007199254740992',
    'http://n8n.io/workflows/123/', 'https://www.n8n.io/workflows/123/', 'https://n8n.io.evil.test/workflows/123/',
    'https://n8n.io@evil.test/workflows/123/', 'https://someone@n8n.io/workflows/123/', 'https://n8n.io:443/workflows/123/',
    'https://n8n.io/workflows/%31%32%33/', 'https://n8n.io/workflows/123/?x=1', 'https://n8n.io/workflows/123/#foo',
    'https://n8n.io/workflows/123/another-page', 'https://n8n.io/workflows/123-/']) {
    assert.throws(() => parseTemplateId(input), /positive template ID/, String(input));
  }
});
