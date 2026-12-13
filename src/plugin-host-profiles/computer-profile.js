'use strict';

const crypto = require('node:crypto');
const { canonical, validateValue } = require('../desktop-plugin-contract');
const { verifiedHelper } = require('../desktop-plugin-helper');
const { createMacComputerDriver } = require('../mac-computer-driver');
const { createMacComputerLease } = require('../mac-computer-lease');
const { PURE_CLOCK_HELPER_SHA256, STRUCTURED_AX_HELPER_SHA256 } = require('../app-use-native-support');
const { MAC_COMPUTER_PARAMS, validateMacComputerArgs } = require('../mac-computer-tools');
const { createComputerTransactionController } = require('./computer-transactions');

const PLUGIN = 'mac-computer';
const CAPABILITY = 'computer.control';
const ACK = { type: 'object', properties: { completed: { type: 'boolean', enum: [true] } }, required: ['completed'], additionalProperties: false };
const fail = message => Object.assign(new Error(message), { code: 'DESKTOP_PLUGIN_COMPUTER_SCOPE' });
const same = (a, b) => a.epoch === b.epoch && a.releaseDigest === b.releaseDigest && a.pluginId === b.pluginId;
const snapshot = value => JSON.parse(canonical(value));
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const textDigest = text => crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

function computerManifest(version, nativeHelpers) {
  return {
    schema: 'openbot.desktop-plugin/1',
    id: PLUGIN,
    name: 'Mac Computer',
    version,
    hostApi: '>=1.1.0 <2.0.0',
    platforms: ['darwin'],
    architectures: ['arm64', 'x64'],
    minimumOS: { darwin: '23.0.0' },
    runtime: { kind: 'node-process', node: '>=22 <26', nativeAddons: false },
    entry: 'worker.cjs',
    dataVersion: 1,
    capabilities: [CAPABILITY],
    contributions: {
      tools: [{
        id: 'computer.execute',
        title: 'Mac 应用窗口操作',
        method: 'execute',
        description: '由 mac_computer 专用宿主绑定窗口、审批、快照和取消。',
        input: MAC_COMPUTER_PARAMS,
        capabilities: [CAPABILITY],
      }],
      actions: [],
      settings: [],
      panels: [],
    },
    nativeHelpers,
  };
}

