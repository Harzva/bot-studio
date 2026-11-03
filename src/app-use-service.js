'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { AppUseBindings } = require('./app-use-bindings');
const { AppUseJournal } = require('./app-use-journal');
const { AppUseObservations } = require('./app-use-observations');
const { AppUseWatches } = require('./app-use-watches');
const { createAppUseAdapterRegistry, WECHAT_BUNDLE } = require('./app-use-registry');
const { inspectAppUseApplication, readAppUseInstallationStamp } = require('./app-use-application');
const { applicationIdentityDigest, normalizeCommittedText, validateIdentityEvidence,
  evaluateTrustedSendContext, verifyTrustedCommittedText, proveTrustedNewBubble } = require('./app-use-wechat');
const { createAppUseSemanticEvidenceQualifier } = require('./app-use-semantic-evidence');
const { canonical } = require('./desktop-plugin-contract');
const fail = code => Object.assign(new Error(code), { code });
const same = (a, b) => canonical(a) === canonical(b);
const bodySha256 = body => crypto.createHash('sha256').update(body, 'utf8').digest('hex');
const copied = value => JSON.parse(JSON.stringify(value));

/** Trusted host composition. Model tools receive a bound invoke closure, never
 * this constructor, authority, executable paths, callbacks or journal anchors. */
class AppUseService {
  constructor({ home, hostId, getComputer, registry = createAppUseAdapterRegistry(),
    inspectApplication = inspectAppUseApplication, installationStamp = readAppUseInstallationStamp, now = Date.now,
    semanticEvidenceQualifier = createAppUseSemanticEvidenceQualifier() } = {}) {
    if (!path.isAbsolute(home || '') || typeof hostId !== 'string' || !hostId || typeof getComputer !== 'function') throw fail('APP_USE_HOST_INVALID');
    if (!['qualify', 'extract', 'identityProjection', 'literalInsertionSelection', 'assertIntentSource', 'sameCommitReferences'].every(method => typeof semanticEvidenceQualifier?.[method] === 'function')) throw fail('APP_USE_HOST_INVALID');
    Object.assign(this, { home, hostId, getComputer, registry, inspectApplication, installationStamp, now, semanticEvidenceQualifier });
    this.operations = new Map(); this.operationAuthorities = new WeakMap(); this.journals = new Map(); this.storeActor = null; this.closed = false;
    this.revocations = new Set();
    this.observations = new AppUseObservations();
    this.bindings = new AppUseBindings({ dir: path.join(home, 'app-use-authority'), hostId, now,
      assertAuthority: request => {
        const frame = this.storeActor;
        if (!frame || request.ownerBotId !== frame.authority.botId) return false;
        if (request.operation.startsWith('journal.recovery.')) return this._recoveryAllowed(frame, request);
        this._check(frame.authority);
        if ((request.operation.startsWith('journal.inspection.') || request.operation.startsWith('journal.owner.')) && frame.authority.management !== true) return false;
        if (['create', 'revise', 'revoke'].includes(request.operation) && frame.authority.management !== true) return false;
        if (request.operation === 'create') {
          const approved = frame.approved;
          if (!approved || request.confirmation.receiptId !== approved.receiptId || !same({ application: request.application,
            capabilities: request.capabilities, adapterId: request.adapterId }, approved.payload)) return false;
          return { authorized: true, confirmationReceiptId: approved.receiptId };
        }
        return true;
      } });
    this.watches = new AppUseWatches({
      checkAuthority: (authority, binding) => {
        this._binding(authority, bindingRef(binding), 'read_visible');
        this._binding(authority, bindingRef(binding), 'watch_visible');
        this._adapter(binding, 'watch_visible');
      },
      clock: authority => this.getComputer().readContinuousClock(authority),
      capture: (authority, binding, watch) => this._captureWatch(authority, binding, watch),
      releaseTarget: (authority, pin) => this.getComputer().releasePassiveTarget(authority, pin),
      drain: scope => this.getComputer().closeTurn(scope)
    });
  }

  _check(authority) {
    if (this.closed || !authority || authority.hostId !== this.hostId || typeof authority.botId !== 'string' || !authority.botId ||
        typeof authority.runId !== 'string' || !authority.runId || typeof authority.guard !== 'function' || authority.signal?.aborted || authority.turnSignal?.aborted) throw fail('APP_USE_AUTHORITY_REVOKED');
    const result = authority.guard();
    if (result && typeof result.then === 'function') { result.catch?.(() => {}); throw fail('APP_USE_SYNC_AUTHORITY_REQUIRED'); }
    if (this.closed || result === false || authority.signal?.aborted || authority.turnSignal?.aborted) throw fail('APP_USE_AUTHORITY_REVOKED');
  }

  _store(authority, fn, approved) {
    this._check(authority);
    const previous = this.storeActor; this.storeActor = { authority, approved };
    try { return fn(); } finally { this.storeActor = previous; }
  }

