'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const nodeInstanceLock = require('../src/node-instance-lock');

// The managed test sandbox denies Darwin's boot-session sysctl and the
// loopback listener used by the real lock. Supply only those host identity
// edges while retaining process-local single-writer and release behavior.
const lockedHomes = new Map();
nodeInstanceLock.acquireNodeInstanceLock = async home => {
  if (lockedHomes.has(home)) throw Object.assign(new Error('test home is already locked'), { code: 'NODE_HOME_LOCKED' });
  lockedHomes.set(home, true);
  let released = false;
  return { home, async release() { if (!released) { released = true; lockedHomes.delete(home); } } };
};

const { openLocalDeliveryWorkflows } = require('../src/local-delivery-workflows');

async function withHome(run, options = {}) {
  const home = fs.mkdtempSync(path.join(options.tmpdir || os.tmpdir(), 'openbot-local-delivery-'));
  let current = 1000000000000;
  const now = options.now || (() => current);
  const advance = value => { current = value; return current; };
  let host;
  try {
    host = await openLocalDeliveryWorkflows({ home, now });
    const result = await run({ home, host, advance, now });
    return result;
  } finally {
    if (host) await host.close().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function createWorkflow(host, overrides = {}) {
  return host.invoke('owner-bot', {
    action: 'create',
    workflowId: overrides.workflowId || 'workflow-a',
    title: overrides.title || 'Daily public note',
    publicDraft: overrides.publicDraft || '# Public status\n\nAll public figures are included.\n',
    ...(overrides.internalNote === undefined ? {} : { internalNote: overrides.internalNote }),
    ...(overrides.rule === undefined ? {} : { rule: overrides.rule })
  });
}

test('create, schedule, deliver, and review with durable host-measured receipt', async () => {
  await withHome(async ({ home, host, advance }) => {
    const created = await createWorkflow(host, {
      internalNote: 'private contact is internal-only',
      rule: 'Never include the private contact.'
    });
    assert.equal(created.revision, 1);
    assert.equal(created.status, 'draft');

    const preview = await host.invoke('owner-bot', { action: 'preview', workflowId: 'workflow-a' });
    assert.deepEqual(Reflect.ownKeys(preview), ['publicDraft']);
    assert.equal(preview.publicDraft, '# Public status\n\nAll public figures are included.\n');

    advance(1000000000999);
    const scheduled = await host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'workflow-a', revision: 1,
      runAt: 1000000001000, expiresAt: 1000000002000, reviewerBotId: 'reviewer-bot'
    });
    assert.equal(scheduled.status, 'scheduled');
    assert.deepEqual(host.pending(), [{ workflowId: 'workflow-a', revision: 1, runAt: 1000000001000,
      expiresAt: 1000000002000, reviewerBotId: 'reviewer-bot', state: 'pending' }]);

    const failed = await host.invoke('reviewer-bot', { action: 'review', workflowId: 'workflow-a' });
    assert.equal(failed.verdict, 'failed');
    assert.equal(failed.reason, 'REVIEW_PENDING');
    assert.equal(failed.receipt, null);

    advance(1000000001100);
    const delivered = await host.tick();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].status, 'delivered');
    assert.equal(delivered[0].receipt.artifactName, 'workflow-a.md');
    assert.equal(delivered[0].receipt.revision, 1);
    assert.equal(delivered[0].receipt.scheduledAt, 1000000001000);
    assert.equal(delivered[0].receipt.actualAt, 1000000001100);
    assert.match(delivered[0].receipt.artifactHash, /^[a-f0-9]{64}$/);
    assert.deepEqual(host.pending(), []);
    assert.deepEqual(await host.tick(), []);

    const bytes = fs.readFileSync(path.join(home, '.openbot/local-delivery-workflows/artifacts/workflow-a.md'));
    const crypto = require('node:crypto');
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), delivered[0].receipt.artifactHash);

    const reviewed = await host.invoke('reviewer-bot', { action: 'review', workflowId: 'workflow-a' });
    assert.equal(reviewed.verdict, 'passed');
    assert.equal(reviewed.reason, 'REVIEW_ARTIFACT_MATCHED');
    assert.equal(reviewed.receipt.artifactHash, delivered[0].receipt.artifactHash);
    assert.equal(Object.hasOwn(reviewed, 'publicDraft'), false);
    assert.equal(Object.hasOwn(reviewed, 'internalNote'), false);
    assert.equal(Object.hasOwn(reviewed, 'rule'), false);
    assert.equal(JSON.stringify(reviewed).includes('private contact'), false);
  });
});

