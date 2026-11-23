'use strict';

const crypto = require('node:crypto');
const { canonical, validateValue } = require('./desktop-plugin-contract');
const { verifiedHelper } = require('./desktop-plugin-helper');
const { createMacComputerDriver } = require('./mac-computer-driver');
const { createMacComputerLease } = require('./mac-computer-lease');
const { PURE_CLOCK_HELPER_SHA256, STRUCTURED_AX_HELPER_SHA256 } = require('./app-use-native-support');
const { MAC_COMPUTER_PARAMS, validateMacComputerArgs } = require('./mac-computer-tools');
const PLUGIN = 'mac-computer', CAPABILITY = 'computer.control';
const ACK = { type: 'object', properties: { completed: { type: 'boolean', enum: [true] } }, required: ['completed'], additionalProperties: false };
const fail = message => Object.assign(new Error(message), { code: 'DESKTOP_PLUGIN_COMPUTER_SCOPE' });
const same = (a, b) => a.epoch === b.epoch && a.releaseDigest === b.releaseDigest && a.pluginId === b.pluginId;
const snapshot = value => JSON.parse(canonical(value));
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const textDigest = text => crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

function computerManifest(version, nativeHelpers) {
  return { schema: 'openbot.desktop-plugin/1', id: PLUGIN, name: 'Mac Computer', version, hostApi: '>=1.1.0 <2.0.0',
    platforms: ['darwin'], architectures: ['arm64', 'x64'], minimumOS: { darwin: '23.0.0' },
    runtime: { kind: 'node-process', node: '>=22 <26', nativeAddons: false }, entry: 'worker.cjs', dataVersion: 1,
    capabilities: [CAPABILITY], contributions: { tools: [{ id: 'computer.execute', title: 'Mac 应用窗口操作', method: 'execute',
      description: '由 mac_computer 专用宿主绑定窗口、审批、快照和取消。', input: MAC_COMPUTER_PARAMS, capabilities: [CAPABILITY] }], actions: [], settings: [], panels: [] }, nativeHelpers };
}

/** The plugin receives only a one-use opaque job and public tool arguments.
 * Native clients, screenshots, approvals and exact package paths stay in host. */
