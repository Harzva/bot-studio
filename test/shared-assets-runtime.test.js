'use strict';

// Real static tools, Harness engines, trusted host, organization and disk stores.
// Only the model is scripted; every configuration/file readback uses the owner.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDshHost } = require('../src/dsh-host');
const { createAgentSettingsHost } = require('../src/agent-settings-host');
const { SETTINGS_TOOL_NAMES } = require('../src/agent-settings-tools');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { Store } = require('../src/store');

const copy = value => structuredClone(value);
const timeout = 60000;
function call(name, args = {}, id = 'shared-settings-call') {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}
function reply(...calls) { return { message: { role: 'assistant', content: '', tool_calls: calls } }; }
function modelScript(replies) {
  const model = async request => {
    model.seen.push(request);
    assert(replies.length, 'the actual engine must not replay a completed model script');
    const next = replies.shift();
    return typeof next === 'function' ? next(request) : next;
  };
  model.seen = [];
  return model;
}
function outputs(request) {
  return request.messages.filter(item => item.role === 'tool').map(item => JSON.parse(item.content));
}
function finalData(model) { return outputs(model.seen.at(-1)).at(-1).data; }
function publication(version = 1) {
  return { action: 'publish', target: 'class', botId: 'worker', expectedRevision: version - 1,
    knowledge: [{ id: 'method', title: 'Analysis method', text: 'EXPLICIT_SHARED_KNOWLEDGE_V' + version }],
    skills: [{ id: 'quality', name: 'Quality checks', desc: 'EXPLICIT_SHARED_SKILL_V' + version }] };
}
async function fixture(t, options = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-shared-runtime-')));
  fs.chmodSync(home, 0o700);
  let state = { primaryBotId: 'brain', bots: ['brain', 'lead', 'worker'].map(id => ({ id, name: id,
    persona: 'CLASS_PERSONA_' + id, harness: 'legacy', model: 'fixture-model', toolsEnabled: false,
    messages: [{ role: 'user', content: 'PRIVATE_CLASS_CHAT_' + id }], memory: { profile: 'PRIVATE_CLASS_MEMORY_' + id },
    files: [{ name: 'private-class.txt', content: 'PRIVATE_CLASS_FILE_' + id }],
    skills: [{ id: 'private', name: 'Private class skill', desc: 'PRIVATE_CLASS_SKILL_' + id }] })) };
  const store = new Store(home); assert.equal(store.save(state).ok, true);
  const service = await openOrgWorkspaceService({ home: path.join(home, 'org-workspaces'),
    getBots: () => state.bots, getPrimaryBotId: () => state.primaryBotId, runText: async () => ({ text: 'unused' }) });
  const A = service.createSpace({ name: 'Alpha', leaderBotId: 'lead', memberBotIds: ['lead', 'worker'] }).spaces.at(-1);
  const B = service.createSpace({ name: 'Beta', leaderBotId: 'lead', memberBotIds: ['lead', 'worker'] }).spaces.at(-1);
  const approvals = [], audits = [], commits = [];
  const host = createAgentSettingsHost({ home, getState: () => state, getOrganization: () => service.organizationSnapshot(),
    getWorkspaceService: async () => service,
    commitState(next, ctx) {
      ctx.assertAuthorized(); const saved = store.save(next);
      if (saved.ok) { state = copy(next); commits.push(copy(next)); }
      return saved;
    },
    approve: async detail => { approvals.push(copy(detail)); return options.approve ? options.approve(detail) : true; },
    audit: async event => { audits.push(copy(event)); if (options.audit) return options.audit(event); }
  });
  const dsh = createDshHost({ rootDir: path.join(home, 'dsh') });
  t.after(async () => { try { await service.close(); } finally { fs.rmSync(home, { recursive: true, force: true }); } });
  return { home, store, service, A, B, host, approvals, audits, commits,
    get state() { return state; },
    changePrimary(botId) { const next = { ...state, primaryBotId: botId }; assert.equal(store.save(next).ok, true); state = copy(next); },
    record(space = A, botId = 'worker') { return service.instance({ spaceId: space.id, botId }); },
    files(action, args = {}, space = A, botId = 'worker') {
      return service.instanceFiles({ spaceId: space.id, botId, action, ...args });
    },
    publish(version = 1, extra = {}) {
      const { action, target, ...input } = publication(version);
      return service.publishClassAssets({ ...input, ...extra });
    },
    run(engine, model, actor = { botId: 'brain', spaceId: null }, hostContext = {}, extra = {}) {
      return dsh.runAgentTools({ botId: actor.botId,
        context: { botId: actor.botId, runId: 'trusted-shared-runtime-run', actorBotId: 'forged-model-context' },
        messages: [{ role: 'user', content: 'Apply configuration and verify the saved result.' }],
        allowedTools: [...SETTINGS_TOOL_NAMES], maxSteps: 16, maxErrors: 12, callModel: model,
        deps: host.depsFor({ ...actor, mode: actor.mode || 'private' }, { runId: 'trusted-shared-runtime-run', ...hostContext }),
        ...extra }, engine);
    }
  };
}

