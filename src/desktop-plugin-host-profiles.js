'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonical, validateValue } = require('./desktop-plugin-contract');
const { createAlgorithmLab, setActiveAlgorithmSwitchResolver } = require('./algorithm-lab');
const algorithmProtocol = require('./desktop-plugin-algorithm-protocol');
const { BotBarWindow } = require('./botbar-window');
const botbarProtocol = require('./desktop-plugin-botbar-protocol');
const captureProtocol = require('./desktop-plugin-capture-protocol');
const { createNativeCapture } = require('./desktop-native/capture.cjs');
const { startDesktopNodeHelper } = require('./desktop-plugin-helper');
const { computerProfile, computerManifest } = require('./plugin-host-profiles/computer-profile');
const { n8nProfile } = require('./plugin-host-profiles/n8n-profile');

const sameBinding = (a, b) => a.pluginId === b.pluginId && a.epoch === b.epoch && a.releaseDigest === b.releaseDigest;
const snapshotJson = value => JSON.parse(canonical(value));

/**
 * Shared contract-driven broker builder used across declarative plugin profiles.
 */
function createScopedBroker({ prefix, protocol, checkScope, dispatch }) {
  return Object.fromEntries(Object.keys(protocol.inputs).map(operation => [prefix + '.' + operation, {
    capability: protocol.capabilities[operation],
    input: protocol.inputs[operation],
    output: protocol.outputs[operation],
    async invoke(input, ctx) {
      checkScope(ctx, operation);
      const result = await dispatch(operation, input, ctx);
      checkScope(ctx, operation);
      return result;
    },
  }]));
}

// ---------------------------------------------------------------------------
// 1. Algorithm Lab Profile (pluginId: 'algorithm-lab')
// ---------------------------------------------------------------------------
const algorithmFailure = message => Object.assign(new Error(message), { code: 'DESKTOP_PLUGIN_ALGORITHM_SCOPE' });

function formatAlgorithmStatus(raw) {
  return {
    version: raw.version,
    revision: raw.revision,
    switches: raw.switches,
    modules: raw.modules,
    hasBenchmark: Boolean(raw.lastBenchmark),
    allParityPassed: raw.lastBenchmark ? Boolean(raw.lastBenchmark.allParityPassed) : true,
  };
}

function formatDagOutput(raw) {
  const blockedSet = new Set();
  for (const list of Object.values(raw.blockedByFailed || {})) {
    for (const id of list) blockedSet.add(id);
  }
  return {
    valid: raw.valid,
    preSorted: raw.preSorted,
    hasCycle: raw.hasCycle,
    duplicateIds: raw.duplicateIds.slice(0, 200),
    unknownDependencyCount: raw.unknownDependencies.length,
    topologicalOrder: raw.topologicalOrder.slice(0, 200),
    parallelLayers: raw.parallelLayers.slice(0, 200).map(layer => layer.slice(0, 200)),
    cycleTaskIds: raw.cycleTaskIds.slice(0, 200),
    cyclePath: raw.cyclePath.slice(0, 205),
    readyTaskIds: raw.readyTaskIds.slice(0, 200),
    blockedTaskIds: [...blockedSet].slice(0, 200),
  };
}

function formatHistoryOutput(raw) {
  return {
    strategy: raw.strategy,
    monotonic: raw.monotonic,
    startIndex: raw.startIndex,
    count: raw.count,
    firstId: raw.firstId || '',
    lastId: raw.lastId || '',
  };
}

function formatProvincesOutput(raw) {
  return {
    provinceCount: raw.provinceCount,
    provinces: raw.provinces.slice(0, 500).map(g => g.slice(0, 500)),
    redundantEdges: raw.redundantEdges.slice(0, 2000),
    lcaTaskId: raw.lcaTaskId || '',
  };
}