function createDesktopComputerHost({ getService, resolveBot, nativeOptions = {}, createDriver = createMacComputerDriver,
  createClient = options => new (require('./mac-computer-client').DshMacClient)(options), verifyHelper = verifiedHelper,
  approvedPureClockHelperHashes = PURE_CLOCK_HELPER_SHA256, approvedStructuredEvidenceHelperHashes = STRUCTURED_AX_HELPER_SHA256 } = {}) {
  if (typeof getService !== 'function' || typeof resolveBot !== 'function') throw new TypeError('Computer host service and BOT resolver are required');
  const jobs = new Map(), generations = new Map(), children = new Map(), passiveSlots = new Map(), passivePins = new Map();
  const leaseArbiter = createMacComputerLease();
  if (!Array.isArray(approvedPureClockHelperHashes) || approvedPureClockHelperHashes.some(hash => typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))) throw new TypeError('Reviewed native helper hashes required');
  const approvedHashes = Object.freeze([...approvedPureClockHelperHashes]);
  if (!Array.isArray(approvedStructuredEvidenceHelperHashes) || approvedStructuredEvidenceHelperHashes.some(hash => typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))) throw new TypeError('Reviewed structured evidence hashes required');
  const structuredHashes = Object.freeze([...approvedStructuredEvidenceHelperHashes]);
  const structuredMarker = Symbol('host-structured-observation'), structuredRequests = new WeakMap();
  const literalMarker = Symbol('host-literal-insertion'), literalRequests = new WeakMap();
  let closing = false;
  const binding = () => getService().binding(PLUGIN);
  function assertPureClockGeneration(b) {
    leaseArbiter.assertAvailable();
    const helpers = b.record?.release?.manifest?.nativeHelpers?.filter(helper => helper.id === 'computer');
    if (helpers?.length !== 1 || !approvedHashes.includes(helpers[0].sha256)) throw Object.assign(fail('此原生驱动尚未经只读时钟与观察审查。'), { code: 'APP_USE_WATCH_NATIVE_UNVERIFIED' });
    verifyHelper(b.record, 'computer'); // Verify sealed bytes before any native start.
  }
  function structuredGeneration(b) {
    leaseArbiter.assertAvailable();
    const helpers = b.record?.release?.manifest?.nativeHelpers?.filter(helper => helper.id === 'computer');
    if (helpers?.length !== 1 || !structuredHashes.includes(helpers[0].sha256)) throw Object.assign(fail('此原生驱动尚未经结构化证据审查。'), { code: 'MAC_COMPUTER_STRUCTURED_EVIDENCE_UNSUPPORTED' });
    verifyHelper(b.record, 'computer');
    return Object.freeze({ helperSha256: helpers[0].sha256 });
  }
  function generation(b) {
    const key = b.epoch + ':' + b.releaseDigest;
    if (!generations.has(key)) {
      // Only a sealed, store-verified generation selects a native executable.
      // Factory construction itself does not start or probe the helper.
      let helperPath;
      const driver = createDriver({ ...nativeOptions, leaseArbiter, structuredEvidenceAuthority: options => structuredRequests.get(options?.[structuredMarker]) || null, semanticTextAuthority: options => literalRequests.get(options?.[literalMarker]) || null, createClient: clientOptions => {
        helperPath = verifyHelper(b.record, 'computer');
        return createClient({ ...nativeOptions.clientOptions, ...clientOptions, helperPath });
      } });
      generations.set(key, { key, binding: b, driver, registered: false });
    }
    return generations.get(key);
  }
  function check(b, botId) {
    if (closing || typeof botId !== 'string' || !botId || !resolveBot(botId) || !same(binding(), b)) throw fail('Mac 操作的 BOT 或插件版本已变化。');
  }
  function status() {
    let b;
    try { if (closing) throw fail('Computer host closing'); b = binding(); }
    catch (_) { return { supported: (nativeOptions.platform || process.platform) === 'darwin', enabled: false, driver: 'dsh-macos', permissions: { accessibility: null, screenRecording: null }, sessionLocked: null, busy: leaseArbiter.busy, fused: leaseArbiter.fused, checkedAt: null }; }
    const g = generations.get(b.epoch + ':' + b.releaseDigest);
    return { ...(g?.driver.status() || { supported: (nativeOptions.platform || process.platform) === 'darwin', driver: 'dsh-macos', permissions: { accessibility: null, screenRecording: null }, sessionLocked: null, checkedAt: null, busy: false }),
      busy: leaseArbiter.busy || !!g?.driver.busy, fused: leaseArbiter.fused, enabled: true, epoch: b.epoch, releaseDigest: b.releaseDigest };
  }
  const invoke = (raw, options = {}) => invokeJob(raw, options);
  async function invokeJob(raw, options = {}, clockOnly = false) {
    validateMacComputerArgs(raw);
    const input = snapshot(raw), { botId, runId, guard, signal } = options;
    if (!botId || !runId || typeof guard !== 'function' || !resolveBot(botId)) throw fail('Mac 操作需要当前 BOT 回合授权。');
    if (closing || signal?.aborted) throw fail('Mac 操作已取消。');
    await guard();
    if (input.operation === 'status' && !clockOnly) return status();
    if (input.operation === 'release') { await closeTurn({ botId, runId }); return { released: true }; }
    const b = binding(), id = crypto.randomUUID(), life = new AbortController();
    const operationSignal = signal ? AbortSignal.any([signal, life.signal]) : life.signal;
    const job = { id, binding: b, botId, runId, input, life, signal: operationSignal, state: 'new', result: null, pending: null, options, clockOnly };
    job.fence = () => { if (operationSignal.aborted) throw fail('Mac 操作已取消。'); check(b, botId); };
    job.guard = async () => { job.fence(); await guard(); job.fence(); };
    await job.guard(); jobs.set(id, job);
    let completed = false;
    try {
      const ack = await getService().invoke(PLUGIN, 'computer.execute', input, { scope: { botId, runId, jobId: id }, capabilities: [CAPABILITY],
        signal: operationSignal, timeoutMs: 180000, guard: job.fence });
      await job.guard();
      if (job.state !== 'done') throw fail('插件返回时宿主操作尚未完成。');
      validateValue(ACK, ack);
      completed = true;
      return job.result;
    } catch (error) {
      life.abort(); await job.pending?.catch(() => {});
      if (job.result?.actionApplied || job.error?.actionApplied) Object.assign(error, { actionApplied: true, requiresObservation: true, resultStatus: 'unknown' });
      throw error;
    } finally {
      if (!completed) { life.abort(); await job.pending?.catch(() => {}); }
      jobs.delete(id);
    }
  }
  const broker = { 'computer.execute': { capability: CAPABILITY, input: MAC_COMPUTER_PARAMS, output: ACK,
    async invoke(input, ctx) {
      ctx.assertCurrent();
      const job = jobs.get(ctx.scope.jobId);
      if (!job || job.state !== 'new' || ctx.pluginId !== PLUGIN || ctx.contributionId !== 'computer.execute' ||
          ctx.scope.botId !== job.botId || ctx.scope.runId !== job.runId || ctx.epoch !== job.binding.epoch || ctx.releaseDigest !== job.binding.releaseDigest) throw fail('Mac 操作授权不存在、已消费或属于其他回合。');
      if (canonical(input) !== canonical(job.input)) throw fail('插件改变了宿主批准的 Mac 操作。');
      job.state = 'running';
      job.pending = (async () => {
        await job.guard(); ctx.assertCurrent();
        const g = generation(job.binding);
        if (job.clockOnly) assertPureClockGeneration(job.binding);
        if (!g.registered) {
          g.registered = true;
          ctx.own(async () => { await g.driver.close(); generations.delete(g.key); }, { busy: () => g.driver.busy });
        }
        const current = async () => { await job.guard(); ctx.assertCurrent(); };
        const driverOptions = { ...job.options, botId: job.botId, runId: job.runId, signal: job.signal, guard: current };
        job.result = job.clockOnly ? await g.driver.readContinuousClock(driverOptions) : await g.driver.invoke(job.input, driverOptions);
        await current(); job.state = 'done';
        return { completed: true };
      })().catch(error => { job.error = error; throw error; });
      return job.pending;
    }
  } };
  // This is a host API: no model schema can supply a child run, native selector,
  // helper path or approval receipt. Discovery and every approval precede FIFO entry.
  function withTransaction(parentAuthority, callback) {
    const { botId, runId, guard, signal, turnSignal, transaction } = parentAuthority || {};
    if (!botId || !runId || typeof guard !== 'function' || typeof callback !== 'function' || !transaction || typeof transaction.selectTarget !== 'function' || Object.keys(transaction).some(key => !['query', 'selectTarget', 'operations', 'requireManualReadiness'].includes(key)) || transaction.requireManualReadiness !== undefined && typeof transaction.requireManualReadiness !== 'boolean') return Promise.reject(fail('App Use 事务缺少父回合授权或目标选择。'));
    const manual = transaction.requireManualReadiness === true;
    if (manual && passiveSlots.has(botId)) return Promise.reject(Object.assign(new Error('此 BOT 已有 App Use 手动交接会话。'), { code: leaseArbiter.fused ? 'MAC_COMPUTER_FUSED' : 'MAC_COMPUTER_PASSIVE_BUSY' }));
    const parentKey = JSON.stringify([botId, runId]);
    const childRun = 'app-use-' + crypto.randomUUID(), life = new AbortController();
    const signals = [signal, turnSignal, life.signal].filter(Boolean), childSignal = AbortSignal.any(signals);
    const plan = freeze(snapshot({ ...(transaction.query === undefined ? {} : { query: transaction.query }), operations: transaction.operations, requireManualReadiness: manual }));
    // Eligibility is fixed BEFORE approvals. Other ordinary finite plans retain
    // their existing contract but cannot acquire the private literal capability.
    const literalPlan = Array.isArray(plan.operations) && plan.operations.map(step => step.operation).join(',') === 'observe,type,observe,key,observe' && plan.operations[3].key === 'Enter' && typeof plan.operations[1].text === 'string'
      ? Object.freeze({ text: plan.operations[1].text, sha256: textDigest(plan.operations[1].text) }) : null;
    const child = { botId, runId: childRun, mode: 'active', life, pending: null };
    if (manual) passiveSlots.set(botId, child);
    if (!children.has(parentKey)) children.set(parentKey, new Set());
    children.get(parentKey).add(child);
    // Install the index before entering any async discovery so parent close cannot
    // miss a newly starting child.
    child.pending = Promise.resolve().then(async () => {
      let b;
      const current = async () => { if (childSignal.aborted) throw fail('App Use 事务已取消。'); check(b, botId); await guard(); if (childSignal.aborted) throw fail('App Use 事务已取消。'); check(b, botId); };
      const scopedOptions = { ...parentAuthority, botId, runId: childRun, signal: childSignal, turnSignal: childSignal, guard: current };
      delete scopedOptions.transaction;
      let g, actionApplied = false;
      const uncertain = error => { if (actionApplied) Object.assign(error, { actionApplied: true, requiresObservation: true, resultStatus: 'unknown' }); return error; };
      try {
        b = binding();
        await current();
        const listed = await invoke({ operation: 'list', ...(plan.query === undefined ? {} : { query: plan.query }) }, scopedOptions);
        await current(); g = generation(b);
        if (typeof g.driver.prepareTransaction !== 'function' || typeof g.driver.beginTransaction !== 'function' || typeof g.driver.targetIdentity !== 'function' || manual && typeof g.driver.observationScope !== 'function') throw fail('当前 Mac 驱动不支持短期事务。');
        const candidates = listed.targets.map(target => ({ ...target, identity: g.driver.targetIdentity(target.targetId, scopedOptions) }));
        const selected = await transaction.selectTarget(snapshot(candidates));
        await current();
        const target = candidates.find(candidate => candidate.targetId === selected);
        if (!target) throw fail('App Use 必须选择本轮唯一的可见窗口。');
        await g.driver.prepareTransaction({ targetId: target.targetId, operations: plan.operations, requireManualReadiness: manual }, scopedOptions);
        await current();
        await g.driver.beginTransaction(scopedOptions);
        await current();
        const scoped = Object.freeze({
          targetIdentity: Object.freeze(snapshot(target.identity)),
          target: Object.freeze({ application: target.application, window: target.window }),
          observeSemanticEvidence: async (...args) => {
            await current();
            if (args.length) throw fail('结构化观察不接受模型参数或选项。');
            if (!manual) throw Object.assign(fail('结构化观察需要本事务已核验的原生交接身份。'), { code: 'MAC_COMPUTER_STRUCTURED_EVIDENCE_UNSUPPORTED' });
            const authority = structuredGeneration(b), marker = Object.freeze({});
            structuredRequests.set(marker, authority);
            try {
              const value = await invoke({ operation: 'observe', targetId: target.targetId }, { ...scopedOptions, includeOCR: true, [structuredMarker]: marker });
              await current(); return value;
            } catch (error) { throw uncertain(error); }
            finally { structuredRequests.delete(marker); }
          },
          insertSemanticText: async (raw, inputOptions) => {
            await current();
            if (!manual || !literalPlan || !raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).sort().join(',') !== 'composerNodeId,identityAnchors,snapshotId' ||
                !inputOptions || typeof inputOptions !== 'object' || Array.isArray(inputOptions) || Object.keys(inputOptions).join(',') !== 'dispatchDeadline' || typeof inputOptions.dispatchDeadline !== 'number' || !Number.isFinite(inputOptions.dispatchDeadline) || inputOptions.dispatchDeadline - performance.now() > 1000) throw fail('字面文本插入需要本事务唯一的批准正文及输入期限。');
            const selected = freeze(snapshot(raw));
            if (typeof selected.snapshotId !== 'string' || typeof selected.composerNodeId !== 'string' || !Array.isArray(selected.identityAnchors) || selected.identityAnchors.length !== 3 ||
                selected.identityAnchors.some((anchor, index) => !anchor || Object.keys(anchor).sort().join(',') !== 'attribute,kind,nodeId' || anchor.kind !== ['account', 'conversation', 'type'][index] || typeof anchor.nodeId !== 'string' || !['AXValue', 'AXTitle'].includes(anchor.attribute)) || textDigest(literalPlan.text) !== literalPlan.sha256) throw fail('字面文本插入的当前观察引用无效。');
            const authority = structuredGeneration(b), marker = Object.freeze({});
            literalRequests.set(marker, freeze({ ...authority, ...selected, textSha256: literalPlan.sha256 }));
            try {
              const result = await invoke({ operation: 'type', targetId: target.targetId, snapshotId: selected.snapshotId, text: literalPlan.text }, { ...scopedOptions, dispatchDeadline: inputOptions.dispatchDeadline, [literalMarker]: marker });
              actionApplied ||= result?.actionApplied === true;
              await current(); return result;
            } catch (error) { actionApplied ||= error.actionApplied === true; throw uncertain(error); }
            finally { literalRequests.delete(marker); }
          },
          invoke: async (raw, inputOptions) => {
            await current();
            if (!raw || typeof raw !== 'object' || !['observe', 'type', 'key', 'click', 'scroll'].includes(raw.operation) || 'targetId' in raw) throw fail('事务操作仅接受宿主选择的窗口。');
            if (inputOptions !== undefined && (!inputOptions || typeof inputOptions !== 'object' || Object.keys(inputOptions).sort().join(',') !== 'dispatchDeadline' || !['type', 'key', 'click', 'scroll'].includes(raw.operation) || typeof inputOptions.dispatchDeadline !== 'number' || !Number.isFinite(inputOptions.dispatchDeadline) || inputOptions.dispatchDeadline - performance.now() > 1000)) throw fail('输入派发期限无效。');
            try {
              const result = await invoke({ ...snapshot(raw), targetId: target.targetId }, { ...scopedOptions, ...(inputOptions || {}) });
              actionApplied ||= result?.actionApplied === true;
              await current(); return result;
            } catch (error) { actionApplied ||= error.actionApplied === true; throw uncertain(error); }
          },
          getObservationScope: snapshotId => {
            if (childSignal.aborted) throw fail('观察范围已取消。'); check(b, botId);
            const value = g.driver.observationScope(snapshotId, scopedOptions);
            if (childSignal.aborted) throw fail('观察范围已取消。'); check(b, botId); return value;
          },
          getContinuousClock: async () => { await current(); const value = await g.driver.getContinuousClock(scopedOptions); await current(); return value; }
        });
        const result = await callback(scoped);
        await current(); return result;
      } catch (error) { throw uncertain(error); } finally {
        life.abort();
        try { await closeTurn({ botId, runId: childRun }); if (manual && passiveSlots.get(botId) === child) passiveSlots.delete(botId); } catch (error) { child.cleanupFailed = true; throw uncertain(error); }
      }
    }).finally(() => { if (!child.cleanupFailed) { const set = children.get(parentKey); set?.delete(child); if (!set?.size) children.delete(parentKey); } });
    return child.pending;
  }
  function assertParentReleased(authority) {
    const { botId, runId } = authority;
    const descendants = children.get(JSON.stringify([botId, runId]));
    if ([...generations.values()].some(g => g.driver.hasActiveSession?.(authority)) ||
        [...jobs.values()].some(job => job.botId === botId && job.runId === runId) ||
        [...(descendants || [])].some(child => child.mode === 'active')) throw Object.assign(new Error('此父回合仍有主动 Mac 会话，请先显式 release 并等待清理。'), { code: 'MAC_COMPUTER_RELEASE_REQUIRED' });
  }
  // A passive child has no invoke facade. Its native session can only discover
  // targets and perform one approved passiveScreenshot, then is always reaped.
  function readOnlyChild(parentAuthority, capture) {
    const { botId, runId, guard, signal, turnSignal, passive } = parentAuthority || {};
    const watch = passive?.watch ? { ...passive.watch } : undefined;
    const hasPin = watch && Object.hasOwn(watch, 'pinnedTarget');
    const bindingId = parentAuthority?.bindingId, bindingRevision = parentAuthority?.bindingRevision;
    if (!botId || !runId || typeof guard !== 'function' || !passive ||
        Object.hasOwn(passive, 'watch') && (!passive.watch || typeof passive.watch !== 'object' || Array.isArray(passive.watch)) ||
        Object.keys(passive).some(key => !['query', 'selectTarget', 'watch'].includes(key)) ||
        (hasPin ? passive.selectTarget !== undefined || passive.query !== undefined : typeof passive.selectTarget !== 'function')) return Promise.reject(fail('被动观察缺少父回合授权或只读目标选择。'));
    if (watch && (!capture || typeof watch !== 'object' || Object.keys(watch).some(key => !['deadline', 'bootId', 'minimumClock', 'pinnedTarget', 'immediateReadiness'].includes(key)) ||
        typeof watch.deadline !== 'number' || !Number.isFinite(watch.deadline) || watch.deadline <= 0 || watch.deadline > Number.MAX_SAFE_INTEGER || typeof watch.minimumClock !== 'number' || !Number.isFinite(watch.minimumClock) || watch.minimumClock < 0 || watch.minimumClock >= watch.deadline || typeof watch.bootId !== 'string' || !watch.bootId || watch.bootId.length > 256 || typeof watch.immediateReadiness !== 'boolean' ||
        typeof parentAuthority.bindingId !== 'string' || !parentAuthority.bindingId || !Number.isSafeInteger(parentAuthority.bindingRevision) || parentAuthority.bindingRevision < 1)) return Promise.reject(fail('可见观察缺少固定绑定或连续期限。'));
    if (watch) { try { assertPureClockGeneration(binding()); } catch (error) { return Promise.reject(error); } }
    const pinned = hasPin && passivePins.get(watch.pinnedTarget);
    if (hasPin && (!pinned || !pinScope(pinned, parentAuthority))) return Promise.reject(Object.assign(fail('固定观察窗口不属于当前回合。'), { code: 'APP_USE_WATCH_TARGET_INVALID' }));
    if (passiveSlots.has(botId)) return Promise.reject(Object.assign(new Error('此 BOT 已有被动观察或尚未清理的会话。'), { code: leaseArbiter.fused ? 'MAC_COMPUTER_FUSED' : 'MAC_COMPUTER_PASSIVE_BUSY' }));
    if (capture) { try { assertParentReleased(parentAuthority); } catch (error) { return Promise.reject(error); } }
    const plan = snapshot({ ...(passive.query === undefined ? {} : { query: passive.query }) });
    const parentKey = JSON.stringify([botId, runId]), childRun = 'app-use-passive-' + crypto.randomUUID(), life = new AbortController();
    const childSignal = AbortSignal.any([signal, turnSignal, life.signal].filter(Boolean));
    const child = { botId, runId: childRun, mode: 'passive', life, pending: null };
    passiveSlots.set(botId, child);
    if (!children.has(parentKey)) children.set(parentKey, new Set());
    children.get(parentKey).add(child);
    child.pending = Promise.resolve().then(async () => {
      let b;
      const current = async () => {
        if (childSignal.aborted) throw fail('被动观察已取消。'); check(b, botId); await guard();
        if (childSignal.aborted) throw fail('被动观察已取消。'); check(b, botId);
        if (capture) assertParentReleased(parentAuthority);
        if (pinned && passivePins.get(watch.pinnedTarget) !== pinned) throw Object.assign(fail('固定观察窗口引用已撤销。'), { code: 'APP_USE_WATCH_TARGET_INVALID' });
      };
      const scopedOptions = { ...parentAuthority, botId, runId: childRun, signal: childSignal, turnSignal: childSignal, passiveOnly: true, guard: current,
        ...(watch ? { watch: Object.freeze({ deadline: watch.deadline, bootId: watch.bootId, minimumClock: watch.minimumClock, immediateReadiness: watch.immediateReadiness }) } : {}) };
      delete scopedOptions.passive; delete scopedOptions.transaction;
      try {
        b = binding();
        if (watch) assertPureClockGeneration(b);
        await current();
        if (pinned && !same(pinned.binding, b)) throw Object.assign(fail('固定观察插件代际已改变。'), { code: 'APP_USE_WATCH_TARGET_INVALID' });
        const g = generation(b);
        if (typeof g.driver.targetIdentity !== 'function' || capture && (typeof g.driver.preparePassiveObservation !== 'function' || typeof g.driver.passiveObservation !== 'function')) throw Object.assign(new Error('当前 Mac 驱动不支持被动观察。'), { code: 'MAC_COMPUTER_PASSIVE_UNSUPPORTED' });
        let target;
        if (pinned) {
          if (typeof g.driver.selectPinnedPassiveTarget !== 'function') throw fail('当前驱动不支持固定被动窗口。');
          target = await g.driver.selectPinnedPassiveTarget(pinned.driverPin, scopedOptions);
          await current(); target.identity = g.driver.targetIdentity(target.targetId, scopedOptions);
          if (canonical(target.identity) !== canonical(pinned.identity)) throw Object.assign(fail('固定观察应用安装身份已改变。'), { code: 'APP_USE_WATCH_TARGET_INVALID' });
        } else {
          const listed = await invoke({ operation: 'list', ...plan }, scopedOptions);
          await current();
          const candidates = listed.targets.map(item => ({ ...item, identity: g.driver.targetIdentity(item.targetId, scopedOptions) }));
          const selected = await passive.selectTarget(snapshot(candidates)); await current();
          target = candidates.find(candidate => candidate.targetId === selected);
        }
        if (!target) throw fail('被动观察必须选择本轮唯一的可见窗口。');
        const result = { targetIdentity: snapshot(target.identity), target: { application: target.application, window: target.window } };
        if (capture) {
          await g.driver.preparePassiveObservation(target.targetId, scopedOptions);
          await current(); // RELEASE_REQUIRED is checked before FIFO entry.
          result.observation = await g.driver.passiveObservation(scopedOptions);
          await current();
          if (watch) {
            const scope = g.driver.passiveObservationScope(scopedOptions);
            let pin = watch.pinnedTarget;
            if (!pin) {
              if (passivePins.size >= 64) throw Object.assign(fail('固定窗口引用已满。'), { code: 'APP_USE_RESOURCE_LIMIT' });
              pin = Object.freeze({});
              passivePins.set(pin, Object.freeze({ botId, runId, bindingId, bindingRevision,
                binding: Object.freeze({ pluginId: b.pluginId, epoch: b.epoch, releaseDigest: b.releaseDigest }), driverPin: scope.pinnedTarget, identity: Object.freeze(snapshot(target.identity)) }));
            }
            result.pinnedTarget = pin; result.passiveScope = snapshot(scope.passiveScope);
          }
        }
        return result;
      } finally {
        life.abort();
        try { await closeTurn({ botId, runId: childRun }); } catch (error) { child.cleanupFailed = true; throw error; }
        if (passiveSlots.get(botId) === child) passiveSlots.delete(botId);
      }
    }).finally(() => { if (!child.cleanupFailed) { const set = children.get(parentKey); set?.delete(child); if (!set?.size) children.delete(parentKey); } });
    return child.pending;
  }
  const readPassiveObservation = authority => readOnlyChild(authority, true);
  const selectAppUseTarget = authority => readOnlyChild(authority, false);
  const pinScope = (pin, authority) => pin.botId === authority?.botId && pin.runId === authority?.runId && pin.bindingId === authority?.bindingId && pin.bindingRevision === authority?.bindingRevision;
  function releasePassiveTarget(authority, pin) {
    const record = passivePins.get(pin);
    if (!record) return { released: false };
    if (!pinScope(record, authority)) throw fail('固定观察窗口不属于此回合。');
    passivePins.delete(pin); return { released: true };
  }
  function forgetClockChild(parentKey, child) {
    const set = children.get(parentKey); set?.delete(child); if (!set?.size) children.delete(parentKey);
    if (passiveSlots.get(child.botId) === child) passiveSlots.delete(child.botId);
  }
  const clockCleanupReportMs = nativeOptions.clockCleanupReportTestTimeoutMs || 14000;
  function clockCleanupError() {
    const error = Object.assign(fail('时钟原生清理尚未确认，宿主继续持有资源。'), { code: 'NATIVE_CLEANUP_TIMEOUT', cleanupConfirmed: false });
    leaseArbiter.fuse(error); return error;
  }
  async function retryClockChild(parentKey, child) {
    let timer;
    const actual = Promise.all([
      child.actualPending.catch(() => {}),
      ...[...generations.values()].map(g => g.driver.closeTurn({ botId: child.botId, runId: child.runId }))
    ]);
    actual.catch(() => {});
    try {
      await Promise.race([actual, new Promise((_, reject) => { timer = setTimeout(() => reject(clockCleanupError()), clockCleanupReportMs); })]);
      forgetClockChild(parentKey, child);
    } finally { clearTimeout(timer); }
  }
  async function retryChild(parentKey, child) {
    if (child.mode === 'clock') return retryClockChild(parentKey, child);
    await child.pending.catch(() => {});
    await Promise.all([...generations.values()].map(g => g.driver.closeTurn({ botId: child.botId, runId: child.runId })));
    forgetClockChild(parentKey, child);
  }
  function readContinuousClock(parentAuthority) {
    const { botId, runId, guard, signal, turnSignal } = parentAuthority || {};
    if (!botId || !runId || typeof guard !== 'function') return Promise.reject(fail('时钟读取缺少父回合授权。'));
    try { assertPureClockGeneration(binding()); } catch (error) { return Promise.reject(error); }
    if (passiveSlots.has(botId)) return Promise.reject(Object.assign(fail('此 BOT 原生子会话仍在执行。'), { code: leaseArbiter.fused ? 'MAC_COMPUTER_FUSED' : 'MAC_COMPUTER_PASSIVE_BUSY' }));
    const parentKey = JSON.stringify([botId, runId]), childRun = 'app-use-clock-' + crypto.randomUUID(), life = new AbortController();
    let timedOut = false, operationTimer, cleanupTimer;
    const childSignal = AbortSignal.any([signal, turnSignal, life.signal].filter(Boolean));
    const child = { botId, runId: childRun, mode: 'clock', life, pending: null, actualPending: null, cleanupFailed: false };
    passiveSlots.set(botId, child);
    if (!children.has(parentKey)) children.set(parentKey, new Set());
    children.get(parentKey).add(child);
    const reportDeadline = new Promise((_, reject) => {
      operationTimer = setTimeout(() => {
        timedOut = true; life.abort();
        cleanupTimer = setTimeout(() => { child.cleanupFailed = true; reject(clockCleanupError()); }, clockCleanupReportMs);
      }, nativeOptions.clockOperationTestTimeoutMs || 20000);
    });
    reportDeadline.catch(() => {});
    child.actualPending = Promise.resolve().then(async () => {
      let failure;
      try {
        const clock = await invokeJob({ operation: 'status' }, { ...parentAuthority, botId, runId: childRun, signal: childSignal, turnSignal: childSignal, clockOnly: true, passiveOnly: false }, true);
        if (timedOut) throw Object.assign(fail('独立时钟操作超过期限。'), { code: 'MAC_COMPUTER_CLOCK_TIMEOUT' });
        return clock;
      } catch (error) {
        failure = error;
        if (error.cleanupConfirmed === false) { child.cleanupFailed = true; throw error; }
        if (timedOut) throw Object.assign(fail('独立时钟操作超过期限。'), { code: 'MAC_COMPUTER_CLOCK_TIMEOUT' });
        throw error;
      } finally {
        clearTimeout(operationTimer); life.abort();
        try {
          // A failed report already spent this call's reporting budget. Keep
          // the exact child for a later explicit close, without a second wait.
          if (failure?.cleanupConfirmed !== false) await closeTurn({ botId, runId: childRun });
        } catch (error) { child.cleanupFailed = true; throw error; }
        finally { clearTimeout(cleanupTimer); }
      }
    });
    child.actualPending.catch(() => {});
    child.pending = Promise.race([child.actualPending, reportDeadline]).finally(() => { if (!child.cleanupFailed) forgetClockChild(parentKey, child); });
    return child.pending;
  }
  async function closeTurn({ botId, runId }) {
    for (const [pin, record] of passivePins) if (record.botId === botId && record.runId === runId) passivePins.delete(pin);
    const descendants = [...(children.get(JSON.stringify([botId, runId])) || [])];
    for (const child of descendants) child.life.abort();
    for (const job of jobs.values()) if (job.botId === botId && job.runId === runId) job.life.abort();
    const results = await Promise.allSettled([
      ...descendants.map(child => child.cleanupFailed ? retryChild(JSON.stringify([botId, runId]), child) : child.pending.catch(error => { if (leaseArbiter.fused) throw error; })),
      ...[...generations.values()].map(g => g.driver.closeTurn({ botId, runId }))
    ]);
    const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
    if (errors.length) throw Object.assign(new AggregateError(errors, 'Mac turn cleanup incomplete'), { code: errors[0]?.code || 'MAC_COMPUTER_CLEANUP_FAILED', cleanupConfirmed: false });
  }
  async function close() {
    closing = true;
    passivePins.clear();
    const parentScopes = [...children.keys()].map(key => JSON.parse(key));
    for (const set of children.values()) for (const child of set) child.life.abort();
    for (const job of jobs.values()) job.life.abort();
    // Start all close reports together, sharing each clock's same actual
    // cleanup/report rather than spending a second reporting window serially.
    const results = await Promise.allSettled([
      ...parentScopes.map(([botId, runId]) => closeTurn({ botId, runId })),
      ...[...jobs.values()].map(j => j.pending?.catch(() => {})).filter(Boolean),
      ...[...generations.values()].map(g => g.driver.close())
    ]);
    const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
    if (errors.length) throw new AggregateError(errors, 'Mac plugin cleanup incomplete');
    generations.clear(); children.clear(); passiveSlots.clear();
  }
  return { get leaseArbiter() { return leaseArbiter; }, broker, invoke, withTransaction, readPassiveObservation, selectAppUseTarget, readContinuousClock, releasePassiveTarget, status, closeTurn, close, get busy() { return passiveSlots.size > 0 || children.size > 0 || leaseArbiter.busy || jobs.size > 0 || [...generations.values()].some(g => g.driver.busy); } };
}
module.exports = { createDesktopComputerHost, computerManifest };