  _binding(authority, ref, capability) {
    if (!ref || !Number.isSafeInteger(ref.revision) || ref.revision < 1) throw fail('APP_USE_BINDING_REVISION_REQUIRED');
    const binding = this._store(authority, () => this.bindings.get(ref.bindingId, { botId: authority.botId, revision: ref.revision }));
    if (binding.status !== 'active') throw fail('APP_USE_BINDING_REVOKED');
    if (capability && !binding.capabilities.includes(capability)) throw fail('APP_USE_CAPABILITY_DENIED');
    return binding;
  }

  _adapter(binding, capability) {
    const adapter = this.registry.forApplication(binding.application, binding.adapterId);
    if (capability && !adapter.describe().capabilities.includes(capability)) throw fail(binding.application.bundleId === WECHAT_BUNDLE
      ? 'WECHAT_COMPATIBILITY_UNVERIFIED' : 'APP_USE_CAPABILITY_UNSUPPORTED');
    return adapter;
  }

  async _approval(authority, request) {
    this._check(authority);
    if (typeof authority.approve !== 'function') throw fail('APP_USE_APPROVAL_REQUIRED');
    const result = await authority.approve({ ...request, id: crypto.randomUUID(), name: 'app_use', risk: 'confirm', signal: authority.signal });
    this._check(authority);
    if (result !== true && result?.ok !== true) throw fail('DENIED');
  }

  _operation(authority, binding, run) {
    return this._track(authority, binding.bindingId, current => {
      this._binding(current, bindingRef(binding)); return run(current);
    });
  }

  _track(authority, bindingId, run, { journalOnly = false } = {}) {
    this._check(authority);
    const key = bindingId || 'management:' + authority.botId;
    if (this.revocations.has(key) || [...this.operations.values()].some(op => op.key === key)) return Promise.reject(fail('APP_USE_BINDING_BUSY'));
    const life = new AbortController(), id = crypto.randomUUID();
    const signal = AbortSignal.any([authority.signal, authority.turnSignal, life.signal].filter(Boolean));
    const scoped = { ...authority, signal };
    const operation = { id, key, bindingId, botId: authority.botId, runId: authority.runId, life, pending: null, journalOnly };
    this.operations.set(id, operation);
    this.operationAuthorities.set(scoped, operation);
    operation.pending = Promise.resolve().then(() => {
      this._check(scoped); return run(scoped);
    }).finally(() => { this.operations.delete(id); this.operationAuthorities.delete(scoped); });
    return operation.pending;
  }

  async _desktop(authority, binding) {
    this._binding(authority, bindingRef(binding));
    const assertInstallation = async () => {
      this._binding(authority, bindingRef(binding));
      const current = await this.inspectApplication(binding.application, { signal: authority.signal });
      this._binding(authority, bindingRef(binding));
      if (!same(current, binding.application)) throw fail('APP_USE_INSTALLATION_CHANGED');
    };
    const beforeStamp = await this.installationStamp(binding.application, { signal: authority.signal });
    await assertInstallation();
    if (await this.installationStamp(binding.application, { signal: authority.signal }) !== beforeStamp) throw fail('APP_USE_INSTALLATION_CHANGED');
    const guard = async () => {
      this._binding(authority, bindingRef(binding));
      if (await this.installationStamp(binding.application, { signal: authority.signal }) !== beforeStamp) throw fail('APP_USE_INSTALLATION_CHANGED');
      this._binding(authority, bindingRef(binding));
    };
    const selectTarget = async candidates => {
      const eligible = candidates.filter(candidate => ['bundleId', 'authorizationId', 'executablePath', 'persistable']
        .every(key => candidate.identity?.[key] === binding.application[key]));
      if (!eligible.length) throw fail('APP_USE_TARGET_UNAVAILABLE');
      let selected;
      if (eligible.length === 1) selected = eligible[0].targetId;
      else if (typeof authority.selectWindow === 'function') selected = await authority.selectWindow(copied(eligible));
      else throw fail('APP_USE_WINDOW_SELECTION_REQUIRED');
      if (!eligible.some(target => target.targetId === selected)) throw fail('APP_USE_WINDOW_SELECTION_REQUIRED');
      await guard(); return selected;
    };
    return { ...authority, guard, verifyInstallation: assertInstallation, includeOCR: true,
      passive: { selectTarget }, transaction: { selectTarget, requireManualReadiness: true } };
  }

  list(authority) {
    return this._store(authority, () => this.bindings.list({ botId: authority.botId })).map(binding => ({ ...binding,
      adapter: this.registry.forApplication(binding.application, binding.adapterId).describe() }));
  }

  listOwner(authority) {
    this._check(authority);
    if (authority.management !== true) throw fail('APP_USE_MANAGEMENT_REQUIRED');
    const watches = this.watches.snapshots({ botId: authority.botId });
    return this.list(authority).map(binding => ({ ...binding, watches: watches.filter(watch => watch.bindingId === binding.bindingId) }));
  }