function createComputerRuntime({
  getService,
  resolveBot,
  nativeOptions = {},
  createDriver = createMacComputerDriver,
  createClient = options => new (require('../mac-computer-client').DshMacClient)(options),
  verifyHelper = verifiedHelper,
  approvedPureClockHelperHashes = PURE_CLOCK_HELPER_SHA256,
  approvedStructuredEvidenceHelperHashes = STRUCTURED_AX_HELPER_SHA256,
} = {}) {
  if (typeof getService !== 'function' || typeof resolveBot !== 'function') {
    throw new TypeError('Computer host service and BOT resolver are required');
  }
  const jobs = new Map(), generations = new Map(), children = new Map(), passiveSlots = new Map(), passivePins = new Map();
  const leaseArbiter = createMacComputerLease();
  if (!Array.isArray(approvedPureClockHelperHashes) || approvedPureClockHelperHashes.some(hash => typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))) {
    throw new TypeError('Reviewed native helper hashes required');
  }
  const approvedHashes = Object.freeze([...approvedPureClockHelperHashes]);
  if (!Array.isArray(approvedStructuredEvidenceHelperHashes) || approvedStructuredEvidenceHelperHashes.some(hash => typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))) {
    throw new TypeError('Reviewed structured evidence hashes required');
  }
  const structuredHashes = Object.freeze([...approvedStructuredEvidenceHelperHashes]);
  const structuredMarker = Symbol('host-structured-observation'), structuredRequests = new WeakMap();
  const literalMarker = Symbol('host-literal-insertion'), literalRequests = new WeakMap();
  let closing = false;
  const binding = () => getService().binding(PLUGIN);

  function assertPureClockGeneration(b) {
    leaseArbiter.assertAvailable();
    const helpers = b.record?.release?.manifest?.nativeHelpers?.filter(helper => helper.id === 'computer');
    if (helpers?.length !== 1 || !approvedHashes.includes(helpers[0].sha256)) {
      throw Object.assign(fail('此原生驱动尚未经只读时钟与观察审查。'), { code: 'APP_USE_WATCH_NATIVE_UNVERIFIED' });
    }
    verifyHelper(b.record, 'computer');
  }

  function structuredGeneration(b) {
    leaseArbiter.assertAvailable();
    const helpers = b.record?.release?.manifest?.nativeHelpers?.filter(helper => helper.id === 'computer');
    if (helpers?.length !== 1 || !structuredHashes.includes(helpers[0].sha256)) {
      throw Object.assign(fail('此原生驱动尚未经结构化证据审查。'), { code: 'MAC_COMPUTER_STRUCTURED_EVIDENCE_UNSUPPORTED' });
    }
    verifyHelper(b.record, 'computer');
    return Object.freeze({ helperSha256: helpers[0].sha256 });
  }

  function generation(b) {
    const key = b.epoch + ':' + b.releaseDigest;
    if (!generations.has(key)) {
      let helperPath;
      const driver = createDriver({
        ...nativeOptions,
        leaseArbiter,
        structuredEvidenceAuthority: options => structuredRequests.get(options?.[structuredMarker]) || null,
        semanticTextAuthority: options => literalRequests.get(options?.[literalMarker]) || null,
        createClient: clientOptions => {
          helperPath = verifyHelper(b.record, 'computer');
          return createClient({ ...nativeOptions.clientOptions, ...clientOptions, helperPath });
        },
      });
      generations.set(key, { key, binding: b, driver, registered: false });
    }
    return generations.get(key);
  }

  function check(b, botId) {
    if (closing || typeof botId !== 'string' || !botId || !resolveBot(botId) || !same(binding(), b)) {
      throw fail('Mac 操作的 BOT 或插件版本已变化。');
    }
  }

  function status() {
    let b;
    try { if (closing) throw fail('Computer host closing'); b = binding(); }
    catch (_) {
      return {
        supported: (nativeOptions.platform || process.platform) === 'darwin',
        enabled: false,
        driver: 'dsh-macos',
        permissions: { accessibility: null, screenRecording: null },
        sessionLocked: null,
        busy: leaseArbiter.busy,
        fused: leaseArbiter.fused,
        checkedAt: null,
      };
    }
    const g = generations.get(b.epoch + ':' + b.releaseDigest);
    return {
      ...(g?.driver.status() || {
        supported: (nativeOptions.platform || process.platform) === 'darwin',
        driver: 'dsh-macos',
        permissions: { accessibility: null, screenRecording: null },
        sessionLocked: null,
        checkedAt: null,
        busy: false,
      }),
      busy: leaseArbiter.busy || !!g?.driver.busy,
      fused: leaseArbiter.fused,
      enabled: true,
      epoch: b.epoch,
      releaseDigest: b.releaseDigest,
    };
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
      const ack = await getService().invoke(PLUGIN, 'computer.execute', input, {
        scope: { botId, runId, jobId: id },
        capabilities: [CAPABILITY],
        signal: operationSignal,
        timeoutMs: 180000,
        guard: job.fence,
      });
      await job.guard();
      if (job.state !== 'done') throw fail('插件返回时宿主操作尚未完成。');
      validateValue(ACK, ack);
      completed = true;
      return job.result;
    } catch (error) {
      life.abort(); await job.pending?.catch(() => {});
      if (job.result?.actionApplied || job.error?.actionApplied) {
        Object.assign(error, { actionApplied: true, requiresObservation: true, resultStatus: 'unknown' });
      }
      throw error;
    } finally {
      if (!completed) { life.abort(); await job.pending?.catch(() => {}); }
      jobs.delete(id);
    }
  }

  const broker = {
    'computer.execute': {
      capability: CAPABILITY,
      input: MAC_COMPUTER_PARAMS,
      output: ACK,
      async invoke(input, ctx) {
        ctx.assertCurrent();
        const job = jobs.get(ctx.scope.jobId);
        if (!job || job.state !== 'new' || ctx.pluginId !== PLUGIN || ctx.contributionId !== 'computer.execute' ||
            ctx.scope.botId !== job.botId || ctx.scope.runId !== job.runId || ctx.epoch !== job.binding.epoch || ctx.releaseDigest !== job.binding.releaseDigest) {
          throw fail('Mac 操作授权不存在、已消费或属于其他回合。');
        }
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
      },
    },
  };

  let tx;
  async function closeTurn({ botId, runId }) {
    for (const [pin, record] of passivePins) if (record.botId === botId && record.runId === runId) passivePins.delete(pin);
    const descendants = [...(children.get(JSON.stringify([botId, runId])) || [])];
    for (const child of descendants) child.life.abort();
    for (const job of jobs.values()) if (job.botId === botId && job.runId === runId) job.life.abort();
    const results = await Promise.allSettled([
      ...descendants.map(child => child.cleanupFailed ? tx.retryChild(JSON.stringify([botId, runId]), child) : child.pending.catch(error => { if (leaseArbiter.fused) throw error; })),
      ...[...generations.values()].map(g => g.driver.closeTurn({ botId, runId })),
    ]);
    const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
    if (errors.length) {
      throw Object.assign(new AggregateError(errors, 'Mac turn cleanup incomplete'), { code: errors[0]?.code || 'MAC_COMPUTER_CLEANUP_FAILED', cleanupConfirmed: false });
    }
  }

  tx = createComputerTransactionController({
    jobs, generations, children, passiveSlots, passivePins, leaseArbiter,
    structuredMarker, structuredRequests, literalMarker, literalRequests, nativeOptions,
    binding, generation, check, assertPureClockGeneration, structuredGeneration,
    invoke, invokeJob, closeTurn, fail, same, snapshot, freeze, textDigest,
  });

  async function close() {
    closing = true;
    passivePins.clear();
    const parentScopes = [...children.keys()].map(key => JSON.parse(key));
    for (const set of children.values()) for (const child of set) child.life.abort();
    for (const job of jobs.values()) job.life.abort();
    const results = await Promise.allSettled([
      ...parentScopes.map(([botId, runId]) => closeTurn({ botId, runId })),
      ...[...jobs.values()].map(j => j.pending?.catch(() => {})).filter(Boolean),
      ...[...generations.values()].map(g => g.driver.close()),
    ]);
    const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
    if (errors.length) throw new AggregateError(errors, 'Mac plugin cleanup incomplete');
    generations.clear(); children.clear(); passiveSlots.clear();
  }

  const isBusy = () => passiveSlots.size > 0 || children.size > 0 || leaseArbiter.busy || jobs.size > 0 || [...generations.values()].some(g => g.driver.busy);

  const facade = {
    get leaseArbiter() { return leaseArbiter; },
    withTransaction: tx.withTransaction,
    readPassiveObservation: tx.readPassiveObservation,
    selectAppUseTarget: tx.selectAppUseTarget,
    readContinuousClock: tx.readContinuousClock,
    releasePassiveTarget: tx.releasePassiveTarget,
    closeTurn,
  };

  return {
    broker,
    facade,
    isBusy,
    getStatus: status,
    getHealth: () => {
      const s = status();
      return { ok: !closing && !s.fused, enabled: s.enabled, supported: s.supported, fused: s.fused, busy: s.busy };
    },
    invokeRaw: invoke,
    invokeMethod: async (method, input = {}, options = {}) => {
      if (method === 'status') return status();
      if (method === 'execute' || method === 'computer.execute') return invoke(input, options);
      if (method === 'closeTurn') return closeTurn(input);
      throw fail('Unsupported Mac Computer host method: ' + method);
    },
    close,
  };
}

const computerProfile = Object.freeze({
  profileId: 'computer',
  pluginId: PLUGIN,
  capabilities: Object.freeze([CAPABILITY]),
  rpcMethods: Object.freeze(['status', 'execute', 'closeTurn']),
  createRuntime: createComputerRuntime,
});

module.exports = { computerProfile, createComputerRuntime, computerManifest };