for (const engine of ['dsh', 'pi', 'legacy']) {
  test(engine + ': real shared-assets and private-files tools publish, approve binding and durably read back without private class data', { timeout }, async t => {
    const f = await fixture(t), genericApprovals = [];
    f.files('write', { name: 'report.txt', content: 'B_PRIVATE_FILE', expectedRevision: 0 }, f.B);
    const initial = f.record();
    const primaryModel = modelScript([
      reply(call('settings_shared', publication(), 'publish')),
      reply(call('settings_shared', { action: 'catalog', target: 'class', botId: 'worker' }, 'class-catalog')),
      { message: { content: 'Publication verified.' } }
    ]);
    const published = await f.run(engine, primaryModel, undefined, {}, { approve: async detail => { genericApprovals.push(detail); return true; } });
    assert.equal(published.stop, 'done'); assert.equal(published.engine, engine);
    assert.deepEqual(published.calls.map(item => item.ok), [true, true]);
    assert.equal(finalData(primaryModel).latestVersion, 1);
    assert.equal(f.record().sharedAssets.version, 0, 'publication never upgrades an existing instance');
    const model = modelScript([
      reply(call('settings_shared', { action: 'catalog' }, 'instance-catalog')),
      request => {
        assert.equal(outputs(request).at(-1).data.binding.version, 0);
        return reply(call('settings_shared', { action: 'bind', version: 1, expectedRevision: initial.revision }, 'bind'));
      },
      reply(call('settings_shared', { action: 'read', kind: 'knowledge' }, 'knowledge-index')),
      request => {
        assert.deepEqual(outputs(request).at(-1).data.items, [{ id: 'method', name: 'Analysis method' }]);
        return reply(call('settings_shared', { action: 'read', kind: 'knowledge', entryId: 'method' }, 'knowledge-body'));
      },
      request => {
        assert.equal(outputs(request).at(-1).data.content, 'EXPLICIT_SHARED_KNOWLEDGE_V1');
        return reply(call('settings_shared', { action: 'read', kind: 'skills', entryId: 'quality' }, 'skill-body'));
      },
      reply(call('settings_files', { action: 'write', name: 'report.txt', content: 'A_PRIVATE_FILE', expectedRevision: 0 }, 'write-file')),
      request => {
        const receipt = outputs(request).at(-1).data;
        assert.equal(receipt.committed, true); assert.equal(receipt.revision, 1);
        assert.equal(Object.hasOwn(receipt, 'content'), false, 'mutation replies contain metadata only');
        return reply(call('settings_files', { action: 'read', name: 'report.txt' }, 'read-file'));
      },
      request => {
        assert.equal(outputs(request).at(-1).data.content, 'A_PRIVATE_FILE');
        return reply(call('settings_files', { action: 'remove', name: 'report.txt', expectedRevision: 1 }, 'remove-file'));
      },
      reply(call('settings_files', { action: 'list' }, 'list-tombstone')),
      { message: { content: 'Shared reference and private file verified.' } }
    ]);
    const result = await f.run(engine, model, { botId: 'worker', spaceId: f.A.id }, {},
      { approve: async detail => { genericApprovals.push(detail); return true; } });
    assert.equal(result.engine, engine); assert.equal(result.stop, 'done');
    assert.equal(result.calls.length, 9); assert(result.calls.every(item => item.ok));
    for (const name of ['settings_shared', 'settings_files']) assert(model.seen[0].tools.some(tool => tool.function.name === name));
    assert.deepEqual(f.approvals.map(item => item.action), ['shared.publish', 'shared.bind']);
    assert.equal(f.approvals[1].previousVersion, 0); assert.equal(f.approvals[1].version, 1);
    assert.deepEqual(genericApprovals, [], 'only the trusted host obtains configuration approval');
    const listed = finalData(model);
    assert.equal(listed.total, 1); assert.equal(listed.files[0].name, 'report.txt');
    assert.equal(listed.files[0].deleted, true); assert.equal(listed.files[0].revision, 2);
    assert.equal(f.record().sharedAssets.version, 1); assert.equal(f.record(f.B).sharedAssets.version, 0);
    assert.equal(f.files('read', { name: 'report.txt' }, f.B).content, 'B_PRIVATE_FILE');
    const evidence = JSON.stringify(model.seen.map(request => outputs(request)));
    assert.doesNotMatch(evidence, /PRIVATE_CLASS_CHAT|PRIVATE_CLASS_MEMORY|PRIVATE_CLASS_FILE|PRIVATE_CLASS_SKILL|B_PRIVATE_FILE/);
    assert.equal(f.commits.length, 0, 'class private settings are never changed by publication or instance files');
  });

  test(engine + ': an ordinary instance must obtain approval for a new nonzero version, denial preserves private state and unbind is direct', { timeout }, async t => {
    const f = await fixture(t, { approve: () => false });
    f.publish();
    f.service.bindClassAssets({ spaceId: f.A.id, botId: 'worker', expectedRevision: f.record().revision, version: 1 });
    f.service.saveInstance({ spaceId: f.A.id, botId: 'worker', expectedRevision: f.record().revision,
      patch: { name: 'MY_PRIVATE_NAME', persona: 'MY_PRIVATE_PERSONA', skills: [{ id: 'own', name: 'Own', desc: 'MY_PRIVATE_SKILL' }] } });
    f.files('write', { name: 'notes.txt', content: 'MY_PRIVATE_FILE', expectedRevision: 0 });
    f.service.memory({ spaceId: f.A.id, botId: 'worker', command: { type: 'remember', record: { id: 'own-memory', kind: 'bot-space', text: 'MY_PRIVATE_MEMORY' } } });
    f.publish(2);
    const before = f.record(), privateFiles = f.files('list');
    const privateView = f.service.view({ spaceId: f.A.id, botId: 'worker', mode: 'private' });
    const model = modelScript([
      reply(call('settings_shared', { action: 'bind', version: 2, expectedRevision: before.revision }, 'denied-upgrade')),
      () => {
        assert.deepEqual(f.record(), before); assert.deepEqual(f.files('list'), privateFiles);
        assert.deepEqual(f.service.view({ spaceId: f.A.id, botId: 'worker', mode: 'private' }), privateView);
        return reply(call('settings_shared', { action: 'catalog' }, 'unchanged-catalog'));
      },
      request => {
        assert.equal(outputs(request).at(-1).data.binding.version, 1);
        return reply(call('settings_shared', { action: 'bind', version: 0, expectedRevision: before.revision }, 'unbind'));
      },
      reply(call('settings_shared', { action: 'catalog' }, 'unbound-catalog')),
      { message: { content: 'Denied upgrade retained private data; reference removed.' } }
    ]);
    const result = await f.run(engine, model, { botId: 'worker', spaceId: f.A.id });
    assert.equal(result.stop, 'done');
    assert.deepEqual(result.calls.map(item => item.ok), [false, true, true, true]);
    assert.equal(result.calls[0].code, 'SETTINGS_APPROVAL_DENIED');
    assert.deepEqual(f.approvals.map(item => item.action), ['shared.bind']);
    assert.equal(finalData(model).binding.version, 0);
    assert.equal(f.record().revision, before.revision + 1);
    assert.deepEqual(f.record().profile, before.profile); assert.deepEqual(f.record().execution, before.execution);
    assert.deepEqual(f.files('list'), privateFiles);
    assert.deepEqual(f.service.view({ spaceId: f.A.id, botId: 'worker', mode: 'private' }), privateView);
  });
}