function createAlgorithmRuntime({ getService, resolveBot, home, lab: providedLab, assertOpen = () => {} } = {}) {
  const lab = providedLab || (home ? createAlgorithmLab({ home, assertOpen }) : null);
  if (!lab) {
    return {
      broker: {},
      facade: { lab: null, isPluginActive: () => false, isEnabled: () => false },
      getStatus: () => ({ available: false, active: false }),
      getHealth: () => ({ ok: false, available: false, reason: 'ALGORITHM_LAB_UNCONFIGURED' }),
      invokeMethod: async () => { throw algorithmFailure('Algorithm Lab is not configured'); },
      sync() {},
      close() {},
    };
  }

  function isPluginActive() {
    if (typeof getService !== 'function') return true;
    try {
      const svc = getService();
      if (!svc) return false;
      svc.binding('algorithm-lab');
      return true;
    } catch {
      return false;
    }
  }

  function checked(ctx) {
    ctx.assertCurrent();
    const botId = ctx.scope?.botId;
    if (ctx.pluginId !== 'algorithm-lab' || typeof botId !== 'string' || !botId.trim() || (typeof resolveBot === 'function' && !resolveBot(botId))) {
      throw algorithmFailure('Algorithm Lab requires an existing local BOT and the algorithm-lab plugin identity');
    }
  }

  function executeOperation(operation, input = {}) {
    switch (operation) {
      case 'status': return formatAlgorithmStatus(lab.status());
      case 'configure': return formatAlgorithmStatus(lab.configure(input));
      case 'toggle':
        return formatAlgorithmStatus(
          input.key === 'all'
            ? lab.setAll(input.enabled !== undefined ? Boolean(input.enabled) : true)
            : lab.toggle(input.key, input.enabled)
        );
      case 'benchmark': return lab.benchmark(input);
      case 'analyze-dag': return formatDagOutput(lab.analyzeDag(input));
      case 'locate-history': return formatHistoryOutput(lab.locateHistory(input));
      case 'evaluate-context': return lab.evaluateContext(input);
      case 'analyze-provinces': return formatProvincesOutput(lab.analyzeProvinces(input));
      default: throw algorithmFailure('Unsupported Algorithm Lab operation');
    }
  }

  const broker = createScopedBroker({
    prefix: 'algorithm',
    protocol: algorithmProtocol,
    checkScope: checked,
    dispatch: (operation, input) => executeOperation(operation, input),
  });

  const isEnabled = key => isPluginActive() && lab.isEnabled(key);
  const sync = () => { setActiveAlgorithmSwitchResolver(key => isEnabled(key)); };
  sync();

  return {
    broker,
    facade: { lab, isPluginActive, isEnabled },
    getStatus: () => ({ available: true, active: isPluginActive(), ...formatAlgorithmStatus(lab.status()) }),
    getHealth: () => {
      const s = formatAlgorithmStatus(lab.status());
      return { ok: isPluginActive(), available: true, allParityPassed: s.allParityPassed, revision: s.revision };
    },
    invokeMethod: async (method, input = {}) => {
      const op = method.startsWith('algorithm.') ? method.slice('algorithm.'.length) : method;
      return executeOperation(op, input);
    },
    sync,
    close() { if (!providedLab) lab.close(); },
  };
}

const algorithmProfile = Object.freeze({
  profileId: 'algorithm',
  pluginId: 'algorithm-lab',
  capabilities: Object.freeze([...new Set(Object.values(algorithmProtocol.capabilities))]),
  rpcMethods: Object.freeze(Object.keys(algorithmProtocol.inputs)),
  createRuntime: createAlgorithmRuntime,
});

// ---------------------------------------------------------------------------
// 2. BotBar Profile (pluginId: 'botbar')
// ---------------------------------------------------------------------------
const botbarFailure = message => Object.assign(new Error(message), { code: 'DESKTOP_PLUGIN_BOTBAR_SCOPE' });

