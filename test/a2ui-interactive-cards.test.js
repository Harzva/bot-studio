'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  A2UI_CARD_SCHEMA,
  A2UI_CATALOG_ID,
  buildApprovalCard,
  buildUserInputFormCard,
  buildTeamTaskBoardCard,
  validateInteractiveSubmission,
} = require('../src/a2ui-interactive-cards');

test('buildApprovalCard produces valid structured card, valid a2page surface, and redacts secrets', async () => {
  const { validateSurface } = await import('a2page/catalog');
  const card = buildApprovalCard({
    requestId: 'req_approve_1',
    toolName: 'exec_shell',
    title: 'Run diagnostic command',
    risk: 'high',
    summary: 'Execute check with token sk-1234567890abcdefghijklmnop',
    botId: 'bot_1',
  });

  assert.equal(card.schema, A2UI_CARD_SCHEMA);
  assert.equal(card.archetype, 'approval');
  assert.equal(card.cardId, 'approval:req_approve_1');
  assert.equal(card.botId, 'bot_1');
  assert.equal(card.a2uiSurface.createSurface.catalogId, A2UI_CATALOG_ID);
  assert.equal(card.summary.includes('sk-1234567890'), false);
  assert.match(card.summary, /\[REDACTED\]/);
  assert.deepEqual(card.actions.map(a => a.actionId), ['approve', 'decline', 'cancel']);
  validateSurface(card.a2uiSurface);

  assert.throws(() => buildApprovalCard({ requestId: 'req-2', toolName: 'ls', risk: 'invalid-risk' }), {
    code: 'A2UI_CARD_INVALID',
  });
  assert.throws(() => buildApprovalCard({ requestId: 'req-2', toolName: 'ls', botId: '__proto__' }), {
    code: 'A2UI_CARD_INVALID',
  });
});

test('buildUserInputFormCard matches item/tool/requestUserInput schema and validates a2page surface', async () => {
  const { validateSurface } = await import('a2page/catalog');
  const card = buildUserInputFormCard({
    requestId: 'req_input_42',
    title: 'Deployment Environment',
    botId: 'bot_deploy',
    questions: [
      {
        id: 'env',
        header: 'Target',
        question: 'Select target environment (never use Bearer abcdefghijklmnopqrstuvwx1234)',
        options: [
          { label: 'staging', description: 'Pre-production staging' },
          { label: 'prod', description: 'Production cluster' },
        ],
      },
      {
        id: 'api_note',
        header: 'Note',
        question: 'Optional release note',
        isOther: true,
        isSecret: true,
        required: false,
      },
    ],
  });

  assert.equal(card.archetype, 'user_input');
  assert.equal(card.cardId, 'user-input:req_input_42');
  assert.equal(card.responseShape, 'answers-map');
  assert.equal(card.questions.length, 2);
  assert.equal(card.questions[0].question.includes('abcdefghijklmnopqrstuvwx1234'), false);
  assert.equal(card.questions[1].isSecret, true);
  assert.equal(card.questions[1].required, false);
  assert.deepEqual(card.actions.map(a => a.actionId), ['submit', 'cancel']);
  validateSurface(card.a2uiSurface);

  assert.throws(() => buildUserInputFormCard({ requestId: 'r1', questions: [] }), { code: 'A2UI_CARD_INVALID' });
  assert.throws(() => buildUserInputFormCard({
    requestId: 'r1',
    questions: [
      { id: 'dup', question: 'Q1' },
      { id: 'dup', question: 'Q2' },
    ],
  }), { code: 'A2UI_CARD_INVALID' });
});

