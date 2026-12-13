'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createAgSetWorkspace } = require('../src/ag-set-workspace');
const { filesystemIdentity } = require('../src/fs-identity');

const actions = Object.fromEntries(['read', 'propose', 'apply', 'status'].map(name => [name, `workspace.execution-${name}`]));
const readOnlyScope = { access: 'read-only', appliesTo: 'next-personal-chat' };

function fixture(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-set-workspace-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const stateFile = path.join(folder, 'state.json');
  const roots = new Map();
  const unlisted = new Set();
  let primary = 'main';
  let clock = 10_000;
  let catalogReads = 0;
  function register(id, name = id) {
    const canonicalPath = path.join(folder, id);
    fs.mkdirSync(canonicalPath);
    fs.writeFileSync(path.join(canonicalPath, 'example.txt'), name);
    const root = {
      id, name, canonicalPath, path: canonicalPath, hostId: 'local', status: 'online', locatorRevision: 1,
      filesystemIdentity: filesystemIdentity(fs.statSync(canonicalPath, { bigint: true })),
      authorizationRef: { sourceType: 'native-directory-dialog', storeId: 'desktop', nativeId: id }
    };
    roots.set(id, root);
    return root;
  }
  const project = register('root-project', 'Project');
  const elsewhere = register('root-everywhere', 'Other project');
  function create() {
    return createAgSetWorkspace({
      stateFile,
      eligible: botId => primary === botId,
      listRoots: () => { catalogReads++; return [...roots.values()].filter(root => !unlisted.has(root.id)); },
      resolveRoot: rootId => roots.get(rootId),
      submittedChatSourceIds: () => ['old-queued'],
      now: () => clock
    });
  }
  const service = create();
  function ctx(botId = 'main', overrides = {}) {
    return { actor: { botId, spaceId: null, mode: 'private' }, assertAuthorized: () => true, ...overrides };
  }
  const call = (action, args = {}, context = ctx()) => service.run(actions[action], args, context);
  async function propose(rootId = project.id, context = ctx()) {
    const { snapshot } = await call('read', {}, context);
    const proposal = await call('propose', { rootId, expectedRevision: snapshot.revision }, context);
    return { proposalId: proposal.proposalId };
  }
  return { folder, stateFile, service, create, ctx, call, register, propose, project, elsewhere, unlisted,
    catalogReads: () => catalogReads,
    setPrimary: botId => { primary = botId; }, setClock: value => { clock = value; } };
}

test('uses the SDK proposal, trusted preview, atomic original receipt, and one-run claim', async t => {
  const f = fixture(t);
  const { snapshot, roots, target, settingId } = await f.call('read');
  assert.deepEqual(snapshot, { value: null, revision: '0', activation: 'effective' });
  assert.deepEqual(roots, [{ rootId: f.project.id, label: 'Project' }, { rootId: f.elsewhere.id, label: 'Other project' }]);
  assert.deepEqual(target, { appId: 'bot-studio', scope: 'workspace', targetId: 'personal:main' });
  assert.equal(settingId, 'workspace.execution-root');
  assert.equal(fs.existsSync(f.stateFile), false);
  const proposed = await f.call('propose', { rootId: f.project.id, expectedRevision: snapshot.revision });
  assert.equal(proposed.state, 'awaiting_confirmation');
  assert.deepEqual(proposed.before, snapshot);
  assert.deepEqual(proposed.proposedValue, { rootId: f.project.id, ...readOnlyScope });
  assert.equal(JSON.stringify(proposed).includes(f.folder), false);
  const args = { proposalId: proposed.proposalId };
  assert.deepEqual(proposed.nextAction, { actionId: actions.apply, json: JSON.stringify(args) });
  assert.deepEqual(await f.service.preview(args, f.ctx()), {
    state: 'awaiting_confirmation', rootId: f.project.id, label: 'Project', canonicalPath: f.project.canonicalPath
  });
  assert.equal(f.service.claim({ botId: 'main', sourceMessageId: 'new-chat', runId: 'before-approval' }), null);
  let approvals = 0;
  const committed = await f.call('apply', args, f.ctx('main', { hostBeforeCommit: () => { approvals++; } }));
  assert.equal(approvals, 1);
  assert.equal(committed.state, 'committed');
  assert.equal(committed.activationStatus, 'pending');
  assert.equal(committed.snapshot.activation, 'pending');
  assert.deepEqual(committed.snapshot.value, proposed.proposedValue);
  const saved = JSON.parse(fs.readFileSync(f.stateFile, 'utf8'));
  assert.equal(saved.selections.main.pending.proposalId, args.proposalId);
  assert.deepEqual(saved.receipts[args.proposalId].receipt.snapshot, committed.snapshot);

  const reopened = f.create();
  f.setClock(9_000);
  assert.equal(reopened.claim({ botId: 'main', runId: 'old-queued', sourceMessageId: 'old-queued' }), null);
  assert.deepEqual(await reopened.run(actions.apply, args, f.ctx()), committed);
  assert.deepEqual(await reopened.preview(args, f.ctx()), { state: 'committed' });
  assert.equal(reopened.claim({ botId: 'other', sourceMessageId: 'new-chat', runId: 'unrelated' }), null);
  const claims = await Promise.all(['a', 'b'].map(async runId => f.create().claim({ botId: 'main', runId, sourceMessageId: 'new-chat' })));
  assert.equal(claims.filter(Boolean).length, 1);
  const claim = claims.find(Boolean);
  assert.equal(claim.rootId, f.project.id);
  const priorCatalogReads = f.catalogReads();
  const scope = claim.scope();
  assert.deepEqual(scope, { botId: 'main', cwd: f.project.canonicalPath, boundRootPath: f.project.canonicalPath });
  assert.equal(fs.readFileSync(path.join(scope.cwd, 'example.txt'), 'utf8'), 'Project');
  assert.equal(f.catalogReads(), priorCatalogReads);
  assert.deepEqual(await f.call('status', args), { ...committed, activationStatus: 'claimed' });
  assert.deepEqual(await f.call('apply', args), { ...committed, activationStatus: 'claimed' });
  const latest = (await f.call('read')).snapshot;
  assert.equal(latest.value, null);
  assert.notEqual(latest.revision, committed.snapshot.revision);
});

