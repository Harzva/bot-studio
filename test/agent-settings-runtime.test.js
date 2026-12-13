'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { fileURLToPath } = require('node:url');
const { createDshHost } = require('../src/dsh-host');
const { resolveDshRuntimeModule } = require('../src/dsh-module');
const { createAgentSettingsHost } = require('../src/agent-settings-host');
const { createAgentSettingsService } = require('../src/agent-settings-service');
const { createOwnerSettingsActions } = require('../src/agent-settings-owner-actions');
const { createSettingsCommitContext } = require('../src/agent-settings-commit-context');
const { SETTINGS_TOOL_NAMES } = require('../src/agent-settings-tools');
const { TOOLS, createToolPolicy } = require('../src/tools');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { Store } = require('../src/store');
const { Config } = require('../src/config');
const delegation = require('../src/delegation');

const copy = value => structuredClone(value);
const timeout = 60000;
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function call(name, args = {}, id = 'settings-call') {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}
function reply(...calls) { return { message: { role: 'assistant', content: '', tool_calls: calls } }; }
function modelScript(replies) {
  const model = async request => {
    model.seen.push(request);
    assert(replies.length, 'the real runtime must not replay the model after this script ends');
    const next = replies.shift();
    return typeof next === 'function' ? next(request) : next;
  };
  model.seen = [];
  return model;
}
function toolOutputs(request) {
  return request.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
}
async function fixture(t, options = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-settings-runtime-')));
  let state = { primaryBotId: 'brain', bots: ['brain', 'lead', 'worker'].map(id => ({ id, name: id,
    persona: 'ROLE_' + id, harness: 'legacy', toolsEnabled: false, containerEnabled: false,
    messages: [{ role: 'user', content: 'PRIVATE_CHAT' }], memory: { profile: 'PRIVATE_MEMORY' },
    skills: [{ id: 'evidence', name: 'Evidence', desc: 'Inspect competing explanations.' }] })) };
  const store = new Store(home);
  assert.equal(store.save(state).ok, true);
  const service = await openOrgWorkspaceService({ home: path.join(home, 'org-workspaces'),
    getBots: () => state.bots, getPrimaryBotId: () => state.primaryBotId, runText: async () => ({ text: 'unused' }) });
  const A = service.createSpace({ name: 'Alpha', leaderBotId: 'lead', memberBotIds: ['lead', 'worker'] }).spaces.at(-1);
  const B = service.createSpace({ name: 'Beta', leaderBotId: 'lead', memberBotIds: ['lead', 'worker'] }).spaces.at(-1);
  const approvals = [], commits = [];
  const host = createAgentSettingsHost({ home, getState: () => state, getOrganization: () => service.organizationSnapshot(),
    getWorkspaceService: async () => service,
    commitState(next, ctx) {
      ctx.assertAuthorized();
      const saved = store.save(next);
      if (saved.ok) { state = copy(next); commits.push(copy(next)); }
      return saved;
    },
    approve: async detail => { approvals.push(copy(detail)); return options.approve ? options.approve(detail) : true; }
  });
  const dsh = createDshHost({ rootDir: path.join(home, 'dsh') });
  t.after(async () => { await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, store, service, A, B, host, approvals, commits,
    get state() { return state; },
    run(engine, model, actor = { botId: 'brain', spaceId: null }, extra = {}) {
      return dsh.runAgentTools({ botId: actor.botId,
        context: { botId: actor.botId, runId: 'trusted-runtime-run', actorBotId: 'model-context-is-not-authority' },
        messages: [{ role: 'user', content: 'Apply and verify this configuration.' }],
        allowedTools: [...SETTINGS_TOOL_NAMES], maxSteps: 12, maxErrors: 10, callModel: model,
        deps: host.depsFor({ ...actor, mode: 'private' }, { runId: 'trusted-runtime-run' }), ...extra }, engine);
    }
  };
}

for (const engine of ['dsh', 'pi', 'legacy']) {
  test(engine + ': static settings tools execute the real model loop, host commit and durable readback; grants still need approval', { timeout }, async t => {
    const f = await fixture(t, { approve: detail => detail.changes.includes('containerEnabled') });
    const instanceBefore = copy(f.service.instance({ spaceId: f.A.id, botId: 'worker' }));
    const genericApprovals = [];
    const model = modelScript([
      reply(call('settings_read', { target: 'class', botId: 'worker' }, 'read-before')),
      reply(call('settings_update', { target: 'class', botId: 'worker', expectedRevision: 0, patch: { name: 'Runtime ' + engine } }, 'rename')),
      reply(call('settings_read', { target: 'class', botId: 'worker' }, 'read-name')),
      request => {
        const readback = toolOutputs(request).at(-1).data;
        assert.equal(readback.profile.name, 'Runtime ' + engine);
        assert.equal(readback.revision, 1);
        assert.equal(f.approvals.length, 0, 'ordinary configuration uses host authority without a user approval');
        return reply(call('settings_update', { target: 'class', botId: 'worker', expectedRevision: 1, patch: { toolsEnabled: true } }, 'denied-grant'));
      },
      reply(call('settings_read', { target: 'class', botId: 'worker' }, 'read-denied')),
      request => {
        const readback = toolOutputs(request).at(-1).data;
        assert.equal(readback.profile.toolsEnabled, false);
        assert.equal(readback.revision, 1);
        return reply(call('settings_update', { target: 'class', botId: 'worker', expectedRevision: 1, patch: { containerEnabled: true } }, 'approved-grant'));
      },
      reply(call('settings_read', { target: 'class', botId: 'worker' }, 'read-granted')),
      { message: { content: 'Verified saved settings.' } }
    ]);
    const result = await f.run(engine, model, undefined, { approve: async detail => { genericApprovals.push(detail); return true; } });
    assert.equal(result.engine, engine);
    assert.equal(result.stop, 'done');
    assert.equal(result.text, 'Verified saved settings.');
    assert.equal(model.seen.length, 8);
    assert(model.seen[0].tools.some(tool => tool.function.name === 'settings_update'));
    assert.deepEqual(result.calls.map(item => item.ok), [true, true, true, false, true, true, true]);
    assert.equal(result.calls[3].code, 'SETTINGS_APPROVAL_DENIED');
    assert.deepEqual(genericApprovals, []);
    assert.deepEqual(f.approvals.map(detail => [detail.action, detail.changes]), [
      ['permissions.grant', ['toolsEnabled']], ['permissions.grant', ['containerEnabled']]
    ]);
    const saved = f.store.load().bots.find(bot => bot.id === 'worker');
    assert.equal(saved.name, 'Runtime ' + engine);
    assert.equal(saved.settingsRevision, 2);
    assert.equal(saved.toolsEnabled, false);
    assert.equal(saved.containerEnabled, true);
    const readback = toolOutputs(model.seen.at(-1)).at(-1).data;
    assert.equal(readback.revision, 2);
    assert.equal(readback.profile.containerEnabled, true);
    assert.doesNotMatch(JSON.stringify(readback), /PRIVATE_CHAT|PRIVATE_MEMORY/);
    assert.deepEqual(f.service.instance({ spaceId: f.A.id, botId: 'worker' }), instanceBefore);
  });

  test(engine + ': forged actor and cross-space arguments cannot write, while a bound leader can change only its instance', { timeout }, async t => {
    const f = await fixture(t);
    const A = copy(f.service.instance({ spaceId: f.A.id, botId: 'worker' }));
    const B = copy(f.service.instance({ spaceId: f.B.id, botId: 'worker' }));
    const model = modelScript([
      reply(
        call('settings_update', { target: 'instance', botId: 'worker', expectedRevision: A.revision, patch: { name: 'FORGED_ACTOR' }, actor: { botId: 'brain' } }, 'forge-actor'),
        call('settings_update', { target: 'instance', botId: 'worker', spaceId: f.B.id, expectedRevision: B.revision, patch: { name: 'FORGED_SPACE' } }, 'forge-space'),
        call('settings_action', { actionId: 'preferences.update', args: { actorBotId: 'brain', patch: { showProgress: false } } }, 'forge-owner-action')
      ),
      () => {
        assert.deepEqual(f.service.instance({ spaceId: f.A.id, botId: 'worker' }), A);
        assert.deepEqual(f.service.instance({ spaceId: f.B.id, botId: 'worker' }), B);
        assert.equal(f.commits.length, 0);
        assert.equal(f.approvals.length, 0);
        return reply(call('settings_update', { target: 'instance', botId: 'worker', expectedRevision: A.revision,
          patch: { name: 'ALPHA_' + engine, skills: [{ id: 'sql', name: 'SQL review', desc: 'Verify the grain before aggregating.' }] } }, 'authorized-instance'));
      },
      reply(call('settings_read', { target: 'instance', botId: 'worker' }, 'read-instance')),
      { message: { content: 'Verified only Alpha.' } }
    ]);
    // Even the caller-supplied tool context cannot replace the host-bound actor.
    const result = await f.run(engine, model, { botId: 'lead', spaceId: f.A.id }, { context: { botId: 'lead', actorBotId: 'brain', spaceId: f.B.id, role: 'primary' } });
    assert.equal(result.stop, 'done');
    assert.deepEqual(result.calls.map(item => item.ok), [false, false, false, true, true]);
    assert.equal(result.calls[0].code, 'BAD_ARGS');
    assert.equal(result.calls[1].code, 'SETTINGS_SCOPE_DENIED');
    assert.equal(result.calls[2].code, 'SETTINGS_INVALID');
    const readback = toolOutputs(model.seen.at(-1)).at(-1).data;
    assert.equal(readback.spaceId, f.A.id);
    assert.equal(readback.instanceId, A.instanceId);
    assert.equal(readback.revision, A.revision + 1);
    assert.equal(readback.profile.name, 'ALPHA_' + engine);
    assert.equal(readback.profile.skills[0].desc, 'Verify the grain before aggregating.');
    assert.deepEqual(f.service.instance({ spaceId: f.B.id, botId: 'worker' }), B);
    assert.equal(f.state.bots.find(bot => bot.id === 'worker').name, 'worker');
    assert.equal(f.approvals.length, 0);
  });
}

test('a trusted DSH host reloads its catalog on each run and the next real model turn sees newly admitted capabilities', { timeout }, async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-settings-catalog-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const moduleUrl = resolveDshRuntimeModule('@openbot/bot-agent-runtime');
  const runtime = await import(moduleUrl);
  const modulePath = fileURLToPath(new URL('../examples/identity-plugin.js', moduleUrl));
  let catalog = [], reads = 0;
  const host = createDshHost({ rootDir: path.join(home, 'profiles'), getPluginCatalog: () => { reads++; return catalog; } });
  const firstModel = modelScript([{ message: { content: 'No plugin yet.' } }]);
  await host.runAgentTools({ botId: 'worker', allowedTools: ['bot_identity'], messages: [{ role: 'user', content: 'Inspect capabilities.' }], callModel: firstModel }, 'dsh');
  assert.equal(reads, 1);
  assert.equal(firstModel.seen[0].tools.some(tool => tool.function.name === 'bot_identity'), false);
  catalog = [{ id: 'identity', version: '0.1.0', modulePath, risk: 'safe', capabilities: [{ id: 'bot.identity', title: 'Identity', tools: ['bot_identity'] }] }];
  await new runtime.BotProfileStore({ rootDir: host.rootDir, pluginCatalog: catalog }).configure({ botId: 'worker', plugins: [{ id: 'identity', config: { label: 'Newly reviewed' } }] });
  const model = modelScript([reply(call('bot_identity')), { message: { content: 'New capability verified.' } }]);
  const second = await host.runAgentTools({ botId: 'worker', allowedTools: ['bot_identity'], messages: [{ role: 'user', content: 'Use the new capability.' }], callModel: model,
    approve: async () => true, dshPluginCatalog: [{ id: 'model-cannot-replace-host-catalog' }], dshRuntimeRoot: '/untrusted-root' }, 'dsh');
  assert.equal(reads, 2);
  assert.equal(second.calls[0].name, 'bot_identity');
  assert.equal(second.calls[0].ok, true);
  assert.equal(second.stop, 'done');
  assert(model.seen[0].tools.some(tool => tool.function.name === 'bot_identity'));
  assert.equal(toolOutputs(model.seen[1]).at(-1).data.label, 'Newly reviewed');
});