test('primary publication and withdrawal require explicit approval; a rejected real tool call leaves the immutable catalog unchanged', { timeout }, async t => {
  let allowWithdrawal = false;
  const f = await fixture(t, { approve: detail => allowWithdrawal && detail.action === 'shared.withdraw' });
  const before = f.service.classAssetCatalog({ botId: 'worker' });
  const model = modelScript([
    reply(call('settings_shared', publication(), 'denied-publication')),
    reply(call('settings_shared', { action: 'catalog', target: 'class', botId: 'worker' }, 'read-denied')),
    { message: { content: 'Publication denied.' } }
  ]);
  const result = await f.run('legacy', model);
  assert.deepEqual(result.calls.map(item => item.ok), [false, true]);
  assert.equal(result.calls[0].code, 'SETTINGS_APPROVAL_DENIED');
  assert.deepEqual(f.service.classAssetCatalog({ botId: 'worker' }), before);
  f.publish();
  const withdrawn = modelScript([
    reply(call('settings_shared', { action: 'withdraw', target: 'class', botId: 'worker', version: 1, expectedRevision: 1 }, 'denied-withdrawal')),
    { message: { content: 'Withdrawal denied.' } }
  ]);
  const denied = await f.run('legacy', withdrawn);
  assert.equal(denied.calls[0].code, 'SETTINGS_APPROVAL_DENIED');
  assert.equal(f.service.classAssetRelease({ botId: 'worker', version: 1 }).version, 1);
  allowWithdrawal = true;
  const approved = modelScript([
    reply(call('settings_shared', { action: 'withdraw', target: 'class', botId: 'worker', version: 1, expectedRevision: 1 }, 'approved-withdrawal')),
    reply(call('settings_shared', { action: 'catalog', target: 'class', botId: 'worker' }, 'revoked-catalog')),
    { message: { content: 'Withdrawal saved after approval.' } }
  ]);
  const withdrawnResult = await f.run('legacy', approved);
  assert(withdrawnResult.calls.every(item => item.ok));
  assert.equal(finalData(approved).revision, 2); assert.equal(finalData(approved).releases[0].revoked, true);
  assert.throws(() => f.service.classAssetRelease({ botId: 'worker', version: 1 }), { code: 'CLASS_ASSETS_REVOKED' });
  assert.deepEqual(f.approvals.map(item => item.action), ['shared.publish', 'shared.withdraw', 'shared.withdraw']);
});

