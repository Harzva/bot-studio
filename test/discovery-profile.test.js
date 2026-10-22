'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SCHEMA_VERSION, validateRecommendations, createDiscoveryProfile, buildAnalysisBatches } = require('../src/discovery-profile');
const inventory = { id: 'scan_test', schemaVersion: 'openbot.local-discovery/1', status: 'complete', projects: [{ id: 'project_real', name: 'Real', type: 'software', confidence: 1, checkoutPaths: ['/private/app'], evidenceRefs: ['evidence_real'], manifests: ['package.json'], agentMarkers: [] }], evidence: [{ id: 'evidence_real', path: '/private/app/package.json', kind: 'manifest', confidence: 1 }, { id: 'evidence_skill', kind: 'skill-entry', path: '/private/app/skills/a/SKILL.md' }], skills: [{ id: 'skill_real', name: 'A', path: '/private/app/skills/a/SKILL.md', evidenceRefs: ['evidence_skill'] }], memorySources: [{ id: 'memory_real', path: '/private/app/AGENTS.md', kind: 'project-rules', evidenceRefs: ['evidence_real'] }] };
const recommendation = () => ({ schemaVersion: SCHEMA_VERSION, workspaces: [{ id: 'workspace_a', name: 'Business', projectIds: ['project_real'], botIds: ['bot_new', 'bot_existing'], evidenceRefs: ['evidence_real'], reason: 'Observed project' }], bots: [{ id: 'bot_new', name: 'Engineer', role: 'Engineering', action: 'create', projectIds: ['project_real'], skillIds: ['skill_real'], evidenceRefs: ['evidence_real'], reason: 'Proposed responsibility' }], skills: [{ id: 'skill_real', botIds: ['bot_new'], projectIds: ['project_real'], evidenceRefs: ['evidence_skill'], reason: 'Observed skill' }], continuity: [{ id: 'continuity_a', projectId: 'project_real', sourceId: 'memory_real', mode: 'handoff', botId: 'bot_new', evidenceRefs: ['evidence_real'], reason: 'Keep original source' }] });
const context = { inventory, existingBots: [{ id: 'bot_existing', name: 'Existing' }] };
test('accepts an evidence bound inert recommendation and computes real counts', () => {
  const profile = createDiscoveryProfile({ ...context, recommendation: recommendation() });
  assert.equal(profile.canApply, true); assert.equal(profile.counts.projects, 1); assert.equal(profile.counts.bots, 1);
  assert.equal(validateRecommendations(JSON.stringify(recommendation()), context).valid, true);
});
test('rejects model invented project, skill, bot, source and evidence references', () => {
  for (const mutate of [r => r.workspaces[0].projectIds.push('project_invented'), r => r.workspaces[0].botIds.push('bot_invented'), r => r.bots[0].skillIds.push('skill_invented'), r => r.continuity[0].sourceId = 'memory_invented', r => r.bots[0].evidenceRefs.push('evidence_invented')]) {
    const input = recommendation(); mutate(input); const checked = validateRecommendations(input, context); assert.equal(checked.valid, false); assert.equal(checked.value, null);
  }
});
test('rejects arbitrary paths, credentials, shell commands, resume, duplicate IDs and bot aliases', () => {
  for (const mutate of [r => r.command = 'rm -rf /', r => r.bots[0].apiKey = 'secret', r => r.workspaces[0].path = '/outside', r => r.continuity[0].mode = 'native-resume', r => r.bots.push({ ...r.bots[0] }), r => r.bots[0].id = 'bot_existing', r => { r.bots[0].action = 'reuse'; r.bots[0].existingBotId = 'bot_existing'; }]) {
    const input = recommendation(); mutate(input); assert.equal(validateRecommendations(input, context).valid, false);
  }
});
test('missing or invalid model output never pretends generation or apply succeeded', () => {
  const pending = createDiscoveryProfile(context); assert.equal(pending.status, 'pending_model'); assert.equal(pending.canApply, false); assert.equal(pending.inventory, inventory);
  const failed = createDiscoveryProfile({ ...context, recommendation: 'not JSON' }); assert.equal(failed.status, 'invalid_recommendation'); assert.equal(failed.canApply, false); assert.ok(failed.errors.length);
  const aborted = createDiscoveryProfile({ ...context, inventory: { ...inventory, status: 'aborted' }, recommendation: recommendation() }); assert.equal(aborted.canApply, false);
});
test('analysis batches expose opaque references and bounded summaries without paths or raw source', () => {
  const batches = buildAnalysisBatches(inventory, { maxProjects: 1, maxBytes: 4096 }); assert.equal(batches.length, 1); assert.equal(batches[0].skills[0].id, 'skill_real');
  assert.doesNotMatch(JSON.stringify(batches), /\/private/);
  assert.throws(() => buildAnalysisBatches({ ...inventory, projects: [{ ...inventory.projects[0], name: 'A'.repeat(5000) }] }, { maxBytes: 1024 }), /byte limit/);
});
test('workspaces require real projects and bot bindings; new bot names match creation limit', () => {
  for (const mutate of [r => r.workspaces = [], r => r.workspaces[0].projectIds = [], r => r.workspaces[0].botIds = [], r => r.bots[0].name = 'A'.repeat(41)]) {
    const input = recommendation(); mutate(input); assert.equal(validateRecommendations(input, context).valid, false);
  }
});