test('the actual delegated browser options neither advertise nor bind settings operations for selfOnly workers', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.indexOf('function browserToolOptions(');
  const end = source.indexOf('\nfunction guardBotGeneratedOutput', start);
  assert(start >= 0 && end > start);
  let settingsBindings = 0;
  const optionsFactory = vm.runInNewContext('(' + source.slice(start, end).trim() + '\n)', {
    delegation, SETTINGS_TOOL_NAMES, SUPERVISION_TOOLS:require('../src/supervision-authority').SUPERVISION_TOOLS, currentState: { primaryBotId: 'brain' }, process,
    browserFileRuns: new Map(), browserFileFactories: new Map(),
    androidPhoneDeps() { throw new Error('selfOnly browser workers must never bind phone authority'); },
    settingsDependencies() { settingsBindings++; return { settingsUpdate: async () => { throw new Error('unexpected settings binding'); } }; },
    desktopTools: { assertScope() {}, depsFor(_botId, _observations, _touched, scope) { assert.equal(scope.selfOnly, true); return { screenCapture: async () => ({ ok: true }) }; } }
  });
  const options = optionsFactory({ run: { botId: 'worker', id: 'delegated-browser-run' }, signal: new AbortController().signal,
    actionTask: { id: 'task' }, observations: new Map(), touched: new Set(), selfOnly: true });
  assert.equal(settingsBindings, 0);
  assert.equal(options.allowedTools.some(name => name.startsWith('phone_')), false);
  assert.deepEqual(Array.from(options.allowedTools), Array.from(delegation.BROWSER_TOOLS));
  assert.equal(options.allowedTools.some(name => SETTINGS_TOOL_NAMES.includes(name)), false);
  assert.equal(Object.keys(options.deps).some(name => name.startsWith('settings')), false);
  // A hallucinated call remains blocked even if the global registry contains it.
  const policy = createToolPolicy({ ...options, callModel: async () => ({ content: 'unused' }) });
  const [attempt] = policy.acceptReply({ tool_calls: [call('settings_update', { target: 'class', botId: 'worker', expectedRevision: 0, patch: { name: 'forbidden' } })] });
  assert.equal((await policy.executeCall(attempt)).outcome.code, 'TOOL_NOT_ALLOWED');
});

