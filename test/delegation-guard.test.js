'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  MAX_DELEGATION_DEPTH,
  DELEGATION_TOKEN_RE,
  DelegationRegistry,
  WorktreeLockRegistry,
  pathsOverlap,
  assertCanDelegate,
  getActiveDelegationContext,
  runWithDelegationContext,
  sanitizeMcpServerForIdentity,
  stableOpenBotMcpIdentity,
  createOpenBotMcpServerConfig,
  createOpenBotMcpLease,
} = require('../src/delegation-guard');

test('MAX_DELEGATION_DEPTH is 3 and DelegationRegistry issues/verifies/revokes per-turn tokens', () => {
  assert.equal(MAX_DELEGATION_DEPTH, 3);
  const registry = new DelegationRegistry();
  const mutableChain = [{ kind: 'bot', id: 'bot-a' }, { kind: 'session', id: 't-1', adapterId: 'codex', rootId: 'root-1' }];
  const issued = registry.issueToken({
    spaceId: 'personal',
    parentThreadId: 't-1',
    parentNativeThreadId: '11111111-1111-4111-8111-111111111111',
    parentRunId: 'run-1',
    rootId: 'root-1',
    cwd: '/tmp/repo',
    originBotId: 'bot-a',
    originAdapterId: 'codex',
    chain: mutableChain,
  });

  assert.match(issued.token, DELEGATION_TOKEN_RE);
  assert.equal(registry.activeCount, 1);

  // Mutating original input array/objects cannot affect frozen context.
  mutableChain.push({ kind: 'bot', id: 'forged' });
  mutableChain[0].id = 'mutated';

  const resolved = registry.resolveToken(issued.token);
  assert.ok(resolved);
  assert.equal(Object.isFrozen(resolved), true);
  assert.equal(Object.isFrozen(resolved.chain), true);
  assert.equal(resolved.chain.length, 2);
  assert.equal(resolved.chain[0].id, 'bot-a');
  assert.equal(resolved.parentThreadId, 't-1');
  assert.equal(resolved.depth, 2);

  // Different bootSecret (cross-restart simulation) fails closed.
  const restartedRegistry = new DelegationRegistry({ bootSecret: crypto.randomBytes(32) });
  assert.equal(restartedRegistry.resolveToken(issued.token), null);
  assert.throws(() => restartedRegistry.verifyToken(issued.token), { code: 'DELEGATION_TOKEN_INVALID' });

  // Unknown or malformed tokens fail closed.
  assert.equal(registry.resolveToken('obdel_invalid'), null);
  assert.equal(registry.resolveToken(''), null);
  assert.throws(() => registry.verifyToken('obdel_' + 'A'.repeat(43)), { code: 'DELEGATION_TOKEN_INVALID' });

  // Revoke in finally invalidates token (rollout JSONL replay blocked).
  issued.revoke();
  issued.revoke(); // idempotent
  assert.equal(registry.activeCount, 0);
  assert.equal(registry.resolveToken(issued.token), null);
  assert.throws(() => registry.verifyToken(issued.token), { code: 'DELEGATION_TOKEN_INVALID' });
});

test('DelegationRegistry.revokeAll invalidates all active tokens', () => {
  const registry = new DelegationRegistry();
  const a = registry.issueToken({ parentThreadId: 't-a', chain: [{ kind: 'session', id: 't-a' }] });
  const b = registry.issueToken({ parentThreadId: 't-b', chain: [{ kind: 'session', id: 't-b' }] });
  assert.equal(registry.activeCount, 2);
  registry.revokeAll();
  assert.equal(registry.activeCount, 0);
  assert.equal(registry.resolveToken(a.token), null);
  assert.equal(registry.resolveToken(b.token), null);
});