test('buildTeamTaskBoardCard supports empty, standard, and >24 task lists within a2page surface limits', async () => {
  const { validateSurface } = await import('a2page/catalog');

  const emptyBoard = buildTeamTaskBoardCard({ boardTitle: 'Empty Board', tasks: [] });
  assert.equal(emptyBoard.archetype, 'team_task_board');
  assert.equal(emptyBoard.counts.total, 0);
  validateSurface(emptyBoard.a2uiSurface);

  const manyTasks = Array.from({ length: 30 }, (_, i) => ({
    id: `task-${i + 1}`,
    title: `Task ${i + 1}`,
    status: i % 3 === 0 ? 'completed' : i % 3 === 1 ? 'running' : 'pending',
    owner: `bot-${(i % 4) + 1}`,
  }));
  const largeBoard = buildTeamTaskBoardCard({
    boardTitle: 'Swarm Execution Board',
    boardId: 'swarm-1',
    tasks: manyTasks,
  });
  assert.equal(largeBoard.cardId, 'team-board:swarm-1');
  assert.equal(largeBoard.tasks.length, 30);
  assert.equal(largeBoard.counts.total, 30);
  assert.equal(largeBoard.counts.completed, 10);
  assert.equal(largeBoard.counts.running, 10);
  assert.equal(largeBoard.counts.pending, 10);
  validateSurface(largeBoard.a2uiSurface);

  const tooMany = Array.from({ length: 51 }, (_, i) => ({ id: `t-${i}`, title: 'x' }));
  assert.throws(() => buildTeamTaskBoardCard({ boardTitle: 'Too many', tasks: tooMany }), {
    code: 'A2UI_CARD_INVALID',
  });
});

test('validateInteractiveSubmission enforces strict plain-object checks, length bounds, and secret redaction', () => {
  const ok = validateInteractiveSubmission({
    cardId: 'user-input:req_input_42',
    actionId: 'submit',
    operationId: 'op-123',
    botId: 'bot_deploy',
    payload: {
      answers: {
        env: { answers: ['staging'] },
        note: 'Used sk-1234567890abcdefghijklmnop',
      },
      apiKey: 'should-be-masked',
    },
  });

  assert.equal(ok.valid, true);
  assert.equal(ok.cardId, 'user-input:req_input_42');
  assert.equal(ok.actionId, 'submit');
  assert.equal(ok.operationId, 'op-123');
  assert.equal(ok.payload.apiKey, '[REDACTED]');
  assert.equal(ok.payload.answers.note.includes('sk-1234567890'), false);
  assert.ok(ok.redactedHits >= 2);
  assert.ok(ok.byteLength > 0);

  // Reject missing required identifiers or unknown top-level keys
  assert.throws(() => validateInteractiveSubmission(null), { code: 'A2UI_SUBMISSION_INVALID' });
  assert.throws(() => validateInteractiveSubmission([]), { code: 'A2UI_SUBMISSION_INVALID' });
  assert.throws(() => validateInteractiveSubmission({ cardId: 'c1', actionId: 'a1' }), { code: 'A2UI_SUBMISSION_INVALID' });
  assert.throws(() => validateInteractiveSubmission({
    cardId: 'c1', actionId: 'a1', operationId: 'op1', extraField: true,
  }), { code: 'A2UI_SUBMISSION_INVALID' });

  // Reject prototype pollution / getters / non-plain payload / cycles / depth / size limits
  const protoInjection = JSON.parse('{"cardId":"c1","actionId":"a1","operationId":"op1","payload":{"__proto__":{"polluted":true}}}');
  assert.throws(() => validateInteractiveSubmission(protoInjection), { code: 'A2UI_SUBMISSION_INVALID' });
  assert.equal({}.polluted, undefined);

  const getterPayload = {};
  Object.defineProperty(getterPayload, 'trap', { enumerable: true, get: () => 'x' });
  assert.throws(() => validateInteractiveSubmission({
    cardId: 'c1', actionId: 'a1', operationId: 'op1', payload: getterPayload,
  }), { code: 'A2UI_SUBMISSION_INVALID' });

  assert.throws(() => validateInteractiveSubmission({
    cardId: 'c1', actionId: 'a1', operationId: 'op1', payload: new Date(),
  }), { code: 'A2UI_SUBMISSION_INVALID' });

  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => validateInteractiveSubmission({
    cardId: 'c1', actionId: 'a1', operationId: 'op1', payload: cyclic,
  }), { code: 'A2UI_SUBMISSION_INVALID' });

  assert.throws(() => validateInteractiveSubmission({
    cardId: 'c1', actionId: 'a1', operationId: 'op1', payload: { text: 'a'.repeat(5000) },
  }), { code: 'A2UI_SUBMISSION_TOO_LARGE' });
});