test('rejects malformed requests, unlisted or unauthorized roots, and cross-Bot or workspace contexts', async t => {
  const f = fixture(t);
  const foreignRoot = f.register('root-foreign');
  const remote = f.register('root-remote');
  const revoked = f.register('root-revoked');
  const ungranted = f.register('root-ungranted');
  f.unlisted.add(foreignRoot.id);
  remote.hostId = 'another-host';
  revoked.status = 'revoked';
  ungranted.authorizationRef = null;
  assert.deepEqual((await f.call('read')).roots.map(root => root.rootId), [f.project.id, f.elsewhere.id]);
  for (const rootId of [foreignRoot.id, remote.id, revoked.id, ungranted.id, 'missing']) {
    await assert.rejects(f.call('propose', { rootId, expectedRevision: '0' }), { code: 'SETTINGS_UNAVAILABLE' });
  }
  for (const args of [null, [], { rootId: '/tmp', expectedRevision: '0' }, { rootId: f.project.id, expectedRevision: 0 },
    { rootId: f.project.id, expectedRevision: '0', mode: 'write' }, { rootId: f.project.id },
    { rootId: f.project.id, expectedRevision: '0', botId: 'different' }]) {
    await assert.rejects(f.call('propose', args), { code: 'SETTINGS_INVALID' });
  }
  await assert.rejects(f.call('propose', { get rootId() { throw new Error('unexpected getter'); }, expectedRevision: '0' }),
    { code: 'SETTINGS_INVALID' });
  await assert.rejects(f.call('apply', { proposalId: 'not-a-uuid' }), { code: 'SETTINGS_INVALID' });
  await assert.rejects(f.call('read', {}, f.ctx('main', { actor: { botId: 'main', spaceId: 'org', mode: 'private' } })),
    { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(f.call('read', {}, f.ctx('other')), { code: 'SETTINGS_SCOPE_DENIED' });
  const args = await f.propose();
  f.setPrimary('other');
  for (const action of ['apply', 'status']) {
    await assert.rejects(f.call(action, args, f.ctx('other')), { code: 'SETTINGS_UNAVAILABLE' });
  }
  await assert.rejects(f.service.preview(args, f.ctx('other')), { code: 'SETTINGS_UNAVAILABLE' });
  assert.equal(f.service.claim({ botId: 'main', sourceMessageId: 'new-chat', runId: 'former-primary' }), null);
});

test('declined, expired and stale proposals grant zero access', async t => {
  const f = fixture(t);
  const declined = await f.propose();
  assert.equal((await f.service.decline(declined, f.ctx())).state, 'declined');
  assert.equal((await f.call('apply', declined)).state, 'declined');
  const expired = await f.propose();
  f.setClock(310_000);
  assert.deepEqual(await f.service.preview(expired, f.ctx()), { state: 'expired' });
  assert.equal((await f.call('apply', expired)).state, 'expired');
  assert.equal(f.service.claim({ botId: 'main', sourceMessageId: 'new-chat', runId: 'no-selection' }), null);

  const stale = await f.propose();
  const winner = await f.propose(f.elsewhere.id);
  assert.equal((await f.call('apply', winner)).state, 'committed');
  assert.equal((await f.call('apply', stale)).state, 'conflict');
  assert.equal((await f.call('status', stale)).state, 'conflict');
  await assert.rejects(f.call('propose', { rootId: f.project.id, expectedRevision: '0' }), { code: 'STALE_REVISION' });
  const replacement = await f.propose();
  assert.equal((await f.call('apply', replacement)).state, 'committed');
  assert.equal((await f.call('status', winner)).activationStatus, 'superseded');
  assert.equal(f.service.claim({ botId: 'main', sourceMessageId: 'new-chat', runId: 'winning-selection' }).rootId, f.project.id);
});

test('approval race rejects withdrawn authority and rechecks registration identity at commit', async t => {
  const f = fixture(t);
  const args = await f.propose();
  const abort = new AbortController();
  let entered;
  let release;
  const awaiting = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const apply = f.call('apply', args, f.ctx('main', { signal: abort.signal, hostBeforeCommit: () => { entered(); return gate; } }));
  await awaiting;
  abort.abort();
  release();
  await assert.rejects(apply, { code: 'ABORTED' });
  assert.equal((await f.call('status', args)).state, 'awaiting_confirmation');
  assert.equal(f.service.claim({ botId: 'main', sourceMessageId: 'new-chat', runId: 'withdrawn' }), null);

  assert.equal((await f.service.preview(args, f.ctx())).canonicalPath, f.project.canonicalPath);
  const denied = await f.call('apply', args, f.ctx('main', { hostBeforeCommit() { f.project.locatorRevision++; } }));
  assert.equal(denied.state, 'denied');
  assert.equal((await f.call('status', args)).state, 'denied');
  assert.equal(f.service.claim({ botId: 'main', sourceMessageId: 'new-chat', runId: 'rotated' }), null);
});

test('an interrupted ready decision requires a fresh native confirmation after reopening', async t => {
  const f = fixture(t);
  const args = await f.propose();
  const abort = new AbortController();
  await assert.rejects(f.call('apply', args, f.ctx('main', {
    signal: abort.signal,
    assertAuthorized() {
      const state = JSON.parse(fs.readFileSync(f.stateFile, 'utf8'));
      if (state.proposals[args.proposalId].state === 'ready') abort.abort();
      return !abort.signal.aborted;
    }
  })), { code: 'SETTINGS_SCOPE_DENIED' });
  assert.equal((await f.call('status', args)).state, 'ready');
  assert.equal(f.service.claim({ botId: 'main', sourceMessageId: 'new-chat', runId: 'interrupted' }), null);
  const reopened = f.create();
  assert.deepEqual(await reopened.preview(args, f.ctx()), {
    state: 'awaiting_confirmation', rootId: f.project.id, label: 'Project', canonicalPath: f.project.canonicalPath
  });
  assert.equal((await reopened.run(actions.apply, args, f.ctx())).state, 'committed');
});

test('concurrent approval retries share the original receipt and cannot reactivate consumption', async t => {
  const f = fixture(t);
  const args = await f.propose();
  const outcomes = await Promise.all([f.call('apply', args), f.create().run(actions.apply, args, f.ctx())]);
  assert.ok(outcomes.some(result => result.state === 'committed'));
  assert.ok(outcomes.every(result => ['committed', 'unknown'].includes(result.state)));
  const committed = await f.call('status', args);
  assert.equal(committed.state, 'committed');
  assert.ok(f.service.claim({ botId: 'main', sourceMessageId: 'new-chat', runId: 'first' }));
  const retry = await f.call('apply', args);
  assert.deepEqual(retry, { ...committed, activationStatus: 'claimed' });
  assert.equal(f.service.claim({ botId: 'main', sourceMessageId: 'new-chat', runId: 'second' }), null);
});

test('a revoked binding cannot activate, and a claimed directory replaced on disk cannot be reused', async t => {
  const f = fixture(t);
  const revoked = await f.propose(f.elsewhere.id);
  await f.call('apply', revoked);
  f.elsewhere.status = 'revoked';
  assert.equal((await f.call('status', revoked)).activationStatus, 'unavailable');
  assert.equal((await f.call('read')).snapshot.value, null);
  assert.throws(() => f.service.claim({ botId: 'main', sourceMessageId: 'new-chat', runId: 'revoked' }), { code: 'SETTINGS_SCOPE_DENIED' });
  f.elsewhere.status = 'online';
  assert.equal((await f.call('status', revoked)).activationStatus, 'unavailable');
  assert.equal(f.service.claim({ botId: 'main', sourceMessageId: 'new-chat', runId: 'not-reactivated' }), null);

  const replaced = await f.propose();
  await f.call('apply', replaced);
  const claim = f.service.claim({ botId: 'main', sourceMessageId: 'new-chat', runId: 'real-chat' });
  assert.equal(claim.scope().cwd, f.project.canonicalPath);
  fs.renameSync(f.project.canonicalPath, path.join(f.folder, 'original'));
  fs.mkdirSync(f.project.canonicalPath);
  fs.writeFileSync(path.join(f.project.canonicalPath, 'example.txt'), 'replacement');
  assert.throws(claim.scope, { code: 'SETTINGS_SCOPE_DENIED' });
  assert.equal((await f.call('status', replaced)).activationStatus, 'unavailable');
  fs.rmSync(f.project.canonicalPath, { recursive: true });
  fs.renameSync(path.join(f.folder, 'original'), f.project.canonicalPath);
  assert.throws(claim.scope, { code: 'SETTINGS_SCOPE_DENIED' });
});
