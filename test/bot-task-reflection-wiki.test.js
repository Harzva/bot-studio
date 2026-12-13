'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { createBotKnowledge } = require('../src/bot-knowledge');
const { createBotTaskReflection, digest } = require('../src/bot-task-reflection');

test('Wiki evidence uses the original private page and can repair an append after replay', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'reflection-wiki-'));
  const file = path.join(home, 'knowledge.sqlite');
  const wiki = createBotKnowledge({ file });
  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => { db.close(); wiki.close(); fs.rmSync(home, { recursive: true, force: true }); });

  const scope = { spaceId: 'team-a', botId: 'bot-a', instanceId: 'instance-a' };
  const plan = ['Freeze the expected deliverables', 'Compare the saved output with the expected proof'];
  const pageInput = { action: 'save', kind: 'knowledge', library: 'bot', title: 'Verify delivered results',
    body: plan.join('\n'), source: 'fixture', external: false, status: 'published' };
  const page = wiki.command(scope, pageInput).entry;
  const shared = wiki.command(scope, { ...pageInput, library: 'shared' }).entry;
  const bind = entry => ({ kind: 'wiki', id: entry.id, revision: entry.revision, library: entry.library, contentDigest: digest(entry.body) });
  let target = bind(page);
  let canAppend = false;
  const receipts = [];
  const options = {
    home, getBot: id => ({ id }), getKnowledgeBinding: () => target,
    appendKnowledgeEvidence: (source, evidence) => {
      receipts.push(evidence);
      if (!canAppend) throw Error('fixture Wiki append unavailable');
      return wiki.appendReflectionEvidence(source, evidence);
    },
  };
  const event = { ...scope, source: 'workspace', eventId: 'event-a', runId: 'run-a', taskId: 'task-a',
    title: page.title, plan, outcome: 'completed', evidenceDigest: digest('settled-output') };
  const rows = () => db.prepare('SELECT entry_id, instance_id, run_id, evidence_digest FROM knowledge_reflection_evidence ORDER BY settled_at').all()
    .map(row => [...Object.values(row)]);
  const first = createBotTaskReflection(options).record(event);
  assert.equal(first.status, 'observed');
  assert.deepEqual(rows(), []);

  canAppend = true;
  target = bind(shared);
  const reopened = createBotTaskReflection(options);
  assert.equal(reopened.record({ ...event, runId: 'forged-replay-run' }).status, 'duplicate');
  assert.equal(reopened.record(event).status, 'duplicate');
  assert.deepEqual(receipts[0], receipts[1]);
  assert.deepEqual(rows(), [[page.id, scope.instanceId, event.runId, event.evidenceDigest]]);
  assert.equal(reopened.record({ ...event, evidenceDigest: digest('different-output') }).status, 'conflict');
  const otherTask = reopened.record({ ...event, eventId: 'event-b', runId: 'run-b', taskId: 'task-b' });
  assert.equal(otherTask.methodId, first.methodId);
  assert.equal(otherTask.occurrences, 2);
  assert.equal(reopened.list(scope)[0].knowledgeBinding.id, shared.id);
  assert.equal(receipts.length, 3);
  assert.deepEqual(wiki.wikiRead(scope, { id: page.id }).page.body, page.body);
  assert.equal(wiki.wikiRead(scope, { id: page.id }).page.revision, page.revision);

  assert.equal(wiki.appendReflectionEvidence({ ...scope, botId: 'other-bot' }, receipts[1]).status, 'stale');
  assert.equal(wiki.appendReflectionEvidence({ ...scope, spaceId: 'other-team' }, receipts[1]).status, 'stale');
  assert.equal(wiki.appendReflectionEvidence(scope, { ...receipts[1], binding: bind(shared) }).status, 'linked');
  wiki.command(scope, { ...pageInput, id: page.id, expectedRevision: page.revision, body: 'A different workflow' });
  assert.equal(wiki.appendReflectionEvidence(scope, { ...receipts[1], feedbackId: 'new-evidence' }).status, 'stale');
  assert.deepEqual(rows(), [[page.id, scope.instanceId, event.runId, event.evidenceDigest]]);
});

test('a later owner or host decision preserves a method’s independent proof', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'reflection-proof-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const scope = { spaceId: 'team-a', botId: 'bot-a', instanceId: 'instance-a' };
  const service = createBotTaskReflection({ home, getBot: id => ({ id }) });
  const event = { ...scope, source: 'workspace', eventId: 'run-a', runId: 'run-a', taskId: 'task-a',
    instanceRevision: 1, title: 'Verify delivered results', outcome: 'completed', evidenceDigest: digest('saved output'),
    plan: ['Freeze the expected deliverables', 'Compare the saved output with the expected proof'] };
  const original = service.record(event);
  function decision(eventId, kind, status, settledAt) {
    return service.record({ ...event, eventId, evidenceDigest: digest(eventId), settledAt,
      review: { kind, status, reviewerId: 'reviewer-a', receiptId: eventId, taskId: event.taskId,
        sourceRunId: event.runId, outputDigest: event.evidenceDigest } });
  }
  assert.equal(decision('independent-pass', 'independent', 'passed').status, 'draft');
  assert.equal(decision('owner-pass', 'owner-confirmation', 'passed').occurrences, 1);
  assert.equal(decision('host-unmet', 'host-check', 'unmet').occurrences, 1);
  const draft = service.verifiedDraft({ ...scope, reflectionId: original.methodId });
  assert.equal(draft.verification.receiptId, 'independent-pass');
  assert.equal(decision('independent-unmet', 'independent', 'unmet').status, 'updated');
  assert.equal(service.verifiedDraft({ ...scope, reflectionId: original.methodId }), null);
  assert.equal(decision('late-old-independent-pass', 'independent', 'passed', Date.now() - 60000).status, 'updated');
  assert.equal(service.verifiedDraft({ ...scope, reflectionId: original.methodId }), null);
});