  ownerStopWatch(authority, ref) {
    this._check(authority);
    if (authority.management !== true) throw fail('APP_USE_MANAGEMENT_REQUIRED');
    this._store(authority, () => this.bindings.get(ref.bindingId, { botId: authority.botId, revision: ref.revision }));
    const watch = this.watches.snapshots({ botId: authority.botId }).find(item => item.watchRef === ref.watchRef && item.bindingId === ref.bindingId);
    if (!watch) throw fail('APP_USE_WATCH_SCOPE_DENIED');
    // The renderer never supplies the original run or the watch's historical
    // binding revision; the owner stop resolves both from host-owned state.
    return this.watches.stop({ ...authority, runId: watch.parentRunId }, { bindingId: ref.bindingId, revision: watch.revision, watchRef: watch.watchRef })
      .then(result => ({ ...result, revision: watch.revision }));
  }

  watchVisible(authority, args) {
    const binding = this._binding(authority, args, 'read_visible'), adapter = this._adapter(binding, 'watch_visible');
    this._binding(authority, args, 'watch_visible');
    const scopeKind = adapter.describe().watch?.scopeKind;
    if (!['window', 'conversation'].includes(scopeKind) || scopeKind === 'conversation' && typeof adapter.evaluateWatchContext !== 'function') throw fail('APP_USE_WATCH_UNSUPPORTED');
    return this.watches.invoke(authority, binding, args, { scopeKind, evaluate: adapter.evaluateWatchContext?.bind(adapter) });
  }

  async _captureWatch(authority, binding, watch) {
    try {
      return await this._operation(authority, binding, async current => {
        const desktop = await this._desktop(current, binding);
        const { review, ...policy } = watch;
        if (!policy.pinnedTarget) delete policy.pinnedTarget;
        desktop.passive = policy.pinnedTarget ? { watch: policy } : { ...desktop.passive, watch: policy };
        desktop.bindingId = binding.bindingId; desktop.bindingRevision = binding.revision;
        const approve = desktop.approve;
        desktop.approve = request => approve({ ...request,
          desc: (request.desc || '') + ' 本次仅观察可见窗口，每次显式调用最多采样一次；间隔 ' + review.intervalSeconds +
            ' 秒，总期限 ' + review.durationSeconds + ' 秒，最多 ' + review.maxAttempts + ' 次尝试。画面变化不代表收到消息，不自动回复。',
          args: { ...request.args, watch: { ...review } } });
        const captured = await this.getComputer().readPassiveObservation(desktop);
        await desktop.verifyInstallation(); this._binding(current, bindingRef(binding), 'watch_visible');
        return captured;
      });
    } catch (error) {
      if (['APP_USE_BINDING_BUSY', 'MAC_COMPUTER_PASSIVE_BUSY', 'MAC_COMPUTER_RELEASE_REQUIRED'].includes(error.code)) {
        throw Object.assign(fail('APP_USE_WATCH_PAUSED'), { watchPause: true, reason: 'MAC_BUSY' });
      }
      throw error;
    }
  }

  invoke(authority, args) {
    require('./app-use-tools').validateAppUseArgs(args);
    switch (args.operation) {
      case 'list_bindings': return { bindings: this.list(authority) };
      case 'status': return this.status(authority, args);
      case 'read_visible': return this.readVisible(authority, args);
      case 'observe': return this.observe(authority, args);
      case 'act': return this.act(authority, args, args.action, args.actionObservationRef);
      case 'watch_visible': return this.watchVisible(authority, args);
      case 'watch_status': this._check(authority); return this.watches.status(authority, args);
      case 'watch_stop': this._check(authority); return this.watches.stop(authority, args);
      case 'prepare_send_text': return this.prepareSendText(authority, args, args);
      case 'commit_send': return this.commitSend(authority, args);
      default: throw fail('APP_USE_INVALID_ARGS');
    }
  }

  async bindApplication(authority, { query, selectTarget, capabilities, adapterId } = {}) {
    this._check(authority);
    if (authority.management !== true || typeof selectTarget !== 'function') throw fail('APP_USE_MANAGEMENT_REQUIRED');
    return this._track(authority, null, current => this._bindApplication(current, { query, selectTarget, capabilities, adapterId }));
  }

  async _bindApplication(authority, { query, selectTarget, capabilities, adapterId }) {
    const target = await this.getComputer().selectAppUseTarget({ ...authority, passive: { query, selectTarget } });
    this._check(authority);
    const application = await this.inspectApplication(target.targetIdentity, { signal: authority.signal });
    this._check(authority);
    const adapter = this.registry.forApplication(application, adapterId);
    const selected = Array.isArray(capabilities) && capabilities.includes('act') ? [...new Set([...capabilities, 'observe'])] : capabilities || ['read_visible'];
    if (!Array.isArray(selected) || selected.some(capability => !adapter.describe().capabilities.includes(capability))) throw fail('APP_USE_CAPABILITY_UNSUPPORTED');
    const payload = { application, capabilities: [...new Set(selected)].sort(), adapterId: adapter.id };
    await this._approval(authority, { title: '绑定应用', summary: target.target.application,
      desc: '绑定仅保存此应用身份；每次读取或操作仍按当前任务范围审批。', args: { ...payload, target: target.target } });
    const current = await this.inspectApplication(target.targetIdentity, { signal: authority.signal });
    if (!same(application, current)) throw fail('APP_USE_INSTALLATION_CHANGED');
    const receiptId = crypto.randomUUID();
    return this._store(authority, () => this.bindings.create({ ownerBotId: authority.botId, ...payload, confirmation: { receiptId } }), { receiptId, payload });
  }