test('assertCanDelegate enforces maxDepth=3 and dual-layer cycle detection (Omini A2)', () => {
  // Depth 0 -> 1 -> 2 -> 3 allowed up to length 3, rejected at length 3.
  const c1 = assertCanDelegate({ chain: [], targetNode: { kind: 'bot', id: 'bot-a' } });
  assert.equal(c1.length, 1);
  const c2 = assertCanDelegate({
    chain: c1,
    targetNode: { kind: 'session', id: 'thread-1', adapterId: 'codex', rootId: 'root-1' },
  });
  assert.equal(c2.length, 2);
  const c3 = assertCanDelegate({
    chain: c2,
    targetNode: { kind: 'bot', id: 'bot-b' },
  });
  assert.equal(c3.length, 3);

  assert.throws(
    () => assertCanDelegate({ chain: c3, targetNode: { kind: 'session', id: 'thread-2', adapterId: 'claude', rootId: 'root-2' } }),
    { code: 'DELEGATION_DEPTH_EXCEEDED' }
  );

  // Exact (kind, id) re-entry rejected.
  assert.throws(
    () => assertCanDelegate({ chain: c2, targetNode: { kind: 'bot', id: 'bot-a' } }),
    { code: 'DELEGATION_CYCLE_FORBIDDEN' }
  );

  // Omini A2: fresh threadId with same (adapterId, rootId) rejected.
  assert.throws(
    () => assertCanDelegate({
      chain: c2,
      targetNode: { kind: 'session', id: 'thread-fresh-random', adapterId: 'codex', rootId: 'root-1' },
    }),
    { code: 'DELEGATION_CYCLE_FORBIDDEN' }
  );

  // Different adapterId on same rootId OR same adapterId on different rootId allowed within depth.
  const diffAdapter = assertCanDelegate({
    chain: c2,
    targetNode: { kind: 'session', id: 'thread-claude', adapterId: 'claude', rootId: 'root-1' },
  });
  assert.equal(diffAdapter.length, 3);

  const diffRoot = assertCanDelegate({
    chain: c2,
    targetNode: { kind: 'session', id: 'thread-codex-2', adapterId: 'codex', rootId: 'root-2' },
  });
  assert.equal(diffRoot.length, 3);

  // Fallback (adapterId, cwd) check when rootId is absent.
  const cwdChain = assertCanDelegate({
    chain: [{ kind: 'bot', id: 'b1' }],
    targetNode: { kind: 'session', id: 'local-1', adapterId: 'codex', cwd: '/tmp/proj-x' },
  });
  assert.throws(
    () => assertCanDelegate({
      chain: cwdChain,
      targetNode: { kind: 'session', id: 'local-2', adapterId: 'codex', cwd: '/tmp/proj-x' },
    }),
    { code: 'DELEGATION_CYCLE_FORBIDDEN' }
  );
});

test('WorktreeLockRegistry isolates overlapping writes across symlinks/subtrees and exempts readOnly', t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-wt-lock-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo');
  const sub = path.join(repo, 'packages', 'app');
  const sibling = path.join(base, 'repo-other');
  const symlink = path.join(base, 'repo-link');
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });
  fs.symlinkSync(repo, symlink);

  const locks = new WorktreeLockRegistry();
  const lease = locks.acquire({ realCwd: repo, rootId: 'r1', ownerKind: 'workspace-run', ownerId: 'run-1', threadId: 't-1', readOnly: false });
  assert.equal(locks.size, 1);

  // Exact, symlink, child subdir, and parent dir all conflict.
  for (const conflictingPath of [repo, symlink, sub, base]) {
    assert.equal(locks.hasOverlap(conflictingPath), true);
    assert.throws(() => locks.acquire({ realCwd: conflictingPath, ownerId: 'run-2', readOnly: false }), { code: 'UW_WORKTREE_BUSY' });
  }

  // Sibling directory and readOnly leases do not conflict.
  assert.equal(locks.hasOverlap(sibling), false);
  const roLease = locks.acquire({ realCwd: repo, ownerId: 'ro-1', readOnly: true });
  assert.equal(roLease.readOnly, true);
  assert.equal(locks.size, 1);
  roLease.release();

  const siblingLease = locks.acquire({ realCwd: sibling, ownerId: 'run-sibling', readOnly: false });
  assert.equal(locks.size, 2);
  siblingLease.release();

  // Releasing write lease frees the worktree.
  lease.release();
  lease.release(); // idempotent
  assert.equal(locks.size, 0);
  const nextLease = locks.acquire({ realCwd: sub, ownerId: 'run-3', readOnly: false });
  nextLease.release();
});

