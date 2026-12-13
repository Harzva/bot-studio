'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createPageReviewerHost, reviewCommentIds, formatPageReviewAdoption } = require('../src/bot-page-review-host');

function fixture() {
  const bots = [
    { id: 'owner', name: 'Owner', avatar: 'orbit' },
    { id: 'other', name: 'Reviewer', avatar: 'cloud', createdAt: 10 },
    { id: 'peer', name: 'Reviewer', avatar: 'orbit', createdAt: 20 },
    { id: 'cli', name: 'CLI', agent: { id: 'cli' } },
    { id: 'remote', name: 'Remote', executionLocation: 'node' },
  ];
  const api = { apiKey: 'fixture-private-key', model: 'specific-model', baseUrl: 'http://127.0.0.1:7000', providerId: 'fixture' };
  const binding = { executorId: 'legacy', model: 'specific-model', transport: null, generation: 0 };
  let reply = { text: '[]', finishReason: 'stop', tool_calls: [] };
  const calls = [];
  const host = createPageReviewerHost({ getBots: () => bots, assertOwner: id => assert.equal(id, 'owner'),
    getBinding: () => binding, getApi: () => api, hasWorkspaceBinding: () => false,
    chatOnce: options => { calls.push(options); return reply; } });
  return { api, binding, bots, calls, host, replaceReply: value => { reply = value; } };
}

test('same-name reviewers have scoped, distinguishable public identities without model credentials', () => {
  const { host } = fixture();
  const list = host.listReviewers('owner');
  assert.deepEqual(list.map(row => row.id), ['other', 'peer', 'cli']);
  assert.equal(list[0].name, list[1].name);
  assert.notEqual(list[0].disambiguator, list[1].disambiguator);
  assert.deepEqual(list.slice(0, 2).map(row => row.avatar), ['cloud', 'orbit']);
  assert.deepEqual(list.map(row => row.eligible), [true, true, false]);
  assert.doesNotMatch(JSON.stringify(list), /fixture-private-key|apiKey|baseUrl/);
});

test('self, missing, CLI, remote and mismatched-model targets are rejected before sending', () => {
  const { host, calls, api } = fixture();
  for (const id of ['owner', 'missing', 'cli', 'remote']) assert.throws(() => host.getReviewer('owner', id), /请选择|暂不支持/);
  api.model = 'auto';
  assert.throws(() => host.getReviewer('owner', 'other'), { code: 'PAGE_REVIEW_MODEL' });
  api.model = 'different';
  assert.throws(() => host.getReviewer('owner', 'other'), { code: 'PAGE_REVIEW_MODEL' });
  assert.deepEqual(calls, []);
});

test('review invokes the exact confirmed model with a bounded tool-free call', async () => {
  const { host, api, calls, replaceReply } = fixture();
  const reviewer = host.getReviewer('owner', 'other');
  const messages = [{ role: 'system', content: 'Review the supplied page data only.' },
    { role: 'user', content: '{"title":"Plan","blocks":[]}' }];
  const signal = new AbortController().signal;
  assert.equal(await host.runReviewer(reviewer, { messages, signal }), '[]');
  assert.deepEqual(calls, [{ ...api, messages, signal, tools: [], temperature: 0,
    rejectRedirect: true, timeoutMs: 45000, maxTokens: 2048 }]);
  replaceReply({ text: '[]', finishReason: 'tool_calls', tool_calls: [{ function: { name: 'read_file' } }] });
  await assert.rejects(host.runReviewer(reviewer, { messages, signal }), { code: 'PAGE_REVIEW_OUTPUT' });
  api.apiKey = 'rotated-test-key';
  await assert.rejects(host.runReviewer(reviewer, { messages, signal }), { code: 'PAGE_REVIEW_CHANGED' });
  assert.equal(calls.length, 2);
});

test('review confirmation changes with identity or provider and exposes no API data', () => {
  const { host, bots, api } = fixture();
  const confirmation = () => host.listReviewers('owner')[0].confirmation;
  const before = confirmation();
  assert.match(before, /^[a-f0-9]{64}$/);
  bots[1].name = 'Renamed';
  assert.notEqual(confirmation(), before);
  const renamed = confirmation();
  api.apiKey = 'different-key';
  assert.notEqual(confirmation(), renamed);
});

test('adoption prompt carries only selected quotes and comments, without actor metadata', () => {
  assert.deepEqual(reviewCommentIds(['id_02', 'id_01']), ['id_02', 'id_01']);
  for (const ids of [[], ['id', 'id'], ['../bad'], ['bad space']]) assert.throws(() => reviewCommentIds(ids), { code: 'PAGE_REVIEW_COMMENTS' });
  const page = { title: 'Plan', revision: 1, surface: { version: '1.0', createSurface: { components: [
    { id: 'root', component: 'Column', children: ['left', 'right'] },
    { id: 'left', component: 'Text', text: 'Deploy Friday' },
    { id: 'right', component: 'Text', text: 'Deploy Friday' },
  ] } } };
  const { projectReviewBlocks } = require('../src/bot-page-review-content');
  const [left, right] = projectReviewBlocks(page);
  const use = block => formatPageReviewAdoption(page, [
    { blockKey: block.blockKey, quote: 'Deploy Friday', comment: 'Canary first',
      actor: { name: 'REVIEWER_META' }, id: 'PRIVATE_ID' },
  ]);
  const prompt = use(left);
  assert.match(prompt, /"targetComponentId":"left","paragraph":"Deploy Friday","suggestion":"Canary first"/);
  assert.match(use(right), /"targetComponentId":"right","paragraph":"Deploy Friday","suggestion":"Canary first"/);
  assert.doesNotMatch(prompt, /REVIEWER_META|PRIVATE_ID/);
});