test('private literals are rejected at save and at preview/file boundary', async () => {
  await withHome(async ({ host }) => {
    await assert.rejects(() => host.invoke('owner-bot', {
      action: 'create', workflowId: 'leak', title: 'Leak', publicDraft: 'public private-secret-token',
      internalNote: 'private-secret-token'
    }), /LOCAL_DELIVERY_PRIVATE_LEAK/);

    await createWorkflow(host, { workflowId: 'safe', internalNote: 'safe-secret-only', rule: 'workflow-specific rule' });
    await assert.rejects(() => host.invoke('owner-bot', {
      action: 'update', workflowId: 'safe', revision: 1, publicDraft: 'contains workflow-specific rule'
    }), /LOCAL_DELIVERY_PRIVATE_LEAK/);
    const preview = await host.invoke('owner-bot', { action: 'preview', workflowId: 'safe' });
    assert.equal(preview.publicDraft.includes('safe-secret-only'), false);
    assert.equal(preview.publicDraft.includes('workflow-specific rule'), false);
  });
});

test('owner-only reads and writes; reviewer cannot self-review or inspect private fields', async () => {
  await withHome(async ({ host }) => {
    await createWorkflow(host, { workflowId: 'owned' });
    await assert.rejects(() => host.invoke('other-bot', { action: 'inspect', workflowId: 'owned' }), /LOCAL_DELIVERY_OWNER_DENIED/);
    await assert.rejects(() => host.invoke('other-bot', { action: 'preview', workflowId: 'owned' }), /LOCAL_DELIVERY_OWNER_DENIED/);
    await assert.rejects(() => host.invoke('other-bot', {
      action: 'update', workflowId: 'owned', revision: 1, publicDraft: 'changed'
    }), /LOCAL_DELIVERY_OWNER_DENIED/);
    await assert.rejects(() => host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'owned', revision: 1, runAt: 1000000005000,
      expiresAt: 1000000006000, reviewerBotId: 'owner-bot'
    }), /LOCAL_DELIVERY_INVALID_REVIEWER/);
    await host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'owned', revision: 1, runAt: 1000000005000,
      expiresAt: 1000000006000, reviewerBotId: 'reviewer-bot'
    });
    await assert.rejects(() => host.invoke('other-bot', { action: 'review', workflowId: 'owned' }), /LOCAL_DELIVERY_REVIEWER_DENIED/);
    await assert.rejects(() => host.invoke('owner-bot', { action: 'review', workflowId: 'owned' }), /LOCAL_DELIVERY_REVIEWER_DENIED/);
    await assert.rejects(() => host.invoke('reviewer-bot', {
      action: 'review', workflowId: 'owned', verdict: 'passed'
    }), /LOCAL_DELIVERY_INVALID_ARGUMENT/);
  });
});

test('moving a schedule replaces it and stale plans never execute at the old time', async () => {
  await withHome(async ({ host, advance }) => {
    await createWorkflow(host, { workflowId: 'moved' });
    await host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'moved', revision: 1, runAt: 1000000001000,
      expiresAt: 1000000002000, reviewerBotId: 'reviewer-bot'
    });
    await host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'moved', revision: 1, runAt: 1000000003000,
      expiresAt: 1000000004000, reviewerBotId: 'other-reviewer'
    });
    assert.equal(host.pending().length, 1);
    assert.equal(host.pending()[0].runAt, 1000000003000);
    advance(1000000001500);
    assert.deepEqual(await host.tick(), []);
    assert.equal(host.pending().length, 1);
    advance(1000000003500);
    const delivered = await host.tick();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].receipt.scheduledAt, 1000000003000);
    const inspect = await host.invoke('owner-bot', { action: 'inspect', workflowId: 'moved' });
    assert.equal(inspect.schedule.reviewerBotId, 'other-reviewer');
  });
});

test('expired plans do not catch up, but may be explicitly replaced', async () => {
  await withHome(async ({ host, advance }) => {
    await createWorkflow(host, { workflowId: 'stale' });
    await host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'stale', revision: 1, runAt: 1000000001000,
      expiresAt: 1000000001500, reviewerBotId: 'reviewer-bot'
    });
    advance(1000000009000);
    const expired = await host.tick();
    assert.equal(expired[0].status, 'expired');
    assert.equal(expired[0].reason, 'LOCAL_DELIVERY_EXPIRED');
    assert.deepEqual(host.pending(), []);

    const replacement = await host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'stale', revision: 1, runAt: 1000000010000,
      expiresAt: 1000000011000, reviewerBotId: 'reviewer-bot'
    });
    assert.equal(replacement.status, 'scheduled');
    advance(1000000010100);
    const delivered = await host.tick();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].receipt.scheduledAt, 1000000010000);
  });
});