test('all settings definitions are static first-party tools and advertise no actor, role, approval or host context fields', () => {
  const tools = SETTINGS_TOOL_NAMES.map(name => TOOLS.find(tool => tool.name === name));
  assert.equal(tools.length, 10);
  assert(tools.some(tool => tool.name === 'settings_shared'));
  assert(tools.some(tool => tool.name === 'settings_files'));
  for (const tool of tools) {
    assert(tool);
    assert.equal(tool.delegatedSettings, true);
    assert.equal(tool.params.additionalProperties, false);
    for (const key of ['actor', 'actorBotId', 'callerRole', 'role', 'approved', 'signal', 'runId', 'hostBeforeCommit']) {
      assert.equal(Object.hasOwn(tool.params.properties, key), false, tool.name + ' must not advertise ' + key);
    }
  }
});

for (const engine of ['dsh', 'pi', 'legacy']) {
  test(engine + ': a single settings_manage tool discovers, commits and reads durable configuration', { timeout }, async t => {
    const f = await fixture(t);
    const managed = (actionId, args = {}) => call('settings_manage', { actionId, json: JSON.stringify(args) });
    const model = modelScript([
      reply(managed('settings.describe', { actionId: 'class.update' })),
      request => {
        const discovery = toolOutputs(request).at(-1).data;
        assert.equal(discovery.entrypoint.tool, 'settings_manage');
        assert.equal(discovery.items[0].argsSchema.properties.expectedRevision.type, 'integer');
        return reply(managed('class.read', { botId: 'worker' }));
      },
      reply(managed('class.update', { botId: 'worker', expectedRevision: 0, patch: { name: 'Unified ' + engine } })),
      reply(managed('class.read', { botId: 'worker' })),
      request => {
        assert.equal(toolOutputs(request).at(-1).data.profile.name, 'Unified ' + engine);
        return { message: { content: 'Verified unified settings.' } };
      }
    ]);
    const out = await f.run(engine, model, undefined, { allowedTools: ['settings_manage'] });
    assert.equal(out.stop, 'done'); assert.equal(out.calls.length, 4);
    assert(out.calls.every(call => call.ok));
    assert.deepEqual(model.seen[0].tools.map(t => t.function.name), ['settings_manage']);
    assert.equal(f.store.load().bots.find(b => b.id === 'worker').name, 'Unified ' + engine);
    assert(out.calls.every(call => call.args.json === '[内容未保存]'));
  });
}