  async readVisible(authority, ref) {
    const binding = this._binding(authority, ref, 'read_visible'), adapter = this._adapter(binding, 'read_visible');
    return this._operation(authority, binding, async current => {
      const desktop = await this._desktop(current, binding);
      const result = await this.getComputer().readPassiveObservation(desktop);
      await desktop.verifyInstallation();
      this._binding(current, bindingRef(binding));
      const content = adapter.readVisible(result.observation);
      return { binding: bindingRef(binding), content, observation: result.observation,
        status: 'observed_visible_window', verifiedAccount: false, verifiedConversation: false };
    });
  }

  async observe(authority, ref) {
    const binding = this._binding(authority, ref, 'observe'); this._adapter(binding, 'observe');
    if (binding.application.bundleId === WECHAT_BUNDLE) throw fail('WECHAT_COMPATIBILITY_UNVERIFIED');
    this.observations.clear({ botId: authority.botId, bindingId: binding.bindingId });
    return this._operation(authority, binding, async current => {
      const desktop = await this._desktop(current, binding);
      desktop.transaction.operations = [{ operation: 'observe' }];
      const captured = await this.getComputer().withTransaction(desktop, async tx => {
        // Start the evidence lifetime before capturing, so capture/OCR and
        // cleanup time cannot extend the caller's thirty-second window.
        const clock = await tx.getContinuousClock();
        const observation = { ...await tx.invoke({ operation: 'observe' }), mode: 'active', inputEligible: true };
        return { observation, scope: tx.getObservationScope(observation.snapshotId), clock };
      });
      await desktop.verifyInstallation(); this._binding(current, bindingRef(binding));
      const reference = this.observations.issue({ authority: current, binding, ...captured });
      // The native child is closed. Only this conditional host reference survives;
      // a later act must strictly re-match a fresh observation before one input.
      return { binding: bindingRef(binding), ...reference, requiresRematch: true,
        observation: { ...captured.observation, inputEligible: false } };
    });
  }

  async act(authority, ref, action, actionObservationRef) {
    const binding = this._binding(authority, ref, 'act'); this._adapter(binding, 'act');
    if (binding.application.bundleId === WECHAT_BUNDLE) throw fail('WECHAT_COMPATIBILITY_UNVERIFIED');
    if (!action || !['click', 'type', 'key', 'scroll'].includes(action.operation)) throw fail('APP_USE_ACTION_INVALID');
    const proof = this.observations.consume({ authority, binding, actionObservationRef });
    return this._operation(authority, binding, async current => {
      const desktop = await this._desktop(current, binding);
      desktop.transaction.operations = [{ operation: 'observe' }, copied(action), { operation: 'observe' }];
      const result = await this.getComputer().withTransaction(desktop, async tx => {
        const before = await tx.invoke({ operation: 'observe' });
        const scope = tx.getObservationScope(before.snapshotId), clock = await tx.getContinuousClock();
        this.observations.assertMatch(proof, { authority: current, binding,
          observation: { ...before, mode: 'active', inputEligible: true }, scope, clock });
        const result = await tx.invoke({ ...copied(action), snapshotId: before.snapshotId }, { dispatchDeadline: performance.now() + 1000 });
        const after = await tx.invoke({ operation: 'observe' });
        return { binding: bindingRef(binding), status: 'dispatched_unconfirmed', verified: false,
          actionApplied: result?.actionApplied === true, result, observation: after };
      });
      try { await desktop.verifyInstallation(); }
      catch (error) { throw Object.assign(error, { actionApplied: true, resultStatus: 'unknown', requiresObservation: true }); }
      return result;
    });
  }

  _journal(authority, binding) {
    // Owner inspection closes the cached writer only while holding this same
    // binding slot. Pre-dispatch status/dedup reads must respect it as well.
    const operation = [...this.operations.values()].find(op => op.key === binding.bindingId);
    if (this.revocations.has(binding.bindingId) || operation && this.operationAuthorities.get(authority) !== operation) throw fail('APP_USE_BINDING_BUSY');
    let entry = this.journals.get(binding.bindingId);
    if (entry && entry.revision !== binding.revision) { entry.journal.close(); this.journals.delete(binding.bindingId); entry = null; }
    if (!entry) {
      const journal = this._store(authority, () => new AppUseJournal({ dir: path.join(this.home, 'app-use-journals', binding.bindingId),
        ...this.bindings.journalAuthority(binding.bindingId, { botId: authority.botId, revision: binding.revision }), now: this.now }));
      entry = { journal, revision: binding.revision }; this.journals.set(binding.bindingId, entry);
    }
    return entry.journal;
  }