test('updates use exact optimistic revision, invalidate plans, and do not affect another workflow', async () => {
  await withHome(async ({ host, advance }) => {
    await createWorkflow(host, { workflowId: 'first' });
    await createWorkflow(host, { workflowId: 'second', publicDraft: '# Second public\n' });
    await host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'first', revision: 1, runAt: 1000000001000,
      expiresAt: 1000000002000, reviewerBotId: 'reviewer-bot'
    });
    await assert.rejects(() => host.invoke('owner-bot', {
      action: 'update', workflowId: 'first', revision: 0, publicDraft: '# New public\n'
    }), /LOCAL_DELIVERY_STALE_REVISION/);
    const updated = await host.invoke('owner-bot', {
      action: 'update', workflowId: 'first', revision: 1, publicDraft: '# New public\n'
    });
    assert.equal(updated.revision, 2);
    assert.equal(updated.status, 'draft');
    assert.deepEqual(host.pending(), []);
    const inspect = await host.invoke('owner-bot', { action: 'inspect', workflowId: 'first' });
    assert.equal(inspect.schedule, null);
    assert.deepEqual(inspect.review, []);

    await host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'second', revision: 1, runAt: 1000000001200,
      expiresAt: 1000000002000, reviewerBotId: 'reviewer-bot'
    });
    advance(1000000001300);
    const delivered = await host.tick();
    assert.deepEqual(delivered.map(row => row.workflowId), ['second']);
    assert.equal(delivered[0].receipt.revision, 1);
  });
});

test('delivered history is immutable and needs a new workflow ID for another send', async () => {
  await withHome(async ({ host, advance }) => {
    await createWorkflow(host, { workflowId: 'history' });
    await host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'history', revision: 1, runAt: 1000000001000,
      expiresAt: 1000000002000, reviewerBotId: 'reviewer-bot'
    });
    advance(1000000001100);
    await host.tick();
    await assert.rejects(() => host.invoke('owner-bot', {
      action: 'update', workflowId: 'history', revision: 1, publicDraft: '# Edited after delivery\n'
    }), /LOCAL_DELIVERY_ALREADY_DELIVERED/);
    await assert.rejects(() => host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'history', revision: 1, runAt: 1000000003000,
      expiresAt: 1000000004000, reviewerBotId: 'reviewer-bot'
    }), /LOCAL_DELIVERY_ALREADY_DELIVERED/);
    await createWorkflow(host, { workflowId: 'history-2', publicDraft: '# Edited after delivery\n' });
    const second = await host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'history-2', revision: 1, runAt: 1000000003000,
      expiresAt: 1000000004000, reviewerBotId: 'reviewer-bot'
    });
    assert.equal(second.status, 'scheduled');
  });
});

test('failed review evidence persists and can later pass after delivery', async () => {
  await withHome(async ({ host, advance }) => {
    await createWorkflow(host, { workflowId: 'review-history' });
    await host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'review-history', revision: 1, runAt: 1000000001000,
      expiresAt: 1000000002000, reviewerBotId: 'reviewer-bot'
    });
    const first = await host.invoke('reviewer-bot', { action: 'review', workflowId: 'review-history' });
    assert.equal(first.verdict, 'failed');
    assert.equal(first.reason, 'REVIEW_PENDING');
    advance(1000000001100);
    await host.tick();
    const second = await host.invoke('reviewer-bot', { action: 'review', workflowId: 'review-history' });
    assert.equal(second.verdict, 'passed');
    const inspected = await host.invoke('owner-bot', { action: 'inspect', workflowId: 'review-history' });
    assert.deepEqual(inspected.review.map(row => row.verdict), ['failed', 'passed']);
  });
});

test('state and receipt survive close and reopen without duplicate delivery', async () => {
  await withHome(async ({ home, host, advance }) => {
    await createWorkflow(host, { workflowId: 'restart', internalNote: 'restart-private' });
    await host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'restart', revision: 1, runAt: 1000000001000,
      expiresAt: 1000000002000, reviewerBotId: 'reviewer-bot'
    });
    await host.close();
    host = null;

    let clock = 1000000001100;
    const reopened = await openLocalDeliveryWorkflows({ home, now: () => clock });
    try {
      const delivered = await reopened.tick();
      assert.equal(delivered.length, 1);
      assert.deepEqual(await reopened.tick(), []);
      const review = await reopened.invoke('reviewer-bot', { action: 'review', workflowId: 'restart' });
      assert.equal(review.verdict, 'passed');
      await reopened.close();

      const reopenedAgain = await openLocalDeliveryWorkflows({ home, now: () => clock });
      try {
        assert.deepEqual(await reopenedAgain.tick(), []);
        const repeat = await reopenedAgain.invoke('reviewer-bot', { action: 'review', workflowId: 'restart' });
        assert.equal(repeat.verdict, 'passed');
      } finally { await reopenedAgain.close(); }
    } finally {
      if (reopened) await reopened.close().catch(() => {});
    }
    advance(clock);
  });
});