function createBotbarRuntime({ getService, resolveBot, nativeOptions } = {}) {
  if (!nativeOptions) {
    return {
      broker: {},
      facade: {},
      getStatus: () => ({ configured: false, visible: false }),
      getHealth: () => ({ ok: true, configured: false, visible: false }),
      invokeMethod: async () => { throw botbarFailure('BotBar requires nativeOptions to execute operations'); },
      sync() {},
      close() {},
    };
  }

  let epoch = null;
  const leases = new Map();
  const native = new BotBarWindow({
    ...nativeOptions,
    assertAvailable() {
      const binding = getService().binding('botbar');
      if (epoch === null || binding.epoch !== epoch) {
        throw botbarFailure('BotBar window belongs to an inactive plugin version');
      }
    },
  });

  function checked(ctx) {
    ctx.assertCurrent();
    if (ctx.pluginId !== 'botbar' || !resolveBot(ctx.scope?.botId)) {
      throw botbarFailure('BotBar requires an existing local BOT and the BotBar plugin identity');
    }
  }

  const broker = createScopedBroker({
    prefix: 'botbar',
    protocol: botbarProtocol,
    checkScope: checked,
    dispatch(operation, input, ctx) {
      if (operation === 'show') {
        if (!leases.has(ctx.epoch)) {
          const owner = ctx.epoch;
          const closeLease = ctx.own(() => {
            if (epoch === owner) { native.hide(); epoch = null; }
            leases.delete(owner);
          }, { busy: () => !!native.drag });
          leases.set(owner, closeLease);
        }
        epoch = ctx.epoch;
        native.show();
      } else if (operation === 'hide') {
        native.hide();
      } else if (operation === 'configure') {
        native.configure(input);
      }
      return native.status();
    },
  });

  return {
    broker,
    facade: { native },
    isBusy: () => !!native.drag,
    getStatus: () => ({ configured: true, ...native.status() }),
    getHealth: () => {
      const s = native.status();
      return { ok: true, configured: true, visible: Boolean(s.visible), botCount: s.botCount, busy: !!native.drag };
    },
    invokeMethod: async (method, input = {}) => {
      const op = method.startsWith('botbar.') ? method.slice('botbar.'.length) : method;
      if (op === 'status') return native.status();
      if (op === 'show') {
        if (typeof getService === 'function') epoch = getService().binding('botbar').epoch;
        native.show();
        return native.status();
      }
      if (op === 'hide') { native.hide(); return native.status(); }
      if (op === 'configure') { native.configure(input); return native.status(); }
      throw botbarFailure('Unsupported BotBar operation: ' + op);
    },
    sync() { if (native.window) try { native.assertAvailable(); } catch { native.hide(); } },
    close() { native.dispose(); },
  };
}

const botbarProfile = Object.freeze({
  profileId: 'botbar',
  pluginId: 'botbar',
  capabilities: Object.freeze([...new Set(Object.values(botbarProtocol.capabilities))]),
  rpcMethods: Object.freeze(Object.keys(botbarProtocol.inputs)),
  createRuntime: createBotbarRuntime,
});

// ---------------------------------------------------------------------------
// 3. Desktop Capture Profile (pluginId: 'desktop-capture')
// ---------------------------------------------------------------------------
const CAPTURE_PLUGIN = 'desktop-capture';
const captureFail = message => Object.assign(new Error(message), { code: 'DESKTOP_PLUGIN_CAPTURE_SCOPE' });

function validateExport(request, result) {
  if (result?.status !== 'completed' || result.source !== request.source || result.output !== path.join(request.outputDir, 'film.mp4') ||
    result.captions !== path.join(request.outputDir, 'captions.srt') || result.narration !== path.join(request.outputDir, 'narration.wav') ||
    canonical(result.binding) !== canonical(request.binding ?? null) || canonical(result.segments) !== canonical(request.segments) ||
    result.voice !== request.voice || result.rate !== (request.rate ?? 180) || !/^[a-f0-9]{64}$/.test(result.outputSha256) || !/^[a-f0-9]{64}$/.test(result.sourceSha256)) {
    throw captureFail('Narration output differs from the host job');
  }
  const parent = fs.lstatSync(request.outputDir);
  if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid() || (parent.mode & 0o077) || fs.realpathSync(request.outputDir) !== request.outputDir) {
    throw captureFail('Narration directory changed');
  }
  for (const file of [result.output, result.captions, result.narration]) {
    const s = fs.lstatSync(file);
    if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || s.uid !== process.getuid() || (s.mode & 0o022) || s.size <= 0 || s.size > 2000000000) {
      throw captureFail('Narration output is not a private ordinary file');
    }
  }
  return result;
}