test('sanitizeMcpServerForIdentity, stableOpenBotMcpIdentity & createOpenBotMcpLease preserve identity across token rotation and cloning (Omini A3)', t => {
  const userData = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-mcp-lease-')));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));

  const registry = new DelegationRegistry();
  const lease1 = createOpenBotMcpLease({
    delegationRegistry: registry,
    spaceId: 'personal',
    thread: { id: 'thread-1', rootId: 'root-1' },
    bot: { id: 'bot-1' },
    runId: 'run-1',
    cwd: '/tmp/repo',
    descriptor: { adapterId: 'codex' },
    userDataDir: userData,
    command: process.execPath,
    mcpBinPath: '/app/bin/openbot-mcp',
    electronRunAsNode: true,
  });
  assert.equal(lease1.mcpServers.length, 1);
  assert.equal(lease1.mcpServers[0].name, 'openbot_mcp');
  assert.ok(lease1.mcpServers[0].env.some(e => e.name === 'OPENBOT_DELEGATION_TOKEN' && e.value === lease1.token));
  assert.ok(lease1.mcpServers[0].env.some(e => e.name === 'ELECTRON_RUN_AS_NODE' && e.value === '1'));
  assert.ok(registry.resolveToken(lease1.token));
  lease1.close();
  assert.equal(registry.resolveToken(lease1.token), null);

  const lease2 = createOpenBotMcpLease({
    delegationRegistry: registry,
    spaceId: 'personal',
    thread: { id: 'thread-1', rootId: 'root-1' },
    bot: { id: 'bot-1' },
    runId: 'run-2',
    cwd: '/tmp/repo',
    descriptor: { adapterId: 'codex' },
    userDataDir: userData,
    command: process.execPath,
    mcpBinPath: '/app/bin/openbot-mcp',
    electronRunAsNode: true,
  });
  t.after(() => lease2.close());
  assert.notEqual(lease1.token, lease2.token);

  // Strip volatile token/port across JSON serialization, structuredClone, and spread.
  const srv1 = JSON.parse(JSON.stringify(lease1.mcpServers[0]));
  const srv2 = structuredClone({
    ...lease2.mcpServers[0],
    env: [...lease2.mcpServers[0].env, { name: 'OPENBOT_CLI_BRIDGE_PORT', value: '51234' }],
  });
  const id1 = stableOpenBotMcpIdentity(srv1, { ...lease1.sessionIdentity, token: lease1.token, port: 11111 });
  const id2 = stableOpenBotMcpIdentity(srv2, { ...lease2.sessionIdentity, token: lease2.token, port: 22222 });
  assert.deepEqual(id1, id2);
  assert.deepEqual(sanitizeMcpServerForIdentity(srv1), sanitizeMcpServerForIdentity(srv2));

  const manualCfg = createOpenBotMcpServerConfig({
    userDataDir: userData,
    delegationToken: lease2.token,
    command: process.execPath,
    mcpBinPath: '/app/bin/openbot-mcp',
  });
  assert.equal(manualCfg.name, 'openbot_mcp');
});

test('runWithDelegationContext isolates async contexts cleanly', async () => {
  assert.equal(getActiveDelegationContext(), null);
  const [a, b] = await Promise.all([
    runWithDelegationContext({ parentThreadId: 't-1', chain: [{ kind: 'session', id: 't-1' }] }, async () => {
      await new Promise(r => setTimeout(r, 10));
      return getActiveDelegationContext()?.parentThreadId;
    }),
    runWithDelegationContext({ parentThreadId: 't-2', chain: [{ kind: 'session', id: 't-2' }] }, async () => {
      await new Promise(r => setTimeout(r, 5));
      return getActiveDelegationContext()?.parentThreadId;
    }),
  ]);
  assert.equal(a, 't-1');
  assert.equal(b, 't-2');
  assert.equal(getActiveDelegationContext(), null);
});