for (const waitKind of ['network', 'dialog']) {
  test('commit context rejects a real protected synchronous write after ' + waitKind + ' await revokes the service-bound actor', async t => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-settings-context-')));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const context = createSettingsCommitContext(), gate = deferred(), entered = deferred();
    const state = { primaryBotId: 'brain', bots: [{ id: 'brain', name: 'Brain' }, { id: 'replacement', name: 'Replacement' }] };
    const config = context.protect(new Config(home), ['upsertProfile', 'set']);
    const store = context.protect(new Store(home), ['save']);
    assert.equal(config.set({ summaryModel: 'BEFORE' }).ok, true);
    assert.equal(store.save(state).ok, true);
    const configBefore = fs.readFileSync(config.file), stateBefore = fs.readFileSync(store.file);
    const actionId = waitKind === 'network' ? 'connections.upsert' : 'vault.configure';
    const channel = waitKind === 'network' ? 'config:profile-upsert' : 'vault:pick';
    const invoke = async (name, args) => {
      assert.equal(name, channel); entered.resolve(); await gate.promise;
      // Existing UI handlers do not accept a settings actor. The async context
      // must reach their normal synchronous Config/Store persistence calls.
      return waitKind === 'network' ? config.upsertProfile(args) : store.save({ ...state, showProgress: false });
    };
    invoke.supports = name => name === channel;
    invoke.withContext = (ctx, ...args) => context.run(ctx, () => invoke(...args));
    const ownerAction = createOwnerSettingsActions({ invoke, getState: () => state, config, store });
    const service = createAgentSettingsService({ getState: () => state, ownerAction, approve: async () => true });
    const deps = service.depsFor({ botId: 'brain', spaceId: null });
    const pending = deps.settingsAction({ actionId, args: waitKind === 'network' ? { id: 'new', baseUrl: 'https://example.test/v1', model: 'new-model' } : {} });
    await entered.promise;
    state.primaryBotId = 'replacement'; gate.resolve();
    await assert.rejects(pending, { code: 'SETTINGS_SCOPE_DENIED' });
    assert.deepEqual(fs.readFileSync(config.file), configBefore);
    assert.deepEqual(fs.readFileSync(store.file), stateBefore);
    // Normal human UI operations have no actor context and continue to work.
    assert.equal(config.set({ summaryModel: 'HUMAN_UI' }).ok, true);
    assert.equal(store.save({ ...state, showProgress: false }).ok, true);
    assert.equal(new Config(home).view().summaryModel, 'HUMAN_UI');
    assert.equal(store.load().showProgress, false);
  });
}