function createCaptureRuntime({
  getService,
  resolveBot,
  nativeOptions = {},
  createNative = createNativeCapture,
  startHelper = startDesktopNodeHelper,
  execPath = process.execPath,
} = {}) {
  if (typeof getService !== 'function' || typeof resolveBot !== 'function') {
    throw new TypeError('Host service and BOT resolver required');
  }
  const { inputs, outputs, capabilities } = captureProtocol;
  const jobs = new Map(), generations = new Map();
  const binding = () => getService().binding(CAPTURE_PLUGIN);

  function generation(b) {
    const key = b.epoch + ':' + b.releaseDigest;
    if (!generations.has(key)) {
      generations.set(key, { key, binding: b, native: createNative({ ...nativeOptions, record: b.record }), registered: false });
    }
    return generations.get(key);
  }

  function check(b, botId) {
    if (typeof botId !== 'string' || !botId || !resolveBot(botId) || !sameBinding(binding(), b)) {
      throw captureFail('Capture BOT or package generation changed');
    }
  }

  async function call(operation, input, options, run) {
    const { botId, guard, signal } = options || {};
    if (typeof guard !== 'function') throw captureFail('Capture requires a current host approval guard');
    const b = binding(), id = crypto.randomUUID(), life = new AbortController();
    const abortSignal = signal ? AbortSignal.any([signal, life.signal]) : life.signal;
    const job = { b, botId, operation, input: snapshotJson(input), state: 'new', result: undefined, pending: null, life, signal: abortSignal, run };
    job.fence = () => { if (abortSignal.aborted) throw captureFail('Capture job cancelled'); check(b, botId); };
    job.guard = async () => { job.fence(); await guard(); job.fence(); };
    await job.guard(); jobs.set(id, job);
    let delivered = false;
    try {
      const workerResult = await getService().invoke(CAPTURE_PLUGIN, 'capture.' + operation, job.input, {
        scope: { botId, jobId: id },
        capabilities: [capabilities[operation]],
        signal: abortSignal,
        timeoutMs: operation === 'narrate' ? 300000 : operation === 'voices' ? 45000 : 30000,
        guard: job.fence,
      });
      await job.guard();
      if (job.state !== 'done') throw captureFail('Plugin returned without completing its host operation');
      const response = validateValue(outputs[operation], workerResult);
      if (operation === 'applications') {
        const original = new Map(job.result.applications.map(a => [a.targetId, canonical(a)])), seen = new Set();
        if (response.ok !== job.result.ok || response.applications.some(a => seen.has(a.targetId) || !original.has(a.targetId) || original.get(a.targetId) !== canonical(a) || (seen.add(a.targetId), false))) {
          throw captureFail('Plugin invented or changed an application');
        }
        delivered = true; return response;
      }
      delivered = true; return job.result;
    } finally {
      jobs.delete(id);
      if (!delivered) { life.abort(); await job.pending?.catch(() => {}); if (operation === 'record' && job.result) await job.result.cancel(); }
    }
  }

  const broker = Object.fromEntries(Object.keys(inputs).map(operation => ['capture.' + operation, {
    capability: capabilities[operation],
    input: inputs[operation],
    output: outputs[operation],
    async invoke(input, ctx) {
      ctx.assertCurrent();
      const job = jobs.get(ctx.scope.jobId);
      if (!job || job.state !== 'new' || ctx.pluginId !== CAPTURE_PLUGIN || ctx.scope.botId !== job.botId || ctx.contributionId !== 'capture.' + operation || ctx.releaseDigest !== job.b.releaseDigest || ctx.epoch !== job.b.epoch || job.operation !== operation) {
        throw captureFail('Capture job is absent, consumed or belongs to another call');
      }
      const expected = operation === 'applications' ? {} : job.input;
      if (canonical(input) !== canonical(expected)) throw captureFail('Plugin changed the authorized operation');
      job.state = 'running';
      job.pending = (async () => {
        await job.guard(); ctx.assertCurrent();
        const g = generation(job.b);
        if (!g.registered) {
          g.registered = true;
          ctx.own(async () => { await g.native.close(); generations.delete(g.key); }, { busy: () => g.native.busy });
        }
        const live = async () => { await job.guard(); };
        job.result = await job.run(g.native, { signal: job.signal, guard: live }, ctx, job.b);
        await live(); ctx.assertCurrent(); job.state = 'done';
        return operation === 'applications' ? validateValue(outputs.applications, job.result) : { completed: true };
      })();
      return job.pending;
    },
  }]));

  const native = () => generation(binding()).native;
  const captureApi = {
    status: () => native().capture.status(),
    listApplications(options = {}) { const input = options.query === undefined ? {} : { query: options.query }; return call('applications', input, options, (n, o) => n.capture.listApplications(o)); },
    capture(source, options = {}) { const { targetId } = options; return call('screenshot', { source, ...(targetId !== undefined ? { targetId } : {}) }, options, (n, o) => n.capture.capture(source, { ...o, ...(targetId !== undefined ? { targetId } : {}) })); },
    resolveRecordingTarget: (id, options) => native().capture.resolveRecordingTarget(id, options),
    resolveOwnedWindow: (window, options) => native().capture.resolveOwnedWindow(window, options),
  };
  const captureSelf = (window, options) => call('screenshot', { source: 'app' }, options, (n, o) => n.captureSelf(window, o));
  const recordingApi = {
    status: () => native().recording.status(),
    get active() { return [...generations.values()].some(g => g.native.recording.active); },
    get blocked() { return [...generations.values()].some(g => g.native.recording.blocked); },
    start(options = {}) {
      const { source, targetId, audioMode = 'system-and-microphone', maxDurationSeconds = 180 } = options;
      const input = { source, ...(targetId !== undefined ? { targetId } : {}), audioMode, maxDurationSeconds };
      return call('record', input, options, (n, o) => n.recording.start({ ...options, ...o, ...input }));
    },
    startOwnedWindow(window, options = {}) {
      const { audioMode = 'system-and-microphone', maxDurationSeconds = 180, botId, ...rest } = options;
      return call('record', { source: 'application', audioMode, maxDurationSeconds }, options, (n, o) => n.recording.startOwnedWindow(window, { ...rest, ...o, audioMode, maxDurationSeconds }));
    },
  };

  async function demoRuntime(options) {
    const b = binding();
    const result = await call('demo-prepare', {}, options, n => n.loadDemoComponents());
    const guard = () => { check(b, options.botId); if (options.signal?.aborted) throw captureFail('Demo cancelled'); };
    return {
      capture: captureApi,
      helperPath: result.helperPath,
      guard,
      components: {
        ...result.components,
        discoverTools: ({ signal } = {}) => call('voices', {}, { ...options, signal: signal || options.signal }, async (n, o, ctx, bound) => {
          const value = await startHelper({ record: bound.record, id: 'narration', input: { schema: 1, operation: 'voices', request: null }, signal: o.signal, guard, own: ctx.own, timeoutMs: 40000, execPath }).done;
          if (!Array.isArray(value?.voices) || value.voices.length > 1000 || value.voices.some(v => typeof v !== 'string' || v.length > 100)) throw captureFail('Invalid voice inventory');
          return value;
        }),
        exportNarration: (request, { signal } = {}) => {
          const frozen = snapshotJson(request);
          return call('narrate', {}, { ...options, signal: signal || options.signal }, async (n, o, ctx, bound) => {
            const value = await startHelper({ record: bound.record, id: 'narration', input: { schema: 1, operation: 'narrate', request: frozen }, signal: o.signal, guard, own: ctx.own, execPath }).done;
            return validateExport(frozen, value);
          });
        },
      },
    };
  }

  const isBusy = () => [...generations.values()].some(g => g.native.busy) || jobs.size > 0;
  function getStatus() {
    try {
      const b = binding();
      const g = generations.get(b.epoch + ':' + b.releaseDigest);
      return { enabled: true, epoch: b.epoch, releaseDigest: b.releaseDigest, busy: isBusy(), recordingActive: recordingApi.active, recordingBlocked: recordingApi.blocked, capture: g ? g.native.capture.status() : null, recording: g ? g.native.recording.status() : null };
    } catch {
      return { enabled: false, busy: isBusy(), recordingActive: recordingApi.active, recordingBlocked: recordingApi.blocked };
    }
  }

  return {
    broker,
    facade: { capture: captureApi, captureSelf, recording: recordingApi, demoRuntime },
    isBusy,
    getStatus,
    getHealth: () => { const s = getStatus(); return { ok: s.enabled, enabled: s.enabled, busy: s.busy }; },
    invokeMethod: async (method, input = {}, options = {}) => {
      const op = method.startsWith('capture.') ? method.slice('capture.'.length) : method;
      if (op === 'status') return getStatus();
      if (op === 'applications') return captureApi.listApplications({ ...options, ...input });
      if (op === 'screenshot') return captureApi.capture(input.source || 'screen', { ...options, ...input });
      if (op === 'captureSelf') return captureSelf(options.window || input.window, options);
      if (op === 'record') return recordingApi.start({ ...options, ...input });
      if (op === 'demo-prepare') return demoRuntime(options);
      throw captureFail('Unsupported Capture operation: ' + op);
    },
    async close() {
      for (const job of jobs.values()) job.life.abort();
      const results = await Promise.allSettled([...generations.values()].map(g => g.native.close()));
      const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
      if (errors.length) throw new AggregateError(errors, 'Capture cleanup incomplete');
      generations.clear();
    },
  };
}

