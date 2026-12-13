'use strict';

const crypto = require('node:crypto');
const { canonical } = require('../desktop-plugin-contract');

function createComputerTransactionController(core) {
  const {
    jobs,
    generations,
    children,
    passiveSlots,
    passivePins,
    leaseArbiter,
    structuredMarker,
    structuredRequests,
    literalMarker,
    literalRequests,
    nativeOptions,
    binding,
    generation,
    check,
    assertPureClockGeneration,
    structuredGeneration,
    invoke,
    invokeJob,
    closeTurn,
    fail,
    same,
    snapshot,
    freeze,
    textDigest,
  } = core;

  function withTransaction(parentAuthority, callback) {
    const { botId, runId, guard, signal, turnSignal, transaction } = parentAuthority || {};
    if (!botId || !runId || typeof guard !== 'function' || typeof callback !== 'function' || !transaction || typeof transaction.selectTarget !== 'function' || Object.keys(transaction).some(key => !['query', 'selectTarget', 'operations', 'requireManualReadiness'].includes(key)) || transaction.requireManualReadiness !== undefined && typeof transaction.requireManualReadiness !== 'boolean') {
      return Promise.reject(fail('App Use 事务缺少父回合授权或目标选择。'));
    }
    const manual = transaction.requireManualReadiness === true;
    if (manual && passiveSlots.has(botId)) {
      return Promise.reject(Object.assign(new Error('此 BOT 已有 App Use 手动交接会话。'), { code: leaseArbiter.fused ? 'MAC_COMPUTER_FUSED' : 'MAC_COMPUTER_PASSIVE_BUSY' }));
    }
    const parentKey = JSON.stringify([botId, runId]);
    const childRun = 'app-use-' + crypto.randomUUID(), life = new AbortController();
    const signals = [signal, turnSignal, life.signal].filter(Boolean), childSignal = AbortSignal.any(signals);
    const plan = freeze(snapshot({ ...(transaction.query === undefined ? {} : { query: transaction.query }), operations: transaction.operations, requireManualReadiness: manual }));
    const literalPlan = Array.isArray(plan.operations) && plan.operations.map(step => step.operation).join(',') === 'observe,type,observe,key,observe' && plan.operations[3].key === 'Enter' && typeof plan.operations[1].text === 'string'
      ? Object.freeze({ text: plan.operations[1].text, sha256: textDigest(plan.operations[1].text) }) : null;
    const child = { botId, runId: childRun, mode: 'active', life, pending: null };
    if (manual) passiveSlots.set(botId, child);
    if (!children.has(parentKey)) children.set(parentKey, new Set());
    children.get(parentKey).add(child);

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
                !inputOptions || typeof inputOptions !== 'object' || Array.isArray(inputOptions) || Object.keys(inputOptions).join(',') !== 'dispatchDeadline' || typeof inputOptions.dispatchDeadline !== 'number' || !Number.isFinite(inputOptions.dispatchDeadline) || inputOptions.dispatchDeadline - performance.now() > 1000) {
              throw fail('字面文本插入需要本事务唯一的批准正文及输入期限。');
            }
            const selectedRef = freeze(snapshot(raw));
            if (typeof selectedRef.snapshotId !== 'string' || typeof selectedRef.composerNodeId !== 'string' || !Array.isArray(selectedRef.identityAnchors) || selectedRef.identityAnchors.length !== 3 ||
                selectedRef.identityAnchors.some((anchor, index) => !anchor || Object.keys(anchor).sort().join(',') !== 'attribute,kind,nodeId' || anchor.kind !== ['account', 'conversation', 'type'][index] || typeof anchor.nodeId !== 'string' || !['AXValue', 'AXTitle'].includes(anchor.attribute)) || textDigest(literalPlan.text) !== literalPlan.sha256) {
              throw fail('字面文本插入的当前观察引用无效。');
            }
            const authority = structuredGeneration(b), marker = Object.freeze({});
            literalRequests.set(marker, freeze({ ...authority, ...selectedRef, textSha256: literalPlan.sha256 }));
            try {
              const result = await invoke({ operation: 'type', targetId: target.targetId, snapshotId: selectedRef.snapshotId, text: literalPlan.text }, { ...scopedOptions, dispatchDeadline: inputOptions.dispatchDeadline, [literalMarker]: marker });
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
          getContinuousClock: async () => { await current(); const value = await g.driver.getContinuousClock(scopedOptions); await current(); return value; },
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
        [...(descendants || [])].some(child => child.mode === 'active')) {
      throw Object.assign(new Error('此父回合仍有主动 Mac 会话，请先显式 release 并等待清理。'), { code: 'MAC_COMPUTER_RELEASE_REQUIRED' });
    }
  }

  const pinScope = (pin, authority) => pin.botId === authority?.botId && pin.runId === authority?.runId && pin.bindingId === authority?.bindingId && pin.bindingRevision === authority?.bindingRevision;

  function readOnlyChild(parentAuthority, capture) {
    const { botId, runId, guard, signal, turnSignal, passive } = parentAuthority || {};
    const watch = passive?.watch ? { ...passive.watch } : undefined;
    const hasPin = watch && Object.hasOwn(watch, 'pinnedTarget');
    const bindingId = parentAuthority?.bindingId, bindingRevision = parentAuthority?.bindingRevision;
    if (!botId || !runId || typeof guard !== 'function' || !passive ||
        Object.hasOwn(passive, 'watch') && (!passive.watch || typeof passive.watch !== 'object' || Array.isArray(passive.watch)) ||
        Object.keys(passive).some(key => !['query', 'selectTarget', 'watch'].includes(key)) ||
        (hasPin ? passive.selectTarget !== undefined || passive.query !== undefined : typeof passive.selectTarget !== 'function')) {
      return Promise.reject(fail('被动观察缺少父回合授权或只读目标选择。'));
    }
    if (watch && (!capture || typeof watch !== 'object' || Object.keys(watch).some(key => !['deadline', 'bootId', 'minimumClock', 'pinnedTarget', 'immediateReadiness'].includes(key)) ||
        typeof watch.deadline !== 'number' || !Number.isFinite(watch.deadline) || watch.deadline <= 0 || watch.deadline > Number.MAX_SAFE_INTEGER || typeof watch.minimumClock !== 'number' || !Number.isFinite(watch.minimumClock) || watch.minimumClock < 0 || watch.minimumClock >= watch.deadline || typeof watch.bootId !== 'string' || !watch.bootId || watch.bootId.length > 256 || typeof watch.immediateReadiness !== 'boolean' ||
        typeof parentAuthority.bindingId !== 'string' || !parentAuthority.bindingId || !Number.isSafeInteger(parentAuthority.bindingRevision) || parentAuthority.bindingRevision < 1)) {
      return Promise.reject(fail('可见观察缺少固定绑定或连续期限。'));
    }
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
        if (typeof g.driver.targetIdentity !== 'function' || capture && (typeof g.driver.preparePassiveObservation !== 'function' || typeof g.driver.passiveObservation !== 'function')) {
          throw Object.assign(new Error('当前 Mac 驱动不支持被动观察。'), { code: 'MAC_COMPUTER_PASSIVE_UNSUPPORTED' });
        }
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
          await current();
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
      ...[...generations.values()].map(g => g.driver.closeTurn({ botId: child.botId, runId: child.runId })),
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
          if (failure?.cleanupConfirmed !== false) await closeTurn({ botId, runId: childRun });
        } catch (error) { child.cleanupFailed = true; throw error; }
        finally { clearTimeout(cleanupTimer); }
      }
    });
    child.actualPending.catch(() => {});
    child.pending = Promise.race([child.actualPending, reportDeadline]).finally(() => { if (!child.cleanupFailed) forgetClockChild(parentKey, child); });
    return child.pending;
  }

  return {
    withTransaction,
    readPassiveObservation: authority => readOnlyChild(authority, true),
    selectAppUseTarget: authority => readOnlyChild(authority, false),
    readContinuousClock,
    releasePassiveTarget,
    retryChild,
  };
}

module.exports = { createComputerTransactionController };