  status(authority, ref) {
    const binding = this._binding(authority, ref);
    const journal = this._journal(authority, binding);
    return this._store(authority, () => ({ binding: bindingRef(binding), journalEpoch: journal.journalEpoch,
      ...(ref.requestId ? { receipt: journal.get(ref) } : { receipts: journal.list() }) }));
  }

  ownerReceipts(authority, ref) {
    const offset = ref.cursor === undefined ? 0 : Number(ref.cursor);
    if (ref.cursor !== undefined && (typeof ref.cursor !== 'string' || !/^(0|[1-9][0-9]{0,3})$/.test(ref.cursor) || offset > 4096)) throw fail('APP_USE_INTENT_REFERENCE_INVALID');
    return this._inspectOwnerJournal(authority, ref, journal => {
      const records = journal ? journal.inspectionList().reverse() : [];
      return { receipts: records.slice(offset, offset + 50), total: records.length,
        nextCursor: offset + 50 < records.length ? String(offset + 50) : null };
    });
  }

  ownerReceipt(authority, ref) {
    return this._inspectOwnerJournal(authority, ref, journal => {
      if (!journal) throw fail('APP_USE_INTENT_NOT_FOUND');
      return journal.inspectionGet(receiptRef(ref));
    });
  }

  ownerResolveReceipt(authority, ref, { resolution, statement } = {}) {
    if (!['dismissed', 'user_verified_observation'].includes(resolution) || typeof statement !== 'string' ||
        !statement.trim() || statement.length > 1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(statement)) throw fail('APP_USE_RESOLUTION_INVALID');
    return this._inspectOwnerJournal(authority, ref, (journal, current) => {
      if (!journal) throw fail('APP_USE_INTENT_NOT_FOUND');
      const request = journal.ownerResolutionRequest(receiptRef(ref), { resolution, statement });
      if (!request) return journal.inspectionGet(receiptRef(ref));
      const capability = this.bindings.journalOwnerWriteAuthority(ref.bindingId, { botId: current.botId, revision: ref.revision }, request);
      return journal.applyOwnerWrite(request, capability);
    });
  }

  _inspectOwnerJournal(authority, ref, read) {
    this._check(authority);
    if (authority.management !== true) throw fail('APP_USE_MANAGEMENT_REQUIRED');
    if (!Number.isSafeInteger(ref?.revision) || ref.revision < 1) throw fail('APP_USE_BINDING_REVISION_REQUIRED');
    // A revoked tombstone retains its owner's local receipts, not App input
    // permission. This path never invokes the normal initializing constructor.
    this._store(authority, () => this.bindings.get(ref.bindingId, { botId: authority.botId, revision: ref.revision }));
    return this._track(authority, ref.bindingId, current => this._store(current, () => {
      const capability = this.bindings.journalInspectionAuthority(ref.bindingId, { botId: current.botId, revision: ref.revision });
      const cached = this.journals.get(ref.bindingId);
      if (cached) { cached.journal.close(); this.journals.delete(ref.bindingId); }
      let journal;
      try {
        try { journal = AppUseJournal.openInspection({ dir: path.join(this.home, 'app-use-journals', ref.bindingId), authority: capability, now: this.now }); }
        catch (error) {
          if (error.code === 'ENOENT') throw fail('APP_USE_JOURNAL_MISSING');
          if (error.code !== 'APP_USE_JOURNAL_UNINITIALIZED') throw error;
        }
        if (journal) {
          const request = journal.ownerRecoveryRequest();
          if (request) {
            const write = this.bindings.journalOwnerWriteAuthority(ref.bindingId, { botId: current.botId, revision: ref.revision }, request);
            journal.applyOwnerWrite(request, write);
          }
        }
        this._check(current);
        return read(journal, current);
      } finally { journal?.close(); }
    }), { journalOnly: true });
  }

  async _semanticObserve(authority, tx, binding, adapter) {
    this._binding(authority, bindingRef(binding));
    if (typeof tx.observeSemanticEvidence !== 'function' || typeof adapter.semanticProfileId !== 'string') throw fail('APP_USE_SEMANTIC_PROFILE_UNSUPPORTED');
    const envelope = await tx.observeSemanticEvidence();
    this._binding(authority, bindingRef(binding));
    // The optional method and its scope are private host capabilities. A model
    // cannot submit raw evidence, a profile declaration or a source tuple.
    return this.semanticEvidenceQualifier.qualify(envelope, binding, adapter.semanticProfileId);
  }