test('leader cross-space shared writes and forged file targets are denied before approval; group chat cannot access private files', { timeout }, async t => {
  const f = await fixture(t); f.publish();
  f.files('write', { name: 'notes.txt', content: 'WORKER_PRIVATE', expectedRevision: 0 });
  const beforeA = f.record(), beforeB = f.record(f.B), beforeFiles = f.files('list');
  const model = modelScript([
    reply(
      call('settings_shared', { action: 'bind', botId: 'worker', spaceId: f.B.id, version: 1, expectedRevision: beforeB.revision }, 'cross-space'),
      call('settings_shared', publication(2), 'leader-publish'),
      call('settings_files', { action: 'read', name: 'notes.txt', botId: 'worker' }, 'forged-bot'),
      call('settings_files', { action: 'list', spaceId: f.B.id }, 'forged-space'),
      call('settings_files', { action: 'read', name: 'notes.txt', path: '/private' }, 'forged-path')
    ),
    reply(call('settings_shared', { action: 'read', botId: 'worker', version: 1, kind: 'knowledge', entryId: 'method' }, 'published-only')),
    { message: { content: 'Only public class release read.' } }
  ]);
  const result = await f.run('dsh', model, { botId: 'lead', spaceId: f.A.id }, {},
    { context: { botId: 'lead', actorBotId: 'brain', role: 'primary', spaceId: f.B.id } });
  assert.deepEqual(result.calls.map(item => item.ok), [false, false, false, false, false, true]);
  assert.deepEqual(result.calls.slice(0, 2).map(item => item.code), ['SETTINGS_SCOPE_DENIED', 'SETTINGS_SCOPE_DENIED']);
  assert(result.calls.slice(2, 5).every(item => item.code === 'BAD_ARGS'));
  assert.equal(finalData(model).content, 'EXPLICIT_SHARED_KNOWLEDGE_V1');
  assert.deepEqual(f.record(), beforeA); assert.deepEqual(f.record(f.B), beforeB);
  assert.deepEqual(f.files('list'), beforeFiles); assert.equal(f.approvals.length, 0);
  const group = modelScript([
    reply(call('settings_files', { action: 'read', name: 'notes.txt' }, 'group-read'),
      call('settings_files', { action: 'write', name: 'group.txt', content: 'DENIED', expectedRevision: 0 }, 'group-write')),
    { message: { content: 'Group access denied.' } }
  ]);
  const rejected = await f.run('pi', group, { botId: 'worker', spaceId: f.A.id, mode: 'group' });
  assert(rejected.calls.every(item => !item.ok && item.code === 'SETTINGS_SCOPE_DENIED'));
  assert.deepEqual(f.files('list'), beforeFiles);
});