test('a pre-existing output without a receipt fails closed and never falls back', async () => {
  await withHome(async ({ home, host, advance }) => {
    await createWorkflow(host, { workflowId: 'crash' });
    await host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'crash', revision: 1, runAt: 1000000001000,
      expiresAt: 1000000002000, reviewerBotId: 'reviewer-bot'
    });
    await host.close();
    host = null;

    const artifactDir = path.join(home, '.openbot/local-delivery-workflows/artifacts');
    fs.writeFileSync(path.join(artifactDir, 'crash.md'), 'attacker or crash bytes', { mode: 0o600 });
    let clock = 1000000001100;
    const reopened = await openLocalDeliveryWorkflows({ home, now: () => clock });
    try {
      const result = await reopened.tick();
      assert.equal(result[0].status, 'unknown');
      assert.equal(result[0].reason, 'LOCAL_DELIVERY_OUTPUT_WITHOUT_RECEIPT');
      assert.deepEqual(await reopened.tick(), [ ]);
      const review = await reopened.invoke('reviewer-bot', { action: 'review', workflowId: 'crash' });
      assert.equal(review.verdict, 'failed');
      assert.equal(review.reason, 'REVIEW_UNKNOWN');
    } finally { await reopened.close(); }
    advance(clock);
  });
});

test('tampering the final artifact fails later review even after a prior pass', async () => {
  await withHome(async ({ home, host, advance }) => {
    await createWorkflow(host, { workflowId: 'tamper' });
    await host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'tamper', revision: 1, runAt: 1000000001000,
      expiresAt: 1000000002000, reviewerBotId: 'reviewer-bot'
    });
    advance(1000000001100);
    await host.tick();
    const first = await host.invoke('reviewer-bot', { action: 'review', workflowId: 'tamper' });
    assert.equal(first.verdict, 'passed');
    const artifact = path.join(home, '.openbot/local-delivery-workflows/artifacts/tamper.md');
    fs.writeFileSync(artifact, '# Tampered output\n', { mode: 0o600 });
    const second = await host.invoke('reviewer-bot', { action: 'review', workflowId: 'tamper' });
    assert.equal(second.verdict, 'failed');
    assert.equal(second.reason, 'REVIEW_ARTIFACT_MISMATCH');
  });
});

test('strict input validation rejects unsafe IDs, bad clocks, and arbitrary shapes', async () => {
  await withHome(async ({ host, advance }) => {
    await assert.rejects(() => host.invoke('owner-bot', {
      action: 'create', workflowId: '../escape', title: 'Bad', publicDraft: 'x'
    }), /LOCAL_DELIVERY_INVALID_ARGUMENT/);
    await assert.rejects(() => host.invoke('owner-bot', {
      action: 'create', workflowId: 'extra', title: 'Extra', publicDraft: 'x', unexpected: true
    }), /LOCAL_DELIVERY_INVALID_ARGUMENT/);
    await createWorkflow(host, { workflowId: 'strict' });
    await assert.rejects(() => host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'strict', revision: 1, runAt: 1000000000000,
      expiresAt: 1000000001000, reviewerBotId: 'reviewer-bot'
    }), /LOCAL_DELIVERY_INVALID_SCHEDULE/);
    await assert.rejects(() => host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'strict', revision: 1, runAt: 1000000002000,
      expiresAt: 1000000001500, reviewerBotId: 'reviewer-bot'
    }), /LOCAL_DELIVERY_INVALID_SCHEDULE/);
    await assert.rejects(() => host.invoke('owner-bot', {
      action: 'schedule', workflowId: 'strict', revision: 1, runAt: 1000000002000.5,
      expiresAt: 1000000003000, reviewerBotId: 'reviewer-bot'
    }), /LOCAL_DELIVERY_INVALID_SCHEDULE/);
    await assert.rejects(() => host.invoke('owner-bot', {
      action: 'unknown-action', workflowId: 'strict'
    }), /LOCAL_DELIVERY_INVALID_ACTION/);
    advance(1000000000000);
  });
});