  async prepareSendText(authority, ref, { journalEpoch, nonce, body, expiresAt } = {}) {
    const binding = this._binding(authority, ref, 'prepare_send_text'), adapter = this._adapter(binding, 'prepare_send_text');
    normalizeCommittedText(body);
    if (!Number.isSafeInteger(journalEpoch) || journalEpoch < 1 || typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(nonce) ||
        expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= this.now() || expiresAt > this.now() + 300000)) throw fail('APP_USE_INTENT_INVALID');
    if (typeof adapter.semanticProfileId !== 'string') throw fail('APP_USE_SEMANTIC_PROFILE_UNSUPPORTED');
    const priorJournal = this._journal(authority, binding);
    let prior;
    try { prior = this._store(authority, () => priorJournal.get({ journalEpoch, requestId: 'app-use:' + journalEpoch + ':' + nonce })); }
    catch (error) { if (error.code !== 'APP_USE_INTENT_NOT_FOUND') throw error; }
    if (prior) {
      if (prior.intent.body !== body || prior.intent.ownerBotId !== authority.botId || prior.intent.bindingRevision !== binding.revision ||
          prior.intent.appIdentityDigest !== applicationIdentityDigest(binding.application) ||
          expiresAt !== undefined && prior.intent.expiresAt !== expiresAt) throw fail('APP_USE_INTENT_CONFLICT');
      if (prior.status === 'prepared') this.semanticEvidenceQualifier.assertIntentSource(prior.intent, binding);
      return { duplicate: true, receipt: prior };
    }
    expiresAt ??= this.now() + 120000;
    return this._operation(authority, binding, async current => {
      const desktop = await this._desktop(current, binding); desktop.transaction.operations = [{ operation: 'observe' }];
      const context = await this.getComputer().withTransaction(desktop, async tx => {
        const observation = await this._semanticObserve(current, tx, binding, adapter);
        const evaluated = evaluateTrustedSendContext(observation, binding, { now: this.now(), extract: this.semanticEvidenceQualifier.extract });
        if (!evaluated?.supported || !evaluated.evidence) throw fail(evaluated?.code || 'APP_USE_IDENTITY_UNVERIFIED');
        const validated = validateIdentityEvidence(evaluated.evidence, binding, observation, { now: this.now() });
        if (!validated.valid) throw fail(validated.code || 'APP_USE_IDENTITY_UNVERIFIED');
        const projection = this.semanticEvidenceQualifier.identityProjection(observation, binding, { now: this.now() });
        return { ...evaluated, review: validated.review, projection };
      });
      await desktop.verifyInstallation();
      const journal = this._journal(current, binding), evidence = context.evidence;
      return this._store(current, () => journal.prepare({ journalEpoch, nonce, ownerBotId: current.botId,
        bindingRevision: binding.revision, appIdentityDigest: applicationIdentityDigest(binding.application),
        accountEvidence: { localKey: evidence.accountLocalKey, proof: context.projection.accountProof, label: context.review.account },
        conversationEvidence: { localKey: evidence.conversationLocalKey, proof: context.projection.conversationProof,
          windowRole: evidence.windowRole, windowIdentityDigest: evidence.windowIdentityDigest, label: context.review.conversation }, body, expiresAt }));
    });
  }

  async commitSend(authority, ref) {
    const binding = this._binding(authority, ref, 'commit_send'), adapter = this._adapter(binding, 'commit_send');
    if (!/^[a-f0-9]{64}$/.test(ref.digest || '')) throw fail('APP_USE_INTENT_REFERENCE_INVALID');
    const journal = this._journal(authority, binding);
    const existing = this._store(authority, () => journal.get(ref));
    if (existing.status !== 'prepared') return { duplicate: true, receipt: existing };
    this.semanticEvidenceQualifier.assertIntentSource(existing.intent, binding);
    return this._operation(authority, binding, async current => {
      let started = false, enteredInput = false, observedProof;
      const intent = existing.intent;
      // Journal.get verified the immutable intent digest. Approval and native
      // transmission retain these original UTF-8 bytes; normalization is readback only.
      const body = intent.body, approvedBodySha256 = bodySha256(body);
      if (intent.bindingRevision !== binding.revision || intent.ownerBotId !== current.botId ||
          intent.appIdentityDigest !== applicationIdentityDigest(binding.application)) throw fail('APP_USE_INTENT_SCOPE_MISMATCH');
      await this._approval(current, { title: '确认发送文本', summary: '发送给：' + intent.conversationEvidence.label,
        args: { bindingId: binding.bindingId, requestId: intent.requestId, account: intent.accountEvidence,
          conversation: intent.conversationEvidence, text: body }, desc: '发送后仅核对窗口回显；不代表对方已收到或已读。' });
      try {
        const desktop = await this._desktop(current, binding);
        desktop.transaction.operations = [{ operation: 'observe' }, { operation: 'type', text: body },
          { operation: 'observe' }, { operation: 'key', key: 'Enter' }, { operation: 'observe' }];
        await this.getComputer().withTransaction(desktop, async tx => {
          const before = await this._semanticObserve(current, tx, binding, adapter);
          const ready = evaluateTrustedSendContext(before, binding, { now: this.now(), extract: this.semanticEvidenceQualifier.extract });
          if (!ready?.supported) throw fail(ready?.code || 'APP_USE_IDENTITY_UNVERIFIED');
          const validated = validateIdentityEvidence(ready.evidence, binding, before, { now: this.now() });
          if (!validated.valid) throw fail(validated.code || 'APP_USE_IDENTITY_UNVERIFIED');
          const projection = this.semanticEvidenceQualifier.identityProjection(before, binding, { now: this.now() });
          if (!matchesIntent(ready.evidence, intent, projection)) throw fail('APP_USE_IDENTITY_CHANGED');
          if (typeof tx.insertSemanticText !== 'function') throw fail('APP_USE_SEMANTIC_TEXT_INSERTION_UNSUPPORTED');
          const insertion = this.semanticEvidenceQualifier.literalInsertionSelection(before, binding, { now: this.now() });
          const approvedTypes = desktop.transaction.operations.filter(step => step.operation === 'type');
          if (approvedTypes.length !== 1 || bodySha256(approvedTypes[0].text) !== approvedBodySha256 || bodySha256(intent.body) !== approvedBodySha256) throw fail('APP_USE_APPROVED_BODY_CHANGED');
          const began = this._store(current, () => journal.beginDispatch(ref));
          if (!began.started) return;
          started = true; enteredInput = true;
          const operation = this.operationAuthorities.get(current);
          operation.settlement = { journal, bindingRevision: binding.revision, intentRef: Object.freeze({
            journalEpoch: ref.journalEpoch, requestId: ref.requestId, digest: ref.digest }), used: false };
          await tx.insertSemanticText(insertion, { dispatchDeadline: performance.now() + 1000 });
          const typed = await this._semanticObserve(current, tx, binding, adapter);
          if (!this.semanticEvidenceQualifier.sameCommitReferences(before, typed, binding)) throw fail('APP_USE_CONTEXT_DRIFT');
          const verified = verifyTrustedCommittedText(before, typed, body, binding, { now: this.now(), extract: this.semanticEvidenceQualifier.extract });
          if (verified?.verified !== true) throw fail(verified?.code || 'APP_USE_TEXT_UNVERIFIED');
          await tx.invoke({ operation: 'key', key: 'Enter', snapshotId: typed.snapshotId }, { dispatchDeadline: performance.now() + 1000 });
          this._store(current, () => journal.transition(ref, 'dispatched_unconfirmed'));
          const after = await this._semanticObserve(current, tx, binding, adapter);
          if (!this.semanticEvidenceQualifier.sameCommitReferences(before, after, binding)) throw fail('APP_USE_CONTEXT_DRIFT');
          const proof = proveTrustedNewBubble(before, after, body, binding, { now: this.now(), extract: this.semanticEvidenceQualifier.extract });
          if (proof?.observed === true) observedProof = proof.evidence;
        });
        await desktop.verifyInstallation();
        // Publish the terminal window observation only after native cleanup has
        // completed. Cleanup failure must still be recoverable as unknown.
        if (observedProof) this._store(current, () => journal.transition(ref, 'observed_in_window', { evidence: observedProof }));
        return { duplicate: !started, receipt: this._store(current, () => journal.get(ref)) };
      } catch (error) {
        // A native receipt or a persistence acknowledgement may be missing. Never
        // clean the user's draft or repeat input after this boundary.
        try {
          const errorCode = String(error.code || 'APP_USE_SEND_FAILED').slice(0, 128);
          if (started) this._settleUnknown(current, binding, ref, errorCode);
          else this._store(current, () => journal.transition(ref, 'invalidated', { errorCode }));
        } catch (persistenceError) { error.persistenceCode = persistenceError.code; }
        if (started || enteredInput || error.actionApplied) Object.assign(error, { actionApplied: true, resultStatus: 'unknown', requiresObservation: true });
        throw error;
      }
    });
  }

  _recoveryAllowed(frame, request) {
    const operation = frame.recovery?.operation, settlement = operation?.settlement;
    return !!operation && this.operations.get(operation.id) === operation &&
      this.operationAuthorities.get(frame.authority) === operation && settlement?.used === true &&
      operation.botId === request.ownerBotId && operation.bindingId === request.bindingId &&
      ['journal.recovery.authority', 'journal.recovery.advance'].includes(request.operation) &&
      same(frame.recovery.request, request.recoveryRequest) &&
      same(settlement.intentRef, request.recoveryRequest.intentRef);
  }

  _settleUnknown(authority, binding, ref, errorCode) {
    const operation = this.operationAuthorities.get(authority), settlement = operation?.settlement;
    if (!operation || this.operations.get(operation.id) !== operation || operation.bindingId !== binding.bindingId ||
        !settlement || settlement.used || !same(settlement.intentRef, { journalEpoch: ref.journalEpoch, requestId: ref.requestId, digest: ref.digest })) throw fail('APP_USE_RECOVERY_DENIED');
    settlement.used = true;
    const request = settlement.journal.recoveryRequest(ref);
    const previous = this.storeActor;
    // Negative-only cleanup is tied to this still-live host operation. It does
    // not restore the aborted task, consult a model or call the native driver.
    this.storeActor = { authority, recovery: { operation, request } };
    try {
      const recovery = this.bindings.journalRecoveryAuthority(binding.bindingId,
        { botId: operation.botId, revision: settlement.bindingRevision }, request);
      return settlement.journal.settleUnknown(ref, recovery, { errorCode });
    } finally { this.storeActor = previous; }
  }

  async revoke(authority, ref) {
    this._binding(authority, ref);
    if (this.revocations.has(ref.bindingId)) throw fail('APP_USE_BINDING_BUSY');
    this.revocations.add(ref.bindingId);
    try {
      const result = this._store(authority, () => this.bindings.revoke(ref.bindingId, { botId: authority.botId, revision: ref.revision }));
      this.observations.clear({ botId: authority.botId, bindingId: ref.bindingId });
      const work = [...this.operations.values()].filter(op => op.bindingId === ref.bindingId);
      work.forEach(op => op.life.abort());
      try { await settleCleanup([this.watches.closeScope({ botId: authority.botId, bindingId: ref.bindingId }), this._drain(work)]); }
      finally { this.journals.get(ref.bindingId)?.journal.close(); this.journals.delete(ref.bindingId); }
      return result;
    } finally { this.revocations.delete(ref.bindingId); }
  }

  async closeTurn({ botId, runId, journalOnly = false }) {
    this.observations.clear({ botId, runId });
    const work = [...this.operations.values()].filter(op => op.botId === botId && op.runId === runId);
    work.forEach(op => op.life.abort());
    await settleCleanup([this.watches.closeScope({ botId, runId }), this._drain(work, [{ botId, runId }], { journalOnly })]);
  }

  async _drain(work, extra = [], { journalOnly = false } = {}) {
    if (journalOnly && work.some(op => !op.journalOnly)) throw fail('APP_USE_OWNER_SCOPE_DENIED');
    const results = await Promise.allSettled(work.map(op => op.pending));
    if (journalOnly) {
      const failed = results.find(result => result.status === 'rejected' && cleanupFailure(result.reason));
      if (failed) throw failed.reason;
      return;
    }
    const computer = this.getComputer();
    const scopes = new Map([...work, ...extra].map(op => [JSON.stringify([op.botId, op.runId]), { botId: op.botId, runId: op.runId }]));
    const closed = await Promise.allSettled([...scopes.values()].map(scope => computer.closeTurn(scope)));
    const errors = closed.filter(result => result.status === 'rejected').map(result => result.reason);
    for (const result of results) if (result.status === 'rejected' && cleanupFailure(result.reason)) errors.push(result.reason);
    if (computer.status?.().fused) errors.push(fail('MAC_COMPUTER_FUSED'));
    if (errors.length) throw Object.assign(new AggregateError(errors, 'App Use native cleanup is incomplete'), { code: 'AGENT_CLEANUP_FAILED' });
  }

  async close() {
    this.closed = true;
    this.observations.close();
    const work = [...this.operations.values()]; work.forEach(op => op.life.abort());
    try { await settleCleanup([this.watches.close(), this._drain(work)]); }
    finally {
      for (const entry of this.journals.values()) entry.journal.close();
      this.journals.clear(); this.bindings.close();
    }
  }
}

