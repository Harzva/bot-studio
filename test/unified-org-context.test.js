'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildUnifiedOrgContext, MEMORY_BUDGET, KNOWLEDGE_BUDGET, MEMORY_LIMIT } = require('../src/unified-org-context');
const { defaultProfile, profileContext } = require('../src/workspace-meta-profile');
function input() {
  return { bot: { id: 'b1', orgSpaceId: 's1', workspaceInstanceId: 'instance1', persona: 'Instance persona', role: 'Reviewer', style: 'Concise',
    messages: [{ text: 'PERSONAL_MESSAGE' }], summary: { text: 'PERSONAL_SUMMARY' }, files: [{ content: 'PERSONAL_FILE' }], memory: { profile: 'PERSONAL_MEMORY', journal: [] },
    sharedAssets: { version: 4, digest: 'release-four', knowledge: [{ id: 'k1', text: 'PINNED_KNOWLEDGE' }] } },
  space: { id: 's1', name: 'Scoped workspace', leaderBotId: 'b1', memberBotIds: ['b1'] },
  profile: { spaceId: 's1', profileId: 'profile1', revision: 2, profile: { ...defaultProfile('Scoped workspace'), instructions: 'Scoped rules' }, bindings: {} },
  memories: [{ id: 'm1', version: 3, kind: 'fact', text: 'AUTHORIZED_MEMORY' }, { id: 'bot-private', version: 1, kind: 'bot', text: 'BOT_MEMORY_MUST_NOT_ENTER' }] };
}
test('scope assembly preserves configured profile/role/style and explicit pinned knowledge, excluding personal transcript and memory', () => {
  const data = input(), before = structuredClone(data), result = buildUnifiedOrgContext(data);
  assert.deepEqual(data, before); assert.equal(result.unifiedRoleStyleApplied, true);
  assert.equal(result.persona, 'Instance persona\n本空间角色说明：Reviewer\n本空间表达风格：Concise');
  assert.deepEqual(result.messages, []); assert.equal(result.summary, null); assert.deepEqual(result.files, []); assert.deepEqual(result.memory, { profile: '', journal: [] });
  const submitted = result.unifiedContextItems.map(item => item.text).join('\n');
  for (const phrase of ['Scoped rules', 'PINNED_KNOWLEDGE', 'AUTHORIZED_MEMORY']) assert(submitted.includes(phrase));
  for (const phrase of ['PERSONAL_', 'BOT_MEMORY_MUST_NOT_ENTER']) assert(!submitted.includes(phrase));
  assert.equal(result.unifiedContextItems.find(item => item.kind === 'workspace-profile').text, profileContext(data.profile, data.bot.id));
  assert.equal(result.unifiedContextItems.find(item => item.kind === 'shared-knowledge').revision, 4);
  assert.equal(buildUnifiedOrgContext({ ...data, bot: result }).persona, result.persona);
});
test('content tokens are deterministic and change with source content, version, or scope', () => {
  const data = input(), first = buildUnifiedOrgContext(data); assert.deepEqual(buildUnifiedOrgContext(data), first);
  const memory = output => output.unifiedContextItems.find(item => item.kind === 'workspace-memory');
  data.memories[0].text += ' changed'; assert.notEqual(memory(buildUnifiedOrgContext(data)).id, memory(first).id);
  data.memories[0].text = 'AUTHORIZED_MEMORY'; data.memories[0].version++; assert.notEqual(memory(buildUnifiedOrgContext(data)).id, memory(first).id);
  data.memories[0].version--; data.bot.workspaceInstanceId = 'instance2'; assert.notEqual(memory(buildUnifiedOrgContext(data)).id, memory(first).id);
  assert(first.unifiedContextItems.every(item => typeof item.id === 'string' && item.id.length < 200 && item.source.spaceId === 's1'));
});
test('knowledge prefix selection honors exact 16k payload boundary and reports omissions without chopping entries', () => {
  const data = input(), overhead = JSON.stringify({ id: 'k', text: '' }).length;
  data.bot.sharedAssets.knowledge = [{ id: 'k', text: 'x'.repeat(KNOWLEDGE_BUDGET - overhead) }, { id: 'later', text: 'not submitted' }];
  let result = buildUnifiedOrgContext(data), covered = result.unifiedContextItems.find(item => item.kind === 'shared-knowledge-coverage');
  assert.equal(result.unifiedContextCoverage.knowledge.payloadChars, KNOWLEDGE_BUDGET); assert.equal(covered.omitted.items, 1); assert.equal(covered.truncated, true);
  assert.equal(result.unifiedContextItems.filter(item => item.kind === 'shared-knowledge').length, 1);
  assert.equal(result.unifiedContextItems.find(item => item.kind === 'shared-knowledge').truncated, false);
  data.bot.sharedAssets.knowledge[0].text += 'x'; result = buildUnifiedOrgContext(data);
  assert.equal(result.unifiedContextCoverage.knowledge.included, 0); assert.equal(result.unifiedContextCoverage.knowledge.omitted, 2);
});
test('memory selection honors 12k JSON payload and 20-item limits, reporting separate omission reasons', () => {
  const data = input(), empty = { id: 'm0', version: 1, kind: 'fact', text: '' }, overhead = JSON.stringify(empty).length;
  data.memories = [{ ...empty, text: '中'.repeat(MEMORY_BUDGET - overhead) }, ...Array.from({ length: 21 }, (_, i) => ({ ...empty, id: 'm' + (i + 1), text: 'later' }))];
  let result = buildUnifiedOrgContext(data), notice = result.unifiedContextItems.find(item => item.kind === 'workspace-memory-coverage');
  assert.equal(result.unifiedContextCoverage.memories.payloadChars, MEMORY_BUDGET); assert.equal(notice.omitted.byBudget, 19); assert.equal(notice.omitted.byLimit, 2); assert.equal(notice.omitted.items, 21);
  data.memories[0].text += '中'; result = buildUnifiedOrgContext(data); assert.equal(result.unifiedContextCoverage.memories.included, 0);
  data.memories[0].text = 'short'; result = buildUnifiedOrgContext(data); assert.equal(result.unifiedContextCoverage.memories.included, MEMORY_LIMIT);
  assert.equal(result.unifiedContextCoverage.memories.omitted, 2);
});
test('scope mismatch is rejected and an unbound release never inherits knowledge', () => {
  const data = input(); data.bot.sharedAssets.version = 0;
  assert(!buildUnifiedOrgContext(data).unifiedContextItems.some(item => item.kind.startsWith('shared-knowledge')));
  assert.throws(() => buildUnifiedOrgContext({ ...data, profile: { ...data.profile, spaceId: 'elsewhere' } }), { code: 'UW_ORG_CONTEXT_INVALID' });
  assert.throws(() => buildUnifiedOrgContext({ ...data, bot: { ...data.bot, orgSpaceId: 'elsewhere' } }), { code: 'UW_ORG_CONTEXT_INVALID' });
  assert.throws(() => buildUnifiedOrgContext({ ...data, memories: [{ ...data.memories[0], spaceId: 'elsewhere' }] }), { code: 'UW_ORG_CONTEXT_INVALID' });
});
test('profile and memory disappearance remove corresponding content tokens without mutating prior snapshots', () => {
  const data = input(), first = buildUnifiedOrgContext(data), original = JSON.stringify(first);
  data.memories = []; data.profile.revision++; data.profile.profile.instructions = '';
  const second = buildUnifiedOrgContext(data), freshIds = new Set(second.unifiedContextItems.map(item => item.id));
  const removed = first.unifiedContextItems.filter(item => ['workspace-profile', 'workspace-memory'].includes(item.kind));
  assert(removed.every(item => !freshIds.has(item.id))); assert.equal(JSON.stringify(first), original);
});