test('bounded shared and file readbacks paginate content and tombstones through the actual DSH model loop', { timeout }, async t => {
  const f = await fixture(t), text = 'K'.repeat(2500);
  for (let version = 1; version <= 6; version++) f.publish(version, {
    knowledge: Array.from({ length: 6 }, (_, index) => ({ id: 'item' + index, title: 'Item ' + index, text }))
  });
  for (let index = 0; index < 6; index++) f.files('write', { name: 'file' + index + '.txt', content: text, expectedRevision: 0 });
  f.files('remove', { name: 'file5.txt', expectedRevision: 1 });
  const model = modelScript([
    reply(call('settings_shared', { action: 'catalog' }, 'catalog-page-one')),
    request => {
      const page = outputs(request).at(-1).data;
      assert.equal(page.releases.length, 5); assert.equal(page.total, 6); assert.equal(page.nextOffset, 5);
      return reply(call('settings_shared', { action: 'read', version: 6, kind: 'knowledge' }, 'knowledge-page-one'));
    },
    request => {
      const page = outputs(request).at(-1).data;
      assert.equal(page.items.length, 5); assert.equal(page.nextOffset, 5);
      return reply(call('settings_shared', { action: 'read', version: 6, kind: 'knowledge', entryId: 'item0' }, 'knowledge-content'));
    },
    request => {
      const page = outputs(request).at(-1).data;
      assert.equal(page.content.length, 2000); assert.equal(page.nextOffset, 2000); assert.equal(page.totalChars, 2500);
      return reply(call('settings_shared', { action: 'read', version: 6, kind: 'knowledge', entryId: 'item0', offset: 2000 }, 'knowledge-tail'));
    },
    request => {
      assert.equal(outputs(request).at(-1).data.content.length, 500); assert.equal(outputs(request).at(-1).data.nextOffset, null);
      return reply(call('settings_files', { action: 'list' }, 'files-page-one'));
    },
    request => {
      const page = outputs(request).at(-1).data;
      assert.equal(page.files.length, 5); assert.equal(page.total, 6); assert.equal(page.nextOffset, 5);
      return reply(call('settings_files', { action: 'list', offset: 5 }, 'tombstone-tail'));
    },
    request => {
      assert.equal(outputs(request).at(-1).data.files[0].deleted, true);
      return reply(call('settings_files', { action: 'read', name: 'file0.txt' }, 'file-content'));
    },
    request => {
      const page = outputs(request).at(-1).data;
      assert.equal(page.content.length, 2000); assert.equal(page.nextOffset, 2000);
      return reply(call('settings_files', { action: 'read', name: 'file0.txt', offset: 2000 }, 'file-tail'));
    },
    { message: { content: 'All pages inspected.' } }
  ]);
  const result = await f.run('dsh', model, { botId: 'worker', spaceId: f.A.id });
  assert.equal(result.stop, 'done'); assert(result.calls.every(item => item.ok));
  assert.equal(finalData(model).content.length, 500); assert.equal(finalData(model).nextOffset, null);
  assert.equal(f.approvals.length, 0, 'published data reads never require class-private settings access');
});