const bindingRef = binding => ({ bindingId: binding.bindingId, revision: binding.revision });
const receiptRef = ref => ({ journalEpoch: ref.journalEpoch, requestId: ref.requestId, digest: ref.digest });
async function settleCleanup(promises) {
  const results = await Promise.allSettled(promises), errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw Object.assign(new AggregateError(errors, 'App Use cleanup incomplete'), { code: 'AGENT_CLEANUP_FAILED' });
}
function cleanupFailure(error) {
  return !!error && (['AGENT_CLEANUP_FAILED', 'MAC_COMPUTER_FUSED', 'NATIVE_CLEANUP_FAILED', 'NATIVE_CLEANUP_TIMEOUT'].includes(error.code) ||
    Array.isArray(error.errors) && error.errors.some(cleanupFailure) || cleanupFailure(error.cause));
}
function matchesIntent(evidence, intent, projection) {
  return !!evidence && evidence.accountLocalKey === intent.accountEvidence.localKey &&
    evidence.conversationLocalKey === intent.conversationEvidence.localKey &&
    evidence.windowRole === intent.conversationEvidence.windowRole &&
    evidence.windowIdentityDigest === intent.conversationEvidence.windowIdentityDigest &&
    same(projection.accountProof, intent.accountEvidence.proof) && same(projection.conversationProof, intent.conversationEvidence.proof);
}

module.exports = { AppUseService };