test('assertCanDelegate detects Omini A2 cycles across differing rootIds with symlink/subdir cwd overlap and external conflict checkers', t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-a2-cwd-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo');
  const sub = path.join(repo, 'packages', 'app');
  const symlinkRepo = path.join(base, 'repo-symlink');
  fs.mkdirSync(sub, { recursive: true });
  fs.symlinkSync(repo, symlinkRepo);

  assert.equal(pathsOverlap(repo, symlinkRepo), true);
  assert.equal(pathsOverlap(repo, sub), true);
  assert.equal(pathsOverlap(sub, symlinkRepo), true);

  // 3D-symlink-root: differing rootIds still fail when canonical cwds overlap.
  const chainWithRootAndCwd = [
    { kind: 'session', id: 't1', adapterId: 'codex', rootId: 'root-1', cwd: repo },
    { kind: 'bot', id: 'bot-a' },
  ];
  assert.throws(
    () => assertCanDelegate({
      chain: chainWithRootAndCwd,
      targetNode: { kind: 'session', id: 't2', adapterId: 'codex', rootId: 'root-symlink', cwd: symlinkRepo },
    }),
    { code: 'DELEGATION_CYCLE_FORBIDDEN' }
  );

  // 3B2 & 3E-subdir-cwd: child session without rootId targeting subdir or symlink is rejected.
  assert.throws(
    () => assertCanDelegate({
      chain: chainWithRootAndCwd,
      targetNode: { kind: 'session', id: 'local-sub', adapterId: 'codex', cwd: sub },
    }),
    { code: 'DELEGATION_CYCLE_FORBIDDEN' }
  );

  // WorktreeLockRegistry external conflict checker blocks write overlap and exempts readOnly.
  const locks = new WorktreeLockRegistry();
  let unresolvedActive = true;
  const unregister = locks.registerExternalConflictChecker(({ realCwd }) =>
    unresolvedActive && pathsOverlap(realCwd, repo) ? { ownerId: 'run_unknown', threadId: 't_unknown' } : null
  );
  assert.equal(locks.hasOverlap(sub), true);
  assert.equal(locks.hasOverlap(sub, { readOnly: true }), false);
  assert.throws(() => locks.acquire({ realCwd: symlinkRepo, readOnly: false }), { code: 'UW_WORKTREE_BUSY' });
  const ro = locks.acquire({ realCwd: symlinkRepo, readOnly: true });
  ro.release();
  unregister();
  assert.equal(locks.hasOverlap(sub), false);
});