const captureProfile = Object.freeze({
  profileId: 'capture',
  pluginId: CAPTURE_PLUGIN,
  capabilities: Object.freeze([...new Set(Object.values(captureProtocol.capabilities))]),
  rpcMethods: Object.freeze(Object.keys(captureProtocol.inputs)),
  createRuntime: createCaptureRuntime,
});

// ---------------------------------------------------------------------------
// Built-in Profile Registry & Resolution
// ---------------------------------------------------------------------------
const BUILTIN_PROFILES = Object.freeze({
  algorithm: algorithmProfile,
  botbar: botbarProfile,
  capture: captureProfile,
  computer: computerProfile,
  n8n: n8nProfile,
});

const BUILTIN_PROFILE_IDS = Object.freeze(Object.keys(BUILTIN_PROFILES));

const PROFILE_LOOKUP = new Map();
for (const profile of Object.values(BUILTIN_PROFILES)) {
  PROFILE_LOOKUP.set(profile.profileId, profile);
  PROFILE_LOOKUP.set(profile.pluginId, profile);
}

function resolveProfileSpec(specOrProfileId) {
  if (typeof specOrProfileId === 'string') {
    const profile = PROFILE_LOOKUP.get(specOrProfileId);
    if (!profile) {
      throw Object.assign(new Error('Unknown desktop plugin host profile: ' + specOrProfileId), {
        code: 'GENERIC_PLUGIN_HOST_UNKNOWN_PROFILE',
      });
    }
    return profile;
  }
  if (!specOrProfileId || typeof specOrProfileId !== 'object' || Array.isArray(specOrProfileId)) {
    throw Object.assign(new Error('Generic plugin host requires a profile ID or declarative spec object'), {
      code: 'GENERIC_PLUGIN_HOST_INVALID_SPEC',
    });
  }
  return specOrProfileId;
}

module.exports = {
  sameBinding,
  snapshotJson,
  createScopedBroker,
  validateExport,
  computerManifest,
  algorithmProfile,
  botbarProfile,
  captureProfile,
  computerProfile,
  n8nProfile,
  BUILTIN_PROFILES,
  BUILTIN_PROFILE_IDS,
  resolveProfileSpec,
};