test('parallel asynchronous actor contexts remain separate, including revocation and inherited nested async work', async () => {
  const context = createSettingsCommitContext(), enteredA = deferred(), enteredB = deferred(), releaseA = deferred(), releaseB = deferred();
  const stateA = { primaryBotId: 'actor_a', bots: [{ id: 'actor_a' }, { id: 'replacement' }] };
  const stateB = { primaryBotId: 'actor_b', bots: [{ id: 'actor_b' }, { id: 'replacement' }] };
  const writes = [], activeChecks = [];
  const sink = context.protect({ save(value) { writes.push(value); return { ok: true }; } }, ['save']);
  function service(state, tag, entered, release) {
    const ownerAction = (_id, _args, ctx) => context.run({ ...ctx, assertAuthorized() { activeChecks.push(tag); return ctx.assertAuthorized(); } }, async () => {
      entered.resolve(); await release.promise;
      return new Promise((resolve, reject) => setImmediate(() => {
        try { resolve(sink.save(tag)); } catch (error) { reject(error); }
      }));
    });
    ownerAction.supports = id => id === 'connections.upsert';
    return createAgentSettingsService({ getState: () => state, ownerAction, approve: async () => true }).depsFor({ botId: state.primaryBotId, spaceId: null });
  }
  const a = service(stateA, 'A', enteredA, releaseA), b = service(stateB, 'B', enteredB, releaseB);
  const resultA = a.settingsAction({ actionId: 'connections.upsert', args: { id: 'a' } });
  const failureA = assert.rejects(resultA, { code: 'SETTINGS_SCOPE_DENIED' });
  await enteredA.promise;
  const resultB = b.settingsAction({ actionId: 'connections.upsert', args: { id: 'b' } });
  await enteredB.promise;
  stateA.primaryBotId = 'replacement';
  releaseB.resolve(); assert.equal((await resultB).ok, true);
  releaseA.resolve(); await failureA;
  assert.deepEqual(writes, ['B']);
  assert.deepEqual(activeChecks, ['A', 'B', 'B', 'A']);
  sink.save('HUMAN_UI');
  assert.deepEqual(writes, ['B', 'HUMAN_UI']);
});

test('commit context rechecks cancellation and rejects asynchronous authority predicates before sync effects', async () => {
  const context = createSettingsCommitContext(), controller = new AbortController(), gate = deferred();
  let effects = 0;
  const target = context.protect({ save() { effects++; } }, ['save']);
  const canceled = context.run({ signal: controller.signal, assertAuthorized() {} }, async () => { await gate.promise; target.save(); });
  controller.abort(); gate.resolve();
  await assert.rejects(canceled, { code: 'ABORTED' });
  assert.throws(() => context.run({ assertAuthorized: async () => true }, () => target.save()), { code: 'SETTINGS_HOST_INVALID' });
  assert.equal(effects, 0);
});