test('assertCanDelegate exempts only explicit readOnlyApiSession=true sessions from (adapterId, rootId/cwd) cycle and never bare adapterId strings (R2 Iter3)', () => {
  // Hop 1 -> Hop 2 -> Hop 3 succeed for explicit readOnlyApiSession: true on the same rootId and cwd.
  const hop1 = assertCanDelegate({
    chain: [],
    targetNode: { kind: 'session', id: 'thread-1', adapterId: 'dsh', rootId: 'root-1', cwd: '/tmp/repo-a', readOnlyApiSession: true },
  });
  const hop2 = assertCanDelegate({
    chain: hop1,
    targetNode: { kind: 'session', id: 'thread-2', adapterId: 'dsh', rootId: 'root-1', cwd: '/tmp/repo-a', readOnlyApiSession: true },
  });
  const hop3 = assertCanDelegate({
    chain: hop2,
    targetNode: { kind: 'session', id: 'thread-3', adapterId: 'default', rootId: 'root-1', cwd: '/tmp/repo-a', readOnlyApiSession: true },
  });
  assert.equal(hop3.length, 3);
  assert.equal(hop1[0].readOnlyApiSession, true);

  // Hop 3 -> Hop 4 still hits MAX_DELEGATION_DEPTH = 3.
  assert.throws(
    () => assertCanDelegate({
      chain: hop3,
      targetNode: { kind: 'session', id: 'thread-4', adapterId: 'dsh', rootId: 'root-1', cwd: '/tmp/repo-a', readOnlyApiSession: true },
    }),
    { code: 'DELEGATION_DEPTH_EXCEEDED' }
  );

  // Exact (kind, id) re-entry still blocked even with readOnlyApiSession: true.
  assert.throws(
    () => assertCanDelegate({
      chain: hop2,
      targetNode: { kind: 'session', id: 'thread-1', adapterId: 'dsh', rootId: 'root-1', cwd: '/tmp/repo-a', readOnlyApiSession: true },
    }),
    { code: 'DELEGATION_CYCLE_FORBIDDEN' }
  );

  // Explicit readOnlyApiSession: true works for API pi / legacy too.
  const piApiHop = assertCanDelegate({
    chain: [{ kind: 'session', id: 't-pi-api-1', adapterId: 'pi', rootId: 'root-1', cwd: '/tmp/repo-a', readOnlyApiSession: true }],
    targetNode: { kind: 'session', id: 't-pi-api-2', adapterId: 'pi', rootId: 'root-1', cwd: '/tmp/repo-a', readOnlyApiSession: true },
  });
  assert.equal(piApiHop.length, 2);
  const legacyApiHop = assertCanDelegate({
    chain: [{ kind: 'session', id: 't-leg-1', adapterId: 'legacy', rootId: 'root-1', cwd: '/tmp/repo-a', readOnlyApiSession: true }],
    targetNode: { kind: 'session', id: 't-leg-2', adapterId: 'legacy', rootId: 'root-1', cwd: '/tmp/repo-a', readOnlyApiSession: true },
  });
  assert.equal(legacyApiHop.length, 2);

  // Read-only API pi ancestor does not falsely collide with first native pi session, while a second native pi session is blocked.
  const firstNativePi = assertCanDelegate({
    chain: [{ kind: 'session', id: 't-pi-api-1', adapterId: 'pi', rootId: 'root-1', cwd: '/tmp/repo-a', readOnlyApiSession: true }],
    targetNode: { kind: 'session', id: 't-pi-cli-1', adapterId: 'pi', rootId: 'root-1', cwd: '/tmp/repo-a' },
  });
  assert.equal(firstNativePi.length, 2);
  assert.throws(
    () => assertCanDelegate({
      chain: firstNativePi,
      targetNode: { kind: 'session', id: 't-pi-cli-2', adapterId: 'pi', rootId: 'root-1', cwd: '/tmp/repo-a' },
    }),
    { code: 'DELEGATION_CYCLE_FORBIDDEN' }
  );

  // Without explicit readOnlyApiSession: true, bare adapterId strings (including pi, dsh, legacy, default, api:evil, codex, claude, opencode) MUST trigger cycle detection!
  for (const bareId of ['pi', 'dsh', 'legacy', 'default', 'api:evil', 'codex', 'claude', 'opencode']) {
    assert.throws(
      () => assertCanDelegate({
        chain: [{ kind: 'session', id: `t-${bareId}-1`, adapterId: bareId, rootId: 'root-1', cwd: '/tmp/repo-a' }],
        targetNode: { kind: 'session', id: `t-${bareId}-2`, adapterId: bareId, rootId: 'root-1', cwd: '/tmp/repo-a' },
      }),
      { code: 'DELEGATION_CYCLE_FORBIDDEN' },
      `bare adapterId=${bareId} without readOnlyApiSession=true must be rejected`
    );
  }

  // Non-boolean readOnlyApiSession fails validation.
  assert.throws(
    () => assertCanDelegate({
      chain: [],
      targetNode: { kind: 'session', id: 't-bad', adapterId: 'dsh', readOnlyApiSession: 'true' },
    }),
    { code: 'DELEGATION_INVALID_NODE' }
  );
});