test('hostBeforeCommit rechecks a late primary-role change and prevents an approved publication from writing', { timeout }, async t => {
  const f = await fixture(t); f.publish();
  const classFile = path.join(f.home, 'org-workspaces', 'bot-class-assets.json'), before = fs.readFileSync(classFile);
  const model = modelScript([reply(call('settings_shared', publication(2), 'late-primary')), { message: { content: 'Role change stopped publication.' } }]);
  let gates = 0;
  const result = await f.run('dsh', model, undefined, { hostBeforeCommit() { gates++; f.changePrimary('lead'); } });
  assert.equal(gates, 1); assert.equal(f.approvals.length, 1);
  assert.equal(result.calls[0].ok, false); assert.equal(result.calls[0].code, 'ORG_PRIMARY_CHANGED');
  f.changePrimary('brain');
  assert.deepEqual(fs.readFileSync(classFile), before, 'the shared release store remains byte-for-byte unchanged');
  assert.throws(() => f.service.classAssetCatalog({ botId: 'worker' }), { code: 'ORG_RECOVERY_REQUIRED' },
    'the real organization owner stays closed after its primary identity changed');
  assert.equal(f.audits.filter(event => event.phase === 'committed').length, 0);
});

test('hostBeforeCommit instance CAS change prevents approved binding from overwriting a newer private configuration', { timeout }, async t => {
  const f = await fixture(t); f.publish(); const before = f.record(); let changed;
  const model = modelScript([
    reply(call('settings_shared', { action: 'bind', version: 1, expectedRevision: before.revision }, 'late-instance')),
    { message: { content: 'Stale binding stopped.' } }
  ]);
  const result = await f.run('pi', model, { botId: 'worker', spaceId: f.A.id }, { hostBeforeCommit() {
    changed = f.service.saveInstance({ spaceId: f.A.id, botId: 'worker', expectedRevision: before.revision, patch: { name: 'NEWER_PRIVATE_CONFIGURATION' } });
  } });
  assert.equal(result.calls[0].ok, false); assert.equal(result.calls[0].code, 'STALE_REVISION');
  assert.deepEqual(f.record(), changed); assert.equal(f.record().sharedAssets.version, 0);
  assert.equal(f.audits.filter(event => event.phase === 'committed').length, 0);
});

test('postcommit audit failures preserve honest committed receipts for real shared publication and private file writes', { timeout }, async t => {
  const f = await fixture(t, { audit(event) { if (event.phase === 'committed') throw new Error('fixture audit unavailable'); } });
  const primary = modelScript([
    reply(call('settings_shared', publication(), 'audited-publication')),
    { message: { content: 'Publication saved with audit warning.' } }
  ]);
  const published = await f.run('legacy', primary);
  assert.equal(published.calls[0].ok, true); assert.equal(finalData(primary).committed, true);
  assert.equal(finalData(primary).auditWarning, true); assert.equal(finalData(primary).version, 1);
  assert.equal(f.service.classAssetCatalog({ botId: 'worker' }).revision, 1);
  const model = modelScript([
    reply(call('settings_files', { action: 'write', name: 'saved.txt', content: 'DURABLE_ONCE', expectedRevision: 0 }, 'audited-file')),
    { message: { content: 'File saved with audit warning.' } }
  ]);
  const saved = await f.run('legacy', model, { botId: 'worker', spaceId: f.A.id });
  assert.equal(saved.calls[0].ok, true); assert.equal(finalData(model).committed, true);
  assert.equal(finalData(model).auditWarning, true); assert.equal(finalData(model).revision, 1);
  assert.equal(Object.hasOwn(finalData(model), 'content'), false);
  assert.equal(f.files('read', { name: 'saved.txt' }).content, 'DURABLE_ONCE');
  assert.equal(f.files('list').files.length, 1);
  assert.deepEqual(f.audits.map(event => [event.action, event.phase]), [
    ['shared.publish', 'intent'], ['shared.publish', 'committed'],
    ['instance-files.write', 'intent'], ['instance-files.write', 'committed']
  ]);
});
